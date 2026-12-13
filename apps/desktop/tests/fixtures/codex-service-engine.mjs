import {readFileSync,appendFileSync,writeFileSync,existsSync} from "node:fs";
import readline from "node:readline";
import http from "node:http";
import path from "node:path";
import {WebSocketServer} from "ws";

const [folder,...args]=process.argv.slice(2);
if(args.includes("--version")){console.log("codex-cli 0.172.0");process.exit(0);}
const control=path.join(folder,"control.json"),wire=path.join(folder,"wire.jsonl");
let thread="thread-service-fixture";
const read=()=>JSON.parse(readFileSync(control,"utf8")),peers=new Set();let turns=[],previous=readFileSync(control,"utf8");
if (read().record_launch_args) appendFileSync(wire, JSON.stringify({ kind: "launch", args, pid: process.pid }) + "\n");
let pendingCompact;
const workerQuestions=new Map();
const finishedBackgroundCommands=new Set();
const interruptedWorkers=new Set();
let nativeSettings={model:"gpt-6.1-sol",effort:"low",serviceTier:"default"};
const goalFile=()=>path.join(folder,"native-goal-"+thread+".json"),goalRead=()=>existsSync(goalFile())?JSON.parse(readFileSync(goalFile(),"utf8")):null;
const turnFile=id=>path.join(folder,"native-turns-"+id+".json");
const saveTurns=()=>{if(read().persist_native_turns)writeFileSync(turnFile(thread),JSON.stringify(turns));};
const publishGoal=goal=>{writeFileSync(goalFile(),JSON.stringify(goal));if(!read().goal_silent)notify(goal?"thread/goal/updated":"thread/goal/cleared",goal?{goal}:{});};
const error={message:"<html>private provider response https://private.invalid/credential</html>",codexErrorInfo:{responseStreamConnectionFailed:{httpStatusCode:502}}};
const notify=(method,params)=>{for(const send of peers)send({method,params:{threadId:thread,...params}});};
const mcpFile=path.join(folder,"mcp-config.json"),mcpStateFile=path.join(folder,"mcp-state.json");
const mcpConfig=()=>existsSync(mcpFile)?JSON.parse(readFileSync(mcpFile,"utf8")):{version:1,servers:read().mcp_servers??{}};
const mcpState=()=>existsSync(mcpStateFile)?JSON.parse(readFileSync(mcpStateFile,"utf8")):{};
const forkWriterFile=id=>path.join(folder,"fork-writer-"+id+".json");
const forkWriter=id=>existsSync(forkWriterFile(id))?JSON.parse(readFileSync(forkWriterFile(id),"utf8")):0;
const forkWriterActive=pid=>{try{process.kill(pid,0);return true;}catch{return false;}};
let lastMcpLogin;
let usageAccountStartupEventSent=false;
const snapshot=(metadata=false,id=thread)=>{
 const file=path.join(folder,"fork-"+id+".json");if(existsSync(file)){const saved=JSON.parse(readFileSync(file,"utf8"));return {...saved,turns:metadata?[]:saved.turns};}
 if(metadata&&read().goal_turn_on_resume&&!turns.length){
  const turn={id:"goal-turn-resume",status:"inProgress",items:[]};
  turns.push(turn);
  queueMicrotask(()=>notify("turn/started",{threadId:id,turn:{id:turn.id}}));
 }
 const native=read().native_threads?.find(row=>row.id===id);if(native)return {...native,turns:metadata?[]:read().native_turns??[]};
 const history=read().history_turns??turns;
 return {id,model:"gpt-6.1-sol",modelProvider:"fixture-provider",status:{type:read().unobserved_active||history.at(-1)?.status==="inProgress"?"active":"idle",activeFlags:[]},turns:metadata||read().unobserved_active?[]:history};
};
function beginCompact(){if(!pendingCompact||turns.includes(pendingCompact))return;turns.push(pendingCompact);if(!read().compact_silent)notify("turn/started",{turn:{id:pendingCompact.id}});}
function finishCompact(failed=false){
 if(!pendingCompact||pendingCompact.status!=="inProgress")return;beginCompact();pendingCompact.status=failed?"failed":"completed";
 if(failed)pendingCompact.error=error;
 else{const item={id:"item-"+pendingCompact.id,type:"contextCompaction"};pendingCompact.items.push(item);if(!read().compact_silent){notify("item/completed",{turnId:pendingCompact.id,item});notify("thread/compacted",{turnId:pendingCompact.id});}}
 if(!read().compact_silent)notify("turn/completed",{turn:pendingCompact});
}
function receive(message,send){
 if(message.id===undefined)return;
 if("result" in message||"error" in message){
  if(read().record_answers)appendFileSync(wire,JSON.stringify({kind:"native-answer",...message})+"\n");
  if(workerQuestions.has(message.id)&&!read().hold_worker_answer){
   notify("serverRequest/resolved",{threadId:workerQuestions.get(message.id),requestId:message.id});
   workerQuestions.delete(message.id);
  }
  return;
 }
 appendFileSync(wire,JSON.stringify({...(read().record_full_params?{params:message.params}:{}),method:message.method,developerInstructions:message.params?.developerInstructions,approvalPolicy:message.params?.approvalPolicy,approvalsReviewer:message.params?.approvalsReviewer,sandbox:message.params?.sandbox,sandboxPolicy:message.params?.sandboxPolicy,...(["thread/fork","thread/list","thread/read","thread/resume","thread/turns/list","turn/interrupt","thread/backgroundTerminals/list","thread/backgroundTerminals/terminate"].includes(message.method)?{params:message.params}:{}),threadId:message.params?.threadId,objective:message.params?.objective,status:message.params?.status,model:message.params?.model,serviceTier:message.params?.serviceTier,effort:message.params?.effort,reasoning_effort:message.params?.config?.model_reasoning_effort,input:message.params?.input,cwds:message.params?.cwds,forceReload:message.params?.forceReload,...(message.method.startsWith("mcp")||message.method==="config/batchWrite"||message.params?.includeLayers?{mcp:message.params??null}:{})})+"\n");
 const reply=result=>send({id:message.id,result});
 if(message.method==="initialize")reply({codexHome:path.join(folder,"codex-home")});
 else if(message.method==="account/read"){
  const state=read();
  if(state.usage_account_startup_event&&!usageAccountStartupEventSent){
   usageAccountStartupEventSent=true;
   send({method:"account/updated",params:{reason:"workspaceRoutingReady"}});
  }
  reply(state.native_account??{account:null,requiresOpenaiAuth:false});
 }
 else if(message.method==="account/rateLimits/read"){
  const state=read();
  const answer=()=>{
   if(state.usage_changes_account)notify("account/updated");
   if(state.usage_error)send({id:message.id,error:{code:state.usage_error,message:"Private fixture auth detail"}});
   else reply(state.native_usage??{});
  };
  if(state.usage_delay)setTimeout(answer,state.usage_delay);else answer();
 }
 else if(message.method==="account/rateLimitResetCredit/consume"){
  const state=read();
  const answer=()=>state.reset_error
   ? send({id:message.id,error:{code:state.reset_error,message:"Private fixture redeem detail"}})
   : reply({outcome:state.reset_outcome??"reset"});
  if(state.reset_delay)setTimeout(answer,state.reset_delay);else answer();
 }
 else if(message.method==="config/read"){
  const state=read();if(!message.params?.includeLayers){reply({config:{model:"gpt-6.1-sol",...(state.native_provider?{model_provider:state.native_provider}:{})}});return;}
  const config=mcpConfig(),answer=()=>state.mcp_config_error?send({id:message.id,error:{code:-32000,message:"MCP config private fixture secret"}}):reply({config:{mcp_servers:config.servers},origins:state.native_origins??{},layers:state.mcp_layers??[{name:{type:"user",file:path.join(folder,"codex-home/config.toml")},version:String(config.version),config:{mcp_servers:config.servers}}]});
  if(state.mcp_config_delay_ms)setTimeout(answer,state.mcp_config_delay_ms);else answer();
 }
 else if(message.method==="mcpServerStatus/list"){
  const state=read(),config=mcpConfig(),states=mcpState();
  const entries=(state.mcp_entries??Object.keys(config.servers).map(name=>({name,authStatus:"unsupported",runtimeStatus:"connected",tools:{read:{name:"read",inputSchema:{private:"fixture-secret"}}}}))).map(entry=>({...entry,...states[JSON.stringify([entry.name,entry.environmentId??null])]}));
  const offset=Number(message.params.cursor??0),size=state.mcp_page_size??32,answer=()=>state.mcp_status_error?send({id:message.id,error:{code:state.mcp_unsupported?-32601:-32000,message:"MCP private URL https://private.invalid/credential"}}):reply({data:entries.slice(offset,offset+size),nextCursor:state.mcp_cursor_cycle?"1":offset+size<entries.length?String(offset+size):null});
  if(state.mcp_status_delay_ms)setTimeout(answer,state.mcp_status_delay_ms);else answer();
 }
 else if(message.method==="config/batchWrite"){
  const state=read(),config=mcpConfig();
  if(state.mcp_write_reject||String(config.version)!==message.params.expectedVersion){send({id:message.id,error:{code:-32000,message:"Version conflict with private fixture secret"}});return;}
  for(const edit of message.params.edits){const name=edit.keyPath.split(".")[1];config.servers[name]={...config.servers[name],enabled:edit.value};}config.version++;writeFileSync(mcpFile,JSON.stringify(config));
  if(!state.mcp_write_omit_reply)reply({status:"ok",filePath:path.join(folder,"codex-home/config.toml"),version:String(config.version)});
 }
 else if(message.method==="config/mcpServer/reload"){
  const state=read();if(state.mcp_reload_reject){send({id:message.id,error:{code:-32000,message:"Reload rejected private fixture secret"}});return;}
  const states=mcpState();for(const entry of state.mcp_entries??[])if(entry.runtimeStatus==="failed")states[JSON.stringify([entry.name,entry.environmentId??null])]={runtimeStatus:"connected"};writeFileSync(mcpStateFile,JSON.stringify(states));
  if(!state.mcp_reload_omit_reply)reply({});
 }
 else if(message.method==="mcpServer/oauth/login"){
  const state=read();if(state.mcp_login_reject){send({id:message.id,error:{code:-32000,message:"Login rejected private fixture secret"}});return;}
  lastMcpLogin={name:message.params.name,environmentId:message.params.environmentId??null,loginId:"mcp-login-"+process.pid};
  const answer=()=>{if(!state.mcp_login_omit_reply)reply({authorizationUrl:"https://signin.invalid/authorize?state=private-fixture-oauth-state",loginId:lastMcpLogin.loginId});};
  if(state.mcp_login_delay_ms)setTimeout(answer,state.mcp_login_delay_ms);else answer();
 }
 else if(message.method==="skills/list"){
  const state=read(),answer=()=>state.skill_error?send({id:message.id,error:{code:state.skill_method_unsupported?-32601:-32000,message:state.skill_method_unsupported?"Method not found":"Isolated skill discovery failure"}}):reply({data:[{cwd:message.params.cwds[0],skills:state.skills??[],errors:state.skill_errors??[]}]});
  if(state.skill_delay_ms)setTimeout(answer,state.skill_delay_ms);else answer();
 }
 else if(message.method==="model/list")reply({data:[{id:"gpt-6.1-sol",model:"gpt-6.1-sol",displayName:"gpt-6.1-sol",description:"Fast model for coding and everyday work.",defaultReasoningEffort:"low",supportedReasoningEfforts:[{reasoningEffort:"low",description:"Quick responses with lighter reasoning."},{reasoningEffort:"high",description:"More time for complex tasks."},{reasoningEffort:"xhigh",description:"Check the full reasoning path."}],serviceTiers:[{id:"fast",name:"Fast",description:"Use the provider fast tier."}],defaultServiceTier:null},{id:"review-model",model:"review-model",displayName:"Review Model",description:"Evidence and source review.",defaultReasoningEffort:"high",supportedReasoningEfforts:[{reasoningEffort:"high",description:"Check sources carefully."}]},...Array.from({length:5},(_,index)=>({id:"catalog-model-"+index,model:"catalog-model-"+index,displayName:"Catalog Model "+(index+1),description:"An isolated model catalog option for checking long lists, readable descriptions and scrolling.",supportedReasoningEfforts:[]}))]});
 else if(message.method==="thread/list"){
  const state=read();if(state.native_list_error){send({id:message.id,error:{code:-32000,message:"Isolated native history read failure"}});return;}
  const rows=(state.native_threads??[]).filter(row=>!message.params.searchTerm||row.name?.includes(message.params.searchTerm)),offset=Number(message.params.cursor??0),limit=state.native_page_size??message.params.limit??32;
  const answer=()=>reply({data:rows.slice(offset,offset+limit),nextCursor:state.native_cursor_cycle?"0":offset+limit<rows.length?String(offset+limit):null});
  if(state.native_delay_ms)setTimeout(answer,state.native_delay_ms);else answer();
 }
 else if(message.method==="thread/start"||message.method==="thread/resume"){
  if(message.method==="thread/start"&&read().crew_lose_start_reply){process.exit(0);return;}
  const id=message.params.threadId??(read().unique_native_thread?"thread-service-"+process.pid:thread);
  if(message.method==="thread/resume"&&read().persist_native_turns&&existsSync(turnFile(id)))turns=JSON.parse(readFileSync(turnFile(id),"utf8"));
  if(id.startsWith("fork-")){
   const writer=forkWriter(id);
   if(writer&&writer!==process.pid&&forkWriterActive(writer)){send({id:message.id,error:{code:-32600,message:`thread ${id} already has an active writer`}});return;}
   writeFileSync(forkWriterFile(id),JSON.stringify(process.pid));
  }
  const answer=()=>{
   if(message.method==="thread/start"&&read().thread_start_gate==="reject"){send({id:message.id,error:{code:-32000,message:"固定测试连接拒绝"}});return;}
   if(read().unique_native_thread)thread=id;
   reply({approvalPolicy:read().permission_mismatch?"never":message.params.approvalPolicy,approvalsReviewer:read().permission_missing_reviewer?undefined:message.params.approvalsReviewer,sandbox:{type:message.params.sandbox==="read-only"?"readOnly":message.params.sandbox==="danger-full-access"?"dangerFullAccess":"workspaceWrite",...(message.params.sandbox==="workspace-write"?{writableRoots:[path.join(folder,"workspace-root")],networkAccess:false,excludeTmpdirEnvVar:true,excludeSlashTmp:true}:{})},thread:snapshot(message.method==="thread/resume",id),model:message.params.model??"gpt-6.1-sol",reasoningEffort:message.params.config?.model_reasoning_effort??"low",...(message.params.serviceTier!==undefined?{serviceTier:message.params.serviceTier}:{})});
  };
  if(message.method==="thread/start"&&read().thread_start_gate==="hold"){
   const pending=setInterval(()=>{if(read().thread_start_gate!=="hold"){clearInterval(pending);answer();}},15);
  }else answer();
 }
 else if(message.method==="thread/fork"){
  const state=read();if(state.fork_reject){send({id:message.id,error:{code:-32000,message:"private fork rejection https://private.invalid/credential"}});return;}
  const source=snapshot(false,message.params.threadId),index=source.turns.findIndex(turn=>turn.id===message.params.lastTurnId),id="fork-"+process.pid+"-"+Date.now();
  const result={...source,id,model:message.params.model,modelProvider:message.params.modelProvider,forkedFromId:source.id,turns:source.turns.slice(0,index+1)};
  if(state.fork_bad_prefix)result.turns=result.turns.slice(0,-1);
  writeFileSync(path.join(folder,"fork-"+id+".json"),JSON.stringify(result));
  writeFileSync(forkWriterFile(id),JSON.stringify(process.pid));
  if(!state.fork_omit_reply){const answer=()=>reply({thread:{...result,turns:[]},model:result.model,modelProvider:result.modelProvider});if(state.fork_delay_ms)setTimeout(answer,state.fork_delay_ms);else answer();}
 }
 else if(message.method==="thread/read"){
  const state=read();if(message.params.threadId.startsWith("fork-")&&state.fork_read_error){send({id:message.id,error:{code:-32000,message:"private fork read failure"}});return;}
  const child=state.worker_threads?.[message.params.threadId];
  const result=structuredClone(child?.thread??snapshot(false,message.params.threadId));
  if(state.continuation_thread===message.params.threadId&&message.params.includeTurns===true){
   const response={...result,historyMode:"paginated",turns:[]};
   if(state.continuation_read_delay_ms)setTimeout(()=>reply({thread:response}),state.continuation_read_delay_ms);
   else reply({thread:response});
   return;
  }
  const active=turns.at(-1);
  if(state.complete_before_thread_read_reply&&message.params.threadId===thread&&active?.status==="inProgress"){
   active.status="interrupted";
   notify("turn/completed",{turn:{id:active.id,status:active.status}});
  }
  if(state.history_delay_ms)setTimeout(()=>reply({thread:result}),state.history_delay_ms);
  else reply({thread:result});
 }
 else if(message.method==="thread/turns/list"&&read().continuation_thread===message.params.threadId){
  const cursor=message.params.cursor;
  reply(read().continuation_pages?.[cursor??"first"]??{data:[],nextCursor:null});
 }
 else if(message.method==="thread/turns/list"&&read().worker_threads?.[message.params.threadId]){
  const child=read().worker_threads[message.params.threadId];
  const original=(message.params.cursor===undefined?child.pages?.latest:child.pages?.[message.params.cursor])??{data:[],nextCursor:null};
  const page={...original,data:original.data.map(turn=>interruptedWorkers.has(JSON.stringify([message.params.threadId,turn.id]))?{...turn,status:"interrupted"}:turn)};
  if(child.delay_ms)setTimeout(()=>reply(page),child.delay_ms);else reply(page);
 }
 else if(message.method==="thread/items/list"){
  const state=read(),params=message.params;
  if(state.crew_items_unavailable){send({id:message.id,error:{code:-32000,message:"Original items unavailable"}});return;}
  const turn=snapshot(false,params.threadId).turns.find(row=>row.id===params.turnId);
  const rows=turn?.items.map(item=>({turnId:turn.id,item}))??[];
  const offset=Number(params.cursor??0),size=state.crew_items_page_size??32;
  reply({data:rows.slice(offset,offset+size),nextCursor:offset+size<rows.length?String(offset+size):null});
 }
 else if(message.method==="thread/backgroundTerminals/list"){
  const state=read(),id=message.params.threadId,offset=Number(message.params.cursor??0);
  if(state.background_unsupported){send({id:message.id,error:{code:-32601,message:"Not supported"}});return;}
  const size=state.background_page_size??32;
  const rows=(state.background_commands?.[id]??[]).filter(row=>!finishedBackgroundCommands.has(JSON.stringify([id,row.processId,row.itemId])));
  const data=rows.slice(offset,offset+size);
  reply({data,nextCursor:offset+size<rows.length?String(offset+size):null});
 }
 else if(message.method==="thread/backgroundTerminals/terminate"){
  const state=read(),{threadId,processId}=message.params;
  const row=state.background_commands?.[threadId]?.find(row=>row.processId===processId);
  if(row&&!state.background_keep_running)finishedBackgroundCommands.add(JSON.stringify([threadId,row.processId,row.itemId]));
  reply({terminated:!!row});
 }
 else if(message.method==="thread/unsubscribe"){
  const state=read(),id=message.params.threadId;
  if(state.fork_unsubscribe_reject){send({id:message.id,error:{code:-32000,message:"Isolated unsubscribe rejection"}});return;}
  if(forkWriter(id)===process.pid&&!state.fork_unsubscribe_keeps_writer)writeFileSync(forkWriterFile(id),"0");
  if(!state.fork_unsubscribe_omit_reply)reply({status:"unsubscribed"});
 }
 else if(message.method==="thread/goal/get"){
  const state=read();if(state.goal_unsupported)send({id:message.id,error:{code:-32601,message:"Method not found"}});else if(state.goal_read_error)send({id:message.id,error:{code:-32000,message:"Isolated goal read failure"}});else reply({goal:state.native_threads?.some(row=>row.id===message.params.threadId)?state.native_goal??null:goalRead()});
 }
 else if(message.method==="thread/settings/update"){
  const state=read();if(state.settings_reject){send({id:message.id,error:{code:-32000,message:"Isolated settings rejection"}});return;}
  nativeSettings={...nativeSettings,...message.params,serviceTier:message.params.serviceTier===null?"default":message.params.serviceTier??nativeSettings.serviceTier};delete nativeSettings.threadId;
  if(!state.settings_silent){const emit=()=>notify("thread/settings/updated",{threadSettings:nativeSettings});if(state.settings_delay_ms)setTimeout(emit,state.settings_delay_ms);else emit();}
  if(!state.settings_omit_reply)reply({});
 }
 else if(message.method==="thread/goal/set"){
  const state=read();if(state.goal_set_reject){send({id:message.id,error:{code:-32000,message:"Isolated goal rejection"}});return;}
  const previous=goalRead();if(!previous&&!message.params.objective){send({id:message.id,error:{code:-32000,message:"No goal exists"}});return;}
  const at=Math.floor(Date.now()/1000),goal={threadId:thread,objective:message.params.objective??previous.objective,status:message.params.status??"active",tokenBudget:null,tokensUsed:previous?.tokensUsed??0,timeUsedSeconds:previous?.timeUsedSeconds??0,createdAt:previous?.createdAt??at,updatedAt:at};publishGoal(goal);
  if(!state.goal_omit_reply)reply({goal});
  if(goal.status==="active"&&state.goal_complete_immediately)publishGoal({...goal,status:"complete"});
  if(goal.status==="active"&&state.goal_auto_turn){const turn={id:"goal-turn-"+(turns.length+1),status:"inProgress",items:[]};turns.push(turn);notify("turn/started",{turn:{id:turn.id}});}
 }
 else if(message.method==="thread/goal/clear"){
  const state=read();if(state.goal_clear_reject){send({id:message.id,error:{code:-32000,message:"Isolated goal clear rejection"}});return;}
  const prior=goalRead();publishGoal(null);if(!state.goal_clear_omit_reply)reply({cleared:!!prior});
 }
 else if(message.method==="thread/compact/start"){
  const state=read();if(state.compact_reject){send({id:message.id,error:{code:-32000,message:"Isolated compaction rejection"}});return;}
  pendingCompact={id:"compact-"+(turns.length+1),status:"inProgress",items:[]};
  if(!state.compact_hold_start)beginCompact();if(!state.compact_omit_reply)reply({});
 }
 else if(message.method==="turn/start"){
  const state=read();
  if(state.replay_before_rejection)notify("item/completed",{turnId:"turn-1",item:{type:"userMessage",id:"late-user",content:message.params.input}});
  if(state.reject_thread_id&&state.reject_thread_id===message.params.threadId){send({id:message.id,error:{code:-32000,message:"指定成员未受理"}});return;}
  if(state.persist_silent_turn){
   turns.push({id:"turn-silent",status:"completed",items:[{id:"user-silent",type:"userMessage",clientId:message.params.clientUserMessageId,content:message.params.input}]});
   saveTurns();return;
  }
  if(state.crew_reject_task&&message.params.outputSchema){send({id:message.id,error:{code:-32000,message:"Isolated task rejection"}});return;}
  if(state.crew_mail_receipt_lost&&message.params.input?.[0]?.text?.startsWith("河图 Crew 消息。")||
     state.crew_task_receipt_lost&&message.params.outputSchema){
   const turn={id:"turn-"+(turns.length+1),status:"inProgress",items:[{id:"user-"+(turns.length+1),
     type:"userMessage",clientId:message.params.clientUserMessageId,content:message.params.input}]};
   turns.push(turn);
   reply({});
   return;
  }
  const turn={id:"turn-"+(turns.length+1),status:"inProgress",items:[{id:"user-"+(turns.length+1),type:"userMessage",content:message.params.input}]};turns.push(turn);saveTurns();const delay=read().turn_reply_delay_ms;if(Number.isInteger(delay)&&delay>0&&delay<=1000)setTimeout(()=>reply({turn:{id:turn.id,status:turn.status}}),delay);else reply({turn:{id:turn.id,status:turn.status}});
  if(state.reuse_user_id)turn.items[0].id="user-1";
  notify("turn/started",{turn:{id:turn.id}});notify("item/completed",{turnId:turn.id,item:turn.items[0]});
  if(read().http_pending){const diagnostic='DEBUG codex_http_client::client: Request completed method=POST url=https://private.invalid/v1/responses status=502 Bad Gateway headers={"retry-after": "60", "authorization": "Bearer private-fixture-token"}\n';process.stderr.write(diagnostic.slice(0,75));process.stderr.write(diagnostic.slice(75));}
  else if(!state.skip_initial_retry)notify("error",{turnId:turn.id,error,willRetry:true});
 }else if(message.method==="turn/steer"){
  const state=read(),turn=turns.at(-1);
  if(!state.crew_steer){send({id:message.id,error:{code:-32601,message:"Method not found"}});return;}
  if(!turn||turn.id!==message.params.expectedTurnId||turn.status!=="inProgress"){
   send({id:message.id,error:{code:-32600,message:"Expected turn changed"}});return;
  }
  const item={id:"steer-"+turn.items.length,type:"userMessage",clientId:message.params.clientUserMessageId,content:message.params.input};
  turn.items.push(item);
  if(state.crew_mail_receipt_lost){reply({});return;}
  notify("item/completed",{turnId:turn.id,item});reply({turnId:turn.id});
 }else if(message.method==="turn/interrupt"){
  const child=read().worker_threads?.[message.params.threadId];
  if(child){
   if(!child.keep_running)interruptedWorkers.add(JSON.stringify([message.params.threadId,message.params.turnId]));
   if(!child.omit_stop_reply)reply({});
   return;
  }
  reply({});if(read().goal_interrupt_complete&&turns.at(-1)?.status==="inProgress"){turns.at(-1).status="interrupted";notify("turn/completed",{turn:turns.at(-1)});}
  if(read().goal_reactivate_on_interrupt&&goalRead())publishGoal({...goalRead(),status:"active"});
 }
 else reply({});
}
// 验收用控制文件以原子替换写入，按内容检测，避免依赖虚拟文件系统的修改时间。
setInterval(()=>{
 let text;try{text=readFileSync(control,"utf8");}catch{return;}if(text===previous)return;previous=text;
 let state;try{state=JSON.parse(text);}catch{return;}
 if(state.action_thread_id&&state.action_thread_id!==thread)return;
 if(state.action==="mcp-login-complete"&&lastMcpLogin){
  const states=mcpState();states[JSON.stringify([lastMcpLogin.name,lastMcpLogin.environmentId])]={authStatus:"oAuth",runtimeStatus:"connected"};writeFileSync(mcpStateFile,JSON.stringify(states));notify("mcpServer/oauthLogin/completed",{name:lastMcpLogin.name,loginId:lastMcpLogin.loginId,success:true});return;
 }
 if(state.action==="mcp-notification"){notify("mcpServer/startupStatus/updated",{name:state.name??"fixture",status:"ready",...state.notification});return;}
 if(state.action==="worker-events"){
  for(const event of state.events??[])notify(event.method,{threadId:thread,turnId:"worker-fixture-turn",...event.params});
  for(const request of state.requests??[]){
   workerQuestions.set(request.id,request.params.threadId);
   for(const send of peers)send(request);
  }
  return;
 }
 if(state.action==="mcp-elicitation"){
  for(const send of peers)send({id:678,method:"mcpServer/elicitation/request",params:{threadId:thread,serverName:"fixture",mode:"form",message:"原MCP请求",requestedSchema:{type:"object",properties:{}}}});
  if(state.background_answer_delay_ms)Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,state.background_answer_delay_ms);
  return;
 }
 if(state.action==="goal-update"){const goal=goalRead();if(goal)publishGoal({...goal,...state.goal,threadId:thread});return;}
 if(state.action==="goal-cleared"){publishGoal(null);return;}
 if(state.action==="compact-start"){beginCompact();return;}
 if(state.action==="compact-complete"||state.action==="compact-fail"){finishCompact(state.action==="compact-fail");return;}
 const turn=turns.at(-1);
 if(!turn||state.expected_turn_id&&state.expected_turn_id!==turn.id)return;
 if(state.control_id)appendFileSync(wire,JSON.stringify({kind:"control",id:state.control_id,action:state.action,turn_id:turn.id})+"\n");
 if(state.action==="look-read"){
  const item={id:"look-read-"+turn.id,type:"mcpToolCall",server:"hetu_background_read",tool:"hetu_call_action",arguments:{action:"hetu.documents.list",input:{}},status:"completed",result:{content:[{type:"text",text:"Protocol fixture read receipt; no model or network."}]},error:null};
  turn.items.push(item);notify("item/started",{turnId:turn.id,item:{...item,status:"inProgress"}});notify("item/completed",{turnId:turn.id,item});return;
 }
 if(state.action==="background-tool"){notify("item/started",{turnId:turn.id,item:{id:"unexpected-tool",type:"commandExecution",command:"fixture only"}});return;}
 if(state.action==="background-extra-turn"){const extra={id:"unexpected-extra-turn",status:"inProgress",items:[]};turns.push(extra);notify("turn/started",{turn:extra});return;}
 if(state.action==="answer-delta"){notify("item/agentMessage/delta",{turnId:turn.id,itemId:"answer-"+turn.id,delta:state.answer_text});return;}
 if(state.action==="stale-error"){notify("error",{turnId:state.turn_id,error,willRetry:true});notify("test/barrier",{turnId:state.turn_id});}
 else if(state.action==="retry-notification")notify("error",{turnId:turn.id,error,willRetry:true});
 else if(["complete","fail","interrupt-complete"].includes(state.action)){
  turn.status=state.action==="fail"?"failed":state.action==="interrupt-complete"?"interrupted":"completed";
  if(state.action==="fail"&&!state.omit_terminal_error)turn.error=error;
  if(state.action==="complete"){const item={id:"answer-"+turn.id,type:"agentMessage",text:state.answer_text??"原轮次恢复完成",phase:state.answer_phase};turn.items.push(item);notify("item/completed",{turnId:turn.id,item});}
  saveTurns();
  notify("turn/completed",{turn:{id:turn.id,status:turn.status,...(turn.error?{error:turn.error}:{})}});
 }
},10).unref();
if(args.includes("--listen")){
 const server=http.createServer(),sockets=new WebSocketServer({server});server.listen(args[args.indexOf("--listen")+1].slice(7));
 sockets.on("connection",socket=>{const send=value=>socket.send(JSON.stringify(value));peers.add(send);socket.on("message",raw=>receive(JSON.parse(raw),send));socket.on("close",()=>peers.delete(send));});
}else{
 const send=value=>process.stdout.write(JSON.stringify(value)+"\n");peers.add(send);readline.createInterface({input:process.stdin}).on("line",line=>receive(JSON.parse(line),send));
}
