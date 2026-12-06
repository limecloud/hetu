import {createHash} from "node:crypto";
import type {AgentForkInput,AgentForkOrigin,AgentForkResult} from "../../shared/agent-fork.ts";
import type {CodexRecord} from "./session-storage.ts";
import {terminalContinuationMessage, terminalContinuationText} from "./external-history.ts";
export type CodexForkOperation=AgentForkResult&{sha256:string;destination:string;source_thread:string;source_turn:string;prefix:string[];native_thread?:string;model:string;model_provider:string;reasoning_effort?:string;service_tier?:string|null;at:string;phase:"prepared"|"dispatching"|"finished";seed?:CodexRecord};
const bounded=(value:unknown,max=256):value is string=>typeof value==="string"&&value.length>0&&value.length<=max&&!/[\u0000-\u001f\u007f]/.test(value);
export const forkHash=(input:AgentForkInput)=>createHash("sha256").update(JSON.stringify([input.generation,input.through_message_id])).digest("hex");
export function validateForkInput(input:AgentForkInput){if(!bounded(input.operation_key,160)||!bounded(input.through_message_id)||!Number.isSafeInteger(input.generation)||input.generation<0)throw Error("分叉来源或原操作身份无效。");}
export function validateForkRecords(value:{fork_operations?:CodexForkOperation[];forked_from?:AgentForkOrigin}){
 if(value.fork_operations!==undefined&&(!Array.isArray(value.fork_operations)||value.fork_operations.length>128))throw Error("分叉操作超过记录预算。");
 const keys=new Set<string>();
 for(const row of value.fork_operations??[]){
  if(!row||!bounded(row.operation_key,160)||keys.has(row.operation_key)||!/^[a-f0-9]{64}$/.test(row.sha256)||!/^codex-[a-f0-9-]{36}$/.test(row.destination)||!bounded(row.source_thread)||!bounded(row.source_turn)||!bounded(row.model)||!bounded(row.model_provider)||!bounded(row.at)||!Array.isArray(row.prefix)||!row.prefix.length||row.prefix.length>2000||row.prefix.some(id=>!bounded(id))||row.prefix.at(-1)!==row.source_turn||new Set(row.prefix).size!==row.prefix.length||!["prepared","written","accepted","rejected","unknown"].includes(row.state)||row.native_thread!==undefined&&!bounded(row.native_thread)||row.state==="accepted"&&(!row.native_thread||row.session_id!==row.destination))throw Error("原分叉记录无效，已保留原文件。");
  keys.add(row.operation_key);
  if(!["prepared","dispatching","finished"].includes(row.phase))throw Error("原分叉派发阶段无效。");
  if(row.seed&&(row.seed.session_id!==row.destination||row.seed.forked_from?.operation_key!==row.operation_key||row.seed.fork_operations!==undefined||!Array.isArray(row.seed.messages)||Buffer.byteLength(JSON.stringify(row.seed))>8*1024*1024))throw Error("原分叉准备记录无效。");
 }
 const origin=value.forked_from;if(origin&&(!bounded(origin.session_id,80)||!bounded(origin.thread_id)||!bounded(origin.turn_id)||!bounded(origin.operation_key,160)||!bounded(origin.title,100)))throw Error("原分叉来源记录无效。");
}
/** 只读原生保存历史；分页覆盖不完整时拒绝分叉，不推测缺失前缀。 */
export async function readForkThread(request:(method:string,params:unknown)=>Promise<any>,id:string){
 const thread=(await request("thread/read",{threadId:id,includeTurns:true})).thread;
 if(!thread||thread.id!==id)throw Error("原生线程读取与固定身份不符。");
 if(thread.historyMode==="paginated"){
  const turns:any[]=[],seen=new Set<string>();let cursor:string|undefined;
  for(let page=0;page<32;page++){
   const result=await request("thread/turns/list",{threadId:id,sortDirection:"asc",itemsView:"full",limit:100,...(cursor?{cursor}:{})});
   if(!Array.isArray(result.data))throw Error("原生历史分页无效。");turns.push(...result.data);
   if(turns.length>2000||Buffer.byteLength(JSON.stringify(turns))>8*1024*1024)throw Error("原生历史超过本次分叉核对预算。");
   if(!result.nextCursor){thread.turns=turns;break;}
   if(typeof result.nextCursor!=="string"||seen.has(result.nextCursor)||page===31)throw Error("原生历史游标未推进或超过预算。");seen.add(result.nextCursor);cursor=result.nextCursor;
  }
 }
 if(!Array.isArray(thread.turns)||thread.turns.length>2000||Buffer.byteLength(JSON.stringify(thread.turns))>8*1024*1024||thread.turns.some((turn:any)=>!bounded(turn?.id)||!Array.isArray(turn.items)||turn.itemsView!==undefined&&turn.itemsView!=="full")||new Set(thread.turns.map((turn:any)=>turn.id)).size!==thread.turns.length)throw Error("原生历史前缀无效或不完整。");
 return thread;
}

export function continuationTranscript(turns: { items: unknown[] }[]): { text: string; complete: boolean } {
 const messages: string[] = [];
 for (const turn of turns) for (const item of turn.items) {
  if (!item || typeof item !== "object" || !("type" in item)) continue;
  if (item.type === "agentMessage" && "text" in item && typeof item.text === "string")
   messages.push(terminalContinuationMessage("assistant", item.text));
  if (item.type === "userMessage" && "content" in item && Array.isArray(item.content)) {
   const text = item.content.filter(part => part?.type === "text" && typeof part.text === "string")
    .map(part => part.text).join("\n");
   messages.push(terminalContinuationMessage("user", text));
  }
 }
 return terminalContinuationText(messages.filter(Boolean));
}
