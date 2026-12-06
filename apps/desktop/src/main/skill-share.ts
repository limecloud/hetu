import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import path from "node:path";
import type { SkillShareEntry, SkillShareFile, SkillSharePreview, SkillShareView } from "../shared/skill-share.ts";
import { declaredBotSkill } from "./agent/bot-skills.ts";
import { archiveSkillShare } from "./skill-share-archive.ts";

const ttl = 30 * 60 * 1000;
const bundleLimit = 32 * 1024 * 1024;
const fileLimit = 4 * 1024 * 1024;
const metadata = /^(?:\.ds_store|thumbs\.db|ehthumbs\.db|desktop\.ini|\._.*)$/i;
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const namePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const uuid = /^[0-9a-f-]{36}$/;
const compare = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;
const sha = (input: Uint8Array | string) => createHash("sha256").update(input).digest("hex");

type SnapshotFile = { file: SkillShareFile; bytes: Buffer };
type SnapshotSkill = SkillShareEntry & { snapshot: SnapshotFile[] };
type Candidate = { preview: SkillSharePreview; skills: SnapshotSkill[]; archive: Buffer };

function sameEntry(before: Stats, after: Stats) {
  return before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mode === after.mode && before.nlink === after.nlink &&
    before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
}

function validSegment(name: string) {
  return name === name.normalize("NFC") && Buffer.byteLength(name) <= 255 &&
    !/[:*?"<>|\\\u0000-\u001f]|[ .]$/.test(name) && !reserved.test(name);
}

function asText(bytes: Buffer) {
  if (bytes.includes(0)) return null;
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return null; }
}

async function readFileSnapshot(absolute: string, original: Stats, name: string, budget: number) {
  if (original.size > Math.min(fileLimit, budget)) throw Error("技能文件超过分享容量上限。");
  const handle = await open(absolute, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!sameEntry(original, await handle.stat())) throw Error("技能文件在读取期间变化。");
    const bytes = Buffer.alloc(original.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw Error("技能文件在读取期间变化。");
      offset += bytesRead;
    }
    if (!sameEntry(original, await handle.stat())) throw Error("技能文件在读取期间变化。");
    const decoded = asText(bytes), digest = sha(bytes);
    const executable = process.platform === "win32" ? bytes.subarray(0, 2).toString() === "#!" : !!(original.mode & 0o111);
    const file: SkillShareFile = { path: name, size: bytes.length, executable,
      classification: decoded === null ? "binary" : "text", sha256: digest,
      identity_sha256: decoded !== null && !executable ? sha(decoded.replace(/\r\n?/g, "\n")) : digest };
    return { file, bytes };
  } finally {
    await handle.close();
  }
}

async function snapshotSkill(selected: string, budget: number) {
  const root = await realpath(selected);
  const initial = await lstat(root);
  if (!initial.isDirectory()) throw Error("请选择包含 SKILL.md 的技能文件夹。");
  const entries: [string, Stats][] = [[root, initial]];
  const folded = new Set<string>();
  const snapshot: SnapshotFile[] = [];
  let total = 0, visited = 0;
  async function visit(directory: string, segments: string[]) {
    if (await realpath(directory) !== directory) throw Error("技能目录在读取期间变化。");
    const dir = await opendir(directory);
    for await (const entry of dir) {
      if (++visited > 2048) throw Error("技能目录项过多。");
      const absolute = path.join(directory, entry.name);
      const stats = await lstat(absolute);
      if (stats.isFile() && stats.nlink === 1 && metadata.test(entry.name)) continue;
      const parts = [...segments, entry.name], relative = parts.join("/"), key = relative.toLowerCase();
      if (!validSegment(entry.name) || Buffer.byteLength(relative) > 1024 || parts.length > 16 || folded.has(key)) {
        throw Error("技能包含重复或无法跨平台安装的文件路径。");
      }
      folded.add(key);
      entries.push([absolute, stats]);
      if (stats.isDirectory()) {
        await visit(absolute, parts);
        continue;
      }
      if (!stats.isFile() || stats.nlink !== 1) throw Error("技能内只允许普通文件和目录。");
      if (snapshot.length === 512) throw Error("技能超过 512 个文件。");
      const item = await readFileSnapshot(absolute, stats, relative, budget - total);
      snapshot.push(item);
      total += item.bytes.length;
    }
  }
  await visit(root, []);
  for (const [absolute, original] of entries) {
    if (!sameEntry(original, await lstat(absolute))) throw Error("技能内容在读取期间变化，请重新准备。");
  }
  if (await realpath(selected) !== root) throw Error("选择的技能目录已变化。");
  const declaration = snapshot.find(item => item.file.path === "SKILL.md");
  const descriptor = declaration && declaredBotSkill(asText(declaration.bytes) ?? "");
  if (!descriptor || !namePattern.test(descriptor.name) || reserved.test(descriptor.name)) {
    throw Error("请检查 SKILL.md 的名称和说明。技能名称可使用小写字母、数字和连字符。");
  }
  snapshot.sort((left, right) => compare(left.file.path, right.file.path));
  const files = snapshot.map(item => item.file);
  const digest = sha(JSON.stringify(files.map(({ path, executable, classification, identity_sha256 }) =>
    ({ path, executable, classification, identity_sha256 }))));
  return { skill: { ...descriptor, sha256: digest, files, snapshot }, total };
}

