import * as pty from "node-pty";
import { setTimeout as delay } from "node:timers/promises";
import {TerminalStatus} from "./terminal-status.ts";
import {terminalInitialSize,terminalInputModeReset,terminalReplaySizeLimit,type TerminalReplaySize} from "../../shared/terminal-replay.ts";
import {TerminalScreen} from "./terminal-checkpoint.ts";
import {ptyReplayLimit,terminalReplayTail} from "../../shared/terminal-replay.ts";

// xterm 的焦点报告和设备应答不会改写 Codex 输入框。
const terminalReport = /^(?:\u001b\[(?:[IO]|[?>][\d;]*c|\??\d+;\d+R|\??\d+;[0-4]\$y))+$/;

const conptyLoadErrors = [
  "Cannot find conpty.dll at ",
  "Failed to load conpty.dll",
  "Failed to get conpty.node module ",
];

export function spawnWithBundledConpty<T>(spawn: (useConptyDll?: boolean) => T, platform = process.platform): T {
  if (platform !== "win32") return spawn();
  try {
    return spawn(true);
  } catch (error) {
    // These errors come from node-pty's pseudo-console setup, before it connects an engine process.
    if (!(error instanceof Error) ||
        (error.message !== "Cannot launch conpty" && !conptyLoadErrors.some(prefix => error.message.startsWith(prefix)))) {
      throw error;
    }
    return spawn(false);
  }
}

export type TerminalOutput = (data: string, bell?: boolean, cleared?: true) => void;

export class CodexTerminal {
  #pty?: pty.IPty;
  #replay = "";
  #replaySizes?: TerminalReplaySize[];
  #outputEnd = 0;
  #screen?: TerminalScreen;
  #exited?: Promise<void>;
  #disposing = false;
  #status?: TerminalStatus;
  #sequence=0;
  #clearSequence?: number;
  #output?: TerminalOutput;
  #promptChanged?: () => void;
  #prompt?: ReturnType<TerminalScreen["codexPrompt"]>;
  #promptAfterFrame = 0;
  #promptInputPending = false;
  #lastInputSequence = -1;
  #inputRevision = 0;
  #geminiEditorEpoch = 0;
  #claudeQuotePending = false;
  get connected() { return !!this.#pty; }
  get pid() { return this.#pty?.pid; }
  get replay() { return this.#replay; }
  get replaySizes() { return this.#replaySizes?.slice(); }
  get outputEnd() { return this.#outputEnd; }
  get sequence() { return this.#sequence; }
  get clearSequence() { return this.#clearSequence; }
  get geminiActivity() { return this.#pty ? this.#screen?.geminiActivity : undefined; }
  get geminiActivityId() { return this.#pty ? this.#screen?.geminiActivityId : undefined; }
  get geminiPermission() { return this.#pty ? this.#screen?.geminiPermission : undefined; }
  #geminiInterrupted?: string;
  interruptGemini(activityId: string) {
    if (!activityId || this.geminiActivityId !== activityId || this.#geminiInterrupted === activityId) return;
    this.write("\u001b");
    this.#geminiInterrupted = activityId;
  }
  archiveTail() { return this.#screen?.tail(); }
  claudePrompt() { return this.connected ? this.#screen?.claudePrompt() : undefined; }
  claudeInterruptReady() { return this.connected && this.observation?.program?.state!=="blocked" && this.#screen?.claudePrompt(true)==="running"; }
  get inputRevision() { return this.#inputRevision; }
  get claudeQuoteReady() {
    const program = this.observation?.program?.state;
    return this.#sequence > this.#lastInputSequence && !this.#claudeQuotePending &&
      program !== "working" && program !== "blocked" && this.claudePrompt() === "empty";
  }
  get openCodeQuoteReady() {
    const program = this.observation?.program?.state;
    return this.connected && this.#sequence > this.#lastInputSequence &&
      program !== "working" && program !== "blocked" && this.#screen?.openCodePromptEmpty() === true;
  }
  geminiPrompt(expected?: string) {
    return this.connected && this.#sequence > this.#lastInputSequence ? this.#screen?.geminiPrompt(expected) : undefined;
  }
  async pasteGeminiQuote(text: string, check: () => boolean | Promise<boolean>) {
    const terminal = this.#pty, screen = this.#screen, epoch = this.#geminiEditorEpoch;
    const before = screen?.geminiPrompt();
    const current = () => !!terminal && this.#pty === terminal && this.#screen === screen &&
      !this.#disposing && this.#geminiEditorEpoch === epoch;
    if (!terminal || !screen || before !== "empty" && before !== "unfocused-empty") return false;
    const deadline = Date.now() + 2800;
    const focus = async (focused: boolean) => {
      if (!current() || Date.now() >= deadline) return false;
      const after = screen.synchronizedFrame;
      terminal.write(focused ? "\x1b[I" : "\x1b[O");
      const expected = focused ? "empty" : "unfocused-empty";
      while (current() && Date.now() < deadline) {
        if (screen.synchronizedFrame > after && screen.geminiPrompt() === expected) return true;
        await delay(25);
      }
      return false;
    };
    let written = false;
    try {
      if (before === "unfocused-empty" && !await focus(true)) return false;
      if (!await focus(false) || !await focus(true) || !await check() ||
          !current() || screen.geminiPrompt() !== "empty") return false;
      this.write("\x1b[200~" + text + "\x1b[201~");
      written = true;
      return true;
    } finally {
      if ((!written && current() || written && before === "unfocused-empty") &&
          this.#pty === terminal && !this.#disposing)
        terminal.write(before === "empty" ? "\x1b[I" : "\x1b[O");
    }
  }
  writeClaudeQuote(text: string, submit = false) {
    this.write("\x1b[200~" + text + "\x1b[201~" + (submit ? "\r" : ""));
    this.#claudeQuotePending = true;
  }
  checkpoint() {
    if (this.#replaySizes || !this.#screen) return undefined;
    return this.#screen.checkpoint(this.#outputEnd - this.#replay.length, this.#outputEnd);
  }
  get programState(){return this.#status?.codexState;}
  get observation() { return this.#pty ? this.#status?.observation : undefined; }
  get emptyCodexPrompt() {
    return this.connected && !this.#promptInputPending && this.#prompt === "empty" &&
      (this.programState === "idle" || this.programState === "done");
  }
  start(options: { binary: string; endpoint: string; thread: string; cwd: string; env: NodeJS.ProcessEnv; token?: string; onData: TerminalOutput; onExit: () => void; onPromptChange?(): void }) {
    const args = ["resume", "--remote", options.endpoint, options.thread, "-c", "check_for_update_on_startup=false"];
    const env = { ...options.env, TERM: "xterm-256color", COLORTERM: "truecolor" };
    if (options.token) { args.push("--remote-auth-token-env", "HETU_CODEX_TRANSPORT_TOKEN"); Object.assign(env, { HETU_CODEX_TRANSPORT_TOKEN: options.token }); }
    this.startProcess({...options,args,env});
  }
  startProcess(options: { binary: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; observeGemini?: boolean; onData: TerminalOutput; onExit: () => void; onPromptChange?(): void }) {
    if (this.#pty) return;
    this.#replay = "";
    this.#replaySizes = [{offset:0,...terminalInitialSize}];
    this.#outputEnd = 0;
    this.#sequence=0;
    this.#clearSequence=undefined;
    this.#output=options.onData;
    this.#promptChanged=options.onPromptChange;
    this.#status = new TerminalStatus(options.cwd);
    this.#prompt = undefined;
    this.#promptAfterFrame = 0;
    this.#promptInputPending = false;
    this.#lastInputSequence = -1;
    this.#inputRevision = 0;
    this.#claudeQuotePending = false;
    const {args}=options,env={...options.env,TERM:"xterm-256color",COLORTERM:"truecolor"};
    const spawnOptions = {
      cwd: options.cwd,
      env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
      ...terminalInitialSize,
      name: "xterm-256color",
    };
    const terminal = spawnWithBundledConpty(useConptyDll =>
      pty.spawn(options.binary, args, useConptyDll === undefined ? spawnOptions : { ...spawnOptions, useConptyDll }));
    this.#screen?.dispose();
    this.#screen = new TerminalScreen(options.observeGemini);
    this.#pty = terminal; this.#disposing = false;
    this.#exited = new Promise(resolve => terminal.onExit(() => {
      if (this.#pty === terminal) {
        this.#pty = undefined;
        this.#status = undefined;
        if (!this.#disposing) options.onExit();
      }
      resolve();
    }));
    terminal.onData(data => {
      if(this.#pty!==terminal)return;
      const wasEmpty = this.emptyCodexPrompt;
      this.#status?.write(data, reply => { if (this.#pty === terminal && !this.#disposing) terminal.write(reply); });
      this.#appendOutput(data);
      if (this.#claudeQuotePending && this.claudePrompt() === "pasted") this.#claudeQuotePending = false;
      const screen = this.#screen;
      if (options.onPromptChange && screen) {
        this.#prompt = screen.synchronizedFrame > this.#promptAfterFrame ? screen.codexPrompt() : undefined;
        if (this.#prompt === "occupied") this.#promptInputPending = false;
        if (wasEmpty !== this.emptyCodexPrompt) options.onPromptChange();
      }
    });
  }
  #appendOutput(data: string) {
    const combined = this.#replay + data;
    if (combined.length > ptyReplayLimit) this.#replaySizes = undefined;
    this.#replay = terminalReplayTail(combined);
    this.#outputEnd += data.length;
    const bell = this.#screen?.write(data, this.#outputEnd);
    this.#sequence++;
    this.#output?.(data, bell);
  }
  write(data: string) {
    if (typeof data !== "string" || Buffer.byteLength(data) > 64 * 1024) throw new Error("终端输入超过预算。");
    if (!this.#pty) throw new Error("终端未连接，输入尚未发送。");
    if (data && terminalReport.test(data)) ++this.#geminiEditorEpoch;
    else if (data) {
      ++this.#inputRevision;
      this.#lastInputSequence = this.#sequence;
      this.#claudeQuotePending = false;
      // Ctrl-U can clear a draft during redraw. Only a fresh, complete frame can confirm it.
      if (data === "\x15") this.#promptInputPending = false;
      else if (data !== "\x1b" && this.#prompt !== "occupied") this.#promptInputPending = true;
      this.#invalidatePrompt();
    }
    this.#pty.write(data);
  }
  clear() {
    if (!this.#pty || this.#disposing || !this.#screen)
      throw Object.assign(Error("原终端已断开，未清屏。"), {notSent: true});
    const wasEmpty = this.emptyCodexPrompt;
    this.#screen.clear(this.#outputEnd);
    this.#replay = "";
    this.#replaySizes = undefined;
    this.#clearSequence = ++this.#sequence;
    this.#invalidatePrompt();
    this.#output?.("", undefined, true);
    if (wasEmpty) this.#promptChanged?.();
  }
  resetInputModes() {
    if (!this.#pty || this.#disposing || !this.#screen)
      throw Object.assign(Error("原终端已断开，未重置终端。"), {notSent: true});
    const wasEmpty = this.emptyCodexPrompt;
    this.#status?.abortPendingControl();
    this.#invalidatePrompt();
    this.#appendOutput(terminalInputModeReset(process.platform === "win32"));
    if (wasEmpty) this.#promptChanged?.();
  }
  #invalidatePrompt() {
    ++this.#geminiEditorEpoch;
    this.#prompt = undefined;
    this.#promptAfterFrame = this.#screen?.synchronizedFrame ?? 0;
  }
  resize(cols: number, rows: number) {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || cols > 1000 || rows < 2 || rows > 500) throw new Error("终端尺寸无效。");
    const terminal=this.#pty;
    if(!terminal||terminal.cols===cols&&terminal.rows===rows)return;
    terminal.resize(cols,rows);
    this.#screen?.resize(cols,rows,this.#outputEnd);
    this.#invalidatePrompt();
    const sizes=this.#replaySizes;
    if(!sizes)return;
    const size={offset:this.#replay.length,cols,rows};
    if(sizes.at(-1)?.offset===size.offset)sizes[sizes.length-1]=size;
    else if(sizes.length<terminalReplaySizeLimit)sizes.push(size);
    else this.#replaySizes=undefined;
  }
  async readyForInput(){
    const deadline=Date.now()+30_000;
    while(this.connected && !["idle","done","error"].includes(this.programState??"") && Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,25));
    if(!this.connected)throw new Error("Codex终端已退出，草稿尚未插入。");
    if(!["idle","done","error"].includes(this.programState??""))throw new Error("Codex终端仍在启动或等待输入，请完成原生提示后再放入请求。");
  }
  async close() {
    const terminal = this.#pty; if (!terminal) return;
    this.#disposing = true; terminal.kill();
    await Promise.race([this.#exited, new Promise((_, reject) => setTimeout(() => reject(new Error("终端客户端退出仍待核对。")), 3000))]);
  }
}
