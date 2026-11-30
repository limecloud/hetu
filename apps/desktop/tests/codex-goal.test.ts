import test from "node:test";
import assert from "node:assert/strict";
import {CodexGoalProtocol} from "../src/main/agent/codex-goal-protocol.ts";
import {CodexRpcError} from "../src/main/agent/codex-rpc.ts";
import {readCodexGoal,codexGoalCommand,codexGoalElapsed,codexGoalStatusChange,codexGoalLabel} from "../src/shared/codex-goal.ts";
import {CodexConversationLedger} from "../src/main/agent/codex-conversation-commands.ts";
import {codexExecutableCommands,codexComposerCommands,CODEX_COMMAND_REVISION} from "../src/shared/codex-conversation.ts";
import type {SessionSnapshot} from "../src/agent-session-contract.ts";
import {createHash} from "node:crypto";

const goal={threadId:"original-thread",objective:"核对固定目标",status:"paused" as const,tokenBudget:null,tokensUsed:0,timeUsedSeconds:4,createdAt:100,updatedAt:105};

test("原生目标严格归属原线程，损坏投影和未知状态不能冒充已清除",()=>{
 assert.deepEqual(readCodexGoal(goal,goal.threadId),goal);assert.equal(readCodexGoal(null,goal.threadId),null);
 for(const value of [{...goal,threadId:"other-thread"},{...goal,status:"running"},{...goal,tokensUsed:-1},{...goal,updatedAt:99},{...goal,objective:""},{...goal,objective:"x".repeat(4001)},{...goal,tokenBudget:NaN},undefined,{},[]])assert.throws(()=>readCodexGoal(value,goal.threadId));
 assert.deepEqual(codexGoalCommand("pause"),{kind:"status",status:"paused"});assert.deepEqual(codexGoalCommand("resume"),{kind:"status",status:"active"});assert.deepEqual(codexGoalCommand("clear"),{kind:"clear"});
 assert.deepEqual(codexGoalCommand("  阅读并核对\n原成果  "),{kind:"set",objective:"阅读并核对\n原成果"});assert.throws(()=>codexGoalCommand(" "));assert.throws(()=>codexGoalCommand("目标\u0000"));
});

test("原生目标计时仅跟随active运行轮次，预算与完成状态不能恢复",()=>{
 assert.equal(codexGoalElapsed(goal,120000,110000),"4秒");assert.equal(codexGoalElapsed({...goal,status:"active"},120000),"4秒");assert.equal(codexGoalElapsed({...goal,status:"active"},120000,110000),"14秒");
 assert.equal(codexGoalStatusChange("active"),"paused");assert.equal(codexGoalStatusChange("usageLimited"),"active");assert.equal(codexGoalStatusChange("budgetLimited"),undefined);assert.equal(codexGoalLabel("complete",false),undefined);assert.equal(codexGoalLabel("active",false),"已设置目标");
});

test("目标发现区分明确不支持、临时失败和损坏的原线程返回",async()=>{
 const protocol=new CodexGoalProtocol();
 const rpc=(result:any)=>({request:async()=>result});
 assert.deepEqual(await protocol.read(rpc({goal}),goal.threadId),{supported:true,goal});assert.deepEqual(await protocol.read(rpc({goal:null}),goal.threadId),{supported:true,goal:null});assert.deepEqual(await protocol.read(rpc({}),goal.threadId),{supported:false});
 assert.deepEqual(await protocol.read({request:async()=>{throw new CodexRpcError("Method not found","rejected",-32601);}},goal.threadId),{supported:false});
 const unknown=new CodexRpcError("原读取超时","unknown");await assert.rejects(protocol.read({request:async()=>{throw unknown;}},goal.threadId),error=>error===unknown);
 await assert.rejects(protocol.read(rpc({goal:{...goal,threadId:"other"}}),goal.threadId),/当前线程/);
});

test("激活前既要设置受理，也要当前请求之后的完整模型强度速度通知",async t=>{
 t.mock.timers.enable({apis:["Date","setTimeout"]});
 const advance=async()=>{t.mock.timers.tick(20);await Promise.resolve();};
 const protocol=new CodexGoalProtocol(),settings={model:"gpt-6.1-sol",effort:"xhigh",serviceTier:null};let written=0,settled=false,authority=true;
 protocol.observeSettings({...settings,serviceTier:"default"},"other-thread");
 const request=protocol.installSettings({request:async(method,params,onWritten)=>{assert.equal(method,"thread/settings/update");assert.deepEqual(params,{threadId:goal.threadId,...settings});onWritten?.();return {};}},goal.threadId,settings,()=>{assert(authority);},250,()=>written++).then(()=>{settled=true;});
 await advance();assert.equal(settled,false);assert.equal(written,1);
 protocol.observeSettings({model:settings.model,effort:settings.effort},goal.threadId);await advance();assert.equal(settled,false);
 protocol.observeSettings({...settings,serviceTier:"priority"},goal.threadId);await advance();assert.equal(settled,false);
 protocol.observeSettings({...settings,serviceTier:"default"},goal.threadId);await advance();await request;assert.equal(settled,true);
 authority=false;await assert.rejects(protocol.installSettings({request:async()=>({})},goal.threadId,settings,()=>{assert(authority);},30,()=>{}));
});

