import {test,expect as assertion,type Page} from "@playwright/test";
import {sessionWorkspaceHost,connectSessionWorkspacePage} from "./session-workspace-host.ts";
const expect=assertion.configure({timeout:15000});test.use({actionTimeout:15000});
type Host=Awaited<ReturnType<typeof sessionWorkspaceHost>>;
async function request(host:Host,input:any){const result=await host.botRequest(input);expect(result.status,result.error?.message).toBe("succeeded");return result.data;}
const author=(page:Page,input:any)=>page.evaluate(input=>(window as any).hetuDesktop.settings("bot_items",input),input);
async function seed(host:Host,surface:"gui"|"tui"){
 const bot=await request(host,{method:"create",config:{name:"自定义延后助手",purpose:"核对时刻，保持原事项及未发送稿。",execution:{provider_id:"codex",surface,model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"snooze-bot"});
 const created=(await request(host,{method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"snooze-home"})).result,session=(await request(host,{method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"snooze-start"})).result;
 await request(host,{method:"session_draft",session_id:session.session_id,generation:session.generation,data:"作者保留的时刻说明🌿",operation_key:"snooze-draft"});
 const refs:any[]=[];for(let n=1;n<=3;n++)refs.push((await request(host,{method:"items_add",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,title:"待核对日期 "+n,operation_key:"snooze-item-"+n})).result.item_ref);
 return {bot,session,refs};
}
async function open(page:Page,host:Host,session:any){await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();const chat=page.locator('.bot-main[data-pane-active="true"]');await expect(chat).toHaveAttribute("data-session-id",session.session_id);await expect(chat.getByRole("button",{name:"向右分屏",exact:true})).toBeEnabled();const pane=page.getByRole("region",{name:"Bot 事项",exact:true});await pane.getByRole("button",{name:"计划中 3",exact:true}).click();return pane;}
async function pick(page:Page){await page.getByRole("dialog",{name:"延后至",exact:true}).getByRole("button",{name:"自定义时间",exact:true}).click();}
async function instant(page:Page){return page.getByRole("dialog",{name:"延后至",exact:true}).getByRole("gridcell",{selected:true}).getByRole("button").evaluate(element=>{const [year,month,day]=(element.getAttribute("data-day")??"").split("-").map(Number),slot=Number(document.querySelector<HTMLSelectElement>('[aria-label="延后时间"]')?.value);return new Date(year,month-1,day,0,slot).getTime();});}

for(const surface of ["gui","tui"] as const)test(surface+" 单项与批量自定义延后共用月历，键盘、返回和浅暗窄窗保持原线程",async({page},info)=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,refs}=await seed(host,surface),before=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"}),pane=await open(page,host,session);
  await page.setViewportSize({width:720,height:760});await expect(page.locator(".bot-workspace")).toHaveAttribute("data-inspector-open","false");await page.getByRole("button",{name:"关闭会话导航",exact:true}).click();await page.getByRole("button",{name:"切换 Bot 详情",exact:true}).click();
  const row=pane.getByRole("listitem").first(),trigger=row.getByLabel(/延后事项/);await row.hover();await trigger.click();await row.getByRole("button",{name:"选择时间…",exact:true}).click();const dialog=page.getByRole("dialog",{name:"延后至",exact:true});await expect(dialog.getByRole("button",{name:/^一周后/})).toBeVisible();
  await pick(page);await expect(dialog.getByRole("gridcell",{selected:true}).getByRole("button")).toBeFocused();await expect(dialog.getByLabel("延后时间",{exact:true})).toHaveValue("540");
  await page.keyboard.press("PageDown");await page.keyboard.press("ArrowRight");await page.keyboard.press("Enter");await dialog.getByLabel("延后时间",{exact:true}).selectOption("615");const chosen=await instant(page);
  await dialog.getByRole("button",{name:"返回",exact:true}).click();expect(host.calls.filter(row=>row.method==="settings"&&row.args[0]==="bot_items"&&row.args[1]?.method==="items_snooze")).toHaveLength(0);await pick(page);expect(await instant(page)).toBe(chosen);
  for(const appearance of ["light","dark"]){await page.evaluate(appearance=>(window as any).sessionFixture.theme(appearance),appearance);await page.setViewportSize({width:320,height:560});await expect(dialog).toBeVisible();const box=await dialog.boundingBox();expect(box!.x).toBeGreaterThanOrEqual(16);expect(box!.x+box!.width).toBeLessThanOrEqual(304);expect(await dialog.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);await dialog.screenshot({path:info.outputPath(surface+"-calendar-"+appearance+".png")});}
  await page.keyboard.press("Escape");await expect(dialog).toHaveCount(0);await expect(trigger).toBeFocused();await expect(pane.getByRole("checkbox",{checked:true})).toHaveCount(0);
  await trigger.click();await row.getByRole("button",{name:"选择时间…",exact:true}).click();await pick(page);await expect(dialog.getByLabel("延后时间",{exact:true})).toHaveValue("540");const tomorrow=await instant(page);await dialog.getByRole("button",{name:"延后",exact:true}).click();await expect(dialog).toHaveCount(0);
  const first=(await author(page,{method:"items_list",bot_id:bot.bot_ref.bot_id})).items.find((item:any)=>item.snoozed_until);expect(first.snoozed_until).toBe(tomorrow);expect(first.status).toBe("planned");
  const remaining=pane.getByRole("listitem");await remaining.first().getByRole("checkbox").click();await remaining.last().getByRole("checkbox").click({modifiers:["Shift"]});const pill=pane.getByRole("group",{name:"所选事项操作",exact:true});await expect(pill).toContainText("已选 2 项");await pill.getByLabel("批量移至",{exact:true}).click();await pill.getByRole("button",{name:"选择时间…",exact:true}).click();await pick(page);await dialog.getByLabel("延后时间",{exact:true}).selectOption("630");const bulk=await instant(page);await dialog.getByRole("button",{name:"延后",exact:true}).click();await expect(dialog).toHaveCount(0);await expect(pill).toHaveCount(0);
  for(const ref of refs){const item=await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:ref.item_id});expect(item.snoozed_until).toBe(item.item_ref.item_id===first.item_ref.item_id?tomorrow:bulk);expect(item.status).toBe("planned");expect(item.events_total).toBe(2);}
  const after=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"});expect(after.thread_id).toBe(before.thread_id);expect(after.generation).toBe(before.generation);expect(after.draft).toBe(before.draft);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{await page.close();await host.close();}
});

