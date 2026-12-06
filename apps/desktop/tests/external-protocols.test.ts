import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,writeFile,readFile,realpath} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {createHash,randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import {pathToFileURL} from "node:url";
import {externalProviders} from "../src/shared/external-ai.ts";
import {StructuredExternalSession} from "../src/main/agent/structured-external-session.ts";
import {prepareExternalLaunch} from "../src/main/agent/external-ai-launch.ts";
import {createConversationDriver} from "../src/main/agent/external-conversation-registry.ts";
import {acp,claude,pi} from "./fixtures/external-protocol-fixture.ts";
import type {TerminalMethod} from "../src/shared/codex-terminal.ts";
import {ExternalAgentSession} from "../src/main/agent/external-agent-session.ts";
import {recordPath} from "../src/main/agent/session-storage.ts";
import {externalSessionDirectory} from "../src/main/agent/terminal-workspace-state.ts";
import {readGeminiActiveSession,readGeminiTerminalReceipt} from "../src/main/agent/gemini-terminal-session.ts";
import {prepareOpenCodeTerminal,readOpenCodeTerminalContinuation} from "../src/main/agent/opencode-terminal-session.ts";
import {pasteOpenCodeTerminalQuote,prepareOpenCodeRoute,readOpenCodeRoute} from "../src/main/agent/opencode-terminal-route.ts";
import {ClaudeTranscriptHistory} from "../src/main/agent/claude-transcript-history.ts";
import {readClaudeTerminalJournal} from "../src/main/agent/claude-terminal-attention.ts";

const until=async(check:()=>boolean)=>{const end=Date.now()+5000;while(!check()){assert(Date.now()<end,"协议状态未在期限内收敛");await new Promise(resolve=>setTimeout(resolve,10));}};

test("CodeBuddy 聊天按会话工作目录固定项目配置并核对原绑定", {skip:process.platform==="win32"}, async()=>{
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-codebuddy-config-")));
  const directory = path.join(root, "session");
  const workspace = path.join(root, "registered-project");
  const binary = path.join(root, "codebuddy");
  await writeFile(binary, "#!/bin/sh\nprintf '2.161.4\\n'\n", { mode: 0o700 });
  const base = {
    providerId: "codebuddy", mode: "structured" as const, directory,
    binding: { workspace, accessDirectory: root, title: "配置目录核对" },
    mcp: path.join(root, "hetu-mcp"), cli: path.join(root, "hetu"), binary, codexBinary: "unused",
  };
  await mkdir(workspace);
  const name = "CODEBUDDY_PROJECT_CONFIG_DIR";
  const env = { HOME: process.env.HOME, PATH: "/usr/bin:/bin", CODEBUDDY_CONFIG_DIR: path.join(root, "personal") };
  type Binding = import("../src/shared/external-storage-binding.ts").ExternalStorageBinding;
  const launch = async (value?: string, previous?: Binding) => {
    let stored: Binding | undefined;
    await prepareExternalLaunch({ ...base, env: { ...env, [name]: value }, expectedStorage: previous,
      bindStorage: async binding => { stored = binding; } });
    assert.ok(stored);
    return stored;
  };
  const first = await launch("nested/profile");
  assert.deepEqual(first.directories.find(row => row.name===name),
    { name, selected:path.join(directory,"nested/profile"), canonical:path.join(directory,"nested/profile"),source:"environment" });
  assert.deepEqual(await launch("nested/profile",first),first);
  await assert.rejects(launch("another-profile",first), /配置目录已变化/);
  const legacy = { ...first, directories: first.directories.filter(row => row.name!==name) };
  await assert.rejects(launch("nested/profile",legacy), /配置目录已变化/);
  const migrated = await launch(undefined,legacy);
  assert.equal(migrated.directories.find(row=>row.name===name)?.selected,path.join(directory,".codebuddy"));
});

async function rig(providerId:string,fixture:string,refreshClaudeSkills?:()=>Promise<boolean>,
  configureAcp?:(launch:Awaited<ReturnType<typeof prepareExternalLaunch>>["acp"])=>void){
  const root=await mkdtemp(path.join(os.tmpdir(),"hetu-protocol-")),bin=path.join(root,"bin"),log=path.join(root,"wire.jsonl"),provider=externalProviders.find(value=>value.id===providerId)!;
  await mkdir(bin);const binary=path.join(bin,provider.commands[0]);
  await writeFile(binary,fixture.replace("NODE",process.execPath).replace("FIXTURE_VERSION",provider.structured!.minimumVersions?.at(-1)??"1.0.0"),{mode:0o700});await writeFile(log,"");
  const binding={workspace:root,accessDirectory:root,title:"隔离协议范围"};
  const attention:{kind:"complete"|"failed"|"input";id:string}[]=[];
  const session=new StructuredExternalSession({profile:root,providerId,emit:()=>{},attention:(kind,id)=>attention.push({kind,id}),driver:async(directory,binding,event,storage,bindStorage)=>{
    const env = {...process.env, PWD: root, PATH: bin, HETU_PLUGIN_NODE: process.execPath,
      CLAUDE_CONFIG_DIR: path.join(root, "claude-config"), GEMINI_CLI_HOME: path.join(root,"gemini-config"),
      TEST_PROTOCOL_LOG: log};
    const launch=await prepareExternalLaunch({providerId,mode:"structured",directory,binding,mcp:path.join(root,"hetu-mcp"),cli:path.join(root,"hetu"),binary,codexBinary:"unused",env,expectedStorage:storage,bindStorage});
    configureAcp?.(launch.acp);
    if (provider.context === "opencode") assert.equal(launch.env.PWD, undefined);
    assert.equal(env.PWD, root);
    return createConversationDriver(provider.structured!.protocol,{...launch,cwd:directory,event,refreshClaudeSkills});
  }});
  const request=(method:TerminalMethod,input:Record<string,unknown>={})=>session.request(method,["start","resume","reconnect"].includes(method)?{}:{session_id:session.snapshot(false).session_id,generation:session.snapshot(false).generation,...input},binding);
  return {root,log,session,request,attention};
}

test("ACP启动合同逐提供方握手，原权限、模型、错会话事件与恢复身份保持",{timeout:60000,skip:process.platform==="win32"},async t=>{
  for(const provider of externalProviders.filter(value=>value.structured?.protocol==="acp"))await t.test(provider.id,async()=>{
    const r=await rig(provider.id,acp);try{
      const first=await r.request("start");assert.equal(first.provider_session_id,"session-fixed");
      await r.request("model",{model_id:"test-model"});await r.request("send",{data:"固定请求"});await until(()=>r.session.snapshot().conversation!.status==="blocked");
      await assert.rejects(r.request("approve",{approval_id:"permission-fixed",option_id:"forged"}));
      await r.request("approve",{approval_id:"permission-fixed",option_id:"allow-once"});await until(()=>r.session.snapshot().conversation!.status==="ready");
      assert.match(r.session.snapshot().replay,/ACP运行完成🌿/);assert.doesNotMatch(r.session.snapshot().replay,/CROSS_SESSION/);
      const wire=(await readFile(r.log,"utf8")).trim().split("\n").map(line=>JSON.parse(line)),init=wire.find(value=>value.method==="initialize");
      assert.equal(init.params.clientCapabilities.fs.writeTextFile,false);assert.equal(init.params.clientCapabilities.terminal,false);
      const created=wire.find(value=>value.method==="session/new");assert.equal(created.params.cwd,first.directory);assert.equal(created.params.mcpServers[0].name,"hetu");
      await r.request("stop");const restored=await r.request("reconnect");assert.equal(restored.provider_session_id,first.provider_session_id);
    }finally{await r.session.close();}
  });
});

test("OpenCode 技能发生变化时重新连接原线程再发送草稿", {timeout:15000,skip:process.platform==="win32"}, async()=>{
  let inventory="linked";
  const r=await rig("opencode",acp,undefined,launch=>{
    launch!.mountedSkillInventory=inventory;
    launch!.readBotSkillListing=async()=>({listing:"[]",inventorySha256:inventory});
  });
  try{
    const first=await r.request("start");
    const originalPid=r.session.persistent().process_id;
    await r.request("model",{model_id:"test-model"});
    await r.request("draft",{data:"原草稿"});
    inventory="unlinked";
    await r.request("send");
    const refreshed=r.session.snapshot();
    assert.equal(refreshed.provider_session_id,first.provider_session_id);
    assert(refreshed.generation>first.generation);
    assert.notEqual(r.session.persistent().process_id,originalPid);
    assert.throws(()=>process.kill(originalPid!,0),{code:"ESRCH"});
    await assert.rejects(r.request("send",{data:"旧输入",generation:first.generation}),/旧输入未发送/);
    await until(()=>r.session.snapshot().conversation!.status==="blocked");
    await r.request("approve",{approval_id:"permission-fixed",option_id:"allow-once"});
    await until(()=>r.session.snapshot().conversation!.status==="ready");
    const wire=(await readFile(r.log,"utf8")).trim().split("\n").map(line=>JSON.parse(line));
    assert.equal(wire.filter(value=>value.method==="session/new").length,1);
    assert.equal(wire.find(value=>value.method==="session/load").params.sessionId,first.provider_session_id);
    const prompts=wire.filter(value=>value.method==="session/prompt");
    assert.equal(prompts.length,1);
    assert.match(prompts[0].params.prompt[0].text,/\[\][\s\S]*原草稿$/);
    assert.equal(r.session.snapshot().conversation!.draft,"");
  }finally{await r.session.close();}
});

test("Claude原工具许可与恢复保持UUID，流式与完整消息合并",{timeout:15000,skip:process.platform==="win32"},async()=>{
  const r=await rig("claude-code",claude);try{
    const first=await r.request("start");assert(first.provider_session_id);
    await r.request("send",{data:"请求"});await until(()=>r.session.snapshot().conversation!.status==="blocked");await r.request("approve",{approval_id:"permission-fixed",option_id:"allow"});await until(()=>r.session.snapshot().conversation!.status==="ready");
    assert.equal(r.session.snapshot().conversation!.messages.filter(value=>value.role==="assistant").length,1);
    await r.request("stop");const restored=await r.request("reconnect");assert.equal(restored.provider_session_id,first.provider_session_id);
    const wire=(await readFile(r.log,"utf8")).trim().split("\n").map(line=>JSON.parse(line));assert.deepEqual(wire.find(value=>value.type==="control_response").response.response,{behavior:"allow",updatedInput:{fixed:true}});
  }finally{await r.session.close();}
});

test("Claude 技能刷新失败保留草稿，原连接重查后只发送一次", {timeout:15000,skip:process.platform==="win32"}, async()=>{
  const fixture=claude.replace("readline.createInterface", "let reloads = 0;\nreadline.createInterface")
    .replace(" if(v.type==='control_request')",` if(v.request?.subtype==='reload_plugins') {
      const response = ++reloads===1 ? {subtype:'error',error:'fixture refresh rejected'} : {subtype:'success',response:{commands:[]}};
      return send({type:'control_response',response:{...response,request_id:v.request_id}});
    }
 if(v.type==='control_request')`);
  let changed = true;
  const r = await rig("claude-code",fixture,async()=>{const result=changed;changed=false;return result;});
  try {
    const original=await r.request("start");
    await r.request("draft",{data:"原草稿"});
    await assert.rejects(r.request("send"), /技能刷新未完成/);
    const failed=r.session.snapshot();
    assert.equal(failed.conversation?.status,"ready");
    assert.equal(failed.conversation?.draft,"原草稿");
    assert.equal(failed.provider_session_id,original.provider_session_id);
    await r.request("send");
    await until(()=>r.session.snapshot().conversation?.status==="blocked");
    await r.request("approve",{approval_id:"permission-fixed",option_id:"allow"});
    await until(()=>r.session.snapshot().conversation?.status==="ready");
    const wire=(await readFile(r.log,"utf8")).trim().split("\n").map(line=>JSON.parse(line));
    assert.equal(wire.filter(row=>row.request?.subtype==="reload_plugins").length,2);
    assert.equal(wire.filter(row=>row.type==="user").length,1);
  } finally { await r.session.close(); }
});

test("ACP 系统提醒来自原权限请求与成功结束，取消和失败只保留原待答提醒",
  {timeout:30000,skip:process.platform==="win32"},async()=>{
    for(const outcome of ["completed","failed","interrupted"] as const){
      const source=outcome==="failed"?acp.replace("stopReason:'end_turn'","stopReason:'refusal'"):acp;
      const r=await rig("opencode",source);
      try{
        await r.request("start");
        await r.request("send",{data:"验证原权限请求"});
        await until(()=>r.session.snapshot().conversation!.status==="blocked");
        if(outcome==="interrupted")await r.request("interrupt");
        else await r.request("approve",{approval_id:"permission-fixed",option_id:"allow-once"});
        await until(()=>r.session.snapshot().conversation!.status==="ready");
        assert.deepEqual(r.attention.map(event=>event.kind),outcome==="completed"?["input","complete"]:outcome==="failed"?["input","failed"]:["input"]);
        assert.match(r.attention[0].id,/permission-fixed/);
      }finally{await r.session.close();}
    }
});

test("ACP 原请求的明确错误结算一次，断开和矛盾回包仍待核对",
  {timeout:30000,skip:process.platform==="win32"},async()=>{
    const fixture=acp.replace(" if(v.method==='session/prompt')", `
 if(v.method==='session/prompt'){
   const text=v.params.prompt[0].text;
   if(text==='断开')return process.exit(0);
   const reply={jsonrpc:'2.0',id:v.id,error:{code:400,message:'PRIVATE_PROVIDER_MESSAGE'}};
   if(text==='明确错误')return send(reply);
   if(text==='矛盾回包')return send({...reply,result:{stopReason:'end_turn'}});
 }
 if(v.method==='session/prompt')`);
    const r=await rig("gemini",fixture);
    try{
      const original=await r.request("start");
      await r.request("send",{data:"明确错误"});
      await until(()=>r.session.snapshot().conversation!.status==="ready");
      const failed=r.session.snapshot();
      assert.equal(failed.conversation!.outcome,"failed");
      assert.equal(failed.provider_session_id,original.provider_session_id);
      assert.equal(failed.generation,original.generation);
      assert.doesNotMatch(JSON.stringify(failed),/PRIVATE_PROVIDER_MESSAGE/);
      assert.deepEqual(r.attention.map(event=>event.kind),["failed"]);
      await r.request("send",{data:"原会话继续"});
      await until(()=>r.session.snapshot().conversation!.status==="blocked");
      await r.request("approve",{approval_id:"permission-fixed",option_id:"allow-once"});
      await until(()=>r.session.snapshot().conversation!.status==="ready");
      assert.deepEqual(r.attention.map(event=>event.kind),["failed","input","complete"]);
      assert.notEqual(r.attention[0].id,r.attention[2].id);
      const sent=(await readFile(r.log,"utf8")).trim().split("\n").map(line=>JSON.parse(line)).filter(row=>row.method==="session/prompt");
      assert.deepEqual(sent.map(row=>row.params.sessionId),[original.provider_session_id,original.provider_session_id]);
    }finally{await r.session.close();}
    for(const input of ["矛盾回包","断开"]){
      const uncertain=await rig("gemini",fixture);
      try{
        await uncertain.request("start");
        await uncertain.request("send",{data:input});
        await until(()=>uncertain.session.snapshot().conversation!.status==="unknown");
        assert.deepEqual(uncertain.attention,[]);
        const sent=(await readFile(uncertain.log,"utf8")).trim().split("\n").map(line=>JSON.parse(line));
        assert.equal(sent.filter(row=>row.method==="session/prompt").length,1);
      }finally{await uncertain.session.close();}
    }
});

test("Gemini ACP 结束回执按原会话新增记录核对，撤回和旧答复均不产生完成提醒",
  {timeout:30000,skip:process.platform==="win32"},async()=>{
    const nativeId="b7670c7f-33f4-49ab-b2c4-a863612ba39f";
    const fixture=acp.replaceAll("session-fixed",nativeId)
      .replace("protocolVersion:1,","protocolVersion:1,agentInfo:{name:'gemini-cli'},")
      .replace("readline.createInterface",String.raw`
const path=require('node:path'),{createHash}=require('node:crypto');
const cwd=fs.realpathSync(process.cwd()),runtime=path.join(process.env.GEMINI_CLI_HOME,'.gemini');
const chats=path.join(runtime,'tmp','fixture','chats');
const file=path.join(chats,'session-test-b7670c7f.jsonl');
const write=row=>fs.appendFileSync(file,JSON.stringify(row)+'\n');
const header={sessionId:'b7670c7f-33f4-49ab-b2c4-a863612ba39f',
  projectHash:createHash('sha256').update(cwd).digest('hex')};
let count=0;
fs.mkdirSync(chats,{recursive:true});
fs.writeFileSync(path.join(runtime,'projects.json'),JSON.stringify({projects:{[cwd]:'fixture'}}));
write(header);
readline.createInterface`)
      .replace(" if(v.method==='session/prompt')",String.raw`
 if(v.method==='session/prompt'){
   const text=v.params.prompt[0].text, input='input-'+(++count);
   if(count===4)fs.renameSync(file,file+'.old');
   if(count!==4)write({id:input,type:'user',content:[{text}]});
   if(count===1||count===5){
     write({id:'answer-'+count,type:'gemini',model:'fixture',content:'最终答复'});
   }else if(count===2){
     write({$rewindTo:input});
   }else if(count===3){
     write({id:'tool',type:'gemini',model:'fixture',content:'',toolCalls:[{id:'read'}]});
     write({id:'tool-result',type:'user',content:[{functionResponse:{id:'read'}}]});
     write({id:'missing',type:'gemini',content:[]});
     write({$patch:{updates:[{id:'missing',content:[{text:'中断标记'}]}]}});
   }else{
     write(header);
     write({id:input,type:'user',content:[{text}]});
     write({id:'new-file-answer',type:'gemini',model:'fixture',content:'身份变化'});
   }
   send({method:'session/update',params:{sessionId:v.params.sessionId,update:{
     sessionUpdate:'agent_message_chunk',content:{type:'text',text:'流式片段'}
   }}});
   return send({jsonrpc:'2.0',id:v.id,result:{stopReason:'end_turn'}});
 }
 if(v.method==='session/prompt')`);
    const r=await rig("gemini",fixture);
    try{
      const original=await r.request("start");
      for(const outcome of ["completed","failed","failed",undefined,"completed"]){
        await r.request("send",{data:"同一句提示"});
        await until(()=>r.session.snapshot().conversation!.status==="ready");
        const state=r.session.snapshot();
        assert.equal(state.conversation!.outcome,outcome);
        assert.equal(state.provider_session_id,original.provider_session_id);
        assert.equal(state.generation,original.generation);
        if(outcome===undefined)assert.match(state.conversation!.error??"",/结果待核对/);
      }
      assert.deepEqual(r.attention.map(event=>event.kind),["complete","failed","failed","complete"]);
      const sent=(await readFile(r.log,"utf8")).trim().split("\n").map(line=>JSON.parse(line));
      assert.equal(sent.filter(row=>row.method==="session/prompt").length,5);
    }finally{await r.session.close();}
});

test("OpenCode 2 的作品终端用独立服务接收会话范围，1.x 保留原启动参数",{skip:process.platform==="win32"},async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"hetu-opencode-terminal-"));
  const original=JSON.stringify({mcp:{local:{type:"local",command:["local-tool"]}},instructions:["prior.md"]});
  const workRef={workspace_id:"workspace-fixed",kind:"novel" as const,object_id:"novel-fixed"};
  for(const [version,args] of [["1.18.31",[]],["2.0.18",["--standalone"]]] as const){
    const binary=path.join(root,"opencode-"+version);
    await writeFile(binary,"#!/bin/sh\nprintf '%s\\n' "+version+"\n",{mode:0o700});
    const directory=path.join(root,"terminal-"+version);
    const launch=await prepareExternalLaunch({providerId:"opencode",mode:"tui",directory,binary,codexBinary:"unused",
      binding:{workspace:root,accessDirectory:root,title:"终端作品范围",workRef},mcp:path.join(root,"hetu-mcp"),cli:path.join(root,"hetu"),
      env:{...process.env,PWD:root,OPENCODE_CONFIG_CONTENT:original}});
    assert.deepEqual(launch.args,args);
    assert.equal(launch.env.PWD,undefined);
    const config=JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT!);
    assert.deepEqual(config.mcp.local,JSON.parse(original).mcp.local);
    assert.deepEqual(config.mcp.hetu.command.slice(-2),["--work-ref",JSON.stringify(workRef)]);
    assert.deepEqual(config.instructions,["prior.md",path.join(directory,"AGENTS.md")]);
  }
});

