import {test, expect, _electron as electron} from "@playwright/test";
import {mkdtemp, writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {openSettings, closeSettings, closeApplication} from "./navigation.ts";
import {machineBinary} from "./acceptance-paths.ts";

function settingsEnvironment(profile:string,settingsDirectory:string){
 const env={...process.env,HETU_DESKTOP_PROFILE:profile,HETU_LOCAL_SETTINGS_DIR:settingsDirectory,HETU_MODEL_SERVICE_DIR:path.join(profile,"models"),HETU_COLLABORATION_DIR:path.join(profile,"collaboration"),HETU_PLUGIN_STATE_DIR:profile};
 for(const key of ["ELECTRON_RUN_AS_NODE","HETU_APP_SERVER","HETU_CLI","HETU_MCP","HETU_PLUGIN_CLI","HETU_PLUGIN_NODE","HETU_INTEGRATIONS_DIR"])delete (env as Record<string,string|undefined>)[key];
 if(!process.env.HETU_PACKAGED_APP)Object.assign(env,{HETU_APP_SERVER:machineBinary("hetu-app-server"),HETU_CLI:machineBinary("hetu"),HETU_MCP:machineBinary("hetu-mcp"),HETU_PLUGIN_NODE:process.execPath});
 return env;
}

test("设置搜索定位字段并保留页面与输入，键盘候选和清除保持焦点",async({},info)=>{
 test.setTimeout(120000);
 const root=path.resolve(import.meta.dirname,"../../.."),profile=await mkdtemp(path.join(os.tmpdir(),"hetu-settings-search-"));
 const env=settingsEnvironment(profile,path.join(profile,"settings"));
 const app=await electron.launch(process.env.HETU_PACKAGED_APP?{executablePath:process.env.HETU_PACKAGED_APP,args:[],env}:{args:[path.join(root,"apps/desktop")],env});
 try{
  const page=await openSettings(app,await app.firstWindow());
  const search=page.getByRole("combobox",{name:"搜索设置",exact:true}),before=await page.evaluate(()=>window.hetuDesktop.settings("preferences"));
  const categoryTabs=page.getByRole("tablist",{name:"设置分类",exact:true}).getByRole("tab");
  const categories=await categoryTabs.allTextContents();
  await search.fill("terminal_scrollback");
  await expect(page.getByRole("tabpanel",{name:"通用",exact:true})).toBeVisible();
  await expect(search).toBeFocused();await expect(search).toHaveAttribute("aria-expanded","true");
  const result=page.getByRole("option",{name:/历史保留行数/});await expect(result).toBeVisible();
  await search.press("Enter");
  const history=page.getByRole("spinbutton",{name:"历史保留行数",exact:true});
  await expect(history).toBeFocused();await expect(history).toBeInViewport();await expect(search).toHaveValue("");
  expect((await page.evaluate(()=>window.hetuDesktop.settings("preferences"))).revision).toBe(before.revision);
  await page.keyboard.press(process.platform==="darwin"?"Meta+f":"Control+f");await expect(search).toBeFocused();
  await search.fill("字体");await expect(page.getByRole("listbox",{name:"设置搜索结果",exact:true})).toBeVisible();
  const active=await search.getAttribute("aria-activedescendant");await search.press("ArrowDown");expect(await search.getAttribute("aria-activedescendant")).not.toBe(active);await expect(search).toBeFocused();
  await page.screenshot({path:info.outputPath("settings-search-results.png")});
  await search.press("Escape");await expect(search).toHaveValue("");await expect(search).toBeFocused();await expect(categoryTabs).toHaveText(categories);
  await page.getByRole("tab",{name:"版本",exact:true}).click();const name=page.getByRole("textbox",{name:"姓名",exact:true});await name.fill("保留当前署名输入");
  await search.fill("不存在的设置字段");await expect(page.getByText("没有匹配的设置",{exact:true})).toBeVisible();
  await expect(page.getByRole("tabpanel",{name:"版本",exact:true})).toBeVisible();await expect(name).toHaveValue("保留当前署名输入");
  await page.getByRole("button",{name:"清除设置搜索",exact:true}).click();await expect(search).toBeFocused();
  await writeFile(info.outputPath("result.json"),JSON.stringify({field_search_opens_and_focuses_control:true,search_does_not_change_page_or_preferences:true,keyboard_roving_preserves_search_focus:true,no_results_preserve_current_input:true,packaged:!!process.env.HETU_PACKAGED_APP},null,2));
 }finally{await closeApplication(app);}
});

test("偏好读取保留原生菜单，设置快捷键变化后重建菜单且可继续保存",async()=>{
 const root=path.resolve(import.meta.dirname,"../../.."),profile=await mkdtemp(path.join(os.tmpdir(),"hetu-settings-menu-"));
 const env=settingsEnvironment(profile,path.join(profile,"settings"));
 const app=await electron.launch(process.env.HETU_PACKAGED_APP?{executablePath:process.env.HETU_PACKAGED_APP,args:[],env}:{args:[path.join(root,"apps/desktop")],env});
 try{
  const main=await app.firstWindow(),page=await openSettings(app,main);
  await app.evaluate(({Menu})=>{(globalThis as any).__settingsMenu=Menu.getApplicationMenu();});
  const current=await page.evaluate(()=>window.hetuDesktop.settings("get"));
  expect(await app.evaluate(({Menu})=>Menu.getApplicationMenu()===(globalThis as any).__settingsMenu)).toBe(true);
  await page.evaluate(async state=>{await window.hetuDesktop.settings("update",{expected_revision:state.revision,patch:{shortcuts:{terminal_policy:"app-first",bindings:{"settings.open":[{code:"KeyJ",ctrl:true,alt:true}]}}}});},current);
  expect(await app.evaluate(({Menu})=>Menu.getApplicationMenu()!.getMenuItemById("hetu-settings")!.accelerator)).toBe("Control+Alt+J");
  expect(await app.evaluate(({Menu})=>Menu.getApplicationMenu()===(globalThis as any).__settingsMenu)).toBe(false);
  await page.evaluate(async()=>{const state=await window.hetuDesktop.settings("get");await window.hetuDesktop.settings("update",{expected_revision:state.revision,patch:{appearance:"dark"}});});
  await expect(main.locator("html")).toHaveAttribute("data-appearance","dark");
  await closeSettings(page);
 }finally{await closeApplication(app);}
});

test("设置窗口按当前屏幕可用区域定位，主窗口铺满屏幕也不遮住标题栏",async({},info)=>{
 test.setTimeout(120000);
 const root=path.resolve(import.meta.dirname,"../../.."),profile=await mkdtemp(path.join(os.tmpdir(),"hetu-settings-bounds-"));
 const env=settingsEnvironment(profile,path.join(profile,"settings"));
 const app=await electron.launch(process.env.HETU_PACKAGED_APP?{executablePath:process.env.HETU_PACKAGED_APP,args:[],env}:{args:[path.join(root,"apps/desktop")],env});
 try{
  const main=await app.firstWindow();await expect(main.getByRole("button",{name:"刷新创作库",exact:true})).toBeEnabled();
  await app.evaluate(({BrowserWindow,screen})=>{const parent=BrowserWindow.getAllWindows()[0],display=screen.getDisplayMatching(parent.getBounds());parent.setBounds(display.bounds);});
  const page=await openSettings(app,main);await expect(page.getByRole("tabpanel",{name:"通用",exact:true})).toBeVisible();
  const bounds=await app.evaluate(({BrowserWindow,screen})=>{const view=BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith("?view=settings"))!,bounds=view.getBounds();return{bounds,workArea:screen.getDisplayMatching(bounds).workArea};});
  expect(bounds.bounds.x).toBeGreaterThanOrEqual(bounds.workArea.x);expect(bounds.bounds.y).toBeGreaterThanOrEqual(bounds.workArea.y);
  expect(bounds.bounds.x+bounds.bounds.width).toBeLessThanOrEqual(bounds.workArea.x+bounds.workArea.width);
  expect(bounds.bounds.y+bounds.bounds.height).toBeLessThanOrEqual(bounds.workArea.y+bounds.workArea.height);
  for(const title of ["关于","通用"]){await page.getByRole("tab",{name:title,exact:true}).click();await expect(page.getByRole("tabpanel",{name:title,exact:true})).toBeVisible();expect(await page.locator(".settings-titlebar").evaluate(element=>element.getBoundingClientRect().top)).toBe(0);}
  await page.screenshot({path:info.outputPath("settings-work-area.png")});await writeFile(info.outputPath("settings-bounds.json"),JSON.stringify(bounds,null,2)+"\n");
 }finally{await closeApplication(app);}
});

