import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,readFile,writeFile} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {ProcessSession} from "../src/main/agent/process-session.ts";
import {AgentSessions} from "../src/main/agent/session-manager.ts";
import {EngineCatalog,discoverEngines,resolveEngine} from "../src/main/agent/engines.ts";
import {CodexRpc,readCodexModels} from "../src/main/agent/codex-rpc.ts";

for (const mode of ["延迟", "拒绝", "退出", "持续超时", "关闭"]) test(`Codex 超限断开后仅恢复原服务观察连接：${mode}`, {skip:process.platform==="win32",timeout:20000}, async t=>{
  const script=`
    const http=require('node:http'),{WebSocketServer}=require('ws');
    const server=http.createServer(),web=new WebSocketServer({noServer:true});
    const seen=[];let count=0;
    server.on('upgrade',(req,socket,head)=>{
      socket.on('error',()=>{});
      const index=++count;
      if(index===2&&'${mode}'==='退出')return process.exit(0);
      if(index===2&&'${mode}'==='拒绝')return socket.end('HTTP/1.1 403 Forbidden\\r\\n\\r\\n');
      if(index===2||('${mode}'==='持续超时'&&index>2&&index<=4))return;
      web.handleUpgrade(req,socket,head,peer=>{
        peer.on('error',()=>{});
        peer.on('message',raw=>{
          const {method,id}=JSON.parse(raw);seen.push(method);
          peer.send(JSON.stringify({id,result:index===1?'x'.repeat(9*1024*1024):{seen,index}}));
        });
      });
    });
    server.listen(process.argv.at(-1).slice(7));`;
  const rpc=new CodexRpc({binary:process.execPath,args:["-e",script,"--"],cwd:process.cwd(),env:process.env,
    transport:"socket",timeout:5000,message:()=>{},disconnected:()=>{}});
  t.after(()=>rpc.close());
  await rpc.open();const pid=rpc.pid;
  await assert.rejects(rpc.request("original",{}),{delivery:"unknown"});
  assert.equal(rpc.connected,false);
  const recovery=rpc.reconnect();assert.equal(rpc.reconnect(),recovery);
  if(mode==="关闭"){await Promise.all([assert.rejects(recovery),rpc.close()]);assert.equal(rpc.running,false);return;}
  if(mode==="退出"){await assert.rejects(recovery);assert.equal(await rpc.waitForExit(1000),true);return;}
  if(mode==="延迟")await recovery;
  else {
    await assert.rejects(recovery,mode==="拒绝"?/403/:/握手超时/);
    await rpc.reconnect();
  }
  assert.equal(rpc.pid,pid);
  assert.deepEqual(await rpc.request("read",{}),{seen:["original","read"],index:mode==="持续超时"?5:3});
});

test("Codex 隔离超限回执和迟到副本，未发编号仍断开",async t=>{
  const script=`
    const lines=require('node:readline').createInterface({input:process.stdin});
    const big='x'.repeat(9*1024*1024);
    lines.on('line',line=>{
      const {id}=JSON.parse(line);
      if(id===1)return;
      if(id===2){
        console.log(JSON.stringify({jsonrpc:'2.0',id:1,result:big}));
        console.log(JSON.stringify({id:1,error:{message:big}}));
        console.log(JSON.stringify({id,result:'原回执'}));
      }else console.log(JSON.stringify({id:id+1,result:big}));
    });`;
  const rpc=new CodexRpc({binary:process.execPath,args:["-e",script],cwd:process.cwd(),env:process.env,
    transport:"stdio",message:()=>{},disconnected:()=>{}});
  t.after(()=>rpc.close());
  await rpc.open();
  await Promise.all([
    assert.rejects(rpc.request("first",{}),{delivery:"unknown",message:/回执超过/}),
    rpc.request("second",{}).then(value=>assert.equal(value,"原回执")),
  ]);
  assert.equal(rpc.connected,true);
  await assert.rejects(rpc.request("third",{}),{delivery:"unknown",message:/消息超过/});
  assert.equal(rpc.connected,false);
});

test("Codex 模型分页保留后页，拒绝循环、无限空页及超限目录",async()=>{
  const list=await readCodexModels({request:async(_,params:any)=>params.cursor?{data:[{model:"second"}]}:{data:[],nextCursor:"next"}});
  assert.deepEqual(list.data,[{model:"second"}]);
  await assert.rejects(readCodexModels({request:async()=>({data:[],nextCursor:"repeat"})}),/游标/);
  let calls=0;
  await assert.rejects(readCodexModels({request:async()=>({data:[],nextCursor:String(++calls)})}),/预算/);
  assert.equal(calls,64);
  await assert.rejects(readCodexModels({request:async()=>({data:Array(501).fill({})})}),/预算/);
});

