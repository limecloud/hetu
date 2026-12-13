import {createServer} from "node:net";
import {randomBytes,randomUUID,createHash,timingSafeEqual} from "node:crypto";
import {mkdir,readFile,open,realpath,rm,unlink,lstat,readdir,writeFile} from "node:fs/promises";
import {readMachineRecord} from "./machine-record.ts";
import {constants,existsSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import type {WorkRef} from "@hetu/plugin-sdk";
import type {AgentAttentionTarget,AgentSessionEvent,AgentTool,SessionSnapshot,SessionLaunch} from "../../agent-session-contract.ts";
import {AgentSessions} from "./session-manager.ts";
import {CrewService} from "./crew-service.ts";
import {ExternalAgentSession} from "./external-agent-session.ts";
import {ProcessSession} from "./process-session.ts";
import {CodexSession} from "./codex-session.ts";
import {validateSkillRefs} from "../../shared/agent-skills.ts";
import {clipSessionText} from "../../shared/external-message.ts";
import {discoverEngines,validEngineId} from "./engines.ts";
import {atomicJson,recordPath} from "./session-storage.ts";
import {externalProvider} from "../../shared/external-ai.ts";
import {connectorKind} from "../../shared/bot-background.ts";
import {isDeepStrictEqual} from "node:util";
import {validBotContext} from "./bot-context.ts";
import {validateLaunchChoices} from "../../shared/agent-model.ts";
import {CODEX_COMMAND_REVISION,codexExecutableCommands} from "../../shared/codex-conversation.ts";
import {SessionAttachments,startAttachmentSweeps} from "./session-attachments.ts";
import {AppServer} from "../rpc.ts";
import {machineRuntimeActivity,reclaimMachineRuntimes,terminalReleases} from "./machine-runtime-recovery.ts";
import {fixedRuntimeName} from "./pty-host-protocol.ts";
import {validAttachmentOwner,validateAttachments} from "../../shared/session-attachments.ts";

const hash=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const states=new Set(["dispatching","succeeded","rejected","unknown"]);
const identity=(value:unknown)=>typeof value==="string"&&/^(codex|terminal)-[a-zA-Z0-9-]{16,64}$/.test(value);
const compact=(value:SessionSnapshot)=>({session_id:value.session_id,generation:value.generation??0,client:value.client,surface:value.surface,state:value.state,thread_id:value.thread_id,work_ref:value.work_ref??null,model:value.model,model_provider:value.model_provider,reasoning_effort:value.reasoning_effort,service_tier:value.service_tier,permission_mode:value.bot_context?.permission_mode,bot_context:value.bot_context,...(value.bot_context?.background_run?{execution_restriction:value.bot_context.background_run.kind==="look-around"?"look-around":"reply-only",background_failure:value.background_failure}:{}),bot_tools:value.bot_tools,bot_skills:value.bot_skills,forked_from:value.forked_from,fork_operation:value.fork_operation,terminal_sequence:value.terminal_sequence,terminal_connected:value.terminal_connected,draft_available:!!value.draft,work_completion_authority:false});
const crewResourceActions = {
  crew_keep_open: "keep", crew_release: "release-kept", crew_resource_status: "observe",
} as const;
type BotAttention = Extract<AgentSessionEvent, {type:"agent_attention"}>;

/** 私密机器宿主复用现有会话管理器；不拥有作品事实，不自行运行模型轮次。 */
export class SessionMachine {
  #sessions:AgentSessions;
  #crew:CrewService;
  #queue=Promise.resolve();
  #botAttention: { at: number; event: BotAttention }[] = [];
  private options:{profile:string;bin:string;directory:string;client:string};
  constructor(options:{profile:string;bin:string;directory:string;client:string;crewAutoCloseEnabled?:()=>Promise<boolean>;runCrewLifecycle?:(operation:()=>Promise<void>)=>Promise<void>}){this.options=options;
    const suffix=process.platform==="win32"?".exe":"",dist=path.dirname(fileURLToPath(import.meta.url));
    const ptyHostScript=path.join(dist,"agent-pty-host.cjs");
    const structuredHostScript=path.join(dist,"agent-codex-desktop.cjs");
    this.#sessions=new AgentSessions({profile:options.profile,machineDirectory:options.directory,machineMcpBinary:path.join(options.bin,"hetu-mcp"+suffix),machineNodeBinary:process.env.HETU_PLUGIN_NODE??process.execPath,machineRelay:path.join(dist,"agent-mcp-relay.mjs"),engineGuard:path.join(dist,"agent-engine-guard.mjs"),...(existsSync(ptyHostScript)?{ptyHostScript}:{}),crewAutoCloseEnabled:options.crewAutoCloseEnabled,runCrewLifecycle:options.runCrewLifecycle,emit:event=>{
      if (event.type !== "agent_attention" || !event.bot_id) return;
      this.#botAttention.push({ at: Date.now(), event });
      if (this.#botAttention.length > 64) this.#botAttention.shift();
    },...(["darwin","linux"].includes(process.platform)&&existsSync(structuredHostScript)?{structuredHostScript}:{})});
    this.#crew=this.#sessions.crew;
  }
  get connected(){return this.#sessions.connected;}
  async runtimeTerminals(runtime: string) {
    const terminals = this.#sessions.runtimeTerminals();
    if (!terminals) return;
    const releases = await terminalReleases(this.options.profile, runtime, terminals);
    if (isDeepStrictEqual(terminals, this.#sessions.runtimeTerminals())) return releases;
  }
  async restoreCrewLifecycle(){await this.#crew.restoreAutoClose();}
  async #json(file:string,budget=1024*1024){
    const before=constants.O_NOFOLLOW===undefined?await lstat(file):undefined;
    if(before&&(!before.isFile()||before.isSymbolicLink()||before.nlink>1||before.size>budget))throw Error("机器恢复记录不是有界普通文件。");
    const handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
    try{
      if(before){const current=await handle.stat();if(before.dev!==current.dev||before.ino!==current.ino)throw Error("机器恢复记录读取期间发生变化，请重新读取原记录。");}
      return await readMachineRecord(handle,budget);
    }finally{await handle.close();}
  }
  async #describe(id:unknown){if(!identity(id))throw Error("会话身份无效。");const value=await this.#json(recordPath(this.options.profile,undefined,id as string),8*1024*1024);if(value.session_id!==id||!validEngineId(value.client))throw Error("会话记录与原身份不符。");return value;}
  request(input:Record<string,any>){
    if (input.method === "bot_attention") return Promise.resolve({
      activity:this.#sessions.botActivity(),
      events: this.#botAttention.filter(({event}) => event.kind === "input"
        ? this.#sessions.hasNotificationRequest(event, event.id) : this.#sessions.matchesNotification(event)),
    });
    if (input.method === "bot_attention_target") {
      const target = input.target as AgentAttentionTarget | undefined;
      const current = !!target?.bot_id && (target.request_id === undefined
        ? this.#sessions.matchesNotification(target)
        : this.#sessions.hasNotificationRequest(target, target.request_id));
      return Promise.resolve({ current });
    }
    const run=this.#queue.then(()=>this.#request(input));this.#queue=run.then(()=>{},()=>{});return run;
  }
  async #request(input:Record<string,any>):Promise<any>{
    const method=input.method;
    if (method === "bot_foreground_busy") {
      if (typeof input.bot_id !== "string" || !/^bot_[a-f0-9-]{36}$/.test(input.bot_id))
        throw Error("原 Bot 标识无效。");
      return { busy: this.#sessions.botBusy(input.bot_id) };
    }
    if(method==="item_attachment"||method==="item_attachments_verify"){
      const saved=await this.#describe(input.session_id),owner=input.attachment_owner;
      if(!validAttachmentOwner(owner)||!("bot_id" in owner)||!isDeepStrictEqual(saved.work_ref??null,owner.work_ref)||saved.bot_context?.bot_ref?.bot_id!==owner.bot_id||saved.bot_context?.background_run)throw Error("附件事项与原Bot聊天不同。");
      const store=new SessionAttachments(this.options.profile);
      if(method==="item_attachments_verify"){await store.resolve(owner,validateAttachments(input.attachments),undefined,input.tracked_publication===true);return {verified:true};}
      if(input.attachment_input?.method==="retain"){
        await store.retain(owner,input.attachment_input.attachments);
        return {retained:true};
      }
      return store.request(owner,input.attachment_input,input.tracked_publication===true);
    }
    if(method==="describe"){const record=await this.#describe(input.session_id);return compact({...record,generation:record.input_generation??record.generation});}
    if(method==="providers")return {providers:await discoverEngines(this.options.bin),installation_checked:true,protocol_handshake_checked:false};
    if(method==="list"){
      const rows=await this.#sessions.list(input.work_ref as WorkRef|undefined),offset=input.offset??0,limit=input.limit??32;
      if(offset>rows.length)throw Error("会话目录偏移越界。");return {sessions:rows.slice(offset,offset+limit),total:rows.length,next_offset:offset+limit<rows.length?offset+limit:null};
    }
    if (["crew_view", "crew_dispatch", "crew_launch", "crew_operation", "crew_stop", "crew_messages",
      "crew_acknowledge", "crew_terminal_archive", "crew_reopen", "crew_reopen_status", "crew_note_send", "crew_note_status",
      ...Object.keys(crewResourceActions)].includes(method)) {
      const saved=await this.#describe(input.session_id);
      if(!input.work_ref||!isDeepStrictEqual(saved.work_ref,input.work_ref))
        throw Error("Crew 会话不属于当前授权作品。");
      const coordinator={session_id:input.session_id,thread_id:input.thread_id,generation:input.generation};
      const work=saved.work_ref as WorkRef;
      if(method==="crew_messages")return this.#crew.storedMessages(work,coordinator,saved,input);
      if(method==="crew_acknowledge")return this.#crew.acknowledgeMessage(work,coordinator,input.operation_key,()=>this.#describe(coordinator.session_id));
      const check=()=>{}; // CrewService 核验原会话，引擎投递前再次核验实际输入权。
      if(method==="crew_view")return this.#crew.view(work,coordinator,check);
      const {worker,title,task,operation_key,worker_client}=input;
      if (method === "crew_note_send" || method === "crew_note_status")
        return this.#crew.note(work, coordinator, input.dispatch_key, operation_key, check,
          method === "crew_note_send" ? { text: input.text, interrupt: input.interrupt,question:input.question,for_question:input.for_question } : undefined);
      if (method === "crew_terminal_archive") return this.#crew.terminalArchive(work, coordinator, operation_key, check);
      if (method === "crew_reopen" || method === "crew_reopen_status")
        return this.#crew.resumeClaude(work, coordinator, operation_key, check, input.resume_key, method === "crew_reopen");
      if (method === "crew_operation") {
        const assignment = await this.#crew.operation(work, coordinator, operation_key, check);
        if (assignment) return { assignment };
        const launch = await this.#crew.launchStatus(work, coordinator, operation_key, check);
        return { assignment: null, ...(launch ? { launch } : {}) };
      }
      if (method === "crew_stop") {
        const assignment = await this.#crew.stop(work, coordinator, operation_key, check);
        return assignment.stop_requested && ["running", "unknown"].includes(assignment.state)
          ? { state: "unknown", assignment }
          : { assignment };
      }
      if (method === "crew_launch") {
        const result = await this.#crew.launch(work, coordinator, operation_key, check, { title, task, worker_client });
        if (result.state === "provisioning")
          return { state: result.waiting_for_terminal ? "waiting_for_terminal" : "unknown", launch: result };
        return { state: result.state, assignment: result, ...(result.error ? { error: { message: result.error } } : {}) };
      }
      if (Object.hasOwn(crewResourceActions, method)) {
        const action = crewResourceActions[method as keyof typeof crewResourceActions];
        const assignment = await this.#crew.resource(work, coordinator, operation_key, action, check);
        if (method === "crew_release" && assignment.resource_release?.state === "requested")
          return { state: "unknown", assignment };
        return { assignment };
      }
      const assignment=await this.#crew.dispatch(work,{coordinator,worker,title,task,operation_key},check);
      return {state:assignment.state,assignment,...(assignment.error?{error:{message:assignment.error}}:{})};
    }
    if(method==="operation"){
      const record=await this.#operation(input.operation_key,true);
      // Core可先固定意图再派发；尚无宿主回执不能证明原操作未执行，也不补发。
      if(!record)return {state:"unknown",operation_key:input.operation_key,recorded:false};
      if(["item_reply","send"].includes(record.method)&&["dispatching","unknown"].includes(record.state)&&identity(record.session_id)){
        const saved=await this.#describe(record.session_id),session=await this.#sessions.get(saved.work_ref,saved.surface,record.session_id,false);
        if(session instanceof CodexSession){
          const original=()=>session.snapshot(false).messages.find(row=>row.role==="user"&&row.id===record.operation_key);
          let message=original();
          if(message&&["prepared","written","unknown"].includes(message.delivery??"")){await session.recover();message=original();}
          if(message?.delivery==="accepted"&&message.turn_id){record.state="succeeded";delete record.error;record.result={...compact(session.snapshot(false)),delivery:"accepted",turn_id:message.turn_id};}
          else if(message?.delivery==="rejected"){record.state="rejected";delete record.result;record.error={message:message.error??"原消息已拒绝。"};}
        }else if(record.method==="send"&&session instanceof ExternalAgentSession){
          const receipt=await session.recoverDelivery(record.operation_key);
          if(receipt?.state==="accepted"){
            const origin=receipt.snapshot?compact(receipt.snapshot):{session_id:record.session_id,thread_id:receipt.thread_id,generation:receipt.generation};
            record.state="succeeded";delete record.error;record.result={...origin,delivery:"accepted",turn_id:receipt.turn_id};
          }else if(receipt?.state==="rejected"){
            record.state="rejected";delete record.result;record.error={message:"原消息未获受理，请核对原会话。"};
          }
        }
        if(["succeeded","rejected"].includes(record.state))await this.#saveOperation(path.join(this.options.profile,"machine-operations",hash(input.operation_key)+".json"),record);
      }
      if (record.method === "worker_interrupt" && ["dispatching", "unknown"].includes(record.state) && identity(record.session_id) && record.worker_target) {
        const saved = await this.#describe(record.session_id);
        const original = await this.#sessions.get(saved.work_ref, saved.surface, record.session_id, false);
        if (original instanceof CodexSession) {
          const snapshot = original.snapshot(false), { turn_id, ...scope } = record.worker_target;
          const page = await original.workerHistory({ ...scope, generation: snapshot.generation });
          const status = page.turns.find(turn => turn.id === turn_id)?.status;
          if (status && status !== "inProgress") {
            record.state = "succeeded";
            record.result = { session_id: record.session_id, interrupt_state: status };
            await this.#saveOperation(path.join(this.options.profile, "machine-operations", hash(input.operation_key) + ".json"), record);
          }
        }
      }
      if (record.method === "background_command_stop" && ["dispatching", "unknown"].includes(record.state) && identity(record.session_id) && record.command_target) {
        const saved = await this.#describe(record.session_id);
        const original = await this.#sessions.get(saved.work_ref, saved.surface, record.session_id, false);
        if (original instanceof CodexSession) {
          const generation = original.snapshot(false).generation;
          const list = await original.backgroundCommands({ ...record.command_target, generation });
          if (list.state === "available") {
            const {process_id,item_id} = record.command_target;
            if (!list.commands.some(row=>row.process_id===process_id&&row.item_id===item_id)) {
              record.state = "succeeded";
              record.result = { session_id: record.session_id, command_stop_state: "ended" };
              await this.#saveOperation(path.join(this.options.profile, "machine-operations", hash(input.operation_key) + ".json"), record);
            }
          }
        }
      }
      if(record.method==="native_import"&&["dispatching","unknown"].includes(record.state)){
        try{
          if(!record.native_target){record.state="rejected";record.error={message:"原生历史尚未登记。"};}
          else{const saved=await this.#describe(record.native_target.session_id);if(saved.thread_id!==record.native_target.thread_id)throw Error("原生历史登记身份无法核对。");record.state="succeeded";record.result={...record.native_target,registered:true};}
        }catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT"){record.state="rejected";record.error={message:"原生历史尚未登记。"};}else throw error;}
        await this.#saveOperation(path.join(this.options.profile,"machine-operations",hash(input.operation_key)+".json"),record);
      }
      if(record.method==="fork"&&identity(record.session_id)){
        const saved=await this.#describe(record.session_id),source=await this.#sessions.get(saved.work_ref,saved.surface,record.session_id,false);
        if(source instanceof CodexSession){const fork=await source.forkOperation(input.operation_key);record.state=fork.state==="accepted"?"succeeded":fork.state==="rejected"?"rejected":"unknown";record.result=fork;await this.#saveOperation(path.join(this.options.profile,"machine-operations",hash(input.operation_key)+".json"),record);}
      }
      if(["command","mcp_action"].includes(record.method)&&(["dispatching","unknown"].includes(record.state)||record.method==="mcp_action"&&record.result?.mcp_operation?.completion==="pending")&&identity(record.session_id)){
        const saved=await this.#describe(record.session_id),session=await this.#sessions.get(saved.work_ref,saved.surface,record.session_id,false);
        if(session instanceof CodexSession){const original=await session.commandOperation(input.operation_key);
          if(original.state==="accepted"){record.state="succeeded";record.result={...compact(original.snapshot),...(original.mcp_operation?{mcp_operation:original.mcp_operation}:{})};await this.#saveOperation(path.join(this.options.profile,"machine-operations",hash(input.operation_key)+".json"),record);}
          else if(original.state==="rejected"){record.state="rejected";record.error={message:original.error??"原命令已拒绝。"};await this.#saveOperation(path.join(this.options.profile,"machine-operations",hash(input.operation_key)+".json"),record);}
        }
      }
      if(record.state==="dispatching")return {...record,state:"unknown"};return record;
    }
    if(!method.startsWith("attachment_")&&!["read","background_result","draft_read","models","interaction","history","commands","bot_skill_catalog","mcp","mcp_login","native_history","worker_history","worker_requests","background_commands","account_usage","account_reset"].includes(method)){
      const original=await this.#operation(input.operation_key,true);
      if(original){
        if(original.request_sha256!==hash(input))throw Error("同一operation_key不能更换输入。");
        if(original.state==="dispatching"||original.state==="unknown"&&method==="send")
          return {...original,state:"unknown"};
        return original.result??original;
      }
    }
    let session:Awaited<ReturnType<AgentSessions["get"]>>|undefined;
    let geminiInterrupt: {generation?: number; activityId: string} | undefined;
    if(method!=="create"){
      const record=await this.#describe(input.session_id);
      if(connectorKind(record.bot_context?.background_run))throw Error("此会话由原连接器管理。");
      if(input.work_ref!==undefined&&!isDeepStrictEqual(input.work_ref??null,record.work_ref??null))throw Error("会话不属于此作品。");
      session=await this.#sessions.get(record.work_ref,record.surface,input.session_id,false);
      if(input.expected_bot_context!==undefined&&(!validBotContext(input.expected_bot_context)||!isDeepStrictEqual(session.snapshot(false).bot_context,input.expected_bot_context)))throw Error("原Bot角色快照与Core固定配置不同，未发送输入。");
      const current = session.snapshot(false);
      if(input.generation!==undefined&&input.generation!==current.generation)throw Error("会话代次已变化，旧输入未发送。");
      if (method === "interrupt" && session instanceof ProcessSession && current.client === "gemini")
        geminiInterrupt = {generation: current.generation, activityId: current.terminal_activity_id ?? ""};
      const context=current.bot_context;
      if (context?.background_run && ["start", "restore", "send"].includes(method) &&
          this.#sessions.botBusy(context.bot_ref.bot_id)) return { foreground_busy: true };
    }
    if(method.startsWith("attachment_")){
      if(!(session instanceof CodexSession||session instanceof ExternalAgentSession)||session.snapshot(false).bot_context?.background_run)throw Error("当前引擎尚未接入受管附件。");
      const fields:Record<string,any>={...input,method:method.slice("attachment_".length)};for(const name of ["session_id","generation","work_ref","expected_bot_context"])delete fields[name];
      return session.attachmentRequest(fields);
    }
    if(method==="read"){
      if(input.turn_id!==undefined){
        const value=session!.snapshot();
        if(!value.bot_context||value.bot_context.background_run||value.surface!=="gui"||!input.thread_id||value.thread_id!==input.thread_id||
          typeof input.turn_id!=="string"||!input.turn_id||![undefined,"conversation","text"].includes(input.format))
          throw Error("无法核对原 Bot 聊天的线程与轮次。");
        const answer=value.messages.findLast(row=>row.role==="assistant"&&row.turn_id===input.turn_id);
        return this.#read({...value,messages:answer?[answer]:[],tools:[],workers:[],draft:undefined,gui_skill_refs:undefined,gui_attachments:undefined},input);
      }
      if(input.format==="terminal_continuation"){
        if(!(session instanceof CodexSession||session instanceof ProcessSession)||!Number.isSafeInteger(input.expected_generation))
          throw Error("当前终端没有可读的原生会话消息。");
        return session.readTerminalContinuation({generation:input.expected_generation,thread_id:input.thread_id});
      }
      if(input.format==="terminal_checkpoint"){
        if(!session||!("terminalCheckpoint" in session))throw Error("此会话没有原生终端。");
        const current=session instanceof ProcessSession
          ? await session.terminalRecovery() : session.snapshot(false);
        if(current.surface!=="tui"||input.expected_generation!==current.generation||input.expected_sequence!==current.terminal_sequence)
          throw Error("原终端输出已变化，请重新读取。");
        const checkpoint=session instanceof ProcessSession ? current.terminal_checkpoint : session.terminalCheckpoint();
        if(!checkpoint)return {output:"",next_offset:null};
        const json=JSON.stringify(checkpoint),cursor=hash(checkpoint),offset=input.offset??0;
        if(!Number.isSafeInteger(offset)||offset<0||offset>json.length||offset!==0&&input.cursor!==cursor)
          throw Error("原终端检查点已变化，请重新读取。");
        let end=Math.min(json.length,offset+4000);
        if(end<json.length&&/[\uDC00-\uDFFF]/.test(json[end]))end--;
        return {output:json.slice(offset,end),offset,next_offset:end<json.length?end:null,cursor,total_units:json.length};
      }
      const receipts=input.format==="conversation"&&"readTools" in session!?await session.readTools():[];
      return this.#read(session!.snapshot(),input,receipts);
    }
    if(method==="background_result")return this.#backgroundResult(session!.snapshot(),input);
    if(method==="draft_read")return this.#draftRead(session!.snapshot(),input);
    if(method==="models")return session!.models();
    if(method==="account_usage"){
      if(!(session instanceof CodexSession))throw Error("当前会话没有 Codex 账号用量。");
      return session.accountUsage(input as {generation:number;thread_id:string});
    }
    if (method === "account_reset") {
      if (!(session instanceof CodexSession) || !session.snapshot(false).bot_context)
        throw Error("请从原 Codex Bot 聊天重置额度。");
      return session.accountReset(input as { generation: number; thread_id: string; token: string });
    }
    if(method==="native_history"){
      if(!(session instanceof CodexSession)||session.snapshot(false).bot_context)throw Error("此会话尚未接入原生历史。");
      return session.nativeHistory(input);
    }
    if(method==="worker_history"||method==="worker_requests"){
      if(!(session instanceof CodexSession)||!input.expected_bot_context)throw Error("请从原 Bot 聊天窗格读取子代理记录。");
      const fixed = {
        generation: input.generation, parent_thread_id: input.parent_thread_id,
        child_thread_id: input.child_thread_id, cursor: input.cursor,
      };
      return method === "worker_history" ? session.workerHistory(fixed) : session.workerRequests(fixed);
    }
    if (method === "background_commands") {
      if (!(session instanceof CodexSession) || !input.expected_bot_context) throw Error("请从原 Bot 聊天读取后台命令。");
      return session.backgroundCommands(input as any);
    }
    if(method==="mcp"||method==="mcp_login"){
      if(!(session instanceof CodexSession))throw Error("当前引擎尚未接入MCP会话管理。");
      return method==="mcp"?session.mcp(input):session.mcpLogin(input.operation_key);
    }
    if(method==="interaction"){
      const raw=session!.snapshot();const external=raw.external;
      const request=external?[...external.approvals,...(external.questions??[]),...(external.elicitations??[])].find(value=>value.id===input.request_id):raw.requests?.find(value=>String(value.id)===input.request_id);
      if(!request)throw Error("原交互请求已结束或不存在。");return {session_id:raw.session_id,generation:raw.generation,request};
    }
    if (method === "bot_skill_catalog") {
      if (!(session instanceof ExternalAgentSession) || !["claude-code","pi","omp"].includes(session.snapshot(false).client) ||
          !input.expected_bot_context || input.expected_bot_context.background_run)
        throw Error("此会话未提供 Bot 技能目录。");
      return session.reportedSkillPage(input);
    }
    if(["history","commands"].includes(method)){
      if(method==="commands"&&session instanceof CodexSession)return session.commands(input);
      if(!(session instanceof ExternalAgentSession))throw Error("此引擎请在原会话中读取历史或命令。");
      const raw=await session.requestExternal(method as "history"|"commands",method==="history"?{history_revision:input.history_revision,cursor:input.cursor}:{});return raw.conversation;
    }
    const shellRestore=method==="restore"&&session instanceof ProcessSession&&session.snapshot(false).client==="shell"?session:undefined;
    if(method==="restore"&&!shellRestore){
      const current=session!.snapshot(false);
      if(!current.thread_id)throw Error("此会话没有可核验的原生线程身份，未启动替代线程。请读取原会话并明确新建或启动。");
      if(current.surface==="tui"&&current.client!=="codex"&&!current.terminal_connected&&
        !(session instanceof ProcessSession&&session.canResumeNative))throw Error("此终端尚无原生线程恢复适配，未以新进程冒充恢复。");
    }
    if(typeof input.operation_key!=="string"||!input.operation_key||input.operation_key.length>160)throw Error("写入需要原operation_key。");
    if(["send","item_reply","input","paste","draft"].includes(method)&&(typeof input.data!=="string"||Buffer.byteLength(input.data)>65536))throw Error("会话输入无效或超过预算。");
    if(method==="item_reply"&&(!(session instanceof CodexSession)||typeof input.display_text!=="string"||input.thread_id!==session.snapshot(false).thread_id||!session.snapshot(false).bot_context||session.snapshot(false).bot_context?.background_run||input.attachment_owner!==undefined&&(!validAttachmentOwner(input.attachment_owner)||!("bot_id" in input.attachment_owner)||input.attachment_owner.bot_id!==session.snapshot(false).bot_context?.bot_ref.bot_id||!isDeepStrictEqual(input.attachment_owner.work_ref,session.snapshot(false).work_ref??null))))throw Object.assign(Error("原Bot线程或事项回复能力无法核对，未发送输入。"),{notSent:true});
    if(input.attachments!==undefined){validateAttachments(input.attachments);if(!(session instanceof CodexSession||session instanceof ExternalAgentSession))throw Object.assign(Error("当前引擎尚未接入受管附件，原输入保持。"),{notSent:true});}
    if(input.skill_refs!==undefined){validateSkillRefs(input.skill_refs);if(!(session instanceof CodexSession)||session.snapshot(false).surface!=="gui"||!["send","draft"].includes(method))throw Error("技能选择只支持原Codex GUI草稿与消息。");}
    if(method==="create"){
      const launch=input.launch as SessionLaunch;if(!launch||!validEngineId(launch.client)||!["tui","gui"].includes(launch.surface)||launch.surface==="gui"&&launch.client!=="codex"&&!externalProvider(launch.client).structured)throw Error("请选择当前目录中的引擎与表面。");
      validateLaunchChoices(launch);
      if(input.fixed_session_id!==undefined&&!identity(input.fixed_session_id))throw Error("固定会话身份无效。");
      if(launch.bot_context!==undefined&&!validBotContext(launch.bot_context))throw Error("固定Bot角色快照无效。");
    }
    const folder=path.join(this.options.profile,"machine-operations");await mkdir(folder,{recursive:true,mode:0o700});if((await readdir(folder)).length>=4096)throw Error("会话操作账本达到预算，请保留原操作后维护。");
    const target=method==="create"?hash([input.work_ref??null,"create"]):input.session_id;
    if(!["stop","interrupt","worker_interrupt","background_command_stop"].includes(method))for(const name of await readdir(folder)){
      if(!name.endsWith(".json"))continue;
      const prior=await this.#json(path.join(folder,name),65536);
      if(!["dispatching","unknown"].includes(prior.state)||!(prior.target===target||prior.session_id===input.session_id&&input.session_id))continue;
      // ACP 可能在本轮完成时才确认输入。答复沿原待答核验，下一轮草稿沿当前代次保存。
      if(prior.method==="send"&&prior.session_id===input.session_id){
        if(["approve","answer","respond"].includes(method))continue;
        if(method==="draft"&&input.expected_bot_context&&Number.isSafeInteger(input.generation)&&
          prior.generation===input.generation)continue;
      }
      throw Error("原会话操作仍待核对，未换键派发。");
    }
    const file=path.join(folder,hash(input.operation_key)+".json");
    const record:any={version:1,method,operation_key:input.operation_key,request_sha256:hash(input),session_id:input.session_id,target,state:"dispatching",
      ...(method==="send"&&input.expected_bot_context?{generation:input.generation}:{})};
    if (method === "worker_interrupt") {
      if (!(session instanceof CodexSession) || !input.expected_bot_context || !session.snapshot(false).bot_context)
        throw Error("请从原 Bot 聊天操作子代理。");
      record.worker_target = { parent_thread_id: input.parent_thread_id, child_thread_id: input.child_thread_id, turn_id: input.turn_id };
    }
    if (method === "background_command_stop") {
      if (!(session instanceof CodexSession) || !input.expected_bot_context)
        throw Error("请从原 Bot 聊天停止后台命令。");
      const {parent_thread_id,child_thread_id,process_id,item_id} = input;
      record.command_target = {parent_thread_id,child_thread_id,process_id,item_id};
    }
    await this.#saveOperation(file,record);
    let mcpOperation;
    try{
      if(method==="native_import"){
        if(!(session instanceof CodexSession)||session.snapshot(false).bot_context)throw Object.assign(Error("此会话尚未接入原生历史。"),{notSent:true});
        const result=await this.#sessions.nativeImport(session.snapshot(false).work_ref,input.session_id,input as any,()=>{},async target=>{record.native_target=target;await this.#saveOperation(file,record);});
        record.state="succeeded";record.result=result;await this.#saveOperation(file,record);return result;
      }else if(method==="fork"){
        if(!(session instanceof CodexSession)||session.snapshot(false).bot_context)throw Object.assign(Error("此会话尚未接入原生分叉。"),{notSent:true});
        const fork=await session.fork(input as any);record.state=fork.state==="accepted"?"succeeded":fork.state==="rejected"?"rejected":"unknown";record.result=fork;await this.#saveOperation(file,record);return fork;
      }else if(method==="worker_interrupt"&&session instanceof CodexSession){
        const outcome = await session.workerInterrupt({ ...record.worker_target, generation: input.generation });
        record.state = outcome === "pending" ? "unknown" : "succeeded";
        record.result = { session_id: input.session_id, interrupt_state: outcome, ...(outcome === "pending" ? { state: "unknown" } : {}) };
        await this.#saveOperation(file, record);
        return record.result;
      }else if(method==="background_command_stop"&&session instanceof CodexSession){
        const outcome = await session.stopBackgroundCommand({...record.command_target,generation:input.generation});
        const pending = outcome === "pending" || outcome === "running";
        record.state = pending ? "unknown" : "succeeded";
        record.result = {session_id:input.session_id,command_stop_state:outcome,...(pending?{state:"unknown"}:{})};
        await this.#saveOperation(file,record);
        return record.result;
      }else if(method==="worker_respond"){
        if (!(session instanceof CodexSession) || !input.expected_bot_context)
          throw Object.assign(Error("请从原 Bot 聊天处理子代理请求。"), {notSent: true});
        const result = await session.workerRespond({
          generation: input.generation, parent_thread_id: input.parent_thread_id, child_thread_id: input.child_thread_id,
          request_token: input.request_token, response: input.response,
        });
        record.state = "succeeded";
        record.result = { session_id: input.session_id, response_state: result.state };
        await this.#saveOperation(file, record);
        return record.result;
      }else if(method==="create"){
        if(connectorKind(input.launch.bot_context?.background_run))throw Error("此会话由原连接器管理。");
        const id=input.fixed_session_id??"terminal-"+randomUUID();
        session=await this.#sessions.get(input.work_ref,input.launch.surface,id,false,input.launch);
        if(input.launch.bot_context?.background_run&&session instanceof CodexSession)await session.prepareBackground();else await session.updateDraft("");
      }else if(shellRestore)await shellRestore.restoreShell(input.generation);
      else if(method==="start"||method==="restore")await session!.start();
      else if(method==="stop")await session!.stop();
      else if(method==="interrupt"){
        if (session instanceof ProcessSession) await session.interrupt(geminiInterrupt);
        else await session!.interrupt();
      }
      else if(method==="resize")await session!.terminalResize(input.cols,input.rows,input.generation);
      else if (method === "terminal_clear" || method === "terminal_reset") {
        if (!(session instanceof CodexSession || session instanceof ProcessSession))
          throw Object.assign(Error("当前会话没有终端。"), {notSent: true});
        const action = method === "terminal_clear" ? "terminalClear" : "terminalReset";
        await session[action](input.generation);
      }
      else if(method==="input")await session!.terminalInput(input.data,input.generation);
      else if (method === "paste" && input.terminal_quote_thread_id !== undefined) {
        if (!(session instanceof CodexSession || session instanceof ProcessSession) ||
            typeof input.terminal_quote_thread_id !== "string" || !Number.isSafeInteger(input.generation))
          throw Object.assign(Error("原终端无法接收引用。"), {notSent: true});
        await session.pasteTerminalQuote(input.data, {generation:input.generation, thread_id:input.terminal_quote_thread_id});
      }
      else if(method==="item_reply")await (session as CodexSession).sendItemReply(input.data,input.display_text,input.operation_key,input.attachments,input.attachment_owner);
      else if(method==="draft")await session!.updateDraft(input.data,undefined,{generation:input.generation,draft_version:input.expected_draft_version,attachments:input.attachments,...(session instanceof CodexSession?{skill_refs:input.skill_refs}:{})});
      else if(method==="send"&&input.require_empty_gui){
        const current=session!.snapshot(false);
        if(current.surface!=="gui"||current.state!=="ready"||current.generation!==input.generation||current.draft||current.gui_attachments?.length||current.gui_skill_refs?.length||current.queued_drafts?.length||current.requests?.length)
          throw Object.assign(Error("成员聊天已变化或有未发送内容。"),{notSent:true});
        await session!.send(input.data,input.display_text,{attempt_id:input.operation_key,draft_version:current.draft_version,...(session instanceof ExternalAgentSession?{require_receipt:true}:{})});
      }
      else if(method==="paste"||method==="send"&&session!.snapshot(false).surface==="tui"){
        if(input.attachments?.length||(session!.snapshot(false).gui_attachments?.length&&method==="send"))throw Object.assign(Error("附件请在原GUI聊天发送，终端输入保持。"),{notSent:true});
        if(session!.snapshot(false).client==="shell")throw Error("Shell输入请使用明确的input动作。");
        if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(input.data))throw Error("文字输入包含控制字符。");
        await session!.updateDraft(input.data);
        if("pasteDraft" in session!)await session.pasteDraft(session.snapshot(false).draft_version!);
        else await session!.terminalInput("\u001b[200~"+input.data+"\u001b[201~",input.generation);
        if(method==="send")await session!.terminalInput("\r",input.generation);
      }else if(method==="send")await session!.send(input.data,typeof input.display_text==="string"?input.display_text:input.data,{attempt_id:input.operation_key,attachments:input.attachments,...(session instanceof CodexSession?{skill_refs:input.skill_refs}:{})});
      else if(method==="model"&&"selectModel" in session!)await session.selectModel(input.model_id,input.effort_id,input.service_tier);
      else if(method==="respond"&&!(session instanceof ExternalAgentSession)){
        const pending=session!.snapshot().requests?.find(request=>String(request.id)===input.request_id);
        if(!pending)throw Error("原Codex请求已结束或不属于此会话。");
        await session!.respond(pending.id,input.response,pending.generation);
      }else if(method==="command"&&(session instanceof ExternalAgentSession||session instanceof CodexSession))await session.command({command_name:input.command_name,command_arguments:input.command_arguments??"",command_revision:input.command_revision,generation:input.generation,attempt_id:input.operation_key});
      else if(method==="mcp_action"&&session instanceof CodexSession)mcpOperation=await session.mcpAction(input as any);
      else if(session instanceof ExternalAgentSession){
        const fields={...input};delete fields.method;delete fields.work_ref;delete fields.operation_key;delete fields.expected_bot_context;
        if(method==="model"){if(input.service_tier!==undefined)throw Error("当前执行端未接入速度选项。");await session.requestExternal("model",{model_id:input.model_id});if(input.effort_id)await session.requestExternal("effort",{effort_id:input.effort_id});}
        else await session.requestExternal(method as any,fields);
      }else if(method==="approve"){
        if(input.feedback!==undefined)throw Object.assign(Error("该引擎不支持拒绝说明。"),{notSent:true});
        await session!.respond(input.approval_id,input.option_id,input.generation);
      }
      else throw Error("此会话未接通该操作。");
      record.state="succeeded";record.result={...compact(session!.snapshot()),...(mcpOperation?{mcp_operation:mcpOperation}:{})};record.session_id=record.result.session_id;
      if(method==="item_reply"||method==="send"&&record.result.surface==="gui"){
        const message=session!.snapshot(false).messages.find(row=>row.role==="user"&&row.id===input.operation_key);
        record.result.delivery=message?.delivery??"unknown";record.result.turn_id=message?.turn_id;
        record.state=message?.delivery==="accepted"&&message.turn_id?"succeeded":"unknown";
      }
      if(["input","paste"].includes(method)||method==="send"&&record.result.surface==="tui")record.result.delivery="written";
      await this.#saveOperation(file,record);
      return record.state==="unknown"&&method==="send"?{...record.result,state:"unknown"}:record.result;
    }catch(error){
      const refused=method==="send"&&input.require_empty_gui&&session instanceof CodexSession&&
        session.snapshot(false).messages.some(row=>row.role==="user"&&row.id===input.operation_key&&row.delivery==="rejected");
      record.state=refused||(error as Error&{notSent?:boolean}).notSent||method==="native_import"&&!record.native_target?"rejected":session?.snapshot().state==="uncertain"||!["create","start","restore","resize","draft"].includes(method)?"unknown":"rejected";
      record.error={message:(error as Error).message};await this.#saveOperation(file,record);
      const failure=Error((error as Error).message) as Error&{unknown?:boolean};failure.unknown=record.state==="unknown";throw failure;
    }
  }
  async #saveOperation(file:string,record:unknown){await atomicJson(file,{...record as object,record_sha256:hash(record)});}
  async #operation(key:unknown,missing=false):Promise<any>{
    if(typeof key!=="string"||!key||key.length>160)throw Error("原operation_key无效。");
    const file=path.join(this.options.profile,"machine-operations",hash(key)+".json");
    try{const saved=await this.#json(file,65536);const {record_sha256,...record}=saved;if(record_sha256!==hash(record)||record.operation_key!==key||!states.has(record.state))throw Error("原会话操作记录无效，已保留原文件。");return record;}
    catch(error){if(missing&&(error as NodeJS.ErrnoException).code==="ENOENT")return undefined;throw error;}
  }
  #backgroundResult(value:SessionSnapshot,input:Record<string,any>){
    if(!value.bot_context?.background_run||input.run_id!==value.bot_context.background_run.run_id)throw Error("后台结果不属于此固定运行。");
    const users=value.messages.filter(row=>row.role==="user").map(row=>({id:row.id,role:row.role,delivery:row.delivery,input_sha256:row.input_sha256}));
    const allAnswers=value.messages.filter(row=>row.role==="assistant"&&!row.presentation);
    const answers=value.bot_context.background_run.kind==="look-around"?allAnswers.slice(-1):allAnswers;
    const text=answers.length===1?answers[0].text:"",sha256=createHash("sha256").update(text).digest("hex"),offset=input.offset??0,limit=input.limit??12000;
    if(input.expected_result_sha256!==undefined&&input.expected_result_sha256!==sha256)throw Error("原后台回复已变化，请重新读取固定结果。");
    if(!Number.isSafeInteger(offset)||offset<0||offset>text.length||!Number.isSafeInteger(limit)||limit<1||limit>12000||offset&&/[\uDC00-\uDFFF]/.test(text[offset]))throw Error("后台回复分页无效。");
    let end=Math.min(text.length,offset+limit);if(end<text.length&&/[\uDC00-\uDFFF]/.test(text[end]))end--;
    const result={...compact(value),turn_error:value.turn_error,requests:value.requests?.map(row=>({id:row.id,method:row.method})),result_sha256:sha256,offset,next_offset:end<text.length?end:null,total_units:text.length,
      conversation:{complete:end===text.length&&offset===0,messages:[...users,...answers.map(row=>({id:row.id,role:row.role,text:answers.length===1?text.slice(offset,end):""}))],tools:(value.tools??[]).map(row=>({id:row.id,kind:row.kind,state:row.state}))}};
    if(Buffer.byteLength(JSON.stringify(result))>64000)throw Error("后台结果超过读取预算。");return result;
  }
  #read(value:SessionSnapshot,input:Record<string,any>,originalReceipts:AgentTool[]=[]){
    if(input.generation!==undefined&&input.generation!==value.generation||input.expected_generation!==undefined&&input.expected_generation!==value.generation||input.expected_sequence!==undefined&&input.expected_sequence!==value.terminal_sequence)throw Error("原会话输出已变化，请重新读取。");
    const text=value.surface==="tui"?value.terminal_replay??"":value.messages.map(message=>message.text).join("\n\n"),offset=input.offset??0,limit=input.limit??12000;
    if(offset>text.length)throw Error("会话输出偏移越界。");let end=Math.min(text.length,offset+limit);if(end<text.length&&/[\uDC00-\uDFFF]/.test(text[end]))end--;
    const external=value.external;
    const result:any={...compact(value),conversation_cleared:value.conversation_cleared,conversation_command:value.conversation_command,service_notice:value.service_notice,turn_error:value.turn_error,output:input.format==="conversation"?undefined:text.slice(offset,end),offset,next_offset:end<text.length?end:null,total_units:text.length,capabilities:{...value.capabilities,item_reply:value.client==="codex"&&!!value.bot_context&&!value.bot_context.background_run},requests:value.requests?.map(request=>({id:request.id,method:request.method,generation:request.generation})),external:external?{status:external.status,model:external.model,models:external.models.slice(0,128),capabilities:external.capabilities,approvals:external.approvals.map(request=>({id:request.id,title:request.title})),questions:external.questions?.map(request=>({id:request.id,title:request.title})),elicitations:external.elicitations?.map(request=>({id:request.id,title:request.title,revision:request.revision})),configuration:external.configuration,configuration_revision:external.configuration_revision,history_revision:external.history_revision,command_catalog:external.command_catalog,context:external.context,outcome:external.outcome,error:external.error}:undefined};
    if(value.terminal_request_ids?.length)result.terminal_waiting=true;
    if(value.terminal_quote_ready)result.terminal_quote_ready=true;
    if(value.surface==="tui"&&input.format!=="conversation"){
      if(value.terminal_connected&&offset===0)result.terminal_observation=value.terminal_observation;
      result.terminal_output_end=value.terminal_output_end;
      result.terminal_clear_sequence=value.terminal_clear_sequence;
      if(offset===0){
        result.terminal_replay_sizes=value.terminal_replay_sizes;
        result.terminal_checkpoint_available=!value.terminal_replay_sizes?.length&&
          (!!value.terminal_output_end||value.terminal_clear_sequence!==undefined);
        if(result.terminal_checkpoint_available){
          const tail=Math.max(0,text.length-16000);
          result.terminal_tail_offset=tail&&/[\uDC00-\uDFFF]/.test(text[tail])?tail-1:tail;
        }
      }
    }
    if(value.client==="codex"){result.command_catalog={host:true,revision:CODEX_COMMAND_REVISION,commands:codexExecutableCommands(value)};result.thread_goal=value.thread_goal;result.goal_stop_pending=value.goal_stop_pending;result.mcp_revision=value.mcp_revision;}
    if(input.format==="conversation"){
      const messages=value.messages.slice(-128).map(message=>({id:message.id,role:message.role,text:message.text,at:message.at,turn_id:message.turn_id,item_id:message.item_id,phase:message.phase,turn_completed:message.turn_completed,delivery:message.delivery,error:message.error,skill_refs:message.skill_refs,attachments:message.attachments,presentation:message.presentation}));
      const tools=(value.tools??[]).slice(-32).map(tool=>({id:tool.id,turn_id:tool.turn_id,kind:tool.kind,title:tool.title,state:tool.state,input:tool.input,output:tool.output,server:tool.server,name:tool.name,diffLengths:tool.diffLengths}));
      const receipts=originalReceipts.slice();
      const draft=value.draft??"";result.draft_version=value.draft_version??0;result.gui_skill_refs=value.gui_skill_refs;result.gui_attachments=value.gui_attachments;
      if(value.client==="codex"&&value.bot_context&&!value.bot_context.background_run){
        const roster=value.workers??[];
        result.workers=roster.slice(0,32).map(worker=>({...worker,result:worker.result&&clipSessionText(worker.result,240)}));
      }
      if(Buffer.byteLength(draft)<=8000){result.draft=draft;result.draft_complete=true;}
      else{result.draft_complete=false;result.draft_read={method:"draft_read",session_id:value.session_id,generation:value.generation,expected_draft_version:result.draft_version,offset:0,limit:4000};}
      const text_read=input.turn_id?{method:"session_read",session_id:value.session_id,work_ref:value.work_ref,generation:result.generation,
        thread_id:value.thread_id,turn_id:input.turn_id,format:"text",offset:0,limit:Math.min(limit,4000)}:
        {method:"read",session_id:value.session_id,format:"text",offset:0,limit};
      result.conversation={messages,tools,receipts,receipts_complete:true,total_receipts:originalReceipts.length,complete:true,total_messages:value.messages.length,total_tools:value.tools?.length??0,text_read};
      // 有界投影保留原消息身份；省略范围明确返回，正文仍沿原读取分页。
      while(Buffer.byteLength(JSON.stringify(result))>62000&&(messages.length||tools.length||receipts.length)){
        if(messages.length>1)messages.shift();else if(tools.length)tools.shift();else if(messages[0]?.text.length>4000){
          const body=messages[0].text;
          // 此时仅余最后一条消息，正文位于拼接文本末尾。
          if(value.surface!=="tui"){
            result.conversation.last_text_offset=text.length-body.length;
            result.conversation.last_text_sha256=createHash("sha256").update(body).digest("hex");
          }
          messages[0].text=clipSessionText(body,4000);
          result.conversation.text_truncated=true;
        }else if(receipts.length)receipts.shift();else break;
      }
      while (result.workers?.length && Buffer.byteLength(JSON.stringify(result))>62000) result.workers.pop();
      result.conversation.receipts_complete=receipts.length===originalReceipts.length;
      result.conversation.complete=!result.conversation.text_truncated&&messages.length===value.messages.length&&tools.length===(value.tools?.length??0)&&result.conversation.receipts_complete;
    }
    if(Buffer.byteLength(JSON.stringify(result))>64000)throw Error("会话读取超过预算，请减小输出并读取确切交互请求。");return result;
  }
  #draftRead(value:SessionSnapshot,input:Record<string,any>){
    const text=value.draft??"",version=value.draft_version??0,offset=input.offset??0,limit=input.limit??4000;
    if(input.expected_draft_version!==undefined&&input.expected_draft_version!==version)throw Error("原草稿版本已变化，请重新读取原会话。");
    if(!Number.isSafeInteger(offset)||offset<0||offset>text.length||!Number.isSafeInteger(limit)||limit<1||limit>16000||offset&&/[\uDC00-\uDFFF]/.test(text[offset]))throw Error("草稿读取范围无效。");
    let end=Math.min(text.length,offset+limit);if(end<text.length&&/[\uDC00-\uDFFF]/.test(text[end]))end--;
    return {...compact(value),draft:text.slice(offset,end),gui_skill_refs:value.gui_skill_refs,gui_attachments:value.gui_attachments,draft_version:version,offset,next_offset:end<text.length?end:null,total_units:text.length};
  }
  async close(){
    this.#crew.pauseMessages();
    await this.#sessions.stopAll();
    await this.#sessions.detachStructured();
  }
}

export async function serveAgentMachine(options:{directory:string;profile:string;bin:string;client:string;instance:string}){
  if(![options.directory,options.profile,options.bin].every(value=>path.isAbsolute(value)))throw Error("会话宿主目录必须为绝对路径。");
  const runtime = process.env.HETU_AGENT_SERVICE_RUNTIME;
  if (runtime && (await realpath(path.dirname(runtime)) !== await realpath(options.directory) ||
      !fixedRuntimeName.test(path.basename(runtime)) ||
      options.bin !== path.join(runtime, "bin") ||
      await realpath(fileURLToPath(import.meta.url)) !== path.join(await realpath(runtime), "app", "dist", "agent-machine-service.mjs")))
    throw Error("会话宿主的运行时目录无法核对。");
  const lease = path.join(options.directory, "lease.json");
  const instance = options.instance;
  const metadata = await lstat(lease);
  if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > 4096)
    throw Error("原宿主租约无效。");
  const owner = JSON.parse(await readFile(lease, "utf8"));
  if (!instance || owner?.instance !== instance || owner.pid !== process.pid)
    throw Error("原宿主租约已变化。");
  const binary = path.join(options.bin, "hetu-app-server" + (process.platform === "win32" ? ".exe" : ""));
  let machine: SessionMachine;
  const runtimeName = runtime && path.basename(runtime);
  const activity = machineRuntimeActivity(runtime, async () => {
    if (runtimeName) return machine.runtimeTerminals(runtimeName);
  });
  machine = new SessionMachine({
    profile: options.profile, bin: options.bin, directory: process.env.HETU_COLLABORATION_DIR!, client: options.client,
    runCrewLifecycle: activity.run,
    crewAutoCloseEnabled: async () => {
      const core = await AppServer.open(binary);
      try {
        const settings = await core.request("local_settings/host", { method: "preferences", input: {} });
        return settings?.preferences?.crew_auto_close === true;
      } finally { await core.close(); }
    },
  });
  const secret=randomBytes(32).toString("hex");
  let closing=false,last=Date.now();
  const pending = new Set<Promise<unknown>>();
  const reclaimRuntimes = () => {
    if (runtimeName) void reclaimMachineRuntimes(options.directory, runtimeName).catch(() => {});
  };
  const server=createServer(socket=>{
    let buffer=Buffer.alloc(0),received=false;socket.on("error",()=>{});socket.setTimeout(10000,()=>socket.destroy());
    socket.on("data",chunk=>{
      if(received)return;buffer=Buffer.concat([buffer,chunk]);if(buffer.length>1024*1024){socket.destroy();return;}const end=buffer.indexOf(10);if(end<0)return;received=true;
      let message:any;try{message=JSON.parse(buffer.subarray(0,end).toString());const provided=typeof message.secret==="string"?Buffer.from(message.secret):Buffer.alloc(0);if(end!==buffer.length-1||provided.length!==64||!timingSafeEqual(provided,Buffer.from(secret))||!message.input||closing||pending.size>=32)throw Error();}catch{socket.end(JSON.stringify({ok:false,error:"会话认证或请求无效。"})+"\n");return;}
      last=Date.now();socket.setTimeout(45000,()=>socket.destroy());
      const request = activity.run(() => machine.request(message.input)).then(
        result => {
          if (message.input.method === "stop") reclaimRuntimes();
          return socket.end(JSON.stringify({ok:true,result})+"\n");
        },
        error=>socket.end(JSON.stringify({ok:false,error:error.message,unknown:error.unknown===true})+"\n"),
      );
      pending.add(request);
      void request.finally(()=>{pending.delete(request);last=Date.now();});
    });
  });
  const stopAttachmentSweeps=startAttachmentSweeps(options.profile,()=>console.warn("附件自动清扫未完成，原记录保留。"),owners=>activity.run(async ()=>{
    const core=await AppServer.open(binary);
    try{
      const reply=await core.request("attachments/item-references",owners);
      if(!Array.isArray(reply?.referenced)||reply.referenced.length>16384
        ||reply.referenced.some((id:unknown)=>typeof id!=="string"||!/^attachment_[a-f0-9]{64}$/.test(id)))
        throw Error("原事项附件引用无法核对。");
      return new Set<string>(reply.referenced);
    }finally{await core.close();}
  }));
  const close = async () => {
    if (closing) return;
    closing = true;
    clearInterval(idle);
    server.close();
    await Promise.allSettled(pending);
    await stopAttachmentSweeps();
    await activity.drain();
    await machine.close();
    const own = JSON.parse(await readFile(lease, "utf8"));
    if (own.instance !== instance) return;
    if (runtime) {
      if (process.platform === "win32") {
        // The current executable is locked until this process exits.
        await writeFile(path.join(runtime, "stopped"), "", { flag: "wx", mode: 0o600 });
      } else {
        await rm(runtime, { recursive: true });
      }
    }
    await unlink(lease);
  };
  const idle = setInterval(() => {
    reclaimRuntimes();
    if (!pending.size && !machine.connected && Date.now() - last > 30 * 60 * 1000) void close();
  }, 30_000);
  idle.unref();
  process.once("SIGTERM",()=>void close());process.once("SIGINT",()=>void close());
  try{await new Promise<void>((resolve,reject)=>{server.once("error",reject);server.listen(0,"127.0.0.1",resolve);});const address=server.address();if(!address||typeof address==="string")throw Error("外部会话宿主无法监听。");await atomicJson(path.join(options.directory,"instance.json"),{version:1,pid:process.pid,instance,port:address.port,secret,capabilities:["skills_tui","claude_skill_catalog","pi_skill_catalog","omp_skill_catalog","background_reply_only","background_read_only","bot_attention","bot_foreground_busy","bot_codex_account_reset"]});}
  catch(error){await close();throw error;}
  reclaimRuntimes();
  void machine.restoreCrewLifecycle().catch(() => {});
  return {close};
}
if (process.env.HETU_AGENT_SERVICE === "1") {
  for await (const chunk of process.stdin) {
    if (String(chunk) === "1") await serveAgentMachine({
      directory: process.env.HETU_AGENT_SERVICE_DIR!,
      profile: process.env.HETU_AGENT_PROFILE!,
      bin: process.env.HETU_AGENT_BIN_DIR!,
      client: process.env.HETU_AGENT_CLIENT!,
      instance: process.env.HETU_AGENT_SERVICE_INSTANCE!,
    });
    break;
  }
}
