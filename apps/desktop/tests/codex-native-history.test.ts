import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,readFile} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {AgentSessions} from "../src/main/agent/session-manager.ts";
import {atomicJson,recordPath,loadRecord} from "../src/main/agent/session-storage.ts";
import {CodexSession} from "../src/main/agent/codex-session.ts";
import {createHash} from "node:crypto";
import {pathToFileURL} from "node:url";
import {CODEX_COMMAND_REVISION} from "../src/shared/codex-conversation.ts";

const native=(index=0)=>({id:"native-history-"+index,name:"原生对话"+index,preview:"原引擎预览",model:"gpt-6.1-sol",modelProvider:"fixture-provider",reasoningEffort:"xhigh",cwd:"/original/unrelated/project",updatedAt:1700000000+index,status:{type:"notLoaded"},ephemeral:false});
const work={workspace_id:"workspace_11111111-1111-4111-8111-111111111111",kind:"novel" as const,object_id:"novel_11111111-1111-4111-8111-111111111111"};
async function fixture(){
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-native-history-unit-")),binary=path.join(profile,"codex"),control=path.join(profile,"control.json"),wire=path.join(profile,"wire.jsonl");
 await atomicJson(control,{native_provider:"fixture-provider",native_threads:[native()]});await writeFile(wire,"");
 const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
 await writeFile(binary,"#!/bin/sh\nexec "+[process.execPath,path.resolve(import.meta.dirname,"fixtures/codex-service-engine.mjs"),profile].map(quote).join(" ")+" \"$@\"\n",{mode:0o700});
 const prior=process.env.HETU_CODEX_BIN;process.env.HETU_CODEX_BIN=binary;
 const sessions=new AgentSessions({profile,emit:()=>{}}),source=await sessions.create(work,"gui",{client:"codex",surface:"gui"});assert(source instanceof CodexSession);await source.start();
 const state=async(patch:Record<string,unknown>)=>atomicJson(control,{...JSON.parse(await readFile(control,"utf8")),...patch});
 return {profile,control,sessions,source,state,wire:async()=>(await readFile(wire,"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line)),close:async()=>{await sessions.stopAll();if(prior===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=prior;}};
}

test("原生目录分页、标题搜索和当前账号渠道固定，列目录不恢复线程或发送轮次",async()=>{
 const r=await fixture();try{
  const name="甲".repeat(99),preview="乙".repeat(1199);
  await r.state({native_threads:[{...native(0),name:name+"\u{20000}",preview:preview+"\u{20000}"},native(1),native(2)],native_page_size:1});
  const before=r.source.snapshot(),first=await r.source.nativeHistory({limit:1});assert.equal(first.entries.length,1);assert.equal(first.next_cursor,"1");
  assert.equal(first.entries[0].title,name);assert.equal(first.entries[0].preview,preview);
  const second=await r.source.nativeHistory({cursor:first.next_cursor!,limit:1});assert.equal(second.entries[0].title,"原生对话1");
  await assert.rejects(r.source.nativeHistory({cursor:first.next_cursor!,query:"另一个搜索"}),/游标已过期/);
  const searched=await r.source.nativeHistory({query:"对话2"});assert.equal(searched.entries[0].thread_id,"native-history-2");
  const wire=await r.wire(),lists=wire.filter(row=>row.method==="thread/list");assert(lists.every(row=>row.params.currentAccountOnly===true&&row.params.modelProviders[0]==="fixture-provider"&&!row.params.cwd));
  assert.equal(wire.filter(row=>row.method==="thread/resume"||row.method==="turn/start").length,0);assert.deepEqual(r.source.snapshot(),before);
 }finally{await r.close();}
});

test("原线程登记沿当前WorkRef、沙箱和原模型，原键重入及关闭重开不补建线程",async()=>{
 const r=await fixture();try{
  await r.source.updateDraft("原会话新稿🌿");const before=r.source.snapshot(),page=await r.source.nativeHistory({}),input={native_ref:page.entries[0].native_ref,generation:before.generation!,operation_key:"native-original"};
  const result=await r.sessions.nativeImport(work,before.session_id!,input);assert.equal(result.thread_id,page.entries[0].thread_id);assert.deepEqual(await r.sessions.nativeImport(work,before.session_id!,input),result);
  const target=await r.sessions.get(work,"gui",result.session_id,false);await target.load();assert.equal(target.snapshot().model,"gpt-6.1-sol");assert.equal(target.snapshot().reasoning_effort,"xhigh");assert.equal(target.snapshot().messages.length,0);
  const raw=JSON.parse(await readFile(recordPath(r.profile,work,result.session_id),"utf8"));assert.notEqual(raw.cwd,native().cwd);assert.deepEqual(raw.work_ref,work);assert.equal(raw.native_origin.operation_key,"native-original");assert.equal(raw.engine_identity.schema_version,1);assert.equal(raw.messages.length,0);
  await target.start();assert.equal(target.snapshot().thread_id,native().id);await target.updateDraft("恢复线程独立草稿");await target.stop();
  const reopened=new CodexSession({client:"codex",profile:r.profile,cwd:raw.cwd,work,id:result.session_id,transport:"stdio",emit:()=>{}});try{await reopened.start();assert.equal(reopened.snapshot().thread_id,native().id);assert.equal(reopened.snapshot().draft,"恢复线程独立草稿");}finally{await reopened.stop();}
  const wire=await r.wire();assert.equal(wire.filter(row=>row.method==="thread/start").length,1);assert.equal(wire.filter(row=>row.method==="turn/start").length,0);assert(wire.filter(row=>row.method==="thread/resume").every(row=>row.params.cwd===raw.cwd));assert.equal(r.source.snapshot().thread_id,before.thread_id);assert.equal(r.source.snapshot().draft,before.draft);
 }finally{await r.close();}
});

test("元数据过期、原生运行、活动目标和账号改变均在登记前拒绝",async()=>{
 for(const mode of ["stale","running","goal","account"]){const r=await fixture();try{
  const page=await r.source.nativeHistory({});
  if(mode==="stale")await r.state({native_threads:[{...native(),updatedAt:1800000000}]});
  if(mode==="running")await r.state({native_threads:[{...native(),status:{type:"active"}}]});
  if(mode==="goal")await r.state({native_goal:{status:"active"}});
  if(mode==="account")await r.state({native_account:{account:{type:"chatgpt",email:"isolated@example.invalid"},requiresOpenaiAuth:true}});
  await assert.rejects(r.sessions.nativeImport(work,r.source.snapshot().session_id!,{native_ref:page.entries[0].native_ref,generation:r.source.snapshot().generation!,operation_key:"refused-"+mode}),/变化|运行|活动目标|身份/);
  assert.equal((await r.sessions.list(work)).length,1);assert.equal((await r.wire()).filter(row=>row.method==="thread/resume"||row.method==="turn/start").length,0);
 }finally{await r.close();}}
});

test("跨作品已有原线程、旧输入代次和Bot来源不能借原生目录扩大范围",async()=>{
 const r=await fixture();try{
  const page=await r.source.nativeHistory({}),input={native_ref:page.entries[0].native_ref,generation:r.source.snapshot().generation!,operation_key:"first"};
  await assert.rejects(r.sessions.nativeImport(work,r.source.snapshot().session_id!,{...input,generation:0}),/来源会话已变化/);
  await r.sessions.nativeImport(work,r.source.snapshot().session_id!,input);
  const other={...work,object_id:"novel_other"},source=await r.sessions.create(other,"gui",{client:"codex",surface:"gui"});assert(source instanceof CodexSession);
  const second=await source.nativeHistory({});await assert.rejects(r.sessions.nativeImport(other,source.snapshot().session_id!,{...input,native_ref:second.entries[0].native_ref,generation:source.snapshot().generation!,operation_key:"cross-work"}),/其他作品/);
  const bot=await r.sessions.create(work,"gui",{client:"codex",surface:"gui",bot_context:{bot_ref:{bot_id:"bot_11111111-1111-4111-8111-111111111111",revision:1,sha256:"1".repeat(64)},name:"固定Bot",purpose:"核对目录边界"}});assert(bot instanceof CodexSession);await assert.rejects(bot.nativeHistory({}),/固定会话目录/);
 }finally{await r.close();}
});

test("登记前范围变化不落盘，目标激活的恢复竞态不执行resume",async()=>{
 const r=await fixture();try{
  const page=await r.source.nativeHistory({}),input={native_ref:page.entries[0].native_ref,generation:r.source.snapshot().generation!,operation_key:"scope-change"};let calls=0;
  await assert.rejects(r.sessions.nativeImport(work,r.source.snapshot().session_id!,input,()=>{if(++calls>=3)throw Error("范围已变化");}),/范围已变化/);assert.equal((await r.sessions.list(work)).length,1);
  const result=await r.sessions.nativeImport(work,r.source.snapshot().session_id!,{...input,operation_key:"valid"}),target=await r.sessions.get(work,"gui",result.session_id,false);
  await r.state({native_goal:{status:"active"}});await assert.rejects(target.start(),/活动目标/);assert.equal((await r.wire()).filter(row=>row.method==="thread/resume").length,0);
 }finally{await r.close();}
});

test("游标循环、伪造引用和附属线程不能冒充可恢复全局历史",async()=>{
 const r=await fixture();try{
  await r.state({native_threads:[native(0),{...native(1),parentThreadId:"parent"}],native_cursor_cycle:true});
  const page=await r.source.nativeHistory({});assert.equal(page.entries.length,1);await assert.rejects(r.source.nativeHistory({cursor:page.next_cursor!}),/游标循环/);
  await assert.rejects(r.source.prepareNativeImport("a".repeat(64)),/引用已过期/);assert.equal((await r.wire()).filter(row=>row.method==="thread/resume"||row.method==="turn/start").length,0);
 }finally{await r.close();}
});

test("无窗口机器入口复用目录、登记和原键，丢失回执只核对已登记目标",async()=>{
 const {SessionMachine}=await import(pathToFileURL(path.resolve(import.meta.dirname,"../dist/agent-machine-service.mjs")).href),r=await fixture(),profile=path.join(r.profile,"machine");
 const machine=new SessionMachine({profile,directory:path.join(r.profile,"collaboration"),bin:path.resolve(import.meta.dirname,"../../../target/debug"),client:"generic"});
 try{
  const source=await machine.request({method:"create",work_ref:work,launch:{client:"codex",surface:"gui"},operation_key:"create"});
  const page=await machine.request({method:"native_history",session_id:source.session_id,generation:source.generation});assert.equal(page.entries.length,1);
  const input={method:"native_import",session_id:source.session_id,generation:source.generation,native_ref:page.entries[0].native_ref,operation_key:"machine-native-original"},result=await machine.request(input);
  assert.equal(result.thread_id,native().id);assert.deepEqual(await machine.request(input),result);assert.deepEqual((await machine.request({method:"read",session_id:result.session_id})).work_ref,work);
  const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex"),file=path.join(profile,"machine-operations",digest(input.operation_key)+".json"),{record_sha256,...record}=JSON.parse(await readFile(file,"utf8"));
  record.state="dispatching";delete record.result;await atomicJson(file,{...record,record_sha256:digest(record)});
  const query=await machine.request({method:"operation",operation_key:input.operation_key});assert.equal(query.state,"succeeded");assert.deepEqual(query.result,result);assert.equal((await r.wire()).filter(row=>row.method==="thread/resume"||row.method==="turn/start").length,0);
  await assert.rejects(machine.request({...input,work_ref:{...work,object_id:"other"},operation_key:"wrong-work"}),/不属于此作品/);
 }finally{await machine.close();await r.close();}
});

test("清除上下文保留原生来源在旧边界，损坏来源不能在重开时串到新线程",async()=>{
 const r=await fixture();try{
  const page=await r.source.nativeHistory({}),result=await r.sessions.nativeImport(work,r.source.snapshot().session_id!,{native_ref:page.entries[0].native_ref,generation:r.source.snapshot().generation!,operation_key:"native-clear"}),target=await r.sessions.get(work,"gui",result.session_id,false);assert(target instanceof CodexSession);await target.start();
  await target.command({command_name:"clear",command_arguments:"",command_revision:CODEX_COMMAND_REVISION,generation:target.snapshot().generation!,attempt_id:"clear-original"});
  const file=recordPath(r.profile,work,result.session_id),saved=JSON.parse(await readFile(file,"utf8"));assert.equal(saved.native_origin,undefined);assert.equal(saved.thread_id,undefined);assert.equal(saved.context_archives[0].projection.native_origin.thread_id,native().id);assert(await loadRecord(file,work,saved.cwd));
  saved.context_archives[0].projection.native_origin.thread_id="another-thread";await atomicJson(file,saved);const broken=await readFile(file,"utf8");await assert.rejects(loadRecord(file,work,saved.cwd),/固定上下文损坏/);assert.equal(await readFile(file,"utf8"),broken);
 }finally{await r.close();}
});
