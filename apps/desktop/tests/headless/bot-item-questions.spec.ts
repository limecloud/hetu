import {test,expect as assertion,type Page} from "@playwright/test";
import {sessionWorkspaceHost,connectSessionWorkspacePage} from "./session-workspace-host.ts";
const expect=assertion.configure({timeout:15000});test.use({actionTimeout:15000});
type Host=Awaited<ReturnType<typeof sessionWorkspaceHost>>;
const ask={context:"两项决定一起交给助手。",questions:[{prompt:"采用哪份依据？",options:[{label:"新资料",detail:"补充新的线索"},{label:"原稿",detail:"保留原来源"}],recommended:1},{prompt:"保留哪些内容？",options:[{label:"人物, 场景"},{label:"对白"}],multi:true}]};
const author=(page:Page,input:any)=>page.evaluate(input=>(window as any).hetuDesktop.settings("bot_items",input),input);
async function request(host:Host,input:any){const value=await host.botRequest(input);expect(value.status,value.error?.message).toBe("succeeded");return value.data;}
async function seed(host:Host,surface:"gui"|"tui",shape:any=ask){
 const bot=await request(host,{method:"create",config:{name:"问题对齐助手",purpose:"只接续作者本次固定问题，保留原稿。",execution:{provider_id:"codex",surface,model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"questions-bot"});
 const created=(await request(host,{method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"questions-home"})).result,session=(await request(host,{method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"questions-start"})).result;
 await request(host,{method:"session_draft",session_id:session.session_id,generation:session.generation,data:"原聊天尚未发送的稿🌿",operation_key:"questions-chat-draft"});
 const made=await request(host,{method:"items_add",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,title:"核对结构化问题",status:"needs_you",ask:shape,operation_key:"questions-item"});return {bot,session,ref:made.result.item_ref};
}
async function open(page:Page,host:Host,session:any,initial=true){if(initial)await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();const chat=page.locator('.bot-main[data-pane-active="true"]');await expect(chat).toHaveAttribute("data-session-id",session.session_id);await expect(chat.getByRole("button",{name:"向右分屏",exact:true})).toBeEnabled();const pane=page.getByRole("region",{name:"Bot 事项",exact:true});await pane.getByRole("button",{name:"核对结构化问题",exact:true}).click();await expect(pane.getByRole("textbox",{name:"事项评论",exact:true})).toBeVisible();return pane;}
async function item(page:Page,bot:any,ref:any){return author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:ref.item_id});}

for(const surface of ["gui","tui"] as const)test(surface+" 推荐与数字键、多选和其他答案重开保持，最后一题仅投递原线程一次",async({page},info)=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,ref}=await seed(host,surface),before=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"}),pane=await open(page,host,session),questions=pane.getByLabel("事项问题",{exact:true});
  const first=questions.getByRole("group",{name:"采用哪份依据？选项",exact:true});await expect(first.getByRole("button").first()).toContainText("原稿");await pane.focus();await page.keyboard.press("1");await expect(questions.getByRole("group",{name:"保留哪些内容？选项",exact:true})).toBeVisible();expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await expect(questions.getByRole("button",{name:/人物, 场景/})).toBeEnabled();await pane.focus();await page.keyboard.press("1");await expect(questions.getByRole("button",{name:/人物, 场景/})).toHaveAttribute("aria-pressed","true");await questions.getByRole("textbox",{name:"其他答案",exact:true}).fill("保留旁白🌿");await page.evaluate(()=>(window as any).sessionFixture.beforeClose());
  await page.reload();await open(page,host,session,false);await expect(questions.getByRole("button",{name:/人物, 场景/})).toHaveAttribute("aria-pressed","true");await expect(questions.getByRole("textbox",{name:"其他答案",exact:true})).toHaveValue("保留旁白🌿");await expect(questions).toContainText("采用哪份依据: 原稿");
  for(const appearance of ["light","dark"]){await page.evaluate(value=>(window as any).sessionFixture.theme(value),appearance);const geometry=await questions.locator(".bot-question-open").evaluate(element=>({padding:getComputedStyle(element).padding,border:getComputedStyle(element).borderTopWidth,rowHeight:element.querySelector("button")!.getBoundingClientRect().height,overflow:element.scrollWidth-element.clientWidth}));expect(geometry.padding).toBe("8px");expect(geometry.rowHeight).toBeGreaterThanOrEqual(34);expect(geometry.overflow).toBeLessThanOrEqual(1);await questions.screenshot({path:info.outputPath(surface+"-open-"+appearance+".png")});}
  await questions.locator(".bot-question-line").filter({hasText:"采用哪份依据"}).hover();await questions.getByRole("button",{name:/更改答案/}).click();await expect(first).toBeVisible();expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);await first.getByRole("button",{name:/新资料/}).click();
  await expect.poll(async()=>(await item(page,bot,ref)).ask_state.answers).toEqual(["新资料","人物, 场景, 保留旁白🌿"]);await expect(questions.getByRole("button",{name:"发送",exact:true})).toBeDisabled();
  const after=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"});expect(after.thread_id).toBe(before.thread_id);expect(after.generation).toBe(before.generation);expect(after.draft).toBe(before.draft);const turns=(await host.wire()).filter(row=>row.method==="turn/start");expect(turns).toHaveLength(1);expect(turns[0].threadId).toBe(before.thread_id);
  for(const appearance of ["light","dark"]){await page.evaluate(value=>(window as any).sessionFixture.theme(value),appearance);await questions.screenshot({path:info.outputPath(surface+"-answers-"+appearance+".png")});}
  expect((await item(page,bot,ref)).events_total).toBe(2);expect(await author(page,{method:"items_pending"})).toBeNull();
 }finally{await page.close();await host.close();}
});

