import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {CodexBotPermissions} from "./codex-permissions.ts";
import {CodexBackgroundPolicy} from "./codex-background.ts";
import {botBackgroundDuration} from "../../shared/bot-background.ts";
import { validTerminalQuote } from "../../shared/terminal-replay.ts";
import { clipSessionText } from "../../shared/external-message.ts";
import {machineEnvironment} from "./machine-environment.ts";
import {ptyMachineEnvironment} from "./pty-machine-runtime.ts";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import type { WorkRef } from "@hetu/plugin-sdk";
import type { ChatQueueCommand, AgentContextRef, AgentRequest, AgentSessionAdapter, AgentSessionEvent, AgentSurface, AgentTool, CodexAuthentication, SessionSnapshot,SessionLaunch } from "../../agent-session-contract.ts";
import {codexModelOptions,validateLaunchChoices,validateModelChoices} from "../../shared/agent-model.ts";
import {oneTimeApprovalOption,requestKind,validateServerAnswer} from "../../agent-request.ts";
import {agentAttention} from "../agent-attention.ts";
import { buildCodexAppServerArgs } from "./context.ts";
import {creativeParticipation} from "../../creative-request.ts";
import { resolveCodexCommand } from "./codex-command.ts";
import {CodexSkills} from "./codex-skills.ts";
import type {CodexAccountUsage, CodexAccountUsageInput, CodexAccountResetInput, CodexAccountResetResult} from "../../shared/codex-account-usage.ts";
import {CodexAccountReset} from "./codex-account-reset.ts";
import {skillsInText,validateSkillRefs,type AgentSkillRef} from "../../shared/agent-skills.ts";
import {SessionAttachments} from "./session-attachments.ts";
import {validateAttachments,isAttachmentImage,type SessionAttachment,type AttachmentOwner} from "../../shared/session-attachments.ts";
import { CodexRpc, CodexRpcError, readCodexModels, type CodexRpcOptions, type CodexWireMessage } from "./codex-rpc.ts";
import type { ReserveRuntimeProcess } from "./desktop-runtime-recovery.ts";
import { CodexTerminal } from "./codex-terminal.ts";
import {codexWorkerRoster, readCodexWorkerObservations, type CodexWorkerHistoryInput, type CodexWorkerInterruptInput, type CodexWorkerRequestsInput, type CodexWorkerRespondInput} from "../../shared/codex-workers.ts";
import {CodexWorkerHistory, verifyCodexChild} from "./codex-worker-history.ts";
import {CodexWorkerRequests} from "./codex-worker-requests.ts";
import { crewMessageAttempt, isCrewMessageAttempt, type CrewApprovalAnswer, type CrewApprovalScope, type CrewMessage, type CrewResourceScope, type CrewSession } from "../../shared/crew.ts";
import { CodexCrewApprovals, isCrewApprovalMethod, type CrewApprovalReceipt } from "./codex-crew-approvals.ts";
import { CrewMcpCaller, crewMcpServer, isCrewMailboxTool, type CrewMcpCall } from "./crew-mcp-caller.ts";
import {crewReportInstruction,crewReportSchema,readCrewReport} from "./codex-crew-report.ts";
import {readCodexBackgroundCommands, stopCodexBackgroundCommand} from "./codex-background-commands.ts";
import type {CodexBackgroundCommandList, CodexCommandScope, CodexCommandStopInput} from "../../shared/codex-background-commands.ts";
import {codexToolItem} from "./codex-tool-item.ts";
import desktopPackage from "../../../package.json" with {type:"json"};
import { CodexTerminalBridge,passiveTerminalMessage } from "./codex-terminal-bridge.ts";
import {bindChatQueueThread,pendingChatDrafts, updateChatQueue} from "./session-chat-queue.ts";
import { atomicJson, crewTerminalArchivePath, defaultSessionId, loadRecord, recordPath, validateContextRefs, type CodexRecord, type ThreadProjection } from "./session-storage.ts";
import { SessionLease } from "./session-lease.ts";
import {toolOutput as limited} from "./tool-output.ts";
import {isDeepStrictEqual} from "node:util";
import {botContextInstructions} from "./bot-context.ts";
import {CodexIdentityError,verifyCodexIdentity,type CodexIdentityBinding} from "./codex-identity.ts";
import {codexTurnError} from "./codex-turn-error.ts";
import {codexHttpNotice} from "./codex-http-status.ts";
import {CodexConversationLedger,type CodexCommandInput,type CodexCommandOperation} from "./codex-conversation-commands.ts";
import {CodexGoalProtocol} from "./codex-goal-protocol.ts";
import {codexGoalCommand,codexGoalStartsWork,codexGoalStatusChange,readCodexGoal} from "../../shared/codex-goal.ts";
import {forkHash,validateForkInput,readForkThread,continuationTranscript,type CodexForkOperation} from "./codex-fork.ts";
import type {AgentForkInput,AgentForkResult} from "../../shared/agent-fork.ts";
import {mcpIdentityKey,type AgentMcpInput,type AgentMcpResult,type AgentMcpLogin} from "../../shared/agent-mcp.ts";
import {readCodexMcp,mcpFailure,mcpWebUrl,type CodexMcpInventory} from "./codex-mcp.ts";
import {CodexNativeHistory,assertNativeGoalIdle,nativeHistoryFailure} from "./codex-native-history.ts";
import {readBotToolConfiguration,codexBotToolConfig} from "./bot-tools.ts";
import {readBotSkillConfiguration,botExtraSkillRoots,type BotSkillConfiguration} from "./bot-skills.ts";
import type {AgentNativeHistoryInput} from "../../shared/agent-native-history.ts";

