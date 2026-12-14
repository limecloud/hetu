import { expect, type Page, type FrameLocator, type ElectronApplication, type Locator } from "@playwright/test";
import {execFile} from "node:child_process";
import {mkdir,writeFile} from "node:fs/promises";
import path from "node:path";

export async function createTerminal(page:Page){
  const dialog=page.getByRole("dialog",{name:"创建会话",exact:true});await expect(dialog).toBeVisible();
  await dialog.getByRole("button",{name:"创建",exact:true}).click();await expect(dialog).toHaveCount(0,{timeout:45000});
}
export async function switchAgentSurface(page:Page,surface:"gui"|"tui"){
  await page.getByRole("button",{name:surface==="gui"?"切换到聊天":"切换到终端",exact:true}).click();
}
/** 通过可访问的滑块逐档选择，等待每个异步设置实际生效。 */
export async function selectReasoningEffort(picker: Locator, label: string) {
  const slider = picker.getByRole("slider", { name: "推理强度", exact: true });
  await expect(slider).toBeEnabled();
  if (await slider.getAttribute("aria-valuetext") === label) return;
  let level = Number(await slider.getAttribute("aria-valuemax"));
  await slider.press("End");
  await expect(slider).toHaveAttribute("aria-valuenow", String(level));
  while (level > 0 && await slider.getAttribute("aria-valuetext") !== label) {
    await slider.press("ArrowLeft");
    await expect(slider).toHaveAttribute("aria-valuenow", String(--level));
  }
  await expect(slider).toHaveAttribute("aria-valuetext", label);
}
/** 先沿可见入口保存Bot草稿，再由夹具停止独立机器执行端。 */
export async function closeExternalWorkspace(page:Page) {
  const bots=page.getByRole("region",{name:"Bots",exact:true});
  if(await bots.isVisible()){
    const sessions=bots.getByRole("button",{name:"会话",exact:true});
    if(!await sessions.isVisible())await bots.getByRole("button",{name:"展开左侧栏",exact:true}).first().click();
    await sessions.click();await expect(bots).toBeHidden();return;
  }
  const close=page.getByRole("button",{name:"关闭外部工作面",exact:true});
  if(await close.isVisible()){await close.click();await expect(close).toHaveCount(0);}
}
export async function workspaceAction(page:Page,name:string) {
  const menu=page.getByLabel("工作区布局",{exact:true});
  if(!await menu.evaluate(element=>(element.closest("details") as HTMLDetailsElement).open))await menu.click();
  await page.getByRole("button",{name,exact:true}).click();
}

/** 核验终端占满页头、状态和诊断行之外的主区，查找浮层覆盖在终端上。 */
export async function terminalHeightUsage(page:Page) {
  const value=await page.locator(".codex-session-main:visible .codex-terminal:visible").evaluate(element=>{
    const main=element.closest(".codex-session-main")!,bounds=main.getBoundingClientRect(),terminal=element.getBoundingClientRect();
    const rows=[...main.querySelectorAll<HTMLElement>(".codex-session-header,.agent-session-location,.notice,.agent-draft-bar,.codex-session-inline,.codex-terminal-toolbar,.codex-terminal-rendering,.codex-terminal-offline")].filter(row=>row.checkVisibility({visibilityProperty:true})).map(row=>{
      const style=getComputedStyle(row);return {class:row.className,height:row.getBoundingClientRect().height+parseFloat(style.marginTop)+parseFloat(style.marginBottom)};
    });
    const remaining=bounds.height-rows.reduce((height,row)=>height+row.height,0);
    return {main_height:bounds.height,terminal_height:terminal.height,remaining_height:remaining,height_difference:Math.abs(remaining-terminal.height),viewport_share:terminal.height/innerHeight,rows};
  });
  expect(value.terminal_height).toBeGreaterThan(300);expect(value.height_difference,JSON.stringify(value)).toBeLessThanOrEqual(1);
  return value;
}

/** 资料专项只检查真实固定请求；引擎与导航由会话E2E及真实TUI专项验证。 */
export async function captureAgentDraft(application: ElectronApplication, page: Page) {
  await application.evaluate(({ipcMain}) => {
    const handlers=(ipcMain as any)._invokeHandlers, original=handlers.get("desktop:agent-session");
    handlers.set("desktop:agent-session", (event: unknown, method: string, input: any) => {
      if(method==="insert") {(globalThis as any).__capturedAgentDraft=input;return;}
      return original(event,method,input);
    });
  });
  await page.evaluate(() => { const dispatch=window.dispatchEvent.bind(window);window.dispatchEvent=event=>event.type==="hetu:agent-open" || dispatch(event); });
  return () => application.evaluate(() => (globalThis as any).__capturedAgentDraft?.text as string | undefined);
}

