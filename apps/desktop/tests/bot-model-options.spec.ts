import {expect} from "./fixtures/prompt.ts";
import {test,type Locator,type Page} from "@playwright/test";
import {readFile,writeFile} from "node:fs/promises";
import {spawnSync} from "node:child_process";
import path from "node:path";
import {launchBotModel} from "./fixtures/bot-model.ts";
import {createExecutionChat} from "./fixtures/execution-workspace.ts";
import {selectReasoningEffort,closeApplication,openSettings,closeSettings} from "./navigation.ts";
import {machineBinary} from "./acceptance-paths.ts";

type Fixture=Awaited<ReturnType<typeof launchBotModel>>;
const frames=async(file:string)=>(await readFile(file,"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));
async function closeBotSettings(page:Page){
 const picker=page.getByRole("dialog",{name:"选择引擎与模型",exact:true});if(await picker.isVisible())await page.keyboard.press("Escape");
 const fieldBack=page.getByRole("button",{name:"返回 Bot 设置",exact:true});if(await fieldBack.isVisible())await fieldBack.click();const back=page.getByRole("button",{name:"返回 Bots",exact:true});if(await back.isVisible())await back.click();await closeSettings(page);
}
async function prepare(directory:string){
 const r=await launchBotModel(directory);
 await r.page.getByRole("dialog",{name:"创建会话",exact:true}).getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});await createExecutionChat(r.page,"kilo");
 return r;
}
const request=(r:Fixture)=>async(input:any)=>{const result=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(result.status,JSON.stringify(result)).toBe("succeeded");return result.data;};
const cli=(r:Fixture,input:any)=>{
 const result=spawnSync(machineBinary("hetu"),["--client","generic","--collaboration-dir",r.collaboration,"call","hetu.bots.request","--input","-"],{input:JSON.stringify({...input,work_ref:r.work}),encoding:"utf8",env:{...process.env,HETU_LOCAL_SETTINGS_DIR:path.join(r.profile,"local-settings")},timeout:30000});return JSON.parse(result.stdout);
};
async function model(picker:Locator,effort="XHigh",fast=true){
 await picker.getByRole("option",{name:"gpt-6.1-sol",exact:true}).click();await selectReasoningEffort(picker,effort);
 const speed=picker.getByRole("button",{name:"Fast",exact:true});if(await speed.getAttribute("aria-pressed")!==String(fast))await speed.click();
 await expect(picker.getByRole("slider",{name:"推理强度",exact:true})).toHaveAttribute("aria-valuetext",effort);await expect(speed).toHaveAttribute("aria-pressed",String(fast));
}
async function create(r:Fixture,name:string,surface:"gui"|"tui"){
 await r.page.getByRole("button",{name:"Bots",exact:true}).click();const bots=r.page.getByRole("region",{name:"Bots",exact:true});
 await bots.getByRole("button",{name:"新建 bot",exact:true}).first().click();const dialog=r.page.getByRole("dialog",{name:"新建 bot",exact:true});
 await dialog.getByRole("textbox",{name:"名称",exact:true}).fill(name);await dialog.getByRole("textbox",{name:"身份",exact:true}).fill("保留固定角色与模型，使用原生终端继续。");
 await dialog.getByRole("button",{name:/^智能体 /}).click();const picker=dialog.getByRole("dialog",{name:"选择引擎与模型",exact:true});await picker.getByRole("tab",{name:"Codex",exact:true}).click();await model(picker);
 await picker.getByRole("group",{name:"运行方式",exact:true}).getByRole("button",{name:surface==="gui"?"聊天":"终端",exact:true}).click();await r.page.keyboard.press("Escape");await dialog.getByRole("button",{name:"创建",exact:true}).click();await expect(dialog).toHaveCount(0);
 await expect(bots.locator(".bot-connection-state")).toHaveText("已连接",{timeout:30000});return bots;
}
async function cleanup(r:Fixture,botId?:string){
 if(botId){const call=request(r),catalog=await call({method:"sessions",bot_id:botId}).catch(()=>undefined);for(const row of catalog?.sessions??[]){const value=await call({method:"session_read",session_id:row.session_id}).catch(()=>undefined);if(value)await call({method:"session_stop",session_id:row.session_id,generation:value.generation,operation_key:"cleanup-"+row.session_id}).catch(()=>{});}}
 await closeApplication(r.application);
}