test("手写按原题保存并在最后一题合并，输入法Enter不提交且主聊天原稿保持",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,ref}=await seed(host,"gui"),pane=await open(page,host,session),questions=pane.getByLabel("事项问题",{exact:true}),other=questions.getByRole("textbox",{name:"其他答案",exact:true}),box=pane.getByRole("textbox",{name:"事项评论",exact:true});
  await other.fill("手写的原依据🌿");await other.dispatchEvent("keydown",{key:"Enter",code:"Enter",isComposing:true,keyCode:229});expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);await expect(questions.getByRole("group",{name:"采用哪份依据？选项",exact:true})).toBeVisible();
  await other.press("Shift+Enter");await expect(pane.locator(".bot-item-reply-target")).toContainText("采用哪份依据？");await expect(box).toHaveText("手写的原依据🌿");await expect(pane.getByRole("button",{name:"回复事项",exact:true})).toBeEnabled();await box.press("Enter");await expect(box).toHaveText("");expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await questions.getByRole("textbox",{name:"其他答案",exact:true}).fill("自行保留原对白");await questions.getByRole("textbox",{name:"其他答案",exact:true}).press("Shift+Enter");await page.evaluate(()=>(window as any).sessionFixture.beforeClose());
  await page.reload();await open(page,host,session,false);await expect(box).toHaveText("自行保留原对白");await expect(pane.locator(".bot-item-reply-target")).toContainText("保留哪些内容？");await box.press("Enter");await expect(box).toHaveText("");await expect.poll(async()=>(await item(page,bot,ref)).ask_state.answers).toEqual(["手写的原依据🌿","自行保留原对白"]);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(1);
  expect((await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"})).draft).toBe("原聊天尚未发送的稿🌿");
 }finally{await page.close();await host.close();}
});

test("部分发送准确记录跳过，丢回执重开只查询原键一次",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,ref}=await seed(host,"tui"),pane=await open(page,host,session),questions=pane.getByLabel("事项问题",{exact:true});await questions.getByRole("button",{name:/原稿/}).click();
  let lose=true;await page.route("**/rpc",async route=>{const body=route.request().postDataJSON();if(lose&&body.method==="settings"&&body.args[0]==="bot_items"&&body.args[1]?.method==="items_reply"){lose=false;const response=await route.fetch();expect(response.ok()).toBe(true);await route.fulfill({json:{error:"原答案回执暂未送达"}});}else await route.continue();});
  await questions.getByRole("button",{name:"发送",exact:true}).click();await expect(pane.getByRole("button",{name:"查询原操作",exact:true})).toBeVisible();await page.reload();await page.locator(".external-bot-row").click();await pane.getByRole("button",{name:"查询原操作",exact:true}).click();await expect(pane.getByRole("button",{name:"查询原操作",exact:true})).toHaveCount(0);
  const current=await item(page,bot,ref);expect(current.ask_state.answers).toEqual(["原稿",null]);expect(current.ask_state.skipped).toEqual([1]);expect(current.events_total).toBe(2);expect(host.calls.filter(call=>call.method==="settings"&&call.args[0]==="bot_items"&&call.args[1]?.method==="items_reply")).toHaveLength(1);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(1);
 }finally{await page.close();await host.close();}
});

