import React,{useCallback,useEffect,useRef,useState} from "react";
import {IconButton} from "@hetu/workbench-ui";
import type {BotHomeCatalog,BotHomeHistory,BotMemoryFact,BotMemoryFacts} from "../shared/bot-home.ts";
import {validBotHomePath} from "../shared/bot-home.ts";
import {desktop} from "./bridge.ts";
import {registerBotSettingsGuard} from "./bot-name-inline.tsx";
import {navigateBotHomeTabs,useBotHomeClient} from "./bot-home-client.ts";
import {BotHomeDocument} from "./bot-home-document.tsx";
import "./bot-home.css";

type MemoryState={catalog?:BotHomeCatalog;data?:BotMemoryFacts;history:BotHomeHistory[];historyRevision?:number;historyNext?:number|null;quick:string;editing?:BotMemoryFact;draft:string;reading:boolean;error:string};
const actor=(name:string|null)=>!name?"来源未记录":name==="author-settings"?"作者":name==="generic"?"外部 Agent":name;
function MemoryDiff({change}:{change:Pick<BotHomeHistory,"added"|"removed"|"added_count"|"removed_count">}){
 return <>{change.added.map((text,index)=><p key={"added"+index} data-change="added">＋ {text}</p>)}{change.removed.map((text,index)=><p key={"removed"+index} data-change="removed">− {text}</p>)}{change.added_count>change.added.length||change.removed_count>change.removed.length?<small>显示部分变更。原文保留在固定版本中。</small>:null}</>;
}
export function BotMemorySettings({botId,revision,onEditing,initialTab="facts",onBack}:{botId:string;revision:string;onEditing?(editing:boolean):void;initialTab?:"facts"|"history";onBack?():void}){
 const [state,setState]=useState<MemoryState>({history:[],quick:"",draft:"",reading:true,error:""}),[tab,setTab]=useState<"facts"|"history">(initialTab),[topic,setTopic]=useState<string>(),[topicName,setTopicName]=useState<string>();
 const source=useRef(state),live=useRef(true),ticket=useRef(0),working=useRef<Promise<void>>(),flushAction=useRef<()=>Promise<void>>(),quick=useRef<HTMLInputElement>(null),topicTrigger=useRef<HTMLButtonElement>(null),client=useBotHomeClient();source.current=state;
 const update=useCallback((fn:(state:MemoryState)=>MemoryState)=>{const value=fn(source.current);source.current=value;if(live.current)setState(value);},[]);
 const load=useCallback(async()=>{
  const epoch=++ticket.current;update(value=>({...value,reading:true}));
  try{
   const [catalog,first]:[BotHomeCatalog,BotMemoryFacts]=await Promise.all([desktop.settings("bots",{method:"home_list",bot_id:botId}),desktop.settings("bots",{method:"memory_facts",bot_id:botId,limit:64})]);
   let page=first;const facts=[...first.facts];while(page.next_offset!==null){page=await desktop.settings("bots",{method:"memory_facts",bot_id:botId,file_ref:first.file_ref,offset:page.next_offset,limit:64});if(JSON.stringify(page.file_ref)!==JSON.stringify(first.file_ref))throw Error("原记忆版本在读取期间发生变化。");facts.push(...page.facts);}
   if(live.current&&epoch===ticket.current)update(value=>({...value,catalog,data:{...first,facts,next_offset:null},reading:false,error:""}));
  }catch(error){if(live.current&&epoch===ticket.current)update(value=>({...value,reading:false,error:(error as Error).message}));}
 },[botId,update]);
 const history=useCallback(async(more=false)=>{
  const current=source.current;update(value=>({...value,reading:true}));const epoch=++ticket.current;
  try{const value=await desktop.settings("bots",{method:"home_history",bot_id:botId,path:"MEMORY.md",limit:16,...(more?{offset:current.historyNext,expected_home_revision:current.historyRevision}:{})});if(live.current&&epoch===ticket.current)update(state=>({...state,history:more?[...state.history,...value.history]:value.history,historyRevision:value.home_revision,historyNext:value.next_offset,reading:false,error:""}));}
  catch(error){if(live.current&&epoch===ticket.current)update(value=>({...value,reading:false,error:(error as Error).message}));}
 },[botId,update]);
 useEffect(()=>{live.current=true;void load().then(()=>{if(initialTab==="history"&&live.current)return history();});return()=>{live.current=false;ticket.current++;};},[load,history,initialTab,revision]);
 const mutate=useCallback(async(input:Record<string,any>|(()=>Promise<Record<string,any>>),after?:()=>void)=>{
  if(working.current)return working.current;
  const promise=(async()=>{try{let fixed=input;if(typeof fixed==="function"){update(value=>({...value,reading:true}));fixed=await fixed();if(!live.current)throw Error("已离开原Bot，没有继续写入。");}await client.write(fixed,()=>{if(live.current)after?.();});await load();}
   catch(error){if(live.current)update(value=>({...value,error:(error as Error).message}));throw error;}
   finally{working.current=undefined;if(live.current)update(value=>({...value,reading:false}));}})();working.current=promise;return promise;
 },[client.write,load,update]);
 const edit=useCallback(async(fact:BotMemoryFact|undefined,text:string)=>{
  const current=source.current;if(!current.catalog||!current.data||!text.trim())return;
  await mutate({method:"memory_edit",expected_ref:current.catalog.bot_ref,expected_file_ref:current.data.file_ref,...(fact?{fact_ref:fact.fact_ref}:{}),text},()=>update(value=>fact?{...value,editing:undefined,draft:""}:{...value,quick:value.quick===text?"":value.quick}));
 },[mutate,update]);
 const flush=useCallback(async()=>{
  if(working.current)await working.current;
  const current=source.current;
  if(client.pending)throw Error("原Bot资料操作仍待核对。");
  if(current.editing&&current.draft!==current.editing.text){if(!current.draft.trim())throw Error("记忆内容为空，请填写或取消编辑。");await edit(current.editing,current.draft);}
  if(source.current.quick.trim())await edit(undefined,source.current.quick);
  if(topicName!==undefined&&topicName.trim())throw Error("请先打开或取消主题笔记。");
 },[client.pending,edit,topicName]);flushAction.current=flush;
 useEffect(()=>{const check=async()=>{await flushAction.current?.();};const release=registerBotSettingsGuard(check),close=desktop.onBeforeClose?.(check);return()=>{release();close?.();};},[]);
 const dirty=!!state.quick.trim()||!!state.editing&&state.draft!==state.editing.text||!!topicName?.trim();
 useEffect(()=>{if(!topic)onEditing?.(dirty||client.busy||!!client.pending);return()=>{if(!topic)onEditing?.(false);};},[dirty,client.busy,client.pending,topic,onEditing]);
 const changeTab=async(next:"facts"|"history")=>{try{await flush();setTab(next);if(next==="history")await history();else await load();}catch(error){update(value=>({...value,error:(error as Error).message}));}};
 const forget=async(fact:BotMemoryFact)=>{const current=source.current;if(!current.catalog||!current.data)return;try{await mutate({method:"memory_forget",expected_ref:current.catalog.bot_ref,expected_file_ref:current.data.file_ref,fact_ref:fact.fact_ref});}catch{}};
 const undo=async(record:BotHomeHistory)=>{try{await mutate(async()=>{const current=await desktop.settings("bots",{method:"home_get",bot_id:botId,path:"MEMORY.md",limit:1});return {method:"memory_undo",expected_ref:current.bot_ref,expected_file_ref:current.file_ref,history_id:record.history_id};});await history();}catch{}};
 const recover=async(continueOriginal:boolean)=>{try{await client.recover(continueOriginal);await load();if(tab==="history")await history();}catch{}};
 const openTopic=async(path:string)=>{try{await flush();setTopic(path);}catch(error){update(value=>({...value,error:(error as Error).message}));}};
 const openAsFile=async()=>{try{await flush();await desktop.settings("bots",{method:"home_open",bot_id:botId,path:"MEMORY.md"});}catch(error){update(value=>({...value,error:(error as Error).message}));}};
 const archive=async(file:BotHomeCatalog["files"][number])=>{if(!state.catalog)return;try{await mutate({method:"home_archive",expected_ref:state.catalog.bot_ref,expected_file_ref:file.file_ref});}catch{}};
 const cancelTopic=()=>{setTopicName(undefined);requestAnimationFrame(()=>topicTrigger.current?.focus());};
 const readonly=state.catalog?.read_only||!!client.pending,busy=client.busy||state.reading;
 const matches=state.data?.facts.filter(fact=>fact.fact_ref.sha256===state.editing?.fact_ref.sha256)??[];
 const edited=matches.find(fact=>fact.line===state.editing?.line)??(matches.length===1?matches[0]:undefined);
 const openEdit=async(fact:BotMemoryFact)=>{try{await flush();update(value=>({...value,editing:fact,draft:fact.text}));}catch(error){update(value=>({...value,error:(error as Error).message}));}};
 const editor=<div className="bot-memory-editor"><textarea autoFocus aria-label="改写记忆" value={state.draft} readOnly={busy||readonly} onChange={event=>update(value=>({...value,draft:event.target.value}))} onKeyDown={event=>{if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229)return;if(event.key==="Enter"&&!event.shiftKey){event.preventDefault();void edit(state.editing,state.draft).catch(()=>{});}else if(event.key==="Escape"){event.preventDefault();event.stopPropagation();update(value=>({...value,editing:undefined,draft:""}));}}}/><footer><button type="button" disabled={busy} onClick={()=>update(value=>({...value,editing:undefined,draft:""}))}>取消</button><button type="button" disabled={busy||readonly||!state.draft.trim()} onClick={()=>void edit(state.editing,state.draft).catch(()=>{})}>保存</button></footer></div>;
 useEffect(()=>{const refresh=()=>{void (tab==="history"?history():load());};window.addEventListener("focus",refresh);return()=>window.removeEventListener("focus",refresh);},[tab,history,load]);
 if(topic)return <BotHomeDocument key={topic} botId={botId} path={topic} revision={revision} onEditing={onEditing} onBack={()=>{setTopic(undefined);void load();}}/>;
 return <section className="bot-memory-settings" aria-label="Bot 记忆" aria-busy={busy} data-chat-keyboard-owner>
  {onBack&&<button type="button" className="bot-upkeep-review-back" onClick={()=>void flush().then(onBack).catch(error=>update(value=>({...value,error:error.message})))}>返回记忆整理</button>}
  <div className="bot-memory-tabs" role="tablist" aria-label="记忆分类" onKeyDown={navigateBotHomeTabs}>{(["facts","history"]as const).map(value=><button key={value} type="button" role="tab" tabIndex={tab===value?0:-1} aria-selected={tab===value} onClick={()=>void changeTab(value)}>{value==="facts"?"已记住":"历史"}{value==="facts"&&!!state.data?.total&&<span className="bot-memory-count">{state.data.total}</span>}</button>)}</div>
  {tab==="facts"?<>
   <form className="bot-memory-add" onSubmit={event=>{event.preventDefault();void edit(undefined,source.current.quick).then(()=>quick.current?.focus()).catch(()=>{});}}><span aria-hidden>＋</span><input ref={quick} aria-label="添加记忆" placeholder="记住新的内容…" value={state.quick} readOnly={busy||readonly} onChange={event=>update(value=>({...value,quick:event.target.value}))} onKeyDown={event=>{if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229){if(event.key==="Enter")event.preventDefault();return;}if(event.key==="Escape"&&state.quick){event.preventDefault();event.stopPropagation();update(value=>({...value,quick:""}));event.currentTarget.blur();}}}/>{!!state.quick.trim()&&<button type="submit" disabled={busy||readonly}>保存</button>}</form>
   <header className="bot-memory-heading"><code>MEMORY.md</code><IconButton icon="external-link" label="作为文件打开" disabled={busy||!!client.pending} onClick={()=>void openAsFile()}/>{state.data&&<span><span>{state.data.line_count} / {state.data.loaded_line_cap} 行</span><progress aria-label="聊天记忆加载范围" max={state.data.loaded_line_cap} value={Math.min(state.data.line_count,state.data.loaded_line_cap)}/></span>}</header>
   {state.editing&&!edited&&editor}
   {state.reading&&!state.data?<p role="status">正在读取记忆…</p>:!state.data?null:!state.data.facts.length?<p className="bot-memory-note">还没有记忆。</p>:<ul className="bot-memory-list">{state.data.facts.map((fact,index)=><li className="bot-memory-fact" key={fact.line+":"+fact.fact_ref.sha256}>
    {edited===fact?editor:<><header><button type="button" className="bot-memory-fact-text" disabled={busy||readonly||!fact.text_complete} onClick={()=>void openEdit(fact)}>{fact.text}{!fact.text_complete&&"…"}</button><span className="bot-memory-fact-actions"><IconButton icon="pencil" label={`改写记忆 ${index+1}`} disabled={busy||readonly||!fact.text_complete} onClick={()=>void openEdit(fact)}/><IconButton icon="trash" label={`忘记记忆 ${index+1}`} disabled={busy||readonly||!!state.editing} onClick={()=>void forget(fact)}/></span></header>{(fact.date||fact.source)&&<small>{fact.date&&<time>{fact.date} </time>}{fact.source&&actor(fact.source)}</small>}{!fact.text_complete&&<button type="button" onClick={()=>void openTopic("MEMORY.md")}>打开完整文稿</button>}</>}
   </li>)}</ul>}
   {state.data&&<p className="bot-memory-note">聊天开始时最多加载前 {state.data.loaded_line_cap} 行。<button type="button" onClick={()=>void openTopic("MEMORY.md")}>打开文稿</button></p>}
   <h4>主题笔记</h4><ul className="bot-home-topics">{state.catalog?.files.filter(file=>file.file_ref.path.startsWith("memory/")&&!file.archived).map(file=><li key={file.file_ref.path}><header><button type="button" onClick={()=>void openTopic(file.file_ref.path)}>{file.file_ref.path.slice(7,-3)}</button><IconButton icon="archive" label={"归档主题 "+file.file_ref.path} disabled={busy||readonly} onClick={()=>void archive(file)}/></header></li>)}</ul>
   {topicName===undefined?<button ref={topicTrigger} type="button" disabled={busy||readonly} onClick={()=>void flush().then(()=>setTopicName("")).catch(error=>update(value=>({...value,error:error.message})))}>新建主题笔记</button>:<form className="bot-home-topic-create" onSubmit={event=>{event.preventDefault();if(!validBotHomePath("memory/"+topicName+".md"))return;const path="memory/"+topicName+".md";setTopicName(undefined);setTopic(path);}}><input autoFocus aria-label="主题名称" aria-invalid={!!topicName&&!validBotHomePath("memory/"+topicName+".md")} onKeyDown={event=>{if(event.key==="Enter"&&(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229))event.preventDefault();if(event.key==="Escape"&&!event.nativeEvent.isComposing&&event.nativeEvent.keyCode!==229){event.preventDefault();event.stopPropagation();cancelTopic();}}} value={topicName} onChange={event=>setTopicName(event.target.value)} placeholder="创作偏好"/><button type="button" onClick={cancelTopic}>取消</button><button disabled={!validBotHomePath("memory/"+topicName+".md")}>打开</button></form>}
  </>:<>
   {state.reading&&!state.history.length?<p role="status">正在读取历史…</p>:state.historyRevision===undefined?null:!state.history.length?<p className="bot-memory-note">还没有记忆变更。</p>:<ol className="bot-memory-history">{state.history.map(record=><li key={record.history_id}><header><small>{new Date(record.at).toLocaleString()} {actor(record.actor)}{record.kind==="undo"?" 撤销":record.kind==="memory_apply"?" 整理记忆":""}</small><button type="button" disabled={busy||readonly||!record.undoable} onClick={()=>void undo(record)}>撤销</button></header>{record.documents?<details className="bot-memory-group-diff"><summary>{record.documents.length} 份文稿</summary><ul>{record.documents.map(change=><li key={change.after_ref.path}><code>{change.after_ref.path}</code>{change.archived_after&&!change.archived_before&&<small> 已归档</small>}<MemoryDiff change={change}/></li>)}</ul></details>:<MemoryDiff change={record}/>}</li>)}</ol>}
   {state.historyNext!==null&&state.historyNext!==undefined&&<button type="button" disabled={busy} onClick={()=>void history(true)}>更多历史</button>}
  </>}
  {(state.error||client.error)&&<p className="bot-home-error" role="alert">{state.error||client.error}</p>}
  {(state.error||client.error)&&!client.pending&&<button type="button" disabled={busy} onClick={()=>void (tab==="history"?history():load())}>重新读取记忆</button>}
  {client.pending&&<div className="bot-home-recovery" role="status"><p>原Bot资料操作结果待核对。</p><button type="button" disabled={client.busy} onClick={()=>void recover(false)}>查询原资料操作</button><button type="button" disabled={client.busy} onClick={()=>void recover(true)}>继续原资料操作</button></div>}
 </section>;
}