test("OpenCode 终端认领原生会话时核对模型和目录，恢复不会补建缺失记录",{skip:process.platform==="win32"},async()=>{
  const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),"hetu-opencode-native-")));
  const binary=path.join(cwd,"opencode");
  const wire=path.join(cwd,"wire.jsonl");
  const store=path.join(cwd,"native.json");
  await writeFile(binary, "#!"+process.execPath+"\n"+String.raw`
const fs=require("node:fs");
const [,,api,mode,method,endpoint,flag,data]=process.argv;
if(api!=="api"||mode!=="--standalone")process.exit(2);
fs.appendFileSync(process.env.WIRE,JSON.stringify({method,endpoint})+"\n");
if(method==="POST"){
  const input=JSON.parse(data);
  if(flag!=="--data"||endpoint!=="/api/session"||input.location.directory!==process.cwd())process.exit(2);
  fs.writeFileSync(process.env.STORE,JSON.stringify(input),{flag:"wx"});
}
if(!fs.existsSync(process.env.STORE)){
  process.stderr.write("HTTP 404 Not Found\n");
  process.exit(1);
}
process.stdout.write(JSON.stringify({data:JSON.parse(fs.readFileSync(process.env.STORE))}));
`, {mode:0o700});
  const launch={binary,cwd,env:{...process.env,WIRE:wire,STORE:store}};
  const id="ses_"+"3".repeat(32);
  await assert.rejects(prepareOpenCodeTerminal(launch,id,true),/已找不到/);
  assert.deepEqual(await prepareOpenCodeTerminal(launch,id,false,"fixture/team/model"),["--session",id]);
  assert.deepEqual(await prepareOpenCodeTerminal(launch,id,true),["--session",id]);
  const original=JSON.parse(await readFile(store,"utf8"));
  assert.deepEqual(original.model,{providerID:"fixture",id:"team/model"});
  await assert.rejects(prepareOpenCodeTerminal(launch,id,false,"fixture/other"),/所选模型/);
  await writeFile(store,JSON.stringify({...original,location:{directory:path.dirname(cwd)}}));
  await assert.rejects(prepareOpenCodeTerminal(launch,id,true),/所属目录/);
  const calls=(await readFile(wire,"utf8")).trim().split("\n").map(line=>JSON.parse(line));
  assert.deepEqual(calls.map(call=>call.method),["GET","GET","POST","GET","GET","GET"]);
});

