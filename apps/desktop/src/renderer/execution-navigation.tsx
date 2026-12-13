import {matchesShortcut} from "./workbench-shortcuts.ts";
import {BotSidebar} from "./bot-sidebar.tsx";
import {composing,searchTerms,normalizeSearch} from "./session-search.ts";
import React, {createContext, useContext, useEffect, useRef, useState} from "react";
import {sameWork, type WorkRef} from "@hetu/plugin-sdk";
import {Icon, IconButton, NavigationResize, WorkspaceNavigation} from "@hetu/workbench-ui";
import type {AgentWorkChoice} from "./agent-business.tsx";
import {workChoiceKey} from "./agent-business.tsx";
import {viewStorage} from "./view-storage.ts";
import {desktop} from "./bridge.ts";
import {ExecutionJumpPalette} from "./execution-jump-palette.tsx";
import {AgentProviderIcon} from "./agent-provider-icons.tsx";
import "./execution-workspace.css";

function BotSection({resizable,children}:{resizable:boolean;children:React.ReactNode}){
  const storageKey="hetu-execution-bots-height";
  const section=useRef<HTMLElement>(null),drag=useRef<{y:number;height:number}>();
  const [height,setHeight]=useState(()=>Number(viewStorage.getItem(storageKey))||undefined);
  const [actual,measure]=useState(88);
  useEffect(()=>{
    const element=section.current!;
    const observer=new ResizeObserver(()=>{if(element.offsetHeight)measure(element.offsetHeight);});
    observer.observe(element);return()=>observer.disconnect();
  },[]);
  const resize=(value:number)=>setHeight(Math.max(88,Math.min(Math.round(value),window.innerHeight-260)));
  const persist=()=>viewStorage.setItem(storageKey,String(section.current!.offsetHeight));
  return <section ref={section} className="execution-nav-group" data-bot-split={resizable} style={resizable?{height}:undefined}>
    {children}
    {resizable&&<div role="separator" tabIndex={0} aria-label="调整 Bots 与作品高度" aria-orientation="horizontal" aria-valuenow={actual} aria-valuemin={88} aria-valuemax={Math.max(88,window.innerHeight-260)}
      onPointerDown={event=>{
        if(event.button!==0)return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current={y:event.clientY,height:section.current!.offsetHeight};
      }}
      onPointerMove={event=>{if(drag.current)resize(drag.current.height+event.clientY-drag.current.y);}}
      onLostPointerCapture={()=>{drag.current=undefined;persist();}}
      onKeyDown={event=>{
        if(!["ArrowDown","ArrowUp"].includes(event.key))return;
        event.preventDefault();event.stopPropagation();
        resize(section.current!.offsetHeight+(event.key==="ArrowDown"?8:-8));
        requestAnimationFrame(()=>{if(section.current)persist();});
      }}/>}
  </section>;
}

export type ExecutionLayout = {
  full: boolean;
  navigationVisible: boolean;
  navigationWidth: number;
  onNavigation(visible?:boolean): void;
  onNavigationWidth(width: number): void;
  onLibrary(): void;
  onScope?(work?: WorkRef): Promise<void>;
  onWorkSurface?(page:string):Promise<void>;
  works: AgentWorkChoice[];
  work?: WorkRef;
};
export type ExecutionSessionItem = {session_id: string; title: string; client?: string;surface?:string;thread_id?:string;original_title?:string};
export type BotNavigationItem = {id: string; name: string; purpose: string; status: string;provider?:string;runtime?:string};
export type ExecutionNavigationProps = {
  layout: ExecutionLayout;
  active: "sessions" | "bots" | "computer";
  sessions: ExecutionSessionItem[];
  sessionId?: string;
  bots: BotNavigationItem[];
  botsEnabled?:boolean;
  botId?: string;
  botSessions?: ExecutionSessionItem[];
  botSessionId?: string;
  busy?: boolean;
  error?: string;
  onSession(id: string, connect?: boolean): Promise<void>;
  onBot(id: string): Promise<void>;
  onBotSession?(id: string): Promise<void>;
  onSessions(): void;
  onBots(): void;
  onNewBot(): void;
  onBotGroups?(): void;
  onComputer(): void;
  onRefresh(): void;
  notify(message: string): void;
};
type NavigationState={query:string;setQuery(value:string):void;botsOpen:boolean;setBotsOpen(value:boolean):void;worksOpen:boolean;setWorksOpen(value:boolean):void;layer:"project"|"document";setLayer(value:"project"|"document"):void;directoryTarget:HTMLDivElement|null;setDirectoryTarget(value:HTMLDivElement|null):void;revealDirectory:React.MutableRefObject<(()=>void)|undefined>};
import { ActivityInboxButton, ActivityInboxSidebar, useActivityInbox } from "./activity-inbox.tsx";

