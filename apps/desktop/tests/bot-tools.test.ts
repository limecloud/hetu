import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,mkdir,readFile,symlink} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {createRequire} from "node:module";
import {readBotToolConfiguration,codexBotToolConfig} from "../src/main/agent/bot-tools.ts";
import {botToolInputError,freeBotToolName,parseBotToolSource,botToolNameFrom} from "../src/shared/bot-tools.ts";
import {CodexSession} from "../src/main/agent/codex-session.ts";
import {atomicJson,recordPath} from "../src/main/agent/session-storage.ts";
const botId="bot_11111111-1111-4111-8111-111111111111",credential="credential_11111111-1111-4111-8111-111111111111";
const context={bot_ref:{bot_id:botId,revision:1,sha256:"1".repeat(64)},name:"专属工具测试",purpose:"验证原线程与工具目录。"};
async function fixture(){
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-bot-tools-")),directory=path.join(folder,"collaboration"),root=path.join(directory,"bots");
 for(const name of ["profiles","tool-profiles","credentials"])await mkdir(path.join(root,name),{recursive:true,mode:0o700});
 await atomicJson(path.join(root,"profiles",botId+".json"),{bot_id:botId,revision:1,status:"active",work_ref:null});
 await atomicJson(path.join(root,"credentials",credential+".json"),{headers:{Authorization:"private-test-only"},env:{}});
 const profile={bot_id:botId,revision:2,servers:[{name:"reader",url:"http://127.0.0.1:5000/mcp",credential_ref:credential}]};
 await atomicJson(path.join(root,"tool-profiles",botId+".json"),profile);
 return {folder,directory,root,profile};
}

test("URL、JSON和带引号命令只解析不执行，保留空参数与原私密输入",()=>{
 assert.deepEqual(parseBotToolSource('node "path with spaces/tool.mjs" --token "value with spaces" \'\''),{name:"path",server:{command:"node",args:["path with spaces/tool.mjs","--token","value with spaces",""]}});
 assert.deepEqual(parseBotToolSource('{"mcpServers":{"reader":{"command":"node","args":["tool.mjs"],"env":{"TOKEN":"private"}}}}'),{name:"reader",server:{command:"node",args:["tool.mjs"],env:[{name:"TOKEN",value:"private"}]}});
 assert.equal(parseBotToolSource("https://reader.test/mcp").name,"reader-test");
 for(const source of ['node "unclosed','{"mcpServers":{"one":{},"two":{}}}','{"url":"https://reader.test","headers":{"A":123}}'])assert.throws(()=>parseBotToolSource(source));
});

test("命令粘贴保留执行平台路径、空参数与前置私密环境，不展开系统变量",()=>{
 const windows=String.raw`MODE="read only" "C:\Program Files\nodejs\node.exe" "C:\Projects\one two\tool.mjs" "" C:\tools`+"\\";
 const win=parseBotToolSource(windows,"win32").server;assert.deepEqual(win,{command:String.raw`C:\Program Files\nodejs\node.exe`,args:[String.raw`C:\Projects\one two\tool.mjs`,"",String.raw`C:\tools`+"\\"],env:[{name:"MODE",value:"read only"}]});
 const posix=parseBotToolSource(String.raw`MODE=first EMPTY='' MODE="read only" node path\ with\ spaces/tool.mjs '' '$FIXED' a\;b`,"posix").server;
 assert.deepEqual(posix,{command:"node",args:["path with spaces/tool.mjs","","$FIXED","a;b"],env:[{name:"EMPTY",value:""},{name:"MODE",value:"read only"}]});
 assert.deepEqual(parseBotToolSource('node "a|b" "two words"',"posix").server,{command:"node",args:["a|b","two words"]});
 for(const source of ['ONLY=value','node one | node two','node one && node two','node one; node two','node > output','node # comment','node "$(printf proof)"','node ${VALUE}','node `printf proof`','node one\nnode two',String.raw`node "bad\q"`])assert.throws(()=>parseBotToolSource(source,"posix"),source);
});

test("工具来源名称沿URL与包名生成，非法URL不退回可执行命令",()=>{
 assert.equal(botToolNameFrom("https://mcp.notion.com/mcp"),"notion");assert.equal(botToolNameFrom("npx -y @sentry/mcp-server@1.2.3"),"sentry");assert.equal(botToolNameFrom("uvx mcp-server-fetch"),"fetch");assert.equal(botToolNameFrom("https://api.mcp.com"),"tool");
 assert.equal(parseBotToolSource("npx -y @sentry/mcp-server@1.2.3").name,"sentry");
 for(const source of ["file:///tmp/server","https://user:password@server.test/mcp","https://server.test/#secret","https://"])assert.throws(()=>parseBotToolSource(source));
});

