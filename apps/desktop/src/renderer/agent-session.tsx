import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { WorkRef } from "@hetu/plugin-sdk";
import type { SurfaceContext } from "./contributions.tsx";
import type { SessionSnapshot } from "../agent-session-contract.ts";
import { desktop } from "./bridge.ts";
import { CodexTerminal } from "./codex-terminal.tsx";
import {CodexResults} from "./codex-results.tsx";
import {AgentChat} from "./agent-chat.tsx";
import {useAgentSessionHistory} from "./agent-session-history.tsx";
import {AgentContextPicker,type AgentContextPickerKind} from "./agent-context-picker.tsx";
import {useWorkbench} from "./workbench.tsx";
import {AgentContent} from "./agent-content.tsx";
import type {BotHomeOpen} from "../shared/bot-home.ts";
import {flushBotNames} from "./bot-name-inline.tsx";
import type {AgentDocumentRequest} from "./agent-document.tsx";
import {Icon,IconButton,useContextMenu,type ContextMenuItem} from "@hetu/workbench-ui";
import {AgentLaunchDialog,engineTitle} from "./agent-launch-dialog.tsx";
import type {AgentSurface,SessionLaunch} from "../agent-session-contract.ts";
import "./codex-session.css";
import {ExternalRuntimePanel} from "./external-runtime-panel.tsx";
import {AgentBusiness,WorkChoice,type AgentWorkChoice,workChoiceKey} from "./agent-business.tsx";
import {ExecutionNavigation,ExecutionNavigationProvider, type ExecutionLayout, type ExecutionNavigationProps, type ExecutionSessionItem, type BotNavigationItem} from "./execution-navigation.tsx";
import {ExecutionTabs, useExecutionTabs,type ExecutionTabMenu} from "./execution-tabs.tsx";
import {AgentChatSettings} from "./agent-chat-settings.tsx";
import {createPortal} from "react-dom";
import {SessionViewProvider,useSessionView} from "./session-view.tsx";
import {ExecutionPaneWorkspace,type ExecutionPane} from "./execution-pane-workspace.tsx";
import {AgentProviderIcon} from "./agent-provider-icons.tsx";
import type {PaneDirection} from "./execution-panes.ts";
import type {ComposerCommand} from "./agent-composer.tsx";
import {skillsInText,type AgentSkillRef} from "../shared/agent-skills.ts";

export function AgentSession(props:Omit<React.ComponentProps<typeof AgentSessionPane>,"pane">){
  return <ExecutionNavigationProvider><section className="codex-session surface-page" aria-label="独立 Agent 会话"><ExecutionPaneWorkspace key={workChoiceKey(props.work)} scope={workChoiceKey(props.work)} notify={props.notify} onRuntimeChange={props.onRuntimeChange}>{pane=><SessionViewProvider id={pane.id} work={props.work}><AgentSessionPane {...props} pane={pane}/></SessionViewProvider>}</ExecutionPaneWorkspace></section></ExecutionNavigationProvider>;
}

