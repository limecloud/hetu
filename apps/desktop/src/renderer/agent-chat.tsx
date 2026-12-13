import React,{memo,useEffect,useLayoutEffect,useMemo,useRef,useState} from "react";
import ReactMarkdown,{defaultUrlTransform} from "react-markdown";
import {createPortal} from "react-dom";
import {markdownFileLocation,type TerminalFileLocation} from "./terminal-file-location.ts";
import {BotFileNavigation,TerminalFilePreview} from "./terminal-file-preview.tsx";
import {validBotHomePath} from "../shared/bot-home.ts";
import {ChatDiagram} from "./chat-diagram.tsx";
import {previewPrefix} from "./session-search.ts";
import {promptFenceBreak,promptListBreak,promptTab} from "./prompt-markdown.ts";
import {agentMarkdownPlugins} from "./agent-markdown.ts";
import {remarkChatMath} from "./chat-math.ts";
import katex from "katex";
import {agentPreferences,chatTypography,Icon,SurfaceErrorBoundary,type ContextMenuItem} from "@hetu/workbench-ui";
import type {SessionSnapshot,AgentContextRef} from "../agent-session-contract.ts";
import {CrewMessageCard,useCrewMessages} from "./agent-crew-messages.tsx";
import {sessionTranscript,transcriptToolRuns,shouldSendKey,withCrewMessages} from "../session-transcript.ts";
import {desktop} from "./bridge.ts";
import {CodexRequest} from "./codex-request.tsx";
import {CodexResults,type SessionResultsReader} from "./codex-results.tsx";
import {AgentContextList} from "./agent-context-list.tsx";
import "./agent-chat.css";
import {CodexAccountUsageDialog} from "./codex-account-usage-dialog.tsx";
import type {CodexAccountResetResult,CodexAccountUsage} from "../shared/codex-account-usage.ts";
import {ExternalSessionControls} from "./external-session-controls.tsx";
import {externalProviders} from "../shared/external-ai.ts";
import {AgentModelControl} from "./agent-model-control.tsx";
import {AgentToolRun} from "./agent-tool-run.tsx";
import {AgentWorkerDock} from "./agent-worker-dock.tsx";
import {useBackgroundCommands} from "./agent-background-commands.tsx";
import type {CodexBackgroundCommandList,CodexCommandScope,CodexCommandStopInput,CodexCommandStopResult} from "../shared/codex-background-commands.ts";
import {AgentWorkerSheet} from "./agent-worker-sheet.tsx";
import type {CodexWorker, CodexWorkerHistoryInput, CodexWorkerHistoryPage, CodexWorkerInterruptInput, CodexWorkerInterruptState, CodexWorkerRequest, CodexWorkerRequestsInput, CodexWorkerRespondInput} from "../shared/codex-workers.ts";
import {useAgentChatFind} from "./agent-chat-find.tsx";
import {QueuedMessages,type QueueAction} from "./agent-queued-messages.tsx";
import {useAgentComposer,type ComposerCommand,type ComposerCatalog} from "./agent-composer.tsx";
import {AgentModelPickerRequests,type AgentModelPickerRequest} from "./agent-launch-picker.tsx";
import {useAgentComposerFocus,useAgentComposerRevealFocus} from "./agent-composer-focus.ts";
import type {ExternalCommandCatalog} from "../shared/external-command.ts";
import {useAgentSkills,type ReadAgentSkills} from "./agent-skills.ts";
import type {AgentSkillRef} from "../shared/agent-skills.ts";
import {AgentPromptEditor} from "./agent-prompt-editor.tsx";
import type {AgentPromptInput} from "./agent-prompt-input.ts";
import {CODEX_COMMAND_REVISION,codexComposerCommands} from "../shared/codex-conversation.ts";
import {AgentGoalBanner} from "./agent-goal-banner.tsx";
import {AgentMcpTray} from "./agent-mcp-tray.tsx";
import type {AgentMcpClient} from "../shared/agent-mcp.ts";
import {useSessionView} from "./session-view.tsx";
import type {AgentHistoryTrigger} from "./agent-session-history.tsx";
import {forkableMessages} from "../shared/agent-fork.ts";
import {useAgentFork,type AgentForkClient} from "./agent-fork.tsx";
import {AgentChatEmpty,type AgentChatPersona} from "./agent-chat-empty.tsx";
import {AgentChatRail,type AgentChatRailItem} from "./agent-chat-rail.tsx";
import {useComposerAttachments,AttachmentChips,type AttachmentClient} from "./composer-attachments.tsx";
import type {SessionAttachment} from "../shared/session-attachments.ts";

