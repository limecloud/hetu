import {test,expect,type Page} from "@playwright/test";
import {readFile,writeFile} from "node:fs/promises";
import path from "node:path";
import {connectSessionWorkspacePage,sessionWorkspaceHost} from "./session-workspace-host.ts";

let host:Awaited<ReturnType<typeof sessionWorkspaceHost>>,bot:any;
const errors=new WeakMap<Page,string[]>();
const request=async(input:Record<string,unknown>)=>{const value=await host.botRequest(input);expect(value.status,value.error?.message).toBe("succeeded");return value.data;};
const settings=(page:Page,input:any)=>page.evaluate(input=>window.hetuDesktop.settings("bots",input),input);
test.beforeEach(async({page})=>{
 host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"普通会话"},false,true);
 const messages:string[]=[];errors.set(page,messages);page.on("pageerror",error=>messages.push(error.message));
 bot=await request({method:"create",config:{name:"专属工具助手",purpose:"验证专属配置和原操作，不发送模型。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol"}},operation_key:"tools-bot"});
 await connectSessionWorkspacePage(page,host,{view:"settings"});await page.getByRole("tab",{name:"Bots",exact:true}).click();await page.locator(".bots-settings-row").filter({hasText:"专属工具助手"}).click();await page.locator('[data-bot-field="tools"]').click();await expect(page.getByRole("button",{name:"添加工具",exact:true})).toBeEnabled();
});
test.afterEach(async({page},info)=>{
 if(host)await writeFile(info.outputPath("fixture.json"),JSON.stringify({folder:host.folder,collaboration:host.collaboration},null,2)+"\n");
 if(info.status!==info.expectedStatus)await page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});
 await page.close();await host.close();expect(errors.get(page)).toEqual([]);
});
const add=async(page:Page)=>{await page.getByRole("button",{name:"添加工具",exact:true}).click();const dialog=page.getByRole("dialog",{name:"添加工具",exact:true});await dialog.getByRole("textbox",{name:"工具来源",exact:true}).fill('{"mcpServers":{"reference_reader":{"url":"http://127.0.0.1:59999/mcp","headers":{"Authorization":"private-ui-fixture"}}}}');return dialog;};

