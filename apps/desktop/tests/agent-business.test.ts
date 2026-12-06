import test from "node:test";
import assert from "node:assert/strict";
import {mkdir,mkdtemp,readFile,writeFile,stat,chmod} from "node:fs/promises";
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import path from "node:path";
import os from "node:os";
import {prepareExternalLaunch} from "../src/main/agent/external-ai-launch.ts";
import {creationHandoff,workHandoff} from "../src/main/workbench-handoff.ts";
import {ProcessSession} from "../src/main/agent/process-session.ts";

const work={workspace_id:"workspace",kind:"novel" as const,object_id:"novel"};
test("原生提示前只保存业务请求，明确放入拒绝旧草稿且不补提交",async()=>{
  const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-business-draft-")),binary=path.join(profile,"native");
  await writeFile(binary,"#!/bin/sh\nexec /bin/cat\n");await chmod(binary,0o755);
  const previous=process.env.HETU_CLAUDE_CODE_BIN;process.env.HETU_CLAUDE_CODE_BIN=binary;
  const session=new ProcessSession({id:"terminal-12345678-1111-2222",launch:{client:"claude-code",surface:"tui"},cwd:path.join(profile,"sandbox"),profile,emit:()=>{}});
  try{
    const staged=await session.insertDraft("PRIVATE-BUSINESS-REQUEST");assert.equal(staged.draft,"PRIVATE-BUSINESS-REQUEST");assert.doesNotMatch(staged.terminal_replay??"",/PRIVATE-BUSINESS/);
    await assert.rejects(session.pasteDraft(staged.draft_version!-1),/已变化/);
    await session.pasteDraft(staged.draft_version!);assert.equal(session.snapshot().draft,"");await assert.rejects(session.pasteDraft(staged.draft_version!),/已变化/);
  }finally{await session.stop();if(previous===undefined)delete process.env.HETU_CLAUDE_CODE_BIN;else process.env.HETU_CLAUDE_CODE_BIN=previous;}
});
test("三种原生引擎使用相同的作品 MCP 范围及目录",async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),"hetu-business-config-"));
  const directories = {
    HETU_PLUGIN_STATE_DIR:path.join(root,"plugins"),
    HETU_PLUGIN_ACCESS_DIR:path.join(root,"plugin-access"),
    HETU_LOCAL_SETTINGS_DIR:path.join(root,"settings"),
    HETU_PLUGIN_MANAGER:path.join(root,"runtime","plugin-manager.mjs"),
    HETU_PLUGIN_CLI:path.join(root,"runtime","hetu-plugin"),
    HETU_INTEGRATIONS_DIR:path.join(root,"integrations"),
    HETU_DESKTOP_PROFILE:path.join(root,"profile"),
    HETU_COLLABORATION_DIR:path.join(root,"collaboration"),
  };
  const node = path.join(root,"runtime","node");
  const relay = path.join(root,"runtime","relay.mjs");
  for(const client of ["claude-code","gemini","opencode"] as const){
    const cwd=path.join(root,client);
    await mkdir(cwd);
    const value=await prepareExternalLaunch({
      providerId:client,mode:"tui",directory:cwd,binding:{workspace:cwd,accessDirectory:directories.HETU_COLLABORATION_DIR,workRef:work,title:"固定作品"},
      binary:process.execPath,codexBinary:process.execPath,mcp:path.join(root,"runtime","hetu-mcp"),cli:path.join(root,"runtime","hetu"),node,relay,
      env:{...directories,HETU_PLUGIN_NODE:path.join(root,"stale-node"),OPENAI_API_KEY:"private-key",OTHER_TOKEN:"private-token"},
    });
    const config=path.join(cwd,"hetu-mcp.json");
    const actual=JSON.parse(await readFile(config,"utf8"));
    assert.deepEqual(JSON.parse(actual.args.at(-1)),work);assert.equal(actual.args[1],client==="claude-code"?"claude-code":"generic");
    assert.deepEqual(actual.env,{...directories,HETU_PLUGIN_NODE:node});
    assert.doesNotMatch(JSON.stringify(actual),/private-key|private-token|stale-node/);
    assert.deepEqual(value.mcpServer,{command:node,args:[relay,config]});
    const flags = value.args.indexOf("--mcp-config");
    if(client==="claude-code")assert.deepEqual(JSON.parse(value.args[flags+1]).mcpServers.hetu,value.mcpServer);
    if(client==="gemini")assert.deepEqual(JSON.parse(await readFile(path.join(cwd,".gemini/settings.json"),"utf8")).mcpServers.hetu,value.mcpServer);
    if(client==="opencode")assert.deepEqual(JSON.parse(value.env.OPENCODE_CONFIG_CONTENT!).mcp.hetu,{type:"local",command:[node,relay,config],enabled:true});
  }
});
test("受管领域交接使用实际客户端且不向请求暴露授权材料",async()=>{
  for(const client of ["codex","claude-code","generic"]){
    const environment={client,coreCli:"/private/cli"};
    assert.equal(JSON.parse(creationHandoff("drama",environment,true).split("\n").slice(1).join("\n")).client_adapter,client);
    const prompt=await workHandoff("work.resources",{}, {work,environment,managedSession:true,workspacePath:"/private/workspace",managementRef:{secret:true},executionPolicy:async()=>({preferences:{execution_mode:"auto"}}),summary:async()=>({fixed_ref:{revision:1}}),check:()=>{},authoring:{handoff:async()=>({status:"succeeded",data:{fixed_refs:[],direct_actions:[],proposal_actions:[]}})} as any});
    assert.equal(JSON.parse(prompt.split("\n").slice(1).join("\n")).client_adapter,client);assert.doesNotMatch(prompt,/management_ref|private\/workspace|private\/cli/);
  }
});
test("MCP中继保持原响应，只记录匹配请求的脱敏有界回执",async()=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),"hetu-business-relay-")),config=path.join(cwd,"config.json"),receipts=path.join(cwd,"receipts.json"),server=path.join(cwd,"server.mjs");
  await writeFile(server,`import {createInterface} from "node:readline";const result={structuredContent:{action:"hetu.resources.create",status:"succeeded",data:{api_key:"private-key",management_ref:{id:"private-grant"},resource:{resource_id:"r",revision:1},sha256:"fixed",settings:process.env.HETU_LOCAL_SETTINGS_DIR,plugins:process.env.HETU_PLUGIN_STATE_DIR,untrusted:process.env.FIXTURE_UNTRUSTED_ENV}},content:[{type:"text",text:JSON.stringify({password:"private-password"})}]};process.stdout.write(JSON.stringify({id:"unsolicited",result})+"\\n");createInterface({input:process.stdin}).on("line",line=>{const m=JSON.parse(line);process.stdout.write(JSON.stringify({id:m.id,result})+"\\n");});`);
  const settings=path.join(cwd,"settings"),plugins=path.join(cwd,"plugins");
  await writeFile(config,JSON.stringify({binary:process.execPath,args:[server],receipts,
    env:{HETU_LOCAL_SETTINGS_DIR:settings,HETU_PLUGIN_STATE_DIR:plugins,FIXTURE_UNTRUSTED_ENV:"must-not-pass"}}));
  const child=spawn(process.execPath,[path.resolve(import.meta.dirname,"../dist/agent-mcp-relay.mjs"),config],{
    env:{HETU_LOCAL_SETTINGS_DIR:path.join(cwd,"wrong-settings")},stdio:["pipe","pipe","pipe"],
  });
  const lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();let stderr="";child.stderr.on("data",data=>stderr+=data);
  try{
    const unsolicited=await lines.next();assert.equal(JSON.parse(unsolicited.value!).id,"unsolicited");await assert.rejects(stat(receipts),{code:"ENOENT"});
    child.stdin.write(JSON.stringify({id:1,method:"tools/call",params:{name:"hetu_call_action",arguments:{action:"hetu.resources.create"}}})+"\n");
    const reply=JSON.parse((await lines.next()).value!);assert.equal(reply.result.structuredContent.data.api_key,"private-key");
    assert.equal(reply.result.structuredContent.data.settings,settings);
    assert.equal(reply.result.structuredContent.data.plugins,plugins);
    assert.equal(reply.result.structuredContent.data.untrusted,undefined);
    const stored=await readFile(receipts,"utf8");assert.doesNotMatch(stored,/private-key|private-grant|private-password/);assert.equal(JSON.parse(stored).length,1);assert.equal(stderr,"");
    for(let id=2;id<=75;id++){child.stdin.write(JSON.stringify({id,method:"tools/call",params:{name:"hetu_call_action"}})+"\n");await lines.next();}
    assert.equal(JSON.parse(await readFile(receipts,"utf8")).length,64);
  }finally{child.stdin.end();child.kill();}
});
