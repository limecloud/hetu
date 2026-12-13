import React,{useCallback,useEffect,useLayoutEffect,useRef,useState} from "react";
import ReactMarkdown from "react-markdown";
import {agentMarkdownPlugins} from "./agent-markdown.ts";
import type {BotHomeFile} from "../shared/bot-home.ts";
import {desktop} from "./bridge.ts";
import {registerBotSettingsGuard} from "./bot-name-inline.tsx";
import {navigateBotHomeTabs,readBotHomeFile,useBotHomeClient} from "./bot-home-client.ts";
import "./bot-home.css";
import {IconButton} from "@hetu/workbench-ui";
import {locationOffset,type TerminalFileLocation} from "./terminal-file-location.ts";

type EditorState={base?:BotHomeFile;current?:BotHomeFile;draft:string;reading:boolean;error:string};
const same=(a?:BotHomeFile,b?:BotHomeFile)=>JSON.stringify(a?.file_ref)===JSON.stringify(b?.file_ref)&&JSON.stringify(a?.bot_ref)===JSON.stringify(b?.bot_ref);
export function BotHomeDocument({botId,path,revision,onEditing,onBack,workspace=false,registerFlush,focusOnLoad=true,location}:{botId:string;path:string;revision:string;onEditing?(editing:boolean):void;onBack?():void;workspace?:boolean;registerFlush?(check:()=>Promise<void>):()=>void;focusOnLoad?:boolean;location?:TerminalFileLocation}){
 const [state,setState]=useState<EditorState>({draft:"",reading:true,error:""}),[mode,setMode]=useState<"read"|"edit">("read");
 const client=useBotHomeClient(),source=useRef(state),live=useRef(true),ticket=useRef(0),focusWhenReady=useRef(false),editor=useRef<HTMLTextAreaElement>(null),pendingSave=useRef<Promise<void>>(),saveAction=useRef<()=>Promise<void>>();source.current=state;
 const update=useCallback((change:(state:EditorState)=>EditorState)=>{const next=change(source.current);source.current=next;if(live.current)setState(next);},[]);
 const reload=useCallback(async()=>{
  const epoch=++ticket.current;update(value=>({...value,reading:true}));
  try{const value=await readBotHomeFile(botId,path);if(!live.current||epoch!==ticket.current)return;
   const initial=!source.current.base;update(state=>{const clean=!state.base||state.draft===state.base.content||state.draft===value.content;return {...state,current:value,...(clean?{base:value,draft:value.content}:{}),reading:false,error:""};});
   if(initial){const editing=workspace||!value.content.trim();setMode(editing?"edit":"read");if(editing&&focusOnLoad)focusWhenReady.current=true;}
  }catch(error){if(live.current&&epoch===ticket.current)update(value=>({...value,reading:false,error:(error as Error).message}));}
 },[botId,path,update,workspace,focusOnLoad]);
 useEffect(()=>{live.current=true;void reload();return()=>{live.current=false;ticket.current++;};},[reload,revision]);
 const conflict=!!state.base&&!!state.current&&!same(state.base,state.current)&&state.draft!==state.base.content;
 const dirty=!!state.base&&state.draft!==state.base.content;
 const flush=useCallback(async()=>{
  if(pendingSave.current){await pendingSave.current;return saveAction.current?.();}
  const current=source.current;if(!current.base||current.draft===current.base.content)return;
  if(client.pending)throw Error("原Bot资料操作仍待核对，请先查询原操作。");
  if(current.current&&!same(current.base,current.current))throw Error("资料已另处保存，请先选择保留哪份编辑。");
  if(current.base.read_only)throw Error("归档Bot资料保持只读。");
  const base=current.base,text=current.draft;
  const promise=(async()=>{
   try{const receipt=await client.write({method:"home_write",expected_ref:base.bot_ref,expected_file_ref:base.file_ref,content:text});
    const saved=await readBotHomeFile(botId,path,receipt.file_ref),current=await readBotHomeFile(botId,path);if(!live.current)return;++ticket.current;update(value=>({...value,base:value.draft===saved.content?current:saved,current,...(value.draft===saved.content?{draft:current.content}:{}),reading:false,error:""}));
   }catch(error){if(live.current){update(value=>({...value,error:(error as Error).message}));await reload();}throw error;}
   finally{pendingSave.current=undefined;}
  })();pendingSave.current=promise;await promise;
 },[botId,path,client.pending,client.write,reload,update]);saveAction.current=flush;
 useEffect(()=>{const check=async()=>{await saveAction.current?.();if(source.current.base&&source.current.draft!==source.current.base.content)await saveAction.current?.();};const release=registerBotSettingsGuard(check),close=desktop.onBeforeClose?.(check),pane=registerFlush?.(check);return()=>{release();close?.();pane?.();};},[registerFlush]);
 useEffect(()=>{onEditing?.(dirty||client.busy||!!client.pending);return()=>onEditing?.(false);},[dirty,client.busy,client.pending,onEditing]);
 const focusEditor=()=>{const node=editor.current;if(focusWhenReady.current&&node?.checkVisibility({visibilityProperty:true})&&!node.closest("[inert]")){focusWhenReady.current=false;node.focus({preventScroll:true});}};
 useLayoutEffect(focusEditor);
 const positioned=useRef<TerminalFileLocation>();
 useLayoutEffect(()=>{
  if(!location||positioned.current===location||!state.base||state.reading)return;
  if(mode!=="edit"){setMode("edit");return;}
  const node=editor.current;
  if(!node)return;
  const frame=requestAnimationFrame(()=>{
   if(!node.checkVisibility({visibilityProperty:true})||node.closest("[inert]"))return;
   positioned.current=location;
   const offset=locationOffset(node.value,location);
   if(offset===undefined){update(value=>({...value,error:"指定行列超出资料范围。"}));return;}
   node.focus();node.setSelectionRange(offset,offset);
   node.scrollTop=(location.line-1)*parseFloat(getComputedStyle(node).lineHeight)-node.clientHeight/2;
  });
  return ()=>cancelAnimationFrame(frame);
 },[location,mode,state.base,state.reading,update]);
 const enterEdit=(event?:React.MouseEvent<HTMLButtonElement>)=>{if(!event||event.detail>0)focusWhenReady.current=true;setMode("edit");requestAnimationFrame(focusEditor);};
 const enterRead=async()=>{try{await flush();setMode("read");}catch{setMode("edit");}};
 const keepMine=async()=>{if(!source.current.current)return;update(value=>({...value,base:value.current,error:""}));try{await saveAction.current?.();}catch{}};
 const useCurrent=()=>{if(!source.current.current)return;update(value=>({...value,base:value.current,draft:value.current!.content,error:""}));client.setError("");};
 const recover=async(continueOriginal:boolean)=>{try{const receipt=await client.recover(continueOriginal);if(receipt?.file_ref?.bot_id===botId&&receipt.file_ref.path===path){const saved=await readBotHomeFile(botId,path,receipt.file_ref);update(value=>({...value,base:saved}));}await reload();}catch{}};
 const openAsFile=async()=>{try{await flush();await desktop.settings("bots",{method:"home_open",bot_id:botId,path});}catch(error){update(value=>({...value,error:(error as Error).message}));}};
 useEffect(()=>{const refresh=()=>{void reload();};window.addEventListener("focus",refresh);return()=>window.removeEventListener("focus",refresh);},[reload]);
 const header=mode==="read"&&!conflict?state.draft.match(/^\uFEFF?(---|\+\+\+)\r?\n(?:[^\n]*\n)*?\1(?:\r?\n|$)/)?.[0]:undefined;
 return <section className="bot-home-document" aria-label={path==="SOUL.md"?"Bot 灵魂":"Bot 主题文稿"} aria-busy={state.reading||client.busy} data-chat-keyboard-owner onKeyDown={event=>{
  if(event.key!=="Escape"||event.nativeEvent.isComposing||event.nativeEvent.keyCode===229)return;
  if(mode==="edit"||dirty||client.pending){event.preventDefault();event.stopPropagation();if(!conflict&&!client.pending)void enterRead();}
 }}>
  {onBack&&<button type="button" className="bot-home-back" onClick={()=>void flush().then(onBack).catch(error=>update(value=>({...value,error:error.message})))}>返回记忆</button>}
  {!state.base?<><p role={state.error?"alert":"status"}>{state.error||"正在读取资料…"}</p>{state.error&&<button type="button" onClick={()=>void reload()}>重新读取资料</button>}</>:<>
   {conflict&&<div className="bot-home-conflict" role="alert"><p>此文稿已另处保存。当前编辑已保留。</p><button type="button" disabled={client.busy||!!client.pending} onClick={useCurrent}>使用当前版本</button><button type="button" disabled={client.busy||!!client.pending} onClick={()=>void keepMine()}>保留我的编辑</button></div>}
   <div className="bot-home-paper" data-mode={conflict?"edit":mode}>
    <header><code>{path}</code>{!workspace&&<IconButton icon="external-link" label="作为文件打开" disabled={client.busy||!!client.pending} onClick={()=>void openAsFile()}/>}<span className="bot-home-save-state" role="status">{client.busy?"正在保存…":client.pending?"结果待核对":dirty?"未保存":"已保存"}</span><div role="tablist" aria-label="文稿显示方式" onKeyDown={navigateBotHomeTabs}><button type="button" role="tab" tabIndex={!conflict&&mode==="read"?0:-1} aria-selected={!conflict&&mode==="read"} disabled={conflict} onClick={()=>void enterRead()}>阅读</button><button type="button" role="tab" tabIndex={conflict||mode==="edit"?0:-1} aria-selected={conflict||mode==="edit"} disabled={state.base.read_only} onClick={enterEdit}>编辑</button></div></header>
    {conflict||mode==="edit"?<textarea ref={editor} aria-label={path==="SOUL.md"?"Bot 灵魂文稿":"主题笔记文稿"} value={state.draft} readOnly={state.base.read_only||!!client.pending} spellCheck={false} onFocus={()=>void reload()} onChange={event=>update(value=>({...value,draft:event.target.value,error:""}))} onBlur={()=>{if(!conflict&&!client.pending)void flush().catch(()=>{});}}/>:<div className="bot-home-preview" tabIndex={0} onDoubleClick={()=>{if(!state.base?.read_only)enterEdit();}}>
     {header&&<details onDoubleClick={event=>event.stopPropagation()}><summary>文件头</summary><pre>{header}</pre></details>}
     <ReactMarkdown remarkPlugins={agentMarkdownPlugins} skipHtml components={{img:({alt})=><span>{alt||"图片"}</span>,a:({href,children})=>href&&/^https?:\/\//i.test(href)?<a href={href} onClick={event=>{event.preventDefault();void desktop.agentSession("open_link",{url:href}).catch(error=>update(value=>({...value,error:error.message})));}}>{children}</a>:<span>{children}</span>}}>{header?state.draft.slice(header.length):state.draft||"尚无内容。"}</ReactMarkdown></div>}
    <footer><span>{state.draft?state.draft.split(/\r?\n/).length:0} 行，{state.draft.trim()?state.draft.trim().split(/\s+/).length:0} 词</span>{mode==="read"&&!state.base.read_only&&<span>双击编辑</span>}</footer>
   </div>
  </>}
  {(state.base&&state.error||client.error)&&<p role="alert" className="bot-home-error">{state.error||client.error}</p>}
  {client.pending&&<div className="bot-home-recovery" role="status"><p>原Bot资料操作结果待核对{client.pending.bot_id!==botId?"，属于另一位Bot":""}。</p><button type="button" disabled={client.busy} onClick={()=>void recover(false)}>查询原资料操作</button><button type="button" disabled={client.busy} onClick={()=>void recover(true)}>继续原资料操作</button></div>}
 </section>;
}
