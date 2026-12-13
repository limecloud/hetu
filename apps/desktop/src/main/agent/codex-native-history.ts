import {createHash} from "node:crypto";
import type {AgentNativeHistoryInput,AgentNativeHistoryPage,AgentNativeHistoryEntry} from "../../shared/agent-native-history.ts";
import {verifyCodexIdentity,type CodexIdentityBinding} from "./codex-identity.ts";
import {CodexRpcError} from "./codex-rpc.ts";
import {readCodexGoal} from "../../shared/codex-goal.ts";
import {clipSessionText} from "../../shared/external-message.ts";

type Request=(method:string,params:unknown)=>Promise<any>;
type Scope={request:Request;home:string;check():void};
type Reference={entry:AgentNativeHistoryEntry;fingerprint:string;binding:CodexIdentityBinding;provider:string};
const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
const text=(value:unknown,limit:number)=>typeof value==="string"?clipSessionText(value.replace(/[\u0000-\u001f\u007f]/g," "),limit):"";
const id=(value:unknown):value is string=>typeof value==="string"&&/^[a-zA-Z0-9-]{1,128}$/.test(value);
const fingerprint=(thread:any)=>digest([thread.id,thread.name??null,thread.preview??"",thread.cwd??null,thread.modelProvider,thread.updatedAt,thread.model??null,thread.reasoningEffort??null]);
export const nativeSessionId=(home:string,thread:string)=>"codex-"+digest([home,thread]).slice(0,40);
export const nativeHomeMatches=(binding:CodexIdentityBinding|undefined,home:string)=>!!binding&&binding.home_sha256===createHash("sha256").update(binding.salt+"\n"+JSON.stringify(home)).digest("hex");
export async function assertNativeGoalIdle(request:Request,threadId:string){
 try{const result=await request("thread/goal/get",{threadId});if(result?.goal?.status==="active")throw Error("原生线程仍有活动目标，请先在原执行端暂停。");readCodexGoal(result?.goal,threadId);}
 catch(error){if(!(error instanceof CodexRpcError&&error.delivery==="rejected"&&error.code===-32601))throw error;}
}
export function nativeHistoryFailure(error:unknown):Error{
 return error instanceof CodexRpcError?Error(error.code===-32601?"当前Codex未提供所需的原生历史协议，请检查原安装版本。":"原生历史暂时无法读取，请重试；原会话和草稿已保留。"):error as Error;
}

/** 有界原生目录引用；不读取rollout，不恢复线程，不维护第二份全局索引。 */
export class CodexNativeHistory{
 #refs=new Map<string,Reference>();
 #cursors=new Map<string,{query:string;binding:CodexIdentityBinding;seen:string[]}>();
 async list(scope:Scope,input:AgentNativeHistoryInput):Promise<AgentNativeHistoryPage>{
  const query=input.query??"",limit=input.limit??32;
  if(typeof query!=="string"||query.length>200||/[\u0000-\u001f\u007f]/.test(query)||!Number.isInteger(limit)||limit<1||limit>64)throw Error("原生历史搜索或分页预算无效。");
  const previous=input.cursor?this.#cursors.get(input.cursor):undefined;
  if(input.cursor&&(!previous||previous.query!==query))throw Error("原生历史游标已过期，请重新读取。");
  if(previous&&previous.seen.length>=127)throw Error("原生历史分页达到预算，请缩小搜索范围。");
  const verified=await verifyCodexIdentity(scope.request,scope.home,previous?.binding);scope.check();
  const page=await scope.request("thread/list",{currentAccountOnly:true,modelProviders:[verified.provider],sourceKinds:["cli","vscode","exec","appServer"],sortKey:"updated_at",sortDirection:"desc",archived:false,limit,...(query?{searchTerm:query}:{}),...(input.cursor?{cursor:input.cursor}:{})});scope.check();
  if(!Array.isArray(page?.data)||page.data.length>64||page.nextCursor!==null&&page.nextCursor!==undefined&&(typeof page.nextCursor!=="string"||!page.nextCursor||page.nextCursor.length>8192))throw Error("Codex原生历史目录无法核对。");
  if(page.nextCursor&&(page.nextCursor===input.cursor||previous?.seen.includes(page.nextCursor)))throw Error("Codex原生历史游标循环，已保留当前结果。");
  const seen=new Set<string>(),entries:AgentNativeHistoryEntry[]=[];
  for(const thread of page.data){
   if(!id(thread?.id)||seen.has(thread.id)||thread.modelProvider!==verified.provider||!Number.isSafeInteger(thread.updatedAt)||!Number.isFinite(new Date(thread.updatedAt*1000).getTime())||[thread.model,thread.reasoningEffort].some(value=>value!==null&&value!==undefined&&(typeof value!=="string"||!value||value.length>255||/[\u0000-\u001f\u007f]/.test(value))))throw Error("Codex原生历史身份、渠道、模型或时间无效。");
   seen.add(thread.id);
   if(thread.ephemeral||thread.parentThreadId||thread.attachedToThreadId)continue;
   const signature=fingerprint(thread),reference=digest([verified.binding,signature]);
   const entry:AgentNativeHistoryEntry={native_ref:reference,thread_id:thread.id,client:"codex",title:text(thread.name,100)||text(thread.preview,100)||"未命名对话",preview:text(thread.preview,1200),updated_at:new Date(thread.updatedAt*1000).toISOString(),state:thread.status?.type==="active"?"running":"idle",...(thread.model?{model:text(thread.model,255)}:{}),...(thread.cwd?{cwd:text(thread.cwd,1024)}:{})};
   this.#refs.set(reference,{entry,fingerprint:signature,binding:verified.binding,provider:verified.provider});entries.push(entry);
  }
  while(this.#refs.size>512)this.#refs.delete(this.#refs.keys().next().value!);
  if(page.nextCursor)this.#cursors.set(page.nextCursor,{query,binding:verified.binding,seen:[...(previous?.seen??[]),...(input.cursor?[input.cursor]:[])]});
  while(this.#cursors.size>128)this.#cursors.delete(this.#cursors.keys().next().value!);
  return {entries,next_cursor:page.nextCursor??null};
 }
 async prepare(scope:Scope,reference:string){
  const original=this.#refs.get(reference);if(!original)throw Error("原生历史引用已过期，请重新读取后选择。");
  const verified=await verifyCodexIdentity(scope.request,scope.home,original.binding);scope.check();
  const thread=(await scope.request("thread/read",{threadId:original.entry.thread_id,includeTurns:false}))?.thread;scope.check();
  if(thread?.id!==original.entry.thread_id||thread.modelProvider!==original.provider||fingerprint(thread)!==original.fingerprint)throw Error("原生历史已变化，请重新读取后选择；原会话保持。");
  if(thread.parentThreadId||thread.attachedToThreadId||thread.ephemeral)throw Error("附属或临时线程不能作为独立历史接入。");
  if(!["idle","notLoaded"].includes(thread.status?.type)||thread.canAcceptDirectInput===false)throw Error("原生线程仍在运行或不接受直接输入，请先在原执行端核对停止。");
  await assertNativeGoalIdle(scope.request,thread.id);scope.check();
  return {entry:original.entry,thread,binding:verified.binding,home:scope.home};
 }
}
