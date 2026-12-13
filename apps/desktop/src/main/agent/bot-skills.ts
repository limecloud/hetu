import {constants} from "node:fs";
import {lstat,stat,open,readdir,realpath,mkdir,symlink,readlink,rename,unlink} from "node:fs/promises";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {parseDocument} from "yaml";
import {clipSessionText} from "../../shared/external-message.ts";
import type {AgentBotContext} from "../../agent-session-contract.ts";
import type {WorkRef} from "@hetu/plugin-sdk";
import {validSkillName,type AgentSkill} from "../../shared/agent-skills.ts";
import type {BotSkillInventory,BotSkillSourceView,BotSkillsCatalog,BotSkillsLoaded} from "../../shared/bot-skills.ts";
import type {BotShareDocument} from "../../shared/bot-share.ts";
import {readBotIdentity,readBotRecord,botRecordDigest} from "./bot-tools.ts";
import {externalProviders} from "../../shared/external-ai.ts";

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
 return {name:line(value.name),description:clipSessionText(line(value.description),600)};
}
export async function scanBotSkills(folder:string,followLinks=true,links?:string[]):Promise<AgentSkill[]>{
 const files:AgentSkill[]=[];let visited=0;const seen=new Set<string>();
 async function walk(directory:string,depth:number){
  if(++visited>2048)throw Error("技能目录超过扫描预算。");
  const canonical=await realpath(directory);if((!followLinks&&canonical!==directory)||seen.has(canonical))return;seen.add(canonical);
  const skillFile=path.join(canonical,"SKILL.md");let metadata;
  try{metadata=await lstat(skillFile);}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
  if(metadata?.isFile()&&!metadata.isSymbolicLink()){
   const content=await bytes(skillFile,256*1024,followLinks?undefined:folder),declared=declaredBotSkill(new TextDecoder("utf-8",{fatal:true}).decode(content));if(declared)files.push({...declared,path:skillFile});
   if(files.length>512)throw Error("技能数量超过512项预算。");return;
  }
  if(depth>=4)return;
  const entries=await readdir(canonical,{withFileTypes:true});if(entries.length>2048)throw Error("技能目录项超过扫描预算。");
  for (const entry of entries.sort((a,b)=>a.name.localeCompare(b.name))) {
   if (entry.name.startsWith(".")) continue;
   const candidate = path.join(canonical, entry.name);
   if (entry.isSymbolicLink() && !followLinks) {
    links?.push(candidate);
    continue;
   }
   if (entry.isDirectory() || (entry.isSymbolicLink() && await stat(candidate).then(value => value.isDirectory()).catch(() => false))) {
    await walk(candidate, depth + 1);
   }
  }
 }
 try{const metadata=await (followLinks?stat(folder):lstat(folder));if(!metadata.isDirectory()){if(!followLinks)return [];throw Error("技能来源不是目录。");}await walk(folder,0);}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return [];throw error;}
 return files.sort((a,b)=>a.name.localeCompare(b.name)||a.path.localeCompare(b.path));
}
export async function scanBotSkillProject(root:string){
 for(const folder of [".agents",".claude"]){const skills_dir=path.join(root,folder,"skills"),skills=await scanBotSkills(skills_dir);if(skills.length)return {skills_dir,skills};}
 return {skills:[] as AgentSkill[]};
}

export type ShareProjectSkill = { id: string; name: string; documents: BotShareDocument[] };

