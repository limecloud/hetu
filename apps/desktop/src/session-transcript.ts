import type {AgentTool,SessionMessage,SessionSnapshot} from "./agent-session-contract.ts";
import {clipSessionText} from "./shared/external-message.ts";
import { crewMessageAttempt, isCrewMessageAttempt, withCrewDelivery, type CrewMessage } from "./shared/crew.ts";

const finishedSteps=new Set(["done","completed","skipped","failed"]);
function planStep(value:unknown){
 const steps=typeof value==="string"?JSON.parse(value):value;
 if(!Array.isArray(steps))return;
 let first="";
 for(const step of steps){
  if(typeof step?.title!=="string"||!step.title.trim()||finishedSteps.has(step.status))continue;
  if(step.status==="in_progress")return step.title;
  first||=step.title;
 }
 return first;
}

const reads=new Set(["read_file","view_file"]);
const writes=new Set(["write_file","write_to_file","edit_file","replace_file_content","multi_replace_file_content"]);
export function fileToolInput(tool:AgentTool){
 const name=tool.name??tool.title;
 if((!reads.has(name)&&!writes.has(name))||!tool.input||tool.input.length>32000)return;
 try{
  const input=JSON.parse(tool.input);
  const path=input.file_path??input.path??input.Path??input.AbsolutePath??input.TargetFile;
  if(typeof path==="string"&&path.trim())return {path,input,read:reads.has(name)};
 }catch{return;}
}

export function toolRowTitle(tool:AgentTool){
 const file=fileToolInput(tool);
 if(file)return (file.read?"读取 ":"修改 ")+file.path;
 const name=tool.name??tool.title;
 if(!["manage_task","schedule","update_steps"].includes(name)||!tool.input||tool.input.length>32000)return tool.title;
 try{
  const input=JSON.parse(tool.input);
  const running=tool.state==="running",done=tool.state==="completed";
  let label:string,target:unknown;
  if(name==="manage_task"){
   label="任务";
   target=(typeof input?.TaskId==="string"&&input.TaskId.trim().split(/[/\\]/).filter(Boolean).at(-1))||input?.Action;
  }else if(name==="schedule"){
   label=running?"正在预约":done?"已预约":"预约";target=input?.Prompt;
  }else{
   label=running?"正在更新计划":done?"已更新计划":"更新计划";target=planStep(input?.steps);
  }
  if(typeof target!=="string")return tool.title;
  const text=target.trim().replace(/\s+/g," ");
  return text?label+" "+(text.length>100?clipSessionText(text,99)+"…":text):label;
 }catch{return tool.title;}
}

export type TranscriptEntry={key:string;sequence:number;turn?:string}&({kind:"message";message:SessionMessage}|{kind:"tool";tool:AgentTool});
/** 原生项身份与本机顺序只组织会话投影，不据此推导业务保存。 */
export function sessionTranscript(snapshot:Pick<SessionSnapshot,"messages"|"tools"> & Partial<Pick<SessionSnapshot,"client">>):TranscriptEntry[]{
 const messages:TranscriptEntry[]=snapshot.messages.map((message,index)=>{
  // Codex 本机请求先于轮次回执出现，受理时保持阅读锚点。
  const identity=snapshot.client==="codex"&&message.role==="user"&&message.id
   ? ["request",message.id]
   : [message.role,message.turn_id,message.item_id??message.id??[message.at,index]];
  return {kind:"message",message,key:"message:"+JSON.stringify(identity),sequence:message.sequence??index+1,turn:message.turn_id};
 });
 const tools:TranscriptEntry[]=(snapshot.tools??[]).map((tool,index)=>({kind:"tool",tool,key:"tool:"+JSON.stringify([tool.turn_id,tool.id]),sequence:tool.sequence??messages.length+index+1,turn:tool.turn_id}));
 return [...messages,...tools].sort((a,b)=>a.sequence-b.sequence);
}
export type TranscriptRow=Extract<TranscriptEntry,{kind:"message"}>|{kind:"tool_run";key:string;sequence:number;turn?:string;tools:AgentTool[]};
/** 仅合并同轮次的连续过程；正文与不同轮次保留原阅读顺序。 */
export function transcriptToolRuns(entries:TranscriptEntry[]):TranscriptRow[]{
 const rows:TranscriptRow[]=[];
 for(const entry of entries){
  if(entry.kind==="message"){rows.push(entry);continue;}
  const previous=rows.at(-1);
  if(entry.turn&&previous?.kind==="tool_run"&&previous.turn===entry.turn)previous.tools.push(entry.tool);
  else rows.push({kind:"tool_run",key:"run:"+entry.key,sequence:entry.sequence,turn:entry.turn,tools:[entry.tool]});
 }
 return rows;
}
type CrewTranscriptRow = { kind: "crew"; key: string; crew: CrewMessage };

export function withCrewMessages(rows: TranscriptRow[], messages: CrewMessage[]): (TranscriptRow | CrewTranscriptRow)[] {
  if (!messages.length) return rows;
  const attempts = new Map(rows.flatMap(row => row.kind === "message" && isCrewMessageAttempt(row.message.id)
    ? [[row.message.id, row.message.delivery] as const] : []));
  const crewRows = messages.map(crew => withCrewDelivery(crew, attempts.get(crewMessageAttempt(crew.id))));
  const folded = new Set(crewRows.map(crew => crewMessageAttempt(crew.id)));
  const timeline: (TranscriptRow | CrewTranscriptRow)[] = [];
  let index = 0;
  for (const row of rows) {
    const at = row.kind === "message" ? row.message.at : row.tools[0]?.started_at ?? row.tools[0]?.completed_at;
    while (at && index < crewRows.length && crewRows[index].at <= at) {
      const crew = crewRows[index++];
      timeline.push({ kind: "crew", key: crew.id, crew });
    }
    if (row.kind !== "message" || !row.message.id || !folded.has(row.message.id)) timeline.push(row);
  }
  for (const crew of crewRows.slice(index)) timeline.push({ kind: "crew", key: crew.id, crew });
  return timeline;
}
export function toolDuration(tool:AgentTool){
 const duration=tool.duration_ms??(tool.started_at&&tool.completed_at?Date.parse(tool.completed_at)-Date.parse(tool.started_at):undefined);
 if(duration===undefined||!Number.isFinite(duration)||duration<0)return;
 return duration<1000?`${Math.round(duration)} ms`:`${(duration/1000).toFixed(1)} s`;
}
export function shouldSendKey(event:{key:string;shiftKey:boolean;metaKey:boolean;ctrlKey:boolean;altKey:boolean;repeat:boolean;isComposing:boolean},enterSends:boolean){
 return event.key==="Enter"&&!event.isComposing&&!event.repeat&&!event.shiftKey&&!event.altKey&&(event.metaKey||event.ctrlKey||enterSends);
}