test("OpenCode 接续拒绝重复游标和读取期间变化的原生会话", {skip:process.platform==="win32"}, async t => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-opencode-history-")));
  const binary = path.join(cwd, "opencode");
  const requests = path.join(cwd, "requests.jsonl");
  const id = "ses_" + "3".repeat(32);
  await writeFile(binary, "#!" + process.execPath + "\n" + String.raw`
const fs = require("node:fs");
const [api, mode, method, endpoint] = process.argv.slice(2);
if (api !== "api" || mode !== "--standalone" || method !== "GET") process.exit(2);
const url = new URL(endpoint, "http://127.0.0.1");
const requestedId = url.pathname.split("/")[3];
const hasMessages = url.pathname.endsWith("/message");
const hadMessages = fs.existsSync(process.env.WIRE) && fs.readFileSync(process.env.WIRE, "utf8").includes("/message");
fs.appendFileSync(process.env.WIRE, endpoint + "\n");
const scenario = process.env.SCENARIO;
const reply = hasMessages ? {
  data: [{ id: url.searchParams.has("cursor") ? "second" : "first", type: "user", text: "原问题" }],
  cursor: { next: scenario === "loop" ? "same" : null },
} : {
  data: { id: requestedId, location: { directory: process.cwd() }, time: { updated: hadMessages ? 2 : 1 } },
};
process.stdout.write(JSON.stringify(reply));
`, {mode:0o700});
  const launch = {binary, cwd, env:{...process.env, WIRE:requests, SCENARIO:"loop"}};
  await t.test("下一页不能重复使用同一原游标", async () => {
    await writeFile(requests, "");
    await assert.rejects(readOpenCodeTerminalContinuation(launch, id, async () => {}), /游标无法推进/);
    const calls = (await readFile(requests, "utf8")).trim().split("\n");
    assert.equal(calls.length, 3);
    assert.match(calls[2], /cursor=same$/);
  });
  await t.test("分页结束后重新核对原会话修订", async () => {
    await writeFile(requests, "");
    await assert.rejects(
      readOpenCodeTerminalContinuation({...launch, env:{...launch.env, SCENARIO:"changed"}}, id, async () => {}),
      /原生会话已变化/,
    );
    const calls = (await readFile(requests, "utf8")).trim().split("\n");
    assert.equal(calls.length, 3);
    assert.equal(calls[0], calls[2]);
  });
});

