import {expect} from "./fixtures/prompt.ts";
import {test,type Page,type Locator} from "@playwright/test";
import {readFile,writeFile} from "node:fs/promises";
import {launchExecutionWorkspace,createExecutionChat,openExecutionCore} from "./fixtures/execution-workspace.ts";
import {closeApplication,openSettings,closeSettings} from "./navigation.ts";
import {machineBinary} from "./acceptance-paths.ts";
import {spawnSync} from "node:child_process";
import path from "node:path";

const mod=process.platform==="darwin"?"Meta":"Control";
const numberMod=process.platform==="darwin"?"Control":"Alt";
const tab=(pane:Locator,id:string)=>pane.locator('.execution-tab[data-session-id="'+id+'"]');
const active=async(pane:Locator,id:string)=>{await expect(tab(pane,id).getByRole("tab")).toHaveAttribute("aria-selected","true");await expect(tab(pane,id).getByRole("tab")).toBeEnabled();};
const get=(page:Page,work?:any,id?:string)=>page.evaluate(({work,id})=>window.hetuDesktop.agentSession("get",{...(work?{work_ref:work}:{scope:"library"}),...(id?{session_id:id}:{})}),{work,id});
const identity=(row:any)=>({session_id:row.session_id,thread_id:row.thread_id,generation:row.generation,messages:row.messages.length});
const switcher=(page:Page)=>page.getByRole("listbox",{name:"切换标签",exact:true});
async function preview(page:Page,reverse=false){await page.keyboard.down("Control");if(reverse)await page.keyboard.down("Shift");await page.keyboard.press("Tab");if(reverse)await page.keyboard.up("Shift");}
async function context(page:Page,row:Locator){await row.getByRole("tab").click({button:"right"});return page.getByRole("menu",{name:"会话标签",exact:true});}