test("真实Core添加重命名移除工具，掩码保留与原Bot角色及聊天数量保持",async({page},info)=>{
 const before=await request({method:"sessions",bot_id:bot.bot_ref.bot_id});const dialog=await add(page);await dialog.getByRole("button",{name:"填写详情",exact:true}).click();await expect(dialog.getByRole("textbox",{name:"工具名称",exact:true})).toHaveValue("reference_reader");await dialog.getByRole("button",{name:"保存",exact:true}).click();await expect(dialog).toHaveCount(0);
 await expect(page.getByRole("button",{name:"添加工具",exact:true})).toBeFocused();const original=await request({method:"tools_list",bot_id:bot.bot_ref.bot_id});expect(original.tools).toHaveLength(1);expect(original.tools[0].headers).toEqual([{name:"Authorization",configured:true}]);expect(JSON.stringify(original)).not.toContain("private-ui-fixture");expect(original.bot_ref).toEqual(bot.bot_ref);
 const row=page.locator(".bot-own-tool-row").filter({hasText:"reference_reader"});await row.locator("summary").click();await row.getByRole("button",{name:"编辑",exact:true}).click();const edit=page.getByRole("dialog",{name:"编辑工具",exact:true});await expect(edit.locator('input[aria-label="请求头值 1"]')).toHaveValue("");await expect(edit.locator('input[aria-label="请求头值 1"]')).toHaveAttribute("placeholder","已配置，留空保留");
 await expect(edit.getByRole("textbox",{name:"工具名称",exact:true})).toBeEditable();await expect(edit.getByRole("textbox",{name:"工具名称",exact:true})).toBeFocused();await edit.getByRole("textbox",{name:"工具名称",exact:true}).fill("renamed_reader");const field=edit.getByRole("textbox",{name:"工具名称",exact:true});await field.dispatchEvent("compositionstart");await field.press("Enter");await expect(edit).toHaveCount(1);await field.press("Escape");await expect(edit).toHaveCount(1);await field.dispatchEvent("compositionend");
 for(const theme of ["light","dark"]){await page.evaluate(theme=>(window as any).sessionFixture.theme(theme),theme);for(const width of [1280,360]){await page.setViewportSize({width,height:800});const sizes=await edit.evaluate(element=>({overflow:element.scrollWidth-element.clientWidth,width:element.getBoundingClientRect().width,color:getComputedStyle(element).backgroundColor}));expect(sizes.overflow).toBeLessThanOrEqual(1);expect(sizes.width).toBeLessThanOrEqual(width-32);expect(sizes.color).not.toBe("rgba(0, 0, 0, 0)");await edit.screenshot({path:info.outputPath(`editor-${theme}-${width}.png`)});}}
 await edit.getByRole("button",{name:"保存",exact:true}).click();await expect(edit).toHaveCount(0);const updated=await request({method:"tools_list",bot_id:bot.bot_ref.bot_id});expect(updated.tools_ref.revision).toBe(original.tools_ref.revision+1);expect(updated.tools.map((row:any)=>row.name)).toEqual(["renamed_reader"]);expect(updated.bot_ref).toEqual(bot.bot_ref);await expect(page.getByRole("button",{name:"添加工具",exact:true})).toBeFocused();
 const stored=JSON.parse(await readFile(path.join(host.collaboration,"bots/tool-profiles",bot.bot_ref.bot_id+".json"),"utf8")),credential=JSON.parse(await readFile(path.join(host.collaboration,"bots/credentials",stored.servers[0].credential_ref+".json"),"utf8"));expect(credential.headers.Authorization).toBe("private-ui-fixture");
 const renamed=page.locator(".bot-own-tool-row").filter({hasText:"renamed_reader"});await renamed.locator("summary").click();await renamed.getByRole("button",{name:"移除工具 renamed_reader",exact:true}).click();await expect(renamed).toHaveCount(0);expect((await request({method:"tools_list",bot_id:bot.bot_ref.bot_id})).tools).toEqual([]);expect((await request({method:"sessions",bot_id:bot.bot_ref.bot_id})).total).toBe(before.total);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
});

test("目录CAS失败保留工具输入，取消后仍可返回原设置，非法粘贴不保存旧解析",async({page})=>{
 const dialog=await add(page);await dialog.getByRole("textbox",{name:"工具来源",exact:true}).fill('{"mcpServers":');await expect(dialog.getByRole("button",{name:"保存",exact:true})).toBeDisabled();expect((await request({method:"tools_list",bot_id:bot.bot_ref.bot_id})).tools).toEqual([]);
 await dialog.getByRole("textbox",{name:"工具来源",exact:true}).fill("http://127.0.0.1:5000/mcp");const prior=await request({method:"tools_list",bot_id:bot.bot_ref.bot_id});await request({method:"tools_put",expected_ref:bot.bot_ref,expected_tools_ref:prior.tools_ref,name:"other",server:{command:"node",args:[]},operation_key:"external-edit"});
 await dialog.getByRole("button",{name:"保存",exact:true}).click();await expect(dialog.getByRole("alert")).toContainText("工具已变化");await expect(dialog.getByRole("textbox",{name:"工具来源",exact:true})).toHaveValue("http://127.0.0.1:5000/mcp");expect((await request({method:"tools_list",bot_id:bot.bot_ref.bot_id})).tools.map((row:any)=>row.name)).toEqual(["other"]);
 await page.keyboard.press("Escape");await expect(dialog).toHaveCount(0);await page.getByRole("button",{name:"重新读取专属工具",exact:true}).click();await expect(page.locator(".bot-own-tool-row")).toContainText("other");await page.keyboard.press("Escape");await expect(page.locator('[data-bot-field="tools"]')).toBeFocused();
});

