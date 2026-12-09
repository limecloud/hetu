import {expect} from "./fixtures/prompt.ts";
import {test,type Page,type Locator} from "@playwright/test";
import {readFile,writeFile} from "node:fs/promises";
import {spawnSync} from "node:child_process";
import path from "node:path";
import {launchExecutionWorkspace,createExecutionChat} from "./fixtures/execution-workspace.ts";
import {closeApplication} from "./navigation.ts";
import {machineBinary} from "./acceptance-paths.ts";

const input=(pane:Locator)=>pane.getByRole("textbox",{name:"发送给助手",exact:true});
const tab=(pane:Locator,id:string)=>pane.locator(`.execution-tab[data-session-id="${id}"]`);
async function openMenu(pane:Locator){const trigger=pane.getByLabel("聊天操作",{exact:true});await trigger.click();}
async function botMenu(pane:Locator,action:string){await expect(pane.getByRole("button",{name:"向右分屏",exact:true})).toBeEnabled();await pane.getByLabel("新建聊天",{exact:true}).click();await pane.getByRole("menuitem",{name:action,exact:true}).click();}
async function stopFixtureChats(request:(input:any)=>Promise<any>,botId?:string){if(!botId)return;const catalog=await request({method:"sessions",bot_id:botId});for(const chat of catalog.sessions){const value=await request({method:"session_read",session_id:chat.session_id});await request({method:"session_stop",session_id:chat.session_id,generation:value.generation,operation_key:"fixture-stop-"+chat.session_id});}}
const wire=async(file:string)=>(await readFile(file,"utf8")).trim().split("\n").filter(Boolean).map(line=>JSON.parse(line));

