import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,readFile,writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {CodexBackgroundPolicy} from "../src/main/agent/codex-background.ts";
import {CodexSession} from "../src/main/agent/codex-session.ts";
import {validBotContext} from "../src/main/agent/bot-context.ts";
import {validBotBackgroundRun} from "../src/shared/bot-background.ts";
import {validateLaunchChoices} from "../src/shared/agent-model.ts";
import {prepareCodexModelEngine} from "./fixtures/codex-model-engine.ts";
import {recordPath} from "../src/main/agent/session-storage.ts";

const run={run_id:"botrun_11111111-1111-4111-8111-111111111111",kind:"memory-upkeep" as const};
const context=()=>({bot_ref:{bot_id:"bot_22222222-2222-4222-8222-222222222222",revision:1,sha256:"b".repeat(64)},name:"固定记忆整理",purpose:"只整理固定笔记。",permission_mode:"full-access" as const,background_run:run});
const observed={approvalPolicy:"on-request",approvalsReviewer:"user",sandbox:{type:"readOnly",networkAccess:false}};
const configuration={config:{mcp_servers:{inherited:{command:"private-fixture"},hetu:{command:"relay"}}},origins:{}};

test("后台限制覆盖全部有效MCP及危险配置，线程恢复后重新核验实际权限",async()=>{
 const policy=new CodexBackgroundPolicy(()=>run,()=>"/fixed-work");
 assert.throws(()=>policy.outgoing({method:"thread/start",params:{}}),/尚未核对/);
 await policy.prepare(async(method,params:any)=>{assert.equal(method,"config/read");assert.equal(params.includeLayers,true);return configuration;});
 const original={method:"thread/start",params:{cwd:"/wrong",approvalPolicy:"never",sandbox:"danger-full-access",config:{"features.shell_tool":true,"mcp_servers.inherited.enabled":true}}};
 const fixed=policy.outgoing(original);assert.equal(original.params.sandbox,"danger-full-access");assert.equal(fixed.params.cwd,"/fixed-work");assert.equal(fixed.params.sandbox,"read-only");assert.equal(fixed.params.config["features.shell_tool"],false);assert.equal(fixed.params.config["mcp_servers.inherited.enabled"],false);assert.equal(fixed.params.config["mcp_servers.hetu.enabled"],false);
 assert.throws(()=>policy.outgoing({method:"turn/start"}),/尚未确认/);policy.observe(observed);
 const turn=policy.outgoing({method:"turn/start",params:{approvalPolicy:"never",sandboxPolicy:{type:"dangerFullAccess"}}});assert.deepEqual(turn.params.sandboxPolicy,observed.sandbox);assert.equal(turn.params.approvalPolicy,"on-request");
 policy.outgoing({method:"thread/resume",params:{threadId:"original"}});assert.throws(()=>policy.outgoing({method:"turn/start"}),/尚未确认/);
 assert.throws(()=>policy.observe({...observed,sandbox:{type:"readOnly",networkAccess:true}}),/未确认/);assert.throws(()=>policy.outgoing({method:"turn/start"}),/尚未确认/);
 for(const method of ["config/value/write","config/batchWrite","thread/fork","thread/goal/set","thread/settings/update","mcpServer/oauth/login","unknown/new-write"]){assert.throws(()=>policy.outgoing({method,params:{}}),/不执行/);}
});

test("缺失、不可读和管理层MCP配置拒绝启动，不沿用先前已核对配置",async()=>{
 const policy=new CodexBackgroundPolicy(()=>run,()=>"/fixed-work");
 for(const value of [{config:{}},{config:[],origins:{}},{config:{mcp_servers:[]},origins:{}},{config:{mcp_servers:{"invalid.name":{}}},origins:{}},{...configuration,origins:{"mcp_servers.hetu.enabled":{name:{type:"legacyManagedConfigTomlFromMdm"}}}}]){
  await policy.prepare(async()=>configuration);await assert.rejects(policy.prepare(async()=>value),/无法核对|上层/);assert.throws(()=>policy.outgoing({method:"thread/start"}),/尚未核对/);
 }
 await assert.rejects(policy.prepare(async()=>{throw Error("isolated config failure");}),/isolated config failure/);
});

