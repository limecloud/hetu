import test from "node:test";
import assert from "node:assert/strict";
import {BotActivityIndex} from "../src/shared/bot-activity.ts";
import {createHash} from "node:crypto";
import {groupReply,readGroupReply} from "../src/shared/bot-group-reply.ts";
import type {SessionSnapshot} from "../src/agent-session-contract.ts";

test("群长答复只读原文范围，拒绝分页停滞、正文替换和迟到失败",async()=>{
  const target={session_id:"s",thread_id:"t",turn_id:"a"};
  const text="原".repeat(3999)+"𠮷尾",start=12;
  const base={...target,generation:1,total_units:start+text.length};
  for(const mode of ["正常","停滞","替换","失败","换行标识","换代"]){
    let views=0;
    const reply=await readGroupReply(target,async input=>{
      if(input.format==="conversation"){
        views++;
        const row={...target,id:views===2&&mode==="换行标识"?"other":"msg",role:"assistant",phase:"final_answer",turn_completed:views===1||mode!=="失败",text:"原"};
        return {...base,conversation:{messages:[row],text_truncated:true,last_text_offset:start,last_text_sha256:createHash("sha256").update(text).digest("hex")}};
      }
      const offset=Number(input.offset);
      assert(offset===start||offset===start+3999);
      const output=offset===start?text.slice(0,3999):mode==="替换"?"𠮷改":"𠮷尾";
      return {...base,generation:mode==="换代"?2:1,offset,output,next_offset:mode==="停滞"?offset:offset===start?start+3999:null};
    });
    assert.equal(reply,mode==="正常"?text:undefined,mode);
  }
});

test("Bot 活动按作品聚合，待答复优先且移除后回落到原会话",()=>{
  const index=new BotActivityIndex();
  const snapshot:SessionSnapshot={session_id:"home",client:"codex",state:"running",updated_at:"",messages:[],draft:"私人草稿",
    work_ref:{workspace_id:"workspace",kind:"novel",object_id:"a"},bot_context:{bot_ref:{bot_id:"bot"},name:"校对",purpose:"检查"}};
  index.observe(snapshot);
  index.observe({...snapshot,session_id:"other",work_ref:{...snapshot.work_ref!,object_id:"b"},state:"ready"});
  index.observe({...snapshot,session_id:"side",terminal_request_ids:["request"]});
  assert.deepEqual(index.rows(),[{bot_id:"bot",work_ref:snapshot.work_ref,state:"waiting"},{bot_id:"bot",work_ref:{...snapshot.work_ref,object_id:"b"},state:"ready"}]);
  index.remove("side");
  assert.equal(index.rows()[0].state,"running");
  index.observe({...snapshot,state:"stopped",terminal_request_ids:["stale"]});
  assert.deepEqual(index.rows().map(row=>row.state),["ready"]);
});
test("群答复只显示原轮次成功终答，排除旁聊、进度和截断文本",()=>{
  const target={session_id:"s",thread_id:"t",turn_id:"a"};
  const answer={role:"assistant",turn_id:"a",phase:"final_answer",turn_completed:true,text:"终答"} as const;
  const messages=[answer,{...answer,turn_id:"b",text:"旁聊"}];
  const live={...target,conversation:{messages}};
  assert.equal(groupReply(target,live),"终答");
  const late={...answer,phase:"commentary" as const,text:"迟到进度"};
  assert.equal(groupReply(target,{...live,conversation:{messages:[...messages,late]}}),"终答");
  assert.equal(groupReply(target,{...live,conversation:{messages:[answer,{...answer,turn_completed:false},late]}}),undefined);
  for(const change of [{session_id:"other"},{thread_id:"other"},{turn_id:"other"},{turn_id:undefined}])assert.equal(groupReply({...target,...change},live),undefined);
  assert.equal(groupReply(target,{...live,conversation:{messages,text_truncated:true}}),undefined);
  for(const row of [{...answer,turn_completed:false},{...answer,phase:"commentary" as const}])assert.equal(groupReply(target,{...live,conversation:{messages:[row]}}),undefined);
});
