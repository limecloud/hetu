import {test,expect,type Page} from "@playwright/test";
import {mkdir,writeFile,readFile,realpath} from "node:fs/promises";
import path from "node:path";
import {createHash} from "node:crypto";
import {connectSessionWorkspacePage,sessionWorkspaceHost} from "./session-workspace-host.ts";
import {botRecordDigest} from "../../src/main/agent/bot-tools.ts";
let host:Awaited<ReturnType<typeof sessionWorkspaceHost>>,bot:any,skillFile:string;
const errors=new WeakMap<Page,string[]>();
const request=async(input:Record<string,unknown>)=>{const value=await host.botRequest(input);expect(value.status,value.error?.message).toBe("succeeded");return value.data;};
const settings=(page:Page,input:any)=>page.evaluate(input=>window.hetuDesktop.settings("bots",input),input);
test.beforeEach(async({page})=>{
 host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"普通会话"},false,true);
 const messages:string[]=[];errors.set(page,messages);page.on("pageerror",error=>messages.push(error.message));
 bot=await request({method:"create",config:{name:"技能来源助手",purpose:"固定方法与来源，不发送模型。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol"}},operation_key:"skills-bot"});
 const folder=path.join(host.folder,"作品/.agents/skills/reference");await mkdir(folder,{recursive:true});skillFile=path.join(folder,"SKILL.md");await writeFile(skillFile,"---\nname: declared-reference\ndescription: 来自实际SKILL.md的方法\n---\n固定方法正文\n");
 await connectSessionWorkspacePage(page,host,{view:"settings"});await page.getByRole("tab",{name:"Bots",exact:true}).click();await page.locator(".bots-settings-row").filter({hasText:"技能来源助手"}).click();await page.locator('[data-bot-field="skills"]').click();await expect(page.getByRole("button",{name:"关联项目",exact:true})).toBeEnabled();
});
test.afterEach(async({page},info)=>{if(host)await writeFile(info.outputPath("fixture.json"),JSON.stringify({folder:host.folder,collaboration:host.collaboration},null,2)+"\n");if(info.status!==info.expectedStatus)await page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});await page.close();await host.close();expect(errors.get(page)).toEqual([]);});
const open=async(page:Page)=>{await page.getByRole("button",{name:"关联项目",exact:true}).click();const picker=page.getByRole("dialog",{name:"关联技能项目",exact:true});await expect(picker.getByRole("checkbox")).toHaveCount(1);return picker;};
test("项目搜索多选就地保存真实来源，重开和移除不改变作品或创建聊天",async({page},info)=>{
 test.setTimeout(60000);
 const original=await readFile(skillFile),before=await request({method:"sessions",bot_id:bot.bot_ref.bot_id}),picker=await open(page);await expect(picker.getByRole("searchbox")).toBeFocused();await picker.getByRole("searchbox").fill("没有这个项目");await expect(picker.getByRole("checkbox")).toHaveCount(0);await picker.getByRole("searchbox").fill("隔离小说");const choice=picker.getByRole("checkbox");await expect(choice).toBeVisible();await choice.check();await expect(choice).toBeChecked();await expect(choice).toBeEnabled();
 await picker.getByRole("searchbox").press("Escape");await expect(picker).toHaveCount(0);await expect(page.getByRole("button",{name:"关联项目",exact:true})).toBeFocused();const source=page.locator(".bot-skill-source-row");await source.locator("summary").click();await expect(source).toContainText("declared-reference");await expect(source).toContainText("来自实际SKILL.md的方法");
 for(const theme of ["light","dark"]){await page.evaluate(theme=>(window as any).sessionFixture.theme(theme),theme);for(const width of [1280,360]){await page.setViewportSize({width,height:800});await open(page);const popup=page.getByRole("dialog",{name:"关联技能项目",exact:true});const rect=await popup.boundingBox();expect(rect!.x).toBeGreaterThanOrEqual(0);expect(rect!.x+rect!.width).toBeLessThanOrEqual(width);await popup.screenshot({path:info.outputPath("projects-"+theme+"-"+width+".png")});await popup.getByRole("searchbox").press("Escape");}}
 const saved=await request({method:"skills_list",bot_id:bot.bot_ref.bot_id});expect(saved.skills_ref.revision).toBe(2);expect(saved.bot_ref).toEqual(bot.bot_ref);expect(saved.sources[0].root).toBeUndefined();await page.reload();await page.getByRole("tab",{name:"Bots",exact:true}).click();await page.locator(".bots-settings-row").filter({hasText:"技能来源助手"}).click();await page.locator('[data-bot-field="skills"]').click();const restored=page.locator(".bot-skill-source-row");await restored.locator("summary").click();await restored.getByRole("button",{name:"移除技能来源 隔离小说",exact:true}).click();await expect(restored).toHaveCount(0);expect((await request({method:"skills_list",bot_id:bot.bot_ref.bot_id})).sources).toEqual([]);expect(await readFile(skillFile)).toEqual(original);expect((await request({method:"sessions",bot_id:bot.bot_ref.bot_id})).total).toBe(before.total);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
});
test("自身固定包从真实声明展示，公共来源不回传项目路径",async({page})=>{
 const catalog=await request({method:"skills_list",bot_id:bot.bot_ref.bot_id}),content=Buffer.from("---\nname: own-method\ndescription: 自身固定技能\n---\n固定内容\n"),hash=createHash("sha256").update(content).digest("hex"),files={"skills/own/SKILL.md":hash};
 await request({method:"skills_put",expected_ref:bot.bot_ref,expected_skills_ref:catalog.skills_ref,source_id:"own-methods",label:"自身方法",files:[{path:"skills/own/SKILL.md",sha256:hash,base64:content.toString("base64")}],package_sha256:botRecordDigest(files),operation_key:"own-install"});
 await page.keyboard.press("Escape");await page.locator('[data-bot-field="skills"]').click();const source=page.locator(".bot-skill-source-row").filter({hasText:"自身方法"});await source.locator("summary").click();await expect(source).toContainText("own-method");await expect(source).toContainText("自身固定技能");
 const summary=source.locator("summary");
 for(const reducedMotion of ["no-preference","reduce"] as const){
  await page.emulateMedia({reducedMotion});
  const duration=await source.evaluate(node=>getComputedStyle(node,"::details-content").transitionDuration);
  expect(duration).toBe(reducedMotion==="reduce"?"0s":"0.2s, 0.18s, 0.2s");
  await summary.press("Enter");await summary.press("Space");await summary.press("Enter");
  await expect(summary).toBeFocused();await expect(source).not.toHaveAttribute("open","");
  await page.keyboard.press("Tab");
  expect(await source.evaluate(node=>node.contains(document.activeElement))).toBe(false);
  await summary.press("Enter");await expect(source).toHaveAttribute("open","");
 }
 const visible=await settings(page,{method:"skills_view",bot_id:bot.bot_ref.bot_id});
 const folder=visible.sources[0].skills_dir;
 await expect(source.locator(".bot-skill-source-path")).toHaveText(folder);
 await source.getByRole("button",{name:"打开文件夹"}).click();
 const openedFolder=await realpath(folder);
 await expect.poll(()=>host.openedSkillFolders).toEqual([openedFolder]);
 const publicView=await request({method:"skills_list",bot_id:bot.bot_ref.bot_id});
 expect(publicView.sources[0].package_id).toBeUndefined();
 expect(publicView.sources[0].skills_dir).toBeUndefined();
 await source.getByRole("button",{name:"移除技能来源 自身方法",exact:true}).click();await expect(source).toHaveCount(0);
});