test("Bot创建和输入模型弹层保存原强度与速度，新主聊天使用新配置且旧稿保持",async({},info)=>{
 test.setTimeout(180000);const r=await prepare(info.outputDir),call=request(r);let botId:string|undefined;
 try{
  const bots=await create(r,"固定选项助手","gui"),bot=(await call({method:"list"})).bots.find((row:any)=>row.bot.config.name==="固定选项助手");botId=bot.bot_ref.bot_id;
  expect(bot.bot.config.execution).toMatchObject({provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh",service_tier:"fast"});expect(cli(r,{method:"get",bot_id:botId}).data.bot).toEqual(bot.bot);
  const catalog=await call({method:"sessions",bot_id:botId}),home=await call({method:"session_read",session_id:catalog.home_session_id,format:"conversation"});expect(home.reasoning_effort).toBe("xhigh");expect(home.service_tier).toBe("fast");
  const input=bots.getByRole("textbox",{name:"发送给助手",exact:true});
  await input.fill("/effort");await expect(bots.getByRole("button",{name:/^助手模型 /})).toBeEnabled();await input.press("Enter");const hostPicker=bots.getByRole("dialog",{name:"选择引擎与模型",exact:true});await expect(hostPicker).toBeVisible();await expect(hostPicker.getByRole("slider",{name:"推理强度",exact:true})).toHaveAttribute("aria-valuetext","XHigh");await r.page.keyboard.press("Escape");await expect(hostPicker).toHaveCount(0);await expect(input).toHavePromptText("");expect((await call({method:"get",bot_id:botId})).bot_ref).toEqual(bot.bot_ref);
  await input.fill("原固定配置的草稿🌿");
  await bots.getByRole("button",{name:/^助手模型 /}).click();const picker=bots.getByRole("dialog",{name:"选择引擎与模型",exact:true});await model(picker,"High",false);await r.page.screenshot({path:info.outputPath("bot-model-fixed.png")});await picker.getByRole("button",{name:"保存配置",exact:true}).click();await expect(picker).toHaveCount(0);
  const changed=await call({method:"get",bot_id:botId});expect(changed.bot.config.execution).toMatchObject({reasoning_effort:"high",service_tier:null});const original=await call({method:"session_read",session_id:home.session_id,format:"conversation"});expect(original.reasoning_effort).toBe("xhigh");expect(original.service_tier).toBe("fast");expect(original.draft).toBe("原固定配置的草稿🌿");
  await bots.getByLabel("新建聊天",{exact:true}).click();await bots.getByRole("menuitem",{name:"新的主聊天 重新开始",exact:true}).click();const confirm=r.page.getByRole("dialog",{name:"开始新的主聊天？",exact:true});await confirm.getByRole("button",{name:"开始新的主聊天",exact:true}).click();await expect(confirm).toHaveCount(0);
  await expect.poll(async()=>(await call({method:"sessions",bot_id:botId})).home_session_id).not.toBe(home.session_id);await expect(bots.locator(".bot-connection-state")).toHaveText("已连接");
  const latest=await call({method:"sessions",bot_id:botId});await expect(bots.locator(".bot-main")).toHaveAttribute("data-session-id",latest.home_session_id,{timeout:20000});await expect.poll(async()=>(await call({method:"session_read",session_id:latest.home_session_id,format:"conversation"})).state,{timeout:20000}).toBe("ready");const next=await call({method:"session_read",session_id:latest.home_session_id,format:"conversation"});expect(next.reasoning_effort).toBe("high");expect(next.service_tier).toBeNull();expect(next.thread_id).toBeTruthy();expect(next.thread_id).not.toBe(home.thread_id);
  const stopped=await call({method:"session_read",session_id:home.session_id,format:"conversation"});expect(stopped.state).toBe("stopped");expect(stopped.draft).toBe("原固定配置的草稿🌿");
  const wire=await frames(r.modelWire);expect(wire.filter(row=>row.method==="thread/start").map(row=>({effort:row.reasoning_effort,tier:row.serviceTier}))).toEqual([{effort:"xhigh",tier:"fast"},{effort:"high",tier:null}]);expect(wire.filter(row=>row.method==="turn/start")).toHaveLength(0);
  await writeFile(info.outputPath("result.json"),JSON.stringify({native_options:true,original_thread_and_draft:true,new_home_uses_new_options:true,cli_readback:true,model_turns:0},null,2));
 }finally{await cleanup(r,botId);}
});

test("全局Bot配置复用强度与速度，模型切换清理旧速度，CAS失败保留选择",async({},info)=>{
 test.setTimeout(180000);const r=await prepare(info.outputDir),call=request(r);let botId:string|undefined;
 try{
  const created=await call({method:"create",config:{name:"全局固定选项助手",purpose:"保留固定角色与模型。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh",service_tier:"fast"}},operation_key:"global-options"});botId=created.bot_ref.bot_id;
  // 模型目录先到、引擎能力迟到时，保留已选界面；保存仍等待实际可用能力。
  await r.application.evaluate(({ipcMain})=>{
   const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:settings"),gate={hold:true,release:undefined as (()=>void)|undefined};(globalThis as any).__botModelCatalogGate=gate;
   handlers.set("desktop:settings",async(event:any,method:string,input:any)=>{const result=await original(event,method,input);if(method==="runtime_catalog"&&gate.hold)return new Promise(resolve=>{gate.release=()=>resolve(result);});return result;});
  });
  let settings=await openSettings(r.application,r.page);await settings.getByRole("tab",{name:"Bots",exact:true}).click();await settings.locator(".bots-settings-row").filter({hasText:"全局固定选项助手"}).click();await settings.getByRole("button",{name:/^智能体 /}).click();if(!await settings.getByRole("dialog",{name:"选择引擎与模型",exact:true}).isVisible())await settings.locator(".bot-execution-setting").getByRole("button",{name:/^智能体 /}).click();let picker=settings.getByRole("dialog",{name:"选择引擎与模型",exact:true});
  await expect(picker.getByRole("slider",{name:"推理强度",exact:true})).toHaveAttribute("aria-valuetext","XHigh");await expect(picker.getByRole("button",{name:"Fast",exact:true})).toHaveAttribute("aria-pressed","true");await model(picker,"High",false);
  await expect(picker.getByRole("group",{name:"运行方式",exact:true}).getByRole("button",{name:"聊天",exact:true})).toHaveAttribute("aria-pressed","true");await expect(picker.getByRole("button",{name:"保存配置",exact:true})).toBeDisabled();
  await expect.poll(()=>r.application.evaluate(()=>typeof (globalThis as any).__botModelCatalogGate.release)).toBe("function");await r.application.evaluate(()=>{const gate=(globalThis as any).__botModelCatalogGate;gate.hold=false;gate.release();});
  await expect(picker.getByRole("group",{name:"运行方式",exact:true}).getByRole("button",{name:"聊天",exact:true})).toHaveAttribute("aria-pressed","true");await picker.getByRole("button",{name:"保存配置",exact:true}).click();await expect(picker).toHaveCount(0);
  let current=await call({method:"get",bot_id:botId});expect(current.bot.config.execution.service_tier).toBeNull();await closeBotSettings(settings);
  settings=await openSettings(r.application,r.page);await settings.getByRole("tab",{name:"Bots",exact:true}).click();await settings.locator(".bots-settings-row").filter({hasText:"全局固定选项助手"}).click();await settings.getByRole("button",{name:/^智能体 /}).click();if(!await settings.getByRole("dialog",{name:"选择引擎与模型",exact:true}).isVisible())await settings.locator(".bot-execution-setting").getByRole("button",{name:/^智能体 /}).click();picker=settings.getByRole("dialog",{name:"选择引擎与模型",exact:true});await expect(picker.getByRole("slider",{name:"推理强度",exact:true})).toHaveAttribute("aria-valuetext","High");await expect(picker.getByRole("button",{name:"Fast",exact:true})).toHaveAttribute("aria-pressed","false");
  await picker.getByRole("option",{name:"Review Model",exact:true}).click();await expect(picker.getByRole("group",{name:"速度",exact:true})).toHaveCount(0);await expect(picker.getByRole("slider",{name:"推理强度",exact:true})).toHaveAttribute("aria-valuetext","High");await picker.getByRole("button",{name:"保存配置",exact:true}).click();await expect(picker).toHaveCount(0);
  current=await call({method:"get",bot_id:botId});expect(current.bot.config.execution).toEqual({provider_id:"codex",surface:"gui",model_id:"review-model",reasoning_effort:"high"});
  await settings.getByRole("button",{name:/^智能体 /}).click();if(!await settings.getByRole("dialog",{name:"选择引擎与模型",exact:true}).isVisible())await settings.locator(".bot-execution-setting").getByRole("button",{name:/^智能体 /}).click();picker=settings.getByRole("dialog",{name:"选择引擎与模型",exact:true});await model(picker);const conflict=cli(r,{method:"update",expected_ref:current.bot_ref,patch:{purpose:"由另一个已授权入口更新身份。"},operation_key:"concurrent-options"});expect(conflict.status).toBe("succeeded");
  await picker.getByRole("button",{name:"保存配置",exact:true}).click();await expect(picker.getByRole("alert")).toContainText(/变化|配置/);await expect(picker.getByRole("slider",{name:"推理强度",exact:true})).toHaveAttribute("aria-valuetext","XHigh");await expect(picker.getByRole("button",{name:"Fast",exact:true})).toHaveAttribute("aria-pressed","true");await expect(picker.getByRole("searchbox",{name:"搜索模型",exact:true})).toBeFocused();await r.page.screenshot({path:info.outputPath("main-after-global-conflict.png")});await settings.screenshot({path:info.outputPath("global-bot-model-conflict.png")});
  expect((await call({method:"get",bot_id:botId})).bot.config.execution).toEqual(current.bot.config.execution);await closeBotSettings(settings);expect((await frames(r.modelWire)).filter(row=>["thread/start","turn/start"].includes(row.method))).toHaveLength(0);
 }finally{await cleanup(r,botId);}
});

test("Bot原生终端分屏固定强度与速度，独立PTY保持原输入和线程",async({},info)=>{
 test.setTimeout(180000);const r=await prepare(info.outputDir),call=request(r);let botId:string|undefined;
 try{
  await r.page.setViewportSize({width:1600,height:950});const bots=await create(r,"原生固定选项助手","tui"),bot=(await call({method:"list"})).bots.find((row:any)=>row.bot.config.name==="原生固定选项助手");botId=bot.bot_ref.bot_id;
  const panes=bots.locator(".execution-pane"),left=panes.first();await expect(left.locator(".xterm-accessibility-tree")).toContainText("FIXED-CODEX-PTY");await left.getByRole("button",{name:"向右分屏",exact:true}).click();await expect(panes).toHaveCount(2);const right=panes.nth(1);try{await expect(right.locator('.codex-terminal[data-terminal-input-ready="true"]')).toBeVisible({timeout:30000});}catch(error){const catalog=await call({method:"sessions",bot_id:botId});const states=await Promise.all(catalog.sessions.map((row:any)=>call({method:"session_read",session_id:row.session_id})));await writeFile(info.outputPath("terminal-stream-failure.json"),JSON.stringify({catalog,states,dom:await bots.locator(".codex-terminal").evaluateAll(nodes=>nodes.map(node=>({attributes:[...node.attributes].map(attr=>[attr.name,attr.value]),text:node.querySelector(".xterm-accessibility-tree")?.textContent})))},null,2));throw error;}
  const catalog=await call({method:"sessions",bot_id:botId});expect(catalog.total).toBe(2);const reads=await Promise.all(catalog.sessions.map((row:any)=>call({method:"session_read",session_id:row.session_id,format:"conversation"})));expect(new Set(reads.map(row=>row.thread_id)).size).toBe(2);expect(reads.every(row=>row.reasoning_effort==="xhigh"&&row.service_tier==="fast")).toBe(true);expect(catalog.sessions.every((row:any)=>row.execution.reasoning_effort==="xhigh"&&row.execution.service_tier==="fast")).toBe(true);
  for(const [pane,input] of [[left,"LEFT-FIXED"],[right,"RIGHT-FIXED"]] as const){
    const sessionId=await pane.locator(".bot-main").getAttribute("data-session-id");
    const threadId=reads.find(row=>row.session_id===sessionId)?.thread_id;
    expect(threadId).toBeTruthy();
    const wireBefore=(await frames(r.modelWire)).length;
    await pane.locator(".xterm-screen").click();
    await expect(pane.locator(".xterm-helper-textarea")).toBeFocused();
    await expect(pane.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");
    await r.page.keyboard.type(input);
    await expect.poll(async()=>(await frames(r.modelWire)).slice(wireBefore)
      .filter(row=>row.kind==="native-input"&&row.thread===threadId).map(row=>row.data).join(""),{timeout:30000}).toContain(input);
    await expect(pane.locator(".xterm-accessibility-tree")).toContainText(input,{timeout:30000});
  }
  const rightSessionId=await right.locator(".bot-main").getAttribute("data-session-id");
  await right.getByLabel("聊天操作",{exact:true}).click();await right.getByRole("button",{name:"关闭窗格",exact:true}).click();await expect(panes).toHaveCount(1);expect((await call({method:"session_read",session_id:rightSessionId})).terminal_connected).toBe(true);
  const native=await frames(r.modelWire);expect(native.filter(row=>row.method==="thread/start")).toHaveLength(2);expect(native.filter(row=>row.method==="turn/start")).toHaveLength(0);await r.page.screenshot({path:info.outputPath("fixed-tui-split.png")});
 }finally{await cleanup(r,botId);}
});

test("旁支选择Codex保留完整原生选项，原Bot默认引擎和引用保持",async({},info)=>{
 test.setTimeout(180000);const r=await prepare(info.outputDir),call=request(r);let botId:string|undefined;
 try{
  const config={name:"跨引擎固定选项助手",purpose:"保留原角色。",execution:{provider_id:"kilo",surface:"gui",model_id:"test-model"}},bot=await call({method:"create",config,operation_key:"side-options"});botId=bot.bot_ref.bot_id;const created=(await call({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"side-home"})).result;await call({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"side-home-start"});
  await r.page.getByRole("button",{name:"Bots",exact:true}).click();const bots=r.page.getByRole("region",{name:"Bots",exact:true});await expect(bots.getByRole("button",{name:"向右分屏",exact:true})).toBeEnabled();const newChat=bots.getByLabel("新建聊天",{exact:true});await writeFile(info.outputPath("side-menu-initial-state.json"),JSON.stringify({disabled:await newChat.getAttribute("aria-disabled"),connection:await bots.locator(".bot-connection-state").textContent()},null,2));await expect(bots.locator(".bot-connection-state")).toHaveText("已连接",{timeout:30000});await expect(newChat).toHaveAttribute("aria-disabled","false");await newChat.click();await bots.getByRole("menuitem",{name:"新建 Codex 聊天",exact:true}).click();const side=r.page.getByRole("dialog",{name:"新的旁支聊天",exact:true});await side.getByRole("button",{name:/^智能体 /}).click();const picker=side.getByRole("dialog",{name:"选择引擎与模型",exact:true});await model(picker);await r.page.keyboard.press("Escape");await side.getByRole("button",{name:"开始聊天",exact:true}).click();await expect(side).toHaveCount(0);
  await expect.poll(async()=>(await call({method:"sessions",bot_id:botId})).total).toBe(2);const catalog=await call({method:"sessions",bot_id:botId}),branch=catalog.sessions.find((row:any)=>!row.is_home);expect(branch).toBeTruthy();
  await expect(bots.locator(`.bot-main[data-session-id="${branch.session_id}"] .bot-connection-state`)).toHaveText("已连接",{timeout:30000});
  const read=await call({method:"session_read",session_id:branch.session_id,format:"conversation"});expect(read.state).toBe("ready");expect(read.thread_id).toBeTruthy();expect(branch.execution).toEqual({provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh",service_tier:"fast"});expect(read.reasoning_effort).toBe("xhigh");expect(read.service_tier).toBe("fast");expect(read.bot_ref).toEqual(bot.bot_ref);expect((await call({method:"get",bot_id:botId})).bot.config.execution).toEqual(config.execution);expect((await frames(r.modelWire)).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{await cleanup(r,botId);}
});
