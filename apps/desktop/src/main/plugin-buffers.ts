import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { WorkRef } from "@hetu/plugin-sdk";
import { withLocalStoreLock } from "./local-store-lock.ts";
import { RecoveryStore } from "./recovery.ts";

type Binding = {work: WorkRef; owner: string; view: string; package_sha256: string};
const desktopLimit = 1024 * 1024;
const appLimit = 8 * desktopLimit;
const sharedLimit = appLimit + 6 * desktopLimit + 1024;
const digest = (key: unknown) => createHash("sha256").update(JSON.stringify(key)).digest("hex");

/** 把恢复记录固定到本机配置与当前视图，并在两宿主之间串行比较与写入。 */
export async function pluginBuffer(
  profile: string,
  binding: Binding,
  surface: "desktop" | "mcp",
  args: readonly unknown[],
  check: () => void,
  recovery: RecoveryStore,
) {
  const {work, owner, view, package_sha256} = binding;
  const {kind, object_id, workspace_id} = work;
  const root = path.join(profile, "plugin-buffers");
  const directory = path.join(root, "shared");
  const file = path.join(directory, digest([workspace_id, kind, object_id, owner, view]) + ".json");
  const [value, expected] = args;
  if (args.length > 2 || args.length === 2 && (value === undefined || expected === undefined))
    throw new Error("恢复稿请求无效。");

  async function readPending(): Promise<unknown[]> {
    const saved = await recovery.read(file);
    if (saved !== null) {
      const state = saved as {pending?: unknown};
      if (!Array.isArray(state.pending) || state.pending.some(item => item === null))
        throw new Error("本机插件恢复记录无法读取，请保留文件后检查。");
      return state.pending;
    }
    // 旧桌面散列取决于 WorkRef 序列化的属性顺序。
    const desktopPaths = [
      {kind, object_id, workspace_id}, {workspace_id, kind, object_id}, {workspace_id, object_id, kind},
      {kind, workspace_id, object_id}, {object_id, kind, workspace_id}, {object_id, workspace_id, kind},
    ]
      .map(ref => path.join(root, digest([ref, owner, view]) + ".json"));
    const paths = [...desktopPaths, path.join(root, workspace_id, object_id, owner, view + ".json")];
    const pending: unknown[] = [];
    for (const original of await Promise.all(paths.map(file => recovery.read(file)))) {
      if (original !== null && !pending.some(value => isDeepStrictEqual(value, original))) pending.push(original);
    }
    return pending;
  }

  function visibleIndex(pending: unknown[]) {
    const samePackage = pending.findIndex(item =>
      (item as {package_sha256?: unknown})?.package_sha256 === package_sha256);
    return samePackage < 0 ? 0 : samePackage;
  }

  check();
  if (value === undefined) {
    const pending = await readPending();
    check();
    return pending[visibleIndex(pending)] ?? null;
  }
  await mkdir(directory, {recursive: true, mode: 0o700});
  return withLocalStoreLock(file + ".sqlite", async () => {
    const pending = await readPending();
    check();
    let index = visibleIndex(pending);
    if (args.length === 2) {
      if (expected === null) {
        if (pending.length) return pending.some(item => isDeepStrictEqual(item, value));
      } else {
        index = pending.findIndex(item => isDeepStrictEqual(item, expected));
        if (index < 0) return value === null && pending.length === 0;
      }
    }
    if (isDeepStrictEqual(pending[index] ?? null, value)) return true;
    if (value === null) pending.splice(index, 1);
    else {
      const bytes = JSON.stringify(value);
      if (bytes === undefined || Buffer.byteLength(bytes) > (surface === "desktop" ? desktopLimit : appLimit))
        throw new Error("恢复稿超过预算或格式无效。");
      pending[index] = value;
    }
    await recovery.write(file, {pending}, sharedLimit);
    return true;
  });
}