test("普通命令粘贴按本机平台保存精确参数和环境，Shell表达式不沿用旧配置",async({page})=>{
 const before=(await request({method:"sessions",bot_id:bot.bot_ref.bot_id})).total;
 for(const platform of ["MacIntel","Win32"]){
  await page.evaluate(platform=>Object.defineProperty(navigator,"platform",{value:platform,configurable:true}),platform);
  await page.getByRole("button",{name:"添加工具",exact:true}).click();const dialog=page.getByRole("dialog",{name:"添加工具",exact:true}),source=dialog.getByRole("textbox",{name:"工具来源",exact:true});
  const command=platform==="Win32"?String.raw`MODE="read only" "C:\Program Files\nodejs\node.exe" "C:\Projects\one two\tool.mjs" ""`:'MODE="read only" node "path with spaces/tool.mjs" ""';
  await source.fill(command);await dialog.getByRole("button",{name:"填写详情",exact:true}).click();
  const name=platform==="Win32"?"windows_reader":"posix_reader";await dialog.getByRole("textbox",{name:"工具名称",exact:true}).fill(name);
  await expect(dialog.getByRole("textbox",{name:"工具参数 2",exact:true})).toHaveValue("");await expect(dialog.locator('input[aria-label="环境变量名称 1"]')).toHaveValue("MODE");await expect(dialog.locator('input[aria-label="环境变量值 1"]')).toHaveValue("read only");
  await dialog.getByRole("button",{name:"保存",exact:true}).click();await expect(dialog).toHaveCount(0);
  const catalog=await settings(page,{method:"tools_list",bot_id:bot.bot_ref.bot_id}),saved=catalog.tools.find((row:any)=>row.name===name);expect(saved.command).toBe(platform==="Win32"?String.raw`C:\Program Files\nodejs\node.exe`:"node");expect(saved.args).toEqual([platform==="Win32"?String.raw`C:\Projects\one two\tool.mjs`:"path with spaces/tool.mjs",""]);expect(saved.env).toEqual([{name:"MODE",configured:true}]);expect(JSON.stringify(catalog)).not.toContain("read only");
  const publicView=await request({method:"tools_list",bot_id:bot.bot_ref.bot_id});expect(publicView.tools.find((row:any)=>row.name===name)).not.toHaveProperty("command");expect(JSON.stringify(publicView)).not.toContain("read only");
 }
 await page.getByRole("button",{name:"添加工具",exact:true}).click();const dialog=page.getByRole("dialog",{name:"添加工具",exact:true}),source=dialog.getByRole("textbox",{name:"工具来源",exact:true});await source.fill("https://mcp.notion.com/mcp");await expect(dialog.getByRole("button",{name:"保存",exact:true})).toBeEnabled();
 for(const invalid of ['node first | node second','node "$(printf proof)"','node first\nnode second']){await source.fill(invalid);await expect(dialog.getByRole("alert")).toContainText("Shell表达式");await expect(dialog.getByRole("button",{name:"保存",exact:true})).toBeDisabled();await expect(source).toHaveValue(invalid);}
 await page.keyboard.press("Escape");expect((await request({method:"tools_list",bot_id:bot.bot_ref.bot_id})).tools).toHaveLength(2);expect((await request({method:"sessions",bot_id:bot.bot_ref.bot_id})).total).toBe(before);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
});

test("工具写入丢回执后在原弹层查询恢复，不重发私密配置",async({page})=>{
 const dialog=await add(page);host.loseToolReceipt();await dialog.getByRole("button",{name:"保存",exact:true}).click();await expect(dialog.getByRole("button",{name:"保存",exact:true})).toBeDisabled();await expect(dialog.getByRole("status")).toContainText("原工具操作结果待核对");
 const pending=await settings(page,{method:"tools_pending"});expect(Object.keys(pending).sort()).toEqual(["bot_id","operation_key"]);expect(JSON.stringify(pending)).not.toContain("private-ui-fixture");
 await dialog.getByRole("button",{name:"查询原工具操作",exact:true}).click();await expect(dialog).toHaveCount(0);await expect(page.locator(".bot-own-tool-row")).toHaveCount(1);expect((await request({method:"tools_list",bot_id:bot.bot_ref.bot_id})).tools_ref.revision).toBe(2);expect(await settings(page,{method:"tools_pending"})).toBe(null);
 expect(host.calls.filter(row=>row.method==="settings"&&row.args[1]?.method==="tools_put")).toHaveLength(1);
});

