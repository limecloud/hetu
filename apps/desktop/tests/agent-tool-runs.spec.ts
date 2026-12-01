import {test,expect} from "@playwright/test";
import {writeFile,readFile} from "node:fs/promises";
import {launchExecutionWorkspace,createExecutionChat} from "./fixtures/execution-workspace.ts";
import {closeApplication} from "./navigation.ts";
import type {AgentTool,SessionSnapshot} from "../src/agent-session-contract.ts";

test("按Orca折叠连续工具，真实计数、失败与待核对、键盘及阅读窗口保持",async({},info)=>{
 test.setTimeout(180000);
 const {application:app,page,wire}=await launchExecutionWorkspace({evidence:info.outputPath("fixture")});
 try{
  await createExecutionChat(page,"opencode");
  await page.evaluate(async()=>{const value=await window.hetuDesktop.settings("preferences");await window.hetuDesktop.settings("update",{expected_revision:value.revision,patch:{agent_session:{show_changes:false}}});});
  const original=await page.evaluate(()=>window.hetuDesktop.agentSession("get",{scope:"library"}));
  const tool=(index:number):AgentTool=>({id:"fixture-tool-"+index,turn_id:"view-turn",kind:"mcpToolCall",server:"hetu",name:"hetu_call_action",title:"hetu hetu_call_action",state:"completed",sequence:index+3,input:JSON.stringify({action:"hetu.documents.get",input:{document_id:"fixture-"+index}}),output:"隔离只读结果 "+index,duration_ms:20+index});
  let snapshot:SessionSnapshot={...original,state:"running",turn_id:"view-turn",messages:[{id:"view-user",role:"user",text:"核对必要来源",at:"",turn_id:"view-turn",sequence:1},{id:"view-prose",role:"assistant",text:"只读取本次需要的固定来源。",at:"",turn_id:"view-turn",sequence:2}],tools:Array.from({length:8},(_,index)=>tool(index))};
  const publish=async()=>{await app.evaluate(({BrowserWindow},snapshot)=>{for(const window of BrowserWindow.getAllWindows())window.webContents.send("desktop:agent-session",{type:"snapshot",snapshot});},snapshot);};
  await publish();const chat=page.locator(".agent-chat"),runs=chat.locator(".agent-chat-tool-run"),toggle=runs.first().getByRole("button").first();
  await expect(runs).toHaveCount(1);await expect(toggle).toHaveAttribute("aria-expanded","false");await expect(toggle).toContainText("正在使用 8 个集成");await expect(chat.locator(".agent-chat-tool")).toHaveCount(0);await expect(chat.getByText("正在处理…",{exact:true})).toHaveCount(0);
  const geometry=await toggle.evaluate(element=>{const style=getComputedStyle(element);return {height:element.getBoundingClientRect().height,font_size:style.fontSize,line_height:style.lineHeight,gap:style.gap,radius:style.borderRadius,icon_offset:element.querySelector(".agent-chat-tool-run-icon")!.getBoundingClientRect().left-element.getBoundingClientRect().left};});expect(geometry).toEqual({height:26.75,font_size:"14px",line_height:"22.75px",gap:"6px",radius:"6px",icon_offset:0});
  snapshot={...snapshot,tools:[...snapshot.tools!,tool(8)]};await publish();await expect(toggle).toContainText("正在使用 9 个集成");await expect(runs.first()).toHaveAttribute("data-state","live");
  await toggle.focus();await page.keyboard.press("Enter");await expect(toggle).toHaveAttribute("aria-expanded","true");await expect(chat.locator(".agent-chat-tool")).toHaveCount(9);
  const first=chat.locator(".agent-chat-tool").first();await first.locator("summary").click();await expect(first).toContainText("fixture-0");await expect(first).toContainText("隔离只读结果 0");await expect(first).toContainText("20 ms");
  await app.evaluate(({clipboard})=>{clipboard.write=content=>{(globalThis as any).__toolRunCopied=content.text;};});await first.getByRole("button",{name:"复制过程",exact:true}).click();expect(await app.evaluate(()=>(globalThis as any).__toolRunCopied)).toBe([tool(0).title,tool(0).input,tool(0).output].join("\n\n"));
  snapshot={...snapshot,state:"ready",turn_id:undefined,tools:snapshot.tools!.map((value,index)=>index===3?{...value,state:"failed",output:"隔离读取失败，没有写入作品。"}:index===5?{...value,state:"unknown"}:value)};await publish();await expect(toggle).toContainText("已使用 9 个集成");await expect(chat.getByRole("alert")).toContainText("隔离读取失败");
  await toggle.focus();await page.keyboard.press("Space");await expect(toggle).toHaveAttribute("aria-expanded","false");await expect(chat.locator(".agent-chat-tool")).toHaveCount(0);await expect(chat.getByLabel("失败的工具调用：1",{exact:true})).toBeVisible();await expect(chat.getByLabel("结果待核对的工具调用：1",{exact:true})).toBeVisible();await expect(toggle.locator(".agent-chat-tool-run-icon")).toHaveCount(1);
  await chat.getByRole("textbox",{name:"发送给 Agent",exact:true}).focus();await page.screenshot({path:info.outputPath("tool-runs-light.png"),scale:"css"});
  snapshot={...snapshot,messages:[...snapshot.messages,{id:"between",role:"assistant",text:"保留原顺序，下一项属于另一轮。",at:"",sequence:12}],tools:[...snapshot.tools!,{...tool(9),turn_id:"another-turn",sequence:13}]};await publish();
  const latest=chat.getByRole("button",{name:/回到最新/});await expect.poll(async()=>await runs.count()===2||await latest.isVisible()).toBe(true);if(await latest.isVisible())await latest.click();
  await expect(runs).toHaveCount(2);await expect(chat.getByText("保留原顺序，下一项属于另一轮。",{exact:true})).toBeVisible();
  await page.evaluate(async()=>{const value=await window.hetuDesktop.settings("preferences");await window.hetuDesktop.settings("update",{expected_revision:value.revision,patch:{appearance:"dark"}});});await page.setViewportSize({width:520,height:800});await expect(chat.getByLabel("失败的工具调用：1",{exact:true})).toBeVisible();expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1)).toBe(false);await page.screenshot({path:info.outputPath("tool-runs-dark-520.png"),scale:"css"});
  snapshot={...snapshot,messages:snapshot.messages.slice(0,2),tools:Array.from({length:800},(_,index)=>({...tool(index),id:"bounded-"+index}))};await publish();await expect(runs).toHaveCount(1);await expect(toggle).toContainText("已使用 800 个集成");await expect(chat.locator(".agent-chat-tool")).toHaveCount(0);await toggle.click();await expect(chat.locator(".agent-chat-tool")).toHaveCount(60);
  for(const count of [120,180,240,240]){await runs.getByRole("button",{name:/^加载更早调用/}).click();await expect(chat.locator(".agent-chat-tool")).toHaveCount(count);}
  await runs.getByRole("button",{name:"回到最新调用",exact:true}).click();await expect(chat.locator(".agent-chat-tool")).toHaveCount(60);await toggle.click();await expect(chat.locator(".agent-chat-tool")).toHaveCount(0);
  const requests=(await readFile(wire,"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));expect(requests.some(row=>row.method==="session/prompt"||row.method==="turn/start")).toBe(false);
  await writeFile(info.outputPath("result.json"),JSON.stringify({packaged:!!process.env.HETU_PACKAGED_APP,render_fixture:true,real_model_requests:0,collapsed_by_default:true,call_count_preserved:800,live_between_calls:true,failed_and_unknown_visible:true,keyboard_toggle:true,full_input_output_and_copy:true,prose_and_turn_boundaries:true,bounded_tool_window:240,light_and_dark_narrow:true,geometry},null,2)+"\n");
 }finally{await closeApplication(app);}
});
