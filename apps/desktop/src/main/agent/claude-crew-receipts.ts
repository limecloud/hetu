import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, writeFile, link, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { parseCrewReport } from "./codex-crew-report.ts";
import type { CrewNote, CrewReport, CrewResourceReceipt } from "../../shared/crew.ts";
import { crewNoteId } from "./crew-mailbox-store.ts";

export type ClaudeCrewSpec = { runtime: string; dispatch_id: string; input_sha256: string };
export type ClaudeCrewContinuation = { dispatch_id: string; predecessor: string };
type Receipt = { session_id: string; prompt_id?: string; at: number; report?: CrewReport; release?: CrewResourceReceipt };
type Slot = "launch" | "start" | "submit" | "stop" | "end" | "paste" | "enter" | "released" | "canceled" | "interrupt" | "interaction";

export const validCrewDispatch = (id: unknown): id is string => typeof id === "string" && /^crew-dispatch-[a-f0-9]{64}$/.test(id);
export const validClaudeResume = (id: unknown): id is string =>
  typeof id === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);

export function validClaudeCrew(value: unknown): value is ClaudeCrewSpec {
  if (!value || typeof value !== "object") return false;
  const { runtime, dispatch_id, input_sha256 } = value as ClaudeCrewSpec;
  return validClaudeResume(runtime) &&
    validCrewDispatch(dispatch_id) &&
    typeof input_sha256 === "string" && /^[a-f0-9]{64}$/.test(input_sha256);
}

export const claudeCrewDigest = (text: string) => createHash("sha256").update(text).digest("hex");
function matchesInput(prompt: string, expected: string) {
  const text = prompt.replace(/\r\n?/g, "\n");
  if (claudeCrewDigest(text) === expected) return true;
  // Claude expands a multiline paste into one native pasted_content block.
  const block = /^\n*<pasted_content id="([a-f0-9]+)">\n([\s\S]+)\n<\/pasted_content id="\1">\n*$/.exec(text);
  return !!block && claudeCrewDigest(block[2]) === expected;
}
export const claudeCrewInput = (task: string) => "请执行以下 Crew 任务。\n\n" + task.replace(/\r\n?/g, "\n").trim() +
  "\n\n执行此 Crew 任务。最后只返回 JSON 对象，outcome 填写 succeeded、failed 或 blocked，summary 写明实际结果和仍需处理的问题。";
export const claudeCrewNotice = (id: string) =>
  "有一条发给当前派发的 Crew 消息。\n\n使用 mcp__hetu_crew__read_inbox 读取原消息。\n\n消息键：" + id;

export class ClaudeCrewReceipts {
  readonly directory: string;
  readonly spec: ClaudeCrewSpec;
  constructor(directory: string, spec: ClaudeCrewSpec) {
    this.directory = directory;
    this.spec = spec;
  }

  attempt(dispatchId: string) {
    if (!validCrewDispatch(dispatchId)) throw Error("原 Claude 派发标识无效。");
    if (dispatchId === this.spec.dispatch_id) return this;
    return new ClaudeCrewReceipts(path.join(this.directory, dispatchId), { ...this.spec, dispatch_id: dispatchId });
  }

  notice(id: string) {
    if (!crewNoteId(id)) throw Error("原 Crew 消息身份无效。");
    return new ClaudeCrewReceipts(path.join(this.directory, "notices", id), this.spec);
  }

  async activeNotice() {
    const id = await this.#readFile("notice-active.json");
    if (id === undefined) return;
    if (!crewNoteId(id)) throw Error("原 Crew 通知记录无法核对。");
    return { id, receipt: this.notice(id) };
  }

  async selectNotice(id: string) {
    const receipt = this.notice(id);
    await this.#replace("notice-active.json", id);
    return receipt;
  }

  async noticeStatus() {
    const active = await this.activeNotice();
    if (!active || !await active.receipt.read("paste") || await active.receipt.read("canceled")) return;
    const submit = await active.receipt.read("submit");
    const stop = await active.receipt.read("stop");
    return { turnId: submit?.prompt_id, since: submit && stop?.prompt_id === submit.prompt_id ? stop?.at : undefined };
  }

  async projectNotice(note: CrewNote): Promise<CrewNote> {
    const attempt = this.notice(note.id);
    if (!await attempt.read("paste")) return note;
    if (await attempt.read("canceled")) return { ...note, delivery: "rejected" };
    const submit = await attempt.read("submit");
    return submit ? { ...note, delivery: "accepted", delivery_turn_id: submit.prompt_id }
      : { ...note, delivery: "checking" };
  }

  resume(id: string) {
    if (!validClaudeResume(id)) throw Error("Claude 恢复标识无效。");
    return new ClaudeCrewReceipts(path.join(this.directory, "resume", id), this.spec);
  }

  async lastResume() {
    const id = await this.#readFile("last-resume.json");
    if (id === undefined) return;
    if (!validClaudeResume(id)) throw Error("Claude 恢复记录无法核对。");
    return id;
  }