test("项目技能文件夹使用当前来源，拒绝陈旧目录和传入路径",async({page})=>{
 const folder=path.dirname(path.dirname(skillFile));
 await Promise.all(Array.from({length:6},async(_,index)=>{
  const name="sample-skill-"+index,directory=path.join(folder,name);
  await mkdir(directory,{recursive:true});
  await writeFile(path.join(directory,"SKILL.md"),"---\nname: "+name+"\ndescription: 隔离项目技能\n---\n");
 }));
 const picker=await open(page);
 await picker.getByRole("checkbox").check();
 await expect(picker.getByRole("checkbox")).toBeEnabled();
 await picker.getByRole("searchbox").press("Escape");
 const source=page.locator(".bot-skill-source-row").filter({hasText:"隔离小说"});
 await source.locator("summary").click();
 const skills=source.getByRole("listitem");
 await expect(skills).toHaveCount(5);
 await source.getByRole("button",{name:"显示其余 2 项"}).press("Enter");
 await expect(skills).toHaveCount(7);
 await expect(skills.nth(5)).toBeFocused();
 const button=source.getByRole("button",{name:"打开文件夹"});
 const openedFolder=await realpath(folder);
 await expect(source.locator(".bot-skill-source-path")).toHaveText(folder);
 await button.press("Enter");
 await expect.poll(()=>host.openedSkillFolders).toEqual([openedFolder]);
 const {skills_ref,inventory_sha256,sources}=await settings(page,{method:"skills_view",bot_id:bot.bot_ref.bot_id});
 const input={method:"skills_open_folder",bot_id:bot.bot_ref.bot_id,source_id:sources[0].source_id,
  expected_skills_ref:skills_ref,expected_inventory_sha256:inventory_sha256};
 await expect(settings(page,{...input,path:folder})).rejects.toThrow(/确切Bot/);
 await writeFile(skillFile,"---\nname: declared-reference\ndescription: 已修改的技能\n---\n修改后的正文\n");
 await button.click();
 await expect(page.getByRole("alert")).toContainText("技能来源已变化");
 expect(host.openedSkillFolders).toEqual([openedFolder]);
});
test("项目保存丢回执后仅查询原键恢复，不重复选择或回传私密路径",async({page})=>{
 const picker=await open(page);host.loseSkillReceipt();await picker.getByRole("checkbox").check();const recovery=page.locator(".bot-own-skills .bot-tool-recovery");await expect(recovery).toContainText("原技能来源操作结果待核对");const pending=await settings(page,{method:"skills_pending"});expect(Object.keys(pending).sort()).toEqual(["bot_id","operation_key"]);await picker.getByRole("searchbox").press("Escape");await recovery.getByRole("button",{name:"继续原技能来源操作",exact:true}).click();await expect(recovery).toHaveCount(0);expect((await request({method:"skills_list",bot_id:bot.bot_ref.bot_id})).skills_ref.revision).toBe(2);expect(host.calls.filter(row=>row.method==="settings"&&row.args[1]?.method==="skills_project_put")).toHaveLength(1);
});

