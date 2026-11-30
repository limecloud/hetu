import {expect} from "./fixtures/prompt.ts";
import {test} from "@playwright/test";
import {readFile,writeFile} from "node:fs/promises";
import path from "node:path";
import {launchExecutionWorkspace,createExecutionChat} from "./fixtures/execution-workspace.ts";
import {closeApplication} from "./navigation.ts";

const frames=async(file:string)=>(await readFile(file,"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));

test("GUI输入的Escape只中断原轮次，输入法、待答与空闲草稿保持",async({},info)=>{
 test.setTimeout(120000);
 const r=await launchExecutionWorkspace({seedWork:true,evidence:info.outputDir});
 try{
  const engine=path.join(r.folder,"kilo"),source=await readFile(engine,"utf8");
  // 第一轮等待中断；第二轮使用原权限卡，核对Escape不成为拒绝或中断。
  await writeFile(engine,source.replace("let prompt;","let prompt,count=0;").replace("if(v.method==='session/prompt'){prompt=v.id;", "if(v.method==='session/prompt'){prompt=v.id;if(++count===1)return;"));
  await r.page.getByRole("dialog",{name:"创建会话",exact:true}).getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});
  await createExecutionChat(r.page,"kilo");
  const get=()=>r.page.evaluate(()=>window.hetuDesktop.agentSession("get"));
  const input=r.page.getByRole("textbox",{name:"发送给 Agent",exact:true});
  const initial=await get();
  await input.fill("第一轮等待明确中断");await r.page.getByRole("button",{name:"发送",exact:true}).click();
  await expect.poll(async()=>(await get()).state).toBe("running");
  const draft="保留下一轮草稿🌿";await input.fill(draft);
  await input.dispatchEvent("compositionstart",{data:"中"});
  await input.dispatchEvent("keydown",{key:"Escape",code:"Escape",keyCode:229,isComposing:true,bubbles:true,cancelable:true});
  expect((await get()).state).toBe("running");expect((await frames(r.wire)).filter(row=>row.method==="session/cancel")).toHaveLength(0);
  await input.dispatchEvent("compositionend",{data:"中"});
  await input.dispatchEvent("keydown",{key:"Escape",code:"Escape",repeat:true,bubbles:true,cancelable:true});
  expect((await get()).state).toBe("running");expect((await frames(r.wire)).filter(row=>row.method==="session/cancel")).toHaveLength(0);
  await input.press("Escape");
  await expect.poll(async()=>(await get()).state).toBe("ready");
  await expect(input).toHavePromptText(draft);await expect(input).toBeFocused();
  await input.press("Escape");
  expect((await frames(r.wire)).filter(row=>row.method==="session/cancel")).toHaveLength(1);
  await r.page.getByRole("button",{name:"发送",exact:true}).click();
  await expect.poll(async()=>(await get()).external?.approvals.length).toBe(1);
  await input.fill("待答期间保留草稿");await input.press("Escape");
  const pending=await get();expect(pending.external.approvals).toHaveLength(1);
  expect((await frames(r.wire)).filter(row=>row.method==="session/cancel")).toHaveLength(1);
  expect((await frames(r.wire)).filter(row=>row.id==="permission-fixed"&&row.result)).toHaveLength(0);
  await expect(input).toHavePromptText("待答期间保留草稿");
  await r.page.getByRole("button",{name:"允许一次",exact:true}).click();
  await expect.poll(async()=>(await get()).state).toBe("ready");
  const final=await get();expect(final.session_id).toBe(initial.session_id);expect(final.thread_id).toBe(initial.thread_id);
  await writeFile(info.outputPath("keyboard-result.json"),JSON.stringify({same_session:true,same_thread:true,interrupts:1,prompts:2,composition_preserved:true,pending_approval_preserved:true,draft_preserved:true,model_calls:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("Bot的GUI与真实PTY拥有Escape，菜单只关闭自身并恢复焦点",async({},info)=>{
 test.setTimeout(150000);
 const r=await launchExecutionWorkspace({seedWork:true,evidence:info.outputDir});
 const request=async(input:any)=>{const result=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(result.status,JSON.stringify(result)).toBe("succeeded");return result.data;};
 const sessions:string[]=[];
 try{
  await r.page.getByRole("dialog",{name:"创建会话",exact:true}).getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});
  await createExecutionChat(r.page,"kilo");
  for(const surface of ["gui","tui"] as const){
   const bot=await request({method:"create",config:{name:"Escape归属 "+surface,purpose:"保留固定角色与模型，使用原生终端继续。",execution:{provider_id:surface==="gui"?"kilo":"claude-agent-teams",surface,model_id:surface==="gui"?"test-model":"fixed-tui"}},operation_key:"keyboard-bot-"+surface});
   const created=(await request({method:"session_create",expected_ref:bot.bot_ref,operation_key:"keyboard-chat-"+surface})).result;sessions.push(created.session_id);
   await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"keyboard-start-"+surface});
   await r.page.getByRole("button",{name:"Bots",exact:true}).click();const panel=r.page.getByRole("region",{name:"Bots",exact:true});
   await panel.locator(".external-bot-row").filter({hasText:"Escape归属 "+surface}).click();
   const pane=panel.locator(".execution-pane").first();
   const before=await request({method:"session_read",session_id:created.session_id,format:"conversation"});
   if(surface==="gui"){
    const input=pane.getByRole("textbox",{name:"发送给助手",exact:true});await expect(input).toBeVisible();await input.fill("Escape不应关闭Bot或清除草稿");await input.press("Escape");
    await expect(panel).toBeVisible();await expect(input).toHavePromptText("Escape不应关闭Bot或清除草稿");await expect(input).toBeFocused();
   }else{
    const terminal=pane.locator('.codex-terminal[data-terminal-input-ready="true"]');await expect(terminal).toBeVisible();const input=terminal.locator(".xterm-helper-textarea");await input.focus();
    const previous=(await frames(r.wire)).filter(row=>row.kind==="tui-input"&&row.data.includes("\u001b")).length;await input.press("Escape");
    await expect(panel).toBeVisible();await expect(input).toBeFocused();await expect.poll(async()=>(await frames(r.wire)).filter(row=>row.kind==="tui-input"&&row.data==="\u001b").length).toBe(previous+1);
   }
   const menu=pane.getByLabel("新建聊天",{exact:true});await menu.click();const search=pane.getByRole("textbox",{name:"搜索聊天引擎",exact:true});await expect(search).toBeFocused();await search.press("Escape");await expect(pane.getByRole("menu",{name:"新建 Bot 聊天",exact:true})).toBeHidden();await expect(menu).toBeFocused();await expect(panel).toBeVisible();
   const after=await request({method:"session_read",session_id:created.session_id,format:"conversation"});expect(after.generation).toBe(before.generation);expect(after.thread_id).toBe(before.thread_id);
   if(surface==="tui"){
    // 在原停止已完成、终端尚未收到回读的边界打开菜单，核对迟到断连不能抢焦点。
    await r.application.evaluate(({ipcMain},id)=>{const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:agent-session"),fault={active:true,releases:[] as Array<{conversation:boolean;release():void}>,textReads:0,conversationReads:0,generation:0,holdText:true};(globalThis as any).__terminalStopFocus=fault;handlers.set("desktop:agent-session",async(event:any,method:string,input:any)=>{const value=await original(event,method,input);if(fault.active&&method==="runtime"&&input.input?.method==="session_read"&&input.input.session_id===id&&value.data?.state==="stopped"){const conversation=input.input.format==="conversation";fault.generation=value.data.generation;if(conversation)fault.conversationReads++;else fault.textReads++;if(conversation||fault.holdText)await new Promise<void>(release=>fault.releases.push({conversation,release}));}return value;});},created.session_id);
    const actions=pane.getByLabel("聊天操作",{exact:true});await actions.click();await pane.getByRole("button",{name:"停止",exact:true}).click();
    await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__terminalStopFocus.textReads)).toBeGreaterThan(0);
    await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__terminalStopFocus.conversationReads)).toBeGreaterThan(0);
    await actions.click();const close=pane.getByRole("button",{name:"关闭外部工作面",exact:true});await expect(close).toBeVisible();await close.focus();
    await r.application.evaluate(()=>{const fault=(globalThis as any).__terminalStopFocus;fault.holdText=false;for(const item of fault.releases)if(!item.conversation)item.release();});
    await expect(pane.locator('.codex-terminal[data-terminal-input-ready="false"]')).toBeVisible();await expect(pane.locator(".codex-terminal-offline")).toBeVisible();await expect(close).toBeFocused();
    const generation=await r.application.evaluate(()=>{const fault=(globalThis as any).__terminalStopFocus;fault.active=false;for(const item of fault.releases)if(item.conversation)item.release();return fault.generation;});
    await expect(pane.getByRole("button",{name:"连接原会话",exact:true})).toBeEnabled();await expect(pane.locator(".codex-terminal")).toHaveAttribute("data-terminal-generation",String(generation));await expect(close).toBeFocused();
    await close.click();await expect(panel).toHaveCount(0);continue;
   }
   await pane.getByLabel("聊天操作",{exact:true}).click();await pane.getByRole("button",{name:"关闭外部工作面",exact:true}).click();await expect(panel).toHaveCount(0);
  }
  expect((await frames(r.wire)).filter(row=>row.method==="session/prompt")).toHaveLength(0);
  await writeFile(info.outputPath("keyboard-result.json"),JSON.stringify({gui_draft_preserved:true,pty_escape_once:true,menu_restores_focus:true,late_stop_preserves_menu_focus:true,same_generation:true,model_calls:0},null,2));
 }finally{
  await r.application.evaluate(()=>{const fault=(globalThis as any).__terminalStopFocus;if(fault){fault.active=false;for(const item of fault.releases)item.release();}}).catch(()=>{});
  for(const id of sessions){const chat=await request({method:"session_read",session_id:id}).catch(()=>undefined);if(chat)await request({method:"session_stop",session_id:id,generation:chat.generation,operation_key:"keyboard-stop-"+id}).catch(()=>{});}
  await closeApplication(r.application);
 }
});
