import {test,expect,type Page} from "@playwright/test";
import {writeFile} from "node:fs/promises";
import {connectSessionWorkspacePage,sessionWorkspaceHost} from "./session-workspace-host.ts";

for(const surface of ["settings","inspector"] as const)test.describe(surface,()=>{
 let host:Awaited<ReturnType<typeof sessionWorkspaceHost>>,bot:any;
 const errors=new WeakMap<Page,string[]>();
 const request=async(input:Record<string,unknown>)=>{const value=await host.botRequest(input);expect(value.status,value.error?.message).toBe("succeeded");return value.data;};
 const read=(path="SOUL.md")=>request({method:"home_get",bot_id:bot.bot_ref.bot_id,path});
 const save=async(path:string,content:string)=>{const original=await read(path);return request({method:"home_write",expected_ref:original.bot_ref,expected_file_ref:original.file_ref,content,operation_key:crypto.randomUUID()});};
 const section=(page:Page)=>page.locator(".bot-settings-content");
 const open=async(page:Page,field:"soul"|"memory")=>{await section(page).locator('[data-bot-field="'+field+'"]').click();await expect(page.locator(field==="soul"?".bot-home-document":".bot-memory-settings")).toHaveAttribute("aria-busy","false");};
 test.beforeEach(async({page})=>{
  host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"普通会话"},false,true);
  const messages:string[]=[];errors.set(page,messages);page.on("pageerror",error=>messages.push(error.message));
  bot=await request({method:"create",config:{name:"资料记忆助手",purpose:"核对资料，保留作者判断。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"home-bot"});
  await connectSessionWorkspacePage(page,host,surface==="settings"?{view:"settings"}:{});
  if(surface==="settings"){await page.getByRole("tab",{name:"Bots",exact:true}).click();await page.locator(".bots-settings-row").filter({hasText:"资料记忆助手"}).click();}
  else{await page.locator(".external-bot-row").click();await page.getByRole("button",{name:"Bot 设置",exact:true}).click();}
 });
 test.afterEach(async({page},info)=>{
  if(host){await writeFile(info.outputPath("fixture.json"),JSON.stringify({folder:host.folder,collaboration:host.collaboration},null,2)+"\n");await writeFile(info.outputPath("calls.json"),JSON.stringify(host.calls,null,2)+"\n");expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);expect((await request({method:"sessions",bot_id:bot.bot_ref.bot_id})).total).toBe(0);}
  if(info.status!==info.expectedStatus)await page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});
  await page.close();await host.close();expect(errors.get(page)).toEqual([]);
 });

 test("Bot 文件头仅在阅读时折叠，编辑和保存保留原文",async({page})=>{
  const marker=surface==="settings"?"+++":"---";
  const source=[marker,marker==="+++"?'title = "内部标题"':"title: 内部标题",marker,"# 正文"].join("\n");
  await save("SOUL.md",source);
  await open(page,"soul");
  const preview=page.locator(".bot-home-preview");
  await expect(preview.getByRole("heading",{name:"正文"})).toBeVisible();
  await expect(preview.locator("pre")).toBeHidden();
  await preview.locator("summary").click();
  await expect(preview.locator("pre")).toContainText("内部标题");
  await preview.getByRole("heading").dblclick();
  const input=page.getByRole("textbox",{name:"Bot 灵魂文稿"});
  await expect(input).toHaveValue(source);
  await input.fill(source+"续写");await input.press("Escape");
  await expect(preview.getByRole("heading",{name:"正文续写"})).toBeVisible();
  expect((await read()).content).toBe(source+"续写");
  await preview.dblclick();await input.fill(marker+"\n未闭合");await input.press("Escape");
  await expect(preview).toContainText("未闭合");await expect(preview.locator("details")).toHaveCount(0);
 });

 test("Soul阅读与双击编辑共用原稿，失焦、返回和关闭保存，输入法不误退出",async({page},info)=>{
  await open(page,"soul");expect((await read()).exists).toBe(false);await expect(page.locator(".bot-home-preview")).toContainText("核对资料");await page.getByRole("tab",{name:"阅读",exact:true}).focus();await page.keyboard.press("ArrowRight");await expect(page.getByRole("tab",{name:"编辑",exact:true})).toHaveAttribute("aria-selected","true");await expect(page.getByRole("tab",{name:"编辑",exact:true})).toBeFocused();await page.keyboard.press("ArrowLeft");await expect(page.getByRole("tab",{name:"阅读",exact:true})).toBeFocused();await expect(page.locator(".bot-home-preview")).toBeVisible();
  await page.locator(".bot-home-preview").dblclick();const input=page.getByRole("textbox",{name:"Bot 灵魂文稿",exact:true});await expect(input).toBeFocused();
  await input.fill("# 工作方式\n\n保留作者的选择🌿\n");await input.dispatchEvent("compositionstart");await input.press("Escape");await expect(input).toBeVisible();await input.dispatchEvent("compositionend");
  await input.press("Escape");await expect(page.locator(".bot-home-preview")).toContainText("保留作者的选择");expect((await read()).content).toBe("# 工作方式\n\n保留作者的选择🌿\n");
  await page.getByRole("tab",{name:"编辑",exact:true}).click();await input.fill("只保存这份真实文稿。\n");await section(page).getByRole("button",{name:"返回 Bot 设置",exact:true}).click();await expect(section(page).locator('[data-bot-field="soul"]')).toBeFocused();expect((await read()).content).toBe("只保存这份真实文稿。\n");
  await open(page,"soul");await page.getByRole("tab",{name:"编辑",exact:true}).click();await input.fill("关闭时保存的资料。\n");await page.evaluate(()=>(window as any).sessionFixture.beforeClose());expect((await read()).content).toBe("关闭时保存的资料。\n");
  for(const appearance of ["light","dark"]){await page.evaluate(appearance=>(window as any).sessionFixture.theme(appearance),appearance);await page.setViewportSize({width:1280,height:850});await section(page).screenshot({path:info.outputPath("soul-"+appearance+".png")});}
  expect((await request({method:"get",bot_id:bot.bot_ref.bot_id})).bot.config.purpose).toBe("核对资料，保留作者判断。");
 });

 test("并发Soul保存保留双方，选择当前或保留编辑后正确回读",async({page})=>{
  await open(page,"soul");await page.getByRole("tab",{name:"编辑",exact:true}).click();const input=page.getByRole("textbox",{name:"Bot 灵魂文稿",exact:true});await input.fill("本地未保存的方式。");await save("SOUL.md","另一入口保存的方式。");
  await page.evaluate(()=>window.dispatchEvent(new Event("focus")));await expect(page.getByRole("alert")).toContainText("此文稿已另处保存");await expect(input).toHaveValue("本地未保存的方式。");await section(page).getByRole("button",{name:"返回 Bot 设置",exact:true}).click();await expect(input).toHaveValue("本地未保存的方式。");expect((await read()).content).toBe("另一入口保存的方式。");
  await page.getByRole("button",{name:"保留我的编辑",exact:true}).click();await expect.poll(async()=>(await read()).content).toBe("本地未保存的方式。");
  await input.fill("第二次本地编辑。");await save("SOUL.md","第二次另一入口。");await page.evaluate(()=>window.dispatchEvent(new Event("focus")));await page.getByRole("button",{name:"使用当前版本",exact:true}).click();await expect(input).toHaveValue("第二次另一入口。");await input.press("Escape");expect((await read()).content).toBe("第二次另一入口。");
 });

 test("记忆添加改写忘记与历史撤销保留后来无关事实",async({page})=>{
  await open(page,"memory");await page.getByRole("tab",{name:/^已记住/}).focus();await page.keyboard.press("ArrowRight");await expect(page.getByRole("tab",{name:"历史",exact:true})).toHaveAttribute("aria-selected","true");await page.keyboard.press("ArrowLeft");await expect(page.getByRole("tab",{name:/^已记住/})).toHaveAttribute("aria-selected","true");const quick=page.getByRole("textbox",{name:"添加记忆",exact:true});await quick.fill("偏好简洁的对白。");await quick.press("Enter");await expect(quick).toHaveValue("");await expect(page.locator(".bot-memory-fact-text")).toHaveText("偏好简洁的对白。");
  await page.locator(".bot-memory-fact").first().hover();await page.getByRole("button",{name:"改写记忆 1",exact:true}).click();const editor=page.getByRole("textbox",{name:"改写记忆",exact:true});await editor.fill("偏好克制而有留白的对白。");await editor.press("Enter");await expect(editor).toHaveCount(0);await expect(page.locator(".bot-memory-fact-text")).toHaveText("偏好克制而有留白的对白。");
  await quick.fill("保留人物的独特口吻。");await page.locator(".bot-memory-add").getByRole("button",{name:"保存",exact:true}).click();await expect(page.locator(".bot-memory-fact-text")).toHaveCount(2);
  await page.locator(".bot-memory-fact").nth(1).hover();await page.getByRole("button",{name:"忘记记忆 2",exact:true}).click();await expect(page.locator(".bot-memory-fact-text")).toHaveText(["保留人物的独特口吻。"]);
  await page.getByRole("tab",{name:"历史",exact:true}).click();const history=page.locator(".bot-memory-history > li");await expect(history).toHaveCount(4);await history.first().getByRole("button",{name:"撤销",exact:true}).click();await expect(history).toHaveCount(5);await page.getByRole("tab",{name:/^已记住/}).click();await expect(page.locator(".bot-memory-fact-text")).toHaveCount(2);const text=(await read("MEMORY.md")).content;expect(text).toContain("保留人物的独特口吻。");expect(text).toContain("偏好克制而有留白的对白。");
  await quick.fill("离开前保留的新记忆。");await section(page).getByRole("button",{name:"返回 Bot 设置",exact:true}).click();expect((await read("MEMORY.md")).content).toContain("离开前保留的新记忆。");
 });

 test("未知记忆和Soul操作沿原键恢复，不重新添加已保存草稿",async({page})=>{
  await open(page,"memory");const quick=page.getByRole("textbox",{name:"添加记忆",exact:true});await quick.fill("回执丢失也只记住一次。");host.loseHomeReceipt();await quick.press("Enter");await expect(page.locator(".bot-home-recovery")).toBeVisible();await expect(quick).toHaveValue("回执丢失也只记住一次。");await page.getByRole("button",{name:"查询原资料操作",exact:true}).click();await expect(quick).toHaveValue("");await expect(page.locator(".bot-memory-fact-text")).toHaveCount(1);
  await section(page).getByRole("button",{name:"返回 Bot 设置",exact:true}).click();expect(host.calls.filter(row=>row.method==="settings"&&row.args[1]?.method==="memory_edit")).toHaveLength(1);
  await open(page,"soul");await page.getByRole("tab",{name:"编辑",exact:true}).click();const soul=page.getByRole("textbox",{name:"Bot 灵魂文稿",exact:true});await soul.fill("按原键核对这次保存。");host.loseHomeReceipt();await page.getByRole("tab",{name:"阅读",exact:true}).click();await expect(page.locator(".bot-home-recovery")).toBeVisible();await page.getByRole("button",{name:"继续原资料操作",exact:true}).click();await expect(page.locator(".bot-home-recovery")).toHaveCount(0);await section(page).getByRole("button",{name:"返回 Bot 设置",exact:true}).click();expect((await read()).content).toBe("按原键核对这次保存。");expect(host.calls.filter(row=>row.method==="settings"&&row.args[1]?.method==="home_write")).toHaveLength(1);
 });

 test("作为文件打开复用公共标签，关闭保存而不新建聊天",async({page})=>{
  await open(page,"soul");await page.getByRole("button",{name:"作为文件打开",exact:true}).click();const main=page.locator(".bot-workspace-document:not([hidden])");await expect(page.getByRole("tab",{name:"SOUL.md",exact:true})).toBeVisible();const input=main.getByRole("textbox",{name:"Bot 灵魂文稿",exact:true});await expect(input).toBeVisible();await expect(input).toBeFocused();await input.fill("主区资料与设置读取同一版本。");await page.getByRole("button",{name:"关闭预览 SOUL.md",exact:true}).click();await expect(page.getByRole("tab",{name:"SOUL.md",exact:true})).toHaveCount(0);expect((await read()).content).toBe("主区资料与设置读取同一版本。");
  if(await section(page).count())await section(page).getByRole("button",{name:"返回 Bot 设置",exact:true}).click();else await page.getByRole("button",{name:"Bot 设置",exact:true}).click();await open(page,"memory");await page.getByRole("button",{name:"作为文件打开",exact:true}).click();await expect(page.getByRole("tab",{name:"MEMORY.md",exact:true})).toBeVisible();const memory=page.locator(".bot-workspace-document:not([hidden])").getByRole("textbox");await memory.fill("- 标签关闭前保存的记忆。");await page.getByRole("button",{name:"关闭预览 MEMORY.md",exact:true}).click();await expect(page.getByRole("tab",{name:"MEMORY.md",exact:true})).toHaveCount(0);expect((await read("MEMORY.md")).content).toBe("- 标签关闭前保存的记忆。");
 });

 test("Unicode主题笔记与长文稿保持固定分页，浅暗窄窗不溢出",async({page},info)=>{
  await open(page,"memory");await page.getByRole("button",{name:"新建主题笔记",exact:true}).click();const name=page.getByRole("textbox",{name:"主题名称",exact:true});await name.fill("对白与人物");await name.dispatchEvent("keydown",{key:"Enter",code:"Enter",keyCode:229,isComposing:true,bubbles:true,cancelable:true});await expect(name).toBeVisible();await expect(page.getByRole("textbox",{name:"主题笔记文稿",exact:true})).toHaveCount(0);await page.getByRole("button",{name:"打开",exact:true}).click();const input=page.getByRole("textbox",{name:"主题笔记文稿",exact:true});await expect(input).toBeVisible();const text=("中文🌿 é 主题资料\n").repeat(950);await input.fill(text);await page.getByRole("button",{name:"返回记忆",exact:true}).click();expect((await read("memory/对白与人物.md")).content.length).toBeLessThan(text.length);
  await page.getByRole("button",{name:"对白与人物",exact:true}).click();await expect(page.locator(".bot-home-preview")).toContainText("主题资料");await page.getByRole("tab",{name:"编辑",exact:true}).click();await expect(input).toHaveValue(text);
  for(const appearance of ["light","dark"]){await page.evaluate(appearance=>(window as any).sessionFixture.theme(appearance),appearance);await page.setViewportSize({width:360,height:800});if(surface==="inspector"&&appearance==="light"){await expect(page.locator(".bot-workspace")).toHaveAttribute("data-inspector-open","false");const backdrop=page.getByRole("button",{name:"关闭会话导航",exact:true});if(await backdrop.isVisible())await page.getByRole("button",{name:"折叠左侧栏",exact:true}).click();await page.getByRole("button",{name:"切换 Bot 详情",exact:true}).click();await open(page,"memory");await page.getByRole("button",{name:"对白与人物",exact:true}).click();}const overflow=await section(page).evaluate(element=>element.scrollWidth-element.clientWidth);expect(overflow).toBeLessThanOrEqual(1);await section(page).screenshot({path:info.outputPath("topic-"+appearance+"-360.png")});}
  await page.setViewportSize({width:1280,height:850});await page.getByRole("button",{name:"返回记忆",exact:true}).click();await page.getByRole("button",{name:"归档主题 memory/对白与人物.md",exact:true}).click();await expect(page.getByRole("button",{name:"对白与人物",exact:true})).toHaveCount(0);expect((await read("memory/对白与人物.md")).archived).toBe(true);
 });

 test("原子整理丢回执沿原键恢复，历史展开整组且撤销保留后来记忆",async({page},info)=>{
  await save("MEMORY.md","# 笔记\n- 原人物姓名\n- 原对白语气\n");await save("memory/人物.md","# 人物\n- 原主题笔记\n");
  const catalog=await request({method:"home_list",bot_id:bot.bot_ref.bot_id}),memory=await read("MEMORY.md"),topic=await read("memory/人物.md");
  const input={method:"memory_apply",expected_ref:catalog.bot_ref,expected_home_revision:catalog.home_revision,changes:[{expected_file_ref:memory.file_ref,content:"# 笔记\n- 原对白语气\n"},{expected_file_ref:topic.file_ref,content:"# 人物\n- 原主题笔记\n- 原人物姓名\n"}],operation_key:"memory-group"};
  host.loseHomeReceipt();const failed=await page.evaluate(async input=>{try{return await (window as any).hetuDesktop.settings("bots",input);}catch(error){return {error:String(error)};}},input);expect(failed.error).toContain("待核对");
  await open(page,"memory");await expect(page.locator(".bot-home-recovery")).toBeVisible();await page.getByRole("button",{name:"查询原资料操作",exact:true}).click();await expect(page.locator(".bot-home-recovery")).toHaveCount(0);expect(host.calls.filter(row=>row.method==="settings"&&row.args[1]?.method==="memory_apply")).toHaveLength(1);
  const quick=page.getByRole("textbox",{name:"添加记忆",exact:true});await quick.fill("后来独立保存的记忆。");await quick.press("Enter");await expect(quick).toHaveValue("");await page.getByRole("tab",{name:"历史",exact:true}).click();
  const group=page.locator(".bot-memory-history > li").filter({hasText:"整理记忆"});await expect(group).toHaveCount(1);await group.locator("summary").click();await expect(group.locator("code")).toHaveText(["MEMORY.md","memory/人物.md"]);await expect(group).toContainText("原人物姓名");
  for(const appearance of ["light","dark"]){await page.evaluate(appearance=>(window as any).sessionFixture.theme(appearance),appearance);await section(page).screenshot({path:info.outputPath("memory-group-"+appearance+".png")});expect(await section(page).evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);}
  await group.getByRole("button",{name:"撤销",exact:true}).click();await expect.poll(async()=>(await read("MEMORY.md")).content).toContain("原人物姓名");expect((await read("MEMORY.md")).content).toContain("后来独立保存的记忆");expect((await read("memory/人物.md")).content).toBe("# 人物\n- 原主题笔记\n");await expect(group.getByRole("button",{name:"撤销",exact:true})).toBeDisabled();
 });
});
