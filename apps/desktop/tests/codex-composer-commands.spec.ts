import {expect} from "./fixtures/prompt.ts";
import {test} from "@playwright/test";
import {readFile,writeFile} from "node:fs/promises";
import path from "node:path";
import {launchBotModel} from "./fixtures/bot-model.ts";
import {selectReasoningEffort,closeApplication} from "./navigation.ts";

test("Codex宿主模型命令复用原弹层和来源，未知命令原文投递，原线程保持",async({},info)=>{
 test.setTimeout(180000);const r=await launchBotModel(info.outputDir);
 const get=()=>r.page.evaluate(work=>window.hetuDesktop.agentSession("get",{work_ref:work}),r.work);
 const wire=async()=>(await readFile(r.modelWire,"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));
 try{
  const create=r.page.getByRole("dialog",{name:"创建会话",exact:true});await create.getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});
  await create.getByRole("button",{name:/^引擎(?: |$)/}).click();await create.getByRole("tab",{name:"Codex",exact:true}).click();await create.getByRole("option",{name:"gpt-6.1-sol",exact:true}).click();await selectReasoningEffort(create,"XHigh");await create.getByRole("button",{name:"打开聊天",exact:true}).click();await expect(create).toHaveCount(0);
  const input=r.page.getByRole("textbox",{name:"发送给 Agent",exact:true});await expect(input).toBeVisible();await expect.poll(async()=>(await get()).state).toBe("ready");const original=await get();
  await r.page.getByLabel("附加上下文",{exact:true}).click();await r.page.locator(".agent-chat-attach").getByRole("button",{name:"作品资料",exact:true}).click();await expect.poll(async()=>(await get()).context_refs.length).toBe(1);const refs=(await get()).context_refs;
  await input.fill("/");const menu=r.page.getByRole("listbox",{name:"命令建议",exact:true});await expect(menu.getByRole("option")).toHaveCount(9);await expect(menu.getByText("/usage",{exact:true})).toHaveCount(1);await expect(menu.getByRole("option").filter({hasText:"/mcp"})).toHaveCount(1);
  await input.fill("/model");await input.dispatchEvent("keydown",{key:"Enter",code:"Enter",isComposing:true});await expect(r.page.getByRole("dialog",{name:"选择引擎与模型",exact:true})).toHaveCount(0);await expect(input).toHavePromptText("/model");
  await input.dispatchEvent("keydown",{key:"Enter",code:"Enter",repeat:true});await expect(r.page.getByRole("dialog",{name:"选择引擎与模型",exact:true})).toHaveCount(0);
  for(const command of ["/model","/effort"]){
   await input.fill(command);await expect(r.page.getByRole("button",{name:/^模型 /})).toBeEnabled();await expect(r.page.getByRole("button",{name:"发送",exact:true})).toBeEnabled();await input.press("Enter");const picker=r.page.getByRole("dialog",{name:"选择引擎与模型",exact:true});await expect(picker).toBeVisible();await expect(picker.getByRole("searchbox",{name:"搜索模型",exact:true})).toBeFocused();await expect(picker.getByRole("slider",{name:"推理强度",exact:true})).toHaveAttribute("aria-valuetext","XHigh");
   await r.page.keyboard.press("Escape");await expect(picker).toHaveCount(0);await expect(r.page.getByRole("button",{name:/^模型 /})).toBeFocused();await expect(input).toHavePromptText("");expect((await get()).context_refs).toEqual(refs);
  }
  await input.fill("/model gpt-6.1-sol");await input.press("Enter");await expect(r.page.getByRole("alert")).toContainText("不接受参数");await expect(input).toHavePromptText("/model gpt-6.1-sol");await expect(r.page.getByRole("button",{name:"查询原命令",exact:true})).toHaveCount(0);expect((await get()).context_refs).toEqual(refs);
  expect((await wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);expect((await wire()).filter(row=>row.method==="thread/start")).toHaveLength(1);
  await r.page.screenshot({path:info.outputPath("host-command-arguments.png")});
  await r.page.locator(".agent-context-list").getByRole("button",{name:/^移除/}).click();await expect.poll(async()=>(await get()).context_refs.length).toBe(0);await expect(r.page.locator(".agent-context-list")).toHaveCount(0);
  await input.fill("/unknown-native-command");await expect(menu.getByRole("status")).toHaveText("没有匹配的命令或技能");await expect(r.page.getByRole("button",{name:"发送",exact:true})).toBeEnabled();await input.press("Enter");await expect.poll(async()=>(await wire()).filter(row=>row.method==="turn/start").length).toBe(1);
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({action:"complete"}));await expect.poll(async()=>(await get()).state).toBe("ready");await r.page.evaluate(work=>window.hetuDesktop.agentSession("recover",{work_ref:work}),r.work);
  const final=await get();expect(final.messages.filter((message:any)=>message.role==="user").map((message:any)=>message.text)).toEqual(["/unknown-native-command"]);expect([final.session_id,final.thread_id,final.generation]).toEqual([original.session_id,original.thread_id,original.generation]);
  await writeFile(info.outputPath("result.json"),JSON.stringify({shared_model_picker:true,attachments_preserved:true,ime_and_repeat_protected:true,invalid_arguments_not_sent:true,unknown_slash_sent_as_text:true,fixture_model_turns:1,real_model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});