test("Bot主聊天稳定固定，旁支改名和分屏复用原线程、草稿及唯一输入者",async({},info)=>{
 test.setTimeout(240000);const r=await launchExecutionWorkspace({seedWork:true,evidence:info.outputDir}),errors:string[]=[];r.page.on("pageerror",error=>errors.push(error.message));
 const request=async(input:any)=>{const result=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(result.status,JSON.stringify(result)).toBe("succeeded");return result.data;};
 let botId:string|undefined;
 const list=async(bot:any)=>request({method:"sessions",bot_id:bot.bot_ref.bot_id});
 try{
  await r.page.setViewportSize({width:1600,height:950});
  await r.page.getByRole("dialog",{name:"创建会话",exact:true}).getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});await createExecutionChat(r.page,"kilo");
  const bot=await request({method:"create",config:{name:"分屏审阅助手",purpose:"围绕作者固定目标，保留原稿与判断。",execution:{provider_id:"kilo",surface:"gui",model_id:"test-model"}},operation_key:"workspace-bot"});
  botId=bot.bot_ref.bot_id;
  const created=(await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"workspace-home"})).result;
  const home=(await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"workspace-home-start"})).result;
  botId=bot.bot_ref.bot_id;await r.page.getByRole("button",{name:"Bots",exact:true}).click();const panel=r.page.getByRole("region",{name:"Bots",exact:true});
  let panes=panel.locator(".execution-pane"),left=panes.first();await expect(input(left)).toBeVisible();await input(left).fill("主聊天保留的草稿🌿");
  await expect(tab(left,home.session_id)).toHaveAttribute("data-locked","true");await tab(left,home.session_id).getByRole("tab").click({button:"middle"});await expect(tab(left,home.session_id)).toHaveCount(1);
  await tab(left,home.session_id).click({button:"right"});await expect(r.page.getByRole("menuitem",{name:"取消固定标签",exact:true})).toBeDisabled();await r.page.keyboard.press("Escape");
  await botMenu(left,"新的主聊天 重新开始");const confirm=r.page.getByRole("dialog",{name:"开始新的主聊天？",exact:true});await expect(confirm).toBeVisible();await confirm.getByRole("button",{name:"取消",exact:true}).click();expect((await list(bot)).total).toBe(1);
  await botMenu(left,"新建 Kilocode 聊天");await expect(confirm).toHaveCount(0);await expect.poll(async()=>(await list(bot)).total).toBe(2);
  const sides=(await list(bot)).sessions,side=sides.find((row:any)=>!row.is_home);expect(side).toBeTruthy();expect((await list(bot)).home_session_id).toBe(home.session_id);
  await expect(tab(left,side.session_id)).toHaveAttribute("data-active","true");await input(left).fill("旁支独立草稿🍃");
  await tab(left,side.session_id).getByRole("tab").dblclick();const title=left.getByRole("textbox",{name:"会话名称",exact:true});await title.fill("人物线核对🍃");await title.press("Enter");await expect(left.getByRole("tab",{name:"人物线核对🍃",exact:true})).toBeVisible();
  const named=(await list(bot)).sessions.find((row:any)=>row.session_id===side.session_id);expect(named.chat_revision).toBe(2);
  const cli=spawnSync(machineBinary("hetu"),["--client","generic","--collaboration-dir",r.collaboration,"call","hetu.bots.request","--input","-"],{input:JSON.stringify({method:"session_rename",work_ref:r.work,session_id:side.session_id,expected_chat_revision:1,title:"旧标题不能覆盖",operation_key:"stale-title"}),encoding:"utf8",env:{...process.env,HETU_LOCAL_SETTINGS_DIR:path.join(r.profile,"local-settings")},timeout:30000});expect(cli.stdout+cli.stderr).toContain("revision_conflict");
  await left.getByRole("button",{name:"向右分屏",exact:true}).click();await expect(panes).toHaveCount(2);const right=panes.nth(1);await expect(right.getByRole("textbox",{name:"搜索 Bot 聊天",exact:true})).toBeVisible();expect((await list(bot)).total).toBe(2);
  await right.getByRole("button",{name:"人物线核对🍃",exact:true}).click();await expect(left).toHaveAttribute("data-active","true");await expect(input(left)).toHavePromptText("旁支独立草稿🍃");
  await tab(left,side.session_id).click({button:"right"});await r.page.getByRole("menuitem",{name:"移动到右侧新分屏",exact:true}).click();await expect(panes).toHaveCount(3);
  const sidePane=panel.locator(`.execution-pane:has(.bot-main[data-session-id="${side.session_id}"])`);await expect(input(sidePane)).toHavePromptText("旁支独立草稿🍃");await expect(tab(left,home.session_id)).toHaveAttribute("data-active","true");await expect(input(left)).toHavePromptText("主聊天保留的草稿🌿");
  const sideId=await sidePane.getAttribute("data-pane-id"),binding=await r.page.evaluate(({work,id})=>window.hetuDesktop.agentSession("runtime_view_status",{work_ref:work,view_id:id}),{work:r.work,id:sideId});expect(binding.binding.session_id).toBe(side.session_id);
  const duplicate=await r.page.evaluate(({work,id})=>window.hetuDesktop.agentSession("runtime_view_bind",{work_ref:work,view_id:"pane-duplicate-check",view_instance:"duplicate-mount",session_id:id}).then(()=>false,error=>error.message),{work:r.work,id:side.session_id});expect(duplicate).toContain("另一窗格");
  await openMenu(sidePane);await sidePane.getByRole("button",{name:"关闭窗格",exact:true}).click();await expect(panes).toHaveCount(2);
  const stale=await r.page.evaluate(({work,binding,id,generation})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,...binding,input:{method:"session_send",session_id:id,generation,data:"旧窗格不能发送",operation_key:"stale-pane"}}).then(()=>false,error=>error.message),{work:r.work,binding:binding.binding,id:side.session_id,generation:(await request({method:"session_read",session_id:side.session_id,format:"conversation"})).generation});expect(stale).toContain("旧请求未发送");
  const after=await request({method:"session_read",session_id:side.session_id,format:"conversation"});expect(after.draft).toBe("旁支独立草稿🍃");expect(after.thread_id).toBeTruthy();
  await botMenu(left,"新的主聊天 重新开始");await confirm.getByRole("button",{name:"开始新的主聊天",exact:true}).click();await expect(confirm).toHaveCount(0);await expect.poll(async()=>(await list(bot)).home_session_id).not.toBe(home.session_id);
  const replaced=await list(bot),newHome=replaced.home_session_id;await expect(tab(left,newHome)).toHaveAttribute("data-locked","true");await expect(tab(left,newHome)).toHaveAttribute("data-active","true");await expect(left.locator(".bot-connection-state")).toHaveText("已连接",{timeout:30000});const old=await request({method:"session_read",session_id:home.session_id,format:"conversation"});expect(old.state).toBe("stopped");expect(old.draft).toBe("主聊天保留的草稿🌿");expect(replaced.total).toBe(3);
  await r.page.reload();await expect(panel).toHaveCount(0);await expect(r.page.getByRole("button",{name:"AI 工作区",exact:true})).toBeVisible();await r.page.getByRole("button",{name:"AI 工作区",exact:true}).click();await expect(r.page.getByRole("button",{name:"Bots",exact:true})).toBeVisible({timeout:30000});await r.page.getByRole("button",{name:"Bots",exact:true}).click();await expect(panel.locator(`.execution-tab[data-session-id="${newHome}"]`)).toHaveAttribute("data-locked","true");
  await panel.locator(".execution-pane").nth(1).getByRole("button",{name:"人物线核对🍃",exact:true}).click();await expect(input(panel.locator(".execution-pane").nth(1))).toHavePromptText("旁支独立草稿🍃");
  for(const appearance of ["light","dark"]){const settings=await r.page.evaluate(()=>window.hetuDesktop.settings("get"));await r.page.evaluate(({revision,appearance})=>window.hetuDesktop.settings("update",{expected_revision:revision,patch:{appearance}}),{revision:settings.revision,appearance});await r.page.setViewportSize({width:1600,height:950});await expect(panel.locator('.execution-pane-layout[data-compact="false"]')).toBeVisible();await r.page.screenshot({path:info.outputPath("bot-split-"+appearance+".png")});await r.page.setViewportSize({width:480,height:850});await expect.poll(()=>panel.locator(".external-runtime-body").evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);await r.page.screenshot({path:info.outputPath("bot-narrow-"+appearance+".png")});}
  expect((await wire(r.wire)).filter(row=>row.method==="session/prompt")).toHaveLength(0);expect(errors).toEqual([]);
 }finally{await stopFixtureChats(request,botId).catch(()=>{});await writeFile(info.outputPath("aria.txt"),await r.page.locator("body").ariaSnapshot().catch(String));await closeApplication(r.application);}
});

