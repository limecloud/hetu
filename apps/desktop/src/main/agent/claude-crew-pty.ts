import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { claudeCrewDigest, claudeCrewNotice, ClaudeCrewReceipts, type ClaudeCrewContinuation } from "./claude-crew-receipts.ts";
import type { CodexTerminal } from "./codex-terminal.ts";
import type { CrewNote } from "../../shared/crew.ts";
import type { PtyHookRuntime, PtyLaunch } from "./pty-host-protocol.ts";

const shellArg = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";

export function claudeCrewLaunch(launch: PtyLaunch, receipts: ClaudeCrewReceipts, runtime: PtyHookRuntime, resume?: string): PtyLaunch {
  const { spec, directory } = receipts;
  const hookArgs = [runtime.node, runtime.script, "--claude-crew-hook", directory, JSON.stringify(spec)];
  if (resume) hookArgs.push(resume);
  const command = hookArgs.map(shellArg).join(" ");
  const events = resume ? ["SessionStart"] : ["SessionStart", "UserPromptSubmit", "Stop", "SessionEnd", "PermissionRequest", "Elicitation"];
  const hooks = Object.fromEntries(events.map(event => [event, [{ hooks: [{ type: "command", command }] }]]));
  if(!resume)Object.assign(hooks,{PreToolUse:[{matcher:"AskUserQuestion",hooks:[{type:"command",command}]}]});
  return { ...launch, args: [...launch.args, resume ? "--resume" : "--session-id", spec.runtime,
    "--settings", JSON.stringify({ hooks })] };
}

export class ClaudeCrewPty {
  #inputVersion = 0;
  #lastInputSequence?: number;
  #pasted?: { dispatch_id: string; inputVersion: number };
  #submitted?: { dispatch_id: string; inputVersion: number };
  #staging = false;
  readonly receipts: ClaudeCrewReceipts;
  private readonly launch: PtyLaunch;
  private readonly terminal: CodexTerminal;
  private readonly foreground:typeof ownsClaudeForeground;
  constructor(receipts: ClaudeCrewReceipts, launch: PtyLaunch, terminal: CodexTerminal, foreground=ownsClaudeForeground) {
    this.foreground=foreground;
    this.receipts = receipts;
    this.launch = launch;
    this.terminal = terminal;
  }

  async prepare(runtime: PtyHookRuntime): Promise<PtyLaunch> {
    if (!await this.receipts.record("launch")) throw Error("原 Claude 终端已尝试启动。");
    return claudeCrewLaunch(this.launch, this.receipts, runtime);
  }

