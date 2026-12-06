import {withLibraryLock} from "./library-lock.ts";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { sameWork, type WorkRef } from "@hetu/plugin-sdk";
import { RecoveryStore } from "./recovery.ts";

type Registration = {
  path: string;
  workspace_id: string;
  works: { work_ref: WorkRef; title: string; [key:string]:unknown }[];
};
const workKey = (ref: WorkRef) => JSON.stringify([ref.workspace_id, ref.kind, ref.object_id]);
type RemovalConfirmation = {message: string; detail: string; accept: string};
function displayRecord(work: any) {
  return Object.fromEntries(["work_ref","title","author_name","genre","status","archived","chapter_count","created_at","updated_at"]
    .filter(key=>work[key]!==undefined).map(key=>[key,work[key]])) as Registration["works"][number];
}
async function locationMissing(directory: string) {
  try {
    return !(await stat(directory)).isDirectory();
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return true;
    throw error;
  }
}
/** 本机位置登记与名称缓存；作品内容及当前身份每次仍由 Core 核验。 */
export class CreativeLibrary {
  #roots: Registration[] = [];
  #removed = new Set<string>();
  #views: any[] = [];
  #queue: Promise<any> = Promise.resolve();
  constructor(
    private file: string,
    private recovery: RecoveryStore,
    private read: (directory: string) => Promise<any[]>,
  ) {}
  async load(preserveViews = false) {
    const previous = new Map((preserveViews ? this.#views : []).map(work => [workKey(work.work_ref),work]));
    const record: any = await this.recovery.read(this.file);
    if (record === null) { this.#roots=[];this.#views=[];this.#removed.clear();return; }
    if (
      record?.schema_version !== 1 ||
      !Array.isArray(record.roots) ||
      record.roots.length > 1000 ||
      (record.removed !== undefined && (!Array.isArray(record.removed) ||
        record.removed.some((key: unknown) => typeof key !== "string"))) ||
      record.roots.some(
        (item: any) =>
          typeof item?.path !== "string" ||
          !path.isAbsolute(item.path) ||
          typeof item.workspace_id !== "string" ||
          !Array.isArray(item.works) ||
          item.works.some(
            (work: any) =>
              work?.work_ref?.workspace_id !== item.workspace_id ||
              typeof work.title !== "string",
          ),
      )
    )
      throw new Error("创作库位置登记无效，请保留本机记录检查。");
    const normalized = await Promise.all((record.roots as Registration[]).map(async root => ({...root, path: await realpath(root.path).catch(() => root.path)})));
    const roots = new Map<string, Registration>();
    for (const root of normalized) {
      const existing = roots.get(root.path);
      if (existing && existing.workspace_id !== root.workspace_id) throw new Error("同一作品位置登记了不同工作区，请保留记录后检查。");
      if (existing) {
        for (const work of root.works) if (!existing.works.some(item => sameWork(item.work_ref, work.work_ref))) existing.works.push(work);
      } else roots.set(root.path, root);
    }
    this.#roots = [...roots.values()];
    this.#removed = new Set(record.removed);
    this.#views = this.#roots.flatMap((root) =>
      root.works.map((work) => ({
        ...previous.get(workKey(work.work_ref)),
        ...work,
        unavailable: previous.get(workKey(work.work_ref))?.unavailable ?? true,
        error: previous.get(workKey(work.work_ref))?.error ?? "尚未核验作品位置，请刷新创作库。",
      })),
    );
  }
  rows() {
    return this.#views;
  }
  skillProjects(){
    return this.#roots.map(root=>({id:root.workspace_id,label:root.works.map(work=>work.title).join("、")||"未命名项目",root:root.path}));
  }
  #serial<T>(fn: () => Promise<T>) {
    const pending = this.#queue.catch(() => {}).then(() => withLibraryLock(this.file,async () => { await this.load(true); return fn(); }));
    this.#queue = pending;
    return pending;
  }
  #persist(roots = this.#roots, removed = this.#removed) {
    return this.recovery.write(
      this.file,
      { schema_version: 1, roots, ...(removed.size ? {removed: [...removed].sort()} : {}) },
      4 * 1024 * 1024,
    );
  }
  async #register(directory: string, works: any[], reopen = false) {
    const canonical = await realpath(directory);
    if (
      !works.length ||
      works.some(
        (item) =>
          !item.work_ref ||
          item.work_ref.workspace_id !== works[0].work_ref.workspace_id,
      )
    )
      throw new Error("作品目录没有可核验的创作对象。");
    const workspace_id = works[0].work_ref.workspace_id;
    let existing = this.#roots.find((item) => item.path === canonical);
    if (existing && existing.workspace_id !== workspace_id)
      throw new Error("此位置已被另一工作区占用，请保留旧登记并检查作品目录。");
    if (!existing) {
      existing = this.#roots.find(item => item.workspace_id === workspace_id);
      if (existing && !(await locationMissing(existing.path)))
        throw new Error("同一工作区已有可用目录，请打开原登记的位置。");
      if (existing && !existing.works.every(old => works.some(item => sameWork(item.work_ref, old.work_ref))))
        throw new Error("此目录缺少原来登记的作品，请选择完整的工作区。");
    }
    const removed = new Set(this.#removed);
    if (reopen) for (const item of works) removed.delete(workKey(item.work_ref));
    const visible = works.filter(item => !removed.has(workKey(item.work_ref)));
    if (!visible.length) return;
    const registration = {
      path: canonical,
      workspace_id,
      works: visible.map(displayRecord),
    };
    if (!existing && this.#roots.length >= 1000) throw new Error("创作库登记达到本机上限。");
    const roots = existing ? this.#roots.map(root => root === existing ? registration : root) : [...this.#roots, registration];
    await this.#persist(roots, removed);
    this.#roots = roots;
    this.#removed = removed;
    this.#views = [
      ...this.#views.filter(
        (item) => item.work_ref.workspace_id !== workspace_id,
      ),
      ...visible.map((item) => ({ ...item, unavailable: false })),
    ];
  }
  registerOpenedDirectory(directory: string, works: any[], expected?: WorkRef) {
    return this.#serial(async () => {
      if (expected) {
        this.resolve(expected);
        if (!works.some(item => sameWork(item.work_ref, expected)))
          throw new Error("所选目录没有该作品，请检查作品目录后重试。");
      }
      await this.#register(directory, works, expected === undefined);
    });
  }
  async remove(reference: WorkRef, missingOnly: boolean, confirm: (value: RemovalConfirmation) => Promise<boolean>) {
    const registration = () => this.#roots.find(root => root.works.some(work => sameWork(reference, work.work_ref)));
    const original = await this.#serial(async () => {
      const root = registration();
      if (!root) return;
      if (missingOnly && !await locationMissing(root.path)) throw new Error("作品目录已恢复，请刷新创作库。");
      return {path: root.path, title: root.works.find(work => sameWork(reference, work.work_ref))!.title};
    });
    if (!original || !await confirm({
      message: missingOnly ? `清理「${original.title}」的失效登记？` : `从创作库移除「${original.title}」？`,
      detail: "此操作只移除这一项登记。可通过「打开作品」重新登记原目录中的作品。",
      accept: missingOnly ? "清理登记" : "移除登记",
    })) return;
    await this.#serial(async () => {
      const root = registration();
      if (!root) return;
      if (root.path !== original.path || missingOnly && !await locationMissing(root.path))
        throw new Error("作品位置已变化，请刷新创作库。");
      const works = root.works.filter(work => !sameWork(reference, work.work_ref));
      const roots = works.length ? this.#roots.map(item => item === root ? {...root, works} : item) : this.#roots.filter(item => item !== root);
      const removed = new Set(this.#removed).add(workKey(reference));
      await this.#persist(roots, removed);
      this.#roots = roots;
      this.#removed = removed;
      this.#views = this.#views.filter(work => !sameWork(reference, work.work_ref));
    });
  }
  refresh(discovered: { path: string; workspace_id: string }[], reference?: WorkRef) {
    return this.#serial(async () => {
      const selectedPath = reference ? this.resolve(reference) : undefined;
      for (const candidate of discovered) {
        if (
          this.#roots.some(
            (root) => root.workspace_id === candidate.workspace_id,
          )
        )
          continue;
        if (await locationMissing(candidate.path)) continue;
        const works = await this.read(candidate.path);
        if (
          !works.length ||
          works[0].work_ref.workspace_id !== candidate.workspace_id
        )
          throw new Error("Agent 新建作品的真实身份与交接不符。");
        await this.#register(candidate.path, works);
      }
      const refreshed = new Map<string, any[]>();
      const roots = selectedPath ? this.#roots.filter(root => root.path === selectedPath) : this.#roots;
      // 独立工作区只并发读取；身份核验、顺序和单次登记提交保持不变。
      for (let offset = 0; offset < roots.length; offset += 4) {
        const batch = roots.slice(offset, offset + 4);
        const results = await Promise.allSettled(batch.map(async root => {
          if (await locationMissing(root.path)) return null;
          return await this.read(root.path);
        }));
        for (const [index, result] of results.entries()) {
          const root = batch[index];
          try {
            if (result.status === "rejected") throw result.reason;
            const works = result.value;
            if (works === null) {
              refreshed.set(root.path, root.works.map(item => ({
                ...item, unavailable: true, location_missing: true, error: "找不到作品目录。",
              })));
              continue;
            }
            if (
              !works.length ||
              works.some(
                (item) => item.work_ref.workspace_id !== root.workspace_id,
              )
            )
              throw new Error("此位置的工作区身份已变化，不能沿旧登记打开。");
            const visible = works.filter(item => !this.#removed.has(workKey(item.work_ref)));
            root.works = visible.map(displayRecord);
            refreshed.set(root.path, visible.map((item) => ({ ...item, unavailable: false })));
          } catch (e) {
            refreshed.set(root.path,
              root.works.map((item) => ({
                ...item,
                unavailable: true,
                error: (e as Error).message,
              })),
            );
          }
        }
      }
      // 局部刷新保留其他位置的既有核验结果；登记文件仍在同一跨进程锁中合并。
      this.#views = this.#roots.flatMap(root => refreshed.get(root.path) ?? this.#views.filter(item => item.work_ref.workspace_id === root.workspace_id));
      await this.#persist();
      return this.#views;
    });
  }
  resolve(reference: WorkRef) {
    const registration = this.#roots.find(
      (root) =>
        root.workspace_id === reference.workspace_id &&
        root.works.some((work) => sameWork(work.work_ref, reference)),
    );
    if (!registration)
      throw new Error("创作对象尚未登记，请先打开或刷新作品。");
    return registration.path;
  }
}
