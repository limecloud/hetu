import {test,expect,type Page} from "@playwright/test";
import {writeFile} from "node:fs/promises";
import {sessionWorkspaceHost,connectSessionWorkspacePage} from "./session-workspace-host.ts";

let host:Awaited<ReturnType<typeof sessionWorkspaceHost>>;
test.beforeEach(async({page})=>{host=await sessionWorkspaceHost();await connectSessionWorkspacePage(page,host,{platform:"MacIntel",view:"settings"});await page.getByRole("tab",{name:"快捷键",exact:true}).click();});
test.afterEach(async({page},info)=>{if(info.status!==info.expectedStatus)await page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});await writeFile(info.outputPath("host-calls.json"),JSON.stringify(host.calls,null,2));await page.close();await host.close();});
const row=(page:Page,id:string)=>page.locator('[data-shortcut="'+id+'"]');
async function record(page:Page,id:string,keys:string){const item=row(page,id);await item.getByRole("button",{name:/^录制 /}).first().click();await expect(item.getByRole("button",{name:/^录制 /}).first()).toHaveAttribute("aria-pressed","true");await page.keyboard.press(keys);await expect(item).toHaveAttribute("data-modified","true");await expect(item.getByRole("button",{name:/^恢复默认 /})).toBeEnabled();}

test("窄窗停用快捷键时状态、标题与操作独立可读",async({page},info)=>{
 const item=row(page,"tabs.previous");
 await item.getByRole("button",{name:/^停用快捷键 /}).click();
 await expect(item.getByText("未绑定",{exact:true})).toBeVisible();
 for(const width of [600,480,360]){
  await page.setViewportSize({width,height:800});
  await item.hover();
  await item.screenshot({path:info.outputPath(`disabled-${width}.png`)});
  const issues=await item.evaluate(node=>{
   const bounds=node.getBoundingClientRect();
   const parts=[...node.querySelectorAll("strong,.shortcut-state,.shortcut-settings-actions button")];
   return parts.filter((part,i)=>{
    const box=part.getBoundingClientRect();
    return box.x<bounds.left||box.right>bounds.right||box.height>40||parts.slice(i+1).some(other=>{
     const rect=other.getBoundingClientRect();
     return rect.left<box.right&&rect.right>box.left&&rect.top<box.bottom&&rect.bottom>box.top;
    });
   }).map(part=>part.textContent||part.getAttribute("aria-label"));
  });
  expect.soft(issues,`${width}px`).toEqual([]);
 }
 await item.getByRole("button",{name:/^启用快捷键 /}).click();
 await expect(item.locator(".shortcut-settings-keys")).toHaveAttribute("aria-label","⇧+⌘+[");
});

test("快捷键偏好读取失败时保留控件入口，重新读取前不按默认执行",async({page})=>{
 host.failPreferenceRead();await page.reload();await expect(page.getByRole("button",{name:"重新读取快捷键",exact:true})).toBeVisible();
 const offset=host.calls.length;await page.keyboard.press("Meta+Comma");expect(host.calls.slice(offset).filter(value=>value.method==="settingsWindow")).toHaveLength(0);
 await page.getByRole("button",{name:"重新读取快捷键",exact:true}).click();await expect(page.getByRole("button",{name:"重新读取快捷键",exact:true})).toHaveCount(0);await page.keyboard.press("Meta+Comma");await expect.poll(()=>host.calls.slice(offset).filter(value=>value.method==="settingsWindow"&&value.args[0]==="open").length).toBe(1);
});