const status: Record<string, string> = { idle: "未开始", starting: "正在连接", ready: "已连接", running: "处理中", stopping: "正在停止", switching: "正在切换", stopped: "已关闭", failed: "连接失败", uncertain: "结果待核对", disconnected: "连接中断" };
function AgentSessionPane({ work, notify, controls,layout:providedLayout,maximized=false,works=[],onScope,onLaunch,onHandledNotice,documentRequest,botFileRequest,visible=true,pane }: Omit<SurfaceContext, "work"> & { pane:ExecutionPane;layout?:ExecutionLayout;work?: WorkRef; controls?:React.ReactNode;maximized?:boolean;works?:AgentWorkChoice[];onScope?(work?:WorkRef):Promise<void>;onLaunch?(launch:SessionLaunch,work?:WorkRef):Promise<boolean>;onRuntimeChange?(open:boolean):void;onHandledNotice?(message:string):void;documentRequest?:AgentDocumentRequest;botFileRequest?:BotHomeOpen;visible?:boolean }) {
  const agentSession=useSessionView(),shell=useWorkbench();
  const contextMenu=useContextMenu();
  const [empty,setEmpty]=useState(pane.initiallyEmpty),[landingQuery,setLandingQuery]=useState(""),[landingIndex,setLandingIndex]=useState(0),[landingError,setLandingError]=useState("");
  const layout:ExecutionLayout=providedLayout??{full:false,navigationVisible:false,navigationWidth:280,onNavigation:()=>{},onNavigationWidth:()=>{},onLibrary:()=>{},onScope,works,work};
  const [snapshot, setSnapshot] = useState<SessionSnapshot>({ state: "idle", client: "codex", surface: "tui", work_ref: work, messages: [], updated_at: "" });
  const [sessions, setSessions] = useState<ExecutionSessionItem[]>([]);
  const [bots,setBots] = useState<BotNavigationItem[]>([]),[navigationError,setNavigationError]=useState("");
  const [renameTitle,setRenameTitle] = useState("");
  const [renameSessionId,setRenameSessionId]=useState<string>();
  const [renaming,setRenaming] = useState(false),[renameError,setRenameError]=useState(""),[renameBusy,setRenameBusy]=useState(false);
  const renameRequest=useRef<{id:string;text:string;done:boolean;original_title?:string;failed?:string}>();
  const renameFocus=useRef<string>();
  const [removing,setRemoving] = useState(false);
  const [creating,setCreating]=useState(false);
  const contentSessionNavigation=useRef<()=>()=>void>();
  const [runtimeDomain,setRuntimeDomain]=useState<"bots"|"computer">();
  const [runtimeBot,setRuntimeBot]=useState<string>(),[runtimeCreate,setRuntimeCreate]=useState(false);
  useLayoutEffect(()=>{pane.onRuntime(!!runtimeDomain);return()=>pane.onRuntime(false);},[runtimeDomain]);
  useEffect(()=>{const underlay=panel.current?.querySelector<HTMLElement>(".codex-main-underlay");if(underlay)underlay.inert=!!runtimeDomain;},[runtimeDomain]);
  const [draft, setDraft] = useState("");
  const [draftSkills,setDraftSkills]=useState<AgentSkillRef[]>([]);
  const [surfaceFocus,setSurfaceFocus]=useState<{session_id?:string;generation?:number;surface:AgentSurface}>();
  const [busy, setBusy] = useState(false);
  const [sendError,setSendError]=useState("");
  const [contextPicker,setContextPicker]=useState<{kind:AgentContextPickerKind;work:WorkRef;session_id?:string;generation?:number}>();
  const [preferences, setPreferences] = useState<any>({});
  const [terminalTools,setTerminalTools]=useState<HTMLDivElement|null>(null);
  const panel=useRef<HTMLElement>(null);
  const errorElement=useRef<HTMLDivElement>(null),beforeClose=useRef<()=>Promise<boolean>>();
  const current = useRef(snapshot); current.current = snapshot;
  const localDraft=useRef<{text:string;skills:AgentSkillRef[];version:number;dirty:boolean}>({text:"",skills:[],version:0,dirty:false});
  const savingDraft=useRef<Promise<void>>();
  const sending=useRef(false);
  const key = work ? `${work.workspace_id}/${work.kind}/${work.object_id}` : "library";
  const currentKey=useRef(key);currentKey.current=key;
  // 切换回执可能先于输入框挂载；在当前会话的目标输入真正显示后恢复焦点。
  useLayoutEffect(()=>{
    if(!surfaceFocus)return;
    if(snapshot.session_id!==surfaceFocus.session_id){setSurfaceFocus(undefined);return;}
    if(snapshot.surface!==surfaceFocus.surface||snapshot.generation!==surfaceFocus.generation)return;
    const target=panel.current?.querySelector<HTMLElement>(surfaceFocus.surface==="gui"?".agent-prompt-editor":".codex-terminal .xterm-helper-textarea");
    if(target?.checkVisibility()){target.focus();setSurfaceFocus(undefined);}
  });
  const scope = work ? {work_ref:work} : { scope: "library" };
  const errorShown=(message:string)=>!!current.current.error&&message.includes(current.current.error);
  useEffect(()=>setContextPicker(undefined),[snapshot.session_id,snapshot.generation,snapshot.surface]);
  useEffect(()=>{if(documentRequest){setCreating(false);setRuntimeDomain(undefined);}},[documentRequest?.request_id]);
  useEffect(()=>{
    if(!botFileRequest||!pane.active)return;let active=true;
    void (async()=>{await flushBotNames();await saveDraft();if(!active)return;setCreating(false);setRuntimeBot(botFileRequest.bot_id);setRuntimeCreate(false);setRuntimeDomain("bots");})().catch(error=>{if(active)notify(error.message);});return()=>{active=false;};
  },[botFileRequest?.request_id]);
  function closeContextPicker(){setContextPicker(undefined);requestAnimationFrame(()=>document.querySelector<HTMLElement>('.agent-chat summary[aria-label="附加上下文"]')?.focus());}
  function focusSurface(){const target=[...panel.current?.querySelectorAll<HTMLElement>('.execution-tab-rename,.agent-content-document .cm-content,.agent-content-reading,.agent-chat-find input,.codex-terminal-search input,.agent-session-closed button,.execution-pane-landing input,.xterm-helper-textarea,.agent-prompt-editor')??[]].find(node=>node.checkVisibility({visibilityProperty:true}))??panel.current?.querySelector<HTMLButtonElement>('button[aria-label="新建会话"]');target?.focus({preventScroll:true});}
  function closeCreate(){setCreating(false);requestAnimationFrame(()=>{if(current.current.state==="idle"&&!current.current.thread_id)panel.current?.querySelector<HTMLButtonElement>('button[aria-label="新建会话"]')?.focus({preventScroll:true});else focusSurface();});}
  function attach(page:string){
    const fixed=current.current;
    const kind=({"work.tasks":"tasks","plugin.results":"plugins","novel.outlines":"outlines","work.canon":"canon","drama.scenes":"scenes","video.sources":"video"} as Record<string,AgentContextPickerKind>)[page];
    if(kind&&fixed.work_ref)setContextPicker({kind,work:fixed.work_ref,session_id:fixed.session_id,generation:fixed.generation});
    else void call("attach_context",{page,session_id:fixed.session_id,generation:fixed.generation});
  }
  function accept(value:SessionSnapshot){
    const previous=current.current,changed=value.session_id!==previous.session_id||value.surface!==previous.surface||value.thread_id!==previous.thread_id;
    if(value.session_id===previous.session_id&&(value.generation??0)<(previous.generation??0))return;
    if(!changed&&(value.draft_version??0)<(previous.draft_version??0))value={...value,draft:previous.draft,gui_draft:previous.gui_draft,tui_draft:previous.tui_draft,draft_version:previous.draft_version,context_refs:previous.context_refs};
    current.current=value;setSnapshot(value);setEmpty(false);
    if(value.error)setSendError(previous=>previous.trim()===value.error!.trim()?"":previous);
    if(value.session_id!==previous.session_id||value.surface!==previous.surface||!localDraft.current.dirty){localDraft.current={text:value.draft??"",skills:value.gui_skill_refs??[],version:localDraft.current.version+1,dirty:false};setDraft(value.draft??"");setDraftSkills(localDraft.current.skills);}
  }
  async function saveDraft():Promise<void>{
    if(savingDraft.current){await savingDraft.current;return saveDraft();}
    if(current.current.surface!=="gui"||!localDraft.current.dirty)return;
    const fixed=current.current,{text,skills,version}=localDraft.current;
    const pending=agentSession("draft",{...scope,text,...(fixed.client==="codex"?{skill_refs:skills}:{}),session_id:fixed.session_id,generation:fixed.generation,surface:"gui"}).then((value:SessionSnapshot)=>{
      if(currentKey.current!==key||current.current.session_id!==fixed.session_id||current.current.generation!==fixed.generation)return;
      if(localDraft.current.version===version)localDraft.current.dirty=false;
      accept(value);
    });savingDraft.current=pending;
    try{await pending;}finally{if(savingDraft.current===pending)savingDraft.current=undefined;}
  }
  async function list() { const value=await agentSession("list", scope);if(currentKey.current===key)setSessions(value); }
  useEffect(()=>{if(pane.active)void list().catch(error=>notify(error.message));},[pane.active]);
  async function listBots() {
    try {const value=await agentSession("runtime",{...scope,domain:"bots",input:{method:"list",limit:128}});if(value.status!=="succeeded")throw Error(value.error?.message??"Bots目录读取失败。");if(currentKey.current===key){setBots((value.data.bots??[]).map((row:any)=>({id:row.bot_ref.bot_id,name:row.bot.config.name,purpose:row.bot.config.purpose,status:row.bot.status})));setNavigationError("");}}
    catch(error){if(currentKey.current===key)setNavigationError((error as Error).message);}
  }
  useEffect(()=>{if(!runtimeDomain&&preferences?.agent_session?.bots_enabled!==false)void listBots();},[key,runtimeDomain,preferences?.agent_session?.bots_enabled]);
  async function call(method: Parameters<typeof desktop.agentSession>[0], input?: Record<string, unknown>, propagate = false) {
    setBusy(true);
    try { if(["surface","select","new","remove","stop","send","attach_context","remove_context"].includes(method))await saveDraft();const value = await agentSession(method, { ...scope, session_id: current.current.session_id, ...input }); if(currentKey.current!==key)return;if (value?.state) { accept(value); void list(); }if(["attach_context","remove_context","select","new","remove"].includes(method))setSendError(""); return value; }
    catch (error) {
      if(currentKey.current===key&&method==="new")await agentSession("get",scope).then(value=>{if(currentKey.current===key)accept(value);}).catch(()=>{});
      if(currentKey.current===key){
        const message=(error as Error).message,shown=errorShown(message);
        if(method==="send")setSendError(shown?"":message);else if(!propagate&&!shown)notify(message);
      }
      if(propagate)throw error;return undefined;
    }
    finally { if(currentKey.current===key)setBusy(false); }
  }
  useEffect(() => {
    let active = true;
    setSnapshot({state:"idle",client:"codex",surface:"tui",work_ref:work,messages:[],updated_at:""});setDraft("");setSessions([]);setBusy(false);
    setSendError("");
    setContextPicker(undefined);
    localDraft.current={text:"",skills:[],version:localDraft.current.version+1,dirty:false};setDraftSkills([]);
    const initialId=pane.initialSessionId??(view.closed?view.closedId:undefined);
    if(!pane.initiallyEmpty||initialId||pane.initialLaunch)void (pane.initialLaunch?agentSession("new",{...scope,launch:pane.initialLaunch}):agentSession(view.closed?"get":initialId?"select":"get",{...scope,...(initialId?{session_id:initialId}:{})})).then(async value => { if(!active)return;accept(value);if(!view.closed&&!pane.initialLaunch&&pane.connectInitial!==false&&!value.placeholder&&!value.conversation_cleared&&(value.thread_id||value.client!=="codex"||value.generation>0)){setBusy(true);try{const connected=await agentSession("start",{...scope,session_id:value.session_id});if(active)accept(connected);}finally{if(active)setBusy(false);}}else if(!view.closed&&!pane.initialLaunch&&!initialId&&!documentRequest)setCreating(true); }).catch(error => {if(active){setLandingError(error.message);if(!errorShown(error.message))notify(error.message);}});
    void list().catch(error => notify(error.message));
    void desktop.state().then(value => { if (active) setPreferences(value.preferences ?? {}); });
    const unsubscribe = desktop.onAgentSession(event => {
      if(active&&event?.type==="bots/configuration"){void listBots();return;}
      const next = event?.snapshot;
      if (!active || !current.current.session_id || event?.type !== "snapshot" || next.work_ref?.workspace_id !== work?.workspace_id || next.work_ref?.kind !== work?.kind || next.work_ref?.object_id !== work?.object_id || next.session_id !== current.current.session_id) return;
      if(next.title !== current.current.title || next.thread_id !== current.current.thread_id) void list().catch(error=>notify(error.message));
      accept(next);
    });
    const unpreferences = desktop.onPreferences(value => { if (active) setPreferences(value); });
    return () => { active = false; unsubscribe(); unpreferences(); };
  }, [key]);
  const running = ["starting", "running", "stopping", "switching"].includes(snapshot.state);
  const currentStatus=snapshot.conversation_cleared?"新上下文":snapshot.authentication?.state==="required"?"需要登录":snapshot.authentication?.state==="signing_in"?"等待登录":snapshot.turn_error?.retrying&&snapshot.state==="running"?"正在重试":snapshot.service_notice&&snapshot.state==="running"?"模型连接待恢复":status[snapshot.state]??snapshot.state;
  async function send() {
    if (!draft.trim() || busy || sending.current) return;
    sending.current=true;
    try{setSendError("");await saveDraft();await call("send", { text:localDraft.current.text,attempt_id:crypto.randomUUID(),generation:current.current.generation,draft_version:current.current.draft_version });}
    catch(error){setSendError((error as Error).message);}
    finally{sending.current=false;}
  }
  async function sendCommand(command:ComposerCommand){
    await saveDraft();
    const value=await call("command",{...command,attempt_id:command.operation_key,generation:current.current.generation,draft_version:current.current.draft_version},true);
    if(value?.not_sent)throw Object.assign(Error(value.error),{notSent:true});
    if(!value||value.state==="uncertain")throw Error("原命令结果待核对，请读取原会话；没有重新发送。");
  }
  const selectSession=async(id:string,connect=true)=>{
    let value:SessionSnapshot|undefined;
    if(id===current.current.session_id){await saveDraft();const selected=await agentSession("select",{...scope,session_id:id});if(currentKey.current!==key)return;accept(selected);value=selected;}
    else value=await call("select",{session_id:id},true);
    if(value&&connect&&!value.placeholder&&!value.conversation_cleared&&!["starting","running","switching","stopping","uncertain"].includes(value.state)&&(value.state!=="ready"||value.surface==="tui"&&!value.terminal_connected))await call("start",{session_id:id},true);
  };
  const view=useExecutionTabs(key+":"+pane.id,snapshot.placeholder||snapshot.state==="idle"&&!snapshot.thread_id&&!snapshot.generation?undefined:snapshot.session_id,saveDraft,selectSession,id=>!pane.assigned(id),key,async()=>{await agentSession("view_release",{session_id:current.current.session_id});});
  useEffect(()=>{if(pane.active&&!view.closed&&!empty&&snapshot.session_id)void agentSession("select",{session_id:snapshot.session_id}).catch(error=>notify(error.message));},[pane.active,snapshot.session_id,view.closed,empty]);
  const openForReference=async()=>{
    const id=current.current.session_id;if(!id||current.current.placeholder)throw Error("请先创建Agent会话，再插入引用。");
    if(pane.assigned(id)){await pane.select(id);throw Error("原会话已在另一窗格打开，请从原窗格插入引用。");}
    await view.open(id);return current.current;
  };
  const openHistory=async(id:string)=>{
    const source=current.current.session_id,wasOpen=view.ids.includes(id);await saveDraft();
    try{await pane.select(id);}catch(error){if(source&&current.current.session_id!==source){await call("select",{session_id:source},true);if(!wasOpen)view.forget(id);}throw error;}
  };
  const nativeHistoryKeys=useRef(new Map<string,string>());
  const history=useAgentSessionHistory({read:()=>agentSession("list",scope),open:openHistory,...(snapshot.client==="codex"&&!snapshot.bot_context?{native:{
    read:input=>agentSession("native_history",{...scope,session_id:current.current.session_id,generation:current.current.generation,...input}),
    open:async(reference:string)=>{
      await saveDraft();const source=current.current;
      let operation_key=nativeHistoryKeys.current.get(reference);if(!operation_key){operation_key=crypto.randomUUID();nativeHistoryKeys.current.set(reference,operation_key);}
      const result=await agentSession("native_import",{...scope,session_id:source.session_id,generation:source.generation,native_ref:reference,operation_key});
      if(current.current.session_id!==source.session_id||current.current.generation!==source.generation)throw Error("来源工作面已变化，已登记的原线程可从当前目录继续。");
      await list();await openHistory(result.session_id);
    },
  }}:{})},snapshot.session_id,snapshot.client,works.find(item=>workChoiceKey(item.work_ref)===workChoiceKey(work))?.title??(work?"当前作品":"创作库筹备"),visible&&pane.visible&&!runtimeDomain);
  const rename=(item:ExecutionSessionItem)=>{if(renaming||renameBusy)return;renameRequest.current={id:item.session_id,text:item.title,done:false,original_title:item.original_title};setRenameSessionId(item.session_id);setRenameTitle(item.title);setRenameError("");setRenaming(true);};
  const focusTab=(id:string)=>{renameFocus.current=id;};
  useLayoutEffect(()=>{if(renaming||!renameFocus.current)return;const target=panel.current?.querySelector<HTMLButtonElement>('[id="execution-tab-'+renameFocus.current+'"]');if(target){renameFocus.current=undefined;target.focus({preventScroll:true});}});
  const cancelRename=()=>{const request=renameRequest.current;if(request){request.done=true;focusTab(request.id);}setRenaming(false);setRenameError("");};
  const commitRename=async(blur=false)=>{const request=renameRequest.current;if(!request||request.done||renameBusy||blur&&request.failed===request.text)return;request.done=true;const title=request.text.trim();if(!title&&!request.original_title){setRenaming(false);if(!blur)focusTab(request.id);return;}setRenameBusy(true);try{await setTitle(request.id,title);setRenaming(false);setRenameError("");if(!blur)focusTab(request.id);}catch(error){request.done=false;request.failed=request.text;setRenameError((error as Error).message);}finally{setRenameBusy(false);}};
  const setTitle=async(id:string,title:string)=>{const value=await desktop.agentSession("rename",{...scope,session_id:id,title});if(currentKey.current!==key)return;if(current.current.session_id===id)accept(value);await list();return value;};
  useLayoutEffect(()=>{pane.register({snapshot,visibleSessionId:view.closed||empty||snapshot.placeholder?undefined:snapshot.session_id,open:async(id,connect)=>{const selectContent=contentSessionNavigation.current?.();await view.open(id,connect);selectContent?.();setRuntimeDomain(undefined);},detach:async id=>{if(renaming&&renameSessionId===id)throw Error("请先完成标签重命名。");return view.detach(id);},tabIds:()=>view.ids.filter(id=>!pane.assigned(id)),closeTab:async()=>{if(view.closed||empty){if(pane.split)pane.onClose();return;}if(snapshot.session_id)await view.close(snapshot.session_id);},rename:()=>{if(snapshot.session_id&&!view.closed)rename({session_id:snapshot.session_id,title:snapshot.title??engineTitle(snapshot.client),original_title:snapshot.original_title});},flush:saveDraft,focus:focusSurface,hasUnsaved:()=>!!panel.current?.querySelector('[data-has-unsaved="true"]'),canClose:async()=>!busy&&(await beforeClose.current?.()??true)});});
  const connectionBlocked=!!snapshot.error&&["failed","disconnected","uncertain","stopped"].includes(snapshot.state);
  const emptyTerminal=connectionBlocked&&snapshot.surface==="tui"&&!snapshot.terminal_connected&&!snapshot.terminal_replay;
  const needsLogin=["required","signing_in"].includes(snapshot.authentication?.state??"");
  useLayoutEffect(()=>{if(snapshot.error&&!runtimeDomain&&!view.closed&&errorElement.current?.checkVisibility({visibilityProperty:true}))onHandledNotice?.(snapshot.error);},[snapshot.error,runtimeDomain,view.closed,layout,onHandledNotice]);
  const openRuntime=(domain:"bots"|"computer",botId?:string,create=false)=>{setRuntimeBot(botId);setRuntimeCreate(create);setRuntimeDomain(domain);};
  const nav:ExecutionNavigationProps={
    botsEnabled:preferences?.agent_session?.bots_enabled!==false,
    layout:{...layout,onScope:async target=>{if(!await pane.beforeLeave())return;await onScope?.(target);},onWorkSurface:layout.onWorkSurface?async page=>{await saveDraft();await layout.onWorkSurface!(page);}:undefined,onLibrary:()=>{void pane.beforeLeave().then(ready=>{if(ready)layout.onLibrary();}).catch(error=>notify(error.message));}},
    active:"sessions",sessions,sessionId:snapshot.session_id,bots,busy,error:navigationError,
    onSession:async id=>{await pane.select(id);setRuntimeDomain(undefined);},onBot:async id=>openRuntime("bots",id),
    onSessions:()=>setRuntimeDomain(undefined),onBots:()=>openRuntime("bots"),onNewBot:()=>openRuntime("bots",undefined,true),onComputer:()=>openRuntime("computer"),
    onRefresh:()=>{void list().catch(error=>notify(error.message));void listBots();},notify,
  };
  const fixedSessionItem=(item:ExecutionSessionItem)=>item.session_id===snapshot.session_id?{...item,title:snapshot.title??item.title,thread_id:snapshot.thread_id,original_title:snapshot.original_title}:item;
  function tabMenu(original:ExecutionSessionItem):ExecutionTabMenu{
    const item=fixedSessionItem(original),disabled=busy||pane.moving;
    const directions:PaneDirection[]=["right","left","down","up"],labels:Record<PaneDirection,string>={right:"向右",left:"向左",down:"向下",up:"向上"};
    const items:ContextMenuItem[]=[{id:"move-split",label:"移动标签到分屏",icon:"split-right",disabled,children:directions.map(direction=>({id:direction,label:labels[direction],action:()=>pane.onMove(item.session_id,direction)}))}];
    if(pane.targets.length)items.push({id:"move-pane",label:"移动到已有窗格",disabled,children:pane.targets.map((target,index)=>({id:target.id,label:"窗格 "+(index+1)+" "+target.title,action:()=>pane.onMoveTo(item.session_id,target.id)}))});
    items.push({id:"split",label:"拆分工作面",disabled,children:(["right","down"] as const).map(direction=>({id:direction,label:direction==="right"?"向右分屏":"向下分屏",action:async()=>{await pane.select(item.session_id);await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));pane.onSplit(direction);}}))});
    if(item.thread_id)items.push({id:"copy-provider",label:"复制原生会话标识",icon:"attachment",action:async()=>{await desktop.copy(item.thread_id!);notify("已复制原生会话标识。");}});
    const title:ContextMenuItem[]=[...(pane.split?[{id:"close-pane",label:"关闭窗格",disabled,action:pane.onClose}]:[]),{id:"rename-separator",separator:true},{id:"rename",label:"重命名",shortcut:navigator.platform.includes("Mac")?"⌘R":undefined,disabled,action:()=>rename(item)}];
    if(item.original_title)title.push({id:"clear-title",label:"清除自定义标题",disabled,action:async()=>{await setTitle(item.session_id,"");}});
    return {leading:items,trailing:title};
  }
  function paneMenu():ContextMenuItem[]{
    const disabled=busy||pane.moving,mac=navigator.platform.includes("Mac"),items:ContextMenuItem[]=[
      {id:"split-right",label:"向右分屏",icon:"split-right",disabled,shortcut:mac?"⌘D":"Ctrl+Shift+D",action:()=>pane.onSplit("right")},
      {id:"split-down",label:"向下分屏",disabled,shortcut:mac?"⌘⇧D":"Alt+Shift+D",action:()=>pane.onSplit("down")},
    ];
    if(pane.split)items.push({id:"equalize",label:"平均分配窗格",disabled,action:pane.onEqualize},{id:"expand",label:pane.expanded?"还原窗格":"展开窗格",icon:pane.expanded?"restore":"maximize",disabled,shortcut:mac?"⌘⇧Enter":"Ctrl+Shift+Enter",action:pane.onExpand},{id:"close-pane",label:"关闭窗格",disabled,action:pane.onClose});
    if(snapshot.session_id)items.push({id:"session-separator",separator:true},{id:"rename",label:"重命名",disabled,action:()=>rename({session_id:snapshot.session_id!,title:snapshot.title??engineTitle(snapshot.client),original_title:snapshot.original_title})},...(snapshot.original_title?[{id:"clear-title",label:"清除自定义标题",disabled,action:async()=>{await setTitle(snapshot.session_id!,"");}}]:[]),...(snapshot.thread_id?[{id:"copy-provider",label:"复制原生会话标识",action:async()=>{await desktop.copy(snapshot.thread_id!);notify("已复制原生会话标识。");}}]:[]),{id:"copy-session",label:"复制本机会话标识",action:async()=>{await desktop.copy(snapshot.session_id!);notify("已复制本机会话标识。");}});
    items.push({id:"copy-pane",label:"复制窗格标识",action:async()=>{await desktop.copy(pane.id);notify("已复制窗格标识。");}},{id:"runtime-separator",separator:true});
    if(snapshot.client==="codex")items.push({id:"recover",label:"核对原线程",disabled,action:async()=>{await call("recover");}});
    items.push({id:"stop",label:"关闭终端",disabled,action:async()=>{await call("stop");}},{id:"remove",label:"移除会话记录",disabled:disabled||running||!!snapshot.placeholder,action:()=>setRemoving(true)});
    if(!layout.full)items.push({id:"bots",label:"Bots",action:()=>openRuntime("bots")});
    items.push({id:"settings-separator",separator:true},{id:"settings",label:"本机设置",action:()=>desktop.settingsWindow("open")});
    return items;
  }
  const location=<><span><Icon name="terminal" size={12}/>本地{navigator.platform.includes("Mac")?" Mac":"电脑"}</span><span><Icon name="folder" size={12}/>{works.find(item=>workChoiceKey(item.work_ref)===workChoiceKey(work))?.title??(work?"当前作品":"创作库筹备")}</span><span role="status">{currentStatus}</span></>;
  const landingActions=[{id:"new",title:"新建聊天",client:"codex",run:()=>setCreating(true)},{id:"terminal",title:"终端",client:"shell",run:()=>void call("new",{session_id:undefined,launch:{client:"shell",surface:"tui"}})},...sessions.filter(item=>!pane.assigned(item.session_id)).map(item=>({id:item.session_id,title:item.title,client:item.client??"codex",run:()=>void pane.select(item.session_id).catch(error=>setLandingError(error.message))}))].filter(item=>item.title.toLocaleLowerCase().includes(landingQuery.trim().toLocaleLowerCase()));
  return <section ref={panel} className="codex-session" aria-label="会话窗格" aria-busy={busy}>
    <div className={runtimeDomain?"codex-main-underlay is-covered":"codex-main-underlay"} data-navigation-open={layout.full&&layout.navigationVisible} aria-hidden={!!runtimeDomain}>
    {pane.active&&pane.navigationTarget&&createPortal(<ExecutionNavigation {...nav}/>,pane.navigationTarget)}
    <div className="codex-session-main" data-surface={snapshot.surface}>
    <AgentContent reviewTask={layout.onWorkSurface?id=>{shell.setAgentStatus({state:"waiting_for_audit",taskId:id});void layout.onWorkSurface!("work.tasks").catch(error=>notify(error.message));}:undefined} viewKey={key+":"+pane.id} beforeClose={beforeClose} work={work} snapshot={snapshot} sessionTitle={engineTitle(snapshot.client)} notify={notify} maximized={maximized} includeSessionTab={false} documentRequest={pane.active?documentRequest:undefined} surfaceActive={visible&&!pane.covered&&pane.active} sessionNavigation={contentSessionNavigation} sessionClosed={view.closed||empty} onOpenSession={openForReference} header={(directoryControl,tabs,preview)=><>
    <header className="codex-session-header">
      {layout.full&&!layout.navigationVisible&&<IconButton icon="sidebar" label="展开左侧栏" onClick={()=>layout.onNavigation(true)}/>}
      <ExecutionTabs view={view} preview={preview.navigation} tabOrder={preferences.agent_session?.ctrl_tab_order} owner={pane.id} dragScope={workChoiceKey(work)} onDrop={pane.onDrop} menuItems={tabMenu} onRename={item=>rename(fixedSessionItem(item))} notify={notify} renaming={renaming&&renameSessionId?{id:renameSessionId,text:renameTitle,busy:renameBusy,error:renameError,onChange:text=>{if(renameRequest.current)renameRequest.current.text=text;setRenameTitle(text);setRenameError("");},onSave:blur=>void commitRename(blur),onCancel:cancelRename}:undefined} items={(tabs&&!view.closed&&!view.ids.length&&!snapshot.placeholder&&snapshot.session_id?[snapshot.session_id]:view.ids).filter(id=>!pane.assigned(id)).flatMap(id=>{const item=sessions.find(item=>item.session_id===id);return item?[item]:id===snapshot.session_id?[{session_id:id,title:snapshot.title??engineTitle(snapshot.client),client:snapshot.client,surface:snapshot.surface}]:[];})} activeId={view.closed||preview.active?undefined:snapshot.session_id} disabled={busy||pane.moving} onSelect={async id=>{await pane.select(id);preview.onSession();}} onClose={id=>void view.close(id).catch(error=>notify(error.message))} onNew={()=>setCreating(true)}>{tabs&&<div className="codex-header-tabs">{tabs}</div>}</ExecutionTabs>
      <div className="codex-session-actions">
        {!connectionBlocked&&needsLogin&&<button disabled={busy} onClick={()=>void call("login")}>{snapshot.authentication?.state==="signing_in"?"打开登录页面":"登录 Codex"}</button>}
        {!connectionBlocked && !running && !needsLogin && !["idle","uncertain"].includes(snapshot.state) && (snapshot.state !== "ready" || snapshot.surface === "tui" && !snapshot.terminal_connected) && <button disabled={busy} onClick={() => void call("start")}>重新连接</button>}
        {running && <button disabled={busy || snapshot.state === "starting" || snapshot.state === "switching" || snapshot.state === "stopping"} onClick={() => void call("interrupt")}>停止本轮</button>}
        {snapshot.surface==="tui"&&!emptyTerminal&&<div className="codex-header-tools" ref={setTerminalTools}/>}
        {snapshot.client==="codex"&&<IconButton icon={snapshot.surface==="tui"?"comment":"terminal"} label={snapshot.surface==="tui"?"切换到聊天":"切换到终端"} disabled={busy||running||snapshot.surface!=="tui"&&snapshot.capabilities?.terminal===false} onClick={()=>{
          const fixed=current.current, surface=fixed.surface==="tui"?"gui":"tui";preview.onSession();
          void call("surface",{surface}).then(value=>{if(value?.surface===surface&&currentKey.current===key&&current.current.session_id===fixed.session_id)setSurfaceFocus({session_id:value.session_id,generation:value.generation,surface});});
        }}/>}
        {directoryControl}
        <IconButton icon="split-right" label="向右分屏" disabled={busy} onClick={()=>pane.onSplit("right")}/>
        {pane.split&&<IconButton icon="close" label="关闭窗格" disabled={busy} onClick={pane.onClose}/>}
        {pane.split&&<IconButton icon={pane.expanded?"restore":"maximize"} label={pane.expanded?"还原窗格":"展开窗格"} disabled={busy||pane.moving} onClick={pane.onExpand}/>}
        <IconButton icon="more" label="会话操作" onClick={event=>contextMenu(event,"会话操作",paneMenu(),{onError:error=>notify(error.message)})}/>
        {controls}
      </div>
    </header>
    {snapshot.error&&!connectionBlocked&&<div ref={errorElement} className="agent-session-inline-error" role="alert">{snapshot.error}</div>}
    {snapshot.surface==="tui"&&!preview.active&&snapshot.client!=="codex"&&snapshot.client!=="shell"&&snapshot.draft&&<div className="agent-draft-bar" role="status"><span>创作请求已准备</span><button disabled={busy||!snapshot.terminal_connected} title="完成终端登录或信任提示后放入，不自动发送" onClick={()=>void call("paste_draft",{generation:snapshot.generation,draft_version:snapshot.draft_version})}>放入终端</button><button disabled={busy} onClick={()=>void call("draft",{text:"",generation:snapshot.generation})}>清除</button></div>}
    {renameError&&<div className="agent-session-inline-error" role="alert">{renameError}</div>}
    {removing && <div className="codex-session-inline" role="alertdialog" aria-label="移除会话记录"><p>移除“{snapshot.title}”的本机列表记录；作品、任务及引擎历史保留。</p><button disabled={busy} onClick={()=>{const id=snapshot.session_id!;void call("remove").then(value=>{if(value){view.forget(id);setRemoving(false);setCreating(true);}});}}>移除记录</button><button onClick={()=>setRemoving(false)}>取消</button></div>}

    </>}>
    {sessionVisible=><><div className="agent-session-view" hidden={view.closed||empty}>{!empty&&snapshot.session_id&&<>
    {connectionBlocked&&<div ref={errorElement} className="agent-session-connection" data-empty={emptyTerminal} role="alert"><h2>{snapshot.state==="uncertain"?"执行结果待核对":needsLogin?"登录后继续原会话":snapshot.authentication?.state==="changed"?"身份核对未通过":"原会话暂时无法连接"}</h2><p>{snapshot.error}</p><div className="agent-session-connection-actions"><button type="button" disabled={busy} onClick={()=>void call(needsLogin?"login":snapshot.state==="uncertain"?"recover":"start")}>{needsLogin?snapshot.authentication?.state==="signing_in"?"打开登录页面":"登录 Codex":snapshot.state==="uncertain"?"核对原线程":"重新连接"}</button>{snapshot.state!=="uncertain"&&<button type="button" disabled={busy} onClick={()=>setCreating(true)}>开始新会话</button>}<button type="button" onClick={()=>void desktop.settingsWindow("open").catch(error=>notify(error.message))}>检查 AI 设置</button></div></div>}
    {snapshot.surface === "tui" ? <><CodexTerminal snapshot={snapshot} readOnly={busy} visible={visible&&pane.visible&&sessionVisible&&!view.closed&&!empty&&!runtimeDomain} paneActive={pane.active} preferences={preferences} notify={notify} hidden={emptyTerminal} noticeHandled={connectionBlocked} toolbarTarget={terminalTools} actions={snapshot.client!=="shell"?<CodexResults snapshot={snapshot} compact/>:undefined}/><footer className="agent-session-location">{location}<span className="agent-session-footer-task"><AgentBusiness snapshot={snapshot} notify={notify}/></span></footer></> : !view.closed&&<AgentChat key={JSON.stringify([snapshot.session_id,snapshot.thread_id])} snapshot={snapshot} fork={snapshot.client==="codex"&&!snapshot.bot_context?{
      create:async(through_message_id,operation_key)=>{const source=current.current;await saveDraft();if(current.current.session_id!==source.session_id||current.current.generation!==source.generation)throw Object.assign(Error("原会话已变化，分叉尚未发送。"),{notSent:true});return agentSession("fork",{...scope,session_id:source.session_id,generation:source.generation,through_message_id,operation_key});},
      recover:operation_key=>agentSession("fork_operation",{...scope,session_id:snapshot.session_id,operation_key}),
      open:async id=>{await saveDraft();await list();await pane.select(id);},
    }:undefined} history={history.trigger} paneActive={pane.active} inputVisible={visible&&pane.visible&&sessionVisible&&!runtimeDomain} preferences={preferences} draft={draft} skillRefs={draftSkills} readSkills={snapshot.client==="codex"&&snapshot.thread_id?input=>agentSession("commands",{...scope,session_id:snapshot.session_id,generation:snapshot.generation,...input}):undefined} busy={busy} error={sendError} toolbar={<><CodexResults snapshot={snapshot} compact disabled={view.closed}/><AgentChatSettings preferences={preferences} notify={notify}/></>} location={location} inputActions={<AgentBusiness snapshot={snapshot} notify={notify}/>} onInterrupt={()=>void call("interrupt")} onRecover={()=>void call("recover")} onCommand={snapshot.client==="codex"||snapshot.external?sendCommand:undefined} onCommandRecover={async operation_key=>{await saveDraft();const result=await agentSession("command_operation",{...scope,session_id:current.current.session_id,generation:current.current.generation,operation_key});if(result.state!=="accepted")throw Error(result.state==="not_found"?"原命令尚未派发，请重新选择。":"原命令结果仍待核对，没有重新发送。");accept(result.snapshot);}} onDraft={(text,refs)=>{const skills=skillsInText(text,refs??localDraft.current.skills);localDraft.current={text,skills,version:localDraft.current.version+1,dirty:true};setDraft(text);setDraftSkills(skills);}} onSave={saveDraft} onSend={send} onAttach={attach} onRemove={reference=>void call("remove_context",{reference:reference.reference,generation:current.current.generation})} onAnswer={(request,result)=>void call("respond",{id:request.id,generation:request.generation,result})} notify={notify}/>}</>}</div>
    {view.closed&&<div className="agent-session-closed"><Icon name="comment" size={28}/><h2>打开会话继续</h2><p>从侧栏打开原会话，或开始新的对话。</p>{(snapshot.session_id??view.closedId)&&<button disabled={busy} onClick={()=>void pane.select((snapshot.session_id??view.closedId)!).catch(error=>notify(error.message))}>重新打开 {snapshot.title??sessions.find(item=>item.session_id===view.closedId)?.title}</button>}</div>}
    {empty&&!view.closed&&<div className="execution-pane-landing"><div className="execution-pane-landing-card"><div className="execution-pane-landing-list"><input role="combobox" autoFocus={pane.active} aria-label="搜索智能体和会话" aria-expanded="true" aria-controls={pane.id+"-landing"} aria-activedescendant={landingActions[landingIndex]?pane.id+"-"+landingActions[landingIndex].id:undefined} placeholder="搜索智能体和会话" value={landingQuery} onChange={event=>{setLandingQuery(event.target.value);setLandingIndex(0);}} onKeyDown={event=>{if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229)return;if(event.key==="Enter"){event.preventDefault();landingActions[landingIndex]?.run();}else if(["ArrowDown","ArrowUp","Home","End"].includes(event.key)){event.preventDefault();setLandingIndex(index=>event.key==="Home"?0:event.key==="End"?landingActions.length-1:(index+(event.key==="ArrowDown"?1:-1)+landingActions.length)%Math.max(1,landingActions.length));}else if(event.key==="Escape"&&landingQuery){event.preventDefault();setLandingQuery("");setLandingIndex(0);}}}/><div role="listbox" id={pane.id+"-landing"} aria-label="工作面">{landingActions.map((item,index)=><button key={item.id} id={pane.id+"-"+item.id} role="option" aria-selected={landingIndex===index} tabIndex={-1} disabled={busy} onPointerMove={()=>setLandingIndex(index)} onClick={item.run}><AgentProviderIcon client={item.client} size={14}/><span>{item.title}</span></button>)}{!landingActions.length&&<p>没有匹配的工作面</p>}</div></div>{landingError&&<p role="alert">{landingError}</p>}{pane.split&&<button onClick={pane.onClose}>关闭窗格</button>}</div></div>}
    </>}
    </AgentContent>
    </div>
    </div>
    {runtimeDomain&&pane.overlayTarget&&createPortal(<ExternalRuntimePanel key={JSON.stringify([key,runtimeDomain])} domain={runtimeDomain} fileRequest={botFileRequest} visible={visible} navigation={nav} initialBotId={runtimeBot} createBot={runtimeCreate} work={work} snapshot={snapshot} preferences={preferences} notify={notify} onClose={()=>setRuntimeDomain(undefined)}/>,pane.overlayTarget)}
    {contextPicker&&<AgentContextPicker key={JSON.stringify([contextPicker.kind,contextPicker.work,contextPicker.session_id,contextPicker.generation])} kind={contextPicker.kind} work={contextPicker.work} onClose={closeContextPicker} onSelect={async value=>{
      if(current.current.session_id!==contextPicker.session_id||current.current.generation!==contextPicker.generation||workChoiceKey(current.current.work_ref)!==workChoiceKey(contextPicker.work))throw Error("会话或作品已切换，请重新选择上下文。");
      return !!await call("attach_context",{...value,work_ref:contextPicker.work,session_id:contextPicker.session_id,generation:contextPicker.generation},true);
    }}/>}
    {history.dialog}
    {creating&&<AgentLaunchDialog client={snapshot.client} defaultSurface={preferences.agent_session?.default_surface??"tui"} context={work?"当前作品":"创作库"} work={work} works={works} busy={busy} onClose={closeCreate} onCreate={async(launch:SessionLaunch,target?:WorkRef)=>{if(workChoiceKey(target)!==workChoiceKey(work)&&onLaunch){setBusy(true);try{return await onLaunch(launch,target);}finally{setBusy(false);}}const previous=current.current.session_id,selectContent=contentSessionNavigation.current?.();const value=await call("new",{session_id:undefined,launch});const created=!!value||current.current.session_id!==previous;if(created)selectContent?.();return created;}}/> }
  </section>;
}