test("Bot TUI拆分使用固定角色和独立PTY，关闭与重开保留原执行端",async({},info)=>{
 test.setTimeout(180000);const r=await launchExecutionWorkspace({seedWork:true,evidence:info.outputDir});let botId:string|undefined;
 const request=async(input:any)=>{const response=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(response.status,JSON.stringify(response)).toBe("succeeded");return response.data;};
 try{
  await r.page.setViewportSize({width:1600,height:950});
  await r.page.getByRole("dialog",{name:"创建会话",exact:true}).getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});await createExecutionChat(r.page,"kilo");
  const bot=await request({method:"create",config:{name:"原生终端助手",purpose:"保留固定角色与模型，使用原生终端继续。",execution:{provider_id:"claude-agent-teams",surface:"tui",model_id:"fixed-tui"}},operation_key:"tui-bot"}),created=(await request({method:"session_create",expected_ref:bot.bot_ref,operation_key:"tui-home"})).result,home=(await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"tui-start"})).result;
  botId=bot.bot_ref.bot_id;
  await r.page.getByRole("button",{name:"Bots",exact:true}).click();
  const panel=r.page.getByRole("region",{name:"Bots",exact:true}),panes=panel.locator(".execution-pane"),left=panes.first();
  const waitForTerminal=async(pane:Locator)=>{
   await expect(pane.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true",{timeout:30000});
   await expect(pane.locator(".xterm-accessibility-tree")).toContainText("REAL-BOT-PTY-READY",{timeout:30000});
  };
  await waitForTerminal(left);
  await left.getByRole("button",{name:"向右分屏",exact:true}).click();
  await expect(panes).toHaveCount(2);
  const right=panes.nth(1);
  await waitForTerminal(right);
  await writeFile(info.outputPath("pty-before-input.json"),JSON.stringify({home:await request({method:"session_read",session_id:home.session_id}),panes:await panes.evaluateAll(nodes=>nodes.map(node=>({html:node.querySelector(".codex-terminal")?.outerHTML,active:node.getAttribute("data-active")})))},null,2));
  await r.page.screenshot({path:info.outputPath("pty-before-input.png")});
  const chats=await request({method:"sessions",bot_id:bot.bot_ref.bot_id});expect(chats.total).toBe(2);const side=chats.sessions.find((row:any)=>!row.is_home);expect(side.execution).toEqual({provider_id:"claude-agent-teams",surface:"tui",model_id:"fixed-tui"});
  const a=left.locator(".xterm-helper-textarea"),b=right.locator(".xterm-helper-textarea");
  await a.focus();
  await expect(left).toHaveAttribute("data-active","true");
  await expect(a).toBeFocused();
  await expect(left.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");
  await r.page.keyboard.type("HOME-PTY");
  await expect(left.locator(".xterm-accessibility-tree")).toContainText("HOME-PTY",{timeout:15000});
  await b.focus();
  await expect(right).toHaveAttribute("data-active","true");
  await expect(b).toBeFocused();
  await expect(right.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");
  await r.page.keyboard.type("SIDE-PTY");
  await expect(right.locator(".xterm-accessibility-tree")).toContainText("SIDE-PTY",{timeout:15000});
  const before=await request({method:"session_read",session_id:home.session_id,format:"conversation"});await openMenu(right);await right.getByRole("button",{name:"关闭窗格",exact:true}).click();await expect(panes).toHaveCount(1);expect((await request({method:"session_read",session_id:side.session_id})).terminal_connected).toBe(true);
  await openMenu(left);await left.getByRole("button",{name:"关闭外部工作面",exact:true}).click();await expect(panel).toHaveCount(0);await r.page.getByRole("button",{name:"Bots",exact:true}).click();await expect(left.locator(".xterm-accessibility-tree")).toContainText("HOME-PTY",{timeout:30000});const after=await request({method:"session_read",session_id:home.session_id,format:"conversation"});expect(after.generation).toBe(before.generation);expect(after.terminal_connected).toBe(true);
  const started=(await wire(r.wire)).filter(row=>row.kind==="tui-start");expect(started).toHaveLength(2);expect(started.every(row=>row.role_present&&row.model==="fixed-tui")).toBe(true);expect((await wire(r.wire)).filter(row=>row.method==="session/prompt")).toHaveLength(0);await r.page.screenshot({path:info.outputPath("original-bot-pty.png")});
 }finally{await stopFixtureChats(request,botId).catch(()=>{});await writeFile(info.outputPath("aria.txt"),await r.page.locator("body").ariaSnapshot().catch(String));await closeApplication(r.application);}
});

