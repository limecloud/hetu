export type AgentSkillRef={name:string;path:string};
export type AgentSkill=AgentSkillRef&{description?:string};
export type AgentSkillCatalog={revision:number;state:"ready"|"unsupported";skills:AgentSkill[];errors:number};
export type AgentSkillPage=Omit<AgentSkillCatalog,"skills">&{session_id:string;generation:number;skills:AgentSkill[];total:number;next_offset:number|null};

export const skillToken=(skill:AgentSkillRef)=>"$"+skill.name;
export const validSkillName=(name:unknown):name is string=>typeof name==="string"&&name.length>0&&name.length<=200&&/^[\p{L}\p{N}_][\p{L}\p{N}_:.-]*$/u.test(name);
export function validateSkillRefs(value:unknown):AgentSkillRef[]{
 if(!Array.isArray(value)||value.length>32||new TextEncoder().encode(JSON.stringify(value)).length>12000)throw Error("技能引用无效或超过32项／12KB。");
 const names=new Set<string>();
 return value.map(item=>{
  if(!item||typeof item!=="object"||Object.keys(item).some(key=>!["name","path"].includes(key))||!validSkillName(item.name)||typeof item.path!=="string"||!item.path||item.path.length>4096||/[\u0000-\u001f\u007f]/.test(item.path)||names.has(item.name))throw Error("技能引用缺少确切名称和路径，或同一名称对应多个文件。");
  names.add(item.name);return {name:item.name,path:item.path};
 });
}
export function skillInText(text:string,skill:AgentSkillRef){
 const escaped=skill.name.replace(/[.*+?^${}()|[\]\\]/g,"\\$&");
 return new RegExp("(?:^|\\s)\\$"+escaped+"(?=$|[^\\p{L}\\p{N}_:.-])","u").test(text);
}
export const skillsInText=(text:string,refs:readonly AgentSkillRef[])=>refs.filter(skill=>skillInText(text,skill));

const variables=new Set("PATH HOME USER SHELL PWD TMPDIR TEMP TMP LANG TERM XDG_CONFIG_HOME".split(" "));
/** 与Orca保持原生技能前缀，Shell变量与命令替换仍是普通文字。 */
export function skillTrigger(text:string,caret:number):{query:string;start:number;skillsOnly:boolean}|undefined{
 const before=text.slice(0,caret),slash=/(?:^|\s)\/([^\s/]*)$/.exec(before);
 if(slash)return {query:slash[1],start:before.length-slash[1].length-1,skillsOnly:before.length-slash[1].length-1!==0};
 const sigil=/(?:^|\s)\$([^\s]*)$/.exec(before);if(!sigil)return;
 const name=sigil[1];if(name&&(!/^[\p{L}_][\p{L}\p{N}_:.-]*$/u.test(name)||name==="_"||!/[a-z]/.test(name)&&variables.has(name.toUpperCase())))return;
 return {query:name,start:before.length-name.length-1,skillsOnly:true};
}
