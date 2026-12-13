import React, {useEffect, useLayoutEffect, useRef, useState} from "react";
import {sameWork, type WorkRef} from "@hetu/plugin-sdk";
import {Icon, IconButton} from "@hetu/workbench-ui";
import type {SessionSnapshot} from "../agent-session-contract.ts";
import {desktop, data,requestAgent} from "./bridge.ts";
import {readWorkContent} from "./work-content.ts";
import {ResourceBody} from "./resource-reading.tsx";
import {useObjectContextMenu} from "./text-context-menus.tsx";
import {restoreReadingState} from "./reading-state.ts";
import {viewStorage,documentSelectionKey} from "./view-storage.ts";
import {AgentPreviewTabs} from "./agent-preview-tabs.tsx";
import {ContentQuickOpen,contentIdentity,type ContentEntry as Entry,type ContentGroup as Group} from "./content-quick-open.tsx";
import {AgentDocument,type AgentDocumentRequest} from "./agent-document.tsx";
import {useWorkbench,type DocumentTools} from "./workbench.tsx";
import {createPortal} from "react-dom";
import {useExecutionDirectory} from "./execution-navigation.tsx";
import {useSessionView} from "./session-view.tsx";
import {executionViewStorage} from "./execution-view-storage.ts";
import {tabClosedTime,type PreviewTabNavigation} from "./execution-tab-navigation.tsx";
import {matchesShortcut,shortcutLabel} from "./workbench-shortcuts.ts";
import type {WorkTextMatch} from "./work-text-search.tsx";
import {TerminalWorkSearch,TerminalSearchResults} from "./terminal-work-search.tsx";
import type {PreviewPaneActions} from "./execution-pane-workspace.tsx";
import {createPreviewView, ExecutionPreviewOutlet, type PanePreviewTransfer, type WorkPreview as Preview} from "./execution-preview-portal.tsx";

type ClosedPreview={entry:Entry;index:number;at:number;pinned:boolean};
function savedClosedPreviews(key:string):ClosedPreview[]{
  try{const value=JSON.parse(executionViewStorage.getItem(key)??"[]");return Array.isArray(value)?value.filter(row=>row&&["document","resource"].includes(row.entry?.kind)&&["id","title"].every(key=>typeof row.entry[key]==="string"&&row.entry[key].length<=1000)&&(row.entry.kind==="resource"?Number.isSafeInteger(row.entry.revision)&&row.entry.revision>0:typeof row.entry.revision==="string"&&row.entry.revision.length<=1000)&&Number.isInteger(row.index)&&row.index>=0&&Number.isSafeInteger(row.at)&&row.at>0).slice(0,10):[];}catch{return [];}
}
const referenceType="application/x-hetu-work-reference";
const entryKey=(entry:Entry)=>JSON.stringify([entry.kind,entry.id,entry.kind==="document"&&!entry.fixed?"author":entry.revision]);
const fixedKey=(entry:Entry)=>JSON.stringify([entry.kind,entry.id,entry.revision,entry.kind==="document"&&!!entry.fixed]);
const dirtyViews=new Map<symbol,boolean>();

function readOpenPreviews(key: string) {
  const previews: Preview[] = [];
  const positions = new Map<string, number>();
  const seen = new Set<string>();
  let active: string | undefined;
  try {
    const saved = JSON.parse(executionViewStorage.getItem(key) ?? "null");
    if (Array.isArray(saved?.tabs)) {
      for (const row of saved.tabs.slice(0, 64)) {
        const value = row?.entry;
        if (!value || typeof value.id !== "string" || !value.id || value.id.length > 256
          || typeof value.title !== "string" || value.title.length > 1000) continue;
        const {kind,id,title,revision} = value;
        if (kind === "document" ? typeof revision !== "string" || revision.length > 256
          : kind !== "resource" || !Number.isSafeInteger(revision) || revision < 1) continue;
        const fixed = kind === "document" && value.fixed === true;
        if (fixed && (typeof row.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(row.sha256))) continue;
        const entry: Entry = {kind,id,title,revision,...(fixed ? {fixed:true} : {})};
        const tabId = entryKey(entry);
        if (seen.has(tabId)) continue;
        seen.add(tabId);
        if (Number.isFinite(row.position) && row.position >= 0) positions.set(tabId,row.position);
        previews.push({entry,text:"",format:"",pinned:row.pinned===true,restore:{},
          ...(fixed ? {reference:{document_id:id,revision_id:revision,sha256:row.sha256}} : {})});
      }
      if (seen.has(saved.active)) active = saved.active;
    }
  } catch { /* 无效视图记录不影响原文稿。 */ }
  return {previews,positions,active};
}

