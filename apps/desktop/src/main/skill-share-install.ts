import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, rm, unlink } from "node:fs/promises";
import path from "node:path";
import type { ManagedSkillInstall, SkillInstallPlan, SkillInstallReceipt, SkillInstallTarget, SkillProviderDirectory,
  SkillProviderReceipt, SkillRemovalPlan, SkillShareEntry } from "../shared/skill-share.ts";
import type { RecoveryStore } from "./recovery.ts";
import type { SkillShareReception } from "./skill-share-reception.ts";
import { withLocalStoreLock } from "./agent/attachment-store-lock.ts";
import { snapshotLocalSkill } from "./skill-install-local-copy.ts";
import { observeSkillLink, placeProviderSkill, sameSkillLink, type ProviderSkillCopy, type ProviderSkillLink,
  type ProviderSkillPlacement } from "./skill-share-provider-placement.ts";
import { skillProviderChoices, skillProviderRoot, type SkillProviderEnvironment } from "./skill-share-provider-roots.ts";

type Project = { id: string; label: string; root: string };
type Directory = { path: string; identity: string };
type Source = { share_id: string; version_id: string; package_name: string; archive_sha256: string };
type Provider = Pick<SkillProviderDirectory, "id" | "label">;
type OwnedPlacement = ProviderSkillPlacement & { provider: Provider };
type ManagedSkill = { source: Source; entry: SkillShareEntry; owner: Directory; project: string; skill_identity: string;
  operation_id: string; placements?: OwnedPlacement[] };
type PreparedRemoval = { id: string; plan: SkillRemovalPlan; managed: ManagedSkill };
type LocalCopy = Awaited<ReturnType<typeof snapshotLocalSkill>>;
type PriorCopy = Pick<ManagedSkill, "entry" | "skill_identity"> | { snapshot: LocalCopy; skill_identity: string };
type Prepared = { view: SkillInstallPlan; project: string; base: Directory; owner: Directory | null; review: string;
  updates: Record<string, PriorCopy>; placementRoots: Map<string, Directory | null>; copies: PlacementCopies[] };
type Staged = { entry: SkillShareEntry; identity: string; rollback?: true };
type AliasTransaction = { root: Directory; staging: Directory };
type PendingProviderCopy = { next: Staged; previous?: ProviderSkillCopy };
type PlacementCopies = { root: Directory; provider: Provider; names: string[] };
type ProviderTransaction = AliasTransaction & { provider: Provider; names?: string[];
  pending?: Record<string, ProviderSkillLink>; copies?: Record<string, PendingProviderCopy> };
type Journal = { receipt: SkillInstallReceipt; project: string; base: Directory; owner: Directory; staging: Directory; staged: Staged[];
  preparing?: SkillShareEntry[]; source?: Source; updates?: Record<string, PriorCopy>; replacements?: string[]; removing?: ManagedSkill;
  placements?: ProviderTransaction[]; unchangedForPlacements?: SkillShareEntry[]; removingPlacements?: AliasTransaction[] };
type LegacyManaged = ManagedSkill & { claude?: ProviderSkillPlacement[] };
type LegacyTransaction = Omit<ProviderTransaction, "provider"> & { unchanged: SkillShareEntry[] };
type LegacyJournal = Omit<Journal, "receipt" | "removing"> & {
  receipt: Omit<SkillInstallReceipt, "skills"> & { skills: (SkillInstallReceipt["skills"][number] & {
    claude?: Omit<SkillProviderReceipt, "id" | "label">[] })[] };
  removing?: LegacyManaged;
  claude?: LegacyTransaction; existingClaudeCopies?: LegacyTransaction[]; removingClaude?: AliasTransaction[];
};
const claudeProvider = { id: "claude-code", label: "Claude Code" };
function normalizeManaged({ claude, ...record }: LegacyManaged): ManagedSkill {
  return claude ? { ...record, placements: claude.map(item => ({ ...item, provider: claudeProvider })) } : record;
}
function placementDirectories(record: ManagedSkill) {
  return record.placements?.map(({ provider, root }) => ({ ...provider, directory: root.path }));
}
const journalBudget = 8 * 1024 * 1024;
const payloadBudget = 46 * 1024 * 1024;

async function metadata(file: string) {
  return lstat(file, { bigint: true }).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
}

async function directory(file: string): Promise<Directory | null> {
  const stat = await metadata(file);
  if (!stat) return null;
  if (!stat.isDirectory() || await realpath(file) !== file) throw Error("技能安装路径含有链接或不是目录。");
  return { path: file, identity: `${stat.dev}:${stat.ino}` };
}

