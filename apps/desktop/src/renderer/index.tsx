import {InterfaceScale} from "./interface-scale.tsx";
import {ShortcutRuntime} from "./shortcut-runtime.tsx";
import { usePopoverMenus,SurfaceErrorBoundary } from "@hetu/workbench-ui";
import { documentSelectionKey, viewStorage } from "./view-storage.ts";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {nextInterfaceScale} from "../interface-scale.ts";
import { desktop, requestAgent } from "./bridge.ts";
import { AgentWorkspace } from "./agent-workspace.tsx";
import {useAuthoringState} from "./authoring-state.ts";
import { surfaces } from "./contributions.tsx";
import "./desktop-contributions.tsx";
import { Preferences, applyPreferences, useEffectiveAppearance, watchPreferences } from "./preferences.tsx";
import { DesktopSettings } from "./desktop-settings.tsx";
import { playNotificationAudio } from "./notification-audio.ts";
import { Icon, IconButton, Workbench, PageActionsTarget, type DocumentTools, type IconName, type AgentStatus } from "./workbench.tsx";
import { WorkCover } from "./work-cover.tsx";
import { LibraryHeader, LibraryNavigation, LibraryContent, WorkspaceNavigation, NavigationGroup, WorkspaceHeader, DocumentTabs, WorkSidebar, NavigationResize, navigationWidth, clampNavigationWidth, type SidebarLayer, type SidebarPanel, type LibraryAssets, type LibraryViewState, type DocumentTab } from "@hetu/workbench-ui";
import {SidebarDirectory, SidebarTasks, SidebarAttachments} from "./work-sidebar-panels.tsx";
import {ResourceReading, type ResourceSelection} from "./resource-reading.tsx";
import {ContextMenuProvider} from "@hetu/workbench-ui";
import {TextContextMenus} from "./text-context-menus.tsx";
import {AgentPromptOwner} from "./agent-prompt-owner.tsx";
const libraryAssets: LibraryAssets = (window as any).hetuWorkbenchAssets ?? {brand:"app-icon.png",covers:["cover-river-jade.jpg","cover-cloud-rose.jpg","cover-stars-ink.jpg"]};
import {AuthoringPlugins} from "./authoring-pages.tsx";
import { PluginResults } from "./plugin-results.tsx";
import {ProfessionalToolsDialog} from "./professional-tools.tsx";
import { AuditStatus } from "./audit-status.tsx";
import { sameWork, type WorkRef } from "@hetu/plugin-sdk";
import type { AgentSessionEvent } from "../agent-session-contract.ts";
import type { SessionReveal } from "./execution-pane-workspace.tsx";
import { ActivityInboxButton, ActivityInboxProvider, ActivityInboxSidebar } from "./activity-inbox.tsx";
import type { ActivityItemRequest, BotActivity, BotAccessActivity } from "../shared/activity-inbox.ts";
import type {SessionResult,DocumentResultReference,VideoResultReference,PluginResultReference} from "../session-results.ts";

/** 作品入口固定先到资料页；正文、分集及视频成果由资料页明确进入。 */
const workNavigationOrder = {
  profile: ["work.profile"],
  materials: ["novel.outlines", "work.canon", "work.images", "work.resources", "work.media"],
  collaboration: ["work.tasks", "work.links", "work.management", "work.agent"],
  versions: ["work.changes", "work.versions", "work.import", "work.delivery"],
} as const;
function workEntrySurface(): string { return workNavigationOrder.profile[0]; }

