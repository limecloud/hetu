import {test,expect as baseExpect} from "@playwright/test";
import {readFile,writeFile} from "node:fs/promises";
import {launchExecutionWorkspace,createExecutionChat,openExecutionCore} from "./fixtures/execution-workspace.ts";
import {closeApplication} from "./navigation.ts";
import {machineBinary} from "./acceptance-paths.ts";
import {scopedCli} from "../src/main/cli.ts";
const expect=baseExpect.configure({timeout:30000});

test("文稿在原会话标签直接编辑，切换保留撤销与草稿，关闭和CLI回读共用原作者用例",async({},info)=>{
 test.setTimeout(180000);
 const r=await launchExecutionWorkspace({seedWork:true,openAIWorkspace:false,evidence:info.outputPath("fixture")});
 const core=await openExecutionCore(r);
 const call=async(action:string,input:Record<string,unknown>)=>{const result=await core.request("workspace/request",{action,contract_revision:"1",input});expect(result.status,JSON.stringify(result)).toBe("succeeded");return result.data as any;};
 try{
  const other=await call("hetu.documents.create",{kind:"novel_chapter",title:"第二章 夜航",source_format:"markdown",content:"夜航的原稿。",operation_key:"unified-document-second"});
  await r.page.getByRole("button",{name:"打开作品 外部执行隔离小说",exact:true}).click();
  await r.page.getByRole("region",{name:"卷章目录",exact:true}).getByRole("button",{name:"第一章 灯塔",exact:true}).click();
  const document=r.page.locator('.agent-content-document:visible [aria-label="正文工作区"]'),editor=document.locator(".cm-content");
  await expect(editor).toBeVisible();await expect(r.page.getByRole("dialog",{name:"创建会话",exact:true})).toHaveCount(0);
  await expect(r.page.getByRole("button",{name:"打开编辑",exact:true})).toHaveCount(0);
  const initial=await r.page.evaluate(()=>window.hetuDesktop.agentSession("get"));expect(initial.generation??0).toBe(0);expect(initial.thread_id).toBeFalsy();
  const original=await call("hetu.documents.get",{document_id:(await call("hetu.documents.list",{})).documents.find((row:any)=>row.title==="第一章 灯塔").document_id});
  await editor.click();await r.page.keyboard.press(process.platform==="darwin"?"Meta+End":"Control+End");await r.page.keyboard.type("\n\n会话标签里的新增原稿。");
  await expect(document).toContainText("会话标签里的新增原稿。");
  await expect(r.page.getByRole("tab",{name:"第一章 灯塔 *",exact:true})).toBeVisible();
  const originalEditor=await editor.elementHandle();
  const directory=r.page.getByRole("complementary",{name:"作品目录",exact:true});
  await directory.getByRole("button",{name:"第二章 夜航",exact:true}).click();
  await expect(document.locator(".cm-content")).toContainText("夜航的原稿。");
  await r.page.getByRole("tab",{name:"第一章 灯塔 *",exact:true}).click();
  expect(await originalEditor!.evaluate(element=>element.isConnected)).toBe(true);
  await expect(editor).toContainText("会话标签里的新增原稿。");
  await editor.click();await r.page.keyboard.press(process.platform==="darwin"?"Meta+z":"Control+z");await expect(editor).not.toContainText("会话标签里的新增原稿。");
  await r.page.keyboard.press(process.platform==="darwin"?"Meta+Shift+z":"Control+Shift+z");await expect(editor).toContainText("会话标签里的新增原稿。");
  await r.page.getByRole("button",{name:"保存修订",exact:true}).click();
  await expect(r.page.getByRole("tab",{name:"第一章 灯塔",exact:true})).toBeVisible();
  const saved=await call("hetu.documents.get",{document_id:original.document.document_id});expect(saved.content).toContain("会话标签里的新增原稿。");expect(saved.revision.revision_id).not.toBe(original.revision.revision_id);
  const connection=await call("hetu.collaboration.authorize_workspace",{work_ref:r.work,client_adapter:"codex",collaboration_path:r.collaboration,operation_key:"unified-document-cli-reread"});
  const reread=await scopedCli(machineBinary("hetu"),"codex",r.collaboration,"hetu.documents.get",{management_ref:connection.management_ref,document_id:saved.document.document_id,revision_id:saved.revision.revision_id});
  expect(reread.status,JSON.stringify(reread)).toBe("succeeded");expect(reread.data.content).toBe(saved.content);expect(reread.data.revision.sha256).toBe(saved.revision.sha256);
  await editor.click();await r.page.keyboard.type("关闭时保留的恢复稿。");
  await r.page.getByRole("button",{name:"关闭预览 第一章 灯塔 *",exact:true}).click();
  const close=r.page.getByRole("dialog",{name:"关闭文稿",exact:true});await expect(close).toBeVisible();await close.getByRole("button",{name:"取消",exact:true}).click();await expect(editor).toContainText("关闭时保留的恢复稿。");
  await r.page.getByRole("button",{name:"关闭预览 第一章 灯塔 *",exact:true}).click();await close.getByRole("button",{name:"保留恢复稿",exact:true}).click();await expect(close).toHaveCount(0);
  await directory.getByRole("button",{name:"第一章 灯塔",exact:true}).click();await expect(document.getByRole("button",{name:"恢复编辑",exact:true})).toBeVisible();
  await document.getByRole("button",{name:"恢复编辑",exact:true}).click();await expect(editor).toContainText("关闭时保留的恢复稿。");
  await r.page.getByRole("button",{name:"关闭预览 第一章 灯塔 *",exact:true}).click();await close.getByRole("button",{name:"保存并关闭",exact:true}).click();await expect(close).toHaveCount(0);
  expect((await call("hetu.documents.get",{document_id:original.document.document_id})).content).toContain("关闭时保留的恢复稿。");
  await r.page.getByRole("button",{name:"新建会话",exact:true}).click();await createExecutionChat(r.page,"kilo");
  const input=r.page.getByRole("textbox",{name:"发送给 Agent",exact:true});await input.fill("保留的会话草稿");await input.blur();
  await expect.poll(async()=>(await r.page.evaluate(()=>window.hetuDesktop.agentSession("get"))).gui_draft).toBe("保留的会话草稿");
  const before=await r.page.evaluate(()=>window.hetuDesktop.agentSession("get")),wire=await readFile(r.wire,"utf8");
  await directory.getByRole("button",{name:"第二章 夜航",exact:true}).click();await expect(editor).toContainText("夜航的原稿。");
  const after=await r.page.evaluate(()=>window.hetuDesktop.agentSession("get"));expect([after.session_id,after.thread_id,after.gui_draft,after.generation,after.messages.length]).toEqual([before.session_id,before.thread_id,before.gui_draft,before.generation,before.messages.length]);expect(await readFile(r.wire,"utf8")).toBe(wire);
  await r.page.screenshot({path:info.outputPath("unified-author-document.png")});
  await writeFile(info.outputPath("result.json"),JSON.stringify({same_editor_node_retained:true,undo_redo_retained:true,core_and_independent_cli_sha_verified:true,close_cancel_recovery_and_save:true,no_engine_on_document_open:true,original_session_and_draft_retained:true,packaged:!!process.env.HETU_PACKAGED_APP},null,2));
 }finally{await writeFile(info.outputPath("final-aria.txt"),await r.page.locator("body").ariaSnapshot().catch(error=>String(error)));await closeApplication(r.application);await core.close();}
});

