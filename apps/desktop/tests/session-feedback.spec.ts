import {test,_electron as electron} from "@playwright/test";
import {expect} from "./fixtures/prompt.ts";
import {readFile,readdir,writeFile} from "node:fs/promises";
import path from "node:path";
import {openCodexConversation} from "./fixtures/codex-conversation.ts";
import {launchExecutionWorkspace} from "./fixtures/execution-workspace.ts";
import {closeApplication} from "./navigation.ts";

/** 区分关闭前已进入宿主的读取与关闭后新发起的发现。 */
async function observeBotMcpReads(application:any,hold=false){
 await application.evaluate(({ipcMain}:any,hold:boolean)=>{
  const handlers=ipcMain._invokeHandlers,original=handlers.get("desktop:agent-session");
  (globalThis as any).__feedbackMcpReads={started:0,finished:0,pending:0,hold,releases:[],revision:0};
  handlers.set("desktop:agent-session",async(event:any,method:string,input:any)=>{
   const state=(globalThis as any).__feedbackMcpReads,reading=method==="runtime"&&input.domain==="bots"&&input.input?.method==="session_mcp";
   if(reading){state.started++;state.pending++;}
   try{
    if(reading&&state.hold)await new Promise(resolve=>state.releases.push(resolve));
    const value=await original(event,method,input);
    if(method==="runtime"&&input.domain==="bots"&&input.input?.method==="session_read")state.revision=Math.max(state.revision,value.data?.mcp_revision??0);
    return value;
   }finally{if(reading){state.finished++;state.pending--;}}
  });
 },hold);
 return ()=>application.evaluate(()=>{const {started,finished,pending,revision}=(globalThis as any).__feedbackMcpReads;return {started,finished,pending,revision};});
}

