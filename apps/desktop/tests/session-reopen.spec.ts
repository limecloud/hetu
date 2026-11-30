import {test,expect} from "@playwright/test";
import {writeFile} from "node:fs/promises";
import {launchExecutionWorkspace,openExecutionCore} from "./fixtures/execution-workspace.ts";
import {openCodexConversation} from "./fixtures/codex-conversation.ts";
import {closeApplication} from "./navigation.ts";

test("真实窗口关闭最后TUI保留文稿，侧栏和停止后重开均可直接输入原会话",async({},info)=>{
  test.setTimeout(150000);const r=await launchExecutionWorkspace({seedWork:true,evidence:info.outputDir});
  try{
    const create=r.page.getByRole("dialog",{name:"创建会话",exact:true});await create.getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});
    await create.getByRole("button",{name:/^引擎(?: |$)/}).click();await create.getByRole("tab",{name:"终端",exact:true}).click();await create.getByRole("textbox",{name:"会话名称",exact:true}).fill("可恢复终端");await create.getByRole("button",{name:"打开终端",exact:true}).click();await expect(create).toHaveCount(0);
    const get=()=>r.page.evaluate(work=>window.hetuDesktop.agentSession("get",{work_ref:work}),r.work);
    await expect.poll(async()=>(await get()).terminal_connected).toBe(true);const original=await get();const terminal=r.page.locator('.codex-terminal:visible .xterm-helper-textarea');
    await terminal.focus();await r.page.keyboard.type("export HETU_REOPEN_LIVE=original_process\n");
    await r.page.getByRole("button",{name:"作品目录",exact:true}).click();await r.page.getByRole("complementary",{name:"作品目录",exact:true}).getByRole("button",{name:"第一章 灯塔",exact:true}).click();
    const editor=r.page.locator('.agent-content-document:visible .cm-content');await expect(editor).toBeVisible();await editor.press("End");await editor.pressSequentially("关闭终端仍保留的作者修改🌿");const retained=await editor.elementHandle();
    await r.page.locator('.execution-tab [role="tab"]').click();await r.page.getByRole("button",{name:"关闭标签 可恢复终端",exact:true}).click();await expect(editor).toBeVisible();await expect(editor).toContainText("关闭终端仍保留的作者修改🌿");expect(await retained!.evaluate(node=>node.isConnected)).toBe(true);await r.page.screenshot({path:info.outputPath("last-session-kept-document.png")});
    await r.page.getByRole("button",{name:"新建会话",exact:true}).click();await expect(create).toBeVisible();await r.page.keyboard.press("Escape");await expect(editor).toBeFocused();
    await editor.press((process.platform==="darwin"?"Meta":"Control")+"+w");const close=r.page.getByRole("dialog",{name:"关闭文稿",exact:true});await expect(close).toBeVisible();await close.getByRole("button",{name:"取消",exact:true}).click();await expect(editor).toContainText("关闭终端仍保留的作者修改🌿");
    await r.page.getByRole("button",{name:"保存修订",exact:true}).click();await expect(r.page.getByText("修订已保存",{exact:true})).toBeVisible();
    await r.page.getByRole("button",{name:"显示项目导航",exact:true}).click();await r.page.locator('.execution-nav-session[data-session-id="'+original.session_id+'"]').click();await expect(terminal).toBeFocused();await r.page.keyboard.type("printf 'KEPT=%s' \"$HETU_REOPEN_LIVE\"\n");await expect.poll(async()=>(await get()).terminal_replay).toContain("KEPT=original_process");expect((await get()).generation).toBe(original.generation);
    await r.page.evaluate(({work,id})=>window.hetuDesktop.agentSession("stop",{work_ref:work,session_id:id}),{work:r.work,id:original.session_id});await r.page.getByRole("button",{name:"关闭标签 可恢复终端",exact:true}).click();
    await r.page.locator('.execution-nav-session[data-session-id="'+original.session_id+'"]').click();await expect(terminal).toBeFocused();await expect.poll(async()=>(await get()).terminal_connected).toBe(true);expect((await get()).session_id).toBe(original.session_id);
    const core=await openExecutionCore(r);try{const docs=await core.request("workspace/request",{action:"hetu.documents.list",contract_revision:"1",input:{work_ref:r.work,limit:100}});const saved=await core.request("workspace/request",{action:"hetu.documents.get",contract_revision:"1",input:{document_id:docs.data.documents[0].document_id}});expect(saved.data.content).toContain("关闭终端仍保留的作者修改🌿");}finally{await core.close();}
    await r.page.screenshot({path:info.outputPath("reopened-original-terminal.png")});await writeFile(info.outputPath("result.json"),JSON.stringify({passed:true,real_electron:true,real_shell_pty:true,original_process_retained:true,stopped_session_reconnected:true,document_saved_and_independently_read:true,model_turns:0},null,2));
  }finally{await closeApplication(r.application);}
});

test("真实Codex窗口停止并关闭后一次重开原线程，文稿引用不产生模型轮次",async({},info)=>{
  test.setTimeout(150000);const r=await openCodexConversation(info.outputDir);
  try{
    const original=await r.get();await r.input.fill("保留GUI未发送稿");await r.input.blur();await r.page.getByRole("button",{name:"切换到终端",exact:true}).click();await expect.poll(async()=>(await r.get()).terminal_connected).toBe(true);
    await r.page.evaluate(work=>window.hetuDesktop.agentSession("stop",{work_ref:work}),r.work);const stopped=await r.get();
    await r.page.getByRole("button",{name:"关闭标签 "+stopped.title,exact:true}).click();await r.page.getByRole("button",{name:"重新打开 "+stopped.title,exact:true}).click();const terminal=r.page.locator('.codex-terminal:visible .xterm-helper-textarea');await expect(terminal).toBeFocused();await expect.poll(async()=>(await r.get()).terminal_connected).toBe(true);expect((await r.get()).thread_id).toBe(original.thread_id);
    await r.page.getByRole("button",{name:"关闭标签 "+stopped.title,exact:true}).click();await r.page.getByRole("button",{name:"作品目录",exact:true}).click();const directory=r.page.getByRole("complementary",{name:"作品目录",exact:true});await directory.getByRole("button",{name:"第一章 灯塔",exact:true}).click({button:"right"});await r.page.getByRole("menuitem",{name:"插入终端引用",exact:true}).click();await expect(terminal).toBeFocused();await expect.poll(async()=>(await r.get()).draft).toContain("document_id");
    await r.page.getByRole("button",{name:"切换到聊天",exact:true}).click();await expect(r.input).toHavePromptText("保留GUI未发送稿");const restored=await r.get();expect(restored.session_id).toBe(original.session_id);expect(restored.thread_id).toBe(original.thread_id);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
    await r.page.screenshot({path:info.outputPath("codex-reopened-original-gui.png")});await writeFile(info.outputPath("result.json"),JSON.stringify({passed:true,real_electron:true,codex_protocol_fixture:true,real_pty:true,original_thread_and_gui_draft:true,reference_reopened_closed_tui:true,model_turns:0},null,2));
  }finally{await closeApplication(r.application);}
});
