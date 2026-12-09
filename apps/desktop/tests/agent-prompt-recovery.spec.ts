import {test,type ElectronApplication,type Locator,type Page} from "@playwright/test";
import {expect,readPrompt,selectPrompt} from "./fixtures/prompt.ts";
import {launchBotModel} from "./fixtures/bot-model.ts";
import {closeApplication} from "./navigation.ts";
import {readFile,writeFile} from "node:fs/promises";
import path from "node:path";
import {launchComposer} from "./fixtures/composer.ts";
import {createExecutionChat} from "./fixtures/execution-workspace.ts";

const mod=process.platform==="darwin"?"Meta":"Control";
async function openCodex(page:Page,work="外部执行隔离小说"){
 if(!await page.getByRole("dialog",{name:"创建会话",exact:true}).isVisible())await page.getByRole("button",{name:"新建会话",exact:true}).click();
 const dialog=page.getByRole("dialog",{name:"创建会话",exact:true});await dialog.getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:work});
 await dialog.getByRole("button",{name:/^引擎(?: |$)/}).click();await dialog.getByRole("tab",{name:"Codex",exact:true}).click();await dialog.getByRole("option",{name:"gpt-6.1-sol",exact:true}).click();await dialog.getByRole("button",{name:"打开聊天",exact:true}).click();await expect(dialog).toHaveCount(0);
}
// 读取Tiptap公开状态，编辑、撤销和切换仍走真实工作面。
const range=(input:Locator)=>input.evaluate(element=>(element as any).editor.state.selection.toJSON());
async function remember(input:Locator,name:string){await input.evaluate((element,name)=>{(window as any)[name]=(element as any).editor;},name);}
const sameEditor=(input:Locator,name:string)=>input.evaluate((element,name)=>(element as any).editor===(window as any)[name],name);
const frames=async(file:string)=>(await readFile(file,"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));
async function pastePrompt(application:ElectronApplication,input:Locator,text:string){
 const original=await application.evaluate(({clipboard})=>({text:clipboard.readText(),html:clipboard.readHTML()}));
 try{await application.evaluate(({clipboard},text)=>clipboard.writeText(text),text);await input.focus();await input.press(mod+"+v");await expect(input).toHavePromptText(text);}
 finally{await application.evaluate(({clipboard},original)=>clipboard.write(original),original);}
}

test("跨GUI与TUI保留原编辑器、反向选区与技能撤销，关闭标签释放显示层后原位重开",async({},info)=>{
 test.setTimeout(150000);const r=await launchBotModel(info.outputDir),errors:string[]=[];r.page.on("pageerror",error=>errors.push(error.message));
 const skill={name:"hetu-review",path:path.join(r.modelFolder,"skills/review/SKILL.md"),description:"恢复原技能"};
 try{
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({skills:[skill]}));await openCodex(r.page);
  const input=r.page.getByRole("textbox",{name:"发送给 Agent",exact:true}),get=()=>r.page.evaluate(work_ref=>window.hetuDesktop.agentSession("get",{work_ref}),r.work);
  await input.fill("原🌿\n请 $hetu");await r.page.getByRole("listbox",{name:"命令建议",exact:true}).getByRole("option").click();const before=await readPrompt(input);
  await input.pressSequentially("切换前编辑");const text=await readPrompt(input);await selectPrompt(input,text.length,2);const selected=await range(input);expect(selected.anchor).toBeGreaterThan(selected.head);await remember(input,"originalPrompt");const original=await get();
  await r.page.getByRole("button",{name:"切换到终端",exact:true}).click();await expect(r.page.locator(".xterm-helper-textarea")).toBeVisible();await expect(input).toHaveCount(0);
  await r.page.getByRole("button",{name:"切换到聊天",exact:true}).click();await expect(input).toBeFocused();await expect(input).toHavePromptText(text);
  expect(await range(input)).toEqual(selected);expect(await sameEditor(input,"originalPrompt")).toBe(true);
  await input.press(mod+"+z");await expect(input).toHavePromptText(before);await expect(input.locator("[data-agent-skill-path]")).toHaveAttribute("data-agent-skill-path",skill.path);
  await input.press(mod+"+Shift+z");await expect(input).toHavePromptText(text);await selectPrompt(input,2,text.length);const forward=await range(input);
  await r.page.locator('.execution-tab[data-session-id="'+original.session_id+'"]').getByRole("button",{name:/^关闭标签 /}).click();await expect(r.page.locator(".agent-session-closed")).toBeVisible();await expect(input).toHaveCount(0);
  expect(await r.page.evaluate(()=>(window as any).originalPrompt.isDestroyed)).toBe(true);
  await r.page.getByRole("button",{name:"重新打开 "+original.title,exact:true}).click();await expect(input).toBeVisible();expect(await range(input)).toEqual(forward);expect(await sameEditor(input,"originalPrompt")).toBe(true);
  await input.focus();await input.press(mod+"+z");await expect(input).toHavePromptText(before);await input.press(mod+"+Shift+z");await expect(input).toHavePromptText(text);
  await selectPrompt(input,4);const cursor=await range(input);await r.page.getByRole("complementary",{name:"会话导航",exact:true}).getByRole("button",{name:"创作库筹备",exact:true}).click();await openCodex(r.page,"创作库");
  await expect(input).toHavePromptText("");expect(await sameEditor(input,"originalPrompt")).toBe(false);await input.fill("创作库范围的独立草稿");
  await r.page.getByRole("complementary",{name:"会话导航",exact:true}).getByRole("button",{name:"外部执行隔离小说",exact:true}).click();await expect(input).toHavePromptText(text);expect(await sameEditor(input,"originalPrompt")).toBe(true);expect(await range(input)).toEqual(cursor);await input.focus();await input.press(mod+"+z");await expect(input).toHavePromptText(before);await input.press(mod+"+Shift+z");await expect(input).toHavePromptText(text);
  const current=await get();expect(current.session_id).toBe(original.session_id);expect(current.thread_id).toBe(original.thread_id);expect(current.gui_skill_refs).toEqual([{name:skill.name,path:skill.path}]);
  expect((await frames(r.modelWire)).filter(row=>row.method==="turn/start")).toHaveLength(0);expect(errors).toEqual([]);await r.page.screenshot({path:info.outputPath("restored-prompt.png")});
  await writeFile(info.outputPath("result.json"),JSON.stringify({original_selection:selected,forward_selection:forward,cursor,work_scope_isolated:true,same_editor:true,undo_redo:true,skill_path:true,closed_view_unmounted:true,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("标签与分屏移动保留双方选区和撤销，接入失败恢复原编辑器且旧DOM不再监听",async({},info)=>{
 test.setTimeout(180000);const r=await launchComposer(info.outputDir),errors:string[]=[];r.page.on("pageerror",error=>errors.push(error.message));
 const get=(id?:string)=>r.page.evaluate(({work_ref,id})=>window.hetuDesktop.agentSession("get",{work_ref,...(id?{session_id:id}:{})}),{work_ref:r.work,id});
 try{
  await r.page.setViewportSize({width:1600,height:950});const panes=r.page.locator(".execution-pane"),left=panes.first(),right=panes.nth(1),a=await get(),input=left.locator(".agent-prompt-editor");
  await pastePrompt(r.application,input,"甲原文🌿");await input.pressSequentially("甲编辑");const textA=await readPrompt(input);await selectPrompt(input,1,textA.length);const rangeA=await range(input);await remember(input,"promptA");
  await createExecutionChat(r.page,"kilo");const b=await get();await expect(input).toHavePromptText("");expect(await sameEditor(input,"promptA")).toBe(false);
  await pastePrompt(r.application,input,"乙原文🌿");await input.pressSequentially("乙编辑");const textB=await readPrompt(input);await selectPrompt(input,textB.length,1);const rangeB=await range(input);await remember(input,"promptB");
  const tab=(pane:Locator,id:string)=>pane.locator('.execution-tab[data-session-id="'+id+'"]');
  await tab(left,a.session_id).getByRole("tab").click();await expect(input).toHavePromptText(textA);expect(await range(input)).toEqual(rangeA);expect(await sameEditor(input,"promptA")).toBe(true);
  await input.focus();await input.press(mod+"+z");await expect(input).toHavePromptText("甲原文🌿");await input.press(mod+"+Shift+z");await selectPrompt(input,1,textA.length);
  await tab(left,b.session_id).getByRole("tab").click();await expect(input).toHavePromptText(textB);expect(await range(input)).toEqual(rangeB);
  await left.getByRole("button",{name:"向右分屏",exact:true}).click();await right.locator('[role="option"][id$="'+a.session_id+'"]').click();const target=right.locator(".agent-prompt-editor");await expect(target).toHavePromptText(textA);expect(await range(target)).toEqual(rangeA);
  await r.application.evaluate(({ipcMain},target)=>{
   const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:agent-session"),gate={target,method:""};(globalThis as any).__promptMove=gate;
   handlers.set("desktop:agent-session",async(event:any,method:string,input:any)=>{if(method===gate.method&&input.view_id===gate.target){gate.method="";throw Error("原输入移动失败 "+method);}return original(event,method,input);});
  },await right.getAttribute("data-pane-id"));
  const move=async()=>{await tab(left,b.session_id).getByRole("tab").click({button:"right"});await r.page.getByRole("menu",{name:"会话标签",exact:true}).getByRole("menuitem",{name:"移动到已有窗格",exact:true}).hover();await r.page.getByRole("menu",{name:"移动到已有窗格",exact:true}).getByRole("menuitem").click();};
  for(const method of ["view_bind","select"]){
   await r.application.evaluate((_,method)=>{(globalThis as any).__promptMove.method=method;},method);await move();await expect(r.page.getByText("原输入移动失败 "+method,{exact:false})).toBeVisible();
   await expect(input).toHavePromptText(textB);expect(await sameEditor(input,"promptB")).toBe(true);expect(await range(input)).toEqual(rangeB);expect(await range(target)).toEqual(rangeA);
   await input.focus();await input.press(mod+"+z");await expect(input).toHavePromptText("乙原文🌿");await input.press(mod+"+Shift+z");await selectPrompt(input,textB.length,1);
  }
  const old=await input.elementHandle();await move();await expect(target).toHavePromptText(textB);expect(await sameEditor(target,"promptB")).toBe(true);expect(await range(target)).toEqual(rangeB);expect(await old!.evaluate(element=>element.isConnected)).toBe(false);
  await target.press(mod+"+z");await expect(target).toHavePromptText("乙原文🌿");await target.press(mod+"+Shift+z");await expect(target).toHavePromptText(textB);
  await tab(right,a.session_id).getByRole("tab").click();await expect(target).toHavePromptText(textA);expect(await sameEditor(target,"promptA")).toBe(true);expect(await range(target)).toEqual(rangeA);
  expect((await get(a.session_id)).thread_id).toBe(a.thread_id);expect((await get(b.session_id)).thread_id).toBe(b.thread_id);expect((await frames(r.wire)).filter(row=>row.method==="session/prompt")).toHaveLength(0);expect(errors).toEqual([]);
  await writeFile(info.outputPath("result.json"),JSON.stringify({rangeA,rangeB,independent_histories:true,bind_and_select_rollback:true,same_editors_after_transfer:true,old_dom_disconnected:true,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("真实外部草稿及发送清空不复活旧稿，迟到菜单不能操作后来挂载的输入器",async({},info)=>{
 test.setTimeout(150000);const r=await launchComposer(info.outputDir);
 const get=(id?:string)=>r.page.evaluate(({work_ref,id})=>window.hetuDesktop.agentSession("get",{work_ref,...(id?{session_id:id}:{})}),{work_ref:r.work,id});
 try{
  const a=await get(),input=r.page.getByRole("textbox",{name:"发送给 Agent",exact:true});await pastePrompt(r.application,input,"旧稿基础");await input.pressSequentially("旧编辑");await remember(input,"externalPrompt");
  await createExecutionChat(r.page,"kilo");const b=await get();await input.fill("另一会话的草稿");
  const authoritative="外部入口的确切新草稿🌿";await r.page.evaluate(async({work_ref,id,generation,text})=>{
   const {binding}=await window.hetuDesktop.agentSession("view_bind",{work_ref,session_id:id,view_id:"pane-external-draft-fixture",view_instance:"external-draft-instance"});
   try{await window.hetuDesktop.agentSession("draft",{work_ref,...binding,session_id:id,generation,text});}finally{await window.hetuDesktop.agentSession("view_release",{work_ref,...binding});}
  },{work_ref:r.work,id:a.session_id,generation:a.generation,text:authoritative});
  const tab=(id:string)=>r.page.locator('.execution-tab[data-session-id="'+id+'"]').getByRole("tab");await tab(a.session_id).click();await expect(input).toHavePromptText(authoritative);expect(await sameEditor(input,"externalPrompt")).toBe(true);
  await input.focus();await input.press(mod+"+z");await expect(input).toHavePromptText(authoritative);await input.press(mod+"+Shift+z");await expect(input).toHavePromptText(authoritative);
  await r.application.evaluate(({ipcMain})=>{const handlers=(ipcMain as any)._invokeHandlers;(globalThis as any).__promptPaste={};handlers.set("desktop:paste",()=>new Promise(resolve=>{(globalThis as any).__promptPaste.release=()=>resolve("迟到菜单不应插入");}));});
  await selectPrompt(input,2,5);const selected=await range(input);await input.press("Shift+F10");await r.page.getByRole("menu",{name:"文字编辑菜单",exact:true}).getByRole("menuitem",{name:/^粘贴/}).click();await expect.poll(()=>r.application.evaluate(()=>typeof (globalThis as any).__promptPaste.release)).toBe("function");
  await tab(b.session_id).click();await expect(input).toHavePromptText("另一会话的草稿");await tab(a.session_id).click();await expect(input).toHavePromptText(authoritative);expect(await range(input)).toEqual(selected);
  await r.application.evaluate(()=>{(globalThis as any).__promptPaste.release();});await expect(r.page.getByText("输入已变化，请重新打开菜单。",{exact:true})).toBeVisible();await expect(input).toHavePromptText(authoritative);
  await input.fill("固定发送后清空");await r.page.getByRole("button",{name:"发送",exact:true}).click();await expect(r.page.getByText(/原请求已完成 1/)).toBeVisible();await expect(input).toHavePromptText("");await tab(b.session_id).click();await tab(a.session_id).click();await expect(input).toHavePromptText("");
  await input.focus();await input.press(mod+"+z");await expect(input).toHavePromptText("");await input.pressSequentially("新轮草稿");await input.press(mod+"+z");await expect(input).toHavePromptText("");
  expect((await frames(r.wire)).filter(row=>row.method==="session/prompt")).toHaveLength(1);await writeFile(info.outputPath("result.json"),JSON.stringify({external_draft_authoritative:true,stale_menu_rejected_after_remount:true,sent_draft_not_resurrected:true,fixture_turns:1,real_model_turns:0},null,2));
 }finally{await r.application.evaluate(()=>{(globalThis as any).__promptPaste?.release?.();}).catch(()=>{});await closeApplication(r.application);}
});

test("Bot工作面重开保留技能节点选择、输入滚动和撤销，普通聊天与旁支保持独立",async({},info)=>{
 test.setTimeout(180000);const r=await launchBotModel(info.outputDir),skill={name:"hetu-review",path:path.join(r.modelFolder,"skills/review/SKILL.md"),description:"Bot恢复技能"};let botId:string|undefined;
 const call=async(input:any)=>{const result=await r.page.evaluate(({work_ref,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref,input}),{work_ref:r.work,input});expect(result.status,JSON.stringify(result)).toBe("succeeded");return result.data;};
 try{
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({skills:[skill]}));await openCodex(r.page);const ordinary=r.page.getByRole("textbox",{name:"发送给 Agent",exact:true});await ordinary.fill("普通会话保持原稿");await remember(ordinary,"ordinaryPrompt");
  const bot=await call({method:"create",config:{name:"恢复测试助手",purpose:"保留固定角色，核对原状态。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"recovery-bot"});botId=bot.bot_ref.bot_id;
  const home=(await call({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"recovery-home"})).result;await call({method:"session_start",session_id:home.session_id,generation:home.generation,operation_key:"recovery-start"});
  await r.page.getByRole("button",{name:"Bots",exact:true}).click();const bots=r.page.getByRole("region",{name:"Bots",exact:true}),input=bots.getByRole("textbox",{name:"发送给助手",exact:true});await expect(bots.locator(".bot-connection-state")).toHaveText("已连接");await expect(input).toBeVisible();expect(await sameEditor(input,"ordinaryPrompt")).toBe(false);
  const original=Array.from({length:20},(_,i)=>"第"+(i+1)+"行原稿🌿").join("\n")+"\n$hetu";await input.fill(original);await expect(input).toHavePromptText(original);await selectPrompt(input,original.length);await r.page.getByRole("listbox",{name:"命令建议",exact:true}).getByRole("option").click();const text=await readPrompt(input),pill=input.locator("[data-agent-skill-token]");
  await pill.click();const selected=await range(input);expect(selected.type).toBe("node");await remember(input,"botPrompt");await input.evaluate(element=>{element.scrollTop=60;});const scrollTop=await input.evaluate(element=>element.scrollTop);expect(scrollTop).toBeGreaterThan(0);
  await bots.getByLabel("聊天操作",{exact:true}).click();await bots.getByRole("button",{name:"关闭外部工作面",exact:true}).click();await expect(bots).toHaveCount(0);await expect(ordinary).toHavePromptText("普通会话保持原稿");expect(await sameEditor(ordinary,"ordinaryPrompt")).toBe(true);expect(await r.page.evaluate(()=>(window as any).botPrompt.isDestroyed)).toBe(true);
  await r.page.getByRole("button",{name:"Bots",exact:true}).click();await expect(input).toHavePromptText(text);expect(await sameEditor(input,"botPrompt")).toBe(true);expect(await range(input)).toEqual(selected);expect(await input.evaluate(element=>element.scrollTop)).toBe(scrollTop);await expect(pill).toHaveAttribute("data-agent-skill-path",skill.path);
  await input.focus();await input.press(mod+"+z");await expect(input).toHavePromptText(original);await input.press(mod+"+Shift+z");await expect(input).toHavePromptText(text);
  const pane=bots.locator(".execution-pane").first();
  await expect(pane.getByRole("button",{name:"向右分屏",exact:true})).toBeEnabled();
  await pane.getByLabel("新建聊天",{exact:true}).click();
  await pane.getByRole("menuitem",{name:"新建 Codex 聊天",exact:true}).click();
  const chats=()=>call({method:"sessions",bot_id:botId});
  await expect.poll(async()=>(await chats()).total,{timeout:30000}).toBe(2);
  const side=(await chats()).sessions.find((row:any)=>!row.is_home);
  await expect(pane.locator(`.execution-tab[data-session-id="${side.session_id}"]`)).toHaveAttribute("data-active","true",{timeout:30000});
  await expect(input).toHavePromptText("");
  expect(await sameEditor(input,"botPrompt")).toBe(false);
  await input.fill("旁支独立输入");await bots.locator('.execution-tab[data-session-id="'+home.session_id+'"]').getByRole("tab").click();await expect(input).toHavePromptText(text);expect(await sameEditor(input,"botPrompt")).toBe(true);await expect(pill).toHaveAttribute("data-agent-skill-path",skill.path);
  const value=await call({method:"session_read",session_id:home.session_id,format:"conversation"});expect(value.gui_skill_refs).toEqual([{name:skill.name,path:skill.path}]);expect((await frames(r.modelWire)).filter(row=>row.method==="turn/start")).toHaveLength(0);await r.page.screenshot({path:info.outputPath("bot-restored-selection.png")});await writeFile(info.outputPath("result.json"),JSON.stringify({node_selection:selected,scroll_top:scrollTop,undo_redo:true,ordinary_and_side_isolated:true,exact_path:true,model_turns:0},null,2));
 }finally{if(botId){const sessions=await call({method:"sessions",bot_id:botId}).catch(()=>undefined);for(const row of sessions?.sessions??[]){const value=await call({method:"session_read",session_id:row.session_id});await call({method:"session_stop",session_id:row.session_id,generation:value.generation,operation_key:"cleanup-"+row.session_id}).catch(()=>{});}}await closeApplication(r.application);}
});
