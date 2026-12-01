import {test as base,expect,type Page} from "@playwright/test";
import {sessionWorkspaceHost,connectSessionWorkspacePage} from "./session-workspace-host.ts";
import type {SessionLaunch} from "../../src/agent-session-contract.ts";

const test=base.extend<{launch:SessionLaunch}>({launch:[{client:"shell",surface:"tui",title:"原终端"},{option:true}]});

let host:Awaited<ReturnType<typeof sessionWorkspaceHost>>;
const errors=new WeakMap<Page,string[]>();
test.beforeEach(async({page,launch})=>{
  host=await sessionWorkspaceHost(launch);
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
  try{
    await page.setViewportSize({width:1200,height:760});await expect.poll(()=>host.resizePending()).toBe(true);
    const before=host.calls.filter(row=>row.method==="agentSession"&&row.args[0]==="view_release").length;await closeSession(page);
    await expect.poll(()=>host.calls.filter(row=>row.method==="agentSession"&&row.args[0]==="view_release").length).toBeGreaterThan(before);
  }finally{host.releaseResize();}
  await expect.poll(()=>host.calls.filter(row=>row.method==="failed:agentSession"&&row.args[0]?.[0]==="terminal_resize").length).toBeGreaterThan(0);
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
  await sessionTab(page).click();await sessionTab(page).click({button:"right"});await page.getByRole("menuitem",{name:"关闭所有标签",exact:true}).click();
  await expect(second).toContainText("第二份未保存稿");await expect(page.locator('.agent-content-tabs [role="tab"]')).toHaveCount(2);expect(await firstNode!.evaluate(node=>node.isConnected)).toBe(true);
  await page.getByRole("button",{name:"保存修订",exact:true}).click();await expect(page.getByText("修订已保存",{exact:true})).toBeVisible();
  const saved=await host.read("hetu.documents.get",{document_id:created.data.document.document_id});expect(saved.data.content).toContain("第二份未保存稿");
  await page.locator('.agent-content-tabs [role="tab"]').first().click();await expect(first).toContainText("第一份未保存稿");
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
  const ids=await page.locator('.execution-tab').evaluateAll(nodes=>nodes.map(node=>(node as HTMLElement).dataset.sessionId));expect(new Set(ids).size).toBe(2);
  await panes.first().getByRole("button",{name:"关闭标签 原终端",exact:true}).click();await expect(panes.first().getByText("打开会话继续",{exact:true})).toBeVisible();
  await page.locator('.execution-nav-session[data-session-id="'+host.original.session_id+'"]').click();await expect(panes.first().locator('.xterm-helper-textarea')).toBeFocused();
  expect((await host.sessions.get(host.work,"tui",ids[1])).snapshot().terminal_connected).toBe(true);expect((await host.sessions.list(host.work))).toHaveLength(2);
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
  test("聊天关闭后目录附加恢复原聊天与草稿，GUI和TUI不创建新轮次",async({page})=>{
    const input=page.getByRole("textbox",{name:"发送给 Agent",exact:true});await input.fill("GUI原未发送稿");await input.blur();
    const original=await host.sessions.get(host.work),snapshot=original.snapshot();await openDocument(page);
    await page.getByRole("button",{name:"关闭标签 原聊天",exact:true}).click();await page.locator('.agent-content-entry').first().click({button:"right"});await page.getByRole("menuitem",{name:"附加到会话",exact:true}).click();
    await expect(input).toBeFocused();await expect(input).toHaveText("GUI原未发送稿");await expect(page.locator('.agent-context-list')).toContainText("第一章 灯塔");
    await page.getByRole("button",{name:"切换到终端",exact:true}).click();await expect(terminal(page)).toBeFocused();await page.getByRole("button",{name:"切换到聊天",exact:true}).click();await expect(input).toBeFocused();
    expect(original.snapshot().thread_id).toBe(snapshot.thread_id);expect(original.snapshot().gui_draft).toBe("GUI原未发送稿");expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  });
});