function App() {
  const agentWorkspaceAvailable=desktop.agentSessionHost===true;
  const [professional,setProfessional]=useState(false);
  const [settingsOpen,setSettingsOpen]=useState(false);
  const embeddedSettings=useRef<HTMLDialogElement>(null);
  useEffect(()=>{if(settingsOpen)embeddedSettings.current?.showModal();},[settingsOpen]);
  useEffect(()=>{const listener=(event:Event)=>setSettingsOpen((event as CustomEvent).detail==="open");window.addEventListener("hetu:settings-window",listener);return()=>window.removeEventListener("hetu:settings-window",listener);},[]);
  const [active, setActive] = useState("library");
  const [managementRoute, setManagementRoute] = useState<import("../work-change-group.ts").ManagementRoute>();
  const [agentStatus, setAgentStatus] = useState<AgentStatus>({state: "idle"});
  const {state, setState, works, setWorks, notice, setNotice, libraryError, refreshLibrary, initializing, busy, run, refresh} = useAuthoringState(route => {
    setActive(route.task_id ? "work.tasks" : workEntrySurface());
    setSidebarLayer("project");
    if (route.task_id) setAgentStatus({state: "waiting_for_audit", taskId: route.task_id});
  });
  const dismissAgentNotice=useCallback((message:string)=>setNotice(current=>current.trim()===message.trim()?"":current),[]);
  const [agentOpen,setAgentOpen]=useState(false),[agentExpanded,setAgentExpanded]=useState(true);
  const [agentScope,setAgentScope]=useState<WorkRef>();
  const beforeAgentWorkspaceLeave=useRef<() => Promise<boolean>>();
  const [revealSession,setRevealSession]=useState<SessionReveal>();
  const [botSessionReveal,setBotSessionReveal]=useState<import("../shared/bot-notifications.ts").BotSessionReveal>();
  const [activityItem,setActivityItem]=useState<ActivityItemRequest>();
  const [activityOpen,setActivityOpen]=useState(false);
  const [agentMaximized,setAgentMaximized]=useState(false),[agentMaximizedNavigation,setAgentMaximizedNavigation]=useState(false);
  const [agentRuntime,setAgentRuntime]=useState(false);
  const [windowFullscreen,setWindowFullscreen]=useState(false);
  const fullscreenReturn=useRef<boolean>();
  useEffect(()=>{void desktop.fullscreen?.("get").then(setWindowFullscreen).catch(error=>setNotice(error.message));return desktop.onWindowChrome?.(value=>{if(value.fullscreen!==undefined)setWindowFullscreen(value.fullscreen);});},[]);
  useEffect(()=>{if(windowFullscreen){if(fullscreenReturn.current===undefined)fullscreenReturn.current=agentMaximized;setAgentMaximized(true);}else if(fullscreenReturn.current!==undefined){setAgentMaximized(fullscreenReturn.current);fullscreenReturn.current=undefined;}},[windowFullscreen]);
  useEffect(()=>{if(agentMaximized)setAgentMaximizedNavigation(false);},[agentMaximized]);
  const [agentWidth,setAgentWidth]=useState(()=>Math.max(360,Math.min(800,Number(viewStorage.getItem("hetu-agent-width"))||420)));
  const [windowWidth,setWindowWidth]=useState(window.innerWidth);
  const agentReturn=useRef("work.profile");
  useEffect(()=>{const resize=()=>setWindowWidth(window.innerWidth);window.addEventListener("resize",resize);return()=>window.removeEventListener("resize",resize);},[]);
  useEffect(()=>{viewStorage.setItem("hetu-agent-width",String(agentWidth));},[agentWidth]);
  useEffect(()=>{if(!["work.agent","codex.library"].includes(active))agentReturn.current=active;},[active]);
  const appearance = useEffectiveAppearance();
  const [kind, setKind] = useState("all");
  const [libraryView,setLibraryView]=useState<LibraryViewState>({search:"",status:"all"});
  const [navigationVisible, setNavigationVisible] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(() => {
    const saved = viewStorage.getItem("hetu-sidebar-width");
    return saved === null ? navigationWidth.initial : clampNavigationWidth(Number(saved));
  });
  useEffect(() => viewStorage.setItem("hetu-sidebar-width", String(sidebarWidth)), [sidebarWidth]);
  const [sidebarLayer, setSidebarLayer] = useState<SidebarLayer>("document");
  const [sidebarPanel, setSidebarPanel] = useState<SidebarPanel>("directory");
  const [attachment, setAttachment] = useState<ResourceSelection>();
  const attachmentTrigger = useRef<HTMLButtonElement>();
  const closeAttachment = () => {
    setAttachment(undefined);
    requestAnimationFrame(() => {
      const trigger = attachmentTrigger.current;
      if (trigger?.isConnected && trigger.getClientRects().length) trigger.focus({preventScroll: true});
      else document.querySelector<HTMLElement>('main:not([hidden]) .manuscript-stage, .sidebar-header-controls button')?.focus({preventScroll: true});
    });
  };
  useEffect(() => {setAttachment(undefined);}, [state.work?.workspace_id, state.work?.kind, state.work?.object_id]);
  const [directoryVisible, setDirectoryVisible] = useState(true);
  const [directoryTarget, setDirectoryTarget] = useState<HTMLDivElement | null>(null);
  const [searchTarget, setSearchTarget] = useState<HTMLDivElement | null>(null);
  const [inspector, setInspector] = useState(false);
  const [focus, setFocus] = useState(false);
  const [documentTools, setDocumentTools] = useState<DocumentTools>();
  const [documentTabs, setDocumentTabs] = useState<DocumentTab[]>([]);
  const [activeDocumentId, setActiveDocumentId] = useState<string>();
  const [botFileRequest,setBotFileRequest]=useState<import("../shared/bot-home.ts").BotHomeOpen>();
  const [agentDocumentRequest,setAgentDocumentRequest]=useState<import("./agent-document.tsx").AgentDocumentRequest>();
  const [sessionResult,setSessionResult]=useState<SessionResult>();
  useEffect(()=>setProfessional(false),[state.work?.workspace_id,state.work?.kind,state.work?.object_id,active]);
  useEffect(()=>{const show=()=>{setProfessional(false);void run(()=>navigate("plugins"));};window.addEventListener("hetu:show-plugins",show);return()=>window.removeEventListener("hetu:show-plugins",show);});
  const [pageActionsTarget, setPageActionsTarget] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    const narrow = window.matchMedia("(max-width: 760px)");
    const collapse = () => { if (narrow.matches) setNavigationVisible(false); };
    collapse(); narrow.addEventListener("change", collapse);
    return () => narrow.removeEventListener("change", collapse);
  }, []);
  useLayoutEffect(() => {
    if ((!navigationVisible || focus) && document.activeElement?.closest(".project-navigation"))
      document.querySelector<HTMLElement>("main .manuscript-stage")?.focus({preventScroll: true});
  }, [navigationVisible, focus]);
  useEffect(() => desktop.onAgentSession(event => {
    if (event.type === "notification" && ["turn/completed", "results/verified"].includes(event.method)) void refresh(event.work_ref);
  }), [refresh]);
  const surface = useRef<HTMLDivElement>(null);
  const pluginReturn = useRef("plugins");
  const pluginReturning = useRef(false);
  const [profilePluginFocus, setProfilePluginFocus] = useState<{key: string; epoch: number}>();
  const pluginView = state.views.find((view: any) => view.key === active);
  const pluginActive = !!pluginView;
  useEffect(() => desktop.onPluginsChanged(value => {
    setState(value);
    if (pluginActive) {
      setActive(pluginReturn.current);
      setNotice("插件状态已更新，可重新打开工作面。恢复稿已保留。");
    }
  }), [pluginActive]);
  useEffect(() => {
    if (!surface.current) return;
    const element = surface.current;
    const report = () => {
      const r = element.getBoundingClientRect();
      void desktop.bounds({ x: r.x, y: r.y, width: r.width, height: r.height });
    };
    const observer = new ResizeObserver(report);
    observer.observe(element);
    window.addEventListener("resize", report);
    report();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", report);
    };
  }, [active]);
  const navigate = async (id: string, documentId?: string, result?:SessionResult, keepAgentOpen = false) => {
    const unifiedDocument=agentWorkspaceAvailable&&state.work&&["novel.reader","drama.reader"].includes(id);
    if (documentTools?.dirty && id !== active && !unifiedDocument && !(id==="library"&&agentVisible)) throw new Error("请先保存当前修改，再切换工作面。");
    await desktop.closeSurface();
    setManagementRoute(undefined);
    setProfilePluginFocus(undefined);
    if(unifiedDocument){
      setAgentScope(state.work);
      setAgentDocumentRequest({request_id:crypto.randomUUID(),work_ref:state.work,document_id:documentId??viewStorage.getItem(documentSelectionKey(state.work))??undefined,reference:result?.kind==="document"?result.reference as DocumentResultReference:undefined});
      setAttachment(undefined);setActive("work.agent");setAgentOpen(true);setAgentExpanded(true);return;
    }
    setSessionResult(result);
    setAttachment(undefined);
    if (documentId && state.work) viewStorage.setItem(documentSelectionKey(state.work), documentId);
    if (state.work) setSidebarLayer(id === "novel.reader" || id === "drama.reader" || id === "work.profile" ? "document" : "project");
    if ((agentFull || id === "library") && !keepAgentOpen && id !== "work.agent" && id !== "codex.library") setAgentOpen(false);
    if(id==="work.agent")setAgentScope(state.work);else if(id==="codex.library")setAgentScope(undefined);
    setActive(id);
    if(id==="library"&&window.matchMedia("(max-width: 760px)").matches)setNavigationVisible(false);
  };
  const registerDocumentTab = useCallback((tab: DocumentTab | undefined) => {
    if (!tab) return;
    const next = {...tab, preview: tab.preview ?? true};
    setDocumentTabs(current => {
      const same = current.findIndex(item => item.id === next.id);
      if (same >= 0) return current.map((item, index) => index === same ? {...item, ...next, preview: item.preview === false ? false : next.preview} : item);
      const preview = current.findIndex(item => item.preview);
      if (preview >= 0) return current.map((item, index) => index === preview ? next : item);
      return [...current, next];
    });
    setActiveDocumentId(tab.id);
  }, []);
  const pinDocumentTab = useCallback((documentId: string) => {
    setDocumentTabs(current => current.map(tab => tab.id === documentId ? {...tab, preview: false} : tab));
  }, []);
  const openDocument = async (documentId: string, result?:SessionResult) => {
    if (!state.work || state.work.kind === "video") return;
    if(agentWorkspaceAvailable){await navigate(state.work.kind==="novel"?"novel.reader":"drama.reader",documentId,result);return;}
    if (documentTools?.dirty) throw new Error("请先保存当前修改，再打开关联正文。");
    await navigate(state.work.kind === "novel" ? "novel.reader" : "drama.reader", documentId, result);
    setActiveDocumentId(documentId);
    setDirectoryVisible(true);
    setSidebarLayer("document"); setSidebarPanel("directory");
    setFocus(false);
    setNavigationVisible(!window.matchMedia("(max-width: 760px)").matches);
  };
  const closeDocumentTab = async (documentId: string) => {
    if (documentTools?.dirty) throw new Error("请先保存当前修改，再关闭文稿标签。");
    const index = documentTabs.findIndex(tab => tab.id === documentId);
    if (index < 0) return;
    const remaining = documentTabs.filter(tab => tab.id !== documentId);
    const next = remaining[index] ?? remaining[index - 1];
    setDocumentTabs(remaining);
    if (documentId === activeDocumentId && next) await openDocument(next.id);
    else if (documentId === activeDocumentId) { setActiveDocumentId(undefined); await navigate("work.profile"); }
  };
  const openPlugin = async (view: { key: string; owner: string; id: string }) => {
    const previous = active;
    await navigate(view.key);
    pluginReturn.current = previous;
    try {
      await desktop.view(view.owner, view.id);
    } catch (error) {
      await desktop.closeSurface();
      if (previous === "work.profile") setProfilePluginFocus({key: view.key, epoch: state.epoch});
      setActive(previous);
      throw error;
    }
  };
  const returnFromPlugin = async () => {
    if (pluginReturning.current) return;
    pluginReturning.current = true;
    await run(async () => {
      try {
        const target = pluginReturn.current;
        await navigate(target);
        if (target === "work.profile" && pluginView) setProfilePluginFocus({key: pluginView.key, epoch: state.epoch});
      } finally { pluginReturning.current = false; }
    });
  };
  async function selectLibraryWork(item: {work_ref: import("@hetu/plugin-sdk").WorkRef}, target?: string) {
    if (documentTools?.dirty) throw new Error("请先保存当前修改，再切换作品。");
    await desktop.library("open", {work_ref: item.work_ref});
    const next = await desktop.select(item.work_ref); setState(next);
    setManagementRoute(undefined);
    const surface = target ?? workEntrySurface();
    setNavigationVisible(!window.matchMedia("(max-width: 760px)").matches);
    setSidebarLayer(surface === "novel.reader" || surface === "drama.reader" || surface === "work.profile" ? "document" : "project");
    setSidebarPanel("directory");
    setFocus(false);
    setAgentOpen(false);
    setActive(surface);
  }
  async function navigateManagement(route: import("../work-change-group.ts").ManagementRoute) {
    const work_ref = route.kind === "group" ? route.group.work_ref : route.proposal.work_ref;
    if (!state.work || !sameWork(state.work, work_ref)) await selectLibraryWork({work_ref}, "work.management");
    setManagementRoute(route);
  }
  async function selectAgentWork(target?:import("@hetu/plugin-sdk").WorkRef,launch?:import("../agent-session-contract.ts").SessionLaunch){
    if(documentTools?.dirty)throw new Error("请先保存当前修改，再切换作品。");
    if(target&&!works.some(item=>!item.unavailable&&!item.archived&&sameWork(item.work_ref,target)))throw new Error("作品未在当前创作库中，请刷新后重试。");
    let next=state;
    if(target){await desktop.library("open",{work_ref:target});next=await desktop.select(target);}
    try{
      if(launch){
        const created=await desktop.agentSession("new",{...(target?{work_ref:target}:{scope:"library"}),launch,register_only:launch.surface==="gui"});
        if(launch.surface==="gui"){
          const reveal:SessionReveal={session_id:created.session_id,connect:true,handled:()=>setRevealSession(current=>current===reveal?undefined:current)};
          setRevealSession(reveal);
        }
      }
    }
    finally{setState(next);setAgentScope(target);setActive(target?"work.agent":"codex.library");setAgentOpen(true);setAgentExpanded(true);}
  }
  useEffect(()=>desktop.onAgentSession(event=>{
    if(event.type!=="bots/open-file")return;
    void (async()=>{await selectAgentWork(event.work_ref);setBotFileRequest(event);})().catch(error=>setNotice(error.message));
  }),[state,documentTools?.dirty,works]);
  async function openActivitySession(target: import("../agent-session-contract.ts").AgentAttentionTarget) {
    if (documentTools?.dirty) throw Error("请先保存当前文稿，再打开活动中的会话。");
    if (beforeAgentWorkspaceLeave.current && !await beforeAgentWorkspaceLeave.current()) return false;
    await desktop.closeSurface();
    await selectAgentWork(target.work_ref);
    if (target.bot_id) {
      const reveal = {
        bot_id: target.bot_id, session_id: target.session_id, work_ref: target.work_ref,
        handled: () => setBotSessionReveal(current => current === reveal ? undefined : current),
      };
      setBotSessionReveal(reveal);
      return true;
    }
    return new Promise<boolean>(resolve => {
      const request: SessionReveal = {
        session_id: target.session_id,
        handled: opened => {
          setRevealSession(current => current === request ? undefined : current);
          resolve(opened);
        },
      };
      setRevealSession(request);
    });
  }
  async function openActivityItem(target: BotActivity["target"], id: string) {
    if (documentTools?.dirty) throw Error("请先保存当前文稿，再打开活动中的事项。");
    if (beforeAgentWorkspaceLeave.current && !await beforeAgentWorkspaceLeave.current()) return false;
    await desktop.closeSurface();
    await selectAgentWork(target.work_ref);
    setActivityItem({
      id,
      item_ref: target.item_ref,
      opened: () => {
        setActivityItem(current => current?.id === id ? undefined : current);
        void desktop.agentSession("activity_item_seen", { id }).catch(error => setNotice(error.message));
      },
    });
    return true;
  }
  async function openActivityAccess(target: BotAccessActivity["target"]) {
    if (documentTools?.dirty) throw Error("请先保存当前文稿，再查看访问申请。");
    if (beforeAgentWorkspaceLeave.current && !await beforeAgentWorkspaceLeave.current()) return false;
    await desktop.closeSurface();
    await selectAgentWork(target.work_ref);
    const reveal = {bot_id:target.bot_id,access:{request_id:target.request_id},work_ref:target.work_ref,
      handled:()=>setBotSessionReveal(current=>current===reveal?undefined:current)};
    setBotSessionReveal(reveal);
    return true;
  }
  useEffect(()=>{
    if(!agentWorkspaceAvailable)return;
    return desktop.onAgentSession((event:AgentSessionEvent)=>{
      if(event.type==="agent_attention_open")void run(() => openActivitySession(event.target));
      if(event.type==="bot_run_notice_open")void run(async () => {
        if (documentTools?.dirty) throw Error("请先保存当前文稿，再查看 Bot 运行。");
        if (beforeAgentWorkspaceLeave.current && !await beforeAgentWorkspaceLeave.current()) return;
        await desktop.closeSurface();
        await selectAgentWork(event.work_ref);
        const reveal = {bot_id:event.run.bot_id,run:event.run,work_ref:event.work_ref,
          handled:()=>setBotSessionReveal(current=>current===reveal?undefined:current)};
        setBotSessionReveal(reveal);
      });
    });
  },[agentWorkspaceAvailable,state,documentTools?.dirty,works,run]);
  useEffect(() => desktop.onClosePlugin(value => {
    if (!pluginView || value.owner !== pluginView.owner || value.view !== pluginView.id || value.epoch !== state.epoch) return;
    void returnFromPlugin();
  }), [active, state.epoch]);
  useEffect(() => desktop.onOpenWork(value => {
    if (!pluginActive || value.epoch !== state.epoch || !state.work || !sameWork(value.work_ref, state.work)) return;
    const target = value.target === "profile" ? "work.profile" : value.target === "canon" ? "work.canon" : value.target === "manuscript" ? ({novel:"novel.reader",drama:"drama.reader",video:"video.review"}[state.work.kind as "novel"]) : undefined;
    if (target) void run(() => navigate(target));
  }), [active, state.epoch]);
  useEffect(() => desktop.onOpenDocument?.(value => {
    if (!state.work || !sameWork(value.work_ref, state.work)) return;
    void run(() => openDocument(value.document_id));
  }), [state.work, documentTools?.dirty]);
  useEffect(()=>{
    const open=(event:Event)=>{const value=(event as CustomEvent).detail;if(!state.work||!value?.work_ref||!sameWork(value.work_ref,state.work))return;void run(async()=>{if(documentTools?.dirty)throw new Error("请先保存当前修改，再打开预览内容。");if(value.document_id)await openDocument(value.document_id);else {if(["work.agent","codex.library"].includes(active))await navigate("work.resources");setAttachment({resource_id:value.resource_id,revision:value.revision,title:value.title});}setAgentOpen(false);setAgentExpanded(true);});};
    window.addEventListener("hetu:agent-document",open);window.addEventListener("hetu:agent-resource",open);return()=>{window.removeEventListener("hetu:agent-document",open);window.removeEventListener("hetu:agent-resource",open);};
  },[state.work,documentTools?.dirty,active]);
  useEffect(() => { const open = (event:Event) => { const ref=(event as CustomEvent).detail?.work_ref;if(ref&&state.work&&sameWork(ref,state.work)){setAgentScope(ref);setAgentOpen(true);setAgentExpanded(true);} };window.addEventListener("hetu:agent-open",open);return()=>window.removeEventListener("hetu:agent-open",open); },[state.work]);
  useEffect(()=>{
    const open=(event:Event)=>{const result=(event as CustomEvent).detail as import("../session-results.ts").SessionResult;
      if(result.state!=="verified")return;
      if(result.kind!=="work"&&(!state.work||!sameWork(result.work_ref,state.work)))return;
      void run(async()=>{
        if(documentTools?.dirty)throw new Error("请先保存当前修改，再打开会话成果。");
        if(result.kind==="work"){await selectLibraryWork({work_ref:result.work_ref});const next=await desktop.library("refresh");setState(next);setWorks(next.works??[]);}
        else if(result.kind==="document")await openDocument(result.reference.document_id,result);
        else if(result.kind==="resource"){await navigate("work.resources");setAttachment({resource_id:result.reference.resource_id,revision:result.reference.revision,title:result.title});}
        else if(result.kind==="submission"){
          await navigate("work.tasks");
          const {task_ref, submission_ref} = result.reference;
          setAgentStatus({state:"waiting_for_audit", taskId:task_ref.task_id,
            submissionId:submission_ref.submission_id, submissionSha256:submission_ref.sha256});
        }
        else if(result.kind==="bundle")await navigate("work.delivery");
        else if(result.kind==="video")await navigate("video.review",undefined,result);
        else if(result.kind==="plugin")await navigate("fallback:"+result.reference.owner_plugin_id,undefined,result);
        setAgentOpen(false);setAgentExpanded(false);
      });
    };
    window.addEventListener("hetu:session-result",open);return()=>window.removeEventListener("hetu:session-result",open);
  },[state.work,documentTools?.dirty,active]);
  const ai = async (object?: Record<string, unknown>) => {
    await requestAgent(active, object);
    setNotice(desktop.agentSessionHost ? "已放入当前会话草稿，请核对后发送。" : "已准备当前作品的协作请求，请在所选 Agent 中继续。");
  };
  const items = surfaces
    .list()
    .filter(({ value }) => value.kinds.includes(state.work?.kind))
    .filter(({id}) => id !== "work.agent" || desktop.agentSessionHost !== false);
  const contribution = items.find((item) => item.id === active)?.value;
  const Component = contribution?.component;
  const selected = works.find(
    (item) => JSON.stringify(item.work_ref) === JSON.stringify(state.work),
  );
  const title =
    active === "library"
      ? "创作库"
      : active === "plugins"
        ? "创作插件"
        : active === "settings"
          ? "本机设置"
          : active.startsWith("fallback:")
            ? "插件成果"
            : (contribution?.title ??
                state.views.find((v: any) => v.key === active)?.title ??
                "创作工作面");
  const readerActive = active === "novel.reader" || active === "drama.reader";
  const workMode = !!state.work && active !== "library" && active !== "codex.library";
  const agentRoute=active==="work.agent" || active==="codex.library";
  const agentVisible=agentWorkspaceAvailable && (agentOpen || agentRoute);
  useEffect(()=>{if(agentVisible)viewStorage.setItem("hetu-agent-workspace-scope",JSON.stringify(agentScope??null));},[agentVisible,agentScope]);
  useEffect(()=>{if(agentVisible)void desktop.maximize?.().catch(error=>setNotice(error.message));},[agentVisible]);
  const agentAvailable=windowWidth-(navigationVisible&&!focus?sidebarWidth+8:0);
  const agentFull=agentVisible && (agentRuntime || agentRoute || agentExpanded || agentAvailable<960);
  const shellNavigationVisible=agentFull&&agentMaximized?agentMaximizedNavigation:navigationVisible;
  const shellFocus=focus&&!agentFull&&!activityOpen;
  const showShellNavigation=shellNavigationVisible || activityOpen;
  useEffect(()=>{if(agentFull&&windowWidth<760){setNavigationVisible(false);setAgentMaximizedNavigation(false);}},[agentFull,windowWidth]);
  const toggleAgentNavigation=(visible?:boolean)=>{
    const previous=document.activeElement;
    if(agentMaximized)setAgentMaximizedNavigation(value=>visible??!value);else setNavigationVisible(value=>visible??!value);
    requestAnimationFrame(()=>{if(document.activeElement!==previous&&document.activeElement!==document.body)return;[...document.querySelectorAll<HTMLButtonElement>('.execution-navigation-header button[aria-label="折叠左侧栏"], .agent-workspace button[aria-label="展开左侧栏"]')].find(button=>button.checkVisibility())?.focus({preventScroll:true});});
  };
  useEffect(()=>{void desktop.windowLayout?.(agentFull?"terminal":"default").catch(error=>setNotice(error.message));},[agentFull]);
  const agentNavigation=useRef<{active:string;layer:SidebarLayer}>();
  useEffect(()=>{if(agentFull){agentNavigation.current={active,layer:sidebarLayer};setSidebarLayer("project");}else if(agentNavigation.current){if(agentNavigation.current.active===active)setSidebarLayer(agentNavigation.current.layer);agentNavigation.current=undefined;}},[agentFull]);
  const agentMaximum=Math.max(360,agentAvailable-600);
  const agentDockWidth=Math.max(360,Math.min(agentWidth,agentMaximum));
  const closeAgent=()=>{setAgentOpen(false);setAgentExpanded(false);if(agentRoute)void run(()=>navigate(workMode?agentReturn.current==="library"?"work.profile":agentReturn.current:"library"));};
  const expandAgent=()=>{if(agentRoute){setAgentOpen(true);setAgentExpanded(false);void run(()=>navigate(workMode?agentReturn.current==="library"?"work.profile":agentReturn.current:"library",undefined,undefined,true));}else setAgentExpanded(value=>!value);};
  useEffect(() => { setDocumentTabs([]); setActiveDocumentId(undefined); }, [state.work?.workspace_id, state.work?.kind, state.work?.object_id]);
  useEffect(() => { document.title = workMode ? selected?.title ?? "河图洛书" : "河图洛书"; }, [workMode, selected?.title]);
  const labels: Record<string, [string, IconName]> = {
    "work.profile": ["作品资料", "file"], "novel.reader": ["小说", "book"],
    "novel.outlines": ["作品大纲", "file"], "drama.reader": ["剧本", "file"], "video.review": ["视频", "film"],
    "work.tasks": ["参考稿审核", "shield"], "work.links": ["关联作品", "link"],
    "work.canon": ["作品设定", "layers"], "work.images": ["图片成果", "image"],
    "work.resources": ["资料与素材", "file"], "work.media": ["素材与线索", "image"],
    "work.versions": ["文稿版本", "branch"], "work.import": ["原稿导入", "file"],
    "work.changes": ["变更历史", "branch"],
    "work.delivery": ["作品交付", "export"], "work.management": ["管理方案", "shield"],
    "work.agent": ["Agent 协作", "sparkles"],
  };
  const navItem = (id: string) => {
    if(id==="work.agent"&&!agentWorkspaceAvailable)return null;
    const item = items.find((item) => item.id === id);
    if (!item) return null;
    const [label, icon] = labels[id] ?? [item.value.title, "file"];
    return <button key={id} data-work-surface={id} disabled={busy} className={active === id ? "selected" : ""} aria-current={active === id ? "page" : undefined}
      onClick={() => void run(() => navigate(id))}><Icon name={icon}/><span>{label}</span></button>;
  };
  const activeIn = (ids: readonly string[]) => ids.includes(active);
  const globalItem = (id: string, label: string, icon: IconName) => <button disabled={busy} className={active === id ? "selected" : ""}
    onClick={() => void run(() => navigate(id))}><Icon name={icon}/><span>{label}</span></button>;
  const openAIWorkspace=()=>{void run(async()=>{
    if(workMode){await navigate("work.agent");return;}
    let target=agentScope;
    if(!target)try{const saved=JSON.parse(viewStorage.getItem("hetu-agent-workspace-scope")??"null");target=works.find(item=>!item.unavailable&&!item.archived&&saved&&sameWork(item.work_ref,saved))?.work_ref;}catch{/* 无效视图记录不扩大作品范围。 */}
    if(!target){await navigate("codex.library");return;}
    if(!state.work||!sameWork(state.work,target)){await desktop.library("open",{work_ref:target});setState(await desktop.select(target));}
    await desktop.closeSurface();setAgentScope(target);setActive("work.agent");setAgentOpen(true);setAgentExpanded(true);
  });};
  const openWorkspace = (expected?: WorkRef) => run(async () => {
    const next = await desktop.open(expected);
    if (next) { setState(next); setWorks(next.works); setAgentOpen(false); setActive("library"); }
  });
  const createWork = (type: string, name: string) => run(async () => {
    if(desktop.agentSessionHost && desktop.promptDelivery){const request=await desktop.library("bootstrap",{kind:type,delivery:"draft"});await desktop.promptDelivery.send(request.prompt,"draft");setAgentScope(undefined);setActive("codex.library");}
    else await desktop.library("bootstrap", { kind: type });
    setNotice(desktop.agentSessionHost?"新建"+name+"请求已放入当前会话草稿，核对后发送；作品尚未创建。":"已准备新建" + name + "请求，请在所选 Agent 中继续；作品尚未创建。Agent 完成后刷新创作库。其间可以继续处理其他作品。");
  });
  return (
    <ActivityInboxProvider enabled={agentWorkspaceAvailable} open={activityOpen && !pluginActive} setOpen={setActivityOpen} onOpen={openActivitySession} onItem={openActivityItem} onAccess={openActivityAccess}>
    <Preferences.Provider value={state.preferences ?? {}}>
    <PageActionsTarget.Provider value={pageActionsTarget}>
    <Workbench.Provider value={{ sidebarLayer, setSidebarLayer, sidebarPanel, setSidebarPanel, directoryTarget, searchTarget, navigationVisible, setNavigationVisible, directoryVisible, setDirectoryVisible, inspector, setInspector, focus, setFocus, setDocumentTools, setDocumentTab: registerDocumentTab, pinDocumentTab, agentStatus, setAgentStatus }}>
      {pluginActive && desktop.windowControls?.titlebarInset && <div className="plugin-window-chrome" aria-hidden="true"/>}
      {!pluginActive && !agentFull && !workMode && <LibraryHeader actions={agentWorkspaceAvailable && <ActivityInboxButton/>} assets={libraryAssets} busy={busy} onOpen={() => void openWorkspace()} onCreate={(type, title) => void createWork(type, title)} onSettings={() => void desktop.settingsWindow("open")} onPlugins={() => void run(() => navigate("plugins"))} onToggleNavigation={() => setNavigationVisible(!navigationVisible)} onAIWorkspace={agentWorkspaceAvailable&&(!shellNavigationVisible||shellFocus)?openAIWorkspace:undefined} menu={<>{agentWorkspaceAvailable && <button onClick={openAIWorkspace}>打开终端工作区</button>}{agentWorkspaceAvailable&&<label>
                    外部 Agent{" "}
                    <select
                      aria-label="创作库协作客户端"
                      value={state.agentClient ?? "codex"}
                      disabled={busy}
                      onChange={(e) =>
                        void run(async () =>
                          setState(
                            await desktop.library("client", {
                              client: e.target.value,
                            }),
                          ),
                        )
                      }
                    >
                      <option value="codex">Codex</option>
                      <option value="claude-code">Claude Code</option>
                      <option value="workbuddy">WorkBuddy</option>
                      <option value="generic">其他客户端</option>
                    </select>
                  </label>}<InterfaceScale language={state.preferences?.language}/></>}/> }
      {!pluginActive && !agentFull && workMode && <WorkspaceHeader title={selected?.title ?? "当前作品"} kind={state.work.kind} onNavigation={() => {setNavigationVisible(!navigationVisible || focus); setFocus(false);}} navigationMenu={
        <details className="popover-menu sidebar-display-menu"><summary aria-label="侧栏显示" title="侧栏显示"><Icon name="chevron" size={12}/></summary><div className="menu-panel">
          <button aria-pressed={focus} onClick={() => setFocus(!focus)}>{focus ? "退出专注模式" : "启用专注模式"}</button>
          <hr/><span className="menu-caption">显示</span>
          <button aria-pressed={sidebarLayer === "project"} onClick={() => {setSidebarLayer("project"); setNavigationVisible(true); setFocus(false);}}>项目导航</button>
          <button aria-pressed={sidebarLayer === "document"} onClick={() => {setSidebarLayer("document"); setNavigationVisible(true); setFocus(false);}}>当前作品</button>
        </div></details>} switcher={
          <details className="workspace-switcher popover-menu">
            <summary><span className="workspace-title">{selected?.title ?? "当前作品"}</span><span className="workspace-kind">{{ novel: "小说", drama: "剧本", video: "视频" }[state.work.kind as "novel"]}</span><Icon name="chevron" size={12}/></summary>
            <div className="menu-panel">
              <button disabled={busy} onClick={() => void run(() => navigate("library"))}>返回创作库</button>
              <button disabled={busy} onClick={() => void openWorkspace()}>打开作品</button>
              {works.filter((item) => !item.unavailable).map((item) => <button key={item.work_ref.object_id} disabled={busy} onClick={() => void run(() => selectLibraryWork(item))}>{item.title}</button>)}
            </div>
          </details>}>
          {readerActive && !agentFull && <IconButton icon="list" label={state.work.kind === "drama" ? "分集目录" : "卷章目录"} aria-pressed={sidebarLayer === "document" && sidebarPanel === "directory" && navigationVisible && !focus} onClick={() => { const open = sidebarLayer !== "document" || sidebarPanel !== "directory" || !navigationVisible || focus; setSidebarLayer("document"); setSidebarPanel("directory"); setDirectoryVisible(true); setNavigationVisible(open); setFocus(false); }}/ >}
          {readerActive && !agentFull && <DocumentTabs tabs={documentTabs} activeId={activeDocumentId} onSelect={id => void run(() => openDocument(id))} onPin={pinDocumentTab} onClose={id => void run(() => closeDocumentTab(id))}/>}
        <div className="topbar-actions">
          {agentWorkspaceAvailable && <ActivityInboxButton/>}
          {agentWorkspaceAvailable && !agentRoute && <IconButton icon="sparkles" label={agentOpen?"收起终端会话":"打开终端会话"} aria-pressed={agentOpen} onClick={()=>{setAgentScope(state.work);setAgentOpen(value=>!value);setAgentExpanded(true);}}/>}
          {workMode && !agentFull && !attachment && !active.startsWith("fallback:") && (readerActive || !Component) &&
            <button className="ai-button" disabled={busy || readerActive && !!documentTools?.composing} aria-label="让 AI 处理" onClick={() => void run(async () => { if (readerActive && documentTools) documentTools.ai(); else await ai(); })}>
              <Icon name="sparkles"/><span>让 AI 处理</span>
            </button>
          }
          {readerActive && !agentFull && !attachment && documentTools && <span className="save-state" aria-live="polite"><Icon name="check" size={13}/>{documentTools.readOnly ? documentTools.busy ? "正在读取…" : documentTools.readOnlyLabel??"参考稿 只读" : documentTools.composing ? "正在输入…" : documentTools.busy ? "正在保存…" : documentTools.dirty ? "有未保存修改" : "修订已保存"}</span>}
          <IconButton icon="settings" label="本机设置" onClick={() => void desktop.settingsWindow("open")}/>
          {workMode && desktop.windowControls?.zoom !== false && <IconButton icon="expand" label="缩放窗口" onClick={() => void desktop.zoom()}/>}
          {readerActive && !agentFull && !attachment && documentTools && <>
            <button className="primary" disabled={documentTools.busy || documentTools.composing || !documentTools.dirty} onClick={documentTools.save}>保存修订</button>
          </>}
          <details className="popover-menu topbar-more"><summary aria-label="更多操作" title="更多操作"><Icon name="more"/></summary><div className="menu-panel">
            <button disabled={busy} onClick={() => void openWorkspace()}>打开作品</button>
            {workMode&&!readerActive&&<button disabled={busy} onClick={event=>{event.currentTarget.closest("details")!.open=false;setProfessional(true);}}>专业工具</button>}
            {readerActive && <button aria-pressed={focus} onClick={() => setFocus(!focus)}>{focus ? "退出专注" : "专注阅读"}</button>}


            <InterfaceScale language={state.preferences?.language}/>
            <button disabled={busy} onClick={() => void run(() => navigate("plugins"))}>创作插件</button>
            <button onClick={() => void desktop.settingsWindow("open")}>本机设置</button>
          </div></details>
        </div>
      </WorkspaceHeader>}
      <div style={{"--navigation-width": `${sidebarWidth}px`} as React.CSSProperties} className={"layout" + (workMode ? " workspace-layout" : " library-layout") + (!showShellNavigation || shellFocus ? " navigation-hidden" : "") + (shellFocus ? " focus-mode" : "") + (agentVisible?" agent-open":"") + (agentFull?" agent-full":"")+(agentFull&&agentMaximized?" agent-immersive":"")}>
        {!pluginActive && !agentFull && showShellNavigation && !shellFocus && <button className="navigation-backdrop" aria-label="关闭导航浮层" onClick={()=>{setActivityOpen(false);setNavigationVisible(false);}}/>}
        {!pluginActive && <aside className="project-navigation" hidden={agentFull} aria-label={workMode ? "项目导航" : "创作库导航"}>
          {activityOpen && !agentFull && <ActivityInboxSidebar/>}
          <div className="activity-other-navigation" hidden={activityOpen}>
          {workMode ? <><WorkSidebar layer={sidebarLayer} panel={sidebarPanel} onLayer={setSidebarLayer} onPanel={panel => {setAttachment(undefined); setSidebarPanel(panel); setDirectoryVisible(true);}}
            title={selected?.title ?? "当前作品"} updatedAt={selected?.updated_at} subtitle={{novel:"小说",drama:"剧本",video:"视频"}[state.work.kind as "novel"]}
            cover={<WorkCover work={state.work} title={selected?.title ?? "当前作品"} compact/>} onProfile={() => void run(() => navigate("work.profile"))} profileActive={active === "work.profile"} project={<>
            <button className="back-library" disabled={busy} onClick={() => void run(() => navigate("library"))}><Icon name="back" size={13}/>返回创作库</button>
            <div className="navigation-scroll">
              {agentWorkspaceAvailable&&<LibraryNavigation kind={kind} active={active} busy={busy} onKind={id=>{setKind(id);void run(()=>navigate("library"));}} onPlugins={()=>void run(()=>navigate("plugins"))} onAIWorkspace={openAIWorkspace}/>}
              {workNavigationOrder.profile.map(navItem)}
              <NavigationGroup title="创作资料" active={activeIn(workNavigationOrder.materials)}>{workNavigationOrder.materials.map(navItem)}</NavigationGroup>
              <NavigationGroup title="协作与审核" active={activeIn(workNavigationOrder.collaboration)}>
                {workNavigationOrder.collaboration.map(navItem)}
              </NavigationGroup>
              <div className="navigation-divider"/>
              {navItem(state.work.kind === "novel" ? "novel.reader" : state.work.kind === "drama" ? "drama.reader" : "video.review")}
              <NavigationGroup title="版本与交付" active={activeIn(workNavigationOrder.versions)}>{workNavigationOrder.versions.map(navItem)}</NavigationGroup>
              <NavigationGroup title="本机与扩展" active={["plugins"].includes(active)}>{globalItem("plugins", "创作插件", "plugin")}</NavigationGroup>
            </div>
            </>}>
            <div role="tabpanel" id="sidebar-panel-directory" aria-labelledby="sidebar-tab-directory" hidden={sidebarPanel !== "directory"}>
              {readerActive ? <div ref={setDirectoryTarget} className="navigation-directory"/> : !agentFull&&<SidebarDirectory work={state.work} onOpen={documentId => void run(() => openDocument(documentId))}/>}
            </div>
            <div role="tabpanel" id="sidebar-panel-tasks" aria-labelledby="sidebar-tab-tasks" hidden={sidebarPanel !== "tasks"}>
              <SidebarTasks notify={setNotice} key={JSON.stringify(state.work)} work={state.work} active={sidebarLayer === "document" && sidebarPanel === "tasks"} onAI={() => void run(() => requestAgent("work.tasks"))} onOpen={taskId => void run(async () => {await navigate("work.tasks"); setAgentStatus({state:"waiting_for_audit",taskId});})}/>
            </div>
            <div role="tabpanel" id="sidebar-panel-attachments" aria-labelledby="sidebar-tab-attachments" hidden={sidebarPanel !== "attachments"}>
              <SidebarAttachments key={JSON.stringify(state.work)} work={state.work} active={sidebarLayer === "document" && sidebarPanel === "attachments"} notify={setNotice} selected={attachment} onOpen={(item, trigger) => {attachmentTrigger.current = trigger; setAttachment(item); if (window.matchMedia("(max-width: 760px)").matches) setNavigationVisible(false);}} onNavigate={id => void run(() => navigate(id))}/>
            </div>
            <div role="tabpanel" id="sidebar-panel-search" aria-labelledby="sidebar-tab-search" hidden={sidebarPanel !== "search"}>
              {readerActive ? <div ref={setSearchTarget} className="navigation-search"/> : <><div className="sidebar-panel-heading"><strong>查找</strong></div><p className="sidebar-empty">{state.work.kind === "video" ? "请在视频目录中选择需要查看的成果。" : "打开正文后查找当前稿件或整部作品。"}</p><button onClick={() => void run(() => navigate(state.work.kind === "novel" ? "novel.reader" : state.work.kind === "drama" ? "drama.reader" : "video.review"))}><Icon name="search"/>打开{state.work.kind === "video" ? "视频" : "正文"}</button></>}
            </div>
          </WorkSidebar></> : <LibraryNavigation kind={kind} active={active} busy={busy} onKind={id => { setKind(id); void run(() => navigate("library")); }} onPlugins={() => void run(() => navigate("plugins"))} onAIWorkspace={agentWorkspaceAvailable?openAIWorkspace:undefined}/>
          }
          </div>
        </aside>}
        {!pluginActive && !agentFull && shellNavigationVisible && !shellFocus && <NavigationResize width={sidebarWidth} onWidth={setSidebarWidth} onCollapse={() => {
          if(agentFull&&agentMaximized){setAgentMaximizedNavigation(false);return;}
          setNavigationVisible(false);
          document.querySelector<HTMLElement>('.sidebar-header-controls button, .library-navigation-toggle button')?.focus({preventScroll: true});
        }}/>}
        <main
          hidden={!!attachment}
          className={pluginActive ? "plugin-page" : readerActive ? "reader-main" : "page-main"}
          aria-labelledby={!pluginActive && active === "library" ? "library-title" : undefined}
          aria-label={pluginActive ? "插件工作区" : readerActive ? "文稿工作区" : active === "library" ? undefined : "工作台内容"}
          aria-busy={busy || initializing ? "true" : undefined}
        >
          {pluginActive && pluginView.navigation !== "integrated" && <nav className="plugin-page-navigation" aria-label="插件页面导航"><button disabled={busy} aria-label="返回工作台" onClick={() => void returnFromPlugin()}><Icon name="back" size={14}/>返回</button></nav>}
          {!pluginActive && active !== "library" && !readerActive && !Component && !active.startsWith("fallback:") && <div className="toolbar"><div><h1>{title}</h1></div>{active === "plugins" && <button disabled={busy} onClick={() => void run(async () => setState(await desktop.install()))}>安装插件包</button>}</div>}
          {!pluginActive && active !== "work.tasks" && <AuditStatus
            state={agentStatus.state}
            message={agentStatus.message}
            onReview={() => void run(() => navigate("work.tasks"))}
          />}
          {active === "codex.library" || active === "work.agent" ? null : active === "library" ? (
            <LibraryContent works={works} assets={libraryAssets} appearance={appearance} kind={kind} busy={busy} loading={initializing} error={libraryError} initialListMode={state.preferences?.library_list ?? false} view={{value:libraryView,onChange:setLibraryView}} onKind={setKind} onOpen={() => void openWorkspace()} onRelocate={item => void openWorkspace(item.work_ref)} onReview={(item, review) => void run(async () => {
              await selectLibraryWork(item, "work.tasks");
              setAgentStatus({state:"waiting_for_audit", taskId:review.taskId, submissionId:review.submissionId,
                submissionSha256:review.submissionSha256});
            })} onRemoveRegistration={item => run(async () => {
                const next = await desktop.library("remove_registration", {work_ref: item.work_ref, location_missing: item.location_missing === true});
                setState(next); setWorks(next.works ?? []);
              })} onCreate={(type,title) => void createWork(type,title)} onRefresh={() => void run(refreshLibrary)} onSelect={item => void run(() => selectLibraryWork(item))} onContextError={error => setNotice(error.message)} contextItems={item => [
              {id: "open", label: "打开", disabled: busy || item.unavailable, action: () => run(() => selectLibraryWork(item))},
              {id: "profile", label: "作品资料", disabled: busy || item.unavailable, action: () => run(() => selectLibraryWork(item, "work.profile"))},
              {id: "copy-title", label: "复制名称", action: () => desktop.copy(item.title)},
              {id: "review", separator: true},
              {id: "history", label: "版本历史", disabled: busy || item.unavailable || item.work_ref.kind === "video", action: () => run(() => selectLibraryWork(item, "work.versions"))},
              {id: "export", label: "作品交付", disabled: busy || item.unavailable || item.work_ref.kind === "video", action: () => run(() => selectLibraryWork(item, "work.delivery"))},
              {id: "archive", label: item.archived ? "从废纸篓恢复" : "移入废纸篓", disabled: busy || item.unavailable, action: () => run(async () => {
                await desktop.library("archive", {work_ref: item.work_ref, archived: !item.archived});
                const next = await desktop.library("refresh"); setState(next); setWorks(next.works ?? []);
              })},
            ]}/>
          ) : active === "plugins" ? (
            <AuthoringPlugins state={state} busy={busy} run={run} setState={setState} navigate={navigate}/>
          ) : active.startsWith("fallback:") ? (
            <div className="content workbench-page"><PluginResults key={active + state.epoch} owner={active.slice(9)}
              selection={sessionResult?.kind==="plugin"&&sameWork(sessionResult.work_ref,state.work)?sessionResult.reference as PluginResultReference:undefined}
              title={state.plugins.find((plugin: any) => plugin.id === active.slice(9))?.display["zh-CN"] ?? "插件"}
              enabled={state.plugins.some((plugin: any) => plugin.id === active.slice(9) && plugin.state === "active")}
              back={() => void run(() => navigate("plugins"))}/></div>
          ) : Component ? (
            <div className={readerActive ? "content manuscript-content" : "content workbench-page"} data-surface={active}>
              {!readerActive && active !== "work.agent" && <div className="surface-heading"><h1>{title}</h1><div className="surface-heading-actions" ref={setPageActionsTarget}/></div>}
              <SurfaceErrorBoundary resetKey={active + state.epoch + (sessionResult?.id??"")} title={title+"暂时无法显示"}><Component
                key={active + state.epoch + (sessionResult?.id??"") + (active === "work.management" ? managementRoute?.kind === "proposal" ? managementRoute.proposal.proposal_id : managementRoute?.kind ?? "" : "")}
                work={state.work}
                managementRoute={active === "work.management" ? managementRoute : undefined}
                navigateManagement={route => void run(() => navigateManagement(route))}
                documentId={readerActive ? activeDocumentId : undefined}
                documentResult={readerActive&&sessionResult?.kind==="document"&&sameWork(sessionResult.work_ref,state.work)?sessionResult.reference as DocumentResultReference:undefined}
                videoResult={sessionResult?.kind==="video"&&sameWork(sessionResult.work_ref,state.work)?sessionResult.reference as VideoResultReference:undefined}
                notify={setNotice}
                ai={(object) => void run(() => ai(object))}
                reviewTask={(taskId) => { setAgentStatus({ state: "waiting_for_audit", taskId }); setActive("work.tasks"); }}
                openDocument={documentId => void run(() => openDocument(documentId))}
                openContent={() => void run(() => navigate(state.work.kind === "novel" ? "novel.reader" : state.work.kind === "drama" ? "drama.reader" : "video.review"))}
                plugins={state.views}
                openPlugin={view => void run(() => openPlugin(view))}
                pluginReturnFocus={profilePluginFocus && profilePluginFocus.epoch === state.epoch ? {key: profilePluginFocus.key, handled: () => setProfilePluginFocus(undefined)} : undefined}
              /></SurfaceErrorBoundary>
            </div>
          ) : (
            <div className="surface" ref={surface} />
          )}
        </main>
        {attachment && <main className="attachment-main" aria-label="附件工作区" onKeyDown={event => {
          if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing && !document.querySelector("dialog[open]")) {event.preventDefault(); event.stopPropagation(); closeAttachment();}
        }}><ResourceReading key={attachment.resource_id + ":" + attachment.revision} selection={attachment} onClose={closeAttachment} onManage={() => void run(() => navigate("work.resources"))} onAI={() => void run(() => requestAgent("work.resources", {resource_id: attachment.resource_id, revision: attachment.revision}))}/></main>}
        {agentWorkspaceAvailable && <AgentWorkspace botSessionReveal={botSessionReveal && (agentScope ? botSessionReveal.work_ref && sameWork(botSessionReveal.work_ref, agentScope) : !botSessionReveal.work_ref) ? botSessionReveal : undefined} activityItem={activityItem} activity={agentFull && !showShellNavigation && <ActivityInboxButton/>} revealSession={revealSession} beforeLeaveRef={beforeAgentWorkspaceLeave} botFileRequest={botFileRequest&&(agentScope?botFileRequest.work_ref&&sameWork(botFileRequest.work_ref,agentScope):!botFileRequest.work_ref)?botFileRequest:undefined} onHandledNotice={dismissAgentNotice} onRuntimeChange={setAgentRuntime} works={works} onScope={target=>selectAgentWork(target)} onLaunch={async(launch,target)=>{try{await selectAgentWork(target,launch);return true;}catch(error){setNotice((error as Error).message);return false;}}} key={agentScope?JSON.stringify(agentScope):"library"} work={agentScope} documentRequest={agentDocumentRequest&&agentScope&&sameWork(agentDocumentRequest.work_ref,agentScope)?agentDocumentRequest:undefined} visible={agentVisible} full={agentFull} width={agentDockWidth} maxWidth={agentMaximum} onWidth={setAgentWidth} onClose={closeAgent} onExpand={expandAgent} notify={setNotice} maximized={agentMaximized&&agentFull} fullscreen={windowFullscreen} onMaximize={()=>{setAgentExpanded(true);setAgentMaximized(value=>!value);}} onFullscreen={desktop.fullscreen?()=>{void desktop.fullscreen!("set",!windowFullscreen).catch(error=>setNotice(error.message));}:undefined} navigationVisible={shellNavigationVisible&&!shellFocus} onNavigation={toggleAgentNavigation} navigationWidth={sidebarWidth} onNavigationWidth={setSidebarWidth} onLibrary={()=>void run(()=>navigate("library"))} onWorkSurface={page=>navigate(page)}/ >}
      </div>
      {settingsOpen && <dialog ref={embeddedSettings} className="embedded-settings" aria-label="设置" onCancel={event=>{if(event.target!==event.currentTarget)return;event.preventDefault();window.dispatchEvent(new Event("hetu:settings-close-request"));}}><SettingsApp embedded/></dialog>}
      {professional&&state.work&&<ProfessionalToolsDialog key={JSON.stringify(state.work)} work={state.work} target={{page:["work.profile","work.canon","novel.outlines","work.resources","work.tasks","work.images","work.media"].includes(active)?active:"work.profile",object:{}}} onClose={()=>setProfessional(false)}/>}
      {notice && <div className="notice workbench-notice" role="status">{notice}<IconButton icon="close" label="关闭提示" onClick={()=>setNotice("")}/></div>}
    </Workbench.Provider>
    </PageActionsTarget.Provider>
    </Preferences.Provider>
    </ActivityInboxProvider>
  );
}
function SettingsApp({embedded=false}:{embedded?:boolean}) {
  const [notice, setNotice] = useState("");
  useEffect(() => {
    if(!embedded)document.documentElement.dataset.window = "settings";
    document.title = "设置";
    const remove = embedded ? desktop.onPreferences(applyPreferences) : watchPreferences(applyPreferences);
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing && event.keyCode !== 229 && !document.querySelector("dialog[open]")) void desktop.settingsWindow("close");
    };
    window.addEventListener("keydown", close);
    return () => { remove(); window.removeEventListener("keydown", close); };
  }, []);
  return <main className="settings-window"><DesktopSettings notify={setNotice} changed={applyPreferences}/>{notice && <p className="settings-window-notice" role="status">{notice}</p>}</main>;
}
function WorkbenchRoot() {
  usePopoverMenus();
  useEffect(() => desktop.onZoomCommand?.(direction => {
    const active = document.activeElement;
    if (document.hasFocus() && active?.closest(".agent-chat") &&
        !active.dispatchEvent(new CustomEvent("hetu:chat-zoom", {bubbles:true, cancelable:true, detail:direction}))) return;
    void desktop.interfaceScale("get").then(current => desktop.interfaceScale("set", {
      value: direction === 0 ? 100 : nextInterfaceScale(current, direction),
    })).catch(console.error);
  }), []);
  useEffect(() => {
    if (!desktop.agentSessionHost) return;
    return desktop.onNotificationAudio?.(audio => { void playNotificationAudio(audio).catch(() => {}); });
  }, []);
  useEffect(() => {
    if (!desktop.windowControls?.titlebarInset) return;
    const update = ({inset, scale}: {inset: boolean; scale: number}) => {
      document.documentElement.dataset.windowChrome = inset ? "inset" : "fullscreen";
      document.documentElement.style.setProperty("--window-controls-inset", `${84 / scale}px`);
    };
    update({inset: true, scale: 1});
    return desktop.onWindowChrome?.(update);
  }, []);
  return <ContextMenuProvider><ShortcutRuntime/><TextContextMenus>{new URLSearchParams(location.search).get("view") === "settings" ? <SettingsApp/> : <AgentPromptOwner><App/></AgentPromptOwner>}</TextContextMenus></ContextMenuProvider>;
}
createRoot(document.getElementById("root")!).render(<WorkbenchRoot/>);
