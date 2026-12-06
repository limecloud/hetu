import path from "node:path";
import {createHash} from "node:crypto";
import {RecoveryStore} from "./recovery.ts";
import {hasAnswers,validAnswers,type BotItemAnswersDraft} from "../shared/bot-item-questions.ts";
import {isDeepStrictEqual} from "node:util";
import type {PublishItemAttachments} from "./bot-item-drafts.ts";

type Saved={revision:number;entries:BotItemAnswersDraft[];operation_key?:string;request_sha256?:string};
/** 已选与尚在编辑的答案按原问题隔离，宿主受理前保留恢复副本。 */
export class BotItemAnswers{
 #store=new RecoveryStore();
 constructor(private profile:string,private verify:(botId:string,itemId:string)=>Promise<unknown>,private publish:PublishItemAttachments){}
 async request(input:Record<string,any>){
  const get=input.method==="items_answers_get",put=input.method==="items_answers_put",keys=get?["method","bot_id","item_id"]:["method","bot_id","item_id","question_event_id","entry","expected_revision","operation_key"];
  if(!get&&!put||Object.keys(input).some(key=>!keys.includes(key))||!/^bot_[a-f0-9-]{36}$/.test(input.bot_id)||!/^botitem_[a-f0-9-]{36}$/.test(input.item_id))throw Error("问题草稿需要确切Bot及事项。");
  await this.verify(input.bot_id,input.item_id);
  const file=path.join(this.profile,"bot-item-answers",input.bot_id,input.item_id+".json"),saved=await this.#store.read(file),current=(saved??{revision:0,entries:[]}) as Saved;
  if(!Number.isSafeInteger(current.revision)||current.revision<0||!Array.isArray(current.entries)||current.entries.length>128||!current.entries.every(validAnswers)||new Set(current.entries.map(e=>e.question_event_id)).size!==current.entries.length)throw Error("原问题草稿无法核对，请保留文件检查。");
  if(get)return {revision:current.revision,entries:current.entries};
  if(!Number.isSafeInteger(input.question_event_id)||input.question_event_id<1||input.entry!==null&&(!validAnswers(input.entry)||input.entry.question_event_id!==input.question_event_id||input.entry.item_ref.bot_id!==input.bot_id||input.entry.item_ref.item_id!==input.item_id)||!Number.isSafeInteger(input.expected_revision)||input.expected_revision<0||typeof input.operation_key!=="string"||!input.operation_key||input.operation_key.length>160)throw Error("原问题草稿或修订无效。");
  const sha=createHash("sha256").update(JSON.stringify([input.question_event_id,input.entry])).digest("hex");
  if(current.operation_key===input.operation_key){if(sha!==current.request_sha256)throw Error("原问题草稿键不能更换内容。");return {revision:current.revision,entries:current.entries};}
  if(current.revision!==input.expected_revision||!Number.isSafeInteger(current.revision+1))throw Error("问题草稿已在另一处变化，当前输入保持。");
  const entries=current.entries.filter(e=>e.question_event_id!==input.question_event_id);if(input.entry)entries.push(input.entry);if(entries.length>128)throw Error("保留的问题草稿达到上限，请先恢复原输入。");
  const next={revision:current.revision+1,entries,operation_key:input.operation_key,request_sha256:sha};
  const save=()=>this.#store.write(file,next,2*1024*1024);
  const groups=entries.flatMap(entry=>entry.attachments??[]);
  if(groups.some(group=>group.length))await this.publish(input.bot_id,input.item_id,groups,save);
  else await save();
  return {revision:next.revision,entries:next.entries};
 }
 async submitted(input:Record<string,any>,receipt:any){
  if(input.method!=="items_reply"||!input.reply_to||receipt.state!=="succeeded"||receipt.result?.delivery!=="accepted"||receipt.result?.item_ref?.item_id!==input.expected_item_ref.item_id)return;
  const target={bot_id:input.bot_id,item_id:input.expected_item_ref.item_id},current=await this.request({method:"items_answers_get",...target}),original=current.entries.find(e=>e.question_event_id===input.reply_to.question_event_id);if(!original)return;
  const cleared=original.answers.map((word,i)=>word!==null&&word===input.reply_to.answers[i]&&isDeepStrictEqual((original.attachments?.[i]??[]).map(ref=>ref.attachment_id),input.reply_to.attachment_ids?.[i]??[]));
  const entry={...original,answers:original.answers.map((word,i)=>cleared[i]?null:word),...(original.attachments?{attachments:original.attachments.map((refs,i)=>cleared[i]?[]:refs)}:{}),target:original.target!==null&&cleared[original.target]?null:original.target};
  if(JSON.stringify(entry)===JSON.stringify(original))return;
  await this.request({method:"items_answers_put",...target,question_event_id:original.question_event_id,entry:hasAnswers(entry)?entry:null,expected_revision:current.revision,operation_key:"submitted-"+createHash("sha256").update(input.operation_key).digest("hex")});
 }
}
