import React,{useEffect,useId,useLayoutEffect,useRef,useState} from "react";
import {Icon,IconButton} from "@hetu/workbench-ui";
import {AgentProviderIcon} from "./agent-provider-icons.tsx";
import {engineTitle} from "./agent-launch-picker.tsx";
import type {AgentNativeHistoryInput,AgentNativeHistoryPage} from "../shared/agent-native-history.ts";
import "./agent-session-history.css";
import {normalizeSearch as normalized,searchTerms,matchPreview} from "./session-search.ts";

export type AgentHistoryEntry={session_id:string;title:string;client?:string;surface?:string;state?:string;updated_at?:string;preview?:string;model?:string;native_ref?:string;cwd?:string};
export type AgentHistoryClient={read():Promise<AgentHistoryEntry[]>;open(id:string):Promise<void>;native?:{read(input:AgentNativeHistoryInput):Promise<AgentNativeHistoryPage>;open(reference:string):Promise<void>}};
export type AgentHistoryTrigger={show(query:string,origin:HTMLElement|null):void};
const status:Record<string,string>={idle:"未连接",ready:"已连接",running:"运行中",stopped:"已停止",starting:"连接中",switching:"切换中",stopping:"停止中",disconnected:"已断开",uncertain:"待核对",failed:"连接失败"};
const date=(value?:string)=>value&&Number.isFinite(Date.parse(value))?new Intl.DateTimeFormat("zh-CN",{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"}).format(new Date(value)):"";

/** 历史弹窗归窗格，切换执行端后仍等待原打开动作完成。 */
export function useAgentSessionHistory(client:AgentHistoryClient,sourceId:string|undefined,initialEngine:string,scopeLabel:string,visible:boolean){
 const [request,setRequest]=useState<{query:string;origin:HTMLElement|null;sourceId?:string;engine:string;scopeLabel:string;id:string}>();
 useEffect(()=>{if(!visible)setRequest(undefined);},[visible]);
 return {trigger:{show:(query:string,origin:HTMLElement|null)=>setRequest({query,origin,sourceId,engine:initialEngine,scopeLabel,id:crypto.randomUUID()})},dialog:visible&&request?<AgentSessionHistory key={request.id} client={client} initialQuery={request.query} initialEngine={request.engine} sourceId={request.sourceId} scopeLabel={request.scopeLabel} origin={request.origin} onClose={()=>setRequest(undefined)}/>:null};
}

/** 只读取所属目录；打开沿原窗格，不复制会话、线程或执行配置。 */
export function AgentSessionHistory({client,initialQuery,initialEngine,sourceId,scopeLabel,origin,onClose}:{client:AgentHistoryClient;initialQuery:string;initialEngine?:string;sourceId?:string;scopeLabel:string;origin:HTMLElement|null;onClose():void}){
 const dialog=useRef<HTMLDialogElement>(null),input=useRef<HTMLInputElement>(null),current=useRef(client);current.current=client;
 const live=useRef(false),reads=useRef(0),opening=useRef(false),destination=useRef(false);
 const [entries,setEntries]=useState<AgentHistoryEntry[]>([]),[query,setQuery]=useState(initialQuery),[engine,setEngine]=useState(initialEngine??""),[selected,setSelected]=useState(0),[loading,setLoading]=useState(true),[pending,setPending]=useState<string>(),[error,setError]=useState("");
 const [source,setSource]=useState("registered"),[nextCursor,setNextCursor]=useState<string|null>(null);
 const listId=useId(),engines=[...new Set(entries.map(row=>row.client??"codex"))],filter=engines.includes(engine)?engine:"";
 const terms=searchTerms(query),rows=source==="native"?entries:entries.filter(row=>{
  if(filter&&(row.client??"codex")!==filter)return false;
  const text=normalized([row.title,row.preview,engineTitle(row.client??"codex")].join(" "));
  return terms.every(term=>text.includes(term));
 }),index=Math.min(selected,Math.max(0,rows.length-1));
 const read=async(cursor?:string)=>{const ticket=++reads.current;setLoading(true);setError("");try{
  const page=source==="native"?await current.current.native!.read({query,...(cursor?{cursor}:{}),limit:32}):undefined;
  const value:AgentHistoryEntry[]=page?page.entries.map(row=>({...row,session_id:"native:"+row.native_ref})):await current.current.read();
  if(live.current&&ticket===reads.current){setEntries(previous=>cursor?[...previous,...value.filter(row=>!previous.some(old=>old.session_id===row.session_id))]:value);setNextCursor(page?.next_cursor??null);if(!cursor)setSelected(0);}
 }catch(error){if(live.current&&ticket===reads.current)setError((error as Error).message);}finally{if(live.current&&ticket===reads.current)setLoading(false);}};
 useLayoutEffect(()=>{live.current=true;dialog.current?.showModal();input.current?.focus();return()=>{live.current=false;reads.current++;dialog.current?.close();if(!destination.current&&origin?.isConnected&&origin.checkVisibility())origin.focus({preventScroll:true});};},[]);
 useEffect(()=>{setEntries([]);setNextCursor(null);setLoading(true);const timer=setTimeout(()=>void read(),source==="native"?180:0);return()=>{clearTimeout(timer);reads.current++;};},[source,source==="native"?query:undefined]);
 useEffect(()=>{document.getElementById(listId+"-"+index)?.scrollIntoView({block:"nearest"});},[index,query,engine,listId]);
 const close=()=>{if(!opening.current)onClose();};
 const choose=async(row:AgentHistoryEntry)=>{
  if(opening.current)return;opening.current=true;setPending(row.session_id);setError("");
  try{if(row.native_ref)await current.current.native!.open(row.native_ref);else await current.current.open(row.session_id);if(live.current){
    const workspace=dialog.current?.closest(".execution-pane-workspace,.bot-workspace");destination.current=true;dialog.current?.close();onClose();
    // 先关闭模态层，再把输入交回实际目标窗格，停止后重连也沿同一入口。
    requestAnimationFrame(()=>{if(document.querySelector("dialog[open]"))return;[...workspace?.querySelectorAll<HTMLElement>('.execution-pane[data-active="true"] .xterm-helper-textarea,.execution-pane[data-active="true"] .agent-prompt-editor')??[]].find(node=>node.checkVisibility({visibilityProperty:true})&&!node.closest("[inert]"))?.focus({preventScroll:true});});
  }}
  catch(error){if(live.current){setError((error as Error).message);input.current?.focus({preventScroll:true});}}
  finally{opening.current=false;if(live.current)setPending(undefined);}
 };
 const escape=()=>{if(query){setQuery("");setSelected(0);input.current?.focus();}else close();};
 return <dialog ref={dialog} className="agent-session-history" aria-label="会话历史" data-chat-keyboard-owner onCancel={event=>{event.preventDefault();escape();}} onKeyDown={event=>{
  if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229)return;
  if(event.key==="Escape"){event.preventDefault();event.stopPropagation();escape();}
 }}>
  <header><div><strong>会话历史</strong><span title={scopeLabel}>{scopeLabel}</span></div><IconButton icon="refresh" label="刷新会话历史" disabled={loading||!!pending} onClick={()=>void read()}/><IconButton icon="close" label="关闭会话历史" disabled={!!pending} onClick={close}/></header>
  <div className="agent-history-search"><Icon name="search" size={14}/><input ref={input} role="combobox" aria-label="搜索会话历史" placeholder="搜索会话…" spellCheck={false} aria-autocomplete="list" aria-expanded={rows.length>0} aria-controls={listId} aria-activedescendant={rows.length?listId+"-"+index:undefined} value={query} onChange={event=>{setQuery(event.target.value);setSelected(0);}} onKeyDown={event=>{
   if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229||pending||loading)return;
   if(event.key==="ArrowDown"||event.key==="ArrowUp"){event.preventDefault();setSelected((index+(event.key==="ArrowDown"?1:-1)+rows.length)%Math.max(1,rows.length));}
   if(event.key==="Enter"){event.preventDefault();if(rows[index]&&!event.repeat)void choose(rows[index]);}
  }}/>{query&&<IconButton icon="close" label="清除历史搜索" onClick={()=>{setQuery("");setSelected(0);input.current?.focus();}}/>}</div>
  <div className="agent-history-filter">{client.native&&<label>来源<select aria-label="历史会话来源" value={source} disabled={!!pending} onChange={event=>{setSource(event.target.value);setSelected(0);setError("");}}><option value="registered">当前范围</option><option value="native">本机 Codex</option></select></label>}<label>引擎<select aria-label="历史会话引擎" value={filter} disabled={loading||!!pending||source==="native"} onChange={event=>{setEngine(event.target.value);setSelected(0);}}><option value="">全部</option>{engines.map(id=><option key={id} value={id}>{engineTitle(id)}</option>)}</select></label><span role="status" aria-live="polite">{loading?"读取中":`${rows.length} 项会话`}</span></div>
  <div className="agent-history-list" role="listbox" id={listId} aria-label="会话历史结果" aria-busy={loading||!!pending}>
   {rows.map((row,at)=><button type="button" role="option" key={row.session_id} id={listId+"-"+at} aria-selected={index===at} disabled={!!pending||loading} tabIndex={-1} onMouseDown={event=>event.preventDefault()} onMouseMove={event=>{if(event.movementX||event.movementY)setSelected(at);}} onClick={()=>void choose(row)}><strong>{row.title}</strong><span className="agent-history-preview">{matchPreview(row.preview,terms)||"暂无对话预览"}</span><span className="agent-history-metadata"><AgentProviderIcon client={row.client??"codex"} size={14}/><span>{engineTitle(row.client??"codex")}</span><time dateTime={row.updated_at}>{date(row.updated_at)}</time>{row.model&&<span title={row.model}>{row.model}</span>}</span><span className="agent-history-state"><span className="agent-history-state-label">{pending===row.session_id?"正在打开…":status[row.state??""]??""}</span>{row.session_id===sourceId&&<span>当前会话</span>}{row.cwd&&<span title={row.cwd}>{row.cwd}</span>}</span></button>)}
   {!rows.length&&<p role="status">{loading?"正在读取会话…":error?"会话目录暂不可用。":query.trim()?"没有匹配的会话。":"暂无会话。"}</p>}
  </div>
  {nextCursor&&(entries.length>=512?<p role="status">已显示前 512 项，请缩小搜索范围。</p>:<button className="agent-history-more" type="button" disabled={loading||!!pending} onClick={()=>void read(nextCursor)}>读取更多会话</button>)}
  {error&&<p className="agent-history-error" role="alert">{error}<button type="button" disabled={loading||!!pending} onClick={()=>void read()}>重新读取</button></p>}
  <footer><span><kbd>↑</kbd><kbd>↓</kbd>选择</span><span><kbd>↵</kbd>打开</span></footer>
 </dialog>;
}