test("OpenCode 路由回执只认领本次启动和同目录主会话", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-opencode-route-")));
  const nonce = "2".repeat(32);
  const initial = "ses_" + "3".repeat(32);
  const selected = "ses_dc64bcdf5ffesUDyNgknIUkUCF";
  const env: NodeJS.ProcessEnv = {};
  await prepareOpenCodeRoute(cwd, env, initial, nonce);
  const { default: plugin } = await import(pathToFileURL(path.join(cwd, ".opencode", "plugins", "hetu-terminal-route", "tui.js")).href);
  const saved = process.env.HETU_OPENCODE_ROUTE;
  process.env.HETU_OPENCODE_ROUTE = env.HETU_OPENCODE_ROUTE;
  let id = selected;
  let directory = cwd;
  let root = initial;
  let running = false;
  const child = "ses_" + "4".repeat(32);
  const childForm = { id: "frm_example", sessionID: child };
  const globalForm = { id: "frm_global", sessionID: "global" };
  const automatic = { id: "per_automatic", sessionID: selected };
  const permission = { id: "per_example", sessionID: selected };
  let forms: Array<{id: string; sessionID: string}> = [];
  let permissions: typeof forms = [];
  let emit: (event: unknown) => void = () => {};
  let receive = (_data: string) => false;
  let submits = 0;
  let messages: {type: string; text: string}[] = [];
  const editor = {
    focused: true, plainText: "",
    insertText(text: string) { this.plainText = text; },
    submit() { submits++; },
  };
  const dispose = plugin.setup({
    ui: { router: { current: () => ({ type: "session", sessionID: id }) },
      model: { current: () => ({providerID:"fixture", modelID:"fixed"}) } },
    renderer: {currentFocusedEditor:editor,currentFocusedRenderable:editor,
      prependInputHandler(handler: typeof receive) { receive = handler; }, removeInputHandler() {}},
    data: { session: { root: () => root, get: () => ({ id, location: { directory } }),
      family: () => [child], status: () => running ? "running" : "idle",
      message: {list: () => messages},
      form: { list: () => forms }, permission: { list: () => permissions } },
      listen(callback: typeof emit) { emit = callback; return () => {}; } },
  });
  const read = async () => (await readOpenCodeRoute(cwd, nonce))?.id;
  const untilReceipt = async (expected: string) => {
    const deadline = Date.now() + 3000;
    for (let received = await read(); received !== expected; received = await read()) {
      assert(Date.now() < deadline, "原生路由未发布预期会话");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  };
  try {
    assert.equal(await read(), undefined);
    id = initial;
    await untilReceipt(initial);
    const prompt = "固定首稿\n第二行";
    const shortcut = (thread: string) =>
      pasteOpenCodeTerminalQuote(cwd, nonce, thread, prompt, receive, () => true, true);
    assert.equal((await readOpenCodeRoute(cwd, nonce))?.shortcutReady, true);
    await assert.rejects(shortcut(selected), {notSent:true});
    editor.plainText = " ";
    await assert.rejects(shortcut(initial), {notSent:true});
    assert.equal(submits, 0);
    assert.equal(editor.plainText, " ");
    editor.plainText = "";
    emit({});
    let settled = false;
    const submitted = shortcut(initial).then(() => { settled = true; });
    const deadline = Date.now() + 1000;
    while (submits === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(submits, 1);
    assert.equal(editor.plainText, prompt);
    assert.equal(settled, false);
    messages = [{type:"user",text:prompt}];
    editor.plainText = "";
    emit({});
    await submitted;
    await assert.rejects(shortcut(initial), {notSent:true});
    assert.equal(submits, 1);
    id = selected;
    await new Promise(resolve => setTimeout(resolve, 125));
    assert.equal(await read(), initial);
    root = selected;
    directory = path.dirname(cwd);
    await new Promise(resolve => setTimeout(resolve, 125));
    assert.equal(await read(), initial);
    directory = cwd;
    await untilReceipt(selected);
    const signal = (type: string, sessionID = selected) => emit({ details: { type: "session.execution." + type, data: { sessionID } } });
    signal("succeeded");
    signal("started", initial);
    signal("failed", initial);
    assert.deepEqual((await readOpenCodeRoute(cwd, nonce))?.results, []);
    signal("started");
    const active = (await readOpenCodeRoute(cwd, nonce))?.active;
    assert(active);
    const requestIds = async () => (await readOpenCodeRoute(cwd, nonce))?.requests?.map(request => request.id);
    running = true;
    forms = [childForm, globalForm];
    emit({ details: { type: "form.created", data: { form: childForm } } });
    assert.deepEqual(await requestIds(), [childForm.id]);
    emit({ details: { type: "form.cancelled", data: { id: childForm.id, sessionID: child } } });
    assert.deepEqual(await requestIds(), []);
    // 回复事件先于缓存清理时，下一次轮询也不能恢复已经结束的待答。
    permissions = [automatic, permission];
    emit({ details: { type: "permission.asked", data: automatic } });
    emit({ details: { type: "permission.replied", data: { requestID: automatic.id, sessionID: selected } } });
    emit({ details: { type: "permission.asked", data: permission } });
    assert.deepEqual(await requestIds(), []);
    await new Promise(resolve => setTimeout(resolve, 625));
    assert.deepEqual(await requestIds(), [permission.id]);
    emit({ details: { type: "permission.replied", data: { requestID: permission.id, sessionID: selected } } });
    assert.deepEqual(await requestIds(), []);
    running = false;
    signal("succeeded");
    signal("succeeded");
    signal("started");
    signal("interrupted");
    signal("succeeded");
    const results = (await readOpenCodeRoute(cwd, nonce))?.results;
    assert.equal(results?.length, 1);
    assert(results?.[0].finished && results[0].finished >= active.started);
    assert.deepEqual(results?.map(({ finished, ...result }) => result), [{...active, outcome: "complete"}]);
    signal("started");
    signal("failed");
    assert.deepEqual((await readOpenCodeRoute(cwd, nonce))?.results?.map(row => row.outcome), ["complete", "failed"]);
    assert.equal(await readOpenCodeRoute(cwd, "8".repeat(32)), undefined);
  } finally {
    dispose();
    if (saved === undefined) delete process.env.HETU_OPENCODE_ROUTE;
    else process.env.HETU_OPENCODE_ROUTE = saved;
  }
});

test("Claude 同一轮经过两次 Stop，只按最后一次原生结束确认",async()=>{
  const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),"hetu-claude-terminal-history-")));
  const config=path.join(cwd,"config");
  const archive=path.join(config,"projects",cwd.replace(/[^a-zA-Z0-9]/g,"-"));
  const sessionId=randomUUID(),promptId=randomUUID(),other=randomUUID();
  await mkdir(archive,{recursive:true});
  const file=path.join(archive,sessionId+".jsonl");
  const rows:Array<Record<string,unknown>>=[];
  const append=(value:Record<string,unknown>)=>rows.push({
    sessionId,uuid:randomUUID(),parentUuid:rows.at(-1)?.uuid??null,...value,
  });
  const save=()=>writeFile(file,rows.map(row=>JSON.stringify(row)).join("\n")+"\n");
  append({type:"user",promptId,message:{content:"原作者输入"}});
  append({type:"assistant",message:{stop_reason:"end_turn"}});
  append({type:"system",subtype:"stop_hook_summary"});
  await save();
  const history=new ClaudeTranscriptHistory(cwd,{CLAUDE_CONFIG_DIR:config},sessionId);
  assert.deepEqual((await history.terminalTurns(promptId,[promptId]))?.completed,new Map());
  append({type:"attachment",attachment:{type:"prompt_snapshot",data:"x".repeat(600*1024)}});
  append({type:"assistant",message:{stop_reason:"end_turn"}});
  append({type:"system",subtype:"stop_hook_summary"});
  const timestamp="2026-12-04T00:00:00.000Z";
  append({type:"system",subtype:"turn_duration",timestamp});
  await save();
  assert.deepEqual((await history.terminalTurns(promptId,[]))?.completed,new Map());
  assert.deepEqual((await history.terminalTurns(other,[other]))?.completed,new Map());
  assert.deepEqual((await history.terminalTurns(promptId,[promptId]))?.completed,new Map([[promptId,Date.parse(timestamp)]]));
  append({type:"user",promptId:other,origin:{kind:"task-notification"},turnOrigin:"task_notification",message:{content:"内部任务回执"}});
  append({type:"assistant",message:{stop_reason:"end_turn"}});
  append({type:"system",subtype:"stop_hook_summary"});
  append({type:"system",subtype:"turn_duration",timestamp});
  await save();
  const afterTask = await history.terminalTurns(other,[promptId,other]);
  assert.equal(afterTask?.completed.size,2);
  assert.deepEqual(afterTask?.taskNotifications,new Set([other]));
});