test("Codex 目录合并探测，空值和失败重读，到期或更换命令后刷新",async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),"hetu-models-"));
  const catalog=new EngineCatalog({directory}),previous=process.env.HETU_CODEX_BIN;
  const home=process.env.CODEX_HOME;
  t.after(()=>{if(home===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=home;});
  process.env.CODEX_HOME=directory;
  t.after(()=>{if(previous===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=previous;});
  process.env.HETU_CODEX_BIN=process.execPath;
  let now=Date.now(),calls=0;
  t.mock.method(Date,"now",()=>now);
  for(const method of ["open","close","write"] as const)t.mock.method(CodexRpc.prototype,method,()=>{});
  t.mock.method(CodexRpc.prototype,"request",async(method:string)=>{
    if(method==="initialize")return {};
    if(method==="account/read")return {account:null,requiresOpenaiAuth:true};
    if(method==="config/read")return {config:{}};
    assert.equal(method,"model/list");
    if(++calls===1)return {data:[]};
    if(calls===2)throw Error("读取失败");
    await new Promise(resolve=>setTimeout(resolve,10));
    return {data:[{model:String(calls),displayName:"test"}]};
  });
  const read=async()=> (await catalog.models("codex"))[0]?.id;
  assert.equal(await read(),undefined);
  await assert.rejects(read(),/读取失败/);
  assert.deepEqual(await Promise.all([read(),read()]),["3","3"]);
  now+=21600000-1;assert.equal(await read(),"3");
  now++;assert.equal(await read(),"4");
  const config=path.join(directory,"config.toml");
  await writeFile(config,'model = "a"');
  assert.deepEqual(await Promise.all([read(),read()]),["5","5"]);
  await writeFile(config,'model = "other"');
  assert.equal(await read(),"6");assert.equal(await read(),"6");
  if(process.platform!=="win32"){process.env.HETU_CODEX_BIN="/bin/sh";assert.equal(await read(),"7");}
});

test("Codex 跨实例目录核对账号、原期限和登录文件，损坏后重读",async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),"hetu-catalog-"));
  const file=path.join(directory,"codex-models.json");
  for(const [key,value] of Object.entries({CODEX_HOME:directory,HETU_CODEX_BIN:process.execPath})){
    const old=process.env[key];process.env[key]=value;
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
  let now=Date.now(),calls=0,user="private-account-a",provider="first";
  t.mock.method(Date,"now",()=>now);
  for(const method of ["open","close","write"] as const)t.mock.method(CodexRpc.prototype,method,()=>{});
  t.mock.method(CodexRpc.prototype,"request",async(method:string)=>{
    if(method==="initialize")return {};
    if(method==="account/read")return {account:{type:"chatgpt",email:user},requiresOpenaiAuth:true};
    if(method==="config/read")return {config:{model_provider:provider}};
    assert.equal(method,"model/list");return {data:[{model:String(++calls),displayName:"model"}]};
  });
  const read=async(catalog=new EngineCatalog({directory}))=>(await catalog.models("codex"))[0].id;
  assert.equal(await read(),"1");
  const stored=await readFile(file,"utf8");assert(!stored.includes(user)&&!stored.includes(directory));
  const reopened=new EngineCatalog({directory});
  now+=21600000-1;assert.equal(await read(reopened),"1");
  now++;assert.equal(await read(reopened),"2");
  user="private-account-b";assert.equal(await read(),"3");
  provider="second";assert.equal(await read(),"4");
  await writeFile(file,"{");assert.equal(await read(),"5");
  const next=new EngineCatalog({directory});assert.equal(await read(next),"5");
  await writeFile(path.join(directory,"auth.json"),"{}");assert.equal(await read(next),"6");
});

test("Qoder China 模型发现只读目录并隔离异常输出",{skip:process.platform==="win32"},async t=>{
  const directory=await mkdtemp(path.join(os.tmpdir(),"hetu-qoder-models-"));
  const binary=path.join(directory,"qoderclicn"),catalog=new EngineCatalog({directory});
  const previous=process.env.HETU_QODER_CN_BIN;
  t.after(()=>{if(previous===undefined)delete process.env.HETU_QODER_CN_BIN;else process.env.HETU_QODER_CN_BIN=previous;});
  process.env.HETU_QODER_CN_BIN=binary;
  const fixture=(body:string)=>writeFile(binary,`#!/bin/sh\n[ "$#" = 1 ] && [ "$1" = --list-models ] || exit 1\n${body}\n`,{mode:0o700});
  await fixture("printf 'MODEL\\n-----\\n\\033[32m自动 (auto)\\033[0m\\nauto\\nmodel-2\\n--flag\\nLoading…\\n'");
  assert.deepEqual(await catalog.models("qoder-cn"),[{id:"auto",name:"自动",efforts:[]},{id:"model-2",name:"model-2",efforts:[]}]);
  await assert.rejects(catalog.validate({client:"qoder-cn",surface:"tui",model:"auto"}),/不可用/);
  await fixture("echo private-error >&2; exit 1");
  await assert.rejects(catalog.models("qoder-cn"),{message:"无法读取 Qoder CLI China 模型目录。"});
  await fixture("head -c 131073 /dev/zero");
  await assert.rejects(catalog.models("qoder-cn"),/无法读取/);
});