test("新问题拒收旧答并保留可恢复原稿，卡片选择不清除普通评论",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,ref}=await seed(host,"gui"),pane=await open(page,host,session),questions=pane.getByLabel("事项问题",{exact:true});await questions.getByRole("button",{name:/原稿/}).click();await page.evaluate(()=>(window as any).sessionFixture.beforeClose());
  const next={questions:[{prompt:"新问题采用哪个标题？",options:[{label:"新标题"},{label:"旧标题"}],recommended:0}]};await request(host,{method:"items_set",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,expected_item_ref:ref,patch:{ask:next},operation_key:"replace-question"});await page.evaluate(()=>window.dispatchEvent(new Event("focus")));await expect(questions).toContainText("新问题采用哪个标题？");await expect(questions).toContainText("原问题的答案尚未发送");
  await questions.getByRole("button",{name:"恢复到回复框",exact:true}).click();const box=pane.getByRole("textbox",{name:"事项评论",exact:true});await expect(box).toHaveText("采用哪份依据？ → 原稿");await questions.getByRole("button",{name:/新标题/}).click();expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);await questions.getByRole("button",{name:"发送",exact:true}).click();await expect.poll(async()=>(await item(page,bot,ref)).ask_state.answers).toEqual(["新标题"]);await expect(box).toHaveText("采用哪份依据？ → 原稿");
 }finally{await page.close();await host.close();}
});

test("答案CAS冲突保持全部选择，明确核对当前问题后才发送",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,ref}=await seed(host,"gui"),pane=await open(page,host,session),questions=pane.getByLabel("事项问题",{exact:true});await questions.getByRole("button",{name:/原稿/}).click();await request(host,{method:"items_set",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,expected_item_ref:ref,patch:{description:"并发补充后的说明"},operation_key:"concurrent-description"});await questions.getByRole("button",{name:/对白/}).click();await questions.getByRole("button",{name:"发送",exact:true}).click();await expect(pane.getByRole("alert").filter({hasText:"事项已变化"})).toBeVisible();expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);await expect(questions).toContainText("采用哪份依据: 原稿");await questions.getByRole("button",{name:"核对当前问题",exact:true}).click();await questions.getByRole("button",{name:"发送",exact:true}).click();await expect.poll(async()=>(await item(page,bot,ref)).ask_state.answers).toEqual(["原稿","对白"]);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(1);
 }finally{await page.close();await host.close();}
});

test("问题行按Orca预览侧栏外选项及推荐，Markdown标签、指针通道与浅暗窄窗可用",async({page},info)=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const shape={context:"本次核对原依据。",questions:[{prompt:"# **采用 `__原稿__`？**\n后续说明",options:[{label:"原稿"},{label:"新资料"}],recommended:0},{prompt:"另一个问题",options:[]}]},data=await seed(host,"gui",shape),{bot,session,ref}=data;
  await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();const pane=page.getByRole("region",{name:"Bot 事项",exact:true}),trigger=pane.getByRole("button",{name:"核对结构化问题",exact:true}),preview=page.getByRole("tooltip");await trigger.hover();await expect(preview).toContainText("采用 __原稿__？");await expect(preview).toContainText("推荐");
  const box=await preview.boundingBox(),panel=await pane.locator("xpath=ancestor::aside").boundingBox();expect(box!.width).toBeLessThanOrEqual(256);expect(box!.x).toBeGreaterThanOrEqual(8);expect(box!.x+box!.width).toBeLessThanOrEqual(panel!.x-7);expect(await preview.evaluate(e=>getComputedStyle(e).padding)).toBe("10px");
  await page.mouse.move(box!.x+box!.width+4,box!.y+10,{steps:5});await page.mouse.move(box!.x+10,box!.y+10,{steps:5});await page.mouse.wheel(0,100);await expect(preview).toBeVisible();await page.keyboard.press("Escape");await expect(preview).toHaveCount(0);await trigger.click();const questions=pane.getByLabel("事项问题",{exact:true});
  for(const appearance of ["light","dark"]){await page.evaluate(value=>(window as any).sessionFixture.theme(value),appearance);await page.setViewportSize({width:720,height:760});const close=page.getByRole("button",{name:"关闭会话导航",exact:true});if(await close.isVisible())await close.click();if(!await pane.isVisible())await page.getByRole("button",{name:"切换 Bot 详情",exact:true}).click();await page.setViewportSize({width:320,height:700});await expect(questions).toBeVisible();expect(await questions.evaluate(e=>e.scrollWidth-e.clientWidth)).toBeLessThanOrEqual(1);await questions.screenshot({path:info.outputPath("questions-narrow-"+appearance+".png")});}
  await questions.getByRole("button",{name:/原稿/}).click();await questions.getByRole("button",{name:"1 填写你的答案…",exact:true}).click();const composer=pane.getByRole("textbox",{name:"事项评论",exact:true});await composer.fill("保留说明");await expect(pane.getByRole("button",{name:"回复事项",exact:true})).toBeEnabled();await composer.press("Enter");await expect.poll(async()=>(await item(page,bot,ref)).ask_state.answers).toEqual(["原稿","保留说明"]);const events=await author(page,{method:"items_events",bot_id:bot.bot_ref.bot_id,expected_item_ref:(await item(page,bot,ref)).item_ref});expect(events.events[0].text).toBe("采用 __原稿__？ → 原稿\n\n另一个问题 → 保留说明");
 }finally{await page.close();await host.close();}
});

