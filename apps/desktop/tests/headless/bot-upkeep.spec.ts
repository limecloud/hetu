import {test,expect} from "@playwright/test";
import {writeFile} from "node:fs/promises";
import {connectSessionWorkspacePage,sessionWorkspaceHost} from "./session-workspace-host.ts";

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

 test("计划开关保存Core固定起点，两设置宿主共用内页；空聊天立即整理零模型",async({page},info)=>{
  const root=page.locator(".bot-settings-content"),toggle=root.getByRole("switch",{name:"记忆整理",exact:true});await expect(toggle).toHaveAttribute("aria-checked","false");
  const before=await host.botRequest({method:"get",bot_id:bot.bot_ref.bot_id});expect(before.data.bot.config.memory_upkeep).toBeUndefined();const wireBefore=await host.wire();
  await toggle.click();await expect(toggle).toHaveAttribute("aria-checked","true");
  const enabled=await host.botRequest({method:"get",bot_id:bot.bot_ref.bot_id});const since=enabled.data.bot.config.memory_upkeep.since_ms;expect(since).toBeGreaterThan(0);
  await root.locator('[data-bot-field="upkeep"]').click();const pane=page.getByRole("region",{name:"记忆整理",exact:true});await expect(pane).toContainText("没有新聊天时不运行");await expect(pane.getByRole("switch")).toHaveAttribute("aria-checked","true");
  const frequency=pane.getByRole("combobox",{name:"记忆整理频率",exact:true});await frequency.selectOption("week");await expect(frequency).toHaveValue("week");const weekly=await host.botRequest({method:"get",bot_id:bot.bot_ref.bot_id});expect(weekly.data.bot.config.memory_upkeep).toEqual({enabled:true,every:"week",since_ms:since});
  await pane.getByRole("button",{name:"立即整理",exact:true}).click();await expect(pane).toHaveAttribute("aria-busy","false");await expect(pane.getByRole("alert")).toHaveCount(0);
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
  const before=await request({method:"session_read",session_id:started.session_id,format:"conversation"});await request({method:"session_stop",session_id:started.session_id,generation:before.generation,operation_key:"source-stop"});await writeFile(host.folder+"/control.json",JSON.stringify({action:"idle"}));
  await root.locator('[data-bot-field="upkeep"]').click();const pane=page.getByRole("region",{name:"记忆整理",exact:true});await expect(pane.getByRole("button",{name:"立即整理",exact:true})).toBeEnabled();await pane.getByRole("button",{name:"立即整理",exact:true}).click();
  await expect.poll(async()=> (await host.wire()).filter(row=>row.method==="turn/start").length,{timeout:15000}).toBe(2);
  await writeFile(host.folder+"/control.json",JSON.stringify({action:"complete",answer_text:JSON.stringify({changes:[{path:"MEMORY.md",content:"- 喜欢简洁对白。\n"}]})}));
  await expect(pane.getByRole("button",{name:"查看变更",exact:true})).toBeVisible({timeout:20000});await expect(pane).toContainText("1 份文稿已更新");
  await pane.getByRole("button",{name:"查看变更",exact:true}).click();await expect(page.getByRole("tab",{name:"历史",exact:true})).toHaveAttribute("aria-selected","true");await expect(page.locator(".bot-memory-history")).toContainText("喜欢简洁对白");await page.locator(".bot-memory-history > li").first().getByRole("button",{name:"撤销",exact:true}).click();
  const memory=await request({method:"home_get",bot_id:bot.bot_ref.bot_id,path:"MEMORY.md"});expect(memory.content).toBe("");await page.getByRole("button",{name:"返回记忆整理",exact:true}).click();await expect(pane).toBeVisible();
  const after=await request({method:"session_read",session_id:started.session_id,format:"conversation"});expect(after.thread_id).toBe(before.thread_id);expect(after.draft).toBe(before.draft);expect(after.conversation.messages).toEqual(before.conversation.messages);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(2);
 });
});
