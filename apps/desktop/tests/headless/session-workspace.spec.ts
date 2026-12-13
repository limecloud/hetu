import {test as base,expect,type Page} from "@playwright/test";
import {sessionWorkspaceHost,connectSessionWorkspacePage} from "./session-workspace-host.ts";
import type {SessionLaunch} from "../../src/agent-session-contract.ts";
import path from "node:path";
import {copyFile,mkdir,readFile,realpath,rename,unlink,writeFile} from "node:fs/promises";
import {atomicJson} from "../../src/main/agent/session-storage.ts";

const test=base.extend<{launch:SessionLaunch;externalFixture:string|undefined;enableBots:boolean}>({
  launch:[{client:"shell",surface:"tui",title:"原终端"},{option:true}],externalFixture:[undefined,{option:true}],enableBots:[false,{option:true}],
});

let host:Awaited<ReturnType<typeof sessionWorkspaceHost>>;
const errors=new WeakMap<Page,string[]>();
test.beforeEach(async({page,launch,externalFixture,enableBots})=>{
  host=await sessionWorkspaceHost(launch,false,enableBots,"novel",externalFixture);
  const failures:string[]=[];errors.set(page,failures);page.on("pageerror",error=>failures.push(error.message));
  await connectSessionWorkspacePage(page,host);
  await expect(page.locator('.execution-tab [role="tab"]')).toHaveCount(1);
  await expect.poll(async()=>(await host.sessions.get(host.work)).snapshot().state).toBe("ready");
  if(launch.surface==="tui")await expect.poll(async()=>(await host.sessions.get(host.work)).snapshot().terminal_connected).toBe(true);
});
test.afterEach(async({page},info)=>{
  if(info.status!==info.expectedStatus)await page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});
  await page.close();await host.close();expect(errors.get(page)).toEqual([]);
});
async function openDocument(page:Page){
  await page.evaluate(id=>(window as any).sessionFixture.openDocument(id),host.documents[0].document_id);
  const editor=page.locator('.agent-content-document:visible .cm-content');await expect(editor).toBeVisible();return editor;
}
const terminal=(page:Page)=>page.locator('.codex-terminal:visible .xterm-helper-textarea');
const sessionTab=(page:Page)=>page.locator('.execution-tab [role="tab"]').first();
async function closeSession(page:Page){await page.getByRole("button",{name:"关闭标签 原终端",exact:true}).click();await expect(page.locator('.execution-tab [role="tab"]')).toHaveCount(0);}

test.describe("Claude 原生接续", () => {
  test.skip(process.platform === "win32", "需要支持 Claude 原生回执的 PTY 宿主");
  const source = String.raw`#!NODE
const {appendFileSync, mkdirSync, writeFileSync} = require("node:fs");
const {join} = require("node:path");
const {randomUUID} = require("node:crypto");
const {spawnSync} = require("node:child_process");
if (process.argv.includes("--version")) { console.log("2.1.332 (Claude Code)"); process.exit(0); }
const args = process.argv.slice(2);
const settings = JSON.parse(args[args.lastIndexOf("--settings") + 1]);
const thread = args[args.indexOf("--session-id") + 1];
const cwd = process.cwd();
const directory = join(process.env.CLAUDE_CONFIG_DIR, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 180));
mkdirSync(directory, {recursive:true});
const question = {uuid:randomUUID(), parentUuid:null, sessionId:thread, cwd, type:"user", message:{content:"夹具原始问题"}};
const reply = {uuid:randomUUID(), parentUuid:question.uuid, sessionId:thread, cwd, type:"assistant", message:{content:[{type:"text",text:"夹具原生完整回复"}]}};
writeFileSync(join(directory, thread+".jsonl"), [question,reply].map(row=>JSON.stringify(row)).join("\n")+"\n");
const hook = (session_id, source) => {
  const command = settings.hooks.SessionStart[0].hooks[0].command;
  const payload = {cwd,session_id,source,hook_event_name:"SessionStart"};
  const result = spawnSync("/bin/sh",["-c",command],{input:JSON.stringify(payload),timeout:5000});
  if(result.status!==0)process.exit(4);
};
hook(thread,"startup");
process.stdout.write("FIXTURE-CLAUDE-READY\n");
process.stdin.setRawMode(true);
process.stdin.on("data", data => {
  appendFileSync(process.env.TEST_PROTOCOL_LOG, JSON.stringify(data.toString())+"\n");
  if (data.toString()==="x") hook(randomUUID(),"clear");
});`;
  test.use({launch:{client:"claude-code",surface:"tui",title:"原生会话"},externalFixture:source});
  test("Claude 终端从原生父链预览接续，并拒绝已切换的原生线程", async ({page}) => {
    const session = await host.sessions.get(host.work);
    await expect.poll(() => session.snapshot(false).thread_id).toBeTruthy();
    await expect(page.locator(".xterm-accessibility-tree")).toContainText("FIXTURE-CLAUDE-READY");
    const original = session.snapshot(false);
    const fixed = {generation:original.generation!,thread_id:original.thread_id!};
    if (!("readTerminalContinuation" in session)) throw Error("终端未接入原生接续。");
    await terminal(page).press("Shift+F10");
    await page.getByRole("menuitem",{name:"在新会话中接续…",exact:true}).click();
    const dialog = page.getByRole("dialog",{name:"在新会话中接续",exact:true});
    await expect(dialog.locator("pre")).toContainText("完整会话消息");
    await expect(dialog.locator("pre")).toContainText("夹具原始问题");
    await expect(dialog.locator("pre")).toContainText("夹具原生完整回复");
    await expect(dialog.locator("pre")).not.toContainText("FIXTURE-CLAUDE-READY");
    expect(await host.wire()).toEqual([]);
    await session.terminalInput!("x",fixed.generation);
    await expect.poll(() => session.snapshot(false).thread_id).not.toBe(fixed.thread_id);
    await expect(session.readTerminalContinuation(fixed)).rejects.toThrow("原终端或线程已变化");
  });
  test.describe("Bot", () => {
    test.use({enableBots:true});
    test("Claude Bot 终端从同一线程读取完整接续消息", async ({page}) => {
      test.setTimeout(120_000);
      const request = async (input: Record<string, unknown>) => {
        const receipt = await host.botRequest(input);
        expect(receipt.status,receipt.error?.message).toBe("succeeded");
        return receipt.data;
      };
      const bot = await request({method:"create", config:{
        name:"原生接续 Bot",purpose:"读取原生终端历史",execution:{provider_id:"claude-code",surface:"tui",model_id:"sonnet"},
      },operation_key:"claude-continuation-bot"});
      const home = (await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",
        expected_home_session_id:null,operation_key:"claude-continuation-home"})).result;
      const original = (await request({method:"session_start",session_id:home.session_id,generation:home.generation,
        operation_key:"claude-continuation-start"})).result;
      const read = {method:"session_read",session_id:home.session_id,format:"terminal_continuation"};
      let fixed: Record<string, unknown>;
      await expect.poll(async () => {
        const output = await request({method:"session_read",session_id:home.session_id,format:"conversation"});
        fixed = {thread_id:output.thread_id,expected_generation:output.generation};
        return output.thread_id;
      }).toBeTruthy();
      expect(await request({...read,...fixed!})).toMatchObject({
        thread_id:fixed!.thread_id,generation:original.generation,complete:true,text:"作者\n夹具原始问题\n\n助手\n夹具原生完整回复",
      });
      await page.reload();
      await page.locator(".external-bot-row").click({timeout:20_000});
      const screen = page.getByRole("region",{name:"Bots",exact:true}).locator(".codex-terminal:visible");
      await expect(screen).toBeVisible();
      await screen.locator(".xterm-helper-textarea").press("Shift+F10");
      await page.getByRole("menuitem",{name:"在新会话中接续…",exact:true}).click();
      const dialog = page.getByRole("dialog",{name:"在新会话中接续",exact:true});
      await expect(dialog.locator("pre")).toContainText("夹具原生完整回复");
      expect(await host.wire()).toEqual([]);
      await dialog.getByRole("button",{name:"取消旁支聊天",exact:true}).click();
      await page.evaluate(async work => {
        const settings = (window as any).hetuDesktop.settings;
        const current = await settings("get");
        await settings("update",{expected_revision:current.revision,patch:{terminal_quick_commands:[
          {id:"bot-current-quick",label:"插入检查命令",command:"pwd",append_enter:false,work_ref:work},
        ]}});
      }, host.work);
      await screen.locator(".xterm-helper-textarea").press("Shift+F10");
      const shortcuts = page.getByRole("menuitem",{name:"快捷命令",exact:true});
      await shortcuts.focus();
      await shortcuts.press("ArrowRight");
      await page.getByRole("menuitem",{name:/^插入检查命令/}).click();
      await expect.poll(()=>host.wire()).toEqual(["pwd"]);
      const current = await request({method:"session_read",session_id:home.session_id,format:"conversation"});
      expect(current.generation).toBe(fixed!.expected_generation);
      expect(current.thread_id).toBe(fixed!.thread_id);
    });
  });
});

test.describe("Pi 原生接续", () => {
  test.skip(process.platform === "win32", "需要可执行的本机终端夹具");
  const realPi = process.env.HETU_TEST_PI_CLI;
  const fixture = String.raw`#!NODE
const {appendFileSync, writeFileSync, mkdirSync} = require("node:fs");
const {join} = require("node:path");
const {spawn} = require("node:child_process");
const {pathToFileURL} = require("node:url");
const cli = ` + JSON.stringify(realPi ?? "") + String.raw`;
const argv = process.argv.slice(2);
if (argv.includes("--version")) { console.log("1.8.0"); process.exit(0); }
const cwd = process.cwd();
const arg = key => argv[argv.lastIndexOf(key) + 1];
const thread = arg("--session-id");
const root = arg("--session-dir");
const file = join(root, "source.jsonl");
const timestamp = new Date().toISOString();
const entry = (id, parentId, role, text) => ({
  type:"message", id, parentId, timestamp,
  message:{role,content:[{type:"text",text}],timestamp:Date.now(),...(role==="assistant"?
    {stopReason:"stop",provider:"anthropic",api:"anthropic-messages",model:"claude-sonnet-4-6",
      usage:{input:0,output:0,cacheRead:0,cacheWrite:0,totalTokens:0,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}}}:{})},
});
const question = entry("65432101",null,"user","Pi 固定原始问题");
const other = entry("65432102",question.id,"assistant","Pi 另一分支回复");
const active = entry("65432103",question.id,"assistant","Pi 当前分支回复");
writeFileSync(file,[{type:"session",version:3,id:thread,cwd,timestamp},question,other,active]
  .map(row=>JSON.stringify(row)).join("\n")+"\n");
if (cli) {
  const agent = join(root,"test-agent");
  mkdirSync(agent,{recursive:true});
  const switcher = join(root,"switch.mjs");
  writeFileSync(switcher,'export default pi => pi.registerCommand("test-branch", {handler: async (_args, ctx) => {await ctx.navigateTree("65432102",{summarize:false});}});');
  const child = spawn(process.execPath,[cli,"--offline","--no-approve","--no-context-files","--no-skills",
    "--agent-dir",agent,"--session-dir",root,"--session",file,"--extension",arg("--extension"),"--extension",switcher],
    {stdio:"inherit"});
  for (const signal of ["SIGINT","SIGTERM","SIGHUP"]) process.on(signal,()=>child.kill(signal));
  child.on("exit",code=>process.exit(code??0));
} else {
  void import(pathToFileURL(arg("--extension")).href).then(({default: extension})=>{
    const callbacks = new Map();
    extension({on:(key,fn)=>callbacks.set(key,fn)});
    let branch = [question,active];
    const ctx = {sessionManager:{getCwd:()=>cwd,getSessionFile:()=>file,getSessionId:()=>thread,getBranch:()=>branch}};
    callbacks.get("session_start")({reason:"startup"},ctx);
    process.stdout.write("FIXTURE-PI-READY\n");
    process.stdin.setRawMode(true);
    process.stdin.on("data",data=>{
      appendFileSync(process.env.TEST_PROTOCOL_LOG,JSON.stringify(data.toString())+"\n");
      branch = [question,other];
      callbacks.get("session_tree")({},ctx);
    });
  });
}`;
  test.use({launch:{client:"pi",surface:"tui",title:"Pi 原会话"},externalFixture:fixture,enableBots:true});
  test("Pi 终端与 Bot 原生接续跟随当前分支", async ({page}) => {
    test.setTimeout(120_000);
    const session = await host.sessions.get(host.work);
    if (!("readTerminalContinuation" in session)) throw Error("终端未接入原生接续。");
    const original = session.snapshot(false);
    const fixed = {generation:original.generation!,thread_id:original.thread_id!};
    const menu = page.getByRole("menuitem",{name:"在新会话中接续…",exact:true});
    const dialog = page.getByRole("dialog",{name:"在新会话中接续",exact:true});
    await terminal(page).press("Shift+F10");
    await menu.click();
    await expect(dialog.locator("pre")).toContainText("完整会话消息");
    await expect(dialog.locator("pre")).toContainText("Pi 当前分支回复");
    await expect(dialog.locator("pre")).not.toContainText("Pi 另一分支回复");
    await dialog.getByRole("button",{name:"取消接续",exact:true}).click({timeout:5000});
    await session.terminalInput!(realPi?"/test-branch\r":"x",fixed.generation);
    await expect.poll(()=>session.snapshot(false).generation).not.toBe(fixed.generation);
    await expect(session.readTerminalContinuation(fixed)).rejects.toThrow("原终端或线程已变化");
    expect(session.snapshot(false).thread_id).toBe(fixed.thread_id);
    await terminal(page).press("Shift+F10");
    await menu.click();
    await expect(dialog.locator("pre")).toContainText("Pi 另一分支回复");
    await expect(dialog.locator("pre")).not.toContainText("Pi 当前分支回复");
    await dialog.getByRole("button",{name:"取消接续",exact:true}).click({timeout:5000});

    const request = async (input: Record<string, unknown>)=>{
      const receipt = await host.botRequest(input);
      expect(receipt.status,receipt.error?.message).toBe("succeeded");
      return receipt.data;
    };
    const bot = await request({method:"create",config:{name:"Pi 接续 Bot",purpose:"读取原生分支",
      execution:{provider_id:"pi",surface:"tui",model_id:"anthropic/claude-sonnet-4-6"}},operation_key:"pi-native-bot"});
    const home = (await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",
      expected_home_session_id:null,operation_key:"pi-native-home"})).result;
    await request({method:"session_start",session_id:home.session_id,generation:home.generation,operation_key:"pi-native-start"});
    const view = await request({method:"session_read",session_id:home.session_id,format:"conversation"});
    expect(await request({method:"session_read",session_id:home.session_id,format:"terminal_continuation",
      thread_id:view.thread_id,expected_generation:view.generation})).toMatchObject({complete:true,text:"作者\nPi 固定原始问题\n\n助手\nPi 当前分支回复"});
    await page.reload();
    await page.locator(".external-bot-row").click({timeout:20_000});
    await page.getByRole("region",{name:"Bots",exact:true}).locator(".codex-terminal:visible .xterm-helper-textarea").press("Shift+F10");
    await menu.click();
    await expect(dialog.locator("pre")).toContainText("Pi 当前分支回复");
    await expect(dialog.locator("pre")).not.toContainText("Pi 另一分支回复");
  });
});

test.describe("OpenCode 原生接续", () => {
  test.skip(process.platform === "win32", "需要可执行的本机终端夹具");
  const fixture = String.raw`#!NODE
const {appendFileSync, renameSync, writeFileSync} = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("opencode v2.3.2"); process.exit(0); }
if (args[0] === "api") {
  const method = args[2], url = new URL(args[3],"http://127.0.0.1");
  const id = url.pathname.split("/")[3];
  appendFileSync(process.env.TEST_PROTOCOL_LOG, JSON.stringify({method,path:url.pathname,cursor:url.searchParams.get("cursor")})+"\n");
  if (url.pathname.endsWith("/message")) {
    const next = url.searchParams.has("cursor");
    console.log(JSON.stringify({data:next?[{id:"question",type:"user",text:"固定 OpenCode 问题"}]:
      [{id:"finished",type:"idle"},{id:"reply",type:"assistant",content:[{type:"text",text:"固定 OpenCode 回复"}]}],
      cursor:{next:next?null:"page2"}}));
  } else {
    const input = method === "POST" ? JSON.parse(args[5]) : undefined;
    console.log(JSON.stringify({data:{id:input?.id??id,location:{directory:process.cwd()},
      model:{providerID:"fixture",id:"model"},time:{updated:1}}}));
  }
  process.exit(0);
}
const route = JSON.parse(process.env.HETU_OPENCODE_ROUTE);
const publish = (id, visible=true) => {
  writeFileSync(route.file+".tmp",JSON.stringify({id,nonce:route.nonce,visible}));
  renameSync(route.file+".tmp",route.file);
};
publish(route.initial);
process.stdout.write("OPENCODE-NATIVE-TERMINAL\n");
process.stdin.setRawMode(true);
process.stdin.on("data",data=>{
  const input=data.toString();
  if (input==="x") publish("ses_"+"b".repeat(32));
  if (input==="h") publish(route.initial,false);
});`;
  test.use({launch:{client:"opencode",surface:"tui",title:"OpenCode 原会话"},externalFixture:fixture,enableBots:true});
  test("OpenCode 从普通终端和 Bot 读取固定线程的原生分页", async ({page}) => {
    test.setTimeout(90_000);
    const session = await host.sessions.get(host.work);
    const snapshot = session.snapshot(false);
    const fixed = {thread_id:snapshot.thread_id!,generation:snapshot.generation!};
    if (!("readTerminalContinuation" in session)) throw Error("原终端未提供接续入口。");
    const menu = page.getByRole("menuitem",{name:"在新会话中接续…",exact:true});
    const dialog = page.getByRole("dialog",{name:"在新会话中接续",exact:true});
    await terminal(page).press("Shift+F10");
    await menu.click();
    await expect(dialog.locator("pre")).toContainText("完整会话消息");
    await expect(dialog.locator("pre")).toContainText("固定 OpenCode 问题");
    await expect(dialog.locator("pre")).toContainText("固定 OpenCode 回复");
    await dialog.getByRole("button",{name:"取消接续",exact:true}).click();
    await session.terminalInput!("h",fixed.generation);
    await expect.poll(async()=>{
      try { await session.readTerminalContinuation(fixed);return true; }
      catch { return false; }
    }).toBe(false);
    await session.terminalInput!("x",fixed.generation);
    await expect.poll(()=>session.snapshot(false).thread_id).not.toBe(fixed.thread_id);
    await expect(session.readTerminalContinuation(fixed)).rejects.toThrow("原终端或线程已变化");

    const request = async (input: Record<string, unknown>) => {
      const receipt = await host.botRequest(input);
      expect(receipt.status,receipt.error?.message).toBe("succeeded");
      return receipt.data;
    };
    const bot = await request({method:"create",config:{name:"OpenCode 接续 Bot",purpose:"读取原生会话",
      execution:{provider_id:"opencode",surface:"tui",model_id:"fixture/model"}},operation_key:"opencode-history-bot"});
    const home = (await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",
      expected_home_session_id:null,operation_key:"opencode-history-home"})).result;
    await request({method:"session_start",session_id:home.session_id,generation:home.generation,operation_key:"opencode-history-start"});
    await page.reload();
    await page.locator(".external-bot-row").click({timeout:20_000});
    await page.getByRole("region",{name:"Bots",exact:true}).locator(".codex-terminal:visible .xterm-helper-textarea").press("Shift+F10");
    await menu.click();
    await expect(dialog.locator("pre")).toContainText("固定 OpenCode 问题");
    const historyCalls = (await host.wire()).filter(row=>row.path?.endsWith("/message"));
    expect(historyCalls.filter(row=>row.cursor==="page2")).toHaveLength(2);
    expect(historyCalls.every(row=>row.method==="GET")).toBe(true);
  });
});

test.describe("聊天分叉",()=>{
  test.use({launch:{client:"codex",surface:"gui",title:"原聊天"}});
  test("等待期间显示分叉进度，丢失回执后只查询原操作",async({page})=>{
    const original=await host.sessions.get(host.work);
    await atomicJson(path.join(host.folder,"control.json"),{history_turns:[{id:"source-turn",status:"completed",items:[
      {id:"source-input",type:"userMessage",content:[{type:"text",text:"原问题"}]},
      {id:"source-answer",type:"agentMessage",text:"原回复"},
    ]}]});
    await original.recover?.();
    let release!:()=>void,creates=0;
    const hold=new Promise<void>(resolve=>{release=resolve;});
    await page.route("**/rpc",async route=>{
      if(route.request().postDataJSON().args?.[0]!=="fork")return route.continue();
      creates++;await route.fetch();await hold;await route.abort();
    });
    const fork=page.getByRole("button",{name:"从此回复分叉"});
    try{
      await fork.click();
      await expect(fork).toBeDisabled();
      await expect(page.locator(".agent-fork-notice")).toContainText("正在打开分叉会话");
    }finally{release();}
    await page.getByRole("button",{name:"查询原分叉"}).click();
    await expect(page.getByRole("tab",{name:"原聊天 分叉",exact:true})).toHaveAttribute("aria-selected","true");
    expect(creates).toBe(1);
  });
});