test("Bot旁支可选择另一引擎，MCP回读固定执行配置且不改默认Bot",async({},info)=>{
 test.setTimeout(120000);const r=await launchExecutionWorkspace({seedWork:true,evidence:info.outputDir});let botId:string|undefined;
 const request=async(input:any)=>{const response=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(response.status,JSON.stringify(response)).toBe("succeeded");return response.data;};
 try{
  await r.page.setViewportSize({width:1600,height:950});await r.page.getByRole("dialog",{name:"创建会话",exact:true}).getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});await createExecutionChat(r.page,"kilo");
  const bot=await request({method:"create",config:{name:"跨引擎助手",purpose:"保持角色与作品，旁支使用明确选择的引擎。",execution:{provider_id:"kilo",surface:"gui",model_id:"test-model"}},operation_key:"cross-bot"});await request({method:"session_create",expected_ref:bot.bot_ref,operation_key:"cross-home"});
  botId=bot.bot_ref.bot_id;await r.page.getByRole("button",{name:"Bots",exact:true}).click();const panel=r.page.getByRole("region",{name:"Bots",exact:true}),pane=panel.locator(".execution-pane").first();await expect(pane.getByRole("tab",{name:"主聊天",exact:true})).toBeVisible();
  await r.page.setViewportSize({width:480,height:850});await expect(pane.getByRole("button",{name:"向右分屏",exact:true})).toBeEnabled();await pane.getByLabel("新建聊天",{exact:true}).click();const newMenu=pane.getByRole("menu",{name:"新建 Bot 聊天",exact:true});const search=newMenu.getByRole("textbox",{name:"搜索聊天引擎",exact:true});await expect(search).toBeFocused();await search.fill("Claude Code");const bounds=await newMenu.boundingBox();expect(bounds!.x).toBeGreaterThanOrEqual(8);expect(bounds!.x+bounds!.width).toBeLessThanOrEqual(472);await r.page.screenshot({path:info.outputPath("new-chat-menu-480.png")});await search.press("ArrowDown");await expect(newMenu.getByRole("menuitem",{name:"新建 Claude Code 聊天",exact:true})).toBeFocused();await r.page.keyboard.press("Enter");const dialog=r.page.getByRole("dialog",{name:"新的旁支聊天",exact:true});await expect(dialog).toBeVisible();await dialog.getByRole("button",{name:/^智能体(?: |$)/}).click();const picker=dialog.getByRole("dialog",{name:"选择引擎与模型",exact:true});await picker.getByRole("textbox",{name:"助手模型",exact:true}).fill("test-model");await r.page.keyboard.press("Escape");await dialog.getByRole("button",{name:"开始聊天",exact:true}).click();await expect(dialog).toHaveCount(0);
  await expect(pane.locator(".bot-connection-state")).toHaveText("已连接",{timeout:30000});const chats=await request({method:"sessions",bot_id:bot.bot_ref.bot_id}),side=chats.sessions.find((row:any)=>!row.is_home);expect(side.execution).toEqual({provider_id:"claude-code",surface:"gui",model_id:"test-model"});expect((await request({method:"get",bot_id:bot.bot_ref.bot_id})).bot_ref).toEqual(bot.bot_ref);
  await pane.getByRole("button",{name:"查看作品成果",exact:true}).click();await expect(pane.getByRole("region",{name:"作品成果",exact:true})).toBeVisible();await expect(pane.getByRole("region",{name:"作品成果",exact:true})).not.toContainText("原Bot执行端已变化");await r.page.keyboard.press("Escape");
  const {Client}=await import("@modelcontextprotocol/client"),{StdioClientTransport}=await import("@modelcontextprotocol/client/stdio");const mcp=new Client({name:"bot-chat-parity",version:"1"},{}),transport=new StdioClientTransport({command:machineBinary("hetu-mcp"),args:["--client","generic","--collaboration-dir",r.collaboration],env:Object.fromEntries(Object.entries({...process.env,HETU_LOCAL_SETTINGS_DIR:path.join(r.profile,"local-settings")}).filter((entry):entry is [string,string]=>typeof entry[1]==="string")),stderr:"pipe"});transport.stderr?.resume();
  try{await mcp.connect(transport);const read=(await mcp.callTool({name:"hetu_bots",arguments:{method:"session_get",session_id:side.session_id,work_ref:r.work}})).structuredContent as any;expect(read.status,JSON.stringify(read)).toBe("succeeded");expect(read.data.execution).toEqual(side.execution);expect(read.data.bot.config.execution.provider_id).toBe("kilo");expect(read.data.bot_ref).toEqual(bot.bot_ref);await writeFile(info.outputPath("mcp-fixed-side.json"),JSON.stringify(read,null,2));}finally{await mcp.close();}
  expect((await wire(r.wire)).filter(row=>row.method==="session/prompt"||row.type==="user")).toHaveLength(0);await r.page.screenshot({path:info.outputPath("fixed-side-execution.png")});
 }finally{await stopFixtureChats(request,botId).catch(()=>{});await writeFile(info.outputPath("aria.txt"),await r.page.locator("body").ariaSnapshot().catch(String));await closeApplication(r.application);}
});