test("多个文稿共用关闭保护，保存一稿不清除另一稿状态，CAS冲突保留原恢复键",async({},info)=>{
 test.setTimeout(120000);
 const r=await launchExecutionWorkspace({seedWork:true,openAIWorkspace:false,evidence:info.outputPath("fixture")}),core=await openExecutionCore(r);
 const call=async(action:string,input:Record<string,unknown>)=>{const value=await core.request("workspace/request",{action,contract_revision:"1",input});expect(value.status,JSON.stringify(value)).toBe("succeeded");return value.data as any;};
 try{
  await r.page.evaluate(async()=>{const state=await window.hetuDesktop.settings("preferences");await window.hetuDesktop.settings("update",{expected_revision:state.revision,patch:{autosave:false}});});
  const second=await call("hetu.documents.create",{kind:"novel_chapter",title:"第二章 留存",source_format:"markdown",content:"另一个文稿的原文。\n\n".repeat(120),operation_key:"multi-document-second"});
  await r.page.getByRole("button",{name:"打开作品 外部执行隔离小说",exact:true}).click();await r.page.getByRole("region",{name:"卷章目录",exact:true}).getByRole("button",{name:"第一章 灯塔",exact:true}).click();
  const editor=r.page.locator(".agent-content-document:visible .cm-content"),directory=r.page.getByRole("complementary",{name:"作品目录",exact:true});await expect(editor).toBeVisible();
  const first=(await call("hetu.documents.list",{})).documents.find((row:any)=>row.title==="第一章 灯塔"),base=await call("hetu.documents.get",{document_id:first.document_id});
  await editor.click();await r.page.keyboard.type("第一稿未保存修改。");await expect(r.page.getByRole("tab",{name:"第一章 灯塔 *",exact:true})).toBeVisible();
  await directory.getByRole("button",{name:"第二章 留存",exact:true}).click();await expect(editor).toContainText("另一个文稿的原文。");await editor.click();await r.page.keyboard.type("第二稿需要保存。");
  await r.page.getByRole("button",{name:"保存修订",exact:true}).click();await expect(r.page.getByRole("tab",{name:"第二章 留存",exact:true})).toBeVisible();
  const stage=r.page.locator(".agent-content-document:visible .manuscript-stage");
  await stage.evaluate(element=>{element.scrollTop=600;element.dispatchEvent(new Event("scroll"));});
  const scrollTop=await stage.evaluate(element=>element.scrollTop);expect(scrollTop).toBeGreaterThan(500);
  await r.page.getByRole("tab",{name:"第一章 灯塔 *",exact:true}).click();await r.page.getByRole("tab",{name:"第二章 留存",exact:true}).click();
  await expect.poll(()=>stage.evaluate(element=>element.scrollTop)).toBeCloseTo(scrollTop,0);
  await r.application.evaluate(({dialog,BrowserWindow})=>{
    const state=globalThis as any,original=dialog.showMessageBoxSync;state.__unsavedWindowChecks=0;
    dialog.showMessageBoxSync=((...args:any[])=>{if(args.some(value=>value?.message==="修改尚未保存到作品。")){state.__unsavedWindowChecks++;return 0;}return (original as any)(...args);}) as typeof original;
    BrowserWindow.getAllWindows().find(window=>!window.webContents.getURL().includes("?view=settings"))!.close();
  });
  expect(await r.application.evaluate(()=>(globalThis as any).__unsavedWindowChecks)).toBe(1);expect(r.page.isClosed()).toBe(false);
  await r.page.getByRole("tab",{name:"第一章 灯塔 *",exact:true}).click();await expect(editor).toContainText("第一稿未保存修改。");
  const remote=await call("hetu.documents.save",{document_id:first.document_id,base_revision_id:base.revision.revision_id,source_format:"markdown",content:"外部已保存的新修订。",operation_key:"multi-document-external-revision"});
  await r.page.getByRole("button",{name:"保存修订",exact:true}).click();
  await expect(r.page.getByRole("status").filter({hasText:"原操作已保留"})).toBeVisible();await expect(editor).toContainText("第一稿未保存修改。");
  const recovery=await r.page.evaluate(id=>window.hetuDesktop.buffer(id),first.document_id);expect(recovery.pending.base_revision_id).toBe(base.revision.revision_id);expect(recovery.pending.content).toContain("第一稿未保存修改。");
  await r.page.getByRole("button",{name:"保存修订",exact:true}).click();
  const retried=await r.page.evaluate(id=>window.hetuDesktop.buffer(id),first.document_id);expect(retried.pending).toEqual(recovery.pending);
  const head=await call("hetu.documents.get",{document_id:first.document_id});expect(head.content).toBe("外部已保存的新修订。");expect(head.revision.revision_id).toBe(remote.revision.revision_id);
  await r.page.getByRole("button",{name:"关闭预览 第一章 灯塔 *",exact:true}).click();const close=r.page.getByRole("dialog",{name:"关闭文稿",exact:true});await close.getByRole("button",{name:"保存并关闭",exact:true}).click();await expect(close.getByRole("alert")).toBeVisible();
  await close.getByRole("button",{name:"取消",exact:true}).click();await expect(editor).toContainText("第一稿未保存修改。");
  expect((await call("hetu.documents.get",{document_id:second.document.document_id})).content).toContain("第二稿需要保存。");
  await writeFile(info.outputPath("result.json"),JSON.stringify({multiple_dirty_documents_protected:true,saving_one_did_not_clear_other:true,cas_conflict_retained_local_text:true,original_operation_key_retained:true,remote_revision_unchanged:true,no_model_turns:true,packaged:!!process.env.HETU_PACKAGED_APP},null,2));
 }finally{await writeFile(info.outputPath("final-aria.txt"),await r.page.locator("body").ariaSnapshot().catch(error=>String(error)));await closeApplication(r.application);await core.close();}
});