test.describe("新版模型选项",()=>{
  test.use({launch:{client:"codex",surface:"gui",title:"模型选项聊天",model:"gpt-6.1-sol",reasoning_effort:"low"}});
  test("Codex 建议等待倒计时到期后保留原轮次",async({page})=>{
    await atomicJson(path.join(host.folder,"control.json"),{http_pending:true});
    await page.clock.install();
    const input=page.getByRole("textbox",{name:"发送给 Agent",exact:true});
    await input.fill("等待原始回执");
    await input.press("Enter");
    const notice=page.locator(".agent-chat-turn-error");
    await expect(notice).toContainText(/服务端建议再等待 \d+ 秒/);
    await page.clock.fastForward(61000);
    await expect(notice).toContainText("正在等待引擎回执");
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(1);
    await atomicJson(path.join(host.folder,"control.json"),{action:"complete"});
    await expect(notice).toHaveCount(0);
  });
  test("新建会话可将推理强度交还引擎",async({page})=>{
    await page.getByRole("button",{name:"新建会话",exact:true}).click();
    const dialog=page.getByRole("dialog",{name:"创建会话",exact:true});
    await dialog.locator(".agent-engine-trigger").click();
    await dialog.getByRole("option",{name:"GPT-6.1 Sol",exact:true}).click();
    const slider=dialog.getByRole("slider",{name:"推理强度"});
    await slider.press("Home");
    await expect(slider).toHaveAttribute("aria-valuetext","High");
    await slider.press("End");
    await expect(slider).toHaveAttribute("aria-valuetext","默认");
    const starts=async()=>(await host.wire()).filter(row=>row.method==="thread/start");
    const before=(await starts()).length;
    await dialog.getByRole("button",{name:/打开聊天/}).click();
    await expect.poll(async()=>(await starts()).length).toBe(before+1);
    const launch=host.calls.findLast(row=>row.method==="agentSession"&&row.args[0]==="new")!.args[1].launch;
    expect(launch.model).toBe("gpt-6.1-sol");
    expect(launch).not.toHaveProperty("reasoning_effort");
    const start=(await starts()).at(-1)!;
    expect(start.model).toBe(launch.model);
    expect(start).not.toHaveProperty("reasoning_effort");
  });
  test("已有会话未指定强度时不套用目录推荐档",async({page})=>{
    const session=await host.sessions.get(host.work);
    if(!("selectModel" in session))throw Error("需要 Codex 会话");
    await session.selectModel("gpt-6.1-sol");
    await page.getByRole("button",{name:/^模型 /}).click();
    const slider=page.getByRole("slider",{name:"推理强度"});
    const writes=()=>host.calls.filter(row=>row.method==="agentSession"&&["model","send"].includes(row.args[0]));
    await expect(slider).toHaveAttribute("aria-valuetext","默认");
    await expect(slider.locator('.agent-effort-thumb,.agent-effort-rail > span,[data-on=true]')).toHaveCount(0);
    await slider.dispatchEvent("pointerdown",{pointerId:72,button:0,clientX:0});
    await expect(slider).toHaveAttribute("aria-valuetext","Low");
    await slider.dispatchEvent("pointercancel",{pointerId:72});
    await expect(slider).toHaveAttribute("aria-valuetext","默认");
    expect(writes()).toHaveLength(0);
    await slider.press("ArrowRight");
    await expect.poll(()=>session.snapshot().reasoning_effort).toBe("low");
    await expect(slider.locator(".agent-effort-thumb")).toBeVisible();
    expect(writes()).toHaveLength(1);
  });
  test("强度滑块松手提交，Fast 同行，原会话不发消息",async({page})=>{
    const session=await host.sessions.get(host.work),original=session.snapshot();
    const trigger=page.getByRole("button",{name:/^模型 /});
    await trigger.click();
    const picker=page.getByRole("dialog",{name:"选择引擎与模型",exact:true});
    const slider=picker.getByRole("slider",{name:"推理强度",exact:true});
    const fast=picker.getByRole("button",{name:"Fast",exact:true});
    const calls=()=>host.calls.filter(row=>row.method==="agentSession"&&row.args[0]==="model");
    for(const width of [1200,360]){
      await page.setViewportSize({width,height:700});
      await expect(slider).toBeVisible();
      await expect.poll(() => picker.evaluate(element => {
        const track = element.querySelector('[role="slider"]')?.getBoundingClientRect();
        const speed = [...element.querySelectorAll("button")].find(button => button.textContent?.trim() === "Fast")?.getBoundingClientRect();
        return !!track && !!speed && speed.x > track.right - 1 &&
          Math.abs(speed.y + speed.height / 2 - track.y - track.height / 2) < 2;
      })).toBe(true);
    }
    const track=(await slider.boundingBox())!;
    await page.mouse.move(track.x+11,track.y+track.height/2);
    await page.mouse.down();
    await page.mouse.move(track.x+track.width-11,track.y+track.height/2,{steps:5});
    await expect(slider).toHaveAttribute("aria-valuetext","XHigh");
    expect(calls()).toHaveLength(0);
    await page.mouse.up();
    await expect.poll(()=>session.snapshot().reasoning_effort).toBe("xhigh");
    await expect(trigger).toBeEnabled();
    await expect(slider).toBeEnabled();
    await slider.press("ArrowLeft");
    await expect.poll(()=>session.snapshot().reasoning_effort).toBe("high");
    let releaseReceipt!:()=>void;
    const heldReceipt=new Promise<void>(resolve=>{releaseReceipt=resolve;});
    await page.route("**/rpc",async route=>{
      const request=route.request().postDataJSON();
      if(request.method!=="agentSession"||request.args[0]!=="model"||request.args[1].service_tier!=="fast")return route.continue();
      const response=await route.fetch();
      await heldReceipt;
      await route.fulfill({response});
    });
    try{
      await fast.click();
      await expect.poll(()=>session.snapshot().service_tier).toBe("fast");
      await expect.poll(()=>calls().length).toBe(3);
      await expect(trigger).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(picker).toHaveCount(0);
    }finally{releaseReceipt();}
    await expect(trigger).toBeFocused();
    expect(session.snapshot().thread_id).toBe(original.thread_id);
    expect(session.snapshot().messages).toEqual(original.messages);
  });
});