export class SkillShareCandidates {
  #candidates = new Map<string, Candidate>();
  #preparing = false;
  readonly #chooseFolders: () => Promise<string[]>;
  readonly #now: () => number;

  constructor(chooseFolders: () => Promise<string[]>, now = Date.now) {
    this.#chooseFolders = chooseFolders;
    this.#now = now;
  }

  async prepare(input: Record<string, unknown>): Promise<SkillSharePreview | null> {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    const description = typeof input.description === "string" ? input.description.trim() : "";
    if (Object.keys(input).some(key => !["method", "name", "description"].includes(key)) ||
        !namePattern.test(name) || reserved.test(name) || description.length > 4096) {
      throw Error("请填写技能包名称和说明。名称可使用小写字母、数字和连字符。");
    }
    if (this.#preparing) throw Error("正在准备技能分享。");
    for (const [id, item] of this.#candidates) if (item.preview.expires_at <= this.#now()) this.#candidates.delete(id);
    if (this.#candidates.size >= 8) throw Error("请先关闭其他技能预览。");
    this.#preparing = true;
    try {
      const folders = await this.#chooseFolders();
      if (!folders.length) return null;
      if (folders.length > 512) throw Error("技能包最多包含 512 项技能。");
      const skills: SnapshotSkill[] = [];
      const names = new Set<string>();
      let total = 0, manifestBytes = 0;
      for (const folder of folders) {
        const item = await snapshotSkill(folder, bundleLimit - total);
        if (names.has(item.skill.name)) throw Error("技能包内有同名技能。");
        names.add(item.skill.name);
        manifestBytes += Buffer.byteLength(JSON.stringify(item.skill.files));
        if (manifestBytes > 1024 * 1024) throw Error("技能包文件清单超过容量上限。");
        skills.push(item.skill);
        total += item.total;
      }
      skills.sort((left, right) => compare(left.name, right.name));
      const manifest = skills.map(({ snapshot, ...entry }) => entry);
      const identity = { name, description, skills: manifest };
      const digest = sha(JSON.stringify(identity));
      const archive = await archiveSkillShare([
        { path: "hetu-skill-bundle.json", bytes: Buffer.from(JSON.stringify({ schema_version: 1, ...identity, digest })),
          executable: false },
        ...skills.flatMap(skill => skill.snapshot.map(({ file, bytes }) =>
          ({ path: "skills/" + skill.name + "/" + file.path, bytes, executable: file.executable })))
      ]);
      if (archive.length > 40 * 1024 * 1024) throw Error("压缩后的技能包超过分享容量上限。");
      const storedBytes = [...this.#candidates.values()].reduce((sum, item) => sum + item.preview.total_bytes + item.archive.length, 0);
      if (storedBytes + total + archive.length > bundleLimit * 3) throw Error("请先关闭其他技能预览。");
      const preview = { candidate_id: randomUUID(), name, description, digest, skills: manifest, total_bytes: total,
        compressed_bytes: archive.length, archive_sha256: sha(archive), expires_at: this.#now() + ttl };
      this.#candidates.set(preview.candidate_id, { preview, skills, archive });
      return structuredClone(preview);
    } finally { this.#preparing = false; }
  }

  view(input: Record<string, unknown>): SkillShareView {
    const candidate = this.#get(input.candidate_id);
    const item = candidate.skills.find(skill => skill.name === input.skill)?.snapshot.find(file => file.file.path === input.path);
    const offset = input.offset ?? 0;
    if (!item || typeof offset !== "number" || !Number.isInteger(offset) || offset < 0) throw Error("技能文件不在本次预览中。");
    const contents = asText(item.bytes);
    if (contents === null) return { file: { ...item.file }, text: null, offset: 0, next_offset: null };
    if (offset > contents.length) throw Error("技能文件预览位置无效。");
    let end = Math.min(offset + 32 * 1024, contents.length);
    if (end < contents.length && /[\uDC00-\uDFFF]/.test(contents[end])) end--;
    if (offset < contents.length && /[\uDC00-\uDFFF]/.test(contents[offset])) throw Error("技能文件预览位置无效。");
    return { file: { ...item.file }, text: contents.slice(offset, end), offset,
      next_offset: end < contents.length ? end : null };
  }

  release(id: unknown) {
    return { released: typeof id === "string" && uuid.test(id) && this.#candidates.delete(id) };
  }

  archive(id: string, digest: string) {
    return this.publication(id, digest).archive;
  }

  publication(id: string, digest: string) {
    const candidate = this.#get(id);
    if (digest !== candidate.preview.digest) throw Error("技能分享候选已变化。");
    return { preview: structuredClone(candidate.preview), archive: Buffer.from(candidate.archive) };
  }

  #get(id: unknown) {
    const candidate = typeof id === "string" && uuid.test(id) ? this.#candidates.get(id) : undefined;
    if (!candidate || candidate.preview.expires_at <= this.#now()) throw Error("技能分享预览已过期，请重新选择文件夹。");
    return candidate;
  }
}