test("行内录制、追加移除、停用启用和默认恢复保存同一Core设置",async({page})=>{
 const initial=await host.settings.preferences(),item=row(page,"tabs.previous");await record(page,"tabs.previous","Control+Alt+j");await expect(item.locator(".shortcut-settings-keys")).toHaveAttribute("aria-label","⌃+⌥+J");
 expect((await host.settings.preferences()).preferences.shortcuts.bindings["tabs.previous"]).toEqual([{code:"KeyJ",ctrl:true,alt:true}]);
 await item.getByRole("button",{name:/^添加快捷键 /}).click();await expect(item.getByRole("status").last()).toContainText("Escape");await page.keyboard.press("Control+Alt+h");await expect(item.getByRole("button",{name:/^录制 /})).toHaveCount(2);
 await item.getByRole("button",{name:/^移除 .* 2$/}).click();await expect(item.getByRole("button",{name:/^录制 /})).toHaveCount(1);
 await item.getByRole("button",{name:/^停用快捷键 /}).click();await expect(item.getByText("未绑定",{exact:true})).toBeVisible();await item.getByRole("button",{name:/^启用快捷键 /}).click();await expect(item.locator(".shortcut-settings-keys")).toHaveAttribute("aria-label","⌃+⌥+J");
 await page.getByRole("navigation",{name:"快捷键状态",exact:true}).getByRole("button",{name:/^已修改/}).click();await expect(page.locator(".shortcut-settings-row")).toHaveCount(1);await item.getByRole("button",{name:/^恢复默认 /}).click();await expect(page.locator(".shortcut-settings-empty")).toContainText("没有匹配的快捷键");
 await expect.poll(async()=>(await host.settings.preferences()).preferences.shortcuts.bindings).toEqual({});const state=await host.settings.preferences();expect(state.revision).toBeGreaterThan(initial.revision);
 await page.reload();await page.getByRole("tab",{name:"快捷键",exact:true}).click();await expect(row(page,"tabs.previous").locator(".shortcut-settings-keys")).toHaveAttribute("aria-label","⇧+⌘+[");
});

test("冲突、输入法、Escape与失焦不会执行旧动作或保存非法按键",async({page})=>{
 const item=row(page,"tabs.close"),before=await host.settings.preferences();await item.getByRole("button",{name:/^录制 /}).click();await expect(item.getByRole("button",{name:/^录制 /})).toHaveAttribute("aria-pressed","true");await page.keyboard.press("Meta+p");await expect(item.getByRole("alert")).toContainText("冲突");expect((await host.settings.preferences()).revision).toBe(before.revision);
 await item.getByRole("button",{name:/^录制 /}).click();await expect(item.getByRole("button",{name:/^录制 /})).toHaveAttribute("aria-pressed","true");await page.keyboard.press("Escape");await expect(item.getByRole("button",{name:/^录制 /})).toHaveAttribute("aria-pressed","false");
 await item.getByRole("button",{name:/^录制 /}).click();await expect(item.getByRole("button",{name:/^录制 /})).toHaveAttribute("aria-pressed","true");await page.keyboard.press("Control");await expect(item.getByRole("button",{name:/^录制 /})).toHaveAttribute("aria-pressed","true");await page.keyboard.press("Escape");
 await item.getByRole("button",{name:/^录制 /}).click();await expect(item.getByRole("button",{name:/^录制 /})).toHaveAttribute("aria-pressed","true");await item.getByRole("button",{name:/^录制 /}).dispatchEvent("keydown",{key:"j",code:"KeyJ",ctrlKey:true,altKey:true,isComposing:true});await expect(item.getByRole("button",{name:/^录制 /})).toHaveAttribute("aria-pressed","true");await page.keyboard.press("Escape");
 await item.getByRole("button",{name:/^录制 /}).click();await page.evaluate(()=>window.dispatchEvent(new Event("blur")));await expect(item.getByRole("button",{name:/^录制 /})).toHaveAttribute("aria-pressed","false");
 await item.getByRole("button",{name:/^录制 /}).click();await expect(item.getByRole("button",{name:/^录制 /})).toHaveAttribute("aria-pressed","true");await page.evaluate(()=>(window as any).sessionFixture.nativeBlur());await expect(item.getByRole("button",{name:/^录制 /})).toHaveAttribute("aria-pressed","false");
 expect((await host.settings.preferences()).revision).toBe(before.revision);expect(host.calls.filter(value=>value.method==="agentSession"&&["new","stop","send"].includes(value.args[0]))).toHaveLength(0);
});

