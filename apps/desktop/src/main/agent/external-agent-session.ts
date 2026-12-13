import path from "node:path";
import {mkdir} from "node:fs/promises";
import {setTimeout as delay} from "node:timers/promises";
import {createHash,randomUUID} from "node:crypto";
import type {WorkRef} from "@hetu/plugin-sdk";
import type {ChatQueueCommand,AgentContextRef,AgentSessionEvent,AgentSurface,SessionLaunch,SessionSnapshot} from "../../agent-session-contract.ts";
import {validateLaunchChoices} from "../../shared/agent-model.ts";
import type {TerminalBinding,TerminalMethod,TerminalSnapshot} from "../../shared/codex-terminal.ts";
import type {ExternalSessionState} from "../../shared/external-session.ts";
import {externalProvider} from "../../shared/external-ai.ts";
import {StructuredExternalSession} from "./structured-external-session.ts";
import {createConversationDriver} from "./external-conversation-registry.ts";
import {prepareExternalLaunch} from "./external-ai-launch.ts";
import {bindChatQueueThread,pendingChatDrafts,updateChatQueue} from "./session-chat-queue.ts";
import {loadRecord,recordPath,validateContextRefs,type CodexRecord} from "./session-storage.ts";
import {SessionAttachments} from "./session-attachments.ts";
import {isAttachmentImage,validateAttachments,type SessionAttachment} from "../../shared/session-attachments.ts";
import {externalAttachmentBudget} from "../../shared/external-attachment.ts";
import {SessionLease} from "./session-lease.ts";
import {resolveEngine,engineName} from "./engines.ts";
import {isDeepStrictEqual} from "node:util";
import {readSessionToolReceipts} from "./session-tool-receipts.ts";
import {externalSessionDirectory} from "./terminal-workspace-state.ts";
import {externalCommandText} from "../../shared/external-command.ts";
import {terminalUuid} from "./codex-session-identity.ts";
import {crewReportInstruction, parseCrewReport} from "./codex-crew-report.ts";
import {crewMessageAttempt,isCrewAcpClient,type CrewNote,type CrewReport,type CrewSession,type CrewResourceReceipt,type CrewResourceScope} from "../../shared/crew.ts";
import {crewDigest,crewNoteId} from "./crew-mailbox-store.ts";
import {agentAttention} from "../agent-attention.ts";
import {ptyMachineEnvironment} from "./pty-machine-runtime.ts";
import {originalChildExited} from "./pty-host-protocol.ts";
import type {ExternalRunOutcome} from "../../shared/external-session.ts";
import {rewindDraft,type RewindBoundary} from "../../shared/chat-continuation.ts";

type Options={id:string;launch:SessionLaunch;work?:WorkRef;cwd:string;profile:string;machineDirectory?:string;machineMcpBinary?:string;machineNodeBinary?:string;machineRelay?:string;packagedTerminalRuntime?:string;fixedMachineDirectory?:string;reserveRuntimeProcess?:import("./desktop-runtime-recovery.ts").ReserveRuntimeProcess;emit(event:AgentSessionEvent):void};
type Delivery={id:string;sha256:string;state:"prepared"|"written"|"accepted"|"rejected"|"unknown";attachments?:SessionAttachment[];text?:string;at?:string;draft_version?:number;turn_id?:string;
  generation?:number;
  thread_id?:string;
  queued_draft?:true;
  plain?:true;
  crew?:{thread_id:string;prompt_sha256?:string;input_verified?:true;outcome?:ExternalRunOutcome;report?:CrewReport;source_dispatch_id?:string};
  native_input?:{session_id:string;input_id:string;text_sha256:string};
  selection?:{model?:string;effort?:string;refs?:AgentContextRef[]}};
type CrewCloseIntent = Pick<CrewResourceReceipt, "dispatch_id"|"runtime"|"thread_id"> & { pid: number };
type ExternalRecord=SessionSnapshot & {delivery_records?:Delivery[];image_attachments?:true;crew_close_intent?:CrewCloseIntent};
const crewPromptMarker = "\n\n河图 Crew 投递标识（无需回显） ";
const crewReportItem = (turn: string) => turn + ":report";
const dispatchIdentity = /^crew-dispatch-[a-f0-9]{64}$/;

function noteDigest(recipient: Pick<CrewSession, "session_id" | "thread_id">, dispatchId: string, note: CrewNote) {
  return crewDigest([recipient.session_id, recipient.thread_id, dispatchId, note.id, note.title, note.text,
    ...(note.question||note.for_question?[note.question??note.for_question]:[])]);
}

export function acpCrewThread(saved: CodexRecord) {
  const state = (saved as CodexRecord & Pick<SessionSnapshot, "external_state">).external_state;
  if (state?.provider_id !== saved.client || state?.mode !== "structured" ||
      saved.thread_id !== undefined && saved.thread_id !== state.provider_session_id) return;
  return state.provider_session_id;
}

export function acpCrewRelease(saved: CodexRecord, dispatchId: string, runtime: string, threadId: string) {
  if (!isCrewAcpClient(saved.client) || saved.surface !== "gui" || acpCrewThread(saved) !== threadId) return;
  const receipt = saved.crew_resource_receipt;
  if (receipt?.dispatch_id === dispatchId && receipt.runtime === runtime && receipt.thread_id === threadId) return receipt;
  const intent = (saved as CodexRecord & Pick<ExternalRecord, "crew_close_intent">).crew_close_intent;
  if (intent?.dispatch_id === dispatchId && intent.runtime === runtime && intent.thread_id === threadId &&
      Number.isSafeInteger(intent.pid) && intent.pid > 1 && originalChildExited(intent.pid))
    return { dispatch_id: dispatchId, runtime, thread_id: threadId, released_at: new Date().toISOString() };
}

export function acpCrewNoteReceipt(saved: CodexRecord, recipient: CrewSession, dispatchId: string, note: CrewNote) {
  const deliveries = (saved as CodexRecord & Pick<ExternalRecord, "delivery_records">).delivery_records;
  if (deliveries === undefined) return;
  if (!Array.isArray(deliveries) || deliveries.length > 256) throw Error("原 ACP 收件记录无法核对。");
  const entry = deliveries.find(value => value?.id === crewMessageAttempt(note.id));
  if (!entry) return;
  if (saved.session_id !== recipient.session_id || acpCrewThread(saved) !== recipient.thread_id ||
      entry.crew?.thread_id !== recipient.thread_id || entry.crew.source_dispatch_id !== dispatchId ||
      entry.sha256 !== noteDigest(recipient, dispatchId, note) ||
      !["prepared","written","accepted","rejected","unknown"].includes(entry.state))
    throw Error("原 ACP 收件记录无法核对。");
  return { state: entry.state, turn_id: entry.turn_id };
}

