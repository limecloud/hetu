import {test as base,expect,type Page} from "@playwright/test";
import {writeFile} from "node:fs/promises";
import {sessionWorkspaceHost,connectSessionWorkspacePage} from "./session-workspace-host.ts";
import type {SessionLaunch} from "../../src/agent-session-contract.ts";

const test=base.extend<{launch:SessionLaunch;surface:string;platform:string}>({launch:[{client:"shell",surface:"tui",title:"原终端"},{option:true}],surface:["workspace",{option:true}],platform:["MacIntel",{option:true}]});
let host:Awaited<ReturnType<typeof sessionWorkspaceHost>>;
const errors=new WeakMap<Page,string[]>();
test.beforeEach(async({page,launch,surface,platform})=>{
 host=await sessionWorkspaceHost(launch,true);const messages:string[]=[];errors.set(page,messages);page.on("pageerror",error=>messages.push(error.message));
 await connectSessionWorkspacePage(page,host,{platform,view:surface==="settings"?"settings":undefined});
 if(surface==="workspace")await expect(page.locator('.execution-tab [role="tab"]')).toHaveCount(1);
 else await expect(page.getByRole("tab",{name:"快捷键",exact:true})).toBeEnabled();
});
test.afterEach(async({page},info)=>{
 if(info.status!==info.expectedStatus)await page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});
 await writeFile(info.outputPath("host-calls.json"),JSON.stringify(host.calls,null,2));await page.close();await host.close();
 expect(errors.get(page)?.filter(message=>!message.startsWith("QA_RENDER_"))).toEqual([]);
});
const fault=(page:Page,kind:string,id:string,failed:boolean)=>page.evaluate(({kind,id,failed})=>(window as any).sessionFixture.fault(kind,id,failed),{kind,id,failed});
const noExecutionAfter=(offset:number)=>expect(host.calls.slice(offset).filter(row=>row.method==="agentSession"&&["new","send","stop","start","insert","respond"].includes(row.args[0]))).toEqual([]);

test("终端渲染异常局限于当前窗格，重试保持原PTY变量及代次",async({page})=>{
 const original=await host.sessions.get(host.work),before=original.snapshot(),terminal=page.locator('.codex-terminal:visible .xterm-helper-textarea');
 await expect(page.locator('.codex-terminal:visible')).toHaveAttribute("data-terminal-input-ready","true");
 await terminal.focus();await page.keyboard.type("export HETU_RECOVER_PROCESS=original; printf 'PREPARED=%s' \"$HETU_RECOVER_PROCESS\"\n");await expect.poll(()=>original.snapshot().terminal_replay).toContain("PREPARED=original");await page.getByRole("button",{name:"向右分屏",exact:true}).click();await expect(page.locator('.execution-pane')).toHaveCount(2);
 const first=page.locator('.execution-pane').first(),second=page.locator('.execution-pane').nth(1);await second.locator('.xterm-helper-textarea').focus();
 const offset=host.calls.length;await fault(page,"terminal",before.session_id!,true);await expect(first.getByRole("alert",{name:"终端暂时无法显示",exact:true})).toBeVisible();await expect(second.locator('.xterm-helper-textarea')).toBeFocused();
 expect(original.snapshot().terminal_connected).toBe(true);await first.getByRole("button",{name:"重新显示",exact:true}).click();await expect(first.getByRole("alert")).toBeVisible();
 await fault(page,"terminal",before.session_id!,false);await first.getByRole("button",{name:"重新显示",exact:true}).click();await expect(first.locator('.xterm-helper-textarea')).toBeFocused();await expect(first.locator('.codex-terminal')).toHaveAttribute("data-terminal-input-ready","true");noExecutionAfter(offset);
 await page.keyboard.type("printf 'RESTORED=%s' \"$HETU_RECOVER_PROCESS\"\n");await expect.poll(()=>original.snapshot().terminal_replay).toContain("RESTORED=original");expect(original.snapshot().generation).toBe(before.generation);await expect(second.locator('.xterm-helper-textarea')).toBeVisible();
});

