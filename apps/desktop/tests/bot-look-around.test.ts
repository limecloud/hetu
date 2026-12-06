import test from "node:test";
import assert from "node:assert/strict";
import {lookDefaults,lookHours,lookInterval,lookSlot,lookDue,nextLook,validLookSetting} from "../src/shared/bot-look-around.ts";
import {BotUpkeepService} from "../src/main/bot-upkeep-service.ts";

const at=(day:number,hour:number,minute=0)=>new Date(2026,11,day,hour,minute).getTime();
test("四档巡视时段、工作日、首次完整间隔及重新启用范围保持",()=>{
 const state={armed_at_ms:at(1,4),effective_enabled:true,active_run_id:null};
 assert.equal(lookDue(lookDefaults,state,at(1,7,59)),undefined);assert.equal(lookDue(lookDefaults,state,at(1,8)),at(1,8));
 for(const every of Object.keys(lookHours) as (keyof typeof lookHours)[]){const setting={...lookDefaults,every},old={...state,armed_at_ms:at(1,0)-86_400_000};assert.equal(lookSlot(setting,at(1,23)),at(1,lookHours[every].at(-1)!));assert.equal(lookSlot(setting,at(2,7,59)),undefined);assert.equal(lookInterval(every),every==="every-4h"?4*3_600_000:every==="every-2h"?2*3_600_000:every==="twice-daily"?5*3_600_000:24*3_600_000);assert.equal(lookDue(setting,old,at(5,12)),undefined);}
 assert.equal(lookDue({...lookDefaults,weekdays_only:false},{...state,armed_at_ms:at(1,0)},at(5,8)),at(5,8));
 assert.equal(lookDue({...lookDefaults,since_ms:at(1,12,1)},state,at(1,12,30)),undefined);
 assert.equal(lookDue(lookDefaults,{...state,checked_at_ms:at(1,12)},at(1,12,30)),undefined);
 assert.equal(lookDue(lookDefaults,{...state,last_started_ms:at(1,11,20)},at(1,12)),undefined);
 assert.equal(nextLook(lookDefaults,{...state,armed_at_ms:at(1,7)},at(1,8)),at(1,12));
 assert.equal(nextLook(lookDefaults,{...state,armed_at_ms:at(1,0),retry_after_ms:at(1,13)},at(1,12,30)),at(1,13));
 assert(validLookSetting({...lookDefaults,focus:"🌿".repeat(500)}));assert(!validLookSetting({...lookDefaults,focus:"🌿".repeat(501)}));assert(!validLookSetting({...lookDefaults,since_ms:1}));
});
function fixture(){
 let now=at(1,12,10);const row={bot_ref:{bot_id:"original-bot",revision:1,sha256:"original"},bot:{status:"active",config:{execution:{provider_id:"codex"},look_around:{...lookDefaults}}}};
 const state:any={bot_ref:row.bot_ref,revision:1,armed_at_ms:at(1,0),enabled:true,effective_enabled:true,execution_allowed:true,active_run_id:null,run:null,checked_at_ms:null};const calls:any[]=[];let unknown=false;
 const service=new BotUpkeepService({kind:"look-around",list:async()=>[row],now:()=>now,request:async input=>{
  calls.push(structuredClone(input));if(input.method==="look_read")return structuredClone(state);
  if(input.method==="look_prepare"){state.revision++;state.active_run_id="original-run";state.checked_at_ms=input.slot_ms;state.run={run_ref:{run_id:"original-run",revision:1},bot_ref:row.bot_ref,phase:"prepared",look:{manual:input.manual===true},deadline_ms:now+600_000};return {state:"succeeded",result:state.run};}
  if(input.method==="look_run_advance"){assert.equal(input.expected_run_ref.run_id,"original-run");assert.equal(input.expected_run_ref.revision,state.run.run_ref.revision);state.run.run_ref.revision++;if(unknown){state.run.phase="unknown";throw Error("原回执未知");}state.run.phase=({prepared:"created",created:"started",started:"running",disconnected:"running",completed:"succeeded"} as any)[state.run.phase];return {state:"succeeded"};}
  if(input.method==="look_run_stop"){state.run.execution_stopped=true;state.active_run_id=null;state.revision++;return {state:"succeeded"};}
  throw Error("unexpected look request "+input.method);
 }});
 return {service,state,calls,row,setNow:(at:number)=>now=at,unknown:()=>unknown=true};
}
test("巡视占用当天最近时段，三阶段后等待真实读取结果，再保存并停止",async()=>{
 const f=fixture();try{await f.service.tick();assert.equal(f.calls.filter(row=>row.method==="look_prepare").length,1);assert.equal(f.calls.find(row=>row.method==="look_prepare").slot_ms,at(1,12));assert.equal(f.calls.filter(row=>row.method==="look_run_advance").length,3);assert.equal(f.state.run.phase,"running");await f.service.tick();assert.equal(f.calls.filter(row=>row.method==="look_run_advance").length,3);
  f.state.run.phase="completed";await f.service.tick();assert.equal(f.state.active_run_id,null);assert.equal(f.calls.filter(row=>row.method==="look_run_advance").length,4);assert.equal(f.calls.filter(row=>row.method==="look_run_stop").length,1);await f.service.tick();assert.equal(f.calls.filter(row=>row.method==="look_prepare").length,1);
 }finally{await f.service.close();}
});
test("未知巡视只查询原运行；断连恢复原线程，休眠明确停止原执行端",async()=>{
 const unknown=fixture();unknown.unknown();try{await unknown.service.tick();await unknown.service.tick();assert.equal(unknown.calls.filter(row=>row.method==="look_prepare").length,1);assert.equal(unknown.calls.filter(row=>row.method==="look_run_advance").length,1);}finally{await unknown.service.close();}
 const f=fixture();try{await f.service.tick();f.state.run.phase="disconnected";await f.service.tick();assert.equal(f.state.run.phase,"running");assert.equal(f.calls.filter(row=>row.method==="look_run_advance").length,4);await f.service.suspend();assert.equal(f.calls.find(row=>row.method==="look_run_stop").reason,"sleep");assert.equal(f.state.active_run_id,null);}finally{await f.service.close();}
});
test("巡视十分钟期限独立于记忆两分钟；关闭或撤权不阻止停止原运行",async()=>{
 const f=fixture();try{await f.service.tick();f.setNow(at(1,12,13));await f.service.tick();assert.equal(f.state.active_run_id,"original-run");f.setNow(at(1,12,21));await f.service.tick();assert.equal(f.state.active_run_id,null);}finally{await f.service.close();}
 const revoked=fixture();try{await revoked.service.tick();revoked.state.execution_allowed=false;await revoked.service.tick();assert.equal(revoked.state.active_run_id,null);assert.equal(revoked.calls.filter(row=>row.method==="look_run_advance").length,3);}finally{await revoked.service.close();}
});
