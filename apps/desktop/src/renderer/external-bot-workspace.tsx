import React,{useEffect,useRef,useState} from "react";
import {Icon,IconButton} from "@hetu/workbench-ui";
import type {WorkRef} from "@hetu/plugin-sdk";
import type {AgentEngine,AgentModel,SessionSnapshot} from "../agent-session-contract.ts";
import {desktop} from "./bridge.ts";
import {AgentLaunchPicker,type AgentPickerValue} from "./agent-launch-picker.tsx";
import {botExecutionChoice,fixedBotExecution,botSurfaceChoice,botExecutionModels} from "./bot-execution-choice.ts";
import {ExecutionNavigation,type ExecutionNavigationProps} from "./execution-navigation.tsx";
import {ExecutionPaneWorkspace} from "./execution-pane-workspace.tsx";
import {BotChatPane,type BotChat,type BotPaneHandle} from "./bot-chat-pane.tsx";
import {BotInspector} from "./bot-configuration.tsx";
import type {BotRequest} from "./bot-session-view.ts";
import {flushBotNames} from "./bot-name-inline.tsx";
import type {BotHomeOpen} from "../shared/bot-home.ts";

const views=new Map<string,{botId:string;sessionId?:string}>();
/** Bot目录与固定配置归Core；侧栏、详情和分屏沿共享工作面装配。 */
export function BotWorkspace({request,snapshot,work,preferences,notify,registerFlush,onClose,notices,navigation,initialBotId,createBot=false,visible=true,fileRequest}:{fileRequest?:BotHomeOpen;visible?:boolean;request:BotRequest;snapshot:SessionSnapshot;work?:WorkRef;preferences:any;notify(message:string):void;registerFlush(value:()=>Promise<void>):void;onClose():void;notices?:React.ReactNode;navigation:ExecutionNavigationProps;initialBotId?:string;createBot?:boolean}){
 const [rows,setRows]=useState<any[]>([]),[selected,setSelected]=useState<any>(),[sessions,setSessions]=useState<BotChat[]>([]),[session,setSession]=useState<any>(),[engines,setEngines]=useState<AgentEngine[]>([]),[models,setModels]=useState<AgentModel[]>([]),[templates,setTemplates]=useState<any[]>([]);
 const [name,setName]=useState(""),[purpose,setPurpose]=useState(""),[choice,setChoice]=useState<AgentPickerValue>({client:"codex"}),[surface,setSurface]=useState("gui"),[editing,setEditing]=useState(false),[newMode,setNewMode]=useState(false),[working,setWorking]=useState(false),[loading,setLoading]=useState(true);
 const [inspector,setInspector]=useState(()=>innerWidth>=1180),[inspectorView,setInspectorView]=useState<"home"|"history"|"settings">("home"),[homeId,setHomeId]=useState<string>();
 const [newChat,setNewChat]=useState<{bot:any;homeId?:string;paneId?:string}>(),[skipChatConfirm,setSkipChatConfirm]=useState(false),[sideChat,setSideChat]=useState<{paneId?:string;bot:any}>();
 const dialog=useRef<HTMLDialogElement>(null),newChatDialog=useRef<HTMLDialogElement>(null),sideDialog=useRef<HTMLDialogElement>(null),section=useRef<HTMLDivElement>(null),dialogOpener=useRef<HTMLElement>(),submitting=useRef(false),selection=useRef(0),catalogRead=useRef(0),operations=useRef(0),handles=useRef(new Map<string,BotPaneHandle>()),activePane=useRef<string>(),homePane=useRef<{scope:string;id:string}>(),live=useRef(true),currentBot=useRef<string>(),inspectorEpoch=useRef(0);
 currentBot.current=selected?.bot_ref.bot_id;
 const handledFile=useRef<string>();
 const scopeKey=JSON.stringify(work?[work.workspace_id,work.kind,work.object_id]:null),paneScope="bots:"+scopeKey+":"+(selected?.bot_ref.bot_id??"none"),botsEnabled=preferences?.agent_session?.bots_enabled!==false;
 const remember=(botId:string,sessionId?:string)=>{views.delete(scopeKey);views.set(scopeKey,{botId,sessionId});if(views.size>50)views.delete(views.keys().next().value!);};
 const perform=async<T,>(operation:()=>Promise<T>)=>{operations.current++;setWorking(true);try{return await operation();}finally{operations.current--;if(live.current)setWorking(operations.current>0);}};
 const flushChats=async()=>{for(const handle of handles.current.values())await handle.flush();};
 const flush=async()=>{await flushBotNames();await flushChats();};registerFlush(flush);
 const load=async()=>{setLoading(true);try{const data=await request({method:"list",limit:128});setRows(data.bots??[]);return data.bots??[];}finally{if(live.current)setLoading(false);}};
 const readChats=async(bot:any)=>{
  const ticket=++catalogRead.current,all:BotChat[]=[];let offset=0,revision:number|undefined,home:string|undefined;
  for(let page=0;page<32;page++){
   const found=await request({method:"sessions",bot_id:bot.bot_ref.bot_id,offset,limit:128,...(revision===undefined?{}:{expected_chat_catalog_revision:revision})});
   if(ticket!==catalogRead.current||!live.current)return;
   revision=found.chat_catalog_revision;home=found.home_session_id??undefined;all.push(...(found.sessions??[]));
   if(found.next_offset===null){setSessions(all);setHomeId(home);return all;}
   if(!Number.isSafeInteger(found.next_offset)||found.next_offset<=offset)throw Error("Bot聊天目录游标未推进，原聊天保留。");offset=found.next_offset;
  }
  throw Error("Bot聊天目录超过本次读取预算。");
 };
 const refreshChats=async()=>{if(selected)return readChats(selected);};
 const select=(row:any)=>perform(async()=>{
  await flush();const epoch=++selection.current,data=await request({method:"get",bot_id:row.bot_ref.bot_id});if(epoch!==selection.current)return;
  handles.current.clear();activePane.current=undefined;setSession(undefined);setSelected(undefined);setSessions([]);setHomeId(undefined);
  const found=await readChats(data);if(epoch!==selection.current||!found)return;
  const config=data.bot.config;setName(config.name);setPurpose(config.purpose);setChoice(botExecutionChoice(config.execution));setSurface(config.execution.surface);setEditing(false);setSelected(data);remember(data.bot_ref.bot_id,views.get(scopeKey)?.botId===data.bot_ref.bot_id?views.get(scopeKey)?.sessionId:undefined);
 });
 const waitHandle=async(id?:string)=>{for(let tries=0;tries<60;tries++){const handle=id?handles.current.get(id):handles.current.values().next().value;if(handle)return handle;await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));}throw Error("聊天已保存，请从侧栏打开原会话。");};
 const openCreated=async(id:string,botId:string,paneId?:string,start=false)=>{
  if(currentBot.current&&currentBot.current!==botId)return;
  await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));const handle=await waitHandle(paneId);await handle.navigate(id);if(start)await (await waitHandle(paneId)).start(id);remember(botId,id);
 };
 const createSession=async(bot:any,kind:"home"|"side",paneId?:string,execution?:BotChat["execution"],confirmed=false)=>{
  if(!botsEnabled)throw Error("Bots已在本机设置中停用，原聊天与草稿保留。");
  const currentChats=await request({method:"sessions",bot_id:bot.bot_ref.bot_id,limit:1});
  const originalHome=currentChats.home_session_id??undefined;
  if(kind==="home"&&originalHome&&!confirmed&&preferences?.agent_session?.confirm_new_bot_chat!==false){setSkipChatConfirm(false);setNewChat({bot,homeId:originalHome,paneId});return;}
  return perform(async()=>{
   await flush();const owner=kind==="home"?[...handles.current.entries()].find(([,handle])=>originalHome&&handle.tabIds().includes(originalHome))?.[0]??(homePane.current?.scope===paneScope?homePane.current.id:undefined):paneId;
   const receipt=await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:kind,...(kind==="home"?{expected_home_session_id:originalHome??null}:{}),...(execution?{execution}:{}),operation_key:crypto.randomUUID()});
   if(receipt.state!=="succeeded"||!receipt.result?.session_id)throw Error("原新建操作尚未完成，请查询原操作。");
   await readChats(bot);await openCreated(receipt.result.session_id,bot.bot_ref.bot_id,owner,true);
  });
 };
 const newSide=(bot:any,paneId?:string,provider?:string,execution?:BotChat["execution"])=>{
  if(execution||!provider||provider===bot.bot.config.execution.provider_id){void createSession(bot,"side",paneId,execution).catch(error=>notify(error.message));return;}
  setChoice({client:provider});setSurface(engines.find(engine=>engine.id===provider)?.chat?"gui":"tui");setSideChat({bot,paneId});
 };
 const submit=async()=>{
  if(submitting.current||!name.trim()||!purpose.trim()||!choice.model?.trim()||!engines.find(item=>item.id===choice.client)?.available)return;submitting.current=true;
  try{await perform(async()=>{
   const creating=newMode||!selected,config={name,purpose,execution:fixedBotExecution(choice,surface)};
   const result=await request(creating?{method:"create",config,operation_key:crypto.randomUUID()}:{method:"update",expected_ref:selected.bot_ref,patch:config,operation_key:crypto.randomUUID()});
   await load();setEditing(false);await select({bot_ref:result.bot_ref});if(creating){const data=await request({method:"get",bot_id:result.bot_ref.bot_id});await createSession(data,"home");}
  });}finally{submitting.current=false;}
 };
 const newBot=(opener?:HTMLElement)=>{if(!botsEnabled)return Promise.reject(Error("请先在本机设置中启用 Bots。"));dialogOpener.current=opener??document.activeElement as HTMLElement;return perform(async()=>{await flush();setNewMode(true);setName("");setPurpose("");setChoice({client:"codex"});setSurface("gui");setEditing(true);});};
 const configAttempt=useRef<{signature:string;input:Record<string,unknown>}>();
 const updateConfig=(patch:Record<string,unknown>)=>perform(async()=>{
  const fixed=selected,signature=JSON.stringify([fixed.bot_ref.bot_id,patch]);await flushChats();
  if(configAttempt.current&&configAttempt.current.signature!==signature)throw Error("原配置操作结果待核对，请先查询原操作。");
  const input=configAttempt.current?.input??{method:"update",expected_ref:fixed.bot_ref,patch,operation_key:crypto.randomUUID()};configAttempt.current={signature,input};
  try{await request(input);}catch(error){
   if((error as Error&{notSent?:boolean}).notSent){configAttempt.current=undefined;throw error;}
   const original=await request({method:"operation",operation_key:input.operation_key}).catch(()=>undefined);
   if(original?.state!=="succeeded"){if(original?.state==="rejected")configAttempt.current=undefined;throw error;}
  }
  configAttempt.current=undefined;await load();const latest=await request({method:"get",bot_id:fixed.bot_ref.bot_id});if(live.current)setSelected((current:any)=>current?.bot_ref.bot_id===fixed.bot_ref.bot_id?latest:current);
 });
 const changeBot=(method:"pause"|"resume"|"archive"|"restore")=>perform(async()=>{const fixed=selected;await flush();await request({method,expected_ref:fixed.bot_ref,operation_key:crypto.randomUUID()});await load();const latest=await request({method:"get",bot_id:fixed.bot_ref.bot_id});setSelected(latest);});
 useEffect(()=>{live.current=true;if(innerWidth<760)navigation.layout.onNavigation(false);void load().then(async items=>{if(live.current&&items.length)await select(items.find((item:any)=>item.bot_ref.bot_id===(fileRequest?.bot_id??initialBotId??views.get(scopeKey)?.botId))??items[0]);if(live.current&&createBot)await newBot();}).catch(error=>notify(error.message));void desktop.agentSession("catalog").then(setEngines).catch(error=>notify(error.message));void request({method:"templates"}).then(value=>setTemplates(value.templates??value.items??[])).catch(()=>{});return()=>{live.current=false;++selection.current;++catalogRead.current;};},[]);
 useEffect(()=>{let active=true;setModels([]);void desktop.agentSession("model_options",{client:choice.client}).then(value=>{if(active)setModels(value);}).catch(()=>{});return()=>{active=false;};},[choice.client]);
 useEffect(()=>{const current=dialog.current,previous=dialogOpener.current??document.activeElement as HTMLElement;if(editing){current?.showModal();current?.querySelector<HTMLInputElement>('input[aria-label="名称"]')?.focus();}else current?.close();return()=>{current?.close();if(editing&&!submitting.current)requestAnimationFrame(()=>{if(previous.isConnected)previous.focus();});};},[editing]);
 useEffect(()=>{const current=newChatDialog.current,previous=document.activeElement as HTMLElement;if(newChat)current?.showModal();return()=>{current?.close();if(newChat)requestAnimationFrame(()=>{if(previous.isConnected)previous.focus();});};},[newChat]);
 useEffect(()=>{const current=sideDialog.current,previous=document.activeElement as HTMLElement;if(sideChat)current?.showModal();return()=>{current?.close();if(sideChat)requestAnimationFrame(()=>{if(previous.isConnected)previous.focus();});};},[sideChat]);
 useEffect(()=>{let width=innerWidth;const resize=()=>{const previous=width;width=innerWidth;if(previous<1180||width>=1180)return;const epoch=inspectorEpoch.current;void flushBotNames().then(()=>{if(live.current&&inspectorEpoch.current===epoch&&innerWidth<1180)setInspector(false);}).catch(error=>notify(error.message));};window.addEventListener("resize",resize);return()=>window.removeEventListener("resize",resize);},[]);
 useEffect(()=>{let active=true;const unsubscribe=desktop.onAgentSession(event=>{if(event.type!=="bots/configuration")return;void load().catch(()=>{});if(event.bot_ref?.bot_id===selected?.bot_ref.bot_id)void request({method:"get",bot_id:event.bot_ref.bot_id}).then(value=>{if(active)setSelected(value);}).catch(()=>{});});return()=>{active=false;unsubscribe();};},[selected?.bot_ref.bot_id]);
 useEffect(()=>{const recovered=(event:Event)=>{const receipt=(event as CustomEvent).detail;if(receipt.kind!=="bot_chat_creation"||receipt.bot_ref?.bot_id!==selected?.bot_ref.bot_id)return;void perform(async()=>{await refreshChats();await openCreated(receipt.session_id,receipt.bot_ref.bot_id,receipt.chat_kind==="home"?homePane.current?.id:activePane.current,false);}).catch(error=>notify(error.message));};window.addEventListener("hetu:bot-operation",recovered);return()=>window.removeEventListener("hetu:bot-operation",recovered);},[selected?.bot_ref.bot_id]);
 useEffect(()=>{
  if(!fileRequest||handledFile.current===fileRequest.request_id||loading||working||!selected)return;
  let active=true;
  void (async()=>{if(selected.bot_ref.bot_id!==fileRequest.bot_id){const row=rows.find(row=>row.bot_ref.bot_id===fileRequest.bot_id);if(!row)throw Error("原Bot不在当前工作区。");await select(row);return;}
   handledFile.current=fileRequest.request_id;const handle=await waitHandle(activePane.current);if(!active)return;await handle.openHomeFile(fileRequest.path);
  })().catch(error=>{if(active)notify(error.message);});return()=>{active=false;};
 },[fileRequest?.request_id,selected?.bot_ref.bot_id,loading,working]);
 const navigate=async(id:string)=>{const handle=await waitHandle(activePane.current);await handle.navigate(id);};
 const leave=(action:()=>void|Promise<void>)=>perform(async()=>{await flush();await action();});
 const nav:ExecutionNavigationProps={...navigation,active:"bots",botsEnabled,busy:working||loading,bots:rows.map(row=>({id:row.bot_ref.bot_id,name:row.bot.config.name,purpose:row.bot.config.purpose,status:row.bot.status})),botId:selected?.bot_ref.bot_id,botSessions:sessions,botSessionId:session?.session_id,
  layout:{...navigation.layout,onScope:target=>leave(()=>navigation.layout.onScope?.(target)),onWorkSurface:navigation.layout.onWorkSurface?page=>leave(()=>navigation.layout.onWorkSurface!(page)):undefined,onLibrary:()=>void leave(navigation.layout.onLibrary).catch(error=>notify(error.message))},
  onSession:id=>leave(()=>navigation.onSession(id)),onBot:async id=>{if(innerWidth<760)navigation.layout.onNavigation(false);if(id===selected?.bot_ref.bot_id&&session){await navigate(session.session_id);return;}const row=rows.find(row=>row.bot_ref.bot_id===id);if(row)await select(row);},onBotSession:navigate,onSessions:()=>void leave(navigation.onSessions).catch(error=>notify(error.message)),onBots:()=>{},onNewBot:()=>void newBot().catch(error=>notify(error.message)),onComputer:()=>void leave(navigation.onComputer).catch(error=>notify(error.message)),onRefresh:()=>void load().catch(error=>notify(error.message))};
 const requests=[...(session?.external?.approvals??[]),...(session?.external?.questions??[]),...(session?.external?.elicitations??[]),...(session?.requests??[])];
 const changeChoice=(value:AgentPickerValue)=>{const target=engines.find(engine=>engine.id===value.client)?.chat===false?"tui":surface;setChoice(botSurfaceChoice(value,target));setSurface(target);};
 const changeSurface=(value:string)=>{setSurface(value);setChoice(choice=>botSurfaceChoice(choice,value));};
 const choiceModels=botExecutionModels(models,choice.client,surface),speed=choice.client==="codex"?{value:choice.service_tier,onChange:(tier:string|null)=>setChoice(value=>({...value,service_tier:tier}))}:undefined;
 return <div ref={section} className="bot-workspace" data-navigation-open={navigation.layout.navigationVisible} data-inspector-open={inspector}>
  <ExecutionNavigation {...nav}/>
  <div className="bot-workspace-center">{notices}{selected?<ExecutionPaneWorkspace key={paneScope} scope={paneScope} homeSessionId={homeId} notify={notify}>{pane=>{
   if(homePane.current?.scope!==paneScope)homePane.current={scope:paneScope,id:pane.id};
   return <BotChatPane visible={visible} beforeResult={flush} workspaceBusy={working} pane={pane} scope={paneScope} selected={selected} sessions={sessions} homeId={homeId} ensureHome={homePane.current.id===pane.id} initialSessionId={views.get(scopeKey)?.botId===selected.bot_ref.bot_id?views.get(scopeKey)?.sessionId:undefined} request={request} work={work} preferences={preferences} engines={engines} notify={notify} onNew={(kind,provider,execution)=>{if(kind==="side")newSide(selected,pane.id,provider,execution);else void createSession(selected,"home",pane.id).catch(error=>notify(error.message));}} onSessionsChanged={refreshChats} onCurrent={value=>{activePane.current=pane.id;setSession((previous:any)=>previous===value?previous:value);if(value)remember(selected.bot_ref.bot_id,value.session_id);}} onRegister={handle=>handles.current.set(pane.id,handle)} onUnregister={()=>handles.current.delete(pane.id)} onSettings={()=>{++inspectorEpoch.current;setInspector(true);setInspectorView("settings");}} onInspector={()=>{const epoch=++inspectorEpoch.current;void flushBotNames().then(()=>{if(inspectorEpoch.current===epoch)setInspector(value=>!value);}).catch(error=>notify(error.message));}} inspector={inspector} navigationVisible={navigation.layout.navigationVisible} onNavigation={visible=>navigation.layout.onNavigation(visible)} onClose={()=>void leave(onClose).catch(error=>notify(error.message))} onSave={updateConfig}/>;
  }}</ExecutionPaneWorkspace>:<section className="bot-main"><header className="bot-chat-header">{!navigation.layout.navigationVisible&&<IconButton icon="sidebar" label="展开左侧栏" onClick={()=>navigation.layout.onNavigation(true)}/>}<span/><IconButton icon="close" label="关闭外部工作面" onClick={onClose}/></header><div className="bot-empty">{loading||working?<p role="status">正在读取 bots…</p>:<><Icon name="comment" size={28}/><h3>让 bot 接手当前任务</h3><p>选择一个 bot 继续，或创建新的 bot。</p><button className="primary" onClick={event=>void newBot(event.currentTarget).catch(error=>notify(error.message))}>新建 bot</button></>}</div></section>}</div>
  {inspector&&<BotInspector key={selected?.bot_ref.bot_id??"empty"} selected={selected} session={session} sessions={sessions} engines={engines} view={inspectorView} onView={setInspectorView} onClose={()=>{++inspectorEpoch.current;setInspector(false);requestAnimationFrame(()=>section.current?.querySelector<HTMLButtonElement>('.execution-pane[data-active=true] [aria-label="切换 Bot 详情"]')?.focus());}} onOpenSession={navigate} onSave={updateConfig} onStatus={changeBot} requests={requests} onRequest={item=>handles.current.get(activePane.current??"")?.showRequest(item)} busy={working} notify={notify}/ >}
  {newChat&&<dialog ref={newChatDialog} className="bot-new-chat-dialog" aria-labelledby="bot-new-chat-title" onCancel={event=>{event.preventDefault();event.stopPropagation();if(!working)setNewChat(undefined);}} onKeyDown={event=>{if(event.key==="Escape")event.stopPropagation();}}><h2 id="bot-new-chat-title">开始新的主聊天？</h2><p>{newChat.bot.bot.config.name}将使用新的主聊天。原聊天和草稿保留，可以从聊天历史重新打开。</p><label><input type="checkbox" checked={skipChatConfirm} disabled={working} onChange={event=>setSkipChatConfirm(event.target.checked)}/>不再询问</label><footer><button type="button" autoFocus disabled={working} onClick={()=>setNewChat(undefined)}>取消</button><button type="button" className="primary" disabled={working||!botsEnabled} onClick={()=>void perform(async()=>{const fixed=newChat;if(fixed.bot.bot_ref.sha256!==selected?.bot_ref.sha256||fixed.homeId!==homeId)throw Error("Bot或主聊天已变化，请重新选择。");if(skipChatConfirm){const state=await desktop.settings("get");await desktop.settings("update",{expected_revision:state.revision,patch:{agent_session:{confirm_new_bot_chat:false}}});}setNewChat(undefined);await createSession(fixed.bot,"home",fixed.paneId,undefined,true);}).catch(error=>notify(error.message))}>开始新的主聊天</button></footer></dialog>}
  {sideChat&&<dialog ref={sideDialog} className="bot-create-dialog bot-side-chat-dialog" aria-labelledby="bot-side-chat-title" onKeyDown={event=>{if(event.key==="Escape")event.stopPropagation();}} onCancel={event=>{event.preventDefault();event.stopPropagation();if(!working)setSideChat(undefined);}}><header><h2 id="bot-side-chat-title">新的旁支聊天</h2><IconButton icon="close" label="取消旁支聊天" onClick={()=>setSideChat(undefined)}/></header><p>{sideChat.bot.bot.config.name}</p><AgentLaunchPicker value={choice} onChange={changeChoice} engines={engines.filter(engine=>engine.id!=="shell")} models={choiceModels} speed={speed} allowDefault={false} customModelLabel="助手模型" footer={<div className="bot-surface-choice" role="group" aria-label="运行方式"><button type="button" disabled={!engines.find(engine=>engine.id===choice.client)?.chat} aria-pressed={surface==="gui"} onClick={()=>changeSurface("gui")}>聊天</button><button type="button" aria-pressed={surface==="tui"} onClick={()=>changeSurface("tui")}>终端</button></div>}/><footer><button onClick={()=>setSideChat(undefined)}>取消</button><button className="primary" disabled={working||!choice.model||!engines.find(engine=>engine.id===choice.client)?.available} onClick={()=>{const fixed=sideChat;setSideChat(undefined);void createSession(fixed.bot,"side",fixed.paneId,fixedBotExecution(choice,surface)).catch(error=>notify(error.message));}}>开始聊天</button></footer></dialog>}
  {editing&&<dialog ref={dialog} className="bot-create-dialog" aria-labelledby="bot-create-title" onCancel={event=>{event.preventDefault();event.stopPropagation();if(!working)setEditing(false);}} onKeyDown={event=>{if(event.nativeEvent.isComposing)return;if(event.key==="Escape"){event.stopPropagation();return;}if(event.key==="Enter"&&(event.metaKey||event.ctrlKey)){event.preventDefault();void submit().catch(()=>{});}}}>
   <header><h2 id="bot-create-title">新建 bot</h2><IconButton icon="close" label="关闭 Bot 配置" disabled={working} onClick={()=>setEditing(false)}/></header>
   <form onSubmit={event=>{event.preventDefault();void submit().catch(()=>{});}}>
    <div className="bot-create-name"><span className="bot-avatar" aria-hidden="true">{Array.from(name)[0]||<Icon name="comment" size={28}/>}</span><input autoFocus aria-label="名称" placeholder="名称" maxLength={100} value={name} onChange={event=>setName(event.target.value)}/></div>
    <textarea aria-label="身份" placeholder="它是谁，负责做什么" rows={5} maxLength={8000} value={purpose} onChange={event=>setPurpose(event.target.value)}/>
    <div className="bot-runs-on"><div><span>电脑</span><div className="agent-launch-value"><Icon name="terminal" size={14}/>本地{navigator.platform.includes("Mac")?" Mac":"电脑"}</div></div><AgentLaunchPicker value={choice} onChange={changeChoice} engines={engines.filter(item=>item.id!=="shell")} models={choiceModels} speed={speed} customModelLabel="助手模型" disabled={working} footer={<div className="bot-surface-choice" role="group" aria-label="运行方式"><button type="button" disabled={!engines.find(item=>item.id===choice.client)?.chat} aria-pressed={surface==="gui"} onClick={()=>changeSurface("gui")}><Icon name="comment" size={14}/>聊天</button><button type="button" aria-pressed={surface==="tui"} onClick={()=>changeSurface("tui")}><Icon name="terminal" size={14}/>终端</button></div>}/></div>
    <footer><span/>{!!templates.length&&newMode&&!name&&!purpose&&<details><summary><Icon name="grid" size={14}/>模板</summary><div>{templates.map(item=><button key={item.id??item.name} type="button" onClick={()=>{setName(item.name??item.label??"");setPurpose(item.purpose??item.config?.purpose??"");}}>{item.name??item.label}</button>)}</div></details>}<button className="primary" disabled={working||!name.trim()||!purpose.trim()||!choice.model?.trim()||!engines.find(item=>item.id===choice.client)?.available}>{working?"正在保存…":"创建"}<kbd aria-hidden>{navigator.platform.includes("Mac")?"⌘":"Ctrl"}↵</kbd></button></footer>
   </form>
  </dialog>}
 </div>;
}