/** 只呈现Core正式内容；临时预览和目录状态不拥有作品数据。 */
export function AgentContent({work,snapshot,sessionTitle,children,notify,reviewTask,header,maximized=false,includeSessionTab=true,documentRequest,surfaceActive=true,sessionNavigation,sessionClosed=false,onOpenSession,beforeClose,viewKey="content",pane,transferRef,moveDisabled}:{work?:WorkRef;snapshot:SessionSnapshot;sessionTitle:string;children:React.ReactNode|((sessionVisible:boolean)=>React.ReactNode);notify(message:string):void;reviewTask?(id:string):void;header?(controls:React.ReactNode,preview:{active:boolean;onSession():void;navigation:PreviewTabNavigation}):React.ReactNode;maximized?:boolean;includeSessionTab?:boolean;documentRequest?:AgentDocumentRequest;surfaceActive?:boolean;sessionNavigation?:React.MutableRefObject<(()=>()=>void)|undefined>;sessionClosed?:boolean;onOpenSession?():Promise<SessionSnapshot>;viewKey?:string;beforeClose?:React.MutableRefObject<(()=>Promise<boolean>)|undefined>;pane:PreviewPaneActions;transferRef:React.MutableRefObject<PanePreviewTransfer|undefined>;moveDisabled?:boolean}) {
  const shell=useWorkbench();
  const agentSession=useSessionView();
  const dirtyOwner=useRef(Symbol()),closeResult=useRef<(closed:boolean)=>void>(),activeView=useRef(surfaceActive);activeView.current=surfaceActive;
  const beforeTabClose=useRef<()=>Promise<boolean>>();
  const reportDirty=async()=>{dirtyViews.set(dirtyOwner.current,[...dirty.current.values()].some(Boolean));await desktop.dirty([...dirtyViews.values()].some(Boolean));};
  useEffect(()=>()=>{dirtyViews.delete(dirtyOwner.current);void desktop.dirty([...dirtyViews.values()].some(Boolean));closeResult.current?.(false);},[]);
  const navigation=useExecutionDirectory(),directoryTarget=navigation?.directoryTarget;
  const [firstDocument,setFirstDocument]=useState<string>(),[groups,setGroups]=useState<Group[]>([]),[errors,setErrors]=useState<string[]>([]),[busy,setBusy]=useState(false);
  const [query,setQuery]=useState(""),[collapsed,setCollapsed]=useState<Set<string>>(new Set());
  const [visible,setVisible]=useState(()=>viewStorage.getItem("hetu-agent-directory-visible")!=="false"),[narrow,setNarrow]=useState(false),[overlay,setOverlay]=useState(false),[width,setWidth]=useState(()=>Math.max(220,Math.min(440,Number(viewStorage.getItem("hetu-agent-directory-width"))||350)));
  const workKey=work?JSON.stringify([work.workspace_id,work.kind,work.object_id]):"library";
  const openKey="hetu-execution-content-open:"+viewKey+":"+workKey;
  const [restored]=useState(()=>work?readOpenPreviews(openKey):{previews:[],positions:new Map<string,number>(),active:undefined});
  const [previews,setPreviews]=useState<Preview[]>(restored.previews),[active,setActive]=useState(restored.active);
  const [reading,setReading]=useState(false),[readError,setReadError]=useState("");
  const [requested,setRequested]=useState<Entry>();
  const [quickOpen,setQuickOpen]=useState(false),[recent,setRecent]=useState<string[]>([]);
  const tools=useRef(new Map<string,DocumentTools>()),dirty=useRef(new Map<string,boolean>()),[toolsVersion,setToolsVersion]=useState(0);
  const [closingDocuments,setClosingDocuments]=useState<string[]>(),[closingBusy,setClosingBusy]=useState(false),[closeError,setCloseError]=useState("");
  const closeDialog=useRef<HTMLDialogElement>(null),handledDocumentRequest=useRef<string>();
  const quickOpenActive=useRef(false);quickOpenActive.current=quickOpen;
  const historyKey="hetu-content-quick-open:"+workKey;
  const closedKey="hetu-execution-content-closed:"+viewKey+":"+workKey;
  const [closedPreviews,setClosedPreviews]=useState(()=>({key:closedKey,rows:savedClosedPreviews(closedKey)}));
  if(closedPreviews.key!==closedKey)setClosedPreviews({key:closedKey,rows:savedClosedPreviews(closedKey)});
  const currentScope=useRef(closedKey);currentScope.current=closedKey;
  useEffect(()=>{executionViewStorage.setItem(closedPreviews.key,JSON.stringify(closedPreviews.rows));},[closedPreviews]);
  const generation=useRef(0),readGeneration=useRef(0),current=useRef(snapshot);current.current=snapshot;
  const panel=useRef<HTMLDivElement>(null),drag=useRef<{x:number;width:number}>();
  const directoryElement=useRef<HTMLElement>(null);
  const cache=useRef(new Map<string,Preview>()),context=useObjectContextMenu(notify);
  const readingPanel=useRef<HTMLDivElement>(null),positions=useRef(restored.positions);
  const focusPreview=useRef<string>();
  const navigationFocus=useRef<string>();
  const lastPreview=useRef<string>();
  const locate=useRef<string>();
  const focusIntent=useRef(0),sessionFocus=useRef<number>();
  useEffect(()=>{const next=()=>{focusIntent.current++;};window.addEventListener("pointerdown",next,true);window.addEventListener("keydown",next,true);return()=>{window.removeEventListener("pointerdown",next,true);window.removeEventListener("keydown",next,true);};},[]);
  const selected=previews.find(item=>entryKey(item.entry)===active);
  if(active)lastPreview.current=active;
  const head=selected&&groups.flatMap(group=>group.entries).find(entry=>entry.kind===selected.entry.kind&&entry.id===selected.entry.id);
  const outdated=(entry:Entry)=>groups.some(group=>group.entries.some(current=>current.kind===entry.kind&&current.id===entry.id&&current.revision!==entry.revision));
  const authorDocument=selected?.entry.kind==="document"&&!selected.entry.fixed;
  const overlayMode=narrow||maximized;
  const directoryVisible=directoryTarget?navigation?.layer==="document":overlayMode?overlay:visible;
  const showDirectory=(show:boolean)=>{
    if(navigation){navigation.setLayer(show?"document":"project");if(show)navigation.revealDirectory.current?.();if(directoryTarget)return;}
    if(overlayMode)setOverlay(show);else setVisible(show);
    if(!show)requestAnimationFrame(()=>panel.current?.parentElement?.querySelector<HTMLButtonElement>('button[aria-label="作品目录"]')?.focus({preventScroll:true}));
  };
  useEffect(()=>{setOverlay(false);},[maximized]);
  useEffect(()=>{const element=panel.current;if(!element)return;const observer=new ResizeObserver(()=>setNarrow(element.clientWidth-width<600));observer.observe(element);return()=>observer.disconnect();},[width]);
  useEffect(()=>{viewStorage.setItem("hetu-agent-directory-width",String(width));},[width]);
  useEffect(()=>{viewStorage.setItem("hetu-agent-directory-visible",String(visible));},[visible]);
  useLayoutEffect(()=>{if(active&&readingPanel.current){readingPanel.current.scrollTop=positions.current.get(active)??0;if(focusPreview.current===active){focusPreview.current=undefined;readingPanel.current.focus({preventScroll:true});}}},[active,reading,selected?.restore]);
  useLayoutEffect(()=>{if(!surfaceActive||reading||!active||navigationFocus.current!==active)return;const target=panel.current?.querySelector<HTMLElement>(".agent-content-document:not([hidden]) .cm-content,.agent-content-reading");if(target?.checkVisibility({visibilityProperty:true})){navigationFocus.current=undefined;target.focus({preventScroll:true});}});
  useLayoutEffect(()=>{if(!locate.current||!directoryVisible)return;const row=[...directoryElement.current?.querySelectorAll<HTMLButtonElement>(".agent-content-entry")??[]].find(row=>row.dataset.entryId===locate.current);if(row?.checkVisibility({visibilityProperty:true})){row.scrollIntoView({block:"nearest"});row.focus({preventScroll:true});if(document.activeElement===row)locate.current=undefined;}});
  useLayoutEffect(()=>{
    if(sessionFocus.current===undefined)return;
    const restore=()=>{
      if(sessionFocus.current===undefined)return;
      if(focusIntent.current!==sessionFocus.current){sessionFocus.current=undefined;return;}
      if(!surfaceActive||active||panel.current?.closest(".codex-session")?.querySelector(".execution-tab-rename"))return;
      const target=[...panel.current?.querySelectorAll<HTMLElement>(".agent-chat-find input,.codex-terminal-search input,.xterm-helper-textarea,.agent-prompt-editor")??[]].find(node=>node.checkVisibility({visibilityProperty:true}));
      if(target){target.focus({preventScroll:true});if(document.activeElement===target)sessionFocus.current=undefined;}
    };
    restore();const frame=requestAnimationFrame(restore);return()=>cancelAnimationFrame(frame);
  });
  const remember=()=>{if(active&&readingPanel.current)positions.current.set(active,readingPanel.current.scrollTop);};
  const persistOpenPreviews=()=>{
    const tabs=previews.slice(0,64).map(({entry:{kind,id,title,revision,fixed},pinned,reference})=>({
      entry:{kind,id,title,revision,fixed},pinned,sha256:reference?.sha256,
      position:positions.current.get(entryKey({kind,id,title,revision,fixed})),
    }));
    executionViewStorage.setItem(openKey,JSON.stringify({active,tabs}));
  };
  const scrollSave=useRef<ReturnType<typeof setTimeout>>();
  const recordScroll=()=>{
    remember();
    clearTimeout(scrollSave.current);
    scrollSave.current=setTimeout(persistOpenPreviews,120);
  };
  useLayoutEffect(()=>{
    if(!work)return;
    persistOpenPreviews();
    const leaving=()=>{remember();persistOpenPreviews();};
    window.addEventListener("pagehide",leaving);
    return()=>{clearTimeout(scrollSave.current);window.removeEventListener("pagehide",leaving);};
  },[openKey,previews,active]);
  useEffect(()=>()=>{generation.current++;readGeneration.current++;},[]);
  useEffect(()=>{if(closingDocuments)closeDialog.current?.showModal();},[closingDocuments]);
  useEffect(()=>{
    if(!surfaceActive)return;
    const current=active?tools.current.get(active):undefined,unsaved=[...tools.current.entries()].find(([key])=>dirty.current.get(key));
    shell.setDocumentTools(unsaved?{...unsaved[1],dirty:true,readOnly:false}:current);
  },[toolsVersion,active,surfaceActive]);
  useEffect(()=>()=>{if(activeView.current)shell.setDocumentTools(undefined);},[]);
  useLayoutEffect(()=>{if(beforeClose)beforeClose.current=async()=>{const keys=[...dirty.current].filter(([,value])=>value).map(([key])=>key);if(!keys.length)return true;if(closeResult.current)return false;setCloseError("");setClosingDocuments(keys);return new Promise(resolve=>{closeResult.current=resolve;});};});
  useLayoutEffect(()=>{
    try{const value:unknown=JSON.parse(viewStorage.getItem(historyKey)??"[]");setRecent(Array.isArray(value)?value.filter((item):item is string=>typeof item==="string").slice(0,40):[]);}catch{setRecent([]);}
  },[workKey]);
  useEffect(()=>{
    const key=(event:KeyboardEvent)=>{
      if(!surfaceActive||!work||!panel.current?.checkVisibility({visibilityProperty:true})||panel.current.closest("[inert]")||document.querySelector("dialog[open]")||event.defaultPrevented||event.isComposing||event.keyCode===229||!matchesShortcut("workspace.quickOpen",event))return;
      event.preventDefault();setQuickOpen(true);
    };
    window.addEventListener("keydown",key,true);return()=>window.removeEventListener("keydown",key,true);
  },[workKey,surfaceActive]);
  async function load(){
    if(!work)return;
    const token=++generation.current;setBusy(true);setErrors([]);
    const selectionKey=documentSelectionKey(work),restored=restoreReadingState(work,selectionKey,selectionKey+":positions").catch(error=>{if(token===generation.current)notify("阅读位置未能恢复："+error.message);});
    const results=await Promise.allSettled([
      readWorkContent(work,{active:()=>token===generation.current,onSnapshot:value=>{void restored.then(()=>{if(token===generation.current)setFirstDocument(viewStorage.getItem(selectionKey)??(work.kind==="novel"?value.record.chapters?.[0]?.document_id:undefined));});}}).then(value=>value.groups.map(group=>({title:group.title,episode_id:group.episode_id,entries:group.documents.map(item=>({kind:"document" as const,id:item.document_id,revision:item.current_revision_id,title:group.episode_id?group.title:item.title}))}))),
      (async()=>{const entries:Entry[]=[];let cursor:string|undefined;do{if(token!==generation.current)return {title:"资料与素材",entries};const page=data(await desktop.resources("list",{cursor}));if(token!==generation.current)return {title:"资料与素材",entries};entries.push(...page.resources.map((item:any)=>({kind:"resource" as const,id:item.resource_id,revision:item.revision,title:item.title})));cursor=page.next_cursor??undefined;}while(cursor);return {title:"资料与素材",entries};})(),
    ]);
    await restored;if(token!==generation.current)return;
    const next:Group[]=[],failures:string[]=[];
    for(const [index,result] of results.entries())if(result.status==="fulfilled")next.push(...(Array.isArray(result.value)?result.value:[result.value]));else failures.push((index===0?"文稿":"资料")+"未能读取："+result.reason.message);
    setGroups(next);setErrors(failures);setBusy(false);
  }
  useEffect(()=>{void load();const changed=()=>{void load();};window.addEventListener("hetu:work-changed",changed);const un=desktop.onAgentSession(event=>{if(event.type==="notification"&&["turn/completed","results/verified"].includes(event.method)&&(event.work_ref?work&&sameWork(event.work_ref,work):event.session_id===current.current.session_id))changed();});return()=>{generation.current++;window.removeEventListener("hetu:work-changed",changed);un();};},[work?.workspace_id,work?.kind,work?.object_id]);
  useEffect(()=>{
    if(!documentRequest||handledDocumentRequest.current===documentRequest.request_id||!work||!sameWork(work,documentRequest.work_ref))return;
    const id=documentRequest.document_id??firstDocument,entry=groups.flatMap(group=>group.entries).find(entry=>entry.kind==="document"&&(id?entry.id===id:true));
    if(!entry&&(!id||documentRequest.reference))return;
    handledDocumentRequest.current=documentRequest.request_id;showDirectory(true);
    if(entry)void open(documentRequest.reference?{...entry,revision:documentRequest.reference.revision_id,fixed:true}:entry);
    else void openAuthorDocument(id!);
  },[documentRequest?.request_id,firstDocument,groups,workKey]);
  async function readPreview(entry: Entry, pinned: boolean, expectedSha?: string): Promise<Preview> {
    if (entry.kind === "document") {
      const value = data(await desktop.read("hetu.documents.get", {
        document_id:entry.id,...(entry.fixed?{revision_id:entry.revision}:{}),
      }));
      if (value.document.document_id!==entry.id || entry.fixed&&value.revision.revision_id!==entry.revision
        || expectedSha&&value.revision.sha256!==expectedSha) throw Error("文稿修订已有变化，请刷新目录。");
      if (work&&value.work_ref&&!sameWork(work,value.work_ref)) throw Error("文稿不属于当前作品。");
      if (entry.searchMatch&&value.revision.revision_id!==entry.searchMatch.revision_id) throw Error("搜索命中的修订已有变化，请重新查询。");
      if (!entry.fixed) entry={...entry,revision:value.revision.revision_id,title:value.document.title};
      return {entry,text:value.content,format:value.revision.source_format,pinned,
        ...(entry.fixed?{reference:{document_id:entry.id,revision_id:value.revision.revision_id,sha256:value.revision.sha256}}:{})};
    }
    const value=await desktop.resources("get",{resource_id:entry.id,revision:entry.revision});
    if(value.resource.resource_id!==entry.id||value.resource.revision!==entry.revision)throw Error("资料修订已有变化，请刷新目录。");
    return {entry,text:value.resource.body,format:"markdown",pinned};
  }
  const liveRestoration = useRef(false);
  async function restorePreview(slot: Preview) {
    try {
      const saved = await readPreview(slot.entry,slot.pinned,slot.reference?.sha256);
      if (!liveRestoration.current) return;
      const loaded = {...saved,view:saved.entry.kind==="document"?createPreviewView():undefined};
      setPreviews(previous=>previous.map(item=>item.restore===slot.restore?{...loaded,pinned:item.pinned}:item));
    } catch (error) {
      if (liveRestoration.current) setPreviews(previous=>previous.map(item=>item.restore===slot.restore
        ? {...item,restore:{error:(error as Error).message}} : item));
    }
  }
  useEffect(()=>{
    liveRestoration.current=true;
    for(const slot of restored.previews) void restorePreview(slot);
    return()=>{liveRestoration.current=false;};
  },[restored]);
  function retryPreview(slot: Preview) {
    const retry={...slot,restore:{}};
    setPreviews(previous=>previous.map(item=>item===slot?retry:item));
    void restorePreview(retry);
  }
  async function open(entry:Entry,pinned=false,accept?:()=>boolean):Promise<boolean>{
    const existing=previews.find(item=>entryKey(item.entry)===entryKey(entry));
    if(existing&&!existing.restore&&entry.kind==="document"&&!entry.fixed){
      if(entry.searchMatch){if(dirty.current.get(entryKey(existing.entry))||existing.entry.revision!==entry.searchMatch.revision_id)throw Error("目标文稿已有修改，请核对当前稿后重新查询。");setPreviews(items=>items.map(item=>item===existing?{...item,entry:{...item.entry,searchMatch:entry.searchMatch}}:item));}
      select(entryKey(existing.entry));if(pinned)pin(entryKey(existing.entry));return true;}
    if(!accept){remember();setRequested(entry);setActive(entryKey(entry));setReading(true);setReadError("");}
    const token=accept?readGeneration.current:++readGeneration.current,key=entryKey(entry),valid=()=>token===readGeneration.current&&(!accept||accept());
    try{
      const cacheKey=fixedKey(entry);let preview=entry.kind==="document"&&!entry.fixed&&!accept?undefined:cache.current.get(cacheKey);
      if(!preview){
        preview=await readPreview(entry,pinned,existing?.reference?.sha256);
        entry=preview.entry;
        if(!valid())return false;
        cache.current.set(fixedKey(preview.entry),preview);
        while(cache.current.size>12)cache.current.delete(cache.current.keys().next().value!);
      }
      if(!valid())return false;
      if(accept){remember();readGeneration.current++;focusPreview.current=key;setRequested(entry);setActive(key);setReading(false);setReadError("");}
      const loaded={...preview,pinned,view:preview.entry.kind==="document"?createPreviewView():undefined};
      setPreviews(previous=>{const existing=previous.find(item=>entryKey(item.entry)===key);return existing?previous.map(item=>item===existing?{...(item.restore?loaded:item),pinned:item.pinned||pinned}:item):[...previous.filter(item=>item.pinned||dirty.current.get(entryKey(item.entry))),loaded];});
      if(work&&entry.kind==="document"&&!entry.fixed)viewStorage.setItem(documentSelectionKey(work),entry.id);
      setRecent(previous=>{const identity=contentIdentity(entry),next=[identity,...previous.filter(value=>value!==identity)].slice(0,40);viewStorage.setItem(historyKey,JSON.stringify(next));return next;});
      return true;
    }catch(error){if(accept)throw error;if(valid())setReadError((error as Error).message);return false;}
    finally{if(!accept&&valid())setReading(false);}
  }
  function terminal(intent=focusIntent.current){remember();readGeneration.current++;sessionFocus.current=intent;setReading(false);setReadError("");setActive(undefined);}
  // 重连可继续完成；后来的文稿选择仍由内容Owner保有，迟到回执不抢回工作面。
  function prepareSessionSelection(){const token=readGeneration.current,scope=currentScope.current,intent=focusIntent.current;return()=>{if(token===readGeneration.current&&scope===currentScope.current)terminal(intent);};}
  useLayoutEffect(()=>{if(sessionNavigation)sessionNavigation.current=prepareSessionSelection;});
  function returnToSession(){const select=prepareSessionSelection();if(onOpenSession)void onOpenSession().then(select).catch(error=>notify(error.message));else select();}
  useLayoutEffect(()=>{
    if(!sessionClosed||active||!previews.length)return;
    const next=previews.find(item=>entryKey(item.entry)===lastPreview.current)??previews[previews.length-1],key=entryKey(next.entry);
    navigationFocus.current=key;select(key);
  },[sessionClosed,active,previews]);
  async function insert(entry:Entry){
    if(!work)throw Error("请先打开作品。");
    if(!current.current.session_id||current.current.placeholder)throw Error("请先创建Agent会话，再插入引用。");
    if(current.current.client==="shell")throw Error("请先打开Agent会话，再插入创作引用。");
    const selectSession=prepareSessionSelection(),fixed=onOpenSession?await onOpenSession():current.current;
    if(fixed.surface==="gui"){
      await agentSession("attach_context",{session_id:fixed.session_id,generation:fixed.generation,work_ref:work,page:entry.kind==="document"?(work.kind==="drama"?"drama.reader":"novel.reader"):"work.resources",object:entry.kind==="document"?{document_id:entry.id,revision_id:entry.revision}:{resource_id:entry.id,revision:entry.revision},label:entry.title});
      if(current.current.session_id!==fixed.session_id||current.current.generation!==fixed.generation)throw Error("会话已切换，请在原会话核对所附来源。");
      selectSession();return;
    }
    const request=await desktop.handoff(entry.kind==="document"?(work.kind==="drama"?"drama.reader":"novel.reader"):"work.resources",entry.kind==="document"?{document_id:entry.id,revision_id:entry.revision}:{resource_id:entry.id,revision:entry.revision},"draft");
    if(!request?.work_ref||!sameWork(work,request.work_ref)||current.current.session_id!==fixed.session_id||current.current.generation!==fixed.generation)throw Error("作品或会话已切换，引用未插入。");
    await agentSession("insert",{session_id:fixed.session_id,...(fixed.terminal_connected?{generation:fixed.generation}:{}),work_ref:work,text:request.prompt});selectSession();
  }
  async function openAuthorDocument(id:string,match?:WorkTextMatch){
    const known=groups.flatMap(group=>group.entries).find(entry=>entry.kind==="document"&&entry.id===id);
    if(known){await open({...known,searchMatch:match});return;}
    // 首稿与新建回执不等待完整目录；回读Core后再打开确切修订。
    const ticket=++readGeneration.current,scope=currentScope.current;
    const valid=()=>ticket===readGeneration.current&&scope===currentScope.current&&activeView.current;
    const pending:Entry={kind:"document",id,revision:"",title:"正在读取…"};
    remember();setRequested(pending);setActive(entryKey(pending));setReading(true);setReadError("");
    try{
      const value=data(await desktop.read("hetu.documents.get",{document_id:id}));
      if(!valid())return;
      if(value.document.document_id!==id||work&&value.work_ref&&!sameWork(work,value.work_ref))throw Error("文稿不属于当前作品。");
      if(match&&value.revision.revision_id!==match.revision_id)throw Error("搜索命中的修订已有变化，请重新查询。");
      const target:Entry={kind:"document",id,revision:value.revision.revision_id,title:value.document.title,searchMatch:match};
      cache.current.set(fixedKey(target),{entry:target,text:value.content,format:value.revision.source_format,pinned:false});
      await open(target,false,valid);
    }catch(error){if(valid())setReadError((error as Error).message);}
    finally{if(valid())setReading(false);}
  }
  function edit(entry:Entry){
    if(entry.kind==="document")void open({...entry,fixed:false},true);
    else window.dispatchEvent(new CustomEvent("hetu:agent-resource",{detail:{work_ref:work,resource_id:entry.id,revision:entry.revision,title:entry.title}}));
  }
  function askDocumentAI(object?:Record<string,unknown>){if(work)void requestAgent(work.kind==="drama"?"drama.reader":"novel.reader",object).then(prepareSessionSelection()).catch(error=>notify(error.message));}
  function select(key?:string){if(!key){terminal();return;}remember();readGeneration.current++;setReading(false);setReadError("");setRequested(previews.find(item=>entryKey(item.entry)===key)?.entry);setActive(key);}
  function pin(key:string){setPreviews(previous=>previous.some(item=>entryKey(item.entry)===key&&!item.pinned)?previous.map(item=>entryKey(item.entry)===key?{...item,pinned:true}:item):previous);}
  function title(key:string,value:string){setPreviews(previous=>previous.some(item=>entryKey(item.entry)===key&&item.entry.title!==value)?previous.map(item=>entryKey(item.entry)===key?{...item,entry:{...item.entry,title:value}}:item):previous);}
  function reportTools(key:string,value:DocumentTools|undefined){if(value){tools.current.set(key,value);if(dirty.current.get(key)!==value.dirty){dirty.current.set(key,value.dirty);void reportDirty();}}else tools.current.delete(key);setToolsVersion(value=>value+1);}
  async function markDirty(key:string,value:boolean){dirty.current.set(key,value);setToolsVersion(value=>value+1);await reportDirty();}
  function received(key:string,value:any){
    setPreviews(previous=>previous.map(item=>entryKey(item.entry)===key?{...item,entry:{...item.entry,revision:value.revision.revision_id,title:value.document.title},text:value.content??item.text}:item));
    setGroups(previous=>previous.map(group=>({...group,entries:group.entries.map(entry=>entry.kind==="document"&&entry.id===value.document.document_id?{...entry,revision:value.revision.revision_id,title:group.episode_id?group.title:value.document.title}:entry)})));
  }
  function saved(key:string,value:any){received(key,value);window.dispatchEvent(new CustomEvent("hetu:work-changed",{detail:{work_ref:work}}));}
  function close(keys:string[]){
    if(keys.some(key=>dirty.current.get(key))){beforeTabClose.current=undefined;setCloseError("");setClosingDocuments(keys);return active;}
    return finishClose(keys);
  }
  function cancelClose(){
    setClosingDocuments(undefined);
    beforeTabClose.current=undefined;
    closeResult.current?.(false);
    closeResult.current=undefined;
  }
  async function closeFromTabBar(keys:string[],beforeClose:(check?:()=>void)=>Promise<boolean>){
    if(closingDocuments||closeResult.current)return false;
    const element=panel.current;
    const valid=()=>element?.isConnected&&element===panel.current&&currentScope.current===closedKey;
    if(!valid())return false;
    keys=keys.filter(key=>previews.some(item=>entryKey(item.entry)===key));
    if(keys.some(key=>dirty.current.get(key))){
      beforeTabClose.current=beforeClose;
      setCloseError("");
      setClosingDocuments(keys);
      return new Promise<boolean>(resolve=>{closeResult.current=resolve;});
    }
    const check=()=>{
      if(!valid()||keys.some(key=>dirty.current.get(key)))throw Error("文稿状态已变化，请重新选择要关闭的标签。");
    };
    if(!await beforeClose(check)||!valid())return false;
    check();
    finishCurrentClose.current(keys);
    return true;
  }
  useEffect(()=>{
    const key=(event:KeyboardEvent)=>{
      if(!surfaceActive||!active||event.defaultPrevented||event.isComposing||event.keyCode===229||event.repeat||!matchesShortcut("tabs.close",event)||document.querySelector('dialog[open], [role="dialog"][aria-modal="true"], [role="alertdialog"], .popover-menu[open], [data-context-menu]'))return;
      // 标签自身关闭时由标签Owner把焦点交给相邻标签。
      if(event.target instanceof Element&&event.target.closest('.agent-content-tabs [role="tab"]'))return;
      event.preventDefault();event.stopPropagation();close([active]);
    };
    window.addEventListener("keydown",key,true);return()=>window.removeEventListener("keydown",key,true);
  },[surfaceActive,active,previews,toolsVersion]);
  function finishClose(keys:string[], record=true){
    const closing=new Set(keys),remaining=previews.filter(item=>!closing.has(entryKey(item.entry)));
    const retired=previews.flatMap((item,index)=>closing.has(entryKey(item.entry))?[{entry:item.entry,index,at:tabClosedTime(),pinned:item.pinned}]:[]);
    if(record&&retired.length)setClosedPreviews(value=>value.key===closedKey?{...value,rows:[...retired.reverse(),...value.rows.filter(row=>!closing.has(entryKey(row.entry)))].slice(0,10)}:value);
    let next=active;
    if(active&&closing.has(active)){const index=previews.findIndex(item=>entryKey(item.entry)===active),neighbor=remaining[Math.min(index,remaining.length-1)];next=neighbor?entryKey(neighbor.entry):undefined;select(next);}
    setPreviews(remaining);for(const key of keys){positions.current.delete(key);tools.current.delete(key);dirty.current.delete(key);}setToolsVersion(value=>value+1);void reportDirty();
    return next;
  }
  const finishCurrentClose=useRef(finishClose);
  finishCurrentClose.current=finishClose;
  useLayoutEffect(()=>{
    if(!work)return;
    const available=()=>panel.current?.isConnected&&currentScope.current===closedKey&&!closingDocuments&&!closeResult.current;
    const controller: PanePreviewTransfer={
      ids:()=>previews.map(item=>entryKey(item.entry)),
      move(id,target){
        const preview=previews.find(item=>entryKey(item.entry)===id), documentTools=tools.current.get(id);
        if(!available()||!preview)throw Error("原标签已变化，请重新选择。");
        if(preview.restore&&!preview.restore.error)throw Error("请等待标签完成读取。");
        if(documentTools?.composing)throw Error("请先完成正文输入。");
        if(active===id)remember();
        target.receive({kind:"work",owner:workKey,preview,position:positions.current.get(id),tools:documentTools,dirty:!!dirty.current.get(id)});
        finishClose([id], false);
      },
      receive(tab){
        if(tab.kind!=="work"||tab.owner!==workKey||!available())throw Error("请选择当前作品的可用窗格。");
        const id=entryKey(tab.preview.entry);
        if(previews.some(item=>entryKey(item.entry)===id))throw Error("目标窗格已打开此标签。");
        remember();readGeneration.current++;sessionFocus.current=undefined;
        if(tab.position!==undefined)positions.current.set(id,tab.position);
        if(tab.tools)tools.current.set(id,tab.tools);
        if(tab.dirty){dirty.current.set(id,true);void reportDirty();}
        setPreviews(previous=>[...previous,tab.preview]);
        setRequested(tab.preview.entry);setActive(id);setReading(false);setReadError("");
      },
    };
    transferRef.current=controller;
    return()=>{if(transferRef.current===controller)transferRef.current=undefined;};
  });
  async function reopenClosed(){
    const row=closedPreviews.rows.find(row=>!previews.some(item=>entryKey(item.entry)===entryKey(row.entry)));if(!row)return;
    const scope=closedKey;cache.current.delete(fixedKey(row.entry));
    if(!await open(row.entry,true,()=>currentScope.current===scope))return;
    if(currentScope.current!==scope)return;
    setPreviews(items=>{const found=items.find(item=>entryKey(item.entry)===entryKey(row.entry));if(!found)return items;const next=items.filter(item=>item!==found);next.splice(Math.min(row.index,next.length),0,found);return next;});
    setClosedPreviews(value=>value.key===scope?{...value,rows:value.rows.filter(item=>item!==row)}:value);navigationFocus.current=entryKey(row.entry);
    return entryKey(row.entry);
  }
  async function confirmClose(save:boolean){
    if(closingBusy||!closingDocuments)return;setClosingBusy(true);setCloseError("");
    const element=panel.current,complete=closeResult.current,beforeClose=beforeTabClose.current;
    const valid=()=>element?.isConnected&&element===panel.current&&currentScope.current===closedKey&&closeResult.current===complete;
    try{
      for(const key of closingDocuments){
        if(!valid())return;
        if(!dirty.current.get(key))continue;
        const current=tools.current.get(key);
        if(!current)throw Error("请先重新显示文稿，再处理未保存修改。");
        if(current.composing)throw Error("请先完成正文输入。");
        if(save){
          await current.save();
          if(current.hasUnsavedChanges?.()??dirty.current.get(key))
            throw Error("修改尚未保存，文稿标签和恢复稿已保留。");
        }else await current.preserve?.();
      }
      if(!valid())return;
      if(beforeClose&&!await beforeClose()){if(valid())cancelClose();return;}
      if(!valid())return;
      finishCurrentClose.current(closingDocuments);
      setClosingDocuments(undefined);
      beforeTabClose.current=undefined;
      closeResult.current=undefined;
      complete?.(true);
    }catch(error){setCloseError((error as Error).message);}finally{setClosingBusy(false);}
  }
  function reveal(key:string){
    const entry=previews.find(item=>entryKey(item.entry)===key)?.entry;if(!entry)return;
    const index=groups.findIndex(group=>group.entries.some(item=>item.kind===entry.kind&&item.id===entry.id));
    if(index<0){notify("当前目录中没有此内容，请刷新目录后重试。");return;}
    locate.current=entry.id;setQuery("");showDirectory(true);setCollapsed(previous=>{const next=new Set(previous);next.delete(String(index)+groups[index].title);return next;});
  }
  function directoryKey(event:React.KeyboardEvent){
    if(event.nativeEvent.isComposing||event.metaKey||event.ctrlKey||event.altKey||event.shiftKey)return;
    const target=event.target as HTMLButtonElement,group=target.closest("section"),heading=group?.querySelector<HTMLButtonElement>(".agent-content-group");
    const nodes=[...directoryElement.current?.querySelectorAll<HTMLButtonElement>(".agent-content-group, .agent-content-entry, .screenplay-scenes button")??[]],index=nodes.indexOf(target);
    if(["ArrowDown","ArrowUp","Home","End"].includes(event.key)){
      event.preventDefault();nodes[event.key==="Home"?0:event.key==="End"?nodes.length-1:Math.max(0,Math.min(nodes.length-1,index+(event.key==="ArrowDown"?1:-1)))]?.focus();
    }else if(event.key==="ArrowLeft"){
      event.preventDefault();if(target===heading&&heading.getAttribute("aria-expanded")==="true"&&!query)heading.click();else heading?.focus();
    }else if(event.key==="ArrowRight"&&target===heading){
      event.preventDefault();if(heading.getAttribute("aria-expanded")==="false")heading.click();else group?.querySelector<HTMLButtonElement>(".agent-content-entry")?.focus();
    }
  }
  function resize(next:number){setWidth(Math.round(Math.max(220,Math.min(440,next))));}
  function row(entry:Entry){const key=entryKey(entry),scenes=active===key?tools.current.get(key)?.scenes:undefined;return <React.Fragment key={key}><button type="button" className="agent-content-entry" data-entry-id={entry.id} aria-current={active===key?"true":undefined} draggable
    {...context(entry.title,[{id:"preview",label:"预览",action:()=>open(entry)},{id:"keep",label:"保留标签",action:()=>open(entry,true)},{id:"insert",label:snapshot.surface==="gui"?"附加到会话":"插入终端引用",action:()=>insert(entry)},{id:"edit",label:entry.kind==="document"?"打开文稿编辑":"打开资料",action:()=>edit(entry)},...(entry.kind==="document"?[{id:"rename",label:"重命名",disabled:active!==key||!tools.current.get(key)?.rename||tools.current.get(key)?.busy||tools.current.get(key)?.dirty,action:()=>tools.current.get(key)?.rename?.()},{id:"duplicate",label:"复制文稿",disabled:active!==key||!tools.current.get(key)?.duplicate||tools.current.get(key)?.busy||tools.current.get(key)?.dirty,action:()=>tools.current.get(key)?.duplicate?.()}]:[]),{id:"copy",label:"复制名称",action:()=>desktop.copy(entry.title)}])}
    onClick={()=>void open(entry)} onDoubleClick={()=>void open(entry,true)} onDragStart={event=>{event.dataTransfer.effectAllowed="copy";event.dataTransfer.setData(referenceType,JSON.stringify({work_ref:work,entry}));}}
    onKeyDownCapture={event=>{if(event.nativeEvent.isComposing)return;if(event.key==="Enter"&&(event.ctrlKey||event.metaKey)){event.preventDefault();void open(entry,true);}}}>
    <Icon name="file" size={14}/><span>{entry.title}</span></button>{!!scenes?.length&&<div className="screenplay-scenes" aria-label="当前分集场次">{scenes.map((scene,index)=><button key={index} aria-label={"定位场次 "+scene.number+" "+scene.title} onClick={scene.open}><span className="scene-index">{scene.number}</span><span>{scene.title}</span></button>)}</div>}</React.Fragment>;}
  const directoryControl=work&&<><IconButton icon="document-search" label="快速打开文稿或资料" title={"快速打开文稿或资料 "+shortcutLabel("workspace.quickOpen")} onClick={()=>setQuickOpen(true)}/><IconButton icon="inspector" label="作品目录" aria-pressed={directoryVisible} onClick={()=>showDirectory(!directoryVisible)}/></>;
  const displayTabs=previews.map(item=>({id:entryKey(item.entry),title:item.entry.title+(item.entry.fixed&&outdated(item.entry)?"（旧修订）":"")+(dirty.current.get(entryKey(item.entry))?" *":""),preview:!item.pinned}));
  const renderTab=(id?:string,edge?:"left"|"right")=><AgentPreviewTabs sessionTitle={sessionTitle} includeSession={id===undefined&&includeSessionTab} tabs={displayTabs} activeId={active} onSelect={select} onClose={close} onKeep={pin} onReveal={reveal} menuItems={id=>pane.previewMenu(id,moveDisabled)} dragSource={moveDisabled?undefined:pane.previewDrag} notify={notify} onlyId={id} dropEdge={edge}/>;
  const portal=(children:React.ReactNode)=>directoryTarget?createPortal(children,directoryTarget):children;
  const selectionScope=JSON.stringify([workKey,snapshot.session_id]);
  const [selection,setSelection]=React.useState<{scope:string;query:string}>();
  const searchSelection=React.useCallback((query:string)=>setSelection({scope:selectionScope,query}),[selectionScope]);
  React.useEffect(()=>{setSelection(undefined);},[selectionScope,surfaceActive]);
  const searchable=React.useMemo(()=>groups.flatMap(group=>group.entries.flatMap(entry=>entry.kind==="document"&&!entry.fixed?[{document_id:entry.id,title:entry.title}]:[])),[groups]);
  const closedPreview=closedPreviews.rows.find(row=>!previews.some(item=>entryKey(item.entry)===entryKey(row.entry)));
  const tabNavigation:PreviewTabNavigation={renderTab,items:previews.map(item=>({id:entryKey(item.entry),title:item.entry.title,type:item.entry.kind,dirty:!!dirty.current.get(entryKey(item.entry))})),activeId:active,select:id=>{navigationFocus.current=id;select(id);},onSession:prepareSessionSelection(),close:closeFromTabBar,closedAt:closedPreview?.at??0,reopen:reopenClosed};
  return <>{header?.(directoryControl,{active:!!active,onSession:prepareSessionSelection(),navigation:tabNavigation})}<div className="agent-content" ref={panel} data-has-unsaved={[...dirty.current.values()].some(Boolean)}>
    <div className="agent-content-main">
      {!header&&displayTabs.length>0&&renderTab()}
      <div className="agent-content-terminal" hidden={!!active} onDragOver={event=>{if(event.dataTransfer.types.includes(referenceType)){event.preventDefault();event.dataTransfer.dropEffect="copy";}}} onDrop={event=>{
        const raw=event.dataTransfer.getData(referenceType);if(!raw)return;event.preventDefault();event.stopPropagation();
        try{const value=JSON.parse(raw);const found=groups.flatMap(group=>group.entries).find(entry=>entryKey(entry)===entryKey(value.entry));if(!work||!sameWork(value.work_ref,work)||!found)throw Error("引用不属于当前作品，请从目录重新拖入。");void insert(found).catch(error=>notify(error.message));}catch(error){notify((error as Error).message);}
      }}><TerminalWorkSearch.Provider value={work&&searchable.length?searchSelection:undefined}>{typeof children==="function"?children(!active):children}</TerminalWorkSearch.Provider></div>
      {selection?.scope===selectionScope&&surfaceActive&&work&&<TerminalSearchResults query={selection.query} documents={searchable} open={match=>openAuthorDocument(match.document_id,match)} close={()=>setSelection(undefined)}/>}
      <section className="agent-content-preview" aria-label="作品内容预览" aria-busy={reading} hidden={!active}>
        {!authorDocument&&<header><strong>{selected?.entry.title??requested?.title??"预览"}</strong>{selected&&!selected.restore&&<><button onClick={()=>void insert(selected.entry).catch(error=>notify(error.message))}>插入引用</button>{selected.entry.kind==="resource"&&<button onClick={()=>edit(selected.entry)}>打开资料</button>}<button aria-label="保留当前预览" aria-pressed={selected.pinned} onClick={()=>pin(entryKey(selected.entry))}>保留标签</button></>}<IconButton icon="close" label="返回会话终端" onClick={returnToSession}/></header>}
        {selected&&head&&outdated(selected.entry)&&<div className="agent-content-revision" role="status"><span>{authorDocument?"当前稿有新修订，修改仍以原修订为准":"正在查看旧修订"}</span><button onClick={()=>{if(authorDocument)void tools.current.get(entryKey(selected.entry))?.reload?.();else void open(head,selected.pinned);}}>查看当前修订</button></div>}
        {reading?<p role="status">正在读取…</p>:readError?<div role="alert"><p>{readError}</p>{requested&&<button onClick={()=>void (requested.kind==="document"&&!requested.revision?openAuthorDocument(requested.id):open(requested))}>重新读取预览</button>}<button onClick={()=>void load()}>刷新目录</button><button onClick={returnToSession}>返回终端</button></div>:selected?.restore?selected.restore.error
          ? <div role="alert"><p>{selected.restore.error}</p><button onClick={()=>retryPreview(selected)}>重新读取预览</button></div>
          : <p role="status">正在读取…</p>
          : selected?.entry.kind==="resource"&&<div className="agent-content-reading" ref={readingPanel} tabIndex={0} onScroll={recordScroll}><ResourceBody text={selected.text} title={selected.entry.title}/></div>}
      {work&&previews.map(item=>{if(!item.view)return null;const key=entryKey(item.entry);return <ExecutionPreviewOutlet key={key} view={item.view} activate={pane.activate} className="agent-content-document" hidden={active!==key||reading||!!readError}><AgentDocument work={work} entry={item.entry} reference={item.reference} active={active===key&&surfaceActive&&!reading&&!readError} notify={notify} ai={askDocumentAI} reviewTask={reviewTask} onPin={()=>pin(key)} onTitle={value=>title(key,value)} onTools={value=>reportTools(key,value)} onDirty={value=>markDirty(key,value)} onLoaded={value=>received(key,value)} onSaved={value=>saved(key,value)} onOpenDocument={openAuthorDocument}/></ExecutionPreviewOutlet>;})}
      </section>
    </div>
    {surfaceActive&&work&&(directoryTarget||directoryVisible)&&portal(<aside ref={directoryElement} className={"agent-content-directory"+(!directoryTarget&&overlayMode?" agent-content-directory-overlay":"")} aria-label="作品目录" style={directoryTarget?undefined:{width}}>
      <div className="agent-content-resize" role="separator" aria-label="调整作品目录宽度" aria-orientation="vertical" aria-valuemin={220} aria-valuemax={440} aria-valuenow={width} tabIndex={0}
        onPointerDown={event=>{if(event.button!==0)return;drag.current={x:event.clientX,width};event.currentTarget.setPointerCapture(event.pointerId);event.preventDefault();}} onPointerMove={event=>{if(drag.current)resize(drag.current.width+drag.current.x-event.clientX);}} onPointerUp={()=>{drag.current=undefined;}} onPointerCancel={()=>{drag.current=undefined;}} onLostPointerCapture={()=>{drag.current=undefined;}} onDoubleClick={()=>resize(350)} onKeyDown={event=>{if(["ArrowLeft","ArrowRight","Home","End"].includes(event.key)){event.preventDefault();resize(event.key==="Home"?220:event.key==="End"?440:width+(event.key==="ArrowLeft"?20:-20));}}}/>
      <header><strong>作品目录</strong><IconButton icon="document-search" label="定位当前预览" disabled={!selected} onClick={()=>active&&reveal(active)}/><IconButton icon="layers" label="折叠全部目录" disabled={!groups.length} onClick={()=>{setQuery("");setCollapsed(new Set(groups.map((group,index)=>String(index)+group.title)));}}/><IconButton icon="refresh" label="刷新作品目录" disabled={busy} onClick={()=>void load()}/><IconButton icon="close" label="收起作品目录" onClick={()=>showDirectory(false)}/></header>
      <input type="search" aria-label="查找作品内容" placeholder="查找文稿和资料" value={query} onChange={event=>setQuery(event.target.value)} onKeyDown={event=>{if(event.key==="Escape"&&!event.nativeEvent.isComposing){event.preventDefault();if(query)setQuery("");else showDirectory(false);}}}/>
      <nav aria-label="作品文稿和资料" aria-busy={busy} onKeyDown={directoryKey}>
        {busy&&!groups.length&&<p role="status">正在读取目录…</p>}
        {errors.map(error=><p role="alert" key={error}>{error}</p>)}
        {!!errors.length&&<button onClick={()=>void load()}>重新读取目录</button>}
        {groups.map((group,index)=>{const entries=group.entries.filter(entry=>entry.title.toLocaleLowerCase().includes(query.toLocaleLowerCase()));if(!entries.length)return null;const key=String(index)+group.title;if(group.episode_id)return <section key={group.episode_id}>{entries.map(row)}</section>;const open=!!query||!collapsed.has(key);return <section key={key}><button className="agent-content-group" aria-expanded={open} onClick={()=>setCollapsed(previous=>{const next=new Set(previous);if(open)next.add(key);else next.delete(key);return next;})}><Icon name="chevron" size={12}/><span>{group.title}</span><small>{entries.length}</small></button>{open&&entries.map(row)}</section>;})}
        {!busy&&!errors.length&&!groups.some(group=>group.entries.some(entry=>entry.title.toLocaleLowerCase().includes(query.toLocaleLowerCase())))&&<p>{query?"没有匹配的内容。":"暂无文稿和资料。"}</p>}
      </nav>
    </aside>)}
  </div>{quickOpen&&work&&<ContentQuickOpen key={workKey} groups={groups} history={recent} loading={busy} errors={errors} onRefresh={()=>void load()} onOpen={(entry,current)=>open(entry,false,()=>quickOpenActive.current&&current())} onClose={()=>{quickOpenActive.current=false;setQuickOpen(false);}}/>}
  {closingDocuments&&<dialog ref={closeDialog} aria-label="关闭文稿" onCancel={event=>{event.preventDefault();if(!closingBusy)cancelClose();}}><h2>修改尚未保存</h2><p>保存修订后关闭，或保留本机恢复稿。</p>{closeError&&<p role="alert">{closeError}</p>}<div className="actions"><button disabled={closingBusy} onClick={cancelClose}>取消</button><button disabled={closingBusy} onClick={()=>void confirmClose(false)}>保留恢复稿</button><button className="primary" disabled={closingBusy} onClick={()=>void confirmClose(true)}>保存并关闭</button></div></dialog>}</>;
}
