import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {BotItemAnswers} from "../src/main/bot-item-answers.ts";
import {BotItemDrafts} from "../src/main/bot-item-drafts.ts";
import {answerText,askText,emptyAnswers,heldAttachments,picksText,splitPicks,validAsk,validAnswers,type BotItemAsk} from "../src/shared/bot-item-questions.ts";

const item_ref={bot_id:"bot_00000000-0000-4000-8000-000000000001",item_id:"botitem_00000000-0000-4000-8000-000000000001",revision:2,sha256:"a".repeat(64)},target={bot_id:item_ref.bot_id,item_id:item_ref.item_id};
const ask:BotItemAsk={context:"请保留来源。",questions:[{prompt:"采用哪份依据？",options:[{label:"原稿"},{label:"新资料",detail:"保留历史"}],recommended:0},{prompt:"保留哪些内容？",options:[{label:"人物, 场景"},{label:"故事\"原文"}],multi:true}]};
const image={attachment_id:"attachment_"+"a".repeat(64),name:"人物.png",mime_type:"image/png",byte_length:68,sha256:"b".repeat(64)};
const publish:import("../src/main/bot-item-drafts.ts").PublishItemAttachments=(_bot,_item,_refs,save)=>save();

test("逐题附件合并后重查预算，原键受理只消费文字和附件都匹配的答案",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-answer-attachments-")),drafts=new BotItemAnswers(profile,async()=>{},publish),entry={...emptyAnswers(2,ask,item_ref),answers:["原图","保留"],attachments:[[image],[]]};
 assert(validAnswers(entry));assert.deepEqual(heldAttachments(entry),[image]);assert(validAnswers({...entry,attachments:[[image],[image]]}));assert(!validAnswers({...entry,attachments:[[image],[{...image,name:"另一个.png"}]]}));
 const put={method:"items_answers_put",...target,question_event_id:2,entry,expected_revision:0,operation_key:"answer-files"};await drafts.request(put);
 const original={method:"items_reply",bot_id:target.bot_id,expected_item_ref:item_ref,reply_to:{question_event_id:2,answers:entry.answers,skipped:[]},operation_key:"send-files"};
 const accepted={state:"succeeded",result:{delivery:"accepted",item_ref}};
 await drafts.submitted(original,accepted);let saved=await drafts.request({method:"items_answers_get",...target});assert.equal(saved.entries[0].answers[0],"原图");assert.equal(saved.entries[0].answers[1],null);assert.deepEqual(saved.entries[0].attachments[0],[image]);
 await drafts.submitted({...original,operation_key:"send-exact-files",reply_to:{...original.reply_to,attachment_ids:[[image.attachment_id],[]]}},accepted);saved=await drafts.request({method:"items_answers_get",...target});assert.deepEqual(saved.entries,[]);
});

test("普通评论的附件随CAS冷启动保持，旧回执不能清除同文但不同附件的新稿",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-comment-attachments-")),drafts=new BotItemDrafts(profile,async()=>{},publish),input={method:"items_draft_put",...target,text:"同文稿",attachments:[image],expected_revision:0,operation_key:"draft-files"};
 await drafts.request(input);const cold=new BotItemDrafts(profile,async()=>{},async()=>{});assert.deepEqual((await cold.request({method:"items_draft_get",...target})).attachments,[image]);await assert.rejects(cold.request({...input,attachments:[]}),/不能更换/);
 const send={method:"items_reply",bot_id:target.bot_id,expected_item_ref:item_ref,text:"同文稿",attachments:[],operation_key:"sent"},receipt={state:"succeeded",result:{item_ref,event_id:3,delivery:"accepted"}};
 await cold.submitted(send,receipt);assert.deepEqual((await cold.request({method:"items_draft_get",...target})).attachments,[image]);
 await cold.submitted({...send,attachments:[image]},receipt);assert.equal((await cold.request({method:"items_draft_get",...target})).text,"");
});
test("显式问题及合并答案保持Unicode、推荐与原选项顺序，不由正文猜按钮",()=>{
 assert(validAsk(ask));assert(!validAsk({questions:[{prompt:7,options:[]}]}));assert(!validAsk({questions:[{prompt:"重复",options:[]},{prompt:"重复",options:[]}]}));assert(!validAsk({questions:[{prompt:"推荐",options:[],recommended:0}]}));assert(!validAsk({questions:[{prompt:"重复选项",options:[{label:"x"},{label:"x"}]}]}));
 assert(askText(ask).includes("原稿（推荐）"));assert.equal(picksText(ask,1,["故事\"原文","人物, 场景"],"还有旁白🌿"),"人物, 场景, 故事\"原文, 还有旁白🌿");assert.deepEqual(splitPicks(ask,1,'人物, 场景, 故事"原文, 还有旁白🌿'),{checks:["人物, 场景",'故事"原文'],other:"还有旁白🌿"});assert.equal(answerText(ask,["原稿","人物, 场景"]),"采用哪份依据？ → 原稿\n\n保留哪些内容？ → 人物, 场景");
 const draft=emptyAnswers(2,ask,item_ref);assert(validAnswers(draft));assert(!validAnswers({...draft,item_ref:{...item_ref,revision:-1}}));assert(!validAnswers({...draft,checks:[["伪造"],[]]}));
});