test("MCP动作拒绝跨状态读取和原生通知持续显示，明确成功后清除且保留草稿",async({},info)=>{
 test.setTimeout(150000);const r=await openCodexConversation(info.outputDir);
 const setup={mcp_servers:{local:{command:"fixture"}}};
 const control=(value:Record<string,unknown>)=>writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify(value));
 try{
  await control({...setup,mcp_write_reject:true});const original=await r.get();
  await r.input.fill("/mcp");await r.input.press("Enter");const tray=r.page.getByRole("region",{name:"MCP服务器",exact:true}),toggle=tray.getByRole("switch",{name:"使用 local",exact:true});
  await expect(toggle).toBeEnabled();await r.input.fill("失败后保留的中文草稿🌿");const reads=(await r.wire()).filter(row=>row.method==="mcpServerStatus/list").length;
  await toggle.click();await expect.poll(async()=>(await r.wire()).filter(row=>row.method==="config/batchWrite").length).toBe(1);
  await expect(toggle).toBeEnabled();await expect.poll(async()=>(await r.wire()).filter(row=>row.method==="mcpServerStatus/list").length).toBeGreaterThan(reads);
  const first={alert:await tray.getByRole("alert").allTextContents(),checked:await toggle.getAttribute("aria-checked"),reads:(await r.wire()).filter(row=>row.method==="mcpServerStatus/list").length};
  await writeFile(info.outputPath("rejection-observed.json"),JSON.stringify(first,null,2));await r.page.screenshot({path:info.outputPath("rejection.png")});
  await expect(tray.getByRole("alert")).toContainText("MCP");await expect(toggle).toHaveAttribute("aria-checked","true");
  for(const appearance of ["light","dark"] as const){const settings=await r.page.evaluate(()=>window.hetuDesktop.settings("get"));await r.page.evaluate(({revision,appearance})=>window.hetuDesktop.settings("update",{expected_revision:revision,patch:{appearance}}),{revision:settings.revision,appearance});await r.page.setViewportSize({width:520,height:850});await expect(tray.getByRole("alert")).toBeVisible();expect(await tray.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);await r.page.screenshot({path:info.outputPath("rejection-"+appearance+"-520.png")});}
  await control({...setup,mcp_write_reject:true,action:"mcp-notification",name:"local"});await expect.poll(async()=>(await r.wire()).filter(row=>row.method==="mcpServerStatus/list").length).toBeGreaterThan(first.reads);
  await expect(tray.getByRole("alert")).toContainText("MCP");await expect(r.input).toHavePromptText("失败后保留的中文草稿🌿");
  await control(setup);await toggle.click();await expect(toggle).toHaveAttribute("aria-checked","false");await expect(toggle).toBeEnabled();await expect(tray.getByRole("alert")).toHaveCount(0);
  await tray.getByRole("button",{name:"关闭MCP面板",exact:true}).click();await expect(r.input).toBeFocused();await expect(r.input).toHavePromptText("失败后保留的中文草稿🌿");
  expect((await r.get()).thread_id).toBe(original.thread_id);expect((await r.wire()).filter(row=>row.method==="config/batchWrite")).toHaveLength(2);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await writeFile(info.outputPath("result.json"),JSON.stringify({action_error_survives_status:true,notification_keeps_failure:true,explicit_success_clears_failure:true,same_thread:true,draft_and_focus_preserved:true,write_requests:2,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("移除真实Shell记录并取消新建不产生空记录，绑定离开旧会话且隔离恢复文件保留",async({},info)=>{
 test.setTimeout(150000);const r=await launchExecutionWorkspace({evidence:info.outputDir});
 let createdId:string|undefined;
 const list=()=>r.page.evaluate(()=>window.hetuDesktop.agentSession("list",{scope:"library"}));
 try{
  const create=r.page.getByRole("dialog",{name:"创建会话",exact:true});await create.getByRole("button",{name:/^引擎(?: |$)/}).click();await create.getByRole("tab",{name:"终端",exact:true}).click();await create.getByRole("button",{name:"创建",exact:true}).click();await expect(create).toHaveCount(0);
  await expect.poll(async()=>(await list()).length).toBe(1);const original=await r.page.evaluate(()=>window.hetuDesktop.agentSession("get",{scope:"library"}));expect(original.client).toBe("shell");expect(original.terminal_connected).toBe(true);
  await r.page.evaluate(value=>window.hetuDesktop.agentSession("draft",{scope:"library",session_id:value.session_id,generation:value.generation,surface:"tui",text:"待恢复的终端输入"}),original);
  await r.page.getByRole("button",{name:"会话操作",exact:true}).click();await r.page.getByRole("menuitem",{name:"移除会话记录",exact:true}).click();await r.page.getByRole("alertdialog",{name:"移除会话记录",exact:true}).getByRole("button",{name:"移除记录",exact:true}).click();
  await expect(create).toBeVisible();await r.page.keyboard.press("Escape");await expect(create).toHaveCount(0);
  const rows=await list(),records=(await readdir(path.join(r.profile,"agent-sessions"))).filter(name=>name.endsWith(".json")),removed=(await readdir(path.join(r.profile,"agent-sessions","removed"))).filter(name=>name.startsWith(original.session_id+"-"));
  await writeFile(info.outputPath("remove-observed.json"),JSON.stringify({rows,records,removed,original:original.session_id},null,2));await r.page.screenshot({path:info.outputPath("remove-cancel.png")});
  expect(rows).toEqual([]);expect(records).toEqual([]);expect(removed).toHaveLength(1);const saved=JSON.parse(await readFile(path.join(r.profile,"agent-sessions","removed",removed[0]),"utf8"));expect(saved.session_id).toBe(original.session_id);expect(saved.draft).toBe("待恢复的终端输入");
  await expect(r.page.getByRole("tablist",{name:"会话标签",exact:true}).getByRole("tab")).toHaveCount(0);
  // 明确创建下一条会话时必须获得新绑定；旧代次不能向它投递。
  await r.page.getByRole("button",{name:"新建会话",exact:true}).click();await create.getByRole("button",{name:/^引擎(?: |$)/}).click();await create.getByRole("tab",{name:"终端",exact:true}).click();await create.getByRole("button",{name:"创建",exact:true}).click();await expect(create).toHaveCount(0);
  await expect.poll(async()=>(await list()).length).toBe(1);const current=await r.page.evaluate(()=>window.hetuDesktop.agentSession("get",{scope:"library"}));createdId=current.session_id;expect(current.session_id).not.toBe(original.session_id);expect(current.terminal_connected).toBe(true);
  const stale=await r.page.evaluate(async value=>{try{await window.hetuDesktop.agentSession("terminal_input",{scope:"library",session_id:value.session_id,generation:value.generation,data:"old-input"});return "sent";}catch(error){return error.message;}},original);expect(stale).not.toBe("sent");
  await writeFile(info.outputPath("result.json"),JSON.stringify({no_implicit_record:true,removed_record_preserved:true,original_draft_preserved:true,new_shell_bound:true,stale_input_rejected:true,real_shell:true,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
 const executable=process.env.HETU_PACKAGED_APP,reopened=await electron.launch({...executable?{executablePath:executable,args:[]}:{args:[path.resolve(import.meta.dirname,"..")]},env:{...process.env,HETU_DESKTOP_PROFILE:r.profile,HETU_LOCAL_SETTINGS_DIR:path.join(r.profile,"local-settings"),HETU_PLUGIN_STATE_DIR:r.profile,HETU_COLLABORATION_DIR:r.collaboration}});
 try{const page=await reopened.firstWindow();await expect(page.getByRole("button",{name:"刷新创作库",exact:true})).toBeEnabled();await page.getByRole("button",{name:"AI 工作区",exact:true}).click();await expect(page.getByRole("dialog",{name:"创建会话",exact:true})).toHaveCount(0);await expect.poll(async()=>(await page.evaluate(()=>window.hetuDesktop.agentSession("list",{scope:"library"}))).map((row:any)=>row.session_id)).toEqual([createdId]);await writeFile(info.outputPath("reopened.json"),JSON.stringify({only_explicit_session:createdId,no_removed_record_reappeared:true},null,2));}finally{await closeApplication(reopened);}
});

test("移除GUI回执丢失只读取本窗格结果，最后草稿和另一窗格保持且旧绑定失效",async({},info)=>{
 test.setTimeout(150000);const r=await openCodexConversation(info.outputDir);
 try{
  const first=r.page.locator(".execution-pane").first(),source=await r.get();await r.input.fill("移除前最后一份未发送稿🌿");await first.getByRole("button",{name:"向右分屏",exact:true}).click();const second=r.page.locator(".execution-pane").nth(1);await second.getByRole("option",{name:"终端",exact:true}).click();await expect(second.locator(".xterm-helper-textarea")).toHaveCount(1);
  const shell=await r.page.evaluate(work=>window.hetuDesktop.agentSession("get",{work_ref:work}),r.work),viewId=await first.getAttribute("data-pane-id"),old=await r.page.evaluate(({work,id})=>window.hetuDesktop.agentSession("view_status",{work_ref:work,view_id:id}),{work:r.work,id:viewId});
  await r.application.evaluate(({ipcMain})=>{const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:agent-session");(globalThis as any).__removeCalls=0;handlers.set("desktop:agent-session",async(event,method,input)=>{const value=await original(event,method,input);if(method==="remove"){(globalThis as any).__removeCalls++;throw Error("隔离移除回执丢失");}return value;});});
  await first.getByRole("button",{name:"会话操作",exact:true}).click();await r.page.getByRole("menuitem",{name:"移除会话记录",exact:true}).click();await first.getByRole("alertdialog",{name:"移除会话记录",exact:true}).getByRole("button",{name:"移除记录",exact:true}).click();const dialog=r.page.getByRole("dialog",{name:"创建会话",exact:true});await expect(dialog).toBeVisible();await r.page.keyboard.press("Escape");
  await expect(first.getByRole("tablist",{name:"会话标签",exact:true}).getByRole("tab")).toHaveCount(0);await expect(second.locator(".xterm-helper-textarea")).toHaveCount(1);expect(await r.application.evaluate(()=>(globalThis as any).__removeCalls)).toBe(1);
  const rows=await r.page.evaluate(work=>window.hetuDesktop.agentSession("list",{work_ref:work}),r.work);expect(rows.map(row=>row.session_id)).toEqual([shell.session_id]);const next=await r.page.evaluate(({work,id})=>window.hetuDesktop.agentSession("view_status",{work_ref:work,view_id:id}),{work:r.work,id:viewId});expect(next.binding.session_id).not.toBe(source.session_id);expect(next.binding.view_generation).toBeGreaterThan(old.binding.view_generation);
  const stale=await r.page.evaluate(async({work,binding,generation})=>{try{await window.hetuDesktop.agentSession("draft",{work_ref:work,...binding,generation,surface:"gui",text:"迟到的旧稿"});return "saved";}catch(error){return error.message;}},{work:r.work,binding:old.binding,generation:source.generation});expect(stale).toContain("已切换或关闭");
  const removed=(await readdir(path.join(r.profile,"agent-sessions","removed"))).find(name=>name.startsWith(source.session_id+"-"))!,record=JSON.parse(await readFile(path.join(r.profile,"agent-sessions","removed",removed),"utf8"));expect(record.gui_draft).toBe("移除前最后一份未发送稿🌿");
  const preserved=await r.page.evaluate(({work,id})=>window.hetuDesktop.agentSession("get",{work_ref:work,session_id:id}),{work:r.work,id:shell.session_id});expect(preserved.generation).toBe(shell.generation);expect(preserved.terminal_connected).toBe(true);expect((await r.wire()).filter(row=>row.method==="thread/start")).toHaveLength(1);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await r.page.screenshot({path:info.outputPath("removed-gui-kept-shell.png")});await writeFile(info.outputPath("result.json"),JSON.stringify({remove_calls:1,lost_reply_read_only_recovery:true,old_binding_rejected:true,last_draft_saved:true,other_shell_unchanged:true,no_replacement_thread:true,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("Bot动作失败只属于原服务器环境，读取失败及恢复均保留拒绝且成功后清除",async({},info)=>{
 test.setTimeout(150000);const r=await openCodexConversation(info.outputDir);let home:any;
 const mcpReads=await observeBotMcpReads(r.application);
 const call=async(input:any)=>{const value=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(value.status,JSON.stringify(value)).toBe("succeeded");return value.data;};
 const setup={mcp_entries:[{name:"same",environmentId:"one",authStatus:"notLoggedIn",runtimeStatus:"authenticationRequired",tools:{}},{name:"same",environmentId:"two",authStatus:"oAuth",runtimeStatus:"connected",tools:{}}]},control=(value:any)=>writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify(value));
 try{
  await control({...setup,mcp_login_reject:true});await r.application.evaluate(({shell})=>{shell.openExternal=async()=>{};});const bot=await call({method:"create",config:{name:"失败反馈助手",purpose:"核对服务器环境，保留原始草稿。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"feedback-bot"});home=(await call({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"feedback-home"})).result;await call({method:"session_start",session_id:home.session_id,generation:home.generation,operation_key:"feedback-start"});
  await r.page.getByRole("button",{name:"Bots",exact:true}).click();const bots=r.page.getByRole("region",{name:"Bots",exact:true}),input=bots.getByRole("textbox",{name:"发送给助手",exact:true});await expect(bots.locator(".bot-connection-state")).toHaveText("已连接");await input.fill("/mcp");await input.press("Enter");const tray=bots.getByRole("region",{name:"MCP服务器",exact:true}),one=tray.locator('[data-environment="one"]').locator(".."),two=tray.locator('[data-environment="two"]').locator("..");await expect(one.getByRole("button",{name:"登录",exact:true})).toBeEnabled();await input.fill("Bot拒绝后保留的草稿");await one.getByRole("button",{name:"登录",exact:true}).click();await expect(one.getByRole("alert")).toContainText("MCP");await expect(one.getByRole("button",{name:"登录",exact:true})).toBeEnabled();await expect(two.getByRole("alert")).toHaveCount(0);
  const reads=(await r.wire()).filter(row=>row.method==="mcpServerStatus/list").length;await control({...setup,mcp_login_reject:true,mcp_status_error:true,action:"mcp-notification",name:"same"});await expect.poll(async()=>(await r.wire()).filter(row=>row.method==="mcpServerStatus/list").length).toBeGreaterThan(reads);await expect(tray.locator(":scope > p[role=alert]")).toContainText("无法读取");await expect(one.getByRole("alert")).toContainText("MCP");
  await expect.poll(async()=>(await mcpReads()).pending).toBe(0);await control({...setup,mcp_login_reject:true});
  // 原通知的后续回读也可能先恢复；仅在错误仍可重读时点击，不等待已经消失的按钮。
  await tray.getByRole("button",{name:"重新读取",exact:true}).evaluateAll(buttons=>{const button=buttons[0] as HTMLButtonElement|undefined;if(button&&!button.disabled)button.click();});
  await expect(tray.locator(":scope > p[role=alert]")).toHaveCount(0);await expect(one.getByRole("alert")).toContainText("MCP");await expect(two.getByRole("alert")).toHaveCount(0);
  await control(setup);await one.getByRole("button",{name:"登录",exact:true}).click();await expect(one).toContainText("等待浏览器登录");await expect(one.getByRole("alert")).toHaveCount(0);await control({...setup,action:"mcp-login-complete"});await expect(one).toContainText("0 项工具");await tray.getByRole("button",{name:"关闭MCP面板",exact:true}).click();await expect(input).toBeFocused();await expect(input).toHavePromptText("Bot拒绝后保留的草稿");expect((await r.wire()).filter(row=>row.method==="mcpServer/oauth/login")).toHaveLength(2);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await expect(tray).toHaveCount(0);await expect.poll(async()=>(await mcpReads()).pending).toBe(0);const closed=await mcpReads(),closedReads=(await r.wire()).filter(row=>row.method==="mcpServerStatus/list").length;await control({...setup,action:"mcp-notification",name:"same",notification:{sequence:2}});await r.page.waitForTimeout(2300);expect((await mcpReads()).started).toBe(closed.started);expect((await r.wire()).filter(row=>row.method==="mcpServerStatus/list")).toHaveLength(closedReads);
  await writeFile(info.outputPath("result.json"),JSON.stringify({same_name_environment_isolated:true,read_failure_and_recovery_keep_action_failure:true,explicit_success_clears_failure:true,bot_draft_and_focus_preserved:true,closed_notification_no_discovery:true,sign_in_requests:2,model_turns:0},null,2));
 }finally{if(home){const current=await call({method:"session_read",session_id:home.session_id});await call({method:"session_stop",session_id:home.session_id,generation:current.generation,operation_key:"feedback-stop"}).catch(()=>{});}await closeApplication(r.application);}
});

test("Bot面板关闭时保留已进入宿主的读取，迟到回执与后续通知不追加MCP发现",async({},info)=>{
 test.setTimeout(150000);const r=await openCodexConversation(info.outputDir);let home:any;
 const mcpReads=await observeBotMcpReads(r.application,true),control=(value:any)=>writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify(value));
 const call=async(input:any)=>{const value=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(value.status,JSON.stringify(value)).toBe("succeeded");return value.data;};
 try{
  const bot=await call({method:"create",config:{name:"关闭读取核对助手",purpose:"只核对原读取，不发起模型。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"close-read-bot"});home=(await call({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"close-read-home"})).result;await call({method:"session_start",session_id:home.session_id,generation:home.generation,operation_key:"close-read-start"});
  await r.page.getByRole("button",{name:"Bots",exact:true}).click();const bots=r.page.getByRole("region",{name:"Bots",exact:true}),input=bots.getByRole("textbox",{name:"发送给助手",exact:true});await expect(bots.locator(".bot-connection-state")).toHaveText("已连接");await input.fill("/mcp");await input.press("Enter");const tray=bots.getByRole("region",{name:"MCP服务器",exact:true});await expect.poll(async()=>(await mcpReads()).pending).toBe(1);
  await control({action:"mcp-notification",notification:{sequence:1}});await expect.poll(async()=>(await mcpReads()).revision).toBeGreaterThan(0);await r.page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await tray.getByRole("button",{name:"关闭MCP面板",exact:true}).click();await expect(tray).toHaveCount(0);await expect(input).toBeFocused();const before=await mcpReads();expect(before.started).toBe(1);expect(before.pending).toBe(1);
  await r.application.evaluate(()=>{const state=(globalThis as any).__feedbackMcpReads;state.hold=false;state.releases.splice(0).forEach((resolve:()=>void)=>resolve());});await expect.poll(async()=>(await mcpReads()).pending).toBe(0);expect((await r.wire()).filter(row=>row.method==="mcpServerStatus/list")).toHaveLength(1);
  await input.fill("关闭后编辑的新稿保持");await control({action:"mcp-notification",notification:{sequence:2}});await r.page.waitForTimeout(2300);expect((await mcpReads()).started).toBe(1);expect((await r.wire()).filter(row=>row.method==="mcpServerStatus/list")).toHaveLength(1);await expect(tray).toHaveCount(0);await expect(input).toHavePromptText("关闭后编辑的新稿保持");await expect(input).toBeFocused();expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await writeFile(info.outputPath("result.json"),JSON.stringify({read_entered_before_close:true,delayed_reply_after_close:true,no_new_discovery_from_reply_or_notification:true,original_draft_and_focus:true,model_turns:0},null,2));
 }finally{await r.application.evaluate(()=>{const state=(globalThis as any).__feedbackMcpReads;state.hold=false;state.releases.splice(0).forEach((resolve:()=>void)=>resolve());}).catch(()=>{});if(home){const current=await call({method:"session_read",session_id:home.session_id});await call({method:"session_stop",session_id:home.session_id,generation:current.generation,operation_key:"close-read-stop"}).catch(()=>{});}await closeApplication(r.application);}
});