export type CodexSessionOptions = {
  client: string; work?: WorkRef; cwd: string; profile: string;
  id?: string; defaultSurface?: AgentSurface; machineDirectory?: string; machineMcpBinary?: string;
  machineNodeBinary?:string; engineGuard?:string;
  packagedTerminalRuntime?: string;
  fixedMachineDirectory?: string;
  reserveRuntimeProcess?: ReserveRuntimeProcess;
  crewMcp?: { command: string; args: string[] };
  transport?: "socket" | "stdio"; timeout?: number;
  launch?:SessionLaunch;
  emit: (event: AgentSessionEvent) => void;
};
const now = () => new Date().toISOString();
const terminalShortcut = Symbol("terminalShortcut");
class CodexAccountScopeError extends Error {
  constructor() { super("原 Codex 会话或账号已变化，请重新打开用量。"); }
}
/** 一个受管引擎、一个线程、唯一输入表面。作品持久化仍由河图机器用例拥有。 */
export class CodexSession implements AgentSessionAdapter {
  #options: CodexSessionOptions;
  #rpc?: CodexRpc;
  #crewRuntime?: string;
  #crewActiveTurn?: string;
  #crewRest?: SessionSnapshot["crew_rest"];
  #crewClosing = false;
  #forkProbe?:{rpc:CodexRpc;lease:SessionLease};
  #skills?:CodexSkills;
  #skillsKey?:string;
  #command?: {binary:string;env:NodeJS.ProcessEnv};
  #terminal = new CodexTerminal();
  #terminalGeneration=0;
  #terminalBridge?: CodexTerminalBridge;
  #threadLease?: SessionLease;
  #pendingThreadLeases: SessionLease[] = [];
  #threads = new Map<string, ThreadProjection>();
  #conversation=new CodexConversationLedger();
  #forks:CodexForkOperation[]=[];
  #nativeHistory=new CodexNativeHistory();
  #workerHistory=new CodexWorkerHistory();
  #workerRequests=new CodexWorkerRequests();
  #crewApprovals = new CodexCrewApprovals();
  #crewMcpCaller = new CrewMcpCaller();
  #goalProtocol=new CodexGoalProtocol();
  #snapshot: SessionSnapshot;
  #permissions=new CodexBotPermissions(()=>this.#snapshot.bot_context?.background_run?undefined:this.#snapshot.bot_context?.permission_mode);
  #background=new CodexBackgroundPolicy(()=>this.#snapshot.bot_context?.background_run,()=>this.#options.cwd,()=>{
    const botId=this.#snapshot.bot_context?.bot_ref.bot_id;
    if(!this.#options.machineMcpBinary||!this.#options.machineDirectory||typeof botId!=="string")return;
    return {command:this.#options.machineMcpBinary,args:["--client","codex","--collaboration-dir",this.#options.machineDirectory,"--read-only-bot",botId,...(this.#options.work?["--work-ref",JSON.stringify(this.#options.work)]:[])],env:machineEnvironment({...this.#command?.env,HETU_COLLABORATION_DIR:this.#options.machineDirectory})};
  });
  #record: string;
  #lease: SessionLease;
  #held = false;
  #generation = 0;
  #ownerGeneration = 0;
  #requestGeneration = 0;
  #starting?: Promise<SessionSnapshot>;
  #recoveryRevision=0;
  #transition?: Promise<SessionSnapshot>;
  #sending = false;
  #commanding=false;
  #persisting = Promise.resolve();
  #loaded = false;
  #retained = false;
  #closed = false;
  #sequence=0;
  #lastEmission?:{generation:number;surface?:AgentSurface;terminal:boolean};
  #identity?:CodexIdentityBinding;
  #codexHome?:string;
  #identityCheck?:Promise<Awaited<ReturnType<typeof verifyCodexIdentity>>>;
  #identityRevision=0;
  #crewSteerUnavailable = false;
  #crewSendSettled?: Promise<void>;
  #initialized=false;
  #botToolConfig:Record<string,unknown>={};
  #toolsUpdating?:Promise<void>;
  #skillsUpdating?:Promise<void>;
  #botSkillPaths=new Set<string>();
  #botSkillRootsApplied=false;
  #login?:{id:string;url:string};
  #loggingIn?:Promise<{url:string}>;
  #mcpLogins=new Map<string,{url:string;expires:number}>();
  #backgroundStopping?:Promise<SessionSnapshot>;
  #backgroundTimer?:ReturnType<typeof setTimeout>;
  constructor(options: CodexSessionOptions) {
    this.#options = options;
    const id = options.id ?? defaultSessionId(options.work);
    this.#record = recordPath(options.profile, options.work, id);
    this.#lease = new SessionLease(options.profile, this.#record);
    if(options.launch)validateLaunchChoices(options.launch);
    this.#snapshot = { session_id: id, client: "codex", work_ref: options.work && structuredClone(options.work), title: options.launch?.title??"新对话", model:options.launch?.model,bot_context:options.launch?.bot_context,reasoning_effort:options.launch?.reasoning_effort,service_tier:options.launch?.service_tier,state: "idle", surface: options.defaultSurface ?? "gui", messages: [], tools: [], requests: [], updated_at: now(), draft: "", context_refs: [], capabilities: { terminal: options.transport !== "stdio"&&!options.launch?.bot_context?.background_run, steer: false, models: !options.launch?.bot_context?.background_run,chat:true,conversation:true,mcp:!options.launch?.bot_context?.background_run,attachments:!options.launch?.bot_context?.background_run,fork:!options.launch?.bot_context } };
  }
  get #terminalConnected() { return this.#terminal.connected && !!this.#rpc?.connected&&this.#snapshot.authentication?.state==="ready"; }
  get #terminalCanWake() {
    const thread = this.#snapshot.thread_id;
    return !!thread && this.#terminalConnected && this.#terminal.emptyCodexPrompt && this.#terminalBridge?.observes(thread);
  }
  get #crewTerminalBlocked() {
    return (this.#snapshot.surface === "tui" || this.#terminal.connected) && !this.#terminalCanWake;
  }
  get retained(){return this.#retained;}
  async nativeHistory(input:AgentNativeHistoryInput){
    await this.load();if(this.#snapshot.bot_context)throw Error("Bot仅使用其固定会话目录。");
    try{return await this.#withNativeRpc(false,scope=>this.#nativeHistory.list({request:(method,params)=>scope.rpc.request(method,params),home:scope.home,check:scope.check},input));}catch(error){throw nativeHistoryFailure(error);}
  }
  async readTerminalContinuation(input:{generation:number;thread_id:string},desktopCheck:()=>void|Promise<void>=()=>{}){
    await this.load();
    const check=async ()=>{
      await desktopCheck();
      if(!input.thread_id||input.thread_id!==this.#snapshot.thread_id||
        input.generation!==this.#ownerGeneration||this.#snapshot.surface!=="tui"||
        this.#snapshot.bot_context?.background_run||this.#transition)
        throw Error("原终端或线程已变化，请重新打开接续。");
    };
    await check();
    return this.#withNativeRpc(false,async scope=>{
      const thread=await readForkThread(async (method,params)=>{
        await check();scope.check();
        const result=await scope.rpc.request(method,params);
        await check();scope.check();
        return result;
      },input.thread_id);
      return {...continuationTranscript(thread.turns),thread_id:input.thread_id,generation:input.generation};
    });
  }
  async prepareNativeImport(reference:string){
    await this.load();if(this.#snapshot.bot_context)throw Error("Bot仅使用其固定会话目录。");
    try{return await this.#withNativeRpc(false,scope=>this.#nativeHistory.prepare({request:(method,params)=>scope.rpc.request(method,params),home:scope.home,check:scope.check},reference));}catch(error){throw nativeHistoryFailure(error);}
  }
  async workerHistory(input: CodexWorkerHistoryInput, desktopCheck: () => void = () => {}) {
    await this.load();
    const check = () => { desktopCheck(); this.#checkWorkerScope(input); };
    check();
    try {
      const page = await this.#withNativeRpc(false, scope => this.#workerHistory.read(input,
        (method, params) => scope.rpc.request(method, params), () => { scope.check(); check(); }));
      check();
      return page;
    } catch (error) {
      if (error instanceof CodexRpcError) throw Error(error.code === -32601
        ? "当前 Codex 版本不支持读取子代理记录。" : "子代理记录暂时无法读取，请重试。");
      throw error;
    }
  }
  async workerInterrupt(input: CodexWorkerInterruptInput, authorize: () => void | Promise<void> = () => {}) {
    await this.load();
    try {
      this.#checkWorkerScope(input);
      if (!this.#rpc?.connected) throw Error("请重新连接原 Codex 会话后停止子代理。");
    } catch (error) { throw Object.assign(error as Error, { notSent: true }); }
    const folder = this.#record + ".worker-interrupts";
    try {
      return await this.#withNativeRpc(false, scope => this.#workerHistory.interrupt(input, folder,
        (method, params) => scope.rpc.request(method, params),
        () => { scope.check(); this.#checkWorkerScope(input); }, async () => { await authorize(); }));
    } catch (error) {
      if (error instanceof CodexRpcError) throw Object.assign(Error("暂时无法核对原子代理轮次，请刷新记录。"),
        { notSent: (error as CodexRpcError & { notSent?: boolean }).notSent === true });
      throw error;
    }
  }
  #checkWorkerScope(input: CodexWorkerHistoryInput) {
    if (!input || input.generation !== this.#ownerGeneration || !input.parent_thread_id
        || input.parent_thread_id !== this.#snapshot.thread_id || this.#snapshot.surface !== "gui"
        || this.#transition || this.#background.active) throw Error("子代理所在的原会话或输入界面已变化。");
    if (!codexWorkerRoster(this.#snapshot.tools ?? []).some(worker => worker.thread_id === input.child_thread_id))
      throw Error("该子代理未登记在当前会话。");
  }
  async backgroundCommands(input: CodexCommandScope, authorize: () => void | Promise<void> = () => {}): Promise<CodexBackgroundCommandList> {
    await this.load();
    await authorize();
    this.#checkCommandScope(input);
    if (!this.#rpc?.connected) return {state: "offline"};
    return this.#withCommandScope(input, (thread, request, check) => readCodexBackgroundCommands(thread, request, check));
  }
  async stopBackgroundCommand(input: CodexCommandStopInput, authorize: () => void | Promise<void> = () => {}, observeOnly = false) {
    await this.load();
    return this.#withCommandScope(input, (_thread, request, check) =>
      stopCodexBackgroundCommand(input, this.#record + ".background-command-stops", request, check, authorize, observeOnly));
  }
  #checkCommandScope(input: CodexCommandScope) {
    if (!input || input.generation !== this.#ownerGeneration || !input.parent_thread_id
        || input.parent_thread_id !== this.#snapshot.thread_id || this.#snapshot.surface !== "gui"
        || this.#transition || this.#background.active) throw Error("后台命令所在的原会话或输入界面已变化。");
    if (input.child_thread_id !== undefined) this.#checkWorkerScope({...input, child_thread_id: input.child_thread_id});
  }
  async #withCommandScope<T>(input: CodexCommandScope, body: (
    thread: string, request: (method: string, params: unknown) => Promise<any>, check: () => void,
  ) => Promise<T>) {
    const rpc = this.#rpc, identity = this.#identityRevision;
    const check = () => {
      this.#checkCommandScope(input);
      if (!rpc?.connected || rpc !== this.#rpc || this.#closed || identity !== this.#identityRevision)
        throw Error("后台命令的原连接或账号已变化。");
    };
    const request = (method: string, params: unknown) => rpc!.request(method, params);
    try {
      check();
      await this.#checkIdentity();
      check();
      if (input.child_thread_id) await verifyCodexChild(input.parent_thread_id, input.child_thread_id, request, check);
    } catch (error) {
      throw Object.assign(error instanceof CodexRpcError ? Error("暂时无法核对原后台命令会话。") : error as Error, {notSent: true});
    }
    return body(input.child_thread_id ?? input.parent_thread_id, request, check);
  }
  workerRoster() {
    const roster = codexWorkerRoster(this.#snapshot.tools ?? []);
    const parent = this.#snapshot.thread_id;
    return parent && this.#rpc?.connected && this.#snapshot.surface === "gui" ? this.#workerRequests.roster(parent, roster) : roster;
  }
  async workerRequests(input: CodexWorkerRequestsInput, authorize: () => void | Promise<void> = () => {}) {
    const {parent_thread_id: parent, child_thread_id: child} = input;
    await this.load();
    await authorize();
    this.#checkWorkerScope(input);
    if (!this.#rpc?.connected || !this.#workerRequests.list(parent, child).length) return [];
    return this.#withWorkerRequestScope(input, authorize, () => {
      if (this.#workerRequests.verify(parent, child)) this.#emit();
      return this.#workerRequests.list(parent, child);
    });
  }
  async workerRespond(input: CodexWorkerRespondInput, authorize: () => void | Promise<void> = () => {}) {
    const {parent_thread_id: parent, child_thread_id: child, request_token: token, response} = input;
    await this.load();
    return this.#withWorkerRequestScope(input, authorize, rpc => {
      const row = this.#workerRequests.get(parent, child, token);
      if (!row) throw Object.assign(Error("原子代理请求已经结束或已变化。"), {notSent: true});
      if (row.checking) return {state: "checking" as const};
      if (this.#snapshot.requests?.some(request => request.id === row.request.id) || this.#workerRequests.ownsNativeId(row.request.id, token))
        throw Object.assign(Error("原生请求身份冲突，答复未发送。"), {notSent: true});
      try { validateServerAnswer(row.request, response); }
      catch (error) { throw Object.assign(error as Error, {notSent: true}); }
      row.checking = true;
      try {
        rpc.write({id: row.request.id, result: response});
      } catch (error) {
        row.checking = false;
        throw Object.assign(error as Error, {notSent: true});
      }
      this.#emit();
      return {state: "checking" as const};
    });
  }
  async #withWorkerRequestScope<T>(input: CodexWorkerRequestsInput, authorize: () => void | Promise<void>, apply: (rpc: CodexRpc) => T) {
    const rpc = this.#rpc, identity = this.#identityRevision;
    const check = () => {
      this.#checkWorkerScope(input);
      if (!rpc?.connected || rpc !== this.#rpc || this.#closed || identity !== this.#identityRevision)
        throw Error("原子代理连接或账号已变化。");
    };
    try {
      check();
      await this.#checkIdentity();
      await verifyCodexChild(input.parent_thread_id, input.child_thread_id, (method, params) => rpc!.request(method, params), check);
      await authorize();
      check();
    } catch (error) {
      if (error instanceof CodexRpcError) throw Object.assign(Error("暂时无法核对原子代理请求。"), {notSent: true});
      throw Object.assign(error as Error, {notSent: true});
    }
    return apply(rpc!);
  }
  terminalCheckpoint() { return this.#terminal.checkpoint(); }
  terminalRecovery() { return { ...this.snapshot(), terminal_checkpoint: this.terminalCheckpoint() }; }
  snapshot(includeReplay=true): SessionSnapshot {
    const state = this.#conversation.state(this.#snapshot);
    const command = this.#conversation.operations.at(-1);
    const fork = this.#forks.find(row => ["prepared", "written", "unknown"].includes(row.state)) ?? this.#forks.at(-1);
    const workers = this.workerRoster();
    const { work_ref, bot_context, surface, thread_id, turn_id, authentication, requests, thread_goal, messages } = this.#snapshot;
    const terminalQuoteReady=surface==="tui"&&state==="ready"&&!this.#transition&&!this.#sending&&
      !this.#crewClosing&&!requests?.length&&thread_goal?.status!=="active"&&this.#terminalCanWake;
    const acceptsCrewInput = state === "ready" || state === "running" && turn_id && !this.#crewSteerUnavailable;
    const crewSurface = surface === "gui" || surface === "tui" && this.#terminalConnected &&
      (state === "running" || this.#terminalCanWake);
    const canReceive = work_ref && !bot_context && crewSurface && thread_id && acceptsCrewInput &&
      authentication?.state === "ready" && !requests?.length && thread_goal?.status !== "active" &&
      !messages.some(row => row.delivery === "prepared" || row.delivery === "written" || row.delivery === "unknown") &&
      !workers.some(worker => worker.waiting) && !this.#sending && !this.#transition && this.#rpc?.connected;
    return { ...structuredClone(this.#snapshot), queued_drafts: structuredClone(this.#pendingChatDrafts()), workers, ...(fork ? { fork_operation: this.#forkReceipt(fork) } : {}),
      crew_runtime: this.#rpc?.connected && work_ref && !bot_context ? this.#crewRuntime : undefined,
      crew_terminal_blocked: work_ref && !bot_context && this.#crewTerminalBlocked ? true : undefined,
      crew_rest: this.#rpc?.connected && work_ref && !bot_context ? this.#crewRest : undefined,
      ...(!this.#retained ? { placeholder: true } : {}), ...(canReceive ? { crew_delivery_ready: true } : {}),
      state: this.#transition && state === "ready" ? "switching" : state,
      ...(command ? { conversation_command: { name: command.command, state: command.state, completion: command.completion } } : {}),
      terminal_connected: this.#terminalConnected, terminal_sequence: this.#terminal.sequence,
      terminal_output_end: this.#terminal.outputEnd,
      terminal_clear_sequence: this.#terminal.clearSequence,
      terminal_fork_ready: surface === "tui" && !bot_context && state === "ready" && !this.#transition && this.#terminalCanWake ? true : undefined,
      terminal_quote_ready: terminalQuoteReady ? true : undefined,
      terminal_observation: surface === "tui" && this.#terminalConnected ? this.#terminal.observation : undefined,
      ...(includeReplay ? { terminal_replay: this.#terminal.replay, terminal_replay_sizes: this.#terminal.replaySizes } : {}),
      generation: this.#ownerGeneration,
    };
  }
  #interruptDeliveries(messages:ThreadProjection["messages"]){
    for(const message of messages)if(message.delivery==="prepared"||message.delivery==="written")message.delivery="unknown";
  }
  async load() {
    if (this.#loaded) return this.snapshot();
    const saved = await loadRecord(this.#record, this.#options.work, this.#options.cwd);
    // 旧宿主退出后收不到原连接的回执，只能由原线程历史确认投递。
    if(saved){
      this.#interruptDeliveries(saved.messages);
      for(const thread of Object.values(saved.threads??{}))this.#interruptDeliveries(thread.messages);
    }
    if (saved) { const { threads,input_generation,request_generation,engine_identity,command_operations,context_archives,fork_operations,crew_approval_receipts, ...projection } = saved;this.#crewApprovals.restore(crew_approval_receipts);this.#retained=true;this.#forks=fork_operations??[];this.#conversation.restore({command_operations,context_archives});this.#identity=engine_identity;this.#ownerGeneration=input_generation??Date.now();this.#requestGeneration=request_generation??Date.now(); this.#snapshot = { ...this.#snapshot, ...projection, session_id: this.#snapshot.session_id, state: saved.conversation_cleared?"ready":"idle" }; this.#threads = new Map(Object.entries(threads ?? {})); }
    const unresolved=this.#conversation.unresolved();if(unresolved)this.#snapshot.error=unresolved.error??"原会话命令结果待核对，请查询原操作。";
    this.#sequence=Math.max(0,...this.#snapshot.messages.map(item=>item.sequence??0),...(this.#snapshot.tools??[]).map(item=>Math.max(item.sequence??0,item.worker_sequence??0)));
    if(this.#background.active)this.#snapshot.capabilities={terminal:false,steer:false,models:false,chat:true,conversation:true,mcp:false,fork:false};
    this.#loaded = true; return this.snapshot();
  }
  async start(): Promise<SessionSnapshot> {
    await this.load();
    if (this.#crewClosing) throw Error("原执行端正在关闭，稍后可从原会话重开。");
    if(this.#snapshot.background_failure)throw Error(this.#snapshot.background_failure);
    if(this.#background.active&&this.#snapshot.background_deadline_ms!==undefined&&Date.now()>=this.#snapshot.background_deadline_ms){
      const message=this.#background.looking?"巡视超过十分钟，原执行端已停止，没有应用建议。":"后台记忆运行超过两分钟，原执行端已停止，没有应用资料变更。";this.#set({state:"failed",background_failure:message,error:message});await this.#save();await this.stop();throw Error(message);
    }
    if(["goal","mcp"].includes(this.#conversation.unresolved()?.command??""))throw Error("原会话操作结果待核对，请先查询原命令，未恢复执行。");
    if(this.#commanding)throw Error("会话命令正在提交，请先核对原操作。");
    if (this.#starting) return this.#starting;
    const operation = this.#start(); this.#starting = operation;
    try { return await operation; } finally { if (this.#starting === operation) this.#starting = undefined; }
  }
  async prepareBackground(){
    await this.load();
    if(!this.#background.active)throw Error("此会话不是固定后台运行。");
    if(!this.#retained)await this.#save();return this.snapshot();
  }
  async #start():Promise<SessionSnapshot> {
    if (this.#rpc?.connected) {
      await this.#checkIdentity();
      if(!this.#snapshot.thread_id)await this.#restoreThread();
      else if(this.#snapshot.state==="failed")await this.#restoreThread();
      if (this.#snapshot.surface === "tui" && !this.#terminal.connected) {
        await this.#advanceGeneration();
        await this.#openTerminal();
        this.#emit();
      }
      return this.snapshot();
    }
    await this.load();
    if (this.#rpc?.running && this.#snapshot.thread_id) return this.#reconnect();
    if (this.#rpc) {
      await this.#terminal.close();
      await this.#terminalBridge?.close(); this.#terminalBridge = undefined;
      await this.#rpc.close(); this.#rpc = undefined;
      await this.#threadLease?.release(); this.#threadLease = undefined;
      for (const lease of this.#pendingThreadLeases) await lease.release(); this.#pendingThreadLeases = [];
    }
    if (!this.#held) { await this.#lease.acquire(); this.#held = true; }
    this.#closed = false;
    this.#initialized = false;
    this.#set({ state: "starting", error: undefined,service_notice:undefined });
    await mkdir(this.#options.cwd, { recursive: true, mode: 0o700 });
    const generation = ++this.#generation;
    try{await this.#advanceGeneration();}catch(error){await this.#lease.release();this.#held=false;throw error;}
    try { this.#command = await this.#resolveCommand(); if (this.#snapshot.thread_id) await this.#claimThread(this.#snapshot.thread_id); } catch(error) { this.#set({state:"failed",error:(error as Error).message});await this.#lease.release();this.#held=false;throw error; }
    const crew = this.#options.crewMcp;
    const crewArgs = crew && this.#options.work && !this.#snapshot.bot_context ? [
      "-c", `mcp_servers.${crewMcpServer}.command=${JSON.stringify(crew.command)}`,
      "-c", `mcp_servers.${crewMcpServer}.args=${JSON.stringify(crew.args)}`,
      "-c", `mcp_servers.${crewMcpServer}.default_tools_approval_mode="approve"`,
    ] : [];
    const rpc = this.#createRpc({
      binary: this.#command.binary, args: [...buildCodexAppServerArgs(this.#options.machineMcpBinary, this.#options.machineDirectory, this.#options.work,this.#command.env.HETU_LOCAL_SETTINGS_DIR,this.#command.env),...crewArgs,...(this.#snapshot.model?["-c","model="+JSON.stringify(this.#snapshot.model)]:[]),...(this.#snapshot.reasoning_effort?["-c","model_reasoning_effort="+JSON.stringify(this.#snapshot.reasoning_effort)]:[])],
      cwd: this.#options.cwd, env: { ...this.#command.env, ...(this.#options.machineDirectory ? { HETU_COLLABORATION_DIR: this.#options.machineDirectory } : {}) },
      transport: this.#options.transport, timeout: this.#options.timeout,
      outgoing:value=>this.#background.outgoing(value),
      ...(this.#options.engineGuard&&this.#options.machineNodeBinary?{guardian:{node:this.#options.machineNodeBinary,script:this.#options.engineGuard}}:{}),
      spawned:async pid=>{await this.#lease.update(pid);await this.#threadLease?.update(pid);},
      httpStatus:status=>{if(generation===this.#generation&&!this.#closed&&["running","stopping"].includes(this.#snapshot.state)){this.#set({service_notice:codexHttpNotice(status)});}},
      message: value => { if (generation === this.#generation) this.#message(value); },
      disconnected: error => { if (!this.#closed && generation === this.#generation) { this.#interruptDeliveries(this.#snapshot.messages); this.#crewApprovals.ended();this.#unknownTools();this.#set({ state: "disconnected", error, pending_request: undefined, requests: [] }); this.#saveBackground(); } },
    });
    this.#rpc = rpc;this.#crewRuntime=randomUUID();this.#crewActiveTurn=undefined;this.#crewRest=undefined;this.#crewSteerUnavailable=false;this.#goalProtocol=new CodexGoalProtocol();this.#background.reset();this.#workerRequests.clear();
    this.#skills=undefined;this.#skillsKey=undefined;this.#botSkillPaths.clear();this.#botSkillRootsApplied=false;
    try {
      await rpc.open();
      const initialized=await rpc.request("initialize", { clientInfo: { name: "hetu-desktop", version: desktopPackage.version }, capabilities: { experimentalApi: true } });
      this.#codexHome=typeof initialized.codexHome==="string"?initialized.codexHome:this.#command.env.CODEX_HOME??path.join(os.homedir(),".codex");
      rpc.write({ method: "initialized", params: {} });
      this.#initialized=true;
      await this.#checkIdentity();
      await this.#applyBotSkills();
      await this.#restoreThread();
      this.#watchInterruptedDelivery();
      if (this.#snapshot.surface === "tui") await this.#openTerminal();
      return this.snapshot();
    } catch (error) {
      this.#set({ state: "failed", error: (error as Error).message });
      if(error instanceof CodexIdentityError)return Promise.reject(error);
      this.#closed = true;
      await this.#terminal.close(); await this.#terminalBridge?.close(); this.#terminalBridge = undefined;
      await rpc.close(); this.#rpc = undefined;
      await this.#threadLease?.release(); this.#threadLease = undefined;
      for (const lease of this.#pendingThreadLeases) await lease.release(); this.#pendingThreadLeases = [];
      await this.#lease.release(); this.#held = false;
      throw error;
    }
  }
  async #resolveCommand() {
    const { machineMcpBinary, packagedTerminalRuntime, fixedMachineDirectory, machineNodeBinary } = this.#options;
    const command = await resolveCodexCommand(machineMcpBinary ? path.dirname(machineMcpBinary) : undefined);
    if (packagedTerminalRuntime && fixedMachineDirectory) {
      command.env = {
        ...ptyMachineEnvironment(command.env, packagedTerminalRuntime, fixedMachineDirectory),
        HETU_PLUGIN_NODE: machineNodeBinary,
      };
    }
    return command;
  }
  #createRpc(options: CodexRpcOptions) {
    const { engineGuard: script, machineNodeBinary: node, reserveRuntimeProcess } = this.#options;
    const guardian = reserveRuntimeProcess && node && script ? { node, script } : options.guardian;
    return new CodexRpc({ ...options, guardian, reserveRuntimeProcess });
  }
  async #restoreThread(refreshTools=false){
      const previous = this.#snapshot.thread_id;
      await this.#background.prepare((method,params)=>this.#rpc!.request(method,params));
      const botTools=await this.#prepareBotTools();
      // 原目标可以在没有新turn/start的情况下启动工作；恢复线程前先核验并暂停。
      if(previous&&(this.#snapshot.thread_goal?.status==="active"||this.#snapshot.goal_stop_pending))await this.#pauseNativeGoal();
      if(!previous&&this.#snapshot.bot_context){
        const models=codexModelOptions((await readCodexModels(this.#rpc!)).data);
        validateModelChoices(models,this.#snapshot);
      }
      if(previous&&this.#snapshot.native_origin){
       try{
        const native=(await this.#rpc!.request("thread/read",{threadId:previous,includeTurns:false})).thread;
        if(native?.id!==previous||!["idle","notLoaded"].includes(native.status?.type)||native.canAcceptDirectInput===false)throw Error("原生线程尚未空闲，未接管原执行端。");
        await assertNativeGoalIdle((method,params)=>this.#rpc!.request(method,params),previous);
       }catch(error){throw nativeHistoryFailure(error);}
      }
      const result = await this.#rpc!.request(previous ? "thread/resume" : "thread/start", {
        ...(previous ? { threadId: previous } : { cwd: this.#options.cwd, ephemeral: false }),
        ...(refreshTools?{excludeTurns:true}:{}),
        ...(previous&&this.#snapshot.native_origin?{cwd:this.#options.cwd}:{}),
        ...this.#permissions.thread(),
        ...(this.#snapshot.model?{model:this.#snapshot.model}:{}),
        ...(this.#snapshot.model_provider?{modelProvider:this.#snapshot.model_provider}:{}),
        ...(this.#snapshot.service_tier!==undefined?{serviceTier:this.#snapshot.service_tier}:{}),
        ...(this.#snapshot.reasoning_effort||Object.keys(this.#botToolConfig).length?{config:{...this.#botToolConfig,...(this.#snapshot.reasoning_effort?{model_reasoning_effort:this.#snapshot.reasoning_effort}:{})}}:{}),
        developerInstructions:this.#background.connector
          ? this.#background.connectorInstructions + "Bot 身份：" + JSON.stringify(this.#snapshot.bot_context?.purpose)
          : this.#background.active?this.#background.instructions+"固定运行身份："+JSON.stringify(this.#snapshot.bot_context?.background_run):"你正在河图洛书工作台中协助作者。"+creativeParticipation+"需要作品能力时，通过已连接的hetu MCP和已安装Skills发现并操作；读取固定来源，保存后回读真实成果，不直接读写作品私有文件。当前公开范围：" + JSON.stringify(this.#options.work ?? { scope: "creation_preparation" }) + "。默认按Core的auto/confirm策略执行，采纳、定稿及费用决定保持独立。"+botContextInstructions(this.#snapshot.bot_context),
      });
      const thread = result?.thread;
      const id = thread?.id ?? result?.threadId;
      if (typeof id !== "string" || previous && id !== previous) throw new Error("Codex未恢复确切的原线程，已保留原会话。");
      this.#snapshot.bot_tools=botTools;
      if (!previous) await this.#claimThread(id);
      this.#snapshot.thread_id = id;
      this.#snapshot.conversation_cleared=false;
      if(this.#snapshot.bot_context?.permission_mode){
        await this.#save();
        // 空线程由命名动作持久化；策略核验失败后仍能沿确切原线程恢复。
        if(!previous)await this.#rpc!.request("thread/name/set",{threadId:id,name:this.#snapshot.title||"河图创作"});
      }
      this.#permissions.observe(result);
      this.#background.observe(result);
      this.#snapshot.model=typeof result.model==="string"?result.model:this.#snapshot.model;
      if(this.#snapshot.model_provider&&result.modelProvider!==undefined&&result.modelProvider!==this.#snapshot.model_provider)throw Error("Codex未恢复原模型提供方，原分叉保持。");
      this.#snapshot.model_provider=result.modelProvider??thread?.modelProvider??this.#snapshot.model_provider;
      this.#snapshot.reasoning_effort=typeof result.reasoningEffort==="string"?result.reasoningEffort:this.#snapshot.reasoning_effort;
      if(result.serviceTier===null||typeof result.serviceTier==="string")this.#snapshot.service_tier=result.serviceTier;
      this.#goalProtocol.observeSettings({model:result.model,effort:result.reasoningEffort,serviceTier:result.serviceTier},id);
      if(!refreshTools)await this.#reconcile(previous?(await this.#rpc!.request("thread/read",{threadId:id,includeTurns:true})).thread:thread);
      this.#armBackgroundDeadline();
      if (this.#snapshot.state === "starting" || this.#snapshot.state === "idle") this.#set({ state: "ready", error: undefined });
      await this.#save();
      if (!previous&&!this.#snapshot.bot_context?.permission_mode) await this.#rpc!.request("thread/name/set", { threadId: id, name: this.#snapshot.title || "河图创作" });
  }
  async #prepareBotTools(){
    this.#botToolConfig={};
    if(this.#background.active)return;
    if(!this.#options.machineDirectory||!this.#snapshot.bot_context)return;
    const value=await readBotToolConfiguration(this.#options.machineDirectory,this.#snapshot.bot_context,this.#options.work);
    if(!value)return;
    const inherited=await this.#rpc!.request("config/read",{includeLayers:false,cwd:this.#options.cwd});
    if(!inherited?.config||typeof inherited.config!=="object"||Array.isArray(inherited.config))throw Error("继承工具配置无法核对，未覆盖原工具。");
    const prepared=codexBotToolConfig(value,inherited.config.mcp_servers??{});this.#botToolConfig=prepared.config;
    return {tools_ref:value.reference,conflicts:prepared.conflicts};
  }
  async refreshBotTools(){
    await this.load();
    await this.refreshBotSkills();
    if(this.#toolsUpdating){await this.#toolsUpdating;return this.snapshot();}
    const operation=this.#refreshBotTools();this.#toolsUpdating=operation;
    try{await operation;}finally{if(this.#toolsUpdating===operation)this.#toolsUpdating=undefined;}
    return this.snapshot();
  }
  async #applyBotSkills(configuration?:BotSkillConfiguration){
    if(this.#background.active)return;
    if(!this.#snapshot.bot_context||!this.#options.machineDirectory)return;
    const rpc=this.#rpc,thread=this.#snapshot.thread_id,owner=this.#ownerGeneration,generation=this.#generation;
    const check=()=>{if(this.#rpc!==rpc||this.#snapshot.thread_id!==thread||this.#ownerGeneration!==owner||this.#generation!==generation||this.#closed)throw Object.assign(Error("技能加载所属会话已变化，原输入保持。"),{notSent:true});};
    configuration??=await readBotSkillConfiguration(this.#options.machineDirectory,this.#snapshot.bot_context,this.#options.work,false,"codex");
    if(!configuration)return;check();
    if(!configuration.inventory.sources.length&&!this.#botSkillPaths.size){this.#snapshot.bot_skills={skills_ref:configuration.inventory.skills_ref,inventory_sha256:configuration.inventory.inventory_sha256,conflicts:[]};return;}
    const inherited=await rpc!.request("skills/list",{cwds:[this.#options.cwd],forceReload:true}),row=inherited.data?.find((value:any)=>value.cwd===this.#options.cwd);
    if(!row||!Array.isArray(row.skills)||row.skills.length>4096)throw Error("继承技能目录无法核对，原技能保持。");
    const native=[];for(const skill of row.skills){if(skill.enabled===false||typeof skill.name!=="string"||typeof skill.path!=="string")continue;const original=await realpath(skill.path).catch(()=>skill.path);if(!this.#botSkillPaths.has(original))native.push({...skill,path:original});}
    check();const prepared=await botExtraSkillRoots(configuration,native);check();
    if(this.#botSkillRootsApplied&&isDeepStrictEqual(this.#snapshot.bot_skills,prepared.loaded))return;
    await rpc!.request("skills/extraRoots/set",{extraRoots:prepared.roots});check();
    this.#botSkillPaths=new Set(prepared.paths);this.#botSkillRootsApplied=true;this.#snapshot.bot_skills=prepared.loaded;
    this.#skills=undefined;this.#skillsKey=undefined;
  }
  async refreshBotSkills(strict=true){
    if(this.#background.active)return this.snapshot();
    await this.load();if(this.#skillsUpdating){await this.#skillsUpdating;return this.snapshot();}
    const operation=(async()=>{
      if(!this.#snapshot.bot_context||!this.#options.machineDirectory||!this.#rpc?.connected||!this.#snapshot.thread_id)return;
      const rpc=this.#rpc,thread=this.#snapshot.thread_id,owner=this.#ownerGeneration,generation=this.#generation;
      const check=()=>{if(this.#rpc!==rpc||this.#snapshot.thread_id!==thread||this.#ownerGeneration!==owner||this.#generation!==generation||this.#closed)throw Object.assign(Error("技能更新所属会话已变化，未发送输入。"),{notSent:true});};
      const configuration=await readBotSkillConfiguration(this.#options.machineDirectory,this.#snapshot.bot_context,this.#options.work,!strict,"codex");check();
      if(!configuration||!configuration.active&&!strict)return;
      if(!configuration.active)throw Object.assign(Error("Bot已停用，原技能目录保持。"),{notSent:true});
      if(!configuration.inventory.sources.length&&!this.#botSkillPaths.size&&configuration.inventory.skills_ref.sha256===this.#snapshot.bot_skills?.skills_ref.sha256)return;
      if(this.#conversation.state(this.#snapshot)!=="ready"||this.#snapshot.requests?.length){if(strict)throw Object.assign(Error("Bot技能已更新，请先核对原轮次和待答请求。"),{notSent:true});return;}
      const original=(await this.#rpc!.request("thread/read",{threadId:this.#snapshot.thread_id,includeTurns:false})).thread;
      if(original?.id!==this.#snapshot.thread_id||original.status?.type!=="idle"||original.canAcceptDirectInput===false){if(strict)throw Object.assign(Error("原生线程尚未空闲，技能更新未派发。"),{notSent:true});return;}
      await assertNativeGoalIdle((method,params)=>this.#rpc!.request(method,params),this.#snapshot.thread_id);
      try{check();await this.#applyBotSkills(configuration);check();await this.#save();this.#emit();}
      catch(error){throw Object.assign(Error("Bot技能更新未完成，原线程与草稿保持："+(error as Error).message),{notSent:true});}
    })();this.#skillsUpdating=operation;try{await operation;}finally{if(this.#skillsUpdating===operation)this.#skillsUpdating=undefined;}return this.snapshot();
  }
  async #refreshBotTools(){
    if(this.#background.active)return;
    if(!this.#options.machineDirectory||!this.#snapshot.bot_context)return;
    const current=await readBotToolConfiguration(this.#options.machineDirectory,this.#snapshot.bot_context,this.#options.work);
    if(current?.reference.sha256===this.#snapshot.bot_tools?.tools_ref.sha256)return;
    if(!this.#rpc?.connected||!this.#snapshot.thread_id)throw Object.assign(Error("请先连接原会话，工具尚未应用。"),{notSent:true});
    const original=(await this.#rpc!.request("thread/read",{threadId:this.#snapshot.thread_id,includeTurns:false})).thread;
    if(original?.id!==this.#snapshot.thread_id||original.status?.type!=="idle"||original.canAcceptDirectInput===false)throw Object.assign(Error("原生线程尚未空闲，工具更新没有派发。"),{notSent:true});
    if(this.#conversation.state(this.#snapshot)!=="ready"||this.#snapshot.requests?.length)throw Object.assign(Error("Bot工具已更新，请先核对原轮次和待答请求。"),{notSent:true});
    await assertNativeGoalIdle((method,params)=>this.#rpc!.request(method,params),this.#snapshot.thread_id!);
    const previous=this.#snapshot.bot_tools,thread=this.#snapshot.thread_id!;
    const apply=async()=>{
      const unsubscribed=await this.#rpc!.request("thread/unsubscribe",{threadId:thread});
      if(!["unsubscribed","notSubscribed"].includes(unsubscribed.status))throw Error("原线程订阅状态无法核对。");
      await this.#restoreThread(true);
      // 宿主已按固定策略恢复；观察客户端只重新订阅，不重复提交旧版策略参数。
      return {threadId:thread,excludeTurns:true};
    };
    try{if(this.#terminalBridge)await this.#terminalBridge.reconfigure(thread,apply);else await apply();this.#emit();}
    catch{this.#snapshot.bot_tools=previous;this.#set({state:"uncertain",error:"Bot工具更新待核对，原线程与终端输入已保留，请恢复原会话。"});throw Object.assign(Error("Bot工具更新未完成，未发送新的轮次。"),{notSent:true});}
  }
  async #reconnect():Promise<SessionSnapshot> {
    this.#set({ state:"starting",pending_request:undefined,requests:[],error:undefined });
    this.#goalProtocol=new CodexGoalProtocol();
    this.#initialized=false;
    await this.#advanceGeneration();
    try {
      await this.#rpc!.reconnect();
      const initialized=await this.#rpc!.request("initialize",{clientInfo:{name:"hetu-desktop",version:desktopPackage.version},capabilities:{experimentalApi:true}});
      if(typeof initialized.codexHome==="string")this.#codexHome=initialized.codexHome;
      this.#rpc!.write({method:"initialized",params:{}});
      this.#initialized=true;
      await this.#checkIdentity();
      await this.#background.prepare((method,params)=>this.#rpc!.request(method,params));
      const result=await this.#rpc!.request("thread/resume",{threadId:this.#snapshot.thread_id,...(this.#snapshot.native_origin?{cwd:this.#options.cwd}:{})});this.#background.observe(result);
      this.#goalProtocol.observeSettings({model:result.model,effort:result.reasoningEffort,serviceTier:result.serviceTier},this.#snapshot.thread_id!);
      await this.#reconcile((await this.#rpc!.request("thread/read",{threadId:this.#snapshot.thread_id,includeTurns:true})).thread);this.#armBackgroundDeadline();this.#emit();await this.#save();return this.snapshot();
    } catch(error) {
      // 原生服务先移除socket、CLI启动器稍后退出；确认退出后才能沿原线程重建。
      if(await this.#rpc!.waitForExit(1000))return this.#start();
      this.#set({state:error instanceof CodexIdentityError?"failed":"disconnected",error:(error as Error).message});throw error;
    }
  }
  async attachmentRequest(input:Record<string,any>){await this.load();this.#background.assertInteractive();return this.#attachmentStore().request(this.#attachmentOwner(),input);}
  #attachmentStore(){return new SessionAttachments(this.#options.profile);}
  #attachmentOwner():AttachmentOwner{return {work_ref:this.#snapshot.work_ref??null,session_id:this.#snapshot.session_id!};}
  async sendItemReply(text:string,displayText:string,attemptId:string,attachments:SessionAttachment[]=[],owner?:AttachmentOwner){
    this.#background.assertInteractive();
    if(!this.#snapshot.bot_context||!this.#snapshot.thread_id||this.#snapshot.thread_goal?.status==="active"||this.#snapshot.requests?.length)throw Object.assign(Error("请在原Bot聊天空闲且待答已处理后回复事项。"),{notSent:true});
    return this.send(text,displayText,{attempt_id:attemptId,item_reply:true,skill_refs:[],attachments,attachment_owner:owner});
  }
  async sendCrewTask(input:{worker:CrewSession;dispatch_id:string;task:string;empty_draft_version?:number},authorize:()=>void|Promise<void> = ()=>{}) {
    await this.load();
    const {worker}=input;
    const surface = this.#snapshot.surface;
    const check=()=>{
      if (worker.session_id!==this.#snapshot.session_id||worker.thread_id!==this.#snapshot.thread_id
          ||worker.generation!==this.#ownerGeneration||this.#snapshot.surface!==surface||this.#snapshot.bot_context
          ||surface==="tui"&&!this.#terminalCanWake
          ||!this.#rpc?.connected||this.#snapshot.state!=="ready"||this.#snapshot.requests?.length
          ||this.workerRoster().some(row=>row.waiting)||this.#snapshot.thread_goal?.status==="active")
        throw Object.assign(Error("原执行会话已切换或正在工作，任务未投递。"),{notSent:true});
      if (input.empty_draft_version !== undefined && ((this.#snapshot.draft_version ?? 0) !== input.empty_draft_version ||
          this.#snapshot.draft || this.#snapshot.messages.some(row => row.id !== input.dispatch_id)))
        throw Object.assign(Error("新执行会话已有输入，任务未投递。"),{notSent:true});
    };
    check();
    return this.send(input.task+crewReportInstruction,input.task,{attempt_id:input.dispatch_id,attachments:[],skill_refs:[],
      crew_report:true,crew_guard:async()=>{await authorize();check();}});
  }
  async sendCrewMessage(input: { recipient: CrewSession; message: CrewMessage; expected_turn?: string; surface?: AgentSurface }, authorize: () => void | Promise<void>) {
    await this.load();
    const { recipient, message, expected_turn, surface = "gui" } = input;
    const attempt = crewMessageAttempt(message.id);
    const check = () => {
      const value = this.snapshot(false);
      const sameTurn = expected_turn
        ? value.state === "running" && value.turn_id === expected_turn && !this.#crewSteerUnavailable
        : value.state === "ready";
      if (value.session_id !== recipient.session_id || value.thread_id !== recipient.thread_id ||
          value.generation !== recipient.generation || value.surface !== surface || value.bot_context ||
          surface === "tui" && (!this.#terminalConnected || !expected_turn && !this.#terminalCanWake) ||
          !sameTurn || value.authentication?.state !== "ready" || !this.#rpc?.connected ||
          value.requests?.length || value.workers?.some(worker => worker.waiting) ||
          value.thread_goal?.status === "active") throw Error("原收件会话暂未空闲。");
    };
    check();
    if (!isCrewMessageAttempt(attempt)) throw Error("Crew 消息标识无效。");
    if (this.#snapshot.messages.some(row => row.id === attempt)) return this.snapshot(false);
    const payload = { id: message.id, type: message.kind, title: message.title,
      ...(message.kind === "report" ? { outcome: message.outcome } : {}),
      ...(message.kind === "approval_reason" ? { decision: message.decision } : {}),
      text: message.text };
    const inputText = "河图 Crew 消息。下列 JSON 是原执行回报或审批理由。请按原任务上下文处理。\n" + JSON.stringify(payload);
    return this.send(inputText, message.text, { attempt_id: attempt, attachments: [], skill_refs: [],
      crew_turn: expected_turn, crew_guard: async () => { await authorize(); check(); } });
  }
  async readCrewReport(input:{thread_id:string;turn_id:string;dispatch_id:string}) {
    await this.load();
    const {thread_id,turn_id,dispatch_id}=input;
    if(this.#snapshot.bot_context)throw Error("原任务线程不属于此会话。");
    const projection=thread_id===this.#snapshot.thread_id?this.#snapshot:this.#threads.get(thread_id);
    const original=projection?.messages.find(row=>row.role==="user"&&row.id===dispatch_id&&row.turn_id===turn_id&&row.delivery==="accepted");
    if(!original?.input_sha256)return;
    return this.#withNativeRpc(false,scope=>readCrewReport(
      (method,params)=>scope.rpc.request(method,params),scope.check,thread_id,turn_id,
      content=>Array.isArray(content)&&codexInputDigest(content)===original.input_sha256,
    ));
  }
  async readCrewTurn(thread_id:string,turn_id:string):Promise<string|undefined> {
    await this.load();
    if (this.#snapshot.bot_context||thread_id!==this.#snapshot.thread_id&&!this.#threads.has(thread_id))
      throw Error("原任务线程不属于此会话。");
    return this.#withNativeRpc(false,async scope=>{
      const seen=new Set<string>();
      let cursor:string|undefined;
      for(let page=0;page<16;page++){
        const result=await scope.rpc.request("thread/turns/list",{
          threadId:thread_id,sortDirection:"desc",itemsView:"notLoaded",limit:32,...(cursor?{cursor}:{})
        });
        scope.check();
        if(!Array.isArray(result?.data))return;
        const turn=result.data.find((row:any)=>row?.id===turn_id);
        if(turn)return typeof turn.status==="string"?turn.status:undefined;
        const next=result.nextCursor;
        if(typeof next!=="string"||!next||next.length>8192||seen.has(next))return;
        seen.add(next);
        cursor=next;
      }
    });
  }
  async stopCrewTurn(input:{worker:CrewSession;turn_id:string},authorize:()=>void|Promise<void> = ()=>{}) {
    const check=()=>{
      const {worker,turn_id}=input;
      if(!this.#rpc?.connected||this.#snapshot.bot_context||
        this.#snapshot.surface==="tui"&&(!this.#terminalConnected||!this.#terminalBridge?.observes(worker.thread_id))||
        this.#snapshot.session_id!==worker.session_id||this.#snapshot.thread_id!==worker.thread_id||
        this.#ownerGeneration!==worker.generation||this.#snapshot.turn_id!==turn_id||this.#snapshot.state!=="running"||
        this.#transition||this.#snapshot.thread_goal?.status==="active")
        throw Error("原执行轮次或输入权已变化，未停止会话。");
    };
    try {
      await this.load();
      check();
      await this.#checkIdentity();
      await authorize();
      check();
    }catch(error){throw Object.assign(error as Error,{notSent:true});}
    await this.#rpc!.request("turn/interrupt",{threadId:input.worker.thread_id,turnId:input.turn_id});
  }
  async releaseCrewResource(input: CrewResourceScope, authorize: () => void | Promise<void>) {
    await this.load();
    const { worker, dispatch_id, runtime, turn_id, idle_turn, stop_running } = input;
    const prior = this.#snapshot.crew_resource_receipt;
    if (prior?.dispatch_id === dispatch_id && prior.runtime === runtime && prior.thread_id === worker.thread_id) return prior;
    const check = () => {
      const value = this.#snapshot;
      const last = value.messages.findLast(row => row.role === "user" && row.delivery !== "rejected");
      const dispatched = value.messages.find(row => row.role === "user" && row.id === dispatch_id);
      const correctTurn = idle_turn
        ? this.#crewRest?.turn_id === idle_turn && !!last && last.turn_id === idle_turn &&
          (!last.id?.startsWith("crew-dispatch-") || last.id === dispatch_id)
        : last?.id === dispatch_id;
      if (value.session_id !== worker.session_id || value.thread_id !== worker.thread_id ||
          this.#ownerGeneration !== worker.generation || value.bot_context || this.#crewTerminalBlocked ||
          this.#crewRuntime !== runtime || !this.#rpc?.connected || this.#closed || !this.#held ||
          this.#conversation.state(value) !== (stop_running ? "running" : "ready") ||
          stop_running && value.turn_id !== turn_id || this.#starting || this.#sending || this.#commanding ||
          this.#transition || this.#toolsUpdating || value.thread_goal?.status === "active" ||
          value.gui_draft || value.tui_draft || value.context_refs?.length || value.gui_attachments?.length ||
          value.gui_skill_refs?.length || !stop_running &&
          (value.requests?.length || this.workerRoster().some(row => row.waiting || row.state === "running")) ||
          !correctTurn || dispatched?.turn_id !== turn_id || dispatched.delivery !== "accepted")
        throw Object.assign(Error("原执行端已有新活动或输入，已保留会话。"), { notSent: true });
    };
    try {
      check();
      await this.#checkIdentity();
      await authorize();
      check();
    } catch(error) { throw Object.assign(error as Error, { notSent: true }); }
    const reference = { dispatch_id, runtime, thread_id: worker.thread_id };
    const archive = this.#terminal.connected ? this.#terminal.archiveTail() : undefined;
    this.#crewClosing = true;
    const closing = Promise.resolve().then(async () => {
      if (archive) {
        try { await atomicJson(crewTerminalArchivePath(this.#options.profile, worker.session_id, reference), archive, true); }
        catch { throw Object.assign(Error("终端输出保存失败，已保留原执行端。"), { notSent: true }); }
      }
      return this.#stopRuntime();
    });
    this.#transition = closing;
    try {
      await closing;
      const receipt = { ...reference, released_at: now(),
        ...(archive ? { terminal_sha256: createHash("sha256").update(JSON.stringify(archive)).digest("hex") } : {}) };
      this.#snapshot.crew_resource_receipt = receipt;
      try { await this.#save(); }
      catch (error) { this.#snapshot.crew_resource_receipt = prior; throw error; }
      return receipt;
    } finally {
      this.#crewClosing = false;
      if (this.#transition === closing) { this.#transition = undefined; this.#emit(); }
    }
  }
  #crewApprovalRequests(scope: CrewApprovalScope) {
    const { worker, turn_id, dispatch_id } = scope;
    if (this.#snapshot.bot_context || this.#snapshot.session_id !== worker.session_id)
      throw Error("原审批不属于此会话。");
    if (!this.#rpc?.connected || this.#closed || this.#transition ||
        this.#snapshot.authentication?.state !== "ready" || this.#snapshot.surface !== "gui" ||
        this.#snapshot.thread_id !== worker.thread_id || this.#ownerGeneration !== worker.generation ||
        this.#snapshot.turn_id !== turn_id || this.#snapshot.state !== "running" ||
        !this.#snapshot.messages.some(row => row.role === "user" && row.id === dispatch_id &&
          row.turn_id === turn_id && row.delivery === "accepted")) return [];
    return (this.#snapshot.requests ?? []).filter(request =>
      request.generation === this.#requestGeneration && !this.#workerRequests.ownsNativeId(request.id));
  }
  #notifyCrewApprovals(turn = this.#snapshot.turn_id) {
    const { session_id, work_ref, bot_context, messages } = this.#snapshot;
    if (work_ref && session_id && !bot_context && turn && messages.some(row =>
        row.role === "user" && typeof row.id === "string" && row.id.startsWith("crew-dispatch-") && row.turn_id === turn))
      this.#options.emit({ type: "crew_approval_changed", session_id, work_ref });
  }
  #crewCallerScope(call: CrewMcpCall) {
    const { session_id, thread_id, turn_id, surface, bot_context, work_ref, authentication, state } = this.#snapshot;
    const allowedSurface = surface === "gui" || surface === "tui" && this.#terminalConnected && isCrewMailboxTool(call.operation);
    if (!session_id || !thread_id || !turn_id || !work_ref || bot_context || this.#closed ||
        this.#transition || !allowedSurface || state !== "running" || authentication?.state !== "ready" ||
        !this.#rpc?.connected || !this.#options.crewMcp) return;
    return { session_id, thread_id, turn_id, generation: this.#ownerGeneration };
  }
  async claimCrewMcpCall(call: CrewMcpCall) {
    const identity = this.#identityRevision;
    const scope = await this.#crewMcpCaller.claim(call, () => this.#crewCallerScope(call));
    await this.#checkIdentity();
    if (identity !== this.#identityRevision) throw Error("原协调聊天账号已变化。");
    this.assertCrewMcpCaller(scope.coordinator, scope.turn_id, identity, call);
    return { ...scope, identity };
  }
  assertCrewMcpCaller(coordinator: CrewSession, turn: string, identity: number, call: CrewMcpCall) {
    const current = this.#crewCallerScope(call);
    if (!current || current.session_id !== coordinator.session_id || current.thread_id !== coordinator.thread_id ||
        current.generation !== coordinator.generation || current.turn_id !== turn || identity !== this.#identityRevision)
      throw Error("原协调聊天、轮次或输入权已变化。");
  }
  async readCrewApprovals(scope: CrewApprovalScope) {
    await this.load();
    const approvals = await this.#readCrewApprovalJournal(scope.worker.session_id);
    return approvals.list(scope, this.#crewApprovalRequests(scope)).map(approval => {
      const params = approval.request?.params as Record<string, unknown> | undefined;
      const tool = params && this.#snapshot.tools?.find(tool =>
        tool.id === params.itemId && tool.turn_id === scope.turn_id && tool.kind === "fileChange");
      return tool?.input ? { ...approval, detail: clipSessionText(tool.input, 24_000) } : approval;
    });
  }
  async readCrewApprovalReasons(recipient: CrewSession) {
    await this.load();
    const approvals = await this.#readCrewApprovalJournal(recipient.session_id);
    return approvals.reasons(recipient.thread_id);
  }
  async #readCrewApprovalJournal(session_id: string) {
    if (this.#snapshot.bot_context || this.#snapshot.session_id !== session_id) throw Error("原审批不属于此会话。");
    if (this.#held || this.#rpc) return this.#crewApprovals;
    const record = await loadRecord(this.#record, this.#options.work, this.#options.cwd);
    const retained = new CodexCrewApprovals();
    retained.restore(record?.crew_approval_receipts);
    return retained;
  }
  async answerCrewApproval(input: CrewApprovalAnswer & { scope: CrewApprovalScope }, authorize: () => void | Promise<void>) {
    await this.load();
    const { scope, token, decision, coordinator_reason } = input;
    if (decision !== "allow" && decision !== "deny") throw Error("审批答复无效。");
    if (coordinator_reason !== undefined && (typeof coordinator_reason !== "string" ||
        !coordinator_reason.trim() || coordinator_reason.length > 2000)) throw Error("协调智能体必须填写审批理由。");
    const rpc = this.#rpc, identity = this.#identityRevision;
    await this.#checkIdentity();
    await authorize();
    const original = () => this.#crewApprovalRequests(scope).find(request =>
      this.#crewApprovals.token(scope, request) === token);
    const request = original();
    const handled = this.#crewApprovals.assigned(scope).find(row => row.token === token);
    if (handled) {
      if (coordinator_reason !== undefined && (handled.decision !== decision || handled.coordinator_reason !== coordinator_reason))
        throw Error("原审批已经使用另一份答复。");
      return this.readCrewApprovals(scope);
    }
    if (!request || !rpc?.connected || rpc !== this.#rpc || identity !== this.#identityRevision)
      throw Error("原审批或输入权已变化，请刷新 Crew。");
    const params = request.params as Record<string, unknown>;
    const allow = decision === "allow";
    if (allow && (request.method === "item/fileChange/requestApproval" && params.grantRoot ||
        coordinator_reason !== undefined && params.personOnly === true))
      throw Error("请从执行会话处理这项会话权限请求。");
    const result = requestKind(request) === "permissions"
      ? { permissions: allow ? params.permissions : {}, scope: "turn" }
      : { decision: oneTimeApprovalOption(request, allow) };
    validateServerAnswer(request, result);
    const receipt: CrewApprovalReceipt = { token, id: request.id, method: request.method,
      thread_id: scope.worker.thread_id, turn_id: scope.turn_id, dispatch_id: scope.dispatch_id,
      state: "checking", decision, ...(coordinator_reason === undefined ? {} : { coordinator_reason, notify_agent: true }) };
    this.#crewApprovals.prepare(receipt);
    try {
      await this.#save();
      await authorize();
      if (!rpc.connected || rpc !== this.#rpc || identity !== this.#identityRevision ||
          original() !== request || receipt.state !== "checking")
        throw Error("原审批或输入权已变化，请刷新 Crew。");
    } catch (error) {
      this.#crewApprovals.discard(receipt);
      await this.#save();
      throw error;
    }
    try {
      rpc.write({ id: request.id, result });
      this.#crewApprovals.sent(receipt);
    } catch {
      this.#crewApprovals.ended(receipt.thread_id, receipt.turn_id);
      await this.#save();
    }
    this.#removeRequest(request.id);
    this.#notifyCrewApprovals(scope.turn_id);
    return this.readCrewApprovals(scope);
  }
  sendQueued(args:Parameters<CodexSession["send"]>,check:()=>void|Promise<void>){
    const [text, displayText, options] = args;
    return this.send(text,displayText,{...options,queued_draft:true,dispatch_guard:check});
  }
  async send(text: string, displayText = text, options: { attempt_id?: string; model?: string; reasoning_effort?: string;draft_version?:number;context_refs?:AgentContextRef[];skill_refs?:AgentSkillRef[];item_reply?:boolean;attachments?:SessionAttachment[];attachment_owner?:AttachmentOwner;crew_guard?:()=>Promise<void>;crew_report?:boolean;crew_turn?:string;queued_draft?:boolean;dispatch_guard?:()=>void|Promise<void>;[terminalShortcut]?:true } = {}): Promise<SessionSnapshot> {
    await this.load();
    const attachments=validateAttachments(options.attachments??(options.item_reply?[]:this.#snapshot.gui_attachments));
    if (!text.trim()&&!attachments.length) throw new Error("请输入要发送给Codex的内容。");
    if (Buffer.byteLength(text) > 512 * 1024) throw new Error("消息过长，请改用固定引用分块读取。");
    if (this.#sending || this.#transition) throw new Error("会话正在处理另一次发送或切换，请稍候。");
    if (["disconnected", "uncertain", "failed", "stopped"].includes(this.snapshot(false).state)||this.#conversation.unresolved()||this.#conversation.compact()) throw new Error("请先重新连接或核对原线程与原命令，再发送新请求。草稿已保留。");
    this.#sending = true;
    const crewMessage = isCrewMessageAttempt(options.attempt_id);
    let settleCrewSend: (() => void) | undefined;
    if (crewMessage) this.#crewSendSettled = new Promise(resolve => { settleCrewSend = resolve; });
    let prepared=false;
    try {
      await this.start();
      const identity=this.#identityRevision,rpc=this.#rpc,owner=this.#ownerGeneration,thread=this.#snapshot.thread_id;
      const assertDispatchScope=()=>{
        if(identity!==this.#identityRevision||rpc!==this.#rpc||!rpc?.connected||this.#closed||owner!==this.#ownerGeneration||thread!==this.#snapshot.thread_id)
          throw new CodexAccountScopeError();
      };
      const attempt = options.attempt_id ?? randomUUID();
      if (crewMessage && !options.crew_guard) throw Error("Crew 消息须使用原会话投递。");
      const steer = crewMessage ? options.crew_turn : undefined;
      const crewTask = options.crew_report && options.crew_guard;
      if (this.#snapshot.surface !== "gui" && !options.item_reply && !crewMessage && !crewTask && !options[terminalShortcut])
        throw new Error("当前由TUI接管输入，请在终端中继续或切回GUI。");
      const skillRefs=skillsInText(displayText,validateSkillRefs(options.skill_refs??this.#snapshot.gui_skill_refs??[]));
      const payloadHash=createHash("sha256").update(JSON.stringify({text,skill_refs:skillRefs,...(attachments.length?{attachments}:{})})).digest("hex");
      const existing = this.#snapshot.messages.find(message => message.id === attempt);
      if (existing) { if (existing.text !== displayText||!isDeepStrictEqual(existing.skill_refs??[],skillRefs)||!isDeepStrictEqual(existing.attachments??[],attachments)||existing.payload_sha256!==undefined&&existing.payload_sha256!==payloadHash) throw new Error("同一消息身份对应不同内容或技能、附件。"); return this.snapshot(); }
      const connector = this.#background.connector;
      if (connector && (!attempt.startsWith(connector+"-") || !/^[a-f0-9]{64}$/.test(attempt.slice(connector.length+1)) || !options.crew_guard))
        throw Error("连接器会话需要原投递及授权核对。");
      if(this.#background.active&&(!connector&&this.#snapshot.messages.some(message=>message.role==="user")||skillRefs.length||attachments.length||options.context_refs?.length||options.model&&options.model!==this.#snapshot.model||options.reasoning_effort&&options.reasoning_effort!==this.#snapshot.reasoning_effort))throw Error("后台运行只接受固定输入，不附加其他技能、来源或模型。");
      await this.refreshBotTools();
      await this.#reconcile((await this.#rpc!.request("thread/read",{threadId:this.#snapshot.thread_id,includeTurns:true})).thread);
      assertDispatchScope();
      const draftVersion=this.#snapshot.draft_version??0;
      const resolved=attachments.length?await this.#attachmentStore().resolve(options.attachment_owner??this.#attachmentOwner(),attachments,this.#attachmentOwner()):[];
      if(owner!==this.#ownerGeneration||thread!==this.#snapshot.thread_id||!options.queued_draft&&draftVersion!==(this.#snapshot.draft_version??0))throw Error("核对附件期间原会话或草稿已变化，未发送旧请求。");
      const fileText=resolved.filter(row=>!isAttachmentImage(row.attachment)).map(row=>`[文件：${row.attachment.name}]\n@${JSON.stringify(row.path)}`).join("\n"),sentText=[text,fileText].filter(Boolean).join("\n\n");
      const nativeInput=[...(sentText?[{type:"text",text:sentText}]:[]),...resolved.filter(row=>isAttachmentImage(row.attachment)).map(row=>({type:"localImage",path:row.path})),...skillRefs.map(skill=>({type:"skill",...skill}))];
      if(skillRefs.length){await this.#skillCatalog().verify(skillRefs);if(owner!==this.#ownerGeneration||thread!==this.#snapshot.thread_id||!options.queued_draft&&draftVersion!==(this.#snapshot.draft_version??0))throw Error("核对技能期间原会话或草稿已变化，未发送旧请求。");}
      if(options.draft_version!==undefined&&options.draft_version!==(this.#snapshot.draft_version??0))throw Error("草稿或附加上下文已变化，请核对后重新发送。");
      if (steer ? this.#snapshot.state !== "running" || this.#snapshot.turn_id !== steer : this.#snapshot.state !== "ready")
        throw new Error(steer ? "原收件轮次已变化。" : "当前轮次尚未结束或结果待核对，请先恢复原线程。");
      const checkDispatch = options.dispatch_guard ?? options.crew_guard;
      const queueBlocked=()=>options.queued_draft&&this.#snapshot.requests?.length;
      await checkDispatch?.();
      assertDispatchScope();
      const deferredQueue = () => ({...this.snapshot(), deferred_attempt_id:attempt});
      if(queueBlocked())return deferredQueue();
      if (options.queued_draft) bindChatQueueThread(this.#snapshot,this.#pendingChatDrafts(),attempt);
      const message = { id: attempt, role: "user" as const, text: displayText, at: now(), input_sha256: codexInputDigest(nativeInput),payload_sha256:payloadHash, delivery: "prepared" as const,sequence:++this.#sequence,draft_version:this.#snapshot.draft_version??0,...(options.item_reply||options.crew_guard||options.queued_draft?{preserve_draft:true}:{}),context_refs:validateContextRefs(options.context_refs??[]),...(skillRefs.length?{skill_refs:skillRefs}:{}),...(attachments.length?{attachments}:{}) };
      const submitted = options[terminalShortcut] ? {...message, draft_surface:"tui" as const} : message;
      this.#snapshot.messages.push(steer ? { ...submitted, turn_id: steer } : submitted);
      if(this.#background.active)this.#snapshot.background_deadline_ms=Date.now()+botBackgroundDuration(this.#snapshot.bot_context!.background_run!);
      prepared=true;
      if (this.#snapshot.title === "新对话") this.#snapshot.title = clipSessionText(displayText.trim()||attachments[0]?.name||"新对话", 40);
      await this.#save();
      try { await checkDispatch?.(); assertDispatchScope(); }
      catch(error) {
        if (crewMessage) this.#snapshot.messages = this.#snapshot.messages.filter(item => item.id !== attempt);
        else {
          const target = this.#snapshot.messages.find(item => item.id === attempt)!;
          target.delivery = "rejected"; target.error = (error as Error).message;
        }
        await this.#save(); this.#emit();
        throw Object.assign(error as Error,{notSent:true});
      }
      if(queueBlocked()){
        // 保存期间收到原线程请求，保留队首，撤回尚未写入引擎的准备记录。
        this.#snapshot.messages=this.#snapshot.messages.filter(item=>item.id!==attempt);
        await this.#save();
        return deferredQueue();
      }
      if (!steer) this.#set({ state: "running", error: undefined,turn_error:undefined,service_notice:undefined, model: options.model??this.#snapshot.model, reasoning_effort: options.reasoning_effort??this.#snapshot.reasoning_effort });
      this.#armBackgroundDeadline();
      try {
        const result = await this.#rpc!.request(steer ? "turn/steer" : "turn/start", steer ? {
          threadId: thread, expectedTurnId: steer, clientUserMessageId: attempt, input: nativeInput,
        } : {
          threadId: this.#snapshot.thread_id, input: nativeInput,
          clientUserMessageId: attempt,
          ...this.#permissions.turn(),
          ...(options.crew_report?{outputSchema:crewReportSchema}:{}),
          ...(this.#snapshot.model ? { model: this.#snapshot.model } : {}), ...(this.#snapshot.reasoning_effort ? { effort: this.#snapshot.reasoning_effort } : {}),
          ...(this.#snapshot.service_tier!==undefined?{serviceTier:this.#snapshot.service_tier}:{}),
        }, () => { const target = this.#snapshot.messages.find(item => item.id === attempt); if (target?.delivery === "prepared") { target.delivery = "written"; this.#emit(); this.#saveBackground(); } });
        const turn = result?.turn?.id ?? result?.turnId;
        if (typeof turn !== "string" || steer && turn !== steer)
          throw new CodexRpcError("Codex未返回可核对的轮次，投递结果未知。", "unknown");
        const target = this.#snapshot.messages.find(item => item.id === attempt)!;
        target.delivery = "accepted"; target.turn_id = turn;
        this.#consumeDraft(target);
        if (!steer && this.snapshot().state === "running") this.#snapshot.turn_id = turn;
        this.#emit(); await this.#save();
        if (options.crew_report && this.#snapshot.requests?.some(request => isCrewApprovalMethod(request.method)))
          this.#notifyCrewApprovals(turn);
        return this.snapshot();
      } catch (error) {
        const target = this.#snapshot.messages.find(item => item.id === attempt)!;
        if(target.delivery==="accepted"&&target.turn_id){this.#consumeDraft(target);this.#emit();await this.#save();return this.snapshot();}
        if (steer && error instanceof CodexRpcError && error.delivery === "rejected" && error.code === -32601) {
          this.#crewSteerUnavailable = true;
          this.#snapshot.messages = this.#snapshot.messages.filter(item => item.id !== attempt);
          await this.#save();
          this.#notifyCrewMessages();
          return this.snapshot();
        }
        target.delivery = error instanceof CodexRpcError && error.delivery !== "unknown" ? "rejected" : "unknown";
        target.error = (error as Error).message;
        if (target.delivery === "unknown") this.#set({ state: "uncertain", error: target.error });
        else if (!steer) this.#set({ state: "ready", error: target.error });
        await this.#save(); throw error;
      }
    } catch(error){if(!prepared)Object.assign(error as Error,{notSent:true});throw error;} finally {
      this.#sending = false;
      this.#crewSendSettled = undefined;
      settleCrewSend?.();
      if (this.#snapshot.state === "ready" || this.#snapshot.state === "running") this.#emit();
    }
  }
  #watchInterruptedDelivery(){
    const {thread_id:thread,messages,surface,bot_context,state}=this.#snapshot;
    if(!thread||surface!=="gui"||bot_context||state!=="uncertain"||this.#background.active)return;
    const pending=messages.filter(row=>row.delivery==="unknown");
    const row=pending[0];
    if(pending.length!==1||row.role!=="user"||row.turn_id||row.preserve_draft||row.draft_surface==="tui"||
      row.attachments?.length||row.skill_refs?.length||row.context_refs?.length||!row.input_sha256)return;
    const age=Date.now()-Date.parse(row.at),remaining=(this.#options.timeout??30000)-age;
    if(age<0||!Number.isFinite(remaining)||remaining<=0)return;
    const deadline=performance.now()+remaining,rpc=this.#rpc,owner=this.#ownerGeneration;
    const identity=this.#identityRevision,revision=++this.#recoveryRevision;
    const current=()=>revision===this.#recoveryRevision&&performance.now()<deadline&&!this.#closed&&
      rpc===this.#rpc&&!!rpc?.connected&&identity===this.#identityRevision&&owner===this.#ownerGeneration&&
      this.#snapshot.thread_id===thread&&this.#snapshot.surface==="gui"&&this.#snapshot.state==="uncertain"&&
      !this.#transition&&!this.#commanding&&!this.#sending&&!this.#snapshot.pending_request&&
      row.delivery==="unknown"&&this.#snapshot.messages.includes(row);
    // 首次恢复已经读取过历史，只在剩余时限内串行核对原投递。
    const poll=async()=>{
      if(!current())return;
      const result=await rpc!.request("thread/read",{threadId:thread,includeTurns:true});
      if(!current())return;
      await this.#reconcile(result.thread,current);
      if(current())schedule();
      else if(row.delivery==="accepted"&&revision===this.#recoveryRevision){this.#emit();this.#saveBackground();}
    };
    const schedule=()=>{
      const delay=Math.min(500,deadline-performance.now());
      if(delay>0)setTimeout(()=>void poll().catch(()=>{
        if(current())this.#set({error:"自动核对未完成，请手动恢复原线程。"});
      }),delay).unref();
    };
    schedule();
  }
  async recover() {
    ++this.#recoveryRevision;
    await this.load();
    if(this.#snapshot.background_failure)return this.snapshot();
    const original=this.#conversation.unresolved();
    if(original?.command==="goal"&&!this.#transition){await this.commandOperation(original.operation_key);return this.snapshot();}
    if(original?.command==="clear"&&!this.#transition){await this.commandOperation(original.operation_key);return this.snapshot();}
    await this.start();
    ++this.#recoveryRevision;
    const result = await this.#rpc!.request("thread/read", { threadId: this.#snapshot.thread_id, includeTurns: true });
    await this.#reconcile(result.thread); this.#emit(); await this.#save(); return this.snapshot();
  }
  async readConnectorTurn(attempt: string, beforeInterrupt?: () => Promise<void>) {
    await this.load();
    if (!this.#background.connector || !attempt.startsWith(this.#background.connector+"-"))
      throw Error("需要原连接器会话。");
    if (!this.#snapshot.messages.some(row => row.role === "user" && row.id === attempt)) return { state: "new" as const };
    if (this.#snapshot.background_failure) return { state: "failed" as const };
    const value = await this.recover();
    const user = value.messages.find(row => row.role === "user" && row.id === attempt);
    if (user?.delivery === "rejected") return { state: "failed" as const };
    if (user?.delivery !== "accepted" || !user.turn_id || !value.thread_id)
      return { state: "pending" as const };
    const native = await this.#rpc!.request("thread/read", {threadId:value.thread_id,includeTurns:true});
    if (native?.thread?.id !== value.thread_id) throw Error("连接器原线程读取不一致。");
    const turn = native.thread.turns?.find((row: any) => row.id === user.turn_id);
    if (["interrupted","cancelled"].includes(turn?.status)) return { state:"stopped" as const };
    if (turn?.status === "failed") return { state:"failed" as const };
    if (turn?.status === "inProgress" && beforeInterrupt && value.turn_id === user.turn_id) {
      await beforeInterrupt();
      if (this.#snapshot.thread_id === value.thread_id && this.#snapshot.turn_id === user.turn_id) {
        await this.#rpc!.request("turn/interrupt",{threadId:value.thread_id,turnId:user.turn_id});
      }
    }
    if (turn?.status !== "completed") return { state:"pending" as const };
    const items = (turn.items ?? []).filter((item: any) => item?.type === "agentMessage" && typeof item.text === "string");
    const final = items.filter((item: any) => item.phase === "final_answer").at(-1)
      ?? items.filter((item: any) => item.phase === undefined || item.phase === null).at(-1);
    const text = (final?.text as string | undefined)?.trim();
    return text ? { state:"completed" as const, text } : { state:"failed" as const };
  }
  async interrupt() {
    const stoppingGoal=this.#snapshot.thread_goal?.status==="active"||this.#snapshot.goal_stop_pending===true;
    if(this.#rpc?.connected&&stoppingGoal){
      this.#snapshot.goal_stop_pending=true;await this.#save();
      try{await this.#pauseNativeGoal();}catch(error){this.#set({state:"uncertain",error:"原目标暂停待核对："+(error as Error).message});throw error;}
    }
    if (!this.#snapshot.turn_id) {
      await this.recover();
      if (!this.#snapshot.turn_id) {if(stoppingGoal)await this.#verifyNativeGoalStop();return this.snapshot();}
    }
    this.#set({ state: "stopping", error: undefined });
    try { await this.#rpc!.request("turn/interrupt", { threadId: this.#snapshot.thread_id, turnId: this.#snapshot.turn_id });if(stoppingGoal)await this.#verifyNativeGoalStop(); }
    catch (error) { this.#set({ state: "uncertain", error: "停止结果待核对：" + (error as Error).message }); throw error; }
    return this.snapshot();
  }
  async respond(id: number | string, result: unknown, generation?: number) {
    await this.load();this.#background.assertInteractive();
    await this.#checkIdentity();
    if (this.#snapshot.surface !== "gui" || generation !== this.#requestGeneration) throw new Error("此执行端已不持有当前请求的答复权。");
    const request = this.#snapshot.requests?.find(request => request.id === id);
    if (!request || request.generation !== this.#requestGeneration) throw new Error("该请求已经结束或不属于当前连接。");
    const params = request.params as Record<string, unknown> | null;
    if (this.#crewApprovals.hasAnswered(params?.threadId, request.turn_id, id))
      throw Error("原审批已在 Crew 处理，请核对原回执。");
    if (this.#workerRequests.ownsNativeId(id)) throw Error("原生请求身份与子代理冲突，答复未发送。");
    const files=validateServerAnswer(request,result,this.#snapshot.capabilities?.attachments===true);
    if(files){
      const answers=structuredClone((result as {answers:Record<string,{answers:string[];attachments?:SessionAttachment[]}>}).answers);
      const resolved=await this.#attachmentStore().resolve(this.#attachmentOwner(),files);
      const paths=new Map(resolved.map(row=>[row.attachment.attachment_id,row.path]));
      for(const answer of Object.values(answers)){
        if(!answer.attachments)continue;
        const references=answer.attachments.map(ref=>`@${JSON.stringify(paths.get(ref.attachment_id))}`);
        answer.answers=[[answer.answers[0],...references].filter(Boolean).join("\n")];
        delete answer.attachments;
      }
      result={answers};
      validateServerAnswer(request,result);
      await this.#checkIdentity();
      if(this.#snapshot.surface!=="gui"||this.#transition||generation!==this.#requestGeneration||!this.#snapshot.requests?.includes(request)||this.#workerRequests.ownsNativeId(id))throw Error("附件核验期间请求已经变化，未提交答复。");
    }
    this.#rpc!.write(requestKind(request)==="unsupported"?{id,error:{code:-32601,message:"河图客户端未实现此服务端请求；未执行或授予权限。"}}:{ id, result });
    this.#removeRequest(id);
    if (isCrewApprovalMethod(request.method)) this.#notifyCrewApprovals(request.turn_id);
  }
  #removeRequest(id: string | number) {
    const requests = (this.#snapshot.requests ?? []).filter(request => request.id !== id);
    this.#set({ requests, pending_request: requests[0] });
  }
  /** 长期会话宿主已释放旧控制连接后，为新桌面连接固定输入和待答代次。 */
  async renewDesktopControl() {
    await this.load();
    this.#background.assertInteractive();
    if (!this.#retained) return this.snapshot();
    if (this.#starting || this.#transition || this.#sending || this.#commanding || this.#toolsUpdating) {
      throw Error("原会话仍在交接或派发，请先核对原操作。");
    }
    await this.#advanceGeneration();
    const requests = this.#snapshot.requests?.map(request => ({ ...request, generation: this.#requestGeneration }));
    this.#lastEmission = undefined;
    this.#set({ requests, pending_request: requests?.[0] });
    return this.snapshot();
  }
  async switchSurface(surface: AgentSurface) {
    await this.load();
    if(this.#background.active&&surface!=="gui")this.#background.assertInteractive();
    if (!["gui", "tui"].includes(surface)) throw new Error("会话界面无效。");
    if (this.#transition || this.#sending || this.#toolsUpdating) throw new Error("会话正在切换或发送，请稍候。");
    const operation = this.#switch(surface); this.#transition = operation;
    try { await operation; } finally { if (this.#transition === operation) {this.#transition = undefined;this.#emit();} }
    return this.snapshot();
  }
  async #switch(surface: AgentSurface) {
    await this.load();
    if(this.#snapshot.surface===surface)return this.snapshot();
    if(!this.#rpc?.running&&!this.#terminal.connected&&["idle","stopped","failed"].includes(this.#snapshot.state)){
      const previous=this.#snapshot.surface!;
      this.#snapshot[previous==="gui"?"gui_draft":"tui_draft"]=this.#snapshot.draft??"";
      await this.#advanceGeneration();
      this.#snapshot.surface=surface;this.#snapshot.draft=this.#snapshot[surface==="gui"?"gui_draft":"tui_draft"]??"";
      this.#emit();await this.#save();return this.snapshot();
    }
    await this.start();
    if (this.#snapshot.surface === surface) return this.snapshot();
    await this.recover();
    if (this.#conversation.state(this.#snapshot) !== "ready" || this.#snapshot.requests?.length || this.workerRoster().some(worker => worker.waiting)) throw new Error("请先完成当前轮次及待答请求，再切换界面；未知结果先核对原线程。");
    const previous = this.#snapshot.surface!;
    if(previous==="tui" && this.#terminal.connected)await this.#terminal.readyForInput();
    this.#set({ state: "switching" });
    try {
      await this.#advanceGeneration();
      this.#snapshot[previous==="gui"?"gui_draft":"tui_draft"]=this.#snapshot.draft ?? "";
      this.#snapshot.surface = surface;
      this.#snapshot.draft=this.#snapshot[surface==="gui"?"gui_draft":"tui_draft"]??"";
      if(this.#snapshot.service_tier!==undefined)await this.#rpc!.request("thread/resume",{threadId:this.#snapshot.thread_id,serviceTier:this.#snapshot.service_tier,...(this.#snapshot.model?{model:this.#snapshot.model}:{}),...(this.#snapshot.reasoning_effort?{config:{model_reasoning_effort:this.#snapshot.reasoning_effort}}:{})});
      if (surface === "tui" && !this.#terminal.connected) await this.#openTerminal();
      else await this.#rpc!.request("thread/resume", { threadId: this.#snapshot.thread_id });
      // 原生目标可在交接中启动下一轮，不能以切换完成覆盖真实running通知。
      const restored=await this.#rpc!.request("thread/read",{threadId:this.#snapshot.thread_id,includeTurns:true});await this.#reconcile(restored.thread);
      await this.#save(); return this.snapshot();
    } catch (error) {
      this.#snapshot.surface = previous;
      this.#snapshot.draft = this.#snapshot[previous === "gui" ? "gui_draft" : "tui_draft"] ?? "";
      this.#set({ state: "uncertain", error: (error as Error).message });
      await this.#save(); throw error;
    }
  }
  async #openTerminal() {
    this.#background.assertInteractive();
    if (!this.#rpc?.endpoint || !this.#snapshot.thread_id) throw new Error("当前Codex连接不支持共享TUI，请使用支持remote的版本。");
    const client=++this.#terminalGeneration;
    await this.#terminalBridge?.close();
    const bridge = new CodexTerminalBridge(); this.#terminalBridge = bridge;
    await bridge.open({ endpoint: this.#rpc.endpoint, token: this.#rpc.token,
      check: async message => {
        const generation=this.#ownerGeneration;
        if (!passiveTerminalMessage(message)) await this.#crewSendSettled;
        const check=()=>{
        if(this.#crewClosing&&!passiveTerminalMessage(message))throw new Error("原执行端正在关闭，未投递旧输入。");
        if(generation!==this.#ownerGeneration)throw new Error("会话输入代次已变化，未投递旧请求。");
        if (client !== this.#terminalGeneration || this.#closed) throw new Error("旧终端已失去执行权。");
        if(this.#sending&&!passiveTerminalMessage(message))throw new Error("原聊天正在投递固定输入，终端暂不持有写入权；原输入保持。");
        if(this.#snapshot.surface!=="tui"&&!passiveTerminalMessage(message))throw new Error("当前输入由GUI持有，终端仅可观察；未投递或答复请求。");
        if(this.#transition&&(!message.method||["turn/start","turn/steer"].includes(message.method)))throw new Error("会话正在交接输入权，未投递或答复请求。");
        if (message.params?.threadId && message.params.threadId !== this.#snapshot.thread_id && !this.#threads.has(message.params.threadId)) throw new Error("此线程不属于当前作品会话，请从河图会话列表打开对应作品。");
        if (["thread/start", "thread/resume", "thread/fork"].includes(message.method!)) {
          const id = message.params?.threadId;
          if (message.method !== "thread/start" && id !== this.#snapshot.thread_id && !this.#threads.has(id)) throw new Error("此线程不属于当前作品会话，请从河图会话列表打开对应作品。");
          if (message.method !== "thread/resume" || id !== this.#snapshot.thread_id) {
            if(this.#transition||this.#sending)throw new Error("会话正在切换或投递，请稍后再切换线程。");
            if (this.#snapshot.state !== "ready" || this.#snapshot.requests?.length) throw new Error("请先结束当前轮次并核对未知结果，再切换线程。");
          }
        }
        if (message.method === "turn/start" && message.params?.threadId !== this.#snapshot.thread_id) throw new Error("输入线程与当前会话不一致，未发送请求。");
        if (message.method === "turn/start" && ["uncertain", "disconnected", "stopping", "switching", "failed"].includes(this.#snapshot.state)) throw new Error("当前结果尚待核对，请先恢复原线程，未发送新的模型轮次。");
        };
        check();
        if(!passiveTerminalMessage(message))await this.#checkIdentity();
        if(message.method==="turn/start")await this.refreshBotTools();
        check();
        if (["thread/start", "thread/fork"].includes(message.method!)) message.params = { ...message.params, cwd:this.#options.cwd, approvalPolicy:"on-request", sandbox:"workspace-write", permissions:null };
        this.#permissions.enforce(message,this.#options.cwd);
        if(["thread/start","thread/resume","thread/fork"].includes(message.method!))message.params={...message.params,config:{...message.params?.config,...this.#botToolConfig}};
      },
      thread: async (thread,result) => { if (client !== this.#terminalGeneration || this.#closed || this.#snapshot.surface!=="tui") throw new Error("旧终端已失去执行权。"); this.#permissions.observe(result);await this.#adoptThread(thread); },
      list: result => ({ ...result, data: (result.data ?? []).filter((thread: any) => thread.id === this.#snapshot.thread_id || this.#threads.has(thread.id)) }),
    });
    try {
      const recordGroup = await this.#options.reserveRuntimeProcess?.();
      let observation = this.#terminal.observation;
      this.#terminal.start({
        binary: this.#command!.binary, endpoint: bridge.endpoint, thread: this.#snapshot.thread_id,
        cwd: this.#options.cwd, env: this.#command!.env, token: bridge.token,
        onData: (data, bell, cleared) => {
          if (client !== this.#terminalGeneration || this.#snapshot.surface !== "tui") return;
          const sequence = this.#terminal.sequence;
          this.#options.emit({ type: "terminal", session_id: this.#snapshot.session_id!, generation: this.#ownerGeneration, sequence, data, cleared });
          if (observation !== this.#terminal.observation) {
            observation = this.#terminal.observation;
            this.#emit();
          }
          if (bell) {
            const attention = agentAttention(this.snapshot(false), "bell", String(sequence));
            if (attention) this.#options.emit(attention);
          }
        },
        onPromptChange: () => {
          // Bot 同样需要核对真实空输入框，只有普通会话对界面投影分叉就绪。
          if (!this.#snapshot.bot_context && client === this.#terminalGeneration && this.#snapshot.surface === "tui") this.#emit();
        },
        onExit: () => { this.#set({ error: "终端客户端已退出，受管引擎与原成果仍保留。" }); },
      });
      await recordGroup?.(this.#terminal.pid);
      this.#emit();
      await bridge.ready();
    } catch (error) {
      ++this.#terminalGeneration;
      try { await this.#terminal.close(); }
      finally { await bridge.close(); this.#terminalBridge = undefined; }
      throw error;
    }
  }
  async #acquireThread(id: string) {
    const configured = path.resolve(this.#codexHome ?? this.#command?.env.CODEX_HOME ?? path.join(os.homedir(), ".codex"));
    const config = await realpath(configured).catch(error => { if (error.code === "ENOENT") return configured; throw error; });
    const lease = new SessionLease(path.join(os.tmpdir(), "hetu-codex-ownership-" + (process.getuid?.() ?? os.userInfo().username)), config + "\n" + id);
    await lease.acquire(); await lease.update(this.#rpc?.pid);
    return lease;
  }
  async #claimThread(id: string) {
    const lease = await this.#acquireThread(id);
    const previous = this.#threadLease; this.#threadLease = lease; await previous?.release();
  }
  #projection(): ThreadProjection {
    const { title, original_title, messages, tools, draft, gui_draft, tui_draft, gui_skill_refs,gui_attachments,context_refs, model,model_provider, reasoning_effort,service_tier,thread_goal,native_origin } = this.#snapshot;
    return structuredClone({ title, original_title, messages, tools, draft, gui_draft, tui_draft,gui_skill_refs,gui_attachments, context_refs, model,model_provider, reasoning_effort,service_tier,thread_goal,native_origin });
  }
  async #adoptThread(thread: any) {
    if (!thread || typeof thread.id !== "string") throw new Error("Codex终端未返回可核对的线程。");
    if (thread.id !== this.#snapshot.thread_id) {
      if(this.#transition||this.#sending)throw new Error("会话正在切换或投递，原线程已保留。");
      const operation=this.#changeThread(thread);this.#transition=operation;
      try{await operation;}finally{if(this.#transition===operation){this.#transition=undefined;this.#emit();}}
      return;
    }
    await this.#reconcile(thread); await this.#save(); this.#emit();
  }
  async #changeThread(thread:any):Promise<SessionSnapshot>{
    this.#background.assertInteractive();
      const before = structuredClone(this.#snapshot), previousThreads = new Map(this.#threads);let lease:SessionLease|undefined;
      this.#set({state:"switching"});
      try {
        await this.#advanceGeneration();
        lease=await this.#acquireThread(thread.id);
        // 空线程尚无rollout；官方命名动作先持久化，再让观察客户端恢复，不能发模型请求来占位。
        if (!this.#threads.has(thread.id)) await this.#rpc!.request("thread/name/set", { threadId: thread.id, name: thread.name || "新对话" });
        const resumed = await this.#rpc!.request("thread/resume", { threadId: thread.id,...(this.#threads.get(thread.id)?.native_origin?{cwd:this.#options.cwd}:{}),...(this.#snapshot.bot_context?.permission_mode?this.#permissions.thread():{}) });
        if (resumed.thread?.id !== thread.id) throw new Error("Codex未恢复确切的目标线程。");
        this.#permissions.observe(resumed);
        if (before.thread_id) this.#threads.set(before.thread_id, this.#projection());
        const previous = this.#threads.get(thread.id);
        this.#snapshot = { ...this.#snapshot, ...(previous ?? { title: thread.name || "新对话", original_title:undefined, messages: [], tools: [], draft: "", gui_draft:"",tui_draft:"",context_refs: [], model: undefined, reasoning_effort: undefined,service_tier:undefined }),native_origin:previous?.native_origin,thread_goal:previous?.thread_goal,goal_stop_pending:undefined,gui_skill_refs:previous?.gui_skill_refs??[],gui_attachments:previous?.gui_attachments??[], thread_id: thread.id, turn_id: undefined, requests: [], pending_request: undefined, error: undefined };
        await this.#reconcile(resumed.thread); await this.#save();
        const previousLease = this.#threadLease; this.#threadLease = lease; await previousLease?.release();
        this.#emit(); return this.snapshot();
      } catch (error) {
        this.#snapshot = before; this.#threads = previousThreads;if(lease)this.#pendingThreadLeases.push(lease);
        this.#set({ state: "uncertain", error: "终端线程切换待核对：" + (error as Error).message });await this.#save();throw error;
      }
  }
  terminalInput(data: string, generation: number) {
    if (generation !== this.#ownerGeneration || this.#transition || this.#sending && !this.#crewSendSettled ||
        this.#snapshot.surface !== "tui" || this.#snapshot.state === "switching" || this.#snapshot.state === "stopped")
      throw new Error("旧终端已失去输入权，请刷新当前会话。");
    if (!this.#terminalConnected) throw new Error("Codex连接已中断，请先恢复原线程，输入尚未发送。");
    this.#writeTerminal(data);
  }
  #writeTerminal(data: string) {
    const wasEmpty = this.#terminal.emptyCodexPrompt;
    this.#terminal.write(data);
    if (wasEmpty && !this.#terminal.emptyCodexPrompt) this.#emit();
  }
  terminalResize(cols: number, rows: number, generation: number) {
    if (this.#crewClosing || generation !== this.#ownerGeneration || this.#snapshot.surface !== "tui") throw new Error("终端执行权已变化。");
    const wasEmpty = this.#terminal.emptyCodexPrompt;
    this.#terminal.resize(cols, rows);
    if (wasEmpty && !this.#terminal.emptyCodexPrompt) this.#emit();
  }
  terminalClear(generation: number, check: () => void | Promise<void> = () => {}) {
    return this.#terminalScreenAction("clear", generation, check);
  }
  terminalReset(generation: number, check: () => void | Promise<void> = () => {}) {
    return this.#terminalScreenAction("resetInputModes", generation, check);
  }
  async #terminalScreenAction(action: "clear" | "resetInputModes", generation: number, check: () => void | Promise<void>) {
    await check();
    if (generation !== this.#ownerGeneration || this.#transition || this.#crewClosing ||
        this.#snapshot.surface !== "tui" || !this.#terminalConnected)
      throw Object.assign(Error("原终端已变化，操作未执行。"), {notSent: true});
    this.#terminal[action]();
  }
  async insertDraft(text: string, check: () => void | Promise<void> = () => {}) {
    await this.load();this.#background.assertInteractive();
    if (typeof text !== "string" || !text.trim() || Buffer.byteLength(text)>60_000) throw new Error("请求为空或超过终端输入预算，请使用固定引用分块交接。");
    if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) throw new Error("请求包含终端控制字符，未插入输入框。");
    if (this.#transition || this.#sending) throw new Error("会话正在切换或投递，请稍后核对。");
    this.#sending=true;
    try{
      await this.start();
      if (this.#snapshot.state !== "ready" || this.#snapshot.requests?.length) throw new Error("请先结束当前轮次并处理待答请求，再插入新的请求草稿。");
      if(this.#snapshot.surface==="tui")await this.#terminal.readyForInput();
      await check();
      const generation=this.#ownerGeneration;
      const draft=this.#snapshot.surface==="gui"&&this.#snapshot.draft?.trim()?this.#snapshot.draft+"\n\n"+text:text;
      await this.updateDraft(draft);
      await check();
      if(generation!==this.#ownerGeneration)throw new Error("终端已重新连接，草稿已保留但未插入。");
      if (this.#snapshot.surface === "tui") this.#writeTerminal("\u001b[200~" + text + "\u001b[201~");
      return this.snapshot();
    }finally{this.#sending=false;}
  }
  async pasteTerminalQuote(text: string, target: { generation: number; thread_id: string; draft_version?: number }, check: () => void | Promise<void> = () => {}) {
    if (!validTerminalQuote(text))
      throw Object.assign(Error("终端引用为空、过长或包含控制字符。"), {notSent: true});
    await check();
    if (target.draft_version !== undefined &&
        (target.draft_version !== this.#snapshot.draft_version || text !== this.#snapshot.tui_draft))
      throw Object.assign(Error("原终端草稿已变化，未放入旧草稿。"), {notSent: true});
    if (target.generation !== this.#ownerGeneration || !target.thread_id ||
        target.thread_id !== this.#snapshot.thread_id || this.#snapshot.surface !== "tui" ||
        this.#snapshot.state !== "ready" || this.#transition || this.#sending || this.#crewClosing ||
        this.#snapshot.requests?.length || this.#snapshot.thread_goal?.status === "active" || !this.#terminalCanWake)
      throw Object.assign(Error("请在原终端的完整空输入框就绪后添加引用。"), {notSent: true});
    this.#background.assertInteractive();
    this.#writeTerminal("\u001b[200~" + text + "\u001b[201~");
  }
  async sendTerminalShortcut(target: {generation: number; thread_id: string; draft_version: number}, check: () => void | Promise<void>) {
    const text = this.#snapshot.tui_draft;
    if (!validTerminalQuote(text)) throw Error("原终端草稿为空或包含不支持的字符。");
    const attempt = randomUUID();
    const pid = this.#terminal.pid;
    const verifySession = () => {
      if (!pid || this.#terminal.pid !== pid || this.#terminal.inputRevision ||
          this.#ownerGeneration !== target.generation || this.#snapshot.surface !== "tui" ||
          this.#snapshot.thread_id !== target.thread_id || this.#snapshot.draft_version !== target.draft_version ||
          this.#snapshot.tui_draft !== text || this.#snapshot.bot_context || this.#transition || this.#crewClosing ||
          this.#snapshot.state !== "ready" || this.#snapshot.requests?.length ||
          this.#snapshot.thread_goal?.status === "active" ||
          this.#snapshot.messages.some(message => message.role === "user" && message.id !== attempt))
        throw Error("新终端的线程、提示词或输入已变化，原草稿已保留。");
    };
    const deadline = performance.now() + 8000;
    verifySession();
    while (!this.#terminalCanWake && performance.now() < deadline) {
      await delay(50);
      verifySession();
    }
    const verifyDispatch = async () => {
      await check();
      verifySession();
      if (!this.#terminalCanWake) throw Error("新终端尚未提供完整空输入框，原草稿已保留。");
    };
    await verifyDispatch();
    return this.send(text, text, {
      [terminalShortcut]:true, attempt_id:attempt, draft_version:target.draft_version,
      skill_refs:[], attachments:[], dispatch_guard:verifyDispatch,
    });
  }
  #chatDelivery = (id: string) => this.#snapshot.messages.find(message => message.id === id)?.delivery;
  #pendingChatDrafts() { return pendingChatDrafts(this.#snapshot, this.#chatDelivery); }

  async chatQueue(command: ChatQueueCommand, check: () => void | Promise<void> = () => {}) {
    await this.load();
    this.#background.assertInteractive();
    if (this.#transition || this.#crewClosing) throw Error("请等待原会话完成交接。");
    await check();
    updateChatQueue(this.#snapshot, command, this.#chatDelivery);
    await this.#save();
    this.#emit();
    return this.snapshot();
  }
  async updateDraft(text: string, refs?: AgentContextRef[], expected?:{surface?:AgentSurface;draft_version?:number;generation?:number;skill_refs?:AgentSkillRef[];attachments?:SessionAttachment[]}) {
    await this.load();this.#background.assertInteractive();
    if (typeof text !== "string" || text.length > 512_000) throw new Error("草稿超过本机保存预算。");
    await this.load();
    if(this.#transition)throw new Error("会话正在交接输入权，原草稿已保留。");
    if(expected&&(expected.surface!==undefined&&expected.surface!==this.#snapshot.surface||expected.generation!==undefined&&expected.generation!==this.#ownerGeneration))throw new Error("输入界面已切换，旧草稿未覆盖当前输入。");
    if(expected?.draft_version!==undefined&&expected.draft_version!==(this.#snapshot.draft_version??0))throw Error("原草稿已变化，没有放入旧建议。");
    const contexts=refs===undefined?undefined:validateContextRefs(refs);
    if(expected?.skill_refs!==undefined&&this.#snapshot.surface!=="gui")throw Error("技能选择只属于原GUI草稿，未改写终端。");
    const skills=this.#snapshot.surface==="gui"?skillsInText(text,validateSkillRefs(expected?.skill_refs??this.#snapshot.gui_skill_refs??[])):undefined;
    const attachments=expected?.attachments===undefined?undefined:validateAttachments(expected.attachments),version=this.#snapshot.draft_version??0,generation=this.#ownerGeneration;
    if(attachments){if(this.#snapshot.surface!=="gui")throw Error("附件只属于原GUI草稿，终端输入保持。");if(attachments.length)await this.#attachmentStore().resolve(this.#attachmentOwner(),attachments);if(version!==(this.#snapshot.draft_version??0)||generation!==this.#ownerGeneration||this.#snapshot.surface!=="gui")throw Error("核对附件期间草稿已变化，原输入保持。");}
    this.#snapshot.draft_version=(this.#snapshot.draft_version??0)+1;this.#snapshot.draft = text;
    this.#snapshot[this.#snapshot.surface==="gui"?"gui_draft":"tui_draft"]=text;
    if (contexts) this.#snapshot.context_refs = contexts;
    if(skills)this.#snapshot.gui_skill_refs=skills;
    if(attachments)this.#snapshot.gui_attachments=attachments;
    await this.#save(); this.#emit(); return this.snapshot();
  }
  async attachContext(reference:AgentContextRef,expected:{generation?:number},check: () => void | Promise<void> = ()=>{}){
    await this.load();this.#background.assertInteractive();
    await this.load();await check();
    if(this.#snapshot.surface!=="gui"||this.#transition||expected.generation!==this.#ownerGeneration)throw Error("输入界面已变化，上下文尚未附加。");
    const refs=this.#snapshot.context_refs??[];
    if(refs.some(item=>isDeepStrictEqual(item.reference,reference.reference)))return this.snapshot();
    return this.updateDraft(this.#snapshot.draft??"",validateContextRefs([...refs,reference]),{surface:"gui",generation:expected.generation});
  }
  async removeContext(reference:Record<string,unknown>,expected:{generation?:number}){
    await this.load();this.#background.assertInteractive();
    await this.load();
    if(this.#snapshot.surface!=="gui"||this.#transition||expected.generation!==this.#ownerGeneration)throw Error("输入界面已变化，未修改原上下文。");
    return this.updateDraft(this.#snapshot.draft??"",(this.#snapshot.context_refs??[]).filter(item=>!isDeepStrictEqual(item.reference,reference)),{surface:"gui",generation:expected.generation});
  }
  async rename(title: string) { if(typeof title!=="string"||title.length>100||!title.trim()&&!this.#snapshot.original_title)throw Error("会话名称需为1～100字。");if(title.trim()){this.#snapshot.original_title??=this.#snapshot.title;this.#snapshot.title=title.trim();}else{this.#snapshot.title=this.#snapshot.original_title;delete this.#snapshot.original_title;}await this.#save();this.#emit();return this.snapshot(); }
  async models() { if(!this.#rpc?.connected||this.#closed)throw Error("请先连接原会话，模型读取不会启动新线程。");await this.#checkIdentity();return readCodexModels(this.#rpc); }
  async accountUsage(input: CodexAccountUsageInput): Promise<CodexAccountUsage> {
    try {
      return await this.#withAccount(input, async ({rpc, identity}) => {
        if (identity.authentication.mode !== "chatgpt") return { state: "api_key" };
        let usage;
        try { usage = await rpc.request("account/rateLimits/read", {}); }
        catch (error) {
          const pending = await this.#resetCredits().read(undefined, identity.resetScope);
          if (pending.state === "ok" && pending.reset?.pending) return pending;
          throw error;
        }
        return this.#resetCredits().read(usage, identity.resetScope);
      }) ?? { state: "offline" };
    } catch (error) {
      if (error instanceof CodexIdentityError) {
        if (error.authentication.state === "required") return { state: "login" };
        if (error.authentication.state === "changed") return { state: "account_changed" };
      }
      if (error instanceof CodexAccountScopeError) throw error;
      return { state: error instanceof CodexRpcError && error.code === -32601 ? "unsupported" : "failed" };
    }
  }
  async accountReset(input: CodexAccountResetInput, assertView: () => void | Promise<void> = () => {}): Promise<CodexAccountResetResult> {
    try {
      return await this.#withAccount(input, ({ rpc, check, identity, verify }) =>
        this.#resetCredits().redeem({ rpc, check, verify: async () => {
          const current = await verify();
          await assertView();
          check();
          return current.resetScope;
        } }, identity.resetScope, input.token), false) ?? { state: "changed" };
    } catch (error) {
      return { state: error instanceof CodexIdentityError || error instanceof CodexAccountScopeError ? "changed" : "failed" };
    }
  }
  #resetCredits() {
    return new CodexAccountReset(this.#options.machineDirectory ?? this.#options.profile);
  }
  async #withAccount<T>(input: CodexAccountUsageInput, body: (connection: {
    rpc: CodexRpc; check(): void;
    identity: Awaited<ReturnType<typeof verifyCodexIdentity>>;
    verify(): ReturnType<typeof verifyCodexIdentity>;
  }) => Promise<T>, checkAfter = true): Promise<T | undefined> {
    await this.load();
    const rpc = this.#rpc, identityRevision = this.#identityRevision, engineGeneration = this.#generation;
    const checkRuntime = () => {
      if (identityRevision !== this.#identityRevision || engineGeneration !== this.#generation || rpc !== this.#rpc)
        throw new CodexAccountScopeError();
    };
    const checkScope = (surface: AgentSurface | undefined, generation: number | undefined, thread: string | undefined, background: unknown) => {
      if (surface !== "gui" || generation !== input.generation || !input.thread_id || thread !== input.thread_id || background)
        throw new CodexAccountScopeError();
    };

    if (rpc?.connected && this.#initialized && !this.#closed) {
      const check = () => {
        checkRuntime();
        checkScope(this.#snapshot.surface, this.#ownerGeneration, this.#snapshot.thread_id, this.#snapshot.bot_context?.background_run);
        if (!rpc.connected || this.#closed) throw new CodexAccountScopeError();
      };
      check();
      if (this.#snapshot.authentication?.state === "required")
        throw new CodexIdentityError({ state: "required" }, "请先登录 Codex。");
      try {
        const identity = await this.#checkIdentity();
        check();
        const result = await body({ rpc, check, identity, verify: () => this.#checkIdentity() });
        if (checkAfter) check();
        return result;
      } catch (error) {
        if (checkAfter) check();
        throw error;
      }
    }

    const readBinding = async () => {
      const saved = await loadRecord(this.#record, this.#options.work, this.#options.cwd);
      checkRuntime();
      checkScope(saved?.surface, saved?.input_generation, saved?.thread_id, saved?.bot_context?.background_run);
      return saved?.engine_identity;
    };
    const binding = await readBinding();
    if (!binding) return;
    const checkBinding = async () => {
      if (!isDeepStrictEqual(binding, await readBinding()))
        throw new CodexAccountScopeError();
    };
    try {
      const result = await this.#withNativeRpc(false, async ({ rpc: connection, home, check, observeAccount }) => {
        const verify = async () => {
          const identity = await verifyCodexIdentity((method, params) => connection.request(method, params), home, binding);
          await checkBinding();
          check();
          return identity;
        };
        const identity = await verify();
        observeAccount();
        check();
        const value = await body({ rpc: connection, check, identity, verify });
        if (checkAfter) await verify();
        return value;
      }, "account");
      if (checkAfter) await checkBinding();
      return result;
    } catch (error) {
      if (checkAfter) await checkBinding();
      throw error;
    }
  }
  #skillCatalog(){
    const owner=this.#ownerGeneration,thread=this.#snapshot.thread_id,rpc=this.#rpc!,engine=this.#generation,key=JSON.stringify([owner,thread,engine]);
    if(!this.#skills||this.#skillsKey!==key){this.#skillsKey=key;this.#skills=new CodexSkills({cwd:this.#options.cwd,request:(method,params)=>rpc.request(method,params),isCurrent:()=>this.#rpc===rpc&&engine===this.#generation&&owner===this.#ownerGeneration&&thread===this.#snapshot.thread_id&&this.#initialized&&!this.#closed});}
    return this.#skills;
  }
  async commands(input:{offset?:number;limit?:number;catalog_revision?:number}={}){
    await this.load();this.#background.assertInteractive();
    await this.refreshBotSkills(false);
    if(!this.#rpc?.connected||!this.#initialized||this.#closed||this.#snapshot.authentication?.state!=="ready")throw Error("请先连接当前Codex会话，再读取技能目录。");
    const owner=this.#ownerGeneration,thread=this.#snapshot.thread_id,skills=this.#skillCatalog();
    if(!input.offset&&input.catalog_revision===undefined)await skills.refresh();
    if(owner!==this.#ownerGeneration||thread!==this.#snapshot.thread_id||skills!==this.#skills)throw Error("技能目录所属会话已变化，未使用迟到结果。");
    const page=skills.page(input.offset,input.limit,input.catalog_revision),owned_skill_paths:string[]=[];for(const skill of page.skills)if(this.#botSkillPaths.has(await realpath(skill.path).catch(()=>skill.path)))owned_skill_paths.push(skill.path);
    if(owner!==this.#ownerGeneration||thread!==this.#snapshot.thread_id)throw Error("原技能目录所属会话已变化。");
    return {session_id:this.#snapshot.session_id!,generation:owner,bot_skills:this.#snapshot.bot_skills,owned_skill_paths,...page};
  }
  async #withNativeRpc<T>(write:boolean,body:(scope:{rpc:CodexRpc;home:string;thread?:string;check():void;observeAccount():void})=>Promise<T>,mode:"session"|"fork"|"account"="session"):Promise<T>{
    const owner=this.#ownerGeneration,thread=this.#snapshot.thread_id,engine=this.#generation,identity=this.#identityRevision,live=this.#rpc;
    let observingAccount = false;
    let accountChanged = false;
    const observeAccount = () => { observingAccount = true; };
    const check=()=>{
      if(owner!==this.#ownerGeneration||thread!==this.#snapshot.thread_id||engine!==this.#generation||identity!==this.#identityRevision||live!==this.#rpc)throw Error("原MCP会话、账号或输入权已变化。");
      if(accountChanged)throw new CodexIdentityError({state:"changed"},"Codex 账号已变化，请重新打开用量。");
    };
    if(mode==="session"&&live?.connected&&!this.#closed){
      await this.#checkIdentity();check();
      return body({rpc:live,home:this.#codexHome??this.#command?.env.CODEX_HOME??path.join(os.homedir(),".codex"),thread,check,observeAccount});
    }
    if(mode==="session"&&live?.running)throw Error("原执行端仍在运行，请先恢复原连接。");
    if(mode==="fork")await this.#closeForkProbe();
    const command=await this.#resolveCommand();check();
    await mkdir(this.#options.cwd,{recursive:true,mode:0o700});
    const lease=mode==="fork"?new SessionLease(this.#options.profile,"fork:"+this.#snapshot.session_id):undefined;
    await lease?.acquire();
    const args = mode === "account" ? ["app-server"] : buildCodexAppServerArgs(this.#options.machineMcpBinary,this.#options.machineDirectory,this.#options.work,command.env.HETU_LOCAL_SETTINGS_DIR,command.env);
    const guardian = (lease || mode === "account") && this.#options.engineGuard && this.#options.machineNodeBinary
      ? { node: this.#options.machineNodeBinary, script: this.#options.engineGuard } : undefined;
    const rpc=this.#createRpc({binary:command.binary,args,cwd:this.#options.cwd,env:command.env,transport:"stdio",timeout:this.#options.timeout,guardian,
      ...(lease ? { spawned: async (pid:number) => lease.update(pid) } : {}),
      message: value => { if (observingAccount && value.method === "account/updated") accountChanged = true; }, disconnected:()=>{}});
    if(lease)this.#forkProbe={rpc,lease};
    try{
      await rpc.open();const initialized=await rpc.request("initialize",{clientInfo:{name:mode==="account"?"hetu-account-usage":"hetu-mcp-config",version:desktopPackage.version},capabilities:{experimentalApi:true}});rpc.write({method:"initialized",params:{}});check();
      const home=typeof initialized.codexHome==="string"?initialized.codexHome:command.env.CODEX_HOME??path.join(os.homedir(),".codex");
      if (mode === "account") return await body({ rpc, home, check, observeAccount });
      const verified=await verifyCodexIdentity((method,params)=>rpc.request(method,params),home,this.#identity);check();
      if(write&&!this.#identity){this.#identity=verified.binding;await this.#save();check();}
      // 配置读取连接不加载线程，尤其不能恢复可能仍带有active目标的原线程。
      return await body({rpc,home,check,observeAccount});
    }finally{if(lease)await this.#closeForkProbe();else await rpc.close();}
  }
  async #closeForkProbe(){
    const probe=this.#forkProbe;if(!probe)return;
    await probe.rpc.close();await probe.lease.release();
    if(this.#forkProbe===probe)this.#forkProbe=undefined;
  }
  #forkReceipt(operation:CodexForkOperation):AgentForkResult{
    return {operation_key:operation.operation_key,state:operation.state,...(operation.session_id?{session_id:operation.session_id}:{}),...(operation.error?{error:operation.error}:{})};
  }
  async fork(input:AgentForkInput):Promise<AgentForkResult>{
    try{await this.load();validateForkInput(input);}catch(error){throw Object.assign(error as Error,{notSent:true});}
    const prior=this.#forks.find(row=>row.operation_key===input.operation_key);
    if(prior){if(prior.sha256!==forkHash(input))throw Object.assign(Error("同一分叉操作不能更换来源。"),{notSent:true});return this.#forkReceipt(prior);}
    if(this.#transition||this.#starting||this.#sending||this.#commanding)throw Object.assign(Error("原会话正在执行或切换，分叉尚未派发。"),{notSent:true});
    const pending=this.#forks.find(row=>["prepared","written","unknown"].includes(row.state));if(pending)throw Object.assign(Error("原分叉结果待核对，请查询原分叉。"),{notSent:true});
    this.#commanding=true;const run=this.#fork(input),transition=run.then(()=>this.snapshot());this.#transition=transition;
    try{return await run;}finally{this.#commanding=false;if(this.#transition===transition){this.#transition=undefined;this.#emit();}await transition.catch(()=>{});}
  }
  async #fork(input:AgentForkInput){
    let operation:CodexForkOperation|undefined;
    const assertSource = () => {
      if(input.generation!==this.#ownerGeneration||!this.#retained||this.#snapshot.bot_context||!["ready","idle","stopped"].includes(this.#conversation.state(this.#snapshot))||this.#snapshot.requests?.length||this.#conversation.unresolved()||this.#conversation.compact()||this.#snapshot.thread_goal?.status==="active"||this.#snapshot.goal_stop_pending||this.#snapshot.messages.some(row=>["prepared","written","unknown"].includes(row.delivery??"")))
        throw Object.assign(Error("请在原Codex回复结束、目标暂停且投递已核对后分叉。"), {notSent:true});
      if (this.#snapshot.surface === "tui" && (!this.#terminalCanWake || this.workerRoster().some(worker => worker.waiting)))
        throw Object.assign(Error("请等待原终端回到完整空输入框，再创建分叉。"), {notSent:true});
    };
    try{
      assertSource();
      if(this.#forks.length>=128)throw Error("原分叉记录达到预算，请保留历史后维护。");
      const message=this.#snapshot.messages.find(row=>row.id===input.through_message_id&&row.role==="assistant"&&!row.presentation);
      if(!message?.turn_id||!message.item_id||!this.#snapshot.thread_id)throw Error("原回复没有可核验的原生轮次，未创建分叉。");
      if(!this.#held){await this.#lease.acquire();this.#held=true;}
      const prepared=await this.#withNativeRpc(true,async scope=>{
        const request=(method:string,params:unknown)=>scope.rpc.request(method,params),source=await readForkThread(request,this.#snapshot.thread_id!);scope.check();
        const at=source.turns.findIndex((turn:any)=>turn.id===message.turn_id),turn=source.turns[at];
        if(at<0||!["completed","interrupted"].includes(turn.status)||!turn.items.some((item:any)=>item.id===message.item_id&&item.type==="agentMessage"))throw Error("原回复尚未结束或已不在原生历史中。");
        const model=this.#snapshot.model??source.model,provider=this.#snapshot.model_provider??source.modelProvider;
        if(typeof model!=="string"||!model||typeof provider!=="string"||!provider)throw Error("原模型及提供方尚未核对，未使用默认模型创建分叉。");
        const prefix=source.turns.slice(0,at+1).map((row:any)=>row.id),ids=new Set(prefix),destination="codex-"+randomUUID(),title=clipSessionText(this.#snapshot.title??"对话",94)+" 分叉";
        const seed:CodexRecord={schema_version:1,client:"codex",cwd:this.#options.cwd,session_id:destination,title,work_ref:structuredClone(this.#snapshot.work_ref),surface:"gui",messages:structuredClone(this.#snapshot.messages.filter(row=>row.turn_id&&ids.has(row.turn_id))),tools:structuredClone((this.#snapshot.tools??[]).filter(row=>ids.has(row.turn_id))),draft:"",gui_draft:"",tui_draft:"",gui_skill_refs:[],draft_version:0,context_refs:structuredClone(this.#snapshot.context_refs??[]),model,model_provider:provider,reasoning_effort:this.#snapshot.reasoning_effort,service_tier:this.#snapshot.service_tier,engine_identity:structuredClone(this.#identity),updated_at:now(),forked_from:{session_id:this.#snapshot.session_id!,thread_id:source.id,turn_id:turn.id,operation_key:input.operation_key,title:this.#snapshot.title??"对话"}};
        operation={operation_key:input.operation_key,sha256:forkHash(input),destination,source_thread:source.id,source_turn:turn.id,prefix,model,model_provider:provider,reasoning_effort:seed.reasoning_effort,service_tier:seed.service_tier,at:now(),state:"prepared",phase:"prepared",seed};this.#forks.push(operation);await this.#save();scope.check();
        operation.phase="dispatching";await this.#save();scope.check();assertSource();
        const result=await scope.rpc.request("thread/fork",{threadId:source.id,lastTurnId:turn.id,excludeTurns:true,cwd:this.#options.cwd,threadSource:"user",model,modelProvider:provider,approvalPolicy:"on-request",sandbox:"workspace-write",deferGoalContinuation:true,...(seed.reasoning_effort?{config:{model_reasoning_effort:seed.reasoning_effort}}:{}),...(seed.service_tier!==undefined?{serviceTier:seed.service_tier}:{})},()=>{operation!.state="written";this.#saveBackground();});
        if(typeof result?.thread?.id!=="string"||!result.thread.id||result.thread.id===source.id)throw Error("原生分叉没有返回独立线程身份。");
        operation.native_thread=result.thread.id;await this.#save();
        return this.#prepareFork(operation,request);
      },"fork");
      await this.#publishFork(operation!,prepared);return this.#forkReceipt(operation!);
    }catch(error){
      if(!operation)throw Object.assign(Error(error instanceof CodexRpcError?"无法读取原生分叉来源，请核对原连接。":(error as Error).message),{notSent:true});
      operation.state=operation.phase==="prepared"||(error as {notSent?:boolean}).notSent||error instanceof CodexRpcError&&error.delivery!=="unknown"&&!operation.native_thread?"rejected":"unknown";
      operation.error=operation.state==="unknown"?"原分叉结果待核对，请查询原分叉，没有重新创建。":
        error instanceof CodexRpcError&&error.delivery==="rejected"?"Codex拒绝了原分叉，请核对原回复后继续。":"分叉未发送，请核对原会话和输入状态。";
      await this.#save();return this.#forkReceipt(operation);
    }
  }
  async #prepareFork(operation:CodexForkOperation,request:(method:string,params:unknown)=>Promise<any>){
    const id=operation.native_thread!;
    const saved=await loadRecord(recordPath(this.#options.profile,this.#options.work,operation.destination),this.#options.work,this.#options.cwd);
    let prepared:CodexRecord|undefined;
    if(saved){if(saved.thread_id!==id||saved.forked_from?.operation_key!==operation.operation_key)throw Error("分叉目标记录与原操作不同，未覆盖原记录。");}
    else{
      const thread=await readForkThread(request,id);
      if(thread.turns.length!==operation.prefix.length||thread.turns.some((turn:any,index:number)=>turn.id!==operation.prefix[index])||thread.turns.some((turn:any)=>turn.status==="inProgress")||thread.modelProvider!==operation.model_provider||thread.model&&thread.model!==operation.model||thread.forkedFromId&&thread.forkedFromId!==operation.source_thread)throw Error("分叉前缀或模型与原来源不符，原操作保留。");
      if(!operation.seed)throw Error("原分叉准备记录缺失，未创建替代线程。");
      prepared={...operation.seed,thread_id:id};
    }
    // unsubscribe回执不保证writer已退出；调用方须先结束独立临时App Server，再发布目标记录。
    const detached=await request("thread/unsubscribe",{threadId:id});
    if(!["unsubscribed","notLoaded","notSubscribed"].includes(detached?.status))throw Error("原生分叉输入占用尚未释放，请查询原分叉。");
    return prepared;
  }
  async #publishFork(operation:CodexForkOperation,prepared:CodexRecord|undefined){
    if(prepared){
      // 历史仍指向同一份原字节，目标会话认领后才发布可打开的分叉。
      for(const message of prepared.messages)if(message.attachments?.length)await this.#attachmentStore().resolve(this.#attachmentOwner(),message.attachments,{work_ref:this.#snapshot.work_ref??null,session_id:operation.destination});
      await this.#attachmentStore().publishSession(recordPath(this.#options.profile,this.#options.work,operation.destination),prepared);
    }
    operation.state="accepted";operation.phase="finished";operation.session_id=operation.destination;operation.error=undefined;operation.seed=undefined;await this.#save();
  }
  async forkOperation(key:string):Promise<AgentForkResult>{
    await this.load();const operation=this.#forks.find(row=>row.operation_key===key);if(!operation)throw Error("原分叉操作不存在。");
    if(this.#transition||this.#starting||this.#sending||this.#commanding)throw Error("原会话仍在处理，请稍后核对原分叉。");
    this.#commanding=true;
    try{
    if(!this.#held){await this.#lease.acquire();this.#held=true;}
    if(operation.native_thread&&operation.state!=="rejected"){
      try{const prepared=await this.#withNativeRpc(false,scope=>this.#prepareFork(operation,(method,params)=>scope.rpc.request(method,params)),"fork");await this.#publishFork(operation,prepared);}
      catch{operation.state="unknown";operation.error="原分叉仍待核对，没有重新创建。";await this.#save();}
    }else if(operation.state==="prepared"){operation.state=operation.phase==="prepared"?"rejected":"unknown";operation.error=operation.phase==="prepared"?"原分叉尚未派发。":"原分叉结果待核对，没有重新创建。";await this.#save();}
    this.#emit();return this.#forkReceipt(operation);
    }finally{this.#commanding=false;}
  }
  #mcpReceipt(operation:CodexCommandOperation){
    return {operation_key:operation.operation_key,state:operation.state,completion:operation.completion,error:operation.error,...(operation.mcp?{server:{name:operation.mcp.change.name,environment_id:operation.mcp.change.environment_id},action:operation.mcp.change.action,expires_at:operation.mcp.expires_at}:{})};
  }
  #pendingMcp(){return this.#conversation.operations.find(row=>row.command==="mcp"&&(["prepared","written","unknown"].includes(row.state)||row.state==="accepted"&&row.completion==="pending"));}
  async mcp(input:{generation?:number}={}):Promise<AgentMcpResult>{
    await this.load();this.#background.assertInteractive();
    await this.load();if(input.generation!==undefined&&input.generation!==this.#ownerGeneration)throw Error("原MCP会话代次已变化。");
    try{return await this.#withNativeRpc(false,async scope=>{
      const inventory=await readCodexMcp((method,params)=>scope.rpc.request(method,params),{cwd:this.#options.cwd,...scope,owned:new Set(Object.keys(this.#botToolConfig).map(key=>key.split(".")[1]))});scope.check();
      const pending=this.#pendingMcp();if(pending?.state==="accepted")await this.#observeMcp(pending,inventory);
      return {session_id:this.#snapshot.session_id!,generation:this.#ownerGeneration,thread_id:this.#snapshot.thread_id,status:"ok",servers:inventory.servers,...(pending?{operation:this.#mcpReceipt(pending)}:{})};
    });}catch(error){if(error instanceof CodexRpcError&&error.code===-32601)return {session_id:this.#snapshot.session_id!,generation:this.#ownerGeneration,status:"unsupported",servers:[]};throw Error(error instanceof CodexRpcError?mcpFailure():(error as Error).message);}
  }
  async mcpAction(input:AgentMcpInput){
    await this.load();this.#background.assertInteractive();
    await this.load();let prior:CodexCommandOperation|undefined;
    try{prior=this.#conversation.validateMcp(input);}catch(error){throw Object.assign(error as Error,{notSent:true});}
    if(prior)return this.#mcpReceipt(prior);
    if(this.#transition||this.#starting||this.#sending||this.#commanding||this.#toolsUpdating)throw Object.assign(Error("会话正在交接或发送，MCP操作未执行。"),{notSent:true});
    this.#commanding=true;const transition=this.#runMcpAction(input);this.#transition=transition;
    try{await transition;}finally{this.#commanding=false;if(this.#transition===transition){this.#transition=undefined;this.#emit();}}
    return this.#mcpReceipt(this.#conversation.find(input.operation_key)!);
  }
  async #runMcpAction(input:AgentMcpInput){
    let operation:CodexCommandOperation|undefined;
    try{
      if(input.generation!==this.#ownerGeneration||this.#snapshot.surface!=="gui"||!["ready","idle","stopped"].includes(this.#conversation.state(this.#snapshot))||this.#snapshot.requests?.length||this.#conversation.unresolved()||this.#conversation.compact()||this.#snapshot.thread_goal?.status==="active")throw Error("请在原聊天轮次结束后管理MCP服务器，持续目标请先暂停。");
      if(this.#pendingMcp())throw Error("原MCP操作或登录尚未结束，请核对原操作。");
      if(!this.#retained)throw Error("请先创建会话，未修改默认占位的MCP设置。");
      if(!this.#held){await this.#lease.acquire();this.#held=true;}
      await this.#withNativeRpc(true,async scope=>{
        const inventory=await readCodexMcp((method,params)=>scope.rpc.request(method,params),{cwd:this.#options.cwd,...scope,owned:new Set(Object.keys(this.#botToolConfig).map(key=>key.split(".")[1]))});scope.check();
        const server=inventory.servers.find(row=>mcpIdentityKey(row)===mcpIdentityKey(input));
        if(!server)throw Error("原MCP注册已不存在，请重新读取。");
        if(input.action==="toggle"&&(!server.can_toggle||server.config_version!==input.expected_config_version))throw Error("MCP配置归属或版本已变化，原设置保持。");
        if(input.action==="sign_in"&&(!scope.thread||!server.can_sign_in||server.status!=="needs-auth"))throw Error("此MCP注册当前不能登录，请重新读取。");
        if(input.action==="reconnect"&&(!scope.thread||!server.can_reconnect))throw Error("此MCP注册当前不能重连，请重新读取。");
        if(input.generation!==this.#ownerGeneration)throw Error("原MCP输入代次已变化。");
        operation=this.#conversation.prepareMcp(input,this.#snapshot);
        if(input.action==="toggle"){const own=inventory.owners.get(input.name)!;operation.mcp!.owner={file:own.file,version:own.version};}
        if(input.action==="sign_in")operation.mcp!.expires_at=Date.now()+300000;
        await this.#save();scope.check();operation.mcp!.phase="dispatching";await this.#save();scope.check();
        const written=()=>{if(operation!.state==="prepared"){operation!.state="written";this.#saveBackground();}};
        const result=input.action==="toggle"?await scope.rpc.request("config/batchWrite",{edits:[{keyPath:`mcp_servers.${input.name}.enabled`,value:input.enabled,mergeStrategy:"upsert"}],expectedVersion:input.expected_config_version,filePath:operation.mcp!.owner!.file,reloadUserConfig:true},written):input.action==="reconnect"?await scope.rpc.request("config/mcpServer/reload",undefined,written):await scope.rpc.request("mcpServer/oauth/login",{name:input.name,environmentId:input.environment_id,threadId:scope.thread,timeoutSecs:300},written);
        operation.state="accepted";operation.mcp!.phase="finished";
        if(input.action==="sign_in"){
          if(typeof result?.loginId==="string"&&result.loginId.length<=256)operation.mcp!.login_id=result.loginId;
          const url=mcpWebUrl(result?.authorizationUrl);if(url)this.#mcpLogins.set(operation.operation_key,{url,expires:operation.mcp!.expires_at!});
          else{operation.completion="failed";operation.error="MCP未返回可用的网页登录入口。";}
        }else operation.completion=input.action==="reconnect"?"completed":"pending";
        await this.#save();scope.check();
        if(input.action==="reconnect"){
          // 原生重载会撤销旧连接；定向发现才初始化用户明确选择的注册，不启动模型轮次。
          await scope.rpc.request("mcpServerStatus/list",{threadId:scope.thread,serverName:input.name,environmentId:input.environment_id,detail:"toolsAndAuthOnly"});scope.check();
        }
        const after=await readCodexMcp((method,params)=>scope.rpc.request(method,params),{cwd:this.#options.cwd,...scope,owned:new Set(Object.keys(this.#botToolConfig).map(key=>key.split(".")[1]))});scope.check();await this.#observeMcp(operation,after);
      });
      this.#emit();return this.snapshot();
    }catch(error){
      const message=error instanceof CodexRpcError?mcpFailure(input.action):(error as Error).message;
      if(!operation)throw Object.assign(Error(message),{notSent:true});
      if(operation.state!=="accepted"){
        const rejected=error instanceof CodexRpcError&&error.delivery!=="unknown"||operation.mcp!.phase==="prepared";
        operation.state=rejected?"rejected":"unknown";operation.completion=rejected?"failed":"pending";operation.error=message;await this.#save();
        throw Object.assign(Error(message),rejected?{notSent:true}:{unknown:true});
      }
      // 受理后的状态读取失败不撤销已收到的原生回执，不重复派发。
      operation.error=message;await this.#save();this.#emit();return this.snapshot();
    }
  }
  async #observeMcp(operation:CodexCommandOperation,inventory:CodexMcpInventory){
    const mcp=operation.mcp!;if(operation.completion!=="pending")return;
    let completed=false,failed=false;
    if(mcp.phase==="prepared"){operation.state="rejected";operation.completion="failed";operation.error="原MCP操作尚未派发。";await this.#save();return;}
    if(mcp.change.action==="toggle"){
      const own=inventory.owners.get(mcp.change.name);
      completed=!!own&&own.file===mcp.owner?.file&&own.enabled===mcp.change.enabled&&own.version!==mcp.owner.version;
      // 幂等配置写入可保持同一版本；仅原生受理已经确认时接受这一核对。
      completed ||= operation.state==="accepted"&&!!own&&own.file===mcp.owner?.file&&own.enabled===mcp.change.enabled;
    }else if(mcp.change.action==="sign_in"){
      completed=inventory.authenticated.has(mcpIdentityKey(mcp.change));failed=!completed&&!!mcp.expires_at&&Date.now()>=mcp.expires_at;
    }
    if(completed||failed){operation.state="accepted";operation.completion=completed?"completed":"failed";mcp.phase="finished";operation.error=failed?"原MCP登录已到期，请核对后重新登录。":undefined;this.#mcpLogins.delete(operation.operation_key);await this.#save();}
  }
  async mcpLogin(key:string):Promise<AgentMcpLogin>{
    await this.load();this.#background.assertInteractive();const operation=this.#conversation.find(key),pending=this.#mcpLogins.get(key);
    if(!operation||operation.command!=="mcp"||operation.mcp?.change.action!=="sign_in"||operation.thread_id!==this.#snapshot.thread_id||operation.generation!==this.#ownerGeneration||this.#snapshot.surface!=="gui"||!this.#rpc?.connected||operation.state!=="accepted"||operation.completion!=="pending"||!pending||pending.expires<=Date.now())return {status:"unavailable"};
    const generation=this.#ownerGeneration,thread=this.#snapshot.thread_id;await this.#checkIdentity();
    if(generation!==this.#ownerGeneration||thread!==this.#snapshot.thread_id||this.#snapshot.surface!=="gui"||this.#mcpLogins.get(key)!==pending)throw Error("原MCP登录会话已变化。");
    return {status:"pending",url:pending.url,expires_at:pending.expires};
  }
  async #recoverMcp(operation:CodexCommandOperation){
    if(operation.thread_id!==this.#snapshot.thread_id)throw Error("原MCP操作属于其他线程，未使用当前状态核对。");
    try{await this.#withNativeRpc(false,async scope=>{const inventory=await readCodexMcp((method,params)=>scope.rpc.request(method,params),{cwd:this.#options.cwd,...scope,owned:new Set(Object.keys(this.#botToolConfig).map(key=>key.split(".")[1]))});scope.check();await this.#observeMcp(operation,inventory);});}catch(error){throw Error(error instanceof CodexRpcError?mcpFailure():(error as Error).message);}
    this.#emit();
  }
  async command(input:CodexCommandInput):Promise<SessionSnapshot>{
    await this.load();this.#background.assertInteractive();
    let prior:CodexCommandOperation|undefined;
    try{await this.load();prior=this.#conversation.validate(input);}catch(error){throw Object.assign(error as Error,{notSent:true});}
    if(prior){if(prior.state==="rejected")throw Object.assign(Error(prior.error??"原命令已拒绝。"),{notSent:true});return this.snapshot();}
    if(this.#transition||this.#sending)throw Object.assign(Error("会话正在发送或交接输入权，原命令未执行。"),{notSent:true});
    this.#commanding=true;const operation=this.#runCommand(input);this.#transition=operation;
    try{await operation;}finally{this.#commanding=false;if(this.#transition===operation){this.#transition=undefined;this.#emit();}}
    return this.snapshot();
  }
  async #runCommand(input:CodexCommandInput){
    if(input.command_name==="goal")return this.#runGoalCommand(input);
    let operation:CodexCommandOperation|undefined;
    try{
      if(input.generation!==this.#ownerGeneration||this.#snapshot.surface!=="gui"||this.#conversation.state(this.#snapshot)!=="ready"||this.#snapshot.requests?.length||this.#conversation.unresolved()||this.#conversation.compact()||this.#snapshot.thread_goal?.status==="active")throw Error("原会话代次已变化或当前操作尚未结束，命令未执行。持续目标请先暂停。");
      if(this.#snapshot.context_refs?.length)throw Error("请先移除附加的上下文，再执行会话命令。");
      if(input.draft_version!==undefined&&input.draft_version!==(this.#snapshot.draft_version??0))throw Error("原命令草稿已变化，未执行旧输入。");
      let turns:any[]=[];
      if(this.#rpc?.connected){
        const thread=(await this.#rpc.request("thread/read",{threadId:this.#snapshot.thread_id,includeTurns:true})).thread;
        await this.#reconcile(thread);turns=thread.turns??[];
        if(input.generation!==this.#ownerGeneration||this.#snapshot.state!=="ready"||this.#snapshot.requests?.length)throw Error("原线程仍有运行中的操作，命令未执行。");
      }else if(input.command_name==="compact")throw Error("请先连接当前Codex线程，再执行压缩。");
      if(!this.#held){await this.#lease.acquire();this.#held=true;}
      operation=this.#conversation.prepare(input,this.#snapshot,turns);await this.#save();
      if(operation.command==="clear")return await this.#clearContext(operation);
      this.#set({state:"running",error:undefined,turn_error:undefined});
      try{
        await this.#rpc!.request("thread/compact/start",{threadId:operation.thread_id},()=>{if(operation!.state==="prepared"){operation!.state="written";this.#saveBackground();}});
        operation.state="accepted";this.#consumeCommandDraft(operation);await this.#save();this.#emit();return this.snapshot();
      }catch(error){
        if(operation.state==="accepted"){await this.#save();return this.snapshot();}
        operation.state=error instanceof CodexRpcError&&error.delivery!=="unknown"?"rejected":"unknown";
        operation.error=(error as Error).message;
        if(operation.state==="rejected")operation.completion="failed";
        this.#set({state:operation.state==="rejected"?"ready":"uncertain",error:operation.error});await this.#save();
        if(operation.state==="rejected")Object.assign(error as Error,{notSent:true});throw error;
      }
    }catch(error){if(!operation)Object.assign(error as Error,{notSent:true});throw error;}
  }
  async #readNativeGoal(current?:()=>boolean){
    const thread=this.#snapshot.thread_id;if(!thread||!this.#rpc?.connected)return;
    const value=await this.#goalProtocol.read(this.#rpc,thread);
    if(current&&!current())return;
    if(thread!==this.#snapshot.thread_id)throw Error("原目标线程已变化。");
    this.#snapshot.capabilities={...this.#snapshot.capabilities!,goal:value.supported};
    if(value.supported)this.#snapshot.thread_goal=value.goal;
  }
  async #pauseNativeGoal(){
    await this.#checkIdentity();await this.#readNativeGoal();
    if(this.#snapshot.capabilities?.goal!==true)throw Error("原目标能力尚未核验，未恢复执行。");
    const thread=this.#snapshot.thread_id!;
    if(this.#snapshot.thread_goal?.status==="active"){
      this.#snapshot.goal_stop_pending=true;await this.#save();
      await this.#rpc!.request("thread/goal/set",{threadId:thread,origin:"user",status:"paused"});
      await this.#checkIdentity();await this.#readNativeGoal();
      if(this.#snapshot.thread_goal?.status==="active")throw Error("原目标仍在执行，暂停尚未核验。");
    }
  }
  async #verifyNativeGoalStop(){
    await this.#pauseNativeGoal();
    const thread=(await this.#rpc!.request("thread/read",{threadId:this.#snapshot.thread_id,includeTurns:true})).thread;
    await this.#reconcile(thread);
    if(this.#snapshot.state==="running"){this.#snapshot.goal_stop_pending=true;this.#set({state:"stopping"});}
    await this.#save();
  }
  #goalMatches(operation:CodexCommandOperation){
    const goal=this.#snapshot.thread_goal,change=operation.goal_change!;
    return change.kind==="clear"?goal===null:!!goal&&(change.kind==="set"?goal.objective===change.objective:goal.status===change.status||change.status==="active"&&["complete","blocked","usageLimited","budgetLimited"].includes(goal.status)&&goal.createdAt===operation.goal_before?.createdAt);
  }
  async #runGoalCommand(input:CodexCommandInput){
    let operation:CodexCommandOperation|undefined,wroteGoal=false;
    const change=codexGoalCommand(input.command_arguments),starts=codexGoalStartsWork(change),identityRevision=this.#identityRevision;
    const check=()=>{
      if(input.generation!==this.#ownerGeneration||identityRevision!==this.#identityRevision||this.#snapshot.surface!=="gui"||!this.#rpc?.connected||!["ready",...(!starts?["running","stopping"]:[])].includes(this.#snapshot.state)||starts&&this.#snapshot.requests?.length)throw Error("原目标输入已过期或当前轮次尚未结束，目标未激活。");
    };
    try{
      check();if(this.#snapshot.context_refs?.length||this.#snapshot.gui_skill_refs?.length||this.#snapshot.gui_attachments?.length)throw Error("请先移除附加内容，再设置或管理原生目标。");
      if(input.draft_version!==undefined&&input.draft_version!==(this.#snapshot.draft_version??0))throw Error("原目标草稿已变化。");
      if(this.#conversation.unresolved()||this.#conversation.compact())throw Error("原命令仍待核对，未派发目标。");
      await this.#checkIdentity();await this.#readNativeGoal();check();
      if(!this.#snapshot.capabilities?.goal)throw Error("当前Codex没有提供原生目标能力。");
      if(change.kind!=="set"&&!this.#snapshot.thread_goal)throw Error("当前线程没有持续目标。");
      if(change.kind==="status"&&codexGoalStatusChange(this.#snapshot.thread_goal!.status)!==change.status)throw Error("当前目标状态不支持这项操作。");
      const thread=(await this.#rpc!.request("thread/read",{threadId:this.#snapshot.thread_id,includeTurns:true})).thread;
      await this.#reconcile(thread);check();
      operation=this.#conversation.prepare(input,this.#snapshot,thread.turns??[]);await this.#save();
      if(starts){
        operation.goal_phase="settings";await this.#save();
        await this.#goalProtocol.installSettings(this.#rpc!,operation.thread_id!,{...(this.#snapshot.model?{model:this.#snapshot.model}:{}),...(this.#snapshot.reasoning_effort?{effort:this.#snapshot.reasoning_effort}:{}),...(this.#snapshot.service_tier!==undefined?{serviceTier:this.#snapshot.service_tier}:{})},check,this.#options.timeout??30000,()=>this.#saveBackground());
      }
      if(change.kind==="clear"||change.kind==="set"&&operation.goal_before){
        await this.#checkIdentity();check();operation.goal_phase="clearing";await this.#save();check();
        await this.#rpc!.request("thread/goal/clear",{threadId:operation.thread_id,origin:"user"},()=>{wroteGoal=true;operation!.state="written";this.#saveBackground();});
        await this.#readNativeGoal();if(this.#snapshot.thread_goal!==null)throw Error("原目标清除尚未核验。");
        operation.goal_phase="cleared";await this.#save();
      }
      if(change.kind!=="clear"){
        await this.#checkIdentity();check();operation.goal_phase="setting";await this.#save();check();
        await this.#rpc!.request("thread/goal/set",{threadId:operation.thread_id,origin:"user",...(change.kind==="set"?{objective:change.objective,status:"active"}:{status:change.status})},()=>{wroteGoal=true;operation!.state="written";this.#saveBackground();});
        await this.#checkIdentity();await this.#readNativeGoal();
      }
      if(!this.#goalMatches(operation))throw Error("原目标变更尚未核验，请查询原命令。");
      operation.state="accepted";operation.completion="completed";operation.goal_phase="finished";
      this.#consumeGoalDraft(operation);this.#snapshot.error=undefined;await this.#save();this.#emit();return this.snapshot();
    }catch(error){
      if(!operation)throw Object.assign(error as Error,{notSent:true});
      const uncertain=wroteGoal&&!(error instanceof CodexRpcError&&error.delivery!=="unknown");
      operation.state=uncertain?"unknown":"rejected";operation.completion=uncertain?"pending":"failed";
      operation.error=(operation.goal_phase==="cleared"?"原目标已清除，新目标未激活。":"")+(error as Error).message;
      this.#set({...(uncertain?{state:"uncertain" as const}:{}),error:operation.error});await this.#save();
      if(!uncertain)Object.assign(error as Error,{notSent:true});throw error;
    }
  }
  #consumeGoalDraft(operation:CodexCommandOperation){
    const draft=this.#snapshot.gui_draft??"",match=/^\/goal(?:\s+([\s\S]*))?$/.exec(draft);
    if(operation.draft_version!==(this.#snapshot.draft_version??0))return;
    try{if(match?!isDeepStrictEqual(codexGoalCommand(match[1]??""),operation.goal_change):operation.goal_change?.kind!=="set"||draft.trim()!==operation.goal_change.objective)return;}catch{return;}
    this.#snapshot.gui_draft="";this.#snapshot.gui_skill_refs=[];this.#snapshot.gui_attachments=[];if(this.#snapshot.surface==="gui")this.#snapshot.draft="";
  }
  async #recoverGoalCommand(operation:CodexCommandOperation){
    const thread=operation.thread_id;if(thread!==this.#snapshot.thread_id)throw Error("原目标不属于当前线程。");
    const generation=this.#ownerGeneration;
    const read=async(rpc:CodexRpc)=>{
      const value=await this.#goalProtocol.read(rpc,thread!);if(!value.supported)throw Error("原目标读取能力尚未核验。");
      if(generation!==this.#ownerGeneration||thread!==this.#snapshot.thread_id)throw Error("原目标输入权已变化。");
      this.#snapshot.thread_goal=value.goal;
      if(["prepared","settings"].includes(operation.goal_phase!)||operation.goal_phase==="cleared"||operation.goal_phase==="clearing"&&value.goal===null&&operation.goal_change?.kind!=="clear"){
        operation.state="rejected";operation.completion="failed";operation.error=value.goal===null&&operation.goal_before?"原目标已清除，新目标没有派发。":"原目标尚未派发，请明确重新设置。";
      }else if(this.#goalMatches(operation)){
        operation.state="accepted";operation.completion="completed";operation.goal_phase="finished";operation.error=undefined;this.#consumeGoalDraft(operation);
      }
      if(operation.state!=="unknown"&&operation.state!=="written"){
        if(this.#rpc?.connected){const current=(await rpc.request("thread/read",{threadId:thread,includeTurns:true})).thread;await this.#reconcile(current);}
        else{this.#snapshot.state="disconnected";if(value.goal?.status==="active")this.#snapshot.goal_stop_pending=true;}
      }
      await this.#save();this.#emit();
    };
    if(this.#rpc?.connected){await this.#checkIdentity();await read(this.#rpc);return;}
    // 只读原持久线程；不resume，不在未知目标上自动重发或启动工作。
    const command=await this.#resolveCommand();
    const rpc=this.#createRpc({binary:command.binary,args:["app-server"],cwd:this.#options.cwd,env:command.env,transport:"stdio",timeout:this.#options.timeout,message:()=>{},disconnected:()=>{}});
    try{await rpc.open();const initialized=await rpc.request("initialize",{clientInfo:{name:"hetu-goal-recovery",version:desktopPackage.version},capabilities:{experimentalApi:true}});rpc.write({method:"initialized",params:{}});await verifyCodexIdentity((method,params)=>rpc.request(method,params),initialized.codexHome??command.env.CODEX_HOME??path.join(os.homedir(),".codex"),this.#identity);await read(rpc);}
    finally{await rpc.close();}
  }
  async #clearContext(operation:CodexCommandOperation){
    if(operation.thread_id!==this.#snapshot.thread_id)throw Error("原上下文已变化，未提交其他线程的清除操作。");
    await this.#stopRuntime(false);
    if(operation.thread_id!==this.#snapshot.thread_id||this.#rpc?.running||this.#terminal.connected)throw Error("原执行端退出尚未核验，未提交上下文边界。");
    const before=structuredClone(this.#snapshot),previousThreads=this.#threads;
    this.#conversation.archives.push({operation_key:operation.operation_key,thread_id:operation.thread_id,at:operation.at,projection:this.#projection(),threads:structuredClone(Object.fromEntries(this.#threads))});
    this.#threads=new Map();
    this.#consumeCommandDraft(operation);
    this.#snapshot={...this.#snapshot,native_origin:undefined,thread_id:undefined,turn_id:undefined,thread_goal:undefined,goal_stop_pending:undefined,capabilities:{...this.#snapshot.capabilities!,goal:false},tools:[],messages:[{id:"clear-"+operation.operation_key,role:"system",text:"已清除上下文",at:operation.at,sequence:++this.#sequence,presentation:"context_clear"}],requests:[],pending_request:undefined,error:undefined,turn_error:undefined,conversation_cleared:true,state:"ready"};
    operation.state="accepted";operation.completion="completed";
    try{await this.#save();}catch(error){this.#snapshot=before;this.#threads=previousThreads;this.#conversation.archives.pop();operation.state="unknown";operation.completion="pending";this.#set({state:"uncertain",error:"上下文边界保存待核对，请查询原命令。"});throw error;}
    this.#emit();return this.snapshot();
  }
  async commandOperation(key:string){
    await this.load();if(typeof key!=="string"||!key||key.length>160)throw Error("原命令投递身份无效。");
    const operation=this.#conversation.find(key);
    if(operation?.command==="mcp"&&operation.completion==="pending"&&!this.#transition)await this.#recoverMcp(operation);
    if(operation?.command==="goal"&&["prepared","written","unknown"].includes(operation.state)&&!this.#transition)await this.#recoverGoalCommand(operation);
    if(operation?.command==="compact"&&operation.completion==="pending"&&!this.#transition){
      await this.recover();
    }
    if(operation?.command==="clear"&&["prepared","unknown"].includes(operation.state)&&!this.#transition){
      if(this.#sending)throw Error("原会话仍在处理其他输入。");
      if(!this.#held){await this.#lease.acquire();this.#held=true;}
      this.#commanding=true;const pending=this.#clearContext(operation);this.#transition=pending;
      try{await pending;}finally{this.#commanding=false;if(this.#transition===pending){this.#transition=undefined;this.#emit();}}
    }
    return {state:operation?.state??"not_found",...(operation?{command:operation.command,completion:operation.completion,compacted:operation.compacted,error:operation.error,...(operation.command==="mcp"?{mcp_operation:this.#mcpReceipt(operation)}:{})}:{}),snapshot:this.snapshot()};
  }
  #consumeCommandDraft(operation:CodexCommandOperation){
    if(operation.draft_version!==(this.#snapshot.draft_version??0)||this.#snapshot.gui_draft?.trim()!=="/"+operation.command)return;
    this.#snapshot.gui_draft="";this.#snapshot.gui_skill_refs=[];this.#snapshot.gui_attachments=[];if(this.#snapshot.surface==="gui")this.#snapshot.draft="";
  }
  #compactStarted(turn:string){
    const operation=this.#conversation.compact();if(!operation||operation.thread_id!==this.#snapshot.thread_id||operation.before_turn_ids.includes(turn)||operation.turn_id&&operation.turn_id!==turn)return;
    operation.turn_id=turn;operation.state="accepted";this.#consumeCommandDraft(operation);
  }
  #compacted(turn:string){
    this.#compactStarted(turn);const operation=this.#conversation.compact();if(operation?.turn_id===turn)operation.compacted=true;
    const id="compaction-"+this.#snapshot.thread_id+":"+turn;
    if(!this.#snapshot.messages.some(row=>row.id===id))this.#snapshot.messages.push({id,role:"system",text:"上下文已压缩",at:now(),turn_id:turn,sequence:++this.#sequence,presentation:"compaction"});
  }
  #compactCompleted(turn:any){
    const operation=this.#conversation.compact();if(!operation||operation.thread_id!==this.#snapshot.thread_id||operation.before_turn_ids.includes(turn.id)||operation.turn_id&&operation.turn_id!==turn.id)return;
    if(!operation.turn_id&&!turn.items?.some((item:any)=>item.type==="contextCompaction"))return;
    operation.turn_id=turn.id;operation.state="accepted";operation.completion=turn.status==="completed"?"completed":"failed";if(turn.error)operation.error=codexTurnError(turn.error,turn.id,false).message;
    this.#consumeCommandDraft(operation);
  }
  async selectModel(model:string,effort?:string,serviceTier?:string|null){
    await this.load();this.#background.assertInteractive();
    await this.start();const generation=this.#ownerGeneration;
    if(this.#snapshot.surface!=="gui"||this.snapshot(false).state!=="ready"||this.#transition)throw Error("请在空闲聊天会话中选择模型。");
    const listing=await this.models();const choice=(listing.data??[]).find((item:any)=>item.model===model);
    if(!choice||effort&&!choice.supportedReasoningEfforts?.some((item:any)=>item.reasoningEffort===effort))throw Error("模型或推理选项已不可用。");
    if(serviceTier!==undefined&&serviceTier!==null&&(typeof serviceTier!=="string"||!choice.serviceTiers?.some((tier:any)=>tier.id===serviceTier)))throw Error("速度档位已不可用，原配置保持。");
    if(serviceTier!==undefined&&!choice.serviceTiers?.length)throw Error("当前模型未声明速度选项，原配置保持。");
    if(generation!==this.#ownerGeneration||this.#snapshot.state!=="ready")throw Error("会话已变化，未修改原配置。");
    const current=this.#snapshot.service_tier;
    this.#snapshot.service_tier=serviceTier!==undefined?serviceTier:model===this.#snapshot.model&&(current===null||choice.serviceTiers?.some((tier:any)=>tier.id===current))?current:choice.serviceTiers?.length?choice.defaultServiceTier??null:undefined;
    this.#snapshot.model=model;this.#snapshot.reasoning_effort=effort;await this.#save();this.#emit();return this.snapshot();
  }
  async stop() {
    if(this.#backgroundStopping)return this.#backgroundStopping;
    if (this.#starting) await this.#starting.catch(() => undefined);
    if(this.#transition)await this.#transition.catch(()=>undefined);
    if(this.#toolsUpdating)await this.#toolsUpdating.catch(()=>undefined);
    await this.#closeForkProbe();
    if(!this.#retained&&!this.#held&&!this.#rpc){
      this.#closed=true;++this.#generation;
      this.#ownerGeneration=Math.max(this.#ownerGeneration+1,Date.now());this.#requestGeneration=Math.max(this.#requestGeneration+1,Date.now());
      this.#set({state:"stopped"});return this.snapshot();
    }
    if(!this.#held&&!this.#rpc&&this.#snapshot.state==="stopped")return this.snapshot();
    return this.#stopRuntime();
  }
  async #stopRuntime(releaseSession=true){
    clearTimeout(this.#backgroundTimer);this.#backgroundTimer=undefined;
    let goalError:string|undefined;
    if(this.#snapshot.thread_goal?.status==="active"||this.#snapshot.goal_stop_pending){
      this.#snapshot.goal_stop_pending=true;await this.#save();
      if(this.#rpc?.connected){try{await this.#pauseNativeGoal();}catch(error){goalError="原目标暂停尚待核对："+(error as Error).message;}}
    }
    this.#closed = true;
    this.#crewApprovals.ended();
    this.#mcpLogins.clear();
    this.#workerRequests.clear();
    this.#initialized=false;
    if(this.#login){await this.#rpc?.request("account/login/cancel",{loginId:this.#login.id}).catch(()=>undefined);this.#login=undefined;}
    await this.#terminal.close();
    await this.#terminalBridge?.close(); this.#terminalBridge = undefined;
    await this.#rpc?.close(); this.#rpc = undefined;
    ++this.#generation;if(Number.isSafeInteger(this.#ownerGeneration+1)&&Number.isSafeInteger(this.#requestGeneration+1))await this.#advanceGeneration();
    this.#interruptDeliveries(this.#snapshot.messages);
    this.#unknownTools();
    if(this.#snapshot.goal_stop_pending&&!goalError&&this.#snapshot.thread_goal?.status!=="active")this.#snapshot.goal_stop_pending=false;
    this.#set({ state: "stopped", pending_request: undefined, requests: [], turn_id: undefined,...(goalError?{error:goalError}:{}) });
    await this.#save();
    if (this.#held&&releaseSession) { await this.#lease.release(); this.#held = false; }
    await this.#threadLease?.release(); this.#threadLease = undefined;
    for (const lease of this.#pendingThreadLeases) await lease.release(); this.#pendingThreadLeases = [];
    return this.snapshot();
  }
  #set(patch: Partial<SessionSnapshot>) { this.#snapshot = { ...this.#snapshot, ...patch, updated_at: now() };if(patch.state&&!["running","stopping"].includes(patch.state))this.#snapshot.service_notice=undefined;this.#emit(); }
  #emit() { const state={generation:this.#ownerGeneration,surface:this.#snapshot.surface,terminal:this.#terminalConnected};const replay=state.surface==="tui"&&(!this.#lastEmission||state.generation!==this.#lastEmission.generation||state.surface!==this.#lastEmission.surface||state.terminal!==this.#lastEmission.terminal);this.#lastEmission=state;this.#options.emit({ type: "snapshot", snapshot: this.snapshot(replay) }); }
  #notifyCrewMessages() {
    const { session_id, work_ref, thread_id } = this.#snapshot;
    if (session_id && work_ref && thread_id)
      this.#options.emit({ type: "crew_messages_changed", session_id, work_ref, thread_id });
  }
  #saveBackground() { void this.#save().catch(error => this.#set({ state: "uncertain", error: "本机会话保存失败：" + error.message })); }
  async #checkIdentity(){
    if(this.#identityCheck)return this.#identityCheck;
    const rpc=this.#rpc;if(!rpc?.connected||!this.#initialized)throw new Error("Codex连接尚未就绪，请重新连接原会话。");
    const operation=(async()=>{
      try{
        for(let attempt=0;attempt<4;attempt++){
          const revision=this.#identityRevision;
          let result;
          try{result=await verifyCodexIdentity((method,params)=>rpc.request(method,params),this.#codexHome??this.#command?.env.CODEX_HOME??path.join(os.homedir(),".codex"),this.#identity);}
          catch(error){if(revision!==this.#identityRevision)continue;throw error;}
          if(this.#closed||this.#rpc!==rpc||!this.#initialized)throw new Error("Codex连接已变化，未更新原身份记录。");
          if(revision!==this.#identityRevision)continue;
          const first=!this.#identity;this.#identity=result.binding;if(!isDeepStrictEqual(this.#snapshot.authentication,result.authentication))this.#set({authentication:result.authentication});if(first)await this.#save();
          if(revision===this.#identityRevision)return result;
        }
        throw new CodexIdentityError({state:"unavailable"},"Codex登录或渠道正在变化，请稍后重新连接。原线程和草稿已保留。");
      }catch(error){
        if(error instanceof CodexIdentityError&&!this.#closed&&this.#rpc===rpc){
          const invalidate=this.#snapshot.authentication?.state==="ready";
          const persisted=invalidate?this.#advanceGeneration():undefined;
          this.#set({state:"failed",authentication:error.authentication,error:error.message});
          await persisted;
        }
        throw error;
      }
    })();this.#identityCheck=operation;
    try{return await operation;}finally{if(this.#identityCheck===operation)this.#identityCheck=undefined;}
  }
  async login(){
    await this.load();this.#background.assertInteractive();
    if(this.#loggingIn)return this.#loggingIn;
    const operation=this.#startLogin();this.#loggingIn=operation;
    try{return await operation;}finally{if(this.#loggingIn===operation)this.#loggingIn=undefined;}
  }
  async #startLogin(){
    if(this.#login)return {url:this.#login.url};
    if(!this.#rpc?.connected)try{await this.start();}catch(error){if(!(error instanceof CodexIdentityError)||error.authentication.state!=="required")throw error;}
    if(this.#snapshot.authentication?.state!=="required")throw new Error("当前 Codex 无需登录，请核对原账号或渠道配置。");
    const rpc=this.#rpc!;
    let result;
    try{result=await rpc.request("account/login/start",{type:"chatgpt"});}
    catch(error){
      const unknown=error instanceof CodexRpcError&&error.delivery==="unknown";
      const message=unknown?"Codex登录请求结果待核对。请在原生客户端检查登录状态后重新连接，原会话和草稿已保留。":"无法启动 Codex 登录，请重试或在原生客户端完成登录后重新连接。";
      if(!this.#closed&&this.#rpc===rpc)this.#set({authentication:{state:unknown?"unavailable":"required"},error:message});
      throw new Error(message);
    }
    if(this.#closed||this.#rpc!==rpc)throw new Error("会话已关闭，未打开登录入口。");
    if(result?.type!=="chatgpt"||typeof result.loginId!=="string"||typeof result.authUrl!=="string")throw new Error("Codex未返回可用的登录入口，请在原生客户端完成登录后重新连接。");
    let url:URL;
    try{url=new URL(result.authUrl);}catch{throw new Error("Codex登录地址无效，未打开浏览器。");}
    if(url.protocol!=="https:"||url.username||url.password)throw new Error("Codex登录地址无效，未打开浏览器。");
    this.#login={id:result.loginId,url:url.href};this.#set({authentication:{state:"signing_in"},error:"请在浏览器完成 Codex 登录。原会话和草稿已保留。"});return {url:url.href};
  }
  async #advanceGeneration(){
    if(!Number.isSafeInteger(this.#ownerGeneration+1)||!Number.isSafeInteger(this.#requestGeneration+1))throw Error("会话输入代次已达上限，已保留原记录。");
    this.#crewMcpCaller.clear();
    this.#ownerGeneration=Math.max(this.#ownerGeneration+1,Date.now());this.#requestGeneration=Math.max(this.#requestGeneration+1,Date.now());await this.#save();
  }
  async #save() {
    this.#retained=true;
    const record: CodexRecord = { schema_version: 1, client:"codex",...(this.#snapshot.bot_context?{bot_context:structuredClone(this.#snapshot.bot_context)}:{}),...(this.#snapshot.background_failure?{background_failure:this.#snapshot.background_failure}:{}),engine_identity:this.#identity,input_generation:this.#ownerGeneration,request_generation:this.#requestGeneration, cwd: this.#options.cwd, session_id: this.#snapshot.session_id, title: this.#snapshot.title, original_title:this.#snapshot.original_title, work_ref: this.#snapshot.work_ref, surface: this.#snapshot.surface, thread_id: this.#snapshot.thread_id, messages: structuredClone(this.#snapshot.messages), tools: structuredClone(this.#snapshot.tools), draft: this.#snapshot.draft, gui_draft:this.#snapshot.gui_draft,tui_draft:this.#snapshot.tui_draft,gui_skill_refs:this.#snapshot.gui_skill_refs,gui_attachments:this.#snapshot.gui_attachments,draft_version:this.#snapshot.draft_version, context_refs: this.#snapshot.context_refs, model: this.#snapshot.model, model_provider:this.#snapshot.model_provider, reasoning_effort: this.#snapshot.reasoning_effort, service_tier:this.#snapshot.service_tier, threads: structuredClone(Object.fromEntries(this.#threads)),...(this.#snapshot.conversation_cleared?{conversation_cleared:true}:{}),...(this.#conversation.operations.length?{command_operations:structuredClone(this.#conversation.operations)}:{}),...(this.#conversation.archives.length?{context_archives:structuredClone(this.#conversation.archives)}:{}),updated_at: now(),...(this.#forks.length?{fork_operations:structuredClone(this.#forks)}:{}),...(this.#snapshot.forked_from?{forked_from:structuredClone(this.#snapshot.forked_from)}:{}),...(this.#snapshot.native_origin?{native_origin:structuredClone(this.#snapshot.native_origin)}:{}) };
    const pendingDrafts=this.#pendingChatDrafts();
    if(this.#snapshot.queued_drafts) this.#snapshot.queued_drafts=pendingDrafts;
    if(pendingDrafts.length)record.queued_drafts=structuredClone(pendingDrafts);
    if(this.#snapshot.thread_goal!==undefined)record.thread_goal=structuredClone(this.#snapshot.thread_goal);
    if(this.#snapshot.background_deadline_ms!==undefined)record.background_deadline_ms=this.#snapshot.background_deadline_ms;
    if(this.#snapshot.goal_stop_pending!==undefined)record.goal_stop_pending=this.#snapshot.goal_stop_pending;
    if(this.#crewApprovals.receipts.length)record.crew_approval_receipts=structuredClone(this.#crewApprovals.receipts);
    if(this.#snapshot.crew_resource_receipt)record.crew_resource_receipt=structuredClone(this.#snapshot.crew_resource_receipt);
    const save=()=>this.#attachmentStore().publishSession(this.#record,record);
    this.#persisting = this.#persisting.then(save,save);
    await this.#persisting;
  }
  async #reconcile(thread: any,current?:()=>boolean) {
    // 线程读取可能晚于账号变化，不能用旧回包解除认证失败。
    await this.#checkIdentity();
    if(current&&!current())return;
    if (!thread || thread.id !== this.#snapshot.thread_id) throw new Error("原线程读取不一致。");
    await this.#readNativeGoal(current);
    if(current&&!current())return;
    this.#sequence=Math.max(this.#sequence,...this.#snapshot.messages.map(item=>item.sequence??0),...(this.#snapshot.tools??[]).map(item=>Math.max(item.sequence??0,item.worker_sequence??0)));
    const turns = Array.isArray(thread.turns) ? thread.turns : [];
    const active = turns.findLast((turn: any) => turn.status === "inProgress"),runtimeStatus=thread.status?.type;
    for (const turn of turns) {
      for (const item of turn.items ?? []) this.#item(item, turn.id, item.status!=="inProgress"&&(item.status!==undefined||turn.status!=="inProgress"),true);
      if(turn.status!=="inProgress"){this.#unknownTools(turn.id);this.#compactCompleted(turn);}
    }
    if (active && this.#crewRest?.turn_id === active.id) return;
    if(runtimeStatus==="active"&&!active)this.#set({state:"uncertain",error:"引擎仍有运行中的轮次，原历史尚未就绪。请核对原线程后继续，未发送新请求。"});
    else if(active&&runtimeStatus==="idle")this.#set({state:"uncertain",error:"原轮次尚未确认结束，已保留请求与草稿，请核对原线程。"});
    else if (active) this.#set({ state: "running", turn_id: active.id });
    else if (!this.#snapshot.messages.some(message => message.delivery === "unknown")) {
      const last = turns.at(-1);
      const terminalError = this.#backgroundTerminalError(last?.status, last?.id, last?.error);
      this.#set({ state: "ready", turn_id: undefined, error: undefined,
        turn_error: terminalError ?? (last?.error ? codexTurnError(last.error, last.id, false) : undefined) });
    }
    else this.#set({ state: "uncertain", error: "仍有投递结果无法与原轮次对应，请核对线程历史，不要重复发送。" });
    if(this.#snapshot.state==="ready"&&this.#snapshot.thread_goal?.status!=="active")this.#snapshot.goal_stop_pending=false;
    if(this.#background.active&&this.#snapshot.state==="ready"&&turns.length&&!active)this.#clearBackgroundDeadline();
  }
  #backgroundTerminalError(status: unknown, turnId?: string, error?: unknown, previous?: SessionSnapshot["turn_error"]): SessionSnapshot["turn_error"] {
    if (!this.#background.active || !turnId) return;
    if (status === "failed") {
      const detail = error || previous?.turn_id !== turnId ? codexTurnError(error, turnId, false) : previous;
      return { ...detail, retrying: false, native_failed: true };
    }
    if (status === "interrupted" || status === "cancelled") return { turn_id: turnId, retrying: false, code: "interrupted", message: "原后台轮次已中断。" };
  }
  #clearBackgroundDeadline(){clearTimeout(this.#backgroundTimer);this.#backgroundTimer=undefined;this.#snapshot.background_deadline_ms=undefined;}
  #armBackgroundDeadline(){
    clearTimeout(this.#backgroundTimer);this.#backgroundTimer=undefined;
    const deadline=this.#snapshot.background_deadline_ms;if(!this.#background.active||deadline===undefined||this.#snapshot.background_failure)return;
    this.#backgroundTimer=setTimeout(()=>this.#failBackground(this.#background.looking?"巡视超过十分钟，已停止原执行端，没有应用建议。":"后台记忆运行超过两分钟，已停止原执行端，没有应用资料变更。"),Math.max(0,deadline-Date.now()));this.#backgroundTimer.unref?.();
  }
  #failBackground(message:string){
    if(this.#snapshot.background_failure)return;
    this.#set({state:"failed",background_failure:message,error:message,pending_request:undefined,requests:[]});this.#saveBackground();
    const stopping=this.stop();this.#backgroundStopping=stopping;
    void stopping.catch(error=>{this.#set({state:"uncertain",error:"后台运行停止待核对："+(error as Error).message});this.#saveBackground();}).finally(()=>{if(this.#backgroundStopping===stopping)this.#backgroundStopping=undefined;});
  }
  #message(value: CodexWireMessage) {
    if (this.#closed || !value.method) return;
    const params = value.params ?? {};
    const declined=this.#background.reply(value);
    if(declined){try{this.#rpc?.write(declined);}finally{if(!this.#background.looking)this.#failBackground("后台记忆整理请求了工具或人工回答，原请求已拒绝，运行保持失败。");}return;}
    if(this.#snapshot.background_failure)return;
    if(value.method==="account/updated"){++this.#identityRevision;if(this.#initialized)void this.#checkIdentity().catch(()=>{});return;}
    if(value.method==="account/login/completed"){
      if(params.loginId===this.#login?.id){this.#login=undefined;if(params.success)void this.start().catch(()=>{});else this.#set({authentication:{state:"required"},error:"Codex登录未完成，请重试。原会话和草稿已保留。"});}
      return;
    }
    if (params.threadId && this.#snapshot.thread_id && params.threadId !== this.#snapshot.thread_id) {
      if (this.#snapshot.surface === "gui" && !this.#background.active && typeof params.threadId === "string"
          && /^[a-zA-Z0-9_-]{1,160}$/.test(params.threadId)
          && this.#workerRequests.observe(this.#snapshot.thread_id, params.threadId, value)) {
        if (value.id === undefined) this.#emit();
        else void this.#verifyWorkerBadge(this.#snapshot.thread_id, params.threadId);
      }
      return;
    }
    if(this.#background.toolEvent(value)){this.#failBackground("后台运行出现了未允许的工具事件，已中止原运行，没有应用资料或建议。");return;}
    if(this.#background.active&&value.method==="thread/goal/updated"&&params.goal?.status==="active"){this.#failBackground("后台记忆整理出现了持续目标，已中止原运行，没有继续推理。");return;}
    if(this.#background.active&&value.method==="turn/started"){
      const user=this.#background.connector
        ? this.#snapshot.messages.findLast(message=>message.role==="user")
        : this.#snapshot.messages.find(message=>message.role==="user");
      const original=user?.turn_id??this.#snapshot.turn_id;
      if(!user||original&&original!==(params.turnId??params.turn?.id)){this.#failBackground("后台记忆整理出现了非本次输入的轮次，已中止原运行。");return;}
    }
    if(value.id===undefined&&["mcpServer/oauthLogin/completed","mcpServer/startupStatus/updated"].includes(value.method)){
      if(value.method==="mcpServer/oauthLogin/completed"&&params.threadId===this.#snapshot.thread_id&&typeof params.loginId==="string"){
        const operation=this.#conversation.operations.find(row=>row.command==="mcp"&&row.mcp?.login_id===params.loginId&&row.thread_id===params.threadId&&row.generation===this.#ownerGeneration&&row.completion==="pending");
        if(operation){operation.state="accepted";operation.completion=params.success?"completed":"failed";operation.mcp!.phase="finished";operation.error=params.success?undefined:"原MCP登录未完成，请重新核对。";this.#mcpLogins.delete(operation.operation_key);this.#saveBackground();}
      }
      this.#snapshot.mcp_revision=(this.#snapshot.mcp_revision??0)+1;this.#emit();return;
    }
    if(value.method==="thread/goal/updated"||value.method==="thread/goal/cleared"){
      if(params.threadId!==this.#snapshot.thread_id)return;
      try{this.#snapshot.thread_goal=value.method==="thread/goal/cleared"?null:readCodexGoal(params.goal,params.threadId);this.#snapshot.capabilities={...this.#snapshot.capabilities!,goal:true};this.#emit();this.#saveBackground();}
      catch(error){this.#set({state:"uncertain",error:(error as Error).message});}return;
    }
    if(value.method==="thread/settings/updated"&&typeof params.threadId==="string")this.#goalProtocol.observeSettings(params.threadSettings,params.threadId);
    if(value.method==="thread/settings/updated"&&this.#snapshot.surface==="tui"&&!this.#transition){
      const settings=params.threadSettings;
      if(settings&&typeof settings.model==="string"){
        this.#snapshot.model=settings.model;
        this.#snapshot.reasoning_effort=typeof settings.effort==="string"?settings.effort:undefined;
        this.#snapshot.service_tier=typeof settings.serviceTier==="string"||settings.serviceTier===null?settings.serviceTier:undefined;
        this.#emit();this.#saveBackground();
      }
      return;
    }
    const turnId = params.turnId ?? params.turn?.id;
    if(value.method==="error"){
      if(this.#snapshot.authentication?.state!=="ready"||turnId&&this.#snapshot.turn_id&&turnId!==this.#snapshot.turn_id||!["running","stopping"].includes(this.#snapshot.state))return;
      this.#set({turn_error:codexTurnError(params.error,turnId,params.willRetry===true),service_notice:undefined});return;
    }
    if (value.id !== undefined) {
      const request: AgentRequest = { id: value.id, method: value.method, params, turn_id: turnId, generation: this.#requestGeneration };
      this.#snapshot.requests = [...(this.#snapshot.requests ?? []).filter(item => item.id !== request.id), request];
      this.#set({ pending_request: this.#snapshot.requests[0] });
      if (isCrewApprovalMethod(request.method)) this.#notifyCrewApprovals(request.turn_id);
      if (params.threadId === this.#snapshot.thread_id && (!turnId || turnId === this.#snapshot.turn_id) &&
          requestKind(request) !== "unsupported" &&
          this.#snapshot.authentication?.state === "ready") {
        const attention = agentAttention(this.snapshot(false), "input", JSON.stringify([turnId, request.id]));
        if (attention) this.#options.emit(attention);
      }
      return;
    }
    if (value.method === "serverRequest/resolved") {
      this.#removeRequest(params.requestId);
      if (this.#crewApprovals.settle(params.threadId, params.requestId)) {
        this.#notifyCrewApprovals();
        const thread = this.#snapshot.thread_id;
        void this.#save().then(() => {
          if (this.#snapshot.thread_id === thread) this.#notifyCrewMessages();
        }).catch(error => this.#set({ state: "uncertain", error: "本机会话保存失败：" + error.message }));
      }
    }
    if (value.method === "turn/started"&&this.#snapshot.authentication?.state==="ready") {
      if (turnId && this.#crewActiveTurn !== turnId) { this.#crewActiveTurn = turnId; this.#crewRest = undefined; }
      if(turnId!==this.#snapshot.turn_id)this.#crewMcpCaller.clear();this.#compactStarted(turnId);this.#set({ state: "running", turn_id: turnId, error: undefined,turn_error:undefined,service_notice:undefined });this.#saveBackground();}
    if(value.method==="thread/compacted"&&turnId){this.#compacted(turnId);this.#emit();this.#saveBackground();}
    if (value.method === "item/started" && this.#options.crewMcp)
      this.#crewMcpCaller.observe(params.threadId, turnId, params.item, this.#ownerGeneration);
    if (value.method === "item/started" || value.method === "item/completed") this.#item(params.item, turnId, value.method === "item/completed");
    if (value.method === "item/agentMessage/delta") {
      const id = params.itemId ?? "assistant-" + turnId;
      let message = this.#snapshot.messages.find(message => message.role === "assistant" && message.turn_id === turnId && message.item_id === id);
      if (!message) { message = { id: randomUUID(), role: "assistant", text: "", at: now(), item_id: id, turn_id: turnId,sequence:++this.#sequence }; this.#snapshot.messages.push(message); }
      message.text += typeof params.delta === "string" ? params.delta : "";
      this.#snapshot.service_notice=undefined;
      if(this.#snapshot.turn_error?.turn_id===turnId)this.#snapshot.turn_error=undefined;
      this.#options.emit({ type: "delta", text: params.delta ?? "", session_id: this.#snapshot.session_id });
      this.#emit(); this.#saveBackground();
    }
    if (value.method.endsWith("/outputDelta")) {
      const tools = this.#snapshot.tools ?? [];
      const tool = turnId ? tools.find(row => row.turn_id === turnId && row.id === params.itemId)
        : uniqueTool(tools, params.itemId);
      if (tool) { tool.output = clipSessionText((tool.output ?? "") + (params.delta ?? ""),128_000,true); this.#emit(); }
    }
    if (["turn/completed", "turn/failed", "turn/cancelled"].includes(value.method)) {
      const outcome = value.method === "turn/failed" || params.turn?.status === "failed" ? "failed"
        : value.method === "turn/completed" && params.turn?.status === "completed" ? "complete" : undefined;
      const observeOutcome = outcome && turnId && turnId === this.#snapshot.turn_id && params.threadId === this.#snapshot.thread_id &&
        this.#snapshot.authentication?.state === "ready";
      if (observeOutcome && outcome === "complete") {
        const answer = this.#snapshot.messages.findLast(row => row.role === "assistant" && row.turn_id === turnId);
        if (answer?.phase === "final_answer") answer.turn_completed = true;
      }
      if (turnId) this.#crewApprovals.ended(this.#snapshot.thread_id, turnId);
      if(this.#snapshot.thread_goal?.status!=="active")this.#snapshot.goal_stop_pending=false;
      if(turnId)this.#compactCompleted(params.turn??{id:turnId,status:value.method==="turn/completed"?"completed":"failed"});
      this.#unknownTools(turnId);
      if (turnId && params.threadId === this.#snapshot.thread_id && this.#snapshot.authentication?.state === "ready" &&
          (this.#snapshot.turn_id === turnId || !this.#snapshot.turn_id && (!this.#crewActiveTurn || this.#crewActiveTurn === turnId)) &&
          this.#crewRest?.turn_id !== turnId) {
        this.#crewActiveTurn = turnId;
        this.#crewRest = { turn_id: turnId, since: Date.now() };
      }
      if (this.#snapshot.authentication?.state === "ready" && (!this.#snapshot.turn_id || !turnId || turnId === this.#snapshot.turn_id)) {
        this.#clearBackgroundDeadline();
        const status = outcome === "failed" ? "failed" : value.method === "turn/cancelled" ? "cancelled" : params.turn?.status;
        const previous = this.#snapshot.turn_error;
        const terminalError = params.threadId === this.#snapshot.thread_id
          ? this.#backgroundTerminalError(status, turnId, params.turn?.error, previous) : undefined;
        const turn_error = terminalError ?? (params.turn?.error ? codexTurnError(params.turn.error, turnId, false)
          : status === "failed" && previous && turnId && previous.turn_id === turnId ? { ...previous, retrying: false } : undefined);
        this.#set({ state: "ready", turn_id: undefined, pending_request: undefined, requests: [], error: undefined, service_notice: undefined, turn_error });
      }
      this.#saveBackground();
      this.#notifyCrewApprovals(turnId);
      const { session_id, work_ref, thread_id, bot_context, messages } = this.#snapshot;
      if (observeOutcome) {
        const attention = agentAttention(this.snapshot(false), outcome, turnId);
        if (attention) this.#options.emit(attention);
      }
      if (session_id && work_ref && thread_id && turnId && !bot_context && params.threadId === thread_id &&
          params.turn?.status === "completed" && this.#snapshot.authentication?.state === "ready" &&
          messages.some(row => row.role === "user" && row.id?.startsWith("crew-dispatch-") &&
            row.turn_id === turnId && row.delivery === "accepted"))
        this.#options.emit({ type: "crew_turn_ended", session_id, work_ref, thread_id, turn_id: turnId });
    }
    this.#options.emit({ type: "notification", method: value.method, params, session_id: this.#snapshot.session_id,...(this.#snapshot.work_ref?{work_ref:structuredClone(this.#snapshot.work_ref)}:{}) });
  }
  async #verifyWorkerBadge(parent: string, child: string) {
    const rpc = this.#rpc, identity = this.#identityRevision;
    if (!rpc?.connected || this.#snapshot.authentication?.state !== "ready") return;
    const check = () => {
      if (rpc !== this.#rpc || !rpc.connected || identity !== this.#identityRevision || this.#closed
          || this.#snapshot.thread_id !== parent || this.#snapshot.surface !== "gui") throw Error("原子代理执行范围已变化。");
    };
    try { await verifyCodexChild(parent, child, (method, params) => rpc.request(method, params), check); }
    catch { return; }
    if (this.#workerRequests.verify(parent, child)) this.#emit();
  }
  #item(item: any, turn: string, complete: boolean,historical=false) {
    if (!item || typeof item.id !== "string") return;
    if(item.type==="contextCompaction"){if(complete)this.#compacted(turn);}
    else if (item.type === "agentMessage") {
      this.#snapshot.service_notice=undefined;
      const previous = this.#snapshot.messages.find(message => message.item_id === item.id && message.turn_id === turn && message.role === "assistant");
      if (previous) { previous.sequence??=++this.#sequence;if (typeof item.text === "string" && (complete||item.text.length >= previous.text.length)) previous.text = item.text; }
      else this.#snapshot.messages.push({ id: randomUUID(), role: "assistant", text: item.text ?? "", at: now(), item_id: item.id, turn_id: turn,sequence:++this.#sequence });
      if (complete && (item.phase === "final_answer" || item.phase === "commentary")) {
        (previous ?? this.#snapshot.messages.at(-1)!).phase = item.phase;
      }
    } else if (item.type === "userMessage") {
      const text = (item.content ?? []).filter((part: any) => part.type === "text").map((part: any) => part.text).join("\n");
      const inputHash = codexInputDigest(item.content ?? []);
      const messages = this.#snapshot.messages;
      let previous = messages.find(message => message.role === "user" && message.turn_id === turn && message.item_id === item.id);
      if (!previous && turn) {
        const candidates = messages.filter(message => message.role === "user" && !message.item_id &&
          message.delivery !== "rejected" && (item.clientId == null || message.id === item.clientId) &&
          (!message.turn_id || message.turn_id === turn) && message.input_sha256 === inputHash);
        const bound = candidates.filter(message => message.turn_id === turn);
        // 旧协议可能先推送条目再返回轮次，旧轮次补发的条目不能认领新请求。
        if (bound.length === 1) previous = bound[0];
        else if (candidates.length === 1 && (item.clientId != null ||
          !messages.some(message => message.role === "user" && message.turn_id === turn))) previous = candidates[0];
      }
      if (previous) { const unconfirmed=["prepared","written","unknown"].includes(previous.delivery??"");previous.sequence??=++this.#sequence;previous.item_id = item.id; previous.turn_id = turn; previous.delivery = "accepted";if(unconfirmed)this.#consumeDraft(previous); }
      else this.#snapshot.messages.push({ id: randomUUID(), role: "user", text, at: now(), item_id: item.id, turn_id: turn, delivery: "accepted",sequence:++this.#sequence });
      if (this.#snapshot.title === "新对话" && text.trim()) this.#snapshot.title = clipSessionText(text.trim(), 40);
      if(!historical&&!previous&&this.#snapshot.surface==="tui"){this.#snapshot.draft="";this.#snapshot.tui_draft="";}
    } else if (!["reasoning", "plan"].includes(item.type)) {
      const existing = this.#snapshot.tools!.find(previous => previous.turn_id === turn && previous.id === item.id);
      if (existing?.worker_observations && !complete && existing.state !== "running") return;
      const observations = readCodexWorkerObservations(item, this.#snapshot.thread_id, complete)?.map(worker => ({
        ...worker,
        ...(worker.label ? { label: limited(worker.label) } : {}),
        ...(worker.result ? { result: limited(worker.result) } : {}),
      }));
      const tool: AgentTool = { ...codexToolItem(item, turn, complete), sequence: existing?.sequence ?? ++this.#sequence,
        started_at: existing?.started_at ?? (!historical ? now() : undefined),
        completed_at: existing?.completed_at ?? (complete && !historical ? now() : undefined) };
      if (observations?.length && !isDeepStrictEqual(existing?.worker_observations, observations)) {
        tool.worker_observations = observations;
        tool.worker_sequence = historical && existing?.worker_sequence ? existing.worker_sequence : ++this.#sequence;
      }
      if (existing) Object.assign(existing, tool); else this.#snapshot.tools!.push(tool);
    }
    if(!historical){this.#emit();this.#saveBackground();}
  }
  #unknownTools(turn?:string){for(const tool of this.#snapshot.tools??[])if(tool.state==="running"&&(!turn||tool.turn_id===turn))tool.state="unknown";}
  #consumeDraft(message:SessionSnapshot["messages"][number]){
    if(message.preserve_draft)return;
    if(message.draft_surface==="tui"){
      if(message.draft_version===this.#snapshot.draft_version&&this.#snapshot.tui_draft===message.text){
        this.#snapshot.tui_draft="";
        if(this.#snapshot.surface==="tui")this.#snapshot.draft="";
      }
      return;
    }
    if(message.draft_version===undefined||message.draft_version!==(this.#snapshot.draft_version??0)||this.#snapshot.gui_draft!==message.text)return;
    this.#snapshot.gui_draft="";this.#snapshot.gui_skill_refs=[];this.#snapshot.gui_attachments=[];this.#snapshot.context_refs=[];if(this.#snapshot.surface==="gui")this.#snapshot.draft="";
  }
}

function uniqueTool(tools: AgentTool[], id: string) {
  const matches = tools.filter(tool => tool.id === id);
  return matches.length === 1 ? matches[0] : undefined;
}

/** 图片必须连同原路径匹配；相同文字不能证明另一份附件已受理。 */
function codexInputDigest(content:any[]){const text=content.filter(part=>part.type==="text").map(part=>part.text).join("\n"),images=content.filter(part=>["image","localImage"].includes(part.type)).map(part=>part.path??part.url);return createHash("sha256").update(images.length?JSON.stringify([text,images]):text).digest("hex");}
