import React,{useLayoutEffect,useRef,useState} from "react";
import {AgentPreviewTabs} from "./agent-preview-tabs.tsx";
import {BotHomeDocument} from "./bot-home-document.tsx";
import {flushBotNames} from "./bot-name-inline.tsx";
import {validBotHomePath} from "../shared/bot-home.ts";
import {tabClosedTime,type PreviewTabNavigation} from "./execution-tab-navigation.tsx";
import {createPreviewView,ExecutionPreviewOutlet,type PanePreviewTransfer,type PreviewView} from "./execution-preview-portal.tsx";
import type {PreviewPaneActions} from "./execution-pane-workspace.tsx";
import {executionViewStorage} from "./execution-view-storage.ts";
import type {TerminalFileLocation} from "./terminal-file-location.ts";

function readOpenBotFiles(key: string) {
 try {
  const saved=JSON.parse(executionViewStorage.getItem(key)??"null");
  if(Array.isArray(saved?.paths)){
   const paths=[...new Set<string>(saved.paths.filter(validBotHomePath).slice(0,64))];
   return {paths,active:paths.includes(saved.active)?saved.active as string:undefined};
  }
 }catch{/* 无效视图记录不影响原资料。 */}
 return {paths:[],active:undefined};
}

/** 标签只保存视图；设置与主区始终读写同一Core资料和固定版本。 */
export function useBotHomeTabs(botId:string,revision:string,notify:(message:string)=>void,focusSession:()=>void,pane:PreviewPaneActions,moveDisabled:boolean){
 const openKey="hetu-bot-content-open:"+JSON.stringify([pane.previewDrag.scope,pane.previewDrag.owner]);
 const [restored]=useState(()=>readOpenBotFiles(openKey));
 const [paths,setPaths]=useState<string[]>(restored.paths),[active,setActive]=useState(restored.active),[closed,setClosed]=useState<{path:string;index:number;at:number}[]>([]);
 const current=useRef({paths,active,closed}),saves=useRef(new Map<string,()=>Promise<void>>()),registrations=useRef(new Map<string,(check:()=>Promise<void>)=>()=>void>());current.current={paths,active,closed};
 const [openViews]=useState(()=>new Map(restored.paths.map(path=>[path,createPreviewView()])));
 const views=useRef(openViews),transfer=useRef<PanePreviewTransfer>();
 useLayoutEffect(()=>{executionViewStorage.setItem(openKey,JSON.stringify({paths:paths.slice(0,64),active}));},[openKey,paths,active]);
 const register=(path:string)=>{if(!registrations.current.has(path))registrations.current.set(path,check=>{saves.current.set(path,check);return()=>{if(saves.current.get(path)===check)saves.current.delete(path);};});return registrations.current.get(path)!;};
 const flush=async()=>{for(const save of [...saves.current.values()])await save();};
 const focus=(path?:string)=>requestAnimationFrame(()=>{if(path)views.current.get(path)?.container.querySelector<HTMLTextAreaElement>("textarea")?.focus({preventScroll:true});});
 const select=async(path?:string)=>{await flushBotNames();setActive(path);focus(path);};
 const [location,setLocation]=useState<TerminalFileLocation>();
 const open=async(path:string,target?:TerminalFileLocation)=>{if(!validBotHomePath(path))throw Error("Bot资料路径无效。");await flushBotNames();if(!views.current.has(path))views.current.set(path,createPreviewView());setPaths(value=>value.includes(path)?value:[...value,path]);setClosed(value=>value.filter(row=>row.path!==path));setActive(path);setLocation(target);focus(path);};
 useLayoutEffect(()=>{if(location&&active!==location.path)setLocation(undefined);},[location,active]);
 const remove=(keys:string[],record:boolean)=>{
  const value=current.current,remaining=value.paths.filter(path=>!keys.includes(path));
  const retired=record?value.paths.flatMap((path,index)=>keys.includes(path)?[{path,index,at:tabClosedTime()}]:[]):[];
  for(const key of keys){views.current.delete(key);registrations.current.delete(key);saves.current.delete(key);}
  setPaths(remaining);
  if(retired.length)setClosed(rows=>[...retired.reverse(),...rows.filter(row=>!keys.includes(row.path))].slice(0,10));
  if(value.active&&keys.includes(value.active)){
   const next=remaining[Math.min(value.paths.indexOf(value.active),remaining.length-1)];
   setActive(next);
   if(record){if(next)focus(next);else focusSession();}
  }
 };
 const close=async(keys:string[],beforeClose?:()=>Promise<boolean>)=>{
  await flushBotNames();
  for(const key of keys)await saves.current.get(key)?.();
  if(beforeClose&&!await beforeClose())return false;
  remove(keys,true);
  return true;
 };
 useLayoutEffect(()=>{
  const controller:PanePreviewTransfer={
   ids:()=>current.current.paths,
   move(path,target){
    const view=views.current.get(path);
    if(!view||!current.current.paths.includes(path))throw Error("原标签已变化，请重新选择。");
    target.receive({kind:"bot",owner:botId,path,view,flush:saves.current.get(path)});
    remove([path],false);
   },
   receive(tab){
    if(tab.kind!=="bot"||tab.owner!==botId)throw Error("请选择当前 Bot 的可用窗格。");
    if(views.current.has(tab.path))throw Error("目标窗格已打开此标签。");
    views.current.set(tab.path,tab.view);
    if(tab.flush)saves.current.set(tab.path,tab.flush);
    setPaths(value=>[...value,tab.path]);setActive(tab.path);
   },
  };
  transfer.current=controller;
  return()=>{if(transfer.current===controller)transfer.current=undefined;};
 });
 const displayTabs=paths.map(path=>({id:path,title:path,preview:false}));
 const renderTab=(id:string,edge?:"left"|"right")=><AgentPreviewTabs sessionTitle="Bot" includeSession={false} tabs={displayTabs} activeId={active} onSelect={path=>void select(path).catch(error=>notify(error.message))} onClose={keys=>{void close(keys).catch(error=>notify(error.message));return active;}} onKeep={()=>{}} menuItems={id=>pane.previewMenu(id,moveDisabled)} dragSource={moveDisabled?undefined:pane.previewDrag} notify={notify} onlyId={id} dropEdge={edge}/>;
 const navigation:PreviewTabNavigation={renderTab,items:paths.map(path=>({id:path,title:path,type:"document"})),activeId:active,select,onSession:()=>select(),close,closedAt:closed[0]?.at??0,reopen:async()=>{const row=current.current.closed.find(row=>!current.current.paths.includes(row.path));if(!row)return;await open(row.path);setPaths(paths=>{const next=paths.filter(path=>path!==row.path);next.splice(Math.min(row.index,next.length),0,row.path);return next;});return row.path;}};
 return {active,open,flush,navigation,transfer,showSession:()=>select(),closeCurrent:async()=>{if(current.current.active)await close([current.current.active]);},
  body:paths.map(path=><ExecutionPreviewOutlet key={path} className="bot-workspace-document" hidden={active!==path} view={views.current.get(path)!} activate={pane.activate}><BotHomeDocument workspace botId={botId} path={path} revision={revision} registerFlush={register(path)} focusOnLoad={!restored.paths.includes(path)} location={active===path&&location?.path===path?location:undefined}/></ExecutionPreviewOutlet>),
 };
}
