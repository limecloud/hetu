import { createAppHost } from "./host/bridge.ts";
import { libraryAssets } from "./workbench/assets.ts";
import type { DesktopBridge, MediaPreviewRequest } from "../../desktop/src/renderer/bridge.ts";
import {sameWork,type WorkRef} from "@hetu/plugin-sdk";
import {assertMcpAppMethod} from "../../desktop/src/shared/mcp-app-methods.ts";
import {MEDIA_CHUNK} from "./mp4-preview.ts";

const host=createAppHost("Hetu Luoshu shared workbench");
const listeners=new Map<string,Set<(value:any)=>void>>();
let latestPreferences: Record<string, any> = {};
const projectPreferences = (value: any) => ({theme:document.documentElement.dataset.effectiveAppearance ?? value.theme ?? value.appearance,appearance:value.appearance,language:value.language ?? "zh-CN",settings_revision:value.settings_revision,document_theme:value.document_theme,reading_profiles:value.reading_profiles});
const emit=(name:string,value:any)=>{
 if(name === "onPreferences") latestPreferences=value;
 listeners.get(name)?.forEach(listener=>listener(value));
 if(name==="onPreferences")publishPluginPreferences();
};
let session="",started=false,closing=false;
const ready:Promise<void>=new Promise(resolve=>{
 host.ontoolresult=async result=>{
  const token=(result as any)._meta?.["hetu/workbenchSession"];
  if(typeof token!=="string"){if(!started){started=true;await host.close();document.getElementById("legacy-style")?.removeAttribute("media");document.getElementById("root")!.hidden=true;await import("./workbench.ts");}return;}
  if(started)return;
  const data=((result.structuredContent as any)?.data??{}),rows=data.works??[];
  (window as any).hetuWorkbenchInitial={work_ref:data.work_ref??(data.app?.route==="works"&&rows.length===1?rows[0].work_ref:undefined),
    task_id:data.task_ref?.task_id,submission_ref:data.submission_ref};
  session=token;document.getElementById("app")!.style.display="none";started=true;resolve();
 };
});
type MediaSourceRef = {url: string; size_bytes: number; media_type: string};
const media = new Map<string, {source: string; dispose: () => void}>();
let pluginFrame:HTMLIFrameElement|undefined,pluginChannel="";
function publishPluginPreferences() {
 pluginFrame?.contentWindow?.postMessage({hetuPlugin:pluginChannel,preferences:projectPreferences(latestPreferences)},"*");
}
const flushes=new Map<string,{resolve():void;reject(error:Error):void}>();
async function releasePlugin(){
 if(pluginFrame){const id=crypto.randomUUID();await new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>{flushes.delete(id);reject(new Error("插件恢复稿未完成，请保留当前工作面。"));},10000);flushes.set(id,{resolve:()=>{clearTimeout(timer);resolve();},reject:error=>{clearTimeout(timer);reject(error);}});pluginFrame!.contentWindow!.postMessage({hetuPlugin:pluginChannel,flush:id},"*");});pluginFrame.remove();pluginFrame=undefined;}
}
addEventListener("message",async event=>{
 if(!pluginFrame||event.source!==pluginFrame.contentWindow||event.data?.hetuPlugin!==pluginChannel)return;
 const frame = pluginFrame, channel = pluginChannel;
 const value=event.data;
 if(value.flushed){const pending=flushes.get(value.flushed);flushes.delete(value.flushed);value.error?pending?.reject(new Error(value.error)):pending?.resolve();return;}
 if(!Number.isSafeInteger(value.id)||!["context","buffer","request","invoke","host"].includes(value.method)||!Array.isArray(value.args))return;
 const send = (reply: {value: unknown} | {error: string}) => {
  if(pluginFrame === frame && pluginChannel === channel)
   frame.contentWindow?.postMessage({hetuPlugin:channel,id:value.id,...reply},"*");
 };
 try {
  const args = value.method === "buffer" && value.args.length === 1 && value.args[0] === undefined ? [] : value.args;
  let result = await call("pluginCall", [channel, value.method, args]);
  if(value.method === "host" && args[0] === "preferences") result = projectPreferences(result);
  if(value.method === "host" && args[0] === "media_open") result = {...result, blob: await mediaFile(result)};
  send({value:result});
 } catch(error) {
  send({error:(error as Error).message});
 }
});
async function releaseMedia(url: string) {
 const entry = media.get(url);
 if (!entry) return;
 media.delete(url);
 entry.dispose();
 await call("media", ["release", {url: entry.source}]);
}
async function mediaChunk(url: string, offset: number, length: number) {
 const value = await call("mediaChunk", [url, offset, length]);
 const decoded = atob(value.base64);
 if (decoded.length !== length) throw new Error("固定媒体分块长度不一致。");
 const bytes = new Uint8Array(length);
 for (let i = 0; i < length; i++) bytes[i] = decoded.charCodeAt(i);
 return bytes.buffer;
}
async function mediaFile(opened: MediaSourceRef, signal?: AbortSignal) {
 const parts: ArrayBuffer[] = [];
 let releasing: Promise<unknown> | undefined;
 const release = () => releasing ??= call("media", ["release", {url: opened.url}]).catch(() => {});
 signal?.addEventListener("abort", release, {once: true});
 try {
  signal?.throwIfAborted();
  for (let offset = 0; offset < opened.size_bytes; offset += MEDIA_CHUNK) {
   const length = Math.min(MEDIA_CHUNK, opened.size_bytes - offset);
   const bytes = await mediaChunk(opened.url, offset, length);
   signal?.throwIfAborted();
   parts.push(bytes);
  }
  return new Blob(parts, {type: opened.media_type});
 } catch (error) {
  await release();
  throw error;
 } finally {
  signal?.removeEventListener("abort", release);
 }
}
async function mediaBlob(opened: MediaSourceRef, signal?: AbortSignal) {
 const blob = await mediaFile(opened, signal), url = URL.createObjectURL(blob);
 media.set(url, {source: opened.url, dispose: () => URL.revokeObjectURL(url)});
 return {...opened, url};
}
async function mediaPreview(opened: MediaSourceRef, signal: AbortSignal) {
 if (opened.size_bytes > 8 * 1024 * 1024 && opened.media_type === "video/mp4" && typeof MediaSource === "function") {
  let releasing: Promise<unknown> | undefined;
  const release = () => releasing ??= call("media", ["release", {url: opened.url}]).catch(() => {});
  signal.addEventListener("abort", release, {once: true});
  try {
   signal.throwIfAborted();
   const {openMp4Preview} = await import("./mp4-preview.ts");
   const preview = await openMp4Preview(opened.size_bytes, (offset, length) => {
    signal.throwIfAborted();
    return mediaChunk(opened.url, offset, length);
   }, signal);
   if (preview) {
    media.set(preview.url, {source: opened.url, dispose: preview.dispose});
    return {...opened, url: preview.url, attachPlayer: preview.attachPlayer};
   }
  } catch (error) {
   await release();
   throw error;
  } finally {
   signal.removeEventListener("abort", release);
  }
 }
 return mediaBlob(opened, signal);
}
async function call(method:string,args:any[]=[]):Promise<any>{
 assertMcpAppMethod(method,args);
 await ready;
 // postMessage保留undefined，Codex会在转发前拒绝非JSON值；省略与显式null仍须分别恢复。
 const parameters=JSON.parse(JSON.stringify({session,method,args,undefined_args:Array.from(args).flatMap((value,index)=>value===undefined?[index]:[])}));
 const response=await host.callServerTool({name:"hetu_app_request",arguments:parameters});
 if(response.isError)throw new Error(response.content?.find(value=>value.type==="text")?.text??"操作未完成，请沿原操作回读。");
 const result=(response.structuredContent??{}) as any;
 for(const event of result.events??[])emit(event.name,event.value);
 if(typeof result.copied==="string"){
   if(host.features().drafts){const delivered=await host.sendText(result.copied,"active",false);if(delivered.isError)throw new Error("宿主未接受协作请求，请核对当前草稿后继续。");}
   else await call("copy",[result.copied]);
 }
 if(method==="settings"&&["update","commit","recover"].includes(args[0])){const state=result.value?.preferences?result.value:await call("settings",["get"]);emit("onPreferences",{...state.preferences,settings_revision:state.revision});}
 if(method==="settings"&&args[0]==="preferences"&&result.value?.revision!==latestPreferences.settings_revision)emit("onPreferences",{...result.value.preferences,settings_revision:result.value.revision});
 return result.value;
}
const bridge=new Proxy({} as DesktopBridge,{
 get(_target,method:string){
  if(method==="promptDelivery")return host.features().messages ? {drafts:host.features().drafts,directSend:host.features().directSend,send:async(text:string,mode:"send"|"draft",work?:WorkRef)=>{
    if(closing)throw Error("当前工作台连接已结束。");
    if(work){const state=await call("state");if(closing||!state.work||!sameWork(state.work,work))throw Error("作品已切换，请重新准备当前作品的请求。");}
    return host.sendText(text,"active",mode==="send");
  }} : undefined;
  if(method==="agentSessionHost")return false;
  if(["maximize","fullscreen","windowLayout"].includes(method))return undefined;
  if(method==="windowControls"){const modes=host.getHostContext()?.availableDisplayModes;return {interfaceScale:false,zoom:!!(modes?.includes("fullscreen")&&modes.includes("inline"))};}
  if(method==="bounds")return async()=>{};
  if(method==="zoom")return async()=>{const context=host.getHostContext(),mode=context?.displayMode==="fullscreen"?"inline":"fullscreen";if(context?.availableDisplayModes?.includes(mode))await host.requestDisplayMode({mode});};
  if(method.startsWith("on"))return (listener:(value:any)=>void)=>{assertMcpAppMethod(method);const group=listeners.get(method)??new Set();listeners.set(method,group);group.add(listener);return()=>group.delete(listener);};
  if(method==="settingsWindow")return async(action:string)=>{window.dispatchEvent(new CustomEvent("hetu:settings-window",{detail:action}));};
  if(method==="closeSurface")return async()=>{await releasePlugin();return call(method);};
  if(method==="view")return async(...args:any[])=>{
    await releasePlugin();
    const value=await call(method,args);
    await new Promise(requestAnimationFrame);
    const target=document.querySelector(".surface");
    if(!target)throw new Error("插件工作面未能装配。");
    const frame=document.createElement("iframe");
    frame.title="创作插件";
    frame.setAttribute("sandbox","allow-scripts");
    frame.style.cssText="width:100%;height:100%;border:0;display:block";
    frame.addEventListener("load",()=>{
      if(pluginFrame===frame)publishPluginPreferences();
    },{once:true});
    pluginFrame=frame;
    pluginChannel=value.channel;
    frame.srcdoc=value.html;
    target.append(frame);
  };
  if (method === "openMediaPreview") return async (input: MediaPreviewRequest, signal: AbortSignal) =>
   mediaPreview(await call("media", ["source" in input ? "proposal" : "open", input]), signal);
  if(method==="media")return async(action:string,input:any)=>action==="release"?releaseMedia(input.url):mediaBlob(await call("media",[action,input]));
  if(method==="tasks")return async(...args:any[])=>{
    const result=await call(method,args);
    return args[0]==="clip"?mediaBlob(result):result;
  };
  return (...args:any[])=>call(method,args);
 }
});
window.hetuDesktop=bridge;
(window as any).hetuWorkbenchAssets=libraryAssets;
// 同一工作台构建内复用静态审阅资源；失败后由作者显式重开，不缓存失败或任务数据。
let taskViewResource: Promise<string> | undefined;
(window as any).hetuTaskViewResource=()=>taskViewResource??=host.readServerResource({uri:"ui://hetu/task-view/1"}).then(result=>{
 const html=result.contents.find(item=>"text"in item)?.text;
 if(typeof html!=="string"||!html.trim())throw new Error("审阅资源为空，请重新打开面板。");
 return html;
}).catch(error=>{taskViewResource=undefined;throw error;});
window.addEventListener("hetu:effective-appearance",publishPluginPreferences);
host.onhostcontextchanged=context=>{window.hetuWorkbenchHostTheme=context.theme;window.dispatchEvent(new Event("hetu:host-appearance"));};
async function closeSettings(){
 if(!document.querySelector("dialog.embedded-settings"))return;
 await new Promise<void>((resolve,reject)=>{
  const finished=(event:Event)=>{if((event as CustomEvent).detail!=="close")return;clearTimeout(timer);window.removeEventListener("hetu:settings-window",finished);resolve();};
  const timer=setTimeout(()=>{window.removeEventListener("hetu:settings-window",finished);reject(new Error("设置保存尚未完成，请保留当前面板并沿原操作恢复。"));},10000);
  window.addEventListener("hetu:settings-window",finished);
  window.dispatchEvent(new Event("hetu:settings-close-request"));
 });
}
host.onteardown=async()=>{closing=true;try{await closeSettings();await releasePlugin();if(session)await call("close");for(const entry of media.values())entry.dispose();media.clear();return {};}catch(error){closing=false;throw error;}};
await host.connect();
await ready;
window.hetuWorkbenchHostTheme=host.getHostContext()?.theme;
await import("./mcp-workbench.tsx");
