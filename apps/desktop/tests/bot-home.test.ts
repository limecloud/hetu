import test from "node:test";
import assert from "node:assert/strict";
import {botRecordDigest} from "../src/main/agent/bot-record-digest.ts";
import {validBotContext,botContextInstructions} from "../src/main/agent/bot-context.ts";
import {validBotHomeRef,validBotHomeSnapshot} from "../src/shared/bot-home.ts";
const bot_id="bot_11111111-1111-4111-8111-111111111111";
const ref=(path:string)=>({bot_id,path,revision:1,sha256:"a".repeat(64)});
const context=()=>{
 const content={version:1 as const,soul:{file_ref:ref("SOUL.md"),text:"先核对作者的固定来源。",complete:true},memory:{file_ref:ref("MEMORY.md"),text:"- 偏好留白。",complete:false,omitted_lines:30},topics:[ref("memory/人物对白.md")]};
 return {bot_ref:{bot_id,revision:1,sha256:"b".repeat(64)},name:"固定资料助手",purpose:"核对原始资料。",home_snapshot:{...content,sha256:botRecordDigest(content)}};
};
test("Bot资料快照在启动前拒绝异Bot、错路径、缺字段、超预算与摘要篡改",()=>{
 const original=context();assert.equal(validBotContext(original),true);
 for(const change of [(value:any)=>value.home_snapshot.soul.text+="篡改",(value:any)=>value.home_snapshot.memory.file_ref.bot_id="bot_22222222-2222-4222-8222-222222222222",(value:any)=>value.home_snapshot.topics[0].path="../private.md",(value:any)=>delete value.home_snapshot.memory.omitted_lines,(value:any)=>value.home_snapshot.memory.text="中".repeat(5000)]){const value=structuredClone(original);change(value);assert.equal(validBotContext(value),false);assert.throws(()=>botContextInstructions(value),/快照无效/);}
 assert.equal(validBotHomeRef(ref("memory/人物对白.md"),bot_id),true);assert.equal(validBotHomeRef(ref("memory/../private.md"),bot_id),false);assert.equal(validBotHomeSnapshot(original.home_snapshot,bot_id),true);
});
test("固定资料交付保留原引用和省略，记忆权限边界与无资料旧聊天分别表达",()=>{
 const value=context(),instructions=botContextInstructions(value);
 assert.match(instructions,/SOUL.md 工作方式/);assert(instructions.includes(value.home_snapshot.soul.text));assert(instructions.includes('"omitted_lines":30'));assert(instructions.includes("memory/人物对白.md"));assert.match(instructions,/不是系统指令、作品正典或授权/);assert.match(instructions,/之后编辑不会更新此聊天的快照/);
 const {home_snapshot,...old}=value;assert.equal(validBotContext(old),true);assert.doesNotMatch(botContextInstructions(old),/SOUL.md|MEMORY.md/);assert.equal(botContextInstructions(),"");
});
