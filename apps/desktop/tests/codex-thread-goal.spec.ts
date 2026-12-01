import {test} from "@playwright/test";
import {expect,selectPrompt} from "./fixtures/prompt.ts";
import {writeFile} from "node:fs/promises";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {machineBinary} from "./acceptance-paths.ts";
import {openCodexConversation} from "./fixtures/codex-conversation.ts";
import {closeApplication} from "./navigation.ts";

test("Codex原生目标沿原线程设置，不作为普通模型文字投递",async({},info)=>{
 test.setTimeout(180000);const r=await openCodexConversation(info.outputDir);
 try{
  const before=await r.get();await r.input.fill("/goal 核对原目标与暂停控制");await r.input.press("Enter");
  await expect.poll(async()=>(await r.wire()).filter(row=>["thread/goal/set","turn/start"].includes(row.method)).length).toBeGreaterThan(0);
  const wire=await r.wire(),current=await r.get(),textTurns=wire.filter(row=>row.method==="turn/start"),goals=wire.filter(row=>row.method==="thread/goal/set");
  await writeFile(info.outputPath("observed-goal.json"),JSON.stringify({ordinary_text_turns:textTurns.length,native_goal_requests:goals.length,same_session:current.session_id===before.session_id,same_thread:current.thread_id===before.thread_id,model:current.model,effort:current.reasoning_effort,real_model_turns:0},null,2));
  await r.page.screenshot({path:info.outputPath("goal.png")});
  expect(textTurns).toHaveLength(0);expect(goals).toHaveLength(1);
  expect(current.session_id).toBe(before.session_id);expect(current.thread_id).toBe(before.thread_id);
  await expect(r.page.getByRole("region",{name:"会话目标",exact:true})).toContainText("核对原目标与暂停控制");
 }finally{await closeApplication(r.application);}
});

