import test from "node:test";
import assert from "node:assert/strict";
import {snoozeAt,snoozeMaxMs,snoozePresets,snoozeRange,snoozeSlot,snoozeSlots} from "../src/shared/bot-item-snooze.ts";

function inZone(zone:string,check:()=>void){const previous=process.env.TZ;process.env.TZ=zone;try{check();}finally{if(previous===undefined)delete process.env.TZ;else process.env.TZ=previous;}}
test("预设跨日跨年保留本地九点，周一的一周后去重且晚间向后取整",()=>inZone("Asia/Shanghai",()=>{
 const noon=new Date(2026,11,28,12).getTime(),choices=snoozePresets(noon),picker=snoozePresets(noon,true);
 assert.deepEqual(choices.map(row=>new Date(row.at).getHours()),[18,9,9]);assert.equal(new Date(choices[2].at).getFullYear(),2027);assert.equal(new Date(choices[2].at).getDate(),4);
 assert.equal(picker.filter(row=>row.at===choices[2].at).length,1);assert.equal(picker.at(-1)?.label,"一周后");
 const late=snoozePresets(new Date(2026,11,31,22,1).getTime())[0];assert.equal(late.label,"3 小时后");assert.equal(late.at,new Date(2027,0,1,2).getTime());
}));
test("十五分钟时段排除已过时刻，午夜后下一天及365天上限精确保持",()=>inZone("Asia/Shanghai",()=>{
 const now=new Date(2026,11,2,23,50).getTime(),range=snoozeRange(now);assert.equal(range.first.getTime(),new Date(2026,11,3).getTime());assert.equal(snoozeSlot(new Date(2026,11,2),540,now),null);
 const end=new Date(2026,11,2,9,15).getTime(),cap=snoozeRange(end).last,slots=snoozeSlots(cap,end);assert.equal(slots.at(-1),555);assert.equal(snoozeAt(cap,555),end+snoozeMaxMs);
 assert.equal(snoozeSlot(new Date(2026,11,2),540,new Date(2026,11,2,9,1).getTime()),555);
}));
test("夏令时跳时不提供不存在的本地时段，日历日与绝对预算分别核验",()=>inZone("America/New_York",()=>{
 const day=new Date(2026,2,8),before=new Date(2026,2,7,12).getTime(),slots=snoozeSlots(day,before);assert(!slots.some(minutes=>minutes>=120&&minutes<180));assert.equal(slots.length,92);
 assert.equal(snoozeSlot(day,150,before),180);assert.equal(new Date(snoozeAt(day,180)).getHours(),3);
 const next=snoozePresets(new Date(2026,2,7,12).getTime())[1];assert.equal(new Date(next.at).getHours(),9);assert.equal(new Date(next.at).getDate(),8);
 const fallback=new Date(2026,10,1);assert.equal(snoozeSlots(fallback,new Date(2026,9,31).getTime()).length,96);
}));
