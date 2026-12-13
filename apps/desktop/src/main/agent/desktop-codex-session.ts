import {ptyReplayLimit,terminalReplayTail} from "../../shared/terminal-replay.ts";
import type { AgentSessionEvent, SessionSnapshot } from "../../agent-session-contract.ts";
import { CodexDesktopClient, type RunCrewForAgent } from "./codex-desktop-client.ts";
import type { CodexDesktopMethod } from "./codex-desktop-worker.ts";
import { CodexSession, type CodexSessionOptions } from "./codex-session.ts";

export class DesktopCodexSession {
  #local: CodexSession;
  #client: CodexDesktopClient;
  #latest?: SessionSnapshot;
  #emit: (event: AgentSessionEvent) => void;
  #opening?: Promise<void>;

  constructor(options: CodexSessionOptions, runtime: { node: string; script: string }, runCrew?: RunCrewForAgent) {
    const { emit, ...launch } = options;
    this.#emit = emit;
    this.#local = new CodexSession({ ...launch, emit: () => {} });
    this.#client = new CodexDesktopClient(launch, runtime, event => {
      if (event.type === "snapshot") this.#accept(event.snapshot);
      if (event.type === "terminal" && this.#latest && event.generation === this.#latest.generation
        && event.sequence === (this.#latest.terminal_sequence ?? 0) + 1) {
        const replay = event.cleared ? "" : (this.#latest.terminal_replay ?? "") + event.data;
        this.#latest.terminal_replay = terminalReplayTail(replay);
        if (event.cleared || replay.length > ptyReplayLimit) this.#latest.terminal_replay_sizes = undefined;
        if (event.cleared) {
          this.#latest.terminal_clear_sequence = event.sequence;
          this.#latest.terminal_checkpoint = undefined;
        }
        this.#latest.terminal_sequence = event.sequence;
        this.#latest.terminal_output_end = (this.#latest.terminal_output_end ?? 0) + event.data.length;
      }
      emit(event);
    }, () => {
      if (!this.#latest?.terminal_connected && !this.#latest?.thread_id) return;
      if (this.#latest.state === "stopped") return;
      this.#latest = { ...this.#latest, state: "disconnected", terminal_connected: false,
        crew_delivery_ready: undefined, error: "Codex 桌面连接中断，请重新接入原会话。" };
      emit({ type: "snapshot", snapshot: this.snapshot() });
    }, runCrew);
  }

  get retained() { return !this.snapshot(false).placeholder; }
  snapshot(includeReplay = true): SessionSnapshot {
    if (!this.#latest) return this.#local.snapshot(includeReplay);
    const { terminal_replay, terminal_replay_sizes, terminal_checkpoint, ...rest } = this.#latest;
    return structuredClone(includeReplay ? this.#latest : rest);
  }
  async load() {
    await this.#local.load();
    await this.#connect(false);
    return this.snapshot();
  }
  async detach() { await this.#client.detach(); }
  async stop() {
    await this.#connect(false);
    if (!this.#client.connected) return this.#local.stop();
    return this.#invoke("stop");
  }
  terminalRecovery = async () => {
    await this.#connect(false);
    return this.#client.connected ? this.#client.call("terminalRecovery") : this.snapshot();
  };
  start = this.#command("start");
  updateDraft = this.#command("updateDraft");
  switchSurface = this.#command("switchSurface");
  terminalInput = this.#command("terminalInput");
  terminalResize = this.#command("terminalResize");
  terminalClear(generation: number, check = () => {}) {
    return this.#terminalScreenAction("terminalClear", generation, check);
  }
  terminalReset(generation: number, check = () => {}) {
    return this.#terminalScreenAction("terminalReset", generation, check);
  }
  async #terminalScreenAction(method: "terminalClear" | "terminalReset", generation: number, check: () => void) {
    await this.#connect(false);
    check();
    return this.#client.callChecked(method, [generation], check);
  }
  removeContext = this.#command("removeContext");
  send = this.#command("send");
  async chatQueue(command: Parameters<CodexSession["chatQueue"]>[0], check: () => void) {
    await this.#connect(true);
    check();
    const snapshot = await this.#client.callChecked("chatQueue", [command], check);
    this.#accept(snapshot);
    return snapshot;
  }
  async sendQueued(args:Parameters<CodexSession["send"]>,check:()=>void){
    await this.#connect(false);
    check();
    return this.#client.callChecked("sendQueued",args,check);
  }
  async sendCrewTask(input:Parameters<CodexSession["sendCrewTask"]>[0], check=()=>{}) {
    await this.#connect(false);
    check();
    return this.#client.callChecked("sendCrewTask",[input],check);
  }
  async sendCrewMessage(input: Parameters<CodexSession["sendCrewMessage"]>[0], check: () => void) {
    check();
    return this.#client.callChecked("sendCrewMessage", [input], check);
  }
  async readCrewTurn(thread_id:string,turn_id:string) {
    await this.#connect(false);
    return this.#client.connected ? this.#client.call("readCrewTurn",thread_id,turn_id) : this.#local.readCrewTurn(thread_id,turn_id);
  }
  async readCrewReport(input:Parameters<CodexSession["readCrewReport"]>[0]) {
    await this.#connect(false);
    return this.#client.connected ? this.#client.call("readCrewReport",input) : this.#local.readCrewReport(input);
  }
  async stopCrewTurn(input:Parameters<CodexSession["stopCrewTurn"]>[0], check=()=>{}) {
    await this.#connect(false);
    check();
    return this.#client.callChecked("stopCrewTurn",[input],check);
  }
  async releaseCrewResource(input: Parameters<CodexSession["releaseCrewResource"]>[0], check: () => void | Promise<void>) {
    await this.#connect(false);
    await check();
    return this.#client.callChecked("releaseCrewResource", [input], check);
  }
  async readCrewApprovals(scope: Parameters<CodexSession["readCrewApprovals"]>[0]) {
    await this.#connect(false);
    return this.#client.connected ? this.#client.call("readCrewApprovals", scope) : this.#local.readCrewApprovals(scope);
  }
  async readCrewApprovalReasons(recipient: Parameters<CodexSession["readCrewApprovalReasons"]>[0]) {
    await this.#connect(false);
    return this.#client.connected ? this.#client.call("readCrewApprovalReasons", recipient) : this.#local.readCrewApprovalReasons(recipient);
  }
  async answerCrewApproval(input: Parameters<CodexSession["answerCrewApproval"]>[0], check: () => void | Promise<void>) {
    await this.#connect(false);
    await check();
    return this.#client.callChecked("answerCrewApproval", [input], check);
  }
  interrupt = this.#command("interrupt");
  respond = this.#command("respond");
  rename = this.#command("rename");
  recover = this.#command("recover");
  models = this.#command("models");
  commands = this.#command("commands");
  command = this.#command("command");
  commandOperation = this.#command("commandOperation");
  nativeHistory = this.#command("nativeHistory");
  async readTerminalContinuation(input:Parameters<CodexSession["readTerminalContinuation"]>[0],check=()=>{}){
    await this.#connect(false);
    check();
    return this.#client.connected
      ? this.#client.callChecked("readTerminalContinuation",[input],check)
      : this.#local.readTerminalContinuation(input,check);
  }
  workerHistory(input: Parameters<CodexSession["workerHistory"]>[0]) { return this.#invoke("workerHistory", input); }
  async backgroundCommands(input: Parameters<CodexSession["backgroundCommands"]>[0], check = () => {}) {
    await this.#connect(false);
    check();
    return this.#client.connected ? this.#client.call("backgroundCommands", input) : {state: "offline" as const};
  }
  async stopBackgroundCommand(input: Parameters<CodexSession["stopBackgroundCommand"]>[0], check = () => {}, observeOnly = false) {
    await this.#connect(false);
    check();
    return this.#client.callChecked("stopBackgroundCommand", [input, observeOnly], check);
  }
  async workerRequests(input: Parameters<CodexSession["workerRequests"]>[0], check = () => {}) {
    await this.#connect(false);
    check();
    return this.#client.connected ? this.#client.call("workerRequests", input) : [];
  }
  async workerRespond(input: Parameters<CodexSession["workerRespond"]>[0], check = () => {}) {
    await this.#connect(false);
    check();
    return this.#client.callChecked("workerRespond", [input], check);
  }
  async workerInterrupt(input: Parameters<CodexSession["workerInterrupt"]>[0], check = () => {}) {
    await this.#connect(false);
    check();
    return this.#client.callChecked("workerInterrupt", [input], check);
  }
  prepareNativeImport = this.#command("prepareNativeImport");
  selectModel = this.#command("selectModel");
  fork = this.#command("fork");
  forkOperation = this.#command("forkOperation");
  mcp = this.#command("mcp");
  async accountUsage(input:Parameters<CodexSession["accountUsage"]>[0]) {
    await this.#connect(false);
    return this.#client.connected ? this.#client.call("accountUsage",input) : this.#local.accountUsage(input);
  }
  async accountReset(input:Parameters<CodexSession["accountReset"]>[0], check = () => {}) {
    await this.#connect(false);
    check();
    return this.#client.connected ? this.#client.callChecked("accountReset", [input], check) : this.#local.accountReset(input, check);
  }
  mcpAction = this.#command("mcpAction");
  mcpLogin = this.#command("mcpLogin");
  attachmentRequest = this.#command("attachmentRequest");
  login = this.#command("login");

  async insertDraft(text: string, check = () => {}) {
    await this.#connect(true);
    check();
    return this.#client.callChecked("insertDraft", [text], check);
  }
  async pasteTerminalQuote(text: string, target: Parameters<CodexSession["pasteTerminalQuote"]>[1], check = () => {}) {
    await this.#connect(false);
    check();
    return this.#client.callChecked("pasteTerminalQuote", [text, target], check);
  }
  async sendTerminalShortcut(target: Parameters<CodexSession["sendTerminalShortcut"]>[0], check: () => void | Promise<void>) {
    await this.#connect(false);
    await check();
    return this.#client.callChecked("sendTerminalShortcut", [target], check);
  }
  async attachContext(reference: Parameters<CodexSession["attachContext"]>[0], expected: { generation?: number }, check = () => {}) {
    await this.#connect(true);
    check();
    return this.#client.callChecked("attachContext", [reference, expected], check);
  }

  async #connect(create: boolean) {
    if (this.#opening) await this.#opening;
    if (this.#client.connected) return;
    const opening = (async () => {
      const snapshot = await this.#client.connect(create);
      if (snapshot) { this.#accept(snapshot); this.#emit({ type: "snapshot", snapshot }); }
    })();
    this.#opening = opening;
    try { await opening; }
    finally { if (this.#opening === opening) this.#opening = undefined; }
  }
  #accept(snapshot: SessionSnapshot) {
    const previous = this.#latest;
    if (previous && snapshot.generation === previous.generation && snapshot.terminal_replay === undefined) {
      const samePosition = snapshot.terminal_sequence === previous.terminal_sequence;
      this.#latest = { ...snapshot, ...(samePosition ? {
        terminal_replay: previous.terminal_replay, terminal_replay_sizes: previous.terminal_replay_sizes,
      } : {}) };
    } else this.#latest = snapshot;
  }
  #command<M extends CodexDesktopMethod>(method: M) {
    return (...args: Parameters<CodexSession[M]>) => this.#invoke(method, ...args);
  }
  async #invoke<M extends CodexDesktopMethod>(method: M, ...args: Parameters<CodexSession[M]>): Promise<Awaited<ReturnType<CodexSession[M]>>> {
    await this.#connect(true);
    const result = await this.#client.call(method, ...args);
    if (result && typeof result === "object" && "session_id" in result && "state" in result && "messages" in result)
      this.#accept(result as SessionSnapshot);
    return result;
  }
}

export const isDesktopCodex = (session: unknown): session is CodexSession | DesktopCodexSession =>
  session instanceof CodexSession || session instanceof DesktopCodexSession;
