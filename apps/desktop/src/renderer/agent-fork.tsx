import React,{useRef,useState} from "react";
import type {AgentForkResult} from "../shared/agent-fork.ts";
import type {SessionSnapshot} from "../agent-session-contract.ts";

export type AgentForkClient={create(messageId:string,key:string):Promise<AgentForkResult>;recover(key:string):Promise<AgentForkResult>;open(id:string):Promise<void>};
/** 创建和打开分开恢复；原生回执已受理时只打开原分叉。 */
export function useAgentFork(snapshot:SessionSnapshot,client:AgentForkClient|undefined,consume?:()=>void){
 const [result,setResult]=useState<AgentForkResult>(),[error,setError]=useState(""),[busy,setBusy]=useState(false),pending=useRef(false);
 const fixed=result??snapshot.fork_operation,unknown=!!fixed&&["prepared","written","unknown"].includes(fixed.state);
 const perform=async(action:()=>Promise<AgentForkResult>,command=false)=>{
  if(!client||pending.current)return;pending.current=true;setBusy(true);setError("");
  try{const value=await action();setResult(value);if(value.state==="accepted"&&value.session_id){if(command)consume?.();await client.open(value.session_id);}else setError(value.error??"原分叉待核对，没有重新创建。");}
  catch(cause){setError((cause as Error).message);}
  finally{pending.current=false;setBusy(false);}
 };
 const progress=busy?"正在打开分叉会话…":unknown?"请先查询原分叉，未创建新分叉。":"";
 return {busy:busy||unknown,progress,run:async(messageId:string,key:string=crypto.randomUUID(),command=false)=>{
  if(unknown)throw Object.assign(Error("请先查询原分叉，未创建新分叉。"),{notSent:true});
  await perform(async()=>{try{return await client!.create(messageId,key);}catch(cause){if(!(cause as Error&{notSent?:boolean}).notSent)setResult({operation_key:key,state:"unknown"});throw cause;}},command);
 },notice:client&&(busy||error||unknown)?<div className="agent-fork-notice" role="status"><span>{busy?progress:error||fixed?.error||"原分叉结果待核对。"}</span>{!busy&&fixed&&<button type="button" onClick={()=>void perform(()=>fixed.state==="accepted"?Promise.resolve(fixed):client.recover(fixed.operation_key))}>{fixed.state==="accepted"?"打开原分叉":"查询原分叉"}</button>}</div>:null};
}
