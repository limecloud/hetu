import React,{useEffect,useLayoutEffect,useRef,useState} from "react";
import {Icon,IconButton,useContextMenu,type ContextMenuItem} from "@hetu/workbench-ui";
import type {WorkRef} from "@hetu/plugin-sdk";
import type {AgentEngine,SessionSnapshot} from "../agent-session-contract.ts";
import {desktop} from "./bridge.ts";
import {AgentChat} from "./agent-chat.tsx";
import {ExternalApprovalActions} from "./external-approval-actions.tsx";
import {useAgentSessionHistory} from "./agent-session-history.tsx";
import {AgentProviderIcon} from "./agent-provider-icons.tsx";
import {engineTitle} from "./agent-launch-picker.tsx";
import {TerminalLocation, TerminalStatus} from "./terminal-location.tsx";
import {AgentChatSettings} from "./agent-chat-settings.tsx";
import {BotExecutionPicker,botSessionStatus} from "./bot-configuration.tsx";
import {BotTerminal} from "./external-bot-terminal.tsx";
import {TerminalDraftActions} from "./codex-terminal.tsx";
import type {TerminalWriteQueue} from "./external-terminal-write-queue.ts";
import {fixedBotExecution} from "./bot-execution-choice.ts";
import type {BotExecution} from "./bot-execution-choice.ts";
import {ExternalQuestionForm} from "./external-question-form.tsx";
import {ExternalElicitationForm} from "./external-elicitation-form.tsx";
import {CodexRequest} from "./codex-request.tsx";
import {CodexResults} from "./codex-results.tsx";
import {ExecutionTabs,useExecutionTabs} from "./execution-tabs.tsx";
import {executionIdentityMenu,executionPaneMenu,type WorkspacePane,type PaneHandle} from "./execution-pane-workspace.tsx";
import {ActivityInboxButton,useActivityInbox} from "./activity-inbox.tsx";
import type {ExecutionSessionItem} from "./execution-navigation.tsx";
import {useBotSessionView,type BotRequest} from "./bot-session-view.ts";
import type {CodexWorker, CodexWorkerInterruptInput, CodexWorkerInterruptState} from "../shared/codex-workers.ts";
import type {CodexCommandStopInput, CodexCommandStopResult} from "../shared/codex-background-commands.ts";
import {skillsInText,type AgentSkillRef} from "../shared/agent-skills.ts";
import type {SessionAttachment} from "../shared/session-attachments.ts";
import { terminalAcceptsQuote } from "../shared/terminal-replay.ts";
import {useBotHomeTabs} from "./bot-home-tabs.tsx";
import {BotFileNavigation} from "./terminal-file-preview.tsx";
import type { TerminalContinuation } from "./terminal-renderer.ts";
import {quickCommandsForWork, terminalQuickCommands, type AgentQuickPrompt} from "../shared/terminal-quick-commands.ts";

export type BotChat=ExecutionSessionItem&{is_home:boolean;chat_revision:number;execution:BotExecution};
export type BotPaneHandle=PaneHandle&{navigate(id:string):Promise<void>;start(id:string):Promise<void>;sendQuickPrompt(id:string,prompt:string):Promise<void>;placeDraft(id:string,ask:string,key:string):Promise<void>;showRequest(item:any):void;openHomeFile(path:string):Promise<void>};
type Draft={id?:string;generation?:number;text:string;skills?:AgentSkillRef[];attachments?:SessionAttachment[];version:number;dirty:boolean;attempt?:{version:number;input:Record<string,unknown>}};

