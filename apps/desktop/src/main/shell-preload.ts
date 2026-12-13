import { contextBridge, ipcRenderer } from "electron";
const closeHandlers = new Set<() => Promise<void>>();
let botStates:unknown;
ipcRenderer.on("desktop:agent-session",(_event,value)=>{
  if(value?.type==="bots/session-states")botStates=value;
});
ipcRenderer.on("desktop:flush", (_event, token: string) => {
  const body = document.body, inert = body?.inert;
  if (body) body.inert = true;
  void (async()=>{for(const handler of [...closeHandlers])await handler();})()
    .finally(() => { if (body) body.inert = inert ?? false; })
    .then(() => ipcRenderer.send("desktop:flush-result", {token}))
    .catch(error => ipcRenderer.send("desktop:flush-result", {token, error: error instanceof Error ? error.message : "会话草稿尚未保存。"}));
});
const invoke =
  (name: string) =>
  (...args: unknown[]) =>
    ipcRenderer.invoke(name, ...args).catch((error: Error) => {
      const message = error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
      throw new Error(message);
    });
contextBridge.exposeInMainWorld(
  "hetuDesktop",
  Object.freeze({
    windowControls: Object.freeze({zoom: true, interfaceScale: true, titlebarInset: process.platform === "darwin"}),
    onWindowChrome: (listener: (value: {inset: boolean; scale: number;fullscreen:boolean;blurred?:boolean}) => void) => {
      const handler = (_event: unknown, value: {inset: boolean; scale: number;fullscreen:boolean;blurred?:boolean}) => listener(value);
      ipcRenderer.on("desktop:window-chrome", handler);
      return () => ipcRenderer.removeListener("desktop:window-chrome", handler);
    },
    open: invoke("desktop:open"),
    state: invoke("desktop:state"),
    select: invoke("desktop:select"),
    read: invoke("desktop:read"),
    versions: invoke("desktop:versions"),
    migrations: invoke("desktop:migrations"),
    dirty: invoke("desktop:dirty"),
    buffer: invoke("desktop:buffer"),
    execution: invoke("desktop:execution"),
    professional: invoke("desktop:professional"),
    tasks: invoke("desktop:tasks"),
    author: invoke("desktop:author"),
    management: invoke("desktop:management"),
    workChanges: invoke("desktop:workChanges"),
    settings: invoke("desktop:settings"),
    readingState: invoke("desktop:reading-state"),
    fonts: invoke("desktop:fonts"),
    interfaceScale: invoke("desktop:interface-scale"),
    onZoomCommand: (listener: (direction: -1 | 0 | 1) => void) => {
      const handler = (_event: unknown, direction: -1 | 0 | 1) => listener(direction);
      ipcRenderer.on("desktop:zoom-command", handler);
      return () => ipcRenderer.removeListener("desktop:zoom-command", handler);
    },
    onInterfaceScale: (listener: (value: number) => void) => {
      const handler = (_event: unknown, value: number) => listener(value);
      ipcRenderer.on("desktop:interface-scale", handler);
      return () => ipcRenderer.removeListener("desktop:interface-scale", handler);
    },
    settingsWindow: invoke("desktop:settings-window"),
    shortcutState:invoke("desktop:shortcuts"),
    settingsAgent: invoke("desktop:settings-agent"),
    workAgent: invoke("desktop:work-agent"),
    promptDelivery: Object.freeze({ drafts:true, directSend:false, send: async (text: string, mode: string, workRef: unknown) => { if (mode !== "draft") throw new Error("请先在当前会话核对并发送请求。"); await invoke("desktop:agent-session")("insert", {text,...(workRef?{work_ref:workRef}:{scope:"library"})}); return {isError:false}; } }),
    agentSessionHost: true,
    onBeforeClose: (listener: () => Promise<void>) => {
      closeHandlers.add(listener);
      return () => closeHandlers.delete(listener);
    },
    agentSession: invoke("desktop:agent-session"),
    onAgentSession: (listener: (value: unknown) => void, replayBotStates=false) => {
      const handler = (_event: unknown, value: unknown) => listener(value);
      ipcRenderer.on("desktop:agent-session", handler);
      if(replayBotStates&&botStates)listener(botStates);
      return () => ipcRenderer.removeListener("desktop:agent-session", handler);
    },
    models: invoke("desktop:models"),
    covers: invoke("desktop:covers"),
    novel: invoke("desktop:novel"),
    canon: invoke("desktop:canon"),
    zoom: invoke("desktop:zoom"),
    maximize: invoke("desktop:maximize"),
    fullscreen: invoke("desktop:fullscreen"),
    windowLayout: invoke("desktop:window-layout"),
    onPreferences: (listener: (value: unknown) => void) => {
      const handler = (_event: unknown, value: unknown) => listener(value);
      ipcRenderer.on("desktop:preferences", handler);
      return () => ipcRenderer.removeListener("desktop:preferences", handler);
    },
    onNotificationAudio: (listener: (value: unknown) => void) => {
      const handler = (_event: unknown, value: unknown) => listener(value);
      ipcRenderer.on("desktop:notification-audio", handler);
      return () => ipcRenderer.removeListener("desktop:notification-audio", handler);
    },
    onOpenDocument: (listener: (value: unknown) => void) => {
      const handler = (_event: unknown, value: unknown) => listener(value);
      ipcRenderer.on("desktop:open-document", handler);
      return () => ipcRenderer.removeListener("desktop:open-document", handler);
    },
    onPluginsChanged: (listener: (value: unknown) => void) => {
      const handler = (_event: unknown, value: unknown) => listener(value);
      ipcRenderer.on("desktop:plugins-changed", handler);
      return () => ipcRenderer.removeListener("desktop:plugins-changed", handler);
    },
    onClosePlugin: (listener: (value: unknown) => void) => {
      const handler = (_event: unknown, value: unknown) => listener(value);
      ipcRenderer.on("desktop:close-plugin", handler);
      return () => ipcRenderer.removeListener("desktop:close-plugin", handler);
    },
    onOpenWork: (listener: (value: unknown) => void) => {
      const handler = (_event: unknown, value: unknown) => listener(value);
      ipcRenderer.on("desktop:open-work", handler);
      return () => ipcRenderer.removeListener("desktop:open-work", handler);
    },
    resources: invoke("desktop:resources"),
    media: invoke("desktop:media"),
    video: invoke("desktop:video"),
    outlines: invoke("desktop:outlines"),
    library: invoke("desktop:library"),
    connection: invoke("desktop:connection"),
    installConnection: invoke("desktop:install-connection"),
    installSuite: invoke("desktop:install-suite"),
    copy: invoke("desktop:copy"),
    copyAttachmentText: invoke("desktop:copy-attachment-text"),
    copyAttachmentPng: invoke("desktop:copy-attachment-png"),
    saveAttachmentCopy: invoke("desktop:save-attachment-copy"),
    convertAttachmentImage: process.platform==="darwin"?invoke("desktop:convert-attachment-image"):undefined,
    attachmentPdfPage: process.platform==="darwin"?invoke("desktop:attachment-pdf-page"):undefined,
    paste: invoke("desktop:paste"),
    handoff: invoke("desktop:handoff"),
    writingPrompt: invoke("desktop:writing-prompt"),
    install: invoke("desktop:install"),
    toggle: invoke("desktop:toggle"),
    uninstall: invoke("desktop:uninstall"),
    bounds: invoke("desktop:surface-bounds"),
    closeSurface: invoke("desktop:close-surface"),
    view: invoke("desktop:view"),
    fallback: invoke("desktop:fallback"),
  }),
);