/** 仅记录生命周期与句柄类型，不记录环境、正文、请求或进程参数。 */
export async function observeApplicationShutdown(application:ElectronApplication,file:string){
  await application.evaluate(({app,BrowserWindow},file)=>{
    const fs=process.getBuiltinModule("node:fs");
    const record=(event:string,prevented?:boolean)=>fs.appendFileSync(file,JSON.stringify({event,at:Date.now(),pid:process.pid,windows:BrowserWindow.getAllWindows().length,...(prevented!==undefined?{default_prevented:prevented}:{}),active_handles:(process as any)._getActiveHandles().map((handle:any)=>({type:handle.constructor?.name??"unknown",...(handle.constructor?.name==="ChildProcess"?{pid:handle.pid,exit_code:handle.exitCode,signal:handle.signalCode,killed:handle.killed}: {})}))})+"\n");
    record("observing");
    let timer:ReturnType<typeof setInterval>|undefined;
    app.once("before-quit",()=>{timer=setInterval(()=>record("shutdown-pending"),1000);timer.unref();});
    app.on("before-quit",event=>record("before-quit",event.defaultPrevented));app.on("will-quit",event=>record("will-quit",event.defaultPrevented));app.on("quit",()=>record("quit"));app.on("window-all-closed",()=>record("window-all-closed"));
    for(const window of BrowserWindow.getAllWindows())window.once("closed",()=>record("window-closed"));
  },file);
}