test("最近标签按住预选、取消和慢回执提交只切换原会话，重载保留MRU",async({},info)=>{
  test.setTimeout(150000);const r=await launchExecutionWorkspace({evidence:info.outputDir}),pane=r.page.locator(".execution-pane").first(),input=pane.locator(".agent-prompt-editor");
  try{
    const nativeWindow=await r.application.browserWindow(r.page);const nativeId=await nativeWindow.evaluate(window=>window.id);
    await r.application.evaluate(({BrowserWindow},id)=>{const owner=BrowserWindow.fromId(id)!;(globalThis as any).__navigationNativeEvents=[];(globalThis as any).__navigationFocusOwner=owner;for(const type of ["focus","blur"])owner.on(type,()=>{(globalThis as any).__navigationNativeEvents.push({type,focused:owner.isFocused(),at:Date.now()});});},nativeId);
    const rows=[];
    for(const draft of ["原草稿 A","原草稿 B","原草稿 C"]){await createExecutionChat(r.page,"kilo");const row=await get(r.page);await r.page.evaluate(({id,title})=>window.hetuDesktop.agentSession("rename",{scope:"library",session_id:id,title}),{id:row.session_id,title:draft.replace("原草稿","会话")});rows.push(await get(r.page));await input.fill(draft);}
    const [a,b,c]=rows;
    await tab(pane,a.session_id).getByRole("tab").click();await active(pane,a.session_id);await tab(pane,c.session_id).getByRole("tab").click();await active(pane,c.session_id);await input.focus();
    const before=await get(r.page);
    await preview(r.page);await expect(switcher(r.page).getByRole("option",{selected:true})).toHaveText(a.title);await active(pane,c.session_id);await expect(input).toHavePromptText("原草稿 C");expect(identity(await get(r.page))).toEqual(identity(before));
    await r.page.keyboard.down("Tab");await r.page.keyboard.down("Tab");await r.page.keyboard.up("Tab");await expect(switcher(r.page).getByRole("option",{selected:true})).toHaveText(b.title);
    await r.page.keyboard.press("Escape");await r.page.keyboard.up("Control");await expect(switcher(r.page)).toHaveCount(0);await active(pane,c.session_id);
    await preview(r.page,true);await expect(switcher(r.page).getByRole("option",{selected:true})).toHaveText(b.title);
    // 当前隔离WindowServer不授予原生焦点；此处只验证Electron事件接线，实机失焦另行验收。
    await r.application.evaluate(()=>(globalThis as any).__navigationFocusOwner.emit("blur"));await expect(switcher(r.page)).toHaveCount(0);await r.page.keyboard.up("Control");await active(pane,c.session_id);
    await r.application.evaluate(({ipcMain},id)=>{const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:agent-session");(globalThis as any).__navigationStarts=0;handlers.set("desktop:agent-session",async(event:any,method:string,input:any)=>{if(method==="get"&&input.session_id===id&&!(globalThis as any).__navigationStarts){(globalThis as any).__navigationStarts=1;await new Promise<void>(resolve=>{(globalThis as any).__navigationRelease=resolve;});}return original(event,method,input);});},a.session_id);
    await preview(r.page);await r.page.keyboard.up("Control");await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__navigationStarts)).toBe(1);
    await r.page.keyboard.press(mod+"+Shift+BracketRight");await r.application.evaluate(()=>(globalThis as any).__navigationRelease());
    await active(pane,a.session_id);await expect(input).toHavePromptText("原草稿 A");await expect(input).toBeFocused();expect(await r.application.evaluate(()=>(globalThis as any).__navigationStarts)).toBe(1);
    await r.page.reload();await expect(r.page.getByRole("button",{name:"刷新创作库",exact:true})).toBeEnabled({timeout:30000});await r.page.getByRole("button",{name:"AI 工作区",exact:true}).click();await active(pane,a.session_id);
    await input.focus();await preview(r.page);await expect(switcher(r.page).getByRole("option",{selected:true})).toHaveText(c.title);await r.page.keyboard.press("Escape");await r.page.keyboard.up("Control");
    const orderState=await r.page.evaluate(()=>window.hetuDesktop.settings("get"));await r.page.evaluate(revision=>window.hetuDesktop.settings("update",{expected_revision:revision,patch:{agent_session:{ctrl_tab_order:"sequential"}}}),orderState.revision);await preview(r.page);await expect(switcher(r.page).getByRole("option",{selected:true})).toHaveText(b.title);await r.page.keyboard.press("Escape");await r.page.keyboard.up("Control");
    await preview(r.page);await input.dispatchEvent("keyup",{key:"Tab",code:"Tab",ctrlKey:false});await active(pane,b.session_id);await r.page.keyboard.up("Control");await expect(input).toBeFocused();await active(pane,b.session_id);
    for(const width of [1200,360])for(const appearance of ["light","dark"] as const){
      const state=await r.page.evaluate(()=>window.hetuDesktop.settings("get"));await r.page.evaluate(({revision,appearance})=>window.hetuDesktop.settings("update",{expected_revision:revision,patch:{appearance}}),{revision:state.revision,appearance});await r.page.setViewportSize({width,height:850});
      await preview(r.page);const box=await switcher(r.page).boundingBox();expect(box!.width).toBe(Math.min(360,width-48));expect(box!.y).toBeCloseTo(102,0);await expect(switcher(r.page).getByRole("option").first()).toHaveCSS("height","24px");await r.page.screenshot({path:info.outputPath(`recent-${appearance}-${width}.png`)});await r.page.keyboard.press("Escape");await r.page.keyboard.up("Control");
    }
    for(const row of rows)expect(identity(await get(r.page,undefined,row.session_id))).toEqual(identity(row));
    expect(await readFile(r.wire,"utf8")).not.toContain('"method":"session/prompt"');
  }finally{await r.application.evaluate(()=>(globalThis as any).__navigationRelease?.()).catch(()=>{});await writeFile(info.outputPath("native-focus.json"),JSON.stringify(await r.application.evaluate(({BrowserWindow})=>({trigger:"isolated-electron-event-fixture",system_focus_verified:false,events:(globalThis as any).__navigationNativeEvents,windows:BrowserWindow.getAllWindows().map(window=>({id:window.id,visible:window.isVisible(),focused:window.isFocused(),url:window.webContents.getURL()}))})),null,2));await writeFile(info.outputPath("final-aria.txt"),await r.page.locator("body").ariaSnapshot().catch(String));await closeApplication(r.application);}
});

