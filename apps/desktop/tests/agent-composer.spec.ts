import {expect,readPrompt,selectPrompt} from "./fixtures/prompt.ts";
import {test,type Locator} from "@playwright/test";
import {readFile,writeFile} from "node:fs/promises";
import {spawnSync} from "node:child_process";
import path from "node:path";
import {launchComposer} from "./fixtures/composer.ts";
import {createExecutionChat} from "./fixtures/execution-workspace.ts";
import {closeApplication} from "./navigation.ts";
import {machineBinary} from "./acceptance-paths.ts";

const wire=async(file:string)=>(await readFile(file,"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));
const caret=selectPrompt;
async function capture(r:Awaited<ReturnType<typeof launchComposer>>,directory:string){
 await writeFile(path.join(directory,"page-aria.txt"),await r.page.locator("body").ariaSnapshot().catch(String));
 await writeFile(path.join(directory,"session.json"),JSON.stringify(await r.page.evaluate(()=>window.hetuDesktop.agentSession("get")).catch(String),null,2));
 await writeFile(path.join(directory,"command-audit.json"),JSON.stringify(await r.application.evaluate(()=>(globalThis as any).__composerCommands??null).catch(String),null,2));
 await r.page.screenshot({path:path.join(directory,"page.png")}).catch(()=>{});
}

test("GUI按Orca回忆原消息，软换行、手工草稿、附加与会话边界保持",async({},info)=>{
 test.setTimeout(180000);const r=await launchComposer(info.outputDir);
 try{
  const input=r.page.getByRole("textbox",{name:"发送给 Agent",exact:true}),get=()=>r.page.evaluate(()=>window.hetuDesktop.agentSession("get"));
  const original=await get(),last="末条软换行🌿".repeat(55);
  for(const text of ["第一条原请求🌿","连续重复请求","连续重复请求",last]){await input.fill(text);await r.page.getByRole("button",{name:"发送",exact:true}).click();await expect(input).toHavePromptText("");await expect.poll(async()=>(await get()).state).toBe("ready");}
  const sent=(await wire(r.wire)).filter(item=>item.method==="session/prompt").length;expect(sent).toBe(4);
  await input.press("ArrowUp");await expect(input).toHavePromptText(last);await input.press("ArrowUp");await expect(input).toHavePromptText(last);expect(await input.evaluate(field=>getSelection()?.focusNode&&field.contains(getSelection()!.focusNode))).toBe(true);
  await caret(input,0);await input.press("ArrowUp");await expect(input).toHavePromptText("连续重复请求");await input.press("ArrowUp");await expect(input).toHavePromptText("第一条原请求🌿");await input.press("ArrowDown");await expect(input).toHavePromptText("连续重复请求");await input.press("ArrowDown");await expect(input).toHavePromptText(last);await input.press("ArrowDown");await expect(input).toHavePromptText("");
  await input.press("ArrowUp");await input.press("End");await input.press("x");const edited=await readPrompt(input);await caret(input,0);await input.press("ArrowUp");await expect(input).toHavePromptText(edited);
  await input.fill("原草稿不能被历史覆盖");await caret(input,0);await input.press("ArrowUp");await expect(input).toHavePromptText("原草稿不能被历史覆盖");
  await input.fill("");await input.press("ArrowUp");await caret(input,0,5);await input.press("ArrowUp");await expect(input).toHavePromptText(last);
  await input.fill("");await r.page.getByLabel("附加上下文",{exact:true}).click();await r.page.locator(".agent-chat-attach").getByRole("button",{name:"作品资料",exact:true}).click();await expect.poll(async()=>(await get()).context_refs?.length).toBe(1);await input.focus();await input.press("ArrowUp");await expect(input).toHavePromptText("");await input.fill("/clear");await r.page.getByRole("button",{name:"发送",exact:true}).click();await expect(r.page.getByRole("alert").filter({hasText:"请先移除附加的上下文"})).toBeVisible();await expect(input).toHavePromptText("/clear");expect((await get()).context_refs).toHaveLength(1);expect((await wire(r.wire)).filter(item=>item.method==="session/prompt")).toHaveLength(sent);await input.fill("");await r.page.getByRole("button",{name:/^移除上下文 /}).click();
  await createExecutionChat(r.page,"kilo");const second=await get();expect(second.session_id).not.toBe(original.session_id);await input.focus();await input.press("ArrowUp");await expect(input).toHavePromptText("");
  expect((await wire(r.wire)).filter(item=>item.method==="session/prompt")).toHaveLength(sent);
  await writeFile(info.outputPath("result.json"),JSON.stringify({source_messages_only:true,soft_wrap:true,typed_and_attached_drafts_preserved:true,adjacent_deduplicated:true,session_isolated:true,model_calls:0},null,2));
 }finally{await capture(r,info.outputDir);await closeApplication(r.application);}
});

test("阅读区键入保留原生撤销，按钮、查找及多个GUI窗格不抢键",async({},info)=>{
 test.setTimeout(150000);const r=await launchComposer(info.outputDir),clipboard=await r.application.evaluate(({clipboard})=>clipboard.readText());
 try{
  const input=r.page.getByRole("textbox",{name:"发送给 Agent",exact:true}),chat=r.page.locator(".agent-chat"),records=chat.getByRole("region",{name:"会话记录",exact:true});
  await records.focus();await r.page.keyboard.press("a");await expect(input).toHavePromptText("a");await expect(input).toBeFocused();await input.press(process.platform==="darwin"?"Meta+z":"Control+z");await expect(input).toHavePromptText("");
  await input.fill("原位置");await caret(input,0);await records.focus();await r.page.keyboard.press("x");await expect(input).toHavePromptText("x原位置");
  await input.fill("");await records.focus();await r.page.keyboard.press("Space");await expect(records).toBeFocused();await expect(input).toHavePromptText("");
  await input.fill("生成代码供阅读");await r.page.getByRole("button",{name:"发送",exact:true}).click();await expect(input).toHavePromptText("");const code=chat.locator("pre[data-chat-code]").first();await expect(code).toBeVisible();await code.focus();await r.page.keyboard.press("Space");await expect(code).toBeFocused();
  const copy=chat.getByRole("button",{name:"复制代码",exact:true}).first();await copy.focus();await r.page.keyboard.press("Space");await expect(copy).toBeFocused();await expect(input).toHavePromptText("");
  await input.focus();await input.press(process.platform==="darwin"?"Meta+f":"Control+f");const search=chat.getByRole("textbox",{name:"查找会话内容",exact:true});await search.fill("留在查找框");await expect(input).toHavePromptText("");await search.press("Escape");
  await r.application.evaluate(({clipboard})=>clipboard.writeText("原生粘贴🌿"));await records.focus();await r.page.keyboard.press(process.platform==="darwin"?"Meta+v":"Control+v");await expect(input).toHavePromptText("原生粘贴🌿");
  await r.page.evaluate(()=>document.activeElement instanceof HTMLElement&&document.activeElement.blur());await r.page.keyboard.press("b");await expect(input).toHavePromptText("原生粘贴🌿b");
  await r.page.setViewportSize({width:1600,height:950});await r.page.getByRole("button",{name:"向右分屏",exact:true}).click();const right=r.page.locator(".execution-pane").nth(1);await right.getByRole("option",{name:"新建聊天",exact:true}).click();const creation=r.page.getByRole("dialog",{name:"创建会话",exact:true});await creation.getByRole("button",{name:/^引擎(?: |$)/}).click();await creation.getByRole("tab",{name:"Kilocode",exact:true}).click();await creation.getByRole("button",{name:"打开聊天",exact:true}).click();await expect(creation).toHaveCount(0);await expect(right.getByRole("textbox",{name:"发送给 Agent",exact:true})).toBeVisible();
  const inputs=r.page.getByRole("textbox",{name:"发送给 Agent",exact:true});await expect(inputs).toHaveCount(2);await inputs.nth(1).fill("右侧草稿");await r.page.evaluate(()=>document.activeElement instanceof HTMLElement&&document.activeElement.blur());await r.page.keyboard.press("q");await expect(inputs.nth(0)).toHavePromptText("原生粘贴🌿b");await expect(inputs.nth(1)).toHavePromptText("右侧草稿");
  expect((await wire(r.wire)).filter(item=>item.method==="session/prompt")).toHaveLength(1);await r.page.screenshot({path:info.outputPath("composer-focus-split.png")});
 }finally{await capture(r,info.outputDir);await r.application.evaluate(({clipboard},value)=>clipboard.writeText(value),clipboard);await closeApplication(r.application);}
});

test("原生命令候选、参数、目录变更与丢回执沿原投递核对",async({},info)=>{
 test.setTimeout(180000);const r=await launchComposer(info.outputDir);
 try{
  const input=r.page.getByRole("textbox",{name:"发送给 Agent",exact:true}),get=()=>r.page.evaluate(()=>window.hetuDesktop.agentSession("get"));
  await expect.poll(async()=>(await get()).external?.command_catalog?.revision).toBe(1);const original=await get();
  await r.application.evaluate(({ipcMain})=>{const handlers=(ipcMain as any)._invokeHandlers,handler=handlers.get("desktop:agent-session");(globalThis as any).__composerCommands={calls:[],lose:false};handlers.set("desktop:agent-session",async(event:any,method:string,input:any)=>{if(method==="command")(globalThis as any).__composerCommands.calls.push(input);const result=await handler(event,method,input);if(method==="command"&&(globalThis as any).__composerCommands.lose){(globalThis as any).__composerCommands.lose=false;throw Error("隔离测试：原命令回执丢失");}return result;});});
  await input.fill("/re");const menu=r.page.getByRole("listbox",{name:"命令建议",exact:true});await expect(menu.getByRole("option")).toHaveCount(1);
  await input.dispatchEvent("compositionstart",{data:"中"});await input.dispatchEvent("keydown",{key:"Enter",keyCode:229,isComposing:true,bubbles:true,cancelable:true});expect((await wire(r.wire)).filter(item=>item.method==="session/prompt")).toHaveLength(0);await input.dispatchEvent("compositionend",{data:"中"});await input.press("Escape");await expect(menu).toHaveCount(0);await expect(input).toHavePromptText("/re");
  await input.fill("/rev");await input.press("Tab");await expect(input).toHavePromptText("/review ");await input.press("End");await input.pressSequentially("结构🌿");await r.page.getByRole("button",{name:"发送",exact:true}).click();await expect(input).toHavePromptText("");await expect.poll(async()=>(await get()).state).toBe("ready");
  let prompts=(await wire(r.wire)).filter(item=>item.method==="session/prompt");expect(prompts).toHaveLength(1);expect(prompts[0].params.prompt[0].text).toBe("/review 结构🌿");
  await input.fill("/re");await input.press("Tab");await input.pressSequentially("原目录参数");process.kill((await get()).external_state.process_id,"SIGUSR1");await expect.poll(async()=>(await get()).external.command_catalog.revision).toBe(2);await r.page.getByRole("button",{name:"发送",exact:true}).click();await expect(r.page.getByRole("alert").filter({hasText:"命令目录已变化"})).toBeVisible();await expect(input).toHavePromptText("/review 原目录参数");expect((await wire(r.wire)).filter(item=>item.method==="session/prompt")).toHaveLength(1);
  await input.fill("/clear");await r.application.evaluate(()=>(globalThis as any).__composerCommands.lose=true);await input.press("Enter");await expect(r.page.getByRole("button",{name:"查询原命令",exact:true})).toBeVisible();expect((await wire(r.wire)).filter(item=>item.method==="session/prompt")).toHaveLength(2);await input.fill("丢回执后准备的下一轮草稿🌿");await expect(r.page.getByRole("button",{name:"发送",exact:true})).toBeDisabled();await r.page.getByRole("button",{name:"查询原命令",exact:true}).click();await expect(input).toHavePromptText("丢回执后准备的下一轮草稿🌿");await expect(r.page.getByRole("button",{name:"查询原命令",exact:true})).toHaveCount(0);expect((await wire(r.wire)).filter(item=>item.method==="session/prompt")).toHaveLength(2);
  await r.page.setViewportSize({width:480,height:850});await input.fill("/");await expect(menu).toBeVisible();
  const geometry=await input.evaluate(field=>{const anchor=field.closest(".codex-composer")!.getBoundingClientRect(),popup=document.querySelector('[role="listbox"][aria-label="命令建议"]')!.getBoundingClientRect();return {anchor:{left:anchor.left,top:anchor.top,width:anchor.width},popup:{left:popup.left,bottom:popup.bottom,width:popup.width,height:popup.height},gap:anchor.top-popup.bottom};});
  expect(geometry.popup.left).toBeGreaterThanOrEqual(8);expect(geometry.popup.left+geometry.popup.width).toBeLessThanOrEqual(472);expect(geometry.popup.height).toBeLessThanOrEqual(288);
  expect(Math.abs(geometry.popup.width-geometry.anchor.width)).toBeLessThan(1);expect(Math.abs(geometry.gap-4)).toBeLessThan(1);
  await input.press("ArrowDown");await expect(menu.getByRole("option").nth(1)).toHaveAttribute("aria-selected","true");await r.page.screenshot({path:info.outputPath("command-menu-480.png")});
  for(const appearance of ["light","dark"] as const){
   await r.page.evaluate(async appearance=>{const settings=await window.hetuDesktop.settings("get");await window.hetuDesktop.settings("update",{expected_revision:settings.revision,patch:{appearance}});},appearance);
   await expect(menu).toHaveCSS("background-color",appearance==="light"?"rgb(255, 255, 255)":"rgb(23, 23, 23)");await expect(menu).toHaveCSS("box-shadow","rgba(0, 0, 0, 0.18) 0px 10px 24px 0px");await r.page.screenshot({path:info.outputPath("command-menu-480-"+appearance+".png")});
  }
  await input.press("Escape");
  const final=await get();expect(final.session_id).toBe(original.session_id);expect(final.thread_id).toBe(original.thread_id);expect(final.generation).toBe(original.generation);
  await writeFile(info.outputPath("command-calls.json"),JSON.stringify(await r.application.evaluate(()=>(globalThis as any).__composerCommands.calls),null,2));
  await writeFile(info.outputPath("command-menu-geometry.json"),JSON.stringify(geometry,null,2));
 }finally{await capture(r,info.outputDir);await closeApplication(r.application);}
});

test("Bot复用命令与历史，原键查询不重发，更新默认配置后原聊天继续",async({},info)=>{
 test.setTimeout(180000);const r=await launchComposer(info.outputDir);let id:string|undefined;
 const request=async(input:any)=>{const result=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(result.status,JSON.stringify(result)).toBe("succeeded");return result.data;};
 try{
  const bot=await request({method:"create",config:{name:"输入对齐助手",purpose:"保留固定角色与原会话，核对命令和历史。",execution:{provider_id:"kilo",surface:"gui",model_id:"test-model"}},operation_key:"composer-bot"});const created=(await request({method:"session_create",expected_ref:bot.bot_ref,operation_key:"composer-home"})).result;id=created.session_id;await request({method:"session_start",session_id:id,generation:created.generation,operation_key:"composer-start"});
  await r.page.getByRole("button",{name:"Bots",exact:true}).click();
  const bots=r.page.getByRole("region",{name:"Bots",exact:true});
  const originalChat=bots.locator(`.bot-main[data-session-id="${id}"]`);
  await expect(originalChat.locator(".bot-connection-state")).toHaveText("已连接",{timeout:30000});
  const input=originalChat.getByRole("textbox",{name:"发送给助手",exact:true});
  await expect(input).toBeVisible();
  await input.fill("/re");await r.page.evaluate(()=>{const original=window.requestAnimationFrame.bind(window),callbacks:(()=>void)[]=[];let hold=true;window.requestAnimationFrame=callback=>original(time=>{if(hold)callbacks.push(()=>callback(time));else callback(time);});(window as any).__releaseComposerFrame=()=>{hold=false;window.requestAnimationFrame=original;for(const callback of callbacks)callback();};});await input.press("Tab");await input.pressSequentially("固");await r.page.evaluate(()=>(window as any).__releaseComposerFrame());await input.pressSequentially("定Bot参数");await expect(input).toHavePromptText("/review 固定Bot参数");await bots.getByRole("button",{name:"发送",exact:true}).click();await expect(input).toHavePromptText("");await expect.poll(async()=>(await request({method:"session_read",session_id:id,format:"conversation"})).state).toBe("ready");const original=await request({method:"session_read",session_id:id,format:"conversation"});
  await input.press("ArrowUp");await expect(input).toHavePromptText("/review 固定Bot参数");await input.press("ArrowDown");await expect(input).toHavePromptText("");
  const forbidden=spawnSync(machineBinary("hetu"),["--client","generic","--collaboration-dir",r.collaboration,"call","hetu.sessions.request","--input","-"],{input:JSON.stringify({method:"command",session_id:id,generation:original.generation,command_name:"clear",command_arguments:"",command_revision:original.external.command_catalog.revision,operation_key:"ordinary-must-not-command-bot"}),encoding:"utf8",env:{...process.env,HETU_LOCAL_SETTINGS_DIR:path.join(r.profile,"local-settings")},timeout:30000});expect(JSON.parse(forbidden.stdout).status).not.toBe("succeeded");
  await r.application.evaluate(({ipcMain})=>{const handlers=(ipcMain as any)._invokeHandlers,handler=handlers.get("desktop:agent-session");let lost=false;handlers.set("desktop:agent-session",async(event:any,method:string,input:any)=>{const result=await handler(event,method,input);if(method==="runtime"&&input.domain==="bots"&&input.input.method==="session_command"&&!lost){lost=true;throw Error("隔离测试：Bot原命令回执丢失");}return result;});});
  await input.fill("/clear");await input.press("Enter");await expect(bots.getByRole("button",{name:"查询原命令",exact:true})).toBeVisible();await input.fill("保留Bot下一轮草稿🍃");await expect(bots.getByRole("button",{name:"发送",exact:true})).toBeDisabled();
  await r.application.evaluate(({ipcMain},id)=>{const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:agent-session"),fault={hold:true,release:undefined as (()=>void)|undefined};(globalThis as any).__composerReadFault=fault;handlers.set("desktop:agent-session",async(event:any,method:string,input:any)=>{const result=await original(event,method,input);if(fault.hold&&method==="runtime"&&input.input?.method==="session_read"&&input.input.session_id===id){fault.hold=false;await new Promise<void>(resolve=>{fault.release=resolve;});}return result;});},id);
  await bots.getByRole("button",{name:"查询原命令",exact:true}).click();await expect.poll(()=>r.application.evaluate(()=>!!(globalThis as any).__composerReadFault.release)).toBe(true);await input.fill("迟到读取期间继续修改的草稿🌿");await expect.poll(async()=>(await request({method:"session_read",session_id:id,format:"conversation"})).draft).toBe("迟到读取期间继续修改的草稿🌿");await r.application.evaluate(()=>(globalThis as any).__composerReadFault.release());await expect(input).toHavePromptText("迟到读取期间继续修改的草稿🌿");await expect(bots.getByRole("button",{name:"查询原命令",exact:true})).toHaveCount(0);
  const prompts=(await wire(r.wire)).filter(item=>item.method==="session/prompt");expect(prompts).toHaveLength(2);expect(prompts.map(item=>item.params.prompt[0].text)).toEqual(["/review 固定Bot参数","/clear"]);
  await input.fill("WAIT-PERMISSION 保留下一轮意见");await bots.getByRole("button",{name:"发送",exact:true}).click();await expect(bots.locator(".bot-pending-request")).toBeVisible();await input.fill("待答期间的原草稿");await input.press("Escape");await expect(bots).toBeVisible();await expect(input).toHavePromptText("待答期间的原草稿");expect((await wire(r.wire)).filter(item=>item.method==="session/cancel")).toHaveLength(0);await bots.locator(".bot-pending-request").click();await bots.getByRole("button",{name:"允许一次",exact:true}).click();await expect.poll(async()=>(await request({method:"session_read",session_id:id})).state).toBe("ready");
  const pendingSend=r.page.locator(".external-runtime-recovery").getByRole("button",{name:"查询原操作",exact:true});
  if(await pendingSend.count()){await pendingSend.click();await expect(pendingSend).toHaveCount(0);}
  await expect.poll(async()=>(await request({method:"session_read",session_id:id,format:"conversation"})).draft).toBe("待答期间的原草稿");
  const current=await request({method:"get",bot_id:bot.bot_ref.bot_id});const changed=await request({method:"update",expected_ref:current.bot_ref,patch:{purpose:"新配置不改变原命令记录"},operation_key:"composer-new-config"});
  const continued=await request({method:"session_command",session_id:id,generation:original.generation,command_revision:original.external.command_catalog.revision,command_name:"clear",command_arguments:"",operation_key:"old-config-command"});expect(continued.state).toBe("succeeded");await expect.poll(async()=>(await request({method:"session_read",session_id:id})).state).toBe("ready");expect((await wire(r.wire)).filter(item=>item.method==="session/prompt")).toHaveLength(4);
  const paused=await request({method:"pause",expected_ref:changed.bot_ref,operation_key:"pause-after-default-update"});
  const rejected=await r.page.evaluate(({work,id,generation,revision})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input:{method:"session_command",session_id:id,generation,command_revision:revision,command_name:"clear",command_arguments:"",operation_key:"paused-config-command"}}),{work:r.work,id,generation:original.generation,revision:original.external.command_catalog.revision});expect(rejected.status).not.toBe("succeeded");expect((await wire(r.wire)).filter(item=>item.method==="session/prompt")).toHaveLength(4);
  await request({method:"resume",expected_ref:paused.bot_ref,operation_key:"resume-after-default-update"});
  const final=await request({method:"session_read",session_id:id,format:"conversation"});expect(final.thread_id).toBe(original.thread_id);expect(final.generation).toBe(original.generation);
  await writeFile(info.outputPath("result.json"),JSON.stringify({fixed_bot:true,native_commands_without_role_prefix:true,original_operation_queried:true,native_commands:3,pending_escape_preserved:true,prompts:4,ordinary_bypass_rejected:true,changed_defaults_preserve_original_session:true,paused_dispatch_rejected:true,model_calls:0},null,2));
 }finally{await r.application.evaluate(()=>(globalThis as any).__composerReadFault?.release?.()).catch(()=>{});await capture(r,info.outputDir);if(id){const value=await request({method:"session_read",session_id:id}).catch(()=>undefined);if(value)await request({method:"session_stop",session_id:id,generation:value.generation,operation_key:"composer-stop"}).catch(()=>{});}await closeApplication(r.application);}
});