  inputChanged(data: string) {
    // Renderer device replies and focus reports do not edit the draft.
    if (data && !/^(?:\x1b\[(?:[IO]|[?>][\d;]*c|\??\d+;\d+R))+$/.test(data)) {
      ++this.#inputVersion;
      this.#lastInputSequence = this.terminal.sequence;
    }
  }

  async readyForContinuation(predecessor: string, current: () => void) {
    const active = await this.receipts.active();
    const stop = await active.read("stop");
    current();
    return !this.#staging && !!stop && !await this.#noticePending(active) &&
      active.spec.dispatch_id === predecessor && this.#ownsLastInput(predecessor) &&
      this.terminal.claudePrompt() === "empty" && this.#foreground();
  }

  async stage(text: string, current: () => void, continuation?: ClaudeCrewContinuation) {
    if (this.#staging) throw Error("原 Claude 终端正在处理派发。");
    this.#staging = true;
    try { return await this.#stage(text, current, continuation); }
    finally { this.#staging = false; }
  }

  async #stage(text: string, current: () => void, continuation?: ClaudeCrewContinuation): Promise<"waiting" | "pasted" | "submitted" | "unknown"> {
    const active = await this.receipts.active();
    const dispatchId = continuation?.dispatch_id ?? this.receipts.spec.dispatch_id;
    const attempt = this.receipts.attempt(dispatchId);
    const inputHash = typeof text === "string" ? claudeCrewDigest(text) : "";
    if (typeof text !== "string" || Buffer.byteLength(text) > 28_000 ||
        /[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(text) ||
        active.spec.dispatch_id === dispatchId && inputHash !== active.spec.input_sha256)
      throw Object.assign(Error("Claude 原派发文本不一致。"), { notSent: true });
    if (await attempt.read("submit")) return "submitted";
    if (await attempt.read("paste")) return "unknown";
    if (continuation) {
      if (dispatchId === this.receipts.spec.dispatch_id || active.spec.dispatch_id !== continuation.predecessor ||
          !await active.read("stop") || await this.#noticePending(active) || !this.#ownsLastInput(continuation.predecessor)) return "waiting";
    } else if (active.spec.dispatch_id !== dispatchId) return "waiting";
    if (!await this.receipts.read("start") || await this.receipts.read("end")) return "waiting";
    current();
    if (this.terminal.claudePrompt() !== "empty" || !this.#foreground()) return "waiting";
    const inputVersion = this.#inputVersion;
    if (!await attempt.record("paste")) return "unknown";
    if (continuation) await this.receipts.activate({ ...attempt.spec, input_sha256: inputHash });
    current();
    if (inputVersion !== this.#inputVersion || this.terminal.claudePrompt() !== "empty" || !this.#foreground()) return "unknown";
    if (await this.#paste(text, inputVersion, current)) {
      this.#pasted = { dispatch_id: dispatchId, inputVersion };
      return "pasted";
    }
    return "unknown";
  }

  async submit(current: () => void, dispatchId = this.receipts.spec.dispatch_id): Promise<"submitted" | "unknown"> {
    const attempt = await this.receipts.active();
    const stillOwnsInput = () => attempt.spec.dispatch_id === dispatchId &&
      this.#pasted?.dispatch_id === dispatchId && this.#pasted.inputVersion === this.#inputVersion &&
      this.terminal.claudePrompt() === "pasted" && this.#foreground();
    current();
    if (!stillOwnsInput() || !await attempt.record("enter")) return "unknown";
    current();
    if (!stillOwnsInput()) return "unknown";
    this.#submitted = { dispatch_id: dispatchId, inputVersion: this.#inputVersion };
    this.terminal.write("\r");
    return "submitted";
  }

  async checkRelease(turn: string, stopRunning: boolean, current: () => void, dispatchId = this.receipts.spec.dispatch_id,
    idleSince?: number) {
    const active = await this.receipts.active();
    const submit = await active.read("submit");
    const stop = await active.read("stop");
    for (let attempt = 0; attempt < 16; ++attempt) {
      const notice = await active.noticeStatus();
      if (notice && notice.since === undefined)
        throw Object.assign(Error("Crew 消息送达仍待核对，已保留原终端。"), { notSent: true });
      current();
      if (this.#staging || active.spec.dispatch_id !== dispatchId || submit?.prompt_id !== turn || !this.#ownsLastInput(dispatchId) ||
          idleSince !== undefined && idleSince !== (notice?.since ?? stop?.at) ||
          (stopRunning ? !!stop : stop?.prompt_id !== turn) || !this.terminal.connected) break;
      if (stopRunning || this.terminal.claudePrompt() === "empty") {
        if (this.#foreground()) return active;
        break;
      }
      await delay(50);
    }
    throw Object.assign(Error("原 Claude 终端已有新活动或草稿，已保留会话。"), { notSent: true });
  }

  async interruptForNote(active:ClaudeCrewReceipts,note:CrewNote,guard:()=>Promise<boolean>){
    const turn=note.interrupt_turn_id;
    if(this.#staging||note.interrupt!==true||!turn)return;
    const valid=async()=>{
      if(!await guard()||(await this.receipts.active()).spec.dispatch_id!==active.spec.dispatch_id||
        (await active.read("submit"))?.prompt_id!==turn||await active.read("released")||await this.receipts.read("end")||
        await active.read("interaction")||await active.read("stop"))return false;
      const age=Date.now()-Date.parse(note.at);
      return age>=0&&age<10000&&this.#ownsLastInput(active.spec.dispatch_id)&&this.terminal.claudeInterruptReady()&&this.#foreground();
    };
    this.#staging=true;
    try{
      if(!await active.read("interrupt")&&await valid()&&await active.record("interrupt",{prompt_id:turn})&&await valid())
        this.terminal.write("\x1b");
    }finally{this.#staging=false;}
  }

  async notify(active: ClaudeCrewReceipts, id: string, current: () => void, guard: () => Promise<boolean>) {
    if (this.#staging) return false;
    this.#staging = true;
    try {
      if ((await this.receipts.active()).spec.dispatch_id !== active.spec.dispatch_id || !await active.read("stop") ||
          await this.receipts.read("end") || await this.#noticePending(active) ||
          await active.notice(id).read("paste") || !await guard()) return false;
      const inputVersion = this.#inputVersion;
      const owns = (prompt: "empty" | "pasted") => {
        current();
        return inputVersion === this.#inputVersion && this.terminal.claudePrompt() === prompt && this.#foreground();
      };
      if (!owns("empty") || this.terminal.sequence <= (this.#lastInputSequence ?? -1)) return false;
      const attempt = await active.selectNotice(id);
      if (!await attempt.record("paste")) return false;
      try {
        if (!await guard() || !owns("empty")) {
          await attempt.record("canceled");
          return true;
        }
      } catch (error) {
        await attempt.record("canceled");
        throw error;
      }
      try {
        if (!await this.#paste(claudeCrewNotice(id), inputVersion, current) || !await guard() || !owns("pasted")) {
          await attempt.record("canceled");
          return true;
        }
      } catch (error) {
        await attempt.record("canceled");
        throw error;
      }
      if (!await attempt.record("enter") || !owns("pasted")) return true;
      this.terminal.write("\r");
      return true;
    } finally { this.#staging = false; }
  }

  async #paste(text: string, inputVersion: number, current: () => void) {
    const sequence = this.terminal.sequence;
    this.terminal.write("\x1b[200~" + text + "\x1b[201~");
    for (let i = 0; i < 24 && this.terminal.connected && inputVersion === this.#inputVersion; i++) {
      await delay(50);
      current();
      if (inputVersion === this.#inputVersion && this.terminal.sequence > sequence && this.terminal.claudePrompt() === "pasted")
        return true;
    }
    return false;
  }

  async #noticePending(active: ClaudeCrewReceipts) {
    const notice = await active.noticeStatus();
    return !!notice && notice.since === undefined;
  }

  #ownsLastInput(dispatchId: string) {
    return this.#submitted?.dispatch_id === dispatchId && this.#submitted.inputVersion === this.#inputVersion;
  }

  #foreground(): boolean {
    return this.foreground(this.terminal.pid, this.launch.binary);
  }
}

export function ownsClaudeForeground(pid: number | undefined, binary: string): boolean {
  if (!pid || (process.platform !== "darwin" && process.platform !== "linux")) return false;
  try {
    const status = execFileSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "pgid=,tpgid=,tty=,stat=,comm="],
      { encoding: "utf8", timeout: 250, maxBuffer: 4096, stdio: ["ignore", "pipe", "ignore"] });
    const row = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+([^\r\n]+)\s*$/.exec(status);
    if (!row || Number(row[1]) !== pid || Number(row[2]) !== pid || row[3].includes("?") || /^[TZ]/.test(row[4]))
      return false;
    const executable = process.platform === "linux" ? `/proc/${pid}/exe` : row[5];
    return realpathSync(executable) === realpathSync(binary);
  } catch { return false; }
}