/** Lists linked skills without adding their documents until the author selects the exact directory. */
export async function readBotShareProject(project: string, budget: number, selected: ReadonlySet<string>) {
 const root = await realpath(project);
 const before = await lstat(root);
 const documents: BotShareDocument[] = [];
 const outside: ShareProjectSkill[] = [];
 const names = new Set<string>();
 const links: string[] = [];
 let skipped = 0, encountered = 0, total = 0;

 async function readDocuments(skill: AgentSkill) {
  const directory = path.dirname(skill.path), prefix = "skills/" + skill.name + "/";
  const result: BotShareDocument[] = [];
  async function walk(current: string, relative: string) {
   if (await realpath(current) !== current) throw Error("项目技能目录已变化。");
   const entries = await readdir(current, { withFileTypes: true });
   for (const item of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (++encountered > 2048) throw Error("分享技能文件数量超过预算。");
    const file = path.join(current, item.name), name = relative + item.name;
    const ignored = !safePath(prefix + name) || item.name.startsWith(".") || /^agents\//i.test(name) ||
      /^(?:AGENTS|CLAUDE|GEMINI)\.md$/i.test(item.name);
    if (ignored || item.isSymbolicLink()) { skipped++; continue; }
    if (item.isDirectory()) { await walk(file, name + "/"); continue; }
    if (!item.isFile() || !/\.(md|markdown|txt)$/i.test(item.name)) { skipped++; continue; }
    const value = await bytes(file, 256 * 1024, directory);
    total += value.length;
    if (total > budget) throw Error("项目技能文稿超过分享预览预算。");
    try {
     const content = new TextDecoder("utf-8", { fatal: true }).decode(value);
     if (content.includes("\0")) { skipped++; continue; }
     result.push({ path: prefix + name, content });
    } catch { skipped++; }
   }
  }
  await walk(directory, "");
  return result;
 }

 function admit(skill: AgentSkill) {
  const name = skill.name.toLowerCase();
  if (!safePath(skill.name) || names.has(name)) { skipped++; return false; }
  names.add(name);
  return true;
 }

 for (const agentFolder of [".agents", ".claude"]) {
  const folder = path.join(root, agentFolder, "skills");
  const resolved = await realpath(folder).catch(() => null);
  if (!resolved) continue;
  if (resolved !== folder) { links.push(folder); continue; }
  for (const skill of await scanBotSkills(folder, false, links)) {
   if (!skill.path.startsWith(folder + path.sep) || !admit(skill)) continue;
   documents.push(...await readDocuments(skill));
  }
 }

 const visitedLinks = new Set<string>();
 for (const link of links) {
  const resolved = await realpath(link).catch(() => null);
  if (!resolved || visitedLinks.has(resolved)) continue;
  visitedLinks.add(resolved);
  for (const skill of await scanBotSkills(resolved, false)) {
   if (!admit(skill)) continue;
   const directory = path.dirname(skill.path);
   if (directory.startsWith(root + path.sep) || directory === root) {
    documents.push(...await readDocuments(skill));
    continue;
   }
   const identity = await lstat(directory);
   const id = "outside:" + sha(Buffer.from(JSON.stringify([directory, identity.dev, identity.ino, skill.name])));
   const files = selected.has(id) ? await readDocuments(skill) : [];
   if (await realpath(link).catch(() => null) !== resolved) throw Error("原关联技能目录已变化。");
   outside.push({ id, name: skill.name, documents: files });
  }
 }
 const after = await lstat(root);
 if (before.dev !== after.dev || before.ino !== after.ino || before.ctimeMs !== after.ctimeMs ||
     await realpath(project) !== root) throw Error("原项目目录已变化，请重新准备分享预览。");
 return { documents, outside, skipped, total };
}
export type BotSkillConfiguration={inventory:BotSkillInventory;skills:AgentSkill[];directory:string;active:boolean};
function claudeSkillDirectoryName(name: string) {
 const normalized = name.replaceAll(":", "-").replace(/\.+$/, "").normalize("NFC");
 return Buffer.byteLength(normalized) > 240 || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(normalized)
  ? "skill-" + sha(Buffer.from(normalized)).slice(0, 24)
  : normalized;
}
export async function readBotSkillConfiguration(directory:string|undefined,context:AgentBotContext|undefined,work:WorkRef|undefined,allowInactive=false,providerOverride?:"codex"|"claude-code"):Promise<BotSkillConfiguration|undefined>{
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
 const provider = providerOverride ?? current.config?.execution?.provider_id;
 const engine = externalProviders.find(row => row.id === provider);
 const surface = current.config?.execution?.surface;
 const listing = surface === "gui" && engine?.structured?.protocol === "acp" && engine.botSkillListing;
 const loading = provider === "codex" ? "live" : provider === "claude-code"
  ? ["darwin", "linux"].includes(process.platform) ? "before-input" : "launch"
  : provider === "pi" ? "launch"
  : surface === "tui" && engine?.botSkillNative === "opencode-paths" ? "versioned-launch"
  : listing ? engine.botSkillNative ? "launch-or-instruction" : "instruction-list"
  : undefined;
 const skills = [...new Map(sources.flatMap(row => row.skills).map(skill => [skill.path, skill])).values()];
 const byName = new Map<string, AgentSkill[]>();
 for (const skill of skills) {
  const key = provider === "claude-code" ? claudeSkillDirectoryName(skill.name).toLowerCase() : skill.name;
  const group = byName.get(key) ?? [];
  group.push(skill);
  byName.set(key, group);
 }
 const conflicts = [...new Set([...byName.values()].filter(group => group.length > 1).flatMap(group => group.map(skill => skill.name)))].sort();
 if(skills.length>512)throw Error("Bot技能总量超过512项预算。");
 const content=new Map<string,string>();let contentBytes=0;for(const skill of skills){const value=await bytes(skill.path,256*1024);contentBytes+=value.length;if(contentBytes>4*1024*1024)throw Error("Bot技能正文超过扫描预算。");const declared=declaredBotSkill(new TextDecoder("utf-8",{fatal:true}).decode(value));if(!declared||declared.name!==skill.name||declared.description!==skill.description)throw Error("技能扫描期间声明已变化，请重新读取。");content.set(skill.path,sha(value));}
 const inventory_sha256=botRecordDigest(sources.map(row=>({source_id:row.source_id,status:row.status,skills:row.skills.map(skill=>({...skill,sha256:content.get(skill.path)}))})));
 const latest=await readBotRecord(root,"skill-profiles/"+botId+".json",true)??{bot_id:botId,revision:1,sources:[]};if(botRecordDigest(latest)!==botRecordDigest(profile))throw Error("技能扫描期间来源目录已变化，请重新读取。");
 const catalog:BotSkillsCatalog={bot_ref:{bot_id:botId,revision:current.revision,sha256:botRecordDigest(current)},skills_ref:{bot_id:botId,revision:profile.revision,sha256:botRecordDigest(profile)},sources,supported:!!loading,read_only:current.status==="archived"};
 return {inventory:{...catalog,sources,inventory_sha256,conflicts,...(loading?{loading}:{})},skills,directory:root,active:current.status==='active'};
}