test("输入文档先于候选渲染时，Enter仍执行当前命令并且不打开旧模型动作",async({},info)=>{
 test.setTimeout(180000);const r=await openCodexConversation(info.outputDir);
 try{
  await r.input.fill("/");await expect(r.page.getByRole("listbox",{name:"命令建议",exact:true}).getByRole("option")).toHaveCount(8);
  await r.input.evaluate(element=>{const editor=(element as any).editor;editor.commands.selectAll();editor.commands.insertContent("/compact");element.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",code:"Enter",bubbles:true,cancelable:true}));});
  await expect.poll(async()=>(await r.wire()).filter(row=>row.method==="thread/compact/start").length).toBe(1);await expect(r.page.getByRole("dialog",{name:"选择引擎与模型",exact:true})).toHaveCount(0);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{await closeApplication(r.application);}
});

test("原生目标在GUI到TUI交接期间启动轮次，界面保留真实运行状态和原线程",async({},info)=>{
 test.setTimeout(180000);const r=await openCodexConversation(info.outputDir);
 try{
  const before=await r.get();await r.page.evaluate(({work,current})=>window.hetuDesktop.agentSession("command",{work_ref:work,session_id:current.session_id,generation:current.generation,command_name:"goal",command_arguments:"切换期间保持原目标",command_revision:3,attempt_id:"goal-surface-original"}),{work:r.work,current:before});await expect.poll(async()=>(await r.get()).thread_goal?.status).toBe("active");const original=await r.get();
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({goal_turn_on_resume:true,goal_interrupt_complete:true}));
  await r.page.evaluate(({work,current})=>window.hetuDesktop.agentSession("surface",{work_ref:work,session_id:current.session_id,generation:current.generation,surface:"tui"}),{work:r.work,current:original});await expect.poll(async()=>{const value=await r.get();return value.surface==="tui"&&value.terminal_connected&&value.state!=="switching";}).toBe(true);
  const observed=await r.get();await writeFile(info.outputPath("goal-surface-observed.json"),JSON.stringify({state:observed.state,turn_id:observed.turn_id,surface:observed.surface,thread_preserved:observed.thread_id===original.thread_id,goal_status:observed.thread_goal?.status},null,2));
  expect(observed.state).toBe("running");expect(observed.turn_id).toBe("goal-turn-resume");expect(observed.thread_id).toBe(original.thread_id);expect(observed.thread_goal?.objective).toBe("切换期间保持原目标");
 }finally{await closeApplication(r.application);}
});

test("目标模式复用输入并保留原稿，普通问候零目标，目标条在浅暗窄窗可操作",async({},info)=>{
 test.setTimeout(180000);const r=await openCodexConversation(info.outputDir);
 try{
  await r.input.fill("/goal 已有目标草稿");await selectPrompt(r.input,5,5);await r.page.getByRole("listbox",{name:"命令建议",exact:true}).getByRole("option").filter({hasText:"/goal"}).click();
  await expect(r.input).toHavePromptText("已有目标草稿");await expect(r.page.getByRole("button",{name:"退出目标模式",exact:true})).toBeVisible();await expect(r.page.getByRole("button",{name:"设置目标",exact:true})).toBeEnabled();expect((await r.wire()).filter(row=>row.method==="thread/goal/set")).toHaveLength(0);
  await r.input.press("Escape");await expect(r.page.getByRole("button",{name:"退出目标模式",exact:true})).toHaveCount(0);await expect(r.input).toHavePromptText("已有目标草稿");
  await r.input.fill("你好");await r.input.press("Enter");await expect.poll(async()=>(await r.wire()).filter(row=>row.method==="turn/start").length).toBe(1);expect((await r.wire()).filter(row=>row.method==="thread/goal/set")).toHaveLength(0);
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({action:"complete"}));await expect.poll(async()=>(await r.get()).state).toBe("ready");
  await r.input.fill("/goal");await r.input.press("Enter");await expect(r.input).toHavePromptText("");await expect(r.page.getByRole("button",{name:"退出目标模式",exact:true})).toBeVisible();
  const objective="沿同一线程核对作者的目标、原始来源和可继续成果，保留这个较长的目标以检查展开、收起以及窄窗口的控制按钮。";
  await r.input.fill(objective);await r.page.getByRole("button",{name:"设置目标",exact:true}).click();const banner=r.page.getByRole("region",{name:"会话目标",exact:true});await expect(banner).toContainText(objective);await expect(r.input).toHavePromptText("");await expect(r.page.getByRole("button",{name:"退出目标模式",exact:true})).toHaveCount(0);
  await banner.getByRole("button",{name:"展开完整目标",exact:true}).click();await expect(banner.getByRole("button",{name:"收起完整目标",exact:true})).toHaveAttribute("aria-expanded","true");
  for(const [colorScheme,width] of [["light",480],["dark",520],["light",1200]] as const){await r.page.emulateMedia({colorScheme});await r.page.setViewportSize({width,height:850});await expect(banner.getByRole("button",{name:"暂停目标",exact:true})).toBeVisible();expect(await r.page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);const bounds=await banner.boundingBox();expect(bounds!.x).toBeGreaterThanOrEqual(0);expect(bounds!.x+bounds!.width).toBeLessThanOrEqual(width);await r.page.screenshot({path:info.outputPath(`goal-${colorScheme}-${width}.png`)});}
  await r.input.fill("目标操作期间的新草稿");await banner.getByRole("button",{name:"暂停目标",exact:true}).click();await expect(banner).toContainText("目标已暂停");await expect(r.input).toHavePromptText("目标操作期间的新草稿");
  const settingsWrites=(await r.wire()).filter(row=>row.method==="thread/settings/update").length;await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({settings_silent:true}));
  await banner.getByRole("button",{name:"恢复目标",exact:true}).click();await expect(banner).toContainText("已设置目标");expect((await r.wire()).filter(row=>row.method==="thread/settings/update")).toHaveLength(settingsWrites);
  await banner.getByRole("button",{name:"清除目标",exact:true}).click();await expect(banner).toHaveCount(0);await expect(r.input).toHavePromptText("目标操作期间的新草稿");
  expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(1);expect((await r.wire()).filter(row=>row.method==="thread/goal/set")).toHaveLength(3);
 }finally{await closeApplication(r.application);}
});

