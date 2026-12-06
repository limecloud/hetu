import { lstat, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fixedRuntimeName, pidAlive, stagingRuntimePid } from "./pty-host-protocol.ts";
import { releasePtyMachineRuntime } from "./pty-machine-runtime.ts";
import { atomicJson } from "./session-storage.ts";

type RuntimeOwner = "codex" | "pty";
const ownerFiles = ["codex-owner.json", "pty-owner.json"] as const;
const maxGroups = 64;
const validPid = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 2;
const groupAlive = (pid: number) => pidAlive(pid) || pidAlive(-pid);

export type ReserveRuntimeProcess = () => Promise<(pid: number | undefined) => Promise<void>>;

export function assignDesktopRuntime(directory: string, owner: RuntimeOwner, pid: number) {
  if (!validPid(pid)) throw Error("桌面运行时归属无法核对。");
  return atomicJson(path.join(directory, owner + "-owner.json"), { version: 1, pid, pending: 0, groups: [] }, true);
}

export async function trackDesktopRuntime(directory: string, owner: RuntimeOwner) {
  let pending = 0;
  let groups = new Set<number>();
  let closing = false;
  let updates = Promise.resolve();
  const publish = () => atomicJson(path.join(directory, owner + "-owner.json"), {
    version: 1, pid: process.pid, pending, groups: [...groups],
  }, true);
  await publish();

  function update(change: () => Promise<void>) {
    const next = updates.then(change);
    updates = next.catch(() => {});
    return next;
  }
  const reserve: ReserveRuntimeProcess = async () => {
    await update(async () => {
      if (closing) throw Error("原运行时正在退出。");
      groups = new Set([...groups].filter(groupAlive));
      if (pending + groups.size >= maxGroups) throw Error("运行时占用超过核对预算。");
      pending++;
      await publish();
    });
    return pid => update(async () => {
      if (pid !== undefined) {
        if (!validPid(pid)) throw Error("运行时进程组无法核对。");
        groups.add(pid);
      }
      pending--;
      await publish();
    });
  };
  return {
    reserve,
    async close() {
      closing = true;
      await updates;
      return pending === 0 && ![...groups].some(groupAlive);
    },
  };
}

export async function reclaimDesktopRuntimes(profile: string) {
  if (process.platform === "win32") return;
  const root = path.join(profile, "agent-sessions", "pty-hosts");
  const entries = await readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const stager = stagingRuntimePid(entry.name);
      if (stager) {
        if (!pidAlive(stager)) await releasePtyMachineRuntime(profile, entry.name);
        continue;
      }
      if (!fixedRuntimeName.test(entry.name)) continue;
      const files = (await readdir(path.join(root, entry.name))).filter(name => ownerFiles.some(file => file === name));
      if (files.length !== 1) continue;
      const file = path.join(root, entry.name, files[0]);
      const metadata = await lstat(file);
      if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > 2048) continue;
      const { version, pid, pending, groups } = JSON.parse(await readFile(file, "utf8"));
      if (version !== 1 || !validPid(pid) || pending !== 0 || process.pid === pid || pidAlive(pid) ||
          !Array.isArray(groups) || groups.length > maxGroups ||
          groups.some(group => !validPid(group) || groupAlive(group))) continue;
      await releasePtyMachineRuntime(profile, entry.name);
    } catch {
      // 缺少完整退出证明时保留原目录。
    }
  }
}