test("来源目录CAS冲突撤回勾选，显式重读后保留新来源再选择",async({page})=>{
 const catalog=await request({method:"skills_list",bot_id:bot.bot_ref.bot_id}),content=Buffer.from("---\nname: concurrent-method\ndescription: 并发保存的方法\n---\n固定内容\n"),sha=createHash("sha256").update(content).digest("hex");
 await request({method:"skills_put",expected_ref:bot.bot_ref,expected_skills_ref:catalog.skills_ref,source_id:"concurrent",label:"另一入口已保存",files:[{path:"skills/concurrent/SKILL.md",sha256:sha,base64:content.toString("base64")}],package_sha256:botRecordDigest({"skills/concurrent/SKILL.md":sha}),operation_key:"concurrent-install"});
 const picker=await open(page);await picker.getByRole("checkbox").check();await expect(page.locator(".bot-own-skills").getByRole("alert")).toContainText("技能来源已变化");await expect(picker.getByRole("checkbox")).not.toBeChecked();expect((await request({method:"skills_list",bot_id:bot.bot_ref.bot_id})).sources.map((row:any)=>row.source_id)).toEqual(["concurrent"]);
 await picker.getByRole("searchbox").press("Escape");await page.getByRole("button",{name:"重新读取技能来源",exact:true}).click();await expect(page.locator(".bot-skill-source-row")).toContainText("另一入口已保存");const fresh=await open(page);await fresh.getByRole("searchbox").press("ArrowDown");await expect(fresh.getByRole("checkbox")).toBeFocused();await fresh.getByRole("checkbox").press("Space");await expect(fresh.getByRole("checkbox")).toBeChecked();await expect(fresh.getByRole("checkbox")).toBeEnabled();await expect(fresh.getByRole("checkbox")).toBeFocused();expect((await request({method:"skills_list",bot_id:bot.bot_ref.bot_id})).sources).toHaveLength(2);
});

test("OpenCode 终端 Bot 在设置关联项目，沿原配置保存且不启动聊天",async({page})=>{
 const terminalBot=await request({method:"create",config:{name:"OpenCode 终端助手",purpose:"核对项目技能。",
  execution:{provider_id:"opencode",surface:"tui",model_id:"fixture/test"}},operation_key:"opencode-terminal-skill-bot"});
 const botId=terminalBot.bot_ref.bot_id;
 await page.reload();
 await page.getByRole("tab",{name:"Bots",exact:true}).click();
 await page.locator(".bots-settings-row").filter({hasText:"OpenCode 终端助手"}).click();
 await page.locator('[data-bot-field="skills"]').click();
 await expect(page.getByText("支持技能路径的版本在下次启动时加载。")).toBeVisible();
 const picker=await open(page);
 await picker.getByRole("checkbox").check();
 await expect(picker.getByRole("checkbox")).toBeEnabled();
 const catalog=await request({method:"skills_list",bot_id:botId});
 expect(catalog.supported).toBe(true);
 expect(catalog.sources).toHaveLength(1);
 expect(catalog.bot_ref).toEqual(terminalBot.bot_ref);
 expect((await request({method:"sessions",bot_id:botId})).total).toBe(0);
 expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
});

test("项目重开等待新目录，迟到回包不复用旧选项或抢走选择焦点",async({page})=>{
 const first=await open(page);await first.getByRole("searchbox").press("Escape");host.delaySkillProjects();
 try{
  await page.getByRole("button",{name:"关联项目",exact:true}).click();await expect.poll(()=>host.skillProjectsPending()).toBe(true);
  const picker=page.getByRole("dialog",{name:"关联技能项目",exact:true});await expect(picker.getByRole("checkbox")).toHaveCount(0);await expect(picker.getByRole("searchbox")).toBeFocused();
 }finally{host.releaseSkillProjects();}
 const picker=page.getByRole("dialog",{name:"关联技能项目",exact:true});await expect(picker.getByRole("checkbox")).toBeEnabled();await picker.getByRole("searchbox").press("ArrowDown");await expect(picker.getByRole("checkbox")).toBeFocused();await picker.getByRole("checkbox").press("Space");await expect(picker.getByRole("checkbox")).toBeChecked();await expect(picker.getByRole("checkbox")).toBeEnabled();await expect(picker.getByRole("checkbox")).toBeFocused();
});
