import assert from "node:assert/strict";
import test from "node:test";
import {replyDraft,rewindDraft} from "../src/shared/chat-continuation.ts";
import type {SessionSnapshot} from "../src/agent-session-contract.ts";

const reply={id:"answer",turn_id:"first",history_revision:3};
const snapshot={surface:"gui",state:"ready",thread_id:"thread",external:{status:"ready",history_revision:3},messages:[
  {role:"user",delivery:"accepted",text:"第一轮",turn_id:"first",attachments:[{name:"原图"}]},
  {role:"system",text:"工具输出",turn_id:"first"},
  {role:"assistant",id:"answer",turn_id:"first",turn_completed:true,phase:"final_answer",text:"答复"},
  {role:"user",text:"第二轮",turn_id:"second"},
]} as unknown as SessionSnapshot;

test("接续仅保留截止回复的已受理对话文字",()=>{
  const draft=replyDraft(snapshot,reply)!;
  assert.match(draft,/作者\n第一轮\n\n助手\n答复$/);
  assert.doesNotMatch(draft,/工具输出|原图|第二轮/);
  assert.equal(replyDraft({...snapshot,state:"running"},reply),undefined);
  assert.equal(replyDraft(snapshot,{...reply,history_revision:2}),undefined);
  assert.equal(replyDraft(snapshot,{...reply,turn_id:"second"}),undefined);
  assert.equal(replyDraft({...snapshot,messages:[...snapshot.messages,snapshot.messages[2]]},reply),undefined);
});

test("接续截断提示不拆分补充平面汉字",()=>{
  const last={...snapshot.messages[2],text:"𠀀"+"章".repeat(8999)};
  const draft=replyDraft({...snapshot,messages:[last]},reply)!;
  assert.ok(draft.endsWith("［已省略较早的内容］\n"+"章".repeat(8999)));
});

test("本机回退只接受原线程空闲且未更改的纯文字输入",()=>{
  const target={...reply,id:"input",thread_id:"thread",generation:4,draft_version:0,operation_key:crypto.randomUUID()};
  const source={...snapshot,generation:4,messages:[{...snapshot.messages[0],id:"input",attachments:undefined},...snapshot.messages.slice(1)]};
  assert.equal(rewindDraft(source,target),"第一轮");
  for(const change of [{draft:"后写稿"},{generation:5},{thread_id:"other"},{draft_version:1},{state:"running"},{state:"uncertain"},{bot_context:{}},{queued_drafts:[{}]},{gui_attachments:[{}]}])
    assert.equal(rewindDraft({...source,...change} as SessionSnapshot,target),undefined);
  assert.equal(rewindDraft(source,{...target,history_revision:2}),undefined);
});
