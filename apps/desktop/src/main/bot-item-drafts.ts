import path from "node:path";
import {createHash} from "node:crypto";
import {RecoveryStore} from "./recovery.ts";
import {isDeepStrictEqual} from "node:util";
import {validateAttachments,type SessionAttachment} from "../shared/session-attachments.ts";

type Draft={revision:number;text:string;attachments?:SessionAttachment[];operation_key?:string};
export type PublishItemAttachments = (botId:string,itemId:string,groups:SessionAttachment[][],save:()=>Promise<void>)=>Promise<void>;
/** 私有作者输入沿事项保存；CAS与同键回读防止迟到窗口覆盖新稿。 */
export class BotItemDrafts{
 #store=new RecoveryStore();
 constructor(private profile:string,private verify:(botId:string,itemId:string)=>Promise<unknown>,private publish:PublishItemAttachments){}
 async submitted(input:Record<string,any>,receipt:any){
  if(input.method!=="items_reply"||!["succeeded","unknown"].includes(receipt.state)||receipt.result?.item_ref?.item_id!==input.expected_item_ref.item_id||!Number.isSafeInteger(receipt.result?.event_id))return;
  const submitted=Object.hasOwn(input,"draft_text")?input.draft_text:input.text;if(submitted===null)return;
  const target={bot_id:input.bot_id,item_id:input.expected_item_ref.item_id},current=await this.request({method:"items_draft_get",...target});
  // 只清除已经随原意图保存的同文稿；另一窗口的新稿保留。
  if(current.text===submitted&&isDeepStrictEqual(current.attachments??[],input.draft_attachments??input.attachments??[]))await this.request({method:"items_draft_put",...target,text:"",attachments:[],expected_revision:current.revision,operation_key:"submitted-"+createHash("sha256").update(input.operation_key).digest("hex")});
 }
 async request(input:Record<string,any>){
  const keys=input.method==="items_draft_get"?["method","bot_id","item_id"]:["method","bot_id","item_id","text","attachments","expected_revision","operation_key"];
  if(Object.keys(input).some(key=>!keys.includes(key))||!/^bot_[a-f0-9-]{36}$/.test(input.bot_id)||!/^botitem_[a-f0-9-]{36}$/.test(input.item_id))throw Error("事项草稿需要确切Bot及事项。");
  await this.verify(input.bot_id,input.item_id);
  const file=path.join(this.profile,"bot-item-drafts",input.bot_id,input.item_id+".json"),saved=await this.#store.read(file),current=(saved??{revision:0,text:""}) as Draft;
  if(!Number.isSafeInteger(current.revision)||current.revision<0||typeof current.text!=="string")throw Error("原事项草稿无法核对，请保留文件检查。");
  const old=validateAttachments(current.attachments),output=(value:Draft)=>({revision:value.revision,text:value.text,...(value.attachments?.length?{attachments:value.attachments}:{})});
  if(input.method==="items_draft_get")return output(current);
  if(input.method!=="items_draft_put"||typeof input.text!=="string"||[...input.text].length>8000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(input.text)||!Number.isSafeInteger(input.expected_revision)||input.expected_revision<0||typeof input.operation_key!=="string"||!input.operation_key||input.operation_key.length>160)throw Error("事项草稿文字或原修订无效。");
  const attachments=input.attachments===undefined?old:validateAttachments(input.attachments);
  if(current.operation_key===input.operation_key){if(current.text!==input.text||!isDeepStrictEqual(old,attachments))throw Error("原草稿键不能更换文字或附件。");return output(current);}
  if(input.expected_revision!==current.revision||!Number.isSafeInteger(current.revision+1))throw Error("事项草稿已在另一处变化，当前输入保持。");
  const next={revision:current.revision+1,text:input.text,...(attachments.length?{attachments}:{}),operation_key:input.operation_key};
  const save=()=>this.#store.write(file,next,64*1024);
  if(attachments.length)await this.publish(input.bot_id,input.item_id,[attachments],save);
  else await save();
  return output(next);
 }
}