async function ensureDirectory(file: string): Promise<Directory> {
  await mkdir(file, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
  const result = await directory(file);
  if (!result) throw Error("技能安装目录不可用。");
  return result;
}

async function ensurePlacementDirectory(file: string): Promise<Directory> {
  const existing = await directory(file);
  if (existing) return existing;
  await ensurePlacementDirectory(path.dirname(file));
  return ensureDirectory(file);
}

async function syncDirectory(folder: string) {
  // Windows 的目录句柄不支持 FlushFileBuffers。暂存文件与日志仍单独同步。
  if (process.platform === "win32") return;
  const handle = await open(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await handle.sync(); }
  finally { await handle.close(); }
}

async function checkTree(root: string, entry: SkillShareEntry, sync = false,
  copy?: (relative: string, bytes: Buffer, executable: boolean) => Promise<void>) {
  const files = new Map(entry.files.map(file => [file.path, file]));
  const directories = new Set<string>();
  for (const name of files.keys()) {
    for (let next = name.indexOf("/"); next >= 0; next = name.indexOf("/", next + 1)) directories.add(name.slice(0, next));
  }
  async function read(folder: string, prefix: string) {
    for (const item of await readdir(folder, { withFileTypes: true })) {
      const relative = prefix + item.name.normalize("NFC");
      const location = path.join(folder, item.name);
      if (item.isDirectory() && directories.delete(relative)) {
        await read(location, relative + "/");
        continue;
      }
      const wanted = files.get(relative);
      if (!wanted || !item.isFile()) throw Error("技能安装目录中含有额外项。");
      const observed = await metadata(location);
      if (!observed?.isFile() || observed.nlink !== 1n) throw Error("技能安装文件身份不一致。");
      const file = await open(location, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat({ bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n || stat.dev !== observed.dev || stat.ino !== observed.ino || stat.size !== BigInt(wanted.size) ||
            (process.platform !== "win32" && Boolean(stat.mode & 0o111n) !== wanted.executable)) {
          throw Error("技能安装文件属性不一致。");
        }
        const content = Buffer.alloc(wanted.size + 1);
        const { bytesRead } = await file.readv([content], 0);
        if (bytesRead !== wanted.size || createHash("sha256").update(content.subarray(0, bytesRead)).digest("hex") !== wanted.sha256) {
          throw Error("技能安装文件摘要不一致。");
        }
        if (copy) await copy(relative, content.subarray(0, bytesRead), wanted.executable);
      } finally { await file.close(); }
      files.delete(relative);
    }
    if (sync) await syncDirectory(folder);
  }
  await read(root, "");
  if (files.size || directories.size) throw Error("技能安装文件尚未写全。");
}

async function hasAlternateSpelling(target: string, name: string) {
  const entries = await readdir(target).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  return entries.some(entry => entry !== name && entry.toLowerCase() === name);
}

async function currentState(target: string, skill: SkillShareEntry): Promise<SkillInstallPlan["skills"][number]["state"]> {
  if (await hasAlternateSpelling(target, skill.name)) return "conflict";
  const location = path.join(target, skill.name);
  const found = await metadata(location);
  if (!found) return "new";
  if (!found.isDirectory()) return "conflict";
  try {
    await checkTree(location, skill);
    const after = await metadata(location);
    return after?.dev === found.dev && after.ino === found.ino ? "unchanged" : "conflict";
  } catch { return "conflict"; }
}

async function matchesTree(file: string, skill: SkillShareEntry, identity: string) {
  try {
    if ((await directory(file))?.identity !== identity) return false;
    await checkTree(file, skill);
    return (await directory(file))?.identity === identity;
  } catch { return false; }
}

async function matchesPrior(file: string, previous: PriorCopy) {
  if ("entry" in previous) return matchesTree(file, previous.entry, previous.skill_identity);
  const current = await snapshotLocalSkill(file).catch(() => null);
  return current?.identity === previous.skill_identity && current.digest === previous.snapshot.digest;
}

export class SkillShareInstall {
  #prepared?: Prepared;
  #removal?: PreparedRemoval;

  constructor(private options: {
    journal: string; recovery: RecoveryStore; reception: SkillShareReception; home: string;
    projects: () => Project[];
    providerEnvironment?: () => Promise<SkillProviderEnvironment>;
    createProviderLink?: Parameters<typeof placeProviderSkill>[6];
    exchangeWithoutSwap?: boolean;
    publish: (input: Record<string, unknown>) => Promise<{ published: boolean }>;
  }) {}

  async request(input: Record<string, unknown>) {
    if (input.method === "install_targets") return this.#targets();
    if (input.method === "install_managed") return this.#listManaged();
    if (input.method === "install_status") {
      const journal = await this.#readJournal();
      return journal?.receipt ?? null;
    }
    const root = path.dirname(this.options.journal);
    await mkdir(root, { recursive: true, mode: 0o700 });
    return withLocalStoreLock(path.join(root, "install-lock.sqlite"), () => this.#request(input));
  }

  async #targets(): Promise<SkillInstallTarget[]> {
    if (!["darwin", "linux", "win32"].includes(process.platform)) return [];
    const { available } = await this.#providerEnvironment();
    return [{ id: "home", label: "本机用户", providers: skillProviderChoices(true, available) },
      ...this.options.projects().map(({ id, label }) => ({ id: "project:" + id, label, providers: skillProviderChoices(false, available) }))];
  }

  #providerEnvironment() {
    return this.options.providerEnvironment?.() ?? Promise.resolve({ available: new Set<string>(), env: {} });
  }

  async #base(project: string) {
    const configured = project === "home" ? this.options.home : this.options.projects().find(({ id }) => "project:" + id === project)?.root;
    if (!configured || !path.isAbsolute(configured)) throw Error("技能安装范围不可用。");
    const result = await directory(await realpath(configured));
    if (!result) throw Error("技能安装范围不可用。");
    return result;
  }

  async #readJournal(): Promise<Journal | null> {
    const saved = await this.options.recovery.read(this.options.journal) as LegacyJournal | null;
    if (!saved) return null;
    const { receipt, removing, claude, existingClaudeCopies, removingClaude, ...record } = saved;
    const legacy = [...(claude ? [claude] : []), ...(existingClaudeCopies ?? [])];
    return { ...record, receipt: { ...receipt, skills: receipt.skills.map(({ claude: results, ...row }) =>
      results ? { ...row, placements: results.map(result => ({ ...claudeProvider, ...result })) } : row) },
      ...(removing ? { removing: normalizeManaged(removing) } : {}),
      ...(legacy.length ? { placements: legacy.map(({ unchanged: _unchanged, ...item }) => ({ ...item, provider: claudeProvider })),
        unchangedForPlacements: claude?.unchanged } : {}),
      ...(removingClaude ? { removingPlacements: removingClaude } : {}) };
  }

  async #aliasStaging(root: Directory, id: string): Promise<AliasTransaction> {
    const parent = path.dirname(root.path);
    const staging = await ensureDirectory(path.join(parent, ".hetu-install-" + id));
    await syncDirectory(parent);
    return { root, staging };
  }

  #managedRoot() {
    return path.join(path.dirname(this.options.journal), "receipts");
  }

  #managedId(root: string, name: string) {
    return createHash("sha256").update(path.join(root, name)).digest("hex");
  }

  async #managed(id: string) {
    if (!/^[a-f\d]{64}$/.test(id)) return null;
    const record = await this.options.recovery.read(path.join(this.#managedRoot(), id + ".json")) as LegacyManaged | null;
    return record && this.#managedId(record.owner.path, record.entry.name) === id ? normalizeManaged(record) : null;
  }

  async #managedState(managed: ManagedSkill): Promise<ManagedSkillInstall["state"]> {
    const base = await this.#base(managed.project).catch(() => null);
    if (!base || path.join(base.path, ".agents", "skills") !== managed.owner.path) return "unavailable";
    const owner = await directory(managed.owner.path).catch(() => null);
    if (owner?.identity !== managed.owner.identity) return owner ? "unavailable" : "missing";
    const installed = path.join(owner.path, managed.entry.name);
    if (!await metadata(installed)) return "missing";
    return await matchesTree(installed, managed.entry, managed.skill_identity) ? "unchanged" : "modified";
  }

  async #listManaged() {
    const files = await readdir(this.#managedRoot()).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    const rows: ManagedSkillInstall[] = [];
    for (const file of files.filter(file => /^[a-f\d]{64}\.json$/.test(file)).sort().slice(0, 2048)) {
      const id = path.basename(file, ".json");
      const managed = await this.#managed(id);
      if (managed) rows.push({ id, name: managed.entry.name, package_name: managed.source.package_name,
        version_id: managed.source.version_id, directory: managed.owner.path, state: await this.#managedState(managed),
        ...(managed.placements?.length ? { placements: placementDirectories(managed) } : {}) });
    }
    return rows.sort((left, right) => left.name.localeCompare(right.name) || left.directory.localeCompare(right.directory));
  }

  async #prepare(input: Record<string, unknown>) {
    this.#prepared = undefined;
    const { review_id, target_id, selected, claude, providers = claude ? ["claude-code"] : [] } = input;
    if (typeof review_id !== "string" || typeof target_id !== "string" ||
        (claude !== undefined && typeof claude !== "boolean") ||
        (claude !== undefined && input.providers !== undefined) ||
        !Array.isArray(providers) || providers.length > 12 || providers.some(id => typeof id !== "string") ||
        new Set(providers).size !== providers.length ||
        !Array.isArray(selected) || !selected.length || new Set(selected).size !== selected.length) throw Error("请选择要安装的技能及位置。");
    const { preview } = this.options.reception.fixed(review_id);
    const skills = preview.skills.filter(skill => selected.includes(skill.name));
    if (skills.length !== selected.length) throw Error("所选技能不在当前接收预览中。");
    const base = await this.#base(target_id);
    const agents = path.join(base.path, ".agents");
    await directory(agents);
    const destination = path.join(agents, "skills");
    const owner = await directory(destination);
    const environment = providers.length ? await this.#providerEnvironment() : undefined;
    const placements: SkillProviderDirectory[] = [];
    const placementRoots = new Map<string, Directory | null>();
    const normalized = (file: string) => process.platform === "linux" ? file : file.toLowerCase();
    const claimed = new Set([normalized(destination)]);
    for (const id of providers) {
      const placement = await skillProviderRoot(id, base.path, target_id === "home", environment!);
      const key = normalized(placement.directory);
      if (claimed.has(key)) throw Error("技能安装目录重复，请选择不同的引擎配置目录。");
      claimed.add(key);
      placementRoots.set(id, await directory(placement.directory));
      placements.push(placement);
    }
    const labels: SkillInstallPlan["skills"] = [];
    const updates: Record<string, PriorCopy> = Object.create(null);
    const copies = new Map<string, PlacementCopies>();
    for (const skill of skills) {
      const state = await currentState(destination, skill);
      const row: SkillInstallPlan["skills"][number] = { name: skill.name, state };
      labels.push(row);
      if (state !== "conflict" || !owner || await hasAlternateSpelling(destination, skill.name)) continue;
      const location = path.join(destination, skill.name);
      const found = await this.#managed(this.#managedId(owner.path, skill.name));
      const previous = found?.owner.identity === owner.identity ? found : null;
      if (previous?.source.share_id === preview.share_id && await matchesPrior(location, previous)) {
        updates[skill.name] = { entry: previous.entry, skill_identity: previous.skill_identity };
        row.state = "update";
        for (const placement of previous.placements ?? []) {
          if (!("entry" in placement) || placements.some(item => item.directory === placement.root.path)) continue;
          const { root, provider } = placement;
          const recorded = copies.get(root.path);
          if (!recorded) copies.set(root.path, { root, provider, names: [skill.name] });
          else if (recorded.root.identity === root.identity) recorded.names.push(skill.name);
        }
        continue;
      }
      const snapshot = await snapshotLocalSkill(location).catch(() => null);
      if (!snapshot) continue;
      updates[skill.name] = { snapshot, skill_identity: snapshot.identity };
      row.local_copy = { kind: previous ? "modified" : "unmanaged", files: snapshot.files, bytes: snapshot.bytes };
    }
    const view = { plan_id: randomUUID(), directory: destination, skills: labels, ...(placements.length ? { placements } : {}),
      ...(copies.size ? { copy_updates: [...copies.values()].map(({ root, provider }) => ({ ...provider, directory: root.path })) } : {}) };
    this.#prepared = { view, base, owner, project: target_id, review: review_id, updates, placementRoots, copies: [...copies.values()] };
    return structuredClone(view);
  }

  async #write(staging: string, file: string, bytes: Buffer, executable: boolean) {
    const parent = path.dirname(file);
    let folder = staging;
    for (const component of path.relative(staging, parent).split(path.sep)) {
      folder = path.join(folder, component);
      await ensureDirectory(folder);
    }
    if (await metadata(file)) return;
    const temporary = path.join(staging, ".file-" + randomUUID());
    const handle = await open(temporary, "wx", 0o600);
    try {
      try {
        await handle.writeFile(bytes);
        if (executable && process.platform !== "win32") await handle.chmod(0o700);
        await handle.sync();
      } finally { await handle.close(); }
      await link(temporary, file);
    } finally { await unlink(temporary); }
  }

  #save(journal: Journal) {
    return this.options.recovery.write(this.options.journal, journal, journalBudget);
  }

  #payload(operation: string) {
    if (!/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(operation)) throw Error("原技能安装标识无法核对。");
    return path.join(path.dirname(this.options.journal), operation + ".payload.json");
  }

  async #apply(plan: Prepared, replacements: string[]) {
    const { preview, files } = await this.options.reception.checkCurrent(plan.review);
    const base = await this.#base(plan.project);
    if (base.path !== plan.base.path || base.identity !== plan.base.identity) throw Error("安装范围已变化，请重新核对。");
    await directory(path.dirname(plan.view.directory));
    const previous = await directory(plan.view.directory);
    if (previous?.identity !== plan.owner?.identity) throw Error("安装目录已变化，请重新核对。");
    if (replacements.some(name => !plan.view.skills.some(row => row.name === name && row.local_copy))) {
      throw Error("替换项需要在本次预览中逐项核对。");
    }
    const selected = new Set(plan.view.skills.filter(skill => skill.state === "new" || skill.state === "update" ||
      replacements.includes(skill.name)).map(skill => skill.name));
    const unchanged = plan.view.placements?.length ? preview.skills.filter(entry =>
      plan.view.skills.some(row => row.name === entry.name && row.state === "unchanged")) : [];
    if (!selected.size && !unchanged.length) throw Error("所选技能没有待写入项。");
    for (const skill of plan.view.skills) {
      if (skill.state !== "unchanged") continue;
      const entry = preview.skills.find(({ name }) => name === skill.name)!;
      if (await currentState(plan.view.directory, entry) !== "unchanged") throw Error("已有技能已变化，请重新核对。");
    }
    if (plan.view.placements?.length) {
      const environment = await this.#providerEnvironment();
      for (const { id, label, directory: target } of plan.view.placements) {
        const actual = await skillProviderRoot(id, base.path, plan.project === "home", environment);
        const expected = plan.placementRoots.get(id);
        if (target !== actual.directory || (await directory(target))?.identity !== expected?.identity) {
          throw Error(label + " 技能目录已变化，请重新核对。");
        }
      }
    }
    await ensureDirectory(path.dirname(plan.view.directory));
    const owner = await ensureDirectory(plan.view.directory);
    if (previous && owner.identity !== previous.identity) throw Error("安装目录已变化，请重新核对。");
    const operation = plan.view.plan_id;
    const placements: ProviderTransaction[] = [];
    for (const { id, label, directory: target } of plan.view.placements ?? []) {
      const expected = plan.placementRoots.get(id);
      const root = await ensurePlacementDirectory(target);
      if (expected && root.identity !== expected.identity) throw Error(label + " 技能目录已变化，请重新核对。");
      placements.push({ ...await this.#aliasStaging(root, operation), provider: { id, label } });
    }
    for (const { root, provider, names } of plan.copies) {
      const current = await directory(root.path).catch(() => null);
      if (current?.identity === root.identity) {
        placements.push({ ...await this.#aliasStaging(root, operation), provider, names });
      }
    }
    const stagingPath = path.join(path.dirname(owner.path), ".hetu-install-" + operation);
    await mkdir(stagingPath, { mode: 0o700 });
    const staging = (await directory(stagingPath))!;
    const preparing = preview.skills.filter(skill => selected.has(skill.name));
    const source = { share_id: preview.share_id, version_id: preview.version_id, package_name: preview.name, archive_sha256: preview.archive_sha256 };
    const updates = Object.fromEntries(Object.entries(plan.updates).filter(([name]) => selected.has(name)));
    const journal: Journal = { project: plan.project, base, owner, staging, preparing, staged: [], source, updates, replacements,
      placements, unchangedForPlacements: unchanged, receipt: {
      operation_id: operation, package_name: preview.name, version_id: preview.version_id,
      directory: owner.path, state: "pending", skills: plan.view.skills.map(({ name, state }) => {
        const unavailable = plan.copies.filter(placement => placement.names.includes(name) &&
          !placements.some(queued => queued.root.path === placement.root.path));
        return { name, state: selected.has(name) ? "pending" : state as "unchanged" | "conflict",
          ...(unavailable.length ? { placements: unavailable.map(({ root, provider }) =>
            ({ ...provider, directory: root.path, status: "preserved" as const })) } : {}) };
      }),
    } };
    const payload = preparing.map(skill => skill.files.map(file =>
      files.get("skills/" + skill.name + "/" + file.path)!.bytes.toString("base64")));
    const frozen = this.#payload(operation);
    await this.options.recovery.write(frozen, payload, payloadBudget);
    await syncDirectory(path.dirname(frozen));
    await syncDirectory(path.dirname(staging.path));
    await syncDirectory(base.path);
    await this.#save(journal);
    await syncDirectory(path.dirname(this.options.journal));
    this.#prepared = undefined;
    return this.#settle(journal);
  }

  async #stage(journal: Journal, entries: SkillShareEntry[]) {
    const frozen = this.#payload(journal.receipt.operation_id);
    const payload = await this.options.recovery.read(frozen) as string[][] | null;
    if (!Array.isArray(payload) || payload.length !== entries.length) throw Error("本机固定技能文件无法回读。");
    for (const temp of await readdir(journal.staging.path)) {
      if (/^\.file-[a-f0-9-]{36}$/.test(temp)) await unlink(path.join(journal.staging.path, temp));
    }
    for (const [index, entry] of entries.entries()) {
      const skill = journal.receipt.skills.find(row => row.name === entry.name)!;
      const state = await currentState(journal.owner.path, entry);
      const previous = Object.hasOwn(journal.updates ?? {}, entry.name) ? journal.updates![entry.name] : undefined;
      if (previous ? !await matchesPrior(path.join(journal.owner.path, entry.name), previous) : state !== "new") {
        skill.state = state === "unchanged" ? "unchanged" : "conflict";
        continue;
      }
      const root = path.join(journal.staging.path, entry.name);
      const identity = (await ensureDirectory(root)).identity;
      if (!Array.isArray(payload[index]) || payload[index].length !== entry.files.length) throw Error("本机固定技能文件无法回读。");
      for (const [offset, file] of entry.files.entries()) {
        const encoded = payload[index][offset];
        if (typeof encoded !== "string") throw Error("本机固定技能文件无法回读。");
        const bytes = Buffer.from(encoded, "base64");
        if (bytes.length !== file.size || createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
          throw Error("本机固定技能文件摘要不一致。");
        }
        await this.#write(journal.staging.path, path.join(root, file.path), bytes, file.executable);
      }
      await checkTree(root, entry, true);
      journal.staged.push({ entry, identity });
    }
    await syncDirectory(journal.staging.path);
    journal.preparing = undefined;
    await this.#save(journal);
    await syncDirectory(path.dirname(this.options.journal));
    await unlink(frozen).catch(() => {});
  }

  #publish({ owner, staging }: Pick<Journal, "owner" | "staging">, name: string, identity: string,
    replace?: string, retire = false, providerCopy = false, previous?: Directory) {
    return this.options.publish({ directory: owner.path, directory_identity: owner.identity,
      staging: path.basename(staging.path), staging_identity: previous?.identity ?? staging.identity, skill: name, skill_identity: identity,
      ...(previous ? { staging_bucket: "previous" } : {}),
      ...(replace ? { replace_identity: replace } : {}), ...(retire ? { retire: true } : {}),
      ...(providerCopy ? { provider_copy: true } : {}) });
  }

  async #exchange(journal: Journal, staged: Staged, previous: PriorCopy, providerLocation?: Pick<Journal, "owner" | "staging">) {
    const location = providerLocation ?? journal;
    const providerCopy = providerLocation !== undefined;
    if (process.platform === "win32" || this.options.exchangeWithoutSwap) {
      return this.#replaceInSteps(journal, location, staged, previous, providerCopy);
    }
    const { entry, identity } = staged;
    const source = path.join(location.staging.path, entry.name);
    const destination = path.join(location.owner.path, entry.name);
    if ((await directory(destination).catch(() => null))?.identity !== identity) {
      if (await hasAlternateSpelling(location.owner.path, entry.name)) return false;
      if (!await matchesPrior(destination, previous)) return false;
      if (!await matchesTree(source, entry, identity)) throw Error("原安装暂存目录已变化。");
      if (!(await this.#publish(location, entry.name, identity, previous.skill_identity, false, providerCopy)).published) return false;
    }
    if (!await matchesTree(destination, entry, identity)) throw Error("已写入的技能目录无法核对。");
    if (await matchesPrior(source, previous)) return true;
    const displaced = await directory(source);
    if (!displaced || !(await this.#publish(location, entry.name, displaced.identity, identity, false, providerCopy)).published) {
      throw Error("无法恢复原技能，请保留安装进度及已暂存的本机文件。");
    }
    if ((await directory(destination))?.identity !== displaced.identity) throw Error("原技能恢复结果无法核对。");
    return false;
  }

  async #replaceInSteps(journal: Journal, location: Pick<Journal, "owner" | "staging">, staged: Staged, previous: PriorCopy, providerCopy: boolean) {
    const { entry, identity } = staged;
    const { name } = entry;
    const source = path.join(location.staging.path, name);
    const destination = path.join(location.owner.path, name);
    const previousBucket = await ensureDirectory(path.join(location.staging.path, ".previous"));
    await syncDirectory(location.staging.path);
    const retired = path.join(previousBucket.path, name);
    const previouslyRetired = await directory(retired);
    if (!previouslyRetired && !staged.rollback) {
      if (await matchesTree(destination, entry, identity)) throw Error("原技能暂存内容待核对。");
      if (await hasAlternateSpelling(location.owner.path, name) || !await matchesPrior(destination, previous)) return false;
      if (!await matchesTree(source, entry, identity)) throw Error("原安装暂存目录已变化。");
      if (!(await this.#publish(location, name, previous.skill_identity, undefined, true, providerCopy, previousBucket)).published) return false;
    }
    if (!staged.rollback && await matchesTree(destination, entry, identity)) {
      if (!await matchesPrior(retired, previous)) throw Error("原技能暂存内容已变化，请核对后继续。");
      return true;
    }
    if (!await matchesTree(source, entry, identity)) throw Error("原安装暂存目录已变化。");
    if (staged.rollback && !previouslyRetired) {
      if ((await directory(destination))?.identity !== previous.skill_identity) throw Error("原技能恢复结果待核对。");
      return false;
    }
    if (await metadata(destination) || await hasAlternateSpelling(location.owner.path, name)) {
      throw Error("原位置已有新内容，已保留暂存的本机技能。");
    }
    if ((await directory(retired))?.identity !== previous.skill_identity) throw Error("原技能暂存目录已变化。");
    if (previouslyRetired || staged.rollback || !await matchesPrior(retired, previous)) {
      if (!staged.rollback) {
        staged.rollback = true;
        await this.#save(journal);
        await syncDirectory(path.dirname(this.options.journal));
      }
      if (!(await this.#publish(location, name, previous.skill_identity, undefined, false, providerCopy, previousBucket)).published ||
          (await directory(destination))?.identity !== previous.skill_identity) {
        throw Error("原技能恢复结果待核对。");
      }
      return false;
    }
    if (!(await this.#publish(location, name, identity, undefined, false, providerCopy)).published) {
      throw Error("技能发布结果待核对，已保留暂存的本机技能。");
    }
    if (!await matchesTree(destination, entry, identity) || !await matchesPrior(retired, previous)) {
      throw Error("更新后的技能内容待核对。");
    }
    return true;
  }

  async #record(journal: Journal, { entry, identity }: Staged) {
    if (!journal.source) return;
    const id = this.#managedId(journal.owner.path, entry.name);
    const previous = await this.#managed(id);
    const record: ManagedSkill = { source: journal.source, entry, owner: journal.owner, project: journal.project,
      skill_identity: identity, operation_id: journal.receipt.operation_id,
      ...(previous?.owner.identity === journal.owner.identity && previous.placements?.length ? { placements: previous.placements } : {}) };
    await this.#writeManaged(id, record);
  }

  async #writeManaged(id: string, record: ManagedSkill) {
    const file = path.join(this.#managedRoot(), id + ".json");
    await this.options.recovery.write(file, record, journalBudget);
    await syncDirectory(path.dirname(file));
    await syncDirectory(path.dirname(this.options.journal));
  }

  async #placeProviderCopy(journal: Journal, transaction: ProviderTransaction, record: ManagedSkill, canonical: string,
    previous?: ProviderSkillCopy) {
    const { entry } = record;
    const location = { owner: transaction.root, staging: transaction.staging };
    const destination = path.join(location.owner.path, entry.name);
    const source = path.join(location.staging.path, entry.name);
    const copies = transaction.copies;
    let pending = copies && Object.hasOwn(copies, entry.name) ? copies[entry.name] : undefined;
    if (!pending) {
      if (await metadata(destination)) {
        if (!previous || !await matchesTree(destination, previous.entry, previous.identity)) return { status: "preserved" } as const;
        if (await matchesTree(destination, entry, previous.identity)) return { status: "existing-copy" } as const;
      } else previous = undefined;
      for (const file of await readdir(location.staging.path)) {
        if (/^\.file-[a-f0-9-]{36}$/.test(file)) await unlink(path.join(location.staging.path, file));
      }
      const root = await ensureDirectory(source);
      await checkTree(canonical, entry, false, (relative, bytes, executable) =>
        this.#write(location.staging.path, path.join(source, relative), bytes, executable));
      await checkTree(source, entry, true);
      pending = { next: { entry, identity: root.identity }, previous };
      transaction.copies = { ...copies, [entry.name]: pending };
      await syncDirectory(location.staging.path);
      await this.#save(journal);
      await syncDirectory(path.dirname(this.options.journal));
    }
    const { next } = pending;
    if (pending.previous) {
      if (!await this.#exchange(journal, next, { entry: pending.previous.entry, skill_identity: pending.previous.identity }, location)) {
        return { status: "preserved" } as const;
      }
    } else if ((await directory(destination).catch(() => null))?.identity !== next.identity) {
      if (await metadata(destination) || await hasAlternateSpelling(location.owner.path, entry.name)) return { status: "preserved" } as const;
      if (!await matchesTree(source, next.entry, next.identity)) throw Error(transaction.provider.label + " 技能暂存副本已变化。");
      if (!(await this.#publish(location, entry.name, next.identity, undefined, false, true)).published) return { status: "preserved" } as const;
    }
    if (!await matchesTree(destination, next.entry, next.identity)) throw Error(transaction.provider.label + " 技能副本已变化，请继续核对原安装操作。");
    return { status: "copied", owned: { root: transaction.root, identity: next.identity, entry: next.entry } } as const;
  }

  async #settlePlacement(journal: Journal, transaction: ProviderTransaction) {
    if ((await directory(transaction.root.path))?.identity !== transaction.root.identity ||
        (await directory(transaction.staging.path))?.identity !== transaction.staging.identity) throw Error(transaction.provider.label + " 技能目录已变化。");
    for (const row of journal.receipt.skills) {
      if (row.state === "conflict" || row.state === "restored" || (transaction.names && !transaction.names.includes(row.name)) ||
          row.placements?.some(placement => placement.directory === transaction.root.path)) continue;
      const canonical = path.join(journal.owner.path, row.name);
      const id = this.#managedId(journal.owner.path, row.name);
      let record = await this.#managed(id);
      const verified = journal.unchangedForPlacements?.find(item => item.name === row.name);
      if (verified) {
        const identity = (await directory(canonical))?.identity;
        if (!identity || !await matchesTree(canonical, verified, identity)) {
          row.state = "conflict";
          continue;
        }
        if (!record && journal.source) record = { source: journal.source, entry: verified, owner: journal.owner,
          project: journal.project, skill_identity: identity, operation_id: journal.receipt.operation_id };
      }
      if (!record || record.owner.identity !== journal.owner.identity || !await matchesTree(canonical, record.entry, record.skill_identity)) {
        row.placements = [...(row.placements ?? []), { ...transaction.provider, directory: transaction.root.path, status: "preserved" }];
        continue;
      }
      const pending = transaction.pending;
      const previous = record.placements?.find(placement => placement.root.path === transaction.root.path && placement.root.identity === transaction.root.identity);
      const copy = previous && "entry" in previous ? previous : undefined;
      const result = await hasAlternateSpelling(transaction.root.path, row.name)
        ? { status: "preserved" as const }
        : copy || (transaction.copies && Object.hasOwn(transaction.copies, row.name))
        ? await this.#placeProviderCopy(journal, transaction, record, canonical, copy)
        : await placeProviderSkill(transaction.root, transaction.staging.path, canonical, row.name,
          pending && Object.hasOwn(pending, row.name) ? pending[row.name] : undefined, async placement => {
            transaction.pending = { ...pending, [row.name]: placement };
            await syncDirectory(transaction.staging.path);
            await this.#save(journal);
            await syncDirectory(path.dirname(this.options.journal));
            return this.options.publish({ directory: transaction.root.path, directory_identity: transaction.root.identity,
              staging: path.basename(transaction.staging.path), staging_identity: transaction.staging.identity,
              skill: row.name, skill_identity: placement.identity, alias: true });
          }, this.options.createProviderLink);
      const placed = result.status === "copy-required" ? await this.#placeProviderCopy(journal, transaction, record, canonical) : result;
      if (placed.status === "linked" || placed.status === "copied") {
        record.placements = [...(record.placements ?? []).filter(placement => placement.root.path !== transaction.root.path), { ...placed.owned, provider: transaction.provider }];
        await syncDirectory(transaction.root.path);
        await syncDirectory(transaction.staging.path);
        await this.#writeManaged(id, record);
      }
      row.placements = [...(row.placements ?? []), { ...transaction.provider, directory: transaction.root.path, status: placed.status }];
      await this.#save(journal);
    }
  }

  async #settle(journal: Journal) {
    if (journal.receipt.state === "finished") return journal.receipt;
    const { owner, staging, receipt } = journal;
    const base = await this.#base(journal.project);
    if (base.path !== journal.base.path || base.identity !== journal.base.identity ||
        (await directory(owner.path))?.identity !== owner.identity || (await directory(staging.path))?.identity !== staging.identity) {
      throw Error("原安装目录已变化，保留安装进度。");
    }
    if (journal.removing) return this.#settleRemove(journal, journal.removing);
    if (journal.preparing) await this.#stage(journal, journal.preparing);
    for (const skill of receipt.skills) {
      if (skill.state !== "pending") continue;
      const staged = journal.staged.find(({ entry }) => entry.name === skill.name)!;
      const { entry, identity } = staged;
      const previous = Object.hasOwn(journal.updates ?? {}, skill.name) ? journal.updates![skill.name] : undefined;
      if (previous) {
        const updated = await this.#exchange(journal, staged, previous);
        if (updated) await this.#record(journal, staged);
        if (updated) skill.state = "snapshot" in previous ? "replaced" : "updated";
        else skill.state = staged.rollback && await matchesPrior(path.join(owner.path, entry.name), previous) ? "restored" : "conflict";
        await this.#save(journal);
        continue;
      }
      const source = path.join(staging.path, skill.name);
      const destination = path.join(owner.path, skill.name);
      const installed = await metadata(destination);
      if (installed && `${installed.dev}:${installed.ino}` !== identity) {
        skill.state = "conflict";
      } else {
        if (!installed) {
          if ((await directory(source))?.identity !== identity) throw Error("原安装暂存目录已变化。");
          await checkTree(source, entry);
          const result = await this.#publish(journal, skill.name, identity);
          if (result.published === false) {
            skill.state = "conflict";
            await this.#save(journal);
            continue;
          }
        }
        if ((await directory(destination))?.identity !== identity) throw Error("已写入的技能目录无法核对。");
        await checkTree(destination, entry);
        await this.#record(journal, staged);
        skill.state = "installed";
      }
      await this.#save(journal);
    }
    for (const location of journal.placements ?? []) await this.#settlePlacement(journal, location);
    receipt.state = "finished";
    journal.staged = [];
    journal.updates = undefined;
    journal.unchangedForPlacements = undefined;
    await this.#save(journal);
    await syncDirectory(path.dirname(this.options.journal));
    await unlink(this.#payload(receipt.operation_id)).catch(() => {});
    await this.#clean(staging).catch(() => {});
    for (const location of journal.placements ?? []) await this.#clean(location.staging).catch(() => {});
    return receipt;
  }

  async #clean(staging: Directory) {
    if ((await directory(staging.path))?.identity === staging.identity) await rm(staging.path, { recursive: true });
  }

  async #prepareRemove(id: string) {
    this.#removal = undefined;
    const managed = await this.#managed(id);
    if (!managed || await this.#managedState(managed) !== "unchanged") throw Error("需要核对原技能和目录状态。");
    const plan = { plan_id: randomUUID(), name: managed.entry.name, directory: managed.owner.path,
      ...(managed.placements?.length ? { placements: placementDirectories(managed) } : {}) };
    this.#removal = { id, plan, managed };
    return structuredClone(plan);
  }

  async #applyRemove({ id, plan, managed }: PreparedRemoval) {
    if ((await this.#managed(id))?.operation_id !== managed.operation_id || await this.#managedState(managed) !== "unchanged") {
      throw Error("原技能已变化，请重新核对。");
    }
    const base = await this.#base(managed.project);
    const owner = managed.owner;
    const stagingPath = path.join(path.dirname(owner.path), ".hetu-install-" + plan.plan_id);
    await mkdir(stagingPath, { mode: 0o700 });
    const staging = (await directory(stagingPath))!;
    const receipt: SkillInstallReceipt = { operation_id: plan.plan_id, package_name: managed.source.package_name,
      version_id: managed.source.version_id, directory: owner.path, state: "pending", action: "remove",
      skills: [{ name: managed.entry.name, state: "pending" }] };
    const removingPlacements: NonNullable<Journal["removingPlacements"]> = [];
    for (const placement of managed.placements ?? []) {
      const root = await directory(placement.root.path).catch(() => null);
      if (root?.identity === placement.root.identity) removingPlacements.push(await this.#aliasStaging(root, plan.plan_id));
    }
    const journal: Journal = { receipt, project: managed.project, base, owner, staging, staged: [], removing: managed, removingPlacements };
    await syncDirectory(path.dirname(staging.path));
    await this.#save(journal);
    await syncDirectory(path.dirname(this.options.journal));
    this.#removal = undefined;
    return this.#settle(journal);
  }

  async #settleRemove(journal: Journal, managed: ManagedSkill) {
    const { entry, skill_identity } = managed;
    const destination = path.join(journal.owner.path, entry.name);
    const retired = path.join(journal.staging.path, entry.name);
    let removed = false;
    if (!await metadata(retired) && await matchesTree(destination, entry, skill_identity)) {
      await this.#publish(journal, entry.name, skill_identity, undefined, true);
    }
    const staged = await directory(retired);
    if (staged) {
      if (await matchesTree(retired, entry, skill_identity)) {
        removed = true;
        await this.#retirePlacements(journal, managed);
        const id = this.#managedId(journal.owner.path, entry.name);
        await unlink(path.join(this.#managedRoot(), id + ".json")).catch(error => { if (error.code !== "ENOENT") throw error; });
        await syncDirectory(this.#managedRoot());
      } else if (!(await this.#publish(journal, entry.name, staged.identity)).published) {
        throw Error("原路径已有新内容，已保留暂存的本机技能。");
      }
    }
    journal.receipt.state = "finished";
    journal.receipt.skills[0].state = removed ? "removed" : "conflict";
    journal.removing = undefined;
    await this.#save(journal);
    await syncDirectory(path.dirname(this.options.journal));
    await this.#clean(journal.staging).catch(() => {});
    for (const transaction of journal.removingPlacements ?? []) await this.#clean(transaction.staging).catch(() => {});
    return journal.receipt;
  }

  async #retirePlacements(journal: Journal, managed: ManagedSkill) {
    const row = journal.receipt.skills[0];
    const name = managed.entry.name;
    row.placements = [];
    for (const placement of managed.placements ?? []) {
      const alias = journal.removingPlacements?.find(item => item.root.path === placement.root.path);
      const result: NonNullable<typeof row.placements>[number] = { ...placement.provider, directory: placement.root.path, status: "preserved" };
      row.placements.push(result);
      if (!alias || (await directory(alias.root.path))?.identity !== alias.root.identity ||
          (await directory(alias.staging.path))?.identity !== alias.staging.identity) continue;
      const source = path.join(alias.root.path, name);
      const retired = path.join(alias.staging.path, name);
      if ("entry" in placement) {
        const location = { owner: alias.root, staging: alias.staging };
        if (!await metadata(retired) && await matchesTree(source, placement.entry, placement.identity)) {
          await this.#publish(location, name, placement.identity, undefined, true, true);
        }
        const displaced = await directory(retired);
        if (displaced && !await matchesTree(retired, placement.entry, placement.identity)) {
          if (!(await this.#publish(location, name, displaced.identity, undefined, false, true)).published) {
            throw Error(placement.provider.label + " 原位置已有新内容，已保留暂存的副本。");
          }
        } else if (displaced || !await metadata(source)) result.status = "removed";
        continue;
      }
      if (sameSkillLink(await observeSkillLink(source), placement) && !(await observeSkillLink(retired))) {
        await this.options.publish({ directory: alias.root.path, directory_identity: alias.root.identity,
          staging: path.basename(alias.staging.path), staging_identity: alias.staging.identity,
          skill: name, skill_identity: placement.identity, retire: true, alias: true });
      }
      const moved = await observeSkillLink(retired);
      if (moved && !sameSkillLink(moved, placement)) throw Error(placement.provider.label + " 暂存链接已变化，请继续核对原移除操作。");
      if (moved || !await observeSkillLink(source)) result.status = "removed";
    }
    if (!row.placements.length) delete row.placements;
  }

  async #request(input: Record<string, unknown>) {
    const journal = await this.#readJournal();
    if (input.method === "install_apply") {
      const replacements = input.replace ?? [];
      if (!Array.isArray(replacements) || replacements.length > 512 || replacements.some(name => typeof name !== "string") ||
          new Set(replacements).size !== replacements.length) throw Error("替换项无效。");
      const selected: string[] = [...replacements].sort();
      if (journal && input.plan_id === journal.receipt.operation_id && journal.receipt.action !== "remove") {
        if (JSON.stringify(selected) !== JSON.stringify(journal.replacements ?? [])) throw Error("原安装决定已固定。");
        return journal.receipt;
      }
      if (journal?.receipt.state !== "pending" && this.#prepared && input.plan_id === this.#prepared.view.plan_id) {
        return this.#apply(this.#prepared, selected);
      }
    }
    if (input.method === "install_resume" && journal && input.operation_id === journal.receipt.operation_id) return this.#settle(journal);
    if (input.method === "install_remove_apply" && journal?.receipt.action === "remove" && input.plan_id === journal.receipt.operation_id) return journal.receipt;
    if (journal?.receipt.state === "pending") throw Error("请先继续原技能安装操作。");
    if (input.method === "install_prepare") return this.#prepare(input);
    if (input.method === "install_remove_prepare" && typeof input.id === "string") return this.#prepareRemove(input.id);
    if (input.method === "install_remove_apply" && this.#removal && input.plan_id === this.#removal.plan.plan_id) return this.#applyRemove(this.#removal);
    throw Error("请先核对原技能安装计划。");
  }
}