/** 走作者关闭窗口的路径，保留恢复稿落盘期间的调试连接。 */
export async function closeApplication(application: ElectronApplication, via: "window" | "app" = "app", native = false) {
  const child = application.process();
  const confirmExit = async () => {
    await expect.poll(() => child.exitCode, { timeout: 30000 }).toBe(0);
    if (process.platform === "darwin") return;
    // Playwright 还打开了第 3、4 号管道。确认 Electron 正常退出后，
    // 关闭测试端管道，避免继承的描述符阻塞 ChildProcess 的 close 事件。
    for (const stream of child.stdio) stream?.destroy();
  };
  if (child.exitCode !== null) {await confirmExit(); return;}
  await application.evaluate(({dialog})=>{
    const original=dialog.showMessageBoxSync;
    // 隔离验收关闭时明确选择保留恢复稿；其他作者决定继续走原确认。
    dialog.showMessageBoxSync=((...args:any[])=>args.some(value=>value?.message==="修改尚未保存到作品。")?1:(original as any)(...args)) as typeof original;
  }).catch(async error=>{
    // 正常关窗可能先断开调试连接，再派发子进程exit；仍须核对真实退出码。
    if(!String(error).includes("Target page, context or browser has been closed"))throw error;
    await confirmExit();
  });
  if(child.exitCode!==null){await confirmExit();return;}
  let probe:Promise<void>|undefined;
  const probeDirectory=process.env.HETU_SHUTDOWN_PROBE_DIRECTORY;
  if(probeDirectory){await mkdir(probeDirectory,{recursive:true});await observeApplicationShutdown(application,path.join(probeDirectory,`${child.pid}-events.jsonl`));}
  const probeTimer=probeDirectory&&process.platform==="darwin"?setTimeout(()=>{
    if(child.exitCode!==null)return;
    probe=(async()=>{
      await mkdir(probeDirectory,{recursive:true});
      const command=(file:string,args:string[],timeout=6000)=>new Promise<{stdout:string;stderr:string;error?:string}>(resolve=>execFile(file,args,{timeout},(error,stdout,stderr)=>resolve({stdout,stderr,...(error?{error:String(error)}:{})})));
      const state=await command("/bin/ps",["-p",String(child.pid),"-o","pid=,ppid=,state=,etime=,comm="]);
      const processes=await command("/bin/ps",["-axo","pid=,ppid=,state=,etime=,comm="]);
      const rows=processes.stdout.trim().split("\n").map(line=>({line,fields:line.trim().split(/\s+/)})),family=new Set([String(child.pid)]);
      for(let depth=0;depth<16;depth++)for(const row of rows)if(family.has(row.fields[1]))family.add(row.fields[0]);
      await writeFile(path.join(probeDirectory,`${child.pid}-children.txt`),rows.filter(row=>family.has(row.fields[0])).map(row=>row.line).join("\n"));
      await writeFile(path.join(probeDirectory,`${child.pid}-process.json`),JSON.stringify({pid:child.pid,exit_code:child.exitCode,signal:child.signalCode,killed:child.killed,process:state},null,2));
      if(state.stdout.trim())await command("/usr/bin/sample",[String(child.pid),"1","1","-file",path.join(probeDirectory,`${child.pid}.sample.txt`)]);
    })();
  },2500):undefined;
  let requestError:unknown;
  let nativeState:unknown;
  if((native && process.platform === "darwin") || process.env.HETU_TEST_NATIVE_CLOSE==="1"){
    if(process.platform!=="darwin"||!Number.isSafeInteger(child.pid)||child.pid!<2)throw Error("原生窗口关闭专项需要macOS及确切的隔离应用PID。");
    const title=await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows().find(window=>!window.webContents.getURL().includes("?view=settings"))?.getTitle());
    nativeState={via,pid:child.pid,main_window:title};
    // 从测试端断开现有Inspector客户端，避免让应用在自己的调试回调内关闭Inspector服务。
    const implementation=(application as any)._connection.toImpl?.(application);
    if(typeof implementation?._nodeConnection?.close!=="function")throw Error("当前Playwright未提供可释放的Electron调试连接。");
    const transports=[implementation._nodeConnection?._transport,implementation._browserContext?._browser?._connection?._transport];
    if(transports.some(transport=>typeof transport?.closeAndWait!=="function"))throw Error("当前Playwright未提供可等待的调试连接。");
    await Promise.all(transports.map(transport=>transport.closeAndWait()));
    const script=via==="app"?`ObjC.import("AppKit");
function run(argv){
const target=$.NSRunningApplication.runningApplicationWithProcessIdentifier(Number(argv[0]));
if(target.isNil())throw Error("隔离应用已不在运行。");
if(!target.terminate)throw Error("隔离应用拒绝正常退出请求。");
}`:`on run argv
tell application "System Events" to tell (first application process whose unix id is (item 1 of argv as integer))
repeat 100 times
if exists window (item 2 of argv) then exit repeat
delay 0.1
end repeat
perform action "AXPress" of (first button of window (item 2 of argv) whose subrole is "AXCloseButton")
end tell
end run`;
    if(via==="window"&&!title)throw Error("找不到隔离应用主窗口，未关闭其他窗口。");
    await new Promise<void>((resolve,reject)=>execFile("osascript",[...(via==="app"?["-l","JavaScript"]:[]),"-e",script,String(child.pid),...(via==="window"?[title!]:[])],{timeout:15000},error=>error?reject(error):resolve())).catch(error=>{requestError=error;});
  }else{
  await application.evaluate(({BrowserWindow,app},via) => {
    const window = BrowserWindow.getAllWindows().find(window => !window.webContents.getURL().includes("?view=settings"));
    // 先回传本次调试请求，再启动退出，避免will-quit提前阻断evaluate回包。
    setImmediate(()=>{if(via==="app")app.quit();else window?.close();});
  },via).catch(error => {requestError=error;});
  const implementation=(application as any)._connection.toImpl?.(application);
  implementation?._nodeConnection?.close();
  }
  try {await confirmExit();}
  catch (error) {
    const state = nativeState??await application.evaluate(({BrowserWindow, app}) => ({ready: app.isReady(), windows: BrowserWindow.getAllWindows().map(window => ({url: window.webContents.getURL(), visible: window.isVisible(), modal: window.isModal(), destroyed: window.isDestroyed()}))})).catch(() => ({disconnected: true}));
    throw new Error(`${(error as Error).message}\n关闭状态：${JSON.stringify({state,pid:child.pid,exit_code:child.exitCode,signal:child.signalCode,killed:child.killed,...(requestError?{request_error:(requestError as Error).message}:{})})}`);
  }finally{if(probeTimer)clearTimeout(probeTimer);await probe;}
}

