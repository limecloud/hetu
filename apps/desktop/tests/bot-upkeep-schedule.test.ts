import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {upkeepDue,upkeepSlot,type BotUpkeepTiming} from "../src/shared/bot-upkeep-schedule.ts";
const at=(day:number,hour:number,minute=0)=>new Date(2026,10,day,hour,minute).getTime();
const state=(patch:Partial<BotUpkeepTiming>={}):BotUpkeepTiming=>({enabled:true,every:"night",since_ms:at(1,0),runs:[],...patch});

test("三点前归原夜晚，醒来只补当前时段，白天启用不补此前夜晚",()=>{
 assert.equal(upkeepSlot(at(10,2,59)),at(9,3));assert.equal(upkeepSlot(at(10,3)),at(10,3));
 assert(upkeepDue(state(),at(10,16)));assert(!upkeepDue(state({enabled:false}),at(10,16)));
 assert(!upkeepDue(state({since_ms:at(10,11)}),at(10,16)));assert(upkeepDue(state({since_ms:at(10,11)}),at(11,3)));
 assert(upkeepDue(state({since_ms:at(10,3,30)}),at(10,4)));assert(!upkeepDue(state({offered_at_ms:at(10,3,30)}),at(10,4)));
 assert.throws(()=>upkeepSlot(Number.NaN),/时间无效/);
});

test("当前夜晚成功、失败或没有新聊天均不再次派发，未知执行同样占用时段",()=>{
 for(const run_id of ["成功","失败","未知"]){assert(!upkeepDue(state({runs:[{run_id,started_ms:at(10,4)}]}),at(10,16)));}
 assert(!upkeepDue(state({checked_at_ms:at(10,4)}),at(10,16)));
 assert(upkeepDue(state({checked_at_ms:at(9,4),runs:[{run_id:"过去时段",started_ms:at(8,3)}]}),at(10,16)));
});

test("休眠和用量中断保留原运行，十五分钟及真实额度重置前都不唤醒",()=>{
 const interrupted=state({runs:[{run_id:"原运行",started_ms:at(10,3),ended_ms:at(10,3,10),missed:"sleep"}]});
 assert(!upkeepDue(interrupted,at(10,3,24)));assert(upkeepDue(interrupted,at(10,3,25)));
 const limited=state({runs:[{run_id:"原额度运行",started_ms:at(10,3),ended_ms:at(10,3,10),missed:"usage",resets_at_ms:at(10,11)}]});
 assert(!upkeepDue(limited,at(10,10)));assert(upkeepDue(limited,at(10,11)));assert.equal(limited.runs[0].run_id,"原额度运行");
});

test("每周以成功水位核对前六夜，失败不前移水位",()=>{
 assert(!upkeepDue(state({every:"week",through_ms:at(4,3)}),at(10,3)));
 assert(upkeepDue(state({every:"week",through_ms:at(3,3)}),at(10,3)));
 assert(upkeepDue(state({every:"week",through_ms:at(4,3),runs:[{run_id:"失败夜晚",started_ms:at(10,4)}]}),at(11,3)));
});

test("夏令时前后使用本地三点，不把一天固定为二十四小时",()=>{
 const module=new URL("../src/shared/bot-upkeep-schedule.ts",import.meta.url).href;
 const script=`import assert from "node:assert/strict";import {upkeepSlot} from ${JSON.stringify(module)};const start=new Date(2026,2,7,3),next=new Date(2026,2,8,3),fall=new Date(2026,9,31,3),afterFall=new Date(2026,10,1,3);assert.equal(upkeepSlot(new Date(2026,2,8,4).getTime()),next.getTime());assert.equal(upkeepSlot(new Date(2026,10,1,4).getTime()),afterFall.getTime());assert.equal((next.getTime()-start.getTime())/3600000,23);assert.equal((afterFall.getTime()-fall.getTime())/3600000,25);`;
 const result=spawnSync(process.execPath,["--experimental-strip-types","--input-type=module","-e",script],{env:{...process.env,TZ:"America/New_York"},encoding:"utf8",timeout:10000});assert.equal(result.status,0,result.stderr);
});