test.describe("系统通知",()=>{
  test.use({launch:{client:"codex",surface:"gui",title:"当前聊天"}});
  test("活动收件箱组合筛选只标记可见结果，返回后重置",async({page})=>{
    for(const [id,kind,title] of [["a","complete","Alpha 初稿"],["b","failed","Alpha 校验"],["c","failed","Beta 校验"]] as const){
      await host.activity.settle({type:"agent_attention",kind,id,session_id:`session-${id}`,thread_id:`thread-${id}`,generation:1,work_ref:host.work},title);
    }
    const trigger=page.getByRole("button",{name:/活动收件箱，3 条/});
    await trigger.click();
    const inbox=page.getByRole("region",{name:"活动收件箱"});
    const status=inbox.getByRole("combobox",{name:"活动状态"}),search=inbox.getByRole("searchbox");
    await status.selectOption("failed");
    await expect(inbox.getByRole("status")).toContainText("2 条待查看");
    await search.fill(" alpha ");
    await expect(inbox.getByRole("listitem")).toHaveCount(1);
    await expect(inbox.getByRole("status")).toContainText("1 条待查看");
    await expect(trigger).toHaveCount(1);
    await inbox.getByRole("button",{name:"将筛选结果标为已读"}).click();
    await expect.poll(async()=>(await host.activity.list()).map(row=>row.title).sort()).toEqual(["Alpha 初稿","Beta 校验"]);
    await inbox.getByRole("button",{name:"清除筛选"}).click();
    await expect(search).toBeFocused();
    await expect(inbox.getByRole("listitem")).toHaveCount(2);
    await status.selectOption("complete");
    await search.fill("初稿");
    await search.press("Escape");
    await expect(search).toHaveValue("");
    await expect(inbox.getByRole("listitem")).toHaveText([/Alpha 初稿/]);
    await search.press("Escape");
    await page.getByRole("button",{name:/活动收件箱，2 条/}).click();
    await expect(status).toHaveValue("all");
    await expect(inbox.getByRole("listitem")).toHaveCount(2);
    await status.selectOption("read");await search.fill("校验");
    await expect(inbox.getByRole("status")).toContainText("1 条已读结果");
    await expect(inbox.getByRole("listitem")).toHaveText([/Alpha 校验/]);
    await inbox.getByRole("button",{name:/Alpha 校验/}).press("Shift+F10");
    await page.getByText("标记未读",{exact:true}).click();
    await expect(inbox.getByRole("listitem")).toHaveCount(0);
    await expect(inbox.getByRole("status")).toContainText("0 条已读结果");
    await expect(trigger).toHaveCount(1);
    await inbox.getByRole("button",{name:"清除筛选"}).click();
    await expect(inbox.getByRole("listitem")).toHaveCount(3);
  });
  test("活动收件箱打开原会话成功后才标记已读",async({page})=>{
    const target=await host.sessions.create(host.work,"gui",{client:"codex",surface:"gui",title:"活动来源聊天"});
    const original=await target.start();
    await host.sessions.get(host.work,"gui",host.original.session_id,true);
    await host.activity.settle({type:"agent_attention",kind:"complete",id:"fixture-turn",
      session_id:original.session_id!,thread_id:original.thread_id!,generation:original.generation!,work_ref:host.work},"活动来源聊天");
    const open=page.getByRole("button",{name:/活动收件箱，1 条/});
    await open.click();
    const inbox=page.getByRole("region",{name:"活动收件箱"});
    await expect(inbox).toBeVisible();
    const row=inbox.getByRole("button",{name:/活动来源聊天.*已完成/});
    const count=inbox.locator(".activity-inbox-count [aria-hidden]");
    await expect(count).toHaveText("1");
    host.failSelect(true);
    await row.click();
    await expect(row).toBeEnabled();
    await expect(row).toBeVisible();
    expect(await host.activity.list()).toHaveLength(1);
    await expect(count).toHaveText("1");
    host.failSelect(false);
    await row.click();
    await expect(inbox).toBeVisible();
    await expect(row).toHaveAttribute("aria-current","true");
    await expect(page.getByRole("tab",{name:/活动来源聊天/})).toHaveAttribute("aria-selected","true");
    await expect.poll(async()=>(await host.activity.list()).length).toBe(0);
    await expect(count).toBeEmpty();
    await expect(inbox.getByRole("status")).toContainText("0 条待查看");
    await row.press("Shift+F10");
    await page.getByRole("menuitem",{name:"标记未读"}).click();
    await expect.poll(async()=>(await host.activity.list()).length).toBe(1);
    await expect(count).toHaveText("1");
    await inbox.getByRole("button",{name:"全部标为已读"}).click();
    await expect(count).toBeEmpty();
    await expect(row).toBeVisible();
    await inbox.getByRole("button",{name:"返回导航"}).click();
    await expect(inbox).not.toBeVisible();
    await expect(open).toHaveCount(0);
    await page.getByRole("button",{name:"活动收件箱",exact:true}).click();
    await expect(inbox).toContainText("没有待查看的活动");
  });
  test("会话导航中部手柄在栏内，调宽和相邻窗格独立",async({page})=>{
    await page.setViewportSize({width:1200,height:800});
    const nav=page.locator(".execution-navigation");
    await nav.hover();
    const handle=nav.locator(".execution-nav-handle");
    await expect(handle).toBeVisible();
    const bounds=(await nav.boundingBox())!,hit=(await handle.boundingBox())!;
    expect(hit.width).toBe(14);expect(hit.height).toBe(96);
    const list=(await nav.locator(".execution-navigation-scroll").boundingBox())!;
    expect(list.x+list.width).toBeLessThanOrEqual(hit.x);
    expect(hit.x+hit.width).toBeLessThanOrEqual((await nav.locator(".navigation-resize").boundingBox())!.x);
    expect(await page.evaluate(({x,y,width,height})=>document.elementFromPoint(x+width+4,y+height/2)?.closest(".execution-navigation")===null,bounds)).toBe(true);
    await handle.click({position:{x:6,y:8}});
    await expect(nav).toBeHidden();
    await page.getByRole("button",{name:"预览会话导航"}).hover();
    await expect(handle).toHaveAttribute("title","固定会话导航");
    await handle.click({position:{x:6,y:88}});
    await expect(page.getByRole("button",{name:"折叠左侧栏",exact:true})).toBeVisible();
    await page.setViewportSize({width:480,height:650});
    await expect(handle).toBeHidden();
  });
  test("折叠导航从边缘浮出，保持窗格尺寸和键盘焦点",async({page})=>{
    await page.setViewportSize({width:1200,height:800});
    await page.getByRole("button",{name:"折叠左侧栏",exact:true}).click();
    const edge=page.getByRole("button",{name:"预览会话导航"});
    const expand=page.getByRole("button",{name:"展开左侧栏",exact:true}).first();
    const pin=page.getByRole("button",{name:"固定左侧栏",exact:true});
    const before=await expand.boundingBox();
    await edge.hover();await expect(pin).toBeVisible();
    expect(await expand.boundingBox()).toEqual(before);
    await page.mouse.move(900,400);await expect(pin).toBeHidden();
    await edge.focus();await expect(pin).toBeVisible();
    await pin.focus();await pin.press("Escape");await expect(expand).toBeFocused();
    await edge.hover();await pin.click();
    await expect(page.getByRole("button",{name:"折叠左侧栏",exact:true})).toBeVisible();
    await expect(edge).toHaveCount(0);
  });
  test("活动收件箱窄窗保持左侧位置并用 Escape 退出",async({page})=>{
    await page.setViewportSize({width:480,height:650});
    await page.getByRole("button",{name:"折叠左侧栏",exact:true}).click();
    const trigger=page.getByRole("button",{name:"活动收件箱",exact:true});
    await trigger.click();
    const panel=page.getByRole("region",{name:"活动收件箱"});
    const heading=panel.getByRole("heading",{name:"活动收件箱"});
    await expect(heading).toBeFocused();
    const bounds=await panel.boundingBox();
    expect(bounds).not.toBeNull();
    expect(bounds!.x).toBeLessThan(20);
    expect(bounds!.width).toBeLessThan(480);
    for(const appearance of ["light","dark"]){
      await page.evaluate(theme=>(window as any).sessionFixture.theme(theme),appearance);
      await expect(panel).toBeVisible();
      expect(await panel.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
    }
    await heading.press("Escape");
    await expect(panel).not.toBeVisible();
    await expect(trigger).toBeFocused();
  });
  test("打开通知所属聊天，保留当前草稿且不重启",async({page})=>{
    const target=await host.sessions.create(host.work,"gui",{client:"codex",surface:"gui",title:"原通知聊天"});
    const original=await target.start();
    await host.sessions.get(host.work,"gui",host.original.session_id,true);
    const composer=page.getByRole("textbox",{name:"发送给 Agent",exact:true});
    await composer.fill("通知前的未发送草稿");
    const starts=()=>host.calls.filter(call=>call.method==="agentSession"&&call.args[0]==="start").length;
    const before=starts();
    host.revealNotification(original.session_id!);
    await expect(page.getByRole("tab",{name:"原通知聊天",exact:false})).toHaveAttribute("aria-selected","true");
    await expect.poll(async()=>(await host.sessions.get(host.work,"gui",host.original.session_id)).snapshot().draft)
      .toBe("通知前的未发送草稿");
    expect(starts()).toBe(before);
    expect(target.snapshot(false).thread_id).toBe(original.thread_id);
  });

  test("通知设置保存后回读，测试提示准确表达系统请求",async({page})=>{
    await page.goto(host.url+"?view=settings");
    await page.getByRole("tab",{name:"通知",exact:true}).click();
    const toggle=page.getByRole("checkbox",{name:"智能体完成一轮"});
    const terminalBell=page.getByRole("checkbox",{name:"终端响铃"});
    await expect(toggle).toBeChecked();
    await expect(terminalBell).not.toBeChecked();
    await toggle.uncheck();
    await expect.poll(async()=>(await host.settings.preferences()).preferences.notify_agent_complete).toBe(false);
    await terminalBell.check();
    await expect.poll(async()=>(await host.settings.preferences()).preferences.notify_terminal_bell).toBe(true);
    await page.getByRole("button",{name:"发送测试通知"}).click();
    await expect(page.getByLabel("操作反馈")).toContainText("已请求系统显示测试通知。");
    await page.reload();
    await page.getByRole("tab",{name:"通知",exact:true}).click();
    await expect(toggle).not.toBeChecked();
    await expect(terminalBell).toBeChecked();
    await page.getByRole("checkbox",{name:"启用系统通知"}).uncheck();
    await expect(page.getByRole("button",{name:"发送测试通知"})).toBeDisabled();
  });
  test("通知声音试听、音量与自选文件重开后回读",async({page})=>{
    await page.addInitScript(()=>{
      const play=Audio.prototype.play;
      Audio.prototype.play=async function(){
        this.muted=true;
        await play.call(this);
        document.documentElement.dataset.soundPreview=String(this.volume);
      };
    });
    await page.goto(host.url+"?view=settings");
    await page.getByRole("tab",{name:"通知",exact:true}).click();
    const sounds=page.getByRole("combobox",{name:"通知声音"});
    const volume=page.getByRole("slider",{name:"通知音量"});
    await expect(sounds).toHaveValue("system");
    await expect(volume).toHaveCount(0);
    await sounds.selectOption("ding");
    await expect(page.locator("html")).toHaveAttribute("data-sound-preview","1");
    await volume.press("ArrowLeft");
    await expect.poll(async()=>(await host.settings.preferences()).preferences.notification_sound.volume).toBe(95);
    const source=path.join(host.folder,"自选提示.mp3");
    await copyFile(path.resolve("src/main/notification-sounds/blip.mp3"),source);
    await sounds.selectOption("choose-file");
    await expect(page.locator("html")).toHaveAttribute("data-sound-preview","0.95");
    await unlink(source);
    await page.reload();
    await page.getByRole("tab",{name:"通知",exact:true}).click();
    await expect(sounds).toHaveValue("custom");
    await expect(volume).toHaveValue("95");
    await expect(page.getByText("自选提示.mp3")).toBeVisible();
    await sounds.selectOption("none");
    await expect(volume).toHaveCount(0);
    await expect.poll(async()=>(await host.settings.preferences()).preferences.notification_sound.id).toBe("none");
    await sounds.selectOption("custom");
    await expect(page.locator("html")).toHaveAttribute("data-sound-preview","0.95");
    await page.getByRole("checkbox",{name:"启用系统通知"}).uncheck();
    await expect(sounds).toBeDisabled();
    await expect(volume).toBeDisabled();
  });
});

test.describe("终端通知",()=>{
  test.use({launch:{client:"codex",surface:"tui",title:"原 Codex 终端"}});
  test("结束的原终端轮次进入活动收件箱，打开后保留原 PTY",async({page})=>{
    const original=await host.sessions.get(host.work,"tui",host.original.session_id);
    const {thread_id,generation}=original.snapshot(false);
    await atomicJson(path.join(host.folder,"control.json"),{crew_terminal_submit:true});
    await original.terminalInput("\x1e",generation!);
    await expect.poll(()=>original.snapshot(false).state).toBe("running");
    await atomicJson(path.join(host.folder,"control.json"),{action:"complete"});
    await page.getByRole("button",{name:/活动收件箱，1 条/}).click();
    const inbox=page.getByRole("region",{name:"活动收件箱"});
    const result=inbox.getByRole("button",{name:/原 Codex 终端.*已完成/});
    await result.click();
    await expect(result).toHaveAttribute("aria-current","true");
    const restored=original.snapshot(false);
    expect(restored.thread_id).toBe(thread_id);
    expect(restored.generation).toBe(generation);
    expect(restored.terminal_connected).toBe(true);
    expect((await host.wire()).filter(line=>line.method==="turn/start")).toHaveLength(1);
  });
});

test.describe("Codex 子代理列表", () => {
  test.use({launch:{client:"codex",surface:"gui",title:"子代理会话"}});
  test("后台命令目录按原进程显示，停止后回读并保留父聊天",async({page})=>{
    const parent=host.original.thread_id!;
    const command={processId:"root-process",itemId:"native-tool-item",command:"sleep 15",cwd:host.folder,cpuPercent:1.3};
    await atomicJson(path.join(host.folder,"control.json"),{background_commands:{[parent]:[command]}});
    const summary=page.getByRole("button",{name:"1 条后台命令",exact:true});
    await summary.focus();
    await summary.press("ArrowDown");
    const group=page.getByRole("group",{name:"后台命令",exact:true});
    const row=group.getByRole("button",{name:/sleep 15.*运行中/});
    await expect(row).toBeFocused();
    await row.press("Enter");
    await expect(group.getByText("CPU 1.3%")).toBeVisible();
    await group.getByRole("button",{name:"停止命令",exact:true}).click();
    await expect(group.getByRole("status")).toHaveText("后台命令已停止。");
    expect((await host.wire()).filter(row=>row.method==="thread/backgroundTerminals/terminate").map(row=>row.params))
      .toEqual([{threadId:parent,processId:"root-process"}]);
    await group.getByRole("button",{name:/sleep 15.*已退出/}).press("Escape");
    await expect(group).toHaveCount(0);
    expect((await host.sessions.get(host.work)).snapshot(false).thread_id).toBe(parent);
  });
  test("短窗消息刻度限制高度并保留所有问题",async({page})=>{
    await page.setViewportSize({width:1250,height:800});
    await page.addStyleTag({content:".agent-chat-transcript{flex:0 0 140px!important}"});
    const events=Array.from({length:15},(_,i)=>({method:"item/completed",params:{turnId:"rail-"+i,item:{id:"question-"+i,type:"userMessage",content:[{type:"text",text:"问题"+i}]}}}));
    await atomicJson(path.join(host.folder,"control.json"),{action:"worker-events",events});
    const rail=page.getByRole("toolbar",{name:"你的消息"});
    const ticks=rail.getByRole("button");
    await expect(ticks).toHaveCount(8);
    expect((await rail.boundingBox())!.height).toBeLessThanOrEqual(98);
    await ticks.first().press("End");await expect(ticks.last()).toBeFocused();
    await page.keyboard.press("Alt+ArrowDown");
    const list=page.getByRole("dialog",{name:"你的消息列表"});
    await expect(list.getByRole("button")).toHaveCount(15);
    expect((await list.boundingBox())!.height).toBeLessThanOrEqual(140);
    await page.keyboard.press("Escape");await expect(ticks.last()).toBeFocused();
  });
  test("底部按住正文时保留阅读位置，回到最新后继续跟随",async({page})=>{
    const transcript=page.getByRole("region",{name:"会话记录"});
    const append=(id:string)=>atomicJson(path.join(host.folder,"control.json"),{action:"worker-events",events:[{method:"item/completed",params:{item:{id,type:"agentMessage",text:"长回复。\n\n".repeat(45)+id}}}]});
    const gap=()=>transcript.evaluate(node=>node.scrollHeight-node.scrollTop-node.clientHeight);
    await append("第一段末尾");
    const last=transcript.getByText("第一段末尾",{exact:true});
    await expect(last).toBeInViewport();
    await last.hover();
    const top=await transcript.evaluate(node=>node.scrollTop);
    expect(top).toBeGreaterThan(0);
    await page.mouse.down();
    await append("第二段末尾");
    const latest=page.getByRole("button",{name:/回到最新/});
    await expect(latest).toBeVisible();
    expect(await transcript.evaluate(node=>node.scrollTop)).toBe(top);
    await page.mouse.up();
    await transcript.evaluate(async node=>{
      node.scrollTop=0;
      await new Promise(resolve=>requestAnimationFrame(resolve));
      node.scrollTop=node.scrollHeight;
      await new Promise(resolve=>requestAnimationFrame(resolve));
    });
    await expect(latest).toBeVisible();await latest.click();
    await expect(transcript.getByText("第二段末尾",{exact:true})).toBeInViewport();
    await append("第三段末尾");
    await expect(transcript.getByText("第三段末尾",{exact:true})).toBeInViewport();
    await expect.poll(gap).toBeLessThan(2);
  });
  test("计划和任务展示目标，失败的多段修改保留原输入和拟议差异",async({page})=>{
    const changes={TargetFile:"章节.md",ReplacementChunks:[{TargetContent:"清晨",ReplacementContent:"傍晚"},{TargetContent:"北",ReplacementContent:"南"}]};
    const items=[{tool:"manage_task",arguments:{TaskId:"稿/校对"}},{tool:"schedule",arguments:{Prompt:"整理全稿"}},
      {tool:"update_steps",arguments:{steps:JSON.stringify([{title:"待办"},{title:"分场",status:"in_progress"}])}},
      {tool:"multi_replace_file_content",arguments:changes,status:"failed",error:{message:"修改失败"}}];
    const events=items.map(item=>({method:"item/completed",params:{turnId:"plan",item:{type:"dynamicToolCall",id:item.tool,status:"completed",...item}}}));
    await atomicJson(path.join(host.folder,"control.json"),{action:"worker-events",events});
    await page.locator(".agent-chat-tool-run-toggle").last().click();
    await expect(page.locator(".agent-chat-tool-title")).toHaveText(["任务 校对","已预约 整理全稿","已更新计划 分场","修改 章节.md"]);
    const edit=page.locator('[data-tool="multi_replace_file_content"]');
    await expect(edit.getByRole("alert")).toHaveText("修改失败");
    await edit.locator("summary").click();
    await expect(edit.locator(".tool-diff strong")).toHaveText("拟议修改 章节.md");
    await expect(edit.locator('.tool-diff [data-sign="+"]')).toHaveText(["+傍晚","+南"]);
    await expect(edit.locator("details > div pre").first()).toHaveText(JSON.stringify(changes));
  });
  test("跨轮同号工具独立展开，读取与混合调用分组保留失败",async({page})=>{
    const events=["one","two"].flatMap(turnId=>["read_file",turnId==="one"?"view_file":"read_file_extra"].map((tool,index)=>({
      method:"item/completed",params:{turnId,item:{type:"dynamicToolCall",tool,id:String(index),status:index?"failed":"completed",arguments:{path:turnId+".md"}}}
    })));
    await atomicJson(path.join(host.folder,"control.json"),{action:"worker-events",events});
    const groups=page.locator(".agent-chat-tool-run-toggle");
    await expect(groups).toHaveCount(2);
    await expect(groups.first()).toContainText("文件读取 2 次");
    await expect(groups.first()).toContainText("1 次失败");
    await expect(groups.last()).toContainText("2 个工具");
    await groups.last().click();
    await expect(page.locator(".agent-chat-tool-run-members")).toHaveCount(1);
    await expect(page.locator(".agent-chat-tool-run-members")).toContainText("two.md");
    const expanded=groups.nth(1);
    await expanded.focus();
    const panel=await expanded.getAttribute("aria-controls");
    const update=(turnId:string,id:string,path:string)=>({method:"item/completed",params:{turnId,item:{type:"dynamicToolCall",tool:"read_file",id,status:"completed",arguments:{path}}}});
    const publish=(...events:ReturnType<typeof update>[])=>atomicJson(path.join(host.folder,"control.json"),{action:"worker-events",events});
    await publish(update("two","2","追加.md"));
    await expect(page.locator(".agent-chat-tool-run-members")).toContainText("追加.md");
    await publish(update("three","0","第三轮.md"),update("two","2","原调用回执.md"));
    await expect(page.locator(".agent-chat-tool-run-members")).toContainText("原调用回执.md");
    await expect(groups).toHaveCount(2);
    await expect(expanded).toHaveAttribute("aria-controls",panel!);
    await expect(expanded).toBeFocused();
    await expect(expanded).toContainText("3 个工具");
    await page.getByRole("button",{name:/回到最新/}).click();
    await expect(groups).toHaveCount(3);
    await expect(expanded).toHaveAttribute("aria-expanded","true");
    await expect(groups.last()).toHaveAttribute("aria-expanded","false");
    await expect(page.locator(".agent-chat-tool-run-members")).toContainText("原调用回执.md");
    const keys=await page.locator("[data-entry]").evaluateAll(nodes=>nodes.map(node=>node.getAttribute("data-entry")));
    expect(new Set(keys).size).toBe(keys.length);
  });
  test("文件修改展开后标记中文变化并保留原始输入",async({page})=>{
    const diff="@@ -1 +1 @@\n-清晨出发\n\\ No newline at end of file\n+傍晚出发\n\\ No newline at end of file\n";
    const code="@@ -1,2 +1,2 @@\n-const a = 1\n-const b = 2\n+const a = 3\n+const b = 4\n";
    const item={id:"file-preview",type:"fileChange",status:"completed",changes:[{path:"章节.md",diff},{path:"values.ts",diff:code}]};
    await atomicJson(path.join(host.folder,"control.json"),{action:"worker-events",worker_threads:{},events:[{method:"item/completed",params:{item}}]});
    await page.locator(".agent-chat-tool-run-toggle").last().click();
    const tool=page.locator('[data-tool="file-preview"]');
    await tool.locator("summary").click();
    await expect(tool.locator(".tool-diff mark")).toHaveText(["清晨","傍晚","1","2","3","4"]);
    const keywords=tool.locator(".tool-diff .tok-keyword");
    await expect(keywords).toHaveCount(4);
    expect(await keywords.first().evaluate(node=>getComputedStyle(node).color!==getComputedStyle(node.parentElement!).color)).toBe(true);
    await expect(tool.getByText("文件末尾无换行",{exact:true})).toHaveCount(2);
    await expect(tool.locator("details > div pre").first()).toContainText(JSON.stringify(item.changes));
    const colors=await tool.locator(".tool-diff mark").evaluateAll(nodes=>nodes.map(node=>getComputedStyle(node).backgroundColor));
    expect(colors[0]).not.toBe(colors[1]);
  });
  test("原协议状态驱动摘要，窄窗可悬停展开及键盘恢复焦点", async ({page}) => {
    await page.setViewportSize({width:440,height:720});
    const collapse = page.getByRole("button", { name: "折叠左侧栏", exact: true });
    if (await collapse.isVisible()) await collapse.click();
    const parent = host.original.thread_id;
    const control = path.join(host.folder,"control.json");
    const item = {
      id:"spawn-original", type:"collabAgentToolCall", senderThreadId:parent, tool:"spawnAgent", status:"completed",
      receiverThreadIds:["child-novel"], agentsStates:{"child-novel":{status:"running"}},
      prompt:"核对第一章", model:"gpt-6.1-sol", reasoningEffort:"high",
    };
    const turn = (id:string,text:string)=>({id,itemsView:"full",status:id==="newest"?"inProgress":"completed",items:[
      ...(id==="newest"?[{id:"command",type:"commandExecution",status:"completed",command:"读取原执行记录",aggregatedOutput:"原命令回执"}]:[]),
      {id:"reply",type:"agentMessage",text},
    ]});
    const worker_threads={"child-novel":{
      thread:{id:"child-novel",source:{subAgent:{thread_spawn:{parent_thread_id:parent}}}},
      pages:{latest:{data:[turn("newest","**第一章已核对**")],nextCursor:"original-page-2"},
        "original-page-2":{data:[turn("earlier","较早的独立记录")],nextCursor:null}},
    }};
    await atomicJson(control,{action:"worker-events",worker_threads,record_answers:true,events:[{method:"item/completed",params:{item}}]});
    const summary=page.getByRole("button",{name:"1 个正在运行，1 个子代理",exact:true});
    const roster=page.getByRole("region",{name:"子代理",exact:true});
    const composer=page.getByRole("textbox",{name:"发送给 Agent",exact:true});
    await expect(summary).toBeVisible();
    await composer.focus();
    await summary.hover();
    await expect(roster).toBeVisible();
    const worker = roster.getByRole("button",{name:/核对第一章.*运行中/});
    await worker.hover();
    await expect(roster).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(roster).toHaveCount(0);
    await expect(composer).toBeFocused();
    expect((await host.wire()).filter(row=>row.method==="turn/interrupt")).toHaveLength(0);

    await composer.hover();
    await summary.hover();
    await expect(roster).toBeVisible();
    await summary.click();
    await composer.hover();
    await page.waitForTimeout(300);
    await expect(roster).toBeVisible();
    await summary.click();
    await expect(roster).toHaveCount(0);

    await composer.hover();
    await summary.click();
    await expect(roster).toBeVisible();
    await composer.click();
    await expect(roster).toHaveCount(0);
    await summary.focus();
    await summary.press("ArrowDown");
    await expect(worker).toBeFocused();
    await composer.hover();
    await expect(worker).toBeFocused();
    await composer.focus();
    await expect(roster).toHaveCount(0);
    await summary.press("ArrowDown");
    await worker.press("Enter");
    await expect(roster).toContainText("gpt-6.1-sol high");
    await expect(roster).toContainText("child-novel");
    await worker.press("Escape");
    await expect(summary).toBeFocused();
    await expect(roster).toHaveCount(0);
    await summary.press("ArrowDown");
    await worker.press("Enter");
    await roster.getByRole("button",{name:"打开记录",exact:true}).click();
    const sheet=page.getByRole("dialog",{name:"核对第一章"});
    await expect(sheet).toBeFocused();
    await expect(sheet.locator("strong")).toHaveText("第一章已核对");
    await expect(page.locator(".agent-chat-underlay[inert]")).toHaveCount(1);
    await expect(page.getByRole("textbox",{name:"发送给 Agent",exact:true})).toHaveCount(0);
    await sheet.getByRole("button",{name:"已运行 1 条命令"}).click();
    await sheet.locator("summary").filter({hasText:"读取原执行记录"}).click();
    await expect(sheet.getByText("原命令回执",{exact:true})).toBeVisible();
    await sheet.getByRole("button",{name:"加载更早记录"}).click();
    await expect(sheet.locator("article")).toHaveText(["较早的独立记录","第一章已核对"]);
    await atomicJson(control,{action:"worker-events",worker_threads,record_answers:true,requests:[
      {id:701,method:"item/tool/requestUserInput",params:{threadId:"child-novel",turnId:"newest",itemId:"original-prompt",questions:[{id:"chapter",header:"请补充分章依据",question:"写下所在章节。",options:[]}]}},
    ]});
    const field=sheet.getByRole("textbox",{name:"请补充分章依据"});
    await field.fill("第几章原稿");
    await field.evaluate((input:HTMLInputElement)=>{
      input.setSelectionRange(1,2);
      const clipboardData=new DataTransfer();clipboardData.setData("text/plain","一\u200b");
      input.dispatchEvent(new ClipboardEvent("paste",{clipboardData,bubbles:true,cancelable:true}));
    });
    await expect(sheet.getByText(/粘贴内容中有隐藏字符/)).toBeVisible();
    await field.press("Escape");
    const waiting=page.getByRole("button",{name:"1 个待答复，1 个子代理",exact:true});
    await expect(waiting).toBeFocused();
    await waiting.press("ArrowDown");
    await roster.getByRole("button",{name:/核对第一章.*待答复/}).click();
    await roster.getByRole("button",{name:"打开记录",exact:true}).click();
    await expect(field).toHaveValue("第一章原稿");
    await sheet.getByRole("button",{name:"提交答复",exact:true}).click();
    await expect(field).toHaveCount(0);
    expect((await host.wire()).filter(row=>row.kind==="native-answer")).toEqual([{kind:"native-answer",id:701,result:{answers:{chapter:{answers:["第一章原稿"]}}}}]);
    await sheet.getByRole("button",{name:"停止子代理",exact:true}).click();
    await expect(sheet.getByRole("status").filter({hasText:"已停止原子代理轮次。"})).toBeVisible();
    expect((await host.wire()).filter(row=>row.method==="turn/interrupt").map(row=>row.params))
      .toEqual([{threadId:"child-novel",turnId:"newest"}]);
    await sheet.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(summary).toBeFocused();
    await atomicJson(control,{action:"worker-events",worker_threads,events:[{method:"item/completed",params:{item:{
      ...item,id:"wait-original",tool:"wait",agentsStates:{"child-novel":{status:"errored",message:"原执行端返回原因"}},
    }}}]});
    await page.getByRole("button",{name:"1 个失败，1 个子代理",exact:true}).click();
    await roster.getByRole("button",{name:/核对第一章.*失败/}).click();
    await expect(roster).toContainText("原执行端返回原因");
    const bounds=await roster.boundingBox();
    expect(bounds!.x+bounds!.width).toBeLessThanOrEqual(440);

    const failed=page.getByRole("button",{name:"1 个失败，1 个子代理",exact:true});
    await failed.click();
    const transcript=page.getByRole("region",{name:"会话记录"});
    const message=(id:string,text:string)=>({method:"item/completed",params:{item:{id,type:"agentMessage",text}}});
    await atomicJson(control,{action:"worker-events",events:[message("long-message","可向上阅读的对话。\n\n".repeat(60))]});
    await expect.poll(()=>transcript.evaluate(node=>node.scrollHeight-node.clientHeight)).toBeGreaterThan(48);
    await transcript.evaluate(node=>{node.scrollTop=0;});
    await expect.poll(()=>transcript.evaluate(node=>node.scrollTop)).toBe(0);
    await transcript.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await atomicJson(control,{action:"worker-events",events:[message("new-message","最新记录")]});
    const latest=page.getByRole("button",{name:/回到最新/});
    await expect(latest).toBeVisible();
    await composer.hover();
    await failed.hover({position:{x:12,y:12}});
    await expect(roster).toBeVisible();
    await latest.hover();
    await page.waitForTimeout(300);
    await expect(roster).toBeVisible();
    await composer.hover();
    await expect(roster).toHaveCount(0);
    await failed.hover({position:{x:12,y:12}});
    await expect(roster).toBeVisible();
    await latest.click();
    await expect(latest).toHaveCount(0);
    await expect(roster).toHaveCount(0);
  });
});

test("会话选择迟到后保留后来移到文稿标签的键盘焦点",async({page})=>{
  await openDocument(page);const chapter=page.locator('.agent-content-tabs [role="tab"]').first();
  host.delaySelect(host.original.session_id!);
  try{
    await sessionTab(page).focus();await sessionTab(page).press("Enter");await expect.poll(()=>host.selectionPending()).toBe(true);
    await sessionTab(page).press("End");await expect(chapter).toBeFocused();
  }finally{host.releaseSelect();}
  await expect(sessionTab(page)).toHaveAttribute("aria-selected","true");
  // 等待真实选择回执与布局聚焦完成后，焦点仍归后来的键盘操作。
  await expect(terminal(page)).toBeVisible();await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  await expect(chapter).toBeFocused();expect((await host.sessions.get(host.work)).snapshot().terminal_connected).toBe(true);
});

test("最后TUI标签关闭后显示仍打开的文稿，编辑器与未保存文字保持",async({page})=>{
  const editor=await openDocument(page);await editor.press("End");await editor.pressSequentially("关闭会话仍保留的稿件🌿");
  const handle=await editor.elementHandle();await sessionTab(page).click();await closeSession(page);
  await expect(editor).toBeVisible();await expect(editor).toContainText("关闭会话仍保留的稿件🌿");expect(await handle!.evaluate(node=>node.isConnected)).toBe(true);
  await expect(page.getByText("打开会话继续",{exact:true})).toBeHidden();expect((await host.sessions.get(host.work)).snapshot().terminal_connected).toBe(true);
});

test("原标签选择回执在途时关闭排在其后，迟到选择不重新打开标签",async({page})=>{
  const editor=await openDocument(page);await editor.press("End");await editor.pressSequentially("快速切换仍保留的稿件");const handle=await editor.elementHandle();
  host.delaySelect(host.original.session_id!);const before=host.calls.filter(row=>row.method==="agentSession"&&row.args[0]==="view_release").length;
  try{
    await sessionTab(page).click();await expect.poll(()=>host.selectionPending()).toBe(true);await page.getByRole("button",{name:"关闭标签 原终端",exact:true}).click();
    expect(host.calls.filter(row=>row.method==="agentSession"&&row.args[0]==="view_release")).toHaveLength(before);
  }finally{host.releaseSelect();}
  await expect(page.locator('.execution-tab [role="tab"]')).toHaveCount(0);await expect(editor).toBeVisible();await expect(editor).toContainText("快速切换仍保留的稿件");expect(await handle!.evaluate(node=>node.isConnected)).toBe(true);
  await expect(page.getByRole("status",{name:"操作反馈"})).not.toContainText("旧请求未发送");expect((await host.sessions.get(host.work)).snapshot().terminal_connected).toBe(true);
});

test("停止原TUI后关闭标签，从空工作面一次重开即连接",async({page})=>{
  const original=await host.sessions.get(host.work);await original.stop();await closeSession(page);
  await page.getByRole("button",{name:"重新打开 原终端",exact:true}).click();
  await expect(sessionTab(page)).toHaveAttribute("aria-selected","true");await expect.poll(()=>original.snapshot().terminal_connected).toBe(true);await expect(terminal(page)).toBeFocused();
});

test("尺寸回执迟到且原视图已关闭时不报输入失败，原PTY保持",async({page})=>{
  const original=await host.sessions.get(host.work);host.delayResize();
  const isResizeFailure = (row: (typeof host.calls)[number]) =>
    row.method==="failed:agentSession"&&row.args[0]?.[0]==="terminal_resize";
  const failedBefore = host.calls.filter(isResizeFailure).length;
  try{
    await page.setViewportSize({width:1200,height:760});
    await expect.poll(()=>host.resizePending()).toBeGreaterThan(0);
    const request = host.calls.findLast(row=>row.method==="agentSession"&&row.args[0]==="terminal_resize")!;
    const pending = host.resizePending();
    await page.evaluate(input=>{
      void window.hetuDesktop.agentSession("terminal_resize",input).catch(()=>{});
    },request.args[1]);
    await expect.poll(()=>host.resizePending()).toBeGreaterThan(pending);
    const before=host.calls.filter(row=>row.method==="agentSession"&&row.args[0]==="view_release").length;await closeSession(page);
    await expect.poll(()=>host.calls.filter(row=>row.method==="agentSession"&&row.args[0]==="view_release").length).toBeGreaterThan(before);
  }finally{host.releaseResize();}
  await expect.poll(()=>host.calls.filter(isResizeFailure).length-failedBefore).toBeGreaterThanOrEqual(2);
  await expect(page.getByRole("status",{name:"操作反馈"})).not.toContainText("旧请求未发送");expect(original.snapshot().terminal_connected).toBe(true);
});

test("新建面板取消后保留文稿和输入焦点",async({page})=>{
  const editor=await openDocument(page);await editor.focus();await page.getByRole("button",{name:"新建会话",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"创建会话",exact:true});await expect(dialog).toBeVisible();await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);await expect(editor).toBeVisible();await expect(editor).toBeFocused();
});

test("快捷键重开停止的原会话，保留草稿且不创建替代会话",async({page})=>{
  const original=await host.sessions.get(host.work);await original.updateDraft("原终端未发送稿");await original.stop();await closeSession(page);
  await page.keyboard.press((process.platform==="darwin"?"Meta":"Control")+"+Shift+t");
  await expect.poll(()=>original.snapshot().terminal_connected).toBe(true);await expect(sessionTab(page)).toHaveAttribute("aria-selected","true");expect((await host.sessions.list(host.work))).toHaveLength(1);expect(original.snapshot().draft).toBe("原终端未发送稿");
});

test("关闭TUI视图后侧栏重开保持同一PTY，旧视图请求拒绝",async({page})=>{
  await terminal(page).focus();await page.keyboard.type("export HETU_REOPEN_VALUE=original_pty\n");
  await expect.poll(async()=>(await host.sessions.get(host.work)).snapshot().terminal_replay).toContain("original_pty");
  const binding=host.calls.filter(row=>row.method==="agentSession"&&row.args[0]==="select").at(-1)!.args[1];
  const generation=(await host.sessions.get(host.work)).snapshot().generation;
  await closeSession(page);
  const rejected=await page.evaluate(async input=>{try{await window.hetuDesktop.agentSession("terminal_input",{...input,data:"echo SHOULD_NOT_RUN\n"});return "accepted";}catch(error){return (error as Error).message;}},{...binding,generation});
  expect(rejected).toContain("旧请求未发送");
  await page.locator('.execution-nav-session[data-session-id="'+host.original.session_id+'"]').click();
  await expect(terminal(page)).toBeFocused();await page.keyboard.type("printf 'KEPT=%s' \"$HETU_REOPEN_VALUE\"\n");
  await expect.poll(async()=>(await host.sessions.get(host.work)).snapshot().terminal_replay).toContain("KEPT=original_pty");
  expect((await host.sessions.get(host.work)).snapshot().generation).toBe(generation);expect((await host.sessions.list(host.work))).toHaveLength(1);
});

test("关闭最后TUI后重载保持关闭，重开才连接原执行端",async({page})=>{
  const original=await host.sessions.get(host.work);await closeSession(page);await original.stop();
  const offset=host.calls.length;await page.reload();
  await expect(page.getByRole("button",{name:"重新打开 原终端",exact:true})).toBeVisible();await expect(page.locator('.execution-tab [role="tab"]')).toHaveCount(0);
  expect(original.snapshot().terminal_connected).toBe(false);expect(host.calls.slice(offset).some(row=>row.method==="agentSession"&&["view_bind","start"].includes(row.args[0]))).toBe(false);
  await page.getByRole("button",{name:"重新打开 原终端",exact:true}).click();await expect.poll(()=>original.snapshot().terminal_connected).toBe(true);await expect(terminal(page)).toBeFocused();
});

