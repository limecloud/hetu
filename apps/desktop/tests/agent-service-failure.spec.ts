import {expect as baseExpect} from "./fixtures/prompt.ts";
import {test,_electron as electron} from "@playwright/test";
import {mkdtemp,mkdir,writeFile,readFile} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {createRequire} from "node:module";
import {selectReasoningEffort,closeApplication,observeApplicationShutdown} from "./navigation.ts";
import {machineBinary} from "./acceptance-paths.ts";
import {atomicJson} from "../src/main/agent/session-storage.ts";

const expect=baseExpect.configure({timeout:30000});
test("502原轮次显示重试与失败，长请求可展开复制，停止和草稿恢复不重发",async({},info)=>{
 test.setTimeout(180000);test.skip(process.platform==="win32","隔离引擎使用Unix启动入口。");
 const root=path.resolve(import.meta.dirname,"../../.."),folder=await mkdtemp(path.join(os.tmpdir(),"hetu-service-ui-")),profile=path.join(folder,"profile"),binary=path.join(folder,"codex"),control=path.join(folder,"control.json");
 const wireFile=path.join(folder,"wire.jsonl");
 await mkdir(profile);await atomicJson(control,{http_pending:true});await writeFile(wireFile,"");
 const readWire=async()=> (await readFile(wireFile,"utf8")).trimEnd().split("\n").filter(Boolean).map(line=>JSON.parse(line));
 const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
 await writeFile(binary,"#!/bin/sh\nexec "+[process.execPath,createRequire(import.meta.url).resolve("./fixtures/codex-service-engine.mjs"),folder].map(quote).join(" ")+" \"$@\"\n",{mode:0o700});
 const executable=process.env.HETU_PACKAGED_APP,env={...process.env,HETU_DESKTOP_PROFILE:profile,HETU_COLLABORATION_DIR:path.join(folder,"collaboration"),HETU_LOCAL_SETTINGS_DIR:path.join(profile,"settings"),HETU_PLUGIN_STATE_DIR:profile,HETU_CODEX_BIN:binary,CODEX_HOME:path.join(folder,"codex-home")};delete env.ELECTRON_RUN_AS_NODE;
 if(!executable)Object.assign(env,{HETU_APP_SERVER:machineBinary("hetu-app-server"),HETU_CLI:machineBinary("hetu"),HETU_MCP:machineBinary("hetu-mcp"),HETU_PLUGIN_NODE:process.execPath});
 const app=await electron.launch({...(executable?{executablePath:executable,args:[]}:{args:[path.join(root,"apps/desktop")]}),env});
 await observeApplicationShutdown(app,info.outputPath("shutdown.jsonl"));
 try{
  const page=await app.firstWindow();await page.setViewportSize({width:1440,height:900});await expect(page.getByRole("button",{name:"刷新创作库",exact:true})).toBeEnabled();await page.getByRole("button",{name:"AI 工作区",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"创建会话",exact:true});await dialog.getByRole("button",{name:/^引擎(?: |$)/}).click();await dialog.getByRole("button",{name:"打开聊天",exact:true}).click();await expect(dialog).not.toBeVisible();
  const get=()=>page.evaluate(()=>window.hetuDesktop.agentSession("get",{scope:"library"}));await expect.poll(async()=>(await get()).state).toBe("ready");const original=await get();
  const signalTurn=async(action:string)=>{
   const current=await get();
   expect(current.session_id).toBe(original.session_id);
   expect(current.turn_id).toBeTruthy();
   const receipt={kind:"control",id:action,action,turn_id:current.turn_id};
   await atomicJson(control,{action,control_id:receipt.id,expected_turn_id:current.turn_id});
   await expect.poll(readWire,{message:`原轮次 ${current.turn_id} 的夹具回执 ${action}`}).toContainEqual(receipt);
  };
  const modelButton=page.getByRole("button",{name:/^模型 gpt-6.1-sol/});await expect(modelButton).toBeVisible();await modelButton.click();
  const picker=page.getByRole("dialog",{name:"选择引擎与模型",exact:true});await expect(picker).toBeVisible();await expect(picker.getByRole("tablist",{name:"引擎",exact:true})).toHaveCount(0);
  await expect(picker.getByText("Fast model for coding and everyday work.",{exact:true})).toBeVisible();const search=picker.getByRole("searchbox",{name:"搜索模型",exact:true});await search.fill("Evidence");await expect(picker.getByRole("option")).toHaveCount(1);await expect(picker.getByRole("option",{name:"Review Model",exact:true})).toBeVisible();await search.fill("");
  const geometry=await picker.evaluate(element=>{const rect=element.getBoundingClientRect(),anchor=document.querySelector(".agent-composer-settings .agent-engine-trigger")!.getBoundingClientRect();return {width:rect.width,right:rect.right,bottom:rect.bottom,anchor_right:anchor.right,anchor_top:anchor.top,list_height:element.querySelector(".agent-model-options")!.getBoundingClientRect().height};});expect(geometry.width).toBe(384);expect(Math.abs(geometry.right-geometry.anchor_right)).toBeLessThanOrEqual(1);expect(geometry.bottom).toBeLessThanOrEqual(geometry.anchor_top-3);expect(geometry.list_height).toBeLessThanOrEqual(233);
  await selectReasoningEffort(picker,"High");await expect.poll(async()=>(await get()).reasoning_effort).toBe("high");await picker.getByRole("button",{name:"Fast",exact:true}).click();await expect.poll(async()=>(await get()).service_tier).toBe("fast");await page.screenshot({path:info.outputPath("model-picker-light.png"),scale:"css"});await page.keyboard.press("Escape");await expect(modelButton).toBeFocused();
  const modelReadsBeforeTurns=(await readFile(path.join(folder,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line)).filter(row=>row.method==="model/list").length;
  const input=page.getByRole("textbox",{name:"发送给 Agent",exact:true}),text="按固定来源继续，只准备参考稿。\n"+JSON.stringify({fixed_sources:Array.from({length:60},(_,index)=>({kind:"document",revision:index,description:"保留固定来源与作者意见。"}))},null,2);
  const composerGeometry=[];
  for(const width of [1440,520,320]){
   await page.setViewportSize({width,height:900});await input.fill("一行创作目标");const short=await input.evaluate(element=>element.getBoundingClientRect().height);expect(short).toBe(48);
   if(width===320){await expect(page.locator(".codex-session-header")).toHaveCSS("height","71px");expect(await page.locator(".execution-tab-strip").evaluate(element=>element.clientWidth)).toBeGreaterThanOrEqual(128);}
   await input.fill(Array.from({length:30},(_,index)=>"第"+index+"行，保留作者的选择。").join("\n"));
   const long=await input.evaluate(element=>({height:element.getBoundingClientRect().height,line_height:parseFloat(getComputedStyle(element).lineHeight),scroll:element.scrollHeight,client:element.clientHeight}));
   expect(long.height).toBeGreaterThan(short);expect(long.height).toBeLessThanOrEqual(long.line_height*8+9);expect(long.scroll).toBeGreaterThan(long.client);
   const send=page.getByRole("button",{name:"发送",exact:true});await expect(send).toBeInViewport({ratio:1});expect(await page.locator(".codex-composer").evaluate(element=>element.scrollWidth<=element.clientWidth+1)).toBe(true);
   await page.screenshot({path:info.outputPath("composer-growing-"+width+".png"),scale:"css"});await input.fill("");expect(await input.evaluate(element=>element.getBoundingClientRect().height)).toBe(short);composerGeometry.push({width,short,long});
  }
  await writeFile(info.outputPath("composer-geometry.json"),JSON.stringify(composerGeometry,null,2));await page.setViewportSize({width:1440,height:900});
  await input.fill(text);await page.getByRole("button",{name:"发送",exact:true}).dblclick();await expect(input).toBeFocused();await expect(page.getByRole("button",{name:"切换到终端",exact:true})).toBeDisabled();
  const failure=page.locator(".agent-chat-turn-error");await expect(failure).toContainText("模型服务暂时不可用（HTTP 502）。");await expect(failure).toContainText(/服务端建议再等待 \d+ 秒，本轮尚未结束。/);expect((await get()).turn_error).toBeUndefined();expect((await get()).service_notice.http_status).toBe(502);
  const firstWire=(await readFile(path.join(folder,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));expect(firstWire.filter(row=>row.method==="turn/start")).toHaveLength(1);expect(firstWire.filter(row=>row.method==="turn/interrupt")).toHaveLength(0);
  await page.screenshot({path:info.outputPath("http-wait-before-protocol-error.png"),scale:"css"});await signalTurn("retry-notification");await expect(failure).toContainText("引擎正在重试，可停止本轮。");await expect(page.getByText("正在处理…",{exact:true})).toHaveCount(0);
  const message=page.getByRole("article",{name:"你的消息",exact:true}),details=message.locator("details");await expect(details).not.toHaveAttribute("open");await expect(message.getByText(text,{exact:true})).not.toBeVisible();await message.getByText("展开完整请求",{exact:true}).click();await expect(message.getByText(text,{exact:true})).toBeVisible();
  await app.evaluate(({clipboard})=>{clipboard.write=content=>{(globalThis as any).__copiedServiceRequest=content.text;};});await message.getByRole("button",{name:"复制消息",exact:true}).click();expect(await app.evaluate(()=>(globalThis as any).__copiedServiceRequest)).toBe(text);await message.getByText("展开完整请求",{exact:true}).click();
  const draft="失败期间保留的新草稿。";await input.fill(draft);await input.blur();await expect.poll(async()=>(await get()).draft).toBe(draft);await signalTurn("fail");await expect.poll(async()=>(await get()).state).toBe("ready");await expect(failure).toHaveAttribute("role","alert");await expect(failure).toContainText("本轮已结束");await expect(input).toHavePromptText(draft);await failure.getByRole("button",{name:"核对进展",exact:true}).click();await expect(input).toHavePromptText(draft);
  await page.screenshot({path:info.outputPath("failed-light.png"),scale:"css"});
  await page.getByRole("button",{name:"发送",exact:true}).click();await expect(failure).toContainText("引擎正在重试");await page.getByRole("button",{name:"停止",exact:true}).click();await expect.poll(async()=>(await get()).state).toBe("stopping");await signalTurn("interrupt-complete");await expect.poll(async()=>(await get()).state).toBe("ready");
  await page.evaluate(async()=>{const current=await window.hetuDesktop.settings("preferences");await window.hetuDesktop.settings("update",{expected_revision:current.revision,patch:{appearance:"dark"}});});await page.setViewportSize({width:520,height:900});expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1)).toBe(false);await page.screenshot({path:info.outputPath("stopped-dark-520.png"),scale:"css"});await modelButton.click();await expect(picker).toBeVisible();await expect(picker.getByRole("button",{name:"Fast",exact:true})).toHaveAttribute("aria-pressed","true");await page.screenshot({path:info.outputPath("model-picker-dark-520.png"),scale:"css"});await page.keyboard.press("Escape");
  const final=await get(),wire=(await readFile(path.join(folder,"wire.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));expect(final.session_id).toBe(original.session_id);expect(final.thread_id).toBe(original.thread_id);expect(final.model).toBe("gpt-6.1-sol");expect(final.service_tier).toBe("fast");expect(wire.filter(row=>row.method==="turn/start")).toHaveLength(2);expect(wire.filter(row=>row.method==="turn/start").every(row=>row.serviceTier==="fast")).toBe(true);expect(wire.filter(row=>row.method==="turn/interrupt")).toHaveLength(1);expect(wire.filter(row=>row.method==="thread/start")).toHaveLength(1);expect(JSON.stringify(final)).not.toMatch(/private\.invalid|private provider|<html>/);
  expect(wire.filter(row=>row.method==="model/list")).toHaveLength(modelReadsBeforeTurns);
  await writeFile(info.outputPath("result.json"),JSON.stringify({packaged:!!executable,protocol_fixture:true,model_requests:0,visible_502:true,no_automatic_resend:true,model_preserved:true,original_thread_preserved:true,long_request_collapsed:true,full_copy_preserved:true,stop_waits_for_terminal:true},null,2)+"\n");
 }finally{try{await info.attach("fixture-wire",{body:await readFile(wireFile),contentType:"application/x-ndjson"});}finally{await closeApplication(app,"window");}}
});