test("会话与未保存文稿按类型和数字切换，重开保持原顺序、恢复稿和线程",async({},info)=>{
  test.setTimeout(180000);const r=await launchExecutionWorkspace({seedWork:true,evidence:info.outputDir}),core=await openExecutionCore(r);
  const call=async(action:string,input:any)=>{const value=await core.request("workspace/request",{action,contract_revision:"1",input});expect(value.status,JSON.stringify(value)).toBe("succeeded");return value.data as any;};
  try{
    await call("hetu.documents.create",{kind:"novel_chapter",title:"第二章 夜航",source_format:"markdown",content:"夜航的原文。",operation_key:"navigation-second"});
    await r.page.evaluate(async()=>{const state=await window.hetuDesktop.settings("get");await window.hetuDesktop.settings("update",{expected_revision:state.revision,patch:{autosave:false}});});
    await r.page.getByRole("dialog",{name:"创建会话",exact:true}).getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});
    await createExecutionChat(r.page,"kilo");const a=await get(r.page,r.work);await createExecutionChat(r.page,"kilo");const b=await get(r.page,r.work),pane=r.page.locator(".execution-pane").first(),input=pane.locator(".agent-prompt-editor");await input.fill("关闭后仍在原线程的草稿 B");
    await pane.getByRole("button",{name:"作品目录",exact:true}).click();const directory=r.page.getByRole("complementary",{name:"作品目录",exact:true});
    await directory.getByRole("button",{name:"第一章 灯塔",exact:true}).dblclick();const editor=pane.locator(".agent-content-document:visible .cm-content");await expect(editor).toBeVisible();await editor.click();await r.page.keyboard.type("标签导航未保存修改。");const retained=await editor.elementHandle();
    await directory.getByRole("button",{name:"第二章 夜航",exact:true}).dblclick();await expect(editor).toContainText("夜航的原文。");
    await editor.press(mod+"+Alt+BracketLeft");await expect(editor).toContainText("标签导航未保存修改。");await expect(editor).toBeFocused();expect(await retained!.evaluate(node=>node.isConnected)).toBe(true);
    await preview(r.page);await expect(switcher(r.page).getByRole("option").filter({has:r.page.locator('[aria-label="有未保存修改"]')})).toHaveCount(1);await r.page.keyboard.press("Escape");await r.page.keyboard.up("Control");
    await editor.press(mod+"+Shift+BracketLeft");await active(pane,b.session_id);await expect(input).toBeFocused();await expect(input).toHavePromptText("关闭后仍在原线程的草稿 B");
    await input.press("Control+PageUp");await active(pane,a.session_id);await expect(input).toBeFocused();await input.press(numberMod+"+Digit4");await expect(editor).toContainText("夜航的原文。");await expect(editor).toBeFocused();
    await editor.press(numberMod+"+Digit3");await expect(editor).toContainText("标签导航未保存修改。");await editor.press(mod+"+w");const close=r.page.getByRole("dialog",{name:"关闭文稿",exact:true});await close.getByRole("button",{name:"保留恢复稿",exact:true}).click();await expect(close).toHaveCount(0);
    await r.page.keyboard.press(mod+"+Shift+KeyT");await expect(pane.locator(".agent-content-document:visible").getByRole("button",{name:"恢复编辑",exact:true})).toBeVisible();await pane.getByRole("button",{name:"恢复编辑",exact:true}).click();await expect(editor).toContainText("标签导航未保存修改。");
    await tab(pane,b.session_id).getByRole("tab").click({button:"middle"});await expect(tab(pane,b.session_id)).toHaveCount(0);await expect(editor).toBeVisible();
    await editor.press(mod+"+Shift+KeyT");await active(pane,b.session_id);await expect(input).toBeVisible();await expect(input).toHavePromptText("关闭后仍在原线程的草稿 B");await expect(input).toBeFocused();
    await (await context(r.page,tab(pane,a.session_id))).getByRole("menuitem",{name:"关闭所有会话标签",exact:true}).click();await expect(pane.locator(".execution-tab")).toHaveCount(0);await expect(editor).toBeVisible();await expect(editor).toContainText("标签导航未保存修改。");
    await r.application.evaluate(({dialog})=>{const original=dialog.showMessageBox;(globalThis as any).__navigationRecoveryPrompts=0;dialog.showMessageBox=(async(...args:any[])=>{if(args.some(value=>value?.message==="修改尚未保存到作品。")){(globalThis as any).__navigationRecoveryPrompts++;return {response:1,checkboxChecked:false};}return (original as any)(...args);}) as typeof original;});
    await r.page.reload();await expect(r.page.getByRole("button",{name:"刷新创作库",exact:true})).toBeEnabled({timeout:30000});await r.page.getByRole("button",{name:"AI 工作区",exact:true}).click();await expect(pane.locator(".execution-tab")).toHaveCount(0);await expect(pane.getByRole("button",{name:"恢复编辑",exact:true})).toBeVisible();expect(await r.application.evaluate(()=>(globalThis as any).__navigationRecoveryPrompts)).toBe(1);
    await r.page.keyboard.press(mod+"+Shift+KeyT");await active(pane,b.session_id);await expect(input).toBeFocused();await input.press(mod+"+Shift+KeyT");await active(pane,a.session_id);await expect.poll(()=>pane.locator(".execution-tab").evaluateAll(rows=>rows.map(row=>(row as HTMLElement).dataset.sessionId))).toEqual([a.session_id,b.session_id]);
    for(const row of [a,b])expect(identity(await get(r.page,r.work,row.session_id))).toEqual(identity(row));
    expect(await readFile(r.wire,"utf8")).not.toContain('"method":"session/prompt"');await r.page.screenshot({path:info.outputPath("reopened-original-tabs.png")});
  }finally{await writeFile(info.outputPath("final-aria.txt"),await r.page.locator("body").ariaSnapshot().catch(String));await closeApplication(r.application);await core.close();}
});

