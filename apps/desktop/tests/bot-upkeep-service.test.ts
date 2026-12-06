import test from "node:test";
import assert from "node:assert/strict";
import {BotUpkeepService} from "../src/main/bot-upkeep-service.ts";
import {upkeepSlot} from "../src/shared/bot-upkeep-schedule.ts";
import {setImmediate} from "node:timers/promises";

const now=new Date(2026,10,30,4).getTime();
function fixture(){
 const row={bot_ref:{bot_id:"original-bot",revision:2,sha256:"original"},bot:{status:"active",config:{execution:{provider_id:"codex"},memory_upkeep:{enabled:true,every:"night" as const,since_ms:now-86400000}}}};
 const state:any={...row,enabled:true,effective_enabled:true,execution_allowed:true,active_run_id:null,run:null};
 const calls:any[]=[],changes:string[]=[];let unknown=false;
 const service=new BotUpkeepService({now:()=>now,list:async()=>[row],changed:id=>changes.push(id),request:async input=>{
  calls.push(structuredClone(input));
  if(input.method==="memory_upkeep_read")return structuredClone(state);
  if(input.method==="memory_upkeep_prepare"){
   state.active_run_id="original-run";state.checked_at_ms=upkeepSlot(now);state.run={run_ref:{run_id:"original-run",revision:1},bot_ref:row.bot_ref,phase:"prepared",deadline_ms:now+120000,upkeep:{manual:input.manual===true}};return {state:"succeeded",result:state.run};
  }
  if(input.method==="memory_run_stop"){state.run.phase="stopped";state.run.execution_stopped=true;state.active_run_id=null;return {state:"succeeded"};}
  if(input.method==="memory_run_advance"){
   assert.equal(input.expected_run_ref.run_id,"original-run");assert.equal(input.expected_run_ref.revision,state.run.run_ref.revision);state.run.run_ref.revision++;
   if(unknown){state.run.phase="unknown";throw Error("原输入回执丢失");}
   state.run.phase=({prepared:"created",created:"started",started:"running",completed:"succeeded"} as Record<string,string>)[state.run.phase];return {state:"succeeded"};
  }
  throw Error("unexpected method");
 }});
 return {row,state,calls,changes,service,unknown(){unknown=true;}};
}

test("活动阶段未变化时轮询保持静默，完成与停止只发一次状态通知",async t=>{
 t.mock.timers.enable({apis:["setTimeout"]});const f=fixture();
 try{
  await f.service.tick();assert.deepEqual(f.changes,["original-bot"]);
  t.mock.timers.tick(1000);await setImmediate();assert.equal(f.changes.length,1);
  await f.service.tick();assert.equal(f.changes.length,1);
  f.state.run.phase="completed";await f.service.tick();assert.equal(f.state.active_run_id,null);assert.equal(f.changes.length,2);
  t.mock.timers.tick(1000);await setImmediate();assert.equal(f.changes.length,2);
  assert.equal(f.calls.filter(row=>row.method==="memory_upkeep_prepare").length,1);
 }finally{await f.service.close();}
});

test("一夜只准备原运行，完成后沿原键应用和停止；普通读取不派发",async()=>{
 const f=fixture();try{
  await f.service.read(f.row.bot_ref.bot_id);assert.deepEqual(f.calls.map(row=>row.method),["memory_upkeep_read"]);
  await f.service.tick();assert.equal(f.calls.filter(row=>row.method==="memory_upkeep_prepare").length,1);assert.equal(f.calls.filter(row=>row.method==="memory_run_advance").length,3);assert.equal(f.state.run.phase,"running");
  await f.service.tick();assert.equal(f.calls.filter(row=>row.method==="memory_run_advance").length,3);
  f.state.run.phase="completed";f.state.run.deadline_ms=now-1;await f.service.tick();assert.equal(f.state.active_run_id,null);assert.equal(f.calls.filter(row=>row.method==="memory_run_advance").length,4);assert.equal(f.calls.filter(row=>row.method==="memory_run_stop").length,1);
  await f.service.tick();assert.equal(f.calls.filter(row=>row.method==="memory_upkeep_prepare").length,1);
 }finally{await f.service.close();}
});

test("未知投递在重复唤醒和新宿主中仅读原运行，不重发",async()=>{
 const f=fixture();f.unknown();try{await f.service.tick();await f.service.tick();await f.service.tick();assert.equal(f.calls.filter(row=>row.method==="memory_upkeep_prepare").length,1);assert.equal(f.calls.filter(row=>row.method==="memory_run_advance").length,1);assert.equal(f.state.run.phase,"unknown");}finally{await f.service.close();}
});

test("休眠或撤权先停止原运行，不启动新时段；唤醒不重复旧输入",async()=>{
 const f=fixture();try{
  await f.service.tick();await f.service.suspend();assert.equal(f.state.active_run_id,null);assert.equal(f.calls.filter(row=>row.method==="memory_run_stop").length,1);await f.service.tick();assert.equal(f.calls.filter(row=>row.method==="memory_upkeep_prepare").length,1);
  f.service.resume();await f.service.tick();assert.equal(f.calls.filter(row=>row.method==="memory_upkeep_prepare").length,1);
 }finally{await f.service.close();}
 const revoked=fixture();try{await revoked.service.tick();revoked.state.execution_allowed=false;await revoked.service.tick();assert.equal(revoked.state.active_run_id,null);assert.equal(revoked.calls.filter(row=>row.method==="memory_run_advance").length,3);}finally{await revoked.service.close();}
});

test("显式立即整理与自动夜晚分开，关闭计划不阻止确切手动运行",async()=>{
 const f=fixture();f.row.bot.config.memory_upkeep.enabled=false;f.state.effective_enabled=false;
 try{await f.service.tick();assert.equal(f.calls.filter(row=>row.method==="memory_upkeep_prepare").length,0);await f.service.manual(f.row.bot_ref.bot_id,"fixed-manual-key");const prepare=f.calls.find(row=>row.method==="memory_upkeep_prepare");assert.equal(prepare.manual,true);assert.equal(prepare.operation_key,"fixed-manual-key");assert.equal(f.state.run.phase,"prepared");assert.equal(f.calls.filter(row=>row.method==="memory_run_advance").length,0);await f.service.tick();assert.equal(f.state.run.phase,"running");assert.equal(f.calls.filter(row=>row.method==="memory_run_advance").length,3);}finally{await f.service.close();}
});