test("关闭仍在前台的文稿与最后文稿，未保存稿可取消和恢复",async({page})=>{
  const editor=await openDocument(page);await editor.press("End");await editor.pressSequentially("等待作者选择的恢复稿");
  await closeSession(page);await expect(editor).toBeVisible();
  await editor.press((process.platform==="darwin"?"Meta":"Control")+"+w");const dialog=page.getByRole("dialog",{name:"关闭文稿",exact:true});await expect(dialog).toBeVisible();
  await dialog.getByRole("button",{name:"取消",exact:true}).click();await expect(editor).toContainText("等待作者选择的恢复稿");
  await editor.press((process.platform==="darwin"?"Meta":"Control")+"+w");await dialog.getByRole("button",{name:"保留恢复稿",exact:true}).click();
  await expect(page.getByText("打开会话继续",{exact:true})).toBeVisible();
  await page.keyboard.press((process.platform==="darwin"?"Meta":"Control")+"+Shift+t");await expect(page.getByRole("button",{name:"恢复编辑",exact:true})).toBeVisible();
  await page.getByRole("button",{name:"恢复编辑",exact:true}).click();await expect(editor).toContainText("等待作者选择的恢复稿");
});

test("关闭标签的选择失败和连接失败保留原恢复入口，重试不新建",async({page})=>{
  const original=await host.sessions.get(host.work);await original.stop();await closeSession(page);
  host.failSelect(true);await page.getByRole("button",{name:"重新打开 原终端",exact:true}).click();await expect(page.getByRole("status",{name:"操作反馈"})).toContainText("原会话选择失败");
  await expect(page.locator('.execution-tab [role="tab"]')).toHaveCount(0);host.failSelect(false);host.failStart(true);
  await page.getByRole("button",{name:"重新打开 原终端",exact:true}).click();await expect(page.getByRole("status",{name:"操作反馈"})).toContainText("原执行端暂时无法连接");
  host.failStart(false);await page.getByRole("button",{name:"重新打开 原终端",exact:true}).click();await expect(terminal(page)).toBeFocused();expect((await host.sessions.list(host.work))).toHaveLength(1);
});

test("多个未保存文稿在关闭全部会话后保留，保存仍由Core回读",async({page})=>{
  const first=await openDocument(page);await first.press("End");await first.pressSequentially("第一份未保存稿");const firstNode=await first.elementHandle();
  const created=await host.read("hetu.documents.create",{kind:"novel_chapter",title:"第二章 归航",source_format:"markdown",content:"第二份原稿。",operation_key:"second-document"});expect(created.status).toBe("succeeded");
  await page.getByRole("button",{name:"刷新作品目录",exact:true}).click();await page.evaluate(id=>(window as any).sessionFixture.openDocument(id),created.data.document.document_id);
  const second=page.locator('.agent-content-document:visible .cm-content');await expect(second).toContainText("第二份原稿");await second.press("End");await second.pressSequentially("第二份未保存稿");
  await sessionTab(page).click();await sessionTab(page).click({button:"right"});await page.getByRole("menuitem",{name:"关闭所有会话标签",exact:true}).click();
  await expect(second).toContainText("第二份未保存稿");await expect(page.locator('.agent-content-tabs [role="tab"]')).toHaveCount(2);expect(await firstNode!.evaluate(node=>node.isConnected)).toBe(true);
  await page.getByRole("button",{name:"保存修订",exact:true}).click();await expect(page.getByText("修订已保存",{exact:true})).toBeVisible();
  const saved=await host.read("hetu.documents.get",{document_id:created.data.document.document_id});expect(saved.data.content).toContain("第二份未保存稿");
  await page.locator('.agent-content-tabs [role="tab"]').first().click();await expect(first).toContainText("第一份未保存稿");
});

test("混合标签右键按窗格顺序关闭，脏稿取消后仍能保留并恢复",async({page})=>{
  const original=await host.sessions.get(host.work);
  const reopen=(process.platform==="darwin"?"Meta":"Control")+"+Shift+t";
  const editor=await openDocument(page);
  await editor.press("End");
  await editor.pressSequentially("右侧未保存稿");
  const preview=page.locator('.agent-content-tabs [role="tab"]');
  await sessionTab(page).press("Shift+F10");
  await expect(page.getByRole("menuitem",{name:"关闭左侧标签",exact:true})).toBeDisabled();
  const bulkConfirm=page.getByRole("dialog",{name:"关闭右侧标签？",exact:true});
  await page.getByRole("menuitem",{name:"关闭右侧标签",exact:true}).click();
  await expect(bulkConfirm.getByRole("button",{name:"取消",exact:true})).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(bulkConfirm).toHaveCount(0);
  await expect(sessionTab(page)).toBeFocused();
  await expect(editor).toContainText("右侧未保存稿");
  await sessionTab(page).press("Shift+F10");
  await page.getByRole("menuitem",{name:"关闭右侧标签",exact:true}).click();
  await bulkConfirm.getByRole("button",{name:"关闭标签",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"关闭文稿",exact:true});
  await dialog.getByRole("button",{name:"取消",exact:true}).click();
  await expect(editor).toContainText("右侧未保存稿");
  await expect(sessionTab(page)).toHaveCount(1);
  await sessionTab(page).click({button:"right"});
  await page.getByRole("menuitem",{name:"关闭右侧标签",exact:true}).click(); await page.getByRole("dialog",{name:"关闭右侧标签？",exact:true}).getByRole("button",{name:"关闭标签",exact:true}).click();
  await dialog.getByRole("button",{name:"保留恢复稿",exact:true}).click();
  await expect(preview).toHaveCount(0);
  await expect(terminal(page)).toBeFocused();
  await page.keyboard.press(reopen);
  await page.getByRole("button",{name:"恢复编辑",exact:true}).click();
  await expect(editor).toContainText("右侧未保存稿");
  await preview.click({button:"right"});
  await page.getByRole("menuitem",{name:"关闭左侧标签",exact:true}).click(); await page.getByRole("dialog",{name:"关闭左侧标签？",exact:true}).getByRole("button",{name:"关闭标签",exact:true}).click();
  await expect(sessionTab(page)).toHaveCount(0);
  await expect(preview).toBeFocused();
  await expect(editor).toContainText("右侧未保存稿");
  await page.keyboard.press(reopen);
  await expect(sessionTab(page)).toHaveAttribute("aria-selected","true");
  expect((await host.sessions.get(host.work)).snapshot().session_id).toBe(original.snapshot().session_id);
  expect(original.snapshot().terminal_connected).toBe(true);
});

test("批量关闭仅作用于打开确认时选中的标签", async ({page})=>{
  const first=await openDocument(page);
  await expect(first).toBeVisible();
  const firstTab=page.locator('.agent-content-tabs [role="tab"]').first();
  await firstTab.dblclick();
  const created=await host.read("hetu.documents.create",{kind:"novel_chapter",title:"确认期间打开的文稿",source_format:"markdown",content:"最新打开的原文。",operation_key:"bulk-confirm-new-tab"});
  expect(created.status).toBe("succeeded");
  await page.getByRole("button",{name:"刷新作品目录",exact:true}).click();
  await sessionTab(page).press("Shift+F10");
  await page.getByRole("menuitem",{name:"关闭右侧标签",exact:true}).click();
  const confirm=page.getByRole("dialog",{name:"关闭右侧标签？",exact:true});
  await expect(confirm).toBeVisible();
  await page.evaluate(id=>(window as any).sessionFixture.openDocument(id),created.data.document.document_id);
  const added=page.locator('.agent-content-tabs [role="tab"]').filter({hasText:"确认期间打开的文稿"});
  await expect(added).toHaveAttribute("aria-selected","true");
  await confirm.getByRole("button",{name:"关闭标签",exact:true}).click();
  await expect(page.locator('.agent-content-tabs [role="tab"]')).toHaveCount(1);
  await expect(added).toHaveAttribute("aria-selected","true");
  await added.press("Shift+F10");
  await page.getByRole("menuitem",{name:"关闭所有预览",exact:true}).click();
  await page.getByRole("dialog",{name:"关闭所有预览？",exact:true}).getByRole("button",{name:"关闭标签",exact:true}).click();
  await expect(added).toHaveCount(0);
  await expect(terminal(page)).toBeFocused();
});

test("关闭其他标签跨会话和预览，固定会话保护且选择失败保留整批标签",async({page})=>{
  const pinned=await host.sessions.get(host.work);
  await sessionTab(page).click({button:"right"});
  await page.getByRole("menuitem",{name:"固定标签",exact:true}).click();
  await page.getByRole("button",{name:"新建会话",exact:true}).click();
  const creation=page.getByRole("dialog",{name:"创建会话",exact:true});
  await creation.getByRole("textbox",{name:"会话名称",exact:true}).fill("当前普通终端");
  await creation.getByRole("button",{name:"创建",exact:true}).click();
  await expect(creation).toHaveCount(0);
  const regular=page.getByRole("tab",{name:"当前普通终端",exact:true});
  await expect(regular).toHaveAttribute("aria-selected","true");
  const first=await openDocument(page);
  await first.press("End");
  await first.pressSequentially("应先保留的文稿");
  const firstTab=page.locator('.agent-content-tabs [role="tab"]').first();
  const created=await host.read("hetu.documents.create",{kind:"novel_chapter",title:"保留的第二章",source_format:"markdown",content:"第二章原文",operation_key:"bulk-close-second"});
  expect(created.status).toBe("succeeded");
  await page.getByRole("button",{name:"刷新作品目录",exact:true}).click();
  await page.evaluate(id=>(window as any).sessionFixture.openDocument(id),created.data.document.document_id);
  const kept=page.getByRole("tab",{name:"保留的第二章",exact:true});
  await expect(kept).toHaveAttribute("aria-selected","true");
  await kept.click({button:"right"});
  await page.getByRole("menuitem",{name:"关闭其他标签",exact:true}).click(); await page.getByRole("dialog",{name:"关闭其他标签？",exact:true}).getByRole("button",{name:"关闭标签",exact:true}).click();
  const confirm=page.getByRole("dialog",{name:"关闭文稿",exact:true});
  await confirm.getByRole("button",{name:"取消",exact:true}).click();
  await expect(regular).toBeVisible();
  await expect(page.locator('.agent-content-tabs [role="tab"]')).toHaveCount(2);
  await kept.click({button:"right"});
  await page.getByRole("menuitem",{name:"关闭其他标签",exact:true}).click(); await page.getByRole("dialog",{name:"关闭其他标签？",exact:true}).getByRole("button",{name:"关闭标签",exact:true}).click();
  host.failSelect(true);
  await confirm.getByRole("button",{name:"保留恢复稿",exact:true}).click();
  await expect(confirm.getByRole("alert")).toContainText("原会话选择失败");
  await expect(regular).toBeVisible();
  await expect(firstTab).toBeVisible();
  host.failSelect(false);
  await confirm.getByRole("button",{name:"保留恢复稿",exact:true}).click();
  await expect(confirm).toHaveCount(0);
  await expect(regular).toHaveCount(0);
  await expect(page.locator('.agent-content-tabs [role="tab"]')).toHaveCount(1);
  await expect(kept).toBeFocused();
  await expect(page.locator('.execution-tab[data-pinned="true"]')).toHaveCount(1);
  expect(pinned.snapshot().terminal_connected).toBe(true);
});

test("终端文件定位只读所选文件并恢复焦点",async({page})=>{
  const source=await host.sessions.get(host.work);
  const screen=page.locator(".codex-terminal");
  await expect(screen).toHaveAttribute("data-terminal-input-ready","true");
  await source.terminalInput("printf '\\033[2J\\033[Hdemo.md#L2C2\\nfile:///tmp/my%%20draft.md#L3C4\\n(file:///tmp/draft(2).md:2:3)\\n'; read line\r",source.snapshot(false).generation!);
  await expect(screen.locator(".xterm-accessibility-tree > div").first()).toContainText("demo.md#L2C2");
  const location=screen.locator(".xterm-screen");
  await location.hover({position:{x:24,y:8}});
  await expect(location).toHaveClass(/xterm-cursor-pointer/);
  await location.click({position:{x:24,y:8}});
  const dialog=page.getByRole("dialog",{name:"终端文件定位"});
  const select=dialog.locator('input[type="file"]');
  await select.evaluate((input:HTMLInputElement)=>{
    const old=new File(["旧稿\n旧稿"],"demo.md");
    const data=new DataTransfer();data.items.add(old);input.files=data.files;
    const pending=new Promise<ArrayBuffer>(resolve=>{
      (window as any).finishOldPreview=()=>resolve(new TextEncoder().encode("旧稿\n旧稿").buffer);
    });
    input.files![0].arrayBuffer=()=>pending;
    input.dispatchEvent(new Event("change",{bubbles:true}));
  });
  await select.setInputFiles({name:"other.md",mimeType:"text/plain",buffer:Buffer.from("wrong")});
  await expect(dialog.getByRole("alert")).toContainText("demo.md");
  await page.evaluate(async()=>{(window as any).finishOldPreview();await new Promise(requestAnimationFrame);});
  await expect(dialog.getByRole("alert")).toContainText("demo.md");
  await expect(dialog.getByRole("textbox")).toHaveCount(0);
  await select.setInputFiles({name:"demo.md",mimeType:"text/plain",buffer:Buffer.from("第一行\r\n𠀀章")});
  const body=dialog.getByRole("textbox");
  await expect(body).toBeFocused();
  await expect(body).not.toBeEditable();
  expect(await body.evaluate((el:HTMLTextAreaElement)=>el.value.slice(el.selectionStart,el.selectionEnd))).toBe("章");
  await body.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(screen.locator(".xterm-helper-textarea")).toBeFocused();
  const rowHeight=await screen.locator(".xterm-accessibility-tree > div").first().evaluate(node=>node.getBoundingClientRect().height);
  const position={x:24,y:rowHeight+8};
  await location.hover({position});await expect(location).toHaveClass(/xterm-cursor-pointer/);
  await location.click({position});
  await expect(dialog).toContainText("my draft.md");await expect(dialog).toContainText("第 3 行，第 4 列");
  await expect(select).toBeVisible();await page.keyboard.press("Escape");
  const suffix={x:32,y:2*rowHeight+8};
  await location.hover({position:suffix});await expect(location).toHaveClass(/xterm-cursor-pointer/);
  await location.click({position:suffix});
  await expect(dialog).toContainText("draft(2).md");
  await select.setInputFiles({name:"draft(2).md",mimeType:"text/plain",buffer:Buffer.from("序章\n第一幕")});
  await expect(body).toBeFocused();
  expect(await body.evaluate((el:HTMLTextAreaElement)=>el.value.slice(el.selectionStart,el.selectionEnd))).toBe("幕");
  await body.press("Escape");
  await expect(screen.locator(".xterm-helper-textarea")).toBeFocused();
});

test("终端右键清屏后重开原会话只恢复保留行和新输出", async ({page}) => {
  const source = await host.sessions.get(host.work);
  if (!("terminalClear" in source) || !("terminalRecovery" in source)) throw Error("原 Shell 不可用。");
  const original = source.snapshot(false);
  const generation = original.generation!;
  const screen = page.locator(".codex-terminal");
  const rows = screen.locator(".xterm-accessibility-tree");
  await expect(screen).toHaveAttribute("data-terminal-input-ready", "true");
  await source.terminalInput("printf '\\nCLEAR-OLD-%s\\nCLEAR-KEEP-%s' row cursor; read line; printf ':AFTER-%s\\n' \"$line\"\r", generation);
  await expect(rows).toContainText("CLEAR-OLD-row");
  await expect(rows).toContainText("CLEAR-KEEP-cursor");
  const before = await source.terminalRecovery();
  await expect(Promise.resolve().then(() => source.terminalClear(generation - 1))).rejects.toThrow("原终端已变化");
  await screen.click({button: "right"});
  await page.getByRole("menuitem", {name: "清屏", exact: true}).click();
  await expect(rows).not.toContainText("CLEAR-OLD-row");
  await expect(rows).toContainText("CLEAR-KEEP-cursor");
  const cleared = await source.terminalRecovery();
  expect(cleared.terminal_output_end).toBe(before.terminal_output_end);
  expect(cleared.terminal_clear_sequence).toBeGreaterThan(before.terminal_sequence!);
  expect(cleared.terminal_checkpoint?.image.ansi).toContain("CLEAR-KEEP-cursor");
  expect(cleared.terminal_replay).toBe("");
  expect(cleared.terminal_observation).toEqual(before.terminal_observation);
  await source.terminalInput("continued\r", generation);
  await expect(rows).toContainText("AFTER-continued");
  await closeSession(page);
  await page.keyboard.press((process.platform === "darwin" ? "Meta" : "Control") + "+Shift+t");
  await expect(screen).toHaveAttribute("data-terminal-generation", String(generation));
  await expect(rows).toContainText("AFTER-continued");
  await expect(rows).not.toContainText("CLEAR-OLD-row");
  expect(source.snapshot(false).session_id).toBe(original.session_id);
});

test("终端复制上下文合并软折行，并读出正常屏和备用屏的可见文本", async ({page}) => {
  const source = await host.sessions.get(host.work);
  if (!("terminalRecovery" in source)) throw Error("原 Shell 不可用。");
  const generation = source.snapshot(false).generation!;
  const screen = page.locator(".codex-terminal:visible");
  const rows = screen.locator(".xterm-accessibility-tree");
  const menu = page.getByRole("menuitem", {name: "复制上下文", exact: true});
  await expect(screen).toHaveAttribute("data-terminal-input-ready", "true");
  await source.terminalInput!("printf '\\nCTX-%s-' wrap; printf '%0256d' 0; printf '%s\\n\\033]8;;%s%s\\033\\\\%s\\033]8;;\\033\\\\\\n\\033[?1049h\\033[HCTX-%s' END https://example.invalid /context 链接标题 alternate; read line; printf '\\033[?1049l\\nAFTER-%s\\n' \"$line\"\r", generation);
  await expect(rows).toContainText("CTX-alternate");
  const before = await source.terminalRecovery();
  await terminal(page).press("Shift+F10");
  await menu.click();
  const copy = () => host.calls.filter(row => row.method === "copy").at(-1)?.args[0];
  const expected = "CTX-wrap-" + "0".repeat(256) + "END\n链接标题\nCTX-alternate";
  await expect.poll(copy).toContain(expected);
  expect(copy()).not.toContain("https://example.invalid/context");
  expect(copy()).not.toContain("\x1b");
  await expect(terminal(page)).toBeFocused();
  const after = await source.terminalRecovery();
  expect(after.terminal_output_end).toBe(before.terminal_output_end);
  expect(after.generation).toBe(generation);
  await page.keyboard.type("continued");
  await page.keyboard.press("Enter");
  await expect(rows).toContainText("AFTER-continued");
});

test("终端菜单与键盘复制原选区，切换工作面后拒绝迟到的粘贴", async ({page}) => {
  const source = await host.sessions.get(host.work);
  const original = source.snapshot(false);
  const screen = page.locator(".codex-terminal:visible");
  const rows = screen.locator(".xterm-accessibility-tree");
  const input = terminal(page);
  await expect(screen).toHaveAttribute("data-terminal-input-ready", "true");
  await source.terminalInput!("printf '\\nSELECTED-%s\\n' original\r", original.generation!);
  await expect(rows).toContainText("SELECTED-original");
  await screen.click({button:"right"});
  await page.getByRole("menuitem",{name:"全选",exact:true}).click();
  await screen.click({button:"right"});
  await page.getByRole("menuitem",{name:"在作品中查找",exact:true}).click();
  const results=page.getByRole("dialog",{name:"在作品中查找"});
  await expect(results).toContainText("SELECTED-original");
  await results.getByRole("button",{name:"关闭作品查找"}).click();
  await expect(results).toHaveCount(0);
  await screen.click({button:"right"});
  await page.getByRole("menuitem",{name:"全选",exact:true}).click();
  await expect(input).toBeFocused();
  await screen.click({button:"right"});
  await page.getByRole("menuitem",{name:"复制",exact:true}).click();
  const copies = () => host.calls.filter(row => row.method === "copy").map(row => row.args[0]);
  await expect.poll(copies).toHaveLength(1);
  expect(copies()[0]).toContain("SELECTED-original");
  await input.press(process.platform === "darwin" ? "Meta+c" : "Control+Shift+c");
  await expect.poll(copies).toEqual([copies()[0], copies()[0]]);

  let started!: () => void, release!: () => void;
  const readStarted = new Promise<void>(resolve => {started = resolve;});
  const pending = new Promise<void>(resolve => {release = resolve;});
  const delayed = "CLIPBOARD-LATE";
  await page.route("**/rpc",async route => {
    if (route.request().postDataJSON().method !== "paste") return route.continue();
    started();
    await pending;
    await route.fulfill({json:{value:delayed}});
  });
  await input.press("Shift+F10");
  await page.getByRole("menuitem",{name:"粘贴",exact:true}).click();
  try {
    await readStarted;
    await openDocument(page);
  } finally { release(); }
  await expect(page.getByText("终端已切换或尚未核对，内容未粘贴。")).toBeVisible();
  expect(host.calls.some(row => row.method === "agentSession" && row.args[0] === "terminal_input" &&
    row.args[1].data.includes(delayed))).toBe(false);
  expect(source.snapshot(false).generation).toBe(original.generation);
});

test("右键重置终端返回正常屏，接续原 PTY 及输入模式", async ({page}) => {
  const source = await host.sessions.get(host.work);
  if (!("terminalReset" in source) || !("terminalRecovery" in source)) throw Error("原 Shell 不可用。");
  const original = source.snapshot(false);
  const generation = original.generation!;
  const screen = page.locator(".codex-terminal");
  const rows = screen.locator(".xterm-accessibility-tree");
  await expect(screen).toHaveAttribute("data-terminal-input-ready", "true");
  await source.terminalInput("printf '\\nRESET-%s\\033[?1049h\\033[HRESET-%s\\033[?1;66;2004h\\033[?25l\\033[?2026h\\033]7501;state=blocked:kind=question' normal alternate; read line; printf ':AFTER-%s\\n' \"$line\"\r", generation);
  await expect(rows).toContainText("RESET-alternate");
  await expect(rows).not.toContainText("RESET-normal");
  await expect(Promise.resolve().then(() => source.terminalReset(generation - 1))).rejects.toThrow("原终端已变化");
  const before = await source.terminalRecovery();
  await screen.click({button: "right"});
  await page.getByRole("menuitem", {name: "重置终端", exact: true}).click();
  await expect(rows).toContainText("RESET-normal");
  await expect(rows).not.toContainText("RESET-alternate");
  const after = await source.terminalRecovery();
  expect(after.terminal_clear_sequence).toBe(before.terminal_clear_sequence);
  expect(after.terminal_observation).toEqual(before.terminal_observation);
  expect(after.terminal_sequence).toBeGreaterThan(before.terminal_sequence!);
  await page.keyboard.type("continued");
  await page.keyboard.press("Enter");
  await expect(rows).toContainText("AFTER-continued");
  await closeSession(page);
  await page.keyboard.press((process.platform === "darwin" ? "Meta" : "Control") + "+Shift+t");
  await expect(screen).toHaveAttribute("data-terminal-generation", String(generation));
  await expect(rows).toContainText("AFTER-continued");
  await expect(rows).not.toContainText("RESET-alternate");
});

