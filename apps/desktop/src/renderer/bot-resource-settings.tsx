import React,{useEffect,useRef,useState} from "react";
import {Icon,IconButton} from "@hetu/workbench-ui";
import {desktop} from "./bridge.ts";
import {engineTitle} from "./agent-launch-picker.tsx";
import {managedMcpServer,mcpIdentityKey} from "../shared/agent-mcp.ts";
import type {BotResourceCatalog,BotResourceKind,BotResourceQuery} from "../shared/bot-resources.ts";
import {BotToolsSettings} from "./bot-tools-settings.tsx";
import {BotSkillsSettings} from "./bot-skills-settings.tsx";
import "./bot-resource-settings.css";

const states={pending:"连接中",connected:"已连接","needs-auth":"需要登录",failed:"连接失败",disabled:"已停用","not-started":"未启动"};
const titles={tools:"工具",skills:"技能"};

/** 两种设置宿主读取同一Core目录；继承内容保持只读，不建立另一套配置。 */
export function BotResourceSettings({botId,revision,kind,onCount}:{botId:string;revision:string;kind:BotResourceKind;onCount(kind:BotResourceKind,total:number):void}){
 const [catalog,setCatalog]=useState<BotResourceCatalog>(),[reading,setReading]=useState(false),[error,setError]=useState("");
 const live=useRef(true),pending=useRef<{key:string;epoch:number}>(),ticket=useRef(0),last=useRef(catalog),count=useRef(onCount);last.current=catalog;count.current=onCount;
 const read=async(more=false)=>{
  const key=botId+":"+revision+":"+kind;if(pending.current?.key===key)return;const epoch=++ticket.current;pending.current={key,epoch};setReading(true);setError("");const previous=last.current;
  try{
   const input:BotResourceQuery={kind,limit:64,...(more&&previous?{offset:previous.next_offset!,catalog_revision:previous.catalog_revision,expected_session_id:previous.session_id,expected_generation:previous.generation}:{})};
   const value:BotResourceCatalog=await desktop.settings("bots",{method:"resources",bot_id:botId,...input});
   if(!live.current||ticket.current!==epoch)return;
   if(value.bot_ref.bot_id!==botId||value.kind!==kind)throw Error("目录不属于当前Bot，请重新读取。");
   if((value.bot_ref.sha256??String(value.bot_ref.revision))!==revision)throw Error("Bot配置已变化，请重新读取。");
   if(more&&(value.session_id!==previous?.session_id||value.generation!==previous?.generation||value.catalog_revision!==previous?.catalog_revision))throw Error("原目录已变化，请从首项重新读取。");
   setCatalog(more&&previous?{...value,skills:[...(previous.skills??[]),...(value.skills??[])],owned_skill_paths:[...(previous.owned_skill_paths??[]),...(value.owned_skill_paths??[])]}:value);
  }catch(error){if(live.current&&ticket.current===epoch)setError((error as Error).message);}
  finally{if(pending.current?.epoch===epoch)pending.current=undefined;if(live.current&&ticket.current===epoch)setReading(false);}
 };
 useEffect(()=>{live.current=true;setCatalog(undefined);void read();return()=>{live.current=false;ticket.current++;};},[botId,revision,kind]);
 const title=titles[kind],provider=engineTitle(catalog?.provider_id??"codex");
 const message=catalog?.status==="no-chat"?"此Bot还没有主聊天。":catalog?.status==="not-connected"?"连接原主聊天后可查看此目录。":catalog?.status==="unsupported"?"当前执行端尚未提供此目录。":undefined;
 const inheritedSkills=(catalog?.skills??[]).filter(skill=>!catalog?.owned_skill_paths?.includes(skill.path));
 const tools=catalog?.tools??[],managed=tools.filter(managedMcpServer),inherited=tools.filter(row=>!managedMcpServer(row)&&row.source!=="bot");
 return <section className="bot-resource-settings" aria-label={"Bot "+title} aria-busy={reading} data-chat-keyboard-owner>
  <header><h4>{title}</h4><IconButton icon="refresh" label={"刷新"+title+"目录"} disabled={reading} onClick={()=>void read()}/></header>
  {kind==="tools"&&<BotToolsSettings key={botId} botId={botId} revision={revision} loaded={catalog} onChanged={()=>void read()} onCount={total=>count.current("tools",total)}/>}
  {kind==="skills"&&<BotSkillsSettings key={botId} botId={botId} revision={revision} loaded={catalog} onChanged={()=>void read()} onCount={total=>count.current("skills",total)}/>}
  {catalog?.session_id&&<p className="bot-resource-source">来自此主聊天的 {provider}</p>}
  {reading&&!catalog&&<p role="status">正在读取{title}…</p>}
  {message&&<p className="bot-resource-empty" role="status">{message}</p>}
  {catalog?.status==="ready"&&<>
   <p className="bot-resource-description">在这里查看已加载的{title}，继承内容在 {provider} 中管理。</p>
   {kind==="tools"?<>
    {managed.length>0&&<ToolGroup title="河图洛书" tools={managed} open/>}
    {inherited.length>0&&<ToolGroup title={"来自 "+provider} tools={inherited}/>}
    {!tools.length&&<p className="bot-resource-empty" role="status">此聊天没有配置工具。</p>}
   </>:<>
    {inheritedSkills.length>0&&<details className="bot-resource-group"><summary><Icon name="book" size={16}/><span>来自 {provider}</span><small>{inheritedSkills.length} 项技能</small><Icon name="chevron" size={12}/></summary><ul aria-label="技能目录">{inheritedSkills.map(skill=><li key={skill.path+":"+skill.name}><Icon name="book" size={14}/><span><strong>{skill.name}</strong>{skill.description&&<p>{skill.description}</p>}</span></li>)}</ul></details>}
    {!catalog.total&&<p className="bot-resource-empty" role="status">此聊天没有已加载的技能。</p>}
    {!!catalog.errors&&<p className="bot-resource-warning" role="status">有 {catalog.errors} 项来源未能读取，当前目录已保留。</p>}
    {catalog.next_offset!=null&&<button type="button" className="bot-resource-more" disabled={reading} onClick={()=>void read(true)}>读取更多技能</button>}
   </>}
  </>}
  {error&&<p className="bot-resource-error" role="alert">{error}<button type="button" disabled={reading} onClick={()=>void read()}>重新读取</button></p>}
 </section>;
}

function ToolGroup({title,tools,open=false}:{title:string;tools:NonNullable<BotResourceCatalog["tools"]>;open?:boolean}){
 return <details className="bot-resource-group" open={open||undefined}><summary><Icon name="wrench" size={16}/><span>{title}</span><small>{tools.length} 项工具</small><Icon name="chevron" size={12}/></summary><ul aria-label={title+"工具"}>{tools.map(tool=><li key={mcpIdentityKey(tool)}><Icon name="wrench" size={14}/><span><strong>{tool.name}</strong>{tool.environment_id&&<p>{tool.environment_id}</p>}</span><small data-status={tool.status}>{tool.status==="connected"&&tool.tool_count!==null?`${tool.tool_count} 项工具`:states[tool.status]}</small></li>)}</ul></details>;
}
