import {test} from "@playwright/test";
import {expect,selectPrompt} from "./fixtures/prompt.ts";
import {writeFile,readFile} from "node:fs/promises";
import path from "node:path";
import {openCodexConversation} from "./fixtures/codex-conversation.ts";
import {closeApplication} from "./navigation.ts";

const turns=Array.from({length:3},(_,index)=>({id:"fork-turn-"+index,status:"completed",items:[{id:"fork-user-"+index,type:"userMessage",content:[{type:"text",text:`第${index+1}条来源问题`}]},{id:"fork-answer-"+index,type:"agentMessage",text:`第${index+1}条来源回复\n\n`+"原判断和表达需要保留。\n\n".repeat(10)}]}));
const seed=async(r:Awaited<ReturnType<typeof openCodexConversation>>,control:Record<string,unknown>={})=>{await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({history_turns:turns,...control}));await r.page.evaluate(work_ref=>window.hetuDesktop.agentSession("recover",{work_ref}),r.work);const actions=r.page.locator(".agent-chat").getByRole("button",{name:"从此回复分叉",exact:true});await expect(actions).toHaveCount(3);await expect(actions.first()).toBeEnabled();};

test("从指定回复分叉打开同作品新标签，前缀、原草稿、选区和阅读位置可返回",async({},info)=>{
 test.setTimeout(150000);const r=await openCodexConversation(info.outputDir);
 try{
  await r.page.setViewportSize({width:1440,height:960});await seed(r);const source=await r.get(),chat=r.page.locator(".agent-chat"),records=chat.getByRole("region",{name:"会话记录",exact:true});
  await r.input.fill("原草稿🌿留在来源会话");await r.input.pressSequentially("继续");await selectPrompt(r.input,12,2);const originalRange=await r.input.evaluate(node=>{const editor=(node as any).editor;return {from:editor.state.selection.from,to:editor.state.selection.to};});
  const action=chat.getByRole("button",{name:"从此回复分叉",exact:true}).first();await action.scrollIntoViewIfNeeded();const top=await records.evaluate(node=>node.scrollTop);await action.click();
  await expect.poll(async()=>(await r.get()).session_id).not.toBe(source.session_id);const fork=await r.get();await expect(r.input).toHavePromptText("");expect(fork.thread_id).not.toBe(source.thread_id);expect(fork.work_ref).toEqual(source.work_ref);expect(fork.model).toBe(source.model);expect(fork.reasoning_effort).toBe("xhigh");expect(fork.model_provider).toBe("fixture-provider");expect(fork.messages.map(row=>row.turn_id)).toEqual(["fork-turn-0","fork-turn-0"]);expect(fork.forked_from.session_id).toBe(source.session_id);await expect(r.page.locator('.execution-tab')).toHaveCount(2);
  for(const appearance of ["light","dark"]){const settings=await r.page.evaluate(()=>window.hetuDesktop.settings("get"));await r.page.evaluate(({revision,appearance})=>window.hetuDesktop.settings("update",{expected_revision:revision,patch:{appearance}}),{revision:settings.revision,appearance});for(const width of [1440,480]){await r.page.setViewportSize({width,height:960});await expect(chat.locator(".agent-fork-origin")).toContainText("分叉自");expect(await r.page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);await r.page.screenshot({path:info.outputPath(`fork-${appearance}-${width}.png`)});}}
  await r.page.setViewportSize({width:1440,height:960});await chat.locator(".agent-fork-origin").getByRole("button").click();await expect.poll(async()=>(await r.get()).session_id).toBe(source.session_id);await expect(r.input).toHavePromptText("原草稿🌿留在来源会话继续");expect(await records.evaluate(node=>node.scrollTop)).toBeCloseTo(top,0);const range=await r.input.evaluate(node=>{const editor=(node as any).editor;return {from:editor.state.selection.from,to:editor.state.selection.to};});expect(range).toEqual(originalRange);
  const wire=await r.wire();expect(wire.filter(row=>row.method==="thread/fork")).toHaveLength(1);expect(wire.filter(row=>row.method==="turn/start")).toHaveLength(0);await writeFile(info.outputPath("result.json"),JSON.stringify({fork,source_thread_preserved:true,draft_range_reading_preserved:true,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("分叉回执丢失与新标签打开失败沿原操作恢复，不再创建",async({},info)=>{
 test.setTimeout(150000);const r=await openCodexConversation(info.outputDir);
 try{
  await seed(r);const source=await r.get();await r.input.fill("恢复期间保留原草稿");
  await r.application.evaluate(({ipcMain},sourceId)=>{const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:agent-session");let lost=false,openRejected=false;handlers.set("desktop:agent-session",async(event:any,method:string,input:any)=>{const result=await original(event,method,input);if(method==="fork"&&!lost){lost=true;throw Error("隔离回执丢失");}if(method==="get"&&input.session_id&&input.session_id!==sourceId&&!openRejected){openRejected=true;throw Error("隔离目标打开拒绝");}return result;});},source.session_id);
  await r.page.locator(".agent-chat").getByRole("button",{name:"从此回复分叉",exact:true}).first().click();const notice=r.page.locator(".agent-fork-notice");await expect(notice).toContainText("隔离回执丢失");await notice.getByRole("button",{name:"查询原分叉",exact:true}).click();await expect(notice).toContainText("隔离目标打开拒绝");await notice.getByRole("button",{name:"打开原分叉",exact:true}).click();await expect.poll(async()=>(await r.get()).session_id).not.toBe(source.session_id);expect((await r.wire()).filter(row=>row.method==="thread/fork")).toHaveLength(1);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);await writeFile(info.outputPath("result.json"),JSON.stringify({lost_receipt:true,open_rejection:true,same_fork_recovered:true,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("斜杠fork选择最新完成回复，参数错误保留草稿且不触发模型或额外分叉",async({},info)=>{
 test.setTimeout(150000);const r=await openCodexConversation(info.outputDir);
 try{
  await seed(r);const source=await r.get();await r.input.fill("/fork 参数");await expect(r.page.getByRole("button",{name:"发送",exact:true})).toBeEnabled();await r.input.press("Enter");await expect(r.page.getByRole("alert")).toContainText("可分叉");await expect(r.input).toHavePromptText("/fork 参数");expect((await r.wire()).filter(row=>row.method==="thread/fork")).toHaveLength(0);
  await r.input.fill("/fork");await r.input.press("Enter");await expect.poll(async()=>(await r.get()).session_id).not.toBe(source.session_id);const wire=await r.wire(),forks=wire.filter(row=>row.method==="thread/fork");expect(forks).toHaveLength(1);expect(forks[0].params.lastTurnId).toBe("fork-turn-2");expect(wire.filter(row=>row.method==="turn/start")).toHaveLength(0);await expect(r.input).toHavePromptText("");
  const sourceFile=JSON.parse(await readFile(path.join(r.profile,"agent-sessions",source.session_id+".json"),"utf8"));expect(sourceFile.gui_draft).toBe("");await writeFile(info.outputPath("result.json"),JSON.stringify({latest_turn:true,invalid_arguments_preserve_draft:true,source_command_consumed:true,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});
