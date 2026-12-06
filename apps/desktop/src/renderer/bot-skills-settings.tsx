import React,{useEffect,useLayoutEffect,useRef,useState} from "react";
import {Icon,IconButton} from "@hetu/workbench-ui";
import {desktop} from "./bridge.ts";
import {engineTitle} from "./agent-launch-picker.tsx";
import type {BotSkillInventory,BotSkillProject,BotSkillSourceView} from "../shared/bot-skills.ts";
import type {BotResourceCatalog} from "../shared/bot-resources.ts";

const initialSkillCount=5;

function BotSourceSkills({skills,conflicts,loadedConflicts}:{
 skills:BotSkillSourceView["skills"];conflicts?:string[];loadedConflicts?:string[];
}){
 const [expanded,setExpanded]=useState(false);
 const firstRevealed=useRef<HTMLLIElement>(null);
 useLayoutEffect(()=>{if(expanded)firstRevealed.current?.focus({preventScroll:true});},[expanded]);
 const shown=expanded?skills:skills.slice(0,initialSkillCount);
 return <>
  <ul>{shown.map((skill,index)=><li key={skill.path} tabIndex={index===initialSkillCount?-1:undefined}
   ref={index===initialSkillCount?firstRevealed:undefined}><Icon name="book" size={14}/><span><strong>{skill.name}</strong>
   {skill.description&&<p>{skill.description}</p>}
   {(conflicts?.includes(skill.name)||loadedConflicts?.includes(skill.name))&&<small className="bot-skill-conflict">名称冲突，未加载</small>}
  </span></li>)}</ul>
  {shown.length<skills.length&&<button type="button" className="bot-skill-show-more" onClick={()=>setExpanded(true)}>显示其余 {skills.length-shown.length} 项</button>}
 </>;
}