test("只有空回执、丢失回执或旧输入通知都不允许越过设置核验",async()=>{
 const settings={model:"gpt-6.1-sol",effort:"xhigh"};
 const protocol=new CodexGoalProtocol();await assert.rejects(protocol.installSettings({request:async()=>({})},goal.threadId,settings,()=>{},20,()=>{}),/没有激活/);
 const unknown=new CodexRpcError("原设置回执丢失","unknown");await assert.rejects(protocol.installSettings({request:async()=>{protocol.observeSettings(settings,goal.threadId);throw unknown;}},goal.threadId,settings,()=>{},20,()=>{}),error=>error===unknown);
 let valid=true;const newOwner=new CodexGoalProtocol();const pending=newOwner.installSettings({request:async()=>{valid=false;return {};}},goal.threadId,settings,()=>{if(!valid)throw Error("旧输入");},100,()=>{});await assert.rejects(pending,/旧输入/);
});

test("当前原生线程已确认相同设置时恢复不重复写入，不等待幂等更新的重复通知",async()=>{
 const protocol=new CodexGoalProtocol(),settings={model:"gpt-6.1-sol",effort:"xhigh",serviceTier:null};
 protocol.observeSettings({...settings,serviceTier:"default"},goal.threadId);let writes=0;
 const rpc={request:async()=>{writes++;return {};}};await protocol.installSettings(rpc,goal.threadId,settings,()=>{},30,()=>{});assert.equal(writes,0);
 await assert.rejects(protocol.installSettings(rpc,"another-thread",settings,()=>{},30,()=>{}),/没有激活/);assert.equal(writes,1);
 await assert.rejects(protocol.installSettings(rpc,goal.threadId,{...settings,effort:"high"},()=>{},30,()=>{}),/没有激活/);assert.equal(writes,2);
 const newRuntime=new CodexGoalProtocol();await assert.rejects(newRuntime.installSettings(rpc,goal.threadId,settings,()=>{},30,()=>{}),/没有激活/);assert.equal(writes,3);
});

test("机器目录只公布可执行命令，GUI保留模型动作，旧目录只可恢复原操作",()=>{
 const snapshot:SessionSnapshot={client:"codex",state:"ready",thread_id:"original-thread",messages:[],updated_at:"",model:"gpt-6.1-sol",reasoning_effort:"xhigh",capabilities:{terminal:true,models:true,steer:false,conversation:true,goal:true}};
 assert.deepEqual(codexExecutableCommands(snapshot).map(row=>row.name),["clear","compact","goal"]);assert.deepEqual(codexComposerCommands(snapshot).map(row=>row.name),["model","effort","clear","compact","goal"]);
 assert.deepEqual(codexExecutableCommands({...snapshot,capabilities:{...snapshot.capabilities!,goal:false}}).map(row=>row.name),["clear","compact"]);
 const ledger=new CodexConversationLedger(),input={command_name:"clear",command_arguments:"",command_revision:2,generation:3,draft_version:1,attempt_id:"original-legacy-clear"};
 assert.throws(()=>ledger.validate(input),/目录已变化/);
 const old=ledger.prepare({...input,command_revision:CODEX_COMMAND_REVISION},snapshot,[]);old.sha256=createHash("sha256").update(JSON.stringify([input.command_name,input.command_arguments,input.command_revision,input.generation,input.draft_version])).digest("hex");delete old.command_revision;
 const restored=new CodexConversationLedger();restored.restore({command_operations:ledger.operations});assert.equal(restored.validate(input)?.operation_key,input.attempt_id);assert.throws(()=>restored.validate({...input,command_revision:CODEX_COMMAND_REVISION}),/不能更换输入/);
 const goalLedger=new CodexConversationLedger();goalLedger.prepare({...input,command_name:"goal",command_arguments:"固定目标",command_revision:CODEX_COMMAND_REVISION},snapshot,[]);
 const invalid=structuredClone(goalLedger.operations);invalid[0].goal_before={...goal,threadId:"other-thread"};assert.throws(()=>restored.restore({command_operations:invalid}),/当前线程/);
});