test("独立设置窗口的分类按视觉顺序循环，200%界面仍可操作并返回主窗口", async ({}, info) => {
  test.setTimeout(180000);
  const root = path.resolve(import.meta.dirname, "../../.."), profile = await mkdtemp(path.join(os.tmpdir(), "hetu-settings-navigation-"));
  const env=settingsEnvironment(profile,path.join(profile,"LocalSettings"));
  const app = await electron.launch(process.env.HETU_PACKAGED_APP ? {executablePath: process.env.HETU_PACKAGED_APP, args: [], env} : {args: [path.join(root, "apps/desktop")], env});
  const measurements: unknown[] = [];
  try {
    const main = await app.firstWindow(), page = await openSettings(app, main);
    const settings = page.getByRole("region", {name: "本机设置", exact: true}), tablist = settings.getByRole("tablist", {name: "设置分类", exact: true});
    const labels = ["智能体", "模型服务", "计算机控制", "通用", "通知", "存储空间", "Bots", "共享链接", "版本", "终端", "外观", "聊天界面", "输入与编辑", "快捷键", "写作", "关于"];
    for (const scale of [100, 200]) {
      await app.evaluate(({BrowserWindow}) => {const window = BrowserWindow.getAllWindows().find(item => item.webContents.getURL().endsWith("?view=settings"))!; window.setContentSize(840, 1000);});
      await page.evaluate(scale => window.hetuDesktop.interfaceScale("set", {value: scale}), scale);
      await expect.poll(() => page.evaluate(() => innerWidth)).toBe(840 / (scale / 100));
      const horizontal = scale === 200;
      await expect(tablist).toHaveAttribute("aria-orientation", horizontal ? "horizontal" : "vertical");
      await expect(tablist.getByRole("tab")).toHaveText(labels);
      for (const direction of [1, -1]) for (const [index, label] of labels.entries()) {
        const current = tablist.getByRole("tab", {name: label, exact: true}); await current.focus();
        await current.press(horizontal ? direction === 1 ? "ArrowRight" : "ArrowLeft" : direction === 1 ? "ArrowDown" : "ArrowUp");
        const next = tablist.getByRole("tab", {name: labels[(index + direction + labels.length) % labels.length], exact: true});
        await expect(next).toBeFocused(); await expect(next).toHaveAttribute("aria-selected", "true"); await expect(next).toHaveAttribute("tabindex", "0");
        await expect(settings.getByRole("tabpanel", {name: labels[(index + direction + labels.length) % labels.length], exact: true})).toBeVisible();
        const geometry=await next.evaluate(node=>{const rect=node.getBoundingClientRect(),list=node.closest<HTMLElement>('[role="tablist"]')!;return {left:rect.left,right:rect.right,width:innerWidth,scroll_left:list.scrollLeft};});
        expect(geometry.left>=0&&geometry.right<=geometry.width+1,JSON.stringify({scale,label,next:labels[(index+direction+labels.length)%labels.length],...geometry})).toBe(true);
      }
      await tablist.getByRole("tab", {name: "通用", exact: true}).press("End"); await expect(tablist.getByRole("tab", {name: "关于", exact: true})).toBeFocused();
      await tablist.getByRole("tab", {name: "关于", exact: true}).press("Home"); await expect(tablist.getByRole("tab", {name: "智能体", exact: true})).toBeFocused();
      const measured = await page.evaluate(scale => ({scale, width: innerWidth, height: innerHeight, orientation: document.querySelector('[aria-label="设置分类"]')?.getAttribute("aria-orientation"), rootOverflow: document.documentElement.scrollWidth > innerWidth + 1}), scale);
      expect(measured.rootOverflow).toBe(false); measurements.push(measured);
      const image = await app.evaluate(async ({BrowserWindow}) => {
        const window = BrowserWindow.getAllWindows().find(item => item.webContents.getURL().endsWith("?view=settings"))!;
        return (await window.webContents.capturePage()).toPNG().toString("base64");
      });
      await writeFile(info.outputPath(`settings-${scale}.png`), Buffer.from(image, "base64"));
    }
    await tablist.getByRole("tab", {name: "智能体", exact: true}).click();
    await settings.getByText("外部客户端、MCP App与Skills接入", {exact: true}).click();
    const integration = settings.getByRole("region", {name: "默认AI协作", exact: true});
    await expect(integration).toHaveAttribute("aria-busy", "false");
    const guide = integration.getByRole("button", {name: "安装与接入说明", exact: true});
    for (const via of ["escape", "button"]) {
      await guide.click(); await expect(integration.getByRole("dialog", {name: "安装与接入说明", exact: true})).toBeVisible();
      if (via === "escape") await page.keyboard.press("Escape"); else await integration.getByRole("button", {name: "关闭接入窗口", exact: true}).click();
      await expect(integration.getByRole("dialog")).toHaveCount(0); await expect(guide).toBeFocused(); await expect(settings).toBeVisible();
    }
    await closeSettings(page); await expect(main.getByRole("button", {name: "本机设置", exact: true})).toBeVisible();
    const reopened = await openSettings(app, main); await expect(reopened.getByRole("tab", {name: "通用", exact: true})).toHaveAttribute("aria-selected", "true"); await closeSettings(reopened);
  } finally {
    await writeFile(info.outputPath("settings-navigation.json"), JSON.stringify(measurements, null, 2) + "\n");
    await closeApplication(app);
  }
});
