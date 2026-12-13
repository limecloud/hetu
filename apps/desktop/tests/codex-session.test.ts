import test from "node:test";
import {createHash, randomUUID} from "node:crypto";
import { fork, spawnSync } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rename, rm, stat, symlink, writeFile, chmod, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import os from "node:os";
import { CodexSession } from "../src/main/agent/codex-session.ts";
import { projectCodexAccountUsage } from "../src/shared/codex-account-usage.ts";
import {CodexIdentityError} from "../src/main/agent/codex-identity.ts";
import { loadRecord, atomicJson,recordPath,defaultSessionId } from "../src/main/agent/session-storage.ts";
import { SessionLease, sessionLeaseName } from "../src/main/agent/session-lease.ts";
import { originalProcessAlive, windowsStartTime } from "../src/main/agent/process-identity.ts";
import {TerminalStatus} from "../src/main/agent/terminal-status.ts";
import {toolOutput} from "../src/main/agent/tool-output.ts";
import type {AgentSessionEvent,SessionLaunch} from "../src/agent-session-contract.ts";
import type {WorkRef} from "@hetu/plugin-sdk";
import {createRequire} from "node:module";
import {codexHttpStatus} from "../src/main/agent/codex-http-status.ts";
import {botRecordDigest} from "../src/main/agent/bot-record-digest.ts";
import {prepareCodexModelEngine} from "./fixtures/codex-model-engine.ts";
import {CodexDesktopClient} from "../src/main/agent/codex-desktop-client.ts";
import { codexDesktopIdentity } from "../src/main/agent/codex-desktop-worker.ts";
import { readPtyEndpoint } from "../src/main/agent/pty-host-protocol.ts";
import { codexWorkerRoster } from "../src/shared/codex-workers.ts";
import { AgentAttention } from "../src/main/agent-attention.ts";
import {AgentSessions} from "../src/main/agent/session-manager.ts";
import {SlackBotService} from "../src/main/slack-bot-service.ts";
import {LinearBotService} from "../src/main/linear-bot-service.ts";
import { crewMcpServer, crewMessagesTool } from "../src/main/agent/crew-mcp-caller.ts";
import { reclaimDesktopRuntimes, trackDesktopRuntime } from "../src/main/agent/desktop-runtime-recovery.ts";

const changedIdentity=(error:unknown)=>error instanceof CodexIdentityError&&error.authentication.state==="changed";

test("Codex 固定运行时保留正在启动和仍存活的进程组，只回收退出后已核对的目录", {
  skip: process.platform === "win32",
}, async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), "hetu-codex-runtime-"));
  const root = path.join(profile, "agent-sessions", "pty-hosts");
  const file = (directory: string) => path.join(directory, "codex-owner.json");
  const make = async () => {
    const directory = path.join(root, "runtime-" + randomUUID());
    await mkdir(directory, { recursive: true });
    return directory;
  };
  const dead = spawnSync(process.execPath, ["-e", ""]).pid;
  assert(dead > 1);
  try {
    const directory = await make();
    const tracking = await trackDesktopRuntime(directory, "codex");
    const [first, second] = await Promise.all([tracking.reserve(), tracking.reserve()]);
    assert.equal(JSON.parse(await readFile(file(directory), "utf8")).pending, 2);
    await Promise.all([first(dead), second(undefined)]);
    assert.deepEqual(JSON.parse(await readFile(file(directory), "utf8")), {
      version: 1, pid: process.pid, pending: 0, groups: [dead],
    });
    assert.equal(await tracking.close(), true);
    await assert.rejects(tracking.reserve(), /正在退出/);

    const deadRuntime = await make();
    const liveGroup = await make();
    const unresolved = await make();
    const untracked = await make();
    await atomicJson(file(deadRuntime), { version: 1, pid: dead, pending: 0, groups: [dead] });
    await atomicJson(file(liveGroup), { version: 1, pid: dead, pending: 0, groups: [process.pid] });
    await atomicJson(file(unresolved), { version: 1, pid: dead, pending: 1, groups: [] });
    await reclaimDesktopRuntimes(profile);
    await assert.rejects(stat(deadRuntime), { code: "ENOENT" });
    for (const kept of [directory, liveGroup, unresolved, untracked]) assert((await stat(kept)).isDirectory());
  } finally {
    await rm(profile, { recursive: true, force: true });
  }
});

test("同文重试保持拒绝回执，跨轮重号和旧轮重放不消费新草稿", {skip:process.platform==="win32"}, async () => {
 const r=await serviceSession();
 try {
  const {thread_id}=await r.value.start();
  const send=(attempt_id:string)=>r.value.send("继续","继续",{attempt_id});
  await atomicJson(r.control,{reject_thread_id:thread_id});
  await assert.rejects(send("first"));
  await atomicJson(r.control,{turn_reply_delay_ms:60});
  await send("second");
  const users=()=>r.value.snapshot().messages.filter(row=>row.role==="user");
  assert.equal(users()[0].delivery,"rejected");
  assert.equal(users()[1].item_id,"user-1");
  await atomicJson(r.control,{action:"complete"});await r.until(()=>r.value.snapshot().state==="ready");
  await r.value.updateDraft("继续");
  await atomicJson(r.control,{reject_thread_id:thread_id,replay_before_rejection:true});
  await assert.rejects(send("third"));
  assert.equal(r.value.snapshot().draft,"继续");
  await atomicJson(r.control,{reuse_user_id:true,turn_reply_delay_ms:60});
  await send("fourth");
  await atomicJson(r.control,{action:"worker-events",events:[
   ...["turn-1","turn-2"].map(turnId=>({method:"item/started",params:{turnId,item:{type:"commandExecution",id:"same",command:"fixture"}}})),
   ...["turn-2",null,"turn-1"].map(turnId=>({method:"item/commandExecution/outputDelta",params:{turnId,itemId:"same",delta:turnId??"歧义"}})),
   {method:"item/agentMessage/delta",params:{turnId:"turn-2",itemId:"user-1",delta:"回复"}}
  ]});
  await r.until(()=>r.value.snapshot().messages.some(row=>row.role==="assistant"&&row.text==="回复"));
  assert.deepEqual(r.value.snapshot().tools?.filter(row=>row.id==="same").map(row=>[row.turn_id,row.output]),[["turn-1","turn-1"],["turn-2","turn-2"]]);
  assert.deepEqual(users().filter(row=>row.item_id==="user-1").map(row=>[row.id,row.turn_id,row.text]),[["second","turn-1","继续"],["fourth","turn-2","继续"]]);
  assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="turn/start").length,4);
 } finally { await r.value.stop(); r.restore(); }
});

test("迟到的线程读取保留已经收到的轮次结束通知", {skip:process.platform==="win32"}, async () => {
 const r=await serviceSession();
 try {
  await r.value.start();
  const original=await r.value.send("原轮次输入");
  assert.equal(original.state,"running");
  await atomicJson(r.control,{complete_before_thread_read_reply:true});
  const recovered=await r.value.recover();
  assert.equal(recovered.thread_id,original.thread_id);
  assert.equal(recovered.state,"ready");
  assert.equal(recovered.turn_id,undefined);
  assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="turn/start").length,1);
 } finally { await r.value.stop(); r.restore(); }
});

test("事项回复复用原Bot线程且不消费同文草稿，原消息身份查询不追加轮次",{skip:process.platform==="win32"},async()=>{
 const bot_context={bot_ref:{bot_id:"bot_11111111-1111-4111-8111-111111111111",revision:1,sha256:"1".repeat(64)},name:"固定事项助手",purpose:"核对原依据。"};
 const r=await serviceSession({client:"codex",surface:"gui",model:"gpt-6.1-sol",bot_context});
 try{const before=await r.value.start();await r.value.updateDraft("完全相同的作者输入🌿");await r.value.sendItemReply("固定事项上下文","完全相同的作者输入🌿","original-item-reply");
  assert.equal(r.value.snapshot().draft,"完全相同的作者输入🌿");assert.equal(r.value.snapshot().thread_id,before.thread_id);assert.equal(r.value.snapshot().messages.find(row=>row.id==="original-item-reply")?.preserve_draft,true);
  await atomicJson(r.control,{action:"complete"});await r.until(()=>r.value.snapshot().state==="ready");await r.value.sendItemReply("固定事项上下文","完全相同的作者输入🌿","original-item-reply");assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="turn/start").length,1);
 }finally{await r.value.stop();r.restore();}
});

test("TUI事项派发期间拒绝并发终端输入，原PTY与双方草稿保持",{skip:process.platform==="win32"},async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-item-input-owner-")),model=await prepareCodexModelEngine(profile),previous=process.env.HETU_CODEX_BIN;
 process.env.HETU_CODEX_BIN=model.binary;
 const bot_context={bot_ref:{bot_id:"bot_11111111-1111-4111-8111-111111111111",revision:1,sha256:"1".repeat(64)},name:"输入权助手",purpose:"保持原线程。"},value=new CodexSession({client:"codex",profile,cwd:path.join(profile,"sandbox"),defaultSurface:"tui",launch:{client:"codex",surface:"tui",model:"gpt-6.1-sol",bot_context},emit:()=>{}});
 try{
  const first=await value.start();await value.updateDraft("TUI原稿🌿");await value.switchSurface("gui");await value.updateDraft("GUI原稿🌿");await value.switchSurface("tui");
  await atomicJson(path.join(profile,"control.json"),{turn_reply_delay_ms:500});
  const sending=value.sendItemReply("原事项的固定输入","原事项回复","original-item-owner");
  const deadline=Date.now()+5000;while(!value.snapshot(false).messages.some(row=>row.id==="original-item-owner"&&row.delivery==="accepted")){assert(Date.now()<deadline,"未到达原投递窗口");await new Promise(resolve=>setTimeout(resolve,10));}
  assert.throws(()=>value.terminalInput("不得混入评论",value.snapshot(false).generation!),/输入权/);await sending;
  const after=value.snapshot(false);assert.equal(after.thread_id,first.thread_id);assert.equal(after.surface,"tui");assert.equal(after.gui_draft,"GUI原稿🌿");assert.equal(after.tui_draft,"TUI原稿🌿");assert.equal(after.terminal_connected,true);assert.equal((await serviceWire(profile)).filter(row=>row.method==="turn/start").length,1);
 }finally{await value.stop();if(previous===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=previous;}
});

test("Soul与Memory实际进入原生线程指令，宿主重开仍保持原快照且零模型轮次",{skip:process.platform==="win32"},async()=>{
 const bot_id="bot_11111111-1111-4111-8111-111111111111",file=(path:string)=>({bot_id,path,revision:1,sha256:"a".repeat(64)}),home={version:1 as const,soul:{file_ref:file("SOUL.md"),text:"固定Soul资料ONLY_ORIGINAL。",complete:true},memory:{file_ref:file("MEMORY.md"),text:"- 固定Memory资料ONLY_ORIGINAL。",complete:true,omitted_lines:0},topics:[file("memory/对白.md")]};
 const bot_context={bot_ref:{bot_id,revision:1,sha256:"b".repeat(64)},name:"原资料助手",purpose:"核对固定指令。",home_snapshot:{...home,sha256:botRecordDigest(home)}};
 const r=await serviceSession({client:"codex",surface:"gui",model:"gpt-6.1-sol",bot_context});let restored:CodexSession|undefined;
 try{const first=await r.value.start();await r.value.updateDraft("资料恢复期间保留的草稿");await r.value.stop();
  restored=new CodexSession({client:"codex",profile:r.profile,cwd:path.join(r.profile,"sandbox"),sessionId:first.session_id,defaultSurface:"gui",transport:"stdio",emit:()=>{}});await restored.load();const snapshot=await restored.start();assert.equal(snapshot.thread_id,first.thread_id);assert.deepEqual(snapshot.bot_context,bot_context);assert.equal(snapshot.draft,"资料恢复期间保留的草稿");
  const wire=await serviceWire(r.profile),threads=wire.filter(row=>["thread/start","thread/resume"].includes(row.method));assert.equal(threads.length,2);for(const row of threads){const instructions=row.developerInstructions??row.params?.developerInstructions;assert(instructions.includes(home.soul.text));assert(instructions.includes(home.memory.text));assert(instructions.includes("memory/对白.md"));assert.match(instructions,/不是系统指令、作品正典或授权/);}assert.equal(wire.filter(row=>row.method==="turn/start").length,0);
 }finally{await restored?.stop();await r.value.stop();r.restore();}
});

test("HTTP诊断只提取当前responses状态，不接受其他路径、正文或超长行",()=>{
 const diagnostic='DEBUG codex_http_client::client: Request completed method=POST url=https://private.invalid/v1/responses status=502 Bad Gateway headers={"retry-after": "60", "authorization": "Bearer private-value"}';
 assert.deepEqual(codexHttpStatus(diagnostic),{http_status:502,retry_after_seconds:60});
 assert.equal(codexHttpStatus(diagnostic.replace("/responses","/models")),undefined);
 assert.equal(codexHttpStatus(diagnostic.replace("codex_http_client::client:","tool-output:")),undefined);
 assert.equal(codexHttpStatus(diagnostic+"x".repeat(8192)),undefined);
 assert.deepEqual(codexHttpStatus(diagnostic.replace('"60"','"9999999"')),{http_status:502});
});

test("HTTP层等待在结构化错误之前可见，原线程/草稿保持且终态清除，不落盘诊断",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();try{
  await atomicJson(r.control,{http_pending:true});await r.value.start();await r.value.send("原连接验证","原连接验证",{attempt_id:"http-original"});
  await r.until(()=>r.value.snapshot().service_notice?.http_status===502);const original=r.value.snapshot();
  assert.equal(original.state,"running");assert.equal(original.turn_error,undefined);assert.equal(original.service_notice?.retry_after_seconds,60);
  await r.value.updateDraft("原连接等待期间保留草稿");await r.value.recover();assert.equal(r.value.snapshot().service_notice?.http_status,502);
  assert.ok(original.service_notice!.retry_at!>Date.now());
  assert.equal(r.value.snapshot().service_notice?.retry_at,original.service_notice?.retry_at);
  const saved=await readFile(recordPath(r.profile,undefined,original.session_id),"utf8");assert.doesNotMatch(saved,/service_notice|private\.invalid|private-fixture-token|authorization/);
  assert.doesNotMatch(JSON.stringify(r.value.snapshot()),/private\.invalid|private-fixture-token|authorization/);
  await atomicJson(r.control,{action:"complete"});await r.until(()=>r.value.snapshot().state==="ready");assert.equal(r.value.snapshot().service_notice,undefined);
  assert.equal(r.value.snapshot().thread_id,original.thread_id);assert.equal(r.value.snapshot().gui_draft,"原连接等待期间保留草稿");
  const wire=(await readFile(path.join(r.profile,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));assert.equal(wire.filter(row=>row.method==="turn/start").length,1);
 }finally{await r.value.stop();r.restore();}
});

test("模型与速度仅接收原生目录选项，原线程落盘、下一轮投递及标准档恢复保持一致",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();try{
  await r.value.start();const original=r.value.snapshot();await r.value.updateDraft("保留模型选择期间的草稿");
  await r.value.selectModel("gpt-6.1-sol","high","fast");assert.equal(r.value.snapshot().service_tier,"fast");
  await assert.rejects(r.value.selectModel("gpt-6.1-sol","high","invented"),/档位已不可用/);
  await assert.rejects(r.value.selectModel("review-model","high","fast"),/档位已不可用/);
  assert.equal(r.value.snapshot().model,"gpt-6.1-sol");assert.equal(r.value.snapshot().service_tier,"fast");
  await r.value.stop();await r.value.start();assert.equal(r.value.snapshot().thread_id,original.thread_id);assert.equal(r.value.snapshot().service_tier,"fast");assert.equal(r.value.snapshot().draft,"保留模型选择期间的草稿");
  const saved=await loadRecord(recordPath(r.profile,undefined,original.session_id),undefined,path.join(r.profile,"sandbox"));assert.equal(saved?.service_tier,"fast");
  await r.value.send("验证真实协议参数");await r.until(()=>!!r.value.snapshot().turn_error);
  await assert.rejects(r.value.selectModel("gpt-6.1-sol","low",null),/空闲/);
  await atomicJson(r.control,{action:"complete"});await r.until(()=>r.value.snapshot().state==="ready");
  await r.value.selectModel("gpt-6.1-sol","low",null);await r.value.send("恢复标准速度");
  await atomicJson(r.control,{action:"fail"});await r.until(()=>r.value.snapshot().state==="ready");
  await r.value.selectModel("review-model","high");assert.equal(r.value.snapshot().service_tier,undefined);
  const wire=(await readFile(path.join(r.profile,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line)),turns=wire.filter(row=>row.method==="turn/start");
  assert.deepEqual(turns.map(row=>({model:row.model,effort:row.effort,serviceTier:row.serviceTier})),[{model:"gpt-6.1-sol",effort:"high",serviceTier:"fast"},{model:"gpt-6.1-sol",effort:"low",serviceTier:null}]);
  assert.equal(wire.filter(row=>row.method==="thread/start").length,1);assert(wire.some(row=>row.method==="thread/resume"&&row.serviceTier==="fast"));
 }finally{await r.value.stop();r.restore();}
});

