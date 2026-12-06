import {test,expect as assertion,type Page} from "@playwright/test";
import {access,readFile,writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {connectSessionWorkspacePage,sessionWorkspaceHost} from "./session-workspace-host.ts";
const expect=assertion.configure({timeout:15000});
test.use({actionTimeout:15000});

for(const location of ["settings","inspector"] as const)test.describe(location,()=>{
 let host:Awaited<ReturnType<typeof sessionWorkspaceHost>>,bot:any;
 const request=async(input:Record<string,unknown>)=>{const value=await host.botRequest(input);expect(value.status,value.error?.message).toBe("succeeded");return value.data;};
 const show=async(page:Page)=>{
  await connectSessionWorkspacePage(page,host,location==="settings"?{view:"settings"}:{});
  if(location==="settings"){await page.getByRole("tab",{name:"Bots",exact:true}).click();await page.locator(".bots-settings-row").filter({hasText:"电脑资料助手"}).click();}
  else{await page.locator(".external-bot-row").click();await page.getByRole("button",{name:"Bot 设置",exact:true}).click();}
  await page.locator('[data-bot-field="computer"]').click();
  const pane=page.getByRole("region",{name:"Bot 电脑",exact:true});await expect(pane).toHaveAttribute("aria-busy","false");return pane;
 };
 test.beforeEach(async()=>{
  test.setTimeout(120000);
  host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
  bot=await request({method:"create",config:{name:"电脑资料助手",purpose:"只核对实际电脑与原聊天。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"computer-bot"});
 });
 test.afterEach(async({page},info)=>{
  if(host)await writeFile(info.outputPath("fixture.json"),JSON.stringify({folder:host.folder,collaboration:host.collaboration,calls:host.calls},null,2)+"\n");
  if(info.status!==info.expectedStatus)await page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});
  await page.close();await host?.close();
 });

 test("只读电脑内页覆盖无主聊天、路径复制、浅暗窄窗及返回焦点，不创建执行端",async({page},info)=>{
  const wireBefore=await host.wire(),pane=await show(page);
  await expect(pane).toContainText(os.hostname());await expect(pane).toContainText(os.userInfo().username);await expect(pane).toContainText("还没有主聊天");
  const home=path.join(host.collaboration,"bots/homes",bot.bot_ref.bot_id);
  await pane.getByRole("button",{name:"复制资料位置",exact:true}).click();
  expect(host.calls.filter(row=>row.method==="copy").at(-1)?.args).toEqual([home]);await expect(page.getByLabel("操作反馈")).toContainText("已复制资料位置");
  await expect(pane.getByRole("button",{name:"复制主聊天工作目录",exact:true})).toHaveCount(0);
  expect((await request({method:"sessions",bot_id:bot.bot_ref.bot_id})).total).toBe(0);
  await expect(pane.locator(".bot-computer-row")).toHaveCount(4);
  const layout=await pane.evaluate(element=>{const row=element.querySelector(".bot-computer-row")!,text=row.querySelector("strong")!,detail=row.querySelector(".bot-computer-copy > span")!;return {row:getComputedStyle(row).paddingTop,title:getComputedStyle(text).fontSize,weight:getComputedStyle(text).fontWeight,detail:getComputedStyle(detail).lineHeight,radius:getComputedStyle(element.querySelector(".bot-inset-group")!).borderRadius};});
  expect(layout).toEqual({row:"8px",title:"13px",weight:"500",detail:"16px",radius:"10px"});
  let previousWidth=page.viewportSize()!.width;
  for(const width of [1280,720])for(const appearance of ["light","dark"]){
   await page.setViewportSize({width,height:760});
   // 跨入窄窗先关闭覆盖工作面的导航，再通过页头原入口打开右栏。
   if(location==="inspector"&&previousWidth>=1180&&width<1180){await expect(pane).toHaveCount(0);await page.getByRole("button",{name:"关闭会话导航",exact:true}).click({timeout:15000});await page.getByRole("button",{name:"切换 Bot 详情",exact:true}).click({timeout:15000});await page.locator('[data-bot-field="computer"]').click({timeout:15000});await expect(pane).toHaveAttribute("aria-busy","false");}
   previousWidth=width;await page.evaluate(appearance=>(window as any).sessionFixture.theme(appearance),appearance);
   expect(await pane.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);
   await pane.screenshot({path:info.outputPath("computer-"+location+"-"+width+"-"+appearance+".png")});
  }
  await page.locator(".bot-settings-screen").focus();await page.keyboard.press("Escape");await expect(page.locator('[data-bot-field="computer"]')).toBeFocused();
  await page.locator('[data-bot-field="computer"]').press("Enter");await expect(pane).toHaveAttribute("aria-busy","false");await expect(page.locator(".bot-settings-screen")).toBeFocused();
  await page.getByRole("button",{name:"返回 Bot 设置",exact:true}).click();await expect(page.locator('[data-bot-field="computer"]')).toBeFocused();
  await page.setViewportSize({width:1280,height:460});
  const beforeScroll=await page.locator(".bot-settings-content").evaluate(element=>{for(let node=element.parentElement;node;node=node.parentElement)if(["auto","scroll"].includes(getComputedStyle(node).overflowY)){node.scrollTop=40;return node.scrollTop;}return 0;});
  expect(beforeScroll).toBeGreaterThan(0);
  await page.locator('[data-bot-field="computer"]').evaluate(element=>element.focus({preventScroll:true}));await page.keyboard.press("Enter");await expect(pane).toHaveAttribute("aria-busy","false");
  await page.keyboard.press("Escape");await expect(page.locator('[data-bot-field="computer"]')).toBeFocused();
  const afterScroll=await page.locator(".bot-settings-content").evaluate(element=>{for(let node=element.parentElement;node;node=node.parentElement)if(["auto","scroll"].includes(getComputedStyle(node).overflowY))return node.scrollTop;return 0;});expect(afterScroll).toBe(beforeScroll);
  expect((await host.wire()).filter(row=>["turn/start","thread/start","thread/resume"].includes(row.method))).toEqual(wireBefore.filter(row=>["turn/start","thread/start","thread/resume"].includes(row.method)));
  await expect(access(path.join(host.collaboration,"sessions/generic/instance.json"))).rejects.toMatchObject({code:"ENOENT"});
 });

 for(const surface of ["gui","tui"] as const)test("原"+surface+"主聊天停止和默认引擎改变后，目录不变；错误原位恢复而不重连",async({page})=>{
  if(surface==="tui"){await request({method:"update",expected_ref:bot.bot_ref,patch:{execution:{provider_id:"codex",surface,model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"computer-tui"});bot=await request({method:"get",bot_id:bot.bot_ref.bot_id});}
  const created=(await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"computer-home"})).result;
  const started=(await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"computer-start"})).result;
  await request({method:"session_draft",session_id:started.session_id,generation:started.generation,data:"关闭后保留的中文草稿🌿",operation_key:"computer-draft"});
  const before=await request({method:"session_read",session_id:started.session_id,format:"conversation"});
  await request({method:"session_stop",session_id:started.session_id,generation:before.generation,operation_key:"computer-stop"});
  await request({method:"update",expected_ref:bot.bot_ref,patch:{execution:{provider_id:"claude-code",surface:"gui",model_id:"new-default"}},operation_key:"computer-default"});
  const file=path.join(host.collaboration,"sessions/generic/profile/agent-sessions",started.session_id+".json"),bytes=await readFile(file,"utf8"),record=JSON.parse(bytes),wireBefore=await host.wire();
  const pane=await show(page);await expect(pane).toContainText(record.cwd);await expect(pane).toContainText("Codex");
  await pane.getByRole("button",{name:"复制主聊天工作目录",exact:true}).click();expect(host.calls.filter(row=>row.method==="copy").at(-1)?.args).toEqual([record.cwd]);
  await page.getByRole("button",{name:"返回 Bot 设置",exact:true}).click();
  await writeFile(file,JSON.stringify({...record,cwd:"/unrelated"}));await page.locator('[data-bot-field="computer"]').click();
  await expect(pane.getByRole("alert")).toContainText("身份或工作目录无法核对");await expect(pane.getByRole("button",{name:"复制主聊天工作目录",exact:true})).toHaveCount(0);
  await writeFile(file,bytes);await pane.getByRole("button",{name:"重新读取",exact:true}).click();await expect(pane.getByRole("alert")).toHaveCount(0);await expect(pane).toContainText(record.cwd);
  const after=await request({method:"session_read",session_id:started.session_id,format:"conversation"});expect(after.state).toBe("stopped");expect(after.thread_id).toBe(before.thread_id);expect(after.draft).toBe(before.draft);expect(after.bot_context).toEqual(before.bot_context);
  expect((await host.wire()).filter(row=>["turn/start","thread/start","thread/resume"].includes(row.method))).toEqual(wireBefore.filter(row=>["turn/start","thread/start","thread/resume"].includes(row.method)));
  expect(await readFile(file,"utf8")).toBe(bytes);
 });
});