type View={count:number;key?:string;end?:string;offset:number;bottom:boolean};
const views=new Map<string,View>();
const goalModes=new Map<string,boolean>();
const PAGE=60,MAX_WINDOW=240;
async function copy(text:string,notify:(message:string)=>void){try{await desktop.copy(text);notify("已复制");}catch(error){notify((error as Error).message);}}
const MessageNotify=React.createContext<(message:string)=>void>(()=>{});
function MessageLink({href,children}:{href?:string;children?:React.ReactNode}){
 const notify=React.useContext(MessageNotify),navigate=React.useContext(BotFileNavigation);
 const [preview,setPreview]=useState<TerminalFileLocation>();
 const trigger=useRef<HTMLButtonElement>(null);
 if(href&&/^https?:\/\//i.test(href))return <a href={href} onClick={event=>{event.preventDefault();void desktop.agentSession("open_link",{url:href}).catch(error=>notify(error.message));}}>{children}</a>;
 const target=href&&markdownFileLocation(href);
 if(!target)return <span>{children}</span>;
 return <><button ref={trigger} type="button" className="agent-chat-file-link" title={target.path} onClick={()=>{
  if(navigate&&validBotHomePath(target.path))void navigate(target).catch(error=>notify(error.message));
  else setPreview(target);
 }}>{children}</button>{preview&&createPortal(<TerminalFilePreview target={preview} label="聊天文件定位" close={()=>{setPreview(undefined);requestAnimationFrame(()=>trigger.current?.focus());}}/>,document.body)}</>;
}
const chatPlugins=[...agentMarkdownPlugins!,remarkChatMath];
const Formula=memo(function Formula({source}:{source:string}){
 const ref=useRef<HTMLSpanElement>(null);
 const delimiter=source.match(/^\$+/)?.[0]??source.slice(0,2);
 const display=delimiter!=="$"&&delimiter!=="\\(";
 React.useLayoutEffect(()=>{
  const node=ref.current!;
  try{
   katex.render(source.slice(delimiter.length,-delimiter.length),node,{output:"mathml",displayMode:display,
    trust:false,throwOnError:true,maxExpand:1000,maxSize:20,strict:"ignore"});
  }catch{node.textContent=source;}
 },[source,delimiter,display]);
 return <span ref={ref} dir="ltr" className="chat-formula" data-display={display}/>;
});
function ChatSpan({className,children}:React.HTMLAttributes<HTMLSpanElement>){
 return className==="chat-formula"&&typeof children==="string"?<Formula source={children}/>:<span>{children}</span>;
}
const MessageBody=memo(function MessageBody({text,notify}:{text:string;notify:(message:string)=>void}){
 return <MessageNotify.Provider value={notify}><div className="agent-chat-prose"><ReactMarkdown remarkPlugins={chatPlugins} skipHtml urlTransform={(url,key)=>key==="href"&&markdownFileLocation(url)?url:defaultUrlTransform(url)} components={{
  span:ChatSpan,
  a:MessageLink,
  img:({alt})=><span className="agent-chat-image">{alt||"图片"}（请在作品素材中查看）</span>,
  pre:CodeBlock,
  table:({children})=><div className="agent-chat-table"><table>{children}</table></div>,
 }}>{text}</ReactMarkdown></div></MessageNotify.Provider>;
});
function CodeBlock({children}:{children?:React.ReactNode}){
 const notify=React.useContext(MessageNotify);
 const node=useRef<HTMLPreElement>(null);
 const [selected,setSelected]=useState<string>();
 const code=React.isValidElement<{className?:string;children?:unknown}>(children)?children.props:undefined;
 const source=code?.className==="language-mermaid"&&typeof code.children==="string"?code.children:"";
 const preview=selected===source;
 if(source&&source.length<=16384)return <div className="agent-chat-code agent-chat-diagram">
  <div><button type="button" onClick={()=>setSelected(preview?undefined:source)}>{preview?"查看源码":"查看图表"}</button>
   <button type="button" onClick={()=>void copy(source,notify)}>复制代码</button></div>
  {preview?<ChatDiagram key={source} source={source}/>:<pre tabIndex={0} data-chat-code>{children}</pre>}
 </div>;
 return <div className="agent-chat-code"><button onClick={()=>void copy(node.current?.textContent??"",notify)}>复制代码</button><pre ref={node} tabIndex={0} data-chat-code>{children}</pre></div>;
}
function RetryCountdown({until,advisory=false}:{until?:number;advisory?:boolean}){
 const [now,setNow]=useState(Date.now);
 useEffect(()=>{
   if(!until||until<=Date.now())return;
   setNow(Date.now());
   const timer=setInterval(()=>{const time=Date.now();setNow(time);if(time>=until)clearInterval(timer);},1000);
   return ()=>clearInterval(timer);
 },[until]);
 const seconds=until&&until>now?Math.ceil((until-now)/1000):0;
 if(advisory)return <span>{seconds?`服务端建议再等待 ${seconds} 秒，本轮尚未结束。`:"正在等待引擎回执，可停止或核对原线程。"}</span>;
 return <span>{seconds?`预计 ${seconds} 秒后重试，可停止本轮。`:"引擎正在重试，可停止本轮。"}</span>;
}
function UserMessage({text}:{text:string}){
 if(text.length<=1200)return <p className="agent-chat-user-text">{text}</p>;
 return <div className="agent-chat-user-request"><p className="agent-chat-user-preview">{previewPrefix(text.trim().split(/\r?\n/)[0],180)}</p><details><summary>展开完整请求</summary><p className="agent-chat-user-text">{text}</p></details></div>;
}
type Props={quickCommandItems?():ContextMenuItem[];snapshot:SessionSnapshot;initialDraftScope?:string;queueWhileConnecting?:boolean;queueActive?:boolean;onQueuedDraft?:QueueAction;crewConversation?:Parameters<typeof useCrewMessages>[0];attachmentRefs?:SessionAttachment[];attachmentClient?:AttachmentClient;onAttachments?(refs:SessionAttachment[]):void;registerAttachmentFlush?(flush:(()=>Promise<void>)|undefined):void;fork?:AgentForkClient;readWorkerHistory?(input:CodexWorkerHistoryInput):Promise<CodexWorkerHistoryPage>;interruptWorker?(input:CodexWorkerInterruptInput):Promise<CodexWorkerInterruptState>;readWorkerRequests?(input:CodexWorkerRequestsInput):Promise<CodexWorkerRequest[]>;respondWorker?(input:CodexWorkerRespondInput):Promise<unknown>;readBackgroundCommands?(input:CodexCommandScope):Promise<CodexBackgroundCommandList>;stopBackgroundCommand?(input:CodexCommandStopInput):Promise<CodexCommandStopResult>;persona?:AgentChatPersona;inputVisible?:boolean;paneActive?:boolean;preferences:any;draft:string;busy:boolean;error?:string;controls?:React.ReactNode;toolbar?:React.ReactNode;beforeComposer?:React.ReactNode;footer?:React.ReactNode;location?:React.ReactNode;inputActions?:React.ReactNode;inputLabel?:string;allowAttach?:boolean;showResults?:boolean;readResults?:SessionResultsReader;resultsDisabled?:boolean;commands?:ExternalCommandCatalog;history?:AgentHistoryTrigger;onMcpVisible?(visible:boolean):void;mcpClient?:AgentMcpClient;readAccountUsage?():Promise<CodexAccountUsage>;redeemAccountReset?(token:string):Promise<CodexAccountResetResult>;skillRefs?:AgentSkillRef[];readSkills?:ReadAgentSkills;awaiting?:boolean;onCommand?(command:ComposerCommand):Promise<void>;onCommandRecover?(key:string):Promise<void>;onInterrupt?():void;onRecover?():void;onDraft(text:string,skills?:AgentSkillRef[]):void;onSave():Promise<void>;onSend():Promise<void>;onAttach(page:string):void;onRemove(reference:AgentContextRef):void;onAnswer(request:NonNullable<SessionSnapshot["pending_request"]>,result:unknown):void;notify(message:string):void};
/** 消息、原生工具与待答共用阅读流；作品成果仍由Core回读。 */
export const ReplyContinuation=React.createContext<((reply:import("../shared/chat-continuation.ts").ReplyBoundary)=>void)|undefined>(undefined);
export const ChatRewind=React.createContext<((target:import("../shared/chat-continuation.ts").ReplyBoundary)=>void)|undefined>(undefined);
export function AgentChat(props:Props){
 return <SurfaceErrorBoundary resetKey={JSON.stringify([props.snapshot.session_id,props.snapshot.thread_id])} active={props.paneActive!==false&&props.inputVisible!==false} title="聊天暂时无法显示"><AgentChatSurface {...props}/></SurfaceErrorBoundary>;
}
function AgentChatSurface({quickCommandItems,snapshot,initialDraftScope,queueWhileConnecting,queueActive,onQueuedDraft,crewConversation,attachmentRefs=[],attachmentClient,onAttachments,registerAttachmentFlush,fork:forkClient,readWorkerHistory,interruptWorker,readWorkerRequests,respondWorker,readBackgroundCommands,stopBackgroundCommand,persona,inputVisible=true,paneActive=true,preferences,draft,busy,error,controls,toolbar,beforeComposer,footer,location,inputActions,inputLabel="发送给 Agent",allowAttach=true,showResults=true,readResults,resultsDisabled=false,commands,history,onMcpVisible,mcpClient,readAccountUsage,redeemAccountReset,skillRefs,readSkills,awaiting:providedAwaiting=false,onCommand,onCommandRecover,onInterrupt,onRecover,onDraft,onSave,onSend,onAttach,onRemove,onAnswer,notify}:Props){
 const settings=agentPreferences(preferences),key=JSON.stringify([snapshot.session_id,snapshot.thread_id]);
 const continueReply=React.useContext(ReplyContinuation);
 const rewind=React.useContext(ChatRewind);
 const editorScope=initialDraftScope??key;
 const attachmentScope=initialDraftScope??JSON.stringify([key,snapshot.generation]);
 const attached=useComposerAttachments(attachmentScope,attachmentRefs,snapshot.capabilities?.attachments===false?undefined:attachmentClient,refs=>onAttachments?.(refs),busy||!inputVisible,undefined,snapshot.capabilities?.attachment_images_only,inputVisible);
 useEffect(()=>{registerAttachmentFlush?.(attached.flush);return()=>registerAttachmentFlush?.(undefined);});
 const [goalEntered,setGoalEntered]=useState(()=>goalModes.get(key)??false);
 const goalMode=goalEntered&&snapshot.capabilities?.goal===true;
 const setGoalMode=(value:boolean)=>{goalModes.delete(key);goalModes.set(key,value);while(goalModes.size>50)goalModes.delete(goalModes.keys().next().value!);setGoalEntered(value);};
 const crewMessages=useCrewMessages(inputVisible?crewConversation:undefined);
 const entries=useMemo(()=>withCrewMessages(transcriptToolRuns(sessionTranscript(snapshot)),crewMessages.messages),[snapshot.messages,snapshot.tools,crewMessages.messages]);
 const railItems=useMemo(()=>{
  const items:AgentChatRailItem[]=[];let current:AgentChatRailItem|undefined;
  for(const [index,entry] of entries.entries())if(entry.kind==="message"&&!entry.message.presentation){if(entry.message.role==="user"){current={id:entry.key,text:entry.message.text,reply:"",index};items.push(current);}else if(entry.message.role==="assistant"&&current)current.reply+=entry.message.text+"\n";}
  return items;
 },[entries]);
 const railTarget=useRef<string>();
 const [count,setCount]=useState(()=>views.get(key)?.count??PAGE),[newMessages,setNewMessages]=useState(false);
 const [,redrawHistory]=useState(0);
 const [engineTools,setEngineTools]=useState<HTMLDivElement|null>(null);
 const [modelPickerRequest,setModelPickerRequest]=useState<AgentModelPickerRequest>();
 const [mcpOpens,setMcpOpens]=useState(0),sessionCall=useSessionView();
 const [usageScope,setUsageScope]=useState<string>();
 const canReadUsage=snapshot.client==="codex"&&snapshot.surface==="gui"&&!!snapshot.thread_id&&snapshot.generation!==undefined&&!snapshot.bot_context?.background_run;
 useEffect(()=>{if(!inputVisible||!paneActive||!canReadUsage)setUsageScope(undefined);},[inputVisible,paneActive,canReadUsage]);
 const acknowledgeCrewNote=crewConversation ? async (operation_key:string) => {
  const {coordinator}=crewConversation;
  await sessionCall("crew_acknowledge",{session_id:coordinator.session_id,generation:coordinator.generation,coordinator,operation_key});
 } : undefined;
 const workerScope=JSON.stringify([key,snapshot.generation]);
 const [workerSheet,setWorkerSheet]=useState<{worker:CodexWorker;scope:string;returnFocus():void}>();
 const activeWorker=inputVisible&&workerSheet?.scope===workerScope?workerSheet:undefined;
 const workerDrafts=useMemo(()=>new Map<string,Record<string,unknown>>(),[workerScope]);
 const workerDetail=snapshot.workers?.find(worker=>worker.thread_id===activeWorker?.worker.thread_id)??activeWorker?.worker;
 const underlay=useRef<HTMLDivElement>(null);
 useLayoutEffect(()=>{if(underlay.current)underlay.current.inert=!!activeWorker;},[!!activeWorker]);
 useEffect(()=>{if(!inputVisible||workerSheet?.scope!==workerScope)setWorkerSheet(undefined);},[inputVisible,workerScope,workerSheet?.scope]);
 const workerReader=readWorkerHistory??(!snapshot.bot_context?(input:CodexWorkerHistoryInput)=>sessionCall("worker_history",{work_ref:snapshot.work_ref,session_id:snapshot.session_id,...input}):undefined);
 const workerStop=interruptWorker??(!snapshot.bot_context?(input:CodexWorkerInterruptInput)=>sessionCall("worker_interrupt",{work_ref:snapshot.work_ref,session_id:snapshot.session_id,...input}):undefined);
 const workerRequestReader=readWorkerRequests??(!snapshot.bot_context?(input:CodexWorkerRequestsInput)=>sessionCall("worker_requests",{work_ref:snapshot.work_ref,session_id:snapshot.session_id,...input}):undefined);
 const workerResponder=respondWorker??(!snapshot.bot_context?(input:CodexWorkerRespondInput)=>sessionCall("worker_respond",{work_ref:snapshot.work_ref,session_id:snapshot.session_id,...input}):undefined);
 const commandReader=readBackgroundCommands??(!snapshot.bot_context?(input:CodexCommandScope)=>sessionCall("background_commands",{work_ref:snapshot.work_ref,session_id:snapshot.session_id,...input}):undefined);
 const commandStop=stopBackgroundCommand??(!snapshot.bot_context?(input:CodexCommandStopInput)=>sessionCall("background_command_stop",{work_ref:snapshot.work_ref,session_id:snapshot.session_id,...input}):undefined);
 const commandScope={parent_thread_id:snapshot.thread_id!,generation:snapshot.generation!};
 const commandOffline=["idle","disconnected","stopped","failed"].includes(snapshot.state);
 const background=useBackgroundCommands({scope:workerScope,children:snapshot.workers??[],
   enabled:inputVisible&&snapshot.client==="codex"&&!!snapshot.thread_id&&snapshot.generation!==undefined&&!commandOffline,
   read:commandReader?child_thread_id=>commandReader({...commandScope,...(child_thread_id?{child_thread_id}:{})}):undefined});
 const openWorker=workerReader&&snapshot.thread_id&&snapshot.generation!==undefined
   ? (worker:CodexWorker,returnFocus:()=>void)=>setWorkerSheet({worker,scope:workerScope,returnFocus}) : undefined;
 const closeWorker=()=>{setWorkerSheet(undefined);requestAnimationFrame(()=>activeWorker?.returnFocus());};
 const mcp=useMemo<AgentMcpClient>(()=>mcpClient??{
  read:()=>sessionCall("mcp",{work_ref:snapshot.work_ref,session_id:snapshot.session_id,generation:snapshot.generation}),
  act:change=>sessionCall("mcp_action",{work_ref:snapshot.work_ref,session_id:snapshot.session_id,...change}),
  recover:async operation_key=>{const value=await sessionCall("command_operation",{work_ref:snapshot.work_ref,session_id:snapshot.session_id,generation:snapshot.generation,operation_key});return value.mcp_operation??{operation_key,state:value.state,error:value.error,completion:value.completion};},
  login:operation_key=>sessionCall("mcp_login",{work_ref:snapshot.work_ref,session_id:snapshot.session_id,generation:snapshot.generation,operation_key}),
 },[mcpClient,sessionCall,snapshot.session_id,snapshot.generation,snapshot.work_ref]);
 const closeMcp=()=>{setMcpOpens(0);input.current?.focus({preventScroll:true});};
 useEffect(()=>{onMcpVisible?.(inputVisible&&mcpOpens>0);return()=>onMcpVisible?.(false);},[inputVisible,mcpOpens>0,onMcpVisible]);
 const scroll=useRef<HTMLDivElement>(null),input=useRef<AgentPromptInput>(null),bottom=useRef(views.get(key)?.bottom??true),restoring=useRef(false),composing=useRef(false),sending=useRef(false);
 const root=useRef<HTMLDivElement>(null);
 const awaiting=providedAwaiting||!!(snapshot.requests?.length||snapshot.pending_request||snapshot.external?.approvals.length||snapshot.external?.questions?.length||snapshot.external?.elicitations?.length);
 const fork=useAgentFork(snapshot,forkClient,()=>{if(input.current?.text()==="/fork")onDraft("");}),forkable=forkableMessages(snapshot),forkReady=!!forkClient&&!busy&&!awaiting&&!fork.busy&&["ready","idle","stopped"].includes(snapshot.state)&&snapshot.thread_goal?.status!=="active";
 const forkInProgress=useRef(false);forkInProgress.current=fork.busy;
 const hostCommands=[...codexComposerCommands(snapshot),...(canReadUsage?[{name:"usage",description:"查看 Codex 账号用量"}]:[]),...(forkClient&&snapshot.capabilities?.fork?[{name:"fork",description:"从最新回复分叉"}]:[]),...(snapshot.client==="codex"&&history?[{name:"resume",description:"打开会话历史",argument_hint:"[搜索文字]"}]:[])],modelCommands=hostCommands.filter(command=>["model","effort"].includes(command.name));
 const commandCatalog:ComposerCatalog|undefined=hostCommands.length?{host:true,revision:CODEX_COMMAND_REVISION,commands:hostCommands}:commands??snapshot.external?.command_catalog;
 const modelCommand=async(command:ComposerCommand)=>{
  const reject=(message:string)=>Object.assign(Error(message),{notSent:true});
  if(!modelCommands.some(item=>item.name===command.command_name)||command.command_arguments.trim())throw reject("此界面命令不接受参数，请从模型弹层选择。");
  const trigger=root.current?.querySelector<HTMLButtonElement>('.agent-composer-settings .agent-engine-trigger');
  if(busy||awaiting||snapshot.state!=="ready"||!trigger||trigger.disabled)throw reject("模型选择暂不可用，输入已保留。");
  const id=crypto.randomUUID();setModelPickerRequest({id,consume:()=>setModelPickerRequest(current=>current?.id===id?undefined:current)});onDraft("");
 };
 const hostCommand=async(command:ComposerCommand)=>{if(command.command_name==="fork"){const latest=forkable.at(-1);if(command.command_revision!==CODEX_COMMAND_REVISION||command.command_arguments.trim()||!forkReady||!latest?.id)throw Object.assign(Error(fork.progress||"当前没有可分叉的已完成回复，输入已保留。"),{notSent:true});await fork.run(latest.id,command.operation_key,true);return;}if(["model","effort"].includes(command.command_name))return modelCommand(command);if(command.command_name==="resume"){
  if(!history||snapshot.client!=="codex"||command.command_revision!==CODEX_COMMAND_REVISION)throw Object.assign(Error("当前会话历史暂不可用，输入已保留。"),{notSent:true});
  input.current?.focus({preventScroll:true});history.show(command.command_arguments.trim(),input.current?.element??null);onDraft("");return;
 }if(command.command_name==="usage"){
  if(!canReadUsage||!inputVisible||!paneActive||command.command_revision!==CODEX_COMMAND_REVISION||command.command_arguments.trim())
    throw Object.assign(Error("请在原 Codex 聊天输入 /usage，命令无需参数。"),{notSent:true});
  setUsageScope(attachmentScope);onDraft("");return;
 }if(command.command_name==="mcp"){if(command.command_revision!==CODEX_COMMAND_REVISION||command.command_arguments.trim()||!snapshot.capabilities?.mcp)throw Object.assign(Error("当前MCP面板不可用或命令含有参数，输入已保留。"),{notSent:true});setMcpOpens(value=>value+1);onDraft("");return;}if(command.command_name==="goal"&&!command.command_arguments.trim()&&snapshot.capabilities?.goal){setGoalMode(true);onDraft("");return;}if(!onCommand)throw Object.assign(Error("当前会话命令暂不可用，输入已保留。"),{notSent:true});return onCommand(command);};
 const skills=useAgentSkills(JSON.stringify([key,snapshot.generation]),snapshot.client==="codex"&&snapshot.surface==="gui"&&!!readSkills,readSkills);
 const composer=useAgentComposer({input,draft,skills,onDraft,messages:snapshot.messages,catalog:commandCatalog,onCommand:hostCommands.length?hostCommand:onCommand,onRecover:onCommandRecover,hasAttachments:!!snapshot.context_refs?.length||!!attachmentRefs.length,enabled:inputVisible,claimedCommands:snapshot.client==="codex"?["clear","compact","goal","mcp","usage","resume","fork"]:[],onGoalMode:snapshot.capabilities?.goal?()=>setGoalMode(true):undefined});
 const focus=useAgentComposerFocus(root,input,awaiting,inputVisible);
 useAgentComposerRevealFocus(root,input,inputVisible,paneActive);
 useEffect(()=>{if(!inputVisible){composing.current=false;setModelPickerRequest(undefined);}},[inputVisible]);
 const windowEnd=useRef(views.get(key)?.end?entries.findIndex(entry=>entry.key===views.get(key)?.end)+1:entries.length);
 if(!windowEnd.current&&entries.length){const index=entries.findIndex(entry=>entry.key===views.get(key)?.end);windowEnd.current=index<0?entries.length:index+1;}
 if(bottom.current&&!restoring.current)windowEnd.current=entries.length;
 const end=Math.min(entries.length,Math.max(windowEnd.current,0)),start=Math.max(0,end-count);
 const jumpTo=(item:AgentChatRailItem)=>{
  bottom.current=false;setNewMessages(false);railTarget.current=item.id;
  windowEnd.current=Math.min(entries.length,Math.max(PAGE,item.index+PAGE));setCount(PAGE);redrawHistory(value=>value+1);
 };
 const saveView=()=>{
  const element=scroll.current;if(!element||!element.clientHeight)return;
  const top=element.getBoundingClientRect().top,anchor=[...element.querySelectorAll<HTMLElement>("[data-entry]")].find(node=>node.getBoundingClientRect().bottom>top);
  views.delete(key);views.set(key,{count,key:anchor?.dataset.entry,end:entries[end-1]?.key,offset:anchor?anchor.getBoundingClientRect().top-top:0,bottom:bottom.current});
  while(views.size>50)views.delete(views.keys().next().value!);
 };
 const startFork=(messageId:string)=>{
  bottom.current=false;
  saveView();
  return fork.run(messageId);
 };
 const saveCurrent=useRef(saveView);saveCurrent.current=saveView;
 useLayoutEffect(()=>{
  const id=railTarget.current,element=scroll.current;if(!id||!element)return;
  const row=[...element.querySelectorAll<HTMLElement>("[data-entry]")].find(node=>node.dataset.entry===id);if(!row)return;
  railTarget.current=undefined;element.scrollTop+=row.getBoundingClientRect().top-element.getBoundingClientRect().top-12;saveCurrent.current();
 });
 const find=useAgentChatFind({sessionKey:key,root,scroll,composer:input,entries,start,end,showEntry:index=>{
  bottom.current=false;windowEnd.current=Math.min(entries.length,(Math.floor(index/PAGE)+1)*PAGE);
  setCount(PAGE);redrawHistory(value=>value+1);
 },onInspect:()=>{bottom.current=false;saveCurrent.current();}});
 const revision=JSON.stringify([entries.length,snapshot.messages.at(-1)?.text,(snapshot.tools??[]).slice(-8).map(tool=>[tool.id,tool.state,tool.output])]);
 const seenRevision=useRef(revision);
 useLayoutEffect(()=>{
  const element=scroll.current;if(!element)return;
  const view=views.get(key);bottom.current=view?.bottom??true;
  if(view&&!view.bottom){const anchor=[...element.querySelectorAll<HTMLElement>("[data-entry]")].find(node=>node.dataset.entry===view.key);if(anchor)element.scrollTop+=anchor.getBoundingClientRect().top-element.getBoundingClientRect().top-view.offset;}
  else element.scrollTop=element.scrollHeight;
  return()=>{if(!forkInProgress.current)saveCurrent.current();};
 },[]);
 useLayoutEffect(()=>{
  const element=scroll.current;if(!element||!element.clientHeight||restoring.current)return;
  if(bottom.current){element.scrollTop=element.scrollHeight;setNewMessages(false);}else if(seenRevision.current!==revision)setNewMessages(true);
  seenRevision.current=revision;
 },[revision,newMessages]);
 useEffect(()=>{
  const element=scroll.current;if(!element)return;
  const observer=new ResizeObserver(()=>{if(bottom.current&&element.clientHeight)element.scrollTop=element.scrollHeight;});observer.observe(element);
  return()=>observer.disconnect();
 },[]);
 const latest=()=>{const element=scroll.current;if(element){bottom.current=true;windowEnd.current=entries.length;setNewMessages(false);requestAnimationFrame(()=>{element.scrollTop=element.scrollHeight;saveCurrent.current();});}};
 const earlier=()=>{
  const element=scroll.current;if(!element)return;
  const top=element.getBoundingClientRect().top,anchor=[...element.querySelectorAll<HTMLElement>("[data-entry]")].find(node=>node.getBoundingClientRect().bottom>top),anchorKey=anchor?.dataset.entry,offset=anchor?anchor.getBoundingClientRect().top-top:0;
  restoring.current=true;bottom.current=false;
  if(count>=MAX_WINDOW)windowEnd.current=Math.max(MAX_WINDOW,windowEnd.current-PAGE);
  setCount(value=>Math.min(MAX_WINDOW,value+PAGE));redrawHistory(value=>value+1);
  requestAnimationFrame(()=>{const target=[...element.querySelectorAll<HTMLElement>("[data-entry]")].find(node=>node.dataset.entry===anchorKey);if(target)element.scrollTop+=target.getBoundingClientRect().top-element.getBoundingClientRect().top-offset;restoring.current=false;saveCurrent.current();});
 };
 const running=["starting","running","stopping","switching"].includes(snapshot.state),blocked=snapshot.state!=="ready";
 const compacting=snapshot.external?.compacting||snapshot.conversation_command?.name==="compact"&&snapshot.conversation_command.completion==="pending";
 const opensReadCommand=(text:string)=>snapshot.client==="codex"&&(canReadUsage&&/^\/usage\s*$/.test(text)||snapshot.capabilities?.mcp===true&&/^\/mcp\s*$/.test(text)||!!history&&/^\/resume(?:[ \t][\s\S]*)?$/.test(text));
 const canQueue=(text:string)=>queueWhileConnecting&&(!snapshot.authentication||snapshot.authentication.state==="ready")&&!goalMode&&!text.trimStart().startsWith("/");
 async function send(){const text=input.current?.text()??draft;if(!inputVisible||sending.current||busy||queueActive&&!canQueue(text)||blocked&&!opensReadCommand(text)&&!canQueue(text)||composer.unresolved||!text.trim()&&!attachmentRefs.length||attached.busy||composing.current)return;if(text!==draft)onDraft(text,input.current?.skills());sending.current=true;try{const command=composer.commandFor(text);if(command){try{await composer.dispatch(command);}catch{return;}}else if(goalMode){const submitted=text;try{await composer.dispatch({command_name:"goal",command_arguments:submitted,command_revision:CODEX_COMMAND_REVISION,operation_key:crypto.randomUUID()});if(!input.current?.text().trim()){setGoalMode(false);}else if(input.current?.text()===submitted){onDraft("");setGoalMode(false);}}catch{return;}}else await onSend();if(settings.scroll_on_send)latest();}finally{sending.current=false;}}
 const {fontSize,codeFontSize,lineHeight,proseLineHeight}=chatTypography(settings);
 const style={colorScheme:settings.match_terminal&&settings.terminal_theme!=="system"?settings.terminal_theme:undefined,"--agent-chat-font":settings.match_terminal?settings.terminal_font_family||"ui-monospace, monospace":settings.chat_font_family||"var(--ui-font, system-ui, sans-serif)","--agent-chat-size":`${fontSize}px`,"--agent-chat-leading":`${lineHeight}px`,"--agent-chat-prose-leading":`${proseLineHeight}px`,"--agent-code-size":`${codeFontSize}px`,"--agent-chat-width":settings.chat_width==="wide"?"960px":settings.chat_width==="full"?"100%":"736px","--agent-chat-ink":`color-mix(in srgb, var(--ink) ${Math.min(100,Math.max(85,85+(settings.chat_contrast-50)*.3))}%, var(--page))`,"--agent-chat-muted":`color-mix(in srgb, var(--ink) ${Math.min(90,Math.max(65,settings.chat_contrast*.65))}%, var(--page))`} as React.CSSProperties;
 return <div ref={root} tabIndex={-1} className="agent-chat" style={style} data-follow-terminal={settings.match_terminal} onPointerDownCapture={focus.onPointerDownCapture} onKeyDownCapture={event=>{find.onKeyDownCapture(event);focus.onKeyDownCapture(event);}}>
  <div className="agent-chat-underlay" ref={underlay} aria-hidden={activeWorker?true:undefined}>
  <div className="agent-chat-toolbar">{find.button}{toolbar}{controls===undefined&&snapshot.external&&<div className="agent-chat-engine-tools" ref={setEngineTools}/>}</div>
  {find.bar}
  {crewConversation&&<span className="agent-crew-approval-announcement" role="status" aria-atomic="true">{crewMessages.notice}</span>}
  <div className="agent-chat-transcript">
  <div ref={scroll} data-chat-scroll data-empty={!entries.length} className="codex-messages agent-chat-scroll" role="region" aria-label="会话记录" tabIndex={0} onScroll={()=>{
   const element=scroll.current!;
   if(restoring.current||forkInProgress.current||!element.clientHeight)return;
   bottom.current=end===entries.length&&element.scrollHeight-element.scrollTop-element.clientHeight<48;
   if(bottom.current)setNewMessages(false);
   saveView();
  }}>
   <div className="agent-chat-column" onPointerDownCapture={event=>{
    const target=event.target;
    if(!inputVisible||event.button!==0||!(target instanceof Element)||!target.closest(".agent-chat-message")||target.closest("a,button,input,textarea,select,summary,[role=button]"))return;
    bottom.current=false;saveView();
   }}>
    {controls!==undefined?controls:<ExternalSessionControls key={JSON.stringify([snapshot.session_id,snapshot.generation])} snapshot={snapshot} notify={notify} settingsTarget={engineTools} idle={paneActive&&inputVisible&&!busy&&!draft&&!attached.busy&&!attachmentRefs.length&&!queueActive}/>}
    {snapshot.forked_from&&forkClient&&<div className="agent-fork-origin"><span>分叉自</span><button type="button" onClick={()=>void forkClient.open(snapshot.forked_from!.session_id).catch(error=>notify(error.message))}>{snapshot.forked_from.title}</button></div>}
    {fork.notice}
    {snapshot.prior_chats?.map((chat,index)=><details className="agent-chat-archive" key={chat.boundary.operation_key}><summary>回退前的记录 {index+1}</summary>
      {chat.messages.map((row,i)=><div key={i}><strong>{row.role==="user"?"作者":row.role==="assistant"?"助手":"系统"}</strong><p style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{row.text}</p>
       {row.attachments?.length?<AttachmentChips refs={row.attachments} request={attachmentClient} visible={inputVisible}/>:null}</div>)}
    </details>)}
    {start>0&&<button className="agent-chat-earlier" onClick={earlier}>加载更早记录（{start}）</button>}
    {!entries.length&&<AgentChatEmpty name={persona?.name??externalProviders.find(provider=>provider.id===snapshot.client)?.label??"Agent"} subtitle={persona?.subtitle??"围绕作品讨论、整理资料或准备参考稿。"} icon={persona?.icon}/>}
    {entries.slice(start,end).map(entry=><div key={entry.key} data-entry={entry.key}>{entry.kind==="crew"?<CrewMessageCard message={entry.crew} openSession={crewConversation?.openSession} notify={notify} acknowledge={entry.crew.kind==="note"?acknowledgeCrewNote:undefined}/>:entry.kind==="tool_run"?<AgentToolRun id={key+":"+entry.key} tools={entry.tools} active={running&&entry.turn===snapshot.turn_id} live={running&&!snapshot.requests?.length&&entry.turn===snapshot.turn_id&&(entry.key===entries.at(-1)?.key||entry.tools.some(tool=>tool.state==="running"))} onCopy={text=>void copy(text,notify)} onInspect={()=>{bottom.current=false;saveView();}}/>:entry.message.presentation?<div className="agent-chat-context-boundary" role="separator" aria-label={entry.message.text} data-kind={entry.message.presentation}><span>{entry.message.text}</span></div>:<article className="agent-chat-message" data-role={entry.message.role} aria-label={entry.message.role==="user"?"你的消息":entry.message.role==="assistant"?(externalProviders.find(provider=>provider.id===snapshot.client)?.label??"Agent")+"的消息":"系统消息"}>
     {entry.message.role==="user"?<UserMessage text={entry.message.text}/>:<MessageBody text={entry.message.text} notify={notify}/>}
     {entry.message.attachments?.length?<AttachmentChips key={attachmentScope} refs={entry.message.attachments} request={attachmentClient} addNote={onAttachments?attached.addNote:undefined} visible={inputVisible}/>:null}
     {entry.message.context_refs&&<AgentContextList references={entry.message.context_refs}/>}
     {entry.message.delivery==="unknown"&&<div className="agent-chat-delivery" role="status">投递结果待核对，请先核对原线程。{snapshot.client==="claude-code"&&snapshot.external?.status==="ready"&&onRecover&&<button type="button" disabled={busy} onClick={onRecover}>核对投递</button>}</div>}
     {entry.message.delivery==="rejected"&&<p className="agent-chat-delivery" role="alert">{entry.message.error||"消息未被受理，草稿已保留。"}</p>}
     <header><button onClick={()=>void copy(entry.message.text,notify)}>复制消息</button>{forkClient&&forkable.some(message=>message.id===entry.message.id)&&<button type="button" disabled={!forkReady} onClick={()=>void startFork(entry.message.id!)}>从此回复分叉</button>}
      {continueReply&&snapshot.external?.history_revision!==undefined&&entry.message.role==="assistant"&&entry.message.turn_completed&&entry.message.phase==="final_answer"&&entry.message.id&&entry.message.turn_id&&
       <button type="button" disabled={busy||snapshot.state!=="ready"||!!snapshot.queued_drafts?.length} onClick={()=>continueReply({id:entry.message.id!,turn_id:entry.message.turn_id!,history_revision:snapshot.external!.history_revision!})}>从此回复接续</button>}
      {rewind&&snapshot.external?.history_revision!==undefined&&!snapshot.external.capabilities?.rewind&&entry.message.role==="user"&&entry.message.delivery==="accepted"&&entry.message.id&&entry.message.turn_id&&!entry.message.attachments?.length&&
       <button type="button" disabled={busy||snapshot.state!=="ready"||!!draft||!!attachmentRefs.length||!!snapshot.context_refs?.length||!!snapshot.queued_drafts?.length} onClick={()=>rewind({id:entry.message.id!,turn_id:entry.message.turn_id!,history_revision:snapshot.external!.history_revision!})}>回到此消息前</button>}
     </header>
    </article>}</div>)}
    {(snapshot.requests??(snapshot.pending_request?[snapshot.pending_request]:[])).map(request=><CodexRequest key={JSON.stringify([snapshot.session_id,request.generation,request.id])} request={request} attachmentClient={snapshot.client==="codex"&&snapshot.capabilities?.attachments?attachmentClient:undefined} busy={busy||["failed","disconnected","stopped","uncertain"].includes(snapshot.state)} notify={notify} onAnswer={result=>onAnswer(request,result)}/>)}
    {snapshot.turn_error&&<div className="agent-chat-turn-error" role={snapshot.turn_error.retrying?"status":"alert"}><p>{snapshot.turn_error.message}</p>{snapshot.turn_error.retrying?<RetryCountdown until={snapshot.turn_error.retry_at}/>:<span>{running?"正在核对本轮结果。":"本轮已结束，原请求与记录已保留。"}</span>}{onRecover&&<button type="button" disabled={busy} onClick={onRecover}>核对进展</button>}</div>}
    {running&&!snapshot.turn_error&&snapshot.service_notice&&<div className="agent-chat-turn-error" role="status"><p>{snapshot.service_notice.message}</p><RetryCountdown key={snapshot.service_notice.retry_at} advisory until={snapshot.service_notice.retry_at}/>{onRecover&&<button type="button" disabled={busy} onClick={onRecover}>核对进展</button>}</div>}
    {running&&!snapshot.turn_error&&!snapshot.service_notice&&(compacting||snapshot.requests?.length||entries.at(-1)?.kind!=="tool_run")&&<p className="agent-chat-progress" role="status">{snapshot.requests?.length?"等待答复":compacting?"正在压缩上下文…":"正在处理…"}</p>}
    {showResults&&settings.show_changes&&<CodexResults snapshot={snapshot} inline readResults={readResults} disabled={resultsDisabled}/>}
   </div>
  </div>
  <AgentChatRail items={railItems} scroll={scroll} onSelect={jumpTo} onRead={()=>{bottom.current=false;saveCurrent.current();}}/>
  </div>
  {inputVisible && snapshot.client === "codex" && <AgentWorkerDock key={workerScope} tools={snapshot.tools} roster={snapshot.workers} onOpen={openWorker}
    offline={commandOffline} background={background} copyCommand={text=>copy(text,notify)}
    stopCommand={commandStop?({child_thread_id,process_id,item_id})=>commandStop({...commandScope,...(child_thread_id?{child_thread_id}:{}),process_id,item_id}):undefined}/>}
  {inputVisible&&beforeComposer}
  {inputVisible&&<div className="agent-chat-input">{composer.menu}{newMessages&&<button className="agent-chat-latest" onClick={latest}>{settings.mark_new_messages?"有新记录，回到最新":"回到最新"}</button>}{mcpOpens>0&&<AgentMcpTray client={mcp} refreshKey={`${mcpOpens}:${["ready","switching"].includes(snapshot.state)?"connected":snapshot.state}:${snapshot.mcp_revision??0}`} disabled={busy||awaiting||!["ready","idle","stopped"].includes(snapshot.state)} onClose={closeMcp}/>}<AgentGoalBanner snapshot={snapshot} visible={inputVisible} pending={busy} unresolved={composer.unresolved} onCommand={argument=>void composer.dispatch({command_name:"goal",command_arguments:argument,command_revision:CODEX_COMMAND_REVISION,operation_key:crypto.randomUUID()}).catch(()=>{})}/><AgentContextList references={snapshot.context_refs??[]} disabled={busy} onRemove={onRemove}/>{onQueuedDraft&&<div className="agent-chat-queued" aria-live="polite">
     {!!snapshot.queued_drafts?.length&&<>
       <div className="agent-chat-queued-title" role="status">{queueActive?"待发消息":"未发送的消息"}</div>
       <QueuedMessages key={snapshot.session_id} items={snapshot.queued_drafts} change={onQueuedDraft} busy={busy}/>
     </>}
   </div>}{(error||composer.error)&&<p className="agent-chat-send-error" role="alert">{error||composer.error}{composer.recovery}</p>}<div className="codex-composer" {...attached.events}>{attached.list}
   {goalMode&&<button type="button" className="agent-goal-mode" aria-label="退出目标模式" title="退出目标模式" onClick={()=>{setGoalMode(false);input.current?.focus();}}><Icon name="goal" size={14}/>目标<Icon name="close" size={12}/></button>}
   <AgentPromptEditor markdown={settings.composer_markdown} quickCommandItems={quickCommandItems} key={editorScope} ref={input} scope={editorScope} connectedScope={initialDraftScope&&snapshot.thread_id?key:undefined} {...composer.inputProps} label={inputLabel} placeholder={goalMode?"描述要持续完成的目标":"描述创作目标"} value={draft} skills={skillRefs} onChange={composer.edit} onError={notify} onBlur={()=>{composer.inputProps.onBlur();void onSave().catch(error=>notify(error.message));}} onCompositionStart={()=>{composing.current=true;}} onCompositionEnd={()=>{composing.current=false;}} onKeyDown={event=>{
    if(event.defaultPrevented||event.nativeEvent.isComposing||composing.current||event.keyCode===229)return;
    if(composer.key(event,!busy&&(!blocked||opensReadCommand(input.current?.text()??draft))&&!awaiting&&!composer.unresolved))return;
    if(event.key==="Escape"){
     event.preventDefault();event.stopPropagation();
     if(mcpOpens){closeMcp();return;}
     if(goalMode){setGoalMode(false);return;}
     if(!event.repeat&&!busy&&snapshot.state==="running"&&!awaiting)onInterrupt?.();
     return;
    }
    const editor=input.current;
    if(editor&&event.key==="Tab"&&!event.ctrlKey&&!event.metaKey&&!event.altKey){
     const {from,to}=editor.selection(),changes=promptTab(editor.text(),from,to,event.shiftKey);
     if(changes.length&&editor.insertText(null,changes)){event.preventDefault();return;}
    }
    if(editor&&event.key==="Enter"&&!event.ctrlKey&&!event.metaKey&&!event.altKey){
     const {from,to}=editor.selection(),text=editor.text();
     const edit=promptFenceBreak(text,from,to);
     if(edit){
      event.preventDefault();if(edit.start!==from)editor.select(edit.start,to);editor.insertText(edit.text);return;
     }
     const list=event.shiftKey&&from===to&&promptListBreak(text,from);
     if(list){
      event.preventDefault();if(list.start!==from)editor.select(list.start,from);editor.insertText(list.text,list.changes);return;
     }
    }
    if(shouldSendKey({...event,isComposing:false},settings.enter_sends)){event.preventDefault();void send();}
   }}/>
   <div className="agent-composer-actions">{allowAttach&&snapshot.work_ref?attached.picker:attached.button}{allowAttach&&snapshot.work_ref&&<details className="popover-menu agent-chat-attach"><summary aria-label="附加上下文" title="附加上下文"><Icon name="plus"/></summary><div className="menu-panel">{attached.picker&&<button type="button" disabled={busy||attached.busy} onClick={event=>{event.currentTarget.closest("details")!.open=false;attached.pick();}}>{snapshot.capabilities?.attachment_images_only?"图片":"图片或文件"}</button>}{[["work.profile","作品资料"],["work.canon","人物与设定"],...(snapshot.work_ref.kind==="novel"?[["novel.outlines","正式大纲"]]:snapshot.work_ref.kind==="drama"?[["drama.scenes","剧本场次"]]:[["video.sources","视频分集与成果"]]),["work.tasks","参考稿与公开意见"],["plugin.results","专业成果"]].map(([page,label])=><button key={page} disabled={busy} onClick={event=>{event.currentTarget.closest("details")!.open=false;onAttach(page);}}>{label}</button>)}</div></details>}
   {inputActions}<div className="agent-composer-settings"><AgentModelPickerRequests.Provider value={modelPickerRequest}>{footer!==undefined?footer:<AgentModelControl snapshot={snapshot} notify={notify}/>}</AgentModelPickerRequests.Provider></div>
   {running&&onInterrupt&&!queueWhileConnecting?<button type="button" className="primary agent-chat-send" aria-label="停止" disabled={busy} onMouseDown={event=>event.preventDefault()} onClick={event=>{if(event.detail<2)onInterrupt();}}><svg width="14" height="14" viewBox="0 0 24 24" aria-hidden><rect x="6" y="6" width="12" height="12" rx="1" fill="currentColor"/></svg></button>:<button type="button" className="primary agent-chat-send" aria-label={goalMode?"设置目标":queueWhileConnecting?"连接后发送":"发送"} title={goalMode?"设置目标":queueWhileConnecting?"连接后发送":"发送"} disabled={busy||queueActive&&!canQueue(draft)||attached.busy||blocked&&!opensReadCommand(draft)&&!canQueue(draft)||composer.unresolved||!draft.trim()&&!attachmentRefs.length} onMouseDown={event=>event.preventDefault()} onClick={event=>{if(event.detail<2)void send();}}><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden><path d="M12 19V5m-6 6 6-6 6 6"/></svg></button>}
   </div>
  </div>{location&&<footer className="agent-session-location">{location}</footer>}</div>}
  </div>
  {inputVisible&&paneActive&&canReadUsage&&usageScope===attachmentScope&&
    <CodexAccountUsageDialog key={usageScope}
      read={readAccountUsage??(()=>sessionCall("account_usage",{work_ref:snapshot.work_ref,session_id:snapshot.session_id,
        generation:snapshot.generation,thread_id:snapshot.thread_id}))}
      redeem={redeemAccountReset??(token=>sessionCall("account_reset",{work_ref:snapshot.work_ref,session_id:snapshot.session_id,
        generation:snapshot.generation,thread_id:snapshot.thread_id,token}))}
      onClose={()=>{setUsageScope(undefined);requestAnimationFrame(()=>input.current?.focus({preventScroll:true}));}}/>}
  {activeWorker&&workerDetail&&workerReader&&<AgentWorkerSheet key={workerScope+":"+workerDetail.thread_id}
    worker={workerDetail} onClose={closeWorker} onCopy={text=>void copy(text,notify)} notify={notify} drafts={workerDrafts}
    read={cursor=>workerReader({generation:snapshot.generation!,parent_thread_id:snapshot.thread_id!,child_thread_id:workerDetail.thread_id,...(cursor?{cursor}:{})})}
    interrupt={workerStop?turn_id=>workerStop({generation:snapshot.generation!,parent_thread_id:snapshot.thread_id!,
      child_thread_id:workerDetail.thread_id,turn_id}):undefined}
    readRequests={workerRequestReader?()=>workerRequestReader({generation:snapshot.generation!,parent_thread_id:snapshot.thread_id!,child_thread_id:workerDetail.thread_id}):undefined}
    respond={workerResponder?(request_token,response)=>workerResponder({generation:snapshot.generation!,parent_thread_id:snapshot.thread_id!,
      child_thread_id:workerDetail.thread_id,request_token,response}):undefined}
    render={message=>message.role==="user"?<UserMessage text={message.text}/>:<MessageBody text={message.text} notify={notify}/>}/>}
 </div>;
}