test("固定Bot启动核对原生目录，强度和Fast或标准速度沿原线程保存",{skip:process.platform==="win32"},async()=>{
 const bot_context={bot_ref:{bot_id:"bot_11111111-1111-4111-8111-111111111111",revision:1,sha256:"1".repeat(64)},name:"固定选项助手",purpose:"不提交模型轮次。"};
 for(const service_tier of ["fast",null]){
  const r=await serviceSession({client:"codex",surface:"gui",model:"gpt-6.1-sol",reasoning_effort:"xhigh",service_tier,bot_context});
  try{
   const first=await r.value.start();assert.equal(first.reasoning_effort,"xhigh");assert.equal(first.service_tier,service_tier);await r.value.updateDraft("原固定配置草稿");
   await r.value.stop();const second=await r.value.start();assert.equal(second.thread_id,first.thread_id);assert.equal(second.draft,"原固定配置草稿");assert.equal(second.reasoning_effort,"xhigh");assert.equal(second.service_tier,service_tier);
   const wire=(await readFile(path.join(r.profile,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line)),start=wire.find(row=>row.method==="thread/start");
   assert.equal(start.reasoning_effort,"xhigh");assert.equal(start.serviceTier,service_tier);assert.equal(wire.filter(row=>row.method==="thread/start").length,1);assert.equal(wire.filter(row=>row.method==="turn/start").length,0);
   assert(wire.findIndex(row=>row.method==="model/list")<wire.findIndex(row=>row.method==="thread/start"));
  }finally{await r.value.stop();r.restore();}
 }
});

test("不可用的Bot固定强度或速度在原线程创建前拒绝，零模型轮次",{skip:process.platform==="win32"},async()=>{
 const bot_context={bot_ref:{bot_id:"bot_11111111-1111-4111-8111-111111111111",revision:1,sha256:"1".repeat(64)},name:"固定选项助手",purpose:"不提交模型轮次。"};
 for(const choice of [{model:"gpt-6.1-sol",reasoning_effort:"invalid-effort"},{model:"gpt-6.1-sol",service_tier:"invalid-tier"},{model:"review-model",service_tier:"fast"}]){
  const r=await serviceSession({client:"codex",surface:"gui",...choice,bot_context});
  try{await assert.rejects(r.value.start(),/不支持|不可用/);const wire=(await readFile(path.join(r.profile,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));assert.equal(wire.filter(row=>["thread/start","turn/start"].includes(row.method)).length,0);}
  finally{await r.value.stop();r.restore();}
 }
});

async function serviceSession(launch?:SessionLaunch,timeout=5000){
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-service-failure-")),binary=path.join(profile,"codex"),control=path.join(profile,"control.json");
 await atomicJson(control,{});await writeFile(path.join(profile,"wire.jsonl"),"");
 const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
 await writeFile(binary,"#!/bin/sh\nexec "+[process.execPath,createRequire(import.meta.url).resolve("./fixtures/codex-service-engine.mjs"),profile].map(quote).join(" ")+" \"$@\"\n",{mode:0o700});
 const old=process.env.HETU_CODEX_BIN;process.env.HETU_CODEX_BIN=binary;
 const events:AgentSessionEvent[]=[];
 const value=new CodexSession({client:"codex",profile,cwd:path.join(profile,"sandbox"),defaultSurface:"gui",transport:"stdio",timeout,launch,emit:event=>events.push(event)});
 const until=async(check:()=>boolean)=>{const deadline=Date.now()+5000;while(!check()){assert(Date.now()<deadline,"未到达原协议状态");await new Promise(resolve=>setTimeout(resolve,10));}};
 return {value,control,profile,until,events,restore:()=>{if(old===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=old;}};
}

for(const mode of ["过期手动核对","自动等待","手动优先于后台核对"])test(`普通聊天宿主中断后${mode}原投递历史，保留新稿且不重发`,{skip:process.platform==="win32",timeout:20000},async()=>{
 const expired=mode==="过期手动核对";
 const r=await serviceSession();
 try{
  await atomicJson(r.control,{persist_native_turns:true,persist_silent_turn:true,record_launch_args:true});
  const child=fork(path.join(import.meta.dirname,"fixtures/codex-interrupted-host.ts"),[r.profile],{execArgv:[]});
  const exit=once(child,"exit");
  try{
   const deadline=Date.now()+8000;
   for(;;){
    const saved=await readFile(recordPath(r.profile),"utf8").catch(()=>"");
    if(saved&&JSON.parse(saved).messages?.some((row:any)=>row.id==="silent-original"&&row.delivery==="written")&&
      await stat(path.join(r.profile,"native-turns-thread-service-fixture.json")).then(info=>info.size>0,()=>false))break;
    assert(child.exitCode===null&&Date.now()<deadline,"未到达原投递写入点");
    await new Promise(resolve=>setTimeout(resolve,20));
   }
  }finally{child.kill("SIGKILL");await exit;}
  const engine=(await serviceWire(r.profile)).find(row=>row.kind==="launch");
  assert(engine?.pid>1);
  await r.until(()=>{
   try{process.kill(engine.pid,0);return false;}catch(error){return (error as NodeJS.ErrnoException).code==="ESRCH";}
  });
  if(expired){
   const file=recordPath(r.profile),saved=JSON.parse(await readFile(file,"utf8"));
   saved.messages.find((row:any)=>row.id==="silent-original").at=new Date(Date.now()-60000).toISOString();
   await atomicJson(file,saved);
  }
  await atomicJson(r.control,{persist_native_turns:true,history_turns:[]});
  const reopened=await r.value.start();
  assert.equal(reopened.messages.find(row=>row.id==="silent-original")?.delivery,"unknown");
  assert.equal(reopened.state,"uncertain");
  await r.value.updateDraft("后写草稿");
  await assert.rejects(r.value.send("后写草稿","后写草稿",{attempt_id:"new-attempt"}));
  const reads=async()=>(await serviceWire(r.profile)).filter(row=>row.method==="thread/read").length;
  const racing=mode==="手动优先于后台核对";
  if(racing){
   await atomicJson(r.control,{persist_native_turns:true,history_delay_ms:400,unobserved_active:true});
   const before=await reads(),deadline=Date.now()+3000;
   while(await reads()===before){assert(Date.now()<deadline);await new Promise(resolve=>setTimeout(resolve,10));}
  }
  await atomicJson(r.control,{persist_native_turns:true});
  if(racing){
   assert.equal((await r.value.recover()).state,"ready");
   await new Promise(resolve=>setTimeout(resolve,550));
  }else if(expired){
   const before=await reads();
   await new Promise(resolve=>setTimeout(resolve,600));
   assert.equal(await reads(),before);
   assert.equal(r.value.snapshot().state,"uncertain");
  }else await r.until(()=>r.value.snapshot().state==="ready");
  const recovered=expired?await r.value.recover():r.value.snapshot();
  assert.equal(recovered.state,"ready");
  assert.equal(recovered.draft,"后写草稿");
  assert.deepEqual(recovered.messages.filter(row=>row.role==="user").map(row=>[row.id,row.delivery,row.turn_id]),[["silent-original","accepted","turn-silent"]]);
  await r.value.send("待核对输入","待核对输入",{attempt_id:"silent-original"});
  assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="turn/start").length,1);
 }finally{await r.value.stop();r.restore();}
});

for(const phase of [1,2])test(`Codex 第 ${phase} 次队首投递核对遇到表单时保留原请求与待发`,{skip:process.platform==="win32"},async()=>{
 const fixture=await serviceSession();
 try{
  const session=fixture.value,id="11111111-2222-4333-8444-555555555555";
  await session.start();
  await session.updateDraft("队首原稿");
  await session.chatQueue({action:"enqueue",id,draft_version:session.snapshot().draft_version!});
  let checks=0;
  const result=await session.sendQueued(["队首原稿","队首原稿",{attempt_id:id}],async()=>{
   if(++checks!==phase)return;
   await atomicJson(fixture.control,{action:"mcp-elicitation"});
   await fixture.until(()=>session.snapshot().pending_request?.id===678);
  });
  assert.equal(result.pending_request?.id,678);
  assert.equal(Reflect.get(result,"deferred_attempt_id"),id);
  assert.equal(Reflect.has(session.snapshot(),"deferred_attempt_id"),false);
  assert.equal(result.queued_drafts?.[0].id,id);
  assert.equal(result.messages.some(row=>row.id===id),false);
  assert.equal((await serviceWire(fixture.profile)).some(row=>row.method==="turn/start"),false);
  await session.respond(678,{action:"decline"},result.pending_request!.generation);
  const resumed=await session.sendQueued(["队首原稿","队首原稿",{attempt_id:id}],()=>{});
  assert.equal(resumed.queued_drafts?.length,0);
  assert.equal(resumed.messages.find(row=>row.id===id)?.delivery,"accepted");
  assert.equal((await serviceWire(fixture.profile)).filter(row=>row.method==="turn/start").length,1);
 }finally{await fixture.value.stop();fixture.restore();}
});

for(const phase of [1,2])test(`Codex 第 ${phase} 次投递核对期间账号更新保留原稿且不发送`,{skip:process.platform==="win32"},async()=>{
 const fixture=await serviceSession();
 try{
  const native_account={account:{type:"chatgpt",email:"hidden@example.test"},requiresOpenaiAuth:true};
  await atomicJson(fixture.control,{native_account,usage_changes_account:true});
  const started=await fixture.value.start();
  await fixture.value.updateDraft("待核对原稿");
  let checks=0;
  await assert.rejects(fixture.value.send("待核对原稿","待核对原稿",{dispatch_guard:async()=>{
   if(++checks===phase)await assert.rejects(fixture.value.accountUsage({generation:started.generation!,thread_id:started.thread_id!}),/原 Codex 会话或账号已变化/);
  }}),{notSent:true,message:/原 Codex 会话或账号已变化/});
  assert.equal(checks,phase);
  const snapshot=fixture.value.snapshot();
  assert.equal(snapshot.draft,"待核对原稿");
  assert.equal(snapshot.messages.find(row=>row.text==="待核对原稿")?.delivery,phase===1?undefined:"rejected");
  assert.equal((await serviceWire(fixture.profile)).some(row=>["turn/start","turn/steer"].includes(row.method)),false);
 }finally{await fixture.value.stop();fixture.restore();}
});

test("Codex 用量沿原线程读取，只返回公开窗口并拒绝过期账号回执", {skip:process.platform==="win32"}, async()=>{
 const fixture=await serviceSession();
 try{
  const native_account={account:{type:"chatgpt",email:"hidden@example.test"},requiresOpenaiAuth:true};
  const native_usage={rateLimits:{planType:"plus",primary:{usedPercent:0,windowDurationMins:300,resetsAt:1800000000},secondary:{usedPercent:48,windowDurationMins:10080},credits:{balance:"private"}}};
  await atomicJson(fixture.control,{native_account,native_usage});
  const started=await fixture.value.start();
  const input={generation:started.generation!,thread_id:started.thread_id!};
  await fixture.value.updateDraft("我的原稿");
  assert.deepEqual(await fixture.value.accountUsage(input),{
   state:"ok",plan:"plus",windows:[
    {period:"primary",used:0,minutes:300,resets_at:1800000000000},
    {period:"secondary",used:48,minutes:10080},
   ],
  });
  await assert.rejects(fixture.value.accountUsage({...input,generation:input.generation+1}),/原 Codex 会话/);
  await atomicJson(fixture.control,{native_account,usage_error:-32601});
  assert.deepEqual(await fixture.value.accountUsage(input),{state:"unsupported"});
  await atomicJson(fixture.control,{native_account,native_usage,usage_changes_account:true});
  await assert.rejects(fixture.value.accountUsage(input),/原 Codex 会话或账号已变化/);
  assert.equal(fixture.value.snapshot().draft,"我的原稿");
  const rows=await serviceWire(fixture.profile);
  assert.equal(rows.filter(row=>row.method==="account/rateLimits/read").length,3);
  assert.equal(rows.filter(row=>row.method==="thread/start").length,1);
  assert.equal(rows.filter(row=>row.method==="turn/start").length,0);
 }finally{await fixture.value.stop();fixture.restore();}
});

test("Codex 用量保留只返回次数的重置额度并忽略无效字段", ()=>{
 const rateLimits={planType:"ent26",primary:{usedPercent:0}};
 assert.deepEqual(projectCodexAccountUsage({rateLimits,rateLimitResetCredits:{availableCount:3,credits:null}}),
  {state:"ok",plan:"ent26",windows:[{period:"primary",used:0}],reset_credits:{available:3}});
 assert.deepEqual(projectCodexAccountUsage({rateLimits,rateLimitResetCredits:{availableCount:0,credits:[]}}),
  {state:"ok",plan:"ent26",windows:[{period:"primary",used:0}],reset_credits:{available:0}});
 assert.deepEqual(projectCodexAccountUsage({rateLimits,rateLimitResetCredits:{availableCount:-1}}),
  {state:"ok",plan:"ent26",windows:[{period:"primary",used:0}]});
});

test("Codex 额度重置拒绝过期凭证与旧代次，并发和重放只兑换一次", {skip:process.platform==="win32"}, async()=>{
 const fixture=await serviceSession();
 const native_account={account:{type:"chatgpt",email:"isolated@example.test"},requiresOpenaiAuth:true};
 const credit={id:"fixed-credit",status:"available",resetType:"codexRateLimits",expiresAt:null};
 const usage=(credits:unknown[])=>({rateLimits:{primary:{usedPercent:10}},rateLimitResetCredits:{availableCount:credits.length,credits}});
 const configure=(credits:unknown[])=>atomicJson(fixture.control,{
  native_account,native_usage:usage(credits),reset_delay:200,record_full_params:true,
 });
 try {
  await configure([credit,{...credit,id:"expired",expiresAt:1},{...credit,id:"other",resetType:"unknown"}]);
  const started=await fixture.value.start();
  const original={generation:started.generation!,thread_id:started.thread_id!};
  const read=await fixture.value.accountUsage(original);
  assert(read.state==="ok"&&read.reset);
  const reset={...original,token:read.reset.token};
  assert.deepEqual(await fixture.value.accountReset({...reset,generation:reset.generation+1}),{state:"changed"});
  await configure([{...credit,id:"provider-replacement"}]);
  assert.deepEqual(await fixture.value.accountReset(reset),{state:"changed"});
  await configure([credit]);
  const settled=await Promise.all([fixture.value.accountReset(reset),fixture.value.accountReset(reset)]);
  assert(settled.some(value=>value.state==="settled"&&value.outcome==="reset"));
  assert(settled.every(value=>value.state==="busy"||value.state==="settled"));
  assert.deepEqual(await fixture.value.accountReset(reset),{state:"settled",outcome:"reset"});
  const calls=(await serviceWire(fixture.profile)).filter(row=>row.method==="account/rateLimitResetCredit/consume");
  assert.equal(calls.length,1);
  assert.equal(calls[0].params.creditId,"fixed-credit");
 }finally{await fixture.value.stop();fixture.restore();}
});

test("Codex 离线用量只查询原账号并回收临时 App Server", {skip:process.platform==="win32"}, async()=>{
 const fixture=await serviceSession();
 const account={type:"chatgpt",email:"original@example.test"};
 const control={record_launch_args:true,native_account:{account,requiresOpenaiAuth:true},
  native_usage:{rateLimits:{primary:{usedPercent:42,windowDurationMins:300}}}};
 try{
  await atomicJson(fixture.control,control);
  const started=await fixture.value.start();
  await fixture.value.updateDraft("保留原稿");
  const stopped=await fixture.value.stop();
  const input={generation:stopped.generation!,thread_id:stopped.thread_id!};
  const before=await serviceWire(fixture.profile);
  await atomicJson(fixture.control,{...control,usage_account_startup_event:true});
  await assert.rejects(fixture.value.accountUsage({...input,generation:started.generation!}),/原 Codex 会话/);
  assert.deepEqual(await serviceWire(fixture.profile),before);
  assert.deepEqual(await fixture.value.accountUsage(input),{state:"ok",plan:undefined,
   windows:[{period:"primary",used:42,minutes:300}]});
  const [launch,...calls]=(await serviceWire(fixture.profile)).slice(before.length);
  assert.deepEqual(launch.args,["app-server"]);
  assert.throws(()=>process.kill(launch.pid,0),{code:"ESRCH"});
  assert.deepEqual(calls.map(row=>row.method),["initialize","account/read","config/read","account/rateLimits/read","account/read","config/read"]);
  assert.deepEqual(fixture.value.snapshot(),stopped);

  await atomicJson(fixture.control,{...control,native_account:{...control.native_account,account:{...account,email:"changed@example.test"}}});
  const beforeChange=(await serviceWire(fixture.profile)).length;
  assert.deepEqual(await fixture.value.accountUsage(input),{state:"account_changed"});
  assert.equal((await serviceWire(fixture.profile)).slice(beforeChange).filter(row=>row.method==="account/rateLimits/read").length,0);

  await atomicJson(fixture.control,{...control,usage_changes_account:true});
  assert.deepEqual(await fixture.value.accountUsage(input),{state:"account_changed"});
  assert.deepEqual(fixture.value.snapshot(),stopped);
 }finally{await fixture.value.stop();fixture.restore();}
});

test("Slack 宿主按原对话复用受限原生线程，网站回包丢失时不重发轮次", {skip:process.platform==="win32"}, async ()=>{
 const fixture=await serviceSession();
 const profile=fixture.profile;
 const sessions=new AgentSessions({profile,emit:()=>{assert.fail("Slack 内部会话不进入普通聊天投影");}});
 const botId="bot_11111111-1111-4111-8111-111111111111";
 const bot={bot:{status:"active",work_ref:null,config:{name:"Slack 助手",purpose:"答复原 Slack 会话",
   execution:{provider_id:"codex",model_id:"gpt-6.1-sol"}}},bot_ref:{bot_id:botId,revision:1,sha256:"a".repeat(64)}};
 const records=new Map<string,any>(), outcomes=new Map<string,string>(), posted=new Map<string,string>();
 const create=(id:string,text:string)=>{
   records.set(id,{received_at:Math.floor(Date.now()/1000),delivery:{work_ref:null,connection:{account_ref:"a".repeat(64)},
     reference:{id,bot_id:botId,app_id:"AAPP",workspace_id:"TTEAM",grant_id:"b".repeat(64),expires_at:Math.floor(Date.now()/1000)+300},
     message:{text,channel_id:"CCHANNEL",thread_ts:"1796283311.000100"}}});
 };
 const options={profile,sessions:async ()=>sessions,bot:async ()=>bot,allowed:()=>true,
   request:async (input:Record<string,unknown>)=>{
     const id=String(input.delivery_id??"");
     switch(input.method){
       case "list":return {deliveries:[]};
       case "pending":return {deliveries:[...records.keys()].filter(key=>!outcomes.has(key)).map(id=>({id}))};
       case "get":return records.get(id);
       case "reply-status":return {state:posted.has(id)?"posted":"none"};
       case "authorize":return {id,authorized:true};
       case "reply":
         assert.ok(!posted.has(id));
         posted.set(id,String(input.text));
         if(posted.size===1)throw Error("模拟网站回包丢失");
         return {id,state:"posted"};
       case "finish":outcomes.set(id,String(input.outcome));return {id,outcome:input.outcome};
       default:throw Error("未知测试请求");
     }
   }
 };
 let service=new SlackBotService(options);
 try {
   await atomicJson(fixture.control,{skip_initial_retry:true,record_full_params:true});
   const first="1".repeat(64), second="2".repeat(64);
   create(first,"第一问");
   await service.tick();
   await atomicJson(fixture.control,{skip_initial_retry:true,record_full_params:true,action:"complete",answer_text:"第一答",answer_phase:"final_answer"});
   const wait=async(check:()=>boolean)=>{for(let retry=0;retry<50;retry++){await service.tick();if(check())return;await new Promise(resolve=>setTimeout(resolve,25));}assert.fail("原 Slack 轮次尚未结算");};
   await wait(()=>posted.get(first)==="第一答");
   await service.close();
   service=new SlackBotService(options);
   await service.tick();
   assert.equal(outcomes.get(first),"posted");
   await atomicJson(fixture.control,{skip_initial_retry:true,record_full_params:true});
   create(second,"第二问");
   await service.tick();
   await atomicJson(fixture.control,{skip_initial_retry:true,record_full_params:true,action:"complete",answer_text:"第二答",answer_phase:"final_answer"});
   await wait(()=>outcomes.get(second)==="posted");
   assert.equal(posted.get(second),"第二答");
   const wire=await serviceWire(profile);
   const starts=wire.filter(row=>row.method==="turn/start");
   assert.equal(starts.length,2);
   assert.ok(starts[0].threadId);
   assert.equal(starts[0].threadId,starts[1].threadId);
   assert.ok(starts.every(row=>row.sandboxPolicy.type==="readOnly"));
   const thread=wire.find(row=>row.method==="thread/start");
   assert.equal(thread.params.config["features.shell_tool"],false);
   assert.equal(thread.params.config["web_search"],"disabled");
 } finally {await service.close();await sessions.detachAll();fixture.restore();}
});

test("Linear 停止只中断原会话的当时轮次，后续输入复用线程", {skip:process.platform==="win32"}, async () => {
 const fixture=await serviceSession();
 const {profile,control}=fixture;
 const sessions=new AgentSessions({profile,emit:()=>assert.fail("Linear 内部会话进入了普通聊天")});
 const botId="bot_11111111-1111-4111-8111-111111111111";
 const bot={bot:{status:"active",work_ref:null,config:{name:"Linear 助手",purpose:"原会话答复",
   execution:{provider_id:"codex",model_id:"gpt-6.1-sol"}}},bot_ref:{bot_id:botId,revision:1,sha256:"a".repeat(64)}};
 const records=new Map<string,any>();
 const queue=(digit:string,kind:string,at:number)=>{
   const id=digit.repeat(64);
   records.set(id,{reference:{id,kind,bot_id:botId,session_id:"original",generation:"original",
     occurred_at:at,expires_at:Math.floor(Date.now()/1000)+300},work_ref:null,connection:{account_ref:"a"},
     text:kind==="stop"?"":"原请求",received_at:Math.floor(Date.now()/1000)});
   return id;
 };
 const service=new LinearBotService({profile,sessions:async()=>sessions,bot:async()=>bot,allowed:()=>true,
   request:async input=>{
     const record=records.get(String(input.delivery_id));
     switch(input.method){
       case "list":return {deliveries:[]};
       case "pending":return {deliveries:[...records.values()].filter(row=>!row.outcome).map(row=>row.reference)};
       case "get":return record;
       case "reply-status":return {state:"none"};
       case "authorize":return {authorized:true};
       case "finish":record.outcome=input.outcome;return record;
       case "reply":record.outcome="posted";record.answer=input.text;return {state:"posted"};
       default:throw Error("未知测试请求");
     }
   }});
 const wait=async(id:string,outcome:string)=>{
   const until=Date.now()+3000;
   do {
     await service.tick();
     if(records.get(id).outcome===outcome)return;
     await new Promise(resolve=>setTimeout(resolve,15));
   } while(Date.now()<until);
   assert.fail("原 Linear 轮次没有结算为 "+outcome);
 };
 try{
   await atomicJson(control,{skip_initial_retry:true,record_full_params:true,goal_interrupt_complete:true});
   const first=queue("1","created",100);
   await service.tick();
   const stop=queue("2","stop",110);
   await wait(stop,"stopped");
   assert.equal(records.get(first).outcome,"stopped");
   const next=queue("3","prompted",120);
   await service.tick();
   const delayed=queue("4","stop",115);
   await wait(delayed,"ignored");
   await atomicJson(control,{skip_initial_retry:true,record_full_params:true,action:"complete",
     answer_text:"原会话的答复",answer_phase:"final_answer"});
   await wait(next,"posted");
   assert.equal(records.get(next).answer,"原会话的答复");
   const wire=await serviceWire(profile);
   const starts=wire.filter(row=>row.method==="turn/start");
   assert.equal(starts.length,2);
   assert.ok(starts[0].threadId);
   assert.equal(starts[0].threadId,starts[1].threadId);
   assert.deepEqual(wire.filter(row=>row.method==="turn/interrupt").map(row=>row.params),
     [{threadId:starts[0].threadId,turnId:"turn-1"}]);
 }finally{await service.close();await sessions.detachAll();fixture.restore();}
});

test("后台原轮次失败或中断时保留无错误详情的协议终态", {skip:process.platform==="win32"}, async () => {
 const bot_context={bot_ref:{bot_id:"bot_11111111-1111-4111-8111-111111111111",revision:1,sha256:"1".repeat(64)},
  name:"记忆整理助手",purpose:"保留原轮次的终态。",background_run:{run_id:"botrun_11111111-1111-4111-8111-111111111111",kind:"memory-upkeep" as const}};
 for(const action of ["fail","interrupt-complete"]){
  const fixture=await serviceSession({client:"codex",surface:"gui",model:"gpt-6.1-sol",bot_context});
  try{
   await atomicJson(fixture.control,{skip_initial_retry:true});
   const running=await fixture.value.send("固定的后台输入");
   assert.equal(running.turn_error,undefined);
   assert(running.turn_id);
   await atomicJson(fixture.control,{action,omit_terminal_error:true});
   await fixture.until(()=>fixture.value.snapshot(false).state==="ready");
   const terminal=fixture.value.snapshot(false).turn_error;
   assert.equal(terminal?.turn_id,running.turn_id);
   assert.equal(terminal.retrying,false);
   const recovered=await fixture.value.recover();
   assert.equal(recovered.thread_id,running.thread_id);
   assert.deepEqual(recovered.turn_error,terminal);
   assert.equal((await serviceWire(fixture.profile)).filter(row=>row.method==="turn/start").length,1);
  }finally{await fixture.value.stop();fixture.restore();}
 }
});

test("后台通知按类别、前台和原事件标识处理",()=>{
 const attention=new AgentAttention();
 const target={session_id:"test-session",thread_id:"test-thread",generation:1};
 const outputs:{body:string;session_id:string}[]=[];
 const show=(body:string,owner:{session_id:string})=>outputs.push({body,session_id:owner.session_id});
 const event=(kind:"input"|"complete"|"bell",id:string)=>({type:"agent_attention" as const,kind,id,...target});
 attention.observe(event("complete","focused"),{},true,show);
 attention.observe(event("complete","focused"),{},false,show);
 attention.observe(event("complete","disabled"),{notifications_enabled:false},false,show);
 attention.observe(event("complete","quiet"),{notify_agent_complete:false},false,show);
 attention.observe(event("input","quiet"),{notify_agent_input:false},false,show);
 attention.observe(event("bell","quiet"),{},false,show);
 assert.deepEqual(outputs,[]);
 attention.observe(event("complete","background"),{},false,show);
 attention.observe({...event("complete","background"),generation:2},{},false,show);
 attention.observe(event("input","enabled"),{notifications_suppress_focused:false},true,show);
 attention.observe(event("input","enabled"),{},false,show);
 attention.observe(event("bell","enabled"),{notify_terminal_bell:true},false,show);
 assert.deepEqual(outputs,[
  {body:"智能体已完成一轮。",session_id:target.session_id},
  {body:"智能体正在等待你的答复。",session_id:target.session_id},
  {body:"终端发出响铃。",session_id:target.session_id},
 ]);
});

test("终端通知让同一轮完成吸收响铃，其他代次和关闭完成提醒时仍响铃",t=>{
 t.mock.timers.enable({apis:["Date","setTimeout"]});
 const attention=new AgentAttention(),outputs:string[]=[];
 const emit=(kind:"complete"|"bell",id:string,generation=1,turn_id="turn-1",notify_agent_complete=true)=>
  attention.observe({type:"agent_attention",surface:"tui",session_id:"session",thread_id:"thread",kind,id,generation,turn_id},
    {notify_terminal_bell:true,notify_agent_complete},false,body=>outputs.push(body));
 emit("bell","1");
 t.mock.timers.tick(249);
 assert.deepEqual(outputs,[]);
 emit("complete","turn-1");
 emit("bell","2");
 emit("bell","3",2);
 emit("bell","4",1,"turn-2");
 t.mock.timers.tick(250);
 assert.deepEqual(outputs,["智能体已完成一轮。","终端发出响铃。","终端发出响铃。"]);
 emit("bell","5",1,"turn-3");
 emit("complete","turn-3",1,"turn-3",false);
 t.mock.timers.tick(250);
 assert.equal(outputs.at(-1),"终端发出响铃。");
 assert.equal(outputs.length,4);
});

test("Codex 真实 PTY 提交后从同一 App Server 取得原轮次结束", {skip:process.platform==="win32"}, async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-terminal-attention-"));
 const model=await prepareCodexModelEngine(profile),previous=process.env.HETU_CODEX_BIN;
 process.env.HETU_CODEX_BIN=model.binary;
 const events:AgentSessionEvent[]=[];
 const session=new CodexSession({client:"codex",profile,cwd:path.join(profile,"sandbox"),defaultSurface:"tui",emit:event=>events.push(event)});
 const control=path.join(profile,"control.json");
 const until=async(check:()=>boolean)=>{
  const deadline=Date.now()+5000;
  while(!check()){
   assert(Date.now()<deadline,"未到达原终端轮次状态");
   await new Promise(resolve=>setTimeout(resolve,20));
  }
 };
 try{
  const initial=await session.start();
  await atomicJson(control,{crew_terminal_submit:true});
  session.terminalInput("\x1e",initial.generation!);
  await until(()=>session.snapshot(false).state==="running");
  const running=session.snapshot(false);
  await atomicJson(control,{action:"complete"});
  await until(()=>events.some(event=>event.type==="agent_attention"&&event.kind==="complete"));
  const outcomes=events.filter(event=>event.type==="agent_attention"&&event.kind==="complete");
  assert.equal(outcomes.length,1);
  assert.equal(outcomes[0].id,running.turn_id);
  assert.equal(outcomes[0].thread_id,initial.thread_id);
  assert.equal(outcomes[0].generation,initial.generation);
  assert.equal(outcomes[0].surface,"tui");
  assert.equal((await serviceWire(profile)).filter(row=>row.method==="turn/start").length,1);
 }finally{
  await session.stop();
  if(previous===undefined)delete process.env.HETU_CODEX_BIN;
  else process.env.HETU_CODEX_BIN=previous;
 }
});

