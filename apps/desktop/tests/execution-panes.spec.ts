import {expect} from "./fixtures/prompt.ts";
import {test,type Locator} from "@playwright/test";
import {writeFile,readFile} from "node:fs/promises";
import {launchExecutionWorkspace,createExecutionChat} from "./fixtures/execution-workspace.ts";
import {closeApplication} from "./navigation.ts";

test("Orca分屏选择工作面、真实PTY、尺寸与关闭保留原线程且拒绝迟到输入",async({},info)=>{
  test.setTimeout(180000);
  const r=await launchExecutionWorkspace({evidence:info.outputDir}),errors:string[]=[];
  r.page.on("pageerror",error=>errors.push(error.message));
  const get=(id?:string)=>r.page.evaluate(id=>window.hetuDesktop.agentSession("get",{scope:"library",...(id?{session_id:id}:{})}),id);
  const identity=(value:any)=>({session_id:value.session_id,thread_id:value.thread_id,generation:value.generation});
  const menu=async(pane:Locator,label:string)=>{await pane.getByLabel("会话操作",{exact:true}).click();await r.page.getByRole("menu",{name:"会话操作",exact:true}).getByRole("menuitem",{name:label,exact:true}).click();};
  try{
    await createExecutionChat(r.page,"kilo");const a=await get();
    const panes=r.page.locator(".execution-pane"),first=panes.first(),input=first.locator(".agent-prompt-editor");
    await input.fill("原GUI草稿保持🌿");
    await first.getByRole("button",{name:"向右分屏",exact:true}).click();await expect(panes).toHaveCount(2);
    const second=panes.nth(1),landing=second.getByRole("combobox",{name:"搜索智能体和会话",exact:true});await expect(landing).toBeFocused();
    expect(identity(await get(a.session_id))).toEqual(identity(a));expect((await get(a.session_id)).draft).toBe("原GUI草稿保持🌿");
    await expect(input).toHavePromptText("原GUI草稿保持🌿");
    const wireBefore=await readFile(r.wire,"utf8");expect(wireBefore).not.toContain('"method":"session/prompt"');
    await landing.fill("终端");await landing.press("Enter");await expect(second.locator(".xterm-helper-textarea")).toHaveCount(1);
    await expect.poll(async()=>(await get()).terminal_connected).toBe(true);const shell=await get();expect(shell.client).toBe("shell");
    const terminal=second.locator(".xterm-helper-textarea");await terminal.focus();await r.page.keyboard.type("printf 'SPLIT-PTY-ALIVE\\n'");await terminal.press("Enter");await expect(second.locator(".xterm-accessibility-tree")).toContainText("SPLIT-PTY-ALIVE");
    const beforeNodes=await r.page.evaluate(()=>{const nodes=[...document.querySelectorAll<HTMLElement>(".execution-pane")];for(const node of nodes)(node as any).__unchangedMarker=crypto.randomUUID();return nodes.map(node=>({id:node.dataset.paneId,marker:(node as any).__unchangedMarker}));});
    const divider=r.page.getByRole("separator",{name:"调整左右窗格",exact:true});await divider.focus();await divider.press("ArrowLeft");await expect(divider).toHaveAttribute("aria-valuenow","45");
    expect(await r.page.evaluate(()=>[...document.querySelectorAll<HTMLElement>(".execution-pane")].map(node=>({id:node.dataset.paneId,marker:(node as any).__unchangedMarker})))).toEqual(beforeNodes);
    expect(identity(await get(shell.session_id))).toEqual(identity(shell));expect(identity(await get(a.session_id))).toEqual(identity(a));
    await r.page.screenshot({path:info.outputPath("gui-and-pty-light.png")});
    await r.page.getByRole("button",{name:"折叠左侧栏",exact:true}).click();await expect(second.locator(".codex-session-header")).toHaveCSS("padding-left","0px");await r.page.screenshot({path:info.outputPath("split-collapsed-navigation.png")});await first.getByRole("button",{name:"展开左侧栏",exact:true}).click();
    await menu(second,"向下分屏");await expect(panes).toHaveCount(3);const third=panes.nth(2);await expect(third.locator(".xterm-helper-textarea")).toHaveCount(1);await expect.poll(async()=>(await get()).terminal_connected).toBe(true);const thirdSession=await get();expect(thirdSession.session_id).not.toBe(shell.session_id);
    // 紧凑布局只挂载可见GUI输入；隐藏时通过Core核对草稿，恢复后再检查实际输入。
    if(await first.isHidden()){await expect(input).toHaveCount(0);expect((await get(a.session_id)).draft).toBe("原GUI草稿保持🌿");}
    else await expect(input).toHavePromptText("原GUI草稿保持🌿");
    await third.getByRole("button",{name:"关闭窗格",exact:true}).click();await expect(panes).toHaveCount(2);expect((await get(thirdSession.session_id)).terminal_connected).toBe(true);
    await input.click();const navigation=r.page.getByRole("complementary",{name:"会话导航",exact:true});await navigation.locator('[data-session-id="'+shell.session_id+'"]').click();await expect(second).toHaveAttribute("data-active","true");await expect(panes).toHaveCount(2);
    // 读取实际IPC绑定后关闭窗格，原代次必须明确失败，不能落到当前会话。
    const stale=await r.page.evaluate(async sessionId=>{const result=await window.hetuDesktop.agentSession("view_bind",{scope:"library",view_id:"pane-test-stale",view_instance:"stale-check-instance",session_id:sessionId}).catch(error=>({error:error.message}));return result;},a.session_id);expect(stale.error).toContain("另一窗格");
    for(const appearance of ["light","dark"] as const){const settings=await r.page.evaluate(()=>window.hetuDesktop.settings("get"));await r.page.evaluate(({revision,appearance})=>window.hetuDesktop.settings("update",{expected_revision:revision,patch:{appearance}}),{revision:settings.revision,appearance});await r.page.setViewportSize({width:520,height:850});await expect(r.page.getByRole("group",{name:"分屏窗格",exact:true})).toBeVisible();await expect(second).toBeVisible();await r.page.screenshot({path:info.outputPath("split-"+appearance+"-520.png")});expect(await r.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);}
    await r.page.setViewportSize({width:1400,height:900});await second.getByRole("button",{name:"关闭窗格",exact:true}).click();await expect(panes).toHaveCount(1);await expect(input).toHavePromptText("原GUI草稿保持🌿");expect(identity(await get(a.session_id))).toEqual(identity(a));expect((await get(shell.session_id)).terminal_connected).toBe(true);
    await input.focus();await input.press(process.platform==="darwin"?"Meta+d":"Control+Shift+d");await expect(panes).toHaveCount(2);const newPane=panes.nth(1);await expect(newPane.getByRole("combobox",{name:"搜索智能体和会话",exact:true})).toBeFocused();await newPane.getByRole("combobox",{name:"搜索智能体和会话",exact:true}).fill(shell.title);await newPane.locator("#"+await newPane.getAttribute("data-pane-id")+"-"+shell.session_id).click();await expect(newPane.locator(".xterm-accessibility-tree")).toContainText("SPLIT-PTY-ALIVE");expect(identity(await get(shell.session_id))).toEqual(identity(shell));
    const wire=await readFile(r.wire,"utf8");expect(wire).not.toContain('"method":"session/prompt"');expect(errors).toEqual([]);
    await writeFile(info.outputPath("result.json"),JSON.stringify({gui:identity(a),shell:identity(shell),third:identity(thirdSession),page_errors:errors,model_turns:0,real_shell_pty:true,stable_dom:true},null,2));
  }catch(error){await r.page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});throw error;}
  finally{await closeApplication(r.application);}
});

