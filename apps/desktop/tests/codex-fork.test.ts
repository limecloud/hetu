import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,readFile,writeFile} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {CodexSession} from "../src/main/agent/codex-session.ts";
import {atomicJson,recordPath,loadRecord} from "../src/main/agent/session-storage.ts";
import {pathToFileURL} from "node:url";
import {readForkThread,continuationTranscript} from "../src/main/agent/codex-fork.ts";
import {CodexRpc} from "../src/main/agent/codex-rpc.ts";
import {createHash} from "node:crypto";

const history=[0,1].map(index=>({id:"turn-"+index,status:"completed",items:[{id:"user-"+index,type:"userMessage",content:[{type:"text",text:"问题"+index}]},{id:"answer-"+index,type:"agentMessage",text:"回复"+index}]}));

test("原生接续文本读取完整消息，超过草稿容量时保留有效字符和末尾",()=>{
 assert.deepEqual(continuationTranscript(history),{complete:true,text:"作者\n问题0\n\n助手\n回复0\n\n作者\n问题1\n\n助手\n回复1"});
 const result=continuationTranscript([...history,{items:[{type:"agentMessage",text:"稿📝".repeat(7500)+"\r\n末尾\x1b"}]}]);
 assert.equal(result.complete,false);
 assert.match(result.text,/^［已省略较早的会话消息］/);
 assert.match(result.text,/\n末尾$/);
 assert.doesNotMatch(result.text,/回复0|\uFFFD|\x1b/);
 assert.ok(Buffer.byteLength(result.text)<31_000);
});
async function fixture(timeout=5000){
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-fork-unit-")),control=path.join(profile,"control.json"),binary=path.join(profile,"codex"),cwd=path.join(profile,"sandbox");
 await atomicJson(control,{history_turns:history,fork_unsubscribe_keeps_writer:true});await writeFile(path.join(profile,"wire.jsonl"),"");
 const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";await writeFile(binary,"#!/bin/sh\nexec "+[process.execPath,path.resolve(import.meta.dirname,"fixtures/codex-service-engine.mjs"),profile].map(quote).join(" ")+" \"$@\"\n",{mode:0o700});
 const old=process.env.HETU_CODEX_BIN;process.env.HETU_CODEX_BIN=binary;
 const work={workspace_id:"workspace_11111111-1111-4111-8111-111111111111",kind:"novel" as const,object_id:"novel_11111111-1111-4111-8111-111111111111"};
 const create=(id?:string)=>new CodexSession({client:"codex",profile,cwd,work,id,transport:"stdio",timeout,defaultSurface:"gui",launch:{client:"codex",surface:"gui",model:"gpt-6.1-sol",reasoning_effort:"xhigh",service_tier:"fast"},emit:()=>{}}),source=create();
 await source.start();await source.recover();
 const input=(key="original-fork")=>({operation_key:key,generation:source.snapshot().generation!,through_message_id:source.snapshot().messages.find(message=>message.role==="assistant")!.id!});
 const wire=async()=>(await readFile(path.join(profile,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));
 return {source,profile,control,work,cwd,create,input,wire,restore:()=>{if(old===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=old;}};
}

test("原生分叉固定前缀、模型提供方与作品，原键重入和目标恢复不重建线程",async()=>{
 const r=await fixture();let target:CodexSession|undefined;
 try{
  await r.source.updateDraft("原会话未发送的草稿🌿");const before=r.source.snapshot(),input=r.input(),result=await r.source.fork(input);assert.equal(result.state,"accepted");assert(result.session_id);
  assert.equal(r.source.snapshot().thread_id,before.thread_id);assert.equal(r.source.snapshot().generation,before.generation);assert.equal(r.source.snapshot().draft,before.draft);assert.deepEqual(r.source.snapshot().messages,before.messages);
  assert.deepEqual(await r.source.fork(input),result);await assert.rejects(r.source.fork({...input,through_message_id:"other"}),/不能更换来源/);
  target=r.create(result.session_id);const saved=await target.load();assert.notEqual(saved.thread_id,before.thread_id);assert.deepEqual(saved.work_ref,r.work);assert.equal(saved.model,"gpt-6.1-sol");assert.equal(saved.model_provider,"fixture-provider");assert.equal(saved.reasoning_effort,"xhigh");assert.equal(saved.service_tier,"fast");assert.equal(saved.draft,"");assert.deepEqual(saved.messages.map(row=>row.text),["问题0","回复0"]);assert.equal(saved.forked_from?.session_id,before.session_id);
  await target.start();assert.equal(target.snapshot().thread_id,saved.thread_id);assert.equal(target.snapshot().model_provider,"fixture-provider");
  assert.equal(r.source.snapshot().state,"ready");assert((await r.source.models()).data.length>0);
  const forks=(await r.wire()).filter(row=>row.method==="thread/fork");assert.equal(forks.length,1);assert.equal(forks[0].params.lastTurnId,"turn-0");assert.equal(forks[0].params.modelProvider,"fixture-provider");assert.equal(forks[0].params.deferGoalContinuation,true);assert.equal(forks[0].params.config.model_reasoning_effort,"xhigh");assert.equal(forks[0].params.serviceTier,"fast");assert.equal((await r.wire()).filter(row=>row.method==="turn/start").length,0);
 }finally{await target?.stop();await r.source.stop();r.restore();}
});

test("分叉发布前认领历史附件，原会话字节不复制且未发送附件不带入",async()=>{
 const r=await fixture();let source:CodexSession|undefined,target:CodexSession|undefined;
 try{
  const bytes=Buffer.from("原历史参考🌿"),start=await r.source.attachmentRequest({method:"begin",name:"历史参考.txt",mime_type:"text/plain",byte_length:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex"),operation_key:"historical-file"});
  await r.source.attachmentRequest({method:"append",attachment_id:start.attachment_id,offset:0,data:bytes.toString("base64"),operation_key:"append"});const {attachment}=await r.source.attachmentRequest({method:"commit",attachment_id:start.attachment_id,operation_key:"commit"});
  await r.source.updateDraft("原未发送的稿",undefined,{attachments:[attachment]});const id=r.source.snapshot().session_id!;await r.source.stop();
  const file=recordPath(r.profile,r.work,id),saved=await loadRecord(file,r.work,r.cwd);saved!.messages.find(row=>row.role==="user")!.attachments=[attachment];await atomicJson(file,saved);
  source=r.create(id);await source.start();const view=source.snapshot(),fork=await source.fork({operation_key:"with-file",generation:view.generation!,through_message_id:view.messages.find(row=>row.role==="assistant")!.id!});assert.equal(fork.state,"accepted");
  target=r.create(fork.session_id);await target.load();assert.equal((await target.attachmentRequest({method:"read",attachment_id:attachment.attachment_id,offset:0,limit:100})).data,bytes.toString("base64"));
  assert.equal(target.snapshot().draft,"");assert.deepEqual(target.snapshot().gui_attachments??[],[]);assert.deepEqual(target.snapshot().messages.find(row=>row.role==="user")?.attachments,[attachment]);assert.deepEqual(source.snapshot().gui_attachments,[attachment]);
  assert.equal((await r.wire()).filter(row=>row.method==="thread/fork").length,1);assert.equal((await r.wire()).filter(row=>row.method==="turn/start").length,0);
 }finally{await target?.stop();await source?.stop();await r.source.stop();r.restore();}
});

test("已知新线程读取失败沿原键恢复，停止重开不重复fork",async()=>{
 const r=await fixture();let reopened:CodexSession|undefined;
 try{
  await atomicJson(r.control,{history_turns:history,fork_read_error:true});const input=r.input(),id=r.source.snapshot().session_id!,unknown=await r.source.fork(input);assert.equal(unknown.state,"unknown");assert(!unknown.session_id);await assert.rejects(r.source.fork(r.input("second-key")),/查询原分叉/);
  await r.source.stop();await atomicJson(r.control,{history_turns:history});reopened=r.create(id);await reopened.load();const result=await reopened.forkOperation(input.operation_key);assert.equal(result.state,"accepted");const target=await loadRecord(recordPath(r.profile,r.work,result.session_id),r.work,r.cwd);assert(target?.thread_id?.startsWith("fork-"));assert.equal((await r.wire()).filter(row=>row.method==="thread/fork").length,1);assert.equal((await r.wire()).filter(row=>row.method==="turn/start").length,0);
 }finally{await reopened?.stop();await r.source.stop();r.restore();}
});

test("原生占用释放拒绝或回执未知时不发布目标，原键核对后在源仍运行时接续",async()=>{
 for(const mode of ["fork_unsubscribe_reject","fork_unsubscribe_omit_reply"]){
  const r=await fixture();let target:CodexSession|undefined;
  try{
   await atomicJson(r.control,{history_turns:history,[mode]:true});const input=r.input(),result=await r.source.fork(input);assert.equal(result.state,"unknown");assert(!result.session_id);
   const source=await loadRecord(recordPath(r.profile,r.work,r.source.snapshot().session_id),r.work,r.cwd),operation=source!.fork_operations![0];
   assert(operation.native_thread);assert.equal(await loadRecord(recordPath(r.profile,r.work,operation.destination),r.work,r.cwd),undefined);
   await atomicJson(r.control,{history_turns:history});const recovered=await r.source.forkOperation(input.operation_key);assert.equal(recovered.state,"accepted");assert.equal(recovered.session_id,operation.destination);
   target=r.create(recovered.session_id);await target.start();assert.equal(target.snapshot().thread_id,operation.native_thread);assert.equal(r.source.snapshot().state,"ready");
   assert.equal((await r.source.forkOperation(input.operation_key)).state,"accepted");assert.equal(target.snapshot().state,"ready");
   const wire=await r.wire();assert.equal(wire.filter(row=>row.method==="thread/fork").length,1);assert.equal(wire.filter(row=>row.method==="turn/start").length,0);
  }finally{await target?.stop();await r.source.stop();r.restore();}
 }
});

test("临时执行端关闭失败保留原占用，原键核对先确认同一进程退出再发布目标",async t=>{
 const r=await fixture(),request=CodexRpc.prototype.request,close=CodexRpc.prototype.close;let helper:CodexRpc|undefined,failed=false,target:CodexSession|undefined;
 t.mock.method(CodexRpc.prototype,"request",function(this:CodexRpc,method:string,params:unknown,onWritten?:()=>void){if(method==="thread/fork")helper=this;return request.call(this,method,params,onWritten);});
 t.mock.method(CodexRpc.prototype,"close",async function(this:CodexRpc){if(this===helper&&!failed){failed=true;throw Error("隔离临时进程关闭失败");}await close.call(this);});
 try{
  const input=r.input(),result=await r.source.fork(input);assert.equal(result.state,"unknown");assert(helper?.running);
  const record=await loadRecord(recordPath(r.profile,r.work,r.source.snapshot().session_id),r.work,r.cwd),operation=record!.fork_operations![0];
  assert.equal(await loadRecord(recordPath(r.profile,r.work,operation.destination),r.work,r.cwd),undefined);
  const recovered=await r.source.forkOperation(input.operation_key);assert.equal(recovered.state,"accepted");assert.equal(helper.running,false);
  target=r.create(recovered.session_id);await target.start();assert.equal(target.snapshot().thread_id,operation.native_thread);assert.equal(r.source.snapshot().state,"ready");
  assert.equal((await r.wire()).filter(row=>row.method==="thread/fork").length,1);assert.equal((await r.wire()).filter(row=>row.method==="turn/start").length,0);
 }finally{await target?.stop();await r.source.stop();r.restore();}
});

test("原生丢回执不换键补建，明确拒绝与未知结果分开保存且错误脱敏",async()=>{
 for(const mode of ["fork_omit_reply","fork_reject","fork_bad_prefix","fork_unsubscribe_reject"]){const r=await fixture();
  try{await atomicJson(r.control,{history_turns:history,[mode]:true});const input=r.input(),result=await r.source.fork(input);assert.equal(result.state,mode==="fork_reject"?"rejected":"unknown");assert.doesNotMatch(JSON.stringify(result),/private|credential/);assert.equal((await r.source.fork(input)).state,result.state);const observed=await r.source.forkOperation(input.operation_key);assert.equal(observed.state,result.state);assert.equal((await r.wire()).filter(row=>row.method==="thread/fork").length,1);assert.equal((await r.wire()).filter(row=>row.method==="turn/start").length,0);}
  finally{await r.source.stop();r.restore();}
 }
});

test("进行中轮次、旧代次和伪造回复在原生fork前拒绝",async()=>{
 const r=await fixture();try{
  await assert.rejects(r.source.fork({...r.input(),generation:0}),/回复结束/);await assert.rejects(r.source.fork({...r.input(),through_message_id:"not-a-reply"}),/原生轮次/);
  await atomicJson(r.control,{history_turns:[{...history[0],status:"inProgress"}]});await r.source.recover();await assert.rejects(r.source.fork(r.input()),/回复结束/);assert.equal((await r.wire()).filter(row=>row.method==="thread/fork").length,0);
 }finally{await r.source.stop();r.restore();}
});

test("分页历史核对全部前缀，游标循环不能冒充完整历史",async()=>{
 const calls:any[]=[];const request=async(method:string,params:any)=>{calls.push({method,params});return method==="thread/read"?{thread:{id:"source",historyMode:"paginated",turns:[]}}:params.cursor?{data:[history[1]],nextCursor:null}:{data:[history[0]],nextCursor:"next"};};
 assert.deepEqual((await readForkThread(request,"source")).turns,history);assert(calls.every(row=>row.method!=="thread/turns/list"||row.params.itemsView==="full"));
 await assert.rejects(readForkThread(async method=>method==="thread/read"?{thread:{id:"source",historyMode:"paginated"}}:{data:[],nextCursor:"cycle"},"source"),/游标/);
 for(const itemsView of ["notLoaded","summary"])
  await assert.rejects(readForkThread(async method=>method==="thread/read"
   ? {thread:{id:"source",historyMode:"paginated"}} : {data:[{...history[0],itemsView}],nextCursor:null},"source"),/不完整/);
});

test("无窗口公开会话动作返回同一分叉、来源与原operation，Bot和跨作品不能绕过",async()=>{
 const {SessionMachine}=await import(pathToFileURL(path.resolve(import.meta.dirname,"../dist/agent-machine-service.mjs")).href);
 const r=await fixture(),machine=new SessionMachine({profile:path.join(r.profile,"machine"),directory:path.join(r.profile,"collaboration"),bin:path.resolve(import.meta.dirname,"../../../target/debug"),client:"generic"});
 try{
  await r.source.stop();
  const created=await machine.request({method:"create",work_ref:r.work,launch:{client:"codex",surface:"gui",model:"gpt-6.1-sol",reasoning_effort:"xhigh"},operation_key:"create"});
  const started=await machine.request({method:"start",session_id:created.session_id,generation:created.generation,operation_key:"start"});
  const read=await machine.request({method:"read",session_id:created.session_id,format:"conversation"}),message=read.conversation.messages.find((row:any)=>row.role==="assistant");
  const input={method:"fork",session_id:created.session_id,generation:started.generation,through_message_id:message.id,operation_key:"machine-fork"},result=await machine.request(input);
  assert.equal(result.state,"accepted");assert.deepEqual(await machine.request(input),JSON.parse(JSON.stringify(result)));
  const target=await machine.request({method:"read",session_id:result.session_id,format:"conversation"});assert.deepEqual(target.work_ref,r.work);assert.equal(target.forked_from.session_id,created.session_id);assert.notEqual(target.thread_id,started.thread_id);
  const recovered=await machine.request({method:"operation",operation_key:input.operation_key});assert.equal(recovered.state,"succeeded");assert.equal(recovered.result.session_id,result.session_id);
  await assert.rejects(machine.request({...input,work_ref:{...r.work,object_id:"other"},operation_key:"wrong-scope"}),/不属于/);
  const bot=await machine.request({method:"create",work_ref:r.work,launch:{client:"codex",surface:"gui",bot_context:{bot_ref:{bot_id:"bot_11111111-1111-4111-8111-111111111111",revision:1,sha256:"1".repeat(64)},name:"固定Bot",purpose:"只核对不能绕过固定聊天目录。"}},operation_key:"bot-create"});
  await assert.rejects(machine.request({...input,session_id:bot.session_id,generation:bot.generation,operation_key:"bot-bypass"}),/未接入/);
  assert.equal((await r.wire()).filter(row=>row.method==="turn/start").length,0);
 }finally{await machine.close();await r.source.stop();r.restore();}
});

test("派发阶段已持久化但写入回执未落盘时，重启查询仍是未知且不重发",async()=>{
 const r=await fixture();let reopened:CodexSession|undefined;
 try{
  await atomicJson(r.control,{history_turns:history,fork_omit_reply:true});const input=r.input(),result=await r.source.fork(input);assert.equal(result.state,"unknown");const id=r.source.snapshot().session_id!;await r.source.stop();
  const file=recordPath(r.profile,r.work,id),record=JSON.parse(await readFile(file,"utf8"));record.fork_operations[0].state="prepared";assert.equal(record.fork_operations[0].phase,"dispatching");await atomicJson(file,record);
  reopened=r.create(id);await reopened.load();assert.equal((await reopened.forkOperation(input.operation_key)).state,"unknown");await assert.rejects(reopened.fork({...input,operation_key:"new-key"}),/查询原分叉/);assert.equal((await r.wire()).filter(row=>row.method==="thread/fork").length,1);
 }finally{await reopened?.stop();await r.source.stop();r.restore();}
});