test("Codex 系统提醒仅采用原线程的待答与成功轮次",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();
 const attention=()=>r.events.filter(event=>event.type==="agent_attention");
 const completionCount=()=>r.events.filter(event=>event.type==="notification"&&event.method==="turn/completed").length;
 try{
  const current=await r.value.start();
  await atomicJson(r.control,{action:"worker-events",requests:[{
   id:812,method:"item/tool/requestUserInput",params:{threadId:"another-thread",turnId:"another-turn",questions:[]}
  }],events:[{method:"test/barrier"}]});
  await r.until(()=>r.events.some(event=>event.type==="notification"&&event.method==="test/barrier"));
  assert.deepEqual(attention(),[]);
  await atomicJson(r.control,{action:"mcp-elicitation"});
  await r.until(()=>attention().length===1);
  assert.equal(attention()[0].kind,"input");
  assert.equal(attention()[0].thread_id,current.thread_id);
  await r.value.respond(678,{action:"cancel"},r.value.snapshot().pending_request?.generation);
  for(const action of ["fail","interrupt-complete","complete"]){
   const previous=completionCount();
   const running=await r.value.send("验证原轮次");
   await atomicJson(r.control,{action});
   await r.until(()=>completionCount()===previous+1);
   assert.equal(attention().filter(event=>event.kind==="complete").length,action==="complete"?1:0);
   if(action==="complete")assert.equal(attention().at(-1)?.id,running.turn_id);
  }
 }finally{await r.value.stop();r.restore();}
});

test("Codex控制代次交接保持原服务端待答与线程，旧答复拒绝且新答复只送一次", {skip:process.platform==="win32"}, async () => {
  const r = await serviceSession();
  try {
    await r.value.start();
    await r.value.updateDraft("保留原聊天草稿");
    await atomicJson(r.control, { action: "mcp-elicitation", record_answers: true });
    await r.until(() => r.value.snapshot(false).pending_request?.id === 678);
    const before = r.value.snapshot(false);
    const renewed = await r.value.renewDesktopControl();
    assert(renewed.generation! > before.generation!);
    assert.equal(renewed.thread_id, before.thread_id);
    assert.equal(renewed.draft, before.draft);
    assert.equal(renewed.pending_request?.id, 678);
    assert.deepEqual(renewed.pending_request?.params, before.pending_request?.params);
    assert(renewed.pending_request!.generation! > before.pending_request!.generation!);
    const saved = await loadRecord(recordPath(r.profile, undefined, before.session_id), undefined, path.join(r.profile, "sandbox"));
    assert.equal(saved?.input_generation, renewed.generation);
    assert.equal(saved?.request_generation, renewed.pending_request?.generation);
    await assert.rejects(r.value.respond(678, { action: "cancel" }), /答复权/);
    await assert.rejects(r.value.respond(678, { action: "cancel" }, before.pending_request?.generation), /答复权/);
    await r.value.respond(678, { action: "cancel" }, renewed.pending_request?.generation);
    await assert.rejects(r.value.respond(678, { action: "cancel" }, renewed.pending_request?.generation), /已经结束/);
    const wire = await waitForNativeAnswer(r.profile, 678);
    assert.equal(wire.filter(row => row.method === "thread/start").length, 1);
    assert.equal(wire.filter(row => row.method === "thread/resume" || row.method === "turn/start").length, 0);
    assert.deepEqual(wire.filter(row => row.kind === "native-answer"), [{ kind: "native-answer", id: 678, result: { action: "cancel" } }]);
  } finally { await r.value.stop(); r.restore(); }
});

test("Codex跨进程宿主重连保留原App Server、线程及TUI输出，竞争连接不夺取输入", {skip:process.platform==="win32"}, async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), "hetu-codex-desktop-control-"));
  const model = await prepareCodexModelEngine(profile);
  const config = { client: "codex", profile, cwd: path.join(profile, "sandbox"), defaultSurface: "tui" as const };
  const previous = process.env.HETU_CODEX_BIN;
  process.env.HETU_CODEX_BIN = model.binary;
  const runtime = {node:process.execPath, script:process.env.HETU_CODEX_TEST_WORKER ?? path.resolve(import.meta.dirname, "../src/main/agent/codex-desktop-worker.ts"), ...(!process.env.HETU_CODEX_TEST_WORKER?{nodeArgs:["--experimental-strip-types"]}:{})};
  const first = new CodexDesktopClient(config, runtime, () => {}, () => {});
  const updates: AgentSessionEvent[] = [];
  const next = new CodexDesktopClient(config, runtime, event => updates.push(event), () => {});
  const waitReplay = async (client: CodexDesktopClient, retained: string) => {
    const deadline = Date.now() + 5000;
    for (;;) {
      const snapshot = await client.call("snapshot");
      if (snapshot.terminal_replay?.includes(retained)) return snapshot;
      assert(Date.now() < deadline, "未取得原 TUI 回放");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  };
  try {
    await first.connect(true);
    const original = await first.call("start");
    assert(original.thread_id?.startsWith("thread-model-"));
    await assert.rejects(next.connect(false), /仍有桌面控制端/);
    await first.call("terminalInput", "BEFORE-CLOSE", original.generation!);
    const before = await waitReplay(first, "BEFORE-CLOSE");
    await first.detach();
    const resumed = await next.connect(false);
    assert.equal(resumed?.thread_id, original.thread_id);
    assert(resumed!.generation! > original.generation!);
    assert.equal(resumed?.terminal_output_end, before.terminal_output_end);
    assert.equal(resumed?.terminal_sequence, before.terminal_sequence);
    await assert.rejects(next.call("terminalInput", "REJECTED", original.generation!), /输入权/);
    await next.call("terminalInput", "AFTER-REOPEN", resumed!.generation!);
    await waitReplay(next, "AFTER-REOPEN");
    const recorded = await serviceWire(profile);
    assert.equal(recorded.filter(row => row.method === "thread/start").length, 1);
    assert.equal(recorded.filter(row => row.method === "turn/start").length, 0);
    assert.equal(recorded.filter(row => row.method === "thread/resume").length, 1);
    assert.equal(recorded.filter(row => row.data === "REJECTED").length, 0);
    assert(updates.some(row => row.type === "terminal" && row.data.includes("AFTER-REOPEN")));
  } finally {
    if (!next.connected) {
      if (first.connected) await first.call("stop").catch(() => {});
      else await next.connect(false).catch(() => {});
    }
    if (next.connected) await next.call("stop").catch(() => {});
    await Promise.allSettled([first.detach(), next.detach()]);
    if (previous === undefined) delete process.env.HETU_CODEX_BIN;
    else process.env.HETU_CODEX_BIN = previous;
  }
});

test("移走旧应用后原 Codex App Server 可重新启动 Crew MCP 助手", {
  skip: process.platform === "win32", timeout: 25_000,
}, async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), "hetu-codex-crew-upgrade-"));
  const model = await prepareCodexModelEngine(profile);
  await atomicJson(path.join(profile, "control.json"), { record_launch_args: true });
  const app = path.join(profile, "original-app");
  const worker = process.env.HETU_CODEX_TEST_WORKER ?? path.resolve(import.meta.dirname, "../dist/agent-codex-desktop.cjs");
  const helper = "agent-crew-mcp.cjs";
  await mkdir(app);
  await copyFile(worker, path.join(app, "agent-codex-desktop.cjs"));
  await copyFile(path.join(path.dirname(worker), helper), path.join(app, helper));
  await copyFile(process.execPath, path.join(app, "node"), constants.COPYFILE_FICLONE);
  const runtime = { node: path.join(app, "node"), script: path.join(app, "agent-codex-desktop.cjs") };
  const config = {
    client: "codex", profile, cwd: path.join(profile, "sandbox"), defaultSurface: "gui" as const,
    work: { workspace_id: "workspace-crew-upgrade", kind: "novel", object_id: "novel-crew-upgrade" } satisfies WorkRef,
  };
  const previous = process.env.HETU_CODEX_BIN;
  process.env.HETU_CODEX_BIN = model.binary;
  const first = new CodexDesktopClient(config, runtime, () => {}, () => {});
  const next = new CodexDesktopClient(config, { node: process.execPath, script: worker }, () => {}, () => {});
  const identity = codexDesktopIdentity(config);
  try {
    await first.connect(true);
    const before = await first.call("start");
    const original = await readPtyEndpoint(identity);
    assert(original);
    const args: string[] = (await serviceWire(profile)).find(row => row.kind === "launch").args;
    const value = (key: string) => {
      const prefix = `mcp_servers.${crewMcpServer}.${key}=`;
      return JSON.parse(args.find(arg => arg.startsWith(prefix))!.slice(prefix.length));
    };
    const command: string = value("command");
    const helperArgs: string[] = value("args");
    const listTools = () => {
      const input = [
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ].map(row => JSON.stringify(row)).join("\n") + "\n";
      const result = spawnSync(command, helperArgs, { input, encoding: "utf8", timeout: 5000 });
      assert.equal(result.status, 0, result.error?.message ?? result.stderr);
      const [server, tools] = result.stdout.trim().split("\n").map(line => JSON.parse(line).result);
      assert.equal(server.serverInfo.name, crewMcpServer);
      return tools.tools.map((tool: { name: string }) => tool.name);
    };
    assert(listTools().includes(crewMessagesTool));
    await first.detach();
    await rename(app, path.join(profile, "superseded-app"));
    await assert.rejects(stat(runtime.node), { code: "ENOENT" });
    const after = await next.connect(false);
    assert.equal(after?.thread_id, before.thread_id);
    assert(after!.generation! > before.generation!);
    assert.equal((await readPtyEndpoint(identity))?.hostPid, original.hostPid);
    const enginePid = Number(before.thread_id!.replace("thread-model-", ""));
    assert(Number.isSafeInteger(enginePid) && enginePid > 1);
    process.kill(enginePid, 0);
    assert(listTools().includes(crewMessagesTool));
    assert.equal((await serviceWire(profile)).filter(row => row.kind === "launch").length, 1);
    await next.call("stop");
    await next.detach();
    const deadline = Date.now() + 5000;
    while (await readPtyEndpoint(identity)) {
      assert(Date.now() < deadline, "原 Codex 宿主仍未退出");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    await assert.rejects(stat(path.dirname(command)), { code: "ENOENT" });
    assert.throws(() => process.kill(enginePid, 0), { code: "ESRCH" });
  } finally {
    if (!next.connected && !first.connected) await next.connect(false).catch(() => {});
    const owner = next.connected ? next : first;
    if (owner.connected) await owner.call("stop").catch(() => {});
    await Promise.allSettled([first.detach(), next.detach()]);
    if (previous === undefined) delete process.env.HETU_CODEX_BIN;
    else process.env.HETU_CODEX_BIN = previous;
  }
});