const NavigationContext=createContext<NavigationState|undefined>(undefined);
export const useExecutionDirectory=()=>useContext(NavigationContext);
export function ExecutionNavigationProvider({children}:{children:React.ReactNode}) {
  const [query,setQuery]=useState(""),[botsOpen,setBotsOpen]=useState(()=>viewStorage.getItem("hetu-execution-bots-open")!=="false"),[worksOpen,setWorksOpen]=useState(()=>viewStorage.getItem("hetu-execution-works-open")!=="false");
  useEffect(()=>viewStorage.setItem("hetu-execution-bots-open",String(botsOpen)),[botsOpen]);
  useEffect(()=>viewStorage.setItem("hetu-execution-works-open",String(worksOpen)),[worksOpen]);
  const [layer,setLayer]=useState<"project"|"document">("project"),[directoryTarget,setDirectoryTarget]=useState<HTMLDivElement|null>(null),revealDirectory=useRef<()=>void>();
  return <NavigationContext.Provider value={{query,setQuery,botsOpen,setBotsOpen,worksOpen,setWorksOpen,layer,setLayer,directoryTarget,setDirectoryTarget,revealDirectory}}>{children}</NavigationContext.Provider>;
}

/** 普通会话和Bots使用同一导航结构；列表只定位原记录，不持有执行事实。 */
export function ExecutionNavigation(props: ExecutionNavigationProps) {
  const {layout, active, sessions, sessionId, bots, botId, botSessions = [], botSessionId, busy, error, notify} = props;
  const context=useContext(NavigationContext);
  const activity = useActivityInbox();
  const navigationVisible = layout.navigationVisible || !!activity?.open;
  const [preview,setPreview]=useState(false);
  const floating=preview&&!navigationVisible;
  const sidebar=useRef<HTMLElement>(null);
  const edge=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    if(!preview)return;
    const narrow=window.matchMedia("(max-width:760px)");
    const close=()=>setPreview(false);
    if(navigationVisible||!layout.full||narrow.matches)close();
    narrow.addEventListener("change",close);
    return ()=>narrow.removeEventListener("change",close);
  },[preview,navigationVisible,layout.full]);
  function leavePreview(){
    requestAnimationFrame(()=>{
      if(!sidebar.current?.matches(":hover,:focus-within")&&!edge.current?.matches(":hover,:focus"))setPreview(false);
    });
  }
  function dismissPreview(){
    setPreview(false);
    const workspace=sidebar.current?.closest(".agent-workspace")??document;
    requestAnimationFrame(()=>{
      const controls=workspace.querySelectorAll<HTMLButtonElement>('button[aria-label="展开左侧栏"]');
      Array.from(controls).find(button=>button.checkVisibility())?.focus({preventScroll:true});
    });
  }
  if(!context)throw Error("会话导航缺少所属工作面。");
  const {query,setQuery,botsOpen,setBotsOpen,worksOpen,setWorksOpen,layer,setLayer,setDirectoryTarget,revealDirectory}=context;
  if(active==="sessions")revealDirectory.current=()=>layout.onNavigation(true);
  const input = useRef<HTMLInputElement>(null);
  const [jumpOpen,setJumpOpen]=useState(false);
  const matches = (title: string) => searchTerms(query).every(term=>normalizeSearch(title).includes(term));
  const navigateSearch=(event:React.KeyboardEvent<HTMLInputElement>)=>{
    if(composing(event.nativeEvent))return;
    if(event.key==="Escape"&&query){event.preventDefault();event.stopPropagation();setQuery("");return;}
    if(!["ArrowDown","ArrowUp","Enter"].includes(event.key))return;
    const rows=event.currentTarget.closest("aside")?.querySelectorAll<HTMLButtonElement>(".external-bot-row:enabled,.execution-work-group .execution-nav-entry:enabled,.execution-nav-session[data-session-id]:enabled");
    if(!rows?.length)return;
    event.preventDefault();const row=rows[event.key==="ArrowUp"?rows.length-1:0];
    if(event.key==="Enter"){if(!event.repeat)row.click();}else row.focus();
  };
  const invoke = (action: () => Promise<void>) => { void action().catch(error => notify(error.message)); };
  useEffect(() => {
    if (!layout.full) return;
    const find = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing||event.keyCode===229||input.current?.closest('[inert],[aria-hidden="true"]') || !matchesShortcut("workspace.jump",event) || document.querySelector("dialog[open]")) return;
      event.preventDefault();
      setJumpOpen(true);
    };
    window.addEventListener("keydown", find);
    return () => window.removeEventListener("keydown", find);
  }, [layout.full, layout.navigationVisible]);
  if (!layout.full) return null;
  const currentSessions = sessions.filter(item => matches(item.title));
  const works = layout.works.filter(item => !item.archived && (matches(item.title) || !!layout.work && sameWork(layout.work,item.work_ref) && currentSessions.length>0));
  return <>
    {jumpOpen&&<ExecutionJumpPalette navigation={props} onClose={()=>setJumpOpen(false)}/>}
    {navigationVisible && <button className="execution-navigation-backdrop" aria-label="关闭会话导航" onClick={()=>{activity?.close(false);layout.onNavigation(false);}}/>}
    {!navigationVisible&&<button type="button" ref={edge} className="execution-navigation-edge" aria-label="预览会话导航" aria-expanded={floating}
      onPointerEnter={event=>{if(!event.buttons&&event.pointerType==="mouse")setPreview(true);}} onPointerLeave={leavePreview}
      onFocus={()=>setPreview(true)} onBlur={leavePreview} onClick={()=>layout.onNavigation(true)}
      onKeyDown={event=>{if(event.key==="Escape"){event.preventDefault();event.stopPropagation();dismissPreview();}}}/>}
    <aside ref={sidebar} className="execution-navigation" aria-label="会话导航" hidden={!navigationVisible&&!floating} data-floating={floating||undefined}
      onPointerLeave={floating?leavePreview:undefined} onBlur={floating?leavePreview:undefined}
      style={{"--execution-navigation-width": `${layout.navigationWidth}px`} as React.CSSProperties} onKeyDown={event=>{
        if(event.key!=="Escape"||event.defaultPrevented||composing(event.nativeEvent)||!floating&&!window.matchMedia("(max-width:760px)").matches)return;
        event.preventDefault();event.stopPropagation();
        if(floating)dismissPreview();else layout.onNavigation(false);
      }}>
      <header className="execution-navigation-header"><strong>河图洛书</strong><div className="execution-navigation-header-actions"><ActivityInboxButton/>{floating?<IconButton icon="pin" label="固定左侧栏" onClick={()=>layout.onNavigation(true)}/>:<IconButton icon="sidebar" label="折叠左侧栏" onClick={()=>{activity?.close(false);layout.onNavigation(false);}}/>}</div></header>
      {activity?.open && <ActivityInboxSidebar/>}
      <div className="activity-other-navigation" hidden={activity?.open}>
      {layer==="project"&&<div className="execution-search"><Icon name="search" size={14}/><input ref={input} type="search" aria-label="搜索 bots、作品和会话" placeholder="搜索" value={query} onChange={event => setQuery(event.target.value)} onKeyDown={navigateSearch}/><button type="button" className="execution-jump-trigger" aria-label="快速跳转" title="快速跳转" onClick={()=>setJumpOpen(true)}><kbd aria-hidden>{navigator.platform.includes("Mac") ? "⌘" : "Ctrl"} K</kbd></button></div>}
      <nav className="execution-navigation-scroll" aria-label="会话与作品" hidden={layer!=="project"} onKeyDown={event=>{
        if(event.defaultPrevented||event.altKey||composing(event.nativeEvent)||!query)return;
        const rows=[...event.currentTarget.querySelectorAll<HTMLButtonElement>(".external-bot-row:enabled,.execution-work-group .execution-nav-entry:enabled,.execution-nav-session[data-session-id]:enabled")];
        const pos=rows.indexOf(event.target as HTMLButtonElement);if(pos<0)return;
        if(event.key==="Escape"){event.preventDefault();input.current?.focus();}
        if(["ArrowUp","ArrowDown"].includes(event.key)){event.preventDefault();(rows[pos+(event.key==="ArrowUp"?-1:1)]??input.current)?.focus();}
      }}>
        <WorkspaceNavigation active="ai" busy={busy} onLibrary={layout.onLibrary} onAIWorkspace={props.onSessions} aiChildren={<>
        <button className="execution-nav-entry" aria-current={active === "sessions" ? "page" : undefined} disabled={busy} onClick={props.onSessions}><Icon name="comment"/>会话</button>
        {props.botsEnabled!==false&&<BotSection resizable={(botsOpen&&worksOpen)||!!query}>
          <header><button className="execution-group-toggle" aria-label="Bots" aria-expanded={botsOpen || !!query} onClick={() => {if(active !== "bots") props.onBots(); else setBotsOpen(!botsOpen);}}><Icon name="chevron" size={12}/><span>Bots</span></button>{props.onBotGroups&&<IconButton icon="comment" label="管理群聊" disabled={busy} onClick={props.onBotGroups}/>}<IconButton icon="plus" label="新建 bot" disabled={busy} onClick={props.onNewBot}/></header>
          {(botsOpen || query) && <div><BotSidebar key={workChoiceKey(layout.work)} scope={workChoiceKey(layout.work)} bots={bots} selected={botId} query={query} busy={busy} open={id=>invoke(()=>props.onBot(id))}>
            {botSessions.map(item => <button className="execution-nav-session bot-sidebar-chat" key={item.session_id} aria-current={botSessionId === item.session_id ? "true" : undefined} disabled={busy} onClick={() => invoke(() => props.onBotSession!(item.session_id))}><Icon name="comment" size={12}/><span>{item.title}</span></button>)}
          </BotSidebar>{!bots.length && !error && !query && <div className="execution-bots-empty"><div><span className="bot-avatar" aria-hidden><Icon name="bot" size={14}/></span><strong>你的 AI 队友</strong></div><button type="button" disabled={busy} onClick={props.onNewBot}><Icon name="plus" size={12}/>新建 Bot</button></div>}</div>}
        </BotSection>}
        <section className="execution-nav-group execution-work-group">
          <header><button className="execution-group-toggle" aria-label="作品" aria-expanded={worksOpen || !!query} onClick={() => setWorksOpen(!worksOpen)}><Icon name="chevron" size={12}/><span>作品</span></button></header>
          {(worksOpen || query) && <div>
            {matches("创作库筹备") && <button className="execution-nav-entry" aria-current={!layout.work && active === "sessions" ? "true" : undefined} disabled={busy} onClick={() => invoke(() => layout.onScope?.() ?? Promise.resolve())}><Icon name="folder" size={14}/><span>创作库筹备</span></button>}
            {!layout.work && currentSessions.map(item => <button key={item.session_id} className="execution-nav-session" data-session-client={item.client} data-session-id={item.session_id} disabled={busy} aria-current={active === "sessions" && item.session_id === sessionId ? "true" : undefined} onClick={() => invoke(() => props.onSession(item.session_id))}>{item.client?<AgentProviderIcon client={item.client} size={12}/>:<Icon name="comment" size={12}/>}<span>{item.title}</span></button>)}
            {works.map(item => <div key={workChoiceKey(item.work_ref)}><button className="execution-nav-entry" aria-current={active==="sessions" && layout.work && sameWork(layout.work, item.work_ref) ? "true" : undefined} disabled={busy || item.unavailable} onClick={() => invoke(() => layout.onScope?.(item.work_ref) ?? Promise.resolve())}><Icon name={item.work_ref.kind === "novel" ? "book" : item.work_ref.kind === "video" ? "film" : "file"} size={14}/><span>{item.title}</span></button>
              {layout.work&&sameWork(layout.work,item.work_ref)&&layout.onWorkSurface&&<><button className="execution-nav-session" disabled={busy} onClick={()=>invoke(()=>layout.onWorkSurface!("work.profile"))}><Icon name="file" size={12}/><span>作品资料</span></button><button className="execution-nav-session" disabled={busy} onClick={()=>invoke(()=>layout.onWorkSurface!(item.work_ref.kind==="novel"?"novel.reader":item.work_ref.kind==="drama"?"drama.reader":"video.review"))}><Icon name={item.work_ref.kind==="video"?"film":"book"} size={12}/><span>{item.work_ref.kind==="novel"?"小说":item.work_ref.kind==="drama"?"剧本":"视频"}</span></button></>}
              {layout.work && sameWork(layout.work, item.work_ref) && currentSessions.map(session => <button key={session.session_id} className="execution-nav-session" data-session-client={session.client} data-session-id={session.session_id} disabled={busy} aria-current={active === "sessions" && session.session_id === sessionId ? "true" : undefined} onClick={() => invoke(() => props.onSession(session.session_id))}>{session.client?<AgentProviderIcon client={session.client} size={12}/>:<Icon name="comment" size={12}/>}<span>{session.title}</span></button>)}
            </div>)}
          </div>}
        </section>
        {error && <div className="execution-nav-error" role="alert"><p>{error}</p><button onClick={props.onRefresh}>重新读取</button></div>}
        </>}/>
      </nav>
      {active==="sessions"&&<div ref={setDirectoryTarget} className="execution-directory-target" hidden={layer!=="document"}/>}
      <footer><IconButton icon="settings" label="本机设置" onClick={() => void desktop.settingsWindow("open").catch(error => notify(error.message))}/><span/><IconButton icon="refresh" label="刷新会话导航" disabled={busy} onClick={props.onRefresh}/></footer>
      <div className="sidebar-levels" role="group" aria-label="侧栏层级">{(["project","document"] as const).map((id,index)=><button key={id} type="button" title={id==="project"?"项目导航":"当前作品"} aria-label={id==="project"?"显示项目导航":"显示当前作品"} aria-pressed={layer===id} disabled={id==="document"&&!layout.work} onClick={()=>{if(active!=="sessions")props.onSessions();setLayer(id);}} onKeyDown={event=>{if(!["ArrowLeft","ArrowRight","Home","End"].includes(event.key))return;const next=event.key==="Home"?0:event.key==="End"?1:1-index;if(next===1&&!layout.work)return;event.preventDefault();setLayer(next===0?"project":"document");(event.currentTarget.parentElement?.children[next] as HTMLElement)?.focus();}}><span/></button>)}</div>
      </div>
      <button type="button" className="execution-nav-handle" tabIndex={-1} title={floating?"固定会话导航":"折叠会话导航"}
        onClick={()=>{if(!floating)activity?.close(false);layout.onNavigation(floating);}}>
        <span aria-hidden="true"><Icon name={floating?"pin":"arrow-left"} size={12}/></span>
      </button>
      {!floating&&<NavigationResize width={layout.navigationWidth} onWidth={layout.onNavigationWidth} onCollapse={()=>layout.onNavigation(false)}/>}
    </aside>
  </>;
}