test("文稿异常保留本机恢复稿，重新显示后保存由Core核对",async({page})=>{
 const id=host.documents[0].document_id,before=await host.read("hetu.documents.get",{document_id:id});
 await page.evaluate(id=>(window as any).sessionFixture.openDocument(id),id);const editor=page.locator('.agent-content-document:visible .cm-content');await expect(editor).toBeVisible();await editor.press("End");await editor.pressSequentially("局部异常后的恢复稿🌿");
 await expect.poll(()=>host.calls.filter(row=>row.method==="buffer"&&row.args[1]?.content?.includes("局部异常后的恢复稿")).length).toBeGreaterThan(0);
 const offset=host.calls.length;await fault(page,"document",id,true);await expect(page.getByRole("alert",{name:"文稿暂时无法显示",exact:true})).toBeVisible();
 expect((await host.read("hetu.documents.get",{document_id:id})).data.content).toBe(before.data.content);
 await page.getByRole("button",{name:/^关闭预览 /}).click();const dialog=page.getByRole("dialog",{name:"关闭文稿",exact:true});await expect(dialog).toBeVisible();await dialog.getByRole("button",{name:"取消",exact:true}).click();
 await fault(page,"document",id,false);await page.getByRole("button",{name:"重新显示",exact:true}).click();await expect(page.getByRole("button",{name:"恢复编辑",exact:true})).toBeVisible();await page.getByRole("button",{name:"恢复编辑",exact:true}).click();await expect(editor).toContainText("局部异常后的恢复稿🌿");noExecutionAfter(offset);
 await page.getByRole("button",{name:"保存修订",exact:true}).click();await expect(page.getByText("修订已保存",{exact:true})).toBeVisible();expect((await host.read("hetu.documents.get",{document_id:id})).data.content).toContain("局部异常后的恢复稿🌿");
});

test.describe("聊天恢复",()=>{
 test.use({launch:{client:"codex",surface:"gui",title:"原聊天",model:"gpt-6.1-sol",reasoning_effort:"xhigh"}});
 test("聊天渲染失败后重试保留原线程与草稿，不发新轮次",async({page})=>{
  const input=page.getByRole("textbox",{name:"发送给 Agent",exact:true}),original=await host.sessions.get(host.work),before=original.snapshot();await input.fill("保留当前输入草稿");await input.blur();
  const offset=host.calls.length;await fault(page,"chat",before.session_id!,true);await expect(page.getByRole("alert",{name:"聊天暂时无法显示",exact:true})).toBeVisible();await expect(page.getByRole("tab",{name:"原聊天",exact:true})).toBeVisible();
  await fault(page,"chat",before.session_id!,false);await page.getByRole("button",{name:"重新显示",exact:true}).click();await expect(input).toBeFocused();await expect(input).toHaveText("保留当前输入草稿");noExecutionAfter(offset);
  expect(original.snapshot().thread_id).toBe(before.thread_id);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 });
 test("切换原会话清除前一个聊天的渲染错误，文稿和侧栏仍可使用",async({page})=>{
  const original=await host.sessions.get(host.work),id=original.snapshot().session_id!;const other=await host.sessions.create(host.work,"gui",{client:"codex",surface:"gui",title:"另一聊天",model:"gpt-6.1-sol",reasoning_effort:"xhigh"});await other.start();
  await fault(page,"chat",id,true);await expect(page.getByRole("alert",{name:"聊天暂时无法显示",exact:true})).toBeVisible();await page.getByRole("button",{name:"刷新会话导航",exact:true}).click();await page.locator('.execution-nav-session[data-session-id="'+other.snapshot().session_id+'"]').click();await expect(page.getByRole("textbox",{name:"发送给 Agent",exact:true})).toBeVisible();await expect(page.getByRole("alert",{name:"聊天暂时无法显示",exact:true})).toHaveCount(0);
  expect(other.snapshot().thread_id).not.toBe(original.snapshot().thread_id);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 });
});