test("已选、未确认勾选、其他文字与手写目标冷启动恢复，旧窗口CAS拒绝",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-item-answers-")),drafts=new BotItemAnswers(profile,async()=>{},async()=>{}),entry={...emptyAnswers(2,ask,item_ref),answers:["原稿",null],checks:[[],["人物, 场景"]],others:["","另一份意见🌿"],target:1,reopened:0};
 assert.deepEqual(await drafts.request({method:"items_answers_get",...target}),{revision:0,entries:[]});
 const original={method:"items_answers_put",...target,question_event_id:2,entry,expected_revision:0,operation_key:"original-picks"};await drafts.request(original);
 const cold=new BotItemAnswers(profile,async()=>{},async()=>{});assert.deepEqual(await cold.request(original),{revision:1,entries:[entry]});await assert.rejects(cold.request({...original,entry:{...entry,target:null}}),/不能更换/);
 const another={...emptyAnswers(4,ask,item_ref),others:["新问题草稿",""]};await cold.request({...original,question_event_id:4,entry:another,expected_revision:1,operation_key:"new-question"});
 await assert.rejects(drafts.request({...original,operation_key:"stale"}),/另一处变化/);assert.deepEqual((await cold.request({method:"items_answers_get",...target})).entries,[entry,another]);
 await assert.rejects(cold.request({...original,entry:{...entry,item_ref:{...item_ref,item_id:"botitem_00000000-0000-4000-8000-000000000002"}},expected_revision:2,operation_key:"cross-item"}),/原问题草稿/);
});

test("未知与明确拒绝保留答案副本，原键受理只清除确切已发答案，新稿保持",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-item-answer-delivery-")),drafts=new BotItemAnswers(profile,async()=>{},async()=>{}),entry={...emptyAnswers(2,ask,item_ref),answers:["原稿","人物, 场景"]};
 await drafts.request({method:"items_answers_put",...target,question_event_id:2,entry,expected_revision:0,operation_key:"picks"});
 const input={method:"items_reply",bot_id:item_ref.bot_id,expected_item_ref:item_ref,reply_to:{question_event_id:2,answers:entry.answers,skipped:[]},operation_key:"send-once"},receipt={state:"unknown",result:{item_ref,delivery:"unknown"}};
 await drafts.submitted(input,receipt);await drafts.submitted(input,{...receipt,state:"rejected"});assert.deepEqual((await drafts.request({method:"items_answers_get",...target})).entries,[entry]);
 const changed={...entry,answers:["另一窗口的新稿","人物, 场景"]};await drafts.request({method:"items_answers_put",...target,question_event_id:2,entry:changed,expected_revision:1,operation_key:"new-words"});
 await new BotItemAnswers(profile,async()=>{},async()=>{}).submitted(input,{state:"succeeded",result:{item_ref,delivery:"accepted"}});const current=await drafts.request({method:"items_answers_get",...target});assert.equal(current.entries[0].answers[0],"另一窗口的新稿");assert.equal(current.entries[0].answers[1],null);
 await drafts.submitted(input,{state:"succeeded",result:{item_ref,delivery:"accepted"}});assert.equal((await drafts.request({method:"items_answers_get",...target})).revision,current.revision);
});

test("合并结构化答案按固定draft_text清除手写稿，卡片选择保留独立评论",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-item-answer-box-")),drafts=new BotItemDrafts(profile,async()=>{},async()=>{});
 await drafts.request({method:"items_draft_put",...target,text:"手写原答案",expected_revision:0,operation_key:"box"});const input={method:"items_reply",bot_id:item_ref.bot_id,expected_item_ref:item_ref,text:"采用哪份依据？ → 原稿\n\n保留哪些内容？ → 手写原答案",draft_text:null as string|null,operation_key:"combined"},receipt={state:"unknown",result:{item_ref,event_id:3}};
 await drafts.submitted(input,receipt);assert.equal((await drafts.request({method:"items_draft_get",...target})).text,"手写原答案");
 await drafts.submitted({...input,draft_text:"手写原答案"},receipt);assert.equal((await drafts.request({method:"items_draft_get",...target})).text,"");
});