/** 沿固定 Bot 范围交付名称和入口，技能正文由原引擎按需读取。 */
export function botSkillListing({inventory}: BotSkillConfiguration) {
 if (inventory.sources.some(source => source.status === "invalid"))
  throw Error("原技能来源读取失败，请核对设置。");
 const conflicts = new Set(inventory.conflicts);
 const listed = new Set<string>();
 const entries = inventory.sources.flatMap(source =>
  source.skills.flatMap(({name,description,path}) => {
   if (conflicts.has(name) || listed.has(path)) return [];
   listed.add(path);
   return [JSON.stringify({source:source.label,name,description,path})];
  }));
 const included = [];
 let bytes = 2;
 for (const entry of entries) {
  bytes += Buffer.byteLength(entry) + 1;
  if (bytes > 16 * 1024 - 64) break;
  included.push(entry);
 }
 if (included.length < entries.length) included.push(JSON.stringify({omitted:entries.length-included.length}));
 return {listing:"["+included.join(",")+"]",inventorySha256:inventory.inventory_sha256};
}

async function ensureSkillDirectory(root: string, parts: string[]) {
 let directory = root;
 for (const part of parts) {
  directory = path.join(directory, part);
  await mkdir(directory, { mode: 0o700 }).catch(error => {
   if (error.code !== "EEXIST") throw error;
  });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) throw Error("Bot聚合技能目录无法核对。");
 }
 return directory;
}

async function linkSkill(target: string, link: string) {
 await symlink(target, link, process.platform === "win32" ? "junction" : "dir").catch(async error => {
  if (error.code !== "EEXIST" || !(await lstat(link)).isSymbolicLink() || await realpath(link) !== target)
   throw Error("Bot技能链接与原来源不符。");
 });
}

/** Claude 原生读取追加目录中的 .claude/skills。每次启动只交付已核对的来源。 */
export async function claudeBotSkillRoot(directory: string, context: AgentBotContext, work?: WorkRef, includeEmpty=false) {
 const configuration = (await readBotSkillConfiguration(directory, context, work, false, "claude-code"))!;
 if (configuration.inventory.sources.some(row => row.status === "invalid"))
  throw Error("Bot技能来源读取失败，请核对原来源。");
 const conflicts = new Set(configuration.inventory.conflicts);
 const skills = configuration.skills.filter(skill => !conflicts.has(skill.name));
 if (!skills.length && !includeEmpty) return;
 const { skills_ref, inventory_sha256 } = configuration.inventory;
 const parts = ["claude-skill-roots", skills_ref.bot_id, inventory_sha256];
 const root = path.join(configuration.directory, ...parts);
 const mount = await ensureSkillDirectory(configuration.directory, [...parts, ".claude", "skills"]);
 for (const skill of skills) await linkSkill(path.dirname(skill.path), path.join(mount, claudeSkillDirectoryName(skill.name)));
 const entries = await readdir(mount);
 if (entries.length !== skills.length || (await readdir(root)).some(name => name !== ".claude") ||
     (await readdir(path.dirname(mount))).some(name => name !== "skills"))
  throw Error("Bot的 Claude 技能目录包含未登记文件。");
 return root;
}

