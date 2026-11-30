import type {JSONContent} from "@tiptap/core";
import type {Node as DocumentNode} from "@tiptap/pm/model";
import type {AgentSkillRef} from "../shared/agent-skills.ts";

export const SKILL_NODE="agentPromptSkill";
export const promptLeafText=(node:DocumentNode):string=>node.type.name===SKILL_NODE?String(node.attrs.token):node.type.name==="hardBreak"?"\n":node.text??"";
export const promptText=(doc:DocumentNode,from=0,to=doc.content.size)=>doc.textBetween(from,to,"\n",promptLeafText);

export function skillLabel(token:string):string{
 const words=(name:string)=>name.split(/[-_]/).filter(Boolean).map(word=>word[0].toUpperCase()+word.slice(1)).join(" ");
 const name=token.replace(/^[$/](skill:)?/,""),split=name.indexOf(":");
 return split>0?`${words(name.slice(split+1))} (${words(name.slice(0,split))})`:words(name);
}

/** 只有已有的确切私有引用可恢复为标签；普通粘贴与手输token保持文字。 */
export function promptContent(text:string,skills:readonly AgentSkillRef[]=[]):JSONContent{
 const paths=new Map(skills.map(skill=>[skill.name,skill.path]));
 return {type:"doc",content:text.split("\n").map(line=>{
  const content:JSONContent[]=[];let offset=0;
  for(const match of line.matchAll(/(?<!\S)\$([\p{L}\p{N}_][\p{L}\p{N}_:.-]*)/gu)){
   const path=paths.get(match[1]);if(!path)continue;
   if(match.index!>offset)content.push({type:"text",text:line.slice(offset,match.index)});
   content.push({type:SKILL_NODE,attrs:{token:match[0],path}});offset=match.index!+match[0].length;
  }
  if(offset<line.length)content.push({type:"text",text:line.slice(offset)});
  return {type:"paragraph",...(content.length?{content}:{})};
 })};
}

export function promptSkillRefs(doc:DocumentNode):AgentSkillRef[]{
 const refs=new Map<string,AgentSkillRef>();
 doc.descendants(node=>{if(node.type.name===SKILL_NODE){const name=String(node.attrs.token).slice(1),path=String(node.attrs.path);if(name&&path)refs.set(name,{name,path});}});
 return [...refs.values()];
}

export function promptTextOffset(doc:DocumentNode,position:number):number{
 const at=doc.resolve(position),to=at.parent===doc&&at.nodeAfter?.isTextblock?position+1:position;
 return promptText(doc,0,to).length;
}

/** token使用UTF-16偏移，原子节点只允许落在两侧；换行计一个文字位置。 */
export function promptTextPosition(doc:DocumentNode,offset:number,side:"before"|"after"="before"):number{
 let remaining=Math.max(0,offset),blockStart=0,end=1;
 for(let index=0;index<doc.childCount;index++){
  const block=doc.child(index);if(index>0){if(!remaining)return end;remaining--;}
  let start=blockStart+1;
  for(let child=0;child<block.childCount;child++){
   if(!remaining)return start;
   const node=block.child(child),length=(node.text??promptLeafText(node)).length;
   if(remaining<length)return node.isText?start+remaining:side==="before"?start:start+node.nodeSize;
   remaining-=length;start+=node.nodeSize;
  }
  end=start;blockStart+=block.nodeSize;
 }
 return end;
}
