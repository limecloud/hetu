import React,{useEffect,useLayoutEffect,useRef,useState} from "react";
import {Icon,IconButton} from "@hetu/workbench-ui";
import {desktop} from "./bridge.ts";
import type {BotToolsCatalog,BotToolInput,BotToolView} from "../shared/bot-tools.ts";
import type {BotResourceCatalog} from "../shared/bot-resources.ts";
import {BotToolEditor} from "./bot-tool-editor.tsx";

export function BotToolsSettings({botId,revision,loaded,onChanged,onCount}:{botId:string;revision:string;loaded?:BotResourceCatalog;onChanged():void;onCount(total:number):void}){
 const [catalog,setCatalog]=useState<BotToolsCatalog>(),[reading,setReading]=useState(true),[busy,setBusy]=useState(false),[error,setError]=useState(""),[pending,setPending]=useState<{operation_key:string;bot_id:string}|null>(null),[editor,setEditor]=useState<{catalog:BotToolsCatalog;saved?:BotToolView}>();
 const live=useRef(true),ticket=useRef(0),writing=useRef(false),addButton=useRef<HTMLButtonElement>(null),restoreFocus=useRef<HTMLElement|null>();
 const count=useRef(onCount);count.current=onCount;
 useEffect(()=>{if(catalog)count.current(new Set([...catalog.tools.map(row=>row.name),...(loaded?.tools?.map(row=>row.name)??[])]).size);},[catalog,loaded]);
 const openEditor=(fixed:BotToolsCatalog,saved?:BotToolView)=>{restoreFocus.current=document.activeElement as HTMLElement;setEditor({catalog:fixed,saved});};
 useLayoutEffect(()=>{if(editor||busy||reading||!restoreFocus.current)return;const previous=restoreFocus.current;restoreFocus.current=undefined;const target=previous.isConnected?previous:addButton.current;if(target&&!(target as HTMLButtonElement).disabled)target.focus({preventScroll:true});},[editor,busy,reading]);
 const load=async()=>{const epoch=++ticket.current;setReading(true);try{const [value,pending]=await Promise.all([desktop.settings("bots",{method:"tools_list",bot_id:botId}),desktop.settings("bots",{method:"tools_pending"})]);if(!live.current||ticket.current!==epoch)return;if(value.bot_ref.bot_id!==botId||(value.bot_ref.sha256??String(value.bot_ref.revision))!==revision)throw Error("Bot配置已变化，请重新读取。");setCatalog(value);setPending(pending);setError("");}catch(error){if(live.current&&ticket.current===epoch)setError((error as Error).message);}finally{if(live.current&&ticket.current===epoch)setReading(false);}};
 useEffect(()=>{live.current=true;void load();return()=>{live.current=false;ticket.current++;};},[botId,revision]);
 const acknowledge=async(result:any,key:string)=>{
  if(result?.state==="rejected"){setPending(null);throw Error(result.error?.message??"原工具操作已拒绝。");}
  if(result?.state!=="succeeded")throw Error("原工具操作仍待核对。");
  await desktop.settings("bots",{method:"tools_acknowledge",operation_key:key});if(live.current){setPending(null);await load();onChanged();}
 };
 const mutate=async(method:"tools_put"|"tools_remove",fixed:BotToolsCatalog,name:string,server?:BotToolInput,previousName?:string)=>{
  if(writing.current)throw Error("工具操作仍在处理中。");writing.current=true;setBusy(true);setError("");
  const key=crypto.randomUUID();setPending({operation_key:key,bot_id:botId});
  try{const result=await desktop.settings("bots",{method,expected_ref:fixed.bot_ref,expected_tools_ref:fixed.tools_ref,name,...(server?{server}:{}),...(previousName!==undefined?{previous_name:previousName}:{}),operation_key:key});if(!live.current)return;await acknowledge(result,key);}
  catch(error){if(live.current){setError((error as Error).message);const pending=await desktop.settings("bots",{method:"tools_pending"});if(live.current)setPending(pending);}throw error;}
  finally{writing.current=false;if(live.current)setBusy(false);}
 };
 const recover=async(continueOriginal:boolean)=>{if(writing.current||!pending)return;writing.current=true;setBusy(true);setError("");try{const value=await desktop.settings("bots",{method:"tools_recover",operation_key:pending.operation_key,continue_original:continueOriginal});await acknowledge(value,pending.operation_key);if(live.current)setEditor(undefined);}catch(error){if(live.current)setError((error as Error).message);}finally{writing.current=false;if(live.current)setBusy(false);}};
 const conflicts=loaded?.loaded?.conflicts??[],applied=catalog&&loaded?.loaded?.tools_ref.sha256===catalog.tools_ref.sha256;
 return <section className="bot-own-tools" aria-label="Bot专属工具" aria-busy={reading||busy}>
  {reading&&!catalog&&<p role="status">正在读取专属工具…</p>}
  {catalog&&<>
   <div className="bot-own-tool-list">{catalog.tools.map(tool=>{const state=loaded?.tools?.find(row=>row.name===tool.name&&row.source==="bot"),conflict=conflicts.includes(tool.name);return <details key={tool.name} className="bot-own-tool-row"><summary><span className="bot-tool-icon"><Icon name="wrench" size={16}/></span><span><strong>{tool.name}</strong><small>{tool.url?"HTTP":"本地命令"}</small></span><small data-warning={conflict||state?.status==="failed"||undefined}>{conflict?"与继承工具重名":!applied?"待应用":state?.status==="connected"?`${state.tool_count??0} 项工具`:state?.status==="needs-auth"?"需要登录":state?.status==="failed"?"连接失败":"待连接"}</small><Icon name="chevron" size={12}/></summary><div className="bot-own-tool-detail"><p>{tool.url?new URL(tool.url).origin:tool.command}</p>{conflict&&<p role="status">此名称已被继承工具使用，原工具保持。</p>}<button type="button" disabled={busy||!!pending||catalog.read_only} onClick={()=>openEditor(catalog,tool)}>编辑</button><IconButton icon="trash" label={"移除工具 "+tool.name} disabled={busy||!!pending||catalog.read_only} onClick={()=>void mutate("tools_remove",catalog,tool.name).catch(()=>{})}/></div></details>;})}
   <button type="button" className="bot-add-tool-row" ref={addButton} disabled={busy||!!pending||catalog.read_only||!catalog.supported} onClick={()=>openEditor(catalog)}><span className="bot-tool-icon"><Icon name="plus" size={16}/></span><span>添加工具</span><Icon name="chevron" size={12}/></button></div>
   {!catalog.supported&&<p role="status" className="bot-resource-description">当前智能体尚未接通专属工具配置。</p>}
   {(!!catalog.tools.length||!!loaded?.loaded)&&!applied&&<p role="status" className="bot-resource-description">下一轮会在原线程应用这些工具。</p>}
  </>}
  {error&&<p role="alert" className="bot-resource-error">{error}</p>}
  {pending?<div className="bot-tool-recovery" role="status"><p>原工具操作结果待核对{pending.bot_id!==botId?"，属于另一位Bot":""}。</p><button type="button" disabled={busy} onClick={()=>void recover(false)}>查询原工具操作</button><button type="button" disabled={busy} onClick={()=>void recover(true)}>继续原工具操作</button></div>:error&&<button type="button" disabled={busy||reading} onClick={()=>{restoreFocus.current=addButton.current;void load();}}>重新读取专属工具</button>}
  {editor&&<BotToolEditor saved={editor.saved} pending={!!pending} onRecover={recover} taken={new Set([...(editor.catalog.tools.filter(row=>row.name!==editor.saved?.name).map(row=>row.name)),...(loaded?.tools?.filter(row=>row.source!=="bot").map(row=>row.name)??[])])} onSave={(name,server,previousName)=>mutate("tools_put",editor.catalog,name,server,previousName)} onClose={()=>setEditor(undefined)}/>}
 </section>;
}
