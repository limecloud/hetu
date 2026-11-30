import type {CodexRpc} from "./codex-rpc.ts";
import {CodexRpcError} from "./codex-rpc.ts";
import {readCodexGoal,type CodexThreadGoal} from "../../shared/codex-goal.ts";

type GoalSettings={model?:string;effort?:string|null;serviceTier?:string|null};
type GoalRead={supported:false}|{supported:true;goal:CodexThreadGoal|null};

/** 只处理原生读回与设置回执；目标、操作账本和输入权仍归CodexSession。 */
export class CodexGoalProtocol{
 #settings:GoalSettings={};
 #thread?:string;
 #revision=0;
 observeSettings(value:unknown,threadId:string){
  const row=value as GoalSettings|undefined;if(!row||typeof row!=="object"||Array.isArray(row))return;
  this.#thread=threadId;this.#settings={...(typeof row.model==="string"?{model:row.model}:{}),...(typeof row.effort==="string"||row.effort===null?{effort:row.effort}:{}),...(typeof row.serviceTier==="string"||row.serviceTier===null?{serviceTier:row.serviceTier}:{})};++this.#revision;
 }
 async read(rpc:Pick<CodexRpc,"request">,threadId:string):Promise<GoalRead>{
  let reply:any;
  try{reply=await rpc.request("thread/goal/get",{threadId});}
  catch(error){if(error instanceof CodexRpcError&&error.delivery==="rejected"&&(error.code===-32601||/^goals feature is disabled[.!]?$/i.test(error.message)))return {supported:false};throw error;}
  if(!reply||typeof reply!=="object"||!Object.hasOwn(reply,"goal"))return {supported:false};
  return {supported:true,goal:readCodexGoal(reply.goal,threadId)};
 }
 async installSettings(rpc:Pick<CodexRpc,"request">,threadId:string,settings:GoalSettings,check:()=>void,timeout:number,onWritten:()=>void){
  check();const equivalent=()=>this.#thread===threadId&&Object.entries(settings).every(([key,value])=>key==="serviceTier"&&value===null?this.#settings.serviceTier===null||this.#settings.serviceTier==="default":this.#settings[key as keyof GoalSettings]===value);
  // 相同设置已经由当前线程的原生通知证实，无需再写；幂等写入可能不再发送通知。
  if(equivalent())return;
  const before=this.#revision,deadline=Date.now()+timeout;
  await rpc.request("thread/settings/update",{threadId,...settings},onWritten);check();
  // 空成功回执不足以证明设置已应用，必须收到这次请求之后的原生设置通知。
  const matches=()=>this.#revision>before&&equivalent();
  while(!matches()){
   check();if(Date.now()>=deadline)throw Error("原生模型设置尚未核验，目标没有激活。请核对后重新设置。");
   await new Promise(resolve=>setTimeout(resolve,10));
  }
  check();
 }
}