test("原生审批、表单和未知问题均拒绝，普通会话不受后台限制影响",()=>{
 const policy=new CodexBackgroundPolicy(()=>run,()=>"/fixed");
 assert.deepEqual(policy.reply({id:1,method:"item/commandExecution/requestApproval"}),{id:1,result:{decision:"decline"}});
 assert.deepEqual(policy.reply({id:2,method:"mcpServer/elicitation/request"})?.result,{action:"decline",content:null,_meta:null});
 assert.equal(policy.reply({id:3,method:"item/tool/requestUserInput"})?.error?.code,-32000);
 for(const type of ["commandExecution","fileChange","mcpToolCall","webSearch","unknown-tool"]){assert(policy.toolEvent({method:"item/started",params:{item:{type}}}));}
 for(const type of ["agentMessage","reasoning","contextCompaction"]){assert(!policy.toolEvent({method:"item/completed",params:{item:{type}}}));}
 const ordinary=new CodexBackgroundPolicy(()=>undefined,()=>"/fixed"),message={method:"thread/fork",params:{approvalPolicy:"never"}};assert.equal(ordinary.outgoing(message),message);assert.equal(ordinary.reply({id:1,method:"item/tool/requestUserInput"}),undefined);ordinary.assertInteractive();
});

test("固定后台身份有界且只允许Codex结构化接入，不改变普通Bot权限",()=>{
 assert(validBotContext(context()));assert(validBotBackgroundRun(run));
 for(const value of [{...run,kind:"other"},{...run,run_id:"unbound"},{...run,approved:true}]){assert(!validBotBackgroundRun(value));assert(!validBotContext({...context(),background_run:value}));}
 validateLaunchChoices({client:"codex",surface:"gui",model:"gpt-6.1-sol",bot_context:context()});
 for(const [client,surface] of [["codex","tui"],["claude-code","gui"]] as const){assert.throws(()=>validateLaunchChoices({client,surface,model:"chosen",bot_context:context()}),/仅支持/);}
 assert.equal(context().permission_mode,"full-access");
});

async function until(check:()=>boolean,diagnose?:()=>Promise<unknown>){
 const deadline=Date.now()+20000;
 while(!check()){
  if(Date.now()>=deadline)assert.fail("后台状态未就绪："+JSON.stringify(await diagnose?.()));
  await new Promise(resolve=>setTimeout(resolve,25));
 }
}
async function fixture(t:any){
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-background-")),engine=await prepareCodexModelEngine(folder),control=path.join(folder,"control.json"),before={HETU_CODEX_BIN:process.env.HETU_CODEX_BIN,CODEX_HOME:process.env.CODEX_HOME};
 process.env.HETU_CODEX_BIN=engine.binary;process.env.CODEX_HOME=path.join(folder,"codex-home");
 await writeFile(control,JSON.stringify({record_full_params:true,record_answers:true,mcp_servers:{inherited:{command:"private-fixture"}},native_origins:{}}));
 const options={client:"codex",cwd:folder,profile:path.join(folder,"profile"),defaultSurface:"gui" as const,emit:()=>{}},session=new CodexSession({...options,launch:{client:"codex",surface:"gui",model:"gpt-6.1-sol",reasoning_effort:"xhigh",bot_context:context()}}),sessions=[session];
 t.after(async()=>{for(const value of sessions)await value.stop();for(const [key,value] of Object.entries(before)){if(value===undefined)delete process.env[key];else process.env[key]=value;}});
 return {folder,session,control,restore:()=>{const restored=new CodexSession(options);sessions.push(restored);return restored;},configure:async(patch:any)=>writeFile(control,JSON.stringify({...JSON.parse(await readFile(control,"utf8")),...patch})),wire:async()=>(await readFile(engine.wire,"utf8")).trim().split("\n").filter(Boolean).map(line=>JSON.parse(line))};
}