test("终端查找在正则未输完时清除匹配，补全后继续查找",async({page})=>{
  const original=(await host.sessions.get(host.work)).snapshot();
  await expect(page.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");
  await terminal(page).focus();
  await page.keyboard.type("printf 'Shell%s42\\n' Find");
  await page.keyboard.press("Enter");
  await expect(page.locator(".xterm-accessibility-tree")).toContainText("ShellFind42");
  await page.getByRole("button",{name:"查找",exact:true}).click();
  const search=page.getByRole("search",{name:"终端查找",exact:true});
  const query=search.getByRole("textbox",{name:"查找终端内容",exact:true});
  const status=search.getByRole("status");
  await query.fill("shellfind42");
  await expect(status).toHaveText("1/1");
  await search.getByRole("button",{name:"区分大小写",exact:true}).click();
  await expect(status).toHaveText("未找到");
  await search.getByRole("button",{name:"正则表达式",exact:true}).click();
  await query.fill("^ShellFind[0-9]+$");
  await expect(status).toHaveText("1/1");
  await query.fill("(");
  await expect(status).toHaveText("未找到");
  await query.press("Enter");
  await query.press("Shift+Enter");
  await expect(status).toHaveText("未找到");
  await query.fill("^(ShellFind[0-9]+)$");
  await expect(status).toHaveText("1/1");
  await query.fill("河".repeat(683));
  await expect(status).toHaveText("超过 2 KiB");
  await expect(search.getByRole("button",{name:"下一个"})).toBeDisabled();
  await query.fill("ShellFind42");
  await query.press("Control+g");
  await query.press("Control+Shift+g");
  await expect(status).toHaveText("1/1");
  await query.press("Escape");
  await expect(search).toHaveCount(0);
  await expect(terminal(page)).toBeFocused();
  const current=(await host.sessions.get(host.work)).snapshot();
  expect(current.session_id).toBe(original.session_id);
  expect(current.generation).toBe(original.generation);
});

test("混合标签关闭等待会话选择时保留新输入的文稿",async({page})=>{
  await page.getByRole("button",{name:"新建会话",exact:true}).click();
  const creation=page.getByRole("dialog",{name:"创建会话",exact:true});
  await creation.getByRole("textbox",{name:"会话名称",exact:true}).fill("等待关闭的终端");
  await creation.getByRole("button",{name:"创建",exact:true}).click();
  await expect(creation).toHaveCount(0);
  const regular=page.getByRole("tab",{name:"等待关闭的终端",exact:true});
  await expect(regular).toHaveAttribute("aria-selected","true");
  const editor=await openDocument(page);
  host.delaySelect(host.original.session_id!);
  try{
    await sessionTab(page).click({button:"right"});
    await page.getByRole("menuitem",{name:"关闭右侧标签",exact:true}).click(); await page.getByRole("dialog",{name:"关闭右侧标签？",exact:true}).getByRole("button",{name:"关闭标签",exact:true}).click();
    await expect.poll(()=>host.selectionPending()).toBe(true);
    await editor.press("End");
    await editor.pressSequentially("等待时新增的文字");
  }finally{host.releaseSelect();}
  await expect(page.getByRole("status",{name:"操作反馈"})).toContainText("文稿状态已变化");
  await expect(regular).toHaveCount(1);
  await expect(editor).toContainText("等待时新增的文字");
});

test("新建成功打开新会话，关闭后台标签不切走当前会话",async({page})=>{
  await openDocument(page);await page.getByRole("button",{name:"新建会话",exact:true}).click();const dialog=page.getByRole("dialog",{name:"创建会话",exact:true});
  await dialog.getByRole("textbox",{name:"会话名称",exact:true}).fill("第二终端");await dialog.getByRole("button",{name:"创建",exact:true}).click();await expect(dialog).toHaveCount(0);
  await expect(page.locator('.execution-tab [role="tab"]')).toHaveCount(2);await expect(terminal(page)).toBeFocused();const current=(await host.sessions.get(host.work)).snapshot();expect(current.title).toBe("第二终端");
  await page.getByRole("button",{name:"关闭标签 原终端",exact:true}).click();await expect(page.getByRole("tab",{name:"第二终端",exact:true})).toHaveAttribute("aria-selected","true");expect((await host.sessions.get(host.work)).snapshot().session_id).toBe(current.session_id);
  expect((await host.sessions.get(host.work,"tui",host.original.session_id)).snapshot().terminal_connected).toBe(true);
});

test("TUI的中键和关闭快捷键可恢复原标签，隐藏工作区不停止PTY",async({page})=>{
  const before=(await host.sessions.get(host.work)).snapshot();
  await sessionTab(page).click({button:"middle"});await expect(page.locator('.execution-tab [role="tab"]')).toHaveCount(0);
  await page.keyboard.press((process.platform==="darwin"?"Meta":"Control")+"+Shift+t");await expect(terminal(page)).toBeFocused();
  await terminal(page).press((process.platform==="darwin"?"Meta":"Control")+"+w");await expect(page.locator('.execution-tab [role="tab"]')).toHaveCount(0);
  await page.getByRole("button",{name:"重新打开 原终端",exact:true}).click();await page.evaluate(()=>(window as any).sessionFixture.visible(false));expect((await host.sessions.get(host.work)).snapshot().terminal_connected).toBe(true);
  await page.evaluate(()=>(window as any).sessionFixture.visible(true));await expect(terminal(page)).toBeVisible();expect((await host.sessions.get(host.work)).snapshot().generation).toBe(before.generation);
});

test("分屏关闭原标签后重开原会话聚焦所属窗格，另一个PTY保持",async({page})=>{
  await page.getByRole("button",{name:"向右分屏",exact:true}).click();await expect(page.locator('.execution-pane')).toHaveCount(2);
  const panes=page.locator('.execution-pane'),right=panes.nth(1);await expect(right.locator('.xterm-helper-textarea')).toBeVisible();
  const activePane=page.locator('.execution-pane[data-active=true]');
  await expect.poll(()=>activePane.evaluate(node=>getComputedStyle(node,"::before").borderTopWidth)).toBe("0px");
  await expect(page.locator('.execution-pane-divider')).toBeVisible();
  const selectedColors=[];
  for(const appearance of ["light","dark"]){
    await page.evaluate(mode=>(window as any).sessionFixture.theme(mode),appearance);
    const colors=await panes.locator('.execution-tab[data-active=true]').evaluateAll(rows=>rows.map(row=>getComputedStyle(row).backgroundColor));
    expect(new Set(colors).size).toBe(2);
    selectedColors.push(colors);
  }
  expect(selectedColors[0]).not.toEqual(selectedColors[1]);
  await page.emulateMedia({forcedColors:"active"});
  const focusOutline = () => activePane.evaluate(node=>{
    const style=getComputedStyle(node,"::after");
    return style.content==="none" ? "none" : style.outlineWidth;
  });
  await expect.poll(focusOutline).toBe("2px");
  await expect.poll(()=>page.locator('.execution-pane[data-active=false]').evaluate(node=>getComputedStyle(node,"::after").content)).toBe("none");
  const ids=await page.locator('.execution-tab').evaluateAll(nodes=>nodes.map(node=>(node as HTMLElement).dataset.sessionId));expect(new Set(ids).size).toBe(2);
  await panes.first().getByRole("button",{name:"关闭标签 原终端",exact:true}).click();await expect(panes.first().getByText("打开会话继续",{exact:true})).toBeVisible();
  await panes.first().getByText("打开会话继续",{exact:true}).click();
  await expect(panes.first()).toHaveAttribute("data-active","true");
  await expect.poll(focusOutline).toBe("2px");
  await page.emulateMedia({forcedColors:"none"});
  await expect.poll(focusOutline).toBe("none");
  await page.locator('.execution-nav-session[data-session-id="'+host.original.session_id+'"]').click();await expect(panes.first().locator('.xterm-helper-textarea')).toBeFocused();
  expect((await host.sessions.get(host.work,"tui",ids[1])).snapshot().terminal_connected).toBe(true);expect((await host.sessions.list(host.work))).toHaveLength(2);
});

test("文稿标签关闭所在窗格，取消保留原稿，确认后仍可恢复", async ({page}) => {
  const original = await host.sessions.get(host.work);
  await page.getByRole("button", {name:"向右分屏", exact:true}).click();
  const panes = page.locator(".execution-pane");
  const right = panes.nth(1);
  await expect(panes).toHaveCount(2);
  await expect(right.locator(".xterm-helper-textarea")).toBeFocused();
  const rightId = await right.locator(".execution-tab").getAttribute("data-session-id");
  expect(rightId).toBeTruthy();
  const splitSession = await host.sessions.get(host.work, "tui", rightId!);
  const generation = splitSession.snapshot().generation;
  const editor = await openDocument(page);
  await editor.press("End");
  await editor.pressSequentially("关闭窗格的恢复稿");
  const preview = right.locator('.agent-content-tabs [role="tab"]');
  const dialog = page.getByRole("dialog", {name:"关闭文稿", exact:true});
  const closeItem = page.getByRole("menuitem", {name:"关闭窗格", exact:true});
  await preview.click({button:"right"});
  await expect(closeItem).toBeVisible();
  await closeItem.click();
  await dialog.getByRole("button", {name:"取消", exact:true}).click();
  await expect(panes).toHaveCount(2);
  await expect(editor).toContainText("关闭窗格的恢复稿");
  await preview.press("Shift+F10");
  await closeItem.click();
  await dialog.getByRole("button", {name:"保留恢复稿", exact:true}).click();
  await expect(panes).toHaveCount(1);
  expect(original.snapshot().terminal_connected).toBe(true);
  expect(splitSession.snapshot().terminal_connected).toBe(true);
  expect(splitSession.snapshot().generation).toBe(generation);
  const restored = await openDocument(page);
  await page.getByRole("button", {name:"恢复编辑", exact:true}).click();
  await expect(restored).toContainText("关闭窗格的恢复稿");
  await page.locator('.agent-content-tabs [role="tab"]').press("Shift+F10");
  await expect(closeItem).toHaveCount(0);
  await page.keyboard.press("Escape");
});

test("未保存文稿随标签移入新分屏和原窗格，编辑器及原 PTY 可接续", async ({page}) => {
  const session = await host.sessions.get(host.work);
  const generation = session.snapshot().generation;
  const editor = await openDocument(page);
  const original = await editor.elementHandle();
  await editor.press("End");
  await editor.pressSequentially("移动后保留的未保存稿");
  const panes = page.locator(".execution-pane");
  const left = panes.first();
  const right = panes.nth(1);
  const preview = (pane: typeof left) => pane.locator('.agent-content-tabs [role="tab"]');
  await preview(left).click({button:"right"});
  await page.getByRole("menuitem", {name:"移动标签到分屏", exact:true}).hover();
  await page.getByRole("menuitem", {name:"向右", exact:true}).click();
  await expect(panes).toHaveCount(2);
  await expect(preview(left)).toHaveCount(0);
  const moved = right.locator(".cm-content");
  await expect(moved).toBeFocused();
  await expect(moved).toContainText("移动后保留的未保存稿");
  expect(await moved.evaluate((element, old) => element === old, original)).toBe(true);
  await preview(right).press("Shift+F10");
  await page.getByRole("menuitem", {name:"移动到已有窗格", exact:true}).press("ArrowRight");
  await page.getByRole("menuitem", {name:/^窗格 1/}).press("Enter");
  await expect(left.locator(".cm-content")).toBeFocused();
  await expect(preview(right)).toHaveCount(0);
  expect(await editor.evaluate((element, old) => element === old, original)).toBe(true);
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await editor.press(modifier+"+z");
  await expect(editor).not.toContainText("移动后保留的未保存稿");
  await editor.press(modifier+"+Shift+z");
  await expect(editor).toContainText("移动后保留的未保存稿");
  await editor.press(modifier+"+Shift+t");
  await expect(preview(left)).toHaveCount(1);
  await expect(preview(right)).toHaveCount(0);
  expect((await host.sessions.list(host.work))).toHaveLength(1);
  expect(session.snapshot().terminal_connected).toBe(true);
  expect(session.snapshot().generation).toBe(generation);
});

test("资料标签移动保留固定修订和阅读位置，目标已打开时保留两份预览", async ({page}) => {
  const fields={title:"分屏资料",category:"research",body:Array.from({length:80},(_,i)=>"固定资料段落 "+i).join("\n\n"),tags:[],project_id:null,entity_refs:[],source_notes:"隔离验收"};
  const created=await host.read("hetu.resources.create",{...fields,operation_key:"move-resource-create"});
  expect(created.status).toBe("succeeded");
  const id=created.data.resource.resource_id;
  const panes=page.locator(".execution-pane"), source=panes.first(), target=panes.nth(1);
  const openResource=async(pane: typeof source)=>{
    const directory=pane.getByRole("button",{name:"作品目录",exact:true});
    if(await directory.getAttribute("aria-pressed")!=="true")await directory.click();
    await page.getByRole("button",{name:"刷新作品目录",exact:true}).click();
    await page.locator('.agent-content-entry[data-entry-id="'+id+'"]').click();
  };
  await openResource(source);
  const read=source.locator(".agent-content-reading");
  await expect(read).toContainText("固定资料段落 79");
  const scroll=await read.evaluate(element=>{element.scrollTop=210; return element.scrollTop;});
  expect(scroll).toBeGreaterThan(0);
  await source.getByRole("button",{name:"向右分屏",exact:true}).click();
  await expect(target.locator(".xterm-helper-textarea")).toBeFocused();
  await openResource(target);
  await expect(target.locator(".agent-content-reading")).toContainText("固定资料段落 79");
  await source.getByRole("tab",{name:"分屏资料",exact:true}).press("Shift+F10");
  await page.getByRole("menuitem",{name:"移动到已有窗格",exact:true}).press("ArrowRight");
  await page.getByRole("menuitem",{name:/^窗格 2/}).press("Enter");
  await expect(page.locator('output[aria-label="操作反馈"]')).toContainText("目标窗格已打开此标签");
  await expect(page.getByRole("tab",{name:"分屏资料",exact:true})).toHaveCount(2);
  await target.getByRole("button",{name:"关闭预览 分屏资料",exact:true}).click();
  const result=await host.read("hetu.resources.update",{...fields,resource_id:id,expected:{revision:created.data.resource.revision,sha256:created.data.sha256},body:"另一份最新资料",operation_key:"move-resource-update"});
  expect(result.status).toBe("succeeded");
  await source.getByRole("tab",{name:"分屏资料",exact:true}).dragTo(target.locator(".execution-tab-track"));
  await expect(source.getByRole("tab",{name:"分屏资料",exact:true})).toHaveCount(0);
  const moved=target.locator(".agent-content-reading");
  await expect(moved).toBeFocused();
  await expect(moved).toContainText("固定资料段落 79");
  expect(await moved.evaluate(element=>element.scrollTop)).toBe(scroll);
});

test("文稿标签按四个方向创建分屏，移开源窗格后仍由目标持有", async ({page}) => {
  await page.setViewportSize({width:1400,height:900});
  await openDocument(page);
  const first=page.locator(".execution-pane").first();
  const id=await first.getAttribute("data-pane-id");
  const source=page.locator('.execution-pane[data-pane-id="'+id+'"]');
  const target=page.locator('.execution-pane:not([data-pane-id="'+id+'"])');
  const tab=(pane: typeof source)=>pane.locator('.agent-content-tabs [role="tab"]');
  for(const {name,axis,sign} of [
    {name:"向右",axis:"x",sign:1}, {name:"向左",axis:"x",sign:-1},
    {name:"向下",axis:"y",sign:1}, {name:"向上",axis:"y",sign:-1},
  ] as const){
    await tab(source).press("Shift+F10");
    await page.getByRole("menuitem",{name:"移动标签到分屏",exact:true}).press("ArrowRight");
    await page.getByRole("menuitem",{name,exact:true}).press("Enter");
    await expect(target.locator(".cm-content")).toBeFocused();
    const from=await source.boundingBox(),to=await target.boundingBox();
    expect((to![axis]-from![axis])*sign).toBeGreaterThan(0);
    if(name==="向上"){
      const editor=await target.locator(".cm-content").elementHandle();
      await source.locator('button[aria-label="关闭窗格"]').click();
      await expect(source).toHaveCount(0);
      await expect(target.locator(".cm-content")).toBeVisible();
      expect(await target.locator(".cm-content").evaluate((element,old)=>element===old,editor)).toBe(true);
    }else{
      await tab(target).dragTo(source.locator(".execution-tab-track"));
      await expect(source.locator(".cm-content")).toBeFocused();
      await expect(target).toHaveCount(0);
    }
  }
  expect((await host.sessions.get(host.work)).snapshot().terminal_connected).toBe(true);
});

test("拖动文稿到窗格边缘时预示四向分屏，取消与移动均保留原稿", async ({page}) => {
  await page.setViewportSize({width:1400,height:900});
  const session=await host.sessions.get(host.work),generation=session.snapshot().generation;
  const editor=await openDocument(page), original=await editor.elementHandle();
  await editor.press("End");
  await editor.pressSequentially("边缘分屏保留的草稿");
  const panes=page.locator(".execution-pane");
  const sourceId=await panes.first().getAttribute("data-pane-id");
  const source=page.locator(`.execution-pane[data-pane-id="${sourceId}"]`);
  const destination=page.locator(`.execution-pane:not([data-pane-id="${sourceId}"])`);
  const tab=(pane: typeof source)=>pane.locator('.agent-content-tabs [role="tab"]');
  for(const {direction,x,y,axis,sign} of [
    {direction:"right",x:.97,y:.5,axis:"x",sign:1}, {direction:"left",x:.03,y:.5,axis:"x",sign:-1},
    {direction:"down",x:.5,y:.97,axis:"y",sign:1}, {direction:"up",x:.5,y:.12,axis:"y",sign:-1},
  ] as const){
    const start=(await tab(source).boundingBox())!, bounds=(await source.boundingBox())!;
    const hover=async()=>{
      await page.mouse.move(start.x+start.width/2,start.y+start.height/2);
      await page.mouse.down();
      await page.mouse.move(start.x+start.width/2,start.y+start.height+10,{steps:4});
      const point={x:bounds.x+bounds.width*x,y:bounds.y+bounds.height*y};
      await page.mouse.move(point.x,point.y,{steps:8});
      await page.mouse.move(point.x,point.y);
      await expect(source.locator(".execution-pane-drop-preview")).toHaveAttribute("data-direction",direction);
      await expect(panes).toHaveCount(1);
    };
    await hover();
    if(direction==="right"){
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await expect(source.locator(".execution-pane-drop-preview")).toHaveCount(0);
      await expect(tab(source)).toHaveCount(1);
      await hover();
    }
    await page.mouse.up();
    await expect(panes).toHaveCount(2);
    await expect(tab(source)).toHaveCount(0);
    const moved=destination.locator(".cm-content");
    await expect(moved).toBeFocused();
    await expect(moved).toContainText("边缘分屏保留的草稿");
    expect(await moved.evaluate((element,before)=>element===before,original)).toBe(true);
    const origin=(await source.boundingBox())!,next=(await destination.boundingBox())!;
    expect((next[axis]-origin[axis])*sign).toBeGreaterThan(0);
    await tab(destination).dragTo(source.locator(".execution-tab-track"));
    await expect(source.locator(".cm-content")).toBeFocused();
    await expect(panes).toHaveCount(1);
  }
  expect(session.snapshot().terminal_connected).toBe(true);
  expect(session.snapshot().generation).toBe(generation);
});

test("混合标签沿实际插入位置排序，方向键、重开和关闭右侧共用顺序", async ({page}) => {
  await page.setViewportSize({width:1400,height:900});
  const editor=await openDocument(page);
  const documentTab=page.locator('.agent-content-tabs [role="tab"]').first();
  const session=await host.sessions.get(host.work),generation=session.snapshot().generation;
  const sessionLabel=page.getByRole("tab",{name:"原终端",exact:true});
  const strip=page.locator(".execution-tab-track");
  const order=()=>strip.getByRole("tab").evaluateAll(nodes=>nodes.map(node=>node.textContent));
  const title=await documentTab.textContent();
  const dragDocument=async(side:"left"|"right")=>{
    const docBox=(await documentTab.boundingBox())!, sessionBox=(await sessionLabel.boundingBox())!;
    const x=sessionBox.x+(side==="left"?12:sessionBox.width-12),y=sessionBox.y+sessionBox.height/2;
    await page.mouse.move(docBox.x+docBox.width/2,docBox.y+docBox.height/2);
    await page.mouse.down();
    await page.mouse.move(x,y,{steps:12});
    await page.mouse.move(x,y);
    await expect(sessionLabel.locator("..")).toHaveAttribute("data-drop-edge",side);
    await page.mouse.up();
  };
  await dragDocument("left");
  await expect.poll(order).toEqual([title,"原终端"]);
  await dragDocument("right");
  await expect.poll(order).toEqual(["原终端",title]);
  await dragDocument("left");
  await expect.poll(order).toEqual([title,"原终端"]);
  await expect(editor).toBeVisible();
  await sessionLabel.press("ArrowLeft");
  await expect(documentTab).toBeFocused();
  await page.reload();
  await expect.poll(order).toEqual([title,"原终端"]);
  await documentTab.press("Shift+F10");
  await page.getByRole("menuitem",{name:"关闭右侧标签",exact:true}).press("Enter");
  await page.getByRole("dialog",{name:"关闭右侧标签？"}).getByRole("button",{name:"关闭标签",exact:true}).click();
  await expect(sessionLabel).toHaveCount(0);
  await expect(documentTab).toBeVisible();
  expect(session.snapshot().terminal_connected).toBe(true);
  expect(session.snapshot().generation).toBe(generation);
});

test("把最后一个终端标签拖到另一窗格中央，收起源窗格并保留原会话", async ({page}) => {
  await page.setViewportSize({width:1400,height:900});
  const first=await host.sessions.get(host.work);
  const panes=page.locator(".execution-pane"),target=panes.first();
  const targetId=await target.getAttribute("data-pane-id");
  await target.getByRole("button",{name:"向右分屏",exact:true}).click();
  const source=panes.nth(1), sourceLabel=source.getByRole("tab");
  await expect(sourceLabel).toBeVisible();
  const other=(await host.sessions.list(host.work)).find(row=>row.session_id!==first.snapshot().session_id)!;
  const terminal=await host.sessions.get(host.work,"tui",other.session_id);
  await expect.poll(()=>terminal.snapshot().terminal_connected).toBe(true);
  const generation=terminal.snapshot().generation;
  const targetBox=(await target.boundingBox())!;
  await sourceLabel.dragTo(target,{targetPosition:{x:targetBox.width/2,y:targetBox.height/2}});
  await expect(panes).toHaveCount(1);
  await expect(target).toHaveAttribute("data-pane-id",targetId!);
  await expect(target.locator(`.execution-tab[data-session-id="${other.session_id}"] [role="tab"]`)).toHaveAttribute("aria-selected","true");
  await expect(target.locator(".xterm-helper-textarea")).toBeFocused();
  expect(terminal.snapshot().generation).toBe(generation);
  expect(terminal.snapshot().terminal_connected&&first.snapshot().terminal_connected).toBe(true);
});

test("拖动单个终端标签换到另一侧时保留原窗格和终端，同侧松手保持原布局", async ({page}) => {
  await page.setViewportSize({width:1400,height:900});
  const original=await host.sessions.get(host.work), first=original.snapshot();
  const panes=page.locator(".execution-pane");
  const originalId=await panes.first().getAttribute("data-pane-id");
  const anchor=page.locator(`.execution-pane[data-pane-id="${originalId}"]`);
  await anchor.getByRole("button",{name:"向右分屏",exact:true}).click();
  await expect(panes).toHaveCount(2);
  const source=page.locator(`.execution-pane:not([data-pane-id="${originalId}"])`);
  const sourceId=await source.getAttribute("data-pane-id");
  const terminalTab=source.getByRole("tab");
  await expect(terminalTab).toBeVisible();
  const sessions=await host.sessions.list(host.work);
  const otherId=sessions.find(item=>item.session_id!==first.session_id)!.session_id;
  const splitSession=await host.sessions.get(host.work,"tui",otherId);
  await expect.poll(()=>splitSession.snapshot().terminal_connected).toBe(true);
  const second=splitSession.snapshot();
  const sourceInput=await source.locator(".xterm-helper-textarea").elementHandle();
  const dropInside=async(pane: typeof anchor,x:number)=>{
    const bounds=(await pane.boundingBox())!;
    await terminalTab.dragTo(pane,{targetPosition:{x:bounds.width*x,y:bounds.height/2}});
  };
  const anchorBefore=(await anchor.boundingBox())!,sourceBefore=(await source.boundingBox())!;
  await dropInside(source,.97);
  await dropInside(anchor,.97);
  await expect(panes).toHaveCount(2);
  expect(await anchor.boundingBox()).toEqual(anchorBefore);
  expect(await source.boundingBox()).toEqual(sourceBefore);
  await dropInside(anchor,.03);
  await expect(source.locator(".xterm-helper-textarea")).toBeFocused();
  await expect(panes).toHaveCount(2);
  expect((await source.boundingBox())!.x).toBeLessThan((await anchor.boundingBox())!.x);
  expect(await source.getAttribute("data-pane-id")).toBe(sourceId);
  expect(await source.locator(".xterm-helper-textarea").evaluate((element,before)=>element===before,sourceInput)).toBe(true);
  const current=original.snapshot(),moved=splitSession.snapshot();
  expect(current.terminal_connected&&moved.terminal_connected).toBe(true);
  expect(current.generation).toBe(first.generation);
  expect(moved.generation).toBe(second.generation);
  expect(await host.sessions.list(host.work)).toHaveLength(2);
});

test("重开工作区在原窗格恢复移动后的文稿与固定资料，接回原终端", async ({page}) => {
  const session=await host.sessions.get(host.work), original=session.snapshot();
  const editor=await openDocument(page);
  await editor.press("End");
  await editor.pressSequentially("重开后可恢复的文稿");
  const source=page.locator(".execution-pane").first(), target=page.locator(".execution-pane").nth(1);
  await source.locator('.agent-content-tabs [role="tab"]').click({button:"right"});
  await page.getByRole("menuitem",{name:"移动标签到分屏",exact:true}).hover();
  await page.getByRole("menuitem",{name:"向右",exact:true}).click();
  await expect(target.locator(".cm-content")).toBeFocused();
  const targetId=await target.getAttribute("data-pane-id");
  const fields={title:"重开固定资料",category:"research",body:Array.from({length:80},(_,i)=>"重开资料段落 "+i).join("\n\n"),tags:[],project_id:null,entity_refs:[],source_notes:"隔离验收"};
  const created=await host.read("hetu.resources.create",{...fields,operation_key:"restore-preview-resource"});
  expect(created.status).toBe("succeeded");
  const directory=target.getByRole("button",{name:"作品目录",exact:true});
  if(await directory.getAttribute("aria-pressed")!=="true")await directory.click();
  await page.getByRole("button",{name:"刷新作品目录",exact:true}).click();
  await page.locator('.agent-content-entry[data-entry-id="'+created.data.resource.resource_id+'"]').click();
  const reading=target.locator(".agent-content-reading");
  await expect(reading).toContainText("重开资料段落 79");
  const position=await reading.evaluate(element=>{element.scrollTop=280;return element.scrollTop;});
  expect(position).toBeGreaterThan(0);
  const newer=await host.read("hetu.resources.update",{...fields,resource_id:created.data.resource.resource_id,expected:{revision:created.data.resource.revision,sha256:created.data.sha256},body:"最新资料",operation_key:"advance-preview-resource"});
  expect(newer.status).toBe("succeeded");
  await page.evaluate(()=>(window as any).sessionFixture.beforeClose());
  await page.reload();
  await expect(target).toHaveAttribute("data-pane-id",targetId!);
  await expect(target).toHaveAttribute("data-active","true");
  await expect(target.getByRole("tab",{name:"重开固定资料",exact:true})).toHaveAttribute("aria-selected","true");
  await expect(reading).toContainText("重开资料段落 79");
  await expect.poll(()=>reading.evaluate(element=>element.scrollTop)).toBe(position);
  await expect(source.locator(".execution-tab")).toHaveAttribute("data-session-id",original.session_id!);
  await expect.poll(()=>session.snapshot().terminal_connected).toBe(true);
  expect(session.snapshot().generation).toBe(original.generation);
  expect(await host.sessions.list(host.work)).toHaveLength(1);
  const tabs=target.locator('.agent-content-tabs [role="tab"]');
  await expect(tabs).toHaveCount(2);
  expect(await page.evaluate(()=>Object.keys(localStorage).filter(key=>key.startsWith("hetu-execution-content-open:")).map(key=>localStorage.getItem(key)).join("\n"))).not.toContain("重开后可恢复的文稿");
  let reject=true,deliver!:()=>void,observed=false;
  const held=new Promise<void>(resolve=>{deliver=resolve;});
  await page.route("**/rpc",async route=>{
    const request=route.request().postDataJSON();
    if(request.method!=="resources"||request.args[0]!=="get"||request.args[1].resource_id!==created.data.resource.resource_id)return route.continue();
    if(reject){reject=false;return route.fulfill({json:{error:"隔离夹具暂时无法读取固定资料"}});}
    const response=await route.fetch();
    observed=true;
    await held;
    await route.fulfill({response});
  });
  try {
    await page.reload();
    await expect(target.getByRole("alert")).toContainText("隔离夹具暂时无法读取固定资料");
    await target.getByRole("button",{name:"重新读取预览",exact:true}).click();
    await expect.poll(()=>observed).toBe(true);
    await tabs.first().click();
    deliver();
    await target.getByRole("button",{name:"恢复编辑",exact:true}).click();
    await expect(target.locator(".cm-content")).toContainText("重开后可恢复的文稿");
    await expect(tabs.first()).toHaveAttribute("aria-selected","true");
    await tabs.last().click();
    await expect(reading).toContainText("重开资料段落 79");
    await target.getByRole("button",{name:"关闭预览 重开固定资料",exact:true}).click();
    await expect(tabs).toHaveCount(1);
  } finally {
    deliver();
    await page.unrouteAll({behavior:"wait"});
  }
  await page.reload();
  await expect(tabs).toHaveCount(1);
  await expect(tabs.first()).toHaveAttribute("aria-selected","true");
  await target.getByRole("button",{name:"恢复编辑",exact:true}).click();
  await expect(target.locator(".cm-content")).toContainText("重开后可恢复的文稿");
});

test("资料预览的返回会话入口重开已关闭的TUI，原资料仍可回看",async({page})=>{
  const created=await host.read("hetu.resources.create",{title:"灯塔参考",category:"research",body:"保留原始考据内容。",tags:[],project_id:null,entity_refs:[],source_notes:"隔离验收",operation_key:"resource-return"});expect(created.status).toBe("succeeded");
  await closeSession(page);await page.getByRole("button",{name:"作品目录",exact:true}).click();await page.getByRole("button",{name:"刷新作品目录",exact:true}).click();
  await page.locator('.agent-content-entry').filter({hasText:"灯塔参考"}).click();await expect(page.locator('.agent-content-reading')).toContainText("保留原始考据内容");
  await page.getByRole("button",{name:"返回会话终端",exact:true}).click();await expect(terminal(page)).toBeFocused();expect((await host.sessions.get(host.work)).snapshot().session_id).toBe(host.original.session_id);
  await page.locator('.agent-content-tabs [role="tab"]').click();await expect(page.locator('.agent-content-reading')).toContainText("保留原始考据内容");
});

test("已连接的当前标签双击改名不被选择过程禁用，保留原PTY与代次",async({page})=>{
  const original=await host.sessions.get(host.work),before=original.snapshot();await sessionTab(page).dblclick();
  const name=page.getByRole("textbox",{name:"会话名称",exact:true});await expect(name).toBeFocused();await name.fill("改名后继续原终端");await name.press("Enter");
  await expect(page.getByRole("tab",{name:"改名后继续原终端",exact:true})).toBeVisible();expect(original.snapshot().title).toBe("改名后继续原终端");expect(original.snapshot().generation).toBe(before.generation);expect(original.snapshot().terminal_connected).toBe(true);expect((await host.sessions.list(host.work))).toHaveLength(1);
});

test("重开会话回执迟到不能覆盖后来打开的文稿和焦点",async({page})=>{
  await page.getByRole("button",{name:"新建会话",exact:true}).click();const dialog=page.getByRole("dialog",{name:"创建会话",exact:true});await dialog.getByRole("textbox",{name:"会话名称",exact:true}).fill("第二终端");await dialog.getByRole("button",{name:"创建",exact:true}).click();await expect(dialog).toHaveCount(0);
  host.delaySelect(host.original.session_id!);await sessionTab(page).click();await expect.poll(()=>host.selectionPending()).toBe(true);
  const editor=await openDocument(page);await editor.focus();host.releaseSelect();
  await expect(page.getByRole("tab",{name:"原终端",exact:true})).toBeEnabled();await expect(editor).toBeVisible();await expect(editor).toBeFocused();
});

test.describe("Codex原线程恢复",()=>{
  test.use({launch:{client:"codex",surface:"tui",title:"原终端",model:"gpt-6.1-sol",reasoning_effort:"xhigh"}});
  test("终端选区只放入目标原线程的完整空输入框", async ({page}) => {
    await page.setViewportSize({width:1400,height:900});
    await atomicJson(path.join(host.folder,"control.json"),{crew_prompt_frame:true});
    const source = await host.sessions.get(host.work);
    const original = source.snapshot(false);
    const sourcePane = page.locator(".execution-pane").first();
    const targetPane = page.locator(".execution-pane").nth(1);
    await sourcePane.getByRole("button",{name:"向右分屏",exact:true}).click();
    await expect(targetPane.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");
    const targetId = (await targetPane.locator(".execution-tab").getAttribute("data-session-id"))!;
    const target = await host.sessions.get(host.work,"tui",targetId);
    const targetIdentity = target.snapshot(false);
    const wire = async()=> (await host.wire()).filter(row=>row.kind==="native-input"&&row.thread===targetIdentity.thread_id);
    const sourceInput = sourcePane.locator(".xterm-helper-textarea");
    const chooseTarget = async()=>{
      await sourceInput.press("Shift+F10");
      await page.getByRole("menuitem",{name:"全选",exact:true}).click();
      await sourceInput.press("Shift+F10");
      await page.getByRole("menuitem",{name:"添加到聊天",exact:true}).press("ArrowRight");
      await page.getByRole("menuitem",{name:(await targetPane.getByRole("tab").innerText()).trim(),exact:true}).press("Enter");
    };
    await atomicJson(path.join(host.folder,"control.json"),{crew_prompt_frame:true,crew_terminal_output:"PTY-QUOTE-ORIGINAL"});
    await source.terminalInput!("\x15",original.generation!);
    await expect(sourcePane.locator(".xterm-accessibility-tree")).toContainText("PTY-QUOTE-ORIGINAL");
    await target.terminalInput!("未发送内容",targetIdentity.generation!);
    await expect(targetPane.locator(".xterm-accessibility-tree")).toContainText("未发送内容");
    await chooseTarget();
    await expect(page.getByText("请在原终端的完整空输入框就绪后添加引用。",{exact:true})).toBeVisible();
    expect((await wire()).filter(row=>row.data.includes("\x1b[200~"))).toHaveLength(0);
    await target.terminalInput!("\x15",targetIdentity.generation!);
    await expect.poll(()=>target.snapshot(false).terminal_fork_ready).toBe(true);
    await chooseTarget();
    await expect(targetPane.locator(".xterm-helper-textarea")).toBeFocused();
    await expect.poll(async()=>(await wire()).filter(row=>row.data.includes("\x1b[200~")).length).toBe(1);
    const [paste]=(await wire()).filter(row=>row.data.includes("\x1b[200~"));
    expect(paste.data).toMatch(/^\x1b\[200~[\s\S]*PTY-QUOTE-ORIGINAL[\s\S]*\x1b\[201~$/);
    expect(source.snapshot(false)).toMatchObject({generation:original.generation,thread_id:original.thread_id});
    expect(target.snapshot(false)).toMatchObject({generation:targetIdentity.generation,thread_id:targetIdentity.thread_id});
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  });
  test("从终端选区新建同一作品的聊天并保留未发送草稿",async({page})=>{
    const original=await host.sessions.get(host.work);
    const fixed=original.snapshot(false);
    const openQuoteMenu=async()=>{
      await terminal(page).press("Shift+F10");
      await page.getByRole("menuitem",{name:"全选",exact:true}).click();
      await terminal(page).press("Shift+F10");
      await page.getByRole("menuitem",{name:"添加到聊天",exact:true}).press("ArrowRight");
      await page.getByRole("menuitem",{name:"新建聊天…",exact:true}).press("Enter");
    };
    await original.terminalInput!("NEW-CHAT-QUOTE",fixed.generation!);
    await expect(page.locator(".xterm-accessibility-tree")).toContainText("NEW-CHAT-QUOTE");
    await openQuoteMenu();
    const dialog=page.getByRole("dialog",{name:"创建会话",exact:true});
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button",{name:"关闭创建会话",exact:true}).click();
    await expect(terminal(page)).toBeFocused();
    await expect(page.getByRole("tab")).toHaveCount(1);
    await openQuoteMenu();
    await dialog.getByRole("textbox",{name:"会话名称",exact:true}).fill("引用聊天");
    await dialog.getByRole("button",{name:"创建",exact:true}).click();
    const input=page.getByRole("textbox",{name:"发送给 Agent",exact:true});
    await expect(input).toBeFocused();
    await expect(input).toContainText("NEW-CHAT-QUOTE");
    const chatId=(await page.getByRole("tab",{name:"引用聊天",exact:true}).locator("..").getAttribute("data-session-id"))!;
    const created=await host.sessions.get(host.work,"gui",chatId);
    await expect.poll(()=>created.snapshot(false).gui_draft).toContain("NEW-CHAT-QUOTE");
    expect(created.snapshot(false)).toMatchObject({work_ref:fixed.work_ref,surface:"gui"});
    expect(original.snapshot(false)).toMatchObject({generation:fixed.generation,thread_id:fixed.thread_id,terminal_connected:true});
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  });
  test("从原终端预览接续草稿，在同一作品新建独立聊天",async({page})=>{
    const original=await host.sessions.get(host.work);
    const fixed=original.snapshot(false);
    await original.terminalInput!("TERMINAL-CONTINUATION-CONTEXT",fixed.generation!);
    await expect(page.locator(".xterm-accessibility-tree")).toContainText("TERMINAL-CONTINUATION-CONTEXT");
    const openContinuation=async()=>{
      await terminal(page).press("Shift+F10");
      await page.getByRole("menuitem",{name:"在新会话中接续…",exact:true}).click();
    };
    const dialog=page.getByRole("dialog",{name:"在新会话中接续",exact:true});
    await openContinuation();
    const preview=dialog.locator("pre");
    await expect(preview).toContainText("TERMINAL-CONTINUATION-CONTEXT");
    await expect(dialog.getByRole("textbox",{name:"会话名称",exact:true})).toHaveValue(fixed.title!);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(terminal(page)).toBeFocused();
    await expect(page.getByRole("tab")).toHaveCount(1);

    const turn=(index:number,text:string)=>({id:"continuation-turn-"+index,status:"completed",items:[{
      id:"continuation-message-"+index,type:"agentMessage",text,
    }]});
    await atomicJson(path.join(host.folder,"control.json"),{
      record_full_params:true,continuation_thread:fixed.thread_id,continuation_pages:{
        first:{data:[turn(1,"原生首页")],nextCursor:"next"},
        next:{data:[turn(2,"原生末页")],nextCursor:null},
      },
    });
    await openContinuation();
    const scope=dialog.getByRole("combobox",{name:"接续内容",exact:true});
    await expect(scope).toHaveValue("0");
    await expect(preview).toContainText(/原生首页[\s\S]*原生末页/);
    await scope.selectOption({label:"最近的终端输出"});
    await expect(preview).toContainText("TERMINAL-CONTINUATION-CONTEXT");
    await scope.selectOption({label:"完整会话消息"});
    const draft=await preview.textContent();
    await dialog.getByRole("textbox",{name:"会话名称",exact:true}).fill("接续聊天");
    await dialog.getByRole("button",{name:"创建接续聊天",exact:true}).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("tab")).toHaveCount(2);
    const chatId=(await page.getByRole("tab",{name:"接续聊天",exact:true}).locator("..").getAttribute("data-session-id"))!;
    const chat=await host.sessions.get(host.work,"gui",chatId);
    await expect.poll(()=>chat.snapshot(false).gui_draft).toBe(draft);
    expect(chat.snapshot(false)).toMatchObject({work_ref:fixed.work_ref,surface:"gui"});
    expect(chatId).not.toBe(fixed.session_id);
    expect(original.snapshot(false)).toMatchObject({generation:fixed.generation,thread_id:fixed.thread_id,terminal_connected:true});
    const wire=await host.wire();
    expect(wire.filter(row=>row.method==="turn/start")).toHaveLength(0);
    expect(wire.filter(row=>row.method==="thread/turns/list").map(row=>row.params)).toMatchObject([
      {threadId:fixed.thread_id,itemsView:"full"},{threadId:fixed.thread_id,itemsView:"full",cursor:"next"},
    ]);
  });
  test("原生会话记录迟到时不会覆盖后来打开的文稿",async({page})=>{
    const original=await host.sessions.get(host.work);
    const fixed=original.snapshot(false);
    await atomicJson(path.join(host.folder,"control.json"),{
      record_full_params:true,continuation_thread:fixed.thread_id,continuation_read_delay_ms:1500,
      continuation_pages:{first:{data:[{id:"original-turn",status:"completed",items:[
        {type:"agentMessage",id:"original-reply",text:"迟到的原生消息"},
      ]}],nextCursor:null}},
    });
    await original.terminalInput!("DELAYED-NATIVE-HISTORY",fixed.generation!);
    await expect(page.locator(".xterm-accessibility-tree")).toContainText("DELAYED-NATIVE-HISTORY");
    const read=page.waitForResponse(response=>response.url().endsWith("/rpc")&&
      response.request().postDataJSON()?.args?.[0]==="terminal_continuation");
    await terminal(page).press("Shift+F10");
    await page.getByRole("menuitem",{name:"在新会话中接续…",exact:true}).click();
    await expect.poll(async()=>(await host.wire()).some(row=>row.method==="thread/read"&&
      row.params?.threadId===fixed.thread_id&&row.params?.includeTurns===true)).toBe(true);
    const document=await openDocument(page);
    await document.focus();
    await read;
    await expect(page.getByRole("dialog",{name:"在新会话中接续",exact:true})).toHaveCount(0);
    await expect(document).toBeFocused();
    expect(await host.sessions.list(host.work)).toHaveLength(1);
  });
  test("接续到新终端保存预览，核对空输入框后只粘贴一次",async({page})=>{
    const source=await host.sessions.get(host.work);
    const fixed=source.snapshot(false);
    await source.terminalInput!("NEW-PTY-CONTINUATION",fixed.generation!);
    await expect(page.locator(".xterm-accessibility-tree")).toContainText("NEW-PTY-CONTINUATION");
    await terminal(page).press("Shift+F10");
    await page.getByRole("menuitem",{name:"在新会话中接续…",exact:true}).click();
    const dialog=page.getByRole("dialog",{name:"在新会话中接续",exact:true});
    await expect(dialog.locator("pre")).toContainText("NEW-PTY-CONTINUATION");
    const draft=await dialog.locator("pre").textContent();
    await dialog.getByRole("textbox",{name:"会话名称",exact:true}).fill("接续终端");
    await atomicJson(path.join(host.folder,"control.json"),{crew_prompt_frame:true});
    await dialog.getByRole("button",{name:"创建接续终端",exact:true}).click();
    await expect(dialog).toHaveCount(0);
    const id=(await page.getByRole("tab",{name:"接续终端",exact:true}).locator("..").getAttribute("data-session-id"))!;
    const target=await host.sessions.get(host.work,"tui",id);
    const current=target.snapshot(false);
    expect(current).toMatchObject({draft,work_ref:fixed.work_ref,surface:"tui",terminal_connected:true});
    expect(current.thread_id).not.toBe(fixed.thread_id);
    const pasted=async()=>(await host.wire()).filter(row=>row.kind==="native-input"&&row.thread===current.thread_id&&row.data.includes("\x1b[200~"));
    const place=page.getByRole("button",{name:"放入终端",exact:true});
    expect(await pasted()).toEqual([]);
    await target.terminalInput!("own draft",current.generation!);
    await expect(page.locator(".xterm-accessibility-tree")).toContainText("own draft");
    await expect(place).toBeDisabled();
    expect(await pasted()).toEqual([]);
    expect(target.snapshot(false).tui_draft).toBe(draft);
    await target.terminalInput!("\x15",current.generation!);
    await expect(page.locator(".xterm-accessibility-tree")).not.toContainText("own draft");
    await expect(place).toBeEnabled();
    await place.click();
    await expect(place).toHaveCount(0);
    expect((await pasted()).map(row=>row.data)).toEqual(["\x1b[200~"+draft+"\x1b[201~"]);
    expect(source.snapshot(false)).toMatchObject({session_id:fixed.session_id,generation:fixed.generation,thread_id:fixed.thread_id,terminal_connected:true});
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  });
  test("终端接续的原输入代次变化后拒绝创建",async({page})=>{
    const session=await host.sessions.get(host.work);
    const fixed=session.snapshot(false);
    await session.terminalInput!("STALE-CONTINUATION",fixed.generation!);
    await expect(page.locator(".xterm-accessibility-tree")).toContainText("STALE-CONTINUATION");
    await terminal(page).press("Shift+F10");
    await page.getByRole("menuitem",{name:"在新会话中接续…",exact:true}).click();
    const dialog=page.getByRole("dialog",{name:"在新会话中接续",exact:true});
    await expect(dialog.locator("pre")).toContainText("STALE-CONTINUATION");
    await session.stop();
    await session.start();
    expect(session.snapshot(false).generation).not.toBe(fixed.generation);
    await expect(page.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");
    const creates=()=>host.calls.filter(call=>call.method==="agentSession"&&call.args[0]==="new").length;
    const before=creates();
    await dialog.getByRole("button",{name:"创建接续聊天",exact:true}).click();
    await expect(dialog.getByRole("alert")).toContainText("原终端已变化");
    expect(creates()).toBe(before);
    expect(await host.sessions.list(host.work)).toHaveLength(1);
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  });
  test("终端选区追加到另一窗格的原聊天草稿，未派发轮次", async ({page}) => {
    await page.setViewportSize({width:1400,height:900});
    const source = await host.sessions.get(host.work);
    const fixed = source.snapshot(false);
    const panes = page.locator(".execution-pane");
    const left = panes.first();
    const right = panes.nth(1);
    const screen = left.locator(".codex-terminal");
    const showMenu = () => left.locator(".xterm-helper-textarea").press("Shift+F10");
    const add = page.getByRole("menuitem",{name:"添加到聊天",exact:true});
    await left.getByRole("button",{name:"向右分屏",exact:true}).click();
    await expect(right.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");
    await right.locator(".codex-terminal").click({button:"right"});
    await page.getByRole("menuitem",{name:"切换到聊天",exact:true}).click();
    const targetId = (await right.locator(".execution-tab").getAttribute("data-session-id"))!;
    const target = await host.sessions.get(host.work,"gui",targetId);
    const targetTitle = (await right.getByRole("tab").textContent())!.trim();
    const input = right.getByRole("textbox",{name:"发送给 Agent",exact:true});
    await input.fill("保留目标草稿");
    await input.blur();
    await showMenu();
    await expect(add).toBeDisabled();
    await page.keyboard.press("Escape");
    await source.terminalInput!("固定选区 `\u200b`` 测试",fixed.generation!);
    await expect(screen.locator(".xterm-accessibility-tree")).toContainText("固定选区");
    await showMenu();
    await page.getByRole("menuitem",{name:"全选",exact:true}).click();
    await showMenu();
    await add.press("ArrowRight");
    await page.getByRole("menuitem",{name:targetTitle,exact:true}).press("Enter");
    await expect(input).toBeFocused();
    await expect(input).toContainText("保留目标草稿");
    await expect(input).toContainText("固定选区");
    const saved = target.snapshot(false);
    expect(saved.gui_draft).toContain("保留目标草稿\n\n原终端\n````\n");
    expect(saved.gui_draft).toContain("固定选区 ``` 测试");
    const feedback=page.getByRole("status",{name:"操作反馈"});
    await expect(feedback).toContainText("终端引用中的隐藏字符已移除");
    expect(source.snapshot(false)).toMatchObject({generation:fixed.generation,thread_id:fixed.thread_id,terminal_connected:true});
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);

    await showMenu();
    if (!await add.isEnabled()) {
      await page.getByRole("menuitem",{name:"全选",exact:true}).click();
      await showMenu();
    }
    await add.press("ArrowRight");
    const staleTarget = page.getByRole("menuitem",{name:targetTitle,exact:true});
    await expect(staleTarget).toBeVisible();
    await target.switchSurface("tui");
    await expect(right.locator(".codex-terminal")).toBeVisible();
    await staleTarget.press("Enter");
    await expect(feedback).toContainText("目标聊天已变化，请重新选择。");
    expect(target.snapshot(false).gui_draft).toBe(saved.gui_draft);
  });
  test("终端右键分叉沿原键核对后打开新线程，原终端和草稿保持",async({page})=>{
    const original=await host.sessions.get(host.work);
    const history=[{id:"source-turn",status:"completed",items:[
      {id:"source-input",type:"userMessage",content:[{type:"text",text:"原问题"}]},
      {id:"source-answer",type:"agentMessage",text:"原回复"},
    ]}];
    const control=path.join(host.folder,"control.json");
    await atomicJson(control,{history_turns:history,fork_read_error:true,crew_prompt_frame:true});
    await original.recover?.();
    await original.updateDraft("原终端未发送稿");
    const source=original.snapshot(false);
    await original.terminalInput!("尚未提交的输入",source.generation!);
    const screen=page.locator(".codex-terminal:visible");
    const forkItem=page.getByRole("menuitem",{name:"分叉会话…",exact:true});
    await expect(screen.locator(".xterm-accessibility-tree")).toContainText("尚未提交的输入");
    await screen.click({button:"right"});
    await expect(forkItem).toBeDisabled();
    await page.keyboard.press("Escape");
    if(!("fork" in original))throw Error("原 Codex 终端不支持分叉。");
    const reply=original.snapshot(false).messages.find(row=>row.role==="assistant");
    expect(reply?.id).toBeTruthy();
    await expect(original.fork({operation_key:"terminal-fork-nonempty",generation:source.generation!,through_message_id:reply!.id!}))
      .rejects.toThrow("完整空输入框");
    await original.terminalInput!("\x15",source.generation!);
    await expect.poll(()=>original.snapshot(false).terminal_fork_ready).toBe(true);
    await screen.click({button:"right"});
    await forkItem.click();
    const dialog=page.getByRole("dialog",{name:"分叉会话",exact:true});
    await dialog.getByRole("button",{name:"取消",exact:true}).click();
    await expect(terminal(page)).toBeFocused();
    expect((await host.wire()).filter(row=>row.method==="thread/fork")).toHaveLength(0);
    await terminal(page).press("Shift+F10");
    await forkItem.click();
    await dialog.getByRole("button",{name:"创建分叉",exact:true}).click();
    const recovery=page.getByRole("button",{name:"查询原分叉",exact:true});
    await expect(recovery).toBeVisible();
    const unknown=original.snapshot(false).fork_operation!;
    expect((await host.wire()).filter(row=>row.method==="thread/fork")).toHaveLength(1);
    expect(unknown.state).toBe("unknown");
    await expect(page.getByRole("tab")).toHaveCount(1);
    await atomicJson(control,{history_turns:history,crew_prompt_frame:true});
    await recovery.click();
    await expect(page.getByRole("tab",{name:"原终端 分叉",exact:true})).toHaveAttribute("aria-selected","true");
    const accepted=original.snapshot(false).fork_operation!;
    expect(accepted.operation_key).toBe(unknown.operation_key);
    expect(accepted.state).toBe("accepted");
    const target=await host.sessions.get(host.work,"gui",accepted.session_id);
    expect(target.snapshot(false)).toMatchObject({work_ref:host.work,forked_from:{session_id:source.session_id,turn_id:"source-turn"},surface:"gui",draft:""});
    expect(target.snapshot(false).thread_id).not.toBe(source.thread_id);
    expect(original.snapshot(false)).toMatchObject({generation:source.generation,thread_id:source.thread_id,surface:"tui",terminal_connected:true,draft:"原终端未发送稿"});
    await page.getByRole("tab",{name:"原终端",exact:true}).click();
    await expect(terminal(page)).toBeFocused();
    await terminal(page).press("z");
    await expect.poll(async()=>(await host.wire()).filter(row=>row.kind==="native-input"&&row.thread===source.thread_id).at(-1)?.data).toBe("z");
    const wire=await host.wire();
    expect(wire.filter(row=>row.method==="thread/fork")).toHaveLength(1);
    expect(wire.filter(row=>row.method==="turn/start")).toHaveLength(0);
  });
  test("目录引用自动重开原TUI，只放入原输入且不自动发送",async({page})=>{
    const original=await host.sessions.get(host.work),snapshot=original.snapshot();
    const editor=await openDocument(page);await editor.press("End");await editor.pressSequentially("引用时保留的未保存正文");await closeSession(page);
    const entry=page.locator('.agent-content-entry[data-entry-id="'+host.documents[0].document_id+'"]');await entry.click({button:"right"});
    await page.getByRole("menuitem",{name:"插入终端引用",exact:true}).click();
    await expect(terminal(page)).toBeFocused();await expect.poll(()=>original.snapshot().draft).toContain(host.documents[0].document_id);
    expect(original.snapshot().thread_id).toBe(snapshot.thread_id);expect(original.snapshot().generation).toBe(snapshot.generation);
    const wire=await host.wire();expect(wire.filter(row=>row.method==="turn/start")).toHaveLength(0);expect(wire.filter(row=>row.kind==="native-input").some(row=>row.data.includes("\u001b[200~")&&!row.data.endsWith("\n"))).toBe(true);
    await page.locator('.agent-content-tabs [role="tab"]').click();await expect(editor).toContainText("引用时保留的未保存正文");
  });

  test("Codex停止后重开保留原线程、模型及双端草稿",async({page})=>{
    const original=await host.sessions.get(host.work),snapshot=original.snapshot();await original.updateDraft("TUI原草稿");await original.stop();await closeSession(page);
    await page.getByRole("button",{name:"重新打开 原终端",exact:true}).click();await expect(terminal(page)).toBeFocused();
    const restored=original.snapshot();expect(restored.thread_id).toBe(snapshot.thread_id);expect(restored.model).toBe(snapshot.model);expect(restored.reasoning_effort).toBe("xhigh");expect(restored.tui_draft).toBe("TUI原草稿");expect(restored.terminal_connected).toBe(true);
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  });
});

test.describe("Codex聊天恢复",()=>{
  test.use({launch:{client:"codex",surface:"gui",title:"原聊天",model:"gpt-6.1-sol",reasoning_effort:"xhigh"}});
  test("从终端交接选区到同一窗格的后台聊天", async ({page}) => {
    const chat = await host.sessions.get(host.work);
    const fixed = chat.snapshot(false);
    const input = page.getByRole("textbox",{name:"发送给 Agent",exact:true});
    await input.fill("后台聊天已有稿");
    await input.blur();
    await page.getByRole("button",{name:"新建会话",exact:true}).click();
    const dialog = page.getByRole("dialog",{name:"创建会话",exact:true});
    await dialog.getByRole("textbox",{name:"会话名称",exact:true}).fill("选区来源");
    await dialog.getByRole("button",{name:"创建",exact:true}).click();
    const sourceTab = page.getByRole("tab",{name:"选区来源",exact:true});
    await expect(sourceTab).toHaveAttribute("aria-selected","true");
    const sourceId = (await sourceTab.locator("..").getAttribute("data-session-id"))!;
    const source = await host.sessions.get(host.work,"tui",sourceId);
    await expect(page.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");
    const generation = source.snapshot(false).generation!;
    await source.terminalInput!("BACKGROUND-QUOTE",generation);
    await expect(page.locator(".xterm-accessibility-tree")).toContainText("BACKGROUND-QUOTE");
    await terminal(page).press("Shift+F10");
    await page.getByRole("menuitem",{name:"全选",exact:true}).click();
    await terminal(page).press("Shift+F10");
    await page.getByRole("menuitem",{name:"添加到聊天",exact:true}).press("ArrowRight");
    await page.getByRole("menuitem",{name:"原聊天",exact:true}).press("Enter");
    await expect(input).toBeFocused();
    await expect.poll(()=>chat.snapshot(false).gui_draft).toContain("BACKGROUND-QUOTE");
    expect(chat.snapshot(false).gui_draft).toMatch(/^后台聊天已有稿/);
    expect(chat.snapshot(false)).toMatchObject({thread_id:fixed.thread_id,generation:fixed.generation});
    expect(source.snapshot(false)).toMatchObject({generation,terminal_connected:true});
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  });
  test("聊天关闭后目录附加恢复原聊天与草稿，GUI和TUI不创建新轮次",async({page})=>{
    const input=page.getByRole("textbox",{name:"发送给 Agent",exact:true});await input.fill("GUI原未发送稿");await input.blur();
    const original=await host.sessions.get(host.work),snapshot=original.snapshot();await openDocument(page);
    await page.getByRole("button",{name:"关闭标签 原聊天",exact:true}).click();await page.locator('.agent-content-entry').first().click({button:"right"});await page.getByRole("menuitem",{name:"附加到会话",exact:true}).click();
    await expect(input).toBeFocused();await expect(input).toHaveText("GUI原未发送稿");await expect(page.locator('.agent-context-list')).toContainText("第一章 灯塔");
    await page.getByRole("button",{name:"切换到终端",exact:true}).click();
    const screen=page.locator(".codex-terminal:visible");
    await expect(terminal(page)).toBeFocused();
    await expect(screen).toHaveAttribute("data-terminal-input-ready","true");
    const fixed=original.snapshot(false);
    expect(fixed.thread_id).toBeTruthy();
    const paneId=await screen.locator("xpath=ancestor::*[@data-pane-id]").getAttribute("data-pane-id");
    const menu=page.getByRole("menu",{name:"终端操作",exact:true});
    for (const [label,value] of [
      ["复制原生会话标识",fixed.thread_id],
      ["复制本机会话标识",fixed.session_id],
      ["复制窗格标识",paneId],
    ]) {
      await terminal(page).press("Shift+F10");
      await menu.getByRole("menuitem",{name:label!,exact:true}).click();
      await expect.poll(()=>host.calls.filter(row=>row.method==="copy").at(-1)?.args[0]).toBe(value);
      await expect(terminal(page)).toBeFocused();
    }
    expect((await host.wire()).filter(row=>row.kind==="native-input").some(row=>row.data.includes("\x1b[21;2~"))).toBe(false);
    await screen.click({button:"right"});
    await menu.getByRole("menuitem",{name:"切换到聊天",exact:true}).click();
    await expect(input).toBeFocused();
    expect(original.snapshot(false).generation).toBeGreaterThan(fixed.generation!);
    await expect((async()=>original.terminalInput!("stale-input",fixed.generation!))()).rejects.toThrow("旧终端已失去输入权");
    expect(host.calls.filter(row=>row.method==="agentSession"&&row.args[0]==="surface").at(-1)?.args[1])
      .toMatchObject({surface:"gui",session_id:fixed.session_id,generation:fixed.generation});
    expect(original.snapshot().thread_id).toBe(snapshot.thread_id);expect(original.snapshot().gui_draft).toBe("GUI原未发送稿");expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  });
});

test("右键快捷命令限定原作品并按设置插入或执行", async ({page}) => {
  test.skip(process.platform === "win32");
  const source = await host.sessions.get(host.work);
  const fixed = source.snapshot(false);
  const screen = page.locator(".codex-terminal:visible");
  await expect(screen).toHaveAttribute("data-terminal-input-ready", "true");
  const openCommands = async () => {
    await terminal(page).press("Shift+F10");
    const item = page.getByRole("menuitem",{name:"快捷命令",exact:true});
    await item.focus();
    await item.press("ArrowRight");
  };
  await openCommands();
  await page.getByRole("menuitem",{name:"添加快捷命令…",exact:true}).click();
  const editor = page.getByRole("dialog",{name:"添加快捷命令",exact:true});
  await editor.getByLabel("名称",{exact:true}).fill("输出两行");
  await editor.getByLabel("命令",{exact:true}).fill("printf '%s %s\\n' QUICK FIRST\nprintf '%s %s\\n' QUICK SECOND");
  await expect(editor.getByLabel("仅限此作品")).toBeChecked();
  await editor.getByRole("button",{name:"保存",exact:true}).click();
  await expect(editor).toBeHidden();
  const statuses = await page.evaluate(async () => {
    const settings = (window as any).hetuDesktop.settings;
    const current = await settings("get");
    return {revision:current.revision,commands:current.preferences.terminal_quick_commands};
  });
  expect(statuses.commands[0].work_ref).toEqual(host.work);
  await page.evaluate(async ({revision,commands}) => {
    await (window as any).hetuDesktop.settings("update",{expected_revision:revision,patch:{terminal_quick_commands:[
      ...commands,
      {id:"other-work",label:"另一作品命令",command:"pwd",append_enter:false,work_ref:{...commands[0].work_ref,object_id:"different"}},
      {id:"global-command",label:"仅插入命令",command:"printf '%s %s\\n' QUICK INSERTED",append_enter:false},
    ]}});
  }, statuses);
  const inputs = () => host.calls.filter(call=>call.method==="agentSession"&&call.args[0]==="terminal_input").map(call=>call.args[1]);
  await openCommands();
  await page.evaluate(async () => {
    const settings = (window as any).hetuDesktop.settings;
    const current = await settings("get");
    const commands = current.preferences.terminal_quick_commands.map((row:any) =>
      row.id==="global-command" ? {...row,command:"printf '%s %s\\n' QUICK CHANGED"} : row);
    await settings("update",{expected_revision:current.revision,patch:{terminal_quick_commands:commands}});
  });
  await page.getByRole("menuitem",{name:/^仅插入命令/}).click();
  await expect(page.getByRole("status",{name:"操作反馈"})).toContainText("终端或快捷命令已变化");
  expect(inputs()).toHaveLength(0);
  await openCommands();
  await expect(page.getByRole("menuitem",{name:"另一作品命令"})).toHaveCount(0);
  const joined = "printf '%s %s\\n' QUICK FIRST; printf '%s %s\\n' QUICK SECOND\r";
  let releaseReceipt!: () => void;
  const receipt = new Promise<void>(resolve => { releaseReceipt = resolve; });
  await page.route("**/rpc", async route => {
    const request = route.request().postDataJSON();
    if (request.method!=="agentSession" || request.args[0]!=="terminal_input" || request.args[1]?.data!==joined)
      return route.continue();
    const response = await route.fetch();
    await receipt;
    await route.fulfill({response});
  });
  await page.getByRole("menuitem",{name:"输出两行",exact:true}).click();
  try {
    await expect.poll(()=>source.snapshot().terminal_replay??"").toContain("QUICK SECOND");
    expect(inputs().filter(input=>input.data===joined)).toHaveLength(1);
    await openCommands();
    const received = page.waitForResponse(response => {
      const request = response.request().postDataJSON();
      return request?.method==="agentSession" && request.args[0]==="terminal_input" && request.args[1]?.data===joined;
    });
    releaseReceipt();
    await received;
    await page.getByRole("menuitem",{name:/^仅插入命令/}).click();
  } finally {
    releaseReceipt();
  }
  await expect.poll(()=>inputs().filter(input=>input.data==="printf '%s %s\\n' QUICK CHANGED")).toHaveLength(1);
  const command=inputs().find(input=>input.data==="printf '%s %s\\n' QUICK CHANGED");
  expect(command).toMatchObject({session_id:fixed.session_id,generation:fixed.generation});
  await expect(terminal(page)).toBeFocused();

  await connectSessionWorkspacePage(page, host, {view:"settings"});
  await page.getByRole("tab",{name:"终端",exact:true}).click();
  await page.getByRole("button",{name:"编辑 输出两行",exact:true}).click();
  const edit = page.getByRole("dialog",{name:"编辑快捷命令",exact:true});
  await edit.getByLabel("名称",{exact:true}).fill("更新后的命令");
  await edit.getByLabel("插入后执行").uncheck();
  await edit.getByRole("button",{name:"保存",exact:true}).click();
  await expect(edit).toBeHidden();
  await expect(page.getByText("更新后的命令",{exact:true})).toBeVisible();
  await page.getByRole("button",{name:"移除 仅插入命令",exact:true}).click();
  const remove = page.getByRole("dialog",{name:"移除 仅插入命令",exact:true});
  await remove.getByRole("button",{name:"移除",exact:true}).click();
  await expect(remove).toBeHidden();
  await page.reload();
  await page.getByRole("tab",{name:"终端",exact:true}).click();
  await expect(page.getByText("更新后的命令",{exact:true})).toBeVisible();
  await expect(page.getByText("仅插入命令",{exact:true})).toHaveCount(0);
});

for (const updateDuringStartup of [false, true]) {
  test(updateDuringStartup ? "新终端等提示符期间核对快捷命令更新" : "标签栏快捷命令只在新 Shell 的原目录执行一次", async ({page}) => {
    test.skip(process.platform !== "darwin", "使用隔离的本机 zsh 启动配置。");
    const original = await host.sessions.get(host.work);
    if (!("terminalInput" in original)) throw Error("原终端不可用。");
    const folder = await realpath(host.folder);
    const cwd = path.join(folder, "命令目录");
    const gate = path.join(folder, "continue-shell-startup");
    const result = path.join(cwd, "quick-command-result");
    await mkdir(cwd);
    await writeFile(path.join(folder, ".zshrc"), "while [[ ! -f \"$ZDOTDIR/continue-shell-startup\" ]]; do /bin/sleep 0.05; done\n");
    const uri = cwd.split("/").map(encodeURIComponent).join("/");
    await original.terminalInput("cd '" + cwd + "'; printf '\\033]7;file://localhost%s\\007' '" + uri + "'\r",
      original.snapshot(false).generation!);
    await expect.poll(() => original.snapshot(false).terminal_observation?.cwd).toBe(cwd);
    const source = original.snapshot(false);
    const title = "在当前目录运行";
    const command = {id:"new-tab-command",label:title,command:"printf '%s\\n' \"$PWD\" >> quick-command-result",append_enter:false};
    const saveCommands = async (row: typeof command) => page.evaluate(async ({row,work}) => {
      const settings = (window as any).hetuDesktop.settings;
      const current = await settings("get");
      await settings("update", {expected_revision:current.revision,patch:{terminal_quick_commands:[
        {...row,work_ref:work},
        {...row,id:"different-command",label:"另一作品命令",work_ref:{...work,object_id:"different"}},
      ]}});
    }, {row,work:host.work});
    await saveCommands(command);
    const priorShell = process.env.HETU_SHELL_BIN, priorZdotdir = process.env.ZDOTDIR;
    process.env.HETU_SHELL_BIN = "/bin/zsh";
    process.env.ZDOTDIR = folder;
    try {
      const launcher = page.getByRole("button",{name:"运行快捷命令",exact:true});
      await launcher.focus();
      await launcher.press("Enter");
      await expect(page.getByRole("menuitem",{name:"另一作品命令"})).toHaveCount(0);
      await page.getByRole("menuitem",{name:title,exact:true}).click();
      await expect.poll(async () => {
        const active = (await host.sessions.get(host.work)).snapshot(false);
        return active.session_id !== source.session_id ? active.state + ":" + active.terminal_connected : "original";
      }, {timeout:12000}).toBe("ready:true");
      const created = await host.sessions.get(host.work);
      const pending = created.snapshot(false);
      expect(pending.session_id).not.toBe(source.session_id);
      expect(pending.terminal_observation?.prompt_ready).toBeUndefined();
      await expect(readFile(result, "utf8")).rejects.toHaveProperty("code", "ENOENT");
      if (updateDuringStartup) await saveCommands({...command,command:"pwd"});
      await writeFile(gate, "");
      const newTab = page.getByRole("tab",{name:title,exact:true});
      await expect(newTab).toHaveAttribute("aria-selected","true");
      await expect(page.locator(".execution-pane")).toHaveCount(1);
      await expect(page.getByRole("tab",{name:"原终端",exact:true})).toBeVisible();
      expect(original.snapshot(false).generation).toBe(source.generation);
      expect(original.snapshot(false).terminal_output_end).toBe(source.terminal_output_end);
      expect(created.snapshot(false).terminal_observation?.cwd).toBe(cwd);
      if (updateDuringStartup) {
        await expect(page.getByRole("alert").filter({hasText:"快捷命令已变化"})).toBeVisible();
        await expect(readFile(result,"utf8")).rejects.toHaveProperty("code","ENOENT");
        return;
      }
      await expect.poll(() => readFile(result,"utf8").catch(() => "")).toBe(cwd + "\n");
      await page.getByRole("button",{name:"关闭标签 " + title,exact:true}).click();
      await expect(newTab).toHaveCount(0);
      await page.reload();
      await expect(page.getByRole("tab",{name:"原终端",exact:true})).toBeVisible();
      await created.stop();
      await created.start();
      await expect.poll(() => created.snapshot(false).terminal_observation?.prompt_ready).toBe(true);
      expect(await readFile(result,"utf8")).toBe(cwd + "\n");
    } finally {
      await writeFile(gate, "");
      if (priorShell === undefined) delete process.env.HETU_SHELL_BIN;
      else process.env.HETU_SHELL_BIN = priorShell;
      if (priorZdotdir === undefined) delete process.env.ZDOTDIR;
      else process.env.ZDOTDIR = priorZdotdir;
    }
  });
}

test("终端页脚显示 OSC 状态与目录，分屏沿原 Shell 的目录启动", async ({page}) => {
  test.skip(process.platform === "win32");
  const source = await host.sessions.get(host.work);
  if (!("terminalInput" in source)) throw Error("原 Shell 不可用");
  const fixed = source.snapshot(false);
  const generation = fixed.generation!;
  const directory = path.join(await realpath(host.folder), "目录 100%\n子目录\t控制\x07\x1b");
  await mkdir(directory);
  const directoryUri = directory.split("/").map(encodeURIComponent).join("/");
  const footer = page.locator(".agent-session-location");
  const status = footer.getByRole("status");
  const message = "等待工具确认";
  const payload = Buffer.from("\u202e" + message).toString("base64");
  // Use %s for payloads so decoded path escapes are not consumed by printf.
  await source.terminalInput("printf '\\033]0;%04200d\\033]7501;%s\\033[0m\\033]7;file://%s\\033[0m' 0 'app=claude-code:state=blocked:kind=permission:progress=42:msg=" + payload + "' '" + directoryUri + "'\r", generation);
  await expect(status.locator(".terminal-status-label")).toHaveText("等待审批");
  await expect(status.getByText("42%", {exact:true})).toBeVisible();
  await expect(status.locator(".terminal-status-message")).toHaveAttribute("title", message);
  await expect.poll(() => footer.locator(".terminal-location-path").textContent()).toBe(directory);
  await source.terminalInput("printf '\\033]133;A;id=%0510d\\007%s %s\\n' 0 'long-prompt' 'received'\r", generation);
  await expect.poll(() => source.snapshot().terminal_replay?.includes("long-prompt received")).toBe(true);
  await expect(status.locator(".terminal-status-label")).toHaveText("等待审批");
  await expect(status.getByText("42%", {exact:true})).toBeVisible();
  await source.terminalInput("printf '\\033Pqdiscarded\\033]133;A\\033[0m'\r", generation);
  await expect(status.locator(".terminal-status-message")).toHaveCount(0);
  const result = "程序处理结果";
  const encodedResult = Buffer.from(result).toString("base64");
  await source.terminalInput("printf '\\033]7501;%s\\007\\033]7501;state=idle\\007\\033]133;A\\007' 'app=claude-code:state=done:msg=" + encodedResult + "'\r", generation);
  await expect(status.locator(".terminal-status-label")).toHaveText("程序已结束");
  await expect(status.locator(".terminal-status-message")).toHaveText(result);
  await source.terminalInput("printf '\\033]133;C\\007\\033]133;D;4\\007\\033]133;A\\007'\r", generation);
  await expect(status).toHaveText("命令退出码 4");
  await expect(status.locator(".terminal-status-message")).toHaveCount(0);
  await source.terminalInput("printf '\\033]7501;%s\\007\\033]7501;%s\\007' 'app=opencode:state=working:progress=23' 'id=ses_peer:app=opencode:state=blocked:kind=permission'\r", generation);
  await expect(status.locator(".terminal-status-label")).toHaveText("运行中");
  await expect(status.getByText("23%", {exact:true})).toBeVisible();
  expect(await host.activity.list()).toEqual([]);
  const terminal = page.locator(".codex-terminal:visible");
  await expect(terminal).toHaveAttribute("data-terminal-input-ready", "true");
  await terminal.click({button:"right"});
  await page.getByRole("menuitem",{name:/^向右分屏/}).click();
  const panes = page.locator(".execution-pane");
  await expect(panes).toHaveCount(2);
  await expect.poll(() => panes.nth(1).locator(".terminal-location-path").textContent()).toBe(directory);
  const split = await host.sessions.get(host.work);
  await expect.poll(() => split.snapshot(false).terminal_observation?.cwd).toBe(directory);
  expect(split.snapshot(false).work_ref).toEqual(fixed.work_ref);
  expect(source.snapshot(false).generation).toBe(generation);

  await expect(panes.first().getByRole("status").getByText("23%", {exact:true})).toBeVisible();
  await source.terminalInput("exit\r", generation);
  await expect.poll(() => source.snapshot(false).terminal_connected).toBe(false);
  await expect(panes.first().getByRole("status").getByText("23%", {exact:true})).toHaveCount(0);
  const recovered = await source.terminalRecovery();
  expect(recovered.terminal_observation).toBeUndefined();
  expect(recovered.terminal_replay).toContain("app=opencode:state=working:progress=23");
  expect(split.snapshot(false).terminal_connected).toBe(true);
});

for (const report of ["缺少", "目录已失效", "来自远端"] as const) {
  test("Shell 的 OSC 7 " + report + "时分屏读取原进程目录和作品绑定", async ({page}) => {
    test.skip(!["darwin","linux"].includes(process.platform));
    const source = await host.sessions.get(host.work);
    if (!("terminalInput" in source)) throw Error("原 Shell 不可用");
    const fixed = source.snapshot(false);
    const folder = await realpath(host.folder);
    const pathSuffix = report === "缺少" ? "目录 100%\n制表\t反斜杠\\\u200c^A\u0001" : "目录 100%";
    const directory = path.join(folder, pathSuffix);
    await mkdir(directory);
    if (report === "缺少") await mkdir(path.join(folder, "目录 100%\\n制表\\t反斜杠\\\\\\xe2\\x80\\x8c^A^A"));
    const shellDirectory = Array.from(Buffer.from(directory), byte => "\\" + byte.toString(8).padStart(3, "0")).join("");
    await source.terminalInput("cd \"$(printf '" + shellDirectory + "')\" && printf '\\nCWD-FALLBACK-%s\\n' verified\r", fixed.generation!);
    await expect.poll(() => source.snapshot().terminal_replay?.includes("CWD-FALLBACK-verified")).toBe(true);
    if (report !== "缺少") {
      const stale = path.join(directory, "原目录");
      await mkdir(stale);
      const uri = stale.split("/").map(encodeURIComponent).join("/");
      const remote = report === "来自远端";
      const authority = remote ? "remote.invalid" : "";
      await source.terminalInput("printf '\\033]7;file://%s%s\\007' '" + authority + "' '" + uri + "'\r", fixed.generation!);
      await expect.poll(() => source.snapshot(false).terminal_observation?.cwd).toBe(stale);
      await expect.poll(() => source.snapshot(false).terminal_observation?.cwd_local).toBe(!remote);
      if (!remote) await rename(stale, path.join(directory, "已重命名"));
      await expect(page.locator(".terminal-location-path")).toHaveText(stale);
    } else {
      expect(source.snapshot(false).terminal_observation?.cwd_local).toBeUndefined();
    }
    await page.getByRole("button",{name:"向右分屏",exact:true}).click();
    await expect(page.locator(".execution-pane").nth(1).locator(".terminal-location-path")).toHaveText(directory);
    const split = await host.sessions.get(host.work);
    if (!("terminalInput" in split)) throw Error("分屏 Shell 不可用");
    const splitSnapshot = split.snapshot(false);
    expect(splitSnapshot.work_ref).toEqual(fixed.work_ref);
    await split.terminalInput("test \"$(pwd -P)\" = \"$(printf '" + shellDirectory +
      "')\" && printf '\\nCWD-SPLIT-%s\\n' verified\r", splitSnapshot.generation!);
    await expect.poll(() => split.snapshot().terminal_replay?.includes("CWD-SPLIT-verified")).toBe(true);
    expect(source.snapshot(false).generation).toBe(fixed.generation);
  });
}

test.describe("聊天排版", () => {
  test.use({launch:{client:"codex",surface:"gui",title:"排版聊天"}});
  test("离线图表可回到中文源码，错误与超限时保留代码",async({page})=>{
    const chat=page.locator(".agent-chat:visible"),editor=chat.getByRole("textbox",{name:"发送给 Agent",exact:true});
    await editor.fill("核对图表");await editor.press("Enter");
    await expect.poll(async()=>(await host.sessions.get(host.work)).snapshot().state).toBe("running");
    const source="flowchart LR\n A[开场] --> B[结尾]";
    const answer=[source,"未知语法","A".repeat(16385)].map(text=>"```mermaid\n"+text+"\n```").join("\n\n");
    await atomicJson(path.join(host.folder,"control.json"),{action:"answer-delta",answer_text:answer});
    const blocks=chat.locator(".agent-chat-code");await expect(blocks).toHaveCount(3);
    await blocks.first().getByText("查看图表").click();
    const image=blocks.first().getByRole("img",{name:"Mermaid 图表"});
    await expect(image).toBeVisible();expect(await image.evaluate(el=>(el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await expect(blocks.locator("svg")).toHaveCount(0);
    const url=await image.getAttribute("src");
    await atomicJson(path.join(host.folder,"control.json"),{action:"complete",answer_text:answer+"\n\n图表说明"});
    await expect(chat.getByText("图表说明",{exact:true})).toBeVisible();
    await expect(image).toHaveAttribute("src",url!);
    await blocks.first().getByText("查看源码").click();await expect(blocks.first().locator("pre")).toHaveText(source);
    await blocks.nth(1).getByText("查看图表").click();await expect(blocks.nth(1).locator("pre")).toHaveText("未知语法");
    await expect(blocks.last().getByText("查看图表")).toHaveCount(0);
    await page.evaluate(()=>{
      const WorkerBase=window.Worker;
      window.Worker=class extends WorkerBase { override postMessage(){} };
    });
    await blocks.first().getByText("查看图表").click();
    await expect(blocks.first().getByRole("status")).toHaveText("正在绘制图表");
    await editor.fill("保留这段草稿");
    await expect(blocks.first().getByRole("status")).toContainText("已保留源码");
    await expect(blocks.first().locator("pre")).toHaveText(source);
    await expect(editor).toHaveText("保留这段草稿");
  });
  test("聊天公式保留金额、代码、失败原文和复制内容",async({page})=>{
    const chat=page.locator(".agent-chat:visible"),editor=chat.getByRole("textbox",{name:"发送给 Agent",exact:true});
    await editor.fill("核对公式");await editor.press("Enter");
    await expect.poll(async () => (await host.sessions.get(host.work)).snapshot().state).toBe("running");
    const answer_text="金额 $5 and $10，误差 $4.3 \\times 10^{-8}$，`$x$`\n\n$$\n\\frac{1}{2}\n$$\n\n$\\unknown{a}$ $\\href{https://example.invalid}{x}$\n\n$$"+"x+".repeat(100)+"y$$";
    await atomicJson(path.join(host.folder,"control.json"),{action:"complete",answer_text});
    const prose=chat.locator(".agent-chat-prose").filter({hasText:"金额"});
    await expect(prose.locator("math msup")).toBeVisible();
    await expect(prose.locator('math[display="block"] mfrac')).toBeVisible();
    await expect(prose).toContainText("$5 and $10");
    await expect(prose.locator("code")).toHaveText("$x$");
    await expect(prose).toContainText("$\\unknown{a}$");
    await expect(prose.locator("a,[href]")).toHaveCount(0);
    await chat.locator("[data-entry]").filter({hasText:"金额"}).getByRole("button",{name:"复制消息"}).click();
    await expect.poll(()=>host.calls.filter(row=>row.method==="copy").at(-1)?.args[0]).toBe(answer_text);
    await page.setViewportSize({width:560,height:680});
    const wide=prose.locator('.chat-formula[data-display="true"]').last();
    await expect.poll(()=>wide.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeGreaterThan(100);
    await expect.poll(()=>prose.evaluate(node=>node.scrollWidth-node.clientWidth)).toBeLessThanOrEqual(1);
  });

  test("聊天文件链接只读定位并保持原链接焦点和草稿",async({page})=>{
    const chat=page.locator(".agent-chat:visible"),editor=chat.getByRole("textbox",{name:"发送给 Agent",exact:true});
    await editor.fill("核对引用");await editor.press("Enter");
    await expect.poll(async () => (await host.sessions.get(host.work)).snapshot().state).toBe("running");
    await atomicJson(path.join(host.folder,"control.json"),{action:"complete",answer_text:"[相对稿](my%20file.md:1#L2C2) [本机稿](file:///tmp/100%25.md:3:4) [远端稿](file://remote/test.md) [其他](custom:other.md)"});
    const prose=chat.locator(".agent-chat-prose").filter({hasText:"相对稿"});
    await expect(prose.getByRole("button")).toHaveCount(2);
    await expect(prose.getByRole("link")).toHaveCount(0);
    await editor.fill("原草稿");
    const link=prose.getByRole("button",{name:"相对稿"});
    await link.press("Enter");
    const dialog=page.getByRole("dialog",{name:"聊天文件定位"});
    await expect(dialog).toContainText("my file.md");
    await dialog.locator('input[type="file"]').setInputFiles({name:"my file.md",mimeType:"text/plain",buffer:Buffer.from("开头\n原稿")});
    const body=dialog.getByRole("textbox");
    await expect(body).toBeFocused();await expect(body).not.toBeEditable();
    expect(await body.evaluate((node:HTMLTextAreaElement)=>node.value.slice(node.selectionStart,node.selectionEnd))).toBe("稿");
    await body.press("Escape");await expect(link).toBeFocused();
    await prose.getByRole("button",{name:"本机稿"}).click();
    await expect(dialog).toContainText("100%.md");await expect(dialog).toContainText("第 3 行，第 4 列");
    await dialog.getByRole("button",{name:"关闭预览"}).click();
    await expect(editor).toHaveText("原草稿");
    const session=await host.sessions.get(host.work);
    await expect.poll(()=>session.snapshot(false).gui_draft).toBe("原草稿");
    expect(session.snapshot(false).gui_attachments??[]).toHaveLength(0);
    expect(host.calls.filter(call=>call.method==="agentSession"&&call.args[0]==="attachment")).toHaveLength(0);
  });
  test("字号菜单、消息行高和终端跟随使用同一份偏好", async ({page}) => {
    const chat = page.locator(".agent-chat:visible");
    const editor = chat.getByRole("textbox",{name:"发送给 Agent",exact:true});
    await editor.fill("核对排版");
    await editor.press("Enter");
    await expect.poll(async () => (await host.sessions.get(host.work)).snapshot().state).toBe("running");
    await atomicJson(path.join(host.folder,"control.json"), {
      action:"complete", answer_text:"正文段落\n\n- 列表行\n- `API` Version مرحبا بكم في [النص](https://example.org)\n  - 中文子项\n- שלום עולם\n\n> 引用文字\n\n```text\n示例代码\n```",
    });
    const prose = chat.locator(".agent-chat-prose").filter({hasText:"正文段落"});
    await expect(prose.locator("p").first()).toHaveCSS("line-height","20px");
    const runs=prose.locator("li > bdi");
    await expect(runs).toHaveText(["API Version مرحبا بكم في النص","שלום עולם"]);
    await expect(runs.first()).toHaveCSS("direction","rtl");
    await expect(runs.locator("code")).toHaveCSS("direction","ltr");
    await expect(runs.locator("a")).toHaveAttribute("href","https://example.org");
    await expect(prose.locator("li li")).toHaveCSS("direction","ltr");
    const settings = chat.getByLabel("聊天设置",{exact:true});
    await settings.click();
    const menu = chat.locator(".agent-chat-settings");
    const larger = menu.getByRole("button",{name:"增大字号",exact:true});
    await larger.click();
    await expect(menu).toHaveAttribute("open","");
    await expect(menu.locator("output")).toHaveText("14 px");
    await larger.click();
    await expect(menu.locator("output")).toHaveText("15 px");
    await expect(larger).toBeFocused();
    await larger.press("Escape");
    await expect(settings).toBeFocused();
    await expect(menu).not.toHaveAttribute("open","");
    expect(await editor.evaluate(node => node.dispatchEvent(new CustomEvent("hetu:chat-zoom", {
      bubbles:true,cancelable:true,detail:1,
    })))).toBe(false);
    await expect(chat).toHaveCSS("font-size","16px");

    async function set(patch: Record<string, number | boolean | string>) {
      await page.evaluate(async patch => {
        const settings = (window as any).hetuDesktop.settings;
        const current = await settings("get");
        await settings("update",{expected_revision:current.revision,patch:{agent_session:patch}});
      }, patch);
    }
    await page.setViewportSize({width:360,height:800});
    const collapseNavigation = page.getByRole("button",{name:"折叠左侧栏",exact:true});
    if (await collapseNavigation.isVisible()) await collapseNavigation.click();
    await set({chat_font_size:28, code_font_size:24, chat_line_height:2.2});
    for (const selector of ["p","li","blockquote"]) {
      await expect(prose.locator(selector).first()).toHaveCSS("font-size","28px");
      await expect(prose.locator(selector).first()).toHaveCSS("line-height","62px");
    }
    await expect(prose.locator("pre")).toHaveCSS("font-size","24px");
    await expect(prose.locator("pre")).toHaveCSS("line-height","38.4px");
    await editor.focus();
    await editor.evaluate(node=>{
      const data=new DataTransfer();data.setData("text/plain","#\n\n>\n\n`示例`\n\n```verylonglanguage title=demo\n示例代码\n```\n");
      node.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));
    });
    const blanks=editor.locator(".prompt-md-blank");
    await expect(blanks).toHaveCount(2);
    for(const blank of await blanks.all()){
      expect((await blank.boundingBox())!.height).toBeGreaterThan(10);
      await blank.click();await expect(blank).not.toHaveCSS("color","rgba(0, 0, 0, 0)");
    }
    const code=editor.locator(".prompt-md-code"),first=editor.locator(".prompt-md-line.first");
    await expect(code.first()).toHaveCSS("font-size","24px");
    await expect(code.last()).toHaveCSS("font-size","24px");
    await first.click({position:{x:14,y:10}});
    await expect(first).toHaveClass(/prompt-md-reveal/);
    expect(await first.evaluate(node=>{
      const button=node.querySelector("button")!.getBoundingClientRect();
      return button.right<=node.getBoundingClientRect().right&&[...node.querySelectorAll(".prompt-md-marker")].every(mark=>[...mark.getClientRects()].every(r=>r.top>=button.bottom||r.right<=button.left));
    })).toBe(true);
    await settings.click();
    await expect(larger).toBeDisabled();
    await menu.getByRole("button",{name:"恢复默认字号",exact:true}).click();
    await expect(menu.locator("output")).toHaveText("13 px");
    for(const item of await prose.locator("li").all())await expect(item).toHaveCSS("line-height","29px");
    await set({match_terminal:true,terminal_font_size:17});
    await expect(menu.locator("output")).toHaveText("17 px");
    await expect(larger).toBeDisabled();
    await expect(prose.locator("pre")).toHaveCSS("font-size","17px");
    await expect(code.last()).toHaveCSS("font-size","17px");
    for(const item of await prose.locator("li").all())await expect(item).toHaveCSS("line-height","37px");
  });
});