/** 设置使用独立窗口，重复打开复用同一窗口。 */
export async function openSettings(application: ElectronApplication, page: Page) {
  let trigger=page.getByRole("button",{name:"本机设置",exact:true}).first();
  const menu=page.getByLabel("会话操作",{exact:true});
  await expect.poll(async()=>await trigger.isVisible()||await menu.isVisible(),{timeout:30000}).toBe(true);
  if(!await trigger.isVisible()){await menu.click();trigger=page.getByRole("menuitem",{name:"本机设置",exact:true}).first();}
  await trigger.click();
  await expect.poll(() => application.windows().some(window => window.url().endsWith("?view=settings"))).toBe(true);
  const settings = application.windows().find(window => window.url().endsWith("?view=settings"))!;
  // loadURL完成前DOM已可见，但原生窗口仍为show:false，此时点击不会送达。
  await expect.poll(async () => {
    try {
      return await application.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows().some(window => !window.isDestroyed() && window.webContents.getURL().endsWith("?view=settings") && window.isVisible()));
    } catch (error) {
      if (!(error instanceof Error) || !error.message.includes("Resulting promise was garbage collected")) throw error;
      return false;
    }
  }).toBe(true);
  await expect(settings.getByRole("region", { name: "本机设置", exact: true })).toBeVisible();
  try {
    await expect(settings.getByRole("tabpanel")).toBeVisible();
  } catch (error) {
    throw new Error(`${(error as Error).message}\n设置窗口：${await settings.locator("body").innerText()}`);
  }
  return settings;
}

/** Escape可能先销毁窗口，再返回键盘回执；仍须确认实际关闭。 */
export async function closeSettings(page: Page) {
  await page.keyboard.press("Escape").catch(error => {
    if (!page.isClosed()) throw error;
  });
  await expect.poll(() => page.isClosed(), { timeout: 30000 }).toBe(true);
}

/** 窄窗口会自动收起目录，沿作者可见的入口重新打开。 */
export async function openDirectory(page: Page | FrameLocator) {
  const workspace=page.getByRole("main",{name:"AI 工作区",exact:true});
  const navigation=page.getByRole("complementary",{name:"项目导航",exact:true});
  const navigationToggle=page.getByRole("button",{name:"项目导航",exact:true});
  let toggle=page.getByRole("button",{name:/^(卷章目录|分集目录)$/});
  // 打开作品的回包先于工作面装配，等待所属导航，避免点到创作库的类型筛选。
  await expect.poll(async()=>await workspace.isVisible()||await navigation.isVisible()||await toggle.isVisible()||await navigationToggle.isVisible(),{timeout:30000}).toBe(true);
  const openExecutionDirectory=async()=>{
    if(!await workspace.isVisible())return false;
    const current=page.getByRole("button",{name:"显示当前作品",exact:true}).filter({visible:true});
    if(!await current.isVisible())await page.getByRole("button",{name:"展开左侧栏",exact:true}).filter({visible:true}).first().click();
    await expect(current).toBeVisible();await current.click();
    await expect(page.getByRole("complementary",{name:"作品目录",exact:true})).toBeVisible();return true;
  };
  if(await openExecutionDirectory())return;
  await expect(page.locator("main:not([hidden])")).not.toHaveAttribute("aria-busy", "true");
  // 作品入口固定先到资料页；正文目录必须由项目导航明确进入对应工作面。
  if (!(await toggle.isVisible())) {
    if (!await navigation.isVisible()) await navigationToggle.click();
    const projectLayer = navigation.getByRole("button", { name: "显示项目导航", exact: true });
    if (await projectLayer.isVisible()) await projectLayer.click();
    const reader = navigation.locator('button[data-work-surface="novel.reader"],button[data-work-surface="drama.reader"]').first();
    await expect(reader).toBeVisible();await reader.click();
    toggle = page.getByRole("button", { name: /^(卷章目录|分集目录)$/ });
    await expect.poll(async()=>await workspace.isVisible()||await toggle.isVisible()).toBe(true);
    if(await openExecutionDirectory())return;
  }
  await expect(toggle).toBeVisible();
  if (await toggle.getAttribute("aria-pressed") !== "true") await toggle.click();
  await expect(page.getByRole("navigation", { name: "文稿目录", exact: true })).toBeVisible();
}

