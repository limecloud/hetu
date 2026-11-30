import {test,expect,type Page} from "@playwright/test";
import {readFile,writeFile} from "node:fs/promises";
import path from "node:path";
import {connectSessionWorkspacePage,sessionWorkspaceHost} from "./session-workspace-host.ts";

for(const surface of ["gui","tui"] as const)test.describe(surface,()=>{
 let host:Awaited<ReturnType<typeof sessionWorkspaceHost>>,bot:any,original:any;
 const errors=new WeakMap<Page,string[]>();
 const request=async(input:Record<string,unknown>)=>{const value=await host.botRequest(input);expect(value.status,value.error?.message).toBe("succeeded");return value.data;};
 const read=()=>request({method:"session_read",session_id:original.session_id,format:"conversation"});
 test.beforeEach(async({page})=>{
  host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"普通聊天"},false,true);
  const messages:string[]=[];errors.set(page,messages);page.on("pageerror",error=>messages.push(error.message));
  await page.addInitScript(()=>{const events:any[]=[];(window as any).resourceFocusLog=events;document.addEventListener("focusin",event=>{const node=event.target as HTMLElement;events.push({at:performance.now(),tag:node.tagName,class:node.className,label:node.getAttribute("aria-label"),field:node.dataset.botField});});});
  await writeFile(path.join(host.folder,"control.json"),JSON.stringify({
   skills:Array.from({length:70},(_,index)=>({name:"source-"+index,path:"/fixed-skills/source-"+index+"/SKILL.md",description:"来自原聊天的技能 "+index,enabled:true})),
   mcp_servers:{references:{command:"private-fixture-command",env:{PRIVATE_TOKEN:"private-fixture-secret"}}},
   mcp_entries:[{name:"references",authStatus:"unsupported",runtimeStatus:"connected",tools:{lookup:{name:"lookup",inputSchema:{private:"private-fixture-schema"}}}}],
  }));
  bot=await request({method:"create",config:{name:"目录助手",purpose:"核对原始目录，不发送模型。",permission_mode:"ask",execution:{provider_id:"codex",surface,model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"resources-bot"});
  const created=(await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"resources-home"})).result;
  original=(await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"resources-start"})).result;
  if(surface==="tui")await expect.poll(async()=>(await read()).terminal_connected).toBe(true);
  await connectSessionWorkspacePage(page,host);
 });
 test.afterEach(async({page},info)=>{
  if(host){await writeFile(info.outputPath("fixture.json"),JSON.stringify({folder:host.folder,collaboration:host.collaboration},null,2)+"\n");await writeFile(info.outputPath("calls.json"),JSON.stringify(host.calls,null,2)+"\n");}
  if(info.status!==info.expectedStatus){await writeFile(info.outputPath("focus.json"),JSON.stringify(await page.evaluate(()=>(window as any).resourceFocusLog),null,2)+"\n").catch(()=>{});await page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});}
  await page.close();await host.close();expect(errors.get(page)).toEqual([]);
 });

 test("侧栏及全局设置读取原工具与技能分页，默认引擎变化不替换来源",async({page},info)=>{
  const descriptor=path.join(host.collaboration,"bots/sessions",original.session_id+".json"),before=await readFile(descriptor),wireStart=(await host.wire()).length;
  const tools=await request({method:"resources",bot_id:bot.bot_ref.bot_id,kind:"tools"});expect(tools.status).toBe("ready");expect(tools.tools).toEqual([{name:"references",environment_id:null,source:"user",status:"connected",tool_count:1}]);
  expect(JSON.stringify(tools)).not.toMatch(/private-fixture|can_toggle|inputSchema|command|PRIVATE_TOKEN/);
  const first=await request({method:"resources",bot_id:bot.bot_ref.bot_id,kind:"skills",limit:16});expect(first.skills).toHaveLength(16);expect(first.total).toBe(70);
  const changed=await request({method:"update",expected_ref:bot.bot_ref,patch:{execution:{provider_id:"claude-code",surface:"gui",model_id:"new-default"}},operation_key:"resources-default"});
  const next=await request({method:"resources",bot_id:bot.bot_ref.bot_id,kind:"skills",offset:first.next_offset,limit:16,catalog_revision:first.catalog_revision,expected_session_id:first.session_id,expected_generation:first.generation});expect(next.skills).toHaveLength(16);expect(next.bot_ref).toEqual(changed.bot_ref);expect(next.chat_bot_ref).toEqual(bot.bot_ref);expect(next.provider_id).toBe("codex");
  const stale=await host.botRequest({method:"resources",bot_id:bot.bot_ref.bot_id,kind:"skills",offset:first.next_offset,catalog_revision:first.catalog_revision,expected_session_id:first.session_id,expected_generation:first.generation+1});expect(stale.status).not.toBe("succeeded");
  const catalogWire=(await host.wire()).slice(wireStart);expect(catalogWire.filter(row=>["turn/start","thread/start","thread/resume"].includes(row.method))).toHaveLength(0);
  await page.locator(".external-bot-row").click();const bots=page.getByRole("region",{name:"Bots",exact:true});await bots.getByRole("button",{name:"Bot 设置",exact:true}).click();await bots.locator('[data-bot-field="tools"]').click();
  const toolsPage=bots.getByRole("region",{name:"Bot 工具",exact:true});await expect(toolsPage).toHaveAttribute("aria-busy","false");await toolsPage.locator("summary").click();await expect(toolsPage).toContainText("references");await expect(toolsPage).toContainText("来自此主聊天的 Codex");
  await page.keyboard.press("Escape");await expect(bots.locator('[data-bot-field="tools"]')).toBeFocused();await bots.locator('[data-bot-field="skills"]').click();const skills=bots.getByRole("region",{name:"Bot 技能",exact:true});await expect(skills).toHaveAttribute("aria-busy","false");await skills.locator("summary").click();await expect(skills.getByRole("listitem")).toHaveCount(64);await skills.getByRole("button",{name:"读取更多技能"}).click();await expect(skills.getByRole("listitem")).toHaveCount(70);
  await skills.getByRole("listitem").last().scrollIntoViewIfNeeded();await expect(bots.getByRole("navigation",{name:"Bot 设置路径",exact:true})).toBeInViewport();
  for(const theme of ["light","dark"]){await page.evaluate(theme=>(window as any).sessionFixture.theme(theme),theme);await page.setViewportSize({width:1280,height:850});await bots.screenshot({path:info.outputPath(`resources-${theme}.png`)});}
  await page.goto(host.url+"?view=settings");await page.getByRole("tab",{name:"Bots",exact:true}).click();await page.locator(".bots-settings-row").filter({hasText:"目录助手"}).click();await page.locator('[data-bot-field="skills"]').click();const global=page.getByRole("region",{name:"Bot 技能",exact:true});await expect(global).toHaveAttribute("aria-busy","false");await global.locator("summary").click();await expect(global.getByRole("listitem")).toHaveCount(64);await expect(global).toContainText("来自此主聊天的 Codex");
  expect(await readFile(descriptor)).toEqual(before);const after=await read();expect(after.thread_id).toBe(original.thread_id);expect(after.bot_context).toEqual(original.bot_context);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 });

 test("未创建和停止分别回读，旧宿主不声明TUI技能时保留原服务",async({page})=>{
  const empty=await request({method:"create",config:{name:"尚无聊天",purpose:"不因查看目录创建聊天。",execution:{provider_id:"codex",surface,model_id:"gpt-6.1-sol"}},operation_key:"empty-bot"});
  const before=(await request({method:"sessions",bot_id:empty.bot_ref.bot_id})).total;
  expect((await request({method:"resources",bot_id:empty.bot_ref.bot_id,kind:"tools"})).status).toBe("no-chat");
  await page.goto(host.url+"?view=settings");await page.getByRole("tab",{name:"Bots",exact:true}).click();await page.locator(".bots-settings-row").filter({hasText:"尚无聊天"}).click();await page.locator('[data-bot-field="tools"]').click();await expect(page.getByRole("region",{name:"Bot 工具",exact:true})).toContainText("还没有主聊天");expect((await request({method:"sessions",bot_id:empty.bot_ref.bot_id})).total).toBe(before);
  const recordFile=path.join(host.collaboration,"sessions/generic/instance.json"),instance=JSON.parse(await readFile(recordFile,"utf8"));
  if(surface==="tui"){
   const legacy={...instance};delete legacy.capabilities;await writeFile(recordFile,JSON.stringify(legacy));
   expect((await request({method:"resources",bot_id:bot.bot_ref.bot_id,kind:"skills"})).status).toBe("unsupported");
   expect(JSON.parse(await readFile(recordFile,"utf8")).pid).toBe(instance.pid);await writeFile(recordFile,JSON.stringify(instance));
  }
  await request({method:"session_stop",session_id:original.session_id,generation:original.generation,operation_key:"resources-stop"});
  const beforeWire=(await host.wire()).length;expect((await request({method:"resources",bot_id:bot.bot_ref.bot_id,kind:"skills"})).status).toBe("not-connected");expect((await request({method:"resources",bot_id:bot.bot_ref.bot_id,kind:"tools"})).status).toBe("ready");
  expect((await host.wire()).slice(beforeWire).filter(row=>["turn/start","thread/start","thread/resume"].includes(row.method))).toHaveLength(0);expect((await read()).state).toBe("stopped");expect(JSON.parse(await readFile(recordFile,"utf8")).pid).toBe(instance.pid);
 });

 if(surface==="gui")test("慢原生技能读取期间，新Bot目录和配置仍经过真实Core完成",async({page})=>{
  const empty=await request({method:"create",config:{name:"新Bot目录",purpose:"与原目录独立。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol"}},operation_key:"resources-lane-bot"});
  const file=path.join(host.folder,"control.json"),control=JSON.parse(await readFile(file,"utf8"));await writeFile(file,JSON.stringify({...control,skill_delay_ms:5000}));
  const before=(await host.wire()).filter(row=>row.method==="skills/list").length;
  await page.evaluate(botId=>{const value=window as any;value.slowCatalogDone=false;value.slowCatalog=window.hetuDesktop.settings("bots",{method:"resources",bot_id:botId,kind:"skills"}).then(result=>{value.slowCatalogDone=true;return result;});},bot.bot_ref.bot_id);
  await expect.poll(async()=>(await host.wire()).filter(row=>row.method==="skills/list").length).toBeGreaterThan(before);
  const result=await page.evaluate(botId=>window.hetuDesktop.settings("bots",{method:"resources",bot_id:botId,kind:"tools"}),empty.bot_ref.bot_id);expect(result.status).toBe("no-chat");
  const changed=await page.evaluate(expected_ref=>window.hetuDesktop.settings("bots",{method:"update",expected_ref,patch:{name:"目录等待时已保存"},operation_key:"during-catalog-read"}),empty.bot_ref);expect(changed.state).toBe("succeeded");
  expect(await page.evaluate(()=>(window as any).slowCatalogDone)).toBe(false);
  expect((await page.evaluate(()=>(window as any).slowCatalog)).status).toBe("ready");expect((await request({method:"get",bot_id:empty.bot_ref.bot_id})).bot.config.name).toBe("目录等待时已保存");expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 });
});
