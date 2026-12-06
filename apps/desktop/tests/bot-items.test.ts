import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,readFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import {ExecutionSettings,isExecutionSettings} from "../src/main/execution-settings.ts";
import {assertMcpAppMethod} from "../src/shared/mcp-app-methods.ts";
import {BotItemDrafts} from "../src/main/bot-item-drafts.ts";
import {SessionAttachments} from "../src/main/agent/session-attachments.ts";

const botId="bot_00000000-0000-4000-8000-000000000001",itemRef={bot_id:botId,item_id:"botitem_00000000-0000-4000-8000-000000000001",revision:1,sha256:"a".repeat(64)};
test("事项丢回执沿独立作者入口冷启动恢复原键，其他Bot和评论不会覆盖原决定",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-items-journal-")),input={method:"items_comment",bot_id:botId,expected_item_ref:itemRef,text:"保留我的原意见🌿",operation_key:"original-comment"},calls:any[]=[],receipt={state:"succeeded",operation_key:input.operation_key,item_bot_id:botId,result:{item_ref:{...itemRef,revision:2},sent:false}};let delivered=false;
 const options={profile,runtimeDirectory:profile,desktopDist:profile,cliBinary:process.execPath,works:()=>[],open:async()=>{},confirm:async()=>false,inspectConnection:async()=>({}),request:async(method:string,{method:owner,input:request}:any)=>{
  assert.equal(method,"local_settings/host");assert.equal(owner,"bot_items");calls.push(request);
  if(request.method==="operation"){assert.equal(request.bot_id,botId);if(!delivered)throw Object.assign(Error("原回执不存在"),{code:"not_found"});return receipt;}
  delivered=true;throw Error("已保存但回执丢失");
 }};
 await assert.rejects(new ExecutionSettings(options).request("bot_items",input),/结果待核对/);
 assert.deepEqual(JSON.parse(await readFile(path.join(profile,"bot-items-journal.json"),"utf8")),input);
 const recovered=new ExecutionSettings(options),pending=await recovered.request("bot_items",{method:"items_pending"});assert.deepEqual(pending,{bot_id:botId,operation_key:input.operation_key});assert(!JSON.stringify(pending).includes(input.text));
 await assert.rejects(recovered.request("bot_items",{...input,bot_id:"bot_00000000-0000-4000-8000-000000000002",operation_key:"another"}),/原事项操作待核对/);
 assert.deepEqual(await recovered.request("bot_items",{method:"items_recover",operation_key:input.operation_key,continue_original:true}),receipt);
 assert.equal(calls.filter(call=>call.method==="items_comment").length,1);
 await recovered.request("bot_items",{method:"items_acknowledge",operation_key:input.operation_key});assert.equal(await recovered.request("bot_items",{method:"items_pending"}),null);
});

test("事项评论草稿冷启动保留，原键重放不增版本且迟到旧稿拒绝",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-item-draft-")),checks:any[]=[],verify=async(bot:string,item:string)=>{checks.push({bot,item});};
 const drafts=new BotItemDrafts(profile,verify,async()=>{}),target={bot_id:botId,item_id:itemRef.item_id};
 assert.deepEqual(await drafts.request({method:"items_draft_get",...target}),{revision:0,text:""});
 const original={method:"items_draft_put",...target,expected_revision:0,text:"未提交的事项回复🌿",operation_key:"draft-first"};
 assert.deepEqual(await drafts.request(original),{revision:1,text:original.text});
 const restored=new BotItemDrafts(profile,verify,async()=>{});assert.deepEqual(await restored.request(original),{revision:1,text:original.text});
 await assert.rejects(restored.request({...original,text:"同键换稿"}),/不能更换/);
 await restored.request({...original,expected_revision:1,text:"新稿保持",operation_key:"draft-next"});
 await assert.rejects(restored.request({...original,operation_key:"late"}),/另一处变化/);assert.deepEqual(await restored.request({method:"items_draft_get",...target}),{revision:2,text:"新稿保持"});
 await assert.rejects(restored.request({method:"items_draft_get",...target,item_id:"../other"}),/确切Bot/);assert.equal(checks.length,7);
});

