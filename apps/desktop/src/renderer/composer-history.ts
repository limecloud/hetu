import type {SessionMessage} from "../agent-session-contract.ts";
import type {AgentSkillRef} from "../shared/agent-skills.ts";

export type SentPrompt={id:string;text:string;skillRefs?:AgentSkillRef[]};
export type RecallPosition={id:string;text:string};

/** 从当前会话投影已发送文字，不维护另一份输入历史。 */
export function sentPrompts(messages:readonly SessionMessage[]):SentPrompt[]{
 const result:SentPrompt[]=[];
 for(const [index,message] of messages.entries()){
  if(message.role!=="user"||message.delivery&&!["accepted","written"].includes(message.delivery))continue;
  const text=message.text.trim();if(!text)continue;
  if(result.at(-1)?.text===text)result.pop();
  result.push({id:message.id??message.item_id??JSON.stringify([message.turn_id,message.at,index]),text,...(message.skill_refs?.length?{skillRefs:message.skill_refs}:{})});
 }
 return result;
}

export function recallPrompt(prompts:readonly SentPrompt[],position:RecallPosition|undefined,draft:string,direction:"back"|"forward"):{position?:RecallPosition;text:string;skillRefs?:AgentSkillRef[]}|undefined{
 let index=-1;
 if(position?.text===draft){index=prompts.findIndex(prompt=>prompt.id===position.id);if(index<0)index=prompts.findLastIndex(prompt=>prompt.text===draft);}
 if(index<0&&(direction==="forward"||draft!==""))return;
 const next=prompts[direction==="back"?index<0?prompts.length-1:index-1:index+1];
 if(next)return {position:{id:next.id,text:next.text},text:next.text,...(next.skillRefs?{skillRefs:next.skillRefs}:{})};
 if(direction==="forward")return {text:""};
}
