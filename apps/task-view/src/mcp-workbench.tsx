import React, {useCallback, useEffect, useLayoutEffect, useRef, useState} from "react";
import {createRoot} from "react-dom/client";
import {sameWork, type WorkRef} from "@hetu/plugin-sdk";
import {ContextMenuProvider, DocumentTabs, LibraryContent, LibraryNavigation, NavigationGroup, NavigationResize, WorkSidebar, clampNavigationWidth, navigationWidth, usePopoverMenus, type DocumentTab, type LibraryViewState, type SidebarLayer, type SidebarPanel} from "@hetu/workbench-ui";
import {desktop, requestAgent} from "../../desktop/src/renderer/bridge.ts";
import {useAuthoringState} from "../../desktop/src/renderer/authoring-state.ts";
import {AuthoringPlugins} from "../../desktop/src/renderer/authoring-pages.tsx";
import {surfaces} from "../../desktop/src/renderer/contributions.tsx";
import {Preferences, applyPreferences, useEffectiveAppearance} from "../../desktop/src/renderer/preferences.tsx";
import {Icon, IconButton, PageActionsTarget, Workbench, type AgentStatus, type DocumentTools, type IconName} from "../../desktop/src/renderer/workbench.tsx";
import {SidebarAttachments, SidebarDirectory, SidebarTasks} from "../../desktop/src/renderer/work-sidebar-panels.tsx";
import {ResourceReading, type ResourceSelection} from "../../desktop/src/renderer/resource-reading.tsx";
import {WorkCover} from "../../desktop/src/renderer/work-cover.tsx";
import {PluginResults} from "../../desktop/src/renderer/plugin-results.tsx";
import {ProfessionalToolsDialog} from "../../desktop/src/renderer/professional-tools.tsx";
import {TextContextMenus} from "../../desktop/src/renderer/text-context-menus.tsx";
import {InterfaceScale} from "../../desktop/src/renderer/interface-scale.tsx";
import {documentSelectionKey, viewStorage} from "../../desktop/src/renderer/view-storage.ts";
import {McpSettings} from "./mcp-settings.tsx";
import {libraryAssets} from "./workbench/assets.ts";
import "./mcp-workbench.css";

const sections = [
  {title: "创作资料", ids: ["novel.outlines", "work.canon", "work.images", "work.resources", "work.media"]},
  {title: "协作与审核", ids: ["work.tasks", "work.links", "work.management"]},
  {title: "版本与交付", ids: ["work.changes", "work.versions", "work.import", "work.delivery"]},
];
const labels: Record<string, [string, IconName]> = {
  "work.profile": ["作品资料", "file"], "novel.reader": ["小说", "book"], "drama.reader": ["剧本", "file"], "video.review": ["视频", "film"],
  "novel.outlines": ["作品大纲", "file"], "work.canon": ["作品设定", "layers"], "work.images": ["图片成果", "image"], "work.resources": ["资料与素材", "file"], "work.media": ["素材与线索", "image"],
  "work.tasks": ["参考稿审核", "shield"], "work.links": ["关联作品", "link"], "work.management": ["管理方案", "shield"], "work.versions": ["文稿版本", "branch"], "work.import": ["原稿导入", "file"], "work.delivery": ["作品交付", "export"],
  "work.changes": ["变更历史", "branch"],
};