test("Claude 终端接续只读固定会话当前父链中的对话文本", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-claude-continuation-")));
  const config = path.join(cwd, "config");
  const archive = path.join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  await mkdir(archive, {recursive:true});
  const sessionId = randomUUID();
  const file = path.join(archive, sessionId + ".jsonl");
  const row = (type: string, parentUuid: string | null, content: unknown) =>
    ({sessionId, uuid:randomUUID(), parentUuid, cwd, type, message:{content}});
  const question = row("user", null, "第一条输入");
  const abandoned = row("assistant", question.uuid, "已离开的分支");
  const tool = row("user", question.uuid, [{type:"tool_result", content:"工具结果不可见"}]);
  const reply = row("assistant", tool.uuid, [{type:"thinking", thinking:"思考不可见"}, {type:"text", text:"原回复"}]);
  const save = (...rows: unknown[]) => writeFile(file, rows.map(item => JSON.stringify(item)).join("\n") + "\n");
  const history = new ClaudeTranscriptHistory(cwd, {CLAUDE_CONFIG_DIR:config}, sessionId);
  await save(question, abandoned, tool, reply);
  assert.deepEqual(await history.terminalContinuation(), {complete:true, text:"作者\n第一条输入\n\n助手\n原回复"});
  await save(question, {...reply, sessionId:randomUUID()});
  await assert.rejects(history.terminalContinuation(), /不同会话/);
});

