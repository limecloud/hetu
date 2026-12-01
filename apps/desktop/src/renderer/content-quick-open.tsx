import React,{useEffect,useId,useLayoutEffect,useRef,useState} from "react";
import {Icon,IconButton} from "@hetu/workbench-ui";
import type {WorkTextMatch} from "./work-text-search.tsx";

export type ContentEntry={kind:"document"|"resource";id:string;revision:string|number;title:string;fixed?:boolean;searchMatch?:WorkTextMatch};
export type ContentGroup={title:string;entries:ContentEntry[];episode_id?:string};
export const contentIdentity=(entry:ContentEntry)=>JSON.stringify([entry.kind,entry.id]);
const normalized=(value:string)=>value.normalize("NFKC").toLocaleLowerCase();

function matchScore(text:string,term:string){
  const at=text.indexOf(term);if(at>=0)return at;
  let cursor=0,gaps=0;
  for(const character of term){const next=text.indexOf(character,cursor);if(next<0)return undefined;gaps+=next-cursor;cursor=next+character.length;}
  return 100+gaps;
}

/** 使用当前正式目录和原固定修订读取，不索引任意本机路径。 */
export function ContentQuickOpen({groups,history,loading,errors,onRefresh,onOpen,onClose}:{
  groups:ContentGroup[];history:string[];loading:boolean;errors:string[];
  onRefresh():void;onOpen(entry:ContentEntry,current:()=>boolean):Promise<boolean>;onClose():void;
}){
  const dialog=useRef<HTMLDialogElement>(null),input=useRef<HTMLInputElement>(null),origin=useRef(document.activeElement as HTMLElement|null);
  const alive=useRef(true),attempt=useRef(0),selectedContent=useRef(false),listId=useId();
  const [query,setQuery]=useState(""),[index,setIndex]=useState(0),[opening,setOpening]=useState(false),[error,setError]=useState("");
  const terms=normalized(query).trim().split(/\s+/).filter(Boolean);
  const matches=groups.flatMap((group,groupIndex)=>group.entries.flatMap((entry,entryIndex)=>{
    const title=normalized(entry.title),path=normalized(group.title+"/"+entry.title);
    let score=0;for(const term of terms){const titleScore=matchScore(title,term),pathScore=matchScore(path,term);if(titleScore===undefined&&pathScore===undefined)return [];score+=titleScore??200+pathScore!;}
    const recent=history.indexOf(contentIdentity(entry));
    return [{entry,group:group.title,score,recent:recent<0?history.length:recent,groupIndex,entryIndex}];
  })).sort((a,b)=>a.score-b.score||a.recent-b.recent||a.groupIndex-b.groupIndex||a.entryIndex-b.entryIndex);
  const rows=matches.slice(0,200),selected=Math.min(index,Math.max(0,rows.length-1));
  useLayoutEffect(()=>{
    alive.current=true;dialog.current?.showModal();input.current?.focus();
    return()=>{alive.current=false;attempt.current++;dialog.current?.close();if(!selectedContent.current&&origin.current?.isConnected&&origin.current.checkVisibility())origin.current.focus({preventScroll:true});};
  },[]);
  useEffect(()=>{document.getElementById(listId+"-"+selected)?.scrollIntoView({block:"nearest"});},[selected,listId]);
  function invalidate(){attempt.current++;setOpening(false);setError("");}
  function close(){invalidate();onClose();}
  async function choose(entry:ContentEntry){
    if(opening)return;const token=++attempt.current;setOpening(true);setError("");
    const current=()=>alive.current&&token===attempt.current;
    try{if(await onOpen(entry,current)&&current()){selectedContent.current=true;onClose();}}
    catch(error){if(current()){setError((error as Error).message);input.current?.focus();}}
    finally{if(current())setOpening(false);}
  }
  function key(event:React.KeyboardEvent<HTMLInputElement>){
    if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229)return;
    if(event.key==="ArrowDown"||event.key==="ArrowUp"){
      event.preventDefault();setIndex((selected+(event.key==="ArrowDown"?1:-1)+rows.length)%Math.max(1,rows.length));
    }else if(event.key==="Enter"&&rows[selected]){event.preventDefault();void choose(rows[selected].entry);}
  }
  return <dialog ref={dialog} className="content-quick-open" aria-label="快速打开" onCancel={event=>{event.preventDefault();close();}}
    onKeyDown={event=>{if(event.key==="Escape"){event.stopPropagation();event.preventDefault();if(!event.nativeEvent.isComposing&&event.nativeEvent.keyCode!==229)close();}}}
    onClick={event=>{if(event.target===event.currentTarget){const box=event.currentTarget.getBoundingClientRect();if(event.clientX<box.left||event.clientX>box.right||event.clientY<box.top||event.clientY>box.bottom)close();}}}>
    <div className="content-quick-open-input"><Icon name="search" size={20}/><input ref={input} role="combobox" aria-label="查找文稿和资料" placeholder="快速打开…" aria-autocomplete="list" aria-expanded={rows.length>0} aria-controls={listId} aria-activedescendant={rows.length?listId+"-"+selected:undefined} value={query} onChange={event=>{invalidate();setQuery(event.target.value);setIndex(0);}} onKeyDown={key}/><IconButton icon="close" label="关闭快速打开" onClick={close}/></div>
    <div className="content-quick-open-results" role="listbox" id={listId} aria-label="文稿和资料匹配结果" aria-busy={loading||opening}>
      {errors.map(value=><p key={value} className="content-quick-open-error" role="alert">{value}</p>)}
      {!!errors.length&&<button type="button" className="content-quick-open-retry" disabled={loading} onClick={onRefresh}>重新读取目录</button>}
      {loading&&<p className="content-quick-open-empty" role="status">正在读取目录…</p>}
      {rows.map(({entry,group},at)=><button key={JSON.stringify([entry.kind,entry.id,entry.revision,group])} type="button" role="option" id={listId+"-"+at} aria-selected={at===selected} disabled={opening} tabIndex={-1} title={group+"/"+entry.title} onMouseDown={event=>event.preventDefault()} onMouseMove={()=>{if(at!==selected)setIndex(at);}} onClick={()=>void choose(entry)}><Icon name={entry.kind==="resource"?"layers":"file"} size={14}/><span className="content-quick-open-title">{entry.title}</span><span className="content-quick-open-group">{group}</span></button>)}
      {!rows.length&&!loading&&!errors.length&&<p className="content-quick-open-empty" role="status">{query.trim()?"没有匹配的内容。":"暂无文稿和资料。"}</p>}
      {matches.length>rows.length&&<p className="content-quick-open-limit" role="status">显示前200项，输入名称继续筛选</p>}
    </div>
    {error&&<p className="content-quick-open-error" role="alert">{error}</p>}
    <footer><kbd>Enter</kbd><span>打开</span><kbd>Esc</kbd><span>关闭</span><kbd>↑↓</kbd><span>选择</span></footer>
    <span className="content-quick-open-count" aria-live="polite">{query.trim()?`找到${matches.length}项内容`:""}</span>
  </dialog>;
}
