import { storageRequest, storageAction } from "./storage-review.ts";
import {localFontCatalog} from "./font-catalog.ts";
import {interfaceScales, nextInterfaceScale} from "../interface-scale.ts";
import { pluginPreferences } from "./plugin-preferences.ts";
import { ensureWorkConnection } from "./work-connection.ts";
import { archiveWork } from "./work-archive.ts";
import { creationHandoff, workHandoff, pluginResultText, pluginWorkText, migrationText, settingsHandoff } from "./workbench-handoff.ts";
import { validateWritingPrompt, writingPrompt } from "./writing-prompt.ts";
import type { WritingPromptRequest } from "../writing-prompts.ts";
import { readLibraryWorks as listWorks } from "./library-works.ts";
import { runDialogUtility } from "./dialog-utility.ts";
import { createWorkSession, type WorkSession } from "./work-session.ts";
import {
  app,
  BrowserWindow,
  WebContentsView,
  dialog,
  ipcMain,
  protocol,
  session,
  clipboard,
  nativeImage,
  nativeTheme,
  powerMonitor,
  Menu,
  Notification,
  shell,
  type IpcMainInvokeEvent,
  type Session,
} from "electron";
import path from "node:path";
import {attachmentPngCopyLimits} from "../shared/session-attachments.ts";
import {attachmentPdfPage,convertAttachmentImage,saveAttachmentCopy} from "./attachment-file-copy.ts";
import {supportsTerminalQuickPrompt} from "../shared/terminal-quick-commands.ts";
import { readFile } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import {ReadingStateStore} from "./reading-state.ts";
import { RecoveryStore } from "./recovery.ts";
import { pluginBuffer } from "./plugin-buffers.ts";
import { pluginResultHandoff } from "./plugin-results.ts";
import { pluginService } from "./plugin-services.ts";
import { exportPluginFile } from "./plugin-export.ts";
import { savePluginArtifact } from "./plugin-artifact.ts";
import { SettingsReview } from "./settings.ts";
import { AgentAttention, attentionAllowed } from "./agent-attention.ts";
import { botNotificationEnabled, validBotNotifications, type BotRunNotice } from "../shared/bot-notifications.ts";
import { watchBotAttention } from "./bot-attention-relay.ts";
import { importNotificationSound, loadNotificationAudio, macosNotificationFocusActive, notificationAudioExtensions } from "./notification-sound.ts";
import { linuxNotificationServiceReady } from "./linux-notification-service.ts";
import { defaultNotificationSound, type NotificationSound } from "../shared/notification-sound.ts";
import { ActivityInbox } from "./activity-inbox.ts";
import { itemActivityId, readActivityItems } from "./activity-items.ts";
import type {BotAccessActivity} from "../shared/activity-inbox.ts";
import { AgentConnectionInstall } from "./agent-connection-install.ts";
import { SettingsWindow } from "./settings-window.ts";
import {WindowShortcuts,settingsAccelerator} from "./shortcuts.ts";
import {windowChromeOptions, trackWindowChrome, updateWindowChrome, isWindowFullscreen,setWindowFullscreen,setWindowTitlebarHeight} from "./window-chrome.ts";
import { workAssociation, workAgentRequest } from "./work-agent.ts";
import { CoverReview } from "./covers.ts";
import { NovelDetails } from "./novel-details.ts";
import { CanonReview } from "./canon.ts";
import { TaskReview, type TaskRef } from "./task-review.ts";
import { Authoring } from "./authoring.ts";
import {copyAttachmentText, copyText, pasteText} from "./text-clipboard.ts";
import { ManagementReview } from "./management.ts";
import { VersionReview } from "./versions.ts";
import { PluginMigrationReview } from "./plugin-migrations.ts";
import { ResourceReview } from "./resources.ts";
import { MediaAccess } from "./media.ts";
import { VideoReview } from "./video-review.ts";
import { OutlineReview } from "./outlines.ts";
import { scopedCli } from "./cli.ts";
import {readSessionResults,readLibrarySessionResults,readBotSessionResults} from "./agent/session-results.ts";
import type {AgentTool} from "../agent-session-contract.ts";
import {prepareAgentContext,verifyAgentContexts} from "./agent/fixed-context.ts";
import {taskSourceContext,pluginSourceContext,sceneSourceContext,videoSourceContext} from "./agent/source-context.ts";
import { CreativeLibrary } from "./library.ts";
import {
  PluginHost,
  PluginInstallations,
  installedPackageIdentity,
  pluginSummaries,
  type InstallationState,
  PluginPackage,
  resourcePath,
  BackendSupervisor,
} from "@hetu/plugin-host";
import {
  sameWork,
  supportsWork,
  type WorkRef,
  type Result,
  type PluginManifest,
} from "@hetu/plugin-sdk";
import { AppServer } from "./rpc.ts";
import { AgentSessions } from "./agent/session-manager.ts";
import { SlackBotService } from "./slack-bot-service.ts";
import { LinearBotService } from "./linear-bot-service.ts";
import { GitHubBotService } from "./github-bot-service.ts";
import { isCrewRequest, requestCrew } from "./agent/crew-service.ts";
import { isCrewAcpClient } from "../shared/crew.ts";
import { ProcessSession } from "./agent/process-session.ts";
import { DesktopCodexSession, isDesktopCodex } from "./agent/desktop-codex-session.ts";
import {SessionViews} from "./agent/session-views.ts";
import {EngineCatalog,discoverEngines,machineClient} from "./agent/engines.ts";
import { startAttachmentSweeps } from "./agent/session-attachments.ts";
import {ExternalAgentSession} from "./agent/external-agent-session.ts";
import {externalExecution,ExternalExecutionJournal,externalRequestWrites,resetBotCodexAccount} from "./external-execution.ts";
import {ExecutionSettings,isExecutionSettings} from "./execution-settings.ts";
import { agentSessionSandbox, buildAgentSessionPrompt, createAgentSession, type AgentSessionAdapter, type AgentSessionContext, type AgentSessionEvent } from "./agent-session.ts";
protocol.registerSchemesAsPrivileged([
  {
    scheme: "hetu-app",
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
  {
    scheme: "hetu-plugin",
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
  {
    scheme: "hetu-media",
    privileges: { standard: true, secure: true, stream: true },
  },
]);
const dist = __dirname,
  root = path.resolve(dist, "../../..");
let host = new PluginHost();
let window: BrowserWindow,
  server: AppServer | undefined,
  work: WorkRef | undefined,
  epoch = 0,
  dirty = false,
  workspaceRoot = "";
let surface: WebContentsView | undefined,
  backend: BackendSupervisor | undefined;
let workSession: WorkSession | undefined;
let taskReview: TaskReview | undefined;
let authoring: Authoring | undefined;
let management: ManagementReview | undefined;
let versions: VersionReview | undefined;
let resources: ResourceReview | undefined;
let media: MediaAccess | undefined;
let videoReview: VideoReview | undefined;
let outlineReview: OutlineReview | undefined;
let pluginMedia: MediaAccess | undefined;
const pluginMediaUrls = new Set<string>();
let library: CreativeLibrary;
let settingsServer: AppServer;
let settings: SettingsReview;
let agentConnectionInstall: AgentConnectionInstall;
let covers: CoverReview | undefined;
let novelDetails: NovelDetails | undefined;
let canon: CanonReview | undefined;
let agentSession: AgentSessionAdapter | undefined;
let agentSessions: AgentSessions | undefined;
let stopAttachmentSweeps: (()=>Promise<void>) | undefined;
const sessionViews=new SessionViews();
let sharedCatalog:EngineCatalog|undefined;
function desktopEngineCatalog(){
  return sharedCatalog??=new EngineCatalog({directory:path.join(app.getPath("userData"),"agent-sessions","catalog"),runtimeDirectory:path.dirname(mcpBinary())});
}
let externalJournal:ExternalExecutionJournal|undefined;
let localState: any;
const agentAttention = new AgentAttention();
let activityInbox: ActivityInbox;
let stopBotAttention: (() => void) | undefined;
let botAccessTimer: ReturnType<typeof setInterval> | undefined;
let slackBotService: SlackBotService | undefined;
let linearBotService: LinearBotService | undefined;
let githubBotService: GitHubBotService | undefined;
let botAccessServer: Promise<AppServer> | undefined;
let accessRows: {account:string; rows:BotAccessActivity[]} | undefined;
let accessRead: Promise<void> | undefined;
let accessEpoch = 0;
let readingActivityItems: ReturnType<typeof readActivityItems> | undefined;

function registeredActivityWork(reference: WorkRef) {
  return library.rows().some(row => sameWork(row.work_ref, reference) && !row.unavailable && !row.archived);
}

function accessServer() {
  botAccessServer ??= AppServer.open(serverBinary()).catch(error => {
    botAccessServer = undefined;
    throw error;
  });
  return botAccessServer;
}
async function pollBotAccess() {
  if (requestsClosed || localState?.preferences?.agent_session?.bots_enabled === false || accessRead) return;
  const epoch = accessEpoch;
  accessRead = (async () => {
    let next: typeof accessRows;
    let account: string | undefined;
    try {
      const identity = unwrap(await settingsServer.request("model_service/host", {action:"inspect",input:{}}));
      if (identity.connected) {
        account=identity.account_ref;
        const server = await accessServer();
        const {connection,requests}=await server.request("local_settings/host",{method:"bot_access",input:{method:"inbox"}});
        next={account:connection.account_ref,rows:requests.map(({request,bot_name,work_ref}:any):BotAccessActivity=>({
          id:request.id,kind:"access",title:"Slack 访问申请",bot:bot_name,at:request.created_at*1000,unread:true,
          target:{bot_id:request.bot_id,request_id:request.id,...(work_ref?{work_ref}:{})},
        }))};
      }
    } catch {
      if(account&&accessRows?.account===account)next=accessRows;
    }
    if(epoch!==accessEpoch||requestsClosed)return;
    if(JSON.stringify(accessRows)!==JSON.stringify(next)){
      accessRows=next;
      window?.webContents.send("desktop:agent-session",{type:"activity_changed"});
    }
  })().finally(()=>{accessRead=undefined;if(epoch!==accessEpoch)void pollBotAccess();});
  await accessRead;
}
function refreshBotAccess() {
  accessEpoch++;
  accessRows=undefined;
  window?.webContents.send("desktop:agent-session",{type:"activity_changed"});
  void pollBotAccess();
}

async function activityRows(retained: readonly string[] = [], includeRead=false) {
  const sessions = (await activityInbox.list(retained,includeRead)).filter(row =>
    !row.target.work_ref || registeredActivityWork(row.target.work_ref));
  if (localState?.preferences?.agent_session?.bots_enabled === false) return sessions;
  readingActivityItems ??= readActivityItems((domain, input) => runtimeSettings().request(domain, input), registeredActivityWork)
    .finally(() => { readingActivityItems = undefined; });
  const items = await activityInbox.filterItems(await readingActivityItems, retained);
  let access: BotAccessActivity[] = [];
  if (accessRows?.rows.length) {
    const cached = accessRows;
    const connection = await settingsServer.request("model_service/host",{action:"inspect",input:{}}).then(unwrap).catch(()=>null);
    if(connection?.connected&&connection.account_ref===cached.account&&accessRows===cached)
      access=cached.rows.filter(row=>!row.target.work_ref||registeredActivityWork(row.target.work_ref));
  }
  return [...sessions, ...items, ...access].sort((left, right) => right.at - left.at);
}
const systemNotifications = new Set<Notification>();

function notificationAudio(sound: NotificationSound) {
  return loadNotificationAudio(sound, path.join(dist, "notification-sounds"), path.join(app.getPath("userData"), "notification-sounds"));
}

async function showSystemNotification(
  prepare: () => Promise<{ body: string; sound: NotificationSound } | undefined>,
  openTarget?: () => Promise<void>,
) {
  if (process.platform === "linux" && !await linuxNotificationServiceReady()) return "unavailable";
  if (!Notification.isSupported()) return "unsupported";
  const prepared = await prepare();
  if (!prepared) return "cancelled";
  const { body, sound } = prepared;
  const notification = new Notification({ title: "河图洛书", body, silent: sound.id !== "system" });
  const release = () => systemNotifications.delete(notification);
  systemNotifications.add(notification);
  if (systemNotifications.size > 128) systemNotifications.delete(systemNotifications.values().next().value!);
  notification.once("close", details => { if (details.reason !== "timedOut") release(); });
  let rejected = false;
  notification.once("failed", () => { rejected = true; release(); });
  if (sound.id !== "system" && sound.id !== "none" && sound.volume > 0) {
    notification.once("show", () => {
      void notificationAudio(sound).then(async audio => {
        if (!audio) return;
        if (process.platform === "darwin" && await macosNotificationFocusActive(app.getPath("home"))) return;
        if (process.platform === "win32") {
          const focus = await settingsServer.request("desktop/notification_focus", {});
          if (focus.active === true) return;
        }
        if (window && !window.isDestroyed()) window.webContents.send("desktop:notification-audio", audio);
      }).catch(() => { /* 音频不可用时保留已提交的系统通知。 */ });
    });
  }
  notification.once("click", () => {
    release();
    if (!window || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    void openTarget?.().catch(() => {});
  });
  try { notification.show(); } catch (error) { release(); throw error; }
  return rejected ? "unavailable" : "requested";
}
let updateApplicationMenu: (() => void) | undefined;
async function agentSettings(action: string, input: unknown, client = agentClient()) {
  return unwrap(await settingsServer.request("local_settings/request", {
    client_adapter: client, request: { action, contract_revision: "1", input },
  }));
}
function agentClient() {
  const selected = localState ? workAssociation(localState, work).client : "codex";
  return ({ claudeCode: "claude-code", other: "generic", none: "generic" } as Record<string, string>)[selected] ?? selected;
}
async function managedClient(){return machineClient((await agentSessions?.get(work,localState?.preferences?.agent_session?.default_surface??"tui"))?.snapshot(false).client??"codex");}
function handoffEnvironment() { return {client:agentClient(),coreCli:coreCliBinary(),collaborationDirectory:process.env.HETU_COLLABORATION_DIR,localSettingsDirectory:process.env.HETU_LOCAL_SETTINGS_DIR}; }
async function currentNotificationBot(target: { bot_id?: string; work_ref?: WorkRef }) {
  if (!target.bot_id || localState?.preferences?.agent_session?.bots_enabled === false) return;
  const { bot, bot_ref } = await settingsServer.request("local_settings/host", {
    method: "bots", input: { method: "get", bot_id: target.bot_id },
  });
  if (bot_ref?.bot_id !== target.bot_id || bot?.status !== "active" ||
      (target.work_ref ? !bot.work_ref || !sameWork(target.work_ref, bot.work_ref) || !registeredActivityWork(target.work_ref) : bot.work_ref)) return;
  return bot;
}

async function notificationTargetCurrent(target: import("../agent-session-contract.ts").AgentAttentionTarget) {
  if (!target.bot_id) return target.request_id === undefined
    ? !!agentSessions?.matchesNotification(target)
    : !!agentSessions?.hasNotificationRequest(target, target.request_id);
  if (!await currentNotificationBot(target)) return false;
  const value = await settingsServer.request("local_settings/host", { method: "bot_attention", input: { target } });
  return value?.current === true;
}

async function deliverAgentAttention(event: Extract<AgentSessionEvent, { type: "agent_attention" }>) {
  if (!attentionAllowed(event.kind, localState?.preferences ?? {}, !!BrowserWindow.getFocusedWindow(), !!event.bot_id)) return;
  const readBot = async () => {
    const bot = await currentNotificationBot(event);
    if (bot && (bot.config.notifications === undefined || validBotNotifications(bot.config.notifications)) &&
        botNotificationEnabled(event.kind, bot.config.notifications)) return bot;
  };
  const bot = event.bot_id ? await readBot() : undefined;
  if (event.bot_id && !bot) return;
  agentAttention.observe(event, localState?.preferences ?? {}, !!BrowserWindow.getFocusedWindow(), (body, target) => {
    void showSystemNotification(async () => {
      if ((target.bot_id || event.kind === "bell" || event.kind === "input") && !await notificationTargetCurrent(target)) return;
      const current = target.bot_id ? await readBot() : undefined;
      if (target.bot_id && !current) return;
      const preferences = localState?.preferences ?? {};
      if (attentionAllowed(event.kind, preferences, !!BrowserWindow.getFocusedWindow(), !!target.bot_id))
        return { body: current ? `${current.config.name} · ${body}` : body, sound: preferences.notification_sound ?? defaultNotificationSound };
    }, async () => {
      if (await notificationTargetCurrent(target) && window && !window.isDestroyed())
        window.webContents.send("desktop:agent-session", { type: "agent_attention_open", target });
    }).catch(() => { /* 系统投递不影响原会话结果。 */ });
  });
}

async function deliverBotRunFailure(notice: BotRunNotice) {
  const {bot,bot_ref}=await settingsServer.request("local_settings/host",{method:"bots",input:{method:"get",bot_id:notice.bot_id}});
  const work_ref=bot?.work_ref??undefined;
  if(bot_ref?.bot_id!==notice.bot_id||bot?.status!=="active"||localState?.preferences?.agent_session?.bots_enabled===false||
     work_ref&&!registeredActivityWork(work_ref)||
     !attentionAllowed("failed",localState?.preferences??{},!!BrowserWindow.getFocusedWindow(),true)||
     bot.config.notifications!==undefined&&!validBotNotifications(bot.config.notifications)||
     !botNotificationEnabled("failed",bot.config.notifications))return;
  const feature=notice.kind==="look-around"?"巡视":"记忆整理";
  const body=notice.notice==="turned_off"?`${feature}已自动停用。`:`${feature}未能完成。`;
  await showSystemNotification(async () => {
    const current = await currentNotificationBot({ bot_id: notice.bot_id, work_ref });
    if (!current || current.config.notifications !== undefined && !validBotNotifications(current.config.notifications) ||
        !botNotificationEnabled("failed", current.config.notifications)) return;
    const preferences = localState?.preferences ?? {};
    if (attentionAllowed("failed", preferences, !!BrowserWindow.getFocusedWindow(), true))
      return { body: `${current.config.name} · ${body}`, sound: preferences.notification_sound ?? defaultNotificationSound };
  }, async () => {
    if(!await currentNotificationBot({bot_id:notice.bot_id,work_ref}))return;
    const run=await runtimeSettings().readBotRunNotice(notice);
    if(window&&!window.isDestroyed()&&await currentNotificationBot({bot_id:notice.bot_id,work_ref}))
      window.webContents.send("desktop:agent-session",{type:"bot_run_notice_open",run,work_ref});
  });
}

async function ensureAgentSessions() {
  if (agentSessions) return agentSessions;
  const location = await settingsServer.request("collaboration/directory", {});
  agentSessions ??= new AgentSessions({ profile: app.getPath("userData"), machineDirectory: location.directory, machineMcpBinary: mcpBinary(), machineNodeBinary:pluginNodeBinary(),machineRelay:path.join(dist,"agent-mcp-relay.mjs"),engineGuard:path.join(dist,"agent-engine-guard.mjs"),ptyHostScript:path.join(dist,"agent-pty-host.cjs"),codexHostScript:path.join(dist,"agent-codex-desktop.cjs"), packagedTerminalRuntime: app.isPackaged ? process.resourcesPath : undefined, crewApprovalEnabled: async () => (await settings.preferences()).preferences.crew_coordinator_approvals === true, crewAutoCloseEnabled: async () => (await settings.preferences()).preferences.crew_auto_close !== false,
    emit: event => {
      if (event.type === "snapshot") activityInbox.observe(event.snapshot);
      if (event.type === "agent_attention") {
        if (event.kind === "complete" || event.kind === "failed")
          void activityInbox.settle(event, agentSessions?.notificationTitle(event) ?? "会话").catch(() => {});
        void deliverAgentAttention(event).catch(() => { /* 系统投递不影响原会话结果。 */ });
      } else if (window && !window.isDestroyed()) window.webContents.send("desktop:agent-session", event);
    },
  });
  return agentSessions;
}
async function refreshSettings(committed?: any) {
  localState = committed ? {...localState, ...committed} : await settings.get();
  const settingsItem = Menu.getApplicationMenu()?.getMenuItemById("hetu-settings");
  // Electron菜单项的accelerator只读；绑定变化时从同一模板重建菜单。
  if (settingsItem && (settingsItem.accelerator ?? undefined) !== settingsAccelerator(localState.preferences)) updateApplicationMenu?.();
  nativeTheme.themeSource = localState.preferences.appearance;
  if (window && !window.isDestroyed()) window.webContents.send("desktop:preferences", { ...localState.preferences, settings_revision: localState.revision });
  settingsWindow.preferences({ ...localState.preferences, settings_revision: localState.revision });
  agentSessions?.crew.refreshAutoClose();
  if (surface && !surface.webContents.isDestroyed()) surface.webContents.send("plugin:preferences", pluginPreferences(localState, nativeTheme.shouldUseDarkColors ? "dark" : "light"));
  return localState;
}
async function selectClient(client: string) {
  if (!["codex", "claude-code", "workbuddy", "generic"].includes(client)) throw new Error("请选择支持的外部 Agent 客户端。");
  await agentSession?.stop(); agentSession = undefined;
  const state = await refreshSettings();
  const value = ({ "claude-code": "claudeCode", generic: "other" } as Record<string, string>)[client] ?? client;
  if (work) {
    await settings.selection("associate", { expected_revision: state.revision, work_ref: structuredClone(work), agent_client: value, suite_id: workAssociation(state, work).suite });
    await settings.acknowledge();
    await refreshSettings();
    return;
  }
  const preview = await settings.manual(state.revision, { agent_client: value });
  await settings.commit(preview.token);
  await settings.acknowledge();
  await refreshSettings();
}
let bounds = { x: 248, y: 148, width: 800, height: 600 };
let binding:
  | {
      sender: number;
      token: string;
      owner: string;
      view: string;
      work: WorkRef;
      epoch: number;
      package_sha256: string;
    }
  | undefined;
let prefs: InstallationState = { packages: [], grants: {} };
let installations: PluginInstallations, installationSha = "", pluginTransition = false;
let pluginStateError = "";
async function reloadPlugins(force = false) {
  let loaded: Awaited<ReturnType<PluginInstallations["read"]>>;
  try { loaded = await installations.read(); }
  catch (error) {
    // 可选扩展状态损坏不能阻断随包基础作品；原文件保留，写入仍失败关闭。
    const message = error instanceof Error ? error.message : "插件状态无法读取。";
    if (pluginStateError === message && !force) return;
    await closeSurface();
    for (const state of host.states()) await host.disable(state.id);
    host = new PluginHost(); prefs = { packages: [], grants: {} }; installationSha = "";
    pluginStateError = message;
    if (window && !window.isDestroyed()) window.webContents.send("desktop:plugins-changed", overview());
    return;
  }
  if (!force && loaded.sha256 === installationSha) return;
  const next = await installations.host(loaded.state);
  await closeSurface();
  for (const state of host.states()) await host.disable(state.id);
  host = next; prefs = loaded.state; installationSha = loaded.sha256; pluginStateError = "";
  if (window && !window.isDestroyed()) window.webContents.send("desktop:plugins-changed", overview());
}
async function applyPlugin(input: Record<string, unknown>, expectedSha = installationSha) {
  if (pluginStateError) throw new Error(pluginStateError + " 请保留插件状态文件并修复，基础创作仍可使用。");
  pluginTransition = true;
  try {
    await closeSurface();
    await installations.apply({ ...input, expected_sha256: expectedSha, client_adapter: "desktop", operation_key: randomUUID() }, revokePackage);
    await reloadPlugins(true);
    return overview();
  } finally { pluginTransition = false; }
}
const mime = (name: string) =>
  ({
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css",
    ".json": "application/json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".webp": "image/webp",
    ".woff2": "font/woff2",
  })[path.extname(name)] ?? "application/octet-stream";
const policy = (text: string) =>
  text.replace(
    /\[(.*?)\]/g,
    (_, key) => String.fromCharCode(39) + key + String.fromCharCode(39),
  );
const recovery = new RecoveryStore();
let flushedClose = false;
let flushingClose = false;
let requestsClosed = false;
const pendingRequests = new Set<Promise<unknown>>();
let quitRequested = false;
const appUrl = "hetu-app://shell/index.html";
const shortcutWindows=new Map<number,WindowShortcuts>();
function trackShortcuts(view:BrowserWindow){
  const id=view.webContents.id,controller=new WindowShortcuts({preferences:()=>localState?.preferences??{},openSettings:()=>{void settingsWindow.open(window);},ignoreMenu:value=>{if(!view.webContents.isDestroyed())view.webContents.setIgnoreMenuShortcuts(value);}});shortcutWindows.set(id,controller);
  view.webContents.on("before-input-event",(event,input)=>controller.input(event,{type:input.type,code:input.code,metaKey:input.meta,ctrlKey:input.control,altKey:input.alt,shiftKey:input.shift,isComposing:input.isComposing}));
  view.on("blur",()=>controller.blur());view.once("closed",()=>shortcutWindows.delete(id));
}
const settingsWindow = new SettingsWindow(path.join(dist, "shell-preload.cjs"), appUrl,trackShortcuts);
function denyPermissions(s: Session) {
  s.setPermissionRequestHandler((_wc, _permission, callback) =>
    callback(false),
  );
  s.setPermissionCheckHandler(() => false);
  s.on("will-download", (event) => event.preventDefault());
}
function harden(view: WebContentsView) {
  view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  view.webContents.on("will-navigate", (event) => event.preventDefault());
  view.webContents.on("will-redirect", (event) => event.preventDefault());
}
function trusted(event: IpcMainInvokeEvent, channel: string) {
  if (settingsWindow.accepts(event, channel)) return;
  if (
    event.sender !== window.webContents ||
    event.senderFrame !== event.sender.mainFrame ||
    event.senderFrame.url !== appUrl
  )
    throw new Error("此通道只供可信工作台使用。");
}
function pluginCaller(event: IpcMainInvokeEvent) {
  if (
    !binding ||
    event.sender.id !== binding.sender ||
    event.senderFrame !== event.sender.mainFrame ||
    !event.senderFrame?.url.startsWith(
      "hetu-plugin://" + binding.token + "/",
    ) ||
    binding.epoch !== epoch ||
    !host.active(binding.owner)
  )
    throw new Error("插件会话已关闭或过期。");
  return binding;
}
function unwrap(result: any) {
  if (result.status !== "succeeded")
    throw new Error(result.error?.message ?? "操作未完成。");
  return result.data;
}
async function persist() {
  installationSha = await installations.save(prefs, installationSha);
}
async function core(action: string, input: unknown = {}) {
  if (!server) throw new Error("请先打开作品。");
  return server.request("workspace/request", {
    action,
    contract_revision: "1",
    input,
  });
}
async function flushWorkbench() {
  const contents = window.webContents, token = randomUUID();
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: string) => {
      clearTimeout(timer);
      ipcMain.removeListener("desktop:flush-result", listener);
      error ? reject(new Error(error)) : resolve();
    };
    const listener = (event: Electron.IpcMainEvent, result: {token?: string; error?: string}) => {
      if (event.sender === contents && event.senderFrame === contents.mainFrame && event.senderFrame.url === appUrl && result?.token === token)
        finish(typeof result.error === "string" ? result.error : undefined);
    };
    const timer = setTimeout(() => finish("会话草稿尚未保存，请保留窗口后重试。"), 5000);
    ipcMain.on("desktop:flush-result", listener);
    contents.send("desktop:flush", token);
  });
}
async function flushSurface() {
  if (!surface || surface.webContents.isDestroyed() || !binding) return;
  const sender = surface.webContents.id, token = randomUUID();
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: string) => {
      clearTimeout(timer);
      ipcMain.removeListener("plugin:flush-result", listener);
      error ? reject(new Error(error)) : resolve();
    };
    const listener = (event: Electron.IpcMainEvent, received: string, error: string | null) => {
      if (event.sender.id === sender && received === token) finish(error ?? undefined);
    };
    const timer = setTimeout(() => finish("插件恢复稿未完成，请保留当前视图后重试。"), 5000);
    ipcMain.on("plugin:flush-result", listener);
    surface!.webContents.send("plugin:flush", token);
  });
}
async function closeSurface() {
  await flushSurface();
  await pluginMedia?.dispose();
  pluginMedia = undefined;
  pluginMediaUrls.clear();
  binding = undefined;
  if (surface) {
    window.contentView.removeChildView(surface);
    surface.webContents.close();
    surface = undefined;
  }
  const oldBackend = backend;
  backend = undefined;
  await oldBackend?.dispose().catch(() => {});
}
function requestPluginReturn() {
  if (binding && !window.isDestroyed())
    window.webContents.send("desktop:close-plugin", { owner: binding.owner, view: binding.view, epoch: binding.epoch });
}
function layout() {
  if (!surface) return;
  const [width, height] = window.getContentSize(), scale = window.webContents.getZoomFactor();
  const scaled = Object.fromEntries(Object.entries(bounds).map(([key, value]) => [key, Math.round(value * scale)])) as typeof bounds;
  surface.setBounds({
    x: Math.min(scaled.x, width),
    y: Math.min(scaled.y, height),
    width: Math.max(0, Math.min(scaled.width, width - scaled.x)),
    height: Math.max(0, Math.min(scaled.height, height - scaled.y)),
  });
}
async function pluginContext(owner: string) {
  if (!server || !work || !host.active(owner)) throw new Error("请选择作品并启用对应插件。");
  const selectedServer = server, selectedWork = work, selectedEpoch = epoch, pkg = host.package(owner);
  const check = () => {
    if (server !== selectedServer || epoch !== selectedEpoch || !work || !sameWork(work, selectedWork)
      || !host.active(owner) || host.package(owner).sha256 !== pkg.sha256)
      throw new Error("作品或插件包已变化，请重新读取。");
  };
  check();
  return { work: selectedWork, context: {plugin_id:owner,package_sha256:pkg.sha256,work_ref:selectedWork,types:pkg.manifest.contributions.data}, packageSha: pkg.sha256, call: (method: string, params: Record<string, unknown>) => selectedServer.request(method, params), check };
}
const pluginMigrations = new PluginMigrationReview(pluginContext);
function pluginMachineConnection(owner: string, selectedWork: WorkRef) {
  const pkg = host.package(owner);
  return { plugin_id: owner, package_sha256: pkg.sha256, access_mode: "open", work_ref: selectedWork,
    workspace_path: workspaceRoot, package_path: pkg.source, state_directory: installations.directory, access_directory: process.env.HETU_PLUGIN_ACCESS_DIR ?? null,
    core_cli: process.env.HETU_PLUGIN_CLI ?? path.join(app.isPackaged ? process.resourcesPath : root,
      app.isPackaged ? "bin" : "target/debug", process.platform === "win32" ? "hetu-plugin.exe" : "hetu-plugin"),
    runtime: path.join(dist, "plugin-runtime.mjs"), node_executable: pluginNodeBinary() };
}
async function pluginRequest(
  current: NonNullable<typeof binding>,
  action: string,
  input: Record<string, unknown>,
): Promise<Result<any>> {
  if (
    current !== binding ||
    current.epoch !== epoch ||
    !host.active(current.owner) ||
    !server
  )
    throw new Error("插件上下文已变化。");
  const pkg = host.package(current.owner);
  if (pkg.sha256 !== current.package_sha256) throw new Error("插件包已变化，请重新发现。");
  return server.request("plugins/request", {
    context: { plugin_id: current.owner, package_sha256: current.package_sha256,
      work_ref: current.work, types: pkg.manifest.contributions.data },
    request: { action, contract_revision: "1", input },
  });
}
function serverBinary() {
  return (
    process.env.HETU_APP_SERVER ??
    path.join(
      app.isPackaged ? process.resourcesPath : root,
      app.isPackaged ? "bin" : "target/debug",
      process.platform === "win32" ? "hetu-app-server.exe" : "hetu-app-server",
    )
  );
}
function coreCliBinary() {
  return (
    process.env.HETU_CLI ??
    path.join(
      app.isPackaged ? process.resourcesPath : root,
      app.isPackaged ? "bin" : "target/debug",
      process.platform === "win32" ? "hetu.exe" : "hetu",
    )
  );
}
function mcpBinary() {
  return (
    process.env.HETU_MCP ??
    path.join(
      app.isPackaged ? process.resourcesPath : root,
      app.isPackaged ? "bin" : "target/debug",
      process.platform === "win32" ? "hetu-mcp.exe" : "hetu-mcp",
    )
  );
}
function pluginNodeBinary() {
  return (
    process.env.HETU_PLUGIN_NODE ??
    (app.isPackaged
      ? path.join(
          process.resourcesPath,
          "bin",
          process.platform === "win32" ? "node.exe" : "node",
        )
      : (process.env.npm_node_execpath ?? "node"))
  );
}
async function scopedReview(action: string, input: Record<string, unknown>) {
  const context = collaborationContext(agentClient());
  let status = await context.status();
  if (!status.authorized && !status.management_ref) status = await ensureConnection(context.client);
  if (!status.authorized) throw new Error("当前作品的 Agent 连接已断开，请重新连接或发起协作。");
  const result = await scopedCli(
    coreCliBinary(),
    context.client,
    process.env.HETU_COLLABORATION_DIR,
    action,
    { ...input, management_ref: status.management_ref },
  );
  context.check();
  return result;
}
async function revokePackage(pkg: Pick<PluginPackage, "manifest" | "sha256">) {
  const local = server ?? (await AppServer.open(serverBinary()));
  try {
    await local.request("extensions/disable", {
      plugin_id: pkg.manifest.id,
      package_sha256: pkg.sha256,
    });
    for (const key of Object.keys(prefs.grants))
      if (JSON.parse(key)[0] === pkg.manifest.id) delete prefs.grants[key];
  } finally {
    if (local !== server) await local.close();
  }
}
function overview() {
  return {
    plugin_state_error: pluginStateError || undefined,
    works: library?.rows() ?? [],
    work,
    epoch,
    agentClient: agentClient(),
    preferences: localState ? { ...localState.preferences, settings_revision: localState.revision } : undefined,
    plugins: pluginSummaries(host, prefs),
    views: host.views
      .list()
      .filter((v) => work && supportsWork(host.package(v.owner).manifest, work))
      .map((v) => ({ key: v.id, owner: v.owner, ...v.value })),
  };
}
async function openWorkspace(directory: string, expected?: WorkRef) {
  const next = await AppServer.open(serverBinary(), directory, path.join(app.getPath("userData"), "git-authorizations"));
  let works: any[];
  try {
    works = await listWorks(next);
    await library.registerOpenedDirectory(directory, works, expected);
  } catch (error) {
    await next.close();
    throw error;
  }
  const previous = server;
  server = next;
  workspaceRoot = directory;
  epoch++;
  await media?.dispose();
  media = undefined;
  work = undefined;
  taskReview = undefined;
  authoring = undefined;
  management = undefined;
  versions = undefined;
  resources = undefined;
  videoReview = undefined;
  outlineReview = undefined;
  covers = undefined;
  novelDetails = undefined;
  canon = undefined;
  dirty = false;
  await closeSurface();
  await previous?.close();
  return overview();
}
function collaborationContext(client: string) {
  if (!["codex", "claude-code", "workbuddy", "generic"].includes(client))
    throw new Error("请选择支持的外部 Agent 客户端。");
  if (!server || !work) throw new Error("请先选择作品。");
  const selectedServer = server,
    selectedWork = work,
    selectedEpoch = epoch;
  const check = () => {
    if (
      server !== selectedServer ||
      epoch !== selectedEpoch ||
      !work ||
      !sameWork(work, selectedWork)
    )
      throw new Error("作品已切换，请重新执行协作操作。");
  };
  const call = async (action: string, input: any) => {
    check();
    const result = await selectedServer.request("workspace/request", {
      action,
      input,
      contract_revision: "1",
    });
    check();
    return unwrap(result);
  };
  const base = {
    client_adapter: client,
    ...(process.env.HETU_COLLABORATION_DIR
      ? { collaboration_path: process.env.HETU_COLLABORATION_DIR }
      : {}),
  };
  const status = () =>
    call("hetu.collaboration.workspace_access", {
      ...base,
      work_ref: selectedWork,
    });
  return { client, work: selectedWork, call, check, base, status };
}
async function ensureConnection(client:string){return ensureWorkConnection(collaborationContext(client));}
async function verifiedAgentResults(tools:AgentTool[],client:string,selected:WorkRef|undefined,sessionId:string,checkCurrent:()=>void){
  checkCurrent();
  let results;
  if(!selected){
    const discovered:any[]=[];let cursor:string|undefined;
    do{const result=unwrap(await scopedCli(coreCliBinary(),client,process.env.HETU_COLLABORATION_DIR,"hetu.collaboration.created_works",{limit:100,...(cursor?{cursor}:{})}));checkCurrent();discovered.push(...result.works);cursor=result.next_cursor??undefined;}while(cursor);
    await library.refresh(discovered);checkCurrent();
    results=readLibrarySessionResults(tools,library.rows(),new Set(discovered.map(item=>item.workspace_id)));
  }else{
    const context=collaborationContext(client),access=await context.status();checkCurrent();
    if(!access.authorized||!access.management_ref)throw Error("当前作品的机器连接已断开，成果尚未回读。");
    results=await readSessionResults(tools,selected,async(action,input)=>{
      checkCurrent();context.check();
      const fixed=action==="hetu.execution.get_plan"?input:{...input,management_ref:access.management_ref};
      const data=unwrap(await scopedCli(coreCliBinary(),client,process.env.HETU_COLLABORATION_DIR,action,fixed));
      checkCurrent();context.check();return data;
    });
  }
  checkCurrent();window?.webContents.send("desktop:agent-session",{type:"notification",method:"results/verified",params:{},session_id:sessionId,...(selected?{work_ref:selected}:{})});
  return results;
}
function applyInterfaceScale(target: Electron.WebContents, value: number) {
  if (!interfaceScales.includes(value as any)) throw new Error("界面大小不在可用范围内。");
  target.setZoomFactor(value / 100);
  const owner = BrowserWindow.fromWebContents(target);
  if (owner) updateWindowChrome(owner);
  if (target === window.webContents && surface && !surface.webContents.isDestroyed()) {surface.webContents.setZoomFactor(value / 100); layout();}
  target.send("desktop:interface-scale", value);
  return value;
}
function workbenchRequest<T>(run: () => T | Promise<T>): Promise<T> {
  if (requestsClosed) return Promise.reject(new Error("正在退出，原操作请在重开后查询。"));
  const pending = Promise.resolve().then(run);
  pendingRequests.add(pending);
  return pending.finally(() => pendingRequests.delete(pending));
}
function shellHandler(name: string, fn: (...args: any[]) => unknown) {
  ipcMain.handle(name, (event, ...args) => {
    trusted(event, name);
    return workbenchRequest(() => fn(...args));
  });
}
let executionSettings:ExecutionSettings|undefined;
function runtimeSettings(){
  return executionSettings??=new ExecutionSettings({
    catalog:desktopEngineCatalog(),
    profile:app.getPath("userData"),runtimeDirectory:path.dirname(mcpBinary()),desktopDist:dist,cliBinary:coreCliBinary(),
    request:async(method,input)=>{
      if(method==="local_settings/host"&&input.method==="bot_access") {
        const result=await (await accessServer()).request(method,input);
        if(["decide","resume","revoke","slack_disconnect"].includes((input.input as any)?.method)||result.request?.revoked_at)refreshBotAccess();
        return result;
      }
      if(method==="local_settings/host"&&input.method==="skill_share") return (await accessServer()).request(method,input);
      if(method==="local_settings/host"&&input.method==="bots"&&(input.input as any)?.method==="resources")
        return settingsServer.botResources(input.input as Record<string,unknown>);
      return settingsServer.request(method,input);
    },
    inspectConnection:async()=>{
      const state=await settings.get();
      const inspection=await agentSettings("hetu.local_settings.inspect_connection",{agent_client:"codex"},"codex");
      return {...inspection,associated_client:workAssociation(state,work).client,installable:state.installable_clients.includes("codex")};
    },
    works:()=>library.rows(),projects:()=>library.skillProjects(),open:url=>shell.openExternal(url),
    openSkillFolder:async directory=>{
      if(await shell.openPath(directory))throw Error("无法打开原技能目录。");
    },
    chooseSkillFolders:async()=>{
      const result=await dialog.showOpenDialog(settingsWindow.window??window,{
        title:"选择要分享的技能文件夹",properties:["openDirectory","multiSelections"],
      });
      return result.canceled?[]:result.filePaths;
    },
    confirm:async(message,detail)=>(await dialog.showMessageBox(settingsWindow.window??window,{type:"warning",buttons:["取消","重置访问权限"],defaultId:0,cancelId:0,message,detail})).response===1,
    changed:bot_ref=>window?.webContents.send("desktop:agent-session",{type:"bots/configuration",bot_ref}),
    activity:(bot_id,kind)=>{const event={type:"bots/activity",bot_id,kind};window?.webContents.send("desktop:agent-session",event);settingsWindow.window?.webContents.send("desktop:agent-session",event);},
    botRunFailure:deliverBotRunFailure,
    openBotFile:async request=>{if(request.work_ref)library.resolve(request.work_ref);window.webContents.send("desktop:agent-session",{type:"bots/open-file",...request});window.show();window.focus();},
  });
}
if (process.argv.includes("--hetu-dialog")) { void runDialogUtility(); } else {
app
  .whenReady()
  .then(async () => {
    if (process.env.HETU_DESKTOP_PROFILE)
      app.setPath("userData", process.env.HETU_DESKTOP_PROFILE);
    activityInbox = new ActivityInbox(path.join(app.getPath("userData"), "agent-sessions", "index", "activity.json"), () => {
      if (window && !window.isDestroyed()) window.webContents.send("desktop:agent-session", { type: "activity_changed" });
    });
    if (process.env.HETU_DESKTOP_PROFILE && !process.env.HETU_LOCAL_SETTINGS_DIR)
      process.env.HETU_LOCAL_SETTINGS_DIR = path.join(app.getPath("userData"), "local-settings");
    if (process.env.HETU_DESKTOP_PROFILE && !process.env.HETU_MODEL_SERVICE_DIR)
      process.env.HETU_MODEL_SERVICE_DIR = path.join(app.getPath("userData"), "model-service");
    if (process.env.HETU_DESKTOP_PROFILE && !process.env.HETU_PLUGIN_STATE_DIR)
      process.env.HETU_PLUGIN_STATE_DIR = app.getPath("userData");
    settingsServer = await AppServer.open(serverBinary());
    stopAttachmentSweeps=startAttachmentSweeps(app.getPath("userData"),()=>console.warn("附件自动清扫未完成，原记录保留。"));
    settings = new SettingsReview(
      (method, input) => settingsServer.request("local_settings/host", { method, input }),
      recovery, path.join(app.getPath("userData"), "local-settings-journal.json"),
    );
    agentConnectionInstall = new AgentConnectionInstall(
      (action, input) => agentSettings(action, input, "codex"),
      async plan => {
        const preview = await settings.prepare(plan.operation_id, plan.sha256, plan.revision, true);
        const answer = await dialog.showMessageBox(settingsWindow.window ?? window, {
          type: "question", buttons: ["取消", "接入 Codex"], defaultId: 0, cancelId: 0,
          message: "将河图 MCP App 接入 Codex？",
          detail: "通过 Codex 官方入口安装河图机器连接包，不修改账号或授予作品权限。\n机器入口：" + plan.fixed.suite.mcp_binary + "\n安装位置：" + plan.fixed.install_target.package_directory + "\n完成后可能需要刷新或重启 Codex Desktop。",
        });
        if (answer.response !== 1) throw new Error("已取消 Codex 接入。");
        await settings.commit(preview.token); await settings.acknowledge();
      }, recovery, path.join(app.getPath("userData"), "codex-connection-journal.json"),
    );
    await refreshSettings();
    void ensureAgentSessions().catch(error => console.warn("原 Crew 资源恢复暂不可用。", (error as Error).message));
    library = new CreativeLibrary(
      path.join(app.getPath("userData"), "creative-library.json"),
      recovery,
      async (directory) => {
        const connection = await AppServer.open(serverBinary(), directory, path.join(app.getPath("userData"), "git-authorizations"));
        try {
          return await listWorks(connection);
        } finally {
          await connection.close();
        }
      },
    );
    session.defaultSession.protocol.handle("hetu-app", async (request) => {
      try {
        const url = new URL(request.url);
        if (!["shell", "settings"].includes(url.host)) return new Response(null, { status: 403 });
        const relative = resourcePath(
          decodeURIComponent(url.pathname.slice(1)),
        );
        const bytes = await readFile(path.join(dist, "renderer", relative));
        return new Response(new Uint8Array(bytes), {
          headers: {
            "Content-Type": mime(relative),
            "Content-Security-Policy": policy(
              relative === "task-view.html"
                ? "default-src [none]; script-src [unsafe-inline]; style-src [unsafe-inline]; img-src data:; connect-src [none]; frame-src [none]; object-src [none]; base-uri [none]; form-action [none]"
                : "default-src [self]; script-src [self]; worker-src blob:; style-src [self] [unsafe-inline]; font-src [self] data: blob: hetu-media:; img-src [self] data: blob: hetu-media:; media-src hetu-media: blob:; connect-src [none]; frame-src [self]; object-src [none]; base-uri [none]; form-action [none]",
            ),
          },
        });
      } catch {
        return new Response(null, { status: 404 });
      }
    });
    session.defaultSession.protocol.handle("hetu-media", request =>
      media?.handle(request) ?? new Response(null, { status: 410 }),
    );
    denyPermissions(session.defaultSession);
    const pluginDirectory = await settingsServer.request("plugins/directory", {});
    installations = new PluginInstallations(pluginDirectory.directory);
    // 仅在共享Owner尚无状态时接纳旧桌面登记；包路径和历史保留原义。
    try {
      await readFile(installations.file);
    } catch (error: any) {
      if (error.code !== "ENOENT") { pluginStateError = "插件状态无法读取。"; }
      else {
      try {
        const saved = JSON.parse(await readFile(path.join(app.getPath("userData"), "plugin-state.json"), "utf8"));
        const empty = await installations.read();
        await installations.save(saved, empty.sha256);
      } catch (error: any) { if (error.code !== "ENOENT") pluginStateError = "旧插件状态无法读取，已保留原文件。"; }
      }
    }
    await reloadPlugins(true);
    const pluginWatcher = setInterval(async () => {
      if (pluginTransition) return;
      pluginTransition = true;
      try { await reloadPlugins(); }
      catch (error) { console.error("插件状态同步失败：", error instanceof Error ? error.message : "未知结果"); }
      finally { pluginTransition = false; }
    }, 1500);
    pluginWatcher.unref();
    window = new BrowserWindow({
      ...windowChromeOptions,
      width: 1360,
      height: 900,
      minWidth: 940,
      minHeight: 640,
      title: "河图洛书",
      webPreferences: {
        preload: path.join(dist, "shell-preload.cjs"),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
        autoplayPolicy: "no-user-gesture-required",
      },
    });
    trackWindowChrome(window);
    trackShortcuts(window);
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    updateApplicationMenu = () => {
      const settingsMenu = {
        id:"hetu-settings",
        label: "设置…",
        accelerator: settingsAccelerator(localState.preferences),
        click: () => { void settingsWindow.open(window); },
      };
      Menu.setApplicationMenu(Menu.buildFromTemplate([
        ...(process.platform === "darwin" ? [{ label: "河图洛书", submenu: [
          { role: "about" as const, label: "关于河图洛书" },
          { type: "separator" as const }, settingsMenu,
          { type: "separator" as const }, { role: "services" as const },
          { type: "separator" as const }, { role: "hide" as const }, { role: "hideOthers" as const }, { role: "unhide" as const },
          { type: "separator" as const }, { role: "quit" as const },
        ] }] : [{ label: "文件", submenu: [settingsMenu, { type: "separator" as const }, { role: "quit" as const }] }]),
        { role: "editMenu", label: "编辑" },
        { label: "显示", submenu: [
          { label: "返回工作台", accelerator: "Alt+Left", click: requestPluginReturn },
          { label: "切换全屏", accelerator:process.platform==="darwin"?"Ctrl+Command+F":"F11",click: () => {
            const target = BrowserWindow.getFocusedWindow() ?? window;
            void setWindowFullscreen(target,!isWindowFullscreen(target)).catch(error=>console.error("窗口全屏切换失败：",error.message));
          } },
          { type: "separator" as const },
          ...[["放大", "CmdOrCtrl+Plus", 1], ["缩小", "CmdOrCtrl+-", -1], ["恢复默认大小", "CmdOrCtrl+0", 0]].map(([label, accelerator, direction]) => ({label: String(label), accelerator: String(accelerator), click: () => {
            const target = BrowserWindow.getFocusedWindow()?.webContents ?? window.webContents;
            if (target === window.webContents) {
              target.send("desktop:zoom-command", direction);
              return;
            }
            const current = target.getZoomFactor() * 100;
            applyInterfaceScale(target, direction === 0 ? 100 : nextInterfaceScale(current, Number(direction)));
          }})),
        ] },
        { role: "windowMenu", label: "窗口" },
      ]));
    };
    updateApplicationMenu();
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.on("resize", layout);
    const updatePluginAppearance = () => { if (surface && !surface.webContents.isDestroyed()) surface.webContents.send("plugin:preferences", pluginPreferences(localState, nativeTheme.shouldUseDarkColors ? "dark" : "light")); };
    nativeTheme.on("updated", updatePluginAppearance);
    window.once("closed", () => nativeTheme.off("updated", updatePluginAppearance));
    window.on("focus", () => {
      void refreshSettings().then(() => {
        if (!window.isDestroyed()) window.webContents.send("desktop:preferences", { ...localState.preferences, settings_revision: localState.revision });
      }).catch(() => {});
    });
    window.on("close", (event) => {
      if (flushedClose) return;
      event.preventDefault();
      if (flushingClose) return;
      if (
        dirty &&
        dialog.showMessageBoxSync(window, {
          type: "warning",
          buttons: ["取消", "保留恢复稿并退出"],
          defaultId: 0,
          cancelId: 0,
          message: "修改尚未保存到作品。",
        }) === 0
      )
        return;
      flushingClose = true;
      void flushWorkbench()
        .then(() => flushSurface())
        .then(() => Promise.all([recovery.flush(), activityInbox.flush()]))
        .then(() => {
          flushedClose = true;
          // 先完成首次被取消的quit，再关闭窗口，避免微任务重入吞掉退出事件。
          setImmediate(() => { if (quitRequested) app.quit(); else window.close(); });
        })
        .catch(() => {
          dialog.showErrorBox(
            "恢复稿未完成",
            "请保留当前窗口，检查本机存储后重试。",
          );
        })
        .finally(() => { flushingClose = false; });
    });
    window.on("closed", () => {
      settingsWindow.close();
      if (surface && !surface.webContents.isDestroyed()) surface.webContents.close();
      surface = undefined;
    });
    shellHandler("desktop:fonts", (refresh = false) => {
      if (typeof refresh !== "boolean") throw new Error("字体目录请求无效。");
      return localFontCatalog(refresh);
    });
    ipcMain.handle("desktop:interface-scale", (event, method: string, input: any = {}) => {
      trusted(event, "desktop:interface-scale");
      if (method === "get") return Math.round(event.sender.getZoomFactor() * 100);
      if (method === "set") return applyInterfaceScale(event.sender, input.value);
      throw new Error("未知界面大小操作。");
    });
    shellHandler("desktop:zoom", () => {
      if (window.isMaximized()) window.unmaximize();
      else window.maximize();
    });
    shellHandler("desktop:maximize", () => {if (!window.isMaximized()) window.maximize();});
    shellHandler("desktop:fullscreen",(method:string,value?:boolean)=>{
      if(method==="get")return isWindowFullscreen(window);
      if(method!=="set"||typeof value!=="boolean")throw new Error("全屏窗口请求无效。");
      return setWindowFullscreen(window,value);
    });
    shellHandler("desktop:window-layout",(layout:string)=>{
      if(!["terminal","default"].includes(layout))throw new Error("窗口布局请求无效。");
      setWindowTitlebarHeight(window,layout==="terminal"?36:52);
    });
    shellHandler("desktop:open", async (expected?: WorkRef) => {
      if (expected !== undefined) library.resolve(expected);
      if (
        dirty &&
        (
          await dialog.showMessageBox(window, {
            type: "warning",
            buttons: ["取消", "保留恢复稿并打开"],
            defaultId: 0,
            cancelId: 0,
            message: "当前修改尚未保存。",
          })
        ).response !== 1
      )
        return null;
      const selected = await dialog.showOpenDialog(window, {
        properties: ["openDirectory"],
        title: expected ? "重新定位河图作品目录" : "打开河图作品目录",
      });
      if (selected.canceled) return null;
      return openWorkspace(selected.filePaths[0], expected);
    });
    shellHandler("desktop:reading-state", async (method: string, input: any = {}) => {
      if (!work || !sameWork(input.work_ref, work)) throw new Error("阅读位置不属于当前作品。");
      const store = new ReadingStateStore(path.join(app.getPath("userData"), "reading-state"), recovery);
      if (method === "get") return store.get(work);
      if (method === "save") return store.save(work, input.patch);
      throw new Error("未知阅读位置操作。");
    });
    shellHandler("desktop:library", async (method: string, input: any = {}) => {
      if (method === "client") {
        if (
          !["codex", "claude-code", "workbuddy", "generic"].includes(
            input.client,
          )
        )
          throw new Error("请选择支持的外部 Agent 客户端。");
        await selectClient(input.client);
        return overview();
      }
      if (method === "refresh") {
        if (input.work_ref) {
          const selectedWork = work, selectedEpoch = epoch;
          if (!selectedWork || !sameWork(input.work_ref, selectedWork)) throw new Error("作品已切换，请重新读取当前作品。");
          await library.refresh([], selectedWork);
          if (epoch !== selectedEpoch || !work || !sameWork(work, selectedWork)) throw new Error("作品已切换，请重新读取当前作品。");
          return overview();
        }
        const discovered: any[] = [];
        for(const client of new Set([agentClient(),"codex"])){
        let cursor: string | undefined;
        do {
          const result = unwrap(
            await scopedCli(
              coreCliBinary(),
              client,
              process.env.HETU_COLLABORATION_DIR,
              "hetu.collaboration.created_works",
              { limit: 100, ...(cursor ? { cursor } : {}) },
            ),
          );
          discovered.push(...result.works);
          cursor = result.next_cursor ?? undefined;
        } while (cursor);
        }
        await library.refresh(discovered);
        return overview();
      }
      if (method === "open") {
        const directory = library.resolve(input.work_ref);
        if (dirty) throw new Error("请先保存当前修改，再打开另一作品。");
        return openWorkspace(directory, input.work_ref);
      }
      if (method === "remove_registration") {
        await library.remove(input.work_ref, input.location_missing === true, async ({message, detail, accept}) =>
          (await dialog.showMessageBox(window, {type: "warning", buttons: ["取消", accept], defaultId: 0, cancelId: 0, message, detail})).response === 1);
        return overview();
      }
      if (method === "archive") {
        const reference = input.work_ref as WorkRef, directory = library.resolve(reference);
        const next = await AppServer.open(serverBinary(), directory, path.join(app.getPath("userData"), "git-authorizations"));
        try {
          await archiveWork(next, reference, input.archived === true, async ({message, detail, accept}) =>
            (await dialog.showMessageBox(window, {type: "warning", buttons: ["取消", accept], defaultId: 0, cancelId: 0, message, detail})).response === 1);
          return overview();
        } finally { await next.close(); }
      }
      if (method === "bootstrap") { const prompt=creationHandoff(input.kind,{...handoffEnvironment(),client:input.delivery==="draft"?machineClient((await agentSessions?.get(undefined))?.snapshot(false).client??"codex"):agentClient()},input.delivery==="draft");if(input.delivery==="draft")return {prompt};clipboard.writeText(prompt);return {copied:true}; }
      throw new Error("未知创作库用例。");
    });
    shellHandler("desktop:state", async () => { await refreshSettings(); return overview(); });
    shellHandler("desktop:settings-window", (method: string) => {
      if (method === "open") return settingsWindow.open(window);
      if (method === "close") return settingsWindow.close();
      throw new Error("未知设置窗口操作。");
    });
    ipcMain.handle("desktop:shortcuts",(event,input)=>workbenchRequest(async()=>{trusted(event,"desktop:shortcuts");const controller=shortcutWindows.get(event.sender.id);if(!controller)throw Error("键盘工作面已关闭。");controller.state(input);}));
    shellHandler("desktop:models", async (action: string, input: any = {}) => {
      if (action === "account" || action === "verify") {
        const connection = unwrap(await settingsServer.request("model_service/host", { action: "inspect", input: {} }));
        const address = action === "account" ? "https://hetu.limeai.run/console/" : connection.pending?.verification_uri;
        const url = new URL(address);
        if (url.origin !== "https://hetu.limeai.run" || url.pathname !== "/console/" || url.username || url.password)
          throw new Error("模型账号确认地址无效。");
        await shell.openExternal(url.href);
        return { opened: true };
      }
      if (!["inspect", "connect", "poll", "disconnect", "catalog", "custom_save", "channel_select", "select"].includes(action))
        throw new Error("未知模型设置用例。");
      // 密钥仅经可信私有stdio传给Core，不进入通用偏好、提示词或恢复日志。
      const result=unwrap(await settingsServer.request("model_service/host", { action, input }));
      if(action==="poll"||action==="disconnect")refreshBotAccess();
      return result;
    });
    shellHandler("desktop:work-agent", async (method: string, input: any = {}) => {
      if (!work) throw new Error("请先打开作品。");
      const selected = structuredClone(work), selectedEpoch = epoch;
      const check = () => { if (epoch !== selectedEpoch || !work || !sameWork(work, selected)) throw new Error("作品已切换，请重新读取协作设置。"); };
      return workAgentRequest(method, input, {
        work: selected, directory: workspaceRoot, settings, check, refresh: refreshSettings,
        inspect: params => settingsServer.request("local_settings/host", { method: "inspect_suite", input: params }),
        prepare: params => agentSettings("hetu.local_settings.prepare", params),
        choose: async () => { const result = await dialog.showOpenDialog(window, { properties: ["openDirectory"], title: "选择已安装的创作套件" }); return result.canceled ? undefined : result.filePaths[0]; },
        reveal: directory => shell.showItemInFolder(directory),
      });
    });
    shellHandler("desktop:agent-session", async (method: string, input: any = {}) => {
      if (method === "activity_list") {
        const retained: unknown = input.retained ?? [];
        if (!Array.isArray(retained) || retained.length > 256 ||
            retained.some((id: unknown) => typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id)))
          throw Error("活动收件箱位置无效。");
        return activityRows(retained,input.include_read===true);
      }
      if (method === "activity_mark") {
        const itemIds: unknown = input.item_ids ?? [];
        if (!Array.isArray(input.ids) || input.ids.length > 256 || typeof input.unread !== "boolean" ||
            !Array.isArray(itemIds) || itemIds.length > 4096 || input.unread && itemIds.length ||
            [...input.ids, ...itemIds].some((id: unknown) => typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))) {
          throw Error("请选择要标记的活动。");
        }
        await activityInbox.mark(input.ids, input.unread, itemIds);
        return;
      }
      if (method === "activity_item") {
        if (localState?.preferences?.agent_session?.bots_enabled === false) throw Error("请先启用 Bots。");
        const { bot_id, item_id, sha256 } = input.item_ref;
        const runtime = runtimeSettings();
        const bot = await runtime.request("bots", { method: "get", bot_id });
        if (bot.bot.status !== "active" || bot.bot.work_ref && !registeredActivityWork(bot.bot.work_ref))
          throw Error("原 Bot 已停用或作品不可用。");
        const item = await runtime.request("bot_items", { method: "items_get", bot_id, item_id });
        if (item.item_ref.sha256 !== sha256 || item.group !== "needs_you" || itemActivityId(item) !== input.id)
          throw Error("原事项已变化，请更新列表。");
        return { item_ref: item.item_ref, work_ref: bot.bot.work_ref ?? undefined };
      }
      if (method === "activity_item_seen") {
        if (typeof input.id !== "string" || !/^[a-f0-9]{64}$/.test(input.id)) throw Error("事项已读记录无效。");
        return activityInbox.markItem(input.id);
      }
      if (method === "activity_access") {
        const cached=accessRows;
        const row=accessRows?.rows.find(row=>row.id===input.id);
        if(!row||!await currentNotificationBot(row.target))throw Error("原访问申请已变化，请刷新活动。");
        const access=await runtimeSettings().request("bots",{method:"access_get",bot_id:row.target.bot_id,request_id:row.id});
        if(accessRows!==cached||access.request.id!==row.id||access.request.applied_at!==null||access.request.decision==="declined"||
          access.request.decision===null&&access.request.expires_at*1000<=Date.now())
          throw Error("原访问申请已结束，请刷新活动。");
        return row.target;
      }
      if (method === "activity_open") {
        const row = await activityInbox.find(input.id);
        if (!row) throw Error("此活动已处理，请更新列表。");
        if (row.target.work_ref) library.resolve(row.target.work_ref);
        const sessions = await ensureAgentSessions();
        if (row.kind === "input") {
          if (!sessions.matchesNotification(row.target) || !await activityInbox.find(row.id))
            throw Error("原待答已变化，请更新列表。");
          return row.target;
        }
        return sessions.resolveActivity(row.target);
      }
      if (method === "open_link") { if(typeof input.url!=="string"||input.url.length>8192)throw new Error("网页链接无效或超过预算。");const url = new URL(input.url); if (!["https:", "http:"].includes(url.protocol)) throw new Error("仅支持打开网页链接。"); await shell.openExternal(url.href); return; }
      if(method==="runtime_permissions_open"){
        return runtimeSettings().request("computer",{method:"open_permission",permission:input.permission});
      }
      const selected = input.scope === "library" ? undefined : work && structuredClone(work), selectedEpoch = epoch;
      if(input.work_ref&&(!selected||!sameWork(selected,input.work_ref)))throw new Error("作品已切换，请重新准备会话请求。");
      const check = () => { if (selectedEpoch !== epoch || selected && (!work || !sameWork(work, selected))) throw new Error("作品已切换，请重新读取Codex会话。"); };
      const agentSessions = await ensureAgentSessions();
      const defaultSurface = localState?.preferences?.agent_session?.default_surface ?? "tui";
      const engineCatalog=desktopEngineCatalog();
      if(method==="catalog")return discoverEngines(path.dirname(mcpBinary()));
      if(method==="model_options")return engineCatalog.models(input.client);
      if(method==="runtime_pending")return (externalJournal??=new ExternalExecutionJournal(app.getPath("userData"))).read(selected);
      if(method==="runtime_computer_state")return (externalJournal??=new ExternalExecutionJournal(app.getPath("userData"))).computerSession(selected);
      if(method==="runtime_view_release"){sessionViews.release(input);return;}
      if(method==="runtime_view_status")return {binding:sessionViews.read(input.view_id,selected,selectedEpoch,input.view_instance)};
      if(method==="runtime_view_bind"){
        sessionViews.begin(input.view_id,input.view_instance,selected,selectedEpoch);
        const location=await settingsServer.request("collaboration/directory",{});check();
        const described=unwrap(await externalExecution(coreCliBinary(),location.directory,"hetu.bots.request",{method:"session_get",session_id:input.session_id,...(selected?{work_ref:selected}:{})}));check();
        if(selected?!described.bot.work_ref||!sameWork(described.bot.work_ref,selected):described.bot.work_ref!=null)throw Error("原Bot聊天不属于当前工作区。");
        return {binding:sessionViews.bind(input.view_id,input.session_id,selected,selectedEpoch,input.view_instance)};
      }
      if(method==="runtime"){
        if(!["bots","computer","sessions"].includes(input.domain)||!input.input||typeof input.input!=="object"||Array.isArray(input.input))throw Error("外部执行请求无效。");
        const fixed={...input.input};
        if (input.domain === "bots" && fixed.method === "shell_quick_command") {
          const checkSource = () => {
            check();
            sessionViews.assert({...input, session_id:fixed.session_id}, selected, selectedEpoch);
          };
          checkSource();
          if (selected) await ensureConnection("generic");
          const location = await settingsServer.request("collaboration/directory", {});
          const data = await agentSessions.launchBotShellQuickCommand(selected, fixed, fixed.quick_command,
            async () => (await settings.preferences()).preferences, checkSource,
            async () => unwrap(await externalExecution(coreCliBinary(), location.directory, "hetu.bots.request", {
              method:"session_read", session_id:fixed.session_id, limit:1, ...(selected ? {work_ref:selected} : {}),
            })));
          return {status:"succeeded", data};
        }
        if (input.domain === "bots" && typeof fixed.method === "string"
            && (/^(session_worker_|session_background_command|session_account_(usage|reset)$|session_terminal_(clear|reset)$)/.test(fixed.method) ||
              fixed.method === "session_paste" && fixed.terminal_quote_thread_id !== undefined ||
              fixed.method === "session_read" && fixed.format === "terminal_continuation") && input.view_id === undefined)
          throw Error("请在原 Bot 聊天窗格操作此任务。");
        const checkRuntime=()=>{check();if(input.domain==="bots"&&fixed.session_id&&input.view_id!==undefined)sessionViews.assert({...input,session_id:fixed.session_id},selected,selectedEpoch);};
        const journal=externalJournal??=new ExternalExecutionJournal(app.getPath("userData"));
        return journal.dispatch(selected,input.domain,fixed,async()=>{
        checkRuntime();
        if(input.domain==="bots"&&!["capabilities","providers","templates","operation"].includes(fixed.method)){
          if(fixed.work_ref&&(!selected||!sameWork(fixed.work_ref,selected)))throw Error("助手不属于当前作品。");
          if(selected){await ensureConnection("generic");check();fixed.work_ref=selected;}else delete fixed.work_ref;
        }
        const location=await settingsServer.request("collaboration/directory",{});check();
        if (input.domain === "bots" && fixed.method === "session_account_reset") {
          checkRuntime();
          const described = unwrap(await externalExecution(coreCliBinary(), location.directory, "hetu.bots.request", {
            method: "session_get", session_id: fixed.session_id, ...(selected ? { work_ref: selected } : {}),
          }));
          if (selected ? !described.bot.work_ref || !sameWork(described.bot.work_ref, selected) : described.bot.work_ref != null)
            throw Error("原 Bot 聊天不属于当前工作区。");
          const data = await resetBotCodexAccount(location.directory, {
            session_id: fixed.session_id, generation: fixed.generation, thread_id: fixed.thread_id,
            token: fixed.token, work_ref: selected,
          }, checkRuntime);
          checkRuntime();
          return { status: "succeeded", data };
        }
        if(selected&&input.domain==="bots"&&["session_start","session_restore"].includes(fixed.method)){
          const described=await externalExecution(coreCliBinary(),location.directory,"hetu.bots.request",{method:"session_get",session_id:fixed.session_id,work_ref:selected});check();
          if(described.status==="succeeded"){
            const current=await externalExecution(coreCliBinary(),location.directory,"hetu.bots.request",{method:"get",bot_id:described.data.bot_ref.bot_id,work_ref:selected});check();
            if(current.status==="succeeded"&&current.data.bot.status==="active"&&current.data.bot_ref.bot_id===described.data.bot_ref.bot_id&&current.data.bot_ref.revision>=described.data.bot_ref.revision)await ensureConnection(machineClient((described.data.execution??described.data.bot.config.execution).provider_id));
            check();
          }
        }
        const writing=externalRequestWrites(fixed);
          checkRuntime();if(writing)await journal.before(selected,input.domain,fixed);
          try{checkRuntime();}catch(error){if(writing)await journal.after(selected,input.domain,fixed.operation_key,{status:"failed"});throw error;}
          let result;
          try{result=await externalExecution(coreCliBinary(),location.directory,"hetu."+input.domain+".request",fixed);}
          catch(error){if(writing||fixed.method==="operation")await journal.after(selected,input.domain,fixed.operation_key,{status:"unknown"});throw error;}
          if(writing||fixed.method==="operation")await journal.after(selected,input.domain,fixed.operation_key,result);
          if(input.domain==="computer"&&result.status==="succeeded"){
            if(fixed.method==="snapshot")await journal.observed(selected,fixed,result.data);
            if(["takeover","resume","operation"].includes(fixed.method))await journal.controlled(selected,fixed,result.data);
          }
          checkRuntime();return result;
        });
      }
      if(method==="runtime_results"){
        if(input.domain!=="bots"||!input.bot_ref)throw Error("请选择原Bot会话读取成果。");
        const location=await settingsServer.request("collaboration/directory",{});check();
        const results=await readBotSessionResults({session_id:input.session_id,bot_ref:input.bot_ref,generation:input.generation,client:"generic",work_ref:selected},async fixed=>{
          check();const response=await externalExecution(coreCliBinary(),location.directory,"hetu.bots.request",fixed);check();return unwrap(response);
        },(tools,provider)=>verifiedAgentResults(tools,machineClient(provider),selected,input.session_id,check));
        check();return results;
      }
      if (method === "list") return agentSessions.list(selected);
      if(method==="view_release"){sessionViews.release(input);return;}
      if(method==="view_status")return {binding:sessionViews.read(input.view_id,selected,selectedEpoch,input.view_instance)};
      if(method==="view_bind"){
        sessionViews.begin(input.view_id,input.view_instance,selected,selectedEpoch);
        if(!await agentSessions.contains(selected,input.session_id))throw Error("原会话不在当前作品目录中。");
        check();return {binding:sessionViews.bind(input.view_id,input.session_id,selected,selectedEpoch,input.view_instance)};
      }
      if(method==="cancel_queued_send"){sessionViews.releaseQueuedSend(input,selected,selectedEpoch);return;}
      const queuedSend=method==="send"&&input.queued_send===true;
      const boundView=input.view_id!==undefined;
      if(boundView)sessionViews.assert(input,selected,selectedEpoch);
      if(queuedSend)sessionViews.assertQueuedSend(input,selected,selectedEpoch);
      if (method === "new") {
        if (input.quick_command !== undefined) {
          if (!boundView) throw Error("请从原会话窗格运行快捷命令。");
          const snapshot = await agentSessions.launchTerminalQuickCommand(selected, input, input.quick_command,
            async () => (await settings.preferences()).preferences,
            () => { check(); sessionViews.assert(input, selected, selectedEpoch); },
            command => {
              const surface = input.quick_surface ?? "gui";
              if (surface === "tui" && !supportsTerminalQuickPrompt(command.client)) throw Error("此引擎尚未接入终端快捷启动。");
              return engineCatalog.validate({client:command.client, surface, title:command.label});
            }, launch => selected ? ensureConnection(machineClient(launch.client)) : Promise.resolve());
          check();
          if (snapshot.session_id) {
            const created = await agentSessions.get(selected, "tui", snapshot.session_id);
            check();
            if (agentSessions.isSelected(created, selected)) agentSession = created;
          }
          return snapshot;
        }
        const launch=input.launch?await engineCatalog.validate(input.launch):undefined;check();
        let initialDraft: string | undefined;
        if (input.continuation !== undefined) {
          if (!boundView) throw Error("请从原终端窗格发起接续。");
          initialDraft = await agentSessions.terminalContinuationDraft(selected,input.session_id,launch,input.continuation,()=>{
            check();
            sessionViews.assert(input,selected,selectedEpoch);
          });
        }
        const shellLaunchCwd = launch?.client === "shell" && launch.surface === "tui" && input.split_source
          ? await agentSessions.shellSplitDirectory(selected, input.split_source) : undefined;
        check();
        const created=await agentSessions.create(selected,launch?.surface??defaultSurface,launch,shellLaunchCwd,initialDraft);check();
        if(agentSessions.isSelected(created,selected))agentSession=created;
        // 图形会话先返回已登记的身份，绑定窗格后从原 start 入口连接。
        if(launch?.surface==="gui"&&input.register_only===true)return created.snapshot();
        if(launch){
          if(selected&&launch.client!=="shell")await ensureConnection(machineClient(launch.client));check();
          try{return await created.start();}
          catch(error){
            // 创建已完成；首次连接失败仍返回确切新会话，供作者登录或恢复。
            const failed=created.snapshot();
            if(failed.error&&["failed","disconnected","uncertain"].includes(failed.state))return failed;
            throw error;
          }
        }
        return created.snapshot();
      }
      const activeSession = await agentSessions.get(selected, defaultSurface);
      if (!boundView&&!queuedSend&&input.session_id && input.session_id !== activeSession.snapshot().session_id && !["select", "get", "rename"].includes(method)) throw new Error("会话已经切换，旧输入未发送。");
      const session = await agentSessions.get(selected, defaultSurface, input.session_id, method === "select");
      check();
      if(agentSessions.isSelected(session,selected))agentSession=session;
      if (method === "get" || method === "select") {
        if(boundView)sessionViews.assert(input,selected,selectedEpoch);
        const snapshot=session.snapshot();
        if (method === "get" && input.terminal_recovery === true && (session instanceof ProcessSession || session instanceof DesktopCodexSession)) {
          const recovery = await session.terminalRecovery();
          check();
          if (boundView) sessionViews.assert(input, selected, selectedEpoch);
          else if (!agentSessions.isSelected(session, selected)) throw Error("会话已切换，请重新读取终端输出。");
          return recovery;
        }
        if(method==="get"&&input.terminal_recovery===true&&snapshot.surface==="tui"&&"terminalCheckpoint" in session)
          snapshot.terminal_checkpoint=session.terminalCheckpoint();
        return snapshot;
      }
      if(method==="model"){
        if(input.generation!==session.snapshot().generation||typeof input.model_id!=="string")throw Error("原会话或模型选择已变化。");
        if(!("selectModel" in session))throw Error("当前执行端没有对应的模型选择能力。");
        await session.selectModel(input.model_id,input.effort_id,input.service_tier);check();if(boundView)sessionViews.assert(input,selected,selectedEpoch);return session.snapshot();
      }
      if (method === "rename") return session.rename(input.title);
      const checkSession=(checkGeneration=true)=>{check();if(queuedSend)sessionViews.assertQueuedSend(input,selected,selectedEpoch);else if(boundView)sessionViews.assert(input,selected,selectedEpoch);else if(!agentSessions.isSelected(session,selected))throw new Error("会话已经切换，旧输入未发送。");if(checkGeneration&&input.generation!==undefined&&input.generation!==session.snapshot(false).generation)throw new Error("终端已重新连接，请重新准备输入。");};
      const portableRewind=method==="external"&&input.external_method==="portable_rewind"&&session instanceof ExternalAgentSession;
      checkSession(!portableRewind&&(method !== "respond" || !(isDesktopCodex(session))));
      if(method==="queue_send"||method==="restore_queued_send"||method==="discard_queued_send"||method==="edit_queued_send"||method==="move_queued_send"){
        if(!boundView||!(isDesktopCodex(session)||session instanceof ExternalAgentSession))
          throw Error("请从原聊天处理待发消息。");
        const action=method==="queue_send"?"enqueue":method==="restore_queued_send"?"restore":method==="edit_queued_send"?"edit":method==="move_queued_send"?"move":"discard";
        if(action==="enqueue")sessionViews.prepareQueuedSend(input,selected,selectedEpoch);
        return session.chatQueue({id:input.attempt_id,action,draft_version:input.draft_version,text:input.text,original:input.original,order:input.order,target:input.target},checkSession);
      }
      if (isCrewRequest(method)) {
        const workerInbox = ["crew_messages", "crew_acknowledge"].includes(method) &&
          (session instanceof ProcessSession && !!session.crewSpec ||
            session instanceof ExternalAgentSession && isCrewAcpClient(session.snapshot(false).client));
        if (!boundView || (!isDesktopCodex(session) && !workerInbox)) throw Error("请在原会话窗格打开 Crew。");
        return requestCrew(agentSessions.crew, method, selected, input, checkSession);
      }
      if(method==="attachment"){
        if(!(isDesktopCodex(session)||session instanceof ExternalAgentSession)||session.snapshot(false).bot_context?.background_run)throw Error("当前引擎尚未接入受管附件。");
        const result=await session.attachmentRequest(input.attachment_input);checkSession();return result;
      }
      if(method==="terminal_continuation"){
        if(!boundView||!(isDesktopCodex(session)||session instanceof ProcessSession)||session.snapshot(false).bot_context)
          throw Error("请从原终端窗格读取会话消息。");
        return session.readTerminalContinuation({generation:input.generation,thread_id:input.thread_id},checkSession);
      }
      if(method==="native_history"||method==="native_import"){
        if(!(isDesktopCodex(session))||session.snapshot(false).bot_context)throw Error("此会话尚未接入原生历史。");
        const result=method==="native_history"?await session.nativeHistory(input):await agentSessions.nativeImport(selected,session.snapshot(false).session_id!,input,checkSession);
        checkSession();return result;
      }
      if (method === "worker_history") {
        if (!boundView || !isDesktopCodex(session)) throw Error("请在原 Codex 聊天窗格打开子代理记录。");
        const result = await session.workerHistory(input);
        checkSession();
        return result;
      }
      if (method === "worker_interrupt") {
        if (!boundView || !isDesktopCodex(session) || session.snapshot(false).bot_context)
          throw Error("请在原 Codex 聊天窗格停止子代理。");
        const result = await session.workerInterrupt(input, checkSession);
        checkSession();
        return result;
      }
      if (method === "worker_requests" || method === "worker_respond") {
        if (!boundView || !isDesktopCodex(session) || session.snapshot(false).bot_context)
          throw Error("请从原 Codex 聊天窗格处理子代理请求。");
        const result = method === "worker_requests" ? await session.workerRequests(input, checkSession)
          : await session.workerRespond(input, checkSession);
        checkSession();
        return result;
      }
      if (method === "background_commands" || method === "background_command_stop") {
        if (!boundView || !isDesktopCodex(session) || session.snapshot(false).bot_context)
          throw Error("请在原 Codex 聊天窗格操作后台命令。");
        const result = method === "background_commands" ? await session.backgroundCommands(input, checkSession)
          : await session.stopBackgroundCommand(input, checkSession);
        checkSession();
        return result;
      }
      if(method==="fork"||method==="fork_operation"){
        if(!(isDesktopCodex(session))||session.snapshot(false).bot_context)throw Error("当前工作面尚未接入原生分叉。");
        try{const result=method==="fork"?await agentSessions.fork(selected,session.snapshot(false).session_id!,input):await session.forkOperation(input.operation_key);checkSession(false);return result;}
        catch(error){if(method==="fork"&&(error as Error&{notSent?:boolean}).notSent)return {operation_key:input.operation_key,state:"rejected",error:(error as Error).message};throw error;}
      }
      const contextHandoff=async(kind:string,object:Record<string,unknown>)=>{
        checkSession();
        if(!selected||!server||!authoring)throw Error("请先打开当前作品。");
        const currentServer=server;
        const read=async(action:string,input:Record<string,unknown>)=>{
          checkSession();
          const value=unwrap(await currentServer.request("workspace/request",{action,input,contract_revision:"1"}));
          checkSession();return value;
        };
        if(kind==="reviews")return taskSourceContext(selected,object,read);
        if(kind==="plugin.results")return pluginSourceContext(selected,object,read);
        if(kind==="drama.scenes")return sceneSourceContext(selected,object,read);
        if(kind==="video.sources")return videoSourceContext(selected,object,read);
        const value=unwrap(await authoring.handoff(kind,object));checkSession();return value;
      };
      if (method === "remove") {
        const removed = session.snapshot(false).session_id!;
        const placeholder=await agentSessions.remove(selected, removed, defaultSurface);
        void activityInbox.remove(removed).catch(() => {});
        check();
        if(boundView){sessionViews.assert(input,selected,selectedEpoch);sessionViews.bind(input.view_id,placeholder.snapshot(false).session_id!,selected,selectedEpoch,input.view_instance);}
        if(agentSessions.isSelected(placeholder,selected))agentSession=placeholder;return placeholder.snapshot();
      }
      if (method === "start") { if (selected&&session.snapshot().client!=="shell") await ensureConnection(machineClient(session.snapshot().client)); checkSession(); return session.start(); }
      if(method==="login"){
        if(!(isDesktopCodex(session)))throw new Error("请在对应客户端完成登录。");
        const login=await session.login();checkSession();await shell.openExternal(login.url);return session.snapshot();
      }
      if (method === "surface") { checkSession(); return session.switchSurface!(input.surface); }
      if (method === "terminal_input") { await session.terminalInput!(input.data, input.generation); return; }
      if (method === "terminal_resize") { await session.terminalResize!(input.cols, input.rows, input.generation); return; }
      if (method === "terminal_clear" || method === "terminal_reset") {
        if (!boundView || (!isDesktopCodex(session) && !(session instanceof ProcessSession)))
          throw Error("请在原终端窗格操作。");
        const action = method === "terminal_clear" ? "terminalClear" : "terminalReset";
        await session[action](input.generation, checkSession);
        return;
      }
      if (method === "draft") {
        if(isDesktopCodex(session))return session.updateDraft(input.text,input.context_refs,{surface:input.surface,generation:input.generation,draft_version:input.draft_version,skill_refs:input.skill_refs,attachments:input.attachments});
        if(input.skill_refs?.length)throw Error("当前引擎尚未提供结构化技能选择，原草稿未改写。");
        if(session instanceof ExternalAgentSession)return session.updateDraft(input.text,input.context_refs,{surface:input.surface,generation:input.generation,attachments:input.attachments});
        if(input.attachments?.length)throw Error("当前引擎尚未接入受管附件，原草稿保持。");
        return session.updateDraft(input.text, input.context_refs,{surface:input.surface,generation:input.generation,draft_version:input.draft_version});
      }
      if(method==="attach_context"){
        if(!selected||!authoring||!(isDesktopCodex(session)||session instanceof ExternalAgentSession))throw Error("请在当前作品的聊天界面附加上下文。");
        const reference=await prepareAgentContext(input,selected,contextHandoff);
        checkSession();return session.attachContext(reference,{generation:input.generation},checkSession);
      }
      if(method==="remove_context"){
        if(!(isDesktopCodex(session)||session instanceof ExternalAgentSession))throw Error("当前引擎使用终端输入。");
        return session.removeContext(input.reference,{generation:input.generation});
      }
      if (method === "recover") return session.recover!();
      if (method === "models") return session.models!();
      if(method==="commands"){
        if(!(isDesktopCodex(session)))throw Error("当前引擎使用原命令目录。");
        const result=await session.commands(input);checkSession();return result;
      }
      if(method==="account_usage"){
        if(!boundView||!isDesktopCodex(session))throw Error("请从原 Codex 聊天查看账号用量。");
        const result=await session.accountUsage(input);checkSession();return result;
      }
      if (method === "account_reset") {
        if (!boundView || !isDesktopCodex(session)) throw Error("请从原 Codex 聊天重置额度。");
        checkSession();
        return session.accountReset(input, checkSession);
      }
      if(["mcp","mcp_action","mcp_login"].includes(method)){
        if(!(isDesktopCodex(session)))throw Error("当前引擎尚未接入MCP会话管理。");
        const result=method==="mcp"?await session.mcp(input):method==="mcp_login"?await session.mcpLogin(input.operation_key):await session.mcpAction(input);
        checkSession();return result;
      }
      if(method==="command_operation"){
        // MCP变更与会话命令复用同一原操作查询。
        if(!(session instanceof ExternalAgentSession||isDesktopCodex(session)))throw Error("当前会话没有原生命令投递记录。");
        const result=await session.commandOperation(input.operation_key);checkSession(false);return result;
      }
      if(method==="command"){
        if(!(session instanceof ExternalAgentSession||isDesktopCodex(session)))throw Error("当前引擎没有报告可执行的原生命令目录。");
        if(session.snapshot(false).context_refs?.length)throw Error("请先移除附加的上下文，再执行原生命令。");
        if(typeof input.attempt_id!=="string"||input.attempt_id.length>160||!input.attempt_id)throw Error("原命令缺少固定投递身份。");
        if(selected)await ensureConnection(machineClient(session.snapshot(false).client));checkSession();
        try{const result=await session.command(input);checkSession(false);return result;}
        catch(error){if((error as Error&{notSent?:boolean}).notSent)return {not_sent:true,error:(error as Error).message};const original=await session.commandOperation(input.attempt_id);checkSession(false);if(original.state==="not_found")return {not_sent:true,error:(error as Error).message};throw error;}
      }
      if(method==="external"){
        if(!(session instanceof ExternalAgentSession))throw Error("当前引擎没有此结构化交互入口。");
        if(input.external_method==="portable_rewind"){
          const snapshot=await session.portableRewind({...input.external_input,generation:input.generation},()=>checkSession(false));
          checkSession(false);return {snapshot};
        }
        if(input.external_method==="open_url"){
          const request=session.snapshot().external?.elicitations?.find(value=>value.id===input.external_input?.request_id);
          if(!request||request.mode!=="url")throw Error("原网页验证请求已结束。");
          checkSession();await shell.openExternal(request.url);return {snapshot:session.snapshot(),result:{opened:true}};
        }
        const result=await session.requestExternal(input.external_method,{...input.external_input,generation:input.generation});checkSession();
        return {snapshot:session.snapshot(),result};
      }
      if (method === "results") {
        const client=machineClient(session.snapshot(false).client);
        const tools="readTools" in session?await session.readTools():session.snapshot(false).tools??[];
        return verifiedAgentResults(tools,client,selected,session.snapshot(false).session_id!,checkSession);
      }
      if (method === "insert") {
        if (selected ? !input.work_ref || !sameWork(selected,input.work_ref) : input.scope!=="library" || input.work_ref) throw new Error("作品已切换，请重新准备请求。");
        if (input.terminal_quote_thread_id !== undefined) {
          if (!boundView || !(isDesktopCodex(session) || session instanceof ProcessSession) ||
              typeof input.terminal_quote_thread_id !== "string" || !Number.isSafeInteger(input.generation))
            throw Error("请从原终端窗格添加引用。");
          return session.pasteTerminalQuote(input.text, {
            generation:input.generation, thread_id:input.terminal_quote_thread_id, draft_version:input.draft_version,
          }, checkSession);
        }
        if(selected)await ensureConnection(machineClient(session.snapshot().client));
        checkSession();
        return session.insertDraft(input.text,checkSession);
      }
      if(method==="paste_draft"){if(!("pasteDraft" in session))throw new Error("此引擎请使用原生请求入口。");return session.pasteDraft(input.draft_version);}
      if (method === "send") {
        const queued = queuedSend ? session.snapshot(false).queued_drafts?.[0] : undefined;
        const text = queued?.text ?? (typeof input.text === "string" ? input.text : "");
        const checkQueuedThread=()=>{
          if(!queuedSend&&input.queued_thread===undefined)return;
          const current=session.snapshot(false);
          if((!boundView&&!queuedSend)||typeof input.queued_thread!=="string"||current.surface!=="gui"||current.thread_id!==input.queued_thread||
             queuedSend&&(!queued||current.queued_drafts?.[0]?.id!==input.attempt_id||current.queued_drafts?.[0]?.text!==queued.text||
               queued.thread_id&&queued.thread_id!==current.thread_id||current.generation!==input.generation)||
             selected&&!registeredActivityWork(selected))
            throw Error("首条消息的原会话或草稿已变化，草稿已保留。");
        };
        checkQueuedThread();
        if(input.attachments?.length&&!(isDesktopCodex(session)||session instanceof ExternalAgentSession))throw Error("当前引擎尚未接入受管附件，原输入保持。");
        if(input.skill_refs?.length&&!(isDesktopCodex(session)))throw Error("当前引擎尚未提供结构化技能选择，原消息未发送。");
        if (selected) { const access = await ensureConnection(machineClient(session.snapshot().client)); if (!access.management_ref || typeof access.management_ref !== "object") throw new Error("当前作品的机器连接不可用。"); }
        checkSession();
        const fixed=session.snapshot(false),draftVersion=fixed.draft_version??0;
        if(!queued&&input.draft_version!==undefined&&input.draft_version!==draftVersion)throw Error("草稿或附加上下文已变化，请核对后重新发送。");
        const references=await verifyAgentContexts(queued?.context_refs??fixed.context_refs??[],selected,contextHandoff);
        checkSession();
        checkQueuedThread();
        if(!queued&&(session.snapshot(false).draft_version??0)!==draftVersion)throw Error("核对期间草稿已变化，未发送旧请求。");
        const context: AgentSessionContext = {
          schema_version: "1",
          work_ref: selected,
          scope: selected ? "current_work_only" : "creation_preparation",
          machine_entrypoint: "hetu CLI/MCP",
          ...(references.length?{fixed_context:references}:{}),
        };
        const options={attempt_id:input.attempt_id,model:queuedSend?undefined:input.model,reasoning_effort:queuedSend?undefined:input.reasoning_effort,
          draft_version:queued?undefined:draftVersion,context_refs:references,attachments:queued?.attachments??input.attachments??fixed.gui_attachments??[],
          ...(isDesktopCodex(session)?{skill_refs:queued?.skill_refs??input.skill_refs??fixed.gui_skill_refs??[]}:{}),};
        const prompt=buildAgentSessionPrompt(context,text);
        if(queuedSend){
          const checkDispatch=()=>{checkSession();checkQueuedThread();};
          if(isDesktopCodex(session))return session.sendQueued([prompt,text,options],checkDispatch);
          if(session instanceof ExternalAgentSession)return session.send(prompt,text,{...options,queued_draft:true,dispatch_guard:checkDispatch});
          throw Error("当前会话没有图形消息入口。");
        }
        return session.send(prompt,text,options);
      }
      if (method === "interrupt") {
        if (session instanceof ProcessSession && session.snapshot(false).client === "gemini" && input.terminal_activity_id !== undefined) {
          if (typeof input.terminal_activity_id !== "string" || !Number.isSafeInteger(input.generation))
            throw new Error("请重新读取当前终端活动。");
          return session.interrupt({generation: input.generation, activityId: input.terminal_activity_id});
        }
        return session.interrupt();
      }
      if (method === "respond") { await session.respond(input.id, input.result, input.generation); return session.snapshot(); }
      if (method === "stop") { await session.stop(); return session.snapshot(); }
      throw new Error("未知 Agent 会话操作。");
    });
    shellHandler("desktop:settings-agent", (method: string, input: any = {}) => workAgentRequest(method, input, {
      directory: "", settings, check: () => {}, refresh: refreshSettings,
      inspect: params => settingsServer.request("local_settings/host", { method: "inspect_suite", input: params }),
      prepare: params => agentSettings("hetu.local_settings.prepare", params),
      choose: async () => { const result = await dialog.showOpenDialog(settingsWindow.window ?? window, { properties: ["openDirectory"], title: "选择已安装的创作套件" }); return result.canceled ? undefined : result.filePaths[0]; },
      reveal: directory => shell.showItemInFolder(directory),
    }));
    shellHandler("desktop:settings", async (method: string, input: any = {}) => {
      if(isExecutionSettings(method))return runtimeSettings().request(method,input);
      if (method === "notification_sound_pick" || method === "notification_sound_preview") {
        const { preferences } = await settings.preferences();
        if (preferences.notifications_enabled === false) throw Error("请先开启系统通知。");
        if (method === "notification_sound_preview") return notificationAudio(preferences.notification_sound ?? defaultNotificationSound);
        const result = await dialog.showOpenDialog(settingsWindow.window ?? window, {
          title: "选择通知声音", properties: ["openFile"],
          filters: [{ name: "音频", extensions: notificationAudioExtensions }],
        });
        if (result.canceled || !result.filePaths[0]) return null;
        return importNotificationSound(result.filePaths[0], path.join(app.getPath("userData"), "notification-sounds"));
      }
      if (method === "notification_test") {
        const { preferences } = await settings.preferences();
        if (preferences.notifications_enabled === false) throw Error("请先开启系统通知。");
        const result = await showSystemNotification(async () => {
          const current = (await settings.preferences()).preferences;
          if (current.notifications_enabled !== false)
            return { body: "这是一条测试通知。", sound: current.notification_sound ?? defaultNotificationSound };
        });
        if (result === "cancelled") throw Error("请先开启系统通知。");
        if (result === "unsupported") throw Error("当前系统不支持桌面通知。");
        if (result === "unavailable") throw Error("系统通知服务不可用，请检查系统通知设置。");
        return { requested: true };
      }
      if (method.startsWith("storage_")) return storageRequest(method, input, (action, params) => storageAction(params => settingsServer.request("local_settings/request", params), action, params), async (message, detail) => (await dialog.showMessageBox(settingsWindow.window ?? window, { type: "warning", buttons: ["取消", "确认清理"], defaultId: 0, cancelId: 0, message, detail })).response === 1);
      if (method === "preferences") {
        const snapshot = await settings.preferences();
        if (snapshot.revision !== localState.revision) await refreshSettings();
        return snapshot;
      }
      if (method === "get") return { ...(await refreshSettings()), journal: await settings.journal() };
      if (method === "list") return settings.list(input.cursor);
      if (method === "operation") return settings.operation(input.operation_id);
      if (method === "prepare") return settings.prepare(input.operation_id, input.sha256, input.revision, input.approve);
      if (method === "manual") return settings.manual(input.expected_revision, input.patch);
      if (method === "update") {
        const preview = await settings.manual(input.expected_revision, input.patch);
        const result = await settings.commit(preview.token);
        await settings.acknowledge();
        await refreshSettings(result);
        return result;
      }
      if (method === "recover") { const result = await settings.recover(); await refreshSettings(); return result; }
      if (method === "acknowledge") return settings.acknowledge();
      if (method === "select_suite") {
        return unwrap(await scopedCli(coreCliBinary(), agentClient(), process.env.HETU_COLLABORATION_DIR,
          "hetu.local_settings.prepare", { kind: "agent_suite", suite_id: input.suite_id,
            agent_client: input.agent_client, install: input.install === true,
            summary: "选择创作方法套件" + (input.install === true ? "并安装到所选客户端" : ""), operation_key: randomUUID() }));
      }
      if (method === "commit") {
        const preview = settings.prepared(input.token);
        const answer = await dialog.showMessageBox(settingsWindow.window ?? window, {
          type: "question", buttons: ["取消", "确认"], defaultId: 0, cancelId: 0,
          message: preview.title + "？", detail: "只提交刚才审阅的固定变化。批准方案后，由外部 Agent 执行；不会在此安装或执行生成。",
        });
        if (answer.response !== 1) throw new Error("已取消本机设置决定。");
        const result = await settings.commit(input.token);
        await refreshSettings();
        return result;
      }
      if (method === "handoff" || method === "continue") {
        const ticket=epoch;
        clipboard.writeText(await settingsHandoff(method,input,{work,settings,environment:handoffEnvironment(),check:()=>{if(epoch!==ticket)throw new Error("作品已切换，请重新交接。");}}));
        return {copied:true};
      }
      throw new Error("未知本机设置用例。");
    });
    shellHandler("desktop:install-suite", async (input: any = {}) => {
      const selected = input.work_ref;
      if (selected && (!work || !sameWork(selected, work))) throw new Error("作品已切换，请重新安装。");
      const state = await settings.get(), association = workAssociation(state, selected);
      if (!state.installable_clients.includes(association.client)) throw new Error("当前客户端请按接入说明安装。");
      const client = ({claudeCode:"claude-code"} as Record<string,string>)[association.client] ?? association.client;
      const target = {kind:"agent_suite" as const,agent_client:association.client,suite_id:association.suite,...(selected?{work_ref:selected}:{})};
      const key = createHash("sha256").update(JSON.stringify(target)).digest("hex");
      const installer = new AgentConnectionInstall((action,input) => agentSettings(action,input,client), async plan => {
        const preview = await settings.prepare(plan.operation_id,plan.sha256,plan.revision,true);
        const answer = await dialog.showMessageBox(settingsWindow.window ?? window,{type:"question",buttons:["取消","安装 Skills"],defaultId:0,cancelId:0,
          message:"安装当前 Skills 套件？",detail:association.client + "\n" + plan.fixed.suite.name + " " + plan.fixed.suite.version + "\n只安装当前所选套件，不改变作品内容。"});
        if(answer.response!==1)throw new Error("已取消 Skills 安装。");
        if(selected && (!work || !sameWork(selected,work)))throw new Error("作品已切换，请重新安装。");
        await settings.commit(preview.token);await settings.acknowledge();
      },recovery,path.join(app.getPath("userData"),"suite-install-"+key+".json"));
      const result=await installer.run(target);await refreshSettings();return result;
    });
    shellHandler("desktop:install-connection", async (client: string) => {
      if (client !== "codex") throw new Error("当前只提供 Codex 受管连接安装。");
      const result = await agentConnectionInstall.run(); await refreshSettings(); return result;
    });
    shellHandler(
      "desktop:connection",
      async (method: string, client: string) => {
        const context = collaborationContext(client);
        if (method === "select") {
          await agentSession?.stop(); agentSession = undefined;
          await selectClient(client);
          return overview();
        }
        if (method === "status") return context.status();
        if (method === "authorize") return ensureConnection(client);
        if (method === "revoke") {
          const status = await context.status();
          if (!status.authorized) return status;
          const decision = await dialog.showMessageBox(window, {
            type: "warning",
            buttons: ["取消", "撤销协作授权"],
            defaultId: 0,
            cancelId: 0,
            message: "撤销 " + client + " 对当前作品的协作授权？",
            detail:
              "旧管理连接及其派生任务将失效，已保存成果和作者意见保留。重新授权不会复活旧任务。",
          });
          if (decision.response !== 1) return status;
          await agentSessions?.stopWork(work); agentSession = undefined;
          context.check();
          await context.call("hetu.collaboration.revoke_management", {
            ...context.base,
            grant_id: status.management_ref.grant_id,
            operation_key: randomUUID(),
          });
          return context.status();
        }
        throw new Error("未知协作连接能力。");
      },
    );
    shellHandler("desktop:select", async (ref: WorkRef) => {
      if (dirty) throw new Error("请先保存或明确放弃当前修改。");
      agentSession = undefined;
      unwrap(await core("hetu.works.get", { work_ref: ref }));
      epoch++;
      await media?.dispose();
      media = undefined;
      await closeSurface();
      work = ref;
      const selectedEpoch = epoch,
        selectedServer = server!;
      workSession = createWorkSession(ref, selectedServer, {
        profile: app.getPath("userData"), recovery,
        workspacePath: library.resolve(ref),
        resolveWorkspace: reference => library.resolve(reference),
        active: () => epoch === selectedEpoch && server === selectedServer && !!work && sameWork(work, ref),
        scopedReview, agentClient, collaborationContext, coreCliBinary,
        executionPolicy: () => settings.preferences(),
        professionalPlugins:async()=>{await reloadPlugins();return {plugins:pluginSummaries(host,prefs),plugin_state_error:pluginStateError||undefined};},
        confirm: async (message, detail, accept = "确认") => (await dialog.showMessageBox(window, {
          type: "question", buttons: ["取消", accept], defaultId: 0, cancelId: 0, message, detail,
        })).response === 1,
        chooseFile: async options => { const value = await dialog.showOpenDialog(window, options); return value.canceled ? undefined : value.filePaths[0]; },
        saveFile: async options => { const value = await dialog.showSaveDialog(window, options); return value.canceled ? undefined : value.filePath; },
        copy: text => clipboard.writeText(text),
      });
      ({ taskReview, authoring, management, versions, resources, media, videoReview, outlineReview, covers, novelDetails, canon } = workSession);
      return overview();
    });
    for (const method of ["tasks", "read", "execution", "professional", "canon", "novel", "covers", "outlines", "video", "media", "resources", "versions", "author", "management", "workChanges", "buffer"]) {
      shellHandler("desktop:" + method, (...args: any[]) => {
        if (!workSession) throw new Error("请选择当前作品。");
        return workSession.call(method, args);
      });
    }
    shellHandler("desktop:dirty", (value: boolean) => {
      dirty = value === true;
    });
    shellHandler(
      "desktop:handoff",
      async (pageId: string, object: Record<string, unknown> = {}, delivery?: string) => {
        if (delivery !== undefined && delivery !== "draft") throw new Error("不支持的协作交接方式。");
        const managed = delivery === "draft";
        if (pageId.startsWith("fallback:")) {
          const owner = pageId.slice(9), context = await pluginContext(owner);
          const fixed = await pluginResultHandoff(context, owner, object);
          context.check();
          if (managed) {
            await ensureConnection(await managedClient()); context.check();
            return {work_ref:context.work,prompt:"请通过河图公开机器入口发现当前插件能力，读取固定成果后按我的目标准备和执行；保留CAS与原操作，未知先回读。采纳、定稿及费用决定独立处理。\n"+JSON.stringify({...fixed,page:"plugin.results",plugin_id:owner,package_sha256:context.packageSha,first_action:"hetu.plugins.capabilities",machine_entrypoint:"hetu CLI/MCP"},null,2)};
          }
          clipboard.writeText(pluginResultText(fixed,pluginMachineConnection(owner,context.work),agentClient()));
          return { copied: true };
        }
        if (!work || !authoring) throw new Error("请选择当前作品。");
        const selectedEpoch=epoch, selectedWork=work, currentAuthoring=authoring, currentSession=workSession;
        // 交接是作者明确发起的协作入口；沿现有连接或自动建立当前作品连接，
        // 让 CLI、MCP 与桌面拿到同一精确 management_ref。
        const client=managed?await managedClient():agentClient();
        const access = await ensureConnection(client);
        const prompt = await workHandoff(pageId,object,{work:selectedWork,managedSession:managed,authoring:currentAuthoring,environment:{...handoffEnvironment(),client},
          workspacePath:library.resolve(selectedWork),executionPolicy:()=>settings.get(),summary:async()=>unwrap(await core("hetu.works.get",{work_ref:selectedWork})).summary,
          check:()=>{if(selectedEpoch!==epoch)throw new Error("作品已变化，请重新交接。");},
          managementRef: access.management_ref,
          methodComparisonHandoff: currentSession?.methodComparisonHandoff,
          pluginConnection:binding?pluginMachineConnection(binding.owner,binding.work):undefined,
        });
        if (managed) return {prompt,work_ref:selectedWork};
        clipboard.writeText(prompt);
        return { copied: true };
      },
    );
    shellHandler("desktop:writing-prompt", async (input: WritingPromptRequest) => {
      if (!work || !authoring) throw new Error("请选择当前作品。");
      const selectedEpoch = epoch, selectedWork = work, currentAuthoring = authoring;
      validateWritingPrompt(input, selectedWork);
      const client=await managedClient(),access=await ensureConnection(client);
      return writingPrompt(input, {work: selectedWork, managedSession:true, authoring: currentAuthoring, environment: {...handoffEnvironment(),client},
        workspacePath: library.resolve(selectedWork), executionPolicy: () => settings.get(),
        summary: async () => unwrap(await core("hetu.works.get", {work_ref: selectedWork})).summary,
        check: () => {if (selectedEpoch !== epoch) throw new Error("作品已变化，请重新生成提示词。");},
        managementRef: access.management_ref,
      });
    });
    shellHandler("desktop:copy", copyText);
    shellHandler("desktop:copy-attachment-text", copyAttachmentText);
    if(process.platform==="darwin")shellHandler("desktop:convert-attachment-image",convertAttachmentImage);
    if(process.platform==="darwin")shellHandler("desktop:attachment-pdf-page",attachmentPdfPage);
    shellHandler("desktop:save-attachment-copy", (attachment: unknown, bytes: unknown) => saveAttachmentCopy(attachment, bytes, async name => {
      const choice = await dialog.showSaveDialog(window, {title: "保存附件副本", defaultPath: name});
      return choice.canceled ? undefined : choice.filePath;
    }));
    shellHandler("desktop:copy-attachment-png", (bytes: unknown) => {
      if (!(bytes instanceof Uint8Array) || bytes.length < 33 || bytes.length > attachmentPngCopyLimits.bytes)
        throw Error("图片超过复制预算或格式不正确。");
      const png = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (png.readBigUInt64BE() !== 0x89504e470d0a1a0an ||
          png.readUInt32BE(8) !== 13 || png.toString("ascii", 12, 16) !== "IHDR")
        throw Error("图片格式不正确。");
      const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
      if (!width || !height || width * height > attachmentPngCopyLimits.pixels)
        throw Error("图片超过复制预算。");
      const image = nativeImage.createFromBuffer(png);
      if (image.isEmpty()) throw Error("无法解码图片。");
      clipboard.writeImage(image);
    });
    shellHandler("desktop:paste", pasteText);
    shellHandler("desktop:install", async () => {
      const selected = await dialog.showOpenDialog(window, {
        properties: ["openDirectory"],
        title: "安装预构建插件包",
      });
      if (selected.canceled) return overview();
      const pkg = await PluginPackage.inspect(selected.filePaths[0]);
      const confirm = await dialog.showMessageBox(window, {
        type: "question",
        buttons: ["取消", "安装"],
        defaultId: 0,
        cancelId: 0,
        message:
          (host.has(pkg.manifest.id) ? "替换" : "安装") +
          pkg.manifest.display["zh-CN"] +
          " " +
          pkg.manifest.version +
          "？",
        detail:
          pkg.manifest.description["zh-CN"] +
          "\n许可：" +
          pkg.manifest.license +
          "\n" +
          (pkg.manifest.runtime
            ? "包含Node后端代码，仅安装可信来源。"
            : "使用隔离Web界面。") +
          "\n启用后可使用宿主核心能力；现有成果和历史继续保留。",
      });
      if (confirm.response !== 1) return overview();
      return applyPlugin({ action: "install", package_directory: selected.filePaths[0], package_sha256: pkg.sha256,
        authorization_note: "作者在桌面确认安装确切插件包：" + pkg.manifest.id + " " + pkg.manifest.version });
    });
    shellHandler("desktop:toggle", async (id: string, enabled: boolean) => {
      return applyPlugin({ action: enabled ? "enable" : "disable", plugin_id: id, package_sha256: host.package(id).sha256,
        authorization_note: "作者在桌面选择" + (enabled ? "启用" : "停用") + id });
    });
    shellHandler("desktop:uninstall", async (id: string) => {
      const pkg = installedPackageIdentity(prefs, id);
      const expectedSha = installationSha;
      const decision = await dialog.showMessageBox(window, {
        type: "question",
        buttons: ["取消", "卸载插件"],
        defaultId: 0,
        cancelId: 0,
        message: "卸载" + pkg.manifest.display["zh-CN"] + "？",
        detail:
          "作品成果、历史修订和通用导出将继续保留。插件运行将停止，依赖插件会停用。",
      });
      if (decision.response !== 1) return overview();
      return applyPlugin({ action: "uninstall", plugin_id: id, package_sha256: pkg.sha256,
        authorization_note: "作者在桌面确认卸载" + id + "；保留作品成果和历史。" }, expectedSha);
    });
    shellHandler("desktop:surface-bounds", (rect: typeof bounds) => {
      if (
        ![rect.x, rect.y, rect.width, rect.height].every(
          (n) => Number.isFinite(n) && n >= 0 && n < 20000,
        )
      )
        throw new Error("工作面尺寸无效。");
      bounds = Object.fromEntries(
        Object.entries(rect).map(([key, value]) => [key, Math.round(value)]),
      ) as typeof bounds;
      layout();
    });
    shellHandler("desktop:close-surface", async () => {
      if (dirty) {
        const result = await dialog.showMessageBox(window, {
          type: "warning",
          buttons: ["继续编辑", "保留恢复稿并离开"],
          defaultId: 0,
          cancelId: 0,
          message: "修改尚未保存到作品。",
        });
        if (result.response !== 1) throw new Error("已保留当前编辑。");
        dirty = false;
      }
      await closeSurface();
    });
    shellHandler("desktop:view", async (owner: string, viewId: string) => {
      if (!work || !host.active(owner))
        throw new Error("请选择作品并启用插件。");
      const pkg = host.package(owner),
        view = pkg.manifest.contributions.views.find((v) => v.id === viewId);
      if (!view) throw new Error("视图未注册。");
      if (!supportsWork(pkg.manifest, work))
        throw new Error("此插件不适用于当前作品。");
      await closeSurface();
      const token = randomUUID(),
        partition = "plugin-" + token,
        s = session.fromPartition(partition, { cache: false });
      denyPermissions(s);
      s.webRequest.onBeforeRequest((details, callback) =>
        callback({
          cancel: !details.url.startsWith("hetu-plugin://" + token + "/") && !pluginMediaUrls.has(details.url),
        }),
      );
      s.protocol.handle("hetu-plugin", (request) => {
        try {
          const url = new URL(request.url);
          if (url.host !== token) return new Response(null, { status: 403 });
          const relative = resourcePath(
            decodeURIComponent(url.pathname.slice(1)),
          );
          return new Response(new Uint8Array(pkg.file(relative)), {
            headers: {
              "Content-Type": mime(relative),
              "Content-Security-Policy": policy(
                "default-src [none]; script-src [self]; style-src [self] [unsafe-inline]; img-src [self] data: hetu-media:; media-src hetu-media: blob:; font-src [self] data:; connect-src [none]; frame-src [none]; object-src [none]; base-uri [none]; form-action [none]",
              ),
            },
          });
        } catch {
          return new Response(null, { status: 404 });
        }
      });
      s.protocol.handle("hetu-media", request => pluginMedia?.handle(request) ?? new Response(null,{status:410}));
      surface = new WebContentsView({
        webPreferences: {
          partition,
          zoomFactor: window.webContents.getZoomFactor(),
          preload: path.join(dist, "plugin-preload.cjs"),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          webSecurity: true,
        },
      });
      harden(surface);
      window.contentView.addChildView(surface);
      layout();
      binding = {
        sender: surface.webContents.id,
        token,
        owner,
        view: viewId,
        work,
        epoch,
        package_sha256: pkg.sha256,
      };
      await surface.webContents.loadURL(
        "hetu-plugin://" + token + "/" + view.entry,
      );
      return { opened: true };
    });
    ipcMain.handle("plugin:buffer", async (event, ...args: unknown[]) => {
      const current = pluginCaller(event);
      return pluginBuffer(app.getPath("userData"), current, "desktop", args, () => {
        if (pluginCaller(event) !== current || host.package(current.owner).sha256 !== current.package_sha256)
          throw new Error("插件上下文已变化。");
      }, recovery);
    });
    ipcMain.handle("plugin:context", (event) => {
      const b = pluginCaller(event);
      return {
        plugin_id: b.owner,
        work_ref: b.work,
        package_sha256: b.package_sha256,
        view_id: b.view,
        navigation: host.package(b.owner).manifest.contributions.views.find(view => view.id === b.view)?.navigation ?? "host",
      };
    });
    ipcMain.handle("plugin:request", (event, action, input) =>
      pluginRequest(pluginCaller(event), action, input),
    );
    const invokePlugin = async (event:IpcMainInvokeEvent, action:string, input:Record<string,unknown>) => {
      const current = pluginCaller(event),
        pkg = host.package(current.owner);
      if (!server) throw new Error("作品连接已关闭。");
      if (pluginCaller(event) !== current || pkg.sha256 !== current.package_sha256)
        throw new Error("插件包或作品上下文已变化。");
      if (!backend) {
        const directory = await installations.snapshot(pkg);
        backend = new BackendSupervisor({
          node: pluginNodeBinary(),
          bootstrap: path.join(dist, "plugin-worker.mjs"),
          snapshot: directory,
          pkg,
          work_ref: current.work,
          request: (action, input) => pluginRequest(current, action, input),
          core_actions: unwrap(await pluginRequest(current, "hetu.capabilities.get", {})).actions,
        });
        await backend.initialize();
      }
      return backend.invoke(action, input);
    };
    ipcMain.handle("plugin:invoke", (event, action, input) => workbenchRequest(() => invokePlugin(event, action, input)));
    ipcMain.handle("plugin:host", (event, action, input) => workbenchRequest(async () => {
      const current = pluginCaller(event);
      const check = () => { if(pluginCaller(event)!==current) throw new Error("插件上下文已变化。"); };
      return pluginService(action,input,{
        work:current.work,check,request:(action,input)=>pluginRequest(current,action,input),
        preferences:()=>(pluginPreferences(localState, nativeTheme.shouldUseDarkColors ? "dark" : "light")),
        closeView:()=>{check();requestPluginReturn();},
        mediaOpen:async(input)=>{
          check();if(!server)throw new Error("作品连接已关闭。");
          if(!pluginMedia){const selected=current,selectedServer=server;pluginMedia=new MediaAccess(current.work,server,()=>binding===selected&&server===selectedServer&&host.active(selected.owner));}
          const result=await pluginMedia.open(input);check();pluginMediaUrls.add(result.url);return result;
        },
        mediaRelease:async(url)=>{check();pluginMediaUrls.delete(url);await pluginMedia?.release(url);return {released:true};},
        openWork:async(target)=>{check();window.webContents.send("desktop:open-work",{work_ref:current.work,epoch:current.epoch,target});},
        handoff:async(input)=>{
          const connection=await ensureConnection(agentClient());check();
          clipboard.writeText(pluginWorkText(input,current.work,current.owner,connection.management_ref,pluginMachineConnection(current.owner,current.work),agentClient()));
        },
        openDocument:async(document_id)=>{check();window.webContents.send("desktop:open-document",{work_ref:current.work,document_id});},
        exportFile:async(input)=>{
          const declared=host.package(current.owner).manifest.contributions.actions.find(a=>a.id===input.action);
          if(declared?.effect!=="read")throw new Error("只能导出声明的只读动作。");
          return exportPluginFile(input as any,{check,invoke:(action,input)=>invokePlugin(event,action,input),choose:async(name)=>{
            const chosen=await dialog.showSaveDialog(window,{title:"导出插件成果",defaultPath:name});return chosen.canceled?undefined:chosen.filePath;
          }});
        },
        saveArtifact:async(input)=>savePluginArtifact(input as any,{check,choose:async(name)=>{
          const chosen=await dialog.showSaveDialog(window,{title:"导出插件成果",defaultPath:name});return chosen.canceled?undefined:chosen.filePath;
        }}),
      });
    }));
    shellHandler("desktop:migrations", async (method: string, input: any) => {
      if (method === "preview") return pluginMigrations.preview(input.owner, input.migration_id, input.plan_sha256);
      if (method === "approve") return pluginMigrations.approve(input.token);
      if (method === "continue") {
        const selectedEpoch = epoch;
        const fixed = await pluginMigrations.handoff(input.owner, input.migration_id, input.plan_sha256);
        if (selectedEpoch !== epoch) throw new Error("作品已变化，请重新交接。");
        clipboard.writeText(migrationText(fixed,pluginMachineConnection(input.owner,fixed.work_ref),agentClient()));
        return { copied: true };
      }
      throw new Error("未知插件数据升级操作。");
    });
    shellHandler(
      "desktop:fallback",
      async (owner: string, action: string, input: Record<string, unknown>) => {
        if (!server || !work) throw new Error("请选择作品。");
        return server.request("extensions/host", {
          method: "read",
          params: {
            plugin_id: owner,
            work_ref: work,
            request: {
              action,
              contract_revision: "1",
              input: { ...input, work_ref: work },
            },
          },
        });
      },
    );
    await window.loadURL(appUrl);
    let lastBotStates:string|undefined;
    window.webContents.on("did-finish-load",()=>{lastBotStates=undefined;});
    stopBotAttention = watchBotAttention(
      () => settingsServer.request("local_settings/host", { method: "bot_attention", input: {} }),
      deliverAgentAttention,
      Date.now,
      rows=>{
        if(!window||window.isDestroyed()||requestsClosed)return;
        const activity=localState?.preferences?.agent_session?.bots_enabled===false?[]:
          rows.filter(row=>row.work_ref?work&&sameWork(row.work_ref,work):!work);
        const signature=JSON.stringify(activity);
        if(signature===lastBotStates)return;
        window.webContents.send("desktop:agent-session",{type:"bots/session-states",activity});
        lastBotStates=signature;
      },
    );
    botAccessTimer=setInterval(()=>void pollBotAccess(),5*60_000);
    botAccessTimer.unref();
    void pollBotAccess();
    const connectorOptions = {
      profile: app.getPath("userData"),
      bot: (bot_id: string) => settingsServer.request("local_settings/host", {method:"bots",input:{method:"get",bot_id}}),
      sessions: ensureAgentSessions,
      allowed: (reference: WorkRef | null) => !requestsClosed && localState?.preferences?.agent_session?.bots_enabled !== false &&
        (!reference || registeredActivityWork(reference)),
    };
    slackBotService = new SlackBotService({
      ...connectorOptions,
      request: async input => (await accessServer()).request("local_settings/host", {method:"bot_slack_delivery",input}),
    });
    linearBotService = new LinearBotService({
      ...connectorOptions,
      request: async input => (await accessServer()).request("local_settings/host", {method:"bot_linear_delivery",input}),
    });
    githubBotService = new GitHubBotService({
      ...connectorOptions,
      request: async input => (await accessServer()).request("local_settings/host", {method:"bot_github_delivery",input}),
    });
    slackBotService.start();
    linearBotService.start();
    githubBotService.start();
    runtimeSettings().startUpkeep();
    powerMonitor.on("suspend",()=>{
      slackBotService?.suspend();
      linearBotService?.suspend();
      githubBotService?.suspend();
      void executionSettings?.suspendUpkeep().catch(()=>{});
    });
    powerMonitor.on("resume",()=>{
      slackBotService?.resume();
      linearBotService?.resume();
      githubBotService?.resume();
      executionSettings?.resumeUpkeep();
    });
  })
  .catch((error) => {
    console.error(error instanceof Error ? error.message : "桌面启动失败。");
    app.quit();
  });
