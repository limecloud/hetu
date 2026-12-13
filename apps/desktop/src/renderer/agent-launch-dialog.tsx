import React,{useEffect,useId,useRef,useState} from "react";
import {Icon,IconButton} from "@hetu/workbench-ui";
import type {AgentEngine,AgentModel,AgentSurface,SessionLaunch} from "../agent-session-contract.ts";
import {desktop} from "./bridge.ts";
import {composing} from "./session-search.ts";
import type {WorkRef} from "@hetu/plugin-sdk";
import {WorkChoice,type AgentWorkChoice} from "./agent-business.tsx";
import {AgentLaunchPicker,type AgentPickerValue} from "./agent-launch-picker.tsx";
import type { TerminalContinuation } from "./terminal-renderer.ts";
import { terminalAcceptsQuote } from "../shared/terminal-replay.ts";
export {engineTitle} from "./agent-launch-picker.tsx";

export function ContinuationPreview({source,selection,onChange,disabled}:{source:TerminalContinuation;selection:number;onChange(value:number):void;disabled:boolean}){
 const previewId=useId();
 return <div className="agent-continuation-preview">
  {source.options.length>1?<label>接续内容<select value={selection} disabled={disabled} onChange={event=>onChange(Number(event.target.value))}>
    {source.options.map((option,index)=><option key={option.label} value={index}>{option.label}</option>)}
  </select></label>:<span>{source.options[0].label}</span>}
  <span id={previewId}>接续草稿</span>
  <pre tabIndex={0} aria-labelledby={previewId}>{source.options[selection].draft}</pre>
 </div>;
}

export function AgentLaunchDialog({client="codex",defaultSurface="tui",context,work,works=[],busy,onCreate,onClose,chatOnly=false,continuation}:{client?:string;defaultSurface?:AgentSurface;context:string;work?:WorkRef;works?:AgentWorkChoice[];busy:boolean;onCreate(value:SessionLaunch,work?:WorkRef,continuationDraft?:string):Promise<boolean>;onClose():void;chatOnly?:boolean;continuation?:TerminalContinuation}){
 const dialog=useRef<HTMLDialogElement>(null);
 const launching=useRef(false);
 const [selection,setSelection]=useState(0);
 const title=continuation?"在新会话中接续":"创建会话";
 const [engines,setEngines]=useState<AgentEngine[]>([]),[choice,setChoice]=useState<AgentPickerValue>({client}),[models,setModels]=useState<AgentModel[]>([]);
 const [name,setName]=useState(()=>continuation?.title?.trim().slice(0,100).replace(/[\uD800-\uDBFF]$/,"")??"");
 const [loading,setLoading]=useState(false),[error,setError]=useState(""),[revision,setRevision]=useState(0),[target,setTarget]=useState(work);
 const engine=engines.find(item=>item.id===choice.client);
 const canOpenTerminal=engine?.terminal!==false&&!chatOnly&&(!continuation||terminalAcceptsQuote(choice.client))&&(!choice.model||choice.client==="codex");
 const selectedSurface=!canOpenTerminal||!!engine?.chat&&(!!continuation||defaultSurface==="gui")?"gui":"tui";
 useEffect(()=>{dialog.current?.showModal();void desktop.agentSession("catalog").then((items:AgentEngine[])=>{const choices=chatOnly?items.filter(item=>item.chat):continuation?items.filter(item=>item.chat||terminalAcceptsQuote(item.id)):items;setEngines(choices);if(!choices.some(item=>item.id===choice.client&&item.available))setChoice({client:choices.find(item=>item.available)?.id??"codex"});}).catch(error=>setError(error.message));return()=>dialog.current?.close();},[]);
 useEffect(()=>{
  let active=true;setModels([]);setLoading(false);setError("");
  if(!engine?.available||!engine.models)return;
  setLoading(true);
  void desktop.agentSession("model_options",{client:choice.client}).then((items:AgentModel[])=>{if(active)setModels(items);}).catch(error=>{if(active)setError(error.message);}).finally(()=>{if(active)setLoading(false);});
  return()=>{active=false;};
 },[choice.client,engine,revision]);
 const launch=async(surface:AgentSurface)=>{
  if(!engine?.available||busy||launching.current||surface==="tui"&&!canOpenTerminal)return;
  launching.current=true;
  try{
   const launchChoice=continuation&&surface==="tui"&&choice.client!=="codex"?{client:choice.client}:choice;
   if(await onCreate({...launchChoice,surface,...(name.trim()?{title:name.trim()}:{})},target,continuation?.options[selection].draft))onClose();
  }catch(error){setError((error as Error).message);}
  finally{launching.current=false;}
 };
 return <dialog ref={dialog} className="agent-launch-dialog" aria-labelledby="agent-launch-title" onCancel={event=>{event.preventDefault();if(!busy)onClose();}} onKeyDown={event=>{if(event.defaultPrevented||composing(event.nativeEvent))return;if(event.key==="Enter"&&(event.metaKey||event.ctrlKey)&&engine?.chat){event.preventDefault();void launch("gui");}}}>
  <form onSubmit={event=>{event.preventDefault();void launch(selectedSurface);}}>
   <header><h2 id="agent-launch-title">{title}</h2><IconButton icon="close" label={continuation?"取消接续":"关闭创建会话"} disabled={busy} onClick={onClose}/></header>
   <div className="agent-launch-context"><div><span>作品</span><div className="agent-launch-value"><Icon name="folder" size={14}/>{works.length?<WorkChoice work={target} works={works} disabled={busy} onChange={setTarget}/>:<span>{context}</span>}</div></div><div><span>电脑</span><div className="agent-launch-value"><Icon name="terminal" size={14}/><span>本机{navigator.platform.includes("Mac")?" Mac":""}</span></div></div></div>
   <label className="agent-launch-name">会话名称 <span>可选</span><input autoFocus aria-label="会话名称" placeholder="会话名称" maxLength={100} value={name} onChange={event=>setName(event.target.value)}/></label>
   {continuation&&<ContinuationPreview source={continuation} selection={selection} onChange={setSelection} disabled={busy}/>}
   <AgentLaunchPicker launch value={choice} onChange={setChoice} engines={engines} models={models} loading={loading} label="引擎" disabled={busy} onDefaultAction={()=>void launch(selectedSurface)} footer={<>{engine?.chat&&<button type="button" disabled={busy||!engine.available} onClick={()=>void launch("gui")}><Icon name="comment" size={14}/>打开聊天<kbd aria-hidden="true">{navigator.platform.includes("Mac")?"⌘":"Ctrl"}↵</kbd></button>}{canOpenTerminal&&<button className="primary" type="button" disabled={busy||!engine?.available} onClick={()=>void launch("tui")}><Icon name="terminal" size={14}/>打开终端<kbd aria-hidden="true">↵</kbd></button>}</>}/>
   {error&&<div className="agent-launch-error" role="alert">{error}<button type="button" onClick={()=>setRevision(revision+1)}>重新读取模型</button></div>}
   <footer>{continuation&&canOpenTerminal&&selectedSurface==="gui"&&<button type="button" disabled={busy||!engine?.available} onClick={()=>void launch("tui")}>创建接续终端</button>}<span/><button className="primary" disabled={busy||!engine?.available} type="submit">{busy?"正在启动…":continuation?selectedSurface==="gui"?"创建接续聊天":"创建接续终端":"创建"}<kbd aria-hidden="true">↵</kbd></button></footer>
  </form>
 </dialog>;
}