/** MCP App自己装配内容工作面，Agent对话始终由外部宿主持有。 */
function McpWorkbench() {
  const [active, setActive] = useState("library");
  const [managementRoute, setManagementRoute] = useState<import("../../desktop/src/work-change-group.ts").ManagementRoute>();
  const [agentStatus, setAgentStatus] = useState<AgentStatus>({state: "idle"});
  const {state, setState, works, setWorks, busy, initializing, run, refresh, libraryError, refreshLibrary, notice, setNotice} = useAuthoringState(route => {
    setActive(route.task_id ? "work.tasks" : "work.profile");
    setSidebarLayer(route.task_id ? "project" : "document");
    if (route.task_id) setAgentStatus({state: "waiting_for_audit", taskId: route.task_id,
      submissionId: route.submission_ref?.submission_id, submissionSha256: route.submission_ref?.sha256});
  });
  const [kind, setKind] = useState("all");
  const [libraryView, setLibraryView] = useState<LibraryViewState>({search: "", status: "all"});
  const [navigationVisible, setNavigationVisible] = useState(!matchMedia("(max-width:760px)").matches);
  const [sidebarWidth, setSidebarWidth] = useState(() => clampNavigationWidth(Number(viewStorage.getItem("hetu-mcp-sidebar-width")) || navigationWidth.initial));
  const [sidebarLayer, setSidebarLayer] = useState<SidebarLayer>("document");
  const [sidebarPanel, setSidebarPanel] = useState<SidebarPanel>("directory");
  const [directoryTarget, setDirectoryTarget] = useState<HTMLDivElement | null>(null);
  const [searchTarget, setSearchTarget] = useState<HTMLDivElement | null>(null);
  const [directoryVisible, setDirectoryVisible] = useState(true);
  const [openingContent, setOpeningContent] = useState(false);
  const [inspector, setInspector] = useState(false), [focus, setFocus] = useState(false);
  const [documentTools, setDocumentTools] = useState<DocumentTools>();
  const [documentTabs, setDocumentTabs] = useState<DocumentTab[]>([]), [activeDocumentId, setActiveDocumentId] = useState<string>();
  const [attachment, setAttachment] = useState<ResourceSelection>();
  const attachmentTrigger = useRef<HTMLButtonElement>();
  const [pageActionsTarget, setPageActionsTarget] = useState<HTMLDivElement | null>(null);
  const [professional, setProfessional] = useState(false), [settingsOpen, setSettingsOpen] = useState(false);
  const settingsDialog = useRef<HTMLDialogElement>(null), settingsTrigger = useRef<HTMLElement>();
  const pluginReturn = useRef("plugins"), pluginReturning = useRef(false);
  const [profilePluginFocus, setProfilePluginFocus] = useState<{key: string; epoch: number}>();
  const appearance = useEffectiveAppearance();
  const selected = state.work ? works.find(item => sameWork(item.work_ref, state.work)) : undefined;
  const workMode = !!state.work && active !== "library";
  const readerActive = ["novel.reader", "drama.reader"].includes(active);
  const pluginView = state.views.find((view: any) => view.key === active);
  const items = surfaces.list().filter(item => item.value.kinds.includes(state.work?.kind));
  const contribution = items.find(item => item.id === active)?.value, Component = contribution?.component;
  const title = active === "library" ? "创作库" : active === "plugins" ? "创作插件" : active.startsWith("fallback:") ? "插件成果" : contribution?.title ?? pluginView?.title ?? "创作内容";
  const contentRoute = (work: WorkRef) => ({novel: "novel.reader", drama: "drama.reader", video: "video.review"})[work.kind];
  useEffect(() => {viewStorage.setItem("hetu-mcp-sidebar-width", String(sidebarWidth));}, [sidebarWidth]);
  useEffect(() => {
    const query = matchMedia("(max-width:760px)"), collapse = () => {if (query.matches) setNavigationVisible(false);};
    query.addEventListener("change", collapse); return () => query.removeEventListener("change", collapse);
  }, []);
  useLayoutEffect(() => {
    if ((!navigationVisible || focus) && document.activeElement?.closest(".project-navigation"))
      document.querySelector<HTMLElement>("main .manuscript-stage, .mcp-app-topbar button")?.focus({preventScroll: true});
  }, [navigationVisible, focus]);
  useEffect(() => {
    setDocumentTabs([]); setActiveDocumentId(undefined); setAttachment(undefined); setProfessional(false);
  }, [state.work?.workspace_id, state.work?.kind, state.work?.object_id]);
  useEffect(() => {document.title = workMode ? selected?.title ?? "河图洛书" : "河图洛书";}, [workMode, selected?.title]);
  useEffect(() => {
    const open = (event: Event) => {
      const show = (event as CustomEvent).detail === "open";
      if (show) settingsTrigger.current = document.activeElement as HTMLElement;
      setSettingsOpen(show);
      if (!show) requestAnimationFrame(() => settingsTrigger.current?.isConnected && settingsTrigger.current.focus({preventScroll: true}));
    };
    window.addEventListener("hetu:settings-window", open); return () => window.removeEventListener("hetu:settings-window", open);
  }, []);
  useEffect(() => {if (settingsOpen) settingsDialog.current?.showModal();}, [settingsOpen]);
  useEffect(() => desktop.onPluginsChanged(value => {
    setState(value); if (pluginView) {setActive(pluginReturn.current); setNotice("插件状态已更新，可重新打开工作面。恢复稿已保留。");}
  }), [pluginView?.key]);
  async function navigate(id: string, documentId?: string) {
    if (documentTools?.dirty && id !== active) throw new Error("请先保存当前修改，再切换工作面。");
    const opensReader = !readerActive && (id === "novel.reader" || id === "drama.reader");
    if (opensReader) setOpeningContent(true);
    try {
      await desktop.closeSurface();
    } finally {
      if (opensReader) setOpeningContent(false);
    }
    setManagementRoute(undefined);
    setProfilePluginFocus(undefined);
    setAttachment(undefined); setProfessional(false);
    if (documentId && state.work) viewStorage.setItem(documentSelectionKey(state.work), documentId);
    if (state.work) setSidebarLayer(["work.profile", "novel.reader", "drama.reader"].includes(id) ? "document" : "project");
    setActive(id);
    if (matchMedia("(max-width:760px)").matches) setNavigationVisible(false);
  }
  async function selectWork(item: {work_ref: WorkRef}, target = "work.profile") {
    if (documentTools?.dirty) throw new Error("请先保存当前修改，再切换作品。");
    const next = await desktop.library("open", {work_ref: item.work_ref});
    setManagementRoute(undefined);
    setState(next); setWorks(next.works ?? []);
    setNavigationVisible(!matchMedia("(max-width:760px)").matches); setSidebarLayer(target === "work.profile" ? "document" : "project");
    setSidebarPanel("directory"); setFocus(false); setActive(target);
  }
  async function navigateManagement(route: import("../../desktop/src/work-change-group.ts").ManagementRoute) {
    const work_ref = route.kind === "group" ? route.group.work_ref : route.proposal.work_ref;
    if (!state.work || !sameWork(state.work, work_ref)) await selectWork({work_ref}, "work.management");
    setManagementRoute(route);
  }
  async function openDocument(id: string) {
    if (!state.work || state.work.kind === "video") return;
    if (documentTools?.dirty) throw new Error("请先保存当前修改，再打开关联正文。");
    await navigate(contentRoute(state.work), id); setActiveDocumentId(id); setDirectoryVisible(true);
    setSidebarLayer("document"); setSidebarPanel("directory"); setFocus(false); setNavigationVisible(!matchMedia("(max-width:760px)").matches);
  }
  const registerDocumentTab = useCallback((tab: DocumentTab | undefined) => {
    if (!tab) return;
    const next = {...tab, preview: tab.preview ?? true};
    setDocumentTabs(current => {
      const same = current.findIndex(item => item.id === next.id);
      if (same >= 0) return current.map((item, index) => index === same ? {...item, ...next, preview: item.preview === false ? false : next.preview} : item);
      const preview = current.findIndex(item => item.preview);
      return preview >= 0 ? current.map((item, index) => index === preview ? next : item) : [...current, next];
    }); setActiveDocumentId(tab.id);
  }, []);
  const pinDocumentTab = useCallback((id: string) => setDocumentTabs(current => current.map(tab => tab.id === id ? {...tab, preview: false} : tab)), []);
  async function closeDocumentTab(id: string) {
    if (documentTools?.dirty) throw new Error("请先保存当前修改，再关闭文稿标签。");
    const index = documentTabs.findIndex(tab => tab.id === id); if (index < 0) return;
    const remaining = documentTabs.filter(tab => tab.id !== id), next = remaining[index] ?? remaining[index - 1]; setDocumentTabs(remaining);
    if (id === activeDocumentId) {if (next) await openDocument(next.id); else {setActiveDocumentId(undefined); await navigate("work.profile");}}
  }
  async function openPlugin(view: {key: string; owner: string; id: string}) {
    const previous = active; await navigate(view.key); pluginReturn.current = previous;
    try {await desktop.view(view.owner, view.id);} catch (error) {
      await desktop.closeSurface();
      if (previous === "work.profile") setProfilePluginFocus({key: view.key, epoch: state.epoch});
      setActive(previous);
      throw error;
    }
  }
  async function returnFromPlugin() {
    if (pluginReturning.current) return;
    pluginReturning.current = true;
    await run(async () => {try {
      const target = pluginReturn.current;
      await navigate(target);
      if (target === "work.profile" && pluginView) setProfilePluginFocus({key: pluginView.key, epoch: state.epoch});
    } finally {pluginReturning.current = false;}});
  }
  useEffect(() => desktop.onClosePlugin(value => {
    if (!pluginView || value.owner !== pluginView.owner || value.view !== pluginView.id || value.epoch !== state.epoch) return;
    void returnFromPlugin();
  }), [active, state.epoch]);
  useEffect(() => desktop.onOpenWork(value => {
    if (!pluginView || value.epoch !== state.epoch || !state.work || !sameWork(value.work_ref, state.work)) return;
    const target = value.target === "profile" ? "work.profile" : value.target === "canon" ? "work.canon" : value.target === "manuscript" ? contentRoute(state.work) : undefined;
    if (target) void run(() => navigate(target));
  }), [active, state.epoch]);
  useEffect(() => desktop.onOpenDocument(value => {
    if (state.work && sameWork(value.work_ref, state.work)) void run(() => openDocument(value.document_id));
  }), [state.work, documentTools?.dirty]);
  useEffect(() => {
    const show = () => {void run(() => navigate("plugins"));}; window.addEventListener("hetu:show-plugins", show); return () => window.removeEventListener("hetu:show-plugins", show);
  });
  const ai = async (object?: Record<string, unknown>) => {await requestAgent(active, object);};
  const openWorkspace = (expected?: WorkRef) => run(async () => {
    if (documentTools?.dirty) throw new Error("请先保存当前修改，再打开作品。");
    const next = await desktop.open(expected); if (next) {setState(next); setWorks(next.works ?? []); setActive("library");}
  });
  const createWork = (type: string, name: string) => run(async () => {
    await desktop.library("bootstrap", {kind: type}); setNotice("已准备新建" + name + "请求，请在当前对话中继续。完成后刷新创作库。");
  });
  const navItem = (id: string) => {
    const item = items.find(item => item.id === id); if (!item) return null;
    const [label, icon] = labels[id] ?? [item.value.title, "file"];
    return <button key={id} type="button" data-work-surface={id} disabled={busy} className={active === id ? "selected" : ""} aria-current={active === id ? "page" : undefined} onClick={() => void run(() => navigate(id))}><Icon name={icon}/><span>{label}</span></button>;
  };
  const closeAttachment = () => {
    setAttachment(undefined);
    requestAnimationFrame(() => {
      const trigger = attachmentTrigger.current;
      if (trigger?.isConnected && trigger.getClientRects().length) {
        trigger.focus({preventScroll: true});
        return;
      }
      const reader = document.querySelector<HTMLElement>("main:not([hidden]) .manuscript-stage");
      const navigationToggle = document.querySelector<HTMLElement>(".mcp-app-topbar .sidebar-header-controls button");
      (reader ?? navigationToggle)?.focus({preventScroll: true});
    });
  };
  return <Preferences.Provider value={state.preferences ?? {}}><PageActionsTarget.Provider value={pageActionsTarget}>
    <Workbench.Provider value={{sidebarLayer, setSidebarLayer, sidebarPanel, setSidebarPanel, directoryTarget, searchTarget, navigationVisible, setNavigationVisible, directoryVisible, setDirectoryVisible, inspector, setInspector, focus, setFocus, setDocumentTools, setDocumentTab: registerDocumentTab, pinDocumentTab, agentStatus, setAgentStatus}}>
    <header className="workbench-topbar mcp-app-topbar">
      <div className="sidebar-header-controls"><IconButton icon="sidebar" label={workMode ? "项目导航" : "创作库导航"} aria-expanded={navigationVisible && !focus} onClick={() => {setNavigationVisible(!navigationVisible || focus); setFocus(false);}}/></div>
      {workMode ? <details className="popover-menu mcp-work-switcher"><summary><span className="workspace-title">{selected?.title ?? "当前作品"}</span><Icon name="chevron" size={12}/></summary><div className="menu-panel"><button onClick={() => void run(() => navigate("library"))}>返回创作库</button>{works.filter(item => !item.unavailable).map(item => <button key={JSON.stringify(item.work_ref)} disabled={busy} onClick={() => void run(() => selectWork(item))}>{item.title}</button>)}</div></details> : <span className="mcp-app-heading">{title}</span>}
      <div className="topbar-actions">
        {workMode && !attachment && <button className="ai-button" disabled={busy || !!documentTools?.composing} aria-label="让 AI 处理" onClick={() => void run(async () => {if (readerActive && documentTools) documentTools.ai(); else await ai();})}><Icon name="sparkles"/><span>让 AI 处理</span></button>}
        {readerActive && !attachment && documentTools && <button className="primary" disabled={documentTools.busy || documentTools.composing || !documentTools.dirty} onClick={documentTools.save}>保存修订</button>}
        <IconButton icon="settings" label="本机设置" onClick={() => void desktop.settingsWindow("open")}/>
        {desktop.windowControls?.zoom && <IconButton icon="expand" label="展开工作面" onClick={() => void run(() => desktop.zoom())}/>}
        <details className="popover-menu topbar-more"><summary aria-label="更多操作" title="更多操作"><Icon name="more"/></summary><div className="menu-panel">
          <button disabled={busy} onClick={() => void openWorkspace()}>打开作品</button>
          {(["novel", "drama", "video"] as const).map(type => <button key={type} disabled={busy} onClick={() => void createWork(type, {novel: "小说", drama: "剧本", video: "视频"}[type])}>让 AI 新建{{novel: "小说", drama: "剧本", video: "视频"}[type]}</button>)}
          {workMode && <button onClick={() => setProfessional(true)}>专业工具</button>}
          {readerActive && <button aria-pressed={focus} onClick={() => setFocus(value => !value)}>专注阅读</button>}
          <InterfaceScale language={state.preferences?.language}/>
          <button disabled={busy} onClick={() => void run(() => navigate("plugins"))}>创作插件</button>
        </div></details>
      </div>
    </header>
    {readerActive && <div className="mcp-document-bar"><IconButton icon="list" label={state.work.kind === "drama" ? "分集目录" : "卷章目录"} aria-pressed={sidebarLayer === "document" && sidebarPanel === "directory" && navigationVisible && !focus} onClick={() => {const open = sidebarLayer !== "document" || sidebarPanel !== "directory" || !navigationVisible || focus; setSidebarLayer("document"); setSidebarPanel("directory"); setDirectoryVisible(true); setNavigationVisible(open); setFocus(false);}}/><DocumentTabs tabs={documentTabs} activeId={activeDocumentId} onSelect={id => void run(() => openDocument(id))} onPin={pinDocumentTab} onClose={id => void run(() => closeDocumentTab(id))}/>{documentTools && <span className="save-state" aria-live="polite">{documentTools.readOnly ? documentTools.readOnlyLabel ?? "参考稿 只读" : documentTools.composing ? "正在输入…" : documentTools.busy ? "正在保存…" : documentTools.dirty ? "有未保存修改" : "修订已保存"}</span>}</div>}
    <div className={"layout mcp-content-layout" + (workMode ? " workspace-layout" : " library-layout") + (!navigationVisible || focus ? " navigation-hidden" : "") + (focus ? " focus-mode" : "")} style={{"--navigation-width": `${sidebarWidth}px`} as React.CSSProperties}>
      {!pluginView && navigationVisible && !focus && <button className="navigation-backdrop" aria-label="关闭导航浮层" onClick={() => setNavigationVisible(false)}/>}
      {!pluginView && <aside className="project-navigation" aria-label={workMode ? "项目导航" : "创作库导航"}>
        {workMode ? <WorkSidebar layer={sidebarLayer} panel={sidebarPanel} onLayer={setSidebarLayer} onPanel={panel => {setAttachment(undefined); setSidebarPanel(panel); setDirectoryVisible(true);}} title={selected?.title ?? "当前作品"} updatedAt={selected?.updated_at} subtitle={{novel: "小说", drama: "剧本", video: "视频"}[state.work.kind as "novel"]} cover={<WorkCover work={state.work} title={selected?.title ?? "当前作品"} compact/>} onProfile={() => void run(() => navigate("work.profile"))} profileActive={active === "work.profile"} project={<>
          <button className="back-library" disabled={busy} onClick={() => void run(() => navigate("library"))}><Icon name="back" size={13}/>返回创作库</button><div className="navigation-scroll">{navItem("work.profile")}{navItem(contentRoute(state.work))}{sections.map(section => <NavigationGroup key={section.title} title={section.title} active={section.ids.includes(active)}>{section.ids.map(navItem)}</NavigationGroup>)}<NavigationGroup title="本机与扩展" active={active === "plugins"}><button disabled={busy} onClick={() => void run(() => navigate("plugins"))}><Icon name="plugin"/>创作插件</button></NavigationGroup></div>
        </>}>
          <div role="tabpanel" id="sidebar-panel-directory" aria-labelledby="sidebar-tab-directory" hidden={sidebarPanel !== "directory"}>
            {readerActive ? <div ref={setDirectoryTarget} className="navigation-directory"/> :
              sidebarLayer === "document" && sidebarPanel === "directory" && navigationVisible && !focus && !openingContent &&
              <SidebarDirectory work={state.work} onOpen={id => void run(() => openDocument(id))}/>}
          </div>
          <div role="tabpanel" id="sidebar-panel-tasks" aria-labelledby="sidebar-tab-tasks" hidden={sidebarPanel !== "tasks"}><SidebarTasks key={JSON.stringify(state.work)} work={state.work} notify={setNotice} active={sidebarLayer === "document" && sidebarPanel === "tasks"} onAI={() => void run(() => requestAgent("work.tasks"))} onOpen={taskId => void run(async () => {await navigate("work.tasks"); setAgentStatus({state: "waiting_for_audit", taskId});})}/></div>
          <div role="tabpanel" id="sidebar-panel-attachments" aria-labelledby="sidebar-tab-attachments" hidden={sidebarPanel !== "attachments"}><SidebarAttachments key={JSON.stringify(state.work)} work={state.work} active={sidebarLayer === "document" && sidebarPanel === "attachments"} notify={setNotice} selected={attachment} onOpen={(item, trigger) => {attachmentTrigger.current = trigger; setAttachment(item); if (matchMedia("(max-width:760px)").matches) setNavigationVisible(false);}} onNavigate={id => void run(() => navigate(id))}/></div>
          <div role="tabpanel" id="sidebar-panel-search" aria-labelledby="sidebar-tab-search" hidden={sidebarPanel !== "search"}>{readerActive ? <div ref={setSearchTarget} className="navigation-search"/> : <><div className="sidebar-panel-heading"><strong>查找</strong></div><p className="sidebar-empty">打开正文后查找当前稿件或整部作品。</p><button onClick={() => void run(() => navigate(contentRoute(state.work)))}><Icon name="search"/>打开{state.work.kind === "video" ? "视频" : "正文"}</button></>}</div>
        </WorkSidebar> : <LibraryNavigation kind={kind} active={active} busy={busy} onKind={id => {setKind(id); void run(() => navigate("library"));}} onPlugins={() => void run(() => navigate("plugins"))}/>}
      </aside>}
      {!pluginView && navigationVisible && !focus && <NavigationResize width={sidebarWidth} onWidth={setSidebarWidth} onCollapse={() => setNavigationVisible(false)}/>}
      <main hidden={!!attachment} className={pluginView ? "plugin-page" : readerActive ? "reader-main" : "page-main"} aria-label={pluginView ? "插件工作区" : readerActive ? "文稿工作区" : "工作台内容"} aria-busy={busy || undefined}>
        {pluginView && <nav className="plugin-page-navigation" aria-label="插件页面导航"><button disabled={busy} aria-label="返回工作台" onClick={() => void returnFromPlugin()}><Icon name="back" size={14}/>返回</button></nav>}
        {active === "library" ? <LibraryContent works={works} assets={libraryAssets} appearance={appearance} kind={kind} busy={busy} loading={initializing} error={libraryError} initialListMode={state.preferences?.library_list ?? false} view={{value: libraryView, onChange: setLibraryView}} onKind={setKind} onOpen={() => void openWorkspace()} onRelocate={item => void openWorkspace(item.work_ref)} onReview={(item, review) => void run(async () => {
          await selectWork(item, "work.tasks");
          setAgentStatus({state:"waiting_for_audit", taskId:review.taskId, submissionId:review.submissionId,
            submissionSha256:review.submissionSha256});
        })} onRemoveRegistration={item => run(async () => {
                const next = await desktop.library("remove_registration", {work_ref: item.work_ref, location_missing: item.location_missing === true});
                setState(next); setWorks(next.works ?? []);
              })} onCreate={(type, title) => void createWork(type, title)} onRefresh={() => void run(refreshLibrary)} onSelect={item => void run(() => selectWork(item))} onContextError={error => setNotice(error.message)} contextItems={item => [
          {id: "open", label: "打开", disabled: busy || item.unavailable, action: () => run(() => selectWork(item))},
          {id: "profile", label: "作品资料", disabled: busy || item.unavailable, action: () => run(() => selectWork(item, "work.profile"))},
          {id: "copy-title", label: "复制名称", action: () => desktop.copy(item.title)},
          {id: "history", label: "版本历史", disabled: busy || item.unavailable || item.work_ref.kind === "video", action: () => run(() => selectWork(item, "work.versions"))},
          {id: "export", label: "作品交付", disabled: busy || item.unavailable || item.work_ref.kind === "video", action: () => run(() => selectWork(item, "work.delivery"))},
          {id: "archive", label: item.archived ? "从废纸篓恢复" : "移入废纸篓", disabled: busy || item.unavailable, action: () => run(async () => {await desktop.library("archive", {work_ref: item.work_ref, archived: !item.archived}); await refresh();})},
        ]}/> : active === "plugins" ? <><div className="toolbar"><h1>创作插件</h1><button disabled={busy} onClick={() => void run(async () => setState(await desktop.install()))}>安装插件包</button></div><AuthoringPlugins state={state} busy={busy} run={run} setState={setState} navigate={navigate}/></> : active.startsWith("fallback:") ? <div className="content workbench-page"><PluginResults key={active + state.epoch} owner={active.slice(9)} title={state.plugins.find((plugin: any) => plugin.id === active.slice(9))?.display["zh-CN"] ?? "插件"} enabled={state.plugins.some((plugin: any) => plugin.id === active.slice(9) && plugin.state === "active")} back={() => void run(() => navigate("plugins"))}/></div> : Component ? <div className={readerActive ? "content manuscript-content" : "content workbench-page"} data-surface={active}>
          {!readerActive && <div className="surface-heading"><h1>{title}</h1><div className="surface-heading-actions" ref={setPageActionsTarget}/></div>}
          <Component key={active + state.epoch + (active === "work.management" ? managementRoute?.kind === "proposal" ? managementRoute.proposal.proposal_id : managementRoute?.kind ?? "" : "")} work={state.work} documentId={readerActive ? activeDocumentId : undefined} notify={setNotice} ai={object => void run(() => ai(object))} reviewTask={taskId => {setAgentStatus({state: "waiting_for_audit", taskId}); setActive("work.tasks");}} openDocument={id => void run(() => openDocument(id))} openContent={() => void run(() => navigate(contentRoute(state.work)))} plugins={state.views} openPlugin={view => void run(() => openPlugin(view))}
            managementRoute={active === "work.management" ? managementRoute : undefined}
            navigateManagement={route => void run(() => navigateManagement(route))}
            pluginReturnFocus={profilePluginFocus && profilePluginFocus.epoch === state.epoch ? {key: profilePluginFocus.key, handled: () => setProfilePluginFocus(undefined)} : undefined}/>
        </div> : <div className="surface"/>}
      </main>
      {attachment && <main className="attachment-main" aria-label="附件工作区" onKeyDown={event => {if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing && !document.querySelector("dialog[open]")) {event.preventDefault(); closeAttachment();}}}><ResourceReading key={attachment.resource_id + ":" + attachment.revision} selection={attachment} onClose={closeAttachment} onManage={() => void run(() => navigate("work.resources"))} onAI={() => void run(() => requestAgent("work.resources", {resource_id: attachment.resource_id, revision: attachment.revision}))}/></main>}
    </div>
    {settingsOpen && <dialog ref={settingsDialog} className="embedded-settings" aria-label="设置" onCancel={event => {if (event.target !== event.currentTarget) return; event.preventDefault(); window.dispatchEvent(new Event("hetu:settings-close-request"));}}><main className="settings-window"><McpSettings notify={setNotice} changed={applyPreferences}/></main></dialog>}
    {professional && state.work && <ProfessionalToolsDialog work={state.work} target={{page: ["work.profile", "work.canon", "novel.outlines", "work.resources", "work.tasks", "work.images", "work.media"].includes(active) ? active : "work.profile", object: {}}} onClose={() => setProfessional(false)}/>}
    {notice && <div className="notice workbench-notice" role="status">{notice}<IconButton icon="close" label="关闭提示" onClick={() => setNotice("")}/></div>}
    </Workbench.Provider>
  </PageActionsTarget.Provider></Preferences.Provider>;
}

function McpAppRoot() {
  usePopoverMenus();
  return <ContextMenuProvider><TextContextMenus><McpWorkbench/></TextContextMenus></ContextMenuProvider>;
}
document.documentElement.dataset.applicationHost = "mcp-app";
createRoot(document.getElementById("root")!).render(<McpAppRoot/>);
