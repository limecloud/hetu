import path from "node:path";
import {isDeepStrictEqual} from "node:util";
import type {AgentSkill,AgentSkillCatalog,AgentSkillRef} from "../../shared/agent-skills.ts";
import {validSkillName} from "../../shared/agent-skills.ts";
import {clipSessionText} from "../../shared/external-message.ts";

/** 只读取此连接已加载的目录，不代替引擎扫描或读取技能文件。 */
export class CodexSkills{
 #catalog?:AgentSkillCatalog;
 #reading?:Promise<AgentSkillCatalog>;
 private readonly options:{cwd:string;request(method:string,params:unknown):Promise<any>;isCurrent():boolean};
 constructor(options:{cwd:string;request(method:string,params:unknown):Promise<any>;isCurrent():boolean}){this.options=options;}
 async refresh():Promise<AgentSkillCatalog>{
  if(this.#reading)return this.#reading;
  const reading=this.#refresh();this.#reading=reading;
  try{return await reading;}finally{if(this.#reading===reading)this.#reading=undefined;}
 }
 async #refresh():Promise<AgentSkillCatalog>{
  let state:AgentSkillCatalog["state"]="ready",skills:AgentSkill[]=[],errors=0;
  try{
   const answer=await this.options.request("skills/list",{cwds:[this.options.cwd],forceReload:true});
   const row=Array.isArray(answer?.data)?answer.data.find((item:any)=>item.cwd===this.options.cwd):undefined;
   if(!row||!Array.isArray(row.skills)||row.skills.length>4096)throw Error("技能目录未返回当前会话的完整结果。");
   errors=Array.isArray(row.errors)?row.errors.length:0;
   for(const item of row.skills){
    if(item?.enabled===false)continue;
    if(!validSkillName(item?.name)||typeof item.path!=="string"||!path.isAbsolute(item.path)||item.path.length>4096||/[\u0000-\u001f\u007f]/.test(item.path))throw Error("技能目录包含无效名称或路径，未使用该目录。");
    const description=item.interface?.shortDescription??item.shortDescription??item.description;
    if(!skills.some(skill=>skill.path===item.path&&skill.name===item.name))skills.push({name:item.name,path:item.path,...(typeof description==="string"?{description:clipSessionText(description,600)}:{})});
   }
  }catch(error){
   const message=(error as Error).message;
   if(/(?:method not found|unknown variant [`'"]?skills\/list|unsupported.*skills\/list)/i.test(message)||(error as {code?:number}).code===-32601)state="unsupported";
   else throw Error("无法读取当前引擎的技能目录，请重试。原草稿与选择已保留。");
  }
  if(!this.options.isCurrent())throw Error("技能目录所属连接已变化，未使用迟到结果。");
  const previous=this.#catalog;
  if(previous&&previous.state===state&&previous.errors===errors&&isDeepStrictEqual(previous.skills,skills))return structuredClone(previous);
  this.#catalog={state,skills,errors,revision:(previous?.revision??0)+1};return structuredClone(this.#catalog);
 }
 page(offset=0,limit=32,revision?:number){
  const catalog=this.#catalog;
  if(!catalog||revision!==undefined&&revision!==catalog.revision)throw Error("技能目录已变化，请从首项重新读取。");
  if(!Number.isSafeInteger(offset)||offset<0||offset>catalog.skills.length||!Number.isSafeInteger(limit)||limit<1||limit>16000)throw Error("技能目录分页范围无效。");
  const skills:AgentSkill[]=[];let end=offset;
  for(const item of catalog.skills.slice(offset,offset+Math.min(limit,64))){if(skills.length&&Buffer.byteLength(JSON.stringify([...skills,item]))>12000)break;skills.push(item);end++;}
  return {...structuredClone(catalog),skills,total:catalog.skills.length,next_offset:end<catalog.skills.length?end:null};
 }
 async verify(refs:readonly AgentSkillRef[]){
  if(!refs.length)return;
  const catalog=await this.refresh();
  if(catalog.state!=="ready"||refs.some(ref=>!catalog.skills.some(skill=>skill.path===ref.path&&skill.name===ref.name)))throw Error("所选技能已不在当前引擎目录中。原草稿已保留，请重新选择后发送。");
 }
}
