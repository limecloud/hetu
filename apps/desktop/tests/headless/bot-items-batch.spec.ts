import {test,expect as assertion,type Page} from "@playwright/test";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import path from "node:path";
import {machineBinary} from "../acceptance-paths.ts";
import {sessionWorkspaceHost,connectSessionWorkspacePage} from "./session-workspace-host.ts";
const expect=assertion.configure({timeout:15000});test.use({actionTimeout:15000});
type Host=Awaited<ReturnType<typeof sessionWorkspaceHost>>;
async function request(host:Host,input:any){const result=await host.botRequest(input);expect(result.status,result.error?.message).toBe("succeeded");return result.data;}
const author=(page:Page,input:any)=>page.evaluate(input=>(window as any).hetuDesktop.settings("bot_items",input),input);
async function seed(host:Host,surface:"gui"|"tui"){
 const bot=await request(host,{method:"create",config:{name:"批量事项助手",purpose:"逐项核对固定版本，保留作者原稿。",execution:{provider_id:"codex",surface,model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"batch-bot"});
 const created=(await request(host,{method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"batch-home"})).result,session=(await request(host,{method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"batch-start"})).result;
 await request(host,{method:"session_draft",session_id:session.session_id,generation:session.generation,data:"批量处理时保留的原稿🌿",operation_key:"batch-draft"});
 const refs:any[]=[];for(let n=1;n<=3;n++)refs.push((await request(host,{method:"items_add",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,title:"待核对资料 "+n,operation_key:"batch-item-"+n})).result.item_ref);
 return {bot,session,refs};
}
async function open(page:Page,host:Host){await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();const pane=page.getByRole("region",{name:"Bot 事项",exact:true});await pane.getByRole("button",{name:"计划中 3",exact:true}).click();return pane;}

for(const surface of ["gui","tui"] as const)test(surface+" 多选与Shift范围共用浮条，隐藏返回后批量等待、延后与恢复保持原线程",async({page},info)=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,refs}=await seed(host,surface),before=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"}),pane=await open(page,host),rows=pane.getByRole("listitem");
  const chat=page.locator('.bot-main[data-pane-active="true"]');await expect(chat).toHaveAttribute("data-session-id",session.session_id);await expect(chat.getByRole("button",{name:"向右分屏",exact:true})).toBeEnabled();
  await rows.first().locator(".bot-item-open").focus();const first=rows.first().getByRole("checkbox");await expect(first).toHaveCSS("opacity","1");await first.focus();await first.press("Space");await rows.last().getByRole("checkbox").click({modifiers:["Shift"]});
  const pill=pane.getByRole("group",{name:"所选事项操作",exact:true});await expect(pill).toContainText("已选 3 项");await expect(pane.getByRole("checkbox",{checked:true})).toHaveCount(3);
  for(const theme of ["light","dark"]){await page.evaluate(theme=>(window as any).sessionFixture.theme(theme),theme);await pane.screenshot({path:info.outputPath("selected-"+surface+"-"+theme+".png")});}
  await page.getByRole("button",{name:"关闭 Bot 详情",exact:true}).click();await page.getByRole("button",{name:"切换 Bot 详情",exact:true}).click();await expect(pill).toContainText("已选 3 项");
  await page.setViewportSize({width:720,height:800});await expect(page.locator(".bot-workspace")).toHaveAttribute("data-inspector-open","false");await page.getByRole("button",{name:"关闭会话导航",exact:true}).click();await page.getByRole("button",{name:"切换 Bot 详情",exact:true}).click();await expect(pill).toBeVisible();expect(await pane.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);
  const move=pill.getByLabel("批量移至",{exact:true}),menu=pill.locator(".menu-panel");
  await move.focus();await move.press("ArrowDown");await expect(pill.getByRole("button",{name:"计划中",exact:true})).toBeFocused();
  const reachable=()=>menu.evaluate(element=>{const box=element.getBoundingClientRect(),button=element.querySelectorAll("button")[2],target=button.getBoundingClientRect(),hit=document.elementFromPoint(target.x+target.width/2,target.y+target.height/2);return box.left>=8&&box.top>=8&&box.right<=innerWidth-8&&box.bottom<=innerHeight-8&&!!hit&&button.contains(hit);});
  await expect.poll(reachable).toBe(true);await page.setViewportSize({width:720,height:480});await expect.poll(reachable).toBe(true);await page.screenshot({path:info.outputPath("batch-menu-narrow-"+surface+".png")});await page.setViewportSize({width:720,height:800});await expect.poll(reachable).toBe(true);
  await page.keyboard.press("Escape");await expect(move).toBeFocused();await expect(pill).toContainText("已选 3 项");
  await move.click();await pill.getByRole("button",{name:"等待中",exact:true}).click();const dialog=page.getByRole("dialog",{name:"等待中事项",exact:true});await expect(dialog).toContainText("3 项");await dialog.getByRole("textbox",{name:"正在等什么",exact:true}).fill("等待作者核对这批来源🌿");await dialog.getByRole("button",{name:"返回",exact:true}).click();await expect(move).toBeFocused();await expect(pill).toContainText("已选 3 项");
  await move.click();await pill.getByRole("button",{name:"等待中",exact:true}).click();await expect(dialog.getByRole("textbox",{name:"正在等什么",exact:true})).toHaveValue("等待作者核对这批来源🌿");await dialog.getByRole("button",{name:"确定",exact:true}).click();await expect(dialog).toHaveCount(0);await expect(pill).toHaveCount(0);await expect(pane.getByRole("button",{name:"等待中 3",exact:true})).toBeVisible();
  const waiting=await author(page,{method:"items_list",bot_id:bot.bot_ref.bot_id});expect(waiting.items.every((item:any)=>item.status==="waiting"&&item.wait==="等待作者核对这批来源🌿")).toBe(true);
  const currentRows=pane.getByRole("listitem");await currentRows.first().getByRole("checkbox").click();await currentRows.last().getByRole("checkbox").click({modifiers:["Shift"]});await pill.getByLabel("批量移至",{exact:true}).click();await pill.getByRole("button",{name:"明天上午 9 点",exact:true}).click();await expect(pill).toHaveCount(0);await expect(pane.getByRole("button",{name:"已延后 3",exact:true})).toBeVisible();await pane.getByRole("button",{name:"已延后 3",exact:true}).click();
  await pane.getByRole("listitem").first().getByRole("checkbox").click();await pane.getByRole("listitem").last().getByRole("checkbox").click({modifiers:["Shift"]});await pill.getByLabel("批量移至",{exact:true}).click();await pill.getByRole("button",{name:"取消延后",exact:true}).click();await expect(pill).toHaveCount(0);
  const after=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"});expect(after.thread_id).toBe(before.thread_id);expect(after.generation).toBe(before.generation);expect(after.draft).toBe(before.draft);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  for(const ref of refs){const item=await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:ref.item_id});expect(item.events_total).toBe(4);expect(item.status).toBe("waiting");expect(item.snoozed_until).toBeNull();}
  const writes=host.calls.filter(row=>row.method==="settings"&&row.args[0]==="bot_items"&&["items_set_many","items_snooze_many"].includes(row.args[1]?.method));expect(writes).toHaveLength(3);expect(writes.every(row=>row.args[1].expected_item_refs.length===3)).toBe(true);
 }finally{await page.close();await host.close();}
});