test("固定延后版本冲突保留日期和选择，丢回执重开只查询原父键",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,refs}=await seed(host,"gui"),pane=await open(page,host,session),pill=pane.getByRole("group",{name:"所选事项操作",exact:true}),dialog=page.getByRole("dialog",{name:"延后至",exact:true});
  await pane.getByRole("checkbox").first().click();await pane.getByRole("checkbox").last().click({modifiers:["Shift"]});await pill.getByLabel("批量移至",{exact:true}).click();await pill.getByRole("button",{name:"选择时间…",exact:true}).click();await pick(page);await dialog.getByLabel("延后时间",{exact:true}).selectOption("645");const original=await instant(page);
  await request(host,{method:"items_set",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,expected_item_ref:refs[0],patch:{title:"另一处修改后的日期"},operation_key:"concurrent-snooze"});
  await dialog.getByRole("button",{name:"延后",exact:true}).click();await expect(dialog.getByRole("alert")).toContainText("事项已变化");expect(await instant(page)).toBe(original);expect((await author(page,{method:"items_list",bot_id:bot.bot_ref.bot_id})).items.every((item:any)=>item.snoozed_until===null)).toBe(true);
  await page.keyboard.press("Escape");await expect(pill).toContainText("已选 3 项");await pane.press("Escape");await expect(pill).toHaveCount(0);await pane.getByRole("checkbox").first().click();await pane.getByRole("checkbox").last().click({modifiers:["Shift"]});await pill.getByLabel("批量移至",{exact:true}).click();await pill.getByRole("button",{name:"选择时间…",exact:true}).click();await pick(page);const at=await instant(page);
  let lose=true;await page.route("**/rpc",async route=>{const body=route.request().postDataJSON();if(lose&&body.method==="settings"&&body.args[0]==="bot_items"&&body.args[1]?.method==="items_snooze_many"){lose=false;const response=await route.fetch();expect(response.ok()).toBe(true);await route.fulfill({json:{error:"原延后回执暂未送达"}});}else await route.continue();});
  await dialog.getByRole("button",{name:"延后",exact:true}).click();await expect(dialog.getByRole("button",{name:"查询原操作",exact:true})).toBeVisible();await expect(dialog.getByRole("button",{name:"延后",exact:true})).toBeDisabled();await page.reload();await page.locator(".external-bot-row").click();await pane.getByRole("button",{name:"查询原操作",exact:true}).click();await expect(pane.getByRole("button",{name:"查询原操作",exact:true})).toHaveCount(0);
  for(const ref of refs){const item=await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:ref.item_id});expect(item.snoozed_until).toBe(at);expect(item.events_total).toBe(ref.item_id===refs[0].item_id?3:2);expect(item.status).toBe("planned");}
  const writes=host.calls.filter(row=>row.method==="settings"&&row.args[0]==="bot_items"&&row.args[1]?.method==="items_snooze_many");expect(writes).toHaveLength(2);expect(writes[1].args[1].until_ms).toBe(at);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{await page.close();await host.close();}
});