test("标签前后方向与最近标签释放跟随录制的新按键",async({page,context})=>{
 await record(page,"tabs.previous","Control+Alt+j");await record(page,"tabs.recent","Alt+F9");
 const second=await host.sessions.create(host.work,"tui",{client:"shell",surface:"tui",title:"第二终端"});await second.start();
 const third=await host.sessions.create(host.work,"tui",{client:"shell",surface:"tui",title:"第三终端"});await third.start();
 const workspace=await context.newPage();try{
  await connectSessionWorkspacePage(workspace,host,{platform:"MacIntel"});await workspace.getByRole("button",{name:"刷新会话导航",exact:true}).click();
  for(const id of [host.original.session_id,second.snapshot().session_id,third.snapshot().session_id]){await workspace.locator('.execution-nav-session[data-session-id="'+id+'"]').click();await expect(workspace.locator('.execution-tab[data-session-id="'+id+'"] [role="tab"]')).toHaveAttribute("aria-selected","true");}
  await workspace.locator('.execution-pane[data-active="true"] .xterm-helper-textarea').focus();await workspace.keyboard.press("Control+Alt+j");await expect(workspace.getByRole("tab",{name:"第二终端",exact:true})).toHaveAttribute("aria-selected","true");
  await workspace.keyboard.down("Alt");await workspace.keyboard.press("F9");await expect(workspace.getByRole("listbox",{name:"切换标签",exact:true})).toBeVisible();await expect(workspace.getByRole("tab",{name:"第二终端",exact:true})).toHaveAttribute("aria-selected","true");await workspace.keyboard.up("Alt");await expect(workspace.getByRole("listbox",{name:"切换标签",exact:true})).toHaveCount(0);await expect(workspace.getByRole("tab",{name:"第三终端",exact:true})).toHaveAttribute("aria-selected","true");
 }finally{await workspace.close();}
});

test("改绑实际分屏和查找，终端优先放行PTY，另一工作面同步生效",async({page,context})=>{
 await record(page,"panes.right","Control+Alt+F6");await record(page,"terminal.find","Control+Alt+F7");
 const workspace=await context.newPage();try{
  await connectSessionWorkspacePage(workspace,host,{platform:"MacIntel"});await expect(workspace.locator(".xterm-helper-textarea")).toBeVisible();await workspace.locator(".xterm-helper-textarea").focus();
  await workspace.keyboard.press("Meta+d");await workspace.keyboard.press("Control+Alt+F6");await expect(workspace.locator(".execution-pane")).toHaveCount(2);
  const terminal=workspace.locator('.execution-pane[data-active="true"] .xterm-helper-textarea');await terminal.focus();await workspace.keyboard.press("Control+Alt+F7");await expect(workspace.getByRole("textbox",{name:"查找终端内容",exact:true})).toBeVisible();await workspace.keyboard.press("Escape");
  await page.getByRole("combobox",{name:"终端内快捷键",exact:true}).selectOption("terminal-first");await expect.poll(async()=>(await host.settings.preferences()).preferences.shortcuts.terminal_policy).toBe("terminal-first");
  await expect(workspace.locator("html")).toHaveAttribute("data-shortcut-policy","terminal-first");await workspace.bringToFront();await terminal.focus();await expect(terminal).toBeFocused();const offset=host.calls.length;await workspace.keyboard.press("Control+Alt+F6");await expect.poll(()=>host.calls.slice(offset).filter(value=>value.method==="agentSession"&&value.args[0]==="terminal_input").length).toBeGreaterThan(0);await expect(workspace.locator(".execution-pane")).toHaveCount(2);
  expect(host.calls.slice(offset).filter(value=>value.method==="agentSession"&&value.args[0]==="new")).toHaveLength(0);
 }finally{await workspace.close();}
});

test("保存回执丢失时核对原操作，不用新键重复保存",async({page})=>{
 host.failPreferenceReceipt();const item=row(page,"tabs.previous");await item.getByRole("button",{name:/^录制 /}).click();await expect(item.getByRole("button",{name:/^录制 /})).toHaveAttribute("aria-pressed","true");await page.keyboard.press("Control+Alt+j");await expect(page.getByRole("button",{name:"核对原保存",exact:true})).toBeVisible();
 const pending=await host.settings.journal();expect(pending?.status).toBe("pending");const key=pending!.input.operation_key;await page.getByRole("button",{name:"核对原保存",exact:true}).click();await expect(page.getByRole("button",{name:"核对原保存",exact:true})).toHaveCount(0);
 expect(await host.settings.journal()).toBe(null);expect((await host.settings.preferences()).preferences.shortcuts.bindings["tabs.previous"]).toEqual([{code:"KeyJ",ctrl:true,alt:true}]);expect(key).toBeTruthy();
 expect(host.calls.filter(value=>value.method==="settings"&&value.args[0]==="update")).toHaveLength(1);
});
