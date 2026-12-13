import type {SessionSnapshot} from "../agent-session-contract.ts";

export type ReplyBoundary={id:string;turn_id:string;history_revision:number};

export type RewindBoundary=ReplyBoundary & {generation:number;thread_id:string;draft_version:number;operation_key:string};

export function rewindDraft(snapshot:SessionSnapshot,target:RewindBoundary){
  if(snapshot.surface!=="gui"||snapshot.bot_context||snapshot.state!=="ready"||snapshot.external?.status!=="ready"||
    snapshot.external.capabilities?.rewind||snapshot.external.history_revision!==target.history_revision||
    !target.thread_id||target.thread_id!==snapshot.thread_id||target.generation!==snapshot.generation||
    target.draft_version!==(snapshot.draft_version??0)||snapshot.draft||snapshot.gui_draft||snapshot.gui_attachments?.length||
    snapshot.context_refs?.length||snapshot.queued_drafts?.length||snapshot.tools?.some(tool=>tool.state==="running"))return;
  const rows=snapshot.messages.filter(row=>row.role==="user"&&row.id===target.id&&row.turn_id===target.turn_id);
  const user=rows[0];
  if(!target.id||!target.turn_id||rows.length!==1||user.delivery!=="accepted"||!user.text.trim()||user.attachments?.length)return;
  const prefix=snapshot.messages.slice(0,snapshot.messages.indexOf(user));
  const last=prefix.findLast(row=>row.role==="assistant"&&row.turn_completed&&row.phase==="final_answer");
  if(!last)return user.text;
  if(!last.id||!last.turn_id)return;
  const draft=replyDraft(snapshot,{id:last.id,turn_id:last.turn_id,history_revision:target.history_revision});
  if(draft)return draft+"\n\n本次要求\n"+user.text;
}

export function replyDraft(snapshot:SessionSnapshot,reply:ReplyBoundary){
  const external=snapshot.external;
  if(snapshot.surface!=="gui"||snapshot.bot_context||snapshot.state!=="ready"||!snapshot.thread_id||
    external?.status!=="ready"||!Number.isSafeInteger(reply.history_revision)||external.history_revision!==reply.history_revision||
    !reply.id||!reply.turn_id||snapshot.queued_drafts?.length)return;
  const matches=snapshot.messages.filter(row=>row.role==="assistant"&&row.id===reply.id&&row.turn_id===reply.turn_id);
  const last=matches[0];
  if(matches.length!==1||!last.turn_completed||last.phase!=="final_answer"||!last.text.trim())return;
  const prefix=snapshot.messages.slice(0,snapshot.messages.indexOf(last)+1);
  const completed=new Set(prefix.filter(row=>row.role==="assistant"&&row.turn_completed&&row.phase==="final_answer").map(row=>row.turn_id));
  const text=prefix.flatMap(row=>{
    if(!row.turn_id||!completed.has(row.turn_id)||!row.text.trim())return [];
    if(row.role==="user"&&row.delivery==="accepted")return ["作者\n"+row.text];
    if(row.role==="assistant"&&row.turn_completed&&row.phase==="final_answer")return ["助手\n"+row.text];
    return [];
  }).join("\n\n").replace(/\r\n?/g,"\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g,"");
  let start=Math.max(0,text.length-9000);
  if(start&&/[\uDC00-\uDFFF]/.test(text[start]))start++;
  const omitted=start||external.truncated?"［已省略较早的内容］\n":"";
  return "请根据以下对话文字接续创作，以当前作品和我本次的要求为准。\n\n"+omitted+text.slice(start);
}
