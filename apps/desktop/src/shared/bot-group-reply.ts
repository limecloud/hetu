import type {SessionMessage} from "../agent-session-contract.ts";

type Origin={session_id:string;thread_id?:string;turn_id?:string};
type Conversation={messages:(Pick<SessionMessage,"role"|"text"|"turn_id"|"phase"|"turn_completed">&{id?:string})[];text_truncated?:boolean;last_text_sha256?:string;last_text_offset?:number};
type View=Origin&{conversation?:Conversation;generation?:number;total_units?:number};

function finalMessage(target:Origin,live:View){
  if(!target.thread_id||!target.turn_id||live.session_id!==target.session_id||live.thread_id!==target.thread_id)return;
  const answer=live.conversation?.messages.findLast(row=>row.role==="assistant"&&row.turn_id===target.turn_id&&row.phase==="final_answer");
  if(answer?.turn_completed)return answer;
}

export function groupReply(target:Origin,live:View){
  if(live.conversation?.text_truncated)return;
  const text=finalMessage(target,live)?.text;
  if(text?.trim())return text;
}

export async function readGroupReply(target:Origin,request:(input:Record<string,unknown>)=>Promise<any>){
  if(!target.thread_id||!target.turn_id)return;
  const read={method:"session_read",session_id:target.session_id,thread_id:target.thread_id,turn_id:target.turn_id,format:"conversation"};
  const live:View=await request(read);
  if(!live.conversation?.text_truncated)return groupReply(target,live);
  const row=finalMessage(target,live),sha=live.conversation.last_text_sha256,end=live.total_units;
  if(!row?.id||!sha||live.conversation.messages.length!==1||live.generation===undefined||end===undefined||!Number.isSafeInteger(end))return;
  let offset=live.conversation.last_text_offset;
  if(offset===undefined||!Number.isSafeInteger(offset)||offset<0||offset>=end)return;
  const parts:string[]=[];
  while(offset<end){
    const limit=Math.min(4000,end-offset);
    const page=await request({...read,format:"text",generation:live.generation,offset,limit});
    if(page.session_id!==target.session_id||page.thread_id!==target.thread_id||page.generation!==live.generation||page.offset!==offset||page.total_units!==end||typeof page.output!=="string"||!page.output.length||page.output.length>limit)return;
    parts.push(page.output);
    offset+=page.output.length;
    if(page.next_offset!==(offset===end?null:offset))return;
  }
  const text=parts.join("");
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(text));
  if(Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,"0")).join("")!==sha||!text.trim())return;
  const latest:View=await request({...read,generation:live.generation});
  if(latest.generation===live.generation&&finalMessage(target,latest)?.id===row.id&&latest.conversation?.last_text_sha256===sha)return text;
}