test("手动详情再次粘贴先取舍，保留与替换各自精确参数和私密字段",async({page},info)=>{
 const dialog=await add(page),source=dialog.getByRole("textbox",{name:"工具来源",exact:true});await dialog.getByRole("button",{name:"填写详情",exact:true}).click();
 await dialog.getByRole("textbox",{name:"工具名称",exact:true}).fill("manual_reader");await dialog.getByRole("textbox",{name:"工具服务器URL",exact:true}).fill("http://127.0.0.1:5100/original");expect(await source.inputValue()).toBe("");
 await source.fill("https://replacement.test/mcp");await expect(dialog.getByRole("button",{name:"保存",exact:true})).toBeDisabled();await expect(dialog.getByRole("textbox",{name:"工具名称",exact:true})).toHaveValue("manual_reader");await expect(dialog.getByRole("textbox",{name:"工具服务器URL",exact:true})).toHaveValue("http://127.0.0.1:5100/original");await expect(dialog.locator('input[aria-label="请求头值 1"]')).toHaveValue("private-ui-fixture");
 await page.setViewportSize({width:360,height:800});await dialog.screenshot({path:info.outputPath("paste-decision-narrow.png")});await dialog.getByRole("button",{name:"保留我的详情",exact:true}).click();await expect(source).toHaveValue("");await expect(dialog.getByRole("button",{name:"保存",exact:true})).toBeEnabled();
 await source.fill("{invalid");await dialog.getByRole("button",{name:"使用粘贴内容",exact:true}).click();await expect(dialog.getByRole("alert")).toContainText("有效JSON");await expect(dialog.getByRole("textbox",{name:"工具名称",exact:true})).toHaveValue("");await expect(dialog.getByRole("button",{name:"保存",exact:true})).toBeDisabled();
 const args=["tool.mjs","","two words",String.raw`C:\fixtures\one two`,"a\"b"];
 await source.fill(JSON.stringify({mcpServers:{local_reader:{command:"node",args,env:{TOKEN:"private-local-value"}}}}));
 await expect(dialog.getByRole("textbox",{name:"工具参数 2",exact:true})).toHaveValue("");await expect(dialog.getByRole("textbox",{name:"工具参数 4",exact:true})).toHaveValue(args[3]);
 await dialog.getByRole("textbox",{name:"工具参数 3",exact:true}).fill("manual words");await source.fill("https://ignored.test/mcp");await dialog.getByRole("button",{name:"保留我的详情",exact:true}).click();await expect(dialog.getByRole("textbox",{name:"工具参数 3",exact:true})).toHaveValue("manual words");
 await dialog.getByRole("button",{name:"移除参数 1",exact:true}).click();await dialog.getByRole("button",{name:"添加参数",exact:true}).click();await expect(dialog.getByRole("textbox",{name:"工具参数 5",exact:true})).toHaveValue("");
 const exact=["","manual words",args[3],args[4],""];await dialog.getByRole("button",{name:"保存",exact:true}).click();await expect(dialog).toHaveCount(0);
 const stored=JSON.parse(await readFile(path.join(host.collaboration,"bots/tool-profiles",bot.bot_ref.bot_id+".json"),"utf8"));expect(stored.servers[0].name).toBe("local_reader");expect(stored.servers[0].args).toEqual(exact);const credential=JSON.parse(await readFile(path.join(host.collaboration,"bots/credentials",stored.servers[0].credential_ref+".json"),"utf8"));expect(credential.env).toEqual({TOKEN:"private-local-value"});expect(credential.headers).toEqual({});expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
});

