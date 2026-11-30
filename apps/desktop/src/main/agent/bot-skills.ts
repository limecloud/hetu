import {constants} from "node:fs";
import {lstat,stat,open,readdir,realpath,mkdir,symlink} from "node:fs/promises";
import path from "node:path";
import {createHash} from "node:crypto";
import {parseDocument} from "yaml";
import type {AgentBotContext} from "../../agent-session-contract.ts";
import type {WorkRef} from "@hetu/plugin-sdk";
import {validSkillName,type AgentSkill} from "../../shared/agent-skills.ts";
import type {BotSkillInventory,BotSkillSourceView,BotSkillsCatalog,BotSkillsLoaded} from "../../shared/bot-skills.ts";
import {readBotIdentity,readBotRecord,botRecordDigest} from "./bot-tools.ts";

const sha=(bytes:Uint8Array)=>createHash("sha256").update(bytes).digest("hex");
const safePath=(name:string)=>name.length<=240&&!name.includes("\\")&&name.split("/").every(p=>!!p&&p!=="."&&p!==".."&&/^[A-Za-z0-9_.-]+$/.test(p));
const safeId=(value:unknown):value is string=>typeof value==="string"&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(value);
async function bytes(file:string,max:number,strictRoot?:string){
 if(strictRoot){let current=strictRoot;for(const part of path.relative(strictRoot,path.dirname(file)).split(path.sep).filter(Boolean)){current=path.join(current,part);const metadata=await lstat(current);if(!metadata.isDirectory()||metadata.isSymbolicLink())throw Error("技能包目录无法核对。");}}

 const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW);
 try{const metadata=await handle.stat();if(!metadata.isFile()||metadata.nlink!==1||metadata.size>max)throw Error("技能文件无效或超过读取预算。");const value=await handle.readFile();if(value.length>max)throw Error("技能文件超过读取预算。");return value;}finally{await handle.close();}
}
/** 名称与说明来自实际声明，不从文件夹名称推断。 */
export function declaredBotSkill(text:string):{name:string;description:string}|undefined{
 const match=/^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);if(!match)return;
 const parsed=parseDocument(match[1],{uniqueKeys:true});if(parsed.errors.length)return;
 let value:any;try{value=parsed.toJS({maxAliasCount:0});}catch{return;}
 const line=(value:string)=>value.replace(/\s+/g," ").trim();
 if(!value||typeof value!=="object"||!validSkillName(value.name)||typeof value.description!=="string"||!line(value.description))return;
 return {name:line(value.name),description:line(value.description).slice(0,600)};
}
export async function scanBotSkills(folder:string):Promise<AgentSkill[]>{
 const files:AgentSkill[]=[];let visited=0;const seen=new Set<string>();
 async function walk(directory:string,depth:number){
  if(++visited>2048)throw Error("技能目录超过扫描预算。");
  const canonical=await realpath(directory);if(seen.has(canonical))return;seen.add(canonical);
  const skillFile=path.join(canonical,"SKILL.md");let metadata;
  try{metadata=await lstat(skillFile);}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
  if(metadata?.isFile()&&!metadata.isSymbolicLink()){
   const content=await bytes(skillFile,256*1024),declared=declaredBotSkill(new TextDecoder("utf-8",{fatal:true}).decode(content));if(declared)files.push({...declared,path:skillFile});
   if(files.length>512)throw Error("技能数量超过512项预算。");return;
  }
  if(depth>=4)return;
  const entries=await readdir(canonical,{withFileTypes:true});if(entries.length>2048)throw Error("技能目录项超过扫描预算。");
  for(const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))){if(entry.name.startsWith("."))continue;if(entry.isDirectory()||entry.isSymbolicLink()){const candidate=path.join(canonical,entry.name);if(entry.isSymbolicLink()&&!(await stat(candidate).then(m=>m.isDirectory()).catch(()=>false)))continue;await walk(candidate,depth+1);}}
 }
 try{const metadata=await stat(folder);if(!metadata.isDirectory())throw Error("技能来源不是目录。");await walk(folder,0);}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return [];throw error;}
 return files.sort((a,b)=>a.name.localeCompare(b.name)||a.path.localeCompare(b.path));
}
export async function scanBotSkillProject(root:string){
 for(const folder of [".agents",".claude"]){const skills_dir=path.join(root,folder,"skills"),skills=await scanBotSkills(skills_dir);if(skills.length)return {skills_dir,skills};}
 return {skills:[] as AgentSkill[]};
}
export type BotSkillConfiguration={inventory:BotSkillInventory;skills:AgentSkill[];directory:string;active:boolean};
export async function readBotSkillConfiguration(directory:string|undefined,context:AgentBotContext|undefined,work:WorkRef|undefined,allowInactive=false):Promise<BotSkillConfiguration|undefined>{
 if(!context)return;
 const {root,current}=await readBotIdentity(directory,context,work,allowInactive),botId=context.bot_ref.bot_id as string,profile=await readBotRecord(root,"skill-profiles/"+botId+".json",true)??{bot_id:botId,revision:1,sources:[]};
 if(profile.bot_id!==botId||!Number.isSafeInteger(profile.revision)||profile.revision<1||!Array.isArray(profile.sources)||profile.sources.length>32)throw Error("Bot技能目录无法核对。");
 const seen=new Set<string>(),sources:BotSkillSourceView[]=[];
 for(const row of profile.sources){
  if(!safeId(row.source_id)||seen.has(row.source_id)||typeof row.label!=="string"||row.label.length>200||!["own","project"].includes(row.kind))throw Error("Bot技能来源身份无效。");seen.add(row.source_id);
  let skills:AgentSkill[]=[],skills_dir:string|undefined,status:BotSkillSourceView["status"]="empty",error:string|undefined;
  try{
   if(row.kind==="project"){
    if(typeof row.root!=="string"||!path.isAbsolute(row.root))throw Error("技能项目位置无效。");
    try{const metadata=await lstat(row.root);if(!metadata.isDirectory())throw Error("技能项目位置不是目录。");}catch(caught){if((caught as NodeJS.ErrnoException).code==="ENOENT"){sources.push({...row,status:"missing",skills:[]});continue;}throw caught;}
    ({skills,skills_dir}=await scanBotSkillProject(row.root));
   }else{
    if(typeof row.package_id!=="string"||!/^skillpackage_[a-f0-9-]{36}$/.test(row.package_id))throw Error("技能包身份无效。");
    const relative="skill-packages/"+botId+"/"+row.package_id,manifest=await readBotRecord(root,relative+"/manifest.json"),entries=Object.entries(manifest.files??{});
    if(entries.length!==row.file_count||entries.length>64||!entries.length||manifest.package_sha256!==row.package_sha256||botRecordDigest(manifest.files)!==row.package_sha256)throw Error("技能包文件清单无法核对。");
    let total=0;for(const [name,expected] of entries){if(!safePath(name))throw Error("技能包路径无效。");const content=await bytes(path.join(root,relative,name),512*1024,root);total+=content.length;if(total>2*1024*1024||sha(content)!==expected)throw Error("技能包文件摘要不匹配。");}
    skills_dir=path.join(root,relative,"skills");skills=await scanBotSkills(skills_dir);if(!skills.length)throw Error("技能包没有可识别的方法声明，请检查SKILL.md。");
   }
   status=skills.length?"ready":"empty";
  }catch(caught){status="invalid";error=(caught as Error).message;}
  sources.push({...row,status,skills,...(skills_dir?{skills_dir}:{}),...(error?{error}:{})});
 }
 const skills=[...new Map(sources.flatMap(row=>row.skills).map(skill=>[skill.path,skill])).values()],byName=new Map<string,Set<string>>();
 for(const skill of skills){const paths=byName.get(skill.name)??new Set();paths.add(skill.path);byName.set(skill.name,paths);}
 const conflicts=[...byName].filter(([,paths])=>paths.size>1).map(([name])=>name).sort();
 if(skills.length>512)throw Error("Bot技能总量超过512项预算。");
 const content=new Map<string,string>();let contentBytes=0;for(const skill of skills){const value=await bytes(skill.path,256*1024);contentBytes+=value.length;if(contentBytes>4*1024*1024)throw Error("Bot技能正文超过扫描预算。");const declared=declaredBotSkill(new TextDecoder("utf-8",{fatal:true}).decode(value));if(!declared||declared.name!==skill.name||declared.description!==skill.description)throw Error("技能扫描期间声明已变化，请重新读取。");content.set(skill.path,sha(value));}
 const inventory_sha256=botRecordDigest(sources.map(row=>({source_id:row.source_id,status:row.status,skills:row.skills.map(skill=>({...skill,sha256:content.get(skill.path)}))})));
 const latest=await readBotRecord(root,"skill-profiles/"+botId+".json",true)??{bot_id:botId,revision:1,sources:[]};if(botRecordDigest(latest)!==botRecordDigest(profile))throw Error("技能扫描期间来源目录已变化，请重新读取。");
 const catalog:BotSkillsCatalog={bot_ref:{bot_id:botId,revision:current.revision,sha256:botRecordDigest(current)},skills_ref:{bot_id:botId,revision:profile.revision,sha256:botRecordDigest(profile)},sources,supported:current.config?.execution?.provider_id==="codex",read_only:current.status==="archived"};
 return {inventory:{...catalog,sources,inventory_sha256,conflicts},skills,directory:root,active:current.status==='active'};
}
/** 不改来源或共同cwd；每份聚合根只包含此Bot本次无冲突的目录链接。 */
export async function codexBotSkillRoots(configuration:BotSkillConfiguration,inherited:AgentSkill[]){
 if(configuration.inventory.sources.some(row=>row.status==="invalid"))throw Error("Bot技能来源读取失败，原加载目录保持。");
 const conflicts=new Set(configuration.inventory.conflicts),skills=configuration.skills;
 for(const skill of skills)if(inherited.some(row=>row.name===skill.name&&row.path!==skill.path))conflicts.add(skill.name);
 const selected=skills.filter(skill=>!conflicts.has(skill.name)&&!inherited.some(row=>row.path===skill.path));
 const identity=botRecordDigest({inventory:configuration.inventory.inventory_sha256,paths:selected.map(skill=>skill.path),conflicts:[...conflicts].sort()}),botId=configuration.inventory.skills_ref.bot_id;
 const root=path.join(configuration.directory,"skill-roots",botId,identity,"skills");
 if(selected.length){
  let directory=configuration.directory;for(const part of ["skill-roots",botId,identity,"skills"]){directory=path.join(directory,part);await mkdir(directory,{mode:0o700}).catch(error=>{if(error.code!=="EEXIST")throw error;});const info=await lstat(directory);if(!info.isDirectory()||info.isSymbolicLink())throw Error("Bot聚合技能目录无法核对。");}
  for(let index=0;index<selected.length;index++){const skill=selected[index],target=path.dirname(skill.path),link=path.join(root,String(index).padStart(3,"0")+"-"+skill.name.replace(/[^A-Za-z0-9_-]/g,"-").slice(0,80));await symlink(target,link,process.platform==="win32"?"junction":"dir").catch(async error=>{if(error.code!=="EEXIST"||!(await lstat(link)).isSymbolicLink()||await realpath(link)!==target)throw Error("Bot技能链接与原来源不符。");});}
 }
 const loaded:BotSkillsLoaded={skills_ref:configuration.inventory.skills_ref,inventory_sha256:configuration.inventory.inventory_sha256,conflicts:[...conflicts].sort().slice(0,64),conflict_count:conflicts.size};
 return {roots:selected.length?[root]:[],loaded,paths:skills.map(skill=>skill.path)};
}