/** 自身、项目及继承来源分组；项目选择就地保存同一Core目录。 */
export function BotSkillsSettings({botId,revision,loaded,readingLoaded,onMore,onChanged,onCount}:{
 botId:string;revision:string;loaded?:BotResourceCatalog;readingLoaded:boolean;onMore():void;onChanged():void;onCount(total:number):void;
}){
 const [catalog,setCatalog]=useState<BotSkillInventory>(),[reading,setReading]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(""),[pending,setPending]=useState<{operation_key:string;bot_id:string}|null>(null);
 const [selection,setSelection]=useState<{id:string;checked:boolean}>();
 const [picker,setPicker]=useState(false),[query,setQuery]=useState(""),[projects,setProjects]=useState<BotSkillProject[]>([]),[projectRead,setProjectRead]=useState(false),[next,setNext]=useState<number|null>(null);
 const live=useRef(true),ticket=useRef(0),projectTicket=useRef(0),writing=useRef(false),restoreProject=useRef<string>(),trigger=useRef<HTMLButtonElement>(null),pickerRoot=useRef<HTMLDivElement>(null),popup=useRef<HTMLDivElement>(null),count=useRef(onCount);count.current=onCount;
 const load=async()=>{const epoch=++ticket.current;setReading(true);try{const [value,pending]=await Promise.all([desktop.settings("bots",{method:"skills_view",bot_id:botId}),desktop.settings("bots",{method:"skills_pending"})]);if(!live.current||ticket.current!==epoch)return;if(value.bot_ref.bot_id!==botId||(value.bot_ref.sha256??String(value.bot_ref.revision))!==revision)throw Error("Bot配置已变化，请重新读取。");setCatalog(value);setPending(pending);setError("");}catch(error){if(live.current&&ticket.current===epoch)setError((error as Error).message);}finally{if(live.current&&ticket.current===epoch)setReading(false);}};
 useEffect(()=>{live.current=true;void load();return()=>{live.current=false;ticket.current++;projectTicket.current++;};},[botId,revision]);
 useEffect(()=>{
  if (!catalog) return;
  if (loaded?.skill_identity==="reported" && loaded.total!==undefined) {count.current(loaded.total);return;}
  count.current(new Set([...catalog.sources.flatMap(row=>row.skills.map(skill=>skill.path)),
   ...(loaded?.skills?.flatMap(skill=>skill.path?[skill.path]:[])??[])]).size);
 },[catalog,loaded]);
 const readProjects=async(more=false)=>{const epoch=++projectTicket.current;setProjectRead(true);if(!more)setProjects([]);try{const value=await desktop.settings("bots",{method:"skills_projects",query,offset:more?next??0:0,limit:32});if(!live.current||projectTicket.current!==epoch)return;setProjects(previous=>more?[...previous,...value.projects]:value.projects);setNext(value.next_offset);}catch(error){if(live.current&&projectTicket.current===epoch)setError((error as Error).message);}finally{if(live.current&&projectTicket.current===epoch)setProjectRead(false);}};
 useEffect(()=>{if(picker)void readProjects();else projectTicket.current++;},[picker,query]);
 useLayoutEffect(()=>{if(!picker||!popup.current)return;const element=popup.current;element.setAttribute("popover","manual");if(!element.matches(":popover-open"))element.showPopover();const place=()=>{const anchor=trigger.current?.getBoundingClientRect();if(!anchor)return;const width=Math.min(360,innerWidth-16),height=element.getBoundingClientRect().height;element.style.width=width+"px";element.style.left=Math.max(8,Math.min(anchor.left,innerWidth-width-8))+"px";element.style.top=Math.max(8,Math.min(anchor.top-height-6,innerHeight-height-8))+"px";};place();window.addEventListener("resize",place);document.addEventListener("scroll",place,true);return()=>{window.removeEventListener("resize",place);document.removeEventListener("scroll",place,true);};},[picker,projects,projectRead]);
 useLayoutEffect(()=>{if(picker)popup.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();},[picker]);
 useLayoutEffect(()=>{if(busy||reading||!picker||!restoreProject.current)return;const field=Array.from(popup.current?.querySelectorAll<HTMLInputElement>("input[data-project-id]")??[]).find(field=>field.dataset.projectId===restoreProject.current);if(field&&!field.disabled){field.focus();restoreProject.current=undefined;}},[busy,reading,picker]);
 useEffect(()=>{if(!picker)return;const close=(event:PointerEvent)=>{if(!pickerRoot.current?.contains(event.target as Node)){setPicker(false);setQuery("");}};document.addEventListener("pointerdown",close);return()=>document.removeEventListener("pointerdown",close);},[picker]);
 const acknowledge=async(value:any,key:string)=>{if(value?.state==="rejected"){setPending(null);throw Error(value.error?.message??"原技能来源操作已拒绝。");}if(value?.state!=="succeeded")throw Error("原技能来源操作仍待核对。");await desktop.settings("bots",{method:"skills_acknowledge",operation_key:key});if(live.current){setPending(null);await load();setSelection(undefined);onChanged();}};
 const mutate=async(input:Record<string,unknown>)=>{if(!catalog||writing.current)return;writing.current=true;setBusy(true);setError("");const key=crypto.randomUUID();setPending({operation_key:key,bot_id:botId});
  try{const value=await desktop.settings("bots",{...input,expected_ref:catalog.bot_ref,expected_skills_ref:catalog.skills_ref,operation_key:key});if(live.current)await acknowledge(value,key);}
  catch(error){if(live.current){setError((error as Error).message);const pending=await desktop.settings("bots",{method:"skills_pending"});setPending(pending);if(!pending)setSelection(undefined);}}
  finally{writing.current=false;if(live.current)setBusy(false);}
 };
 const recover=async(continueOriginal:boolean)=>{if(!pending||writing.current)return;writing.current=true;setBusy(true);setError("");try{await acknowledge(await desktop.settings("bots",{method:"skills_recover",operation_key:pending.operation_key,continue_original:continueOriginal}),pending.operation_key);}catch(error){if(live.current)setError((error as Error).message);}finally{writing.current=false;if(live.current)setBusy(false);}};
 const disabled=busy||!!pending||!catalog||catalog.read_only||!catalog.supported,own=catalog?.sources.filter(row=>row.kind==="own")??[],linked=catalog?.sources.filter(row=>row.kind==="project")??[],applied=catalog&&loaded?.loaded_skills?.skills_ref.sha256===catalog.skills_ref.sha256&&loaded.loaded_skills.inventory_sha256===catalog.inventory_sha256;
 const loadingMessage = catalog?.loading === "before-input" ? "聊天在发送时刷新。终端可使用 /reload-skills 刷新。"
  : catalog?.loading === "launch" ? "下次启动执行端时加载。" : "来源已保存，将在原聊天空闲时加载。";
 const openFolder=async(source:BotSkillSourceView)=>{
  if(!catalog)return;
  const epoch=ticket.current;
  setError("");
  try{
   await desktop.settings("bots",{method:"skills_open_folder",bot_id:botId,source_id:source.source_id,
    expected_skills_ref:catalog.skills_ref,expected_inventory_sha256:catalog.inventory_sha256});
  }catch(error){
   if(live.current&&ticket.current===epoch)setError((error as Error).message);
  }
 };
 const sourceRow=(source:BotSkillSourceView)=><details key={source.source_id} className="bot-skill-source-row">
  <summary><span className="bot-tool-icon"><Icon name="folder" size={16}/></span><span>
   <strong>{source.label}</strong><small>{source.status==="ready"?source.skills.length+" 项技能":source.status==="missing"?"原项目已找不到":source.status==="invalid"?"来源读取失败":"还没有技能"}</small>
  </span><Icon name="chevron" size={12}/></summary>
  <BotSourceSkills skills={source.skills} conflicts={catalog?.conflicts} loadedConflicts={loaded?.loaded_skills?.conflicts}/>
  <div className="bot-skill-source-footer">
   {source.error&&<p role="status">{source.error}</p>}
   {source.skills_dir&&<>
    <code className="bot-skill-source-path" title={source.skills_dir}>{source.skills_dir}</code>
    <button type="button" disabled={reading||busy||!!pending} onClick={()=>void openFolder(source)}>打开文件夹</button>
   </>}
   <IconButton icon="trash" label={"移除技能来源 "+source.label} disabled={disabled} onClick={()=>void mutate({method:"skills_remove",source_id:source.source_id})}/>
  </div>
 </details>;
 const provider = engineTitle(loaded?.provider_id??"codex");
 const reported = loaded?.skill_identity === "reported";
 const isPi = loaded?.provider_id === "pi";
 const groupedPaths = new Set(isPi
  ? catalog?.sources.flatMap(source=>source.skills.map(skill=>skill.path))
  : loaded?.owned_skill_paths);
 const inheritedSkills = (loaded?.skills??[]).filter(skill=>!skill.path||!groupedPaths.has(skill.path));
 return <>
 <section className="bot-own-skills" aria-label="Bot技能来源" aria-busy={reading||busy}>
  {reading&&!catalog&&<p role="status">正在读取技能来源…</p>}
  {catalog&&<><div className="bot-skill-source-list"><div className="bot-own-skill-heading"><Icon name="folder" size={16}/><span>自身技能</span><small>{own.reduce((total,row)=>total+row.skills.length,0)} 项技能</small></div>{own.length?own.map(sourceRow):<p className="bot-resource-empty">还没有自身技能。</p>}{linked.map(sourceRow)}
   <div className="bot-skill-project-control" ref={pickerRoot}><button type="button" className="bot-add-tool-row" ref={trigger} disabled={disabled} aria-expanded={picker} onClick={()=>{if(!picker){setProjects([]);setNext(null);}setPicker(value=>!value);setQuery("");}}><span className="bot-tool-icon"><Icon name="plus" size={16}/></span><span>关联项目</span></button>
    {picker&&<div ref={popup} className="bot-skill-project-picker" role="dialog" aria-label="关联技能项目" onKeyDown={event=>{if(["ArrowDown","ArrowUp"].includes(event.key)&&!event.nativeEvent.isComposing){const fields=Array.from(popup.current?.querySelectorAll<HTMLInputElement>('input[type="checkbox"]:enabled')??[]);if(fields.length){event.preventDefault();event.stopPropagation();const current=fields.indexOf(document.activeElement as HTMLInputElement),delta=event.key==="ArrowDown"?1:-1;fields[current<0?(delta>0?0:fields.length-1):(current+delta+fields.length)%fields.length].focus();}}if(event.key==="Escape"&&!event.nativeEvent.isComposing){event.preventDefault();event.stopPropagation();setPicker(false);setQuery("");trigger.current?.focus();}}}><input autoFocus type="search" aria-label="搜索技能项目" value={query} onChange={event=>setQuery(event.target.value)}/><div className="bot-skill-project-options" aria-busy={projectRead}>{projects.map(project=>{const source=linked.find(row=>row.source_id==="project-"+project.id);return <label key={project.id}><input type="checkbox" data-project-id={project.id} checked={selection?.id===project.id?selection.checked:!!source} disabled={disabled||projectRead||!source&&["missing","invalid"].includes(project.status)} onChange={event=>{setSelection({id:project.id,checked:event.currentTarget.checked});restoreProject.current=project.id;void mutate(source?{method:"skills_remove",source_id:source.source_id}:{method:"skills_project_put",project_id:project.id});}}/><span>{project.label}</span><small>{project.status==="ready"?project.skills+" 项技能":project.status==="missing"?"找不到项目":project.status==="invalid"?"读取失败":"还没有技能"}</small></label>;})}{!projectRead&&!projects.length&&<p role="status">没有匹配的项目。</p>}{projectRead&&<p role="status">正在读取项目…</p>}{next!==null&&<button type="button" disabled={projectRead} onClick={()=>void readProjects(true)}>读取更多项目</button>}</div></div>}
   </div></div>
   {!!loaded?.loaded_skills?.conflict_count&&<p className="bot-resource-warning" role="status">有 {loaded.loaded_skills.conflict_count} 项技能名称冲突，原继承技能保持。</p>}
   {!catalog.supported&&<p className="bot-resource-description" role="status">当前智能体尚未接通专属技能来源。</p>}
   {catalog.loading==="instruction-list"
    ? <p className="bot-resource-description">技能清单随聊天消息交付。原生技能菜单由智能体提供。</p>
    : catalog.loading==="launch-or-instruction"
    ? <p className="bot-resource-description">支持技能路径的版本在启动时加载。运行中更新的来源随聊天消息交付。</p>
    : catalog.loading==="versioned-launch"
    ? <p className="bot-resource-description">支持技能路径的版本在下次启动时加载。</p>
    : catalog.sources.length>0&&!applied&&<p className="bot-resource-description" role="status">{loadingMessage}</p>}
  </>}
  {error&&<p className="bot-resource-error" role="alert">{error}</p>}
  {pending?<div className="bot-tool-recovery" role="status"><p>原技能来源操作结果待核对{pending.bot_id!==botId?"，属于另一位Bot":""}。</p><button type="button" disabled={busy} onClick={()=>void recover(false)}>查询原技能来源操作</button><button type="button" disabled={busy} onClick={()=>void recover(true)}>继续原技能来源操作</button></div>:error&&<button type="button" disabled={reading} onClick={()=>void load()}>重新读取技能来源</button>}
 </section>
 {loaded?.session_id&&<p className="bot-resource-source">来自此主聊天的 {provider}</p>}
 {loaded?.status==="ready"&&<>
  {!reported&&<p className="bot-resource-description">在这里查看已加载的技能，继承内容在 {provider} 中管理。</p>}
  {(!isPi||catalog||error)&&inheritedSkills.length>0&&<details className="bot-resource-group">
   <summary><Icon name="book" size={16}/><span>{reported?"聊天已报告的技能":"来自 "+provider}</span>
    <small>{inheritedSkills.length} 项技能</small><Icon name="chevron" size={12}/></summary>
   <ul aria-label="技能目录">{inheritedSkills.map(skill=><li key={skill.path?skill.path+":"+skill.name:skill.name}>
    <Icon name="book" size={14}/><span><strong>{skill.name}</strong>{skill.description&&<p>{skill.description}</p>}</span>
   </li>)}</ul>
  </details>}
  {!loaded.total&&<p className="bot-resource-empty" role="status">此聊天没有已加载的技能。</p>}
  {!!loaded.errors&&<p className="bot-resource-warning" role="status">有 {loaded.errors} 项来源未能读取，当前目录已保留。</p>}
  {loaded.next_offset!=null&&<button type="button" className="bot-resource-more" disabled={readingLoaded} onClick={onMore}>读取更多技能</button>}
 </>}
 </>;
}
