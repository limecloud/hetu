import {test} from "@playwright/test";
import {expect} from "./fixtures/prompt.ts";
import {writeFile,readFile} from "node:fs/promises";
import path from "node:path";
import {openCodexConversation} from "./fixtures/codex-conversation.ts";
import {closeApplication} from "./navigation.ts";
import {spawnSync} from "node:child_process";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {machineBinary} from "./acceptance-paths.ts";

const entries=[{name:"local",authStatus:"unsupported",runtimeStatus:"connected",tools:{read:{name:"read",inputSchema:{}}}},{name:"same",environmentId:"one",authStatus:"notLoggedIn",runtimeStatus:"authenticationRequired",tools:{}},{name:"same",environmentId:"two",authStatus:"oAuth",runtimeStatus:"connected",tools:{}},{name:"broken",authStatus:"unsupported",runtimeStatus:"failed",tools:{},toolsError:"private-fixture-secret"}];
const setup={mcp_servers:{local:{command:"fixture"}},mcp_entries:entries};
const control=(r:any,value:any)=>writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify(value));
const panel=(r:any)=>r.page.getByRole("region",{name:"MCP服务器",exact:true});

test("共享MCP面板实际启停、原生重连、同名环境登录及Escape保持原输入，没有模型命令",async({},info)=>{
 test.setTimeout(180000);const r=await openCodexConversation(info.outputDir);
 try{
  await r.application.evaluate(({shell})=>{(globalThis as any).__mcpLinks=[];shell.openExternal=async url=>{(globalThis as any).__mcpLinks.push(url);};});
  await control(r,setup);const original=await r.get();expect((await r.wire()).filter(row=>row.method==="mcpServerStatus/list")).toHaveLength(0);
  await r.input.fill("/mcp");await r.input.press("Enter");const tray=panel(r);await expect(tray).toBeVisible();await expect(tray.locator(".agent-mcp-row")).toHaveCount(4);await expect(r.input).toHavePromptText("");
  await r.input.fill("MCP操作期间保留的草稿🌿");await tray.getByRole("switch",{name:"使用 local",exact:true}).click();await expect(tray.getByRole("switch",{name:"使用 local",exact:true})).toHaveAttribute("aria-checked","false");await expect(tray.locator(".agent-mcp-row").filter({hasText:"local"})).toContainText("已停用");
  await expect(tray.getByRole("switch",{name:"使用 local",exact:true})).toBeEnabled();await tray.getByRole("switch",{name:"使用 local",exact:true}).click();await expect(tray.getByRole("switch",{name:"使用 local",exact:true})).toHaveAttribute("aria-checked","true");
  await tray.getByRole("button",{name:"重连",exact:true}).click();await expect(tray.getByRole("button",{name:"重连",exact:true})).toHaveCount(0);
  const auth=tray.locator('.agent-mcp-row[data-environment="one"]');await auth.getByRole("button",{name:"登录",exact:true}).click();await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__mcpLinks.length)).toBe(1);
  await expect(auth).toContainText("等待浏览器登录");await control(r,{...setup,action:"mcp-login-complete"});await expect(auth).toContainText("0 项工具");
  const login=(await r.wire()).filter(row=>row.method==="mcpServer/oauth/login");expect(login).toHaveLength(1);expect(login[0].mcp.environmentId).toBe("one");expect(login[0].mcp.threadId).toBe(original.thread_id);
  const geometry=await tray.evaluate(node=>({header:node.querySelector("header")!.getBoundingClientRect().height,rows:[...node.querySelectorAll(".agent-mcp-row")].map(row=>row.getBoundingClientRect().height)}));expect(geometry.header).toBe(32);expect(geometry.rows.every(value=>value===32)).toBe(true);
  for(const [colorScheme,width] of [["dark",540],["light",1440]] as const){await r.page.emulateMedia({colorScheme});await r.page.setViewportSize({width,height:900});await expect(tray).toBeVisible();expect(await r.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await r.page.screenshot({path:info.outputPath("mcp-"+colorScheme+".png")});}
  await tray.getByRole("button",{name:"关闭MCP面板",exact:true}).focus();await r.page.keyboard.press("Escape");await expect(tray).toHaveCount(0);await expect(r.input).toBeFocused();await expect(r.input).toHavePromptText("MCP操作期间保留的草稿🌿");
  const current=await r.get();expect(current.thread_id).toBe(original.thread_id);expect(current.generation).toBe(original.generation);const wire=await r.wire();expect(wire.filter(row=>row.method==="turn/start")).toHaveLength(0);expect(wire.filter(row=>row.method==="config/batchWrite")).toHaveLength(2);expect(wire.filter(row=>row.method==="config/mcpServer/reload")).toHaveLength(1);
  await writeFile(info.outputPath("result.json"),JSON.stringify({host_command:true,real_fixture_operations:{toggle:2,reload:1,login:1},environment_identity:true,geometry,draft_focus_preserved:true,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("面板关闭后迟到登录不打开浏览器，重新打开只读取原尝试，不重复登录",async({},info)=>{
 test.setTimeout(180000);const r=await openCodexConversation(info.outputDir);
 try{
  await r.application.evaluate(({shell})=>{(globalThis as any).__mcpLinks=[];shell.openExternal=async url=>{(globalThis as any).__mcpLinks.push(url);};});
  await control(r,{...setup,mcp_login_delay_ms:700});await r.input.fill("/mcp");await r.input.press("Enter");const tray=panel(r);await expect(tray.locator(".agent-mcp-row")).toHaveCount(4);
  await tray.locator('[data-environment="one"]').getByRole("button",{name:"登录",exact:true}).click();await expect.poll(async()=>(await r.wire()).filter(row=>row.method==="mcpServer/oauth/login").length).toBe(1);await tray.getByRole("button",{name:"关闭MCP面板",exact:true}).click();await expect(tray).toHaveCount(0);
  await expect.poll(async()=>{const value=await r.get();return value.conversation_command?.state==="accepted";}).toBe(true);expect(await r.application.evaluate(()=>(globalThis as any).__mcpLinks.length)).toBe(0);
  await r.input.fill("/mcp");await r.input.press("Enter");await expect(tray.locator('[data-environment="one"]')).toContainText("等待浏览器登录");expect(await r.application.evaluate(()=>(globalThis as any).__mcpLinks.length)).toBe(0);expect((await r.wire()).filter(row=>row.method==="mcpServer/oauth/login")).toHaveLength(1);
  await tray.getByRole("button",{name:"关闭MCP面板",exact:true}).click();const reads=(await r.wire()).filter(row=>row.method==="mcpServerStatus/list").length;await r.page.waitForTimeout(2300);expect((await r.wire()).filter(row=>row.method==="mcpServerStatus/list").length).toBe(reads);
  await writeFile(info.outputPath("result.json"),JSON.stringify({late_login_opens_browser:false,reopen_uses_original:true,closed_polls:0,login_requests:1,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("MCP面板加载空错误重试不泄漏原生详情，参数与普通问候各走确切入口",async({},info)=>{
 test.setTimeout(180000);const r=await openCodexConversation(info.outputDir);
 try{
  await r.input.fill("普通问候");await r.input.press("Enter");await expect.poll(async()=>(await r.wire()).filter(row=>row.method==="turn/start").length).toBe(1);await control(r,{action:"complete"});await expect.poll(async()=>(await r.get()).state).toBe("ready");expect((await r.wire()).filter(row=>row.method==="mcpServerStatus/list")).toHaveLength(0);
  await control(r,{mcp_status_delay_ms:400,mcp_status_error:true});await r.input.fill("/mcp");await r.input.press("Enter");const tray=panel(r);await expect(tray).toContainText("读取中");await expect(tray.getByRole("alert")).toContainText("无法读取MCP服务器");await expect(tray).not.toContainText("private.invalid");
  await control(r,{});await tray.getByRole("button",{name:"重试",exact:true}).click();await expect(tray).toContainText("当前会话未配置服务器");await r.page.screenshot({path:info.outputPath("mcp-empty.png")});await tray.getByRole("button",{name:"关闭MCP面板",exact:true}).click();
  await r.input.fill("/mcp 参数不应发送");await r.input.press("Enter");await expect(r.input).toHavePromptText("/mcp 参数不应发送");await expect(r.page.getByRole("alert")).toContainText("命令含有参数");expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(1);
  await writeFile(info.outputPath("result.json"),JSON.stringify({ordinary_greeting_extra_mcp_reads:0,loading_empty_error_retry:true,upstream_error_redacted:true,parameters_rejected:true,fixture_turns:1,real_model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("Bot共享MCP面板和公开CLI回读相同原操作，普通会话入口不能绕过固定配置",async({},info)=>{
 test.setTimeout(180000);const r=await openCodexConversation(info.outputDir);let botId:string|undefined;
 const call=async(input:any)=>{const value=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(value.status,JSON.stringify(value)).toBe("succeeded");return value.data;};
 try{
  await control(r,{mcp_servers:{local:{command:"fixture"}}});const ordinary=await r.get(),bot=await call({method:"create",config:{name:"MCP助手",purpose:"固定角色管理原生MCP，不调用模型。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"mcp-bot"});botId=bot.bot_ref.bot_id;
  const home=(await call({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"mcp-home"})).result;await call({method:"session_start",session_id:home.session_id,generation:home.generation,operation_key:"mcp-start"});
  await r.page.getByRole("button",{name:"Bots",exact:true}).click();const bots=r.page.getByRole("region",{name:"Bots",exact:true}),input=bots.getByRole("textbox",{name:"发送给助手",exact:true});await expect(bots.locator(".bot-connection-state")).toHaveText("已连接");await input.fill("/mcp");await input.press("Enter");const tray=bots.getByRole("region",{name:"MCP服务器",exact:true});await expect(tray.getByRole("switch",{name:"使用 local",exact:true})).toBeEnabled();await tray.getByRole("switch",{name:"使用 local",exact:true}).click();await expect(tray.getByRole("switch",{name:"使用 local",exact:true})).toHaveAttribute("aria-checked","false");await expect(tray.getByRole("switch",{name:"使用 local",exact:true})).toBeEnabled();await tray.getByRole("button",{name:"关闭MCP面板",exact:true}).click();await expect(tray).toHaveCount(0);
  const current=await call({method:"session_read",session_id:home.session_id,format:"conversation"}),inventory=await call({method:"session_mcp",session_id:home.session_id,generation:current.generation});expect(inventory.servers[0].status).toBe("disabled");
  const cli=spawnSync(machineBinary("hetu"),["--client","generic","--collaboration-dir",r.collaboration,"call","hetu.bots.request","--input","-"],{input:JSON.stringify({work_ref:r.work,method:"session_mcp",session_id:home.session_id,generation:current.generation}),encoding:"utf8",env:{...process.env,HETU_LOCAL_SETTINGS_DIR:path.join(r.profile,"local-settings")},timeout:30000});await writeFile(info.outputPath("cli-result.json"),JSON.stringify({status:cli.status,stdout:cli.stdout,stderr:cli.stderr},null,2));expect(cli.status,cli.stdout+cli.stderr).toBe(0);expect(JSON.parse(cli.stdout).data.servers).toEqual(inventory.servers);
  const mcp=new Client({name:"hetu-mcp-panel-acceptance",version:"1"},{});
  try{await mcp.connect(new StdioClientTransport({command:machineBinary("hetu-mcp"),args:["--client","generic","--collaboration-dir",r.collaboration],env:Object.fromEntries(Object.entries({...process.env,HETU_LOCAL_SETTINGS_DIR:path.join(r.profile,"local-settings")}).filter((entry):entry is [string,string]=>typeof entry[1]==="string")),stderr:"pipe"}));const value=await mcp.callTool({name:"hetu_call_action",arguments:{action:"hetu.bots.request",input:{work_ref:r.work,method:"session_mcp",session_id:home.session_id,generation:current.generation}}});const envelope=value.structuredContent as any;expect(envelope.status).toBe("succeeded");expect(envelope.data.servers).toEqual(inventory.servers);}finally{await mcp.close();}
  await r.application.evaluate(({shell})=>{(globalThis as any).__botMcpLinks=[];shell.openExternal=async url=>{(globalThis as any).__botMcpLinks.push(url);};});await control(r,setup);await input.fill("/mcp");await input.press("Enter");await tray.locator('[data-environment="one"]').getByRole("button",{name:"登录",exact:true}).click();await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__botMcpLinks.length)).toBe(1);
  const pending=await call({method:"session_mcp",session_id:home.session_id,generation:current.generation});expect(pending.operation.state).toBe("accepted");expect(pending.operation.operation_key).not.toMatch(/^bot-/);const originalKey=pending.operation.operation_key;const original=await call({method:"operation",operation_key:originalKey});expect(original.result.mcp_operation.operation_key).toBe(originalKey);
  await tray.getByRole("button",{name:"关闭MCP面板",exact:true}).click();await input.fill("/mcp");await input.press("Enter");await expect(tray.locator('[data-environment="one"]')).toContainText("等待浏览器登录");expect(await r.application.evaluate(()=>(globalThis as any).__botMcpLinks.length)).toBe(1);await control(r,{...setup,action:"mcp-login-complete"});await expect(tray.locator('[data-environment="one"]')).toContainText("0 项工具");const done=await call({method:"operation",operation_key:originalKey});expect(done.result.mcp_operation.completion).toBe("completed");
  const bypass=await r.page.evaluate(({work,id,generation})=>window.hetuDesktop.agentSession("runtime",{domain:"sessions",work_ref:work,input:{method:"mcp_action",session_id:id,generation,action:"toggle",name:"local",environment_id:null,enabled:true,expected_config_version:"2",operation_key:"mcp-bypass"}}),{work:r.work,id:home.session_id,generation:current.generation});expect(bypass.status).not.toBe("succeeded");expect((await r.get()).thread_id).toBe(ordinary.thread_id);
  await r.page.screenshot({path:info.outputPath("bot-mcp.png")});await writeFile(info.outputPath("result.json"),JSON.stringify({shared_bot_tray:true,cli_readback:true,stdio_mcp_readback:true,bot_original_login_key:true,reopened_login_no_browser:true,ordinary_bypass_rejected:true,same_bot_and_home:true,model_turns:0},null,2));
 }finally{if(botId){const rows=await call({method:"sessions",bot_id:botId}).catch(()=>undefined);for(const row of rows?.sessions??[]){const value=await call({method:"session_read",session_id:row.session_id});await call({method:"session_stop",session_id:row.session_id,generation:value.generation,operation_key:"cleanup-mcp-"+row.session_id}).catch(()=>{});}}await closeApplication(r.application);}
});

test("MCP回执在主机返回后丢失，面板保持原键并核对，附加来源和后续编辑历史保持",async({},info)=>{
 test.setTimeout(180000);const r=await openCodexConversation(info.outputDir);
 try{
  await control(r,{mcp_servers:{local:{command:"fixture"}}});
  await r.page.getByLabel("附加上下文",{exact:true}).click();await r.page.locator(".agent-chat-attach").getByRole("button",{name:"作品资料",exact:true}).click();await expect.poll(async()=>(await r.get()).context_refs.length).toBe(1);const original=await r.get();
  await r.application.evaluate(({ipcMain})=>{const handlers=(ipcMain as any)._invokeHandlers,invoke=handlers.get("desktop:agent-session");(globalThis as any).__lostMcp={calls:[],lost:false};handlers.set("desktop:agent-session",async(event,method,input)=>{if(method==="mcp_action")(globalThis as any).__lostMcp.calls.push(input);const value=await invoke(event,method,input);if(method==="mcp_action"&&!(globalThis as any).__lostMcp.lost){(globalThis as any).__lostMcp.lost=true;throw Error("隔离MCP回执丢失");}return value;});});
  await r.input.fill("/mcp");await r.input.press("Enter");const tray=panel(r);await expect(tray.getByRole("switch",{name:"使用 local",exact:true})).toBeEnabled();await r.input.fill("原编辑草稿");await r.input.press("End");await r.input.press("Space");await r.input.press("KeyX");
  await tray.getByRole("switch",{name:"使用 local",exact:true}).click();await expect(tray.getByRole("switch",{name:"使用 local",exact:true})).toHaveAttribute("aria-checked","false");await expect(tray.getByRole("switch",{name:"使用 local",exact:true})).toBeEnabled();const calls=await r.application.evaluate(()=>(globalThis as any).__lostMcp.calls);expect(calls).toHaveLength(1);const receipt=await r.page.evaluate(({work,key})=>window.hetuDesktop.agentSession("command_operation",{work_ref:work,operation_key:key}),{work:r.work,key:calls[0].operation_key});expect(receipt.mcp_operation.state).toBe("accepted");
  await tray.getByRole("button",{name:"关闭MCP面板",exact:true}).click();await expect(r.input).toHavePromptText("原编辑草稿 x");await r.input.press(process.platform==="darwin"?"Meta+z":"Control+z");await expect(r.input).toHavePromptText("");await r.input.press(process.platform==="darwin"?"Meta+Shift+z":"Control+Shift+z");await expect(r.input).toHavePromptText("原编辑草稿 x");expect((await r.get()).context_refs).toEqual(original.context_refs);expect((await r.get()).thread_id).toBe(original.thread_id);expect((await r.wire()).filter(row=>row.method==="config/batchWrite")).toHaveLength(1);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await writeFile(info.outputPath("result.json"),JSON.stringify({original_key:calls[0].operation_key,lost_receipt_recovered:true,toggle_requests:1,context_preserved:true,undo_history_preserved:true,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

for(const late of [false,true])test("MCP未知操作关闭面板后仍可重新打开并核对原键，停止状态不启动替代线程"+(late?"，覆盖关闭后迟到回执":""),async({},info)=>{
 test.setTimeout(180000);const r=await openCodexConversation(info.outputDir);
 try{
  await control(r,{mcp_servers:{local:{command:"fixture"}}});
  await r.application.evaluate(({ipcMain,BrowserWindow},late)=>{
   const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:agent-session"),state=(globalThis as any).__mcpUncertain={actions:0,queries:0,freeze:false,key:"",events:[] as any[]};
   for(const win of BrowserWindow.getAllWindows()){const send=win.webContents.send.bind(win.webContents);win.webContents.send=(channel,...args)=>{if(channel==="desktop:agent-session"&&args[0]?.type==="snapshot"&&state.freeze)args[0]={...args[0],snapshot:{...args[0].snapshot,state:"uncertain"}};send(channel,...args);};}
   handlers.set("desktop:agent-session",async(event,method,input)=>{
    if(method==="mcp_action"){state.actions++;state.key=input.operation_key;await original(event,method,input);state.freeze=true;const snapshot=await original(event,"get",input);for(const win of BrowserWindow.getAllWindows())win.webContents.send("desktop:agent-session",{type:"snapshot",snapshot});if(late)await new Promise(resolve=>(globalThis as any).__releaseMcpAction=resolve);throw Error("隔离未知回执");}
    if(method==="command_operation"){state.queries++;if(state.queries===1)return {state:"unknown",completion:"pending",mcp_operation:{operation_key:input.operation_key,state:"unknown",completion:"pending",action:"toggle",server:{name:"local",environment_id:null}}};state.freeze=false;const value=await original(event,method,input);for(const win of BrowserWindow.getAllWindows())win.webContents.send("desktop:agent-session",{type:"snapshot",snapshot:value.snapshot});return value;}
    const value=await original(event,method,input);if(method==="mcp"&&state.freeze)value.operation={operation_key:state.key,state:"unknown",completion:"pending",action:"toggle",server:{name:"local",environment_id:null}};if(method==="mcp")state.events.push({method,freeze:state.freeze,operation:value.operation});return value;
   });
  },late);
  await r.input.fill("/mcp");await r.input.press("Enter");let tray=panel(r);await expect(tray.getByRole("switch",{name:"使用 local",exact:true})).toBeEnabled();await tray.getByRole("switch",{name:"使用 local",exact:true}).click();await expect(tray.getByRole("button",{name:"核对原操作",exact:true})).toBeVisible();if(!late)await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__mcpUncertain.queries)).toBe(1);await tray.getByRole("button",{name:"关闭MCP面板",exact:true}).click();await expect(tray).toHaveCount(0);
  if(late){await r.application.evaluate(()=>(globalThis as any).__releaseMcpAction());expect(await r.application.evaluate(()=>(globalThis as any).__mcpUncertain.queries)).toBe(0);}
  await r.input.fill("/mcp");await expect(r.page.getByRole("button",{name:"发送",exact:true})).toBeEnabled();await r.input.press("Enter");await expect(tray.getByRole("button",{name:"核对原操作",exact:true})).toBeVisible();await tray.getByRole("button",{name:"核对原操作",exact:true}).click();if(late){await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__mcpUncertain.queries)).toBe(1);await expect(tray.getByRole("button",{name:"核对原操作",exact:true})).toBeEnabled();await tray.getByRole("button",{name:"核对原操作",exact:true}).click();}await expect(tray.getByRole("button",{name:"核对原操作",exact:true})).toHaveCount(0);expect(await r.application.evaluate(()=>(globalThis as any).__mcpUncertain.actions)).toBe(1);
  await tray.getByRole("button",{name:"关闭MCP面板",exact:true}).click();await r.page.evaluate(work=>window.hetuDesktop.agentSession("stop",{work_ref:work}),r.work);await r.input.fill("/mcp");await r.input.press("Enter");await expect(tray).toBeVisible();await expect(tray).toContainText("已停用");expect((await r.get()).state).toBe("stopped");expect((await r.wire()).filter(row=>row.method==="thread/start")).toHaveLength(1);expect((await r.wire()).filter(row=>row.method==="thread/resume")).toHaveLength(0);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await writeFile(info.outputPath("result.json"),JSON.stringify({unknown_panel_reopened:true,original_operation_queries:true,action_count:1,stopped_panel_no_thread_restart:true,model_turns:0},null,2));
 }finally{await writeFile(info.outputPath("uncertain-observed.json"),JSON.stringify({state:await r.application.evaluate(()=>(globalThis as any).__mcpUncertain),panel:await panel(r).textContent().catch(()=>null)},null,2));await closeApplication(r.application);}
});