test("两个GUI窗格独立投递、模型控件和草稿，关闭后旧绑定拒绝输入",async({},info)=>{
  test.setTimeout(120000);const r=await launchExecutionWorkspace({evidence:info.outputDir});
  try{
    await r.application.evaluate(({ipcMain})=>{const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:agent-session");(globalThis as any).__paneBindings={};handlers.set("desktop:agent-session",async(event:any,method:string,input:any)=>{const result=await original(event,method,input);if(method==="view_bind")(globalThis as any).__paneBindings[input.view_id]={...result.binding,session_id:input.session_id};return result;});});
    await createExecutionChat(r.page,"kilo");const first=r.page.locator(".execution-pane").first();await first.locator(".agent-prompt-editor").fill("第一窗格草稿");await first.getByRole("button",{name:"向右分屏",exact:true}).click();
    const second=r.page.locator(".execution-pane").nth(1);await second.getByRole("option",{name:"新建聊天",exact:true}).click();
    const dialog=r.page.getByRole("dialog",{name:"创建会话",exact:true});await dialog.getByRole("button",{name:/^引擎(?: |$)/}).click();await dialog.getByRole("tab",{name:"Kilocode",exact:true}).click();await dialog.getByRole("button",{name:"打开聊天",exact:true}).click();await expect(dialog).toHaveCount(0);
    await expect(second.locator(".agent-prompt-editor")).toHaveCount(1);await second.locator(".agent-prompt-editor").fill("第二窗格草稿");
    await expect(first.locator(".agent-prompt-editor")).toHavePromptText("第一窗格草稿");
    await second.getByRole("button",{name:"发送",exact:true}).click();await second.getByRole("button",{name:"允许一次",exact:true}).click();await expect(second.getByText("ACP运行完成🌿",{exact:true})).toBeVisible();
    await first.getByRole("button",{name:"发送",exact:true}).click();await first.getByRole("button",{name:"允许一次",exact:true}).click();await expect(first.getByText("ACP运行完成🌿",{exact:true})).toBeVisible();
    await first.locator(".agent-prompt-editor").fill("双方都保留独立未发送文字 A");await second.locator(".agent-prompt-editor").fill("双方都保留独立未发送文字 B");
    await first.locator(".agent-prompt-editor").click();await first.locator(".agent-prompt-editor").press(process.platform==="darwin"?"Meta+f":"Control+f");await expect(first.getByRole("search",{name:"会话查找",exact:true})).toBeVisible();await expect(second.getByRole("search",{name:"会话查找",exact:true})).toHaveCount(0);await first.getByRole("textbox",{name:"查找会话内容",exact:true}).press("Escape");
    const viewId=await second.getAttribute("data-pane-id"),stale=await r.application.evaluate((_,id)=>(globalThis as any).__paneBindings[id],viewId!);expect(stale.view_id).toBe(viewId);
    await second.getByRole("button",{name:"关闭窗格",exact:true}).click();await expect(r.page.locator(".execution-pane")).toHaveCount(1);
    const rejection=await r.page.evaluate(async input=>{try{await window.hetuDesktop.agentSession("draft",{...input,scope:"library",text:"过期内容不应落盘"});return "accepted";}catch(error){return (error as Error).message;}},stale);expect(rejection).toContain("会话窗格已切换或关闭");
    const saved=await r.page.evaluate(session_id=>window.hetuDesktop.agentSession("get",{scope:"library",session_id}),stale.session_id);expect(saved.draft).toBe("双方都保留独立未发送文字 B");await expect(first.locator(".agent-prompt-editor")).toHavePromptText("双方都保留独立未发送文字 A");
    const prompts=(await readFile(r.wire,"utf8")).split("\n").filter(Boolean).map(row=>JSON.parse(row)).filter(row=>row.method==="session/prompt");expect(prompts).toHaveLength(2);
    await writeFile(info.outputPath("dual-gui.json"),JSON.stringify({protocol_prompts:prompts.length,paid_model_turns:0,stale_binding_rejected:true,closed_session_draft:saved.draft},null,2));
  }finally{await closeApplication(r.application);}
});

test("关闭分屏先处理未保存文稿，取消保留编辑器，恢复稿可从原目录接续",async({},info)=>{
  test.setTimeout(120000);const r=await launchExecutionWorkspace({seedWork:true,evidence:info.outputDir});
  try{
    const creation=r.page.getByRole("dialog",{name:"创建会话",exact:true});await creation.getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});await createExecutionChat(r.page,"kilo");
    const first=r.page.locator(".execution-pane").first();await first.getByRole("button",{name:"向右分屏",exact:true}).click();const second=r.page.locator(".execution-pane").nth(1);
    await second.getByRole("button",{name:"作品目录",exact:true}).click();const directory=r.page.getByRole("complementary",{name:"作品目录",exact:true});await directory.getByRole("button",{name:"第一章 灯塔",exact:true}).click();
    const editor=second.locator(".agent-content-document:visible .cm-content");await expect(editor).toBeVisible();await editor.click();await r.page.keyboard.press(process.platform==="darwin"?"Meta+End":"Control+End");await r.page.keyboard.type("分屏中的未保存原稿🌿");
    const original=await editor.elementHandle();await second.getByRole("button",{name:"关闭窗格",exact:true}).click();const close=r.page.getByRole("dialog",{name:"关闭文稿",exact:true});await expect(close).toBeVisible();await close.getByRole("button",{name:"取消",exact:true}).click();await expect(r.page.locator(".execution-pane")).toHaveCount(2);expect(await original!.evaluate(element=>element.isConnected)).toBe(true);await expect(editor).toContainText("分屏中的未保存原稿🌿");
    await second.getByRole("button",{name:"关闭窗格",exact:true}).click();await close.getByRole("button",{name:"保留恢复稿",exact:true}).click();await expect(r.page.locator(".execution-pane")).toHaveCount(1);
    if(!await directory.isVisible())await first.getByRole("button",{name:"作品目录",exact:true}).click();await directory.getByRole("button",{name:"第一章 灯塔",exact:true}).click();await first.getByRole("button",{name:"恢复编辑",exact:true}).click();await expect(first.locator(".agent-content-document:visible .cm-content")).toContainText("分屏中的未保存原稿🌿");
    await writeFile(info.outputPath("document-close.json"),JSON.stringify({cancel_preserves_editor:true,closed_pane_preserves_recovery:true,restored_original_document:true,model_turns:0},null,2));
  }finally{await closeApplication(r.application);}
});