test("Claude 子代理按各自身份解除待答，父轮等待所有同轮子代理", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-claude-child-journal-")));
  const launch = {thread: randomUUID(), nonce: randomUUID(), source: "startup" as const};
  const prompt = randomUUID();
  const firstRequest = randomUUID(), secondRequest = randomUUID();
  const digest = "a".repeat(64);
  const rows: Record<string, unknown>[] = [];
  const append = (type: string, fields: Record<string, unknown> = {}) => rows.push({
    type, at: Date.now(), session: launch.thread, prompt, ...fields,
  });
  const replay = async () => {
    await writeFile(path.join(cwd, ".claude", ".hetu-terminal-" + launch.nonce + ".jsonl"),
      rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    const receipt = await readClaudeTerminalJournal(cwd, launch);
    assert.ok(receipt);
    return receipt;
  };
  await mkdir(path.join(cwd, ".claude"));
  append("SessionStart", {source: launch.source});
  append("UserPromptSubmit");
  append("SubagentStart", {agent: "child-a"});
  append("SubagentStart", {agent: "child-b"});
  append("PreToolUse", {agent: "child-a", tool: "tool-a", digest});
  append("PreToolUse", {agent: "child-b", tool: "tool-b", digest});
  append("PermissionRequest", {agent: "child-a", request: firstRequest, digest});
  append("PermissionRequest", {agent: "child-b", request: secondRequest, digest});
  append("Stop");
  const waiting = await replay();
  assert.deepEqual(waiting.requests.map(row => [row.id, row.tool]), [[firstRequest, "tool-a"], [secondRequest, "tool-b"]]);
  assert.deepEqual(waiting.stopped, []);
  append("PostToolUse", {agent: "child-b", tool: "tool-a", digest});
  append("SubagentStop", {agent: "child-a", prompt: randomUUID()});
  assert.equal((await replay()).requests.length, 2);
  append("PostToolUse", {agent: "child-a", tool: "tool-a", digest});
  append("SubagentStop", {agent: "child-a"});
  const onePending = await replay();
  assert.deepEqual(onePending.requests.map(row => row.id), [secondRequest]);
  assert.deepEqual(onePending.stopped, []);
  append("StopFailure", {agent: "child-b"});
  const settled = await replay();
  assert.deepEqual(settled.requests, []);
  assert.deepEqual(settled.results, []);
  assert.deepEqual(settled.stopped, [prompt]);
});

test("Claude 命名队友取消只清除已绑定到原任务的待答", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-claude-teammate-stop-")));
  await mkdir(path.join(cwd, ".claude"));
  const launch = {thread: randomUUID(), nonce: randomUUID(), source: "startup" as const};
  const prompt = randomUUID(), notice = randomUUID();
  const requests = [randomUUID(), randomUUID()];
  const rows: Record<string, unknown>[] = [];
  const append = (type: string, fields: Record<string, unknown> = {}) => rows.push({
    type, at: Date.now(), session: launch.thread, prompt, ...fields,
  });
  const replay = async () => {
    await writeFile(path.join(cwd, ".claude", ".hetu-terminal-" + launch.nonce + ".jsonl"),
      rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    const receipt = await readClaudeTerminalJournal(cwd, launch);
    assert.ok(receipt);
    return receipt;
  };
  const tasks = ["a".repeat(64), "b".repeat(64)].map((description, index) => ({id: "native-" + index, description}));
  append("SessionStart", {source: launch.source});
  append("UserPromptSubmit");
  for (const [index, agent] of ["areview-aaaa", "areview-two-bbbb"].entries()) {
    const digest = tasks[index].description;
    append("PostToolUse", {teammateLaunch: {id: agent, description: digest}, digest});
    append("SubagentStart", {agent});
    append("PermissionRequest", {agent, request: requests[index], digest});
  }
  append("Stop", {teammates: tasks});
  append("UserPromptSubmit", {prompt: notice});
  append("Stop", {prompt: notice});
  assert.deepEqual((await replay()).requests.map(row => row.id), requests);
  append("PostToolUseFailure", {prompt: notice, stoppedTeammateTask: tasks[0].id});
  append("PostToolUse", {prompt: notice, stoppedTeammateTask: "unbound-task"});
  assert.deepEqual((await replay()).requests.map(row => row.id), requests);
  append("PostToolUse", {prompt: notice, stoppedTeammateTask: tasks[0].id});
  assert.deepEqual((await replay()).requests.map(row => row.id), [requests[1]]);
  append("Stop", {prompt: notice, teammates: [tasks[1]]});
  const oneLeft = await replay();
  assert.deepEqual(oneLeft.requests.map(row => row.id), [requests[1]]);
  assert.deepEqual(oneLeft.stopped, [notice]);
  append("Stop", {prompt: notice, teammates: []});
  const cancelled = await replay();
  assert.deepEqual(cancelled.requests, []);
  assert.equal(cancelled.childPrompt, undefined);
  assert.deepEqual(cancelled.stopped, [notice]);
});

test("Claude 后台子代理有原生终态后才结算父轮", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-claude-background-history-")));
  const config = path.join(cwd, "config");
  const archive = path.join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  await mkdir(archive, {recursive: true});
  const original = randomUUID(), session = randomUUID();
  const file = path.join(archive, session + ".jsonl");
  const history = new ClaudeTranscriptHistory(cwd, {CLAUDE_CONFIG_DIR: config}, session);
  const entries: Record<string, unknown>[] = [];
  const append = (row: Record<string, unknown>) => entries.push({
    uuid: randomUUID(), parentUuid: entries.at(-1)?.uuid, sessionId: session,
    timestamp: new Date(1_700_000_000_000 + entries.length).toISOString(), ...row,
  });
  const observe = async () => {
    await writeFile(file, entries.map(row => JSON.stringify(row)).join("\n") + "\n");
    return history.terminalTurns(original, [original]);
  };
  append({type: "user", promptId: original, message: {content: "原请求"}});
  append({type: "user", promptId: original, message: {content: [{type: "tool_result", tool_use_id: "tool-a"}]},
    toolUseResult: {isAsync: true, status: "async_launched", agentId: "child-a"}});
  append({type: "assistant", message: {stop_reason: "end_turn"}});
  append({type: "system", subtype: "stop_hook_summary"});
  append({type: "system", subtype: "turn_duration", pendingBackgroundAgentCount: 1});
  const result = (tool: string, status: string) => ({content:
    `<task-notification>\n<task-id>child-a</task-id>\n<tool-use-id>${tool}</tool-use-id>\n<status>${status}</status>\n<summary>摘要</summary>`});
  const taskOrigin = {origin: {kind: "task-notification"}, turnOrigin: "task_notification"};
  append({type: "user", message: result("tool-a", "completed")});
  append({type: "user", ...taskOrigin, message: result("tool-b", "completed")});
  append({type: "user", ...taskOrigin, message: result("tool-a", "running")});
  const waiting = await observe();
  assert.equal(waiting?.waitingForBackground, original);
  assert.equal(waiting.completed.size, 0);
  append({type: "user", ...taskOrigin, message: result("tool-a", "completed")});
  const done = await observe();
  assert.equal(done?.waitingForBackground, undefined);
  assert.equal(done?.completed.get(original), Date.parse(String(entries.at(-1)?.timestamp)));
});