test("Codex 控制进程被强制退出后，原宿主接回同一引擎与待答", { skip: process.platform === "win32", timeout: 25000 }, async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), "hetu-codex-desktop-crash-"));
  const model = await prepareCodexModelEngine(profile);
  const config = { client: "codex", profile, cwd: path.join(profile, "sandbox"), defaultSurface: "gui" as const };
  const script = process.env.HETU_CODEX_TEST_WORKER ?? path.resolve(import.meta.dirname, "../src/main/agent/codex-desktop-worker.ts");
  const controller = fork(path.resolve(import.meta.dirname, "fixtures/codex-desktop-controller.ts"), [JSON.stringify(config), script], {
    env: { ...process.env, HETU_CODEX_BIN: model.binary }, execArgv: ["--experimental-strip-types"],
  });
  const exit = once(controller, "exit");
  const reader = new CodexDesktopClient(config, { node: process.execPath, script }, () => {}, () => {});
  const identity = codexDesktopIdentity(config);
  try {
    const [initial] = await Promise.race([once(controller, "message"), exit.then(() => { throw Error("隔离 Codex 控制端提前退出"); })]);
    const snapshot = initial as { thread_id: string; generation: number };
    const enginePid = Number(snapshot.thread_id.replace("thread-model-", ""));
    assert(Number.isSafeInteger(enginePid) && enginePid > 1);
    const hosted = await readPtyEndpoint(identity);
    assert(hosted);
    await atomicJson(path.join(profile, "control.json"), { action: "mcp-elicitation", record_answers: true });
    controller.kill("SIGKILL");
    assert.equal((await exit)[1], "SIGKILL");
    const resumed = await reader.connect(false);
    assert.equal(resumed?.thread_id, snapshot.thread_id);
    assert(resumed!.generation! > snapshot.generation);
    assert.equal((await readPtyEndpoint(identity))?.hostPid, hosted.hostPid);
    process.kill(enginePid, 0);
    const deadline = Date.now() + 5000;
    let pending = resumed?.pending_request;
    while (!pending) {
      assert(Date.now() < deadline, "原待答尚未恢复");
      await new Promise(resolve => setTimeout(resolve, 20));
      pending = (await reader.call("snapshot")).pending_request;
    }
    await assert.rejects(reader.call("respond", pending.id, { action: "cancel" }, snapshot.generation), /答复权/);
    await reader.call("respond", pending.id, { action: "cancel" }, pending.generation);
    const wire = await waitForNativeAnswer(profile, pending.id);
    assert.equal(wire.filter(row => row.method === "thread/start").length, 1);
    assert.equal(wire.filter(row => row.method === "thread/resume" || row.method === "turn/start").length, 0);
    assert.deepEqual(wire.filter(row => row.kind === "native-answer"), [{ kind: "native-answer", id: pending.id, result: { action: "cancel" } }]);
    await reader.call("stop");
    assert.throws(() => process.kill(enginePid, 0), { code: "ESRCH" });
  } finally {
    if (controller.exitCode === null && controller.signalCode === null) controller.kill("SIGKILL");
    await exit;
    if (!reader.connected) await reader.connect(false).catch(() => {});
    if (reader.connected) await reader.call("stop").catch(() => {});
    await reader.detach().catch(() => {});
  }
});

test("子代理状态来自原父线程协议，工具结束与子代理完成分开，冷读保留原结果", {skip:process.platform==="win32"}, async () => {
  const r = await serviceSession();
  const item = (id: string, tool: string, status: string) => ({
    id, type:"collabAgentToolCall", senderThreadId:"thread-service-fixture", tool, status,
    receiverThreadIds:["child-A"], agentsStates:{}, model:"gpt-6.1-sol", reasoningEffort:"high", prompt:"核对场景连续性",
  });
  const update = (item: object, method = "item/completed", threadId = "thread-service-fixture") => ({method,params:{item,threadId}});
  let reopened: CodexSession | undefined;
  try {
    const initial = await r.value.start();
    await atomicJson(r.control, {action:"worker-events", events:[
      update({ ...item("worker-spawn", "spawnAgent", "completed"), agentsStates:{"child-A":{status:"running"}} }),
      update(item("worker-spawn", "spawnAgent", "inProgress"), "item/started"),
      update({ ...item("worker-other", "spawnAgent", "completed"), receiverThreadIds:["unrelated"] }, "item/completed", "other-thread"),
    ]});
    const read = () => codexWorkerRoster(r.value.snapshot(false).tools ?? []);
    await r.until(() => read().some(worker => worker.state === "running"));
    assert.equal(read().length,1);
    assert.equal(r.value.snapshot(false).tools?.find(tool => tool.id === "worker-spawn")?.state,"completed");
    await atomicJson(r.control, {action:"worker-events", events:[
      update({ ...item("worker-wait", "wait", "completed"), agentsStates:{"child-A":{status:"completed",message:"原执行端完成核对"}} }),
      update(item("worker-wait", "wait", "inProgress"), "item/started"),
    ]});
    await r.until(() => read()[0]?.state === "completed");
    assert.deepEqual(read().map(worker=>[worker.thread_id,worker.state,worker.label,worker.model,worker.effort,worker.result]),
      [["child-A","completed","核对场景连续性","gpt-6.1-sol","high","原执行端完成核对"]]);
    await r.value.stop();
    reopened = new CodexSession({client:"codex",profile:r.profile,cwd:path.join(r.profile,"sandbox"),id:initial.session_id,defaultSurface:"gui",transport:"stdio",emit:()=>{}});
    await reopened.load();
    assert.deepEqual(codexWorkerRoster(reopened.snapshot(false).tools ?? []), read());
    assert.equal((await serviceWire(r.profile)).filter(row => row.method === "turn/start").length,0);
  } finally { await reopened?.stop(); await r.value.stop(); r.restore(); }
});

test("子代理原生分页核对父线程和代次，丢弃失去窗格的回包", {skip:process.platform==="win32"}, async () => {
  const r = await serviceSession();
  try {
    const start = await r.value.start();
    const parent = start.thread_id!, child = "child-valid", sibling = "child-wrong";
    const input = { generation:start.generation!, parent_thread_id:parent, child_thread_id:child };
    const data = (id:string) => [{id, itemsView:"full", items:[
      {id:"request",type:"userMessage",content:[{type:"text",text:"原始指令"}]},
      {id:"command",type:"commandExecution",command:"printf verified",aggregatedOutput:"verified",status:"completed"},
      {id:"reply",type:"agentMessage",text:id},
      {id:"unsupported",type:"reasoning",content:["原始推理不会进入记录"]},
    ]}];
    const thread = (id:string, owner:string) => ({id,source:{subAgent:{thread_spawn:{parent_thread_id:owner}}}});
    const worker_threads = {
      [child]: { thread:thread(child,parent), pages:{latest:{data:data("latest"),nextCursor:"older"},older:{data:data("older"),nextCursor:null}} },
      [sibling]: { thread:thread(sibling,"another-parent") },
    };
    await atomicJson(r.control,{action:"worker-events",worker_threads,events:[{method:"item/completed",params:{item:{
      id:"spawn-history",type:"collabAgentToolCall",tool:"spawnAgent",senderThreadId:parent,status:"completed",
      receiverThreadIds:[child,sibling],
    }}}]});
    await r.until(()=>codexWorkerRoster(r.value.snapshot(false).tools??[]).length===2);
    await assert.rejects(r.value.workerHistory({...input,child_thread_id:"not-listed"}),/未登记/);
    await assert.rejects(r.value.workerHistory({...input,child_thread_id:sibling}),/无法确认/);
    await assert.rejects(r.value.workerHistory({...input,generation:input.generation-1}),/原会话/);
    const page = await r.value.workerHistory(input);
    assert.deepEqual(page.turns[0].items.map(row=>row.kind==="message"?row.text:row.tool.title),["原始指令","printf verified","latest"]);
    assert.notEqual(page.next_cursor,"older");
    assert.equal((await r.value.workerHistory({...input,cursor:page.next_cursor!})).turns[0].id,"older");
    await assert.rejects(r.value.workerHistory({...input,child_thread_id:sibling,cursor:page.next_cursor!}),/已过期/);
    let shown = true;
    const reads = (await serviceWire(r.profile)).filter(row=>row.method==="thread/turns/list").length;
    await atomicJson(r.control,{worker_threads:{...worker_threads,[child]:{...worker_threads[child],delay_ms:200}}});
    const stale = r.value.workerHistory(input,()=>{if(!shown)throw Error("原窗格已关闭");});
    const rejected = assert.rejects(stale,/原窗格已关闭/);
    const deadline=Date.now()+3000;
    while((await serviceWire(r.profile)).filter(row=>row.method==="thread/turns/list").length===reads){
      assert.ok(Date.now()<deadline,"未送达原生分页");
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    shown = false;
    await rejected;
    const wire = await serviceWire(r.profile);
    assert.ok(wire.filter(row=>row.method==="thread/turns/list").every(row=>row.threadId===child&&row.params.itemsView==="full"));
    assert.equal(wire.filter(row=>row.method==="turn/start"||row.method==="thread/resume").length,0);
    const activeTurns = [{ ...data("latest")[0], status:"inProgress" }];
    const keepRunning = { ...worker_threads[child], pages:{...worker_threads[child].pages,latest:{data:activeTurns,nextCursor:null}},keep_running:true };
    await atomicJson(r.control,{worker_threads:{...worker_threads,[child]:keepRunning}});
    const stop = {...input,turn_id:"latest"};
    await assert.rejects(r.value.workerInterrupt({...stop,turn_id:"wrong-turn"}),/无法核对/);
    let guards = 0;
    await assert.rejects(r.value.workerInterrupt(stop,()=>{if(++guards===2)throw Error("原窗格已关闭");}),/原窗格已关闭/);
    assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="turn/interrupt").length,0);
    assert.equal(await r.value.workerInterrupt(stop),"pending");
    assert.equal(await r.value.workerInterrupt(stop),"pending");
    assert.deepEqual((await serviceWire(r.profile)).filter(row=>row.method==="turn/interrupt").map(row=>row.params),[{threadId:child,turnId:"latest"}]);
    await atomicJson(r.control,{worker_threads:{...worker_threads,[child]:{...keepRunning,pages:{latest:{data:[{...activeTurns[0],status:"interrupted"}],nextCursor:null}}}}});
    assert.equal(await r.value.workerInterrupt(stop),"interrupted");
    assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="turn/interrupt").length,1);
    await r.value.stop();
    const cold = await r.value.workerHistory({...input,generation:r.value.snapshot(false).generation!});
    assert.equal(cold.turns[0].id,"latest");
    assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="thread/resume").length,0);
  } finally { await r.value.stop(); r.restore(); }
});

test("子代理待答固定父子关系和原 RPC，请求结束与桌面接管分别核对", {skip:process.platform==="win32"}, async () => {
  const r = await serviceSession();
  try {
    const snapshot = await r.value.start(), parent = snapshot.thread_id!, child = "scoped-worker";
    const scope = {generation:snapshot.generation!,parent_thread_id:parent,child_thread_id:child};
    const method = "item/tool/requestUserInput";
    const turnId = "child-turn";
    const questions = [{id:"choice",header:"子代理问题",question:"请选择材料",options:[{label:"章节",description:"当前章节"}]}];
    const request = (id:number,threadId:string) => ({id,method,params:{threadId,turnId,itemId:"prompt",questions}});
    const threads = [child,"foreign-worker"];
    const worker_threads = Object.fromEntries(threads.map(threadId=>[threadId,{thread:{
      id:threadId,source:{subAgent:{thread_spawn:{parent_thread_id:threadId===child?parent:"different"}}},
    }}]));
    const childRequest = request(901,child);
    childRequest.params.questions = [{...questions[0],question:"这是子代理私有问题"}];
    await atomicJson(r.control,{action:"worker-events",worker_threads,record_answers:true,hold_worker_answer:true,
      events:[{method:"item/completed",params:{item:{id:"spawn-with-question",type:"collabAgentToolCall",senderThreadId:parent,tool:"spawnAgent",status:"completed",receiverThreadIds:threads}}}],
      requests:[request(900,parent),childRequest,request(902,"foreign-worker")]});
    await r.until(()=>r.value.snapshot(false).workers?.some(worker=>worker.thread_id===child&&worker.waiting===1)===true);
    assert.deepEqual(r.value.snapshot(false).requests?.map(row=>row.id),[900]);
    const [row] = await r.value.workerRequests(scope);
    assert.equal(row.request.id,901);
    assert.doesNotMatch(JSON.stringify(r.value.snapshot(false)),/这是子代理私有问题/);
    assert.equal(r.value.snapshot(false).workers?.find(worker=>worker.thread_id==="foreign-worker")?.waiting,undefined);
    await assert.rejects(r.value.workerRequests({...scope,child_thread_id:"foreign-worker"}),/无法确认/);
    const reply = {...scope,request_token:row.token,response:{answers:{choice:{answers:["章节"]}}}};
    await assert.rejects(r.value.workerRespond({...reply,child_thread_id:"foreign-worker"}),/无法确认/);
    await assert.rejects(r.value.workerRespond(reply,()=>{throw Error("原窗格失效");}),/原窗格失效/);
    await assert.rejects(r.value.workerRespond({...reply,response:{answers:{choice:{answers:["错误选项"]}}}}),/不属于/);
    const after = await r.value.renewDesktopControl();
    await assert.rejects(r.value.workerRespond(reply),/输入界面/);
    assert.equal((await r.value.workerRequests({...scope,generation:after.generation!}))[0].token,row.token);
    const fixed = {...reply,generation:after.generation!};
    await r.value.workerRespond(fixed);
    await r.value.workerRespond(fixed);
    assert.equal((await r.value.workerRequests(fixed))[0].checking,true);
    const answers = (await waitForNativeAnswer(r.profile, 901)).filter(event=>event.kind==="native-answer");
    assert.deepEqual(answers,[{kind:"native-answer",id:901,result:reply.response}]);
    await atomicJson(r.control,{action:"worker-events",worker_threads,record_answers:true,hold_worker_answer:true,events:[
      {method:"serverRequest/resolved",params:{threadId:child,requestId:901}},
    ]});
    await r.until(()=>!r.value.snapshot(false).workers?.find(worker=>worker.thread_id===child)?.waiting);
    assert.deepEqual(r.value.snapshot(false).requests?.map(row=>row.id),[900]);
    await assert.rejects(r.value.workerRespond(fixed),/已经结束/);
  } finally { await r.value.stop(); r.restore(); }
});

test("后台命令使用原生完整目录、父子线程与过程项，停止待定不重发", {skip:process.platform==="win32"},async()=>{
  const r=await serviceSession();
  try{
    const snapshot=await r.value.start(), parent=snapshot.thread_id!, child="background-child";
    const scope={parent_thread_id:parent,generation:snapshot.generation!};
    const rootOne={processId:"native-p1",itemId:"root-one",command:"sleep 15",cwd:r.profile,osPid:42,cpuPercent:1.2,rssKb:1024};
    const rootTwo={...rootOne,processId:"native-p2",itemId:"root-two"};
    const childOne={...rootOne,itemId:"child-one",command:"sleep 20"};
    const worker_threads={[child]:{thread:{id:child,source:{subAgent:{thread_spawn:{parent_thread_id:parent}}}}}};
    const control={worker_threads,background_page_size:1,background_keep_running:true,background_commands:{[parent]:[rootOne,rootTwo],[child]:[childOne]}};
    await atomicJson(r.control,{...control,action:"worker-events",events:[{method:"item/completed",params:{item:{
      id:"background-spawn",type:"collabAgentToolCall",senderThreadId:parent,tool:"spawnAgent",status:"completed",receiverThreadIds:[child],
    }}}]});
    await r.until(()=>r.value.snapshot(false).workers?.some(worker=>worker.thread_id===child)===true);
    const listed=await r.value.backgroundCommands(scope);
    assert.equal(listed.state,"available");
    if(listed.state==="available") {
      assert.deepEqual(listed.commands.map(row=>row.item_id),["root-one","root-two"]);
      assert.equal(Object.hasOwn(listed.commands[0],"osPid"),false);
    }
    const input={...scope,child_thread_id:child,process_id:childOne.processId,item_id:childOne.itemId};
    assert.equal(await r.value.stopBackgroundCommand({...input,item_id:rootOne.itemId}),"ended");
    let checks=0;
    await assert.rejects(r.value.stopBackgroundCommand(input,()=>{if(++checks===2)throw Error("原窗格已切换");}),/已切换/);
    assert.equal(await r.value.stopBackgroundCommand(input),"running");
    assert.equal(await r.value.stopBackgroundCommand(input),"pending");
    await atomicJson(r.control,{...control,background_commands:{[parent]:[rootOne,rootTwo],[child]:[]}});
    assert.equal(await r.value.stopBackgroundCommand(input),"stopped");
    const wire=await serviceWire(r.profile);
    assert.deepEqual(wire.filter(row=>row.method==="thread/backgroundTerminals/terminate").map(row=>row.params),[{threadId:child,processId:"native-p1"}]);
    await atomicJson(r.control,{background_unsupported:true});
    assert.deepEqual(await r.value.backgroundCommands(scope),{state:"unsupported"});
  }finally{await r.value.stop();r.restore();}
});