test("批量旧版本全部拒绝并保留选择，丢回执重开只恢复原父键，筛选和Escape清除选择",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,refs}=await seed(host,"gui"),pane=await open(page,host),pill=pane.getByRole("group",{name:"所选事项操作",exact:true});
  await pane.getByRole("checkbox").first().click();await pane.getByRole("checkbox").last().click({modifiers:["Shift"]});
  await request(host,{method:"items_set",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,expected_item_ref:refs[0],patch:{title:"另处更新的原资料"},operation_key:"concurrent-item"});
  await pill.getByLabel("批量移至",{exact:true}).click();await pill.getByRole("button",{name:"完成",exact:true}).click();await expect(pane.getByRole("alert")).toContainText("事项已变化");await expect(pill).toContainText("已选 3 项");expect((await author(page,{method:"items_list",bot_id:bot.bot_ref.bot_id})).items.every((item:any)=>item.status==="planned")).toBe(true);
  await pane.press("Escape");await expect(pill).toHaveCount(0);await pane.getByRole("checkbox").first().click();await pane.getByLabel("筛选事项",{exact:true}).click();await pane.getByRole("checkbox",{name:"只看需要你的事项",exact:true}).check();await expect(pill).toHaveCount(0);await pane.getByRole("button",{name:"清除筛选",exact:true}).click();
  await pane.getByRole("checkbox").first().click();await pane.getByRole("checkbox").last().click({modifiers:["Shift"]});let lose=true;await page.route("**/rpc",async route=>{const body=route.request().postDataJSON();if(lose&&body.method==="settings"&&body.args[0]==="bot_items"&&body.args[1]?.method==="items_set_many"){lose=false;const response=await route.fetch();expect(response.ok()).toBe(true);await route.fulfill({json:{error:"整批回执暂未送达"}});}else await route.continue();});
  await pill.getByLabel("批量移至",{exact:true}).click();await pill.getByRole("button",{name:"完成",exact:true}).click();await expect(pane.getByRole("button",{name:"查询原操作",exact:true})).toBeVisible();await page.reload();await page.locator(".external-bot-row").click();await pane.getByRole("button",{name:"查询原操作",exact:true}).click();await expect(pane.getByRole("button",{name:"查询原操作",exact:true})).toHaveCount(0);
  const items=(await author(page,{method:"items_list",bot_id:bot.bot_ref.bot_id})).items;expect(items.every((item:any)=>item.status==="done")).toBe(true);for(const ref of refs){const item=await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:ref.item_id});expect(item.events_total).toBe(ref.item_id===refs[0].item_id?3:2);}
  expect(host.calls.filter(row=>row.method==="settings"&&row.args[0]==="bot_items"&&row.args[1]?.method==="items_set_many")).toHaveLength(2);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);expect((await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"})).draft).toBe("批量处理时保留的原稿🌿");
 }finally{await page.close();await host.close();}
});