/** 保留 Claude 已打开的追加目录，原子替换技能集合以供原生重读。 */
export async function prepareClaudeBotSkillMount(cwd: string, directory: string, context: AgentBotContext, work?: WorkRef) {
 const root = path.join(cwd, ".hetu-bot-skills");
 const parent = await ensureSkillDirectory(cwd, [".hetu-bot-skills", ".claude"]);
 const mount = path.join(parent, "skills");
 const refresh = async (check = () => {}) => {
  check();
  const generation = await claudeBotSkillRoot(directory, context, work, true);
  const target = path.join(generation!, ".claude", "skills");
  if ((await readdir(root)).some(name => name !== ".claude") ||
      (await readdir(parent)).some(name => name !== "skills"))
   throw Error("Claude 会话技能目录包含未登记文件。");
  const previous = await readlink(mount).catch(error => {
   if (error.code !== "ENOENT") throw error;
  });
  if (previous === target) return false;
  const staged = path.join(parent, ".skills-" + randomUUID());
  await symlink(target, staged, "dir");
  try { check(); await rename(staged, mount); }
  catch (error) { await unlink(staged); throw error; }
  return true;
 };
 await refresh();
 return { root, refresh };
}

/** 在同一宿主按序刷新及写入，不向终端添加任何字符。 */
export function claudeBotTerminalInput(refresh: Awaited<ReturnType<typeof prepareClaudeBotSkillMount>>["refresh"]) {
 let previous = Promise.resolve();
 return (data: string, current: () => void, write: () => void) => {
  const operation = previous.then(async () => {
   current();
   if (/[\r\n]/.test(data)) {
    try { await refresh(current); }
    catch { throw Object.assign(Error("Claude 技能来源未能刷新，原终端输入未提交。"), {notSent:true}); }
   }
   current();
   write();
  });
  previous = operation.catch(() => {});
  return operation;
 };
}

/** 不改来源或共同cwd；每份聚合根只包含此Bot本次无冲突的目录链接。 */
export async function botExtraSkillRoots(configuration:BotSkillConfiguration,inherited:AgentSkill[] = []){
 if(configuration.inventory.sources.some(row=>row.status==="invalid"))throw Error("Bot技能来源读取失败，原加载目录保持。");
 const conflicts=new Set(configuration.inventory.conflicts),skills=configuration.skills;
 for(const skill of skills)if(inherited.some(row=>row.name===skill.name&&row.path!==skill.path))conflicts.add(skill.name);
 const selected=skills.filter(skill=>!conflicts.has(skill.name)&&!inherited.some(row=>row.path===skill.path));
 const identity=botRecordDigest({inventory:configuration.inventory.inventory_sha256,paths:selected.map(skill=>skill.path),conflicts:[...conflicts].sort()}),botId=configuration.inventory.skills_ref.bot_id;
 const root=path.join(configuration.directory,"skill-roots",botId,identity,"skills");
 if(selected.length){
  await ensureSkillDirectory(configuration.directory,["skill-roots",botId,identity,"skills"]);
  for(let index=0;index<selected.length;index++){const skill=selected[index],target=path.dirname(skill.path),link=path.join(root,String(index).padStart(3,"0")+"-"+skill.name.replace(/[^A-Za-z0-9_-]/g,"-").slice(0,80));await linkSkill(target,link);}
 }
 const loaded:BotSkillsLoaded={skills_ref:configuration.inventory.skills_ref,inventory_sha256:configuration.inventory.inventory_sha256,conflicts:[...conflicts].sort().slice(0,64),conflict_count:conflicts.size};
 return {roots:selected.length?[root]:[],loaded,paths:skills.map(skill=>skill.path)};
}
