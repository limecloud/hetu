import path from "node:path";
import { readFile, mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { WorkRef } from "@hetu/plugin-sdk";
import type { AgentSessionEvent, AgentSurface, SessionLaunch, SessionSnapshot } from "../../agent-session-contract.ts";
import { agentSessionSandbox } from "./context.ts";
import { CodexSession } from "./codex-session.ts";
import {DesktopCodexSession, isDesktopCodex} from "./desktop-codex-session.ts";
import {DesktopExternalSession} from "./desktop-external-session.ts";
import {ProcessSession} from "./process-session.ts";
import {ExternalAgentSession} from "./external-agent-session.ts";
import { atomicJson, recordPath, defaultSessionId, sessionDirectory,allSessionRecords,type CodexRecord } from "./session-storage.ts";
import type {AgentForkInput} from "../../shared/agent-fork.ts";
import {nativeHomeMatches,nativeSessionId} from "./codex-native-history.ts";
import {SessionLease} from "./session-lease.ts";
import {SessionAttachments} from "./session-attachments.ts";
import {BotActivityIndex} from "../../shared/bot-activity.ts";
import {CrewService} from "./crew-service.ts";
import {isCrewAcpClient} from "../../shared/crew.ts";
import {connectorKind} from "../../shared/bot-background.ts";
import {terminalAcceptsQuote,validTerminalQuote} from "../../shared/terminal-replay.ts";
import {replyDraft,type ReplyBoundary} from "../../shared/chat-continuation.ts";
import {quickCommandInput, quickCommandsForWork, sameQuickCommand, terminalQuickCommands, type AgentQuickPrompt, type ShellQuickCommand, type TerminalQuickCommand} from "../../shared/terminal-quick-commands.ts";

const scopeKey = (work?: WorkRef) => work ? [work.workspace_id, work.kind, work.object_id].join("/") : "library";
type AgentSessionsOptions = { profile: string; machineDirectory?: string; machineMcpBinary?: string; machineNodeBinary?:string; machineRelay?:string; engineGuard?:string; ptyHostScript?:string; codexHostScript?:string; structuredHostScript?:string; packagedTerminalRuntime?:string; crewApprovalEnabled?: () => Promise<boolean>; crewAutoCloseEnabled?: () => Promise<boolean>; runCrewLifecycle?: (operation: () => Promise<void>) => Promise<void>; emit: (event: AgentSessionEvent) => void };
export class AgentSessions {
  get canHostCrewTerminal() {
    return !!(this.options.ptyHostScript && this.options.machineNodeBinary && ["darwin", "linux"].includes(process.platform));
  }
  #sessions = new Map<string, CodexSession|DesktopCodexSession|ProcessSession|ExternalAgentSession>();
  #selected = new Map<string, string>();
  #loaded?: Promise<void>;
  #loading = new Map<string, Promise<CodexSession|DesktopCodexSession|ProcessSession|ExternalAgentSession>>();
  #saving = Promise.resolve();
  #nativeImports=Promise.resolve();
  #crewReady = new Map<string, string>();
  #activity=new BotActivityIndex();
  readonly crew: CrewService;
  private options: AgentSessionsOptions;
  constructor(options: AgentSessionsOptions) {
    const emit = (event: AgentSessionEvent) => {
      if (event.type === "crew_turn_ended") {
        void this.crew.observeWorkerCompletion(event).catch(() => {});
        return;
      }
      if (event.type === "agent_attention" && (event.kind === "complete" || event.kind === "failed") &&
          !event.bot_id && event.work_ref && event.thread_id && event.turn_id) {
        const {work_ref, session_id, thread_id, turn_id}=event;
        const snapshot=this.#sessions.get(session_id)?.snapshot(false);
        const dispatch=snapshot?.thread_id===thread_id ? snapshot.messages.find(message=>
          message.turn_id===turn_id&&message.delivery==="accepted"&&message.role==="user"&&message.id?.startsWith("crew-dispatch-")) : undefined;
        void this.crew.isDelegatedTurn(work_ref,session_id,thread_id,turn_id,dispatch?.id)
          .catch(()=>false).then(delegated=>{if(!delegated)options.emit(event);});
        return;
      }
      options.emit(event);
      if (event.type === "crew_messages_changed" && event.thread_id)
        this.crew.resumeMessages(event.work_ref, event.session_id, event.thread_id);
      if (event.type === "snapshot") {
        this.#activity.observe(event.snapshot);
        const { session_id, thread_id, work_ref, generation, client, bot_context, crew_delivery_ready, crew_rest } = event.snapshot;
        if (!session_id || !work_ref || bot_context) return;
        if (client === "claude-code" && crew_rest) {
          const identity = JSON.stringify([thread_id, crew_rest.turn_id, crew_rest.since]);
          if (this.#crewReady.get(session_id) !== identity) {
            this.#crewReady.set(session_id, identity);
            this.crew.refreshAutoClose();
          }
        }
        if (client !== "codex" && !isCrewAcpClient(client)) return;
        if (!crew_delivery_ready || !thread_id) {
          this.#crewReady.delete(session_id);
          return;
        }
        const identity = JSON.stringify([thread_id, generation, event.snapshot.state, event.snapshot.turn_id]);
        if (isCrewAcpClient(client) && crew_rest) this.crew.refreshAutoClose();
        if (this.#crewReady.get(session_id) === identity) return;
        this.#crewReady.set(session_id, identity);
        this.crew.resumeMessages(work_ref, session_id, thread_id);
      }
    };
    this.options = { ...options, emit };
    this.crew = new CrewService(options.profile, this, emit, options.crewAutoCloseEnabled, options.runCrewLifecycle);
    void this.crew.restoreAutoClose().catch(() => {});
  }
  get connected(){return [...this.#sessions.values()].some(session=>{const value=session.snapshot(false);return value.terminal_connected||["starting","ready","running","switching","stopping"].includes(value.state);});}
  runtimeTerminals() {
    const terminals: string[] = [];
    for (const session of this.#sessions.values()) {
      const snapshot = session.snapshot(false);
      if(session instanceof DesktopExternalSession){
        if(session.attached)terminals.push(recordPath(this.options.profile,snapshot.work_ref,snapshot.session_id)+":structured-desktop");
        else if(!["idle","stopped"].includes(snapshot.state))return;
        continue;
      }
      if (!snapshot.terminal_connected && ["idle", "stopped"].includes(snapshot.state)) continue;
      if (!(session instanceof ProcessSession) || !snapshot.terminal_connected ||
          !["ready", "running"].includes(snapshot.state)) return;
      terminals.push(recordPath(this.options.profile, snapshot.work_ref, snapshot.session_id));
    }
    return terminals;
  }
  botActivity(){return this.#activity.rows();}
  botBusy(botId: unknown) {
    if (typeof botId !== "string") return false;
    return [...this.#sessions.values()].some(session => {
      const value = session.snapshot(false);
      return value.bot_context?.bot_ref.bot_id === botId && !value.bot_context.background_run &&
        (["starting", "running", "switching", "stopping", "uncertain", "disconnected"].includes(value.state) ||
          !!value.requests?.length || !!value.terminal_request_ids?.length ||
          value.messages.some(row => ["prepared", "written", "unknown"].includes(row.delivery ?? "")));
    });
  }
  isSelected(session:CodexSession|DesktopCodexSession|ProcessSession|ExternalAgentSession,work?:WorkRef) {return this.#selected.get(scopeKey(work))===session.snapshot(false).session_id;}
  async get(work?: WorkRef, defaultSurface: AgentSurface = "tui", selectedId?: string, choose: boolean | "background" = false, launch?:SessionLaunch, shellLaunchCwd?:string):
    Promise<CodexSession | DesktopCodexSession | ProcessSession | ExternalAgentSession> {
    await this.#load();
    const key = scopeKey(work), id = selectedId ?? this.#selected.get(key) ?? defaultSessionId(work);
    let session = this.#sessions.get(id);
    if (session && scopeKey(session.snapshot().work_ref) !== key) throw new Error("会话不属于当前作品。");
    if (choose !== "background" && connectorKind(session?.snapshot(false).bot_context?.background_run))
      throw Error("此会话由原连接器管理。");
    if (!session) {
      let loading = this.#loading.get(id);
      if (!loading) {
        loading = (async () => {
          let saved:any;
          try{saved=JSON.parse(await readFile(recordPath(this.options.profile,work,id),"utf8"));}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
          const config=launch??{client:saved?.client??"codex",surface:saved?.surface??defaultSurface,model:saved?.model,reasoning_effort:saved?.reasoning_effort,service_tier:saved?.service_tier,title:saved?.title,bot_context:saved?.bot_context};
          const base=work?agentSessionSandbox(this.options.profile,work):path.join(this.options.profile,"agent-sessions","sandbox","library");
          const codexOptions = { ...this.options, client:"codex", id, work, defaultSurface:config.surface, cwd:base, launch:config };
          const { codexHostScript, machineNodeBinary } = this.options;
          const structuredHostScript=this.options.structuredHostScript??codexHostScript;
          const connector = connectorKind(config.bot_context?.background_run);
          if (connector && choose !== "background") throw Error("此会话由原连接器管理。");
          const created=config.client==="codex"?(connector
            ? new CodexSession({...codexOptions,cwd:path.join(this.options.profile,connector+"-session-sandbox",id),
              transport:"stdio",machineDirectory:undefined,machineMcpBinary:undefined,emit:()=>{}})
            : codexHostScript && machineNodeBinary
            ? new DesktopCodexSession(codexOptions, { node: machineNodeBinary, script: codexHostScript },
              (work, coordinator, operation, check) =>
                this.crew.agentOperation(work, coordinator, operation, check, this.options.crewApprovalEnabled))
            : new CodexSession(codexOptions)):config.surface==="gui"?
            structuredHostScript&&machineNodeBinary&&!config.bot_context?.background_run
              ? new DesktopExternalSession({...this.options,id,work,launch:config,cwd:path.join(base,id)},{node:machineNodeBinary,script:structuredHostScript})
              : new ExternalAgentSession({...this.options,id,work,launch:config,cwd:path.join(base,id)})
            :new ProcessSession({...this.options,id,work,launch:config,cwd:path.join(base,id),shellLaunchCwd:config.client==="shell"?shellLaunchCwd:undefined});
          await created.load();
          this.#sessions.set(id, created);
          const current = created.snapshot(false);
          this.#activity.observe(current);
          if (work && current.crew_delivery_ready && current.thread_id)
            this.crew.resumeMessages(work, id, current.thread_id);
          return created;
        })();
        this.#loading.set(id,loading);
      }
      try { session = await loading; } finally { if(this.#loading.get(id) === loading) this.#loading.delete(id); }
    }
    if (choose !== "background" && connectorKind(session.snapshot(false).bot_context?.background_run))
      throw Error("此会话由原连接器管理。");
    if (choose !== "background" && !session.snapshot(false).bot_context?.background_run&&(choose || !this.#selected.has(key))) { this.#selected.set(key,id); await this.#saveSelection(); } return session;
  }
  async create(work?: WorkRef, surface: AgentSurface = "tui",launch?:SessionLaunch,shellLaunchCwd?:string,initialDraft="") {
    const session = await this.get(work, surface, (launch&&launch.client!=="codex"?"terminal-":"codex-") + randomUUID(), true,launch,shellLaunchCwd);
    await session.updateDraft(initialDraft);return session;
  }
  async #readQuickCommand(work: WorkRef | undefined, fixed: TerminalQuickCommand,
    readPreferences: () => Promise<Record<string, unknown>>, checkSource: () => void) {
    const rows = quickCommandsForWork(terminalQuickCommands(await readPreferences()), work);
    checkSource();
    const saved = rows.find(row => row.id === fixed.id);
    if (!saved || !sameQuickCommand(saved, fixed)) throw Error("快捷命令已变化，请重新打开菜单。");
    return saved;
  }
  async launchTerminalQuickCommand(work: WorkRef | undefined, source: {session_id: string; generation: number},
    fixed: TerminalQuickCommand, readPreferences: () => Promise<Record<string, unknown>>, checkView: () => void,
    validatePromptLaunch: (prompt: AgentQuickPrompt) => Promise<SessionLaunch>, connectPrompt?: (launch: SessionLaunch) => Promise<unknown>) {
    if (!fixed || typeof fixed.id !== "string" || typeof source.session_id !== "string" ||
        !Number.isSafeInteger(source.generation) || !await this.contains(work, source.session_id))
      throw Error("请从原会话窗格运行快捷命令。");
    const original = await this.get(work, "tui", source.session_id);
    const checkSource = () => {
      checkView();
      if (original.snapshot(false).generation !== source.generation)
        throw Error("原会话已变化，请重新打开菜单。");
    };
    const readCommand = () => this.#readQuickCommand(work, fixed, readPreferences, checkSource);
    const command = await readCommand();
    if (command.action === "agent-prompt") {
      const launch = await validatePromptLaunch(command);
      await readCommand();
      const created = await this.create(work, launch.surface, launch, undefined, command.prompt);
      if (launch.surface === "gui") return created.snapshot();
      try {
        await connectPrompt?.(launch);
        checkSource();
        if (created instanceof ProcessSession) {
          const version = created.snapshot(false).draft_version;
          if (version === undefined) throw Error("请核对新终端的提示词草稿。");
          await created.start(undefined, checkSource);
          return await created.sendTerminalShortcut(version, async () => { await readCommand(); });
        }
        if (!(created instanceof CodexSession || isDesktopCodex(created))) throw Error("此引擎尚未接入终端快捷启动。");
        const ready = await created.start();
        if (ready.state !== "ready" || !ready.thread_id || !ready.terminal_connected ||
            ready.generation === undefined || ready.draft_version === undefined) return ready;
        return await created.sendTerminalShortcut({
          generation:ready.generation, thread_id:ready.thread_id, draft_version:ready.draft_version,
        }, async () => { await readCommand(); });
      } catch (error) {
        const current = created.snapshot();
        return {...current, error:current.error ?? (error as Error).message};
      }
    }
    const cwd = original instanceof ProcessSession && original.snapshot(false).client === "shell"
      ? await original.shellSplitDirectory(source.generation) : undefined;
    return this.#startShellQuickCommand(work, command, async () => { await readCommand(); }, checkSource, cwd);
  }
  async launchBotShellQuickCommand(work: WorkRef | undefined, source: {session_id: string; generation: number},
    fixed: TerminalQuickCommand, readPreferences: () => Promise<Record<string, unknown>>, checkSource: () => void,
    readBotSession: () => Promise<Pick<SessionSnapshot, "session_id" | "generation">>) {
    if (!fixed || typeof fixed.id !== "string" || fixed.action !== undefined ||
        typeof source.session_id !== "string" || !Number.isSafeInteger(source.generation))
      throw Error("请从原 Bot 聊天运行已保存的 Shell 快捷命令。");
    const readCommand = async () => {
      checkSource();
      const current = await readBotSession();
      if (current.session_id !== source.session_id || current.generation !== source.generation)
        throw Error("原 Bot 聊天已变化，请重新打开菜单。");
      return this.#readQuickCommand(work, fixed, readPreferences, checkSource);
    };
    const command = await readCommand();
    if (command.action !== undefined) throw Error("请选择已保存的 Shell 快捷命令。");
    return this.#startShellQuickCommand(work, command, async () => { await readCommand(); }, checkSource);
  }
  async #startShellQuickCommand(work: WorkRef | undefined, command: ShellQuickCommand,
    verify: () => Promise<void>, checkSource: () => void, cwd?: string) {
    checkSource();
    const created = await this.create(work, "tui", {client:"shell", surface:"tui", title:command.label}, cwd);
    if (!(created instanceof ProcessSession)) throw Error("新终端无法启动。");
    try { await created.start(undefined, checkSource); }
    catch (error) {
      const failed = created.snapshot();
      if (failed.error) return failed;
      throw error;
    }
    return created.runShellQuickCommand(quickCommandInput(command, true), verify, checkSource);
  }
  async terminalContinuationDraft(work: WorkRef | undefined, sessionId: string | undefined, launch: SessionLaunch | undefined,
    continuation: { source?: { session_id: string; generation: number; thread_id?: string; reply?:ReplyBoundary }; draft?: unknown }, check:()=>void) {
    const {source,draft}=continuation ?? {};
    if (!launch || !source || source.session_id!==sessionId || !Number.isSafeInteger(source.generation) ||
        !validTerminalQuote(draft) || launch.surface==="tui"&&!terminalAcceptsQuote(launch.client) ||
        !await this.contains(work,source.session_id)) throw Error("无法核对接续内容或原终端。");
    if(source.reply!==undefined){
      const original=await this.get(work,"gui",source.session_id,false);
      check();
      const snapshot=original.snapshot();
      if(!source.reply||!(original instanceof ExternalAgentSession)||launch.surface!=="gui"||
        snapshot.thread_id!==source.thread_id||snapshot.generation!==source.generation||replyDraft(snapshot,source.reply)!==draft)
        throw Error("原回复或会话已变化，请重新选择接续内容。");
      return draft;
    }
    const session=await this.get(work,"tui",source.session_id);
    check();
    const current=session.snapshot(false);
    if(current.surface!=="tui"||source.generation!==current.generation||source.thread_id!==current.thread_id)
      throw Error("原终端已变化，请重新选择接续内容。");
    return draft;
  }
  async shellSplitDirectory(work: WorkRef | undefined, source: { session_id: string; generation: number }) {
    if (!source || typeof source.session_id !== "string" || !Number.isSafeInteger(source.generation) ||
        !await this.contains(work, source.session_id)) throw Error("原终端不在当前工作区。");
    const session = await this.get(work, "tui", source.session_id);
    if (!(session instanceof ProcessSession)) throw Error("原终端已变化，请重新分屏。");
    return session.shellSplitDirectory(source.generation);
  }
  async fork(work:WorkRef|undefined,id:string,input:AgentForkInput){
    const source=await this.get(work,"gui",id,false);
    if(!(isDesktopCodex(source)))throw Error("此引擎尚未接入原生分叉。");
    return source.fork(input);
  }
  nativeImport(work:WorkRef|undefined,id:string,input:{native_ref:string;generation:number;operation_key:string},check=()=>{},prepared?:(target:{session_id:string;thread_id:string})=>Promise<void>){
    const run=this.#nativeImports.then(()=>this.#nativeImport(work,id,input,check,prepared));this.#nativeImports=run.then(()=>{},()=>{});return run;
  }
  async #nativeImport(work:WorkRef|undefined,id:string,input:{native_ref:string;generation:number;operation_key:string},check:()=>void,onPrepared?: (target:{session_id:string;thread_id:string})=>Promise<void>){
    if(typeof input.operation_key!=="string"||!input.operation_key||input.operation_key.length>160||/[\u0000-\u001f\u007f]/.test(input.operation_key))throw Error("原生历史登记缺少有效原操作。");
    const source=await this.get(work,"gui",id,false);
    if(!(isDesktopCodex(source))||source.snapshot(false).bot_context)throw Error("此会话尚未接入原生历史。");
    const assertSource=()=>{check();if(source.snapshot(false).generation!==input.generation)throw Error("来源会话已变化，原生历史未接入。");};assertSource();
    const prepared=await source.prepareNativeImport(input.native_ref);assertSource();
    const destination=nativeSessionId(prepared.home,prepared.entry.thread_id),lease=new SessionLease(this.options.profile,"native-import:"+destination);
    await lease.acquire();
    try{
      for(const saved of await allSessionRecords(this.options.profile)){
        const owns=saved.thread_id===prepared.entry.thread_id||!!saved.threads?.[prepared.entry.thread_id]||saved.context_archives?.some(archive=>archive.thread_id===prepared.entry.thread_id||archive.threads[prepared.entry.thread_id]);
        if(!owns||!nativeHomeMatches(saved.engine_identity,prepared.home))continue;
        if(scopeKey(saved.work_ref)!==scopeKey(work)||saved.bot_context)throw Error("原线程已登记在其他作品或Bot范围，请从原目录打开。");
        if(saved.thread_id!==prepared.entry.thread_id)throw Error("原线程保留在已有会话的历史中，请从原会话恢复。");
        assertSource();await onPrepared?.({session_id:saved.session_id!,thread_id:prepared.entry.thread_id});assertSource();return {session_id:saved.session_id!,thread_id:prepared.entry.thread_id,registered:true};
      }
      const file=recordPath(this.options.profile,work,destination);let existing:any;
      try{existing=JSON.parse(await readFile(file,"utf8"));}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
      if(existing)throw Error("原生线程登记身份已有记录，未覆盖原会话。");
      const cwd=work?agentSessionSandbox(this.options.profile,work):path.join(this.options.profile,"agent-sessions","sandbox","library");
      const record:CodexRecord={schema_version:1,client:"codex",session_id:destination,work_ref:work&&structuredClone(work),surface:"gui",cwd,thread_id:prepared.entry.thread_id,title:prepared.entry.title,model:prepared.thread.model??undefined,model_provider:prepared.thread.modelProvider,reasoning_effort:prepared.thread.reasoningEffort??undefined,engine_identity:prepared.binding,native_origin:{provider:"codex",thread_id:prepared.entry.thread_id,native_ref:input.native_ref,operation_key:input.operation_key},messages:[],tools:[],draft:"",gui_draft:"",tui_draft:"",context_refs:[],updated_at:prepared.entry.updated_at};
      assertSource();await onPrepared?.({session_id:destination,thread_id:prepared.entry.thread_id});assertSource();await atomicJson(file,record);assertSource();return {session_id:destination,thread_id:prepared.entry.thread_id,registered:true};
    }finally{await lease.release();}
  }
  async list(work?: WorkRef) {
    const saved = await sessionDirectory(this.options.profile,work);
    const entries = new Map(saved.map(record=>[record.session_id ?? defaultSessionId(record.work_ref),record]));
    for(const [id,session] of this.#sessions) if(scopeKey(session.snapshot().work_ref)===scopeKey(work)&&!(isDesktopCodex(session)&&!session.retained)) entries.set(id,session.snapshot() as any);
    return [...entries.entries()].filter(([,value])=>!value.bot_context?.background_run).map(([session_id,value])=>({session_id,client:(value as any).client??"codex",title:value.title ?? "对话",original_title:value.original_title,thread_id:(value as any).thread_id,updated_at:value.updated_at,state:(value as any).state ?? "idle",surface:value.surface ?? "tui"})).sort((a,b)=>b.updated_at.localeCompare(a.updated_at));
  }
  async contains(work:WorkRef|undefined,id:string){
    const session=this.#sessions.get(id);
    return session?scopeKey(session.snapshot(false).work_ref)===scopeKey(work):(await this.list(work)).some(item=>item.session_id===id);
  }
  matchesNotification(target: import("../../agent-session-contract.ts").AgentAttentionTarget) {
    const snapshot = this.#sessions.get(target.session_id)?.snapshot(false);
    return !!snapshot && !snapshot.bot_context?.background_run && snapshot.bot_context?.bot_ref.bot_id === target.bot_id &&
      snapshot.thread_id === target.thread_id &&
      snapshot.generation === target.generation && scopeKey(snapshot.work_ref) === scopeKey(target.work_ref);
  }
  hasNotificationRequest(target: import("../../agent-session-contract.ts").AgentAttentionTarget, id: string) {
    if (!this.matchesNotification(target)) return false;
    const session = this.#sessions.get(target.session_id)!;
    if (session instanceof ExternalAgentSession) return session.hasAttentionRequest(id);
    const snapshot = session.snapshot(false);
    if (session instanceof ProcessSession) return snapshot.terminal_request_ids?.includes(id) === true;
    const requests = snapshot.requests ?? (snapshot.pending_request ? [snapshot.pending_request] : []);
    return requests.some(request => JSON.stringify([request.turn_id, request.id]) === id);
  }
  notificationTitle(target: import("../../agent-session-contract.ts").AgentAttentionTarget) {
    return this.#sessions.get(target.session_id)?.snapshot(false).title;
  }
  async resolveActivity(target: import("../../agent-session-contract.ts").AgentAttentionTarget) {
    if (!await this.contains(target.work_ref, target.session_id)) throw Error("原会话已移除。");
    const session = await this.get(target.work_ref, "gui", target.session_id, "background");
    const snapshot = session.snapshot(false);
    if (snapshot.bot_context || snapshot.thread_id !== target.thread_id || snapshot.generation === undefined)
      throw Error("原线程已变化，请从会话历史查看。");
    return { ...target, generation: snapshot.generation };
  }
  async remove(work: WorkRef | undefined, id: string, surface: AgentSurface) {
    const session = await this.get(work,surface,id);
    if(isDesktopCodex(session)&&!session.retained)throw new Error("此会话记录尚未创建，无需移除。");
    if(["prepared","written","unknown"].includes(session.snapshot().fork_operation?.state??""))throw Error("原分叉结果待核对，请先查询原分叉。");
    if (!["idle","stopped","ready"].includes(session.snapshot().state) || session.snapshot().requests?.length) throw new Error("此会话有运行、未知结果或待答请求，请先核对并停止。");
    await session.stop();
    const directory = path.join(this.options.profile,"agent-sessions","removed");
    await mkdir(directory,{recursive:true,mode:0o700});
    await new SessionAttachments(this.options.profile).moveSession(recordPath(this.options.profile,work,id),path.join(directory,id+"-"+Date.now()+".json"));
    this.#activity.remove(id);
    this.#sessions.delete(id);this.#selected.delete(scopeKey(work));
    if(session instanceof DesktopExternalSession||session instanceof DesktopCodexSession)await session.detach();
    await this.#saveSelection();
    // 移除不是新建；保留独立占位，避免接管其他窗格或落盘空记录。
    return this.get(work,surface,"codex-"+randomUUID(),true);
  }
  async #load() {
    if(!this.#loaded) this.#loaded = (async()=>{
      let value:any;
      try {value = JSON.parse(await readFile(path.join(this.options.profile,"agent-sessions","index","selection.json"),"utf8"));}
      catch(error) {if((error as NodeJS.ErrnoException).code === "ENOENT") return;throw new Error("会话选择记录无法读取，已保留原文件。");}
      if(value.schema_version!==1 || !value.selected || typeof value.selected!=="object" || Object.entries(value.selected).some(([key,id])=>key.length>500 || typeof id!=="string" || !/^(codex|terminal)-[a-zA-Z0-9-]{16,64}$/.test(id))) throw new Error("会话选择记录无效，未替换原会话。");
      this.#selected = new Map(Object.entries(value.selected));
    })();
    await this.#loaded;
  }
  async #saveSelection() {
    const value = {schema_version:1,selected:Object.fromEntries(this.#selected)};
    this.#saving = this.#saving.then(()=>atomicJson(path.join(this.options.profile,"agent-sessions","index","selection.json"),value));
    await this.#saving;
  }
  async stopWork(work?: WorkRef) { await Promise.all([...this.#sessions.values()].filter(session=>scopeKey(session.snapshot().work_ref)===scopeKey(work)).map(session=>session.stop())); }
  async stopAll() { await Promise.all([...this.#sessions.values()].map(session=>session.stop())); }
  async detachStructured() {
    await Promise.all([...this.#sessions.values()].filter(session=>session instanceof DesktopExternalSession).map(session=>session.detach()));
  }
  crewRecipient(work: WorkRef, id: string) {
    const session = this.#sessions.get(id);
    if (!isDesktopCodex(session) && !(session instanceof ExternalAgentSession)) return;
    const snapshot = session.snapshot(false);
    if ((isDesktopCodex(session) || isCrewAcpClient(snapshot.client)) &&
        scopeKey(snapshot.work_ref) === scopeKey(work)) return session;
  }
  async detachAll() {
    this.crew.pauseMessages();
    await Promise.all([...this.#sessions.values()].map(session =>
      (session instanceof ProcessSession || session instanceof DesktopCodexSession || session instanceof DesktopExternalSession) ? session.detach() : session.stop()));
  }
}