test("真实生产会话保留原后台身份和只读策略，恢复不解除限制或发送第二轮",async t=>{
 const f=await fixture(t),started=await f.session.start();assert.equal(started.capabilities?.terminal,false);assert.equal(started.bot_context?.permission_mode,"full-access");
 await f.session.send("固定资料输入","固定资料输入",{attempt_id:"fixed-background-input"});await f.configure({action:"complete"});await until(()=>f.session.snapshot().state==="ready");
 await f.session.send("固定资料输入","固定资料输入",{attempt_id:"fixed-background-input"});await assert.rejects(f.session.send("第二轮"),/固定输入/);
 await f.session.stop();const restored=f.restore();await assert.rejects(restored.selectModel("gpt-6.1-sol"),/固定单轮/);const resumed=await restored.start();assert.equal(resumed.thread_id,started.thread_id);assert.deepEqual(resumed.bot_context,started.bot_context);await assert.rejects(restored.switchSurface("tui"),/固定单轮/);
 const wire=await f.wire();assert.equal(wire.filter(row=>row.method==="turn/start").length,1);
 const requests=wire.filter(row=>["thread/start","thread/resume"].includes(row.method));assert.equal(requests.length,2);for(const row of requests){assert.equal(row.params.sandbox,"read-only");assert.equal(row.params.config["mcp_servers.inherited.enabled"],false);assert.equal(row.params.config["features.shell_tool"],false);}
 assert.equal(wire.filter(row=>["skills/list","skills/extraRoots/set","mcpServerStatus/list"].includes(row.method)).length,0);
});

for(const action of ["mcp-elicitation","background-tool","background-extra-turn"] as const)test("后台"+action+"中止并持久失败，重启保留且不产生人工待答",async t=>{
 const f=await fixture(t);await f.session.start();if(action!=="mcp-elicitation")await f.session.send("固定资料输入");await f.configure({action,...(action==="mcp-elicitation"?{background_answer_delay_ms:150}:{})});
 await until(()=>!!f.session.snapshot().background_failure&&f.session.snapshot().state==="stopped",async()=>({snapshot:f.session.snapshot(),wire:await f.wire()}));assert.equal(f.session.snapshot().requests?.length,0);
 const restored=f.restore();await restored.load();assert(restored.snapshot().background_failure);await assert.rejects(restored.start(),/后台/);assert.equal((await f.wire()).filter(row=>row.method==="turn/start").length,action==="mcp-elicitation"?0:1);
 if(action==="mcp-elicitation")assert((await f.wire()).some(row=>row.kind==="native-answer"&&row.result?.action==="decline"));
});

test("原线程恢复时引擎擅自开始轮次也中止，保留原身份且不发送输入",async t=>{
 const f=await fixture(t),original=await f.session.start();await f.session.stop();await f.configure({goal_turn_on_resume:true});const restored=f.restore();
 await restored.start().catch(()=>{});await until(()=>!!restored.snapshot().background_failure&&restored.snapshot().state==="stopped");assert.equal(restored.snapshot().thread_id,original.thread_id);assert.equal((await f.wire()).filter(row=>row.method==="turn/start").length,0);
});

test("后台时限随原输入保存，过期后恢复不启动引擎或重新发送",async t=>{
 const f=await fixture(t);const original=await f.session.start();await f.session.send("固定资料输入");const deadline=f.session.snapshot().background_deadline_ms;assert(deadline&&deadline>Date.now());await f.session.stop();
 const file=recordPath(path.join(f.folder,"profile"),undefined,original.session_id!),saved=JSON.parse(await readFile(file,"utf8"));assert.equal(saved.background_deadline_ms,deadline);saved.background_deadline_ms=Date.now()-1;await writeFile(file,JSON.stringify(saved));
 const restored=f.restore();await assert.rejects(restored.start(),/超过两分钟/);assert(restored.snapshot().background_failure);assert.equal(restored.snapshot().state,"stopped");assert.equal((await f.wire()).filter(row=>row.method==="thread/start").length,1);assert.equal((await f.wire()).filter(row=>row.method==="thread/resume").length,0);assert.equal((await f.wire()).filter(row=>row.method==="turn/start").length,1);
});