/** 沿作者可见的创作库或项目导航展开分组。 */
export async function navigate(page: Page | FrameLocator, label: string) {
  await expect(page.locator("main:not([hidden])")).not.toHaveAttribute("aria-busy", "true");
  const back = page.getByRole("button", { name: "返回工作台", exact: true });
  if (await back.isVisible()) {
    await back.click();
    await expect(back).toHaveCount(0);
  }
  const execution=page.getByRole("complementary",{name:"会话导航",exact:true,includeHidden:true});
  if(await execution.count()&&!await execution.isVisible())await page.getByRole("button",{name:"展开左侧栏",exact:true}).filter({visible:true}).first().click();
  if(await execution.isVisible()){
    await execution.getByRole("button",{name:"显示项目导航",exact:true}).click();
    if(label==="Agent 协作"){await execution.getByRole("button",{name:"会话",exact:true}).click();return;}
    if(label==="小说"||label==="剧本"){await execution.getByRole("button",{name:label,exact:true}).click();await expect(page.getByRole("region",{name:"正文工作区",exact:true})).toBeVisible();return;}
    await execution.getByRole("button",{name:"作品资料",exact:true}).click();
    if(label==="作品资料"){
      await expect.poll(async()=>await page.getByRole("region",{name:"当前作品资料",exact:true}).isVisible()||await page.locator(".notice").filter({hasText:"请先保存当前修改"}).isVisible()).toBe(true);
      return;
    }
  }
  const navigation = page.getByRole("complementary", { name: /^(创作库导航|项目导航)$/ });
  await expect(navigation).toBeVisible();
  const projectLayer = navigation.getByRole("button", {name: "显示项目导航", exact: true});
  const options = { name: label, exact: true, includeHidden: true };
  const projectScope = navigation.locator('.sidebar-project');
  const scope = await projectScope.count() ? projectScope : navigation;
  const group = scope.locator("details.navigation-group").filter({ has: page.getByRole("button", options) });
  const readerSurface=label==="小说"?"novel.reader":label==="剧本"?"drama.reader":undefined;
  const workSurface=readerSurface??(label==="视频"?"video.review":undefined);
  const button = workSurface?scope.locator(`button[data-work-surface="${workSurface}"]`)
    : label === "创作插件" && await group.count() ? group.getByRole("button", options) : scope.getByRole("button", options);
  await expect(button).toBeAttached();
  if (await projectLayer.count()) {
    await projectLayer.click();
    await expect(navigation.locator(".sidebar-project")).toBeVisible();
  }
  await expect(button).toBeEnabled();
  if (await group.count() && !(await group.evaluate((element) => (element as HTMLDetailsElement).open)))
    await group.locator(":scope > summary").click();
  await button.click();
  await expect(page.locator("main:not([hidden])")).not.toHaveAttribute("aria-busy", "true");
  if (label === "Agent 协作" || readerSurface&&await page.getByRole("main",{name:"AI 工作区",exact:true}).isVisible()) await expect(page.getByRole("main", {name: "AI 工作区", exact: true})).toBeVisible();
  else await expect(page.locator(".layout > main:not([hidden])")).toBeVisible();
}

export async function documentAction(page: Page | FrameLocator, label: string) {
  const menu = page.locator("details:visible").filter({ has: page.locator('summary[aria-label="文稿操作"]') });
  if (!(await menu.evaluate(element => (element as HTMLDetailsElement).open))) await menu.locator("summary").click();
  await menu.getByRole("button", { name: label, exact: true }).click();
}

export function selectReaderText(node: Element, quote: string) {
  const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  for (let text = walker.nextNode(); text; text = walker.nextNode()) {
    const index = text.textContent!.indexOf(quote);
    if (index < 0) continue;
    const range = document.createRange();
    range.setStart(text, index);
    range.setEnd(text, index + quote.length);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    (text.parentElement ?? node).dispatchEvent(new MouseEvent("mouseup", {bubbles: true}));
    return;
  }
  throw Error("演示选区未找到");
}

/** 专业工作面按当前作品呈现在资料页，插件管理页只负责生命周期。 */
export async function openCreativePlugin(page: Page, title: string) {
  await navigate(page, "作品资料");
  const group = page.locator("details.profile-plugins");
  await expect(group).toBeVisible();
  if (!await group.evaluate(element => (element as HTMLDetailsElement).open))
    await group.locator(":scope > summary").click();
  await group.getByRole("button", {name: title, exact: true}).click();
}
