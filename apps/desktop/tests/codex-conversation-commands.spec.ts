import {test} from "@playwright/test";
import {expect} from "./fixtures/prompt.ts";
import {readFile,writeFile} from "node:fs/promises";
import path from "node:path";
import {openCodexConversation as openConversation} from "./fixtures/codex-conversation.ts";
import {recordPath} from "../src/main/agent/session-storage.ts";
import {closeApplication} from "./navigation.ts";
import {spawnSync} from "node:child_process";
import {machineBinary} from "./acceptance-paths.ts";
import {createExecutionChat,launchExecutionWorkspace} from "./fixtures/execution-workspace.ts";

test("空创作库读取Bots后，Agent完成通知刷新保持空目录且没有事务目录错误",async({},info)=>{
 test.setTimeout(150000);const r=await launchExecutionWorkspace({seedWork:false,evidence:info.outputDir});
 try{
  await createExecutionChat(r.page,"kilo");
  const bots=await r.page.evaluate(()=>window.hetuDesktop.agentSession("runtime",{domain:"bots",scope:"library",input:{method:"list",limit:128}}));expect(bots.status,JSON.stringify(bots)).toBe("succeeded");expect(bots.data.bots).toEqual([]);
  const refreshed=await r.page.evaluate(async()=>{try{const result=await window.hetuDesktop.library("refresh");return {ok:true,works:result.works};}catch(error){return {ok:false,error:error.message};}});
  await writeFile(info.outputPath("empty-library-observed.json"),JSON.stringify(refreshed,null,2));expect(refreshed.ok,JSON.stringify(refreshed)).toBe(true);expect(refreshed.works).toEqual([]);
  await r.application.evaluate(({ipcMain,BrowserWindow})=>{const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:library");(globalThis as any).__emptyRefresh={completed:0,error:undefined};handlers.set("desktop:library",async(event,method,input)=>{try{const value=await original(event,method,input);if(method==="refresh")(globalThis as any).__emptyRefresh.completed++;return value;}catch(error){(globalThis as any).__emptyRefresh.error=error.message;throw error;}});BrowserWindow.getAllWindows()[0].webContents.send("desktop:agent-session",{type:"notification",method:"turn/completed",params:{}});});
  await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__emptyRefresh.completed)).toBe(1);expect(await r.application.evaluate(()=>(globalThis as any).__emptyRefresh.error)).toBeUndefined();
  await expect(r.page.getByText("受管记录目录不存在。",{exact:true})).toHaveCount(0);await r.page.screenshot({path:info.outputPath("empty-library-refresh.png")});await writeFile(info.outputPath("result.json"),JSON.stringify({empty_bots:true,empty_library:true,agent_completion_refresh:true,no_transaction_directory_error:true,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("Codex clear提交持久边界，保留旧上下文、原会话和模型，不发送命令文字",async({},info)=>{
 test.setTimeout(180000);const r=await openConversation(info.outputDir);
 try{
  await r.input.fill("保留先前讨论");await r.input.press("Enter");await expect.poll(async()=>(await r.wire()).filter(row=>row.method==="turn/start").length).toBe(1);
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({action:"complete"}));await expect.poll(async()=>(await r.get()).state).toBe("ready");
  const original=await r.get();await r.input.fill("/clear");await r.input.press("Enter");
  await expect.poll(async()=>{const current=await r.get();return current.conversation_cleared&&current.state==="ready"||(await r.wire()).filter(row=>row.method==="turn/start").length>1;}).toBe(true);
  const current=await r.get(),wire=await r.wire();
  await writeFile(info.outputPath("observed-clear.json"),JSON.stringify({before:{session:original.session_id,thread:original.thread_id,generation:original.generation},after:{session:current.session_id,thread:current.thread_id,generation:current.generation,state:current.state},text_turns:wire.filter(row=>row.method==="turn/start").length,command_messages:current.messages.filter((row:any)=>row.text==="/clear"),real_model_turns:0},null,2));
  await r.page.screenshot({path:info.outputPath("clear.png")});
  expect(wire.filter(row=>row.method==="turn/start")).toHaveLength(1);
  expect(current.session_id).toBe(original.session_id);expect(current.thread_id).toBeUndefined();expect(current.state).toBe("ready");
  expect(current.model).toBe(original.model);expect(current.reasoning_effort).toBe("xhigh");
  await expect(r.input).toHavePromptText("");await expect(r.page.locator(".agent-chat-message[data-role=user]")).toHaveCount(0);
  const saved=JSON.parse(await readFile(recordPath(r.profile,r.work,original.session_id),"utf8"));
  expect(saved.context_archives).toHaveLength(1);expect(saved.context_archives[0].thread_id).toBe(original.thread_id);
  expect(saved.context_archives[0].projection.messages.some((row:any)=>row.text==="保留先前讨论")).toBe(true);
  expect(saved.command_operations).toHaveLength(1);expect(saved.command_operations[0].state).toBe("accepted");
  await r.page.getByRole("button",{name:/^模型 /}).click();const picker=r.page.getByRole("dialog",{name:"选择引擎与模型",exact:true});await expect(picker.getByRole("option",{name:"gpt-6.1-sol",exact:true})).toBeVisible();await r.page.keyboard.press("Escape");
  expect((await r.get()).thread_id).toBeUndefined();expect((await r.wire()).filter(row=>row.method==="thread/start")).toHaveLength(1);
  await r.input.fill("/compact");await r.input.press("Enter");await expect(r.page.getByRole("alert")).toContainText("连接当前Codex线程");await expect(r.input).toHavePromptText("/compact");expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(1);expect((await r.get()).thread_id).toBeUndefined();await r.input.fill("");
  await writeFile(info.outputPath("result.json"),JSON.stringify({durable_clear:true,prior_context_preserved:true,same_session:true,model_preserved:true,text_commands_sent:0,fixture_text_turns:1,real_model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("Bot原生会话命令复用原配置与公开目录，clear保留主聊天且普通会话不能绕过",async({},info)=>{
 test.setTimeout(180000);const r=await openConversation(info.outputDir);let botId:string|undefined;
 const call=async(input:any)=>{const value=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(value.status,JSON.stringify(value)).toBe("succeeded");return value.data;};
 try{
  const ordinary=await r.get(),bot=await call({method:"create",config:{name:"原命令助手",purpose:"保留原角色与配置，不发送模型消息。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"command-bot"});botId=bot.bot_ref.bot_id;
  const home=(await call({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"command-home"})).result;
  await call({method:"session_start",session_id:home.session_id,generation:home.generation,operation_key:"command-start"});
  await r.page.getByRole("button",{name:"Bots",exact:true}).click();const bots=r.page.getByRole("region",{name:"Bots",exact:true}),input=bots.getByRole("textbox",{name:"发送给助手",exact:true});await expect(bots.locator(".bot-connection-state")).toHaveText("已连接");
  const original=await call({method:"session_read",session_id:home.session_id,format:"conversation"});expect(original.command_catalog).toMatchObject({host:true,revision:3});expect(original.command_catalog.commands.map((row:any)=>row.name)).toContain("compact");
  await input.fill("/compact");await input.press("Enter");await expect.poll(async()=>(await r.wire()).filter(row=>row.method==="thread/compact/start").length).toBe(1);
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({action:"compact-complete"}));await expect.poll(async()=>(await call({method:"session_read",session_id:home.session_id,format:"conversation"})).state).toBe("ready");
  await expect(input).toHavePromptText("");await expect(bots.locator(".agent-chat-context-boundary[data-kind=compaction]")).toHaveCount(1);
  await input.fill("/clear");await input.press("Enter");await expect.poll(async()=>(await call({method:"session_read",session_id:home.session_id,format:"conversation"})).conversation_cleared).toBe(true);await expect(input).toHavePromptText("");
  const latest=await call({method:"session_read",session_id:home.session_id,format:"conversation"});expect(latest.session_id).toBe(home.session_id);expect(latest.thread_id).toBeUndefined();expect(latest.reasoning_effort).toBe("xhigh");expect(latest.command_catalog.commands.map((row:any)=>row.name)).not.toContain("compact");
  expect((await call({method:"sessions",bot_id:botId})).home_session_id).toBe(home.session_id);expect((await call({method:"get",bot_id:botId})).bot_ref).toEqual(bot.bot_ref);
  const cli=spawnSync(machineBinary("hetu"),["--client","generic","--collaboration-dir",r.collaboration,"call","hetu.bots.request","--input","-"],{input:JSON.stringify({work_ref:r.work,method:"session_read",session_id:home.session_id,format:"conversation"}),encoding:"utf8",env:{...process.env,HETU_LOCAL_SETTINGS_DIR:path.join(r.profile,"local-settings")},timeout:30000});
  expect(cli.status,cli.stderr).toBe(0);expect(JSON.parse(cli.stdout).data.command_catalog).toEqual(latest.command_catalog);
  const bypass=await r.page.evaluate(({work,id,generation})=>window.hetuDesktop.agentSession("runtime",{domain:"sessions",work_ref:work,input:{method:"command",session_id:id,generation,command_name:"clear",command_arguments:"",command_revision:3,operation_key:"ordinary-bypass"}}),{work:r.work,id:home.session_id,generation:latest.generation});expect(bypass.status).not.toBe("succeeded");
  expect((await r.get()).thread_id).toBe(ordinary.thread_id);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await writeFile(info.outputPath("result.json"),JSON.stringify({bot_context_and_home_preserved:true,cli_catalog_readback:true,ordinary_bypass_rejected:true,compact_requests:1,text_turns:0,real_model_turns:0},null,2));
 }finally{if(botId){const rows=await call({method:"sessions",bot_id:botId}).catch(()=>undefined);for(const row of rows?.sessions??[]){const value=await call({method:"session_read",session_id:row.session_id});await call({method:"session_stop",session_id:row.session_id,generation:value.generation,operation_key:"cleanup-"+row.session_id}).catch(()=>{});}}await closeApplication(r.application);}
});

test("Codex compact受理与实际完成分开，原键查询不重复请求且保留后续草稿",async({},info)=>{
 test.setTimeout(180000);const r=await openConversation(info.outputDir);
 try{
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({compact_hold_start:true}));
  const original=await r.get();await r.input.fill("/compact");await r.input.press("Enter");
  await expect.poll(async()=>(await r.wire()).filter(row=>row.method==="thread/compact/start").length).toBe(1);
  await expect(r.input).toHavePromptText("");await expect(r.page.getByRole("status").filter({hasText:"正在压缩上下文"})).toBeVisible();
  const accepted=await r.get();expect(accepted.state).toBe("running");expect(accepted.conversation_command).toMatchObject({name:"compact",state:"accepted",completion:"pending"});
  expect(accepted.thread_id).toBe(original.thread_id);expect(accepted.generation).toBe(original.generation);
  const saved=JSON.parse(await readFile(recordPath(r.profile,r.work,original.session_id),"utf8")),key=saved.command_operations[0].operation_key;
  await r.input.fill("压缩期间的新草稿");await r.page.locator("[data-chat-scroll]").focus();await expect.poll(async()=>(await r.get()).draft).toBe("压缩期间的新草稿");
  const refused=await r.page.evaluate(async work=>{try{await window.hetuDesktop.agentSession("send",{work_ref:work,text:"不能竞争发送"});return false;}catch{return true;}},r.work);expect(refused).toBe(true);
  const first=await r.page.evaluate(({work,key})=>window.hetuDesktop.agentSession("command_operation",{work_ref:work,operation_key:key}),{work:r.work,key});expect(first.state).toBe("accepted");expect(first.completion).toBe("pending");
  await r.page.screenshot({path:info.outputPath("compacting.png")});
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({action:"compact-complete"}));await expect.poll(async()=>(await r.get()).state).toBe("ready");
  await expect(r.page.locator(".agent-chat-context-boundary[data-kind=compaction]")).toHaveCount(1);await expect(r.input).toHavePromptText("压缩期间的新草稿");
  const final=await r.page.evaluate(({work,key})=>window.hetuDesktop.agentSession("command_operation",{work_ref:work,operation_key:key}),{work:r.work,key});
  expect(final).toMatchObject({state:"accepted",completion:"completed",compacted:true});
  for(const [colorScheme,width] of [["dark",520],["light",1200]] as const){await r.page.emulateMedia({colorScheme});await r.page.setViewportSize({width,height:850});await expect(r.page.getByRole("separator",{name:"上下文已压缩",exact:true})).toBeVisible();expect(await r.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await r.page.screenshot({path:info.outputPath("compacted-"+colorScheme+".png")});}
  expect((await r.wire()).filter(row=>row.method==="thread/compact/start")).toHaveLength(1);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await writeFile(info.outputPath("result.json"),JSON.stringify({accepted_before_completion:true,original_operation_key:true,same_thread_and_generation:true,subsequent_draft_preserved:true,duplicate_compaction_rows:0,compact_requests:1,text_turns:0,real_model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});
