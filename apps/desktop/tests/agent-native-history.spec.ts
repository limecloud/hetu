import {test} from "@playwright/test";
import {expect} from "./fixtures/prompt.ts";
import {writeFile} from "node:fs/promises";
import path from "node:path";
import {openCodexConversation} from "./fixtures/codex-conversation.ts";
import {closeApplication} from "./navigation.ts";

const native=(index:number)=>({id:"native-ui-"+index,name:"本机原生对话"+index,preview:"来自原引擎的历史预览",model:"gpt-6.1-sol",modelProvider:"openai",reasoningEffort:"xhigh",cwd:"/original/project",updatedAt:1700000000+index,status:{type:"notLoaded"},ephemeral:false});

test("原生来源分页和搜索，拒绝后原位重试，接入原线程与GUI/TUI不发模型",async({},info)=>{
 test.setTimeout(180000);const r=await openCodexConversation(info.outputDir),control=path.join(r.modelFolder,"control.json");
 try{
  const before=await r.get();await writeFile(control,JSON.stringify({native_threads:[native(0),native(1),native(2)],native_page_size:1}));
  await r.input.fill("/resume");await r.input.press("Enter");const history=r.page.getByRole("dialog",{name:"会话历史",exact:true}),search=history.getByRole("combobox",{name:"搜索会话历史",exact:true}),options=history.getByRole("listbox").getByRole("option");
  await history.getByLabel("历史会话来源",{exact:true}).selectOption("native");await expect(options).toHaveCount(1);await expect(options.first()).toContainText("本机原生对话0");await expect(options.first()).toContainText("/original/project");
  await history.getByRole("button",{name:"读取更多会话",exact:true}).click();await expect(options).toHaveCount(2);expect((await r.wire()).filter(row=>row.method==="thread/resume")).toHaveLength(0);
  await search.fill("对话2");await expect(options).toHaveCount(1);await expect(options.first()).toContainText("本机原生对话2");
  await writeFile(control,JSON.stringify({native_threads:[native(0),native(1),{...native(2),status:{type:"active"}}],native_page_size:1}));await search.press("Enter");await expect(history.getByRole("alert")).toContainText("原生线程仍在运行");await expect(search).toHaveValue("对话2");await expect(search).toBeFocused();expect((await r.get()).thread_id).toBe(before.thread_id);
  await writeFile(control,JSON.stringify({native_threads:[native(0),native(1),native(2)],native_page_size:1}));await search.press("Enter");await expect(history).toHaveCount(0);await expect(r.input).toBeFocused();const imported=await r.get();expect(imported.thread_id).toBe("native-ui-2");expect(imported.native_origin.provider).toBe("codex");expect(imported.work_ref).toEqual(r.work);expect(imported.model).toBe("gpt-6.1-sol");expect(imported.reasoning_effort).toBe("xhigh");
  await r.input.fill("原生恢复后的独立草稿🌿");await r.page.getByRole("button",{name:"切换到终端",exact:true}).click();await expect.poll(async()=>(await r.get()).terminal_connected).toBe(true);expect((await r.get()).thread_id).toBe(imported.thread_id);await r.page.getByRole("button",{name:"切换到聊天",exact:true}).click();await expect(r.input).toHavePromptText("原生恢复后的独立草稿🌿");await expect(r.input).toBeFocused();
  const wire=await r.wire();expect(wire.filter(row=>row.method==="turn/start")).toHaveLength(0);expect(wire.filter(row=>row.method==="thread/start")).toHaveLength(1);expect(wire.filter(row=>row.method==="thread/resume"&&row.threadId===imported.thread_id).every(row=>row.params.cwd!==native(2).cwd)).toBe(true);
  await writeFile(info.outputPath("result.json"),JSON.stringify({source_switch:true,native_pagination_and_search:true,active_refusal_and_retry:true,original_thread:imported.thread_id,work_ref:imported.work_ref,gui_tui_draft_focus:true,new_model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("原生读取失败、来源切换与迟到响应不串目录，浅暗窄窗保持键盘焦点",async({},info)=>{
 test.setTimeout(150000);const r=await openCodexConversation(info.outputDir),control=path.join(r.modelFolder,"control.json");
 try{
  await writeFile(control,JSON.stringify({native_threads:[native(0)],native_list_error:true}));await r.input.fill("/resume");await r.input.press("Enter");const history=r.page.getByRole("dialog",{name:"会话历史",exact:true}),search=history.getByRole("combobox",{name:"搜索会话历史",exact:true}),source=history.getByLabel("历史会话来源",{exact:true});
  await source.selectOption("native");await expect(history.getByRole("alert")).toContainText("原生历史暂时无法读取");await writeFile(control,JSON.stringify({native_threads:[native(0)]}));await history.getByRole("button",{name:"重新读取",exact:true}).click();await expect(history.getByRole("listbox").getByRole("option")).toHaveCount(1);
  for(const appearance of ["light","dark"] as const){const settings=await r.page.evaluate(()=>window.hetuDesktop.settings("get"));await r.page.evaluate(({revision,appearance})=>window.hetuDesktop.settings("update",{expected_revision:revision,patch:{appearance}}),{revision:settings.revision,appearance});for(const width of [1440,360]){await r.page.setViewportSize({width,height:640});expect(await history.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);expect(await history.locator(".agent-history-state-label").evaluate(node=>node.getBoundingClientRect().height)).toBe(16);await r.page.screenshot({path:info.outputPath(`native-${appearance}-${width}.png`)});}}
  await r.page.setViewportSize({width:1440,height:960});await writeFile(control,JSON.stringify({native_threads:[native(0)],native_delay_ms:500}));await history.getByRole("button",{name:"刷新会话历史",exact:true}).click();await source.selectOption("registered");await expect(history.getByRole("listbox").getByRole("option")).toHaveCount(1);await expect(history.getByRole("listbox").getByRole("option")).not.toContainText("本机原生对话");
  await search.press("Escape");await expect(history).toHaveCount(0);await expect(r.input).toBeFocused();await r.input.fill("迟到读取不能覆盖的新稿");await expect.poll(async()=>(await r.wire()).filter(row=>row.method==="thread/list").length).toBeGreaterThanOrEqual(3);await expect(r.input).toHavePromptText("迟到读取不能覆盖的新稿");expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await writeFile(info.outputPath("result.json"),JSON.stringify({read_failure_retry:true,light_dark_widths:[1440,360],source_switch_drops_late_result:true,close_restores_focus:true,new_model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});
