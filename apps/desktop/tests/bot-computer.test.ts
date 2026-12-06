import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,writeFile,readFile,symlink} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {readBotComputer} from "../src/main/bot-computer.ts";
import {agentSessionSandbox} from "../src/main/agent/context.ts";
import {ExecutionSettings} from "../src/main/execution-settings.ts";

const id="bot_00000000-0000-4000-8000-000000000001",session="terminal-00000000-0000-4000-8000-000000000001";
const ref={bot_id:id,revision:1,sha256:"a".repeat(64)},context={bot_ref:ref,name:"原助手",purpose:"原角色"};
const work={workspace_id:"workspace_00000000-0000-4000-8000-000000000001",kind:"novel" as const,object_id:"novel_00000000-0000-4000-8000-000000000001"};
async function setup(client="codex"){
 const directory=await mkdtemp(path.join(os.tmpdir(),"hetu-bot-computer-")),profile=path.join(directory,"sessions/generic/profile"),file=path.join(profile,"agent-sessions",session+".json");
 const original={bot_ref:ref,work_ref:work,chat:{session_id:session,client:"generic",bot_context:context,execution:{provider_id:client,surface:client==="codex"?"gui":"tui"}},read_only:true};
 const base=agentSessionSandbox(profile,work),record={session_id:session,client,surface:original.chat.execution.surface,work_ref:work,bot_context:context,cwd:client==="codex"?base:path.join(base,session),private_token:"not-for-renderer",messages:[{text:"私密聊天正文"}]};
 await mkdir(path.dirname(file),{recursive:true});await writeFile(file,JSON.stringify(record));return {directory,profile,file,original,record};
}

test("电脑资料只读原会话目录，保留默认配置变化前的角色且不回传正文或凭据",async()=>{
 for(const client of ["codex","claude-code"]){
  const s=await setup(client),before=await readFile(s.file),value=await readBotComputer(s.directory,{...s.original,bot_ref:{...ref,revision:2}});
  assert.equal(value.chat.cwd,s.record.cwd);assert.equal(value.host.name,os.hostname());assert.equal(value.host.account,os.userInfo().username);
  assert.equal(value.home_path,path.join(s.directory,"bots/homes",id));assert.equal(value.chat.status,"ready");
  assert(!JSON.stringify(value).includes("私密聊天正文"));assert(!JSON.stringify(value).includes("not-for-renderer"));assert.deepEqual(await readFile(s.file),before);
 }
});

test("无主聊天和缺失记录分别反馈，不推导执行目录或创建资料",async()=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),"hetu-bot-computer-empty-"));
 const empty=await readBotComputer(directory,{bot_ref:ref,work_ref:null,chat:null});assert.equal(empty.chat.status,"no-chat");assert.equal(empty.chat.cwd,undefined);
 const original={bot_ref:ref,work_ref:null,chat:{session_id:session,client:"generic",bot_context:context,execution:{provider_id:"codex",surface:"gui"}}};
 const missing=await readBotComputer(directory,original);assert.equal(missing.chat.status,"missing-record");assert.equal(missing.chat.cwd,undefined);
 await assert.rejects(readFile(path.join(directory,"bots/homes",id,"head.json")),{code:"ENOENT"});
});

test("错Bot、错作品、非法目录和记录链接拒绝，不显示替代路径",async()=>{
 for(const patch of [{bot_context:{...context,purpose:"改写原角色"}},{work_ref:{...work,object_id:"novel_other"}},{cwd:"/unrelated"},{client:"shell"}]){
  const s=await setup();await writeFile(s.file,JSON.stringify({...s.record,...patch}));await assert.rejects(readBotComputer(s.directory,s.original),/身份或工作目录/);
 }
 const s=await setup(),other=s.file+".original";await writeFile(other,JSON.stringify(s.record));
 const linked={...s.original,chat:{...s.original.chat,session_id:"terminal-00000000-0000-4000-8000-000000000002"}};
 await symlink(other,path.join(path.dirname(s.file),linked.chat.session_id+".json"));await assert.rejects(readBotComputer(s.directory,linked));
 await assert.rejects(readBotComputer(s.directory,{...s.original,chat:{...s.original.chat,client:"codex"}}),/身份无法核对/);
});

test("设置拒绝任意路径，读取期间原主聊天变化时不返回迟到位置",async()=>{
 const s=await setup();let reads=0;
 const settings=new ExecutionSettings({profile:s.profile,runtimeDirectory:s.directory,desktopDist:s.directory,cliBinary:process.execPath,works:()=>[],open:async()=>{},confirm:async()=>false,inspectConnection:async()=>({}),request:async(method,input:any)=>{
  if(method==="collaboration/directory")return {directory:s.directory};
  assert.equal(method,"local_settings/host");assert.equal(input.input.method,"computer");reads++;return reads===1?s.original:{...s.original,chat:null};
 }});
 await assert.rejects(settings.request("bots",{method:"computer",bot_id:id,path:"/unselected"}),/不接受路径/);assert.equal(reads,0);
 await assert.rejects(settings.request("bots",{method:"computer",bot_id:id}),/已变化/);assert.equal(reads,2);
 await settings.close();
});
