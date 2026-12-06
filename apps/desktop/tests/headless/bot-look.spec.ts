import {test,expect as assertion,type Page} from "@playwright/test";
import {writeFile} from "node:fs/promises";
import {connectSessionWorkspacePage,sessionWorkspaceHost} from "./session-workspace-host.ts";
const expect=assertion.configure({timeout:15000});
test.use({actionTimeout:15000});
type Host=Awaited<ReturnType<typeof sessionWorkspaceHost>>;
async function request(host:Host,input:any){const value=await host.botRequest(input);expect(value.status,value.error?.message).toBe("succeeded");return value.data;}
const look=(page:Page,botId:string)=>page.evaluate(botId=>(window as any).hetuDesktop.settings("bots",{method:"look_read",bot_id:botId}),botId);

for(const location of ["settings","inspector"] as const)test(location+" 巡视内页保存四档频率、重点与工作日，浅暗和返回焦点保持零模型",async({page},info)=>{
 test.setTimeout(120000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const bot=await request(host,{method:"create",config:{name:"巡视设置助手",purpose:"读取资料，提出建议。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"look-settings"});
  await connectSessionWorkspacePage(page,host,location==="settings"?{view:"settings"}:{});
  if(location==="settings"){await page.getByRole("tab",{name:"Bots",exact:true}).click();await page.locator(".bots-settings-row").filter({hasText:"巡视设置助手"}).click();}
  else{await page.locator(".external-bot-row").click();await page.getByRole("button",{name:"Bot 设置",exact:true}).click();}
  const root=page.locator(".bot-settings-content");await expect(root.getByRole("switch",{name:"巡视",exact:true})).toHaveAttribute("aria-checked","true");
  await root.locator('[data-bot-field="look"]').click();const pane=page.getByRole("region",{name:"巡视",exact:true});await expect(pane.getByRole("combobox",{name:"巡视频率",exact:true})).toHaveValue("every-4h");
  for(const every of ["every-2h","twice-daily","mornings","every-4h"]){await pane.getByRole("combobox").selectOption(every);await expect(pane).toHaveAttribute("aria-busy","false");expect((await request(host,{method:"get",bot_id:bot.bot_ref.bot_id})).bot.config.look_around.every).toBe(every);}
  await pane.getByRole("switch",{name:"仅限工作日",exact:true}).click();await expect(pane).toHaveAttribute("aria-busy","false");
  const focus=pane.getByRole("textbox",{name:"巡视重点",exact:true});await focus.fill("  核对我尚未处理的审阅意见🌿  ");await focus.press("Enter");await expect(pane).toHaveAttribute("aria-busy","false");await expect(focus).toHaveValue("核对我尚未处理的审阅意见🌿");
  expect(await focus.evaluate(element=>element.getBoundingClientRect().height)).toBe(36);
  const saved=await request(host,{method:"get",bot_id:bot.bot_ref.bot_id});expect(saved.bot.config.look_around.focus).toBe("核对我尚未处理的审阅意见🌿");expect(saved.bot.config.look_around.weekdays_only).toBe(false);
  for(const theme of ["light","dark"]){await page.evaluate(theme=>(window as any).sessionFixture.theme(theme),theme);expect(await pane.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);await pane.screenshot({path:info.outputPath("look-"+location+"-"+theme+".png")});}
  const geometry=await pane.evaluate(element=>({width:element.closest(".bot-settings-content")!.getBoundingClientRect().width,gap:getComputedStyle(element.parentElement!).rowGap}));expect(geometry.gap).toBe("18px");if(location==="settings")expect(geometry.width).toBe(680);
  await pane.getByRole("switch",{name:"巡视",exact:true}).click();await expect(pane.getByRole("switch",{name:"巡视",exact:true})).toHaveAttribute("aria-checked","false");await pane.getByRole("switch",{name:"巡视",exact:true}).click();await expect(pane.getByRole("switch",{name:"巡视",exact:true})).toHaveAttribute("aria-checked","true");
  expect((await request(host,{method:"get",bot_id:bot.bot_ref.bot_id})).bot.config.look_around.since_ms).toBeGreaterThan(0);
  await page.setViewportSize({width:720,height:760});
  if(location==="inspector"){await expect(pane).toHaveCount(0);await page.getByRole("button",{name:"关闭会话导航",exact:true}).click();await page.getByRole("button",{name:"切换 Bot 详情",exact:true}).click();await root.locator('[data-bot-field="look"]').click();}
  await expect(pane).toBeVisible();expect(await pane.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);
  await pane.screenshot({path:info.outputPath("look-"+location+"-narrow.png")});
  await root.getByRole("button",{name:"返回 Bot 设置",exact:true}).click();await expect(root.locator('[data-bot-field="look"]')).toBeFocused();
  expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{await page.close();await host.close();}
});

test("建议草稿冲突及丢回执后重开，保留作者新稿且沿原决定恢复一次",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const bot=await request(host,{method:"create",config:{name:"建议恢复助手",purpose:"只读取当前作品，保留原稿。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"look-recovery"});
  const home=(await request(host,{method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"home"})).result;
  await request(host,{method:"session_draft",session_id:home.session_id,generation:home.generation,data:"原草稿",operation_key:"draft"});
  await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();await expect(page.locator(".bot-profile h3")).toHaveText("建议恢复助手");
  await page.evaluate(botId=>(window as any).hetuDesktop.settings("bots",{method:"look_now",bot_id:botId,operation_key:"recovery-look"}),bot.bot_ref.bot_id);
  await expect.poll(async()=>(await host.wire()).filter(row=>row.method==="turn/start").length,{timeout:30000}).toBe(1);
  await writeFile(host.folder+"/control.json",JSON.stringify({action:"look-read"}));await expect.poll(async()=>(await look(page,bot.bot_ref.bot_id)).run?.phase).toBe("running");
  await writeFile(host.folder+"/control.json",JSON.stringify({action:"complete",answer_text:JSON.stringify({suggestions:[{title:"核对原稿",why:"保留作者尚未发送的内容。",ask:"请核对这一条原建议🌿"}]})}));
  await expect.poll(async()=>(await look(page,bot.bot_ref.bot_id)).active_run_id,{timeout:30000}).toBeNull();
  const pane=page.getByRole("region",{name:"建议",exact:true});await expect(pane.locator(".bot-suggestion")).toHaveCount(1);
  let fault:"conflict"|"lost"|undefined="conflict";
  await page.route("**/rpc",async route=>{
   const body=route.request().postDataJSON(),input=body.method==="agentSession"&&body.args[0]==="runtime"?body.args[1]?.input:undefined;
   if(input?.method!=="session_draft"||!input.operation_key?.startsWith("look-decision-")||!fault){await route.continue();return;}
   const current=fault;fault=undefined;
   if(current==="conflict"){
    const value=await request(host,{method:"session_read",session_id:home.session_id,format:"conversation"});
    await request(host,{method:"session_draft",session_id:home.session_id,generation:value.generation,data:"作者刚补充的新草稿🌱",operation_key:"concurrent-author"});await route.continue();
   }else{const response=await route.fetch();expect(response.ok()).toBe(true);await route.fulfill({json:{error:"建议草稿回执暂未送达"}});}
  });
  await expect(pane.getByRole("button",{name:"开始",exact:true})).toBeEnabled();await pane.locator(".bot-suggestion").hover();await expect(pane.locator(".bot-suggestion-actions")).toHaveCSS("pointer-events","auto");await pane.getByRole("button",{name:"开始",exact:true}).click();
  await expect(pane.getByRole("alert")).toContainText("草稿已变化");
  const conflicted=await request(host,{method:"session_read",session_id:home.session_id,format:"conversation"});expect(conflicted.draft).toBe("作者刚补充的新草稿🌱");
  const pending=await look(page,bot.bot_ref.bot_id);expect(pending.pending_starts).toHaveLength(1);const originalKey=pending.pending_starts[0].start_request.operation_key;
  fault="lost";await pane.getByRole("button",{name:"继续放入草稿",exact:true}).click();await expect(pane.getByRole("alert")).toContainText("建议草稿回执暂未送达");
  const placed=await request(host,{method:"session_read",session_id:home.session_id,format:"conversation"});expect(placed.draft).toBe("作者刚补充的新草稿🌱\n\n请核对这一条原建议🌿");
  await page.reload();await page.locator(".external-bot-row").click();await expect(pane.getByRole("button",{name:"继续放入草稿",exact:true})).toBeVisible();
  expect((await look(page,bot.bot_ref.bot_id)).pending_starts[0].start_request.operation_key).toBe(originalKey);
  await pane.getByRole("button",{name:"继续放入草稿",exact:true}).click();await expect(pane).toHaveCount(0);
  const recovered=await request(host,{method:"session_read",session_id:home.session_id,format:"conversation"});expect(recovered.draft).toBe(placed.draft);expect(recovered.conversation.messages).toEqual([]);
  expect((await look(page,bot.bot_ref.bot_id)).pending_starts).toEqual([]);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(1);
 }finally{await page.close();await host.close();}
});

for(const surface of ["gui","tui"] as const)test(surface+" 巡视协议运行经Core保存建议，开始仅追加原主聊天草稿，忽略持久且不发送",async({page},info)=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const bot=await request(host,{method:"create",config:{name:"巡视流程助手",purpose:"只读取当前作品，提出可继续的建议。",execution:{provider_id:"codex",surface,model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"look-flow"});
  const created=(await request(host,{method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"home"})).result;
  const started=(await request(host,{method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"start"})).result;
  await request(host,{method:"session_draft",session_id:started.session_id,generation:started.generation,data:"原来尚未发送的草稿🌿",operation_key:"draft"});
  const before=await request(host,{method:"session_read",session_id:started.session_id,format:"conversation"});
  await request(host,{method:"session_stop",session_id:started.session_id,generation:before.generation,operation_key:"stop"});
  await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();await expect(page.locator(".bot-profile h3")).toHaveText("巡视流程助手");
  const catalogReads=()=>host.calls.filter(row=>row.method==="agentSession"&&row.args[0]==="runtime"&&row.args[1]?.domain==="bots"&&row.args[1]?.input?.method==="list").length,beforeLookCatalog=catalogReads();
  await page.evaluate(botId=>(window as any).hetuDesktop.settings("bots",{method:"look_now",bot_id:botId,operation_key:"manual-look"}),bot.bot_ref.bot_id);
  await expect.poll(async()=>(await host.wire()).filter(row=>row.method==="turn/start").length,{timeout:30000}).toBe(1);
  await writeFile(host.folder+"/control.json",JSON.stringify({action:"look-read"}));await expect.poll(async()=>(await look(page,bot.bot_ref.bot_id)).run?.phase).toBe("running");
  if(surface==="gui"){
   await page.clock.install();await page.evaluate(()=>(window as any).sessionFixture.visible(false));await expect(page.locator("main")).toHaveAttribute("hidden","");await expect(page.locator(".bot-suggestions")).toBeHidden();
   const reads=()=>host.calls.filter(row=>row.method==="settings"&&row.args[0]==="bots"&&row.args[1]?.method==="look_read").length;
   const beforeHidden=reads();await page.clock.runFor(5000);expect(reads()).toBe(beforeHidden);
   await page.evaluate(()=>(window as any).sessionFixture.visible(true));await expect(page.locator("main")).toBeVisible();
  }
  const suggestions=Array.from({length:5},(_,i)=>({title:"核对资料 "+(i+1),why:"当前原资料需要核对。",ask:"请核对原资料 "+(i+1)}));
  await writeFile(host.folder+"/control.json",JSON.stringify({action:"complete",answer_text:JSON.stringify({suggestions})}));
  await expect.poll(async()=>(await look(page,bot.bot_ref.bot_id)).active_run_id,{timeout:30000}).toBeNull();const state=await look(page,bot.bot_ref.bot_id);expect(state.run.phase).toBe("succeeded");expect(state.items).toHaveLength(5);expect(state.run.deadline_ms-state.run.started_ms).toBe(600000);
  const pane=page.getByRole("region",{name:"建议",exact:true});await expect(pane.locator(".bot-suggestion")).toHaveCount(5);
  const firstTitle=pane.getByRole("button",{name:"核对资料 1",exact:true});await page.keyboard.press("Tab");await firstTitle.focus();await expect(page.getByRole("tooltip")).toContainText("当前原资料需要核对。");
  await page.evaluate(()=>(window as any).sessionFixture.visible(false));await expect(page.getByRole("tooltip")).toHaveCount(0);
  await page.evaluate(()=>(window as any).sessionFixture.visible(true));await firstTitle.blur();await page.keyboard.press("Tab");await firstTitle.focus();await expect(page.getByRole("tooltip")).toContainText("当前原资料需要核对。");await firstTitle.press("Escape");await expect(page.getByRole("tooltip")).toHaveCount(0);
  expect(await pane.locator(".bot-suggestion").first().evaluate(element=>element.getBoundingClientRect().height)).toBe(28);
  let releaseOldRead:(()=>void)|undefined;
  if(surface==="gui"){
   let hold=true;
   await page.route("**/rpc",async route=>{const body=route.request().postDataJSON();if(hold&&body.method==="settings"&&body.args[0]==="bots"&&body.args[1]?.method==="look_read"){hold=false;const response=await route.fetch();await new Promise<void>(resolve=>{releaseOldRead=resolve;});await route.fulfill({response});}else await route.continue();});
   await page.evaluate(()=>window.dispatchEvent(new Event("focus")));await expect.poll(()=>!!releaseOldRead).toBe(true);
  }
  const first=pane.locator(".bot-suggestion").filter({hasText:"核对资料 1"});await first.hover();await first.getByRole("button",{name:"开始",exact:true}).click();
  if(releaseOldRead){await expect.poll(async()=>(await look(page,bot.bot_ref.bot_id)).pending_starts.length).toBe(1);releaseOldRead();}
  await expect(first).toHaveCount(0);
  const after=await request(host,{method:"session_read",session_id:started.session_id,format:"conversation"});expect(after.thread_id).toBe(before.thread_id);expect(after.draft).toBe("原来尚未发送的草稿🌿\n\n请核对原资料 1");expect(after.conversation.messages).toEqual(before.conversation.messages);expect((await look(page,bot.bot_ref.bot_id)).pending_starts).toEqual([]);
  const second=pane.locator(".bot-suggestion").filter({hasText:"核对资料 2"});await second.hover();await second.getByRole("button",{name:"忽略",exact:true}).click();await expect(second).toHaveCount(0);
  const persisted=await look(page,bot.bot_ref.bot_id);expect(persisted.items.map((row:any)=>row.title)).toEqual(["核对资料 3","核对资料 4","核对资料 5"]);
  expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(1);expect(catalogReads()).toBe(beforeLookCatalog);
  for(const theme of ["light","dark"]){await page.evaluate(theme=>(window as any).sessionFixture.theme(theme),theme);await pane.screenshot({path:info.outputPath("suggestions-"+surface+"-"+theme+".png")});}
 }finally{await page.close();await host.close();}
});