test("活动窗格隔离快捷键与关闭历史，移动不登记关闭，失败重开可沿原记录继续",async({},info)=>{
  test.setTimeout(150000);const r=await launchExecutionWorkspace({evidence:info.outputDir}),panes=r.page.locator(".execution-pane"),first=panes.first();
  try{
    await createExecutionChat(r.page,"kilo");const a=await get(r.page);await createExecutionChat(r.page,"kilo");const b=await get(r.page);
    await first.getByRole("button",{name:"向右分屏",exact:true}).click();const second=panes.nth(1);await second.locator('[role="option"][id$="'+a.session_id+'"]').click();await second.locator(".agent-prompt-editor").fill("第二窗格独立草稿 A");
    await first.locator(".agent-prompt-editor").click();await preview(r.page);await expect(switcher(r.page)).toHaveCount(0);await r.page.keyboard.up("Control");await active(first,b.session_id);await active(second,a.session_id);
    await tab(first,b.session_id).getByRole("tab").click({button:"right"});await r.page.getByRole("menu",{name:"会话标签",exact:true}).getByRole("menuitem",{name:"移动到已有窗格",exact:true}).hover();await r.page.getByRole("menu",{name:"移动到已有窗格",exact:true}).getByRole("menuitem").click();await expect(tab(second,b.session_id)).toBeVisible();await expect(first.locator(".execution-tab")).toHaveCount(0);
    await first.click();await r.page.keyboard.press(mod+"+Shift+KeyT");await expect(first.locator(".execution-tab")).toHaveCount(0);
    await second.locator(".agent-prompt-editor").click();await tab(second,b.session_id).getByRole("tab").click({button:"middle"});await active(second,a.session_id);
    await r.application.evaluate(({ipcMain},id)=>{const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:agent-session");let fail=true;handlers.set("desktop:agent-session",(event:any,method:string,input:any)=>{if(fail&&method==="select"&&input.session_id===id){fail=false;throw Error("隔离重开回执失败");}return original(event,method,input);});},b.session_id);
    await r.page.keyboard.press(mod+"+Shift+KeyT");await expect(r.page.getByText("隔离重开回执失败",{exact:false})).toBeVisible();await expect(tab(second,b.session_id)).toHaveCount(0);await expect(second.locator(".agent-prompt-editor")).toHavePromptText("第二窗格独立草稿 A");
    await r.page.keyboard.press(mod+"+Shift+KeyT");await active(second,b.session_id);await expect(second.locator(".agent-prompt-editor")).toBeFocused();
    await tab(second,b.session_id).getByRole("tab").dblclick();const rename=second.getByRole("textbox",{name:"会话名称",exact:true});await rename.fill("输入法与快捷键");await rename.press("Control+Tab");await expect(switcher(r.page)).toHaveCount(0);await rename.press("Escape");
    await second.locator(".agent-prompt-editor").dispatchEvent("keydown",{key:"Tab",code:"Tab",ctrlKey:true,isComposing:true});await expect(switcher(r.page)).toHaveCount(0);
    expect(await readFile(r.wire,"utf8")).not.toContain('"method":"session/prompt"');
  }finally{await writeFile(info.outputPath("final-aria.txt"),await r.page.locator("body").ariaSnapshot().catch(String));await closeApplication(r.application);}
});

test("真实PTY切换与重开不透传控制键，不创建第二执行端",async({},info)=>{
  test.setTimeout(120000);const r=await launchExecutionWorkspace({evidence:info.outputDir}),pane=r.page.locator(".execution-pane").first();
  try{
    await createExecutionChat(r.page,"kilo");const chat=await get(r.page);await pane.locator(".agent-prompt-editor").fill("GUI独立草稿");
    await pane.getByRole("button",{name:"新建会话",exact:true}).click();const creation=r.page.getByRole("dialog",{name:"创建会话",exact:true});await creation.getByRole("button",{name:/^引擎(?: |$)/}).click();const catalog=await r.page.evaluate(()=>window.hetuDesktop.agentSession("catalog"));await creation.getByRole("tab",{name:catalog.find((item:any)=>item.id==="claude-agent-teams").name,exact:true}).click();await creation.getByRole("button",{name:"打开终端",exact:true}).click();await expect(creation).toHaveCount(0);
    const terminal=pane.locator(".xterm-helper-textarea");await expect(pane.locator(".xterm-accessibility-tree")).toContainText("REAL-BOT-PTY-READY");const original=await get(r.page);await active(pane,original.session_id);await terminal.focus();
    await preview(r.page);await r.page.keyboard.up("Control");await active(pane,chat.session_id);await expect(pane.locator(".agent-prompt-editor")).toHavePromptText("GUI独立草稿");await expect(pane.locator(".agent-prompt-editor")).toBeFocused();
    await r.page.keyboard.press("Control+PageDown");await active(pane,original.session_id);await expect(terminal).toBeFocused();
    await terminal.press(mod+"+Alt+BracketLeft");await active(pane,original.session_id);await terminal.press(mod+"+w");await expect(tab(pane,original.session_id)).toHaveCount(0);await r.page.keyboard.press(mod+"+Shift+KeyT");await active(pane,original.session_id);await expect(terminal).toBeFocused();
    await expect(pane.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");
    const before=(await readFile(r.wire,"utf8")).trim().split("\n").filter(Boolean).map(line=>JSON.parse(line));expect(before.filter(row=>row.kind==="tui-start")).toHaveLength(1);expect(before.filter(row=>row.kind==="tui-input")).toEqual([]);
    await expect(terminal).toBeFocused();
    await r.page.keyboard.type("ORIGINAL-PTY-INPUT");await expect.poll(async()=>{const rows=(await readFile(r.wire,"utf8")).trim().split("\n").filter(Boolean).map(line=>JSON.parse(line));return rows.filter(row=>row.kind==="tui-input").map(row=>row.data).join("");}).toBe("ORIGINAL-PTY-INPUT");expect(identity(await get(r.page))).toEqual(identity(original));await r.page.screenshot({path:info.outputPath("original-pty-reopened.png")});
  }finally{await writeFile(info.outputPath("final-aria.txt"),await r.page.locator("body").ariaSnapshot().catch(String));await closeApplication(r.application);}
});

test("Bot复用最近标签与原聊天恢复，顺序设置经CLI回读且不同Bot历史隔离",async({},info)=>{
  test.setTimeout(180000);const r=await launchExecutionWorkspace({seedWork:true,evidence:info.outputDir});
  const request=async(input:any)=>{const value=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(value.status,JSON.stringify(value)).toBe("succeeded");return value.data;};
  try{
    await r.page.getByRole("dialog",{name:"创建会话",exact:true}).getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});await createExecutionChat(r.page,"kilo");
    const settings=await openSettings(r.application,r.page);await settings.getByRole("tab",{name:"外观",exact:true}).click();await settings.getByRole("combobox",{name:"标签切换顺序",exact:true}).selectOption("sequential");await expect.poll(async()=>r.page.evaluate(async()=>(await window.hetuDesktop.settings("get")).preferences.agent_session.ctrl_tab_order)).toBe("sequential");await closeSettings(settings,r.page);
    const cli=spawnSync(machineBinary("hetu"),["--client","generic","--collaboration-dir",r.collaboration,"call","hetu.local_settings.get","--input","-"],{input:"{}",encoding:"utf8",env:{...process.env,HETU_LOCAL_SETTINGS_DIR:path.join(r.profile,"local-settings")},timeout:30000});expect(cli.status,cli.stderr+cli.stdout).toBe(0);expect(JSON.parse(cli.stdout).data.preferences.agent_session.ctrl_tab_order).toBe("sequential");
    const bots=[];for(const name of ["导航助手 A","导航助手 B"]){const bot=await request({method:"create",config:{name,purpose:"只核对当前作者目标。",execution:{provider_id:"kilo",surface:"gui",model_id:"test-model"}},operation_key:"navigation-bot-"+name});bots.push(bot);}
    const sessions=[];for(let index=0;index<3;index++){const bot=bots[index===2?1:0],created=(await request({method:"session_create",expected_ref:bot.bot_ref,operation_key:"navigation-chat-"+index})).result,started=(await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"navigation-start-"+index})).result;await request({method:"session_draft",session_id:started.session_id,generation:started.generation,data:"Bot原草稿 "+index,operation_key:"navigation-draft-"+index});sessions.push(started);}
    const listed=await request({method:"sessions",bot_id:bots[0].bot_ref.bot_id}),[primary,secondary]=listed.sessions.map((row:any)=>sessions.find(session=>session.session_id===row.session_id));expect(primary).toBeTruthy();expect(secondary).toBeTruthy();const savedDraft=(row:any)=>"Bot原草稿 "+sessions.indexOf(row);
    await r.page.getByRole("button",{name:"Bots",exact:true}).click();const panel=r.page.getByRole("region",{name:"Bots",exact:true});await panel.locator(".external-bot-row").filter({hasText:"导航助手 A"}).click();const input=panel.locator(".agent-prompt-editor");await expect(input).toHavePromptText(savedDraft(primary));
    await panel.locator(".bot-sidebar-chat").filter({hasText:"聊天 2"}).click();await expect(input).toHavePromptText(savedDraft(secondary));await active(panel,secondary.session_id);await input.focus();await preview(r.page);await expect(switcher(r.page).getByRole("option",{selected:true})).toContainText("主聊天");await r.page.keyboard.up("Control");await active(panel,primary.session_id);await expect(input).toBeFocused();
    await tab(panel,secondary.session_id).getByRole("tab").click({button:"middle"});await expect(tab(panel,secondary.session_id)).toHaveCount(0);
    await panel.locator(".external-bot-row").filter({hasText:"导航助手 B"}).click();await expect(input).toHavePromptText("Bot原草稿 2");await active(panel,sessions[2].session_id);await input.press(mod+"+Shift+KeyT");await expect(panel.locator(".execution-tab")).toHaveCount(1);
    await request({method:"session_stop",session_id:secondary.session_id,generation:secondary.generation,operation_key:"navigation-stop-closed"});
    await panel.locator(".external-bot-row").filter({hasText:"导航助手 A"}).click();await expect(input).toHavePromptText(savedDraft(primary));await active(panel,primary.session_id);await input.press(mod+"+Shift+KeyT");await active(panel,secondary.session_id);await expect(input).toHavePromptText(savedDraft(secondary));await expect(input).toBeFocused();
    const restored=await request({method:"session_read",session_id:secondary.session_id,format:"conversation"});expect(restored.state).toBe("ready");expect(restored.generation).toBeGreaterThan(secondary.generation);expect(restored.thread_id).toBe(secondary.thread_id);
    const wire=(await readFile(r.wire,"utf8")).trim().split("\n").filter(Boolean).map(line=>JSON.parse(line));expect(wire.filter(row=>row.method==="session/new")).toHaveLength(4);expect(wire.filter(row=>row.method==="session/prompt")).toHaveLength(0);await r.page.screenshot({path:info.outputPath("bot-original-chat-reopened.png")});
  }finally{await writeFile(info.outputPath("final-aria.txt"),await r.page.locator("body").ariaSnapshot().catch(String));await closeApplication(r.application);}
});