  async active() {
    const activeFile = await this.#readFile("active.json");
    if (activeFile === undefined) return this;
    if (!validClaudeCrew(activeFile) || activeFile.runtime !== this.spec.runtime)
      throw Error("原 Claude 派发记录无法核对。");
    const attempt = this.attempt(activeFile.dispatch_id);
    return new ClaudeCrewReceipts(attempt.directory, activeFile);
  }

  async activate(spec: ClaudeCrewSpec) {
    if (!validClaudeCrew(spec) || this.spec.runtime !== spec.runtime)
      throw Error("原 Claude 运行实例已变化。");
    await this.#replace("active.json", spec);
  }

  async #replace(name: string, value: unknown) {
    const temporary = path.join(this.directory, randomUUID() + ".tmp");
    try {
      await writeFile(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600, flush: true });
      await rename(temporary, path.join(this.directory, name));
    } finally { await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; }); }
  }

  async #readFile(name: string) {
    const file = path.join(this.directory, name);
    try {
      const info = await lstat(file);
      if (!info.isFile() || info.size > 12_000 || (process.platform !== "win32" && (info.mode & 0o077) !== 0))
        throw Error("原终端回执无法核对。");
      return JSON.parse(await readFile(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  async read(slot: Slot): Promise<Receipt | undefined> {
    const receipt = await this.#readFile(slot + ".json");
    if (receipt === undefined) return;
    if (!receipt || receipt.session_id !== this.spec.runtime || !Number.isSafeInteger(receipt.at) ||
        (slot === "submit" || slot === "stop") &&
        (typeof receipt.prompt_id !== "string" || !/^[a-z0-9_-]{1,160}$/i.test(receipt.prompt_id)))
      throw Error("原终端回执身份不一致。");
    return receipt;
  }

  async record(slot: Slot, values: Pick<Receipt, "prompt_id" | "report" | "release"> = {}): Promise<boolean> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const destination = path.join(this.directory, slot + ".json");
    const temporary = path.join(this.directory, randomUUID() + ".tmp");
    try {
      await writeFile(temporary, JSON.stringify({ session_id: this.spec.runtime, at: Date.now(), ...values }),
        { flag: "wx", mode: 0o600, flush: true });
      await link(temporary, destination);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    } finally {
      await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; });
    }
  }

  async observe(value: unknown) {
    if (!value || typeof value !== "object") return;
    const event = value as Record<string, unknown>;
    if (event.session_id !== this.spec.runtime) return;
    if (event.hook_event_name === "SessionStart") {
      await this.record("start");
      return;
    }
    if (event.hook_event_name === "SessionEnd") {
      await this.record("end");
      return;
    }
    if(event.hook_event_name==="PermissionRequest"||event.hook_event_name==="Elicitation"||
      event.hook_event_name==="PreToolUse"&&event.tool_name==="AskUserQuestion"){
      await (await this.active()).record("interaction");
      return;
    }
    const prompt_id = event.prompt_id;
    if (typeof prompt_id !== "string" || !/^[a-z0-9_-]{1,160}$/i.test(prompt_id) ||
        !await this.read("start") || await this.read("end")) return;
    const active = await this.active();
    const notice = await active.activeNotice();
    if (notice && !await notice.receipt.read("canceled")) {
      if (event.hook_event_name === "UserPromptSubmit" && typeof event.prompt === "string" &&
          matchesInput(event.prompt, claudeCrewDigest(claudeCrewNotice(notice.id))) && await notice.receipt.read("enter")) {
        await notice.receipt.record("submit", { prompt_id });
        return;
      }
      if (event.hook_event_name === "Stop" && (await notice.receipt.read("submit"))?.prompt_id === prompt_id) {
        await notice.receipt.record("stop", { prompt_id });
        return;
      }
    }
    if (event.hook_event_name === "UserPromptSubmit" && typeof event.prompt === "string" && await active.read("enter") &&
        matchesInput(event.prompt, active.spec.input_sha256)) {
      await active.record("submit", { prompt_id });
    }
    if (event.hook_event_name === "Stop" && (await active.read("submit"))?.prompt_id === prompt_id) {
      const report = parseCrewReport(prompt_id, event.last_assistant_message);
      await active.record("stop", { prompt_id, report });
    }
  }
}

export function claudeCrewDirectory(record: string, runtime: string) {
  return path.join(path.dirname(record), "claude-crew", runtime);
}

export async function runClaudeCrewHook() {
  const [directory, supplied, resume] = process.argv.slice(3);
  const spec = JSON.parse(supplied ?? "null");
  if (!directory || !path.isAbsolute(directory) || !validClaudeCrew(spec) ||
      path.basename(directory) !== spec.runtime) return;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 256 * 1024) return;
    chunks.push(chunk);
  }
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const receipts = new ClaudeCrewReceipts(directory, spec);
  if (resume === undefined) await receipts.observe(event);
  else if (validClaudeResume(resume) && await receipts.lastResume() === resume && event?.session_id === spec.runtime &&
           event.hook_event_name === "SessionStart" && event.source === "resume")
    await receipts.resume(resume).record("start");
}
