import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, chmod, readFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { CodexSession } from "../src/main/agent/codex-session.ts";
import {CodexIdentityError} from "../src/main/agent/codex-identity.ts";
import { loadRecord, atomicJson,recordPath,defaultSessionId } from "../src/main/agent/session-storage.ts";
import { SessionLease } from "../src/main/agent/session-lease.ts";
import {TerminalStatus} from "../src/main/agent/terminal-status.ts";
import {toolOutput} from "../src/main/agent/tool-output.ts";
import type {AgentSessionEvent,SessionLaunch} from "../src/agent-session-contract.ts";
import type {WorkRef} from "@hetu/plugin-sdk";
import {createRequire} from "node:module";
import {codexHttpStatus} from "../src/main/agent/codex-http-status.ts";
import {botRecordDigest} from "../src/main/agent/bot-record-digest.ts";

const changedIdentity=(error:unknown)=>error instanceof CodexIdentityError&&error.authentication.state==="changed";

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
 const r=await serviceSession(undefined,1500);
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

test("终端输入就绪只消费完整OSC状态，分块与普通文字不伪装就绪",()=>{
 const state=new TerminalStatus();state.write("state=idle");assert.equal(state.state,undefined);state.write("\u001b]7501;state=idle:app=codex\u001b");assert.equal(state.state,undefined);state.write("\\");assert.equal(state.state,"idle");state.write("\u001b]7501;state=working:app=codex\u0007");assert.equal(state.state,"working");state.write("\u001b]7501;state=clear\u001b\\");assert.equal(state.state,"clear");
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