test("Bot初次加载重选时旧绑定回执和释放不能清除新视图",async({},info)=>{
 test.setTimeout(120000);const r=await launchExecutionWorkspace({seedWork:true,evidence:info.outputDir});let botId:string|undefined;
 const request=async(input:any)=>{const response=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(response.status,JSON.stringify(response)).toBe("succeeded");return response.data;};
 try{
  await r.page.setViewportSize({width:1600,height:950});await r.page.getByRole("dialog",{name:"创建会话",exact:true}).getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});await createExecutionChat(r.page,"kilo");
  const bot=await request({method:"create",config:{name:"原视图恢复助手",purpose:"只验证原视图绑定和草稿，不发送。",execution:{provider_id:"kilo",surface:"gui",model_id:"test-model"}},operation_key:"mount-bot"});botId=bot.bot_ref.bot_id;
  const created=(await request({method:"session_create",expected_ref:bot.bot_ref,operation_key:"mount-home"})).result,started=(await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"mount-start"})).result;
  await request({method:"session_draft",session_id:started.session_id,generation:started.generation,data:"重选前的原草稿🌿",operation_key:"mount-draft"});
  await r.application.evaluate(({ipcMain},id)=>{
   const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:agent-session"),fault={held:false,release:undefined as (()=>void)|undefined,first:undefined as any,oldReleased:false};(globalThis as any).__botMountFault=fault;
   handlers.set("desktop:agent-session",async(event:any,method:string,input:any)=>{
    if(method==="runtime_view_bind"&&input.session_id===id&&!fault.held){fault.held=true;const result=await original(event,method,input);fault.first={...result.binding,session_id:id};await new Promise<void>(resolve=>{fault.release=resolve;});return result;}
    const result=await original(event,method,input);if(method==="runtime_view_release"&&input.view_generation===fault.first?.view_generation)fault.oldReleased=true;return result;
   });
  },started.session_id);
  await r.page.getByRole("button",{name:"Bots",exact:true}).click();const panel=r.page.getByRole("region",{name:"Bots",exact:true});await expect.poll(()=>r.application.evaluate(()=>!!(globalThis as any).__botMountFault.release)).toBe(true);
  await panel.locator(".external-bot-row").filter({hasText:"原视图恢复助手"}).click();const pane=panel.locator(".execution-pane").first();await expect(input(pane)).toHavePromptText("重选前的原草稿🌿");
  const first=await r.application.evaluate(()=>(globalThis as any).__botMountFault.first),id=await pane.getAttribute("data-pane-id"),second=await r.page.evaluate(({work,id})=>window.hetuDesktop.agentSession("runtime_view_status",{work_ref:work,view_id:id}),{work:r.work,id});expect(second.binding.view_generation).toBeGreaterThan(first.view_generation);expect(second.binding.view_instance).not.toBe(first.view_instance);
  await r.application.evaluate(()=>(globalThis as any).__botMountFault.release());await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__botMountFault.oldReleased)).toBe(true);
  await input(pane).fill("新视图保留的草稿🍃");await expect.poll(async()=>(await request({method:"session_read",session_id:started.session_id,format:"conversation"})).draft).toBe("新视图保留的草稿🍃");await expect(panel.getByRole("alert")).toHaveCount(0);
  const current=await r.page.evaluate(({work,id})=>window.hetuDesktop.agentSession("runtime_view_status",{work_ref:work,view_id:id}),{work:r.work,id});expect(current.binding).toEqual(second.binding);expect((await wire(r.wire)).filter(row=>row.method==="session/new")).toHaveLength(2);expect((await wire(r.wire)).filter(row=>row.method==="session/prompt")).toHaveLength(0);
  await writeFile(info.outputPath("mount-bindings.json"),JSON.stringify({first,second:second.binding,current:current.binding,old_release_preserved_new_binding:true},null,2));
 }finally{await r.application.evaluate(()=>(globalThis as any).__botMountFault?.release?.()).catch(()=>{});await stopFixtureChats(request,botId).catch(()=>{});await closeApplication(r.application);}
});