test.describe("本地时刻推进",()=>{
 test.use({timezoneId:"America/New_York"});
 test("夏令时空洞及午夜后日期自动推进，日历键盘不能越出预算",async({page})=>{
  test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
  try{
   const {session}=await seed(host,"gui");await page.clock.setFixedTime(new Date("2027-03-13T17:00:00Z"));const pane=await open(page,host,session),row=pane.getByRole("listitem").first();await row.hover();await row.getByLabel(/延后事项/).click();await row.getByRole("button",{name:"选择时间…",exact:true}).click();await pick(page);
   const dialog=page.getByRole("dialog",{name:"延后至",exact:true}),time=dialog.getByLabel("延后时间",{exact:true});expect(await time.locator("option").evaluateAll(options=>options.map(option=>Number((option as HTMLOptionElement).value)).filter(value=>value>=120&&value<180))).toEqual([]);
   await time.selectOption("105");await page.clock.setFixedTime(new Date("2027-03-14T06:59:00Z"));await page.evaluate(()=>window.dispatchEvent(new Event("focus")));await expect(time).toHaveValue("180");
   await page.clock.setFixedTime(new Date("2027-03-15T03:50:00Z"));await page.evaluate(()=>window.dispatchEvent(new Event("focus")));await expect(dialog.getByRole("gridcell",{selected:true}).getByRole("button")).toHaveAttribute("data-day","2027-3-15");
   const day=dialog.getByRole("gridcell",{selected:true}).getByRole("button");await day.focus();await day.press("Home");await expect(dialog.getByRole("grid").locator("button:focus")).toHaveAttribute("data-day","2027-3-15");await page.keyboard.press("PageUp");await expect(dialog.getByRole("grid").locator("button:focus")).toHaveAttribute("data-day","2027-3-15");
   await dialog.getByRole("button",{name:"关闭延后时间",exact:true}).click();expect(host.calls.filter(row=>row.method==="settings"&&row.args[0]==="bot_items"&&row.args[1]?.method.startsWith("items_snooze"))).toHaveLength(0);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  }finally{await page.close();await host.close();}
 });
});