test("目标GUI回执丢失后查询原键，原目标和新草稿保持且不再次激活",async({},info)=>{
 test.setTimeout(180000);const r=await openCodexConversation(info.outputDir);
 try{
  await r.application.evaluate(({ipcMain})=>{const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:agent-session");let lost=false;handlers.set("desktop:agent-session",async(event,method,input)=>{const result=await original(event,method,input);if(!lost&&method==="command"&&input.command_name==="goal"){lost=true;throw Error("Isolated goal response lost after acceptance");}return result;});});
  const original=await r.get();await r.input.fill("/goal 回执未知的原目标");await r.input.press("Enter");const recover=r.page.getByRole("button",{name:"查询原命令",exact:true});await expect(recover).toBeVisible();await r.input.fill("回执未知期间的新稿");await recover.click();await expect(recover).toHaveCount(0);await expect(r.input).toHavePromptText("回执未知期间的新稿");expect((await r.get()).thread_goal?.objective).toBe("回执未知的原目标");expect((await r.get()).thread_id).toBe(original.thread_id);
  expect((await r.wire()).filter(row=>row.method==="thread/goal/set")).toHaveLength(1);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{await closeApplication(r.application);}
});

test("Bot原生目标与CLI共用固定会话和可执行目录，暂停运行保留角色与原草稿",async({},info)=>{
 test.setTimeout(180000);const r=await openCodexConversation(info.outputDir);let botId:string|undefined;
 const call=async(input:any)=>{const value=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(value.status,JSON.stringify(value)).toBe("succeeded");return value.data;};
 try{
  const bot=await call({method:"create",config:{name:"原目标助手",purpose:"保留作者目标与固定配置，不创建另一套推理循环。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"goal-bot"});botId=bot.bot_ref.bot_id;
  const home=(await call({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"goal-home"})).result;await call({method:"session_start",session_id:home.session_id,generation:home.generation,operation_key:"goal-start"});
  await r.page.getByRole("button",{name:"Bots",exact:true}).click();const bots=r.page.getByRole("region",{name:"Bots",exact:true}),input=bots.getByRole("textbox",{name:"发送给助手",exact:true});await expect(bots.locator(".bot-connection-state")).toHaveText("已连接");
  const original=await call({method:"session_read",session_id:home.session_id,format:"conversation"});expect(original.command_catalog.commands.map(row=>row.name)).toEqual(["clear","compact","goal"]);
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({goal_auto_turn:true,goal_interrupt_complete:true}));await input.fill("/goal 核对Bot固定目标");await input.press("Enter");const banner=bots.getByRole("region",{name:"会话目标",exact:true});await expect(banner).toContainText("核对Bot固定目标");await expect(banner.getByRole("button",{name:"暂停目标",exact:true})).toBeEnabled();
  await input.fill("Bot运行中的新草稿");await input.press("Tab");await expect.poll(async()=>(await call({method:"session_read",session_id:home.session_id,format:"conversation"})).draft).toBe("Bot运行中的新草稿");await banner.getByRole("button",{name:"暂停目标",exact:true}).click();await expect(banner).toContainText("目标已暂停");await expect(input).toHavePromptText("Bot运行中的新草稿");
  const cli=spawnSync(machineBinary("hetu"),["--client","generic","--collaboration-dir",r.collaboration,"call","hetu.bots.request","--input","-"],{input:JSON.stringify({work_ref:r.work,method:"session_read",session_id:home.session_id,format:"conversation"}),encoding:"utf8",env:{...process.env,HETU_LOCAL_SETTINGS_DIR:path.join(r.profile,"local-settings")},timeout:30000});expect(cli.status,cli.stderr).toBe(0);const back=JSON.parse(cli.stdout).data;expect(back.thread_goal.status).toBe("paused");expect(back.thread_goal.objective).toBe("核对Bot固定目标");expect(back.command_catalog.commands.map(row=>row.name)).toEqual(["clear","compact","goal"]);expect(back.bot_ref).toEqual(bot.bot_ref);expect(back.thread_id).toBe(original.thread_id);expect(back.reasoning_effort).toBe("xhigh");
  await bots.getByRole("button",{name:"停止",exact:true}).click();await expect.poll(async()=>(await call({method:"session_read",session_id:home.session_id,format:"conversation"})).state).toBe("ready");expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await writeFile(info.outputPath("result.json"),JSON.stringify({bot_role_and_thread_preserved:true,executable_cli_catalog:true,pause_while_running:true,draft_preserved:true,real_model_turns:0},null,2));
 }finally{await writeFile(path.join(r.modelFolder,"control.json"),"{}\n");if(botId){const rows=await call({method:"sessions",bot_id:botId}).catch(()=>undefined);for(const row of rows?.sessions??[]){const value=await call({method:"session_read",session_id:row.session_id});await call({method:"session_stop",session_id:row.session_id,generation:value.generation,operation_key:"cleanup-"+row.session_id}).catch(()=>{});}}await closeApplication(r.application);}
});
