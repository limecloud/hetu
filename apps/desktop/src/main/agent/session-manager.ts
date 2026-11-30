import path from "node:path";
import { readFile, rename, mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { WorkRef } from "@hetu/plugin-sdk";
import type { AgentSessionEvent, AgentSurface,SessionLaunch } from "../../agent-session-contract.ts";
import { agentSessionSandbox } from "./context.ts";
import { CodexSession } from "./codex-session.ts";
import {ProcessSession} from "./process-session.ts";
import {ExternalAgentSession} from "./external-agent-session.ts";
import { atomicJson, recordPath, defaultSessionId, sessionDirectory,allSessionRecords,type CodexRecord } from "./session-storage.ts";
import type {AgentForkInput} from "../../shared/agent-fork.ts";
import {nativeHomeMatches,nativeSessionId} from "./codex-native-history.ts";
import {SessionLease} from "./session-lease.ts";

const scopeKey = (work?: WorkRef) => work ? [work.workspace_id, work.kind, work.object_id].join("/") : "library";
export class AgentSessions {
  #sessions = new Map<string, CodexSession|ProcessSession|ExternalAgentSession>();
  #selected = new Map<string, string>();
  #loaded?: Promise<void>;
  #loading = new Map<string, Promise<CodexSession|ProcessSession|ExternalAgentSession>>();
  #saving = Promise.resolve();
  #nativeImports=Promise.resolve();
  constructor(privateOptions: { profile: string; machineDirectory?: string; machineMcpBinary?: string; machineNodeBinary?:string;machineRelay?:string;engineGuard?:string; emit: (event: AgentSessionEvent) => void }) { this.options = privateOptions; }
  private options: { profile: string; machineDirectory?: string; machineMcpBinary?: string; machineNodeBinary?:string;machineRelay?:string;engineGuard?:string; emit: (event: AgentSessionEvent) => void };
  get connected(){return [...this.#sessions.values()].some(session=>{const value=session.snapshot(false);return value.terminal_connected||["starting","ready","running","switching","stopping"].includes(value.state);});}
  botBusy(botId:unknown,except:string){return [...this.#sessions.values()].some(session=>{const value=session.snapshot(false);return value.session_id!==except&&value.bot_context?.bot_ref.bot_id===botId&&!value.bot_context?.background_run&&(["starting","running","switching","stopping","uncertain","disconnected"].includes(value.state)||!!value.requests?.length||value.messages.some(row=>["prepared","written","unknown"].includes(row.delivery??"")));});}
  isSelected(session:CodexSession|ProcessSession|ExternalAgentSession,work?:WorkRef) {return this.#selected.get(scopeKey(work))===session.snapshot(false).session_id;}
  async get(work?: WorkRef, defaultSurface: AgentSurface = "tui", selectedId?: string, choose = false, launch?:SessionLaunch) {
    await this.#load();
    const key = scopeKey(work), id = selectedId ?? this.#selected.get(key) ?? defaultSessionId(work);
    let session = this.#sessions.get(id);
    if (session && scopeKey(session.snapshot().work_ref) !== key) throw new Error("会话不属于当前作品。");
    if (!session) {
      let loading = this.#loading.get(id);
      if (!loading) {
        loading = (async () => {
          let saved:any;
          try{saved=JSON.parse(await readFile(recordPath(this.options.profile,work,id),"utf8"));}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
          const config=launch??{client:saved?.client??"codex",surface:saved?.surface??defaultSurface,model:saved?.model,reasoning_effort:saved?.reasoning_effort,service_tier:saved?.service_tier,title:saved?.title,bot_context:saved?.bot_context};
          const base=work?agentSessionSandbox(this.options.profile,work):path.join(this.options.profile,"agent-sessions","sandbox","library");
          const created=config.client==="codex"?new CodexSession({...this.options,client:"codex",id,work,defaultSurface:config.surface,cwd:base,launch:config}):config.surface==="gui"?new ExternalAgentSession({...this.options,id,work,launch:config,cwd:path.join(base,id)}):new ProcessSession({...this.options,id,work,launch:config,cwd:path.join(base,id)});
          await created.load(); this.#sessions.set(id,created);return created;
        })();
        this.#loading.set(id,loading);
      }
      try { session = await loading; } finally { if(this.#loading.get(id) === loading) this.#loading.delete(id); }
    }
    if (!session.snapshot(false).bot_context?.background_run&&(choose || !this.#selected.has(key))) { this.#selected.set(key,id); await this.#saveSelection(); } return session;
  }
  async create(work?: WorkRef, surface: AgentSurface = "tui",launch?:SessionLaunch) {
    const session = await this.get(work, surface, (launch&&launch.client!=="codex"?"terminal-":"codex-") + randomUUID(), true,launch);
    await session.updateDraft("");return session;
  }
  async fork(work:WorkRef|undefined,id:string,input:AgentForkInput){
    const source=await this.get(work,"gui",id,false);
    if(!(source instanceof CodexSession))throw Error("此引擎尚未接入原生分叉。");
    return source.fork(input);
  }
  nativeImport(work:WorkRef|undefined,id:string,input:{native_ref:string;generation:number;operation_key:string},check=()=>{},prepared?:(target:{session_id:string;thread_id:string})=>Promise<void>){
    const run=this.#nativeImports.then(()=>this.#nativeImport(work,id,input,check,prepared));this.#nativeImports=run.then(()=>{},()=>{});return run;
  }
  async #nativeImport(work:WorkRef|undefined,id:string,input:{native_ref:string;generation:number;operation_key:string},check:()=>void,onPrepared?: (target:{session_id:string;thread_id:string})=>Promise<void>){
    if(typeof input.operation_key!=="string"||!input.operation_key||input.operation_key.length>160||/[\u0000-\u001f\u007f]/.test(input.operation_key))throw Error("原生历史登记缺少有效原操作。");
    const source=await this.get(work,"gui",id,false);
    if(!(source instanceof CodexSession)||source.snapshot(false).bot_context)throw Error("此会话尚未接入原生历史。");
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
    for(const [id,session] of this.#sessions) if(scopeKey(session.snapshot().work_ref)===scopeKey(work)&&!(session instanceof CodexSession&&!session.retained)) entries.set(id,session.snapshot() as any);
    return [...entries.entries()].filter(([,value])=>!value.bot_context?.background_run).map(([session_id,value])=>({session_id,client:(value as any).client??"codex",title:value.title ?? "对话",original_title:value.original_title,thread_id:(value as any).thread_id,updated_at:value.updated_at,state:(value as any).state ?? "idle",surface:value.surface ?? "tui"})).sort((a,b)=>b.updated_at.localeCompare(a.updated_at));
  }
  async contains(work:WorkRef|undefined,id:string){
    const session=this.#sessions.get(id);
    return session?scopeKey(session.snapshot(false).work_ref)===scopeKey(work):(await this.list(work)).some(item=>item.session_id===id);
  }
  async remove(work: WorkRef | undefined, id: string, surface: AgentSurface) {
    const session = await this.get(work,surface,id);
    if(session instanceof CodexSession&&!session.retained)throw new Error("此会话记录尚未创建，无需移除。");
    if(["prepared","written","unknown"].includes(session.snapshot().fork_operation?.state??""))throw Error("原分叉结果待核对，请先查询原分叉。");
    if (!["idle","stopped","ready"].includes(session.snapshot().state) || session.snapshot().requests?.length) throw new Error("此会话有运行、未知结果或待答请求，请先核对并停止。");
    await session.stop();
    const directory = path.join(this.options.profile,"agent-sessions","removed");
    await mkdir(directory,{recursive:true,mode:0o700});
    await rename(recordPath(this.options.profile,work,id),path.join(directory,id+"-"+Date.now()+".json"));
    this.#sessions.delete(id);this.#selected.delete(scopeKey(work));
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
}