/** 聊天、终端和标签共用现有窗格；每个窗格保留独立草稿与唯一输入绑定。 */
export function BotChatPane({pane,scope,selected,sessions,homeId,ensureHome,initialSessionId,request,work,preferences,engines,notify,onNew,onContinue,onQuickPrompt,onShellOpened,onSessionsChanged,onCurrent,onRegister,onUnregister,onSettings,onInspector,inspector,navigationVisible,onNavigation,onClose,onSave,workspaceBusy,beforeResult,visible:workspaceVisible=true}: {
  visible?:boolean;
  pane:WorkspacePane;scope:string;selected:any;sessions:BotChat[];homeId?:string;ensureHome:boolean;initialSessionId?:string;request:BotRequest;work?:WorkRef;preferences:any;engines:AgentEngine[];notify(message:string):void;workspaceBusy:boolean;beforeResult():Promise<void>;
  onNew(kind:"home"|"side",provider?:string,execution?:BotChat["execution"],readQuote?:()=>string):void;onSessionsChanged():Promise<BotChat[]|undefined>;onCurrent(session:any):void;onRegister(handle:BotPaneHandle):void;onUnregister():void;
  onContinue(source:TerminalContinuation):void;
  onQuickPrompt(command:AgentQuickPrompt,check:()=>void):Promise<void>;
  onShellOpened(sessionId:string):Promise<void>;
  onSettings():void;onInspector():void;inspector:boolean;navigationVisible:boolean;onNavigation(visible:boolean):void;onClose():void;onSave(patch:Record<string,unknown>):Promise<void>;
}){
  const [session,setSession]=useState<any>(),[message,setMessage]=useState(""),[paneWorking,setWorking]=useState(false),[selectedInteraction,setInteraction]=useState<{sessionId:string;generation:number;request:any}>(),[terminalTools,setTerminalTools]=useState<HTMLDivElement|null>(null),[query,setQuery]=useState("");
  const working=paneWorking||workspaceBusy;
  const homeFiles=useBotHomeTabs(selected.bot_ref.bot_id,selected.bot_ref.sha256??String(selected.bot_ref.revision),notify,()=>focus(),pane,working);
  const [draftSkills,setDraftSkills]=useState<AgentSkillRef[]>([]);
  const [draftAttachments,setDraftAttachments]=useState<SessionAttachment[]>([]),attachmentFlush=useRef<()=>Promise<void>>();
  const [mcpVisible,setMcpVisible]=useState(false);
  const [renaming,setRenaming]=useState<{id:string;text:string;revision:number;busy:boolean;error?:string;operation_key:string}>();
  const [newMenuOpen,setNewMenuOpen]=useState(false),[menuPosition,setMenuPosition]=useState<React.CSSProperties>({});
  const host=useRef<HTMLElement>(null),menu=useRef<HTMLDetailsElement>(null),draft=useRef<Draft>({text:"",version:0,dirty:false}),saving=useRef<Promise<void>>(),terminalFlush=useRef<TerminalWriteQueue["flush"]>(),readSequence=useRef(0),operations=useRef(0),menuQuerySeed=useRef(""),initialized=useRef(false),starting=useRef(false),live=useRef(true);
  const view=useBotSessionView(pane.id,work,request),botsEnabled=preferences?.agent_session?.bots_enabled!==false;
  const contextMenu=useContextMenu();
  const currentSession=useRef(session);currentSession.current=session;
  const backgroundStops=useRef(new Map<string,string>());
  async function stopBackgroundTask(input: CodexCommandStopInput | CodexWorkerInterruptInput) {
    const session_id = session.session_id;
    const command = "process_id" in input;
    const target = JSON.stringify([session_id, input.parent_thread_id, input.child_thread_id,
      command ? [input.process_id,input.item_id] : input.turn_id]);
    let operation_key = backgroundStops.current.get(target);
    let result;
    if (!operation_key) {
      operation_key = crypto.randomUUID();
      backgroundStops.current.set(target, operation_key);
      try {
        result = await view.request({ method: command ? "session_background_command_stop" : "session_worker_interrupt", session_id, ...input, operation_key });
      } catch (error) {
        if ((error as Error & {notSent?: boolean}).notSent) {
          backgroundStops.current.delete(target);
          throw error;
        }
      }
    }
    if (!result) {
      try { result = await request({ method: "operation", operation_key }); }
      catch (error) {
        if ((error as Error & {outcomeUnknown?: boolean}).outcomeUnknown) return "pending";
        throw error;
      }
    }
    if (result.session_id && result.session_id !== session_id) throw Error("停止回执不属于当前 Bot 聊天。");
    const status = (command ? result.result?.command_stop_state : result.result?.interrupt_state) ?? "pending";
    if (status !== "pending" && status !== "running") backgroundStops.current.delete(target);
    return status;
  }
  const interruptWorker=(input:CodexWorkerInterruptInput):Promise<CodexWorkerInterruptState>=>stopBackgroundTask(input);
  const stopBackgroundCommand=(input:CodexCommandStopInput):Promise<CodexCommandStopResult>=>stopBackgroundTask(input);
  const perform=async<T,>(operation:()=>Promise<T>)=>{operations.current++;setWorking(true);try{return await operation();}finally{operations.current--;if(live.current)setWorking(operations.current>0);}};
  async function saveDraft():Promise<void>{
    await attachmentFlush.current?.();
    if(saving.current){await saving.current;if(draft.current.dirty)return saveDraft();return;}
    const current=draft.current;if(!current.dirty||!current.id)return;
    const attempt=current.attempt?.version===current.version?current.attempt:{version:current.version,input:{method:"session_draft",session_id:current.id,generation:current.generation,data:current.text,...(current.skills!==undefined?{skill_refs:current.skills}:{}),...(session?.capabilities?.attachments||session?.gui_attachments?.length?{attachments:current.attachments??[]}:{}),operation_key:crypto.randomUUID()}};current.attempt=attempt;
    const pending=view.request(attempt.input).then(()=>{if(draft.current.id===current.id&&draft.current.version===attempt.version)draft.current.dirty=false;});saving.current=pending;
    try{await pending;}finally{if(saving.current===pending)saving.current=undefined;}
  }
  function changeDraft(text: string, refs?: AgentSkillRef[]) {
    const skills = session.client === "codex" ? skillsInText(text, refs ?? draft.current.skills ?? []) : undefined;
    draft.current = {...draft.current, text, skills, version: draft.current.version + 1, dirty: true};
    setMessage(text);
    setDraftSkills(skills ?? []);
  }
  const flush=async(terminalScope?:"input")=>{await terminalFlush.current?.(terminalScope);await saveDraft();await homeFiles.flush();};
  const readSession=async(id:string)=>{
    const initial={id:draft.current.id,version:draft.current.version},ticket=++readSequence.current,value=await view.request({method:"session_read",session_id:id,format:"conversation",limit:12000});
    if(value.bot_ref?.bot_id!==selected.bot_ref.bot_id)throw Error("原聊天不属于当前Bot。");
    let saved=value.draft??"";if(value.draft_read){let offset=0;for(let page=0;page<32;page++){if(ticket!==readSequence.current||!live.current)return value;const part=await view.request({method:"session_draft_read",session_id:id,generation:value.generation,expected_draft_version:value.draft_version,offset,limit:4000});saved+=part.draft;if(part.next_offset===null)break;offset=part.next_offset;if(page===31)throw Error("草稿超过本次读取范围，原稿保留。");}}
    if(ticket!==readSequence.current||!live.current)return value;
    if(draft.current.id===initial.id&&draft.current.id!==id&&draft.current.version!==initial.version)throw Error("切换期间原草稿已变化，请保存后重新打开聊天。");
    if(draft.current.id!==id){draft.current={id,generation:value.generation,text:saved,skills:value.client==="codex"?value.gui_skill_refs??[]:undefined,attachments:value.gui_attachments??[],version:0,dirty:false};setMessage(saved);setDraftSkills(draft.current.skills??[]);setDraftAttachments(draft.current.attachments??[]);}
    else{draft.current.generation=value.generation;if(!draft.current.dirty&&draft.current.version===initial.version){draft.current.text=saved;draft.current.skills=value.client==="codex"?value.gui_skill_refs??[]:undefined;draft.current.attachments=value.gui_attachments??[];setMessage(saved);setDraftSkills(draft.current.skills??[]);setDraftAttachments(draft.current.attachments??[]);}}
    setSession(value);
    setInteraction(current=>current?.sessionId===id&&current.generation===value.generation?current:undefined);
    return value;
  };
  const open=async(id:string,connect=true,reveal=true)=>{
    if(reveal&&homeFiles.active)await homeFiles.showSession();
    if(id===session?.session_id&&!tabView.closed&&!(connect&&session.thread_id&&session.state==="stopped"))return;
    return perform(async()=>{
    // 目录是异步视图；确切回执由下方Core详情核验Bot身份，不能被旧目录否决。
    await flush();const previous=draft.current.id,restore=await view.bind(id);
    try{const value=await readSession(id);if(connect&&botsEnabled&&selected.bot.status==="active"&&(value.surface==="gui"||value.client==="codex")&&value.thread_id&&value.state==="stopped"&&value.bot_ref?.bot_id===selected.bot_ref.bot_id){await view.request({method:"session_restore",session_id:id,generation:value.generation,operation_key:crypto.randomUUID()});await readSession(id);}}
    catch(error){await restore();if(previous&&previous!==id)await readSession(previous);throw error;}
    if(innerWidth<760)onNavigation(false);
    });
  };
  const tabView=useExecutionTabs(scope+":"+pane.id,session?.session_id,flush,open,id=>sessions.some(item=>item.session_id===id),scope,async()=>{await view.release();},homeId?[homeId]:[]);
  const history=useAgentSessionHistory({read:async()=>{const rows=await onSessionsChanged();if(!rows)throw Error("原Bot目录已切换，请重新打开会话历史。");return rows;},open:async id=>{await flush();await pane.select(id);}},session?.session_id,session?.client??selected.bot.config.execution.provider_id,selected.bot.config.name,workspaceVisible&&pane.visible);
  const visible=tabView.closed?undefined:session?.session_id;
  const focus=()=>requestAnimationFrame(()=>[...host.current?.querySelectorAll<HTMLElement>('.execution-tab-rename,.bot-workspace-document textarea,.bot-home-preview,.agent-chat-find input,.codex-terminal-search input,.agent-session-closed button,.execution-pane-landing input,.xterm-helper-textarea,.agent-prompt-editor')??[]].find(node=>node.checkVisibility({visibilityProperty:true}))?.focus({preventScroll:true}));
  const rename=(item:ExecutionSessionItem)=>{const row=sessions.find(row=>row.session_id===item.session_id);if(!row||row.is_home||working)return;setRenaming({id:row.session_id,text:row.title,revision:row.chat_revision,busy:false,operation_key:crypto.randomUUID()});};
  const saveName=async(blur=false)=>{
    const fixed=renaming;if(!fixed||fixed.busy||starting.current)return;if(!fixed.text.trim()){if(blur)setRenaming(undefined);return;}
    setRenaming({...fixed,busy:true});starting.current=true;
    try{await request({method:"session_rename",session_id:fixed.id,expected_chat_revision:fixed.revision,title:fixed.text,operation_key:fixed.operation_key});await onSessionsChanged();setRenaming(undefined);focus();}
    catch(error){setRenaming({...fixed,busy:false,error:(error as Error).message});notify((error as Error).message);}finally{starting.current=false;}
  };
  const sessionCall=(method:string,input:Record<string,unknown>={})=>perform(async()=>{
    if(["session_start","session_restore"].includes(method))await flush();
    const id=session.session_id;
    try{
      const value=await view.request({method,session_id:id,generation:session.generation,operation_key:crypto.randomUUID(),...input});
      await readSession(id);
      if(method==="session_send")await onSessionsChanged();
      return value;
    }catch(error){
      if(method==="session_send")await readSession(id).catch(()=>{});
      throw error;
    }
  });
  const sendDraft=async()=>{
    try{
      await flush();
      const sent={...draft.current};
      await sessionCall("session_send",{data:sent.text,...(sent.skills!==undefined?{skill_refs:sent.skills}:{}),...(sent.attachments?.length?{attachments:sent.attachments}:{})});
      if(!(sent.attachments?.length&&session.capabilities?.attachment_images_only)&&draft.current.id===sent.id&&draft.current.version===sent.version){
        draft.current={...draft.current,text:"",skills:session.client==="codex"?[]:undefined,attachments:[],dirty:false,attempt:undefined};
        setMessage("");setDraftSkills([]);setDraftAttachments([]);
      }
    }catch(error){
      if(!(error as {outcomeUnknown?:boolean}).outcomeUnknown)notify((error as Error).message);
    }
  };
  const requestSequence=useRef(0);
  const showRequest=(item:any)=>{
    if(!session)return;
    const sequence=++requestSequence.current;
    void view.request({method:"session_interaction",session_id:session.session_id,generation:session.generation,request_id:String(item.id)}).then(value=>{
      const current=currentSession.current;
      if(sequence===requestSequence.current&&current?.session_id===session.session_id&&current?.generation===session.generation)
        setInteraction({sessionId:session.session_id,generation:session.generation,request:value.request});
    }).catch(error=>notify(error.message));
  };
  async function sendQuickPrompt(id: string, prompt: string) {
    const version = draft.current.version;
    if (draft.current.id !== id || draft.current.dirty || draft.current.text !== prompt)
      throw Error("旁支聊天的草稿已变化，请核对后发送。");
    const fixed = await view.request({method:"session_read",session_id:id,format:"conversation",limit:12000});
    if (!live.current || draft.current.id !== id || draft.current.version !== version ||
        fixed.surface !== "gui" || fixed.state !== "ready" || !fixed.thread_id)
      throw Error("旁支聊天尚未就绪，提示词保存在原草稿。");
    await view.request({method:"session_send",session_id:id,generation:fixed.generation,
      data:prompt,operation_key:crypto.randomUUID()});
    await readSession(id);
    await onSessionsChanged();
  }
  const placeDraft=async(id:string,ask:string,key:string)=>perform(async()=>{
    if(id!==homeId||typeof ask!=="string"||!ask)throw Error("原主聊天已变化，建议仍可恢复。");
    await flush();await tabView.open(id,false);const value=await readSession(id),localVersion=draft.current.version;
    if(!live.current||draft.current.id!==id||draft.current.dirty)throw Error("原草稿正在修改，没有放入旧建议。");
    const original=draft.current.text;
    if(!original.includes(ask)){
      const text=original?original+"\n\n"+ask:ask;
      await view.request({method:"session_draft",session_id:id,generation:value.generation,expected_draft_version:value.draft_version,data:text,operation_key:key+"-draft-"+value.draft_version});
      if(!live.current||draft.current.id!==id||draft.current.version!==localVersion||draft.current.dirty)throw Error("放入期间草稿已变化，建议仍可继续放入。");
      await readSession(id);
    }
    if(!draft.current.text.includes(ask))throw Error("原草稿已变化，请核对后继续放入建议。");
    focus();
  });
  const canExecute=botsEnabled&&selected.bot.status==="active"&&session?.bot_ref?.bot_id===selected.bot_ref.bot_id;
  const quickPromptEngine = selected.bot.config.execution.provider_id;
  const quickCommands = canExecute && !working && !pane.moving && !session?.read_error
    ? quickCommandsForWork(terminalQuickCommands(preferences), work) : [];
  const quickPrompts = engines.some(engine=>engine.id===quickPromptEngine&&engine.available&&engine.chat)
    ? quickCommands.filter((command):command is AgentQuickPrompt=>command.action==="agent-prompt"&&command.client===quickPromptEngine)
    : [];
  const shellCommands = engines.some(engine=>engine.id==="shell"&&engine.available)
    ? quickCommands.filter(command=>command.action===undefined) : [];
  const quickCommandLabel = shellCommands.length ? "运行快捷命令" : "运行快捷提示词";
  const quickCommandItems = (): ContextMenuItem[] => {
    const fixed = session;
    const check = () => {
      const current = currentSession.current;
      if (!live.current || current?.session_id!==fixed?.session_id || current?.generation!==fixed?.generation)
        throw Error("原 Bot 聊天已变化，请重新打开菜单。");
    };
    return [
      ...quickPrompts.map(command=>({
        id:command.id,label:command.label,icon:"comment" as const,
        action:()=>onQuickPrompt(command,check),
      })),
      ...shellCommands.map(command=>({
        id:command.id,label:command.label,icon:"terminal" as const,
        action:()=>perform(async()=>{
          await beforeResult();
          check();
          const opened = await view.request({method:"shell_quick_command", session_id:fixed.session_id,
            generation:fixed.generation, quick_command:command});
          check();
          await onShellOpened(opened.session_id);
          if (opened.error) notify(opened.error);
        }),
      })),
    ];
  };
  const openQuickCommands = (event: React.MouseEvent) =>
    contextMenu(event,quickCommandLabel,quickCommandItems(),{onError:error=>notify(error.message)});
  const appendChatDraft = session?.surface === "gui" && canExecute && !working && !session.read_error
    ? async (quote: string) => {
      const text = draft.current.text;
      changeDraft(text ? text + "\n\n" + quote : quote);
      await saveDraft();
    }
    : session?.surface === "tui" && terminalAcceptsQuote(session.client) && session.thread_id &&
      session.terminal_connected && canExecute && !working && !session.read_error
    ? async (quote: string) => {
      await terminalFlush.current?.("input");
      await view.request({method:"session_paste", session_id:session.session_id, generation:session.generation,
        terminal_quote_thread_id:session.thread_id, operation_key:crypto.randomUUID(), data:quote});
    }
    : undefined;
  const chatTabs = () => tabView.closed || !botsEnabled || selected.bot.status !== "active" ? [] :
    tabView.ids.filter(id => !pane.assigned(id)).flatMap(id => {
      const row = sessions.find(item => item.session_id === id);
      const surface = id === visible ? session.surface : row?.surface;
      return row && (surface === "gui" || surface === "tui" && terminalAcceptsQuote(row.client)) ? [{...row,surface}] : [];
    });
  async function readChat(id: string) {
    const value = await request({method:"session_read",session_id:id,limit:1});
    if (!live.current || value.bot_ref?.bot_id !== selected.bot_ref.bot_id) throw Error("目标聊天已变化，请重新选择。");
    return value;
  }
  useLayoutEffect(()=>{
    const handle:BotPaneHandle={placeDraft,sendQuickPrompt,appendChatDraft,chatTabs,readChat,newChatDraft:canExecute&&!working&&engines.some(engine=>engine.available&&engine.chat)?readQuote=>onNew("side",undefined,undefined,readQuote):undefined,previews:homeFiles.transfer,pendingSessionId:!session&&!tabView.closed?pane.initialSessionId:undefined,snapshot:session??{state:"idle",messages:[],updated_at:"",surface:"gui",client:selected.bot.config.execution.provider_id,title:"空窗格"},visibleSessionId:visible,open:(id,connect)=>tabView.open(id,connect),navigate:id=>pane.select(id),detach:async id=>{const restore=await tabView.detach(id);if(id===visible&&tabView.ids.filter(other=>other!==id&&sessions.some(row=>row.session_id===other)).length===0){++readSequence.current;setSession(undefined);draft.current={text:"",version:0,dirty:false};setMessage("");}return restore;},tabIds:()=>tabView.ids.filter(id=>sessions.some(row=>row.session_id===id)),closeTab:async()=>{if(homeFiles.active)await homeFiles.closeCurrent();else if(visible)await tabView.close(visible);},rename:()=>{const row=sessions.find(row=>row.session_id===visible);if(row)rename(row);},flush,focus,hasUnsaved:()=>false,canClose:async()=>{await flush();return true;},start:async id=>perform(async()=>{await flush();const value=await readSession(id);if(!["idle","stopped"].includes(value.state))return;await view.request({method:"session_start",session_id:id,generation:value.generation,operation_key:crypto.randomUUID()});await readSession(id);focus();}),showRequest,openHomeFile:async path=>{await flush("input");await homeFiles.open(path);}};
    pane.register(handle);onRegister(handle);if(pane.active)onCurrent(tabView.closed?undefined:session);
  });
  useEffect(()=>{
    if(initialized.current)return;initialized.current=true;
    if(pane.initialLaunch){onNew("side",pane.initialLaunch.client,fixedBotExecution(pane.initialLaunch,"tui"));return;}
    const id=pane.initialSessionId??(ensureHome||!pane.initiallyEmpty?initialSessionId??homeId:undefined);
    if(ensureHome&&homeId)tabView.include(homeId);
    if(id&&!pane.assigned(id))void open(id,false,false).catch(error=>{if(live.current)notify(error.message);});
  },[]);
  useEffect(()=>{if(ensureHome&&homeId)tabView.include(homeId);},[ensureHome,homeId]);
  useLayoutEffect(()=>{
    if(!newMenuOpen)return;
    const place=()=>{const anchor=menu.current?.querySelector("summary")?.getBoundingClientRect(),panel=menu.current?.querySelector<HTMLElement>('[role="menu"]');if(!anchor||!panel)return;const width=Math.min(288,innerWidth-16),height=panel.getBoundingClientRect().height;setMenuPosition({width,left:Math.max(8,Math.min(anchor.left,innerWidth-width-8)),top:Math.max(8,Math.min(anchor.bottom+6,innerHeight-height-8))});};
    place();const observer=new ResizeObserver(place);observer.observe(menu.current!.querySelector('[role="menu"]')!);window.addEventListener("resize",place);return()=>{observer.disconnect();window.removeEventListener("resize",place);};
  },[newMenuOpen]);
  useEffect(()=>{live.current=true;return()=>{live.current=false;++readSequence.current;onUnregister();};},[]);
  useEffect(()=>{if(working||!draft.current.dirty)return;const timer=setTimeout(()=>void saveDraft().catch(error=>notify(error.message)),180);return()=>clearTimeout(timer);},[message,draftAttachments,working]);
  const wasVisible=useRef(workspaceVisible&&pane.visible);
  useEffect(()=>{
    const visible=workspaceVisible&&pane.visible,becameVisible=visible&&!wasVisible.current;wasVisible.current=visible;
    if(!session||session.surface!=="gui"||!visible)return;
    const id=session.session_id;let active=true,reading=false,again=false;
    const refresh=async()=>{
      if(reading){again=true;return;}reading=true;
      try{do{
        again=false;if(!active)return;
        const value=await view.request({method:"session_read",session_id:id,format:"conversation",limit:12000});if(!active)return;
        if(value.bot_ref?.bot_id!==selected.bot_ref.bot_id)throw Error("原聊天不属于当前Bot。");
        setSession((current:any)=>current?.session_id===id&&(current.generation??0)<=value.generation?value:current);
      }while(active&&again);}
      catch(error){if(active)notify((error as Error).message);}finally{reading=false;}
    };
    // 事项回复由原无窗口宿主执行；空闲聊天也须接收活动，随后沿原状态轮询。
    const release=desktop.onAgentSession(event=>{if(event.type==="bots/activity"&&event.bot_id===selected.bot_ref.bot_id&&event.kind==="items")void refresh();});
    if(becameVisible&&(session.read_error||session.state!=="running"&&session.thread_goal?.status!=="active"))void refresh();
    return()=>{active=false;release();};
  },[selected.bot_ref.bot_id,session?.session_id,session?.surface,workspaceVisible,pane.visible]);
  const observingWorkers=workspaceVisible&&pane.visible&&!!session?.workers?.some((worker:CodexWorker)=>worker.waiting||worker.state==="pendingInit"||worker.state==="running");
  useEffect(()=>{
    const running=session?.state==="running"||session?.thread_goal?.status==="active",watchMcp=mcpVisible&&workspaceVisible&&pane.visible;
    if(!workspaceVisible||!pane.visible||!session||session.surface!=="gui"||!running&&!watchMcp&&!observingWorkers||session.read_error)return;
    const id=session.session_id,started=Date.now();let active=true,timer:ReturnType<typeof setTimeout>,delay=2000;
    // 无窗口宿主不推送通知；面板可见时仅读会话投影，MCP目录仍按修订变化读取。
    const poll=async()=>{try{const value=await view.request({method:"session_read",session_id:id,format:"conversation",limit:12000});if(!active)return;
      if(value.bot_ref?.bot_id!==selected.bot_ref.bot_id||value.session_id!==id||value.generation<session.generation)throw Error("聊天身份或输入代次已变化。");
      setSession((current:any)=>current?.session_id===id&&(current.generation??0)<=value.generation?value:current);
      if(value.capabilities?.attachment_images_only&&Number.isSafeInteger(value.draft_version)&&value.draft_version>(session.draft_version??0)&&draft.current.id===id&&!draft.current.dirty)await readSession(id);
      if(value.state!==session.state||value.thread_goal?.status!==session.thread_goal?.status)await onSessionsChanged();}catch{if(active)setSession((current:any)=>current?.session_id===id?{...current,read_error:true}:current);return;}if(active&&(running||observingWorkers||Date.now()-started<300000)){timer=setTimeout(()=>void poll(),running?500:delay);delay=Math.min(15000,delay*1.5);}};
    void poll();return()=>{active=false;clearTimeout(timer);};
  },[selected.bot_ref.bot_id,session?.session_id,session?.generation,session?.surface,session?.state,session?.thread_goal?.status,session?.read_error,mcpVisible,observingWorkers,workspaceVisible,pane.visible]);
  const updateTerminalStatus: React.ComponentProps<typeof BotTerminal>["onStatus"] = ({session_id,generation}, next)=>{
    setSession((current:any)=> current?.session_id===session_id && current.generation===generation &&
      (current.state!==next.state || current.terminal_connected!==next.terminal_connected ||
        current.terminal_quote_ready!==next.terminal_quote_ready ||
        (current.terminal_waiting===true)!==next.terminal_waiting ||
        JSON.stringify(current.terminal_observation)!==JSON.stringify(next.terminal_observation)) ? {...current, ...next} : current);
  };
  const currentConfig=session?.bot_ref?.revision===selected.bot_ref.revision&&session?.bot_ref?.sha256===selected.bot_ref.sha256;
  const persona=session?.bot_context??selected.bot.config;
  const observedTerminal = session?.terminal_connected ? session.terminal_observation : undefined;
  const showTerminalObservation = session && !session.terminal_waiting && !session.conversation_cleared && !session.turn_id;
  const terminalStatus = session?.terminal_waiting ? "需要你答复" : session?.conversation_cleared ? "新上下文" :
    botSessionStatus[session?.state] ?? session?.state ?? "";
  const requests=[...(session?.external?.approvals??[]),...(session?.external?.questions??[]),...(session?.external?.elicitations??[]),...(session?.requests??[])];
  const interaction=selectedInteraction?.sessionId===session?.session_id&&selectedInteraction?.generation===session?.generation&&
    requests.some(item=>String(item.id)===String(selectedInteraction?.request.id))?selectedInteraction?.request:undefined;
  const chat:SessionSnapshot=session?{...session,messages:session.conversation?.messages??[],tools:session.conversation?.tools??[],requests:[],external:undefined}:{state:"idle",messages:[],updated_at:""};
  const readResults=(current:SessionSnapshot)=>desktop.agentSession("runtime_results",{domain:"bots",session_id:current.session_id,generation:current.generation,bot_ref:session.bot_ref,...(work?{work_ref:work}:{scope:"library"})});
  const pending=<>{session?.conversation?.complete===false&&<p className="agent-chat-progress" role="status">这里显示有界会话记录，完整文字可沿原会话读取。</p>}{requests.map((item:any)=><button type="button" className="bot-pending-request" key={item.id}
    onMouseDown={event=>event.preventDefault()} onClick={event=>{showRequest(item);event.currentTarget.focus({preventScroll:true});}}>
    {item.title??"查看待答请求"}<Icon name="chevron" size={12}/>
  </button>)}<fieldset disabled={working||!canExecute} className="external-bot-interaction">
    {interaction?.questions&&<ExternalQuestionForm key={interaction.id} request={interaction} answer={answers=>sessionCall("session_answer",{request_id:interaction.id,answers})} error={notify}/>}
    {interaction?.options&&<ExternalApprovalActions key={JSON.stringify([session.session_id,session.generation,interaction.id])} client={session.client} busy={working} options={interaction.options} answer={input=>void sessionCall("session_approve",{approval_id:interaction.id,...input}).catch(error=>notify(error.message))}/>}
    {interaction?.mode&&<ExternalElicitationForm request={interaction} respond={response=>sessionCall("session_respond",{request_id:interaction.id,request_revision:interaction.revision,response})} open={()=>desktop.agentSession("open_link",{url:interaction.url})} error={notify}/>}
    {interaction?.method&&session&&<CodexRequest key={JSON.stringify([session.session_id,session.generation,interaction.id])} request={interaction} busy={working||!canExecute} notify={notify}
      attachmentClient={session.client==="codex"?input=>{const {method,...fields}=input;return view.request({method:"session_attachment_"+method,session_id:session.session_id,generation:session.generation,...fields});}:undefined}
      onAnswer={response=>void sessionCall("session_respond",{request_id:String(interaction.id),request_revision:0,response}).catch(error=>notify(error.message))}/>}
  </fieldset></>;
  const moveItems=(item:ExecutionSessionItem):ContextMenuItem[]=>[
    {id:"rename",label:"重命名",disabled:working||item.session_id===homeId,action:()=>rename(item)},
    ...(["right","left","down","up"] as const).map((direction,index)=>({id:"move-"+direction,label:["移动到右侧新分屏","移动到左侧新分屏","移动到下方新分屏","移动到上方新分屏"][index],disabled:working||pane.moving||item.session_id===homeId,action:()=>pane.onMove(item.session_id,direction)})),
    ...pane.targets.map(target=>({id:"move-"+target.id,label:"移动到 "+target.title,disabled:working||pane.moving||item.session_id===homeId,action:()=>pane.onMoveTo(item.session_id,target.id)}))
  ];
  const newMenu=<details ref={menu} className="popover-menu bot-new-chat-menu" onToggle={event=>{setNewMenuOpen(event.currentTarget.open);if(event.currentTarget.open){setQuery(menuQuerySeed.current);menuQuerySeed.current="";requestAnimationFrame(()=>menu.current?.querySelector<HTMLInputElement>("input")?.focus());}}}><summary aria-label="新建聊天" title="新建聊天" aria-haspopup="menu" aria-expanded={newMenuOpen} onKeyDown={event=>{if(!newMenuOpen&&!working&&botsEnabled&&selected.bot.status==="active"&&!event.nativeEvent.isComposing&&event.nativeEvent.keyCode!==229&&!event.metaKey&&!event.ctrlKey&&!event.altKey&&(event.key==="ArrowDown"||event.key.length===1&&/\S/.test(event.key))){event.preventDefault();menuQuerySeed.current=event.key==="ArrowDown"?"":event.key;menu.current!.open=true;}}} aria-disabled={!botsEnabled||selected.bot.status!=="active"||working} onClick={event=>{if(!botsEnabled||selected.bot.status!=="active"||working)event.preventDefault();}}><Icon name="plus" size={16}/></summary><div className="menu-panel" style={menuPosition} role="menu" aria-label="新建 Bot 聊天" onKeyDown={event=>{
    if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229)return;
    const search=menu.current?.querySelector<HTMLInputElement>("input"),items=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')],inSearch=event.target===search;
    if(event.key==="Escape"){event.preventDefault();event.stopPropagation();menu.current!.open=false;menu.current?.querySelector<HTMLElement>("summary")?.focus();}
    else if(items.length&&(["ArrowDown","ArrowUp"].includes(event.key)||!inSearch&&["Home","End"].includes(event.key))){event.preventDefault();event.stopPropagation();const index=items.indexOf(event.target as HTMLButtonElement),next=event.key==="Home"?0:event.key==="End"?items.length-1:index<0?(event.key==="ArrowUp"?items.length-1:0):(index+(event.key==="ArrowDown"?1:-1)+items.length)%items.length;items[next].focus();}
    else if(inSearch&&event.key==="Enter"&&!event.metaKey&&!event.ctrlKey){event.preventDefault();items[0]?.click();}
    else if(!inSearch&&event.key.length===1&&!event.metaKey&&!event.ctrlKey&&!event.altKey){event.preventDefault();setQuery(value=>value+event.key);search?.focus();}
  }}>
    <input aria-label="搜索聊天引擎" placeholder="搜索…" value={query} onChange={event=>setQuery(event.target.value)}/>
    {(!query||"新的主聊天".includes(query))&&<button role="menuitem" onClick={()=>{menu.current!.open=false;onNew("home");}}><Icon name="house" size={14}/><span>新的主聊天</span><small>重新开始</small></button>}
    <hr/><p>与 {selected.bot.config.name} 的旁支聊天</p>{engines.filter(engine=>engine.id!=="shell"&&(!query||[engine.name,engine.id].some(text=>text.toLowerCase().includes(query.toLowerCase())))).map(engine=><button role="menuitem" key={engine.id} disabled={!engine.available} onClick={()=>{menu.current!.open=false;onNew("side",engine.id);}}><AgentProviderIcon client={engine.id} size={14}/><span>新建 {engine.name} 聊天</span>{!engine.available&&<small>未安装</small>}</button>)}
  </div></details>;
  const activity = useActivityInbox();
  const panelId="bot-chat-panel-"+pane.id;
  return <BotFileNavigation.Provider value={async target=>{
    if(working||!pane.visible||!workspaceVisible) return;
    await flush("input");
    await homeFiles.open(target.path,target);
  }}><section ref={host} className="bot-main" aria-label="Bot 会话" data-surface={session?.surface??"gui"} data-session-id={visible} data-pane-active={pane.active}>
    <header className="bot-chat-header">
      {!navigationVisible&&<IconButton icon="sidebar" label="展开左侧栏" onClick={()=>onNavigation(true)}/>}
      <ExecutionTabs preview={homeFiles.navigation} view={tabView} onClosePane={pane.split?pane.onClose:undefined} tabOrder={preferences.agent_session?.ctrl_tab_order} notify={notify} identity={<span className="bot-avatar">{Array.from(String(selected.bot.config.name))[0]}</span>} label="Bot 聊天" panelId={panelId} items={tabView.ids.flatMap(id=>{const row=sessions.find(row=>row.session_id===id);return row?[row]:[];})} activeId={homeFiles.active?undefined:visible} disabled={working||pane.moving} onSelect={id=>pane.select(id)} onClose={id=>void tabView.close(id).catch(error=>notify(error.message))} onNew={()=>onNew("home")} newControl={<>{newMenu}{(quickPrompts.length>0||shellCommands.length>0)&&<IconButton icon="zap" label={quickCommandLabel} onClick={openQuickCommands}/>}</>} owner={pane.id} dragScope={scope} onDrop={pane.onDrop} onRename={rename} menuItems={item=>({leading:moveItems(item)})} renaming={renaming?{...renaming,onChange:text=>setRenaming({...renaming,text,error:undefined,operation_key:crypto.randomUUID()}),onSave:blur=>void saveName(blur),onCancel:()=>{setRenaming(undefined);focus();}}:undefined}/>
      <div className="bot-chat-actions">
        {pane.active&&!navigationVisible&&!activity?.open&&<ActivityInboxButton/>}
        {session?.surface==="tui"&&<><CodexResults snapshot={chat} compact readResults={readResults} beforeOpen={beforeResult} disabled={working||tabView.closed}/><div className="bot-terminal-tools" ref={setTerminalTools}/></>}
        <IconButton icon="split-right" label="向右分屏" disabled={working} onClick={()=>pane.onSplit("right")}/>
        <details className="popover-menu"><summary aria-label="聊天操作" title="聊天操作"><Icon name="more"/></summary><div className="menu-panel" onClick={event=>{if((event.target as HTMLElement).closest("button"))event.currentTarget.closest("details")!.open=false;}}>
          <button onClick={onSettings}>Bot 设置</button><button disabled={working} onClick={()=>pane.onSplit("right")}>向右分屏</button><button disabled={working} onClick={()=>pane.onSplit("down")}>向下分屏</button>
          {pane.split&&<><button onClick={pane.onExpand}>{pane.expanded?"还原窗格":"展开当前窗格"}</button><button onClick={pane.onEqualize}>平均分配窗格</button><button disabled={working} onClick={pane.onClose}>关闭窗格</button></>}
          {session&&<><button disabled={working} onClick={()=>void readSession(session.session_id).catch(error=>notify(error.message))}>读取进展</button><button disabled={working} onClick={()=>void sessionCall("session_interrupt").catch(error=>notify(error.message))}>中断</button><button disabled={working} onClick={()=>void sessionCall("session_stop").catch(error=>notify(error.message))}>停止</button></>}
          <button onClick={onClose}>关闭外部工作面</button>
        </div></details><IconButton icon="inspector" label="切换 Bot 详情" aria-pressed={inspector} onClick={onInspector}/>
      </div>
    </header>
    <div id={panelId} className="bot-chat-panel" role="tabpanel" aria-labelledby={!homeFiles.active&&visible?"execution-tab-"+visible:undefined} aria-label={homeFiles.active??(!visible?"Bot 聊天内容":undefined)}>
      {homeFiles.body}
      <div className="bot-chat-session-content" hidden={!!homeFiles.active}>
      {session?<><div className="agent-session-view" hidden={tabView.closed}>
        {!canExecute&&<div className="bot-session-notice" role="status"><span>{botsEnabled?"Bot已停用或归档，原聊天、草稿和停止入口保留。":"Bots已在本机设置中停用，原聊天、草稿和停止入口保留。"}</span></div>}
        {canExecute&&!currentConfig&&<div className="bot-session-notice" role="status"><span>此聊天继续使用原配置。</span><button disabled={working} onClick={()=>onNew("home")}>使用新配置聊天</button></div>}
        {["idle","stopped"].includes(session.state)&&canExecute&&<div className="bot-session-notice"><button disabled={working} onClick={()=>void sessionCall("session_start").catch(error=>notify(error.message))}>连接原会话</button></div>}
        {session.surface==="tui"&&message&&terminalAcceptsQuote(session.client)&&
          <TerminalDraftActions key={session.session_id+":"+session.draft_version} ready={session.state==="ready"&&!!session.thread_id&&!!session.terminal_connected&&
            (session.client!=="codex"||session.terminal_quote_ready===true)}
            busy={working||!canExecute||!!session.read_error} notify={notify}
            place={async()=>{
              await terminalFlush.current?.("input");
              await view.request({method:"session_paste",session_id:session.session_id,generation:session.generation,
                terminal_quote_thread_id:session.thread_id,operation_key:crypto.randomUUID(),data:message});
              focus();
            }}
            clear={async()=>{await sessionCall("session_draft",{expected_draft_version:session.draft_version,data:""});}}/>}
        {session.surface==="tui"?<><BotTerminal canObserve={view.canObserve} visible={workspaceVisible&&pane.visible&&!tabView.closed&&!homeFiles.active} paneActive={pane.active} chatDraftTargets={pane.chatDraftTargets} onQuickPrompt={quickPrompts.length?onQuickPrompt:undefined} quickPromptClient={quickPromptEngine} onContinue={canExecute&&!working&&engines.some(engine=>engine.available&&(engine.chat||terminalAcceptsQuote(engine.id)))?onContinue:undefined} paneActions={[
          ...executionPaneMenu(pane,working), {id:"session-identity-separator",separator:true},
          ...executionIdentityMenu(pane.id,session,notify),
        ]} key={session.session_id+":"+session.generation} session={session} request={view.request} preferences={preferences} notify={notify} enabled={!!canExecute&&!working&&["ready","running"].includes(session.state)} registerFlush={value=>{terminalFlush.current=value;}} toolbarTarget={terminalTools} onStatus={updateTerminalStatus}/><footer className="agent-session-location"><span><Icon name="terminal" size={12}/>本地{navigator.platform.includes("Mac")?" Mac":"电脑"}</span><TerminalLocation cwd={observedTerminal?.cwd} fallback={persona.name}/><TerminalStatus className="bot-connection-state" observation={showTerminalObservation?observedTerminal:undefined} fallback={terminalStatus}/></footer></>:!tabView.closed&&<AgentChat quickCommandItems={quickCommandItems} key={session.session_id} snapshot={chat} persona={{name:persona.name,subtitle:persona.purpose,icon:<span className="bot-avatar">{Array.from(String(persona.name))[0]}</span>}} history={history.trigger} onMcpVisible={setMcpVisible} paneActive={pane.active} inputVisible={workspaceVisible&&pane.visible&&!homeFiles.active} preferences={preferences} draft={message} skillRefs={draftSkills} attachmentRefs={draftAttachments} attachmentClient={session.client==="codex"||session.capabilities?.attachments||chat.messages.some(message=>message.attachments?.length)||draftAttachments.length?input=>{const {method,...fields}=input;return view.request({method:"session_attachment_"+method,session_id:session.session_id,generation:session.generation,...fields});}:undefined} onAttachments={attachments=>{draft.current={...draft.current,attachments,version:draft.current.version+1,dirty:true};setDraftAttachments(attachments);}} registerAttachmentFlush={flush=>{attachmentFlush.current=flush;}} interruptWorker={session.client==="codex"?interruptWorker:undefined} readBackgroundCommands={session.client==="codex"?input=>view.request({method:"session_background_commands",session_id:session.session_id,...input}):undefined} stopBackgroundCommand={session.client==="codex"?stopBackgroundCommand:undefined} readWorkerRequests={session.client==="codex"?input=>view.request({method:"session_worker_requests",session_id:session.session_id,...input}):undefined} respondWorker={session.client==="codex"?input=>sessionCall("session_worker_respond",input):undefined} readWorkerHistory={session.client==="codex"?input=>view.request({method:"session_worker_history",session_id:session.session_id,...input}):undefined} readSkills={session.client==="codex"&&session.thread_id?input=>view.request({method:"session_commands",session_id:session.session_id,generation:session.generation,...input}):undefined} busy={working||!canExecute||session.read_error} controls={pending} awaiting={requests.length>0} commands={session.external?.command_catalog} readAccountUsage={session.client==="codex"?()=>view.request({method:"session_account_usage",
          session_id:session.session_id,generation:session.generation,thread_id:session.thread_id}):undefined}
        redeemAccountReset={session.client==="codex"?token=>view.request({method:"session_account_reset",
          session_id:session.session_id,generation:session.generation,thread_id:session.thread_id,token}):undefined}
        mcpClient={session.client==="codex"?{
          read:()=>view.request({method:"session_mcp",session_id:session.session_id,generation:session.generation}),
          act:async input=>{const value=await sessionCall("session_mcp_action",input);return value.result?.mcp_operation??value.mcp_operation??{operation_key:input.operation_key,state:value.state,error:value.error?.message};},
          recover:async operation_key=>{const value=await request({method:"operation",operation_key});await readSession(session.session_id);return value.result?.mcp_operation??{operation_key,state:value.state==="succeeded"?"accepted":value.state,error:value.error?.message};},
          login:operation_key=>view.request({method:"session_mcp_login",session_id:session.session_id,generation:session.generation,operation_key}),
        }:undefined} onCommandRecover={async operation_key=>{await flush();const id=session.session_id,result=await request({method:"operation",operation_key});if(result.state!=="succeeded"||result.session_id!==id)throw Error("原命令结果仍待核对，没有重新发送。");await readSession(id);}} onCommand={async command=>{await flush();const sent={...draft.current};await sessionCall("session_command",command);if(session.client!=="codex"&&draft.current.id===sent.id&&draft.current.version===sent.version){draft.current={...draft.current,text:"",skills:session.client==="codex"?[]:undefined,attachments:[],dirty:false,attempt:undefined};setMessage("");setDraftSkills([]);setDraftAttachments([]);}}} allowAttach={false} readResults={readResults} resultsDisabled={working} inputLabel="发送给助手"
          toolbar={<><CodexResults snapshot={chat} compact readResults={readResults} beforeOpen={beforeResult} disabled={working||tabView.closed}/><AgentChatSettings preferences={preferences} notify={notify}/></>}
          location={<><span><Icon name="terminal" size={12}/>本地{navigator.platform.includes("Mac")?" Mac":"电脑"}</span><span><Icon name="folder" size={12}/>{persona.name}</span><span className="bot-connection-state" role="status">{session.terminal_waiting?"需要你答复":session.conversation_cleared?"新上下文":botSessionStatus[session.state]??session.state}</span></>}
          footer={canExecute&&currentConfig&&sessions.find(row=>row.session_id===session.session_id)?.is_home?<BotExecutionPicker key={selected.bot_ref.bot_id} config={selected.bot.config} engines={engines} disabled={working} compact onSave={onSave} notify={notify}/>:<span className="bot-original-model" title="此聊天的原模型；默认配置用于新聊天。"><AgentProviderIcon client={session.client} size={14}/>{engineTitle(session.client)} {session.model??session.execution?.model_id??"原配置模型"}</span>}
          onDraft={changeDraft} onSave={saveDraft} onSend={sendDraft} onAttach={()=>{}} onRemove={()=>{}} onAnswer={()=>{}} onInterrupt={()=>void sessionCall("session_interrupt").catch(error=>notify(error.message))} notify={notify}/ >}
      </div>{tabView.closed&&<div className="agent-session-closed"><Icon name="comment" size={28}/><h2>打开聊天继续</h2><p>关闭标签后，原会话与后台执行保留。</p><button onClick={()=>void tabView.open(session.session_id,false).catch(error=>notify(error.message))}>重新打开原聊天</button></div>}</>:working?<div className="bot-empty" role="status">正在读取原会话…</div>:<div className="execution-pane-landing"><div className="execution-pane-landing-card"><div className="execution-pane-landing-list"><input aria-label="搜索 Bot 聊天" placeholder="搜索聊天…" value={query} onChange={event=>setQuery(event.target.value)}/><button disabled={!botsEnabled} onClick={()=>onNew("side",selected.bot.config.execution.provider_id)}><Icon name="plus" size={14}/>新建旁支聊天</button>{sessions.filter(row=>!query||row.title.includes(query)).map(row=><button key={row.session_id} onClick={()=>void pane.select(row.session_id).catch(error=>notify(error.message))}><Icon name={row.is_home?"house":row.surface==="tui"?"terminal":"comment"} size={14}/><span>{row.title}</span></button>)}</div></div></div>}
      </div>
    </div>
    {history.dialog}
  </section></BotFileNavigation.Provider>;
}