test("取消题目绑定后按普通评论发送，重开保留模式且不冒充作者选择",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,ref}=await seed(host,"gui"),pane=await open(page,host,session),box=pane.getByRole("textbox",{name:"事项评论",exact:true});await box.fill("先补充一句原意见");await expect(pane.locator(".bot-item-reply-target")).toContainText("采用哪份依据？");await pane.getByRole("button",{name:"作为普通评论",exact:true}).click();await expect(pane.locator(".bot-item-reply-target")).toHaveCount(0);await page.evaluate(()=>(window as any).sessionFixture.beforeClose());
  await page.reload();await open(page,host,session,false);await expect(box).toHaveText("先补充一句原意见");await expect(pane.locator(".bot-item-reply-target")).toHaveCount(0);await expect(pane.getByRole("button",{name:"回复事项",exact:true})).toBeEnabled();await box.press("Enter");await expect(box).toHaveText("");expect((await item(page,bot,ref)).ask_state.answers).toEqual([null,null]);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(1);
 }finally{await page.close();await host.close();}
});

test("迟到草稿读取不覆盖刚保存的选择，多选转手写保留全部勾选及其他文字",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);let release:(()=>void)|undefined;
 try{
  const {bot,session,ref}=await seed(host,"gui"),pane=await open(page,host,session),questions=pane.getByLabel("事项问题",{exact:true});await expect(questions.getByRole("button",{name:/原稿/})).toBeEnabled();
  let hold=true,held=false;await page.route("**/rpc",async route=>{const body=route.request().postDataJSON();if(hold&&body.method==="settings"&&body.args[0]==="bot_items"&&body.args[1]?.method==="items_answers_get"){hold=false;const response=await route.fetch();held=true;await new Promise<void>(resolve=>{release=resolve;});await route.fulfill({response});}else await route.continue();});
  await request(host,{method:"items_set",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,expected_item_ref:ref,patch:{description:"仅补充说明"},operation_key:"late-draft-read"});await page.evaluate(()=>window.dispatchEvent(new Event("focus")));await expect.poll(()=>held).toBe(true);
  await questions.getByRole("button",{name:/原稿/}).click();await expect(questions.getByRole("button",{name:/人物, 场景/})).toBeEnabled();await questions.getByRole("button",{name:/人物, 场景/}).click();await questions.getByRole("textbox",{name:"其他答案",exact:true}).fill("保留旁白");await page.evaluate(()=>(window as any).sessionFixture.beforeClose());const delivered=page.waitForResponse(response=>{try{return response.request().postDataJSON()?.args?.[1]?.method==="items_answers_get";}catch{return false;}});release!();await delivered;await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));await expect(questions).toContainText("采用哪份依据: 原稿");await expect(questions.getByRole("button",{name:/人物, 场景/})).toHaveAttribute("aria-pressed","true");
  await questions.getByRole("button",{name:/对白/}).click({modifiers:["Alt"]});const box=pane.getByRole("textbox",{name:"事项评论",exact:true});await expect(box).toHaveText("人物, 场景, 对白, 保留旁白");await expect(pane.getByRole("button",{name:"回复事项",exact:true})).toBeEnabled();await expect(questions).toContainText("保留哪些内容？");expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{release?.();await page.close();await host.close();}
});