test("Claude 命名队友须由父轮确认空闲回执，同前缀队友各自结算", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-claude-teammate-history-")));
  const config = path.join(cwd, "config");
  const archive = path.join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  await mkdir(archive, {recursive: true});
  const sessionId = randomUUID(), promptId = randomUUID();
  const file = path.join(archive, sessionId + ".jsonl");
  const history = new ClaudeTranscriptHistory(cwd, {CLAUDE_CONFIG_DIR: config}, sessionId);
  const entries: Record<string, unknown>[] = [];
  const firstAt = 1_700_000_000_000;
  const append = (row: Record<string, unknown>) => entries.push({
    uuid: randomUUID(), parentUuid: entries.at(-1)?.uuid, sessionId,
    timestamp: new Date(firstAt + entries.length).toISOString(), ...row,
  });
  const idle = new Map([[promptId, new Map([["review", firstAt + 3], ["review-two", firstAt + 5]])]]);
  const observe = async () => {
    await writeFile(file, entries.map(row => JSON.stringify(row)).join("\n") + "\n");
    return history.terminalTurns(promptId, [promptId], idle);
  };
  const reply = (preventedContinuation = false) => {
    append({type: "assistant", message: {stop_reason: "end_turn"}});
    append({type: "system", subtype: "stop_hook_summary", preventedContinuation});
  };
  const notice = (name: string, origin?: {kind: string}) => ({
    type: "user", promptId, rowSource: "recorded", origin, message: {content:
      `Another Claude session sent a message:\n<teammate-message teammate_id="${name}" color="blue">\n${JSON.stringify({type: "idle_notification", from: name, idleReason: "available"})}\n</teammate-message>`},
  });
  append({type: "user", promptId, origin: {kind: "human"}, message: {content: "原请求"}});
  reply();
  append(notice("review"));
  reply();
  append(notice("review-two", {kind: "human"}));
  reply();
  assert.equal((await observe())?.completed.size, 0);
  append(notice("review-two"));
  reply(true);
  assert.equal((await observe())?.completed.size, 0);
  reply();
  assert.deepEqual((await observe())?.completed, new Map([[promptId, Date.parse(String(entries.at(-1)?.timestamp))]]));
});

test("Gemini 只认领该次恢复的原生回执",{skip:process.platform==="win32"},async()=>{
  const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),"hetu-gemini-receipt-")));
  await mkdir(path.join(cwd,".gemini"));
  const launch={id:randomUUID(),nonce:randomUUID(),source:"resume" as const};
  const worker=path.resolve(import.meta.dirname,"../dist/agent-pty-host.cjs");
  const update={cwd,session_id:launch.id,source:"resume",hook_event_name:"SessionStart"};
  const next=randomUUID();
  const invoke=(event:typeof update & {reason?:string})=>{
    const result=spawnSync(process.execPath,[worker,"--gemini-session-hook",cwd,JSON.stringify(launch)],{
      input:JSON.stringify(event),encoding:"utf8",timeout:5000,
    });
    assert.equal(result.status,0,result.stderr);
  };
  invoke({...update,session_id:randomUUID()});
  invoke({...update,source:"startup"});
  invoke({...update,cwd:path.dirname(cwd)});
  invoke({...update,session_id:next,source:"clear"});
  assert.equal(await readGeminiTerminalReceipt(cwd,launch),false);
  invoke(update);
  assert.equal(await readGeminiTerminalReceipt(cwd,launch),true);
  assert.equal(await readGeminiTerminalReceipt(cwd,{...launch,nonce:randomUUID()}),false);
  assert.equal(await readGeminiActiveSession(cwd,launch),launch.id);
  invoke({...update,session_id:next,source:"clear"});
  assert.equal(await readGeminiActiveSession(cwd,launch),next);
  invoke({...update,hook_event_name:"SessionEnd",reason:"clear"});
  assert.equal(await readGeminiActiveSession(cwd,launch),next);
  invoke({...update,hook_event_name:"SessionEnd",reason:"exit"});
  assert.equal(await readGeminiActiveSession(cwd,launch),launch.id);
  invoke({...update,session_id:next,hook_event_name:"BeforeAgent"});
  assert.equal(await readGeminiActiveSession(cwd,launch),next);
  assert.equal(await readGeminiActiveSession(cwd,{...launch,nonce:randomUUID()}),undefined);
});

test("Pi的agent_end只有原状态空闲后才结束，固定会话文件可恢复",{timeout:15000,skip:process.platform==="win32"},async()=>{
  const r=await rig("pi",pi);try{
    const first=await r.request("start");assert.equal(first.provider_session_id,"pi-fixed");await r.request("send",{data:"请求"});await until(()=>r.session.snapshot().replay.includes("Pi流式完成🌿"));
    assert.equal(r.session.snapshot().conversation!.status,"running");await r.request("interrupt");await until(()=>r.session.snapshot().conversation!.status==="ready");
    await r.request("stop");const restored=await r.request("reconnect");assert.equal(restored.provider_session_id,"pi-fixed");assert.match(restored.replay,/Pi原会话历史/);
  }finally{await r.session.close();}
});