test("引擎发现不启动会话，拒绝未知引擎、表面和伪造模型",async()=>{
  const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-engine-catalog-")),catalog=new EngineCatalog({directory:profile});
  assert.ok((await discoverEngines()).some(item=>item.id==="shell"&&item.available));
  await assert.rejects(catalog.validate({client:"made-up",surface:"tui"}),/无效/);
  await assert.rejects(catalog.validate({client:"shell",surface:"gui"}),/原生终端/);
  await assert.rejects(catalog.validate({client:"shell",surface:"tui",model:"invented"}),/不可用/);
  assert.deepEqual(await catalog.validate({client:"shell",surface:"tui",title:"  本机  "}),{client:"shell",surface:"tui",title:"本机"});
});
test("没有继承 SHELL 时使用账号登记的登录 Shell",{skip:process.platform==="win32"},async t=>{
  const shell = "/bin/sh";
  const account = os.userInfo();
  t.mock.method(os, "userInfo", () => ({ ...account, shell }));
  const original = process.env.SHELL;
  delete process.env.SHELL;
  try {
    assert.equal((await resolveEngine("shell")).binary, shell);
    assert.equal((await discoverEngines()).find(engine => engine.id === "shell")?.available, true);
  } finally {
    if (original !== undefined) process.env.SHELL = original;
  }
});
test("原生PTY并发启动一次、拒绝旧代次，关闭重开不伪造模型线程",async()=>{
  const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-engine-process-"));let replay="";
  const session=new ProcessSession({id:"terminal-12345678-1234-1234",launch:{client:"shell",surface:"tui"},profile,cwd:path.join(profile,"sandbox"),emit:event=>{if(event.type==="terminal")replay+=event.data;}});
  let reopened:ProcessSession|undefined;
  try{
    const [first,second]=await Promise.all([session.start(),session.start()]);assert.equal(first.generation,second.generation);assert.equal(first.terminal_connected,true);
    session.terminalInput("printf 'ENGINE-PTY-READY\\n'\r",first.generation!);
    const deadline=Date.now()+5000;while(!replay.includes("ENGINE-PTY-READY")&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,20));assert.match(replay,/ENGINE-PTY-READY/);
    session.terminalResize(90,24,first.generation!);await assert.rejects(session.insertDraft("never execute this"),/Agent终端/);
    await session.stop();assert.throws(()=>session.terminalInput("old",first.generation!),/旧输入/);
    const next=await session.start();assert.ok(next.generation!>first.generation!);assert.equal(next.thread_id,undefined);assert.deepEqual(next.messages,[]);
    await session.stop();reopened=new ProcessSession({id:"terminal-12345678-1234-1234",launch:{client:"shell",surface:"tui"},profile,cwd:path.join(profile,"sandbox"),emit:()=>{}});const restarted=await reopened.start();assert(restarted.generation!>next.generation!);assert.throws(()=>reopened!.terminalInput("重启前输入",next.generation!),/旧输入/);assert.throws(()=>reopened!.terminalResize(90,24,next.generation!),/执行权/);
    await session.stop();assert.equal(reopened.snapshot().generation,restarted.generation);
  }finally{await reopened?.stop();await session.stop();}
});
test("会话选择按真实引擎重开，保留旧Codex记录及跨进程执行权",async()=>{
  const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-engine-selection-")),sessions=new AgentSessions({profile,emit:()=>{}});
  try{
    const codex=await sessions.get();const original=codex.snapshot().session_id;
    const shell=await sessions.create(undefined,"tui",{client:"shell",surface:"tui",title:"独立终端"});await shell.start();
    assert.equal((await sessions.get()).snapshot().client,"shell");
    await sessions.get(undefined,"tui",original,true);assert.equal((await sessions.get()).snapshot().client,"codex");
    await sessions.get(undefined,"tui",shell.snapshot().session_id,true);
    const other=new AgentSessions({profile,emit:()=>{}}),loaded=await other.get();assert.equal(loaded.snapshot().client,"shell");
    await assert.rejects(loaded.start(),/占用/);
    await sessions.stopAll();await loaded.start();await other.stopAll();
  }finally{await sessions.stopAll();}
});