test("受管图片与文件交接原Codex轮次，草稿固定引用与原键在恢复后保持",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();try{
  await r.value.start();const original=r.value.snapshot();
  const put=async(name:string,mime_type:string,bytes:Buffer)=>{const start=await r.value.attachmentRequest({method:"begin",name,mime_type,byte_length:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex"),operation_key:name});await r.value.attachmentRequest({method:"append",attachment_id:start.attachment_id,offset:0,data:bytes.toString("base64"),operation_key:name+"-append"});return (await r.value.attachmentRequest({method:"commit",attachment_id:start.attachment_id,operation_key:name+"-commit"})).attachment;};
  const image=await put("人物.png","image/png",Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf9sAAAAASUVORK5CYII=","base64")),file=await put("参考.txt","text/plain",Buffer.from("作者明确选择的附件")),attachments=[image,file];
  await r.value.updateDraft("核对附件",undefined,{attachments});await r.value.stop();await r.value.start();assert.deepEqual(r.value.snapshot().gui_attachments,attachments);assert.equal(r.value.snapshot().thread_id,original.thread_id);
  await r.value.send("核对附件","核对附件",{attempt_id:"attachments-original",attachments});
  const wire=async()=>(await readFile(path.join(r.profile,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));
  const turns=(await wire()).filter(row=>row.method==="turn/start");assert.equal(turns.length,1);assert.equal(turns[0].input[1].type,"localImage");assert.match(turns[0].input[1].path,/content\/人物\.png$/);assert.match(turns[0].input[0].text,/文件：参考\.txt/);assert.doesNotMatch(JSON.stringify(r.value.snapshot().messages),/session-attachments\//);
  assert.deepEqual(r.value.snapshot().messages.find(row=>row.id==="attachments-original")?.attachments,attachments);assert.deepEqual(r.value.snapshot().gui_attachments,[]);
  await atomicJson(r.control,{action:"complete"});await r.until(()=>r.value.snapshot().state==="ready");
  await r.value.send("核对附件","核对附件",{attempt_id:"attachments-original",attachments});assert.equal((await wire()).filter(row=>row.method==="turn/start").length,1);
  await assert.rejects(r.value.send("核对附件","核对附件",{attempt_id:"attachments-original",attachments:[image]}),/同一消息身份/);
  const saved=await loadRecord(recordPath(r.profile,undefined,original.session_id),undefined,path.join(r.profile,"sandbox"));assert.deepEqual(saved?.messages.find(row=>row.id==="attachments-original")?.attachments,attachments);
 }finally{await r.value.stop();r.restore();}
});

test("Bot固定权限在创建、原线程恢复和下一轮生效；策略缺失或不符时不发送",{skip:process.platform==="win32"},async()=>{
 for(const mode of ["ask","auto","full-access"] as const){
  const bot_context={bot_ref:{bot_id:"bot_11111111-1111-4111-8111-111111111111",revision:1,sha256:"1".repeat(64)},name:"固定权限助手",purpose:"核对原协议，不操作作品。",permission_mode:mode};
  const r=await serviceSession({client:"codex",surface:"gui",model:"gpt-6.1-sol",bot_context});
  try{
   const first=await r.value.start();await r.value.updateDraft("恢复权限期间的草稿");await r.value.stop();
   const restored=await r.value.start();assert.equal(restored.thread_id,first.thread_id);assert.equal(restored.draft,"恢复权限期间的草稿");assert.deepEqual(restored.bot_context,bot_context);
   await r.value.send("核对原生参数","核对原生参数",{attempt_id:"permission-turn"});
   const wire=await serviceWire(r.profile),turn=wire.find(row=>row.method==="turn/start"),starts=wire.filter(row=>["thread/start","thread/resume"].includes(row.method));
   const expected={ask:{approvalPolicy:"on-request",approvalsReviewer:"user",sandbox:"read-only",type:"readOnly"},auto:{approvalPolicy:"on-request",approvalsReviewer:"auto_review",sandbox:"workspace-write",type:"workspaceWrite"},"full-access":{approvalPolicy:"never",approvalsReviewer:"user",sandbox:"danger-full-access",type:"dangerFullAccess"}}[mode];
   assert.equal(starts.length,2);for(const row of starts){assert.equal(row.approvalPolicy,expected.approvalPolicy);assert.equal(row.approvalsReviewer,expected.approvalsReviewer);assert.equal(row.sandbox,expected.sandbox);}
   assert.equal(turn.approvalPolicy,expected.approvalPolicy);assert.equal(turn.approvalsReviewer,expected.approvalsReviewer);assert.equal(turn.sandboxPolicy.type,expected.type);
   if(mode==="auto")assert.deepEqual(turn.sandboxPolicy,{type:"workspaceWrite",writableRoots:[path.join(r.profile,"workspace-root")],networkAccess:false,excludeTmpdirEnvVar:true,excludeSlashTmp:true});
  }finally{await r.value.stop();r.restore();}
 }
 for(const failure of [{permission_mismatch:true},{permission_missing_reviewer:true}]){
  const r=await serviceSession({client:"codex",surface:"gui",model:"gpt-6.1-sol",bot_context:{bot_ref:{bot_id:"bot_00000000-0000-4000-8000-000000000001",revision:1,sha256:"a".repeat(64)},name:"权限失败",purpose:"不发送",permission_mode:"ask"}});
  try{await atomicJson(r.control,failure);await r.value.updateDraft("失败时保留原草稿");await assert.rejects(r.value.start(),/未确认Bot固定权限/);assert.equal(r.value.snapshot().draft,"失败时保留原草稿");assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="turn/start").length,0);const original=r.value.snapshot().thread_id;assert(original);await atomicJson(r.control,{});await r.value.start();assert.equal(r.value.snapshot().thread_id,original);assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="thread/start").length,1);}
  finally{await r.value.stop();r.restore();}
 }
});

const goalInput=(value:CodexSession,argument:string,key:string)=>({command_name:"goal",command_arguments:argument,command_revision:3,generation:value.snapshot().generation!,draft_version:value.snapshot().draft_version,attempt_id:key});
const serviceWire=async(profile:string)=>(await readFile(path.join(profile,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));

async function waitForNativeAnswer(profile: string, id: number | string) {
  const deadline = Date.now() + 5000;
  let wire = await serviceWire(profile);
  while (!wire.some(row => row.kind === "native-answer" && row.id === id)) {
    assert(Date.now() < deadline, "原引擎未收到待答请求的答复");
    await new Promise(resolve => setTimeout(resolve, 20));
    wire = await serviceWire(profile);
  }
  return wire;
}

test("原生目标在原线程与设置上执行，运行中暂停不混同轮次停止，恢复与清除不发普通消息",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession({client:"codex",surface:"gui",model:"gpt-6.1-sol",reasoning_effort:"xhigh",service_tier:"fast"});
 try{
  await r.value.start();assert.equal(r.value.snapshot().capabilities?.goal,true);const original=r.value.snapshot();
  await atomicJson(r.control,{goal_auto_turn:true,goal_interrupt_complete:true});await r.value.updateDraft("/goal 核对原目标");await r.value.command(goalInput(r.value,"核对原目标","goal-original"));
  assert.equal(r.value.snapshot().state,"running");assert.equal(r.value.snapshot().thread_goal?.objective,"核对原目标");assert.equal(r.value.snapshot().draft,"");
  await r.value.updateDraft("暂停和恢复期间的新草稿");await r.value.command(goalInput(r.value,"pause","goal-pause"));assert.equal(r.value.snapshot().thread_goal?.status,"paused");assert.equal(r.value.snapshot().state,"running");assert.equal(r.value.snapshot().draft,"暂停和恢复期间的新草稿");
  await r.value.interrupt();await r.until(()=>r.value.snapshot().state==="ready");await r.value.command(goalInput(r.value,"resume","goal-resume"));assert.equal(r.value.snapshot().thread_goal?.status,"active");await r.value.command(goalInput(r.value,"clear","goal-clear"));assert.equal(r.value.snapshot().thread_goal,null);assert.equal(r.value.snapshot().state,"running");
  await r.value.interrupt();await r.until(()=>r.value.snapshot().state==="ready");const wire=await serviceWire(r.profile);
  assert.equal(wire.filter(row=>row.method==="turn/start").length,0);assert.equal(wire.filter(row=>row.method==="thread/goal/set").length,3);
  assert.deepEqual(wire.filter(row=>row.method==="thread/settings/update"),[]);
  assert.equal(r.value.snapshot().thread_id,original.thread_id);assert.equal(r.value.snapshot().generation,original.generation);assert.equal(r.value.snapshot().draft,"暂停和恢复期间的新草稿");
 }finally{await atomicJson(r.control,{});await r.value.stop();r.restore();}
});

test("目标原回执丢失只查原操作，确认原目标后不覆盖新稿或重新设置",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession(undefined,1500);
 try{
  await r.value.start();await atomicJson(r.control,{goal_omit_reply:true,goal_silent:true});await r.value.updateDraft("/goal 未知目标");const input=goalInput(r.value,"未知目标","goal-unknown");
  await assert.rejects(r.value.command(input),/超时/);assert.equal(r.value.snapshot().state,"uncertain");await r.value.updateDraft("未知期间的新草稿");
  const result=await r.value.commandOperation(input.attempt_id);assert.equal(result.state,"accepted");assert.equal(result.snapshot.thread_goal?.objective,"未知目标");assert.equal(result.snapshot.draft,"未知期间的新草稿");
  await r.value.command(input);await r.value.commandOperation(input.attempt_id);assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="thread/goal/set").length,1);
 }finally{await atomicJson(r.control,{});await r.value.stop();r.restore();}
});

test("替换目标清除回执未知时只确认已清除，不自动补发新目标",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession(undefined,1500);
 try{
  await r.value.start();await r.value.command(goalInput(r.value,"原目标","goal-before"));await r.value.command(goalInput(r.value,"pause","goal-before-pause"));
  await atomicJson(r.control,{goal_clear_omit_reply:true,goal_silent:true});const input=goalInput(r.value,"替换目标","goal-replacement");await assert.rejects(r.value.command(input),/超时/);
  const recovered=await r.value.commandOperation(input.attempt_id);assert.equal(recovered.state,"rejected");assert.equal(recovered.snapshot.thread_goal,null);assert.match(recovered.error!,/新目标没有派发/);
  const wire=await serviceWire(r.profile);assert.equal(wire.filter(row=>row.method==="thread/goal/set").length,2);assert.equal(wire.filter(row=>row.method==="thread/goal/clear").length,1);await assert.rejects(r.value.command(input),/新目标没有派发/);
 }finally{await atomicJson(r.control,{});await r.value.stop();r.restore();}
});

test("模型设置未核验或旧目录拒绝目标激活，普通问候不创建目标",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();
 try{
  await r.value.start();await assert.rejects(r.value.command({...goalInput(r.value,"原目标","goal-stale"),command_revision:2}),/目录已变化/);
  await r.value.selectModel("gpt-6.1-sol","high");await atomicJson(r.control,{settings_silent:true});await assert.rejects(r.value.command(goalInput(r.value,"原目标","goal-no-settings")),error=>(error as any).notSent===true&&/没有激活/.test((error as Error).message));
  assert.equal((await r.value.commandOperation("goal-no-settings")).state,"rejected");assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="thread/goal/set").length,0);
  await atomicJson(r.control,{});await r.value.send("你好","你好",{attempt_id:"ordinary-hello"});assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="turn/start").length,1);assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="thread/goal/set").length,0);
 }finally{await atomicJson(r.control,{});await r.value.stop();r.restore();}
});

test("持续目标停止先暂停再中断，正常重开只恢复原暂停目标和线程",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();let reopened:CodexSession|undefined;
 try{
  await r.value.start();await atomicJson(r.control,{goal_auto_turn:true,goal_interrupt_complete:true,goal_reactivate_on_interrupt:true});await r.value.command(goalInput(r.value,"原停止目标","goal-stop"));
  await r.value.interrupt();await r.until(()=>r.value.snapshot().state==="ready");assert.equal(r.value.snapshot().thread_goal?.status,"paused");
  const before=r.value.snapshot(),wire=await serviceWire(r.profile),pause=wire.findIndex(row=>row.method==="thread/goal/set"&&row.status==="paused"),interrupt=wire.findIndex(row=>row.method==="turn/interrupt");assert(pause>=0&&interrupt>pause);
  await r.value.stop();reopened=new CodexSession({client:"codex",profile:r.profile,cwd:path.join(r.profile,"sandbox"),defaultSurface:"gui",transport:"stdio",emit:()=>{}});await reopened.load();assert.equal(reopened.snapshot().thread_goal?.status,"paused");await reopened.start();assert.equal(reopened.snapshot().thread_id,before.thread_id);assert.equal(reopened.snapshot().thread_goal?.status,"paused");
  assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="thread/goal/set"&&row.status==="active").length,1);assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="turn/start").length,0);
 }finally{await reopened?.stop();await r.value.stop();r.restore();}
});

test("原生目标在受理后立即完成仍确认原命令，未知恢复不重复激活",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession(undefined,1500);
 try{
  await r.value.start();await atomicJson(r.control,{goal_complete_immediately:true});await r.value.command(goalInput(r.value,"快速完成的原目标","goal-complete-now"));assert.equal(r.value.snapshot().thread_goal?.status,"complete");assert.equal((await r.value.commandOperation("goal-complete-now")).state,"accepted");
  await atomicJson(r.control,{goal_complete_immediately:true,goal_omit_reply:true});const input=goalInput(r.value,"未知但已完成的目标","goal-complete-lost");await assert.rejects(r.value.command(input),/超时/);const result=await r.value.commandOperation(input.attempt_id);assert.equal(result.state,"accepted");assert.equal(result.snapshot.thread_goal?.status,"complete");assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="thread/goal/set").length,2);
 }finally{await atomicJson(r.control,{});await r.value.stop();r.restore();}
});

test("clear保留持久旧上下文与原操作，重开只读不启动替代线程",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();
 try{
  await r.value.start();await r.value.send("原讨论");await atomicJson(r.control,{action:"complete"});await r.until(()=>r.value.snapshot().state==="ready");
  await r.value.updateDraft("/clear");const original=r.value.snapshot(),input={command_name:"clear",command_arguments:"",command_revision:3,generation:original.generation!,draft_version:original.draft_version,attempt_id:"clear-original"};
  const cleared=await r.value.command(input);assert.equal(cleared.state,"ready");assert.equal(cleared.session_id,original.session_id);assert.equal(cleared.thread_id,undefined);assert.equal(cleared.draft,"");assert.equal(cleared.conversation_cleared,true);assert(cleared.generation!>original.generation!);
  await assert.rejects(r.value.models(),/不会启动新线程/);assert.equal(r.value.snapshot().thread_id,undefined);
  const file=recordPath(r.profile,undefined,original.session_id),saved=await loadRecord(file,undefined,path.join(r.profile,"sandbox"));
  assert.equal(saved!.context_archives!.length,1);assert.equal(saved!.context_archives![0].thread_id,original.thread_id);assert(saved!.context_archives![0].projection.messages.some(row=>row.text==="原讨论"));
  assert.equal((await r.value.command(input)).thread_id,undefined);assert.equal((await r.value.commandOperation(input.attempt_id)).state,"accepted");
  await assert.rejects(r.value.command({...input,command_name:"compact"}),/不能更换输入/);
  await r.value.stop();
  const restored=new CodexSession({client:"codex",profile:r.profile,cwd:path.join(r.profile,"sandbox"),defaultSurface:"gui",transport:"stdio",emit:()=>{}});
  try{const loaded=await restored.load();assert.equal(loaded.thread_id,undefined);assert.equal(loaded.state,"ready");assert.equal((await restored.commandOperation(input.attempt_id)).state,"accepted");}
  finally{await restored.stop();}
  const wire=(await readFile(path.join(r.profile,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));assert.equal(wire.filter(row=>row.method==="thread/start").length,1);assert.equal(wire.filter(row=>row.method==="turn/start").length,1);
 }finally{await r.value.stop();r.restore();}
});

test("compact回执丢失后仅核对原压缩项，保留新草稿且不重新请求",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();
 try{
  await r.value.start();await atomicJson(r.control,{compact_hold_start:true,compact_omit_reply:true,compact_silent:true});await r.value.updateDraft("/compact");const original=r.value.snapshot();
  await assert.rejects(r.value.command({command_name:"compact",command_arguments:"",command_revision:3,generation:original.generation!,draft_version:original.draft_version,attempt_id:"compact-unknown"}),/超时/);
  assert.equal(r.value.snapshot().state,"uncertain");await r.value.updateDraft("未知期间的新草稿");
  await assert.rejects(r.value.send("不竞争"),/原命令/);await assert.rejects(r.value.switchSurface("tui"),/当前轮次/);
  await atomicJson(r.control,{compact_silent:true,action:"compact-complete"});
  let restored:any;const deadline=Date.now()+5000;
  do{restored=await r.value.commandOperation("compact-unknown");if(restored.completion==="completed")break;assert(Date.now()<deadline,"原压缩记录未完成");await new Promise(resolve=>setTimeout(resolve,10));}while(true);
  assert.equal(restored.state,"accepted");assert.equal(restored.completion,"completed");assert.equal(restored.compacted,true);assert.equal(restored.snapshot.state,"ready");assert.equal(restored.snapshot.draft,"未知期间的新草稿");
  await r.value.commandOperation("compact-unknown");const wire=(await readFile(path.join(r.profile,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));assert.equal(wire.filter(row=>row.method==="thread/compact/start").length,1);assert.equal(wire.filter(row=>row.method==="turn/start").length,0);
 }finally{await r.value.stop();r.restore();}
});

test("会话命令在目录、代次、参数及来源核验前不派发，原生拒绝保留草稿",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();
 try{
  await r.value.start();await r.value.updateDraft("/compact");const original=r.value.snapshot(),input={command_name:"compact",command_arguments:"",command_revision:3,generation:original.generation!,draft_version:original.draft_version,attempt_id:"rejected-compact"};
  for(const patch of [{command_revision:1},{generation:original.generation!-1},{command_arguments:"不能静默丢弃的指令"},{draft_version:original.draft_version!+1}])await assert.rejects(r.value.command({...input,...patch}),error=>(error as any).notSent===true);
  await atomicJson(r.control,{compact_reject:true});await assert.rejects(r.value.command(input),error=>(error as any).notSent===true&&/rejection/.test((error as Error).message));
  const result=await r.value.commandOperation(input.attempt_id);assert.equal(result.state,"rejected");assert.equal(result.snapshot.draft,"/compact");assert.equal(result.snapshot.state,"ready");
  await assert.rejects(r.value.command(input),/rejection/);
  const wire=(await readFile(path.join(r.profile,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));assert.equal(wire.filter(row=>row.method==="thread/compact/start").length,1);assert.equal(wire.filter(row=>row.method==="turn/start").length,0);
 }finally{await r.value.stop();r.restore();}
});

test("进程在clear边界提交前退出，重新核对原操作完成同一边界而不启动线程",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();
 try{
  await r.value.start();await r.value.updateDraft("/clear");const original=r.value.snapshot(),file=recordPath(r.profile,undefined,original.session_id),before=JSON.parse(await readFile(file,"utf8"));
  await r.value.command({command_name:"clear",command_arguments:"",command_revision:3,generation:original.generation!,draft_version:original.draft_version,attempt_id:"interrupted-clear"});
  const committed=JSON.parse(await readFile(file,"utf8"));await r.value.stop();
  await atomicJson(file,{...before,command_operations:[{...committed.command_operations[0],state:"prepared",completion:"pending"}]});
  const restored=new CodexSession({client:"codex",profile:r.profile,cwd:path.join(r.profile,"sandbox"),defaultSurface:"gui",transport:"stdio",emit:()=>{}});
  try{
   assert.equal((await restored.load()).state,"uncertain");const recovered=await restored.recover();assert.equal(recovered.state,"ready");assert.equal(recovered.thread_id,undefined);assert.equal(recovered.conversation_cleared,true);
   assert.equal((await restored.commandOperation("interrupted-clear")).state,"accepted");const after=await loadRecord(file,undefined,path.join(r.profile,"sandbox"));assert.equal(after!.context_archives!.length,1);assert.equal(after!.context_archives![0].operation_key,"interrupted-clear");
  }finally{await restored.stop();}
  const wire=(await readFile(path.join(r.profile,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));assert.equal(wire.filter(row=>row.method==="thread/start").length,1);assert.equal(wire.filter(row=>row.method==="turn/start").length,0);
 }finally{await r.value.stop();r.restore();}
});