test("Claude、ACP 和 Pi 使用原生图片段，按原回执保留草稿和历史",{timeout:45000,skip:process.platform==="win32"},async t=>{
 const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf9sAAAAASUVORK5CYII=","base64");
 const claudeWithTranscript=claude.replace("fs.writeFileSync(path.join(directory", "if(!fs.existsSync(path.join(directory,session+'.jsonl')))fs.writeFileSync(path.join(directory");
 for(const [client,fixture] of [["claude-code",claudeWithTranscript],["opencode",acp.replace("loadSession:true","loadSession:true,promptCapabilities:{image:true}")],["pi",pi]])await t.test(client,async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"hetu-managed-provider-images-"));
  const profile=path.join(root,"profile"),binary=path.join(root,"provider"),log=path.join(root,"wire.jsonl");
  const provider=externalProviders.find(entry=>entry.id===client)!;
  await writeFile(binary,fixture.replace("NODE",process.execPath).replace("FIXTURE_VERSION",provider.structured!.minimumVersions?.at(-1)??"1.0.0"),{mode:0o700});
  await writeFile(log,"");
  const env={["HETU_"+client.replaceAll("-","_").toUpperCase()+"_BIN"]:binary,TEST_PROTOCOL_LOG:log,CLAUDE_CONFIG_DIR:path.join(root,"claude")};
  const previous=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
  Object.assign(process.env,env);
  const options={id:"terminal-11111111-1111-4111-8111-111111111111",launch:{client,surface:"gui" as const},cwd:root,profile,machineMcpBinary:path.join(root,"hetu-mcp"),emit:()=>{}};
  let session=new ExternalAgentSession(options);
  try{
   const original=await session.start();
   assert.equal(original.capabilities?.attachments,true);
   await assert.rejects(session.attachmentRequest({method:"begin",name:"正文.txt",mime_type:"text/plain",byte_length:1}),/只接收/);
   const {attachment_id}=await session.attachmentRequest({method:"begin",name:"原图.png",mime_type:"image/png",byte_length:png.length,sha256:createHash("sha256").update(png).digest("hex"),operation_key:"begin"});
   await session.attachmentRequest({method:"append",attachment_id,offset:0,data:png.toString("base64"),operation_key:"append"});
   const {attachment}=await session.attachmentRequest({method:"commit",attachment_id,operation_key:"commit"});
   const draft=await session.updateDraft("",undefined,{attachments:[attachment]});
   await session.send("","",{attempt_id:"image-attempt",draft_version:draft.draft_version});
   if(client!=="pi"){
    assert.equal(session.snapshot().messages.find(row=>row.id==="image-attempt")?.delivery,"written");
    assert.deepEqual(session.snapshot().gui_attachments,[attachment]);
    await until(()=>!!session.snapshot().external?.approvals.length);
    if(client==="opencode")await session.updateDraft("等待回执时的新稿",undefined,{attachments:[attachment]});
    await session.requestExternal("approve",{approval_id:"permission-fixed",option_id:client==="opencode"?"allow-once":"allow"});
   }else await session.interrupt();
   await until(()=>session.snapshot().messages.find(row=>row.id==="image-attempt")?.delivery==="accepted");
   assert.deepEqual(session.snapshot().gui_attachments,client==="opencode"?[attachment]:[]);
   if(client==="opencode")assert.equal(session.snapshot().gui_draft,"等待回执时的新稿");
   await session.send("","",{attempt_id:"image-attempt",attachments:[attachment]});
   await assert.rejects(session.send("同图不同请求","",{attempt_id:"image-attempt",attachments:[attachment]}),/原发送身份/);
   const frames=(await readFile(log,"utf8")).trim().split("\n").map(line=>JSON.parse(line));
   const prompts=frames.filter(row=>row.type===(client==="claude-code"?"user":"prompt")||row.method==="session/prompt");
   assert.equal(prompts.length,1);
   const encoded=prompts[0].message?.content?.find((block:any)=>block.type==="image")?.source?.data
    ??prompts[0].params?.prompt?.find((block:any)=>block.type==="image")?.data??prompts[0].images?.[0]?.data;
   assert.equal(encoded,png.toString("base64"));
   await session.stop();
   assert.equal((await readFile(recordPath(profile,undefined,options.id),"utf8")).includes(png.toString("base64")),false);
   session=new ExternalAgentSession(options);
   const reopened=await session.load();
   assert.deepEqual(reopened.messages.find(row=>row.id==="image-attempt")?.attachments,[attachment]);
   assert.equal((await session.attachmentRequest({method:"read",attachment_id,offset:0,limit:100})).data,png.toString("base64"));
   if(client==="opencode"){
    await writeFile(binary,acp.replace("NODE",process.execPath).replace("FIXTURE_VERSION",provider.structured!.minimumVersions?.at(-1)??"1.0.0"));
    const recovered=await session.start();
    assert.equal(recovered.thread_id,original.thread_id);
    assert.equal(recovered.capabilities?.attachments,false);
    assert.deepEqual(recovered.gui_attachments,[attachment]);
    await assert.rejects(session.send("等待回执时的新稿","等待回执时的新稿",{attempt_id:"revoked"}),/未声明支持图片/);
    assert.equal((await session.commandOperation("revoked")).state,"not_found");
    await session.updateDraft("等待回执时的新稿",undefined,{attachments:[]});
    assert.equal((await readFile(log,"utf8")).split("\n").filter(line=>line.includes('"method":"session/prompt"')).length,1);
   }
   if(client==="claude-code"){
    const restored=await session.start();
    await session.updateDraft("原文字",undefined,{attachments:[attachment]});
    await session.send("原文字","原文字",{attempt_id:"missing-receipt"});
    await until(()=>!!session.snapshot().external?.approvals.length);
    const sent=(await readFile(log,"utf8")).trim().split("\n").map(line=>JSON.parse(line)).findLast(row=>row.type==="user");
    assert.equal(sent.session_id,restored.thread_id);
    const file=recordPath(profile,undefined,options.id);
    const pending=JSON.parse(await readFile(file,"utf8")).delivery_records.find((row:any)=>row.id==="missing-receipt");
    assert.equal(pending.native_input.input_id,sent.uuid);
    await session.updateDraft("新的文字",undefined,{attachments:[attachment]});
    await session.stop();
    const directory=await realpath(externalSessionDirectory(profile,{workspace:root,accessDirectory:profile,title:"",localSettings:true},restored.external_state!.id,client));
    const transcript=path.join(root,"claude","projects",directory.replace(/[^a-zA-Z0-9]/g,"-"),sent.session_id+".jsonl");
    const initial=(await readFile(transcript,"utf8")).trimEnd();
    const originalInput={type:"user",uuid:sent.uuid,parentUuid:sent.session_id,sessionId:sent.session_id,cwd:directory,message:sent.message};
    const wrongInput=structuredClone(originalInput);
    wrongInput.message.content.find((part:any)=>part.type==="image").source.data=Buffer.from("different bytes").toString("base64");
    await writeFile(transcript,initial+"\n"+JSON.stringify(wrongInput)+"\n");
    session=new ExternalAgentSession(options);
    await session.load();
    assert.equal((await session.commandOperation("missing-receipt")).state,"unknown");
    assert.equal((await session.start()).messages.find(row=>row.id==="missing-receipt")?.delivery,"unknown");
    await assert.rejects(session.send("新的文字","新的文字",{attempt_id:"another-key"}),/原发送结果待核对/);
    await writeFile(transcript,initial+"\n"+JSON.stringify(originalInput)+"\n");
    const confirmed=await session.recover();
    assert.equal(confirmed.messages.filter(row=>row.id==="missing-receipt").length,1);
    assert.equal(confirmed.messages.find(row=>row.id==="missing-receipt")?.delivery,"accepted");
    assert.equal(confirmed.gui_draft,"新的文字");
    assert.deepEqual(confirmed.gui_attachments,[attachment]);
    await session.send("原文字","原文字",{attempt_id:"missing-receipt",attachments:[attachment]});
    assert.equal((await readFile(log,"utf8")).split("\n").filter(line=>line.includes('"type":"user"')).length,2);
   }
  }finally{
   await session.stop();
   for(const [key,value] of Object.entries(previous))if(value===undefined)delete process.env[key];else process.env[key]=value;
  }
 });
});