test("回复回执恢复先清除已提交同文稿，另一窗口的新稿和明确拒绝保持",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-item-submitted-")),drafts=new BotItemDrafts(profile,async()=>{},async()=>{}),target={bot_id:botId,item_id:itemRef.item_id};
 const input={method:"items_reply",bot_id:botId,expected_item_ref:itemRef,text:"发送的原评论🌿",operation_key:"x".repeat(160)},receipt={state:"succeeded",result:{item_ref:{...itemRef,revision:2},event_id:2}};
 await drafts.request({method:"items_draft_put",...target,text:input.text,expected_revision:0,operation_key:"before"});
 await new BotItemDrafts(profile,async()=>{},async()=>{}).submitted(input,receipt);assert.deepEqual(await drafts.request({method:"items_draft_get",...target}),{revision:2,text:""});
 await drafts.submitted(input,receipt);assert.equal((await drafts.request({method:"items_draft_get",...target})).revision,2);
 await drafts.request({method:"items_draft_put",...target,text:"另一窗口新稿",expected_revision:2,operation_key:"new-draft"});
 await drafts.submitted(input,receipt);assert.equal((await drafts.request({method:"items_draft_get",...target})).text,"另一窗口新稿");
 await drafts.submitted({...input,text:"另一窗口新稿"},{...receipt,state:"rejected"});assert.equal((await drafts.request({method:"items_draft_get",...target})).text,"另一窗口新稿");
});

test("宿主在回复提交后丢回执，冷启动查询原键先清稿再确认且不再次派发",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-item-crash-receipt-")),target={bot_id:botId,item_id:itemRef.item_id},reply={method:"items_reply",bot_id:botId,expected_item_ref:itemRef,text:"已提交的原评论🌿",operation_key:"reply-before-crash"};let dispatches=0;
 const receipt={state:"succeeded",operation_key:reply.operation_key,item_bot_id:botId,result:{item_ref:{...itemRef,revision:2},event_id:2,delivery:"accepted"}};
 const options={profile,runtimeDirectory:profile,desktopDist:profile,cliBinary:process.execPath,works:()=>[],open:async()=>{},confirm:async()=>false,inspectConnection:async()=>({}),request:async(_method:string,{input}:any)=>{if(input.method==="items_get")return {item_ref:itemRef};if(input.method==="operation")return receipt;if(input.method==="items_reply"){dispatches++;throw Error("Core已保存但宿主尚未取得回执");}throw Error("unexpected "+input.method);}};
 const original=new ExecutionSettings(options);await original.request("bot_items",{method:"items_draft_put",...target,text:reply.text,expected_revision:0,operation_key:"draft"});await assert.rejects(original.request("bot_items",reply),/结果待核对/);
 assert.equal((await original.request("bot_items",{method:"items_draft_get",...target})).text,reply.text);
 const restored=new ExecutionSettings(options);await restored.request("bot_items",{method:"items_recover",operation_key:reply.operation_key});assert.equal((await restored.request("bot_items",{method:"items_draft_get",...target})).text,"");await restored.request("bot_items",{method:"items_acknowledge",operation_key:reply.operation_key});assert.equal(await restored.request("bot_items",{method:"items_pending"}),null);assert.equal(dispatches,1);
});

test("新事项回复先保留附件再写恢复记录，已固定回复只查询原键",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-item-reply-retention-"));
 const journal=path.join(profile,"bot-items-journal.json"),calls:string[]=[];
 const runtime=path.join(profile,"runtime"),store=new SessionAttachments(runtime);
 const owner={work_ref:null,bot_id:botId,item_id:itemRef.item_id},name="原文件.txt",bytes=Buffer.from("ab");
 const mime_type="text/plain",sha256=createHash("sha256").update(bytes).digest("hex");
 const {attachment_id}=await store.request(owner,{method:"begin",name,mime_type,byte_length:bytes.length,sha256,operation_key:"begin"},true);
 await store.request(owner,{method:"append",attachment_id,offset:0,data:bytes.toString("base64"),operation_key:"append"});
 const attachment={attachment_id,name,mime_type,byte_length:bytes.length,sha256};
 const reply={method:"items_reply",bot_id:botId,expected_item_ref:itemRef,text:"固定附件",attachments:[attachment],operation_key:"fixed-attachment"};
 const receipt={state:"unknown",operation_key:reply.operation_key};
 const options={profile,runtimeDirectory:profile,desktopDist:profile,cliBinary:process.execPath,works:()=>[],open:async()=>{},confirm:async()=>false,inspectConnection:async()=>({}),
  request:async(method:string,params:any)=>{
   if(method==="attachments/item-scope"){
    calls.push(method);
    assert.deepEqual(params,{bot_id:botId,item_id:itemRef.item_id});
    await assert.rejects(readFile(journal),{code:"ENOENT"});
    return {profile:runtime,owner};
   }
   const {input}=params;
   calls.push(input.method);
   if(input.method==="items_reply"){
    assert.deepEqual(JSON.parse(await readFile(journal,"utf8")),reply);
    throw Error("原回复回执丢失");
   }
   assert.equal(input.method,"operation");
   assert.equal(input.operation_key,reply.operation_key);
   return receipt;
  },
 };
 const settings=new ExecutionSettings(options);
 await assert.rejects(settings.request("bot_items",reply),/附件尚未提交/);
 assert.equal(await settings.request("bot_items",{method:"items_pending"}),null);
 assert.deepEqual(calls,["attachments/item-scope"]);
 await store.request(owner,{method:"commit",attachment_id,operation_key:"commit"});
 await assert.rejects(settings.request("bot_items",reply),/结果待核对/);
 const restarted=new ExecutionSettings(options);
 assert.deepEqual(await restarted.request("bot_items",{method:"items_recover",operation_key:reply.operation_key}),receipt);
 assert.deepEqual(calls,["attachments/item-scope","attachments/item-scope","items_reply","operation"]);
});

