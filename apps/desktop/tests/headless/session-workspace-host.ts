import {build} from "esbuild";
import {createServer,type ServerResponse} from "node:http";
import {createConnection} from "node:net";
import {mkdtemp,mkdir,readFile,writeFile} from "node:fs/promises";
import {spawnSync} from "node:child_process";
import os from "node:os";
import path from "node:path";
import {AppServer} from "../../src/main/rpc.ts";
import {AgentSessions} from "../../src/main/agent/session-manager.ts";
import {ActivityInbox} from "../../src/main/activity-inbox.ts";
import {itemActivityId, readActivityItems} from "../../src/main/activity-items.ts";
import {SessionViews} from "../../src/main/agent/session-views.ts";
import {RecoveryStore} from "../../src/main/recovery.ts";
import {ReadingStateStore} from "../../src/main/reading-state.ts";
import {fixtureBinary,machineBinary} from "../acceptance-paths.ts";
import type {WorkRef} from "@hetu/plugin-sdk";
import type {SessionLaunch} from "../../src/agent-session-contract.ts";
import {prepareCodexModelEngine} from "../fixtures/codex-model-engine.ts";
import {Authoring} from "../../src/main/authoring.ts";
import {workHandoff} from "../../src/main/workbench-handoff.ts";
import {isDesktopCodex} from "../../src/main/agent/desktop-codex-session.ts";
import {ExternalAgentSession} from "../../src/main/agent/external-agent-session.ts";
import {ProcessSession} from "../../src/main/agent/process-session.ts";
import {ExternalExecutionJournal,externalExecution,externalRequestWrites,resetBotCodexAccount} from "../../src/main/external-execution.ts";
import {ExecutionSettings} from "../../src/main/execution-settings.ts";
import {SettingsReview} from "../../src/main/settings.ts";
import {prepareAgentContext} from "../../src/main/agent/fixed-context.ts";
import {isCrewRequest,requestCrew} from "../../src/main/agent/crew-service.ts";
import {importNotificationSound,loadNotificationAudio} from "../../src/main/notification-sound.ts";
import {defaultNotificationSound} from "../../src/shared/notification-sound.ts";
import type {Page} from "@playwright/test";

export async function connectSessionWorkspacePage(page:Page,host:{url:string;work:WorkRef;preferences:unknown},options:{platform?:string;view?:string}={}){
  await page.addInitScript(({work,preferences,platform})=>{
    const w=window as any,listeners=new Set<(event:any)=>void>(),preferenceListeners=new Set<(event:any)=>void>(),chromeListeners=new Set<(event:any)=>void>(),closeListeners=new Set<()=>Promise<void>>();
    if(platform)Object.defineProperty(navigator,"platform",{value:platform});
    const events=new EventSource("/events");events.onmessage=event=>{const value=JSON.parse(event.data);if(value.type==="preferences"){for(const listener of preferenceListeners)listener(value.value);return;}for(const listener of listeners)listener(value);};
    const invoke=async(method:string,args:any[])=>{const response=await fetch("/rpc",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({method,args})});const value=await response.json();if(value.error)throw Error(value.error);if(method==="settings"&&args[0]==="notification_sound_preview"&&value.value)value.value.bytes=Uint8Array.from(value.value.bytes);return value.value;};
    w.hetuDesktop=new Proxy({agentSessionHost:true,onAgentSession:(listener:any)=>{listeners.add(listener);return()=>listeners.delete(listener);},onPreferences:(listener:any)=>{preferenceListeners.add(listener);return()=>preferenceListeners.delete(listener);},onWindowChrome:(listener:any)=>{chromeListeners.add(listener);return()=>chromeListeners.delete(listener);},onBeforeClose:(listener:()=>Promise<void>)=>{closeListeners.add(listener);return()=>closeListeners.delete(listener);}},{get:(target:any,key:string)=>key in target?target[key]:(...args:any[])=>invoke(key,args)});
    w.hetuDesktop.onNotificationAudio = () => () => {};
    w.sessionFixture={work,preferences,beforeClose:async()=>{for(const listener of closeListeners)await listener();},nativeBlur:()=>{for(const listener of chromeListeners)listener({blurred:true});}};
  },{work:host.work,preferences:host.preferences,platform:options.platform});
  await page.goto(host.url+(options.view?"?view="+options.view:""));
}