test("Bot清除上下文后跨宿主重开仍保留原角色与固定强度，新线程前重验原配置",{skip:process.platform==="win32"},async()=>{
 const bot_context={bot_ref:{bot_id:"bot_11111111-1111-4111-8111-111111111111",revision:1,sha256:"1".repeat(64)},name:"原上下文助手",purpose:"保留原角色和配置。"};
 const r=await serviceSession({client:"codex",surface:"gui",model:"gpt-6.1-sol",reasoning_effort:"xhigh",bot_context});
 try{
  await r.value.start();await r.value.updateDraft("/clear");const original=r.value.snapshot();await r.value.command({command_name:"clear",command_arguments:"",command_revision:3,generation:original.generation!,draft_version:original.draft_version,attempt_id:"bot-clear-reopen"});await r.value.stop();
  const restored=new CodexSession({client:"codex",profile:r.profile,cwd:path.join(r.profile,"sandbox"),defaultSurface:"gui",transport:"stdio",emit:()=>{}});
  try{const loaded=await restored.load();assert.deepEqual(loaded.bot_context,bot_context);assert.equal(loaded.reasoning_effort,"xhigh");assert.equal(loaded.thread_id,undefined);const started=await restored.start();assert.deepEqual(started.bot_context,bot_context);assert.equal(started.reasoning_effort,"xhigh");}
  finally{await restored.stop();}
 }finally{await r.value.stop();r.restore();}
});

test("技能目录仅按需读取，原技能草稿落盘、重开与结构化发送保持，移除前拒绝且不投递",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession(),skill={name:"hetu-draft",path:path.join(r.profile,"skills/hetu-draft/SKILL.md")},text="$hetu-draft 保留作者原话。";
 const wire=async()=>(await readFile(path.join(r.profile,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));
 try{
  await atomicJson(r.control,{skills:[skill]});await r.value.start();const original=r.value.snapshot();assert.equal((await wire()).filter(row=>row.method==="skills/list").length,0);
  const catalog=await r.value.commands();assert.deepEqual(catalog.skills,[skill]);assert.equal((await wire()).filter(row=>row.method==="turn/start").length,0);
  await r.value.updateDraft(text,undefined,{generation:original.generation,skill_refs:[skill]});await r.value.stop();await r.value.start();assert.deepEqual(r.value.snapshot().gui_skill_refs,[skill]);assert.equal(r.value.snapshot().thread_id,original.thread_id);
  const saved=await loadRecord(recordPath(r.profile,undefined,original.session_id),undefined,path.join(r.profile,"sandbox"));assert.deepEqual(saved?.gui_skill_refs,[skill]);
  await atomicJson(r.control,{skills:[]});await assert.rejects(r.value.send(text,text,{attempt_id:"removed-skill"}),error=>(error as any).notSent===true&&/已不在/.test((error as Error).message));assert.equal(r.value.snapshot().state,"ready");assert.equal(r.value.snapshot().draft,text);assert.equal((await wire()).filter(row=>row.method==="turn/start").length,0);
  await atomicJson(r.control,{skills:[skill]});await r.value.send(text,text,{attempt_id:"original-skill"});const turns=(await wire()).filter(row=>row.method==="turn/start");assert.deepEqual(turns[0].input,[{type:"text",text},{type:"skill",...skill}]);assert.deepEqual(r.value.snapshot().messages.find(row=>row.role==="user")?.skill_refs,[skill]);assert.deepEqual(r.value.snapshot().gui_skill_refs,[]);
  await atomicJson(r.control,{skills:[skill],action:"complete"});await r.until(()=>r.value.snapshot().state==="ready");await r.value.send(text,text,{attempt_id:"original-skill",skill_refs:[skill]});assert.equal((await wire()).filter(row=>row.method==="turn/start").length,1);
  await assert.rejects(r.value.send(text,text,{attempt_id:"original-skill",skill_refs:[]}),/同一消息身份/);
 }finally{await r.value.stop();r.restore();}
});

test("502重试和最终失败保留原轮次、模型与草稿，不泄露上游原文或重发",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();try{
  await r.value.start();assert.equal(r.value.snapshot().model,"gpt-6.1-sol");await r.value.updateDraft("原请求");await r.value.send("原请求","原请求",{attempt_id:"one-attempt"});
  await r.until(()=>r.value.snapshot().turn_error?.retrying===true);const original=r.value.snapshot();assert.equal(original.state,"running");assert.match(original.turn_error!.message,/HTTP 502/);assert.equal(original.model,"gpt-6.1-sol");assert.doesNotMatch(JSON.stringify(original),/private\.invalid|private provider|<html>/);
  await r.value.updateDraft("失败期间的新草稿");await assert.rejects(r.value.send("不得追加"),/尚未结束/);
  await atomicJson(r.control,{action:"fail"});await r.until(()=>r.value.snapshot().state==="ready");const failed=r.value.snapshot();assert.equal(failed.turn_error?.retrying,false);assert.equal(failed.thread_id,original.thread_id);assert.equal(failed.draft,"失败期间的新草稿");
  await r.value.recover();assert.equal(r.value.snapshot().turn_error?.retrying,false);assert.equal(r.value.snapshot().messages.filter(row=>row.role==="user").length,1);
  const wire=(await readFile(path.join(r.profile,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));assert.equal(wire.filter(row=>row.method==="turn/start").length,1);
 }finally{await r.value.stop();r.restore();}
});

test("停止回执不冒充原轮次终态，迟到旧错误不覆盖新轮次",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();try{
  await r.value.start();await r.value.send("第一轮");await r.until(()=>!!r.value.snapshot().turn_error);const original=r.value.snapshot();
  await r.value.interrupt();assert.equal(r.value.snapshot().state,"stopping");assert.equal(r.value.snapshot().turn_id,original.turn_id);
  await atomicJson(r.control,{action:"interrupt-complete"});await r.until(()=>r.value.snapshot().state==="ready");await r.value.send("第二轮");await r.until(()=>r.value.snapshot().turn_error?.turn_id!==original.turn_id);const second=r.value.snapshot();
  await atomicJson(r.control,{action:"stale-error",turn_id:original.turn_id});await r.until(()=>r.events.some(event=>event.type==="notification"&&event.method==="test/barrier"));await r.value.recover();assert.equal(r.value.snapshot().turn_error?.turn_id,second.turn_id);assert.equal(r.value.snapshot().state,"running");
  await atomicJson(r.control,{action:"complete"});await r.until(()=>r.value.snapshot().state==="ready");assert.equal(r.value.snapshot().turn_error,undefined);
 }finally{await r.value.stop();r.restore();}
});

test("原生线程活跃而恢复历史为空时禁止再次发送",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();try{
  await r.value.start();await r.value.updateDraft("保留草稿");await atomicJson(r.control,{unobserved_active:true});await assert.rejects(r.value.send("不得另起轮次"),/尚未结束/);assert.equal(r.value.snapshot().state,"uncertain");assert.equal(r.value.snapshot().draft,"保留草稿");
  const wire=(await readFile(path.join(r.profile,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));assert.equal(wire.filter(row=>row.method==="turn/start").length,0);
 }finally{await r.value.stop();r.restore();}
});

test("认证通知等待初始化，原生登录并发合并，核对中的身份变化不投递",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-codex-identity-")),binary=path.join(profile,"codex"),state=path.join(profile,"identity.json");
 const configuration={config:{model_provider:"openai"}},identity={account:{account:{type:"chatgpt",email:"qa@test.invalid"},userId:"first-account",requiresOpenaiAuth:true},configuration,early_account_update:true};
 await atomicJson(state,{...identity,account:{account:null,requiresOpenaiAuth:true},login_delay_ms:80});
 const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
 await writeFile(binary,"#!/bin/sh\nexec "+[process.execPath,createRequire(import.meta.url).resolve("./fixtures/identity-engine.mjs"),profile].map(quote).join(" ")+" \"$@\"\n");await chmod(binary,0o755);
 const previous=process.env.HETU_CODEX_BIN;process.env.HETU_CODEX_BIN=binary;
 const events:AgentSessionEvent[]=[];
 const value=new CodexSession({client:"codex",profile,cwd:path.join(profile,"sandbox"),defaultSurface:"gui",timeout:5000,emit:event=>events.push(event)});
 const count=async(method:string)=>(await readFile(path.join(profile,"protocol.jsonl"),"utf8")).trim().split("\n").map(line=>JSON.parse(line)).filter(row=>row.method===method).length;
 const until=async(check:()=>boolean|Promise<boolean>)=>{const deadline=Date.now()+5000;while(!await check()){assert(Date.now()<deadline,"未到达预期协议边界");await new Promise(resolve=>setTimeout(resolve,10));}};
 try{
  await assert.rejects(value.start(),/登录/);assert.equal(value.snapshot().authentication?.state,"required");assert.equal(await count("thread/start"),0);
  const logins=await Promise.all([value.login(),value.login(),value.login()]);assert.deepEqual(logins,[logins[0],logins[0],logins[0]]);assert.equal(await count("account/login/start"),1);
  await atomicJson(state,{...identity,login_completed:true});await until(()=>value.snapshot().state==="ready");await value.start();assert.equal(value.snapshot().authentication?.state,"ready");
  const first=value.snapshot(),reads=await count("config/read");await atomicJson(state,{...identity,configuration_hold:true});await until(async()=>await count("config/read")>reads);
  const send=assert.rejects(value.send("旧身份不能发送"),changedIdentity);
  await atomicJson(state,{...identity,account:{...identity.account,userId:"other-account"},late_completion:true});await send;
  await until(()=>events.some(event=>event.type==="notification"&&event.method==="turn/completed"));assert.equal(value.snapshot().state,"failed");
  assert.equal(value.snapshot().authentication?.state,"changed");assert.equal(value.snapshot().thread_id,first.thread_id);assert(value.snapshot().generation!>first.generation!);assert.equal(await count("turn/start"),0);
  const changed=events.find(event=>event.type==="snapshot"&&event.snapshot.authentication?.state==="changed");
  assert(changed?.type==="snapshot"&&changed.snapshot.generation!>first.generation!);
  await atomicJson(state,identity);await value.start();assert.equal(value.snapshot().state,"ready");
  await atomicJson(state,{...identity,thread_hold:true});
  const threadReads=await count("thread/read");const recovery=assert.rejects(value.recover(),changedIdentity);await until(async()=>await count("thread/read")>threadReads);
  await atomicJson(state,{...identity,account:{...identity.account,userId:"changed-during-thread-read"}});await recovery;
  assert.equal(value.snapshot().authentication?.state,"changed");assert.equal(value.snapshot().state,"failed");assert.equal(value.snapshot().thread_id,first.thread_id);assert.equal(await count("turn/start"),0);
 }finally{await value.stop();if(previous===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=previous;}
});

test("socket先关闭而启动器稍后退出时，等待真实退出后恢复原线程",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-codex-wrapper-exit-")),binary=path.join(profile,"codex"),counter=path.join(profile,"runs");
 await writeFile(binary,`#!/bin/sh\nexec "${process.execPath}" "${binary}.mjs" "$@"\n`);await chmod(binary,0o755);
 await writeFile(binary+".mjs",`
 import {readFileSync,writeFileSync} from "node:fs";import http from "node:http";import WebSocket from ${JSON.stringify(createRequire(import.meta.url).resolve("ws"))};const {WebSocketServer}=WebSocket;
 const file=${JSON.stringify(counter)};let runs=0;try{runs=Number(readFileSync(file,"utf8"));}catch{}writeFileSync(file,String(++runs));
 const server=http.createServer(),wss=new WebSocketServer({server});server.listen(process.argv[process.argv.indexOf("--listen")+1].slice(7));
 wss.on("connection",socket=>socket.on("message",bytes=>{const m=JSON.parse(bytes);if(m.id===undefined)return;socket.send(JSON.stringify({id:m.id,result:m.method==="account/read"?{account:null,requiresOpenaiAuth:false}:m.method==="config/read"?{config:{}}:m.method.startsWith("thread/")?{thread:{id:"wrapper-fixed",turns:[]}}:{}}));
 if(runs===1&&m.method==="thread/name/set")setTimeout(()=>{socket.close();server.close();setTimeout(()=>process.exit(0),300);},20);
 }));`);
 const previous=process.env.HETU_CODEX_BIN;process.env.HETU_CODEX_BIN=binary;
 const session=new CodexSession({client:"codex",profile,cwd:path.join(profile,"sandbox"),defaultSurface:"gui",timeout:5000,emit:()=>{}});
 try{
  const first=await session.start();const deadline=Date.now()+5000;while(session.snapshot().state!=="disconnected"&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));assert.equal(session.snapshot().state,"disconnected");
  const restored=await session.start();assert.equal(restored.thread_id,first.thread_id);assert.equal(restored.state,"ready");assert.deepEqual(restored.messages,[]);assert.equal(await readFile(counter,"utf8"),"2");
 }finally{await session.stop();if(previous===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=previous;}
});

test("工具过程递归去除JSON文本块中的授权材料，保留公开成果引用",()=>{
 const result={management_ref:{token:"private-ref"},work_ref:{object_id:"work"},data:{workspace_management_ref:{grant_id:"private-grant"},document_id:"doc"}};
 const output=toolOutput({content:[{type:"text",text:JSON.stringify(result)}],structuredContent:result});
 assert.doesNotMatch(output,/private-ref|private-grant|management_ref/);
 assert.match(output,/document_id/);assert.match(output,/work_ref/);
 assert.equal(toolOutput("普通灯塔文字"),"普通灯塔文字");
});

test("终端输入就绪只消费完整的 Codex 根记录", () => {
  const state = new TerminalStatus(os.tmpdir());
  const write = (data: string) => state.write(data, () => assert.fail("不应回复状态报文"));
  write("state=idle");
  write("\x1b]7501;app=codex:state=idle\x1b");
  assert.equal(state.codexState, undefined);
  write("\\");
  assert.equal(state.codexState, "idle");
  write("\x1b]7501;state=blocked:kind=permission:app=codex\x07");
  write("\x1b]7501;id=child:state=idle\x07");
  assert.equal(state.codexState, "blocked");
  write("\x1b]7501;state=idle:app=claude-code\x07");
  assert.equal(state.codexState, undefined);
  write("\x1b]7501;state=clear\x1b\\");
  assert.equal(state.records.root(), undefined);
});

