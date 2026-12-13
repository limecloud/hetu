import {lstat, readFile, readdir, rm} from "node:fs/promises";
import path from "node:path";
import {fixedRuntimeName, pidAlive, readPtyEndpoint, terminalReleaseId} from "./pty-host-protocol.ts";
import {sessionLeaseName} from "./session-lease.ts";
import {atomicJson} from "./session-storage.ts";

const receiptFile = "broker-owner.json";
const maxTerminals = 64;

export async function terminalReleases(profile: string, runtime: string, records: string[]) {
  if (records.length > maxTerminals) return;
  const suffix=":structured-desktop";
  const leases = new Set(records.flatMap(record => [sessionLeaseName(record), sessionLeaseName(record.endsWith(suffix)?record.slice(0,-suffix.length):record+":pty")]));
  const locks = await readdir(path.join(profile, "agent-sessions", "locks")).catch((error): string[] => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  if (locks.some(name => !leases.has(name))) return;
  const releases: string[] = [];
  for (const record of records) {
    const endpoint = await readPtyEndpoint({profile, record});
    const structured=record.endsWith(suffix);
    if (!endpoint?.runtimeRelease || (structured?!pidAlive(endpoint.hostPid):!endpoint.enginePid) ||
        !locks.includes(sessionLeaseName(structured?record:record+":pty"))) return;
    if (endpoint.runtimeRelease.name === runtime) releases.push(endpoint.runtimeRelease.id);
  }
  return releases;
}

/** 启动前保存占用。并发操作结清后，只登记已能核对的终端使用者。 */
export function machineRuntimeActivity(runtime: string | undefined, terminals: () => Promise<string[] | undefined>) {
  let uses = 0;
  let lastReceipt: string | undefined;
  let closing = false;
  const pending = new Set<Promise<unknown>>();
  let transition = Promise.resolve();
  async function publish(releases: string[] | undefined) {
    if (!runtime) return;
    const receipt = {version: 1, pid: process.pid, idle: releases?.length === 0,
      ...(releases?.length ? {terminals: releases} : {})};
    const encoded = JSON.stringify(receipt);
    if (lastReceipt === encoded) return;
    await atomicJson(path.join(runtime, receiptFile), receipt, true);
    lastReceipt = encoded;
  }
  function update(operation: () => Promise<void>) {
    const next = transition.then(operation);
    transition = next.catch(() => {});
    return next;
  }
  function run<T>(operation: () => Promise<T>): Promise<T> {
    if (closing) return Promise.reject(Error("原会话宿主正在退出。"));
    if (!runtime) return operation();
    const task = (async () => {
      await update(async () => {
        await publish(undefined);
        uses++;
      });
      try { return await operation(); }
      finally {
        await update(async () => {
          if (--uses === 0) await publish(await terminals());
        }).catch(() => {});
      }
    })();
    pending.add(task);
    const settled = () => { pending.delete(task); };
    void task.then(settled, settled);
    return task;
  }
  return {
    run,
    async drain() {
      closing = true;
      await Promise.allSettled(pending);
    },
  };
}

export async function reclaimMachineRuntimes(directory: string, current?: string) {
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    if (!entry.isDirectory() || !fixedRuntimeName.test(entry.name) || entry.name === current) continue;
    const runtime = path.join(directory, entry.name);
    const receipt = path.join(runtime, receiptFile);
    try {
      const metadata = await lstat(receipt);
      if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > 8192) continue;
      const value = JSON.parse(await readFile(receipt, "utf8"));
      if (value?.version !== 1 || !Number.isSafeInteger(value.pid) || value.pid < 2) continue;
      if (pidAlive(value.pid) || process.platform !== "win32" && pidAlive(-value.pid)) continue;
      if (value.idle !== true || value.terminals !== undefined) {
        const releases: unknown = value.terminals;
        if (value.idle !== false || process.platform === "win32" || !Array.isArray(releases) ||
            releases.length < 1 || releases.length > maxTerminals ||
            releases.some(id => typeof id !== "string" || !terminalReleaseId.test(id))) continue;
        const folder = path.join(runtime, "pty-released");
        if (!(await lstat(folder)).isDirectory()) continue;
        const released = await readdir(folder, {withFileTypes: true});
        const markers = new Set(released.filter(marker => marker.isFile()).map(marker => marker.name));
        if (!releases.every(id => markers.has(id))) continue;
      }
      await rm(runtime, {recursive: true});
    } catch {
      // 记录缺失或程序仍锁定时保留目录，供后续核对。
    }
  }
}