test("工具表单校验精确参数、私密目标与名称建议，不改写原字符串",()=>{
 const args=["", "two words",String.raw`C:\fixtures\one two`,"a\"b"],server={command:"node",args,env:[{name:"TOKEN",keep:true as const}]},saved={name:"reader",command:"node",args,env:[{name:"TOKEN",configured:true as const}]};
 assert.equal(botToolInputError("new_reader",server,saved),undefined);assert.deepEqual(server.args,args);
 assert.match(botToolInputError("reader",{...server,args:[...args,"changed"]},saved)!,/重新填写/);
 assert.match(botToolInputError("reader",{url:"http://localhost/new",headers:[{name:"Authorization",keep:true}]},{name:"reader",url:"http://localhost/original"})!,/重新填写/);
 for(const url of ["file:///tmp/tool","https://user:password@tool.test","https://tool.test/#","http://tool.test/\n"]){assert(botToolInputError("reader",{url}));}
 for(const name of ["hetu","HETU","../reader",""])assert(botToolInputError(name,{command:"node",args:[]}));
 assert(botToolInputError("reader",{command:"node",args:["bad\u0000"]}));assert(botToolInputError("reader",{url:"https://tool.test",headers:[{name:"Token",value:"one"},{name:"token",value:"two"}]}));
 const base="a".repeat(64),second=base.slice(0,62)+"-2";assert.equal(freeBotToolName(base,new Set([base,second])),base.slice(0,62)+"-3");assert.equal(freeBotToolName("hetu",new Set()),"tool");assert.equal(freeBotToolName("reader",new Set()),"reader");
});

test("原生工具读取固定Bot与作品，拒绝跨Bot、目录链接及不完整凭据",async()=>{
 const f=await fixture(),value=await readBotToolConfiguration(f.directory,context,undefined);assert.equal(value?.reference.revision,2);
 const prepared=codexBotToolConfig(value!,{});assert.equal(prepared.config["mcp_servers.reader.url"],"http://127.0.0.1:5000/mcp");assert.deepEqual(prepared.config["mcp_servers.reader.http_headers"],{Authorization:"private-test-only"});
 assert.deepEqual(codexBotToolConfig(value!,{reader:{command:"inherited"}}),{config:{},conflicts:["reader"]});
 await assert.rejects(readBotToolConfiguration(f.directory,context,{workspace_id:"different",kind:"novel",object_id:"other"}),/作品范围/);
 await assert.rejects(readBotToolConfiguration(f.directory,{...context,bot_ref:{...context.bot_ref,bot_id:"bot_22222222-2222-4222-8222-222222222222"}},undefined),{code:"ENOENT"});
 const bad={...f.profile,servers:[{...f.profile.servers[0],credential_ref:"../../outside"}]};await atomicJson(path.join(f.root,"tool-profiles",botId+".json"),bad);await assert.rejects(readBotToolConfiguration(f.directory,context,undefined),/身份无法核对/);
 if(process.platform!=="win32"){
  const otherCredential="credential_22222222-2222-4222-8222-222222222222";await writeFile(path.join(f.folder,"outside.json"),JSON.stringify({headers:{},env:{}}));await symlink(path.join(f.folder,"outside.json"),path.join(f.root,"credentials",otherCredential+".json"));await atomicJson(path.join(f.root,"tool-profiles",botId+".json"),{...f.profile,servers:[{...f.profile.servers[0],credential_ref:otherCredential}]});await assert.rejects(readBotToolConfiguration(f.directory,context,undefined));
 }
});

test("Codex按原线程加载工具并在空闲GUI下一轮应用更新，快照与恢复记录不含凭据",{skip:process.platform==="win32"},async()=>{
 const f=await fixture(),control=path.join(f.folder,"control.json"),wire=path.join(f.folder,"wire.jsonl"),binary=path.join(f.folder,"codex");
 await atomicJson(control,{});await writeFile(wire,"");
 const quote=(v:string)=>"'"+v.replaceAll("'","'\\''")+"'";
 await writeFile(binary,"#!/bin/sh\nexec "+[process.execPath,createRequire(import.meta.url).resolve("./fixtures/codex-service-engine.mjs"),f.folder].map(quote).join(" ")+" \"$@\"\n",{mode:0o700});
 const old=process.env.HETU_CODEX_BIN;process.env.HETU_CODEX_BIN=binary;
 const session=new CodexSession({client:"codex",profile:f.folder,cwd:path.join(f.folder,"sandbox"),machineDirectory:f.directory,transport:"stdio",launch:{client:"codex",surface:"gui",model:"gpt-6.1-sol",bot_context:context},emit:()=>{}});
 try{
  const started=await session.start();assert.equal(started.bot_tools?.tools_ref.revision,2);const thread=started.thread_id;
  await session.updateDraft("工具更新期间保留原稿");await atomicJson(path.join(f.root,"tool-profiles",botId+".json"),{...f.profile,revision:3,servers:[]});
  await session.send("仅发送这一次","仅发送这一次",{attempt_id:"single-turn"});assert.equal(session.snapshot().thread_id,thread);assert.equal(session.snapshot().bot_tools?.tools_ref.revision,3);
  const calls=(await readFile(wire,"utf8")).trim().split("\n").map(line=>JSON.parse(line));assert.equal(calls.filter(row=>row.method==="thread/start").length,1);assert(calls.some(row=>row.method==="thread/resume"&&row.threadId===thread));assert.equal(calls.filter(row=>row.method==="turn/start").length,1);
  const record=await readFile(recordPath(f.folder,undefined,started.session_id),"utf8");assert(!record.includes("private-test-only"));assert(!JSON.stringify(session.snapshot()).includes("private-test-only"));
 }finally{await session.stop();if(old===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=old;}
});