async function fixture(mode: "normal" | "interrupt-fail" | "drop" | "resume-fail" | "ack-delay" | "accepted-drop" | "tool-failure" = "normal") {
  const profile = await mkdtemp(path.join(os.tmpdir(), "hetu-codex-contract-"));
  const binary = path.join(profile, "codex");
  await writeFile(binary, `#!/bin/sh\nexec "${process.execPath}" "${binary}.mjs"\n`); await chmod(binary, 0o755);
  await writeFile(binary + ".mjs", `
    import readline from "node:readline";
    const mode=${JSON.stringify(mode)};let turns=[];
    const rl=readline.createInterface({input:process.stdin});
    const send=(value)=>process.stdout.write(JSON.stringify(value)+"\\n");
    rl.on("line", line=>{
      const m=JSON.parse(line);if(m.id===undefined)return;
      const reply=(result)=>send({id:m.id,result});
      if(m.method==="initialize")reply({});
      else if(m.method==="account/read")reply({account:null,requiresOpenaiAuth:false});
      else if(m.method==="config/read")reply({config:{}});
      else if(m.method==="thread/start")reply({thread:{id:"thread-fixed",turns:[]}});
      else if(m.method==="thread/resume")mode==="resume-fail"?send({id:m.id,error:{message:"cannot resume"}}):reply({thread:{id:"thread-fixed",turns}});
      else if(m.method==="thread/read")reply({thread:{id:"thread-fixed",turns}});
      else if(m.method==="turn/start") {
        if(mode==="drop"){process.exit(1);return;}
        const id="turn-"+(turns.length+1);turns.push({id,status:"inProgress",items:[{type:"userMessage",id:"user-"+id,content:m.params.input}]});
        if(mode==="accepted-drop"){send({method:"item/started",params:{threadId:"thread-fixed",turnId:id,item:turns.at(-1).items[0]}});setTimeout(()=>process.exit(1),20);return;}
        if(mode==="ack-delay")setTimeout(()=>reply({turn:{id}}),120);else reply({turn:{id}});send({method:"turn/started",params:{threadId:"thread-fixed",turn:{id}}});
        send({method:"item/started",params:{threadId:"thread-fixed",turnId:id,item:{id:"tool-"+id,type:"mcpToolCall",server:"hetu",tool:"read",arguments:{}}}});
        if(mode==="tool-failure")send({method:"item/completed",params:{threadId:"thread-fixed",turnId:id,item:{id:"tool-"+id,type:"mcpToolCall",server:"hetu",tool:"read",status:"failed",error:{message:"固定来源读取失败"},durationMs:340}}});
        send({method:"item/agentMessage/delta",params:{threadId:"thread-fixed",turnId:id,itemId:"assistant-"+id,delta:"真实投影"}});
        if(mode!=="interrupt-fail")setTimeout(()=>{turns.at(-1).status="completed";send({method:"turn/completed",params:{threadId:"thread-fixed",turn:{id,status:"completed"}}});},80);
      } else if(m.method==="turn/interrupt")send({id:m.id,error:{message:"interrupt rejected"}});
      else reply({});
    });
  `);
  return { profile, binary };
}
async function session(mode?: Parameters<typeof fixture>[0],work?:WorkRef) {
  const { profile, binary } = await fixture(mode);
  const previous = process.env.HETU_CODEX_BIN; process.env.HETU_CODEX_BIN = binary;
  const events:AgentSessionEvent[]=[];
  const value = new CodexSession({ client: "codex", profile,work, cwd: path.join(profile,"sandbox"), transport:"stdio", timeout:5000, emit:event=>events.push(event) });
  return { value, profile,events, restore:()=> { if(previous===undefined) delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=previous; } };
}
test("相同文字但图片回显不匹配时保留未知投递，恢复与新键均不重复模型请求",async()=>{
 const {value,profile,restore}=await session("accepted-drop");
 try{
  const binary=path.join(profile,"codex.mjs"),count=path.join(profile,"attachment-turn-count");
  let source=await readFile(binary,"utf8");source='import {appendFileSync} from "node:fs";\n'+source.replace('content:m.params.input','content:m.params.input.map(part=>part.type==="localImage"?{...part,path:part.path+".different"}:part)').replace('if(mode==="drop"){',`appendFileSync(${JSON.stringify(count)},"turn\\n");if(mode==="drop"){`);await writeFile(binary,source);
  const bytes=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf9sAAAAASUVORK5CYII=","base64"),start=await value.attachmentRequest({method:"begin",name:"原图片.png",mime_type:"image/png",byte_length:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex"),operation_key:"image"});
  await value.attachmentRequest({method:"append",attachment_id:start.attachment_id,offset:0,data:bytes.toString("base64"),operation_key:"append"});const {attachment}=await value.attachmentRequest({method:"commit",attachment_id:start.attachment_id,operation_key:"commit"});
  await value.updateDraft("同一文字",undefined,{attachments:[attachment]});await assert.rejects(value.send("同一文字","同一文字",{attempt_id:"original-image"}));
  assert.equal(value.snapshot().messages.find(row=>row.id==="original-image")?.delivery,"unknown");assert.deepEqual(value.snapshot().gui_attachments,[attachment]);
  await value.recover();assert.equal(value.snapshot().messages.find(row=>row.id==="original-image")?.delivery,"unknown");assert.equal(value.snapshot().gui_draft,"同一文字");
  await assert.rejects(value.send("同一文字","同一文字",{attempt_id:"new-key"}),/原线程|尚未结束|结果待核对/);assert.equal((await readFile(count,"utf8")).trim(),"turn");
 }finally{await value.stop();restore();}
});
test("完成通知携带真实作品身份，后台会话可按领域范围刷新目录",async()=>{
 const work:WorkRef={workspace_id:"workspace-notification",kind:"novel",object_id:"novel-notification"};
 const {value,events,restore}=await session(undefined,work);try{
  await value.send("固定作品通知");const deadline=Date.now()+5000;while(!events.some(event=>event.type==="notification"&&event.method==="turn/completed")&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
  const completed=events.find(event=>event.type==="notification"&&event.method==="turn/completed");assert(completed?.type==="notification");assert.deepEqual(completed.work_ref,work);assert.equal(completed.session_id,value.snapshot().session_id);
 }finally{await value.stop();restore();}
});
test("轮次结束但工具缺完成回执时显示待核对，明确工具错误不伪装成功",async()=>{
 for(const mode of ["normal","tool-failure"] as const){
  const {value,restore}=await session(mode);try{
   await value.send("核对真实工具状态");const deadline=Date.now()+5000;while(value.snapshot().state!=="ready"&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
   const tool=value.snapshot().tools![0];assert.equal(tool.state,mode==="normal"?"unknown":"failed");
   if(mode==="tool-failure"){assert.match(tool.output!,/固定来源读取失败/);assert.equal(tool.duration_ms,340);}
  }finally{await value.stop();restore();}
 }
});
test("发送前保存原尝试，重复attempt不会创建第二轮，旧轮次和工具有稳定身份", async()=>{
 const {value,restore}=await session();try{
  await value.start();await value.send("固定请求","固定请求",{attempt_id:"attempt-one"});
  await assert.doesNotReject(async () => { const deadline=Date.now()+5000;while(value.snapshot().state!=="ready" && Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));assert.equal(value.snapshot().state,"ready"); });
  await value.send("固定请求","固定请求",{attempt_id:"attempt-one"});
  const snapshot=value.snapshot();assert.equal(snapshot.messages.filter(m=>m.role==="user").length,1);assert.equal(snapshot.messages[0].delivery,"accepted");assert.equal(snapshot.state,"ready");assert.equal(snapshot.tools?.length,1);
  await assert.rejects(value.send("其他请求","其他请求",{attempt_id:"attempt-one"}),/不同内容/);
 }finally{await value.stop();restore();}
});
test("取消被拒绝不会伪装ready，保留原轮次供核对",async()=>{
 const {value,restore}=await session("interrupt-fail");try{await value.send("保持运行");await assert.rejects(value.interrupt(),/interrupt rejected/);assert.equal(value.snapshot().state,"uncertain");assert.equal(value.snapshot().turn_id,"turn-1");}finally{await value.stop();restore();}
});
test("传输断开保持unknown，不能自动重发或替换原线程",async()=>{
 const {value,restore}=await session("drop");try{await assert.rejects(value.send("不能重复写入"));assert.equal(value.snapshot().messages[0].delivery,"unknown");assert.equal(value.snapshot().thread_id,"thread-fixed");}finally{await value.stop();restore();}
});
test("恢复失败保留原线程，不隐式新建",async()=>{
 const {value,restore}=await session("resume-fail");try{await value.start();await value.stop();await assert.rejects(value.start(),/cannot resume/);assert.equal(value.snapshot().thread_id,"thread-fixed");}finally{await value.stop();restore();}
});
test("损坏记录不静默清空，原子存储保留固定字节",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-session-record-")),file=path.join(profile,"record.json");
 await writeFile(file,"broken");await assert.rejects(loadRecord(file,undefined,"sandbox"),/保留原文件/);assert.equal(await readFile(file,"utf8"),"broken");
 await atomicJson(file,{schema_version:1,cwd:"sandbox",messages:[]});assert.ok(await loadRecord(file,undefined,"sandbox"));
});
test("存活 PID 只有在两个有效创建时间不同的情况下判为复用",async()=>{
 const start="134100000000000001";
 const reused=async()=>"134100000000000002";
 assert.equal(await originalProcessAlive(process.pid,start,reused),false);
 assert.equal(await originalProcessAlive(process.pid,start,async()=>start),true);
 assert.equal(await originalProcessAlive(process.pid,undefined,reused),true);
 assert.equal(await originalProcessAlive(process.pid,start,async()=>"bad"),true);
 assert.equal(await originalProcessAlive(process.pid,start,async()=>{throw Error("denied");}),true);
 if(process.platform==="win32")assert.match(await windowsStartTime(process.pid)??"",/^\d{18}$/);
});
test("持有者、引擎或进程组损坏时保留原锁",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-invalid-lease-"));
 const directory=path.join(profile,"agent-sessions","locks",sessionLeaseName("thread"));
 await mkdir(directory,{recursive:true});
 const file=path.join(directory,"owner.json");
 for(const fields of [{},{owner_pid:-2},{owner_pid:2147483647,engine_pid:0},{owner_pid:2147483647,engine_group:"bad"}]){
  const before=JSON.stringify({nonce:randomUUID(),...fields});
  await writeFile(file,before);
  await assert.rejects(new SessionLease(profile,"thread").acquire(),/占用/);
  assert.equal(await readFile(file,"utf8"),before);
 }
});
test("同会话第二个执行端失败，原owner释放后才能取得",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-session-lease-"));const first=new SessionLease(profile,"same-thread"),second=new SessionLease(profile,"same-thread");
 await first.acquire();await assert.rejects(second.acquire(),/占用/);await first.release();await second.acquire();await second.release();
});
test("不同本机记录不能同时接管相同Codex配置中的同一线程",async()=>{
 const {value,profile,restore}=await session();
 const second=new CodexSession({client:"codex",profile,cwd:path.join(profile,"sandbox"),id:"codex-duplicate-thread-record",transport:"stdio",timeout:5000,emit:()=>{}});
 try {await value.start();await assert.rejects(second.start(),/占用/);await value.stop();await second.start();assert.equal(second.snapshot().thread_id,"thread-fixed");}
 finally{await second.stop();await value.stop();restore();}
});
test("请求草稿不触发模型轮次，控制字符在启动前被拒绝",async()=>{
 const {value,restore}=await session();
 try {
  await assert.rejects(value.insertDraft("不能逃出粘贴\u001b[201~\n"),/控制字符/);assert.equal(value.snapshot().state,"idle");
  await value.insertDraft("固定草稿\n等待作者发送");assert.equal(value.snapshot().state,"ready");assert.equal(value.snapshot().draft,"固定草稿\n等待作者发送");assert.equal(value.snapshot().messages.length,0);
 }finally{await value.stop();restore();}
});
test("草稿落盘期间选择变化时拒绝迟到插入，原草稿留在原会话",async()=>{
 const {value,restore}=await session();let selected=true;
 const save=value.updateDraft.bind(value);
 value.updateDraft=async(text,refs)=>{const result=await save(text,refs);selected=false;return result;};
 try{
  await assert.rejects(value.insertDraft("只属于原会话的草稿",()=>{if(!selected)throw Error("会话已切换");}),/会话已切换/);
  assert.equal(value.snapshot().draft,"只属于原会话的草稿");assert.equal(value.snapshot().messages.length,0);
 }finally{await value.stop();restore();}
});
test("迟到的GUI草稿携带旧代次，不能覆盖切回后的TUI输入",async()=>{
 const {value,restore}=await session();try{
  await value.updateDraft("GUI独立草稿");const generation=value.snapshot().generation;
  await value.switchSurface("tui");
  await assert.rejects(value.updateDraft("迟到内容",undefined,{surface:"gui",generation:(generation??0)-1}),/输入界面已切换/);
  assert.equal(value.snapshot().gui_draft,"GUI独立草稿");
 }finally{await value.stop();restore();}
});
test("切换TUI失败恢复原GUI草稿，两端草稿关闭重开后仍独立",async()=>{
 const {value,profile,restore}=await session();
 try{
  await value.switchSurface("tui");await value.updateDraft("TUI尚未发送的请求");
  await value.switchSurface("gui");await value.updateDraft("GUI尚未发送的意见");
  const original=await value.start();
  await assert.rejects(value.switchSurface("tui"),/不支持共享TUI/);
  const failed=value.snapshot();
  assert.equal(failed.surface,"gui");assert.equal(failed.state,"uncertain");
  assert.equal(failed.thread_id,original.thread_id);
  assert.equal(failed.draft,"GUI尚未发送的意见");
  assert.equal(failed.gui_draft,"GUI尚未发送的意见");
  assert.equal(failed.tui_draft,"TUI尚未发送的请求");
  assert.equal(failed.messages.length,0);
  await assert.rejects(value.updateDraft("迟到的原代次输入",undefined,{surface:"gui",generation:original.generation}),/输入界面已切换/);
  await value.stop();
  const reopened=new CodexSession({client:"codex",profile,cwd:path.join(profile,"sandbox"),transport:"stdio",timeout:5000,emit:()=>{}});
  try{
   const saved=await reopened.load();
   assert.equal(saved.surface,"gui");assert.equal(saved.draft,failed.draft);
   assert.equal(saved.gui_draft,failed.gui_draft);assert.equal(saved.tui_draft,failed.tui_draft);
   assert.equal(saved.thread_id,original.thread_id);
   const resumed=await reopened.start();assert.equal(resumed.thread_id,original.thread_id);
   assert.equal(resumed.draft,"GUI尚未发送的意见");assert.equal(resumed.messages.length,0);
  }finally{await reopened.stop();}
 }finally{await value.stop();restore();}
});
test("相同文本的新草稿有独立修订，旧受理和历史回读均不能清除",async()=>{
 const {value,restore}=await session("ack-delay");try{
  await value.updateDraft("相同文本的新草稿");
  const sending=value.send("相同文本的新草稿");
  const deadline=Date.now()+5000;while(value.snapshot().state!=="running"&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,5));
  await value.updateDraft("相同文本的新草稿");const version=value.snapshot().draft_version;
  await sending;assert.equal(value.snapshot().draft,"相同文本的新草稿");assert.equal(value.snapshot().draft_version,version);
  await value.recover();assert.equal(value.snapshot().draft,"相同文本的新草稿");
 }finally{await value.stop();restore();}
});
test("附加上下文原子去重和移除，不覆盖草稿；旧发送版本拒绝且历史保留原引用",async()=>{
 const {value,restore}=await session("ack-delay");
 const first={label:"第一章",reference:{kind:"document",revision_id:"old"}},second={label:"第二章",reference:{kind:"document",revision_id:"new"}};
 try{
  await value.start();await value.updateDraft("读取所附原文");const generation=value.snapshot().generation;
  await assert.rejects(value.updateDraft("无效请求不覆盖旧稿",[{label:"来源",reference:{api_key:"secret"}}]),/不能包含/);assert.equal(value.snapshot().draft,"读取所附原文");
  await value.attachContext(first,{generation});await value.attachContext(first,{generation});assert.equal(value.snapshot().context_refs?.length,1);
  await value.attachContext(second,{generation});await value.removeContext(second.reference,{generation});assert.deepEqual(value.snapshot().context_refs,[first]);assert.equal(value.snapshot().draft,"读取所附原文");
  const version=value.snapshot().draft_version!;await assert.rejects(value.send("旧请求","旧请求",{draft_version:version-1}),/草稿或附加上下文已变化/);
  const pending=value.send("读取所附原文","读取所附原文",{draft_version:version,context_refs:[first]});
  const deadline=Date.now()+5000;while(!value.snapshot().messages.length&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,5));assert.equal(value.snapshot().messages[0]?.text,"读取所附原文");
  await value.updateDraft("下一轮请求",[second]);await pending;
  assert.equal(value.snapshot().draft,"下一轮请求");assert.deepEqual(value.snapshot().context_refs,[second]);assert.deepEqual(value.snapshot().messages[0].context_refs,[first]);
  await assert.rejects(value.attachContext(first,{generation:generation!-1}),/输入界面已变化/);
 }finally{await value.stop();restore();}
});
test("原线程已受理后断开保留真实消息，发送不隐式重启或投递新请求",async()=>{
 const {value,restore}=await session("accepted-drop");try{
  await value.updateDraft("受理后断线");await value.send("受理后断线","受理后断线",{attempt_id:"accepted-original"});
  assert.equal(value.snapshot().messages[0].delivery,"accepted");assert.equal(value.snapshot().messages[0].turn_id,"turn-1");assert.equal(value.snapshot().draft,"");assert.equal(value.snapshot().state,"disconnected");
  await value.updateDraft("只核对原操作的下一条草稿");const before=value.snapshot();
  await assert.rejects(value.send("只核对原操作的下一条草稿"),/请先重新连接或核对原线程/);
  const after=value.snapshot();assert.equal(after.state,"disconnected");assert.equal(after.generation,before.generation);assert.equal(after.thread_id,before.thread_id);assert.deepEqual(after.messages,before.messages);assert.equal(after.draft,before.draft);
 }finally{await value.stop();restore();}
});
test("会话输入和待答代次在新实例启动前持久推进，旧记录保持原线程与草稿",async()=>{
 const {value,profile,restore}=await session();let reopened;
 try{
  const first=await value.start();await value.updateDraft("重启前的原草稿");const original=JSON.parse(await readFile(recordPath(profile),"utf8"));assert.equal(original.input_generation,first.generation);assert(Number.isSafeInteger(original.request_generation));
  await value.stop();
  reopened=new CodexSession({client:"codex",profile,cwd:path.join(profile,"sandbox"),transport:"stdio",emit:()=>{}});const next=await reopened.start();
  assert(next.generation>first.generation);assert.equal(next.thread_id,first.thread_id);assert.equal(next.draft,"重启前的原草稿");
  await assert.rejects(reopened.updateDraft("旧代次覆盖",undefined,{surface:"gui",generation:first.generation}),/输入界面已切换/);
  await assert.rejects(reopened.respond(77,{decision:"cancel"},original.request_generation),/答复权/);
  const saved=JSON.parse(await readFile(recordPath(profile),"utf8"));assert.equal(saved.input_generation,next.generation);assert(saved.request_generation>original.request_generation);assert.equal(saved.draft,"重启前的原草稿");
  await value.stop();assert.deepEqual(JSON.parse(await readFile(recordPath(profile),"utf8")),saved,"旧实例重复关闭不覆盖新实例代次");
 }finally{await reopened?.stop();await value.stop();restore();}
});
test("非法输入代次不覆盖原记录，最大安全代次拒绝启动",async()=>{
 for(const input_generation of [-1,1.5,Number.MAX_SAFE_INTEGER]){
  const {value,profile,restore}=await session();const original={schema_version:1,client:"codex",cwd:path.join(profile,"sandbox"),surface:"gui",thread_id:"thread-fixed",messages:[],draft:"原草稿",input_generation,request_generation:input_generation};
  await atomicJson(recordPath(profile),original);
  try{await assert.rejects(value.start(),input_generation===Number.MAX_SAFE_INTEGER?/输入代次已达上限/:/记录与当前范围不一致/);assert.deepEqual(JSON.parse(await readFile(recordPath(profile),"utf8")),original);}finally{restore();}
 }
});
test("原生线程接管期间冻结输入，失败回到原线程也不复活旧代次",{skip:process.platform==="win32",timeout:30000},async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-native-owner-")),binary=path.join(profile,"codex"),control=path.join(profile,"control"),stage=path.join(profile,"stage");
 const first=path.basename(profile)+"-first",second=path.basename(profile)+"-second";
 const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
 await writeFile(path.join(profile,"threads.json"),JSON.stringify({first,second}));await writeFile(control,"hold");
 await writeFile(binary,"#!/bin/sh\nexec "+[process.execPath,createRequire(import.meta.url).resolve("./fixtures/native-thread-engine.mjs"),profile].map(quote).join(" ")+" \"$@\"\n");await chmod(binary,0o755);
 const previous=process.env.HETU_CODEX_BIN;process.env.HETU_CODEX_BIN=binary;
 const options={client:"codex",profile,cwd:path.join(profile,"sandbox"),defaultSurface:"tui" as const,timeout:5000,emit:()=>{}};
 const value=new CodexSession(options);let reopened:CodexSession|undefined;
 const wait=async(check:()=>boolean|Promise<boolean>)=>{const deadline=Date.now()+10000;while(!await check()){assert(Date.now()<deadline,"线程接管没有到达预期边界");await new Promise(resolve=>setTimeout(resolve,10));}};
 const held=async()=>{try{return await readFile(stage,"utf8")==="held";}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return false;throw error;}};
 try{
  const original=await value.start();assert.equal(original.thread_id,first);await value.updateDraft("原线程草稿");
  value.terminalInput("native-new\r",original.generation!);await wait(held);
  assert.equal(value.snapshot().state,"switching");assert.equal(value.snapshot().thread_id,first);assert(value.snapshot().generation!>original.generation!);
  await assert.rejects(value.updateDraft("旧输入不应覆盖",undefined,{surface:"tui",generation:original.generation}),/交接/);
  await assert.rejects(value.send("不能在交接期间发模型轮次"),/切换/);await assert.rejects(value.switchSurface("gui"),/切换/);
  assert.throws(()=>value.terminalInput("旧终端输入",original.generation!),/旧终端/);assert.throws(()=>value.terminalResize(90,24,original.generation!),/执行权/);
  await writeFile(control,"release");await wait(()=>value.snapshot().thread_id===second&&value.snapshot().state==="ready");
  const created=value.snapshot();assert.equal(created.draft,"");assert(created.generation!>original.generation!);
  assert.equal(JSON.parse(await readFile(recordPath(profile),"utf8")).input_generation,created.generation);
  await value.updateDraft("新线程草稿");value.terminalInput("native-old\r",created.generation!);await wait(()=>value.snapshot().thread_id===first&&value.snapshot().state==="ready");
  const restored=value.snapshot();assert.equal(restored.draft,"原线程草稿");assert(restored.generation!>created.generation!);
  await writeFile(control,"hold");await writeFile(stage,"");const outputBeforeReject=value.snapshot().terminal_sequence??0;value.terminalInput("native-second\r",restored.generation!);await wait(held);
  // 原生客户端收到拒绝回执时，宿主的接管清理才已结束。
  assert.equal(value.snapshot().state,"switching");await writeFile(control,"reject");await wait(()=>value.snapshot().state==="uncertain"&&(value.snapshot().terminal_sequence??0)>outputBeforeReject);
  const failed=value.snapshot();assert.equal(failed.thread_id,first);assert.equal(failed.draft,"原线程草稿");assert(failed.generation!>restored.generation!);
  await assert.rejects(value.updateDraft("失败前旧代次不能复活",undefined,{surface:"tui",generation:restored.generation}),/输入界面已切换/);
  const saved=JSON.parse(await readFile(recordPath(profile),"utf8"));assert.equal(saved.thread_id,first);assert.equal(saved.input_generation,failed.generation);assert.equal(saved.threads[second].tui_draft,"新线程草稿");
  const requests=(await readFile(path.join(profile,"protocol.jsonl"),"utf8")).trim().split("\n").map(line=>JSON.parse(line));assert.equal(requests.filter(item=>item.method==="turn/start").length,0);
  await value.stop();reopened=new CodexSession(options);const next=await reopened.start();assert.equal(next.thread_id,first);assert.equal(next.draft,"原线程草稿");assert(next.generation!>failed.generation!);
 }finally{
  await writeFile(control,"release");await reopened?.stop();await value.stop();if(previous===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=previous;
 }
});
test("引擎关闭时切换GUI可阅读原对话和独立草稿，不启动进程",async()=>{
 const {value,profile,restore}=await session();try{
  const {recordPath,defaultSessionId}=await import("../src/main/agent/session-storage.ts");
  await atomicJson(recordPath(profile),{schema_version:1,session_id:defaultSessionId(),cwd:path.join(profile,"sandbox"),surface:"tui",messages:[{role:"assistant",text:"已经保存的对话",at:"2026-11-23"}],gui_draft:"待发送GUI稿",tui_draft:"待发送TUI请求",draft:"待发送TUI请求"});
  const snapshot=await value.switchSurface("gui");assert.equal(snapshot.state,"idle");assert.equal(snapshot.surface,"gui");assert.equal(snapshot.thread_id,undefined);assert.equal(snapshot.draft,"待发送GUI稿");assert.equal(snapshot.messages[0].text,"已经保存的对话");
 }finally{await value.stop();restore();}
});

