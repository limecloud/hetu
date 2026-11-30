import React,{useRef,useState} from "react";
import {AgentPreviewTabs} from "./agent-preview-tabs.tsx";
import {BotHomeDocument} from "./bot-home-document.tsx";
import {flushBotNames} from "./bot-name-inline.tsx";
import {validBotHomePath} from "../shared/bot-home.ts";
import {tabClosedTime,type PreviewTabNavigation} from "./execution-tab-navigation.tsx";

/** 标签只保存视图；设置与主区始终读写同一Core资料和固定版本。 */
export function useBotHomeTabs(botId:string,revision:string,notify:(message:string)=>void){
 const [paths,setPaths]=useState<string[]>([]),[active,setActive]=useState<string>(),[closed,setClosed]=useState<{path:string;index:number;at:number}[]>([]);
 const current=useRef({paths,active,closed}),saves=useRef(new Map<string,()=>Promise<void>>()),elements=useRef(new Map<string,HTMLDivElement>()),registrations=useRef(new Map<string,(check:()=>Promise<void>)=>()=>void>());current.current={paths,active,closed};
 const register=(path:string)=>{if(!registrations.current.has(path))registrations.current.set(path,check=>{saves.current.set(path,check);return()=>{saves.current.delete(path);};});return registrations.current.get(path)!;};
 const flush=async()=>{for(const save of [...saves.current.values()])await save();};
 const focus=(path?:string)=>requestAnimationFrame(()=>{if(path)elements.current.get(path)?.querySelector<HTMLTextAreaElement>("textarea")?.focus({preventScroll:true});});
 const select=async(path?:string)=>{await flushBotNames();setActive(path);focus(path);};
 const open=async(path:string)=>{if(!validBotHomePath(path))throw Error("Bot资料路径无效。");await flushBotNames();setPaths(value=>value.includes(path)?value:[...value,path]);setClosed(value=>value.filter(row=>row.path!==path));setActive(path);focus(path);};
 const close=async(keys:string[])=>{await flushBotNames();const value=current.current,remaining=value.paths.filter(path=>!keys.includes(path)),retired=value.paths.flatMap((path,index)=>keys.includes(path)?[{path,index,at:tabClosedTime()}]:[]);setPaths(remaining);if(retired.length)setClosed(rows=>[...retired.reverse(),...rows.filter(row=>!keys.includes(row.path))].slice(0,10));if(value.active&&keys.includes(value.active)){const next=remaining[Math.min(value.paths.indexOf(value.active),remaining.length-1)];setActive(next);focus(next);}};
 const navigation:PreviewTabNavigation={items:paths.map(path=>({id:path,title:path,type:"document"})),activeId:active,select,onSession:()=>select(),closedAt:closed[0]?.at??0,reopen:async()=>{const row=current.current.closed.find(row=>!current.current.paths.includes(row.path));if(!row)return;await open(row.path);setPaths(paths=>{const next=paths.filter(path=>path!==row.path);next.splice(Math.min(row.index,next.length),0,row.path);return next;});return row.path;}};
 return {active,open,flush,navigation,showSession:()=>select(),closeCurrent:async()=>{if(current.current.active)await close([current.current.active]);},
  tabs:<AgentPreviewTabs sessionTitle="Bot" includeSession={false} tabs={paths.map(path=>({id:path,title:path,preview:false}))} activeId={active} onSelect={path=>void select(path).catch(error=>notify(error.message))} onClose={keys=>{void close(keys).catch(error=>notify(error.message));return active;}} onKeep={()=>{}} notify={notify}/>,
  body:paths.map(path=><div className="bot-workspace-document" key={path} ref={element=>{if(element)elements.current.set(path,element);else elements.current.delete(path);}} hidden={active!==path}><BotHomeDocument workspace botId={botId} path={path} revision={revision} registerFlush={register(path)}/></div>),
 };
}