test("资料重开回读原修订，失败保留记录，重载与作品切换不串关闭历史",async({},info)=>{
  test.setTimeout(120000);const r=await launchExecutionWorkspace({seedWork:true,evidence:info.outputDir}),core=await openExecutionCore(r);
  const call=async(action:string,input:any)=>{const value=await core.request("workspace/request",{action,contract_revision:"1",input});expect(value.status,JSON.stringify(value)).toBe("succeeded");return value.data as any;};
  const fields={work_ref:r.work,project_id:null,title:"航海资料",category:"research",body:"原修订的完整航海资料🌿",tags:[],entity_refs:[],source_notes:"隔离验收"};
  try{
    const original=await call("hetu.resources.create",{...fields,operation_key:"navigation-resource"});
    await r.page.getByRole("dialog",{name:"创建会话",exact:true}).getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});await createExecutionChat(r.page,"kilo");const before=await get(r.page,r.work),pane=r.page.locator(".execution-pane").first();
    await pane.getByRole("button",{name:"作品目录",exact:true}).click();await r.page.getByRole("complementary",{name:"作品目录",exact:true}).getByRole("button",{name:"航海资料",exact:true}).dblclick();await expect(pane.locator(".agent-content-reading")).toContainText(fields.body);await r.page.getByRole("button",{name:"关闭预览 航海资料",exact:true}).click();
    const updated=await call("hetu.resources.update",{...fields,body:"作者已保存的新版资料。",resource_id:original.resource.resource_id,expected:{revision:original.resource.revision,sha256:original.sha256},operation_key:"navigation-resource-update"});
    await r.page.reload();await expect(r.page.getByRole("button",{name:"刷新创作库",exact:true})).toBeEnabled({timeout:30000});await r.page.getByRole("button",{name:"AI 工作区",exact:true}).click();await active(pane,before.session_id);
    await r.application.evaluate(({ipcMain})=>{const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:resources");let fail=true;handlers.set("desktop:resources",(event:any,method:string,input:any)=>{if(fail&&method==="get"){fail=false;throw Error("隔离资料回读失败");}return original(event,method,input);});});
    await r.page.keyboard.press(mod+"+Shift+KeyT");await expect(r.page.getByText("隔离资料回读失败",{exact:false})).toBeVisible();await expect(pane.locator(".agent-content-reading")).toHaveCount(0);
    await r.page.keyboard.press(mod+"+Shift+KeyT");await expect(pane.locator(".agent-content-reading")).toContainText(fields.body);await expect(pane.locator(".agent-content-reading")).toBeFocused();await expect(pane.getByText("正在查看旧修订",{exact:true})).toBeVisible();
    expect((await call("hetu.resources.get",{resource_id:original.resource.resource_id})).resource.revision).toBe(updated.resource.revision);expect(identity(await get(r.page,r.work))).toEqual(identity(before));
    await r.page.getByRole("button",{name:"关闭预览 航海资料",exact:true}).click();await r.page.getByRole("button",{name:"显示项目导航",exact:true}).click();await r.page.getByRole("button",{name:"创作库筹备",exact:true}).click();await expect(pane.locator(".agent-content-reading")).toHaveCount(0);const creation=r.page.getByRole("dialog",{name:"创建会话",exact:true});if(await creation.isVisible())await r.page.keyboard.press("Escape");await r.page.keyboard.press(mod+"+Shift+KeyT");await expect(pane.locator(".agent-content-reading")).toHaveCount(0);
    expect(await readFile(r.wire,"utf8")).not.toContain('"method":"session/prompt"');await r.page.screenshot({path:info.outputPath("resource-history-scope.png")});
  }finally{await writeFile(info.outputPath("final-aria.txt"),await r.page.locator("body").ariaSnapshot().catch(String));await closeApplication(r.application);await core.close();}
});