/** 仅替换Electron传输；会话、输入围栏、PTY、编辑器和Core均使用生产实现。 */
export async function sessionWorkspaceHost(launch:SessionLaunch={client:"shell",surface:"tui",title:"原终端"},renderFaults=false,enableBots=false,workKind:"novel"|"drama"="novel",externalFixture?:string|{client:SessionLaunch["client"];source:string},codexState?:Record<string,unknown>){
  const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-session-workspace-")),profile=path.join(folder,"profile"),workspace=path.join(folder,"作品");
  await mkdir(profile);
  const seeded=spawnSync(fixtureBinary("external_execution_fixture"),[workspace,path.join(folder,"collaboration")],{encoding:"utf8"});
  if(seeded.error)throw seeded.error;
  if(seeded.status!==0)throw Error(seeded.stderr || `夹具执行失败（${seeded.status ?? seeded.signal}）`);
  let work:WorkRef=JSON.parse(seeded.stdout).work_ref;
  const previous=process.env.HETU_LOCAL_SETTINGS_DIR,previousCollaboration=process.env.HETU_COLLABORATION_DIR;
  process.env.HETU_LOCAL_SETTINGS_DIR=path.join(profile,"local-settings");
  process.env.HETU_COLLABORATION_DIR=path.join(folder,"collaboration");
  let core:AppServer;
  try{core=await AppServer.open(machineBinary("hetu-app-server"),workspace);}
  finally{if(previous===undefined)delete process.env.HETU_LOCAL_SETTINGS_DIR;else process.env.HETU_LOCAL_SETTINGS_DIR=previous;if(previousCollaboration===undefined)delete process.env.HETU_COLLABORATION_DIR;else process.env.HETU_COLLABORATION_DIR=previousCollaboration;}
  if(workKind==="drama"){
    const made=await core.request("workspace/request",{action:"hetu.drama.projects.create",contract_revision:"1",input:{title:"目录隔离剧本",mode:"original",operation_key:"fixture-drama"}});
    if(made.status!=="succeeded")throw Error(JSON.stringify(made));
    const listed=await core.request("workspace/request",{action:"hetu.works.list",contract_revision:"1",input:{}});
    work=listed.data.works.find((item:any)=>item.work_ref.kind==="drama").work_ref;
  }
  const clients=new Set<ServerResponse>(),calls:{method:string;args:any[]}[]=[],recovery=new RecoveryStore(),pendingRpc=new Set<Promise<unknown>>();let shuttingDown=false;
  let chosenSkillFolders: string[] = [];
  const openedSkillFolders: string[] = [];
  const reading=new ReadingStateStore(path.join(profile,"reading"),recovery),views=new SessionViews();
  const ptyHostScript = process.env.HETU_PTY_TEST_WORKER;
  const codexHostScript = process.env.HETU_CODEX_TEST_WORKER;
  const fixtureClient=typeof externalFixture==="object"?externalFixture.client:launch.client;
  const claudeFixture=!!externalFixture&&["claude-code","claude-agent-teams"].includes(fixtureClient);
  const terminalFixture=claudeFixture||!!externalFixture&&["pi","opencode","opencode2"].includes(fixtureClient)&&launch.surface==="tui";
  const broadcast=(event:unknown)=>{for(const client of clients)client.write("data: "+JSON.stringify(event)+"\n\n");};
  const activity=new ActivityInbox(path.join(profile,"activity.json"),()=>broadcast({type:"activity_changed"}));
  const sessions=new AgentSessions({profile,...(externalFixture?{machineMcpBinary:machineBinary("hetu-mcp")}:{}),
    ...(terminalFixture?{machineDirectory:path.join(folder,"collaboration"),machineNodeBinary:process.execPath,
      machineRelay:path.resolve("dist/agent-mcp-relay.mjs"),ptyHostScript:ptyHostScript??path.resolve("dist/agent-pty-host.cjs")}:{}),
    ...(!terminalFixture&&(ptyHostScript||codexHostScript)?{ptyHostScript,codexHostScript,machineNodeBinary:process.execPath}:{}),emit:event=>{
    if(event.type==="snapshot")activity.observe(event.snapshot);
    if(event.type==="agent_attention"&&(event.kind==="complete"||event.kind==="failed"))void activity.settle(event,sessions.notificationTitle(event)??"会话").catch(()=>{});
    broadcast(event);
  }});
  const crew=sessions.crew;
  const previousCodex=process.env.HETU_CODEX_BIN,previousHome=process.env.CODEX_HOME,previousShell=process.env.HETU_SHELL_BIN;
  // 验证真实PTY与输入，不加载作者的交互式Shell启动脚本。
  if(process.platform!=="win32")process.env.HETU_SHELL_BIN="/bin/sh";
  const model=launch.client==="codex"?await prepareCodexModelEngine(folder):undefined;
  if(model&&codexState)await writeFile(path.join(folder,"control.json"),JSON.stringify(codexState));
  if(model){process.env.HETU_CODEX_BIN=model.binary;process.env.CODEX_HOME=path.join(folder,"codex-home");}
  const providerKey="HETU_"+fixtureClient.replaceAll("-","_").toUpperCase()+"_BIN",protocolLog=path.join(folder,"external-wire.jsonl");
  const previousProvider=process.env[providerKey],previousLog=process.env.TEST_PROTOCOL_LOG;
  const previousClaudeConfig=process.env.CLAUDE_CONFIG_DIR;
  if(externalFixture){
    const binary=path.join(folder,"provider");
    const source=typeof externalFixture==="string"?externalFixture:externalFixture.source;
    await writeFile(binary,source.replace("NODE",process.execPath),{mode:0o700});
    await writeFile(protocolLog,"");
    process.env[providerKey]=binary;process.env.TEST_PROTOCOL_LOG=protocolLog;
    if(claudeFixture)process.env.CLAUDE_CONFIG_DIR=path.join(folder,"claude");
  }
  const original=await sessions.create(work,launch.surface,launch);
  await original.start();
  const initialSettings=await core.request("local_settings/host",{method:"get",input:{}});
  let settingState=await core.request("local_settings/host",{method:"update",input:{expected_revision:initialSettings.revision,patch:{appearance:"light",autosave:false,agent_session:{bots_enabled:enableBots,terminal_gpu:"off",default_surface:"tui"}},operation_key:"isolated-session-settings"}});
  const preferences=settingState.preferences;
  let failPreferenceReceipt=false,failPreferenceRead=false;
  const settings=new SettingsReview(async(method,input)=>{const result=await core.request("local_settings/host",{method,input});if(method==="update"&&failPreferenceReceipt){failPreferenceReceipt=false;throw Error("原保存回执暂未送达。");}return result;},recovery,path.join(profile,"settings-journal.json"));
  async function publishPreferences(){settingState=await settings.get();for(const client of clients)client.write("data: "+JSON.stringify({type:"preferences",value:{...settingState.preferences,settings_revision:settingState.revision}})+"\n\n");}
  const read=(action:string,input:any={})=>core.request("workspace/request",{action,contract_revision:"1",input});
  const journal=new ExternalExecutionJournal(profile),collaboration=path.join(folder,"collaboration"),runtimeCli=path.join(folder,"runtime-cli");
  if(enableBots){
    const connected=await read("hetu.collaboration.authorize_workspace",{client_adapter:"codex",collaboration_path:collaboration,work_ref:work,operation_key:"fixture-codex-connect"});
    if(connected.status!=="succeeded")throw Error(JSON.stringify(connected));
    const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
    const env=["HETU_LOCAL_SETTINGS_DIR="+path.join(profile,"local-settings"),"HETU_PLUGIN_NODE="+process.execPath,
      ...(model?["HETU_CODEX_BIN="+model.binary,"CODEX_HOME="+path.join(folder,"codex-home")]:[]),
      ...(terminalFixture?[providerKey+"="+path.join(folder,"provider"),"TEST_PROTOCOL_LOG="+protocolLog]:[]),
      ...(claudeFixture?["CLAUDE_CONFIG_DIR="+path.join(folder,"claude")]:[])];
    await writeFile(runtimeCli,"#!/bin/sh\nexec env "+[...env,machineBinary("hetu")].map(quote).join(" ")+" \"$@\"\n",{mode:0o700});
  }
  let refuseBotResize=false,refusedBotResizes=0;
  const rawBotRequest=async(input:any)=>{
    if(input.method==="session_resize"&&refuseBotResize){refuseBotResize=false;refusedBotResizes++;return {status:"failed",error:{code:"hetu.workspace_busy",message:"另一操作正在使用此工作区。"}};}
    const scoped=["capabilities","providers","templates","operation"].includes(input.method)?input:{...input,work_ref:work};
    const value=await externalExecution(runtimeCli,collaboration,"hetu.bots.request",scoped);
    if(value.status==="succeeded"&&["update","pause","resume","archive","restore"].includes(input.method))for(const client of clients)client.write("data: "+JSON.stringify({type:"bots/configuration",bot_ref:value.data.bot_ref})+"\n\n");
    return value;
  };
  const botRequest=(input:any)=>journal.dispatch(work,"bots",input,()=>rawBotRequest(input));
  let loseToolReceipt=false,loseSkillReceipt=false,loseHomeReceipt=false,holdSkillProjects=false,releaseSkillProjects:(()=>void)|undefined,holdBotCatalog=false;
  const botCatalogWaiters=new Set<()=>void>();
  const releaseBotCatalog=()=>{holdBotCatalog=false;for(const release of botCatalogWaiters)release();botCatalogWaiters.clear();};
  const botRunNotices: import("../../src/shared/bot-notifications.ts").BotRunNotice[] = [];
  const executionSettings=new ExecutionSettings({chooseSkillFolders:async()=>chosenSkillFolders,openSkillFolder:async directory=>{openedSkillFolders.push(directory);},profile,runtimeDirectory:path.dirname(machineBinary("hetu-mcp")),desktopDist:path.resolve("dist"),cliBinary:enableBots?runtimeCli:machineBinary("hetu"),request:async(method,input)=>{const result=await (method==="local_settings/host"&&input.method==="bots"&&(input.input as any)?.method==="resources"?core.botResources(input.input as Record<string,unknown>):core.request(method,input));if(loseToolReceipt&&method==="local_settings/host"&&input.method==="bots"&&(input.input as any)?.method==="tools_put"){loseToolReceipt=false;throw Error("工具回执丢失夹具");}if(loseSkillReceipt&&method==="local_settings/host"&&input.method==="bots"&&["skills_put","skills_project_put"].includes((input.input as any)?.method)){loseSkillReceipt=false;throw Error("技能来源回执丢失夹具");}if(loseHomeReceipt&&method==="local_settings/host"&&input.method==="bots"&&["home_write","home_archive","memory_edit","memory_forget","memory_undo","memory_apply"].includes((input.input as any)?.method)){loseHomeReceipt=false;throw Error("Bot资料回执丢失夹具");}return result;},inspectConnection:async()=>({}),open:async()=>{},confirm:async()=>false,works:()=>[{work_ref:work,title:"隔离小说"}],projects:()=>[{id:work.workspace_id,label:"隔离小说",root:workspace}],botRunFailure:async notice=>{botRunNotices.push(notice);},openBotFile:async request=>{for(const client of clients)client.write("data: "+JSON.stringify({type:"bots/open-file",...request})+"\n\n");},changed:bot_ref=>{for(const client of clients)client.write("data: "+JSON.stringify({type:"bots/configuration",bot_ref})+"\n\n");},activity:(bot_id,kind)=>{for(const client of clients)client.write("data: "+JSON.stringify({type:"bots/activity",bot_id,kind})+"\n\n");}});
  async function closeBotRuntime(){
    if(!enableBots)return;
    const service=path.join(collaboration,"sessions/generic");let instance:any;
    try{instance=JSON.parse(await readFile(path.join(service,"instance.json"),"utf8"));}catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return;throw error;}
    const lease=JSON.parse(await readFile(path.join(service,"lease.json"),"utf8"));
    if(lease.pid!==instance.pid||lease.instance!==instance.instance)throw Error("测试宿主身份无法核对，未发送停止信号。");
    await new Promise<void>((resolve,reject)=>{
      const socket=createConnection({host:"127.0.0.1",port:instance.port});let data="";
      socket.setTimeout(5000,()=>socket.destroy(Error("测试宿主回读超时。")));socket.on("error",reject);
      socket.once("connect",()=>socket.write(JSON.stringify({secret:instance.secret,input:{method:"list",limit:1}})+"\n"));
      socket.on("data",chunk=>{data+=chunk;if(!data.includes("\n"))return;socket.destroy();try{if(JSON.parse(data).ok!==true)throw Error("测试宿主认证失败。");resolve();}catch(error){reject(error);}});
    });
    process.kill(instance.pid,"SIGTERM");
    for(let attempt=0;attempt<150;attempt++){try{process.kill(instance.pid,0);}catch(error){if((error as NodeJS.ErrnoException).code==="ESRCH")return;throw error;}await new Promise(resolve=>setTimeout(resolve,100));}
    throw Error("本轮Bot测试宿主未正常退出。");
  }
  const authoring=new Authoring(work,path.join(profile,"author"),recovery,read,()=>true);
  const documents=await read("hetu.documents.list",{work_ref:work,limit:100});
  if(documents.status!=="succeeded")throw Error(JSON.stringify(documents));
  let failSelect=false,failStart=false,delayedSelect:string|undefined,releaseSelection:(()=>void)|undefined,delayedResize=false;
  const resizeWaiters = new Set<() => void>();
  function releaseResize() {
    delayedResize = false;
    for (const release of resizeWaiters) release();
    resizeWaiters.clear();
  }
  async function agentSession(method:string,input:any={}){
    if(method==="activity_list"){
      const rows=await activity.list(input.retained,input.include_read===true);
      if(!enableBots)return rows;
      const items=await readActivityItems((domain, input)=>executionSettings.request(domain,input),
        reference=>JSON.stringify(reference)===JSON.stringify(work));
      return [...rows,...await activity.filterItems(items,input.retained)].sort((a,b)=>b.at-a.at);
    }
    if(method==="activity_item"){
      const item=await executionSettings.request("bot_items",{method:"items_get",bot_id:input.item_ref.bot_id,item_id:input.item_ref.item_id});
      if(itemActivityId(item)!==input.id||item.item_ref.sha256!==input.item_ref.sha256||item.group!=="needs_you")throw Error("原事项已变化，请更新列表。");
      return {item_ref:item.item_ref,work_ref:work};
    }
    if(method==="activity_item_seen")return activity.markItem(input.id);
    if(method==="activity_open"){
      const row=await activity.find(input.id);
      if(!row)throw Error("此活动已处理，请更新列表。");
      return sessions.resolveActivity(row.target);
    }
    if(method==="activity_mark"){await activity.mark(input.ids,input.unread,input.item_ids);return activity.list();}
    if(input.work_ref&&JSON.stringify(input.work_ref)!==JSON.stringify(work))throw Error("作品不属于隔离工作区。");
    if(enableBots&&method==="runtime_pending")return journal.read(work);
    if(enableBots&&method==="runtime_view_release"){views.release(input);return;}
    if(enableBots&&method==="runtime_view_status")return {binding:views.read(input.view_id,work,1,input.view_instance)};
    if(enableBots&&method==="runtime_view_bind"){
      views.begin(input.view_id,input.view_instance,work,1);
      const value=await botRequest({method:"session_get",session_id:input.session_id});
      if(value.status!=="succeeded")throw Error(value.error?.message);
      return {binding:views.bind(input.view_id,input.session_id,work,1,input.view_instance)};
    }
    if (enableBots && method === "runtime" && input.domain === "bots" && input.input.method === "shell_quick_command") {
      const fixed = input.input;
      const check = () => views.assert({...input, session_id:fixed.session_id}, work, 1);
      const data = await sessions.launchBotShellQuickCommand(work, fixed, fixed.quick_command,
        async () => (await settings.preferences()).preferences, check, async () => {
          const result = await rawBotRequest({method:"session_read", session_id:fixed.session_id, limit:1});
          if (result.status !== "succeeded") throw Error(result.error?.message);
          return result.data;
        });
      return {status:"succeeded", data};
    }
    if(enableBots&&method==="runtime"&&input.domain==="bots")return journal.dispatch(work,"bots",input.input,async()=>{
      if(input.input.session_id&&input.view_id!==undefined)views.assert({...input,session_id:input.input.session_id},work,1);
      if(input.input.method==="session_account_reset"){
        const check=()=>views.assert({...input,session_id:input.input.session_id},work,1);
        check();
        const value=await rawBotRequest({method:"session_get",session_id:input.input.session_id});
        if(value.status!=="succeeded")throw Error(value.error?.message);
        const data=await resetBotCodexAccount(collaboration,{...input.input,work_ref:work},check);
        check();
        return {status:"succeeded",data};
      }
      const writing=externalRequestWrites(input.input);if(writing)await journal.before(work,"bots",input.input);
      const value=await rawBotRequest(input.input);
      if(writing||input.input.method==="operation")await journal.after(work,"bots",input.input.operation_key,value);
      if(/^(session_worker_|session_background_command|session_account_usage$)/.test(input.input.method))views.assert({...input,session_id:input.input.session_id},work,1);
      return value;
    });
    if(method==="runtime"&&input.domain==="bots"&&input.input?.method==="list")return {status:"succeeded",data:{bots:[]}};
    if(enableBots&&method==="runtime_results")return {items:[],unread:0};
    if(method==="open_link"){const url=new URL(input.url);if(!["https:","http:"].includes(url.protocol))throw Error("网页地址无效。");return;}
    if(method==="list")return sessions.list(work);
    if(method==="catalog")return [
      ...(codexState?.missingEngine?[{id:"qoder-cn",name:"Qoder CLI China",available:false,chat:true,models:true},
        {id:"dsh",name:"DeepSeek Harness",available:true,chat:true,terminal:false,models:false}]:[]),
      ...(model?[{id:"codex",name:"Codex",available:true,chat:true,models:true}]:[]),
      ...(externalFixture?[{id:fixtureClient,name:fixtureClient==="pi"?"Pi":fixtureClient,available:true,chat:true,models:false}]:[]),
      {id:"shell",name:"本机Shell",available:true,chat:false,models:false},
    ];
    if(method==="model_options")return input.client==="codex"?[{id:"gpt-6.1-sol",name:"GPT-6.1 Sol",efforts:["high","xhigh"]}]:[];
    if(method==="view_bind"){
      views.begin(input.view_id,input.view_instance,work,1);
      if(!await sessions.contains(work,input.session_id))throw Error("原会话不存在。");
      return {binding:views.bind(input.view_id,input.session_id,work,1,input.view_instance)};
    }
    if(method==="view_status")return {binding:views.read(input.view_id,work,1,input.view_instance)};
    if(method==="view_release"){views.release(input);return;}
    if(method==="cancel_queued_send"){views.releaseQueuedSend(input,work,1);return;}
    if(method==="terminal_resize"&&delayedResize)await new Promise<void>(resolve=>{resizeWaiters.add(resolve);});
    const queuedSend=method==="send"&&input.queued_send===true;
    if(input.view_id!==undefined&&!queuedSend)views.assert(input,work,1);
    if(method==="select"&&failSelect)throw Error("原会话选择失败，请重试原会话。");
    if(method==="select"&&input.session_id===delayedSelect)await new Promise<void>(resolve=>{releaseSelection=resolve;});
    if(method==="new"){
      if (input.quick_command !== undefined) {
        if (input.view_id === undefined) throw Error("请从原会话窗格运行快捷命令。");
        return sessions.launchTerminalQuickCommand(work, input, input.quick_command,
          async () => (await settings.preferences()).preferences, () => views.assert(input,work,1),
          async command => ({client:command.client, surface:input.quick_surface??"gui", title:command.label}));
      }
      const cwd=input.launch.client==="shell"&&input.launch.surface==="tui"&&input.split_source
        ?await sessions.shellSplitDirectory(work,input.split_source):undefined;
      const initialDraft=input.continuation===undefined?undefined:await sessions.terminalContinuationDraft(work,input.session_id,input.launch,input.continuation,()=>views.assert(input,work,1));
      const created=await sessions.create(work,input.launch.surface,input.launch,cwd,initialDraft);
      return input.launch.surface==="gui"&&input.register_only===true?created.snapshot():created.start();
    }
    const session=await sessions.get(work,"tui",input.session_id,method==="select");
    if (method === "get" && input.terminal_recovery && "terminalRecovery" in session) return session.terminalRecovery();
    if(method==="get"||method==="select")return session.snapshot();
    if(method==="terminal_continuation"&&(isDesktopCodex(session)||session instanceof ProcessSession))
      return session.readTerminalContinuation({generation:input.generation,thread_id:input.thread_id},()=>views.assert(input,work,1));
    if((method==="queue_send"||method==="restore_queued_send"||method==="discard_queued_send"||method==="move_queued_send"||method==="edit_queued_send")&&
       (isDesktopCodex(session)||session instanceof ExternalAgentSession)){
      const action=method==="queue_send"?"enqueue":method==="restore_queued_send"?"restore":method==="edit_queued_send"?"edit":method==="move_queued_send"?"move":"discard";
      if(action==="enqueue")views.prepareQueuedSend(input,work,1);
      return session.chatQueue({id:input.attempt_id,action,draft_version:input.draft_version,text:input.text,original:input.original,order:input.order,target:input.target},()=>views.assert(input,work,1));
    }
    if(method==="models"&&isDesktopCodex(session))return session.models();
    if(method==="commands"&&isDesktopCodex(session)){
      const result=await session.commands(input);
      views.assert(input,work,1);
      return result;
    }
    if(method==="model"&&isDesktopCodex(session)){
      await session.selectModel(input.model_id,input.effort_id,input.service_tier);
      return session.snapshot();
    }
    if(method==="start"){if(failStart)throw Error("原执行端暂时无法连接。");return session.start();}
    if(method==="stop")return session.stop();
    if(method==="draft")return session.updateDraft(input.text,undefined,input);
    if(method==="account_usage"&&isDesktopCodex(session)){
      views.assert(input,work,1);
      const result=await session.accountUsage(input);
      views.assert(input,work,1);
      return result;
    }
    if(method==="account_reset"&&isDesktopCodex(session)){
      const check=()=>views.assert(input,work,1);
      check();
      return session.accountReset(input,check);
    }
    if(isCrewRequest(method))
      return requestCrew(crew,method,work,input,()=>views.assert(input,work,1));
    if(method==="worker_history"&&isDesktopCodex(session)){
      views.assert(input,work,1);
      const page=await session.workerHistory(input);
      views.assert(input,work,1);
      return page;
    }
    if(method==="worker_interrupt"&&isDesktopCodex(session))
      return session.workerInterrupt(input,()=>views.assert(input,work,1));
    if((method==="worker_requests"||method==="worker_respond")&&isDesktopCodex(session)){
      const check=()=>views.assert(input,work,1);
      check();
      const result=method==="worker_requests"?await session.workerRequests(input,check):await session.workerRespond(input,check);
      check();
      return result;
    }
    if((method==="background_commands"||method==="background_command_stop")&&isDesktopCodex(session)){
      const check=()=>views.assert(input,work,1);
      check();
      const result=method==="background_commands"?await session.backgroundCommands(input,check):await session.stopBackgroundCommand(input,check);
      check();
      return result;
    }
    if(method==="attachment"&&(isDesktopCodex(session)||session instanceof ExternalAgentSession))return session.attachmentRequest(input.attachment_input);
    if(method==="respond"&&isDesktopCodex(session)){await session.respond(input.id,input.result,input.generation);return session.snapshot();}
    if(method==="recover"&&session instanceof ExternalAgentSession)return session.recover();
    if(method==="external"&&session instanceof ExternalAgentSession){
      if(input.external_method==="portable_rewind")return {snapshot:await session.portableRewind({...input.external_input,generation:input.generation},()=>views.assert(input,work,1))};
      const result=await session.requestExternal(input.external_method,{...input.external_input,generation:input.generation});
      views.assert(input,work,1);
      return {snapshot:session.snapshot(),result};
    }
    if(method==="command"&&session instanceof ExternalAgentSession)return session.command(input);
    if(queuedSend&&(isDesktopCodex(session)||session instanceof ExternalAgentSession)){
      const draft=session.snapshot(false).queued_drafts?.[0];
      const check=()=>{
        views.assertQueuedSend(input,work,1);
        const current=session.snapshot(false);
        if(!input.queued_thread||current.thread_id!==input.queued_thread||current.generation!==input.generation||
           current.queued_drafts?.[0]?.id!==input.attempt_id||draft?.thread_id&&draft.thread_id!==current.thread_id)
          throw Error("待发消息的原会话已变化，草稿已保留。");
      };
      check();
      if(!draft)throw Error("待发消息已变化。");
      const options={attempt_id:input.attempt_id,attachments:draft.attachments,context_refs:draft.context_refs};
      if(isDesktopCodex(session))return session.sendQueued([draft.text,draft.text,{...options,skill_refs:draft.skill_refs}],check);
      return session.send(draft.text,draft.text,{...options,queued_draft:true,dispatch_guard:check});
    }
    if(method==="send")return session.send(input.text,input.text,{...input,attachments:input.attachments??session.snapshot(false).gui_attachments});
    if(method==="rename")return session.rename(input.title);
    if(method==="surface")return session.switchSurface(input.surface);
    if(method==="fork"||method==="fork_operation"){
      if(!isDesktopCodex(session)||session.snapshot(false).bot_context)throw Error("当前工作面尚未接入原生分叉。");
      const result=method==="fork"
        ? await sessions.fork(work,session.snapshot(false).session_id!,input)
        : await session.forkOperation(input.operation_key);
      views.assert(input,work,1);
      return result;
    }
    if(method==="terminal_resize"){await session.terminalResize!(input.cols,input.rows,input.generation);return;}
    if (method === "terminal_clear" || method === "terminal_reset") {
      const action = method === "terminal_clear" ? "terminalClear" : "terminalReset";
      if (!("terminalClear" in session)) throw Error("当前会话没有终端。");
      await session[action](input.generation, () => views.assert(input, work, 1));
      return;
    }
    if(method==="terminal_input"){await session.terminalInput!(input.data,input.generation);return;}
    if (method === "insert" && input.terminal_quote_thread_id !== undefined && isDesktopCodex(session))
      return session.pasteTerminalQuote(input.text,{generation:input.generation,thread_id:input.terminal_quote_thread_id,draft_version:input.draft_version},()=>views.assert(input,work,1));
    if (method === "insert" && input.terminal_quote_thread_id !== undefined && "pasteTerminalQuote" in session)
      return session.pasteTerminalQuote(input.text,{generation:input.generation,thread_id:input.terminal_quote_thread_id,draft_version:input.draft_version},()=>views.assert(input,work,1));
    if(method==="insert")return session.insertDraft(input.text,()=>views.assert(input,work,1));
    if(method==="attach_context"&&isDesktopCodex(session)){
      const reference=await prepareAgentContext(input,work,async(kind,object)=>{const value=await authoring.handoff(kind,object);if(value.status!=="succeeded")throw Error(value.error?.message);return value.data;});
      return session.attachContext(reference,{generation:input.generation},()=>views.assert(input,work,1));
    }
    if(method==="results")return {items:[],unread:0};
    throw Error("无头宿主未装配会话动作："+method);
  }
  async function invokeRequest(method:string,args:any[]){
    calls.push({method,args:structuredClone(args)});
    if(method==="agentSession")return agentSession(args[0],args[1]);
    if(method==="read")return read(args[0],args[1]);
    if(method==="state")return {preferences};
    if(method==="dirty")return;
    if(method==="copy")return;
    if(method==="resources"&&args[0]==="list")return read("hetu.resources.list",{...args[1]});
    if(method==="resources"&&args[0]==="get"){const result=await read("hetu.resources.get",{...args[1]});if(result.status!=="succeeded")throw Error(result.error?.message);return result.data;}
    if(method==="author"&&args[0]==="journal")return authoring.journal(args[1].document_id);
    if(method==="author"&&args[0]==="duplicate")return authoring.duplicate(args[1].document_id,args[1].base_revision_id);
    if(method==="author"&&args[0]==="commit")return authoring.commit(args[1].token);
    if(method==="author"&&args[0]==="acknowledge")return authoring.acknowledge(args[1].document_id,args[1].operation_key);
    if(method==="fonts")return {families:[]};
    if(method==="readingState")return args[0]==="get"?reading.get(work):reading.save(work,args[1].patch??args[1]);
    if(method==="buffer"){
      const file=path.join(profile,"recovery",args[0]+"-"+(args[2]??"document")+".json");
      return args[1]===undefined?recovery.read(file):recovery.write(file,args[1],8*1024*1024);
    }
    if(method==="handoff")return {work_ref:work,prompt:await workHandoff(args[0],args[1]??{},{work,workspacePath:workspace,managedSession:true,environment:{client:"codex",coreCli:machineBinary("hetu")},authoring,check:()=>{},executionPolicy:async()=>({preferences:{execution_mode:"auto"},execution_policy_revision:1}),summary:async()=>(await read("hetu.works.get",{work_ref:work})).data.summary})};
    if(method==="settings"&&args[0]==="get")return {...await settings.get(),journal:await settings.journal()};
    if(method==="settings"&&args[0]==="runtime_catalog"&&!enableBots)return agentSession("catalog");
    if(method==="settings"&&args[0]==="notification_test")return {requested:true};
    if(method==="settings"&&args[0]==="notification_sound_pick")return importNotificationSound(path.join(folder,"自选提示.mp3"),path.join(profile,"notification-sounds"));
    if(method==="settings"&&args[0]==="notification_sound_preview"){
      const {preferences}=await settings.preferences();
      const audio=await loadNotificationAudio(preferences.notification_sound??defaultNotificationSound,
        process.env.HETU_NOTIFICATION_TEST_ASSETS??path.resolve("src/main/notification-sounds"),path.join(profile,"notification-sounds"));
      return audio&&{...audio,bytes:Array.from(audio.bytes)};
    }
    if(method==="settings"&&args[0]==="skill_share")return executionSettings.request(args[0],args[1]);
    if(enableBots&&method==="settings"&&["bots","bot_items","runtime_catalog","runtime_models"].includes(args[0])){
      const result=await executionSettings.request(args[0],args[1]);
      if(args[0]==="bots"&&args[1]?.method==="skills_projects"&&holdSkillProjects)await new Promise<void>(resolve=>{releaseSkillProjects=resolve;});
      return result;
    }
    if(method==="settings"&&args[0]==="preferences"){if(failPreferenceRead){failPreferenceRead=false;throw Error("快捷键偏好读取暂时失败。");}return settings.preferences();}
    if(method==="settings"&&args[0]==="update"){const preview=await settings.manual(args[1].expected_revision,args[1].patch),result=await settings.commit(preview.token);await settings.acknowledge();await publishPreferences();return result;}
    if(method==="settings"&&args[0]==="recover"){const result=await settings.recover();await publishPreferences();return result;}
    if(method==="settings"&&args[0]==="acknowledge")return settings.acknowledge();
    if(method==="settings"&&args[0]==="list")return {operations:[]};
    if(method==="shortcutState")return;
    if(method==="settingsWindow")return;
    throw Error("无头宿主未装配动作："+method);
  }
  async function invoke(method:string,args:any[]){
    if(shuttingDown)throw Error("本轮测试宿主正在关闭。");
    const request=invokeRequest(method,args);pendingRpc.add(request);
    try{return await request;}finally{pendingRpc.delete(request);}
  }
  const bundle=await build({entryPoints:[path.resolve("tests/headless/session-workspace-fixture.tsx")],bundle:true,write:false,outdir:"fixture",format:"esm",loader:{".woff2":"dataurl",".woff":"dataurl",".ttf":"dataurl",".png":"dataurl",".svg":"dataurl"},plugins:renderFaults?[{
    name:"isolated-render-faults",setup(builder){
      builder.onLoad({filter:/\/(agent-chat|codex-terminal|documents|shortcut-settings)\.tsx$/},async args=>{
        let source=await readFile(args.path,"utf8");
        const [component,kind,identity]=path.basename(args.path)==="agent-chat.tsx"?["AgentChatSurface","chat","props.snapshot.session_id"]:path.basename(args.path)==="codex-terminal.tsx"?["TerminalSurface","terminal","props.snapshot.session_id"]:path.basename(args.path)==="documents.tsx"?["CurrentDocuments","document","props.documentId"]:["ShortcutSettings","settings",'"shortcuts"'];
        const exported=kind==="settings",declaration=(exported?"export ":"")+"function "+component+"(";
        if(!source.includes(declaration))throw Error("渲染故障夹具找不到实际工作面："+component);
        source=source.replace(declaration,"function Original"+component+"(");
        source+="\n"+(exported?"export ":"")+"function "+component+"(props:React.ComponentProps<typeof Original"+component+">){const failed=React.useSyncExternalStore(listener=>{window.addEventListener('hetu:qa-render-fault',listener);return()=>window.removeEventListener('hetu:qa-render-fault',listener);},()=>((window as any).sessionFixture.faults??[]).includes('"+kind+":'+"+identity+"));if(failed)throw Error('QA_RENDER_"+kind+"');return <Original"+component+" {...props}/>;}\n";
        return {contents:source,loader:"tsx"};
      });
    },
  }]:[]});
  const server=createServer(async(request,response)=>{
    try{
      if(request.url==="/events"){
        response.writeHead(200,{"Content-Type":"text/event-stream","Cache-Control":"no-cache"});response.write(": ready\n\n");clients.add(response);request.on("close",()=>clients.delete(response));return;
      }
      if(request.url==="/rpc"){
        let bytes="";for await(const chunk of request)bytes+=chunk;
        const {method,args}=JSON.parse(bytes);response.setHeader("Content-Type","application/json");
        try{
          const value=await invoke(method,args);
          // 暂扣HTTP读取回执，不占用真实执行队列或伪造Core结果。
          const botCatalog=method==="agentSession"&&args[0]==="runtime"&&args[1]?.domain==="bots"&&args[1]?.input?.method==="list"||method==="settings"&&args[0]==="bots"&&args[1]?.method==="list";
          if(holdBotCatalog&&botCatalog)await new Promise<void>(resolve=>botCatalogWaiters.add(resolve));
          response.end(JSON.stringify({value}));
        }catch(error){calls.push({method:"failed:"+method,args:[args,(error as Error).message]});response.end(JSON.stringify({error:(error as Error).message}));}return;
      }
      const extension=request.url==="/fixture.js"?".js":request.url==="/fixture.css"?".css":undefined;
      response.setHeader("Content-Type",extension===".js"?"application/javascript":extension===".css"?"text/css":"text/html");
      response.end(extension?bundle.outputFiles.find(file=>file.path.endsWith(extension))!.contents:'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"><style>body{margin:0}output{position:fixed;bottom:0;pointer-events:none}</style><div id="root"></div><script type="module" src="/fixture.js"></script>');
    }catch(error){response.statusCode=500;response.end((error as Error).message);}
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  return {loseHomeReceipt(){loseHomeReceipt=true;},loseToolReceipt(){loseToolReceipt=true;},loseSkillReceipt(){loseSkillReceipt=true;},folder,work,preferences,documents:documents.data.documents,original:original.snapshot(),sessions,calls,read,settings,botRequest,collaboration,journal,failPreferenceReceipt(){failPreferenceReceipt=true;},failPreferenceRead(){failPreferenceRead=true;},
    activity, broadcast,
    revealNotification(session_id:string){broadcast({type:"agent_attention_open",target:{session_id}});},
    botAttention(target?: Record<string, unknown>){return core.request("local_settings/host",{method:"bot_attention",input:target?{target}:{}});},
    openBotNotification(target: Record<string, unknown>){broadcast({type:"agent_attention_open",target});},
    botRunNotices, openedSkillFolders,
    async openBotRunNotification(notice: typeof botRunNotices[number]){
      const run=await executionSettings.readBotRunNotice(notice);
      broadcast({type:"bot_run_notice_open",run,work_ref:work});
    },
    async itemAttachmentReferences(owners:{bot_id:string;item_id:string}[]){return new Set<string>((await core.request("attachments/item-references",owners)).referenced);},
    chooseSkillFolders(folders: string[]) { chosenSkillFolders = folders; },
    delaySkillProjects(){holdSkillProjects=true;},skillProjectsPending(){return !!releaseSkillProjects;},releaseSkillProjects(){holdSkillProjects=false;releaseSkillProjects?.();releaseSkillProjects=undefined;},
    holdBotCatalog(){holdBotCatalog=true;},botCatalogPending(){return botCatalogWaiters.size;},releaseBotCatalog,
    refuseNextBotResize(){refuseBotResize=true;},refusedBotResizes(){return refusedBotResizes;},
    async wire(){const file=model?.wire??(externalFixture?protocolLog:undefined);return file?(await readFile(file,"utf8")).split("\n").filter(Boolean).map(row=>JSON.parse(row)):[];},
    url:"http://127.0.0.1:"+(server.address() as {port:number}).port,
    failSelect(value:boolean){failSelect=value;},failStart(value:boolean){failStart=value;},
    delayResize(){delayedResize=true;},resizePending(){return resizeWaiters.size;},releaseResize,
    delaySelect(id:string){delayedSelect=id;},selectionPending(){return !!releaseSelection;},releaseSelect(){delayedSelect=undefined;releaseSelection?.();releaseSelection=undefined;},
    async close(){shuttingDown=true;releaseBotCatalog();releaseResize();delayedSelect=undefined;releaseSelection?.();holdSkillProjects=false;releaseSkillProjects?.();await executionSettings.close();await Promise.allSettled([...pendingRpc]);await sessions.stopAll();await sessions.detachAll();await recovery.flush();await core.close();await closeBotRuntime();for(const client of clients)client.end();await new Promise<void>((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeAllConnections();});if(previousShell===undefined)delete process.env.HETU_SHELL_BIN;else process.env.HETU_SHELL_BIN=previousShell;if(model){if(previousCodex===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=previousCodex;if(previousHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previousHome;}if(externalFixture){if(previousProvider===undefined)delete process.env[providerKey];else process.env[providerKey]=previousProvider;if(previousLog===undefined)delete process.env.TEST_PROTOCOL_LOG;else process.env.TEST_PROTOCOL_LOG=previousLog;if(claudeFixture){if(previousClaudeConfig===undefined)delete process.env.CLAUDE_CONFIG_DIR;else process.env.CLAUDE_CONFIG_DIR=previousClaudeConfig;}}},
  };
}