test("重启后未打开的终端列表保留自定义名称和原名称", async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-terminal-title-"));
 const sessions=new AgentSessions({profile,emit:()=>{}});
 const terminal=await sessions.create(undefined,"tui",{client:"shell",surface:"tui",title:"校对终端"});
 const id=terminal.snapshot().session_id;
 await terminal.rename("第二卷校对");
 await sessions.stopAll();
 const reopened=new AgentSessions({profile,emit:()=>{}});
 const row=(await reopened.list()).find(item=>item.session_id===id);
 assert.equal(row?.title,"第二卷校对");
 assert.equal(row?.original_title,"校对终端");
 await reopened.stopAll();
});
test("会话切换保留各自草稿和范围，读取后台会话不改变当前选择", async()=>{
 const { AgentSessions }=await import("../src/main/agent/session-manager.ts");
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-session-directory-"));
 const sessions=new AgentSessions({profile,emit:()=>{}});
 const first=await sessions.get(undefined,"tui");await first.updateDraft("第一份草稿");
 const second=await sessions.create(undefined,"tui");await second.updateDraft("第二份草稿");
 await sessions.get(undefined,"tui",first.snapshot().session_id);
 assert.equal((await sessions.get()).snapshot().session_id,second.snapshot().session_id);
 const chosen=await sessions.get(undefined,"tui",first.snapshot().session_id,true);
 assert.equal(chosen.snapshot().draft,"第一份草稿");assert.equal((await sessions.list()).length,2);
 await sessions.stopAll();
 const reopened=new AgentSessions({profile,emit:()=>{}});assert.equal((await reopened.get()).snapshot().session_id,first.snapshot().session_id);assert.equal((await reopened.get()).snapshot().draft,"第一份草稿");
 const next=await reopened.remove(undefined,first.snapshot().session_id!,"tui");assert.notEqual(next.snapshot().session_id,first.snapshot().session_id);assert.equal(next.snapshot().placeholder,true);assert.deepEqual((await reopened.list()).map(row=>row.session_id),[second.snapshot().session_id]);
 await assert.rejects(sessions.get({workspace_id:"other",kind:"novel",object_id:"other"},"tui",first.snapshot().session_id),/不属于/);
 await reopened.stopAll();await assert.rejects(readFile(recordPath(profile,undefined,next.snapshot().session_id),"utf8"),{code:"ENOENT"});
});

test("读取默认占位不新增会话，明确空会话与旧记录关闭重开仍保留",async()=>{
 const {AgentSessions}=await import("../src/main/agent/session-manager.ts");
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-session-placeholder-")),sessions=new AgentSessions({profile,emit:()=>{}});
 const placeholder=await sessions.get(undefined,"gui"),before=placeholder.snapshot();assert.equal(before.placeholder,true);assert.deepEqual(await sessions.list(),[]);
 assert.equal(await sessions.contains(undefined,before.session_id!),true);assert.equal(await sessions.contains({workspace_id:"other",kind:"novel",object_id:"other"},before.session_id!),false);assert.equal(await sessions.contains(undefined,"codex-nonexistent-session"),false);
 await placeholder.stop();assert(placeholder.snapshot().generation!>before.generation!);await assert.rejects(placeholder.updateDraft("迟到旧稿",undefined,{surface:"gui",generation:before.generation}),/旧草稿/);
 const created=await sessions.create(undefined,"gui",{client:"codex",surface:"gui"});assert.equal(created.snapshot().placeholder,undefined);assert.deepEqual((await sessions.list()).map(row=>row.session_id),[created.snapshot().session_id]);
 await sessions.stopAll();await assert.rejects(readFile(recordPath(profile),"utf8"),{code:"ENOENT"});
 const reopened=new AgentSessions({profile,emit:()=>{}});assert.equal((await reopened.get()).snapshot().session_id,created.snapshot().session_id);assert.equal((await reopened.list()).length,1);await reopened.stopAll();
 const draftProfile=await mkdtemp(path.join(os.tmpdir(),"hetu-default-draft-")),drafts=new AgentSessions({profile:draftProfile,emit:()=>{}}),draft=await drafts.get(undefined,"gui");await draft.updateDraft("作者明确保留的默认草稿");assert.equal(draft.snapshot().placeholder,undefined);assert.equal((await drafts.list()).length,1);await drafts.stopAll();
 const kept=new AgentSessions({profile:draftProfile,emit:()=>{}});assert.equal((await kept.get()).snapshot().draft,"作者明确保留的默认草稿");await kept.stopAll();
 const legacyProfile=await mkdtemp(path.join(os.tmpdir(),"hetu-default-legacy-")),legacyId=defaultSessionId();await atomicJson(recordPath(legacyProfile),{schema_version:1,session_id:legacyId,client:"codex",cwd:path.join(legacyProfile,"agent-sessions/sandbox/library"),title:"新对话",surface:"gui",messages:[],tools:[],draft:"",context_refs:[],updated_at:"2026-11-29T00:00:00Z"});
 const legacy=new AgentSessions({profile:legacyProfile,emit:()=>{}});assert.equal((await legacy.get()).snapshot().placeholder,undefined);assert.deepEqual((await legacy.list()).map(row=>row.session_id),[legacyId]);await legacy.stopAll();
});

test("观察连接断开后重连同一引擎，原投递沿线程核对而不重复发送", async()=>{
 const {createRequire}=await import("node:module");
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-codex-socket-recovery-")),binary=path.join(profile,"codex"),marker=path.join(profile,"spawns");
 await writeFile(binary,`#!/bin/sh\nexec "${process.execPath}" "${binary}.mjs" "$@"\n`);await chmod(binary,0o755);
 await writeFile(binary+".mjs",`
  import http from "node:http";import {appendFileSync} from "node:fs";
  import WebSocket from ${JSON.stringify(createRequire(import.meta.url).resolve("ws"))};const {WebSocketServer}=WebSocket;
  appendFileSync(${JSON.stringify(marker)},"spawn\\n");let turns=[];
  const server=http.createServer(),ws=new WebSocketServer({server});
  server.listen(process.argv[process.argv.indexOf("--listen")+1].slice(7));
  ws.on("connection",socket=>socket.on("message",raw=>{const m=JSON.parse(raw);if(m.id===undefined)return;
   const reply=(result)=>socket.send(JSON.stringify({id:m.id,result}));
   if(m.method==="account/read")reply({account:null,requiresOpenaiAuth:false});
   else if(m.method==="config/read")reply({config:{}});
   else if(m.method==="thread/start")reply({thread:{id:"same-thread",turns}});
   else if(m.method==="thread/resume"||m.method==="thread/read")reply({thread:{id:"same-thread",turns}});
   else if(m.method==="turn/start"){turns=[{id:"same-turn",status:"completed",items:[{id:"same-user",type:"userMessage",content:m.params.input}]}];socket.close();}
   else reply({});
  }));
 `);
 const previous=process.env.HETU_CODEX_BIN;process.env.HETU_CODEX_BIN=binary;
 const session=new CodexSession({client:"codex",profile,cwd:path.join(profile,"sandbox"),defaultSurface:"gui",emit:()=>{}});
 try{
  await session.start();
  await assert.rejects(session.send("原请求必须唯一","原请求必须唯一",{attempt_id:"original-attempt"}));
  assert.equal(session.snapshot().messages[0].delivery,"unknown");
  const restored=await session.recover();assert.equal(restored.state,"ready");assert.equal(restored.thread_id,"same-thread");assert.equal(restored.messages.length,1);assert.equal(restored.messages[0].delivery,"accepted");assert.equal(restored.messages[0].turn_id,"same-turn");assert.equal((await readFile(marker,"utf8")).trim(),"spawn");
 }finally{await session.stop();if(previous===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=previous;}
});

test("MCP按需读取原线程，普通消息不增加MCP发现，用户CAS启停保留草稿与原键",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();try{
  await atomicJson(r.control,{mcp_servers:{local:{command:"fixture",env:{SECRET:"private-fixture-secret"}}}});await r.value.start();const original=r.value.snapshot();
  assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="mcpServerStatus/list").length,0);
  await r.value.send("普通问候");await atomicJson(r.control,{mcp_servers:{local:{command:"fixture"}},action:"complete"});await r.until(()=>r.value.snapshot().state==="ready");assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="mcpServerStatus/list").length,0);
  await r.value.updateDraft("启停期间保留草稿");const inventory=await r.value.mcp({generation:original.generation}),server=inventory.servers[0];assert(server.can_toggle);
  const input={action:"toggle" as const,name:server.name,environment_id:null,enabled:false,expected_config_version:server.config_version!,generation:original.generation!,operation_key:"mcp-toggle-original"};
  const result=await r.value.mcpAction(input);assert.equal(result.state,"accepted");assert.equal(result.completion,"completed");assert.equal(r.value.snapshot().draft,"启停期间保留草稿");
  assert.equal((await r.value.mcp()).servers[0].status,"disabled");await r.value.mcpAction(input);
  await assert.rejects(r.value.mcpAction({...input,operation_key:"stale-toggle",enabled:true}),/版本已变化/);
  const wire=await serviceWire(r.profile);assert.equal(wire.filter(row=>row.method==="config/batchWrite").length,1);const write=wire.find(row=>row.method==="config/batchWrite").mcp;assert.equal(write.expectedVersion,"1");assert.equal(write.reloadUserConfig,true);assert.equal(write.edits[0].keyPath,"mcp_servers.local.enabled");
  assert.equal(r.value.snapshot().thread_id,original.thread_id);assert.equal(r.value.snapshot().generation,original.generation);assert.doesNotMatch(JSON.stringify(inventory),/private-fixture-secret|inputSchema/);
 }finally{await r.value.stop();r.restore();}
});

test("MCP原生拒绝与未知写回执分别处理，查询只核对已发生配置，不换键重发",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession(undefined,1500);try{
  await atomicJson(r.control,{mcp_servers:{local:{command:"fixture"}},mcp_write_reject:true});await r.value.start();const server=(await r.value.mcp()).servers[0],base={action:"toggle" as const,name:"local",environment_id:null,enabled:false,expected_config_version:server.config_version!,generation:r.value.snapshot().generation!};
  await assert.rejects(r.value.mcpAction({...base,operation_key:"mcp-rejected"}),error=>(error as any).notSent===true&&!/private/.test((error as Error).message));assert.equal((await r.value.commandOperation("mcp-rejected")).state,"rejected");
  await atomicJson(r.control,{mcp_servers:{local:{command:"fixture"}},mcp_write_omit_reply:true});await assert.rejects(r.value.mcpAction({...base,operation_key:"mcp-unknown"}),/启停未完成/);assert.equal(r.value.snapshot().state,"uncertain");
  await assert.rejects(r.value.mcpAction({...base,operation_key:"mcp-no-new-key"}),/原聊天轮次/);
  await r.value.updateDraft("未知期间的新草稿");const recovered=await r.value.commandOperation("mcp-unknown");assert.equal(recovered.state,"accepted");assert.equal(recovered.completion,"completed");assert.equal(recovered.snapshot.draft,"未知期间的新草稿");
  await r.value.commandOperation("mcp-unknown");assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="config/batchWrite").length,2);
  const stored=await readFile(recordPath(r.profile,undefined,r.value.snapshot().session_id),"utf8");assert.doesNotMatch(stored,/private-fixture-secret|private\.invalid|credential|authorizationUrl/);
 }finally{await r.value.stop();r.restore();}
});

test("MCP重连回执丢失保持未知，只读取状态且停止重开不能自动重载或恢复线程",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession(undefined,1500);let reopened:CodexSession|undefined;try{
  await atomicJson(r.control,{mcp_entries:[{name:"failed",authStatus:"unsupported",runtimeStatus:"failed",tools:{}}],mcp_reload_omit_reply:true});await r.value.start();const before=r.value.snapshot();
  await assert.rejects(r.value.mcpAction({action:"reconnect",name:"failed",environment_id:null,generation:before.generation!,operation_key:"reload-unknown"}),/重连未完成/);
  assert.equal((await r.value.commandOperation("reload-unknown")).state,"unknown");await r.value.stop();
  reopened=new CodexSession({client:"codex",profile:r.profile,cwd:path.join(r.profile,"sandbox"),defaultSurface:"gui",transport:"stdio",timeout:1500,emit:()=>{}});await reopened.load();await assert.rejects(reopened.start(),/原会话操作/);assert.equal((await reopened.commandOperation("reload-unknown")).state,"unknown");
  const wire=await serviceWire(r.profile);assert.equal(wire.filter(row=>row.method==="config/mcpServer/reload").length,1);assert.equal(wire.filter(row=>row.method==="thread/resume").length,0);assert.equal(wire.filter(row=>row.method==="turn/start").length,0);
 }finally{await reopened?.stop();await r.value.stop();r.restore();}
});

test("MCP同名环境登录绑定原尝试，URL仅临时可读且原生完成通知不落盘错误详情",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();try{
  await atomicJson(r.control,{mcp_entries:[{name:"same",environmentId:"one",authStatus:"notLoggedIn",runtimeStatus:"authenticationRequired",tools:{}},{name:"same",environmentId:"two",authStatus:"oAuth",runtimeStatus:"connected",tools:{}}]});await r.value.start();const before=r.value.snapshot();
  await r.value.updateDraft("原登录草稿");const result=await r.value.mcpAction({action:"sign_in",name:"same",environment_id:"one",generation:before.generation!,operation_key:"mcp-login-original"});assert.equal(result.completion,"pending");
  const login=await r.value.mcpLogin("mcp-login-original");assert.equal(login.status,"pending");assert.match(login.url!,/private-fixture-oauth-state/);assert.equal((await r.value.mcpLogin("other-key")).status,"unavailable");
  assert.doesNotMatch(await readFile(recordPath(r.profile,undefined,before.session_id),"utf8"),/private-fixture-oauth-state|authorizationUrl|signin.invalid/);
  const requested=(await serviceWire(r.profile)).find(row=>row.method==="mcpServer/oauth/login").mcp;assert.deepEqual(requested,{name:"same",environmentId:"one",threadId:before.thread_id,timeoutSecs:300});
  await atomicJson(r.control,{action:"mcp-login-complete"});await r.until(()=>r.value.snapshot().mcp_revision!>0);assert.equal((await r.value.commandOperation("mcp-login-original")).completion,"completed");assert.equal((await r.value.mcpLogin("mcp-login-original")).status,"unavailable");assert.equal(r.value.snapshot().draft,"原登录草稿");
  assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="turn/start").length,0);
 }finally{await r.value.stop();r.restore();}
});

test("停止MCP读取只使用有界配置连接，迟到状态不能借用停止后的输入代次",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();try{
  await atomicJson(r.control,{mcp_servers:{local:{command:"fixture"}}});await r.value.updateDraft("未启动原草稿");const idle=r.value.snapshot();
  assert.equal((await r.value.mcp()).servers[0].status,"not-started");assert.equal(r.value.snapshot().state,"idle");assert.equal(r.value.snapshot().generation,idle.generation);assert.equal((await serviceWire(r.profile)).filter(row=>/^thread\//.test(row.method)).length,0);
  await r.value.start();await atomicJson(r.control,{mcp_servers:{local:{command:"fixture"}},mcp_status_delay_ms:200});const pending=assert.rejects(r.value.mcp(),/MCP|变化/);await new Promise(resolve=>setTimeout(resolve,40));await r.value.stop();await pending;assert.equal(r.value.snapshot().state,"stopped");assert.equal(r.value.snapshot().draft,"未启动原草稿");
 }finally{await r.value.stop();r.restore();}
});

test("MCP状态通知只触发原线程刷新，MCP elicitation继续保留原生待答身份",{skip:process.platform==="win32"},async()=>{
 const r=await serviceSession();try{
  await r.value.start();await atomicJson(r.control,{action:"mcp-notification",notification:{threadId:"other-thread"}});await new Promise(resolve=>setTimeout(resolve,80));assert.equal(r.value.snapshot().mcp_revision,undefined);
  await atomicJson(r.control,{action:"mcp-notification"});await r.until(()=>r.value.snapshot().mcp_revision===1);await atomicJson(r.control,{action:"mcp-elicitation"});await r.until(()=>r.value.snapshot().requests?.some(row=>row.id===678)===true);assert.equal(r.value.snapshot().requests?.find(row=>row.id===678)?.method,"mcpServer/elicitation/request");
  assert.equal((await serviceWire(r.profile)).filter(row=>row.method==="mcpServerStatus/list").length,0);
 }finally{await r.value.stop();r.restore();}
});
