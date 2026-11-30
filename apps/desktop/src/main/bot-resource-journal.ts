import path from "node:path";
import {isDeepStrictEqual} from "node:util";
import {RecoveryStore} from "./recovery.ts";
/** 工具、技能来源和Bot资料分别保存私密原输入；页面只收到原操作定位。 */
export class BotResourceJournal{
 #store=new RecoveryStore();
 constructor(private options:{profile:string;kind:"tools"|"skills"|"home";label:string;budget:number;valid(input:any):boolean;request(input:Record<string,any>):Promise<any>}){}
 async #pending(){const value=await this.#store.read(path.join(this.options.profile,"bot-"+this.options.kind+"-journal.json"));if(value!==null&&!this.options.valid(value))throw Error("原"+this.options.label+"操作恢复记录无效，请保留文件检查。");return value as Record<string,any>|null;}
 #save(value:Record<string,any>|null){return this.#store.write(path.join(this.options.profile,"bot-"+this.options.kind+"-journal.json"),value,this.options.budget);}
 async request(input:Record<string,any>){
  const {kind,label}=this.options,pending=await this.#pending();
  if(input.method===kind+"_pending"){if(Object.keys(input).length!==1)throw Error(label+"恢复查询不接受额外参数。");return pending?{operation_key:pending.operation_key,bot_id:pending.expected_ref.bot_id}:null;}
  if(input.method===kind+"_recover"||input.method===kind+"_acknowledge"){
   if(Object.keys(input).some(key=>!["method","operation_key","continue_original"].includes(key))||typeof input.operation_key!=="string"||input.continue_original!==undefined&&typeof input.continue_original!=="boolean")throw Error(label+"恢复参数无效。");
   if(!pending||pending.operation_key!==input.operation_key)throw Error(label+"原操作身份不匹配。");
   let result;try{result=await this.options.request({method:"operation",operation_key:pending.operation_key});}catch(error){if((error as Error&{code?:string}).code!=="not_found")throw error;}
   if(input.method===kind+"_acknowledge"){if(!["succeeded","rejected"].includes(result?.state))throw Error("原"+label+"操作仍待核对。");await this.#save(null);return {acknowledged:true};}
   if(result)return result;if(!input.continue_original)return {state:"not_found",operation_key:pending.operation_key};return this.#write(pending);
  }
  if(!this.options.valid(input))return {state:"rejected",operation_key:input.operation_key,error:{code:"invalid_input",message:label+"设置需要固定Bot、目录及原操作。"}};
  if(pending&&!isDeepStrictEqual(input,pending))throw Error("原"+label+"操作待核对，请查询或继续原操作。");
  await this.#save(input);return this.#write(input);
 }
 async #write(input:Record<string,any>){
  try{return await this.options.request(input);}catch(error){const fault=error as Error&{code?:string};
   if(["revision_conflict","invalid_input","unsupported_capability","operation_conflict","forbidden","not_found","hetu.budget_exceeded"].includes(fault.code??"")){await this.#save(null);return {state:"rejected",operation_key:input.operation_key,error:{code:fault.code,message:fault.message}};}
   throw Error(this.options.label+"保存结果待核对，请查询原操作。");
  }
 }
}