/** 原协议会话接到现有作品工作面；提供方身份与作品成果分别回读。 */
export class ExternalAgentSession {
  #session?:StructuredExternalSession;
  #record:ExternalRecord;
  #loaded=false;
  #starting?:Promise<SessionSnapshot>;
  #stopping=false;
  #crewRuntime?:string;
  #protocolRequests=0;
  #saving=Promise.resolve();
  #receiptRevision=0;
  #savedReceiptRevision=0;
  #lease:SessionLease;
  #held=false;
  private options:Options;
  constructor(options:Options){this.options=options;
    validateLaunchChoices(options.launch);
    if(!externalProvider(options.launch.client).structured)throw Error("此引擎没有结构化协议。");
    this.#lease=new SessionLease(options.profile,recordPath(options.profile,options.work,options.id));
    this.#record={session_id:options.id,client:options.launch.client,title:options.launch.title??engineName(options.launch.client),work_ref:options.work,bot_context:options.launch.bot_context,surface:"gui",state:"idle",messages:[],updated_at:new Date().toISOString(),model:options.launch.model,reasoning_effort:options.launch.reasoning_effort,capabilities:{terminal:false,chat:true,steer:false,models:false}};
  }
  #binding():TerminalBinding{return {workspace:this.options.cwd,accessDirectory:this.options.machineDirectory??this.options.profile,title:this.#record.title??engineName(this.options.launch.client),knowledgeBaseId:this.options.work?JSON.stringify(this.options.work):undefined,workRef:this.options.work,localSettings:!this.options.work};}
  #attachments(){return new SessionAttachments(this.options.profile);}
  #attachmentOwner(){return {work_ref:this.options.work??null,session_id:this.options.id};}
  #imageCapability(){
    const snapshot=this.#session?.snapshot();
    return snapshot?.connected?snapshot.conversation?.capabilities?.images===true:this.#record.image_attachments===true;
  }
  async attachmentRequest(input:Record<string,any>){
    await this.load();
    if(input.method==="begin"&&(!this.#imageCapability()||!isAttachmentImage(input as any)||input.byte_length>externalAttachmentBudget))
      throw Error("当前引擎只接收已声明支持的图片，每条最多四张共512KiB。");
    return this.#attachments().request(this.#attachmentOwner(),input);
  }
  hasAttentionRequest(id: string) { return this.#session?.hasAttentionRequest(id) === true; }
  async renewDesktopControl(){
    await this.load();
    if(this.#starting||this.#stopping||this.#protocolRequests)throw Error("原会话正在切换，请核对原操作。");
    this.#session!.renewDesktopControl();
    if(this.#held)await this.#save(true);
    return this.snapshot();
  }
  snapshot(includeReplay=true):SessionSnapshot{
    const raw=this.#session?.snapshot(includeReplay),conversation=raw?.conversation;
    const deliveries=this.#record.delivery_records??[];
    const boundary=this.#record.prior_chats?.at(-1)?.delivery_count;
    const archived=boundary===undefined?new Set(this.#record.prior_chats?.flatMap(chat=>chat.messages.filter(row=>row.role==="user").map(row=>row.id))):undefined;
    const state=raw?conversation?({ready:"ready",running:"running",blocked:"running",stopped:raw.connected?"ready":"stopped",unknown:"uncertain"} as const)[conversation.status]:({working:"running",blocked:"running",error:"uncertain",clear:"stopped",idle:"ready"} as const)[raw.program_state as "working"|"blocked"|"error"|"clear"|"idle"]??"stopped":this.#record.state;
    const result:SessionSnapshot={...structuredClone(this.#record),state,generation:raw?.generation??this.#record.generation??0,thread_id:raw?.provider_session_id??this.#record.thread_id,updated_at:this.#record.updated_at,terminal_connected:false,capabilities:{terminal:false,chat:true,steer:false,models:!!conversation?.models.length}};
    result.queued_drafts=structuredClone(pendingChatDrafts(this.#record,this.#chatDelivery));
    result.turn_error=conversation?.retry;
    if(raw)result.external_state=this.#session!.persistent();
    if(conversation){
      for (const message of conversation.messages) {
        if (message.role !== "user") continue;
        const at = message.text.lastIndexOf(crewPromptMarker);
        if (at < 0) continue;
        const turn = message.text.slice(at + crewPromptMarker.length);
        const entry = deliveries.find(value => value.turn_id === turn && value.crew?.prompt_sha256);
        if (!entry) continue;
        if (entry.crew?.source_dispatch_id &&
            createHash("sha256").update(message.text).digest("hex") === entry.crew.prompt_sha256) message.id = entry.id;
        message.text = message.text.slice(0, at);
      }
      result.external=conversation;
      result.model=conversation.model??result.model;result.reasoning_effort=conversation.effort??result.reasoning_effort;result.error=conversation.error;
      result.messages=conversation.messages.filter(message=>message.role!=="tool"&&!message.channel&&!message.plan).map(message=>({
        id:message.id,role:message.role as "user"|"assistant"|"system",
        text:message.role==="user"?((this.#record as any).display_texts?.[createHash("sha256").update(message.text).digest("hex")]??message.text):message.text,
        at:result.updated_at,turn_id:message.turn_id,item_id:message.provider_item_id,
        ...(message.role==="system"&&message.presentation?{presentation:message.presentation}:{}),
        ...(message.completed_answer&&!message.truncated?{phase:"final_answer" as const,turn_completed:true}:{}),
      }));
      result.tools=conversation.messages.filter(message=>message.tool).map(message=>({id:message.id,turn_id:message.turn_id??"",kind:message.tool!.kind,title:message.tool!.name,state:message.tool!.status==="completed"?"completed":message.tool!.status==="running"?"running":message.tool!.status==="unknown"?"unknown":"failed",input:message.tool!.input,output:message.text,
        ...(!message.truncated&&message.tool?.diffLengths?{diffLengths:message.tool.diffLengths}:{})}));
    }
    const images=raw?.connected?(conversation??this.#session?.snapshot().conversation)?.capabilities?.images===true:this.#record.image_attachments===true;
    result.capabilities={...result.capabilities!,attachments:images,attachment_images_only:true};
    for(const entry of deliveries.slice(boundary??0)){
      if(!entry.selection||archived?.has(entry.id)||entry.thread_id&&entry.thread_id!==result.thread_id)continue;
      const at=result.messages.findIndex(message=>message.role==="user"&&(message.id===entry.id||entry.state==="accepted"&&!!entry.turn_id&&message.turn_id===entry.turn_id));
      const message={id:entry.id,role:"user" as const,text:entry.text??"",at:entry.at??result.updated_at,turn_id:entry.turn_id??result.messages[at]?.turn_id,attachments:entry.attachments,delivery:entry.state,
        ...(entry.state==="rejected"&&entry.turn_id?{error:"本轮已中断或失败，请核对原会话后继续。"}:{})};
      if(at>=0)result.messages[at]={...result.messages[at],...message};
      else{
        // 回执证明投递结果，当前历史决定消息归属。离线时仍可读取原图片和群消息。
        const currentHistory=conversation&&!result.bot_context&&!entry.crew&&
          (conversation.status!=="stopped"||this.#record.messages.every(row=>row.id!==entry.id));
        if((entry.plain&&conversation||currentHistory)&&(entry.state==="accepted"||entry.state==="rejected"))continue;
        const following=result.messages.findIndex(row=>row.at>message.at);
        if(following<0)result.messages.push(message);
        else result.messages.splice(following,0,message);
      }
    }
    if(deliveries.some(entry=>["prepared","unknown"].includes(entry.state))&&result.state!=="stopped")result.state="uncertain";
    if (this.#record.crew_close_intent && !this.#stopping)
      result.state = !raw?.connected && originalChildExited(this.#record.crew_close_intent.pid) ? "stopped" : "uncertain";
    if (this.#canReceiveCrew()) result.crew_delivery_ready = true;
    else delete result.crew_delivery_ready;
    result.crew_runtime = raw?.connected && !this.#starting && !this.#stopping ? this.#crewRuntime : undefined;
    result.crew_rest = result.crew_runtime && result.crew_delivery_ready ? this.#session?.crewIdleSince() : undefined;
    delete (result as ExternalRecord).crew_close_intent;
    delete (result as ExternalRecord).delivery_records;
    if(includeReplay)result.terminal_request_ids=this.#session?.attentionRequestIds();
    return result;
  }
  async load(){
    if(this.#loaded)return this.snapshot();
    const saved=await loadRecord(recordPath(this.options.profile,this.options.work,this.options.id),this.options.work,this.options.cwd);
    if(saved){
      if(saved.client!==this.options.launch.client||saved.surface!=="gui")throw Error("原会话引擎或表面不一致，已保留原记录。");
      this.#record={...this.#record,...saved,state:"idle"} as ExternalRecord;
      const deliveries=this.#record.delivery_records;
      if(deliveries!==undefined&&(!Array.isArray(deliveries)||deliveries.length>256))throw Error("原外部投递记录无法核对。");
      const history=this.#record.prior_chats;
      if(history!==undefined&&(!Array.isArray(history)||Buffer.byteLength(JSON.stringify(history))>2*1024*1024))throw Error("回退记录无法核对。");
      let previousCount:number|undefined;
      for(const chat of history??[]){
        const count=chat?.delivery_count,target=chat?.boundary;
        if(!target||!terminalUuid.test(target.operation_key)||!terminalUuid.test(chat.execution_id)||
          typeof target.thread_id!=="string"||!target.thread_id||!Array.isArray(chat.messages)||
          !chat.messages.some(row=>row?.role==="user"&&row.id===target.id&&row.turn_id===target.turn_id)||
          (count===undefined?previousCount!==undefined:!Number.isSafeInteger(count)||count<(previousCount??0)||count>(deliveries?.length??0)))
          throw Error("回退记录无法核对。");
        previousCount=count;
      }
      for(const entry of deliveries??[]){
        if(!entry||typeof entry.id!=="string"||!entry.id||entry.id.length>160||!/^[a-f0-9]{64}$/.test(entry.sha256)
          ||!["prepared","written","accepted","rejected","unknown"].includes(entry.state))throw Error("原外部投递记录无法核对。");
        validateAttachments(entry.attachments);
        if(entry.generation!==undefined&&(!Number.isSafeInteger(entry.generation)||entry.generation<0))throw Error("原外部投递代次无法核对。");
        if(entry.thread_id!==undefined&&(typeof entry.thread_id!=="string"||!/^[a-zA-Z0-9_.:-]{1,255}$/.test(entry.thread_id)))throw Error("原外部投递线程无法核对。");
        if (entry.crew) {
          if (!isCrewAcpClient(saved.client) || typeof entry.crew.thread_id !== "string" || !entry.crew.thread_id ||
              (entry.crew.prompt_sha256 !== undefined && (!/^[a-f0-9]{64}$/.test(entry.crew.prompt_sha256) ||
                typeof entry.turn_id !== "string" || !entry.turn_id.startsWith("acp-turn-") || !terminalUuid.test(entry.turn_id.slice(9)))) ||
              (entry.crew.input_verified !== undefined && (entry.crew.input_verified !== true ||
                !entry.crew.prompt_sha256 || entry.state !== "accepted")) ||
              (entry.crew.source_dispatch_id !== undefined && (!dispatchIdentity.test(entry.crew.source_dispatch_id) ||
                !/^crew-mail-crew-note-[a-f0-9]{64}$/.test(entry.id) || !entry.crew.prompt_sha256 || entry.crew.report)) ||
              (entry.crew.outcome && (!entry.turn_id || entry.state !== "accepted" ||
                !["completed", "interrupted", "failed"].includes(entry.crew.outcome))))
            throw Error("原 Crew ACP 回执无法核对。");
          if (!entry.crew.outcome && !entry.crew.input_verified && entry.state !== "rejected") entry.state = "unknown";
        }
        if(entry.native_input!==undefined){
          const input=entry.native_input;
          if(!input||saved.client!=="claude-code"||!entry.selection||typeof input.session_id!=="string"||!terminalUuid.test(input.session_id)
            ||typeof input.input_id!=="string"||!terminalUuid.test(input.input_id)||typeof input.text_sha256!=="string"||!/^[a-f0-9]{64}$/.test(input.text_sha256))
            throw Error("原消息投递身份无法核对。");
        }
        if(["prepared","written"].includes(entry.state))entry.state="unknown";
      }
    }
    const previous=(saved as any)?.external_state as ExternalSessionState|undefined;
    const intent=this.#record.crew_close_intent;
    if (intent !== undefined && (!intent || !isCrewAcpClient(saved?.client) || !this.options.work ||
        !dispatchIdentity.test(intent.dispatch_id) || !terminalUuid.test(intent.runtime) ||
        intent.thread_id !== previous?.provider_session_id || !Number.isSafeInteger(intent.pid) || intent.pid < 2))
      throw Error("原 ACP 执行端关闭请求无法核对。");
    const id=previous?.id??this.options.id.replace(/^terminal-/,"");
    const restored=previous??{id:/^[a-f0-9-]{36}$/.test(id)?id:randomUUID(),generation:this.#record.generation??Date.now(),has_started:false,provider_id:this.options.launch.client,mode:"structured"};
    this.#session=this.#createSession(restored);
    this.#loaded=true;return this.snapshot();
  }
  #createSession(restored:ExternalSessionState,history=this.#record.prior_chats){
    const retiredThreads=new Set(history?.map(item=>item.boundary.thread_id));
    const pendingInputs=new Map<string,Extract<AgentSessionEvent,{type:"agent_attention"}>>();
    if(restored.provider_session_id&&retiredThreads.has(restored.provider_session_id))throw Error("当前线程已回退，未恢复原执行端。");
    return new StructuredExternalSession({profile:this.options.profile,id:restored.id,providerId:this.options.launch.client,restored,retiredThreads,checkpoint:async enginePid=>{
      if(enginePid!==undefined)await this.#lease.update(enginePid);
      await this.#save();
    },
      attention:(kind,id)=>{
        const event=agentAttention(this.snapshot(false),kind,id);
        if(event?.kind==="input")pendingInputs.set(id,event);
        else if(event)this.options.emit(event);
      },
      managedReceipt:(id,state,turn)=>{
        const entry=this.#record.delivery_records?.find(candidate=>candidate.id===id);
        if (entry?.crew && !entry.crew.outcome && state === "unknown") {
          if (!entry.crew.input_verified) entry.state = "unknown";
          return;
        }
        if(!entry?.selection||!["prepared","written"].includes(entry.state))return;
        if(state==="accepted")this.#acceptManagedInput(entry,turn);
        else {entry.state=state;entry.turn_id=turn;}
        this.#receiptRevision++;
      },managedPromptReceipt:(id,turn,outcome)=>{
        const entry = this.#record.delivery_records?.find(candidate => candidate.id === id);
        if (!entry?.crew || entry.crew.outcome || entry.turn_id && entry.turn_id !== turn ||
            this.#session?.persistent().provider_session_id !== entry.crew.thread_id) return;
        entry.state = "accepted";
        entry.turn_id = turn;
        entry.crew.outcome = outcome;
        const isNote = !!entry.crew.source_dispatch_id;
        if (isNote) entry.crew.input_verified = true;
        if (!isNote && outcome === "completed") {
          const final = this.#session.snapshot().conversation?.messages.findLast(message =>
            message.role === "assistant" && !message.channel && message.turn_id === turn);
          if (final) entry.crew.report = parseCrewReport(entry.crew.prompt_sha256 ? crewReportItem(turn) : final.id, final.text);
        }
        const work = this.options.work;
        if (work && (isNote || outcome)) {
          const thread = entry.crew.thread_id;
          queueMicrotask(() => void this.#save().then(() => {
            this.options.emit(isNote
              ? { type: "crew_messages_changed", work_ref: work, session_id: this.options.id, thread_id: thread }
              : { type: "crew_turn_ended", work_ref: work, session_id: this.options.id, thread_id: thread, turn_id: turn });
          }).catch(() => {}));
        }
      },emit:event=>{
      this.#record.updated_at=new Date().toISOString();
      const revision=this.#receiptRevision;
      const publish=()=>{
        const snapshot=this.snapshot();
        this.options.emit({type:"snapshot",snapshot});
        // 控制端收到通知时会立即用最近一次快照核验请求。
        for(const [id,input] of pendingInputs){
          pendingInputs.delete(id);
          if(input.thread_id===snapshot.thread_id&&input.generation===snapshot.generation&&snapshot.terminal_request_ids?.includes(id))this.options.emit(input);
        }
      };
      const pending=revision!==this.#savedReceiptRevision;
      if(!pending)publish();
      if(pending||!event.transient)void this.#save().then(()=>{
        if(pending&&revision===this.#receiptRevision){this.#savedReceiptRevision=revision;publish();}
      }).catch(()=>{this.#record.error="会话记录保存失败，请核对原操作。";this.options.emit({type:"snapshot",snapshot:{...this.snapshot(),state:"uncertain",error:this.#record.error}});});
    },driver:async(directory,binding,event,storage,bindStorage)=>{
      if(!this.options.machineMcpBinary)throw Error("当前制品缺少河图机器入口。");
      const command=await resolveEngine(this.options.launch.client,path.dirname(this.options.machineMcpBinary),"gui");
      const {packagedTerminalRuntime,fixedMachineDirectory,machineNodeBinary}=this.options;
      if(packagedTerminalRuntime&&fixedMachineDirectory){
        command.env={...ptyMachineEnvironment(command.env,packagedTerminalRuntime,fixedMachineDirectory),HETU_PLUGIN_NODE:machineNodeBinary};
      }
      const launch=await prepareExternalLaunch({providerId:this.options.launch.client,mode:"structured",directory,binding,mcp:this.options.machineMcpBinary,cli:path.join(path.dirname(this.options.machineMcpBinary),process.platform==="win32"?"hetu.exe":"hetu"),node:this.options.machineNodeBinary,relay:this.options.machineRelay,env:command.env,codexBinary:command.binary,binary:command.binary,expectedStorage:storage,bindStorage,installation:value=>event({type:"installation",value}),botContext:this.#record.bot_context});
      if(launch.acp?.readBotSkillListing)launch.acp.rememberBotSkillPrompt=async(original,wireText)=>{
        const displays=((this.#record as any).display_texts??={});
        const key=createHash("sha256").update(wireText).digest("hex");
        const originalKey=createHash("sha256").update(original).digest("hex");
        if(Object.hasOwn(displays,key))return;
        displays[key]=displays[originalKey]??original;
        try{await this.#save();}catch(error){delete displays[key];throw error;}
      };
      return createConversationDriver(externalProvider(this.options.launch.client).structured!.protocol,{...launch,cwd:directory,event});
    }});
  }
  #acceptManagedInput(entry:Delivery,turn?:string){
    entry.state="accepted";
    entry.turn_id=turn;
    if(entry.queued_draft||(this.#record.draft_version??0)!==entry.draft_version
      ||!isDeepStrictEqual(this.#record.gui_attachments??[],entry.attachments)
      ||(this.#record.gui_draft??this.#record.draft??"")!==entry.text)return;
    this.#record.draft=this.#record.gui_draft="";
    this.#record.gui_attachments=[];
    this.#record.context_refs=[];
    this.#record.draft_version=(entry.draft_version??0)+1;
  }
  async start(){
    if(this.#stopping)throw Error("外部会话正在停止，请等待原操作。");
    if(this.#starting)return this.#starting;
    const pending=this.#start();
    this.#starting=pending;
    try { await pending; }
    finally { if(this.#starting===pending)this.#starting=undefined; }
    const snapshot=this.snapshot();
    if(snapshot.crew_delivery_ready)this.options.emit({type:"snapshot",snapshot});
    return snapshot;
  }
  async #start(){
    await this.load();
    if(this.#session!.snapshot(false).connected){
      if(this.#record.crew_close_intent)throw Error("原 ACP 执行端退出待核对。");
      return this.snapshot();
    }
    if(!this.#held){await this.#lease.acquire();this.#held=true;}
    try{
      const intent=this.#record.crew_close_intent;
      if (intent) {
        if (!originalChildExited(intent.pid)) throw Error("原 ACP 执行端退出待核对。");
        const {dispatch_id,runtime,thread_id}=intent;
        this.#record.crew_resource_receipt={dispatch_id,runtime,thread_id,released_at:new Date().toISOString()};
        delete this.#record.crew_close_intent;
        await this.#save(true);
      }
      await mkdir(this.options.cwd,{recursive:true,mode:0o700});await this.#save();
      const persistent=this.#session!.persistent();
      const recordProcess=await this.options.reserveRuntimeProcess?.();
      try { await this.#session!.request(persistent.has_started?"reconnect":"start",{},this.#binding()); }
      finally { await recordProcess?.(this.#session!.persistent().process_id); }
      if(this.#imageCapability())this.#record.image_attachments=true;
      else delete this.#record.image_attachments;
      await this.#lease.update(this.#session!.persistent().process_id);
      const fixed={model:this.#record.model,effort:this.#record.reasoning_effort};
      if(fixed.model)await this.requestExternal("model",{model_id:fixed.model});
      if(fixed.effort)await this.requestExternal("effort",{effort_id:fixed.effort});
      if(isCrewAcpClient(this.#record.client)&&this.options.work&&!this.#record.bot_context)this.#crewRuntime=randomUUID();
      await this.#save();return this.recover();
    }catch(error){await this.#session!.close();await this.#lease.release();this.#held=false;this.#record.error=(error as Error).message;await this.#save();throw error;}
  }
  async portableRewind(target:RewindBoundary,check:()=>void){
    await this.load();await check();
    if(typeof target.operation_key!=="string"||!terminalUuid.test(target.operation_key)||
      Object.keys(target).some(key=>!["generation","thread_id","turn_id","history_revision","draft_version","id","operation_key"].includes(key)))throw Error("回退参数无效。");
    const snapshot=this.snapshot(),history=snapshot.prior_chats??[];
    const prior=history.find(item=>item.boundary.operation_key===target.operation_key);
    if(prior){
      if(!isDeepStrictEqual(prior.boundary,target))throw Error("原回退操作不能更换消息。");
      return snapshot;
    }
    const draft=rewindDraft(snapshot,target),old=this.#session!,state=old.persistent();
    if(!draft||Buffer.byteLength(draft)>65536||!this.#held||this.#starting||this.#stopping||this.#protocolRequests||
      !state.process_id||state.pending_rewind||state.pending_background_stops?.length||
      this.#record.delivery_records?.some(entry=>entry.crew||["prepared","written","unknown"].includes(entry.state)))
      throw Error("请核对原消息、草稿和执行状态后再回退。");
    const archive=[...history,{boundary:structuredClone(target),execution_id:state.id,delivery_count:this.#record.delivery_records?.length??0,messages:snapshot.messages,tools:snapshot.tools}];
    if(Buffer.byteLength(JSON.stringify(archive))>2*1024*1024)throw Error("回退记录超过预算，请从回复接续到新聊天。");
    this.#stopping=true;
    try{
      await old.close();
      if(!originalChildExited(state.process_id))throw Error("原进程尚未退出，未回退。");
      await this.#saving;await check();
      const next=this.#createSession({id:randomUUID(),generation:state.generation,has_started:false,provider_id:this.options.launch.client,mode:"structured",storage_binding:state.storage_binding},archive);
      const previous=this.#record;
      this.#record={...previous,prior_chats:archive,thread_id:undefined,messages:[],tools:[],draft,gui_draft:draft,draft_version:target.draft_version+1,updated_at:new Date().toISOString()};
      this.#session=next;
      try{await this.#save(true);}catch(error){this.#session=old;this.#record=previous;throw error;}
    }finally{this.#stopping=false;}
    this.options.emit({type:"snapshot",snapshot:this.snapshot()});
    try{return await this.start();}
    catch(error){
      const snapshot=this.snapshot();
      snapshot.error=`回退已保存，草稿未发送。新会话连接失败。${(error as Error).message}`;
      this.options.emit({type:"snapshot",snapshot});
      return snapshot;
    }
  }
  async requestExternal(method:TerminalMethod,input:Record<string,unknown>={}){
    await this.load();const raw=this.#session!.snapshot(false);
    if(this.#stopping||this.#record.crew_close_intent)
      throw Object.assign(Error("外部会话正在停止，原输入已保留。"),{notSent:true});
    if(input.generation!==undefined&&input.generation!==raw.generation)throw Error("旧会话代次未执行。");
    const {generation:_,session_id:__,...fields}=input;
    if(method==="compact"&&fields.idle_compact_at!==undefined){
      const record=this.#record;
      if(!this.#held||this.#starting||this.#protocolRequests||record.draft||record.gui_draft||record.gui_attachments?.length||
        record.context_refs?.length||record.gui_skill_refs?.length||pendingChatDrafts(record,this.#chatDelivery).length||
        record.delivery_records?.some(row=>["prepared","written","unknown"].includes(row.state)))
        throw Error("会话已有待处理内容，已取消预约压缩。");
    }
    this.#protocolRequests++;
    try {
      const value=await this.#session!.request(method,{...fields,session_id:raw.session_id,generation:raw.generation});
      if(method==="model"){this.#record.model=value.conversation?.model??String(input.model_id);this.#record.reasoning_effort=value.conversation?.effort;}
      if(method==="effort")this.#record.reasoning_effort=String(input.effort_id);
      await this.#save();return value;
    } finally {
      this.#protocolRequests--;
      const snapshot=this.snapshot();
      if(snapshot.crew_delivery_ready)this.options.emit({type:"snapshot",snapshot});
    }
  }
  async reportedSkillPage(input: {offset?:number;limit?:number;catalog_revision?:number}) {
    const raw = this.#session?.snapshot(false);
    const scope = {session_id:this.options.id,generation:raw?.generation??0,skill_identity:"reported"};
    const catalog = this.#session?.reportedSkills();
    if (input.catalog_revision !== undefined && input.catalog_revision !== catalog?.revision)
      throw Error("原技能目录已变化，请从首项重新读取。");
    if (!catalog?.skills) return {...scope,state:"awaiting-report"};
    const {offset=0,limit=32} = input;
    if (!Number.isSafeInteger(offset) || offset<0 || offset>catalog.skills.length ||
        !Number.isSafeInteger(limit) || limit<1 || limit>64)
      throw Error("技能目录分页范围无效。");
    const skills = [];
    let bytes = 0;
    for (const skill of catalog.skills.slice(offset,offset+limit)) {
      bytes += Buffer.byteLength(JSON.stringify(skill))+1;
      if (bytes > 12000) break;
      skills.push(skill);
    }
    const end = offset+skills.length;
    return {...scope,state:"ready",revision:catalog.revision,skills,total:catalog.skills.length,
      next_offset:end<catalog.skills.length ? end : null};
  }
  async command(input:{command_name:string;command_arguments:string;command_revision:number;generation:number;attempt_id:string;draft_version?:number}){
    await this.load();
    const current=this.snapshot(),catalog=current.external?.command_catalog,command=catalog?.commands.find(command=>command.name===input.command_name);
    if(current.generation!==input.generation)throw Error("原会话代次已变化，原命令未发送。");
    if(!catalog?.reported||catalog.revision!==input.command_revision||!command)throw Error("提供方命令目录已变化，原命令未发送，请重新选择。");
    const text=externalCommandText(command,input.command_arguments);
    return this.send(text,text,{attempt_id:input.attempt_id,draft_version:input.draft_version,command:{command_name:input.command_name,command_arguments:input.command_arguments,command_revision:input.command_revision,generation:input.generation}});
  }
  async commandOperation(attempt:string){
    await this.load();if(typeof attempt!=="string"||!attempt||attempt.length>160)throw Error("原命令投递身份无效。");
    const record=this.#record.delivery_records?.find(record=>record.id===attempt);
    return {state:record?.state??"not_found",snapshot:this.snapshot()};
  }
  async send(text:string,displayText=text,options:{attempt_id?:string;model?:string;reasoning_effort?:string;context_refs?:AgentContextRef[];draft_version?:number;attachments?:SessionAttachment[];queued_draft?:boolean;require_receipt?:boolean;dispatch_guard?:()=>void;command?:{command_name:string;command_arguments:string;command_revision:number;generation:number}}={}){
    await this.load();
    const attempt=options.attempt_id??randomUUID();
    if(typeof attempt!=="string"||!attempt||attempt.length>160||/[\x00-\x1f\x7f]/.test(attempt))throw Error("原投递身份无效。");
    const deliveries=this.#record.delivery_records??=[];
    const prior=deliveries.find(value=>value.id===attempt);
    const attachments=options.command?[]:validateAttachments(options.attachments??prior?.attachments??this.#record.gui_attachments);
    if(!text.trim()&&!attachments.length||Buffer.byteLength(text)>65536)throw Error("发送内容为空或超过预算。");
    const original=prior?.selection;
    const selection={
      model:options.model??(original?original.model:this.#record.model),
      effort:options.reasoning_effort??(original?original.effort:this.#record.reasoning_effort),
      refs:options.context_refs??(original?original.refs:this.#record.context_refs),
    };
    const digest=createHash("sha256").update(JSON.stringify({text,...selection,...(options.command?{command:options.command}:{}),...(attachments.length?{attachments,displayText}:{})})).digest("hex");
    if(prior){if(prior.sha256!==digest)throw Error("原发送身份不能更换内容或配置。");return this.snapshot();}
    if(options.command&&this.#record.gui_attachments?.length)throw Object.assign(Error("请先移除图片，再执行原生命令。"),{notSent:true});
    if(options.command&&options.command.generation!==this.snapshot(false).generation)throw Error("原命令执行端已变化，未发送。");
    if(options.draft_version!==undefined&&options.draft_version!==(this.#record.draft_version??0))throw Error("草稿已变化，旧请求未发送。");
    const sentDraftVersion=this.#record.draft_version??0;
    if(deliveries.some(value=>["prepared","written","unknown"].includes(value.state)))throw Error("原发送结果待核对，不换键重发。");
    if(deliveries.length>=256)throw Error("发送恢复记录已达预算，请保留原会话后继续。");
    await this.start();
    if(attachments.length&&!this.#imageCapability())throw Object.assign(Error("当前提供方未声明支持图片，原草稿保持。"),{notSent:true});
    const generation=this.snapshot(false).generation;
    const images=attachments.length?await this.#attachments().managedImages(this.#attachmentOwner(),attachments).catch(error=>{
      throw Object.assign(error,{notSent:true});
    }):[];
    const verifyDelivery=(reserved?:Delivery)=>{
      if(this.#stopping||this.#record.crew_close_intent||this.snapshot(false).generation!==generation||!options.queued_draft&&(this.#record.draft_version??0)!==sentDraftVersion
        ||(!reserved&&deliveries.length>=256)||deliveries.some(value=>value!==reserved&&(value.id===attempt||["prepared","written","unknown"].includes(value.state))))
        throw Object.assign(Error("发送前原会话或草稿已变化，未发送。"),{notSent:true});
    };
    try{if(options.dispatch_guard)await options.dispatch_guard();}catch(error){throw Object.assign(error as Error,{notSent:true});}
    verifyDelivery();
    if (options.queued_draft) {
      this.#record.thread_id = this.snapshot(false).thread_id;
      bindChatQueueThread(this.#record,pendingChatDrafts(this.#record,this.#chatDelivery),attempt);
    }
    const displays=((this.#record as any).display_texts??={});if(!images.length)displays[createHash("sha256").update(text).digest("hex")]=displayText;
    const providerSessionId=this.#session!.persistent().provider_session_id;
    const managed=!options.command;
    const plain=managed&&!images.length&&!options.queued_draft&&!options.require_receipt;
    const native=managed&&this.options.launch.client==="claude-code"&&providerSessionId
      ?{session_id:providerSessionId,input_id:randomUUID(),text_sha256:createHash("sha256").update(text).digest("hex")}:undefined;
    const pending:Delivery={id:attempt,sha256:digest,state:"prepared"};
    if(plain)pending.plain=true;
    if(managed)Object.assign(pending,{thread_id:providerSessionId,generation,attachments,text:displayText,at:new Date().toISOString(),selection});
    if(options.queued_draft)pending.queued_draft=true;
    else if(managed)pending.draft_version=sentDraftVersion;
    if(native)pending.native_input=native;
    deliveries.push(pending);
    try{await this.#save();}catch(error){deliveries.pop();throw error;}
    try{
      if(options.model)await this.requestExternal("model",{model_id:options.model});
      if(options.reasoning_effort)await this.requestExternal("effort",{effort_id:options.reasoning_effort});
      try{if(options.dispatch_guard)await options.dispatch_guard();}catch(error){throw Object.assign(error as Error,{notSent:true});}
      verifyDelivery(pending);
      if(managed){
        const raw=this.#session!.snapshot(false);
        const inputId=native?.input_id??(plain?randomUUID():options.queued_draft||options.require_receipt?attempt:undefined);
        await this.#session!.request("send",{data:text,attachments:images,session_id:raw.session_id,generation:raw.generation},undefined,{id:attempt,inputId,plain});
        if(pending.state==="prepared")pending.state="written";
        await this.#save();
        if(this.#receiptRevision!==this.#savedReceiptRevision)await this.#saving;
      }else{
        await this.requestExternal("command",options.command);
        pending.state="accepted";await this.#save();
        if((this.#record.draft_version??0)===sentDraftVersion)await this.updateDraft("",[]);
      }
      // 协议事件可能早于投递回执；持久化受理后发布最终快照，解除原待核对状态。
      const completed=this.snapshot();this.options.emit({type:"snapshot",snapshot:completed});return completed;
    }catch(error){if(pending.state!=="accepted")pending.state=(error as {notSent?:boolean}).notSent?"rejected":"unknown";await this.#save();throw error;}
  }
  async sendCrewTask(input: { worker: CrewSession; dispatch_id: string; task: string }, check: () => void) {
    const text = input.task + crewReportInstruction + '\n最终回复只输出一个 JSON 对象，例如 {"outcome":"succeeded","summary":"实际结果"}。';
    return this.#sendCrewPrompt(input.worker, input.dispatch_id, text, crewDigest([input.worker, text]), check);
  }
  async sendCrewNote(recipient: CrewSession, dispatchId: string, note: CrewNote, check: () => void) {
    if (!dispatchIdentity.test(dispatchId) || !crewNoteId(note.id)) throw Error("原 Crew 消息标识无效。");
    const text = "河图 Crew 消息。请按原任务上下文处理。\n" +
      JSON.stringify({ id: note.id, title: note.title, text: note.text,
        question: note.question, for_question: note.for_question, question_summary: note.question_summary });
    return this.#sendCrewPrompt(recipient, crewMessageAttempt(note.id), text, noteDigest(recipient, dispatchId, note), check, dispatchId);
  }
  #canReceiveCrew(except?: Delivery) {
    const raw = this.#session?.snapshot(false), record = this.#record;
    return isCrewAcpClient(record.client) && !!record.work_ref && this.#held && !this.#starting &&
      !this.#stopping && !this.#protocolRequests && !record.crew_close_intent &&
      raw?.connected && raw.program_state === "idle" && !!raw.provider_session_id &&
      !record.bot_context && !record.draft && !record.gui_draft && !record.context_refs?.length &&
      !record.gui_attachments?.length && !record.gui_skill_refs?.length &&
      !(record.delivery_records ?? []).some(entry => entry !== except && ["prepared", "written", "unknown"].includes(entry.state));
  }
  async #sendCrewPrompt(worker: CrewSession, id: string, text: string, sha256: string, check: () => void, dispatchId?: string) {
    await this.load();
    const deliveries = this.#record.delivery_records ??= [];
    const prior = deliveries.find(value => value.id === id);
    if (prior) {
      if (!prior.crew || prior.crew.source_dispatch_id !== dispatchId || prior.sha256 !== sha256)
        throw Error("原 Crew 投递键对应另一项操作。");
      return;
    }
    const verify = (prepared?: Delivery) => {
      try {
        const raw = this.#session!.snapshot(false);
        if (deliveries.some(item=>item!==prepared&&item.id===id) || !this.#canReceiveCrew(prepared) || this.options.id !== worker.session_id ||
            raw.provider_session_id !== worker.thread_id || raw.generation !== worker.generation)
          throw Error("执行聊天、输入权或草稿已变化。");
      } catch (error) { throw Object.assign(error as Error, { notSent: true }); }
    };
    try { await check(); verify(); }
    catch(error){throw Object.assign(error as Error,{notSent:true});}
    if (deliveries.length >= 256)
      throw Object.assign(Error("请先核对原聊天的待处理投递。"), { notSent: true });
    const turn = "acp-turn-" + randomUUID();
    const prompt = text + crewPromptMarker + turn;
    const entry: Delivery = { id, sha256, state: "prepared", turn_id: turn,
      crew: { thread_id: worker.thread_id, prompt_sha256: createHash("sha256").update(prompt).digest("hex"),
        ...(dispatchId ? { source_dispatch_id: dispatchId } : {}) } };
    deliveries.push(entry);
    try { await this.#save(); }
    catch (error) { entry.state = "unknown"; throw error; }
    const raw = this.#session!.snapshot(false);
    try { await check(); verify(entry); }
    catch (error) {
      if (dispatchId) deliveries.splice(deliveries.indexOf(entry), 1);
      else entry.state = "rejected";
      await this.#save();
      throw Object.assign(error as Error,{notSent:true});
    }
    try {
      await this.#session!.request("send", { data: prompt, session_id: raw.session_id, generation: raw.generation },
        undefined, { id: entry.id, prompt: true, inputId: turn });
      if (entry.state === "prepared") entry.state = "written";
    } catch (error) {
      if (!entry.crew?.outcome && !entry.crew?.input_verified) entry.state = "unknown";
      throw error;
    } finally { await this.#save(); }
  }
  async crewReceipt(threadId: string, dispatchId: string) {
    await this.load();
    await this.#saving;
    const entry = this.#record.delivery_records?.find(value => value.id === dispatchId && value.crew?.thread_id === threadId);
    if (!entry?.crew || entry.crew.source_dispatch_id) return;
    return {
      transfer: entry.state, turn_id: entry.state === "accepted" ? entry.turn_id : undefined, outcome: entry.crew.outcome,
      report: entry.crew.report,
      running: !!entry.turn_id && !entry.crew.outcome && entry.state === "accepted" &&
        this.#session?.hasManagedPrompt(dispatchId, entry.turn_id) === true,
    };
  }
  async stopCrewTask(worker: CrewSession, dispatchId: string, turn: string, check: () => void) {
    await this.load();
    try {
      await check();
      const value = this.snapshot();
      if (value.thread_id !== worker.thread_id || value.generation !== worker.generation ||
          !this.#session?.hasManagedPrompt(dispatchId, turn)) throw Error("原执行轮次已变化。");
    } catch (error) { throw Object.assign(error as Error, { notSent: true }); }
    await this.requestExternal("interrupt", { generation: worker.generation });
  }
  async releaseCrewResource(input: CrewResourceScope, authorize: () => void | Promise<void>) {
    await this.load();
    const { worker, dispatch_id, runtime, turn_id, idle_turn, idle_since, stop_running } = input;
    const prior = this.#record.crew_resource_receipt;
    if (prior?.dispatch_id === dispatch_id && prior.runtime === runtime && prior.thread_id === worker.thread_id) return prior;
    const verify = () => {
      const raw = this.#session!.snapshot(false);
      const rest = this.#session!.crewIdleSince();
      const pending = this.#record.delivery_records ?? [];
      const dispatch = pending.find(entry => entry.id === dispatch_id);
      const live = stop_running
        ? ["working", "blocked"].includes(raw.program_state ?? "") && this.#session!.hasManagedPrompt(dispatch_id, turn_id)
        : raw.program_state === "idle" && !!dispatch?.crew?.outcome;
      const pid = this.#session!.persistent().process_id;
      if (!isCrewAcpClient(this.#record.client) || !this.options.work || this.#record.bot_context ||
          !this.#held || !raw.connected || this.#starting || this.#stopping || this.#protocolRequests ||
          this.#record.crew_close_intent ||
          !pid || pid < 2 || !live || this.#crewRuntime !== runtime || this.options.id !== worker.session_id ||
          raw.provider_session_id !== worker.thread_id || raw.generation !== worker.generation ||
          dispatch?.crew?.thread_id !== worker.thread_id || dispatch.turn_id !== turn_id || dispatch.state !== "accepted" ||
          (idle_turn && (rest?.turn_id !== idle_turn || rest.since !== idle_since)) ||
          this.#record.draft || this.#record.gui_draft || this.#record.context_refs?.length ||
          this.#record.gui_attachments?.length || this.#record.gui_skill_refs?.length ||
          pending.some(entry => entry !== dispatch && ["prepared","written","unknown"].includes(entry.state)))
        throw Error("原 ACP 执行端有新活动或未保存的输入，已保留会话。");
      return pid;
    };
    let pid: number;
    try {
      verify();
      await authorize();
      pid=verify();
    } catch (error) { throw Object.assign(error as Error,{notSent:true}); }
    this.#stopping=true;
    const reference={dispatch_id,runtime,thread_id:worker.thread_id};
    this.#record.crew_close_intent={...reference,pid};
    try {
      await this.#save(true);
      await this.#session!.close();
      for(let check=0;check<30&&!originalChildExited(pid);check++) await delay(50);
      if(!originalChildExited(pid))throw Error("原 ACP 执行进程退出待核对。");
      const receipt={...reference,released_at:new Date().toISOString()};
      this.#record.crew_resource_receipt=receipt;
      delete this.#record.crew_close_intent;
      await this.#save(true);
      await this.#lease.release();
      this.#held=false;
      this.#crewRuntime=undefined;
      return receipt;
    } finally {
      this.#stopping=false;
      this.options.emit({type:"snapshot",snapshot:this.snapshot()});
    }
  }
  #chatDelivery = (id: string) => this.#record.delivery_records?.find(entry => entry.id === id)?.state;

  async chatQueue(command: ChatQueueCommand, check: () => void = () => {}) {
    await this.load();
    if (this.#stopping) throw Error("请等待原会话完成关闭。");
    await check();
    this.#record.thread_id = this.snapshot(false).thread_id;
    updateChatQueue(this.#record, command, this.#chatDelivery);
    await this.#save();
    const snapshot = this.snapshot();
    this.options.emit({type:"snapshot",snapshot});
    return snapshot;
  }
  async updateDraft(text:string,refs?:AgentContextRef[],expected?:{surface?:AgentSurface;draft_version?:number;generation?:number;attachments?:SessionAttachment[]}){
    await this.load();if(typeof text!=="string"||text.length>512000)throw Error("草稿超过预算。");
    if(expected?.generation!==undefined&&expected.generation!==this.snapshot().generation||expected?.surface!==undefined&&expected.surface!=="gui")throw Error("旧表面草稿未覆盖当前会话。");
    if(expected?.draft_version!==undefined&&expected.draft_version!==(this.#record.draft_version??0))throw Error("原草稿已变化，没有放入旧建议。");
    const attachments=expected?.attachments===undefined?undefined:validateAttachments(expected.attachments);
    const nextRefs=refs===undefined?undefined:validateContextRefs(refs);
    const version=this.#record.draft_version??0,generation=this.snapshot(false).generation;
    if(attachments?.length){
      if(!this.#imageCapability()&&attachments.some(ref=>!this.#record.gui_attachments?.some(saved=>isDeepStrictEqual(ref,saved))))
        throw Error("当前提供方未声明支持图片，原草稿保持。");
      await this.#attachments().managedImages(this.#attachmentOwner(),attachments);
      if(this.snapshot(false).generation!==generation||(this.#record.draft_version??0)!==version)throw Error("核对图片期间原会话或草稿已变化。");
    }
    if(this.#stopping)throw Error("外部会话正在关闭，草稿尚未保存。");
    this.#record.draft=text;this.#record.gui_draft=text;this.#record.draft_version=version+1;
    if(attachments)this.#record.gui_attachments=attachments;
    if(nextRefs)this.#record.context_refs=nextRefs;
    await this.#save();
    const snapshot=this.snapshot();
    if(isCrewAcpClient(snapshot.client))this.options.emit({type:"snapshot",snapshot});
    return snapshot;
  }
  async insertDraft(text:string,check=()=>{}){await this.start();await check();return this.updateDraft(text);}
  async attachContext(reference:AgentContextRef,expected:{generation?:number},check=()=>{}){await check();if(expected.generation!==undefined&&expected.generation!==this.snapshot().generation)throw Error("旧会话不能附加上下文。");const refs=validateContextRefs([...(this.#record.context_refs??[]),reference]);return this.updateDraft(this.#record.draft??"",refs,expected);}
  async removeContext(reference:Record<string,unknown>,expected:{generation?:number}){return this.updateDraft(this.#record.draft??"",(this.#record.context_refs??[]).filter(value=>!isDeepStrictEqual(value.reference,reference)),expected);}
  async pasteDraft():Promise<SessionSnapshot>{throw Error("当前会话使用聊天输入。");}
  async respond(id:string|number,result:unknown,generation?:number){
    const request=this.snapshot().external?.approvals.find(value=>value.id===String(id));
    if(!request||typeof result!=="string"||!request.options.some(option=>option.id===result))throw Error("请回答原会话的当前权限选项。");
    await this.requestExternal("approve",{approval_id:String(id),option_id:result,generation});
  }
  async models(){return {data:(this.snapshot().external?.models??[]).map(model=>({model:model.id,displayName:model.label,supportedReasoningEfforts:(model.efforts??[]).map(effort=>({reasoningEffort:effort.id}))}))};}
  async readTools(){await this.load();return readSessionToolReceipts(externalSessionDirectory(this.options.profile,this.#binding(),this.#session!.persistent().id,this.options.launch.client));}
  async rename(title:string){if(typeof title!=="string"||title.length>100||!title.trim()&&!this.#record.original_title)throw Error("会话名称需为1～100字。");if(title.trim()){this.#record.original_title??=this.#record.title;this.#record.title=title.trim();}else{this.#record.title=this.#record.original_title;delete this.#record.original_title;}await this.#save();return this.snapshot();}
  async switchSurface(surface:AgentSurface){if(surface!=="gui")throw Error("此协议未提供共享PTY连接，请创建独立终端会话。");return this.snapshot();}
  terminalInput():never{throw Error("当前会话没有PTY输入。");}
  terminalResize():never{throw Error("当前会话没有PTY尺寸。");}
  async interrupt(){await this.requestExternal("interrupt");return this.snapshot();}
  async recoverDelivery(id:string){
    await this.load();
    const records=this.#record.delivery_records??[];
    const index=records.findIndex(row=>row.id===id),entry=records[index];
    if(!entry?.selection||entry.crew)return;
    const matches=(row:SessionSnapshot["messages"][number])=>row.role==="user"&&row.id===id&&row.turn_id===entry.turn_id&&row.delivery===entry.state;
    const archive=this.#record.prior_chats?.find(chat=>chat.delivery_count===undefined?chat.messages.some(matches):index<chat.delivery_count);
    const snapshot=archive?undefined:await this.recover();
    const thread=archive?.boundary.thread_id??snapshot?.thread_id;
    if(entry.thread_id!==undefined){
      if(entry.thread_id!==thread||!archive&&thread!==this.#session!.persistent().provider_session_id)return;
    }else if(!(archive??snapshot)?.messages.some(matches))return;
    if(entry.state==="rejected")return {state:"rejected" as const};
    if(entry.state==="accepted"&&typeof entry.turn_id==="string"&&/^[a-zA-Z0-9_.:-]{1,255}$/.test(entry.turn_id))
      return {state:"accepted" as const,turn_id:entry.turn_id,snapshot,thread_id:thread,generation:entry.generation};
  }
  async recover(){
    await this.load();
    if (this.#held && this.#session!.snapshot(false).connected) {
      for (const entry of this.#record.delivery_records ?? []) {
        const crew = entry.crew;
        if (!crew?.prompt_sha256 || crew.outcome || entry.state === "rejected" || !entry.turn_id) continue;
        const receipt = await this.#session!.readCrewPrompt(crew.thread_id, crew.prompt_sha256);
        if (!receipt || !this.#held || crew.outcome ||
            this.#session!.persistent().provider_session_id !== crew.thread_id) continue;
        if (crew.input_verified && !receipt.completed) continue;
        entry.state = "accepted";
        crew.input_verified = true;
        if (receipt.completed) {
          crew.outcome = "completed";
          if (receipt.report && !crew.source_dispatch_id) crew.report = { ...receipt.report, item_id: crewReportItem(entry.turn_id) };
        }
        await this.#save();
      }
    }
    const entry=this.#record.delivery_records?.find(candidate=>candidate.state==="unknown"&&candidate.native_input);
    if(!this.#held||!entry?.native_input)return this.snapshot();
    const input=entry.native_input;
    const confirmed=await this.#session!.confirmManagedInput(input.session_id,input.input_id,input.text_sha256,entry.attachments??[]).catch(()=>false);
    if(!confirmed||!this.#held||entry.state!=="unknown")return this.snapshot();
    this.#acceptManagedInput(entry,input.input_id);
    await this.#save();
    const snapshot=this.snapshot();
    this.options.emit({type:"snapshot",snapshot});
    return snapshot;
  }
  get holdsSessionLease(){return this.#held;}
  async stop(){
    if(this.#stopping)throw Error("外部会话正在停止，请等待原操作。");
    this.#stopping=true;
    try {
      if(this.#starting)await this.#starting.catch(()=>{});
      await this.load();
      await this.#session!.close();
      await this.#save();
      if(this.#held){await this.#lease.release();this.#held=false;}
      const snapshot=this.snapshot();
      if(isCrewAcpClient(snapshot.client))this.options.emit({type:"snapshot",snapshot});
      return snapshot;
    } finally { this.#stopping=false; }
  }
  async #save(flush=false){
    const rendered=this.snapshot();
    this.#record.messages=rendered.messages;
    this.#record.tools=rendered.tools;
    this.#record.thread_id=rendered.thread_id;
    this.#record.queued_drafts=rendered.queued_drafts?.length?rendered.queued_drafts:undefined;
    const persistent=this.#session?.persistent();
    if(persistent?.process_id){
      const start=this.#lease.engineTime(persistent.process_id);
      if(start)persistent.process_start=start;
    }
    const value=structuredClone({...this.#record,external_state:persistent,input_generation:persistent?.generation??0,schema_version:1 as const,cwd:this.options.cwd});
    const write=()=>this.#attachments().publishSession(recordPath(this.options.profile,this.options.work,this.options.id),value,flush);
    this.#saving=this.#saving.then(write,write);
    await this.#saving;
  }
}
