import {test,expect as assertion} from "@playwright/test";
import {writeFile} from "node:fs/promises";
import {connectSessionWorkspacePage,sessionWorkspaceHost} from "./session-workspace-host.ts";
import {botNotificationEnabled} from "../../src/shared/bot-notifications.ts";
const expect=assertion.configure({timeout:15000});

for(const surface of ["settings","inspector"] as const)test.describe(surface,()=>{
 let host:Awaited<ReturnType<typeof sessionWorkspaceHost>>,bot:any;
 test.beforeEach(async({page})=>{
  host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
  const created=await host.botRequest({method:"create",config:{name:"计划资料助手",purpose:"只整理已表达的偏好。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"upkeep-bot"});expect(created.status,created.error?.message).toBe("succeeded");bot=created.data;
  await connectSessionWorkspacePage(page,host,surface==="settings"?{view:"settings"}:{});
  if(surface==="settings"){await page.getByRole("tab",{name:"Bots",exact:true}).click();await page.locator(".bots-settings-row").filter({hasText:"计划资料助手"}).click();}
  else{await page.locator(".external-bot-row").click();await page.getByRole("button",{name:"Bot 设置",exact:true}).click();}
 });
 test.afterEach(async()=>{await host?.close();});

 test("Bot 通知类别与静音分别保存并从 Core 回读",async({page})=>{
  const group=page.getByRole("region",{name:"通知",exact:true});
  const mute=group.getByRole("switch",{name:"静音",exact:true});
  const complete=group.getByRole("switch",{name:"任务完成",exact:true});
  await expect(mute).toHaveAttribute("aria-checked","false");
  await expect(complete).toHaveAttribute("aria-checked","true");
  await complete.click();
  await expect(complete).toHaveAttribute("aria-checked","false");
  const configured=await host.botRequest({method:"get",bot_id:bot.bot_ref.bot_id});
  const prefs=configured.data.bot.config.notifications;
  expect(["complete","input","failed"].map(kind=>botNotificationEnabled(kind as "complete"|"input"|"failed",prefs))).toEqual([false,true,true]);
  await mute.click();
  await expect(mute).toHaveAttribute("aria-checked","true");
  const current=await host.botRequest({method:"get",bot_id:bot.bot_ref.bot_id});
  expect(current.status).toBe("succeeded");
  expect(current.data.bot.config.notifications).toEqual({
   muted:true,needs_permission:true,task_complete:false,could_not_finish:true,
  });
  expect((["complete","input","failed","bell"] as const).some(kind=>botNotificationEnabled(kind,current.data.bot.config.notifications))).toBe(false);
 });

 test("计划开关保存Core固定起点，两设置宿主共用内页；空聊天立即整理零模型",async({page},info)=>{
  test.setTimeout(60000);const root=page.locator(".bot-settings-content"),toggle=root.getByRole("switch",{name:"记忆整理",exact:true});await expect(toggle).toHaveAttribute("aria-checked","false");
  const before=await host.botRequest({method:"get",bot_id:bot.bot_ref.bot_id});expect(before.data.bot.config.memory_upkeep).toBeUndefined();const wireBefore=await host.wire();
  await toggle.click();await expect(toggle).toHaveAttribute("aria-checked","true");
  const enabled=await host.botRequest({method:"get",bot_id:bot.bot_ref.bot_id});const since=enabled.data.bot.config.memory_upkeep.since_ms;expect(since).toBeGreaterThan(0);
  await root.locator('[data-bot-field="upkeep"]').click();const pane=page.getByRole("region",{name:"记忆整理",exact:true});await expect(pane).toContainText("没有新聊天时不运行");await expect(pane.getByRole("switch")).toHaveAttribute("aria-checked","true");
  const frequency=pane.getByRole("combobox",{name:"记忆整理频率",exact:true});await frequency.selectOption("week");await expect(frequency).toHaveValue("week");await expect(pane).toHaveAttribute("aria-busy","false");const weekly=await host.botRequest({method:"get",bot_id:bot.bot_ref.bot_id});expect(weekly.data.bot.config.memory_upkeep).toEqual({enabled:true,every:"week",since_ms:since});
  const layout=await pane.evaluate(element=>{const row=element.querySelector(".bot-upkeep-frequency")!,copy=row.querySelector(".bot-upkeep-copy")!,control=row.querySelector("select")!,root=element.closest(".bot-settings-content")!;return {rootWidth:root.getBoundingClientRect().width,screenGap:getComputedStyle(element.parentElement!).rowGap,rowGap:getComputedStyle(row).columnGap,copy:copy.getBoundingClientRect().toJSON(),control:control.getBoundingClientRect().toJSON(),explanations:element.querySelectorAll(":scope > .bot-upkeep-note").length};});
  expect(layout.screenGap).toBe("18px");expect(layout.rowGap).toBe("16px");expect(layout.explanations).toBe(0);
  if(surface==="settings"){expect(layout.rootWidth).toBe(680);expect(layout.control.x-layout.copy.right).toBeGreaterThanOrEqual(15);}
  else{expect(layout.control.y-layout.copy.bottom).toBeGreaterThanOrEqual(7);expect(layout.control.width).toBe(256);}
  await pane.getByRole("button",{name:"立即整理",exact:true}).click();await expect(pane).toHaveAttribute("aria-busy","false",{timeout:15000});await expect(pane.getByRole("alert")).toHaveCount(0);
  const state=await page.evaluate(botId=>(window as any).hetuDesktop.settings("bots",{method:"memory_upkeep_read",bot_id:botId}),bot.bot_ref.bot_id);expect(state.active_run_id).toBeNull();expect(state.run).toBeNull();expect(state.checked_at_ms).toBeGreaterThan(0);const wireAfter=await host.wire();expect(wireAfter.filter(row=>row.method==="turn/start")).toHaveLength(wireBefore.filter(row=>row.method==="turn/start").length);
  for(const appearance of ["light","dark"]){await page.evaluate(appearance=>(window as any).sessionFixture.theme(appearance),appearance);await pane.screenshot({path:info.outputPath("memory-upkeep-"+surface+"-"+appearance+".png")});expect(await pane.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);}
  await pane.getByRole("switch").click();await expect(pane.getByRole("switch")).toHaveAttribute("aria-checked","false");await expect(frequency).toHaveCount(0);
  await root.getByRole("button",{name:"返回 Bot 设置",exact:true}).click();await expect(root.locator('[data-bot-field="upkeep"]')).toBeFocused();await expect(root.getByRole("switch",{name:"记忆整理",exact:true})).toHaveAttribute("aria-checked","false");
  expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(wireBefore.filter(row=>row.method==="turn/start").length);
 });

 test("真实运行经原资料事务保存，查看与撤销复用原历史，普通聊天和草稿保持",async({page})=>{
  test.setTimeout(90000);const root=page.locator(".bot-settings-content");
  const request=async(input:any)=>{const value=await host.botRequest(input);expect(value.status,value.error?.message).toBe("succeeded");return value.data;};
  await root.getByRole("switch",{name:"记忆整理",exact:true}).click();await expect(root.getByRole("switch",{name:"记忆整理",exact:true})).toHaveAttribute("aria-checked","true");
  const current=await request({method:"get",bot_id:bot.bot_ref.bot_id});
  const created=(await request({method:"session_create",expected_ref:current.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"source-create"})).result;
  const started=(await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"source-start"})).result;
  await request({method:"session_draft",session_id:started.session_id,generation:started.generation,data:"普通聊天的未发送草稿",operation_key:"source-draft"});
  await request({method:"session_send",session_id:started.session_id,generation:started.generation,data:"记住我喜欢简洁对白。",operation_key:"source-send"});
  await writeFile(host.folder+"/control.json",JSON.stringify({action:"complete",answer_text:"已核对原话。"}));await expect.poll(async()=> (await request({method:"session_read",session_id:started.session_id,format:"conversation"})).state).toBe("ready");
  await request({method:"session_draft",session_id:started.session_id,generation:started.generation,data:"普通聊天的未发送草稿",operation_key:"source-unsent-draft"});const before=await request({method:"session_read",session_id:started.session_id,format:"conversation"});expect(before.draft).toBe("普通聊天的未发送草稿");await request({method:"session_stop",session_id:started.session_id,generation:before.generation,operation_key:"source-stop"});await writeFile(host.folder+"/control.json",JSON.stringify({action:"idle"}));
  await root.locator('[data-bot-field="upkeep"]').click();const pane=page.getByRole("region",{name:"记忆整理",exact:true});await expect(pane.getByRole("button",{name:"立即整理",exact:true})).toBeEnabled();await pane.getByRole("button",{name:"立即整理",exact:true}).click();
  await expect.poll(async()=> (await host.wire()).filter(row=>row.method==="turn/start").length,{timeout:30000}).toBe(2);
  // 原生夹具在turn/start立即报告willRetry；核对该状态仍运行后才允许完成回复。
  let retrying:any;await expect.poll(async()=>{retrying=await page.evaluate(botId=>(window as any).hetuDesktop.settings("bots",{method:"memory_upkeep_read",bot_id:botId}),bot.bot_ref.bot_id);return retrying.run.phase;}).toBe("running");expect(retrying.run.failure).toBeNull();
  await writeFile(host.folder+"/control.json",JSON.stringify({action:"complete",answer_text:JSON.stringify({changes:[{path:"MEMORY.md",content:"- 喜欢简洁对白。\n"}]})}));
  await expect(pane.getByRole("button",{name:"查看变更",exact:true})).toBeVisible({timeout:30000});await expect(pane).toContainText("1 份文稿已更新");
  await pane.getByRole("button",{name:"查看变更",exact:true}).click();await expect(page.getByRole("tab",{name:"历史",exact:true})).toHaveAttribute("aria-selected","true");await expect(page.locator(".bot-memory-history")).toContainText("喜欢简洁对白");await page.locator(".bot-memory-history > li").first().getByRole("button",{name:"撤销",exact:true}).click();await expect(page.locator(".bot-memory-settings")).toHaveAttribute("aria-busy","false");
  const memory=await request({method:"home_get",bot_id:bot.bot_ref.bot_id,path:"MEMORY.md"});expect(memory.content).toBe("");await page.getByRole("button",{name:"返回记忆整理",exact:true}).click();await expect(pane).toBeVisible();
  const after=await request({method:"session_read",session_id:started.session_id,format:"conversation"});expect(after.thread_id).toBe(before.thread_id);expect(after.draft).toBe(before.draft);expect(after.conversation.messages).toEqual(before.conversation.messages);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(2);
 });
});

test("记忆整理失败提醒只投递一次并打开先前的原运行",async({page})=>{
  test.setTimeout(150000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
  try{
    const request=async(input:any)=>{const result=await host.botRequest(input);expect(result.status,result.error?.message).toBe("succeeded");return result.data;};
    const bot=await request({method:"create",config:{name:"后台资料助手",purpose:"整理已表达的偏好。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"notice-bot"});
    const bot_id=bot.bot_ref.bot_id;
    const created=(await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"notice-home"})).result;
    const home=(await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"notice-home-start"})).result;
    const control=host.folder+"/control.json";
    const wireTurns=async()=>(await host.wire()).filter(row=>row.method==="turn/start").length;
    await request({method:"session_send",session_id:home.session_id,generation:home.generation,data:"记住我偏好简洁对白。",operation_key:"notice-source"});
    await writeFile(control,JSON.stringify({action:"complete",answer_text:"原话已核对。"}));
    const readHome=()=>request({method:"session_read",session_id:home.session_id,format:"conversation"});
    await expect.poll(async()=>(await readHome()).state).toBe("ready");
    await request({method:"session_draft",session_id:home.session_id,generation:home.generation,data:"作者的原草稿",operation_key:"notice-draft"});
    await request({method:"session_stop",session_id:home.session_id,generation:home.generation,operation_key:"notice-home-stop"});
    await connectSessionWorkspacePage(page,host);
    await page.locator(".external-bot-row").click();
    const settings=(input:Record<string,unknown>)=>page.evaluate(input=>(window as any).hetuDesktop.settings("bots",input),{...input,bot_id});
    const runState=()=>settings({method:"memory_upkeep_read"});
    for(const [index,action] of ["fail","interrupt-complete"].entries()){
      await writeFile(control,JSON.stringify({action:"idle",skip_initial_retry:true}));
      await settings({method:"memory_upkeep_now",operation_key:"notice-run-"+index});
      await expect.poll(wireTurns,{timeout:30000}).toBe(index+2);
      await writeFile(control,JSON.stringify({action,omit_terminal_error:true}));
      await expect.poll(async()=>(await runState()).active_run_id,{timeout:30000}).toBeNull();
      expect((await runState()).run.phase).toBe(index===0?"failed":"stopped");
    }
    await expect.poll(()=>host.botRunNotices.length).toBe(1);
    const original=host.botRunNotices[0];
    expect(original.notice).toBe("first_failure");
    expect((await runState()).last_run_id).not.toBe(original.run_id);
    await host.openBotRunNotification(original);
    const details=page.getByRole("region",{name:"后台运行"});
    await expect(details).toHaveAttribute("data-run-id",original.run_id);
    await expect(details.getByRole("heading",{name:"记忆整理未能完成"})).toBeFocused();
    await details.getByRole("heading").press("Escape");
    await expect(details).toBeHidden();
    expect((await readHome()).draft).toBe("作者的原草稿");
    expect(await wireTurns()).toBe(3);
    expect(host.botRunNotices).toHaveLength(1);
  }finally{await page.close();await host.close();}
});
