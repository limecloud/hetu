import {execFile} from "node:child_process";
import {mkdir, readlink, realpath, stat} from "node:fs/promises";
import {createHash,randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import {setTimeout as delay} from "node:timers/promises";
import path from "node:path";
import type {WorkRef} from "@hetu/plugin-sdk";
import type {AgentContextRef,AgentSessionEvent,AgentSurface,SessionLaunch,SessionSnapshot} from "../../agent-session-contract.ts";
import {validateLaunchChoices} from "../../shared/agent-model.ts";
import { validTerminalQuote } from "../../shared/terminal-replay.ts";
import {CodexTerminal as PtyProcess} from "./codex-terminal.ts";
import {PtyHostClient} from "./pty-host-client.ts";
import {preparePtyMachineRuntime, ptyMachineEnvironment, ptyMachineRuntimePath, releasePtyMachineRuntime} from "./pty-machine-runtime.ts";
import {assignDesktopRuntime, reclaimDesktopRuntimes} from "./desktop-runtime-recovery.ts";
import {agentAttention} from "../agent-attention.ts";
import {atomicJson,loadRecord,recordPath,validateContextRefs} from "./session-storage.ts";
import {SessionLease} from "./session-lease.ts";
import {engineName,resolveEngine} from "./engines.ts";
import {prepareShellStartup} from "./shell-startup.ts";
import {externalProvider} from "../../shared/external-ai.ts";
import {resolveExternalStorageBinding} from "./external-storage-binding.ts";
import {canBindExternalStorage} from "../../shared/external-storage-binding.ts";
import {externalEnvironment,prepareExternalLaunch} from "./external-ai-launch.ts";
import {claudeBotTerminalInput} from "./bot-skills.ts";
import {probeExternalVersion} from "./external-cli-version.ts";
import {
  readGeminiActiveSession, readGeminiFirstPrompt, readGeminiTerminalReceipt,
  readGeminiTerminalResult, type GeminiTerminalLaunch,
} from "./gemini-terminal-session.ts";
import {prepareOpenCodeTerminal, readOpenCodeTerminalContinuation} from "./opencode-terminal-session.ts";
import {prepareOpenCodeRoute, readOpenCodeRoute} from "./opencode-terminal-route.ts";
import {preparePiTerminal, readPiTerminalContinuation, readPiTerminalReceipt, verifyPiTerminalFile, type PiTerminalLaunch} from "./pi-terminal-session.ts";
import {compareExternalVersions} from "../../shared/external-installation.ts";
import {hermesProfileArgs} from "./hermes-profile.ts";
import {readSessionToolReceipts} from "./session-tool-receipts.ts";
import { ClaudeTranscriptHistory } from "./claude-transcript-history.ts";
import { readClaudeTerminalJournal, type ClaudeTerminalLaunch } from "./claude-terminal-attention.ts";
import { claudeCrewDirectory, ClaudeCrewReceipts, type ClaudeCrewContinuation, type ClaudeCrewSpec } from "./claude-crew-receipts.ts";
import { ptyEndpointActive, readPtyEndpoint, type ClaudeCrewResume, type PtyLaunch } from "./pty-host-protocol.ts";
import type { CrewResourceScope } from "../../shared/crew.ts";

async function existingShellDirectory(directory: string | undefined) {
  if (!directory || !path.isAbsolute(directory)) return;
  const resolved = await realpath(directory).catch(() => undefined);
  if (resolved && (await stat(resolved).catch(() => undefined))?.isDirectory()) return resolved;
}

function macShellDirectory(pid: number) {
  return new Promise<string | undefined>(resolve => {
    const nodeRequire = typeof require === "function" ? require : createRequire(import.meta.url);
    // Follow node-pty's selected native layout for both source builds and installed packages.
    const utils = "node-pty/lib/utils";
    const {dir} = nodeRequire(utils).loadNativeModule("pty") as {dir: string};
    const helper = path.resolve(path.dirname(nodeRequire.resolve(utils)), dir, "spawn-helper");
    execFile(helper, ["--cwd", String(pid)],
      {timeout: 1000, killSignal: "SIGKILL", maxBuffer: 4096, encoding: "buffer"},
      (error, stdout) => {
        if (error || !stdout.length) return resolve(undefined);
        try { resolve(new TextDecoder("utf-8", {fatal: true}).decode(stdout)); }
        catch { resolve(undefined); }
      });
  }).catch(() => undefined);
}

/** 原生CLI只承接真实PTY；不从终端文字推断模型轮次、线程或作品保存。 */
export class ProcessSession {
  #terminal: PtyProcess | PtyHostClient;
  #shellCwdLookup?: {pid:number; result:Promise<string | undefined>};
  #terminalObservationListeners = new Set<() => void>();
  #shellInputWritten = false;
  #snapshot:SessionSnapshot;#generation=0;#loaded=false;#lease:SessionLease;#held=false;#starting?:Promise<SessionSnapshot>;#saving=Promise.resolve();
  #acquiring?:Promise<void>;
  #stopping?:Promise<SessionSnapshot>;
  #crew?: ClaudeCrewReceipts;
  #crewCompletion?: string;
  #crewObservation = 0;
  #gemini?: GeminiTerminalLaunch;
  #geminiActivity?: SessionSnapshot["terminal_activity"];
  #geminiActivityId?: string;
  #geminiConfirmed?: string;
  #nativeRouteWatch?: NodeJS.Timeout;
  #geminiSync?: Promise<void>;
  #claudeTerminal?: ClaudeTerminalLaunch;
  #claudeSync?: Promise<void>;
  #claudeHistory?: {thread: string; instance: ClaudeTranscriptHistory};
  #openCodeId?: string;
  #openCodeNonce?: string;
  #openCodeSync?: Promise<void>;
  #openCodeInterrupt?: Promise<SessionSnapshot>;
  #piTerminal?: PiTerminalLaunch;
  #piBranch?: string;
  #piSync?: Promise<void>;
  #observeTerminalAfter = Number.POSITIVE_INFINITY;
  #terminalTurnResults = new Set<string>();
  #terminalRequests: string[] = [];
  #terminalNotifiedRequests = new Set<string>();
  #terminalConnection = 0;
  #claudeSkillInput?: ReturnType<typeof claudeBotTerminalInput>;
  private options:{id:string;launch:SessionLaunch;work?:WorkRef;cwd:string;shellLaunchCwd?:string;profile:string;machineDirectory?:string;machineMcpBinary?:string;machineNodeBinary?:string;machineRelay?:string;ptyHostScript?:string;packagedTerminalRuntime?:string;emit(event:AgentSessionEvent):void};
  constructor(options:ProcessSession["options"]){
    validateLaunchChoices(options.launch);
    this.options=options;
    const record = recordPath(options.profile, options.work, options.id);
    this.#lease = new SessionLease(options.profile, record);
    this.#terminal = options.ptyHostScript && options.machineNodeBinary
      ? new PtyHostClient({ profile: options.profile, record }, { node: options.machineNodeBinary, script: options.ptyHostScript })
      : new PtyProcess();
    this.#snapshot={session_id:options.id,client:options.launch.client,title:options.launch.title??engineName(options.launch.client),model:options.launch.model,bot_context:options.launch.bot_context,work_ref:options.work,surface:"tui",state:"idle",messages:[],updated_at:new Date().toISOString(),capabilities:{terminal:true,steer:false,models:false,chat:false}};
  }
  get terminalIsRemote() { return this.#terminal instanceof PtyHostClient; }
  get canResumeNative() { return !!this.#snapshot.thread_id && (!!this.#gemini || !!this.#claudeTerminal || !!this.#piTerminal || this.#snapshot.thread_id === this.#openCodeId); }
  async readTerminalContinuation(input: {generation: number; thread_id: string}, checkScope: () => void = () => {}) {
    await this.load();
    const terminal = this.#terminal, connection = this.#terminalConnection;
    if (this.#snapshot.bot_context?.background_run) throw Error("当前终端没有可读的原生会话消息。");
    const check = () => {
      checkScope();
      if (!input.thread_id || input.thread_id !== this.#snapshot.thread_id || input.generation !== this.#generation ||
          this.#terminal !== terminal || connection !== this.#terminalConnection || !terminal.connected || this.#stopping)
        throw Error("原终端或线程已变化，请重新打开接续。");
    };
    const openCode = this.#openCodeNonce;
    if (openCode) {
      await this.#syncOpenCode();
      const storage = this.#snapshot.storage_binding;
      const checkRoute = async () => {
        check();
        const route = await readOpenCodeRoute(this.options.cwd, openCode);
        check();
        if (this.#openCodeNonce !== openCode || this.#snapshot.storage_binding !== storage ||
            route?.id !== input.thread_id || route.visible !== true || route.active)
          throw Error("OpenCode 当前原生会话暂不可读，请重新打开接续。");
      };
      await checkRoute();
      const command = await resolveEngine(this.options.launch.client);
      const env = externalEnvironment(command.env);
      delete env.PWD;
      const cwd = this.options.cwd;
      const current = await resolveExternalStorageBinding(this.options.launch.client, command.binary, env, cwd);
      if (!storage || !canBindExternalStorage(storage, current))
        throw Error("OpenCode 的原生配置目录已变化，请重新打开接续。");
      const result = await readOpenCodeTerminalContinuation({...command, env, cwd}, input.thread_id, checkRoute);
      return {...result, thread_id: input.thread_id, generation: input.generation};
    }
    const pi = this.#piTerminal;
    if (pi) {
      await this.#syncPiTerminal();
      const readRoute = async () => {
        check();
        const receipt = await readPiTerminalReceipt(this.options.profile, pi);
        check();
        if (this.#piTerminal !== pi || !receipt?.available || receipt.current.thread !== input.thread_id ||
            !receipt.branch || receipt.branch !== this.#piBranch || receipt.dialogueLeaf === undefined || receipt.turn)
          throw Error("Pi 当前原生分支暂不可读，请重新打开接续。");
        return {route:receipt.current, branch:receipt.branch, leaf:receipt.dialogueLeaf};
      };
      const source = await readRoute();
      const result = await readPiTerminalContinuation(this.options.cwd, source.route, source.leaf);
      const current = await readRoute();
      if (current.branch !== source.branch || current.route.file !== source.route.file || current.leaf !== source.leaf)
        throw Error("Pi 原生分支已变化，请重新打开接续。");
      return {...result, thread_id: input.thread_id, generation: input.generation};
    }
    const launch = this.#claudeTerminal;
    const configDirectory = () => this.#snapshot.storage_binding?.directories.find(row => row.name === "CLAUDE_CONFIG_DIR")?.canonical;
    const config = configDirectory();
    if (!launch || !config) throw Error("当前终端没有可读的原生会话消息。");
    const checkNative = async () => {
      check();
      if (await realpath(config) !== config) throw Error("Claude 的原生配置目录已变化，请重新打开接续。");
      const receipt = await readClaudeTerminalJournal(this.options.cwd, launch, input.thread_id);
      check();
      if (this.#claudeTerminal !== launch || configDirectory() !== config)
        throw Error("原终端或线程已变化，请重新打开接续。");
      if (receipt?.thread !== input.thread_id) throw Error("Claude 的原生线程已变化，请重新打开接续。");
    };
    await checkNative();
    const history = this.#claudeHistory?.thread === input.thread_id ? this.#claudeHistory.instance :
      new ClaudeTranscriptHistory(this.options.cwd, {CLAUDE_CONFIG_DIR: config}, input.thread_id);
    const result = await history.terminalContinuation();
    await checkNative();
    return {...result, thread_id: input.thread_id, generation: input.generation};
  }
  get crewSpec() { return this.#crew?.spec; }
  async prepareCrew(spec: ClaudeCrewSpec) {
    if (this.#snapshot.client !== "claude-code" || !this.options.work || this.#snapshot.bot_context ||
        !(this.#terminal instanceof PtyHostClient) || !["darwin", "linux"].includes(process.platform))
      throw Error("当前宿主无法启动 Claude Crew 终端。");
    await this.#acquire();
    if (this.#crew) {
      if (this.#crew.spec.runtime !== spec.runtime || this.#crew.spec.dispatch_id !== spec.dispatch_id ||
          this.#crew.spec.input_sha256 !== spec.input_sha256) throw Error("原 Claude 派发身份已变化。");
      return;
    }
    if (this.#terminal.connected || this.#snapshot.thread_id) throw Error("此终端已有原生会话。");
    this.#bindCrew(spec);
    this.#set({ thread_id: spec.runtime });
    await this.#save(true);
  }
  #bindCrew(spec: ClaudeCrewSpec) {
    this.#crew = new ClaudeCrewReceipts(claudeCrewDirectory(recordPath(this.options.profile, this.options.work, this.options.id),
      spec.runtime), spec);
  }
  async canContinueCrew(predecessor: string) {
    return !!this.#crew && this.#terminal instanceof PtyHostClient && !this.#terminal.resumeId && !this.#stopping &&
      !this.#snapshot.draft && !this.#snapshot.context_refs?.length &&
      await this.#terminal.crewReady(this.#crew.spec.runtime, predecessor);
  }
  async stageCrew(spec: ClaudeCrewSpec, text: string, check: () => void, continuation?: ClaudeCrewContinuation) {
    if (this.#crew?.spec.runtime !== spec.runtime || !(this.#terminal instanceof PtyHostClient) ||
        !this.#terminal.connected || this.#terminal.resumeId || this.#stopping || this.#snapshot.draft || this.#snapshot.context_refs?.length)
      throw Object.assign(Error("请在原 Claude 终端就绪后核对派发。"), { notSent: true });
    const generation = this.#generation;
    return this.#terminal.stageCrew(spec.runtime, text, () => {
      check();
      if (this.#stopping || this.#generation !== generation || this.#snapshot.draft || this.#snapshot.context_refs?.length)
        throw Error("原终端输入权或草稿已变化。");
    }, continuation);
  }
  async hasCrewPaste(dispatchId = this.#crew?.spec.dispatch_id) {
    return !!(dispatchId && await this.#crew?.attempt(dispatchId).read("paste"));
  }
  async observeCrew(dispatchId: string) {
    const attempt = this.#crew?.attempt(dispatchId);
    if (!attempt) return;
    const submit = await attempt.read("submit");
    if (!submit) return;
    const stop = await attempt.read("stop");
    if (stop?.prompt_id === submit.prompt_id) return { turn_id: submit.prompt_id!, stop };
    const end = await this.#crew?.read("end");
    return { turn_id: submit.prompt_id!, end };
  }
  async #syncCrew(generation: number) {
    const crew = this.#crew, work = this.options.work;
    if (!crew || !work || this.#terminal instanceof PtyHostClient && this.#terminal.resumeId) return;
    const observation = ++this.#crewObservation;
    const active = await crew.active();
    const receipt = await this.observeCrew(active.spec.dispatch_id);
    const notice = await active.noticeStatus();
    if (observation !== this.#crewObservation || this.#generation !== generation || !this.#terminal.connected || this.#stopping) return;
    if (!receipt) {
      if (active.spec.dispatch_id !== crew.spec.dispatch_id)
        this.#set({ state: "uncertain", turn_id: undefined, crew_rest: undefined });
      return;
    }
    if (receipt.stop) {
      if (notice && notice.since === undefined)
        this.#set({ state: notice.turnId ? "running" : "uncertain", turn_id: notice.turnId, crew_rest: undefined });
      else this.#set({ state: "ready", turn_id: undefined,
        crew_rest: { turn_id: receipt.turn_id, since: notice?.since ?? receipt.stop.at } });
      if (this.#crewCompletion !== receipt.turn_id) {
        this.#crewCompletion = receipt.turn_id;
        this.options.emit({ type: "crew_turn_ended", session_id: this.options.id, work_ref: work,
          thread_id: crew.spec.runtime, turn_id: receipt.turn_id });
      }
    } else if (!receipt.end && this.#crewCompletion !== receipt.turn_id)
      this.#set({ state: "running", turn_id: receipt.turn_id, crew_rest: undefined });
  }
  async readCrewRelease(dispatchId: string) {
    if (!this.#crew) return;
    const value = (await this.#crew.attempt(dispatchId).read("released"))?.release;
    if (value?.dispatch_id === dispatchId && value.runtime === this.#crew.spec.runtime &&
        value.thread_id === this.#crew.spec.runtime && Number.isFinite(Date.parse(value.released_at)) &&
        (value.terminal_sha256 === undefined || /^[a-f0-9]{64}$/.test(value.terminal_sha256))) return value;
  }
  async crewResumeStatus(dispatchId: string, id?: string) {
    const crew = this.#crew;
    if (!crew || !(this.#terminal instanceof PtyHostClient) ||
        (await crew.active()).spec.dispatch_id !== dispatchId || !await this.readCrewRelease(dispatchId))
      throw Error("原 Claude 终端尚未确认关闭。");
    const resumeId = id ?? await crew.lastResume();
    const ref = { session_id: this.options.id, thread_id: crew.spec.runtime, resume_key: resumeId };
    const attempt = resumeId ? crew.resume(resumeId) : undefined;
    if (!await attempt?.read("launch")) return { ...ref, state: "not_started" as const };
    const started = !!await attempt?.read("start");
    if (await attempt?.read("end")) return { ...ref, state: started ? "closed" as const : "failed" as const };
    const record = recordPath(this.options.profile, this.options.work, this.options.id);
    const endpoint = await readPtyEndpoint({ profile: this.options.profile, record });
    const ready = started && endpoint?.resume_id === resumeId && endpoint?.resume_ready && await ptyEndpointActive(endpoint);
    return { ...ref, state: ready ? "ready" as const : "unknown" as const };
  }
  async reopenCrew(resume: ClaudeCrewResume, check: () => void) {
    if (this.#stopping) await this.#stopping;
    if (this.#starting) await this.#starting.catch(() => {});
    const status = await this.crewResumeStatus(resume.dispatch_id, resume.id);
    if (status.state === "closed" || status.state === "failed") return status;
    try {
      await this.start(resume, check);
    } catch (error) {
      if (!(error as Error & { unknown?: boolean }).unknown) throw error;
    }
    return this.crewResumeStatus(resume.dispatch_id, resume.id);
  }
  async releaseCrewResource(input: CrewResourceScope, authorize: () => void | Promise<void>) {
    const prior = await this.readCrewRelease(input.dispatch_id);
    if (prior) return prior;
    if (this.#crew?.spec.runtime !== input.runtime ||
        !(this.#terminal instanceof PtyHostClient) || this.#terminal.resumeId || this.#snapshot.session_id !== input.worker.session_id ||
        this.#snapshot.thread_id !== input.worker.thread_id || this.#generation !== input.worker.generation ||
        this.#snapshot.draft || this.#snapshot.context_refs?.length)
      throw Object.assign(Error("请核对原 Claude 执行端及草稿。"), { notSent: true });
    try { await authorize(); } catch (error) { throw Object.assign(error as Error, { notSent: true }); }
    if (this.#snapshot.draft || this.#snapshot.context_refs?.length || this.#generation !== input.worker.generation)
      throw Object.assign(Error("原 Claude 执行端或草稿已变化。"), { notSent: true });
    const receipt = await this.#terminal.closeCrew(input.runtime, input.turn_id, !!input.stop_running, input.dispatch_id, input.idle_since);
    this.#set({ state: "stopped", crew_resource_receipt: receipt });
    await this.#save(true);
    await this.#release();
    return receipt;
  }
  terminalCheckpoint() {
    return this.#terminal instanceof PtyHostClient ? undefined : this.#terminal.checkpoint();
  }
  async terminalRecovery(): Promise<SessionSnapshot> {
    if (!(this.#terminal instanceof PtyHostClient)) {
      return { ...this.snapshot(), terminal_checkpoint: this.#terminal.checkpoint() };
    }
    const generation = this.#generation;
    const view = await this.#terminal.read();
    if (generation !== this.#generation) throw Error("终端已重新连接，请重新读取原输出。");
    return {
      ...this.snapshot(false), terminal_replay: view.replay, terminal_replay_sizes: view.replaySizes,
      terminal_sequence: view.sequence, terminal_output_end: view.outputEnd, terminal_checkpoint: view.checkpoint,
      terminal_clear_sequence: view.clearSequence,
      terminal_observation: this.#terminal.connected ? view.observation : undefined,
    };
  }
  async shellSplitDirectory(generation: number) {
    if (this.#generation !== generation || this.#snapshot.client !== "shell")
      throw Error("原终端已变化，请重新分屏。");
    const terminal = this.#terminal;
    if (!terminal.connected) return;
    const pid = terminal.pid;
    const checkOwner = () => {
      if (this.#generation !== generation || this.#terminal !== terminal || terminal.pid !== pid || !terminal.connected)
        throw Error("原终端已变化，请重新分屏。");
    };
    const liveDirectory = () => terminal.observation?.cwd_local === true ? terminal.observation.cwd : undefined;
    const launchDirectory = () => terminal.observation?.cwd_local === undefined ? terminal.observation?.cwd : undefined;
    const changed = Symbol("directory changed");
    const deadline = performance.now() + 1000;
    const timeout = delay(1000, undefined, {ref:false});
    let report = liveDirectory();
    let reportVersion = 0;
    let wakeLookup: (() => void) | undefined;
    const onChange = () => {
      const latest = liveDirectory();
      if (terminal.connected && latest === report) return;
      report = latest;
      reportVersion++;
      wakeLookup?.();
    };
    this.#terminalObservationListeners.add(onChange);
    try {
      let checkedVersion: number | undefined;
      let processDirectory: Promise<string | undefined> | undefined;
      while (performance.now() < deadline) {
        const observedVersion = reportVersion;
        const checkingReport = report !== undefined && checkedVersion !== observedVersion;
        const nextReport = new Promise<typeof changed>(resolve => { wakeLookup = () => resolve(changed); });
        const lookup = checkingReport
          ? existingShellDirectory(report)
          : (processDirectory ??= this.#readShellProcessDirectory(pid));
        const directory = await Promise.race([lookup, nextReport, timeout]);
        checkOwner();
        if (observedVersion !== reportVersion || directory === changed) continue;
        if (directory) return directory;
        if (!checkingReport) break;
        checkedVersion = observedVersion;
      }
      return launchDirectory();
    } finally {
      this.#terminalObservationListeners.delete(onChange);
    }
  }
  async #readShellProcessDirectory(pid: number | undefined) {
    if (!pid || !["darwin", "linux"].includes(process.platform)) return;
    if (this.#shellCwdLookup?.pid !== pid) {
      // One lookup per active shell, including while a timed-out helper is still exiting.
      const result = process.platform === "linux"
        ? readlink(`/proc/${pid}/cwd`).catch(() => undefined).then(existingShellDirectory)
        : macShellDirectory(pid);
      this.#shellCwdLookup = {pid, result};
      void result.finally(() => {
        if (this.#shellCwdLookup?.result === result) this.#shellCwdLookup = undefined;
      });
    }
    return this.#shellCwdLookup.result;
  }
  snapshot(includeReplay=true):SessionSnapshot{return {...structuredClone(this.#snapshot),generation:this.#generation,terminal_connected:this.#terminal.connected,terminal_sequence:this.#terminal.sequence,terminal_output_end:this.#terminal.outputEnd,terminal_observation:this.#terminal.observation,
    terminal_clear_sequence:this.#terminal.clearSequence,
    ...(this.#terminal.connected && this.#geminiActivity ? {terminal_activity: this.#geminiActivity} : {}),
    ...(this.#terminal.connected && this.#geminiActivityId ? {terminal_activity_id: this.#geminiActivityId} : {}),
    ...(this.#terminal.connected && ["ready", "running"].includes(this.#snapshot.state) && this.#terminalRequests.length
      ? {terminal_request_ids: [...this.#terminalRequests]} : {}),
    ...(this.#crew&&this.#terminal instanceof PtyHostClient&&this.#terminal.connected&&!this.#terminal.resumeId?{crew_runtime:this.#crew.spec.runtime}:{}),...(includeReplay?{terminal_replay:this.#terminal.replay,terminal_replay_sizes:this.#terminal.replaySizes}:{})};}
  async load(){if(this.#loaded)return this.snapshot();const saved=await loadRecord(recordPath(this.options.profile,this.options.work,this.options.id),this.options.work,this.options.cwd);if(saved){if(saved.client!==this.options.launch.client)throw Error("终端引擎与原记录不一致。");const {input_generation,request_generation,claude_crew,claude_terminal,gemini_terminal,opencode_terminal_id,opencode_terminal_nonce,pi_terminal,...projection}=saved;this.#generation=input_generation??Date.now();this.#snapshot={...this.#snapshot,...projection,client:saved.client,state:"idle"};this.#gemini=gemini_terminal;this.#claudeTerminal=claude_terminal;this.#openCodeId=opencode_terminal_id;this.#openCodeNonce=opencode_terminal_nonce;this.#piTerminal=pi_terminal;if(claude_crew)this.#bindCrew(claude_crew);}this.#loaded=true;return this.snapshot();}
  async start(resume?: ClaudeCrewResume, check = () => {}){if(this.#stopping)await this.#stopping;if(this.#starting)return this.#starting;this.#starting=this.#start(resume, check);try{return await this.#starting;}finally{this.#starting=undefined;}}
  async restoreShell(generation:number){
    if(this.options.launch.client!=="shell"||!this.terminalIsRemote)throw Error("没有可接回的原生线程身份或独立终端。");
    if(this.#stopping||this.#starting||generation!==this.#generation)throw Error("终端状态或输入代次已变化，请重新读取。");
    this.#starting=this.#start(undefined,undefined,generation);
    try{return await this.#starting;}finally{this.#starting=undefined;}
  }
  async #start(resume?: ClaudeCrewResume, check = () => {},shellGeneration?:number){
    if(this.#terminal.connected){
      if (resume && (!(this.#terminal instanceof PtyHostClient) || this.#terminal.resumeId !== resume.id))
        throw Error("Claude 会话已打开，请读取原恢复标识。");
      await this.#syncCrew(this.#generation);
      return this.snapshot();
    }
    await this.#acquire();
    let pendingRuntime: string | undefined;
    try{
      if(shellGeneration!==undefined){
        if(shellGeneration!==this.#generation)throw Error("终端输入代次已变化，请重新读取。");
        const {profile,work,id}=this.options;
        const endpoint=await readPtyEndpoint({profile,record:recordPath(profile,work,id)});
        if(!endpoint?.enginePid||!await ptyEndpointActive(endpoint))throw Error("原 Shell 已退出或尚未启动，没有新建终端。");
      }
      await this.#syncNativeTerminal();
      await this.#advance();
      this.#set({state:"starting",error:undefined});
      this.#observeTerminalAfter = Date.now();
      this.#terminalTurnResults.clear();
      this.#terminalRequests = [];
      this.#terminalNotifiedRequests.clear();
      const events = this.#terminalEvents();
      if (this.#terminal instanceof PtyHostClient && await this.#terminal.attach(events)) {
        if (resume && this.#terminal.resumeId !== resume.id) throw Error("Claude 会话已打开，请读取原恢复标识。");
        await this.#confirmGeminiLaunch();
        await this.#confirmPiTerminal();
        this.#watchNativeRoute();
        this.#syncGeminiActivity();
        this.#set({ state: this.#geminiSessionState(), ...(this.#terminal.resumeId ? { crew_rest: undefined, turn_id: undefined } : {}) });
        await this.#syncNativeTerminal();
        await this.#syncCrew(this.#generation);
        await this.#save();
        return this.snapshot();
      }
      if(shellGeneration!==undefined)throw Error("原 Shell 连接已中断，没有新建终端。");
      const crew = this.#crew;
      if (!resume && await crew?.read("launch")) throw Error("原 Claude 执行端已退出或失联，请核对原派发。");
      if (resume) {
        const original = await this.crewResumeStatus(resume.dispatch_id);
        if (original.state === "unknown")
          throw Object.assign(Error("原 Claude 恢复仍待核对。"), { unknown: original.resume_key === resume.id });
        const attempt = await this.crewResumeStatus(resume.dispatch_id, resume.id);
        if (attempt.state !== "not_started") throw Error("请读取原 Claude 恢复回执。");
      }
      const command=await resolveEngine(this.options.launch.client,this.options.machineMcpBinary?path.dirname(this.options.machineMcpBinary):undefined);
      await mkdir(this.options.cwd,{recursive:true,mode:0o700});
      const args:string[]=[];const client=this.options.launch.client;
      let modelArgument = this.#snapshot.model;
      const context = this.#snapshot.bot_context;
      let claudeBotSkills: PtyLaunch["claudeBotSkills"];
      this.#claudeSkillInput = undefined;
      let cwd = this.options.cwd;
      if (client === "shell") {
        cwd = await existingShellDirectory(this.options.shellLaunchCwd) ?? cwd;
        args.push(...await prepareShellStartup(command, this.options.profile));
      }
      if(client!=="shell"){
        const previous=this.#snapshot.storage_binding;
        if(this.options.machineMcpBinary&&this.options.machineDirectory&&this.options.machineNodeBinary&&this.options.machineRelay){
          const packaged = this.options.packagedTerminalRuntime;
          let staged: Awaited<ReturnType<typeof preparePtyMachineRuntime>> | undefined;
          if (packaged && this.#terminal instanceof PtyHostClient) {
            await reclaimDesktopRuntimes(this.options.profile).catch(() => {});
            staged = await preparePtyMachineRuntime(packaged, this.options.profile, "pty");
            pendingRuntime = staged.name;
          }
          const machine = staged?.machine ?? {
            mcp: this.options.machineMcpBinary,
            cli: path.join(path.dirname(this.options.machineMcpBinary),process.platform==="win32"?"hetu.exe":"hetu"),
            node: this.options.machineNodeBinary,
            relay: this.options.machineRelay,
          };
          const env = staged && packaged
            ? {...ptyMachineEnvironment(command.env, packaged, staged.directory), HETU_PLUGIN_NODE: machine.node}
            : command.env;
          const launch=await prepareExternalLaunch({providerId:client,mode:"tui",directory:this.options.cwd,binding:{workspace:this.options.cwd,accessDirectory:this.options.machineDirectory,title:this.#snapshot.title??engineName(client),workRef:this.options.work,localSettings:!this.options.work},...machine,binary:command.binary,codexBinary:command.binary,env,expectedStorage:previous,bindStorage:async storage=>{this.#snapshot.storage_binding=storage;await this.#save();},botContext:this.#snapshot.bot_context});
          args.push(...launch.args);command.env=launch.env;
          if (launch.refreshClaudeSkills && context) {
            if (this.#terminal instanceof PtyHostClient)
              claudeBotSkills = { directory: this.options.machineDirectory, context, work: this.options.work };
            else this.#claudeSkillInput = claudeBotTerminalInput(launch.refreshClaudeSkills);
          }
          if (client === "gemini") await this.#prepareGeminiLaunch(command);
          if ((client === "claude-code" || client === "claude-agent-teams") && !crew)
            await this.#prepareClaudeTerminal(command);
          const version = launch.openCodeTerminalVersion;
          if (version && compareExternalVersions(version, "2.0.18") >= 0) {
            check();
            args.push(...await this.#prepareOpenCodeLaunch(command));
            modelArgument = undefined;
          } else if (this.#openCodeId || version && compareExternalVersions(version, "2.0.0") >= 0 && modelArgument) {
            throw Error("请使用支持原生会话的 OpenCode 版本，再打开原终端。");
          }
        }else{
          command.env=externalEnvironment(command.env);
          if (this.#gemini) throw Error("当前宿主缺少 Gemini 原会话恢复所需的终端组件。");
          if (this.#claudeTerminal) throw Error("当前宿主缺少 Claude 原会话恢复所需的终端组件。");
          if (this.#openCodeId) throw Error("当前宿主缺少 OpenCode 原会话恢复所需的终端组件。");
          const storage=await resolveExternalStorageBinding(client,command.binary,command.env,this.options.cwd,previous?.profile);
          if(previous&&!canBindExternalStorage(previous,storage))throw Error("原终端的引擎或存储目录已变化，未启动替代会话。");
          this.#snapshot.storage_binding=storage;await this.#save();
          args.push(...(externalProvider(client).args??[]));
          if(storage.profile){command.env.HERMES_HOME=storage.profile.selected;args.push(...hermesProfileArgs(storage.profile));}
        }
        if (client === "pi") args.push(...await this.#preparePiLaunch(command));
      }
      if(modelArgument){const flags=client!=="shell"?externalProvider(client).modelArgs:undefined;if(!flags)throw Error("此引擎尚无固定模型的原生启动合同，请使用聊天会话。");args.push(...flags,modelArgument);}
      if(client==="claude-agent-teams")command.env.CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS="1";
      if (resume && (!crew || !await new ClaudeTranscriptHistory(this.options.cwd, command.env, crew.spec.runtime).exists()))
        throw Error("Claude 原对话记录无法读取。");
      check();
      const launch = {...command,args,cwd,...events,
        machineRuntime: pendingRuntime,
        ...(client === "gemini" ? { observeGemini: true, geminiTerminal: this.#gemini } : {}),
        ...(client === "pi" ? { piTerminal: this.#piTerminal } : {}),
        ...(this.#openCodeNonce ? { openCodeRoute: this.#openCodeNonce } : {}),
        ...((client === "claude-code" || client === "claude-agent-teams") && !crew ? { claudeTerminal: this.#claudeTerminal } : {}),
        ...(claudeBotSkills ? { claudeBotSkills } : {}),
        ...(crew ? { claudeCrew: crew.spec } : {}), ...(resume ? { claudeResume: resume } : {}),
        ...(crew && !resume ? { crewWork: this.options.work } : {})};
      if (this.#terminal instanceof PtyHostClient)
        await this.#terminal.startProcess(launch, async pid => {
          if (pendingRuntime && process.platform !== "win32")
            await assignDesktopRuntime(ptyMachineRuntimePath(this.options.profile, pendingRuntime), "pty", pid);
          pendingRuntime = undefined;
        });
      else {
        this.#terminal.startProcess(launch);
        await this.#lease.update(this.#terminal.pid);
      }
      if(!this.#terminal.connected)throw Error(engineName(client)+"已退出，请在原会话中重试。");
      await this.#confirmGeminiLaunch();
      await this.#confirmClaudeTerminal();
      await this.#confirmPiTerminal();
      this.#watchNativeRoute();
      this.#syncGeminiActivity();
      this.#set({state:this.#geminiSessionState(),...(resume?{crew_rest:undefined,turn_id:undefined}:{})});await this.#save();return this.snapshot();
    }catch(error){
      if (pendingRuntime) await releasePtyMachineRuntime(this.options.profile, pendingRuntime).catch(() => {});
      if (this.#terminal instanceof PtyHostClient) await this.#terminal.detach().catch(() => {});
      else await this.#terminal.close();
      this.#set({state:"failed",error:(error as Error).message});
      await this.#release();
      throw error;
    }
  }
  async #prepareOpenCodeLaunch(command: { binary: string; env: NodeJS.ProcessEnv }) {
    const id = this.#openCodeId ?? "ses_" + randomUUID().replaceAll("-", "");
    if (!this.#openCodeId) {
      this.#openCodeId = id;
      await this.#save(true);
    }
    const args = await prepareOpenCodeTerminal({...command, cwd: this.options.cwd}, id, !!this.#snapshot.thread_id, this.#snapshot.model);
    const nonce = randomUUID().replaceAll("-", "");
    await prepareOpenCodeRoute(this.options.cwd, command.env, id, nonce);
    this.#openCodeNonce = nonce;
    this.#snapshot = {...this.#snapshot, thread_id: id};
    await this.#save(true);
    return args;
  }
  async #syncOpenCode() {
    while (this.#openCodeSync) await this.#openCodeSync;
    const nonce = this.#openCodeNonce;
    if (!nonce || !this.#held) return;
    const synchronize = async () => {
      const receipt = await readOpenCodeRoute(this.options.cwd, nonce);
      if (!receipt || !this.#held || this.#openCodeNonce !== nonce) return;
      const { id } = receipt;
      const previous = this.#openCodeId;
      if (id !== previous) {
        this.#terminalRequests = [];
        this.#openCodeId = id;
        this.#snapshot = {...this.#snapshot, thread_id: id};
        try {
          await this.#advance();
        } catch (error) {
          this.#openCodeId = previous;
          this.#snapshot = {...this.#snapshot, thread_id: previous};
          throw error;
        }
        this.#terminalTurnResults.clear();
        this.#set({});
      }
      if (!this.#terminal.connected || this.#stopping ||
          !["ready", "running"].includes(this.#snapshot.state)) return;
      this.#terminalAttention(receipt.active?.id, receipt.requests ?? [],
        (receipt.results ?? []).map(result => ({...result, finished: result.finished ?? result.started})));
    };
    const pending = synchronize();
    this.#openCodeSync = pending;
    try { await pending; }
    finally { if (this.#openCodeSync === pending) this.#openCodeSync = undefined; }
  }
  #terminalAttention(
    turn_id: string | undefined,
    requests: {id: string; firstSeen: number}[],
    results: {id: string; finished: number; outcome: "complete" | "failed"}[],
    state: SessionSnapshot["state"] = turn_id || requests.length ? "running" : "ready",
  ) {
    const ids = requests.map(request => request.id);
    const requestsChanged = ids.length !== this.#terminalRequests.length ||
      ids.some((id, index) => id !== this.#terminalRequests[index]);
    this.#terminalRequests = ids;
    if (requestsChanged || turn_id !== this.#snapshot.turn_id || state !== this.#snapshot.state)
      this.#set({ state, turn_id });
    for (const request of requests) {
      if (request.firstSeen < this.#observeTerminalAfter || this.#terminalNotifiedRequests.has(request.id)) continue;
      this.#terminalNotifiedRequests.add(request.id);
      if (this.#terminalNotifiedRequests.size > 256)
        this.#terminalNotifiedRequests.delete(this.#terminalNotifiedRequests.values().next().value!);
      const event = agentAttention(this.snapshot(false), "input", request.id);
      if (event) this.options.emit(event);
    }
    for (const result of results) this.#emitTerminalResult(result);
  }
  #emitTerminalResult(result: {id: string; finished: number; outcome: "complete" | "failed"}) {
    if (result.finished < this.#observeTerminalAfter || this.#terminalTurnResults.has(result.id)) return;
    this.#terminalTurnResults.add(result.id);
    if (this.#terminalTurnResults.size > 32) this.#terminalTurnResults.delete(this.#terminalTurnResults.values().next().value!);
    const event = agentAttention(this.snapshot(false), result.outcome, result.id);
    if (event) this.options.emit(event);
  }
  async #prepareClaudeTerminal(command: { binary: string; env: NodeJS.ProcessEnv }) {
    const {cwd, machineNodeBinary: node, ptyHostScript: worker} = this.options;
    if (!node || !worker || process.platform === "win32") {
      if (this.#claudeTerminal) throw Error("当前宿主缺少 Claude 原会话恢复所需的终端组件。");
      return;
    }
    const version = await probeExternalVersion({...command, cwd, minimumVersions: ["2.1.332"]});
    if (version.status !== "supported") {
      if (this.#claudeTerminal) throw Error("请恢复支持原生会话恢复的 Claude 版本，再打开原终端。");
      return;
    }
    const previous = this.#claudeTerminal;
    const original = previous && this.#snapshot.thread_id;
    const hasHistory = !!original && await new ClaudeTranscriptHistory(cwd, command.env, original).exists();
    const empty = original && previous?.source === "startup" && await readClaudeTerminalJournal(cwd, previous);
    if (original && !hasHistory && !(empty && empty.thread === original && empty.endedWithoutPrompt))
      throw Error("Claude 原对话记录无法读取。");
    const launch: ClaudeTerminalLaunch = {
      nonce: randomUUID(), thread: original ?? randomUUID(), source: hasHistory ? "resume" : "startup",
    };
    this.#claudeTerminal = launch;
    this.#snapshot = {...this.#snapshot, thread_id: original, turn_id: undefined};
    await this.#save(true);
  }
  async #confirmClaudeTerminal() {
    const launch = this.#claudeTerminal;
    if (launch?.source !== "resume") return;
    const deadline = Date.now() + 12_000;
    while (this.#terminal.connected && Date.now() < deadline) {
      const receipt = await readClaudeTerminalJournal(this.options.cwd, launch);
      if (receipt?.thread === launch.thread && this.#terminal.connected) return;
      await delay(50);
    }
    await this.#terminal.close();
    throw Error("Claude 未确认恢复原会话，请检查原目录的信任状态与会话记录。");
  }
  async #syncClaudeTerminal() {
    while (this.#claudeSync) await this.#claudeSync;
    const launch = this.#claudeTerminal;
    if (!launch || !this.#held || !this.#terminal.connected || this.#stopping) return;
    const current = () => this.#held && this.#terminal.connected && !this.#stopping && this.#claudeTerminal === launch;
    const synchronize = async () => {
      const receipt = await readClaudeTerminalJournal(this.options.cwd, launch, this.#snapshot.thread_id);
      if (!receipt || !current()) return;
      const previous = this.#snapshot.thread_id;
      if (receipt.thread !== previous) {
        this.#terminalRequests = [];
        this.#snapshot = {...this.#snapshot, thread_id: receipt.thread};
        try {
          if (previous) await this.#advance();
          else await this.#save(true);
        } catch (error) {
          this.#snapshot = {...this.#snapshot, thread_id: previous};
          throw error;
        }
        this.#terminalTurnResults.clear();
        this.#set({});
      }
      if (!["ready", "running"].includes(this.#snapshot.state)) return;
      const active = receipt.active;
      const config = this.#snapshot.storage_binding?.directories.find(row => row.name === "CLAUDE_CONFIG_DIR")?.canonical;
      if (config && this.#claudeHistory?.thread !== receipt.thread) this.#claudeHistory = {
        thread: receipt.thread,
        instance: new ClaudeTranscriptHistory(this.options.cwd, {CLAUDE_CONFIG_DIR: config}, receipt.thread),
      };
      const observed = await this.#claudeHistory?.instance.terminalTurns(active?.id, receipt.stopped, receipt.idleTeammates);
      if (!current()) return;
      const results: {id: string; finished: number; outcome: "complete" | "failed"}[] = [...receipt.results];
      if (observed) for (const [id, finished] of observed.completed) {
        if (!observed.taskNotifications.has(id))
          results.push({id, finished: Math.max(finished, receipt.childFinishes.get(id) ?? 0), outcome: "complete"});
      }
      const running = active && !(observed && (observed.completed.has(active.id) || observed.interrupted)) ? active.id : undefined;
      const requests = receipt.requests.filter(request => Date.now() - request.firstSeen >= 500 &&
        (request.agent || running && !(request.tool && observed?.resolved.has(request.tool))));
      const dialogs = receipt.dialogs.filter(dialog => dialog.agent || !dialog.prompt ||
        !(observed && (observed.completed.has(dialog.prompt) || observed.interrupted && dialog.prompt === active?.id)));
      this.#terminalAttention(running ?? receipt.childPrompt ?? observed?.waitingForBackground, [...requests, ...dialogs], results);
    };
    const pending = synchronize();
    this.#claudeSync = pending;
    try { await pending; }
    finally { if (this.#claudeSync === pending) this.#claudeSync = undefined; }
  }
  #syncNativeTerminal() {
    if (this.#piTerminal) return this.#syncPiTerminal();
    return this.#openCodeNonce ? this.#syncOpenCode() : this.#claudeTerminal ? this.#syncClaudeTerminal() : this.#syncGemini();
  }
  async #preparePiLaunch(command: { binary: string; env: NodeJS.ProcessEnv }) {
    const {cwd, profile} = this.options;
    const version = await probeExternalVersion({...command, cwd, minimumVersions: ["1.8.0"]});
    const previous = this.#piTerminal;
    if (version.status !== "supported") {
      if (previous) throw Error("请恢复支持原生会话恢复的 Pi 版本，再打开原终端。");
      return [];
    }
    const receipt = previous && await readPiTerminalReceipt(profile, previous);
    if (previous && !receipt && this.#snapshot.thread_id &&
        (!previous.file || previous.thread !== this.#snapshot.thread_id)) throw Error("Pi 原生会话回执无法读取。");
    const original = receipt?.current ?? (previous?.file ? {thread: previous.thread, file: previous.file} : undefined);
    const thread = original?.thread ?? previous?.thread ?? randomUUID();
    const hasFile = !!original && await verifyPiTerminalFile(cwd, original);
    if (!hasFile && (receipt?.entered || previous?.file)) throw Error("Pi 原会话文件无法读取。");
    const launch = {nonce: randomUUID(), thread, ...(hasFile && original ? {file: original.file} : {})};
    const args = await preparePiTerminal(cwd, profile, launch);
    this.#piTerminal = launch;
    try { await this.#save(true); }
    catch (error) { this.#piTerminal = previous; throw error; }
    this.#piBranch = undefined;
    return args;
  }
  async #confirmPiTerminal() {
    const launch = this.#piTerminal;
    if (!launch) return;
    const deadline = Date.now() + 8000;
    do {
      if (await readPiTerminalReceipt(this.options.profile, launch)) {
        await this.#syncPiTerminal();
        return;
      }
      if (!this.#terminal.connected) break;
      await delay(50);
    } while (Date.now() < deadline);
    throw Error("Pi 没有报告原生会话身份，请查看原终端后重试。");
  }
  async #syncPiTerminal() {
    while (this.#piSync) await this.#piSync;
    const launch = this.#piTerminal;
    if (!launch || !this.#held) return;
    const generation = this.#generation;
    const synchronize = async () => {
      const receipt = await readPiTerminalReceipt(this.options.profile, launch);
      let expectedGeneration = generation;
      const current = () => this.#held && this.#piTerminal === launch && expectedGeneration === this.#generation;
      if (!receipt || !current()) return;
      const threadChanged = receipt.current.thread !== this.#snapshot.thread_id;
      const branchChanged = this.#piBranch !== undefined && receipt.branch !== undefined && this.#piBranch !== receipt.branch;
      if (threadChanged || branchChanged) {
        const previous = this.#snapshot.thread_id;
        this.#snapshot = {...this.#snapshot, thread_id: receipt.current.thread};
        try {
          if (previous) {
            const saving = this.#advance();
            expectedGeneration = this.#generation;
            await saving;
          } else await this.#save(true);
        }
        catch (error) { this.#snapshot = {...this.#snapshot, thread_id: previous}; throw error; }
        if (!current()) return;
        this.#piBranch = receipt.branch;
        if (threadChanged) {
          this.#terminalRequests = [];
          this.#terminalTurnResults.clear();
        }
        this.#set({});
      } else this.#piBranch = receipt.branch;
      if (!["ready", "running"].includes(this.#snapshot.state) || !this.#terminal.connected) return;
      const {turn, request, results} = receipt;
      const waiting = request && Date.now() - request.firstSeen >= 500 ? [request] : [];
      if (receipt.available) this.#terminalAttention(turn, waiting, results);
      else this.#terminalAttention(undefined, [], []);
    };
    const pending = synchronize();
    this.#piSync = pending;
    try { await pending; }
    finally { if (this.#piSync === pending) this.#piSync = undefined; }
  }
  async #prepareGeminiLaunch(command: { binary: string; env: NodeJS.ProcessEnv }) {
    const {cwd, machineNodeBinary: node, ptyHostScript: worker} = this.options;
    if (!node || !worker || process.platform === "win32") {
      if (this.#gemini) throw Error("当前宿主缺少 Gemini 原会话恢复所需的终端组件。");
      return;
    }
    const minimumVersions = externalProvider("gemini").structured!.minimumVersions!;
    const installed = await probeExternalVersion({...command, cwd, minimumVersions, timeoutMs: 10_000});
    if (installed.status !== "supported") {
      if (this.#gemini && installed.status === "unknown") throw Error("暂时无法核对原 Gemini CLI 的版本，请在原终端重试。");
      if (this.#gemini) throw Error("请恢复支持原生会话恢复的 Gemini 版本，再打开原终端。");
      return;
    }
    const launch: GeminiTerminalLaunch = {
      id: this.#snapshot.thread_id ?? this.#gemini?.id ?? randomUUID(),
      nonce: randomUUID(),
      source: this.canResumeNative ? "resume" : "startup",
    };
    this.#gemini = launch;
    await this.#save(true);
  }
  async #syncGemini() {
    while (this.#geminiSync) await this.#geminiSync;
    const launch = this.#gemini;
    if (!launch || !this.#held) return;
    const synchronize = async () => {
      const id = await readGeminiActiveSession(this.options.cwd, launch);
      const previous = this.#snapshot.thread_id;
      if (!id || !this.#held || this.#gemini !== launch) return;
      if (id !== previous) {
        this.#terminalRequests = [];
        this.#snapshot = {...this.#snapshot, thread_id: id};
        try {
          if (previous) await this.#advance();
          else await this.#save(true);
        } catch (error) {
          this.#snapshot = {...this.#snapshot, thread_id: previous};
          throw error;
        }
        this.#set({});
      }
      if (!this.#terminal.connected || this.#stopping || !["ready", "running"].includes(this.#snapshot.state)) return;
      const request = this.#terminal.geminiPermission;
      const pending = request && Date.now() - request.firstSeen >= 500 ? [request] : [];
      this.#terminalAttention(undefined, pending, [], this.#geminiSessionState());
    };
    const pending = synchronize();
    this.#geminiSync = pending;
    try { await pending; }
    finally { if (this.#geminiSync === pending) this.#geminiSync = undefined; }
  }
  async #confirmGeminiLaunch() {
    const launch = this.#gemini;
    if (!launch) return;
    if (launch.source === "resume") {
      const deadline = Date.now() + 12_000;
      while (this.#terminal.connected && Date.now() < deadline) {
        if (await readGeminiTerminalReceipt(this.options.cwd, launch) && this.#terminal.connected) {
          this.#geminiConfirmed = launch.nonce;
          break;
        }
        await delay(50);
      }
      if (this.#geminiConfirmed !== launch.nonce) {
        await this.#terminal.close();
        throw Error("Gemini 未确认恢复原会话，请检查原目录的信任状态与会话记录。");
      }
    }
    await this.#syncGemini();
  }
  async #settleGeminiTurn(connection: number, readyAt: number) {
    const launch = this.#gemini;
    const directories = this.#snapshot.storage_binding?.directories;
    const profile = (directories?.find(row => row.name === "GEMINI_CLI_HOME") ??
      directories?.find(row => row.name === "HOST_HOME"))?.canonical;
    if (!launch || !profile || !this.#held || this.#stopping) return;
    const {cwd} = this.options;
    const observeAfter = this.#observeTerminalAfter;
    const thread = await readGeminiActiveSession(cwd, launch);
    if (!thread) return;
    const result = await readGeminiTerminalResult(cwd, launch, thread, profile, readyAt, observeAfter);
    if (!result) return;
    await this.#syncGemini();
    if (this.#terminalConnection !== connection || this.#gemini !== launch || this.#stopping ||
        !this.#held || !this.#terminal.connected || this.#snapshot.thread_id !== thread) return;
    this.#emitTerminalResult(result);
  }
  #watchNativeRoute() {
    if (!this.#gemini && !this.#openCodeNonce && !this.#claudeTerminal && !this.#piTerminal) return;
    if (this.#nativeRouteWatch) clearInterval(this.#nativeRouteWatch);
    const poll = setInterval(() => {
      if (!this.#terminal.connected || !this.#held) {
        clearInterval(poll);
        if (this.#nativeRouteWatch === poll) this.#nativeRouteWatch = undefined;
      } else if (!this.#geminiSync && !this.#openCodeSync && !this.#claudeSync && !this.#piSync) void this.#syncNativeTerminal().catch(() => {});
    }, this.#openCodeNonce || this.#piTerminal ? 100 : 250);
    poll.unref();
    this.#nativeRouteWatch = poll;
  }
  async runShellQuickCommand(data: string, verify: () => Promise<void>, checkSource: () => void) {
    const terminal = this.#terminal, generation = this.#generation, pid = terminal.pid;
    const checkConnection = () => {
      if (this.#snapshot.client !== "shell" || this.#generation !== generation || this.#stopping ||
          !terminal.connected || terminal.pid !== pid)
        throw Error("新终端已退出或切换，快捷命令未发送。");
    };
    let writing = false;
    try {
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: unknown) => {
          clearTimeout(timeout);
          this.#terminalObservationListeners.delete(observe);
          if (error) reject(error);
          else resolve();
        };
        const observe = () => {
          try {
            checkConnection();
            if (terminal.observation?.prompt_ready) finish();
          } catch (error) { finish(error); }
        };
        const timeout = setTimeout(() => finish(Error("新终端未报告可用提示符，快捷命令未发送。")), 8000);
        this.#terminalObservationListeners.add(observe);
        observe();
      });
      await verify();
      checkSource();
      checkConnection();
      if (!terminal.observation?.prompt_ready || this.#shellInputWritten)
        throw Error("新终端的提示符或输入已变化，快捷命令未发送。");
      writing = true;
      await this.terminalInput(data, generation);
    } catch (error) {
      if (this.#generation === generation && terminal.connected && !this.#stopping) {
        this.#set({error:writing && !(error as {notSent?: boolean}).notSent
          ? "快捷命令发送结果待核对，请查看此终端。" : (error as Error).message});
      }
    }
    return this.snapshot();
  }

  async sendTerminalShortcut(version: number, verifySource: () => Promise<void>) {
    const text = this.#snapshot.tui_draft;
    const terminal = this.#terminal;
    const launch = this.#claudeTerminal;
    const gemini = this.#gemini;
    const pi = this.#piTerminal;
    const openCodeRoute = this.#openCodeNonce;
    const thread = gemini?.source === "startup" ? gemini.id
      : launch?.source === "startup" ? launch.thread : pi ? pi.thread : openCodeRoute ? this.#openCodeId : undefined;
    const generation = this.#generation, pid = terminal.pid;
    if (!(terminal instanceof PtyHostClient) || !thread || !pid || this.#snapshot.bot_context || !validTerminalQuote(text))
      throw Error("新终端不支持此快捷提示词，原草稿已保留。");
    const expected = { generation, draft_version: version };
    const check = () => {
      if (!this.#held || this.#stopping || terminal !== this.#terminal || !terminal.connected || terminal.pid !== pid ||
          launch !== this.#claudeTerminal || gemini !== this.#gemini || pi !== this.#piTerminal || openCodeRoute !== this.#openCodeNonce ||
          this.#generation !== generation ||
          this.#snapshot.draft_version !== version || this.#snapshot.tui_draft !== text ||
          this.#snapshot.thread_id && this.#snapshot.thread_id !== thread)
        throw Error("新终端的线程、提示词或输入已变化，原草稿已保留。");
    };
    const deadline = Date.now() + 8000;
    do {
      check();
      await this.#syncNativeTerminal();
      if (this.#snapshot.state === "ready" && this.#snapshot.thread_id === thread && await terminal.terminalShortcutReady()) {
        await verifySource();
        check();
        if (gemini) {
          await terminal.submitGeminiShortcut(thread, text);
          const digest = createHash("sha256").update(text).digest("hex");
          const receiptDeadline = Date.now() + 8000;
          let firstPrompt: string | undefined;
          while (terminal.connected && Date.now() < receiptDeadline) {
            firstPrompt = await readGeminiFirstPrompt(this.options.cwd, gemini);
            if (firstPrompt) break;
            await delay(50);
          }
          if (firstPrompt !== digest) throw Error("快捷提示词的发送结果待核对，原草稿已保留。");
        } else if (launch) {
          await terminal.submitClaudeShortcut(thread, text);
          await this.#confirmClaudeShortcut(terminal, launch, text);
        } else if (pi) {
          await terminal.submitPiShortcut(thread, text);
        } else {
          await terminal.submitOpenCodeShortcut(thread, text);
        }
        if (this.#generation !== generation || this.#snapshot.draft_version !== version ||
            this.#snapshot.thread_id !== thread) return this.snapshot();
        return this.updateDraft("", undefined, expected);
      }
      await delay(80);
    } while (Date.now() < deadline);
    throw Error("新终端尚未提供完整空输入框，原草稿已保留。");
  }

  async #confirmClaudeShortcut(terminal: PtyHostClient, launch: ClaudeTerminalLaunch, text: string) {
    const digest = createHash("sha256").update(text).digest("hex");
    const deadline = Date.now() + 8000;
    do {
      const receipt = await readClaudeTerminalJournal(this.options.cwd, launch);
      if (receipt?.thread === launch.thread && receipt.firstPrompt?.digest === digest) return;
      if (receipt?.firstPrompt || receipt?.ended || !terminal.connected) break;
      await delay(50);
    } while (Date.now() < deadline);
    throw Error("快捷提示词的发送结果待核对，原草稿已保留。");
  }

  terminalInput(data:string,generation:number){
    const current = () => {
      if(generation!==this.#generation||!this.#terminal.connected||this.#stopping)
        throw Object.assign(Error("终端已切换或退出，旧输入未发送。"),{notSent:true});
    };
    if (this.#claudeSkillInput && this.#terminal instanceof PtyProcess) {
      const terminal = this.#terminal;
      if (typeof data !== "string" || Buffer.byteLength(data) > 64 * 1024)
        throw Object.assign(Error("终端输入超过预算。"), {notSent:true});
      return this.#claudeSkillInput(data, current, () => terminal.write(data));
    }
    const write = () => {
      current();
      if(this.#gemini?.source==="resume"&&this.#geminiConfirmed!==this.#gemini.nonce)
        throw Object.assign(Error("Gemini 正在核对原会话，输入未发送。"),{notSent:true});
      if (this.#snapshot.client === "shell") this.#shellInputWritten = true;
      return this.#terminal.write(data);
    };
    if (this.#openCodeNonce) return this.#syncOpenCode().then(write);
    if (this.#claudeTerminal) return this.#syncClaudeTerminal().then(write);
    return this.#gemini ? this.#syncGemini().then(write) : write();
  }
  terminalResize(cols:number,rows:number,generation:number){if(generation!==this.#generation||this.#stopping)throw Error("终端执行权已变化。");return this.#terminal.resize(cols,rows);}
  terminalClear(generation: number, check = () => {}) {
    return this.#terminalScreenAction("clear", generation, check);
  }
  terminalReset(generation: number, check = () => {}) {
    return this.#terminalScreenAction("resetInputModes", generation, check);
  }
  #terminalScreenAction(action: "clear" | "resetInputModes", generation: number, check: () => void) {
    check();
    if (generation !== this.#generation || !this.#terminal.connected || this.#stopping)
      throw Object.assign(Error("原终端已变化，操作未执行。"), {notSent: true});
    return this.#terminal[action]();
  }
  async insertDraft(text:string,check=()=>{}){
    if(this.#snapshot.client==="shell")throw Error("请先创建Agent终端，再放入创作请求。");
    if(typeof text!=="string"||!text.trim()||Buffer.byteLength(text)>60_000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text))throw Error("请求为空、超出预算或包含控制字符。");
    await this.start();check();await this.updateDraft(text);check();return this.snapshot();
  }
  async pasteDraft(version:number){
    const text=this.#snapshot.draft;
    if(version!==this.#snapshot.draft_version||!text)throw Error("创作请求已变化，请重新查看。");
    if(Buffer.byteLength(text)>60_000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text))throw Error("创作请求超过预算或包含控制字符。");
    const generation = this.#generation;
    await this.terminalInput("\u001b[200~" + text + "\u001b[201~", generation);
    if (generation !== this.#generation || version !== this.#snapshot.draft_version) return this.snapshot();
    return this.updateDraft("", undefined, { generation, draft_version: version });
  }
  async pasteTerminalQuote(text: string, target: { generation: number; thread_id: string; draft_version?: number }, check = () => {}) {
    if (!validTerminalQuote(text))
      throw Object.assign(Error("终端引用为空、过长或包含控制字符。"), { notSent: true });
    const terminal = this.#terminal;
    const gemini = this.#gemini;
    const pi = this.#piTerminal;
    const openCode = this.#openCodeNonce;
    if (!(terminal instanceof PtyHostClient) || (!gemini && !pi && !openCode && !this.#claudeTerminal) || this.#crew)
      throw Object.assign(Error("原终端尚未接入引用。"), { notSent: true });
    try { await this.#syncNativeTerminal(); }
    catch { throw Object.assign(Error("原终端会话无法核对，引用未插入。"), { notSent: true }); }
    check();
    if (target.draft_version !== undefined &&
        (target.draft_version !== this.#snapshot.draft_version || text !== this.#snapshot.tui_draft))
      throw Object.assign(Error("原终端草稿已变化，未放入旧草稿。"), {notSent: true});
    if (!this.#held || this.#stopping || terminal !== this.#terminal || gemini !== this.#gemini ||
        !terminal.connected || this.#snapshot.state !== "ready" ||
        target.generation !== this.#generation || !target.thread_id ||
        target.thread_id !== this.#snapshot.thread_id || this.#terminalRequests.length)
      throw Object.assign(Error("请在原终端的完整空输入框就绪后添加引用。"), { notSent: true });
    if (gemini) return terminal.pasteGeminiQuote(target.thread_id, text);
    if (openCode) return terminal.pasteOpenCodeQuote(target.thread_id, text);
    return pi ? terminal.pastePiQuote(target.thread_id, text) : terminal.pasteClaudeQuote(target.thread_id, text);
  }
  async updateDraft(text:string,refs?:AgentContextRef[],expected?:{surface?:AgentSurface;draft_version?:number;generation?:number}){if(typeof text!=="string"||text.length>512_000)throw Error("草稿超过保存预算。");if(this.terminalIsRemote)await this.#acquire();if(expected?.generation!==undefined&&expected.generation!==this.#generation)throw Error("旧终端草稿未覆盖当前输入。");if(expected?.draft_version!==undefined&&expected.draft_version!==(this.#snapshot.draft_version??0))throw Error("原终端草稿已变化，没有放入旧建议。");const contexts=refs===undefined?undefined:validateContextRefs(refs);this.#set({draft:text,tui_draft:text,draft_version:(this.#snapshot.draft_version??0)+1,...(contexts?{context_refs:contexts}:{})});await this.#save();return this.snapshot();}
  async rename(title:string){if(this.terminalIsRemote)await this.#acquire();if(typeof title!=="string"||title.length>100||!title.trim()&&!this.#snapshot.original_title)throw Error("会话名称需为1～100字。");this.#set(title.trim()?{title:title.trim(),original_title:this.#snapshot.original_title??this.#snapshot.title}:{title:this.#snapshot.original_title,original_title:undefined});await this.#save();return this.snapshot();}
  async switchSurface(surface:AgentSurface){if(surface!=="tui")throw Error("此引擎使用原生终端。");return this.snapshot();}
  async interrupt(expected?: {generation?: number; activityId?: string}) {
    const generation = this.#generation;
    if (this.#piTerminal) {
      if (expected?.generation !== undefined && expected.generation !== generation) return this.snapshot();
      const turn = this.#snapshot.turn_id;
      const request = this.#terminalRequests[0];
      await this.#syncPiTerminal();
      if ((turn || request) && turn === this.#snapshot.turn_id && request === this.#terminalRequests[0] &&
          this.#terminal.connected && !this.#stopping && generation === this.#generation)
        await this.terminalInput("\u001b", generation);
      return this.snapshot();
    }
    if (this.#snapshot.client === "gemini") {
      const activityId = expected?.activityId ?? this.#terminal.geminiActivityId;
      if (!activityId || !this.#terminal.connected || this.#stopping) return this.snapshot();
      await this.#syncGemini();
      if (generation === this.#generation && (expected?.generation === undefined || expected.generation === generation) &&
          this.#terminal.connected && !this.#stopping)
        await this.#terminal.interruptGemini(activityId);
      return this.snapshot();
    }
    if (!this.#openCodeNonce) {
      await this.terminalInput("\u0003", generation);
      return this.snapshot();
    }
    if (this.#openCodeInterrupt) return this.#openCodeInterrupt;
    const interruption = this.#interruptOpenCode(generation);
    this.#openCodeInterrupt = interruption;
    try { return await interruption; }
    finally { if (this.#openCodeInterrupt === interruption) this.#openCodeInterrupt = undefined; }
  }
  async #interruptOpenCode(generation: number) {
    await this.#syncOpenCode();
    const turn = this.#snapshot.turn_id;
    if (!turn || generation !== this.#generation) return this.snapshot();
    await this.terminalInput("\u001b", generation);
    // OpenCode 2 requires two separate Escape presses to confirm interruption.
    await delay(160);
    await this.#syncOpenCode();
    if (this.#snapshot.turn_id === turn && generation === this.#generation)
      await this.terminalInput("\u001b", generation);
    return this.snapshot();
  }
  async stop() {
    if (this.#stopping) return this.#stopping;
    this.#stopping = this.#stop();
    try { return await this.#stopping; } finally { this.#stopping = undefined; }
  }
  async #stop() {
    if (this.#starting) await this.#starting.catch(() => {});
    if (this.#terminal instanceof PtyHostClient) {
      await this.#acquire();
      if (!this.#terminal.connected) {
        await this.#advance();
        await this.#terminal.attach(this.#terminalEvents());
      }
    } else if (!this.#held && !this.#terminal.connected && this.#snapshot.state === "stopped") return this.snapshot();
    await this.#terminal.close();
    await this.#syncNativeTerminal();
    if (Number.isSafeInteger(this.#generation + 1)) ++this.#generation;
    this.#terminalRequests = [];
    this.#set({ state: "stopped", error: undefined, turn_id: undefined });
    await this.#save();
    await this.#release();
    return this.snapshot();
  }
  async detach() {
    if (!(this.#terminal instanceof PtyHostClient)) { await this.stop(); return; }
    if (this.#starting) await this.#starting.catch(() => {});
    if (this.#stopping) await this.#stopping.catch(() => {});
    if (this.#acquiring) await this.#acquiring;
    try {
      await this.#terminal.detach();
      if (this.#terminalRequests.length) {
        this.#terminalRequests = [];
        this.#set({ state: "disconnected" });
      }
    }
    finally { await this.#release(); }
  }
  async recover(){return this.snapshot();}
  readTools(){return readSessionToolReceipts(this.options.cwd);}
  async models(){return {data:[]};}
  async send():Promise<SessionSnapshot>{throw Error("请在原生终端中发送。");}
  async respond():Promise<void>{throw Error("请在原生终端中处理请求。");}
  async #acquire() {
    if (this.#held) return;
    if (this.#acquiring) return this.#acquiring;
    this.#acquiring = (async () => {
      await this.#lease.acquire();
      try {
        this.#loaded = false;
        await this.load();
        this.#held = true;
      } catch (error) {
        await this.#lease.release();
        throw error;
      }
    })();
    try { await this.#acquiring; } finally { this.#acquiring = undefined; }
  }
  async #release() {
    if (!this.#held) return;
    await this.#saving;
    await this.#lease.release();
    this.#held = false;
  }
  async #advance() {
    this.#generation = Math.max(this.#generation + 1, Date.now());
    if (!Number.isSafeInteger(this.#generation)) throw Error("终端输入代次已达上限，已保留原记录。");
    await this.#save(true);
  }
  #terminalEvents() {
    const connection = ++this.#terminalConnection;
    let observation = this.#terminal.observation;
    this.#geminiActivity = undefined;
    this.#geminiActivityId = undefined;
    return {
      onAttach: () => {
        if (connection === this.#terminalConnection) {
          observation = this.#terminal.observation;
          this.#syncGeminiActivity();
        }
      },
      onData: (data: string, bell?: boolean, cleared?: true) => {
        if (connection !== this.#terminalConnection) return;
        for (const listener of this.#terminalObservationListeners) listener();
        const sequence = this.#terminal.sequence;
        this.options.emit({ type: "terminal", session_id: this.options.id, generation: this.#generation, sequence, data, cleared });
        if (cleared) return;
        const wasGeminiActive = this.#geminiActivity === "working" || this.#geminiActivity === "permission";
        const activityChanged = this.#syncGeminiActivity();
        if (wasGeminiActive && this.#geminiActivity === "idle")
          void this.#settleGeminiTurn(connection, Date.now()).catch(() => {});
        const permissionEnded = this.#snapshot.client === "gemini" && this.#terminalRequests.length > 0 &&
          this.#terminalRequests[0] !== this.#terminal.geminiPermission?.id;
        if (activityChanged || permissionEnded) {
          if (permissionEnded) this.#terminalRequests = [];
          this.#set(["ready", "running"].includes(this.#snapshot.state) ? {state: this.#geminiSessionState()} : {});
        } else if (observation !== this.#terminal.observation) {
          this.options.emit({ type: "snapshot", snapshot: this.snapshot(false) });
        }
        observation = this.#terminal.observation;
        if (bell) {
          const attention = agentAttention(this.snapshot(false), "bell", String(sequence));
          if (attention) this.options.emit(attention);
        }
      },
      onExit: () => {
        if (connection !== this.#terminalConnection) return;
        for (const listener of this.#terminalObservationListeners) listener();
        this.#terminalRequests = [];
        this.#set({ state: "stopped", error: undefined, turn_id: undefined });
        void this.#syncNativeTerminal().then(() => this.#save()).catch(() => {});
      },
      onDisconnect: () => {
        if (connection !== this.#terminalConnection) return;
        for (const listener of this.#terminalObservationListeners) listener();
        this.#set({ state: "disconnected", error: "终端连接中断，请重新连接原会话。" });
      },
      onCrewReceipt: (mail?: boolean) => {
        if (connection !== this.#terminalConnection) return;
        const generation = this.#generation;
        void this.#syncCrew(generation).then(() => {
          if (!mail || generation !== this.#generation || !this.options.work || !this.#crew) return;
          this.options.emit({ type: "crew_messages_changed", work_ref: this.options.work,
            session_id: this.options.id, thread_id: this.#crew.spec.runtime });
        }).catch(() => {});
      },
    };
  }
  #syncGeminiActivity() {
    if (this.#snapshot.client !== "gemini") return false;
    const activity = this.#terminal.geminiActivity;
    const id = this.#terminal.geminiActivityId;
    if (activity === this.#geminiActivity && id === this.#geminiActivityId) return false;
    this.#geminiActivity = activity;
    this.#geminiActivityId = id;
    return true;
  }
  #geminiSessionState() {
    return this.#geminiActivity === "working" || this.#geminiActivity === "permission" ? "running" : "ready";
  }
  #set(value:Partial<SessionSnapshot>){this.#snapshot={...this.#snapshot,...value,updated_at:new Date().toISOString()};this.options.emit({type:"snapshot",snapshot:this.snapshot()});}
  async #save(flush = false){const record={...this.#snapshot,input_generation:this.#generation,schema_version:1,cwd:this.options.cwd,...(this.#crew?{claude_crew:this.#crew.spec}:{}),...(this.#gemini?{gemini_terminal:this.#gemini}:{}),...(this.#claudeTerminal?{claude_terminal:this.#claudeTerminal}:{}),...(this.#openCodeId?{opencode_terminal_id:this.#openCodeId}:{}),...(this.#openCodeNonce?{opencode_terminal_nonce:this.#openCodeNonce}:{}),...(this.#piTerminal?{pi_terminal:this.#piTerminal}:{})};const save=this.#saving.then(()=>atomicJson(recordPath(this.options.profile,this.options.work,this.options.id),record,flush));this.#saving=save.catch(()=>{});await save;}
}
