import { mkdir, readFile, rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { atomicJson } from "./session-storage.ts";
import {originalProcessAlive, pidAlive, validProcessId, windowsStartTime} from "./process-identity.ts";

let ownerTime: Promise<string | undefined> | undefined;
export const sessionLeaseName = (identity: string) => createHash("sha256").update(identity).digest("hex");

/** 只协调河图受管会话。无法证明旧进程退出时不抢占。 */
export class SessionLease {
  #directory: string;
  #nonce = randomUUID();
  #held = false;
  #hostStart?: string;
  get hostStart() { return this.#hostStart; }
  #engineStart?: string;
  #enginePid?: number;
  #pending = Promise.resolve();
  engineTime(pid: number) { return this.#held && this.#enginePid === pid ? this.#engineStart : undefined; }
  get engineStart() { return this.#engineStart; }
  constructor(profile: string, identity: string) {
    this.#directory = path.join(profile, "agent-sessions", "locks", sessionLeaseName(identity));
  }
  async acquire() {
    await mkdir(path.dirname(this.#directory), { recursive: true, mode: 0o700 });
    try { await mkdir(this.#directory, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const recovery = this.#directory + ".recovery";
      try { await mkdir(recovery, { mode: 0o700 }); } catch { throw new Error("另一执行端正在核对旧会话占用，请稍后重试。"); }
      try {
        const previous = JSON.parse(await readFile(path.join(this.#directory, "owner.json"), "utf8").catch(() => "null"));
        if (!previous || typeof previous.nonce !== "string" || !previous.nonce ||
            await originalProcessAlive(previous.owner_pid, previous.owner_start) ||
            previous.engine_pid !== undefined && await originalProcessAlive(previous.engine_pid, previous.engine_start) ||
            previous.engine_group !== undefined && (!validProcessId(previous.engine_group) || previous.engine_group !== previous.engine_pid) ||
            process.platform !== "win32" && previous.engine_pid !== undefined && pidAlive(-previous.engine_pid))
          throw new Error("此会话仍由另一执行端占用，无法确认旧进程退出，请先关闭原会话。");
        await rm(this.#directory, { recursive: true });
        await mkdir(this.#directory, { mode: 0o700 });
      } finally { await rm(recovery, { recursive: true }); }
    }
    this.#held = true;
    this.#hostStart = await (ownerTime ??= windowsStartTime(process.pid));
    await this.update();
  }
  update(enginePid?: number) {
    const write = this.#pending.then(() => this.#write(enginePid));
    this.#pending = write.catch(() => {});
    return write;
  }
  async #write(enginePid?: number) {
    if (!this.#held) throw new Error("会话执行权尚未取得。");
    const file = path.join(this.#directory, "owner.json");
    const owner = { owner_pid: process.pid, owner_start: this.#hostStart, engine_pid: enginePid,
      engine_group: process.platform === "win32" ? undefined : enginePid, nonce: this.#nonce };
    this.#engineStart = undefined;
    this.#enginePid = enginePid;
    await atomicJson(file, owner);
    if (process.platform !== "win32" || enginePid === undefined) return;
    const start = await windowsStartTime(enginePid);
    if (!this.#held) throw new Error("会话执行权已经释放。");
    if (start) await atomicJson(file, {...owner, engine_start: start});
    this.#engineStart = start;
  }
  release() {
    const release = this.#pending.then(() => this.#release());
    this.#pending = release.catch(() => {});
    return release;
  }
  async #release() {
    if (!this.#held) return;
    const record = JSON.parse(await readFile(path.join(this.#directory, "owner.json"), "utf8"));
    if (record.nonce !== this.#nonce) throw new Error("会话执行权已经变化，不能释放其他执行端。");
    await rm(this.#directory, { recursive: true }); this.#held = false;
  }
}
