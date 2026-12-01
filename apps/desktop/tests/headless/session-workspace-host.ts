import {build} from "esbuild";
import {createServer,type ServerResponse} from "node:http";
import {createConnection} from "node:net";
import {mkdtemp,mkdir,readFile,writeFile} from "node:fs/promises";
import {spawnSync} from "node:child_process";
import os from "node:os";
import path from "node:path";
import {AppServer} from "../../src/main/rpc.ts";
import {AgentSessions} from "../../src/main/agent/session-manager.ts";
import {SessionViews} from "../../src/main/agent/session-views.ts";
import {RecoveryStore} from "../../src/main/recovery.ts";
import {ReadingStateStore} from "../../src/main/reading-state.ts";
import {fixtureBinary,machineBinary} from "../acceptance-paths.ts";
import type {WorkRef} from "@hetu/plugin-sdk";
import type {SessionLaunch} from "../../src/agent-session-contract.ts";
import {prepareCodexModelEngine} from "../fixtures/codex-model-engine.ts";
import {Authoring} from "../../src/main/authoring.ts";
import {workHandoff} from "../../src/main/workbench-handoff.ts";
import {CodexSession} from "../../src/main/agent/codex-session.ts";
import {ExternalExecutionJournal,externalExecution,externalRequestWrites} from "../../src/main/external-execution.ts";
import {ExecutionSettings} from "../../src/main/execution-settings.ts";
import {SettingsReview} from "../../src/main/settings.ts";
import {prepareAgentContext} from "../../src/main/agent/fixed-context.ts";
import type {Page} from "@playwright/test";

export async function connectSessionWorkspacePage(page:Page,host:{url:string;work:WorkRef;preferences:unknown},options:{platform?:string;view?:string}={}){
  await page.addInitScript(({work,preferences,platform})=>{
    const w=window as any,listeners=new Set<(event:any)=>void>(),preferenceListeners=new Set<(event:any)=>void>(),chromeListeners=new Set<(event:any)=>void>(),closeListeners=new Set<()=>Promise<void>>();
    if(platform)Object.defineProperty(navigator,"platform",{value:platform});
    const events=new EventSource("/events");events.onmessage=event=>{const value=JSON.parse(event.data);if(value.type==="preferences"){for(const listener of preferenceListeners)listener(value.value);return;}for(const listener of listeners)listener(value);};
    const invoke=async(method:string,args:any[])=>{const response=await fetch("/rpc",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({method,args})});const value=await response.json();if(value.error)throw Error(value.error);return value.value;};
    w.hetuDesktop=new Proxy({agentSessionHost:true,onAgentSession:(listener:any)=>{listeners.add(listener);return()=>listeners.delete(listener);},onPreferences:(listener:any)=>{preferenceListeners.add(listener);return()=>preferenceListeners.delete(listener);},onWindowChrome:(listener:any)=>{chromeListeners.add(listener);return()=>chromeListeners.delete(listener);},onBeforeClose:(listener:()=>Promise<void>)=>{closeListeners.add(listener);return()=>closeListeners.delete(listener);}},{get:(target:any,key:string)=>key in target?target[key]:(...args:any[])=>invoke(key,args)});
    w.sessionFixture={work,preferences,beforeClose:async()=>{for(const listener of closeListeners)await listener();},nativeBlur:()=>{for(const listener of chromeListeners)listener({blurred:true});}};
  },{work:host.work,preferences:host.preferences,platform:options.platform});
  await page.goto(host.url+(options.view?"?view="+options.view:""));
}