test("公开MCP按原聊天批量提交，重连同键不增事件且跨来源整批拒绝",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);let client:Client|undefined;
 const connect=async()=>{client=new Client({name:"hetu-items-batch",version:"1"},{});const transport=new StdioClientTransport({command:machineBinary("hetu-mcp"),args:["--client","generic","--collaboration-dir",host.collaboration],env:Object.fromEntries(Object.entries({...process.env,HETU_LOCAL_SETTINGS_DIR:path.join(host.folder,"profile/local-settings")}).filter((entry):entry is [string,string]=>typeof entry[1]==="string")),stderr:"pipe"});await client.connect(transport);transport.stderr?.resume();};
 const call=async(input:any)=>(await client!.callTool({name:"hetu_bots",arguments:{...input,work_ref:host.work}})).structuredContent as any;
 try{
  const {bot,session,refs}=await seed(host,"gui");await connect();const input={method:"items_set_many",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,expected_item_refs:refs,patch:{status:"working"},operation_key:"mcp-fixed-batch"},first=await call(input);expect(first.status).toBe("succeeded");expect(first.data.result.items).toHaveLength(3);expect(first.data.result.sent).toBe(false);await client!.close();await connect();expect(await call(input)).toEqual(first);
  const side=(await request(host,{method:"session_create",expected_ref:bot.bot_ref,chat_kind:"side",operation_key:"other-chat"})).result,started=(await request(host,{method:"session_start",session_id:side.session_id,generation:side.generation,operation_key:"other-start"})).result,other=await request(host,{method:"items_add",bot_id:bot.bot_ref.bot_id,session_id:side.session_id,generation:started.generation,title:"另一原聊天的事项",operation_key:"other-item"});
  const mixed=await call({...input,expected_item_refs:[first.data.result.items[0].item_ref,other.result.item_ref],patch:{status:"done"},operation_key:"cross-chat-batch"});expect(mixed.status).toBe("blocked");expect(mixed.error.code).toBe("forbidden");
  const invalid=await call({...input,method:"items_snooze_many",until_ms:null,operation_key:"private-snooze"});expect(invalid.status).toBe("blocked");
  for(const ref of refs){const item=await call({method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:ref.item_id});expect(item.data.status).toBe("working");expect(item.data.events_total).toBe(2);}expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{await client?.close();await page.close();await host.close();}
});