// 窗口先完成恢复稿落盘；首次will-quit等待后台回收，第二次只结束应用。
let resourcesClosed = false, resourcesClosing = false;
app.on("before-quit", () => { quitRequested = true; });
app.on("will-quit", event => {
  if (resourcesClosed) return;
  event.preventDefault();
  if (resourcesClosing) return;
  resourcesClosing = true;
  requestsClosed = true;
  stopBotAttention?.();
  if(botAccessTimer)clearInterval(botAccessTimer);
  void (async () => {
    await Promise.allSettled([...pendingRequests]);
    await Promise.all([slackBotService?.close(), linearBotService?.close(), githubBotService?.close()]);
    await executionSettings?.close();
    await agentSessions?.detachAll();
    await stopAttachmentSweeps?.();
    await Promise.all([backend?.dispose(), pluginMedia?.dispose(), media?.dispose()]);
    await Promise.all([server?.close(), settingsServer?.close(), botAccessServer?.then(server=>server.close()).catch(()=>{})]);
    resourcesClosed = true;
    setImmediate(() => app.quit());
  })().catch(error => {
    resourcesClosing = false;
    dialog.showErrorBox("退出清理待核对", error instanceof Error ? error.message : "请保留原操作后重试退出。");
  });
});
// 普通关闭最后一个窗口时也在本轮事件结束后退出。
app.on("window-all-closed", () => { setImmediate(() => app.quit()); });

}
