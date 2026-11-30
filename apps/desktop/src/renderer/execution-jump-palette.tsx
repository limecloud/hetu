import React,{useEffect,useId,useRef,useState} from "react";
import {Icon,type IconName} from "@hetu/workbench-ui";
import {sameWork} from "@hetu/plugin-sdk";
import {desktop} from "./bridge.ts";
import {workChoiceKey} from "./agent-business.tsx";
import type {ExecutionNavigationProps} from "./execution-navigation.tsx";

type JumpItem={id:string;title:string;group:string;icon:IconName;detail?:string;current?:boolean;open():void|Promise<void>};

export function ExecutionJumpPalette({navigation,onClose}:{navigation:ExecutionNavigationProps;onClose():void}){
  const dialog=useRef<HTMLDialogElement>(null),input=useRef<HTMLInputElement>(null),origin=useRef(document.activeElement as HTMLElement|null),alive=useRef(true),opening=useRef(false);
  const [query,setQuery]=useState(""),[index,setIndex]=useState(0),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const listId=useId(),p=navigation;
  const rows:JumpItem[]=[
    ...p.sessions.map(session=>({id:"session:"+session.session_id,title:session.title,group:"会话",icon:"comment" as const,current:session.session_id===p.sessionId,open:()=>p.onSession(session.session_id)})),
    ...(p.botsEnabled===false?[]:p.bots.map(bot=>({id:"bot:"+bot.id,title:bot.name,detail:bot.purpose,group:"Bots",icon:"bot" as const,current:bot.id===p.botId,open:()=>p.onBot(bot.id)}))),
    ...p.layout.works.filter(work=>!work.archived&&!work.unavailable).map(work=>({id:"work:"+workChoiceKey(work.work_ref),title:work.title,group:"作品",icon:work.work_ref.kind==="novel"?"book" as const:work.work_ref.kind==="drama"?"file" as const:"film" as const,current:!!p.layout.work&&sameWork(work.work_ref,p.layout.work),open:()=>p.layout.onScope?.(work.work_ref)})),
    {id:"library",title:"创作库",group:"操作",icon:"layers",open:p.layout.onLibrary},
    ...(p.botsEnabled===false?[]:[{id:"bots",title:"Bots",group:"操作",icon:"bot" as const,open:p.onBots}]),
    {id:"settings",title:"设置",group:"操作",icon:"settings",open:async()=>{await desktop.settingsWindow("open");}},
  ];
  const terms=query.normalize("NFKC").trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const matches=rows.filter(row=>terms.every(term=>(row.title+" "+(row.detail??"")+" "+row.group).normalize("NFKC").toLocaleLowerCase().includes(term))),results=matches.slice(0,200);
  const selected=Math.min(index,Math.max(0,results.length-1));
  useEffect(()=>{
    alive.current=true;dialog.current?.showModal();input.current?.focus();
    return()=>{alive.current=false;dialog.current?.close();const target=origin.current;if(target?.isConnected&&target.checkVisibility())target.focus({preventScroll:true});};
  },[]);
  async function choose(item:JumpItem){
    if(opening.current||p.busy)return;opening.current=true;setBusy(true);setError("");
    try{await item.open();if(alive.current)onClose();}
    catch(error){if(alive.current){setError((error as Error).message);input.current?.focus();}}
    finally{opening.current=false;if(alive.current)setBusy(false);}
  }
  function key(event:React.KeyboardEvent){
    if(event.nativeEvent.isComposing)return;
    if(event.key==="ArrowDown"||event.key==="ArrowUp"||event.key==="Home"&&event.ctrlKey||event.key==="End"&&event.ctrlKey){
      event.preventDefault();const next=event.key==="Home"?0:event.key==="End"?results.length-1:(selected+(event.key==="ArrowDown"?1:-1)+results.length)%Math.max(1,results.length);setIndex(next);document.getElementById(listId+"-"+next)?.scrollIntoView({block:"nearest"});
    }else if(event.key==="Enter"&&results[selected]){event.preventDefault();void choose(results[selected]);}
  }
  return <dialog ref={dialog} className="execution-jump-palette" aria-label="快速跳转" onKeyDown={event=>{if(event.key==="Escape"){event.stopPropagation();if(!event.nativeEvent.isComposing){event.preventDefault();if(!busy)onClose();}}}} onCancel={event=>{event.preventDefault();if(!busy)onClose();}} onClick={event=>{if(event.target===event.currentTarget&&!busy){const box=event.currentTarget.getBoundingClientRect();if(event.clientX<box.left||event.clientX>box.right||event.clientY<box.top||event.clientY>box.bottom)onClose();}}}>
    <div className="execution-jump-input"><Icon name="search" size={16}/><input ref={input} role="combobox" aria-label="搜索作品、会话和操作" aria-autocomplete="list" aria-expanded={results.length>0} aria-controls={listId} aria-activedescendant={results.length?listId+"-"+selected:undefined} placeholder="跳转到…" disabled={busy||p.busy} value={query} onChange={event=>{setQuery(event.target.value);setIndex(0);}} onKeyDown={key}/><kbd>esc</kbd></div>
    <div className="execution-jump-results" id={listId} role="listbox" aria-label="跳转结果" aria-busy={busy}>
      {results.map((item,at)=><React.Fragment key={item.id}>{(at===0||results[at-1].group!==item.group)&&<div className="execution-jump-group" role="presentation">{item.group}</div>}<button type="button" role="option" id={listId+"-"+at} aria-selected={at===selected} tabIndex={-1} data-current={!!item.current} disabled={busy||p.busy} onMouseDown={event=>event.preventDefault()} onMouseEnter={()=>setIndex(at)} onClick={()=>void choose(item)}><Icon name={item.icon} size={16}/><span><strong>{item.title}</strong>{item.detail&&<small>{item.detail}</small>}</span>{item.current&&<span className="execution-jump-current">当前</span>}{at===selected&&<kbd>↵</kbd>}</button></React.Fragment>)}
      {!results.length&&<p className="execution-jump-empty" role="status">没有匹配的结果</p>}
    </div>
    {error&&<p role="alert" className="execution-jump-error">{error}</p>}
    <footer>{matches.length>results.length&&<span className="execution-jump-limit">显示前200项，输入名称继续筛选</span>}<span><kbd>↑</kbd><kbd>↓</kbd>选择</span><span><kbd>↵</kbd>打开</span><span><kbd>esc</kbd>关闭</span></footer>
  </dialog>;
}