test("事项的明确拒绝解除原恢复项，已读写入独立于内容决定且MCP App入口拒绝",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-items-rejected-")),calls:any[]=[],options={profile,runtimeDirectory:profile,desktopDist:profile,cliBinary:process.execPath,works:()=>[],open:async()=>{},confirm:async()=>false,inspectConnection:async()=>({}),request:async(_method:string,request:any)=>{calls.push(request);if(request.input.method==="items_seen")return {state:"succeeded"};throw Object.assign(Error("原事项已关闭"),{code:"item_closed"});}},settings=new ExecutionSettings(options);
 const result=await settings.request("bot_items",{method:"items_set",bot_id:botId,expected_item_ref:itemRef,patch:{title:"原标题"},operation_key:"closed"});assert.equal(result.state,"rejected");assert.equal(await settings.request("bot_items",{method:"items_pending"}),null);
 await settings.request("bot_items",{method:"items_seen",bot_id:botId,through_event_id:1,expected_catalog_revision:1,operation_key:"seen"});assert.equal(await settings.request("bot_items",{method:"items_pending"}),null);assert.equal(calls.at(-1).method,"bot_items");
 assert.equal(isExecutionSettings("bot_items"),true);assert.throws(()=>assertMcpAppMethod("settings",["bot_items",{method:"items_list",bot_id:botId}]),/当前宿主对话/);
 const invalid=await settings.request("bot_items",{method:"items_set",bot_id:botId,expected_item_ref:itemRef,patch:{status:"done"},actor:{kind:"owner"},operation_key:"forged"});assert.equal(invalid.state,"rejected");assert.equal(calls.length,2);
});

for(const method of ["items_set_many","items_snooze_many"])test(method+" 丢回执后只恢复一个父键，固定全部版本且不拆成逐项重发",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-items-batch-journal-")),other={...itemRef,item_id:"botitem_00000000-0000-4000-8000-000000000002"},input={method,bot_id:botId,expected_item_refs:[itemRef,other],...(method==="items_set_many"?{patch:{status:"waiting",wait:"等待原资料🌿"}}:{until_ms:Date.now()+86400000}),operation_key:"fixed-batch"};
 const receipt={state:"succeeded",operation_key:input.operation_key,item_bot_id:botId,result:{items:[itemRef,other].map((ref,index)=>({item_ref:{...ref,revision:2},event_id:index+3})),catalog_revision:5,sent:false}},calls:any[]=[];let committed=false;
 const options={profile,runtimeDirectory:profile,desktopDist:profile,cliBinary:process.execPath,works:()=>[],open:async()=>{},confirm:async()=>false,inspectConnection:async()=>({}),request:async(_method:string,{input:request}:any)=>{calls.push(request);if(request.method==="operation"){if(committed)return receipt;throw Object.assign(Error("尚无原回执"),{code:"not_found"});}committed=true;throw Error("Core已提交整批，回执暂未送达");}};
 await assert.rejects(new ExecutionSettings(options).request("bot_items",input),/结果待核对/);assert.deepEqual(JSON.parse(await readFile(path.join(profile,"bot-items-journal.json"),"utf8")),input);
 const restored=new ExecutionSettings(options);assert.deepEqual(await restored.request("bot_items",{method:"items_pending"}),{bot_id:botId,operation_key:input.operation_key});await assert.rejects(restored.request("bot_items",{...input,operation_key:"replacement"}),/待核对/);
 assert.deepEqual(await restored.request("bot_items",{method:"items_recover",operation_key:input.operation_key,continue_original:true}),receipt);await restored.request("bot_items",{method:"items_acknowledge",operation_key:input.operation_key});assert.equal(await restored.request("bot_items",{method:"items_pending"}),null);assert.equal(calls.filter(row=>row.method===method).length,1);assert(calls.every(row=>[method,"operation"].includes(row.method)));
 assert.throws(()=>assertMcpAppMethod("settings",["bot_items",input]),/当前宿主对话/);
});