test.describe("设置和快捷键",()=>{
 test.use({surface:"settings"});
 test("设置侧栏按当前列表的纵向滚动显示细线",async({page})=>{
  await page.setViewportSize({width:900,height:460});
  const tabs=page.getByRole("tablist",{name:"设置分类"}),search=page.getByRole("combobox",{name:"搜索设置"});
  await expect(tabs).toHaveCSS("box-shadow","none");
  await tabs.evaluate(node=>node.scrollTop=60);
  await expect(tabs).toHaveCSS("box-shadow",/inset/);
  await search.fill("终端");
  const results=page.getByRole("listbox",{name:"设置搜索结果"});
  await expect(results).toHaveCSS("box-shadow","none");
  await results.evaluate(node=>node.scrollTop=60);
  await expect(results).toHaveCSS("box-shadow",/inset/);
  await results.evaluate(node=>node.scrollTop=0);
  await expect(results).toHaveCSS("box-shadow","none");
  await search.fill("");
  await page.setViewportSize({width:600,height:460});
  await expect(tabs).toHaveAttribute("aria-orientation","horizontal");
  await expect(tabs).toHaveCSS("box-shadow","none");
 });
 for(const platform of ["MacIntel","Win32","Linux x86_64"])test.describe(platform,()=>{
  test.use({platform});
  test("按系统显示真实快捷键，搜索、分组、清除与输入法不执行动作",async({page})=>{
   const offset=host.calls.length;await page.getByRole("tab",{name:"快捷键",exact:true}).click();const section=page.getByRole("region",{name:"快捷键",exact:true}),search=section.getByRole("searchbox",{name:"查找快捷键",exact:true});await expect(search).toBeVisible();
   await search.fill(platform==="MacIntel"?"⌘⇧T":"Ctrl+Shift+T");await expect(section.locator('.shortcut-settings-row[data-shortcut="tabs.reopen"]')).toBeVisible();await expect(section.locator('.shortcut-settings-row')).toHaveCount(1);
   await search.dispatchEvent("keydown",{key:"Escape",code:"Escape",isComposing:true});await expect(search).not.toHaveValue("");await search.press("Escape");await expect(search).toHaveValue("");await expect(search).toBeFocused();
   await search.fill(platform==="MacIntel"?"⌃1":"Alt+1");await expect(section.locator('.shortcut-settings-row[data-shortcut="tabs.number"]')).toBeVisible();await expect(section.locator('.shortcut-settings-row')).toHaveCount(1);await search.press("Escape");
   await section.getByRole("navigation",{name:"快捷键分组",exact:true}).getByRole("button",{name:/^终端/}).click();await expect(section.locator('[data-shortcut="terminal.find"] .shortcut-settings-keys')).toHaveAttribute("aria-label",platform==="MacIntel"?"⌘+F":"Ctrl+Shift+F");
   expect(await section.locator('[data-shortcut="tabs.rename"]').count()).toBe(0);await search.fill("不存在的操作");await expect(section.locator(".shortcut-settings-empty")).toBeVisible();await section.getByRole("button",{name:"清除筛选",exact:true}).click();await expect(search).toBeFocused();
   await section.getByRole("navigation",{name:"快捷键分组",exact:true}).getByRole("button",{name:/^所有分组/}).click();await expect(section.locator('[data-shortcut="tabs.rename"]')).toHaveCount(platform==="MacIntel"?1:0);noExecutionAfter(offset);
  });
 });
 test("快捷键在全局设置搜索可达，浅暗宽窄保持尺寸与键盘可达",async({page},info)=>{
  const global=page.getByRole("combobox",{name:"搜索设置",exact:true});await global.fill("keyboard");await page.getByRole("option",{name:/查找快捷键/}).click();await expect(page.getByRole("tab",{name:"快捷键",exact:true})).toHaveAttribute("aria-selected","true");
  const section=page.getByRole("region",{name:"快捷键",exact:true});
  await expect(section.getByRole("searchbox",{name:"查找快捷键",exact:true})).toBeFocused();
  for(const appearance of ["light","dark"])for(const width of [1440,900,360]){
   await page.evaluate(appearance=>(window as any).sessionFixture.theme(appearance),appearance);await page.setViewportSize({width,height:850});await expect(section).toBeVisible();
  const layout=await section.evaluate(node=>({overflow:node.scrollWidth-node.clientWidth,font:getComputedStyle(node.querySelector("kbd")!).fontSize,titleFont:getComputedStyle(node.querySelector("h2")!).fontSize,keyHeight:node.querySelector("kbd")!.getBoundingClientRect().height}));expect(layout.overflow).toBeLessThanOrEqual(1);expect(layout.font).toBe("12px");expect(layout.titleFont).toBe("14px");expect(layout.keyHeight).toBeGreaterThanOrEqual(22);await page.screenshot({path:info.outputPath("shortcuts-"+appearance+"-"+width+".png")});
  }
 });
 test("设置内页异常可切换分类和重试，恢复不会写入偏好或启动会话",async({page})=>{
  await page.getByRole("tab",{name:"快捷键",exact:true}).click();const offset=host.calls.length;await fault(page,"settings","shortcuts",true);await expect(page.getByRole("alert",{name:"设置暂时无法显示",exact:true})).toBeVisible();
  await page.getByRole("tab",{name:"通用",exact:true}).click();await expect(page.getByRole("alert",{name:"设置暂时无法显示",exact:true})).toHaveCount(0);
  await fault(page,"settings","shortcuts",false);await page.getByRole("tab",{name:"快捷键",exact:true}).click();await expect(page.getByRole("region",{name:"快捷键",exact:true})).toBeVisible();noExecutionAfter(offset);expect(host.calls.slice(offset).filter(row=>row.method==="settings"&&["update","commit","manual"].includes(row.args[0]))).toEqual([]);
 });
});
