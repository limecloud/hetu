import {expect,readPrompt} from "./fixtures/prompt.ts";
import { test, _electron as electron } from "@playwright/test";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import {openDirectory,navigate, workspaceAction, closeApplication} from "./navigation.ts";

const root = path.resolve(import.meta.dirname, "../../..");

test("独立桌面 Agent 会话通过精确作品引用运行在私有沙箱", async () => {
  test.setTimeout(120000);
  const folder = await mkdtemp(path.join(os.tmpdir(), "hetu-agent-session-e2e-"));
  const threadId="thread-desktop-e2e-"+path.basename(folder);
  const workspace = path.join(folder, "作品");
  const profile = path.join(folder, "profile");
  const collaboration = path.join(folder, "collaboration");
  const codex = path.join(folder, "codex-fixture");
  const log = path.join(folder, "codex.log");
  const fixture = spawnSync(path.join(root, "target/debug/examples/baseline_fixture"), [workspace, collaboration], { encoding: "utf8" });
  expect(fixture.status, fixture.stderr).toBe(0);
  const context = JSON.parse(fixture.stdout);
  await mkdir(profile, { recursive: true });
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({ schema_version: 1, roots: [{ path: workspace, workspace_id: context.novel.workspace_id, works: [{ work_ref: context.novel, title: "默认小说" }] }] }));
  await writeFile(codex, `#!/bin/sh\nexec ${process.execPath} ${JSON.stringify(codex + ".mjs")} ${JSON.stringify(log)} "$@"\n`);
  await writeFile(codex + ".mjs", `
    import { appendFileSync } from "node:fs";
    import { randomUUID } from "node:crypto";
    import http from "node:http";
    import WebSocket from ${JSON.stringify(createRequire(import.meta.url).resolve("ws"))};
    const log = process.argv[2];
    const server=http.createServer(),wss=new WebSocket.WebSocketServer({server});let current,thread;
    server.listen(process.argv[process.argv.indexOf("--listen")+1].slice(7));
    wss.on("connection",socket=>socket.on("message", line => {
      current=socket;const message = JSON.parse(line.toString());
      if (message.id === undefined) return;
      if (message.method === "initialize") reply(message.id, { serverInfo: { name: "desktop-e2e", version: "1" } });
      else if(message.method==="account/read")reply(message.id,{account:null,requiresOpenaiAuth:false});
      else if(message.method==="config/read")reply(message.id,{config:{}});
      else if (message.method === "thread/start" || message.method === "thread/resume") {
        appendFileSync(log, JSON.stringify({ method: message.method, params: message.params, collaboration: process.env.HETU_COLLABORATION_DIR }) + "\\n");
        thread=message.params.threadId ?? ${JSON.stringify(threadId)} + "-" + randomUUID();
        reply(message.id, { thread: { id: thread, turns: [] } });
      } else if (message.method === "thread/read") {
        reply(message.id, {thread:{id:thread,turns:[]}});
      } else if (message.method === "turn/start") {
        appendFileSync(log, JSON.stringify({ method: message.method, params: message.params }) + "\\n");
        reply(message.id, { turn: { id: "turn-desktop-e2e" } });
        setTimeout(() => notify("item/agentMessage/delta", { turnId: "turn-desktop-e2e", delta: "已通过桌面会话读取固定上下文。" }), 10);
        setTimeout(() => notify("turn/completed", { turnId: "turn-desktop-e2e" }), 30);
      } else if (message.method === "shutdown") { reply(message.id, {}); setTimeout(() => process.exit(0), 20); }
      else reply(message.id, {});
    }));
    function reply(id, result) { current.send(JSON.stringify({id,result})); }
    function notify(method, params) { current.send(JSON.stringify({method,params})); }
  `);
  await chmod(codex, 0o755);
  const app = await electron.launch({ args: [path.join(root, "apps/desktop")], env: {
    ...process.env,
    HETU_DESKTOP_PROFILE: profile,
    HETU_COLLABORATION_DIR: collaboration,
    HETU_APP_SERVER: path.join(root, "target/debug/hetu-app-server"),
    HETU_CLI: path.join(root, "target/debug/hetu"),
    HETU_CODEX_BIN: codex,
    CODEX_HOME: path.join(folder,"codex-home"),
  } });
  try {
    const page = await app.firstWindow();
    await page.setViewportSize({ width: 1200, height: 800 });
    await page.getByRole("button", { name: "刷新创作库", exact: true }).click();
    await expect(page.getByRole("button", { name: "打开作品 默认小说", exact: true })).toBeEnabled({ timeout: 30000 });
    await page.getByRole("button", { name: "打开作品 默认小说", exact: true }).click();
    await page.evaluate(async()=>{const api=(window as any).hetuDesktop;const state=await api.settings("preferences");await api.settings("update",{expected_revision:state.revision,patch:{agent_session:{default_surface:"gui"}}});});
    await navigate(page, "Agent 协作");
    await page.getByRole("dialog",{name:"创建会话",exact:true}).getByRole("button",{name:/^引擎(?: |$)/}).click();await page.getByRole("button",{name:"打开聊天",exact:true}).click();
    await expect(page.getByRole("dialog",{name:"创建会话",exact:true})).toHaveCount(0,{timeout:30000});
    await expect(page.getByText("已连接", { exact: true })).toBeVisible({ timeout: 30000 });
    await expect.poll(async()=> (await page.evaluate(()=>window.hetuDesktop.agentSession("get"))).state,{timeout:30000}).toBe("ready");
    await page.getByRole("textbox", { name: "发送给 Agent", exact: true }).fill("请读取当前章节的固定来源并返回确认。");
    const fixed = await page.evaluate(()=>window.hetuDesktop.agentSession("get"));
    expect(fixed.state,JSON.stringify({state:fixed.state,error:fixed.error,thread_id:fixed.thread_id,draft:fixed.draft})).toBe("ready");
    await expect(page.getByRole("button",{name:"发送",exact:true})).toBeEnabled();
    expect(fixed.state).toBe("ready");
    // 同一会话的线程绑定回包不能覆盖作者已经输入、尚未保存的草稿。
    await app.evaluate(({BrowserWindow},snapshot)=>{const view=BrowserWindow.getAllWindows().find(window=>!window.webContents.getURL().includes("?view=settings"))!;view.webContents.send("desktop:agent-session",{type:"snapshot",snapshot:{...snapshot,thread_id:undefined}});},fixed);
    await expect(page.getByRole("textbox",{name:"发送给 Agent",exact:true})).toHavePromptText("请读取当前章节的固定来源并返回确认。");
    await app.evaluate(({BrowserWindow},snapshot)=>{BrowserWindow.getAllWindows().find(window=>!window.webContents.getURL().includes("?view=settings"))!.webContents.send("desktop:agent-session",{type:"snapshot",snapshot});},fixed);
    await expect(page.getByRole("button",{name:"发送",exact:true})).toBeEnabled();
    await page.getByRole("button", { name: "发送", exact: true }).click();
    await expect(page.getByText("已通过桌面会话读取固定上下文。", { exact: true })).toBeVisible({ timeout: 30000 });
    const records = (await readFile(log, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    const turn = records.find((entry: any) => entry.method === "turn/start");
    expect(turn).toBeTruthy();
    const prompt = turn.params.input[0].text as string;
    expect(prompt).toBe("请读取当前章节的固定来源并返回确认。");
    expect(prompt).not.toContain("management_ref");
    expect(prompt).not.toContain(workspace);
    const started = records.find((entry: any) => entry.method === "thread/start");
    expect(started.params.developerInstructions).toContain(context.novel.workspace_id);
    expect(started.params.developerInstructions).not.toContain("management_ref");
    expect(started.collaboration).toBe(collaboration);
    expect(started.params.cwd).toContain(path.join(profile, "agent-sessions", "sandbox"));
    expect(started.params.cwd).not.toBe(workspace);
    expect(started.params.cwd).not.toContain(workspace);
    for(const url of ["file:///etc/passwd","javascript:alert(1)","data:text/html,test"]){
      const failure=await page.evaluate(async url=>{try{await window.hetuDesktop.agentSession("open_link",{url});return "opened";}catch(error){return (error as Error).message;}},url);
      expect(failure).toContain("仅支持打开网页链接");
    }
    await expect(page.getByText("已连接", {exact:true})).toBeVisible();
    await app.evaluate(({ipcMain})=>{
      const handlers=(ipcMain as any)._invokeHandlers,resources=handlers.get("desktop:resources"),library=handlers.get("desktop:library");
      (globalThis as any).__resourceLoads=0;(globalThis as any).__libraryRefreshes=0;(globalThis as any).__heldResourceLists=[];
      handlers.set("desktop:resources",async(...args:any[])=>{if(args[1]==="list"){(globalThis as any).__resourceLoads++;if((globalThis as any).__holdResourceLists)await new Promise<void>(resolve=>(globalThis as any).__heldResourceLists.push(resolve));}return resources(...args);});
      handlers.set("desktop:library",async(...args:any[])=>{const result=await library(...args);if(args[1]==="refresh")(globalThis as any).__libraryRefreshes++;return result;});
    });
    await page.setViewportSize({width:1440,height:900});
    await workspaceAction(page,"并排查看作品");
    await navigate(page,"资料与素材");
    await expect(page.getByRole("region",{name:"作品资料与素材",exact:true})).toBeVisible();
    await expect(page.getByRole("button",{name:"让 AI 整理资料",exact:true})).toBeEnabled();
    const loads=await app.evaluate(()=>(globalThis as any).__resourceLoads),refreshes=await app.evaluate(()=>(globalThis as any).__libraryRefreshes);
    await app.evaluate(()=>(globalThis as any).__holdResourceLists=true);
    await page.evaluate(()=>window.dispatchEvent(new CustomEvent("hetu:work-changed")));
    await expect.poll(()=>app.evaluate(()=>(globalThis as any).__libraryRefreshes)).toBeGreaterThan(refreshes);
    await expect.poll(()=>app.evaluate(()=>(globalThis as any).__resourceLoads)).toBeGreaterThan(loads);
    await expect(page.getByRole("button",{name:"让 AI 整理资料",exact:true})).toBeEnabled();
    await page.evaluate(()=>{const target=window as any;target.__handoffEvents=[];for(const type of ["pointerdown","pointerup","click"]){document.addEventListener(type,event=>{const node=event.target as HTMLElement;if(node.closest("button")?.textContent?.includes("整理资料"))target.__handoffEvents.push({type,focused:document.hasFocus(),target:node.tagName,disabled:node.closest("button")?.disabled});},true);}});
    await app.evaluate(({ipcMain})=>{const handlers=(ipcMain as any)._invokeHandlers;(globalThis as any).__agentTimings=[];for(const channel of ["desktop:handoff","desktop:agent-session"]){const handler=handlers.get(channel);if(!handler)continue;handlers.set(channel,async(...args:any[])=>{const entry:any={channel,method:args[1],started:Date.now()};(globalThis as any).__agentTimings.push(entry);try{const value=await handler(...args);entry.elapsed=Date.now()-entry.started;return value;}catch(error){entry.elapsed=Date.now()-entry.started;entry.error=(error as Error).message;throw error;}});}});
    await page.getByRole("button",{name:"让 AI 整理资料",exact:true}).click();
    try{await expect(page.getByRole("region",{name:"独立 Agent 会话",exact:true})).toBeVisible();}catch(error){throw Error(String(error)+"\n宿主时序："+JSON.stringify(await app.evaluate(()=>(globalThis as any).__agentTimings))+"\n会话："+JSON.stringify(await page.evaluate(async()=>{const s=await window.hetuDesktop.agentSession("get");return {state:s.state,surface:s.surface,error:s.error};}))+"\n点击事件："+JSON.stringify(await page.evaluate(()=>(window as any).__handoffEvents)));}
    await app.evaluate(()=>{(globalThis as any).__holdResourceLists=false;for(const release of (globalThis as any).__heldResourceLists)release();(globalThis as any).__heldResourceLists=[];});
    await expect(page.getByRole("textbox",{name:"发送给 Agent",exact:true})).toHavePromptText(/hetu.resources/);
    const draft=await readPrompt(page.getByRole("textbox",{name:"发送给 Agent",exact:true}));
    expect(draft).not.toContain("management_ref");expect(draft).not.toContain(workspace);
    expect((await readFile(log,"utf8")).split("\n").filter(line=>line.includes('"method":"turn/start"'))).toHaveLength(1);
    await page.setViewportSize({width:1600,height:900});
    await expect(page.locator(".agent-workspace-full")).toBeVisible();
    await workspaceAction(page,"并排查看作品");
    await expect(page.getByRole("separator",{name:"调整终端侧栏宽度",exact:true})).toBeVisible();
    await expect(page.getByRole("button",{name:"让 AI 整理资料",exact:true})).toBeVisible();
    const originalThread=await page.evaluate(async()=>(await window.hetuDesktop.agentSession("get")).thread_id);
    const separator=page.getByRole("separator",{name:"调整终端侧栏宽度",exact:true});
    await separator.focus();await separator.press("ArrowLeft");
    expect(Number(await separator.getAttribute("aria-valuenow"))).toBeGreaterThanOrEqual(420);
    await workspaceAction(page,"关闭终端面板");
    await expect(page.getByRole("region",{name:"独立 Agent 会话",exact:true})).not.toBeVisible();
    await page.getByRole("button",{name:"打开终端会话",exact:true}).click();
    await expect(page.getByRole("textbox",{name:"发送给 Agent",exact:true})).toHavePromptText(draft);
    expect(await page.evaluate(async()=>(await window.hetuDesktop.agentSession("get")).thread_id)).toBe(originalThread);
    await expect(page.locator(".agent-workspace-full")).toBeVisible();
    await workspaceAction(page,"并排查看作品");
    await workspaceAction(page,"展开终端工作区");
    await expect(page.getByRole("button",{name:"让 AI 整理资料",exact:true})).not.toBeVisible();
    await workspaceAction(page,"并排查看作品");
    await expect(page.getByRole("button",{name:"让 AI 整理资料",exact:true})).toBeVisible();
    await workspaceAction(page,"关闭终端面板");
    await page.getByRole("complementary",{name:"项目导航",exact:true}).getByRole("button",{name:"返回创作库",exact:true}).click();
    await page.getByRole("button",{name:"打开作品 默认剧本",exact:true}).click();
    await navigate(page,"Agent 协作");await page.getByRole("button",{name:"关闭创建会话",exact:true}).click();
    await openDirectory(page);const directory=page.getByRole("complementary",{name:"作品目录",exact:true});
    await expect(directory).toBeVisible();
    await directory.locator(".agent-content-entry").filter({hasText:"雾港初见"}).click();
    await expect(page.getByRole("region",{name:"作品内容预览",exact:true})).toContainText("船还没来");
    const rejected=await page.evaluate(async work=>{try{await window.hetuDesktop.agentSession("insert",{work_ref:work,text:"旧作品请求"});return "sent";}catch(error){return (error as Error).message;}},context.novel);
    expect(rejected).toContain("作品已切换");
  } finally {
    await app.evaluate(()=>{(globalThis as any).__holdResourceLists=false;for(const release of (globalThis as any).__heldResourceLists??[])release();}).catch(()=>{});
    await closeApplication(app);
  }
});