/** 仅替换Electron传输；会话、输入围栏、PTY、编辑器和Core均使用生产实现。 */
export async function sessionWorkspaceHost(launch:SessionLaunch={client:"shell",surface:"tui",title:"原终端"},renderFaults=false,enableBots=false,workKind:"novel"|"drama"="novel"){
  const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-session-workspace-")),profile=path.join(folder,"profile"),workspace=path.join(folder,"作品");
  await mkdir(profile);
  const seeded=spawnSync(fixtureBinary("external_execution_fixture"),[workspace,path.join(folder,"collaboration")],{encoding:"utf8"});
  if(seeded.status!==0)throw Error(seeded.stderr);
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
  const clients=new Set<ServerResponse>(),calls:{method:string;args:any[]}[]=[],recovery=new RecoveryStore();
  const reading=new ReadingStateStore(path.join(profile,"reading"),recovery),views=new SessionViews();
  const sessions=new AgentSessions({profile,emit:event=>{for(const client of clients)client.write("data: "+JSON.stringify(event)+"\n\n");}});
  const previousCodex=process.env.HETU_CODEX_BIN,previousHome=process.env.CODEX_HOME,previousShell=process.env.HETU_SHELL_BIN;
  // 验证真实PTY与输入，不加载作者的交互式Shell启动脚本。
  if(process.platform!=="win32")process.env.HETU_SHELL_BIN="/bin/sh";
  const model=launch.client==="codex"?await prepareCodexModelEngine(folder):undefined;
  if(model){process.env.HETU_CODEX_BIN=model.binary;process.env.CODEX_HOME=path.join(folder,"codex-home");}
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
    const env=["HETU_LOCAL_SETTINGS_DIR="+path.join(profile,"local-settings"),"HETU_PLUGIN_NODE="+process.execPath,...(model?["HETU_CODEX_BIN="+model.binary,"CODEX_HOME="+path.join(folder,"codex-home")]:[])];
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
  let loseToolReceipt=false,loseSkillReceipt=false,loseHomeReceipt=false,holdSkillProjects=false,releaseSkillProjects:(()=>void)|undefined;
  const executionSettings=new ExecutionSettings({profile,runtimeDirectory:path.dirname(machineBinary("hetu-mcp")),desktopDist:path.resolve("dist"),cliBinary:enableBots?runtimeCli:machineBinary("hetu"),request:async(method,input)=>{const result=await (method==="local_settings/host"&&input.method==="bots"&&(input.input as any)?.method==="resources"?core.botResources(input.input as Record<string,unknown>):core.request(method,input));if(loseToolReceipt&&method==="local_settings/host"&&input.method==="bots"&&(input.input as any)?.method==="tools_put"){loseToolReceipt=false;throw Error("工具回执丢失夹具");}if(loseSkillReceipt&&method==="local_settings/host"&&input.method==="bots"&&["skills_put","skills_project_put"].includes((input.input as any)?.method)){loseSkillReceipt=false;throw Error("技能来源回执丢失夹具");}if(loseHomeReceipt&&method==="local_settings/host"&&input.method==="bots"&&["home_write","home_archive","memory_edit","memory_forget","memory_undo","memory_apply"].includes((input.input as any)?.method)){loseHomeReceipt=false;throw Error("Bot资料回执丢失夹具");}return result;},inspectConnection:async()=>({}),open:async()=>{},confirm:async()=>false,works:()=>[{work_ref:work,title:"隔离小说"}],projects:()=>[{id:work.workspace_id,label:"隔离小说",root:workspace}],openBotFile:async request=>{for(const client of clients)client.write("data: "+JSON.stringify({type:"bots/open-file",...request})+"\n\n");},changed:bot_ref=>{for(const client of clients)client.write("data: "+JSON.stringify({type:"bots/configuration",bot_ref})+"\n\n");}});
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
  let failSelect=false,failStart=false,delayedSelect:string|undefined,releaseSelection:(()=>void)|undefined,delayedResize=false,releaseResize:(()=>void)|undefined;
  async function agentSession(method:string,input:any={}){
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
    if(enableBots&&method==="runtime"&&input.domain==="bots")return journal.dispatch(work,"bots",input.input,async()=>{
      if(input.input.session_id&&input.view_id!==undefined)views.assert({...input,session_id:input.input.session_id},work,1);
      const writing=externalRequestWrites(input.input);if(writing)await journal.before(work,"bots",input.input);
      const value=await rawBotRequest(input.input);
      if(writing||input.input.method==="operation")await journal.after(work,"bots",input.input.operation_key,value);
      return value;
    });
    if(method==="runtime"&&input.domain==="bots"&&input.input?.method==="list")return {status:"succeeded",data:{bots:[]}};
    if(enableBots&&method==="runtime_results")return {results:[],complete:true};
    if(method==="list")return sessions.list(work);
    if(method==="catalog")return [...(model?[{id:"codex",name:"Codex",available:true,chat:true,models:true}]:[]),{id:"shell",name:"本机Shell",available:true,chat:false,models:false}];
    if(method==="model_options")return input.client==="codex"?[{id:"gpt-6.1-sol",name:"GPT-6.1 Sol",efforts:["high","xhigh"]}]:[];
    if(method==="view_bind"){
      views.begin(input.view_id,input.view_instance,work,1);
      if(!await sessions.contains(work,input.session_id))throw Error("原会话不存在。");
      return {binding:views.bind(input.view_id,input.session_id,work,1,input.view_instance)};
    }
    if(method==="view_status")return {binding:views.read(input.view_id,work,1,input.view_instance)};
    if(method==="view_release"){views.release(input);return;}
    if(method==="terminal_resize"&&delayedResize)await new Promise<void>(resolve=>{releaseResize=resolve;});
    if(input.view_id!==undefined)views.assert(input,work,1);
    if(method==="select"&&failSelect)throw Error("原会话选择失败，请重试原会话。");
    if(method==="select"&&input.session_id===delayedSelect)await new Promise<void>(resolve=>{releaseSelection=resolve;});
    if(method==="new"){
      const created=await sessions.create(work,input.launch.surface,input.launch);return created.start();
    }
    const session=await sessions.get(work,"tui",input.session_id,method==="select");
    if(method==="get"||method==="select")return session.snapshot();
    if(method==="start"){if(failStart)throw Error("原执行端暂时无法连接。");return session.start();}
    if(method==="stop")return session.stop();
    if(method==="draft")return session.updateDraft(input.text,undefined,input);
    if(method==="rename")return session.rename(input.title);
    if(method==="surface")return session.switchSurface(input.surface);
    if(method==="terminal_resize"){session.terminalResize!(input.cols,input.rows,input.generation);return;}
    if(method==="terminal_input"){session.terminalInput!(input.data,input.generation);return;}
    if(method==="insert")return session.insertDraft(input.text,()=>views.assert(input,work,1));
    if(method==="attach_context"&&session instanceof CodexSession){
      const reference=await prepareAgentContext(input,work,async(kind,object)=>{const value=await authoring.handoff(kind,object);if(value.status!=="succeeded")throw Error(value.error?.message);return value.data;});
      return session.attachContext(reference,{generation:input.generation},()=>views.assert(input,work,1));
    }
    if(method==="results")return [];
    throw Error("无头宿主未装配会话动作："+method);
  }
  async function invoke(method:string,args:any[]){
    calls.push({method,args:structuredClone(args)});
    if(method==="agentSession")return agentSession(args[0],args[1]);
    if(method==="read")return read(args[0],args[1]);
    if(method==="state")return {preferences};
    if(method==="dirty")return;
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
    if(enableBots&&method==="settings"&&["bots","runtime_catalog","runtime_models"].includes(args[0])){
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
        try{response.end(JSON.stringify({value:await invoke(method,args)}));}catch(error){calls.push({method:"failed:"+method,args:[args,(error as Error).message]});response.end(JSON.stringify({error:(error as Error).message}));}return;
      }
      const extension=request.url==="/fixture.js"?".js":request.url==="/fixture.css"?".css":undefined;
      response.setHeader("Content-Type",extension===".js"?"application/javascript":extension===".css"?"text/css":"text/html");
      response.end(extension?bundle.outputFiles.find(file=>file.path.endsWith(extension))!.contents:'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"><style>body{margin:0}output{position:fixed;bottom:0;pointer-events:none}</style><div id="root"></div><script type="module" src="/fixture.js"></script>');
    }catch(error){response.statusCode=500;response.end((error as Error).message);}
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  return {loseHomeReceipt(){loseHomeReceipt=true;},loseToolReceipt(){loseToolReceipt=true;},loseSkillReceipt(){loseSkillReceipt=true;},folder,work,preferences,documents:documents.data.documents,original:original.snapshot(),sessions,calls,read,settings,botRequest,collaboration,journal,failPreferenceReceipt(){failPreferenceReceipt=true;},failPreferenceRead(){failPreferenceRead=true;},
    delaySkillProjects(){holdSkillProjects=true;},skillProjectsPending(){return !!releaseSkillProjects;},releaseSkillProjects(){holdSkillProjects=false;releaseSkillProjects?.();releaseSkillProjects=undefined;},
    refuseNextBotResize(){refuseBotResize=true;},refusedBotResizes(){return refusedBotResizes;},
    async wire(){return model?(await readFile(model.wire,"utf8")).split("\n").filter(Boolean).map(row=>JSON.parse(row)):[];},
    url:"http://127.0.0.1:"+(server.address() as {port:number}).port,
    failSelect(value:boolean){failSelect=value;},failStart(value:boolean){failStart=value;},
    delayResize(){delayedResize=true;},resizePending(){return !!releaseResize;},releaseResize(){delayedResize=false;releaseResize?.();releaseResize=undefined;},
    delaySelect(id:string){delayedSelect=id;},selectionPending(){return !!releaseSelection;},releaseSelect(){delayedSelect=undefined;releaseSelection?.();releaseSelection=undefined;},
    async close(){await executionSettings.close();delayedResize=false;releaseResize?.();delayedSelect=undefined;releaseSelection?.();holdSkillProjects=false;releaseSkillProjects?.();await closeBotRuntime();await sessions.stopAll();await recovery.flush();await core.close();for(const client of clients)client.end();await new Promise<void>((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeAllConnections();});if(previousShell===undefined)delete process.env.HETU_SHELL_BIN;else process.env.HETU_SHELL_BIN=previousShell;if(model){if(previousCodex===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=previousCodex;if(previousHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=previousHome;}},
  };
}