test("重名建议不覆盖另一工具，精确参数和目标变更就地阻止错误保存",async({page})=>{
 const original=await add(page);await original.getByRole("button",{name:"保存",exact:true}).click();await expect(original).toHaveCount(0);
 const dialog=await add(page);await expect(dialog.getByRole("alert")).toContainText("名称已被");await expect(dialog.getByRole("button",{name:"保存",exact:true})).toBeDisabled();await dialog.getByRole("button",{name:"使用名称 reference_reader-2",exact:true}).click();await expect(dialog.getByRole("textbox",{name:"工具名称",exact:true})).toHaveValue("reference_reader-2");await dialog.getByRole("button",{name:"保存",exact:true}).click();await expect(dialog).toHaveCount(0);
 const second=page.locator(".bot-own-tool-row").filter({hasText:"reference_reader-2"});await second.locator("summary").click();await second.getByRole("button",{name:"编辑",exact:true}).click();const edit=page.getByRole("dialog",{name:"编辑工具",exact:true});await edit.getByRole("textbox",{name:"工具名称",exact:true}).fill("reference_reader");await expect(edit.getByRole("button",{name:"保存",exact:true})).toBeDisabled();await edit.getByRole("button",{name:"使用名称 reference_reader-2",exact:true}).click();
 await edit.getByRole("textbox",{name:"工具服务器URL",exact:true}).fill("http://127.0.0.1:5200/changed");await expect(edit.getByRole("alert")).toContainText("重新填写私密值");await expect(edit.getByRole("button",{name:"保存",exact:true})).toBeDisabled();await edit.locator('input[aria-label="请求头值 1"]').fill("replacement-private");await expect(edit.getByRole("button",{name:"保存",exact:true})).toBeEnabled();
 await edit.getByRole("button",{name:"取消",exact:true}).click();const tools=await request({method:"tools_list",bot_id:bot.bot_ref.bot_id});expect(tools.tools_ref.revision).toBe(3);expect(tools.tools.map((row:any)=>row.name)).toEqual(["reference_reader","reference_reader-2"]);
});

test("重命名丢回执按原键恢复一次，名称与原私密值保持原子更新",async({page})=>{
 const original=await add(page);await original.getByRole("button",{name:"保存",exact:true}).click();await expect(original).toHaveCount(0);
 const row=page.locator(".bot-own-tool-row");await row.locator("summary").click();await row.getByRole("button",{name:"编辑",exact:true}).click();const edit=page.getByRole("dialog",{name:"编辑工具",exact:true});await edit.getByRole("textbox",{name:"工具名称",exact:true}).fill("recovered_reader");host.loseToolReceipt();await edit.getByRole("button",{name:"保存",exact:true}).click();
 await expect(edit.getByRole("status")).toContainText("原工具操作结果待核对");await expect(edit.getByRole("textbox",{name:"工具名称",exact:true})).toBeDisabled();const pending=await settings(page,{method:"tools_pending"});expect(Object.keys(pending).sort()).toEqual(["bot_id","operation_key"]);
 await edit.getByRole("button",{name:"继续原工具操作",exact:true}).click();await expect(edit).toHaveCount(0);await expect(row).toContainText("recovered_reader");const value=await request({method:"tools_list",bot_id:bot.bot_ref.bot_id});expect(value.tools_ref.revision).toBe(3);expect(value.tools.map((row:any)=>row.name)).toEqual(["recovered_reader"]);expect(value.bot_ref).toEqual(bot.bot_ref);
 const writes=host.calls.filter(row=>row.method==="settings"&&row.args[1]?.method==="tools_put");expect(writes).toHaveLength(2);expect(writes[1].args[1].previous_name).toBe("reference_reader");expect(writes[1].args[1].server.headers).toEqual([{name:"Authorization",keep:true}]);expect(await settings(page,{method:"tools_pending"})).toBe(null);
});
