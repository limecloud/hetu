import {test,expect as assertion,type Page} from "@playwright/test";
import {sessionWorkspaceHost,connectSessionWorkspacePage} from "./session-workspace-host.ts";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {machineBinary} from "../acceptance-paths.ts";
import path from "node:path";
import {rename,writeFile} from "node:fs/promises";
import {AgentAttention} from "../../src/main/agent-attention.ts";
import {watchBotAttention} from "../../src/main/bot-attention-relay.ts";
import type {AgentAttentionTarget,AgentSessionEvent} from "../../src/agent-session-contract.ts";
const expect=assertion.configure({timeout:15000});test.use({actionTimeout:15000});
type Host=Awaited<ReturnType<typeof sessionWorkspaceHost>>;
async function request(host:Host,input:any){const value=await host.botRequest(input);expect(value.status,value.error?.message).toBe("succeeded");return value.data;}
async function author(page:Page,input:any){return page.evaluate(input=>(window as any).hetuDesktop.settings("bot_items",input),input);}
async function seed(host:Host,surface:"gui"|"tui"){
 const bot=await request(host,{method:"create",config:{name:"事项助手",purpose:"核对来源并保留作者决定。",execution:{provider_id:"codex",surface,model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"bot"});
 const created=(await request(host,{method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"home"})).result;
 const session=(await request(host,{method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"start"})).result;
 await request(host,{method:"session_draft",session_id:session.session_id,generation:session.generation,data:"作者尚未发送的草稿🌿",operation_key:"draft"});
 const add=async(title:string,fields:any={})=>request(host,{method:"items_add",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,title,...fields,operation_key:"add-"+title});
 return {bot,session,add};
}

async function sideChat(host:Host,bot:any,key:string){
 const created=(await request(host,{method:"session_create",expected_ref:bot.bot_ref,chat_kind:"side",operation_key:key+"-create"})).result;
 const session=(await request(host,{method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:key+"-start"})).result;
 await request(host,{method:"session_draft",session_id:session.session_id,generation:session.generation,data:"旁支尚未发送的意见🌿",operation_key:key+"-draft"});
 return {...session,...await request(host,{method:"session_get",session_id:session.session_id})};
}

test("未打开的 Bot 汇总旁聊状态，答复结束后恢复空闲",async({page})=>{
  test.setTimeout(90000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
  const stop=watchBotAttention(()=>host.botAttention(),async()=>{},Date.now,activity=>host.broadcast({type:"bots/session-states",activity}));
  try{
    const {bot}=await seed(host,"gui");
    const session=await sideChat(host,bot,"activity-side");
    await connectSessionWorkspacePage(page,host);
    const dot=page.locator(".external-bot-row .execution-status-dot");
    await expect(dot).toHaveAttribute("title","空闲");
    await request(host,{method:"session_send",session_id:session.session_id,generation:session.generation,data:"核对后台状态",operation_key:"activity-send"});
    await expect(dot).toHaveAttribute("title","处理中");
    const control=path.join(host.folder,"control.json");
    await writeFile(control,JSON.stringify({action:"mcp-elicitation",action_thread_id:session.thread_id}));
    await expect(dot).toHaveAttribute("title","需要你答复");
    expect((await host.botAttention()).activity).toEqual([{work_ref:host.work,bot_id:bot.bot_ref.bot_id,state:"waiting"}]);
    await writeFile(control,JSON.stringify({action:"complete",action_thread_id:session.thread_id,answer_text:"完成"}));
    await expect(dot).toHaveAttribute("title","空闲");
    await expect(page.locator(".bot-main:visible")).toHaveCount(0);
  }finally{stop();await page.close();await host.close();}
});

test("Bot 通知从独立宿主读取，回到原对话并保留草稿", async ({page}) => {
  test.setTimeout(90000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
  const delivered: Extract<AgentSessionEvent,{type:"agent_attention"}>[]=[];
  const stopWatching=watchBotAttention(()=>host.botAttention(),async event=>{delivered.push(event);});
  try {
    const {bot,session:home}=await seed(host,"gui");
    const session=await sideChat(host,bot,"notification-side");
    await request(host,{method:"session_send",session_id:session.session_id,generation:session.generation,data:"核对通知原轮次",operation_key:"notice-send"});
    const control=path.join(host.folder,"control.json");
    await writeFile(control,JSON.stringify({action:"mcp-elicitation",action_thread_id:session.thread_id}));
    await expect.poll(()=>delivered.find(event=>event.kind==="input")?.session_id).toBe(session.session_id);
    let pending: AgentAttentionTarget | undefined;
    const attention=new AgentAttention();
    attention.observe(delivered.find(event=>event.kind==="input")!,{},false,(_body,target)=>{pending=target;});
    expect(pending?.request_id).toBeTruthy();
    expect(await host.botAttention(pending)).toEqual({current:true});
    await writeFile(control,JSON.stringify({action:"complete",action_thread_id:session.thread_id,answer_text:"通知轮次的回答。"}));
    await expect.poll(()=>delivered.find(event=>event.kind==="complete")?.bot_id).toBe(bot.bot_ref.bot_id);
    expect(await host.botAttention(pending)).toEqual({current:false});
    expect(delivered.filter(event=>event.kind==="input"||event.kind==="complete")).toHaveLength(2);
    let target: AgentAttentionTarget | undefined;
    attention.observe(delivered.find(event=>event.kind==="complete")!,{},false,(_body,value)=>{target=value;});
    const before=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"});
    expect(target?.thread_id).toBe(before.thread_id);
    expect(await host.botAttention(target)).toEqual({current:true});
    expect(await host.botAttention({...target,generation:Number(target?.generation)+1})).toEqual({current:false});
    await request(host,{method:"session_draft",session_id:session.session_id,generation:before.generation,data:"通知到达时的未发送草稿",operation_key:"notice-unsent"});
    await connectSessionWorkspacePage(page,host);
    const bots=page.getByRole("region",{name:"Bots",exact:true});
    await page.locator(".external-bot-row").click();
    await expect(bots.locator(".bot-main")).toHaveAttribute("data-session-id",home.session_id);
    host.openBotNotification(target!);
    await expect(bots.locator(".bot-main")).toHaveAttribute("data-session-id",session.session_id);
    const after=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"});
    expect(after.draft).toBe("通知到达时的未发送草稿");
    expect(after.thread_id).toBe(before.thread_id);
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(1);
    expect(await host.activity.list()).toHaveLength(0);
  } finally { stopWatching(); await page.close(); await host.close(); }
});

test("活动收件箱只打开所选 Bot 的原事项，另一条保持未读", async ({page}) => {
  test.setTimeout(90000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
  try {
    const {bot,add}=await seed(host,"gui");
    const original=await add("核对原事项",{status:"needs_you",question:"使用哪份资料？"});
    await add("另一个待答",{status:"needs_you",question:"采用哪个结尾？"});
    await connectSessionWorkspacePage(page,host);
    await page.getByRole("button",{name:/活动收件箱，2 条/}).click();
    const inbox=page.getByRole("region",{name:"活动收件箱"});
    await inbox.getByRole("combobox").selectOption("attention");
    await inbox.getByRole("searchbox").fill("事项助手");
    await expect(inbox.getByRole("listitem")).toHaveCount(2);
    await inbox.getByRole("button",{name:/核对原事项/}).click();
    await expect(inbox).toBeVisible();
    await expect(inbox.getByRole("button",{name:/核对原事项/})).toHaveAttribute("aria-current","true");
    const detail=page.getByRole("region",{name:"Bot 事项",exact:true});
    await expect(detail).toContainText("使用哪份资料？");
    await expect.poll(()=>host.calls.filter(call=>call.args[0]==="activity_item_seen").length).toBe(1);
    const list=await author(page,{method:"items_list",bot_id:bot.bot_ref.bot_id});
    expect(list.seen_event_id).toBeLessThan(original.result.event_id);
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
    await page.reload();
    await page.getByRole("button",{name:/活动收件箱，1 条/}).click();
    await expect(inbox).toContainText("另一个待答");
    await expect(inbox).not.toContainText("核对原事项");
    await inbox.getByRole("searchbox").fill("另一个待答");
    await inbox.getByRole("button",{name:"将筛选结果标为已读"}).click();
    await inbox.getByRole("button",{name:"清除筛选"}).click();
    await expect(inbox).toContainText("没有待查看的活动");
    expect((await author(page,{method:"items_list",bot_id:bot.bot_ref.bot_id})).seen_event_id).toBe(list.seen_event_id);
  } finally { await page.close(); await host.close(); }
});

for(const surface of ["gui","tui"] as const){
 test(surface+" 事项来源标签关闭及执行端停止后仍打开原线程，不回退主聊天",async({page})=>{
  test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
  try{
   const {bot,session:home}=await seed(host,surface),source=await sideChat(host,bot,"source");
   const made=await request(host,{method:"items_add",bot_id:bot.bot_ref.bot_id,session_id:source.session_id,generation:source.generation,title:"核对旁支的来源",status:"needs_you",question:"继续原讨论？",operation_key:"source-item"});
   const before=await request(host,{method:"session_read",session_id:source.session_id,format:"conversation"});
   await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();
   const bots=page.getByRole("region",{name:"Bots",exact:true}),pane=page.getByRole("region",{name:"Bot 事项",exact:true});
   await pane.locator(".bot-item-open").filter({hasText:"核对旁支的来源"}).click();
   const open=pane.getByRole("button",{name:"查看相关对话",exact:true});await open.click();await expect(bots.locator(".bot-main")).toHaveAttribute("data-session-id",source.session_id);await expect(pane.locator(".bot-item-chat")).toHaveCount(0);
   await bots.getByRole("button",{name:"关闭标签 "+source.title,exact:true}).click();await expect(bots.locator(".bot-main")).toHaveAttribute("data-session-id",home.session_id);await expect(open).toBeVisible();
   await request(host,{method:"session_stop",session_id:source.session_id,generation:source.generation,operation_key:"source-stop"});
   const stopped=await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:made.result.item_ref.item_id});expect(stopped.chat_target).toEqual({session_id:source.session_id,is_home:false,fallback:false});
   await open.click();await expect(bots.locator(".bot-main")).toHaveAttribute("data-session-id",source.session_id);
   await expect.poll(async()=>(await request(host,{method:"session_read",session_id:source.session_id,format:"conversation"})).state).toBe("ready");
   const after=await request(host,{method:"session_read",session_id:source.session_id,format:"conversation"});expect(after.thread_id).toBe(before.thread_id);expect(after.draft).toBe(before.draft);expect(after.bot_ref).toEqual(before.bot_ref);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  }finally{await page.close();await host.close();}
 });

 test(surface+" 来源聊天确证缺失后打开主聊天，回复及丢回执恢复只投递固定线程一次",async({page},info)=>{
  test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
  try{
   const {bot,session:home}=await seed(host,surface),source=await sideChat(host,bot,"source"),observer=await sideChat(host,bot,"observer");
   const made=await request(host,{method:"items_add",bot_id:bot.bot_ref.bot_id,session_id:source.session_id,generation:source.generation,title:"接续已移除聊天的事项",status:"needs_you",question:"是否继续核对？",operation_key:"missing-source-item"});
   await request(host,{method:"session_stop",session_id:source.session_id,generation:source.generation,operation_key:"source-stop"});
   // 隔离目录保留原记录，模拟来源确证缺失；生产代码没有新增删除入口。
   await rename(path.join(host.collaboration,"bots/sessions",source.session_id+".json"),path.join(host.folder,"retained-source.json"));
   const before=await request(host,{method:"session_read",session_id:home.session_id,format:"conversation"});
   await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();const bots=page.getByRole("region",{name:"Bots",exact:true});await bots.locator(".bot-sidebar-chat").filter({hasText:observer.title}).click();await expect(bots.locator(".bot-main")).toHaveAttribute("data-session-id",observer.session_id);
   const pane=page.getByRole("region",{name:"Bot 事项",exact:true});await pane.locator(".bot-item-open").filter({hasText:"接续已移除聊天的事项"}).click();
   const fixed=await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:made.result.item_ref.item_id});expect(fixed.chat_target).toEqual({session_id:home.session_id,is_home:true,fallback:true});expect(fixed.item_ref).toEqual(made.result.item_ref);expect(fixed.source.session_id).toBe(source.session_id);
   for(const theme of ["light","dark"]){await page.evaluate(theme=>(window as any).sessionFixture.theme(theme),theme);await pane.screenshot({path:info.outputPath("missing-chat-"+surface+"-"+theme+".png")});}
   await pane.getByRole("button",{name:"打开主聊天",exact:true}).click();await expect(bots.locator(".bot-main")).toHaveAttribute("data-session-id",home.session_id);await expect(pane.locator(".bot-item-chat")).toHaveCount(0);
   let lose=true;await page.route("**/rpc",async route=>{const body=route.request().postDataJSON();if(lose&&body.method==="settings"&&body.args[0]==="bot_items"&&body.args[1]?.method==="items_reply"){lose=false;const response=await route.fetch();expect(response.ok()).toBe(true);await route.fulfill({json:{error:"原主聊天回复回执暂未送达"}});}else await route.continue();});
   const input=pane.getByRole("textbox",{name:"事项评论",exact:true});await input.fill("在原主聊天继续核对🌿");await input.press("Enter");await expect(pane.getByRole("button",{name:"查询原操作",exact:true})).toBeVisible();await page.reload();await page.locator(".external-bot-row").click();await pane.getByRole("button",{name:"查询原操作",exact:true}).click();await expect(pane.getByRole("button",{name:"查询原操作",exact:true})).toHaveCount(0);
   const turns=(await host.wire()).filter(row=>row.method==="turn/start");expect(turns).toHaveLength(1);expect(turns[0].threadId).toBe(before.thread_id);expect(host.calls.filter(row=>row.method==="settings"&&row.args[0]==="bot_items"&&row.args[1]?.method==="items_reply")).toHaveLength(1);
   const after=await request(host,{method:"session_read",session_id:home.session_id,format:"conversation"});expect(after.draft).toBe(before.draft);expect(after.thread_id).toBe(before.thread_id);
   const result=await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:made.result.item_ref.item_id});expect(result.source).toEqual(fixed.source);expect(result.events_total).toBe(2);expect(await author(page,{method:"items_pending"})).toBeNull();
  }finally{await page.close();await host.close();}
 });
}

test("评论跨页按时间展开，作者答复独立显示，三处Markdown共用换行与范围规则",async({page},info)=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,add}=await seed(host,"gui"),text="第1~2章，参考3~4项\n下一行\n**强调\n继续**\n\n~~撤回~~\n\n```text\n原代码1~2\n保持\n```\n\n`行内1~2`\n\n[公开资料](https://github.com/storytold/craft-anything)\n![参考图](https://image.invalid/never-load.png)\n\n<script>window.untrustedItem=true</script>";
  const made=await add("分清问题与答复",{status:"needs_you",question:"选哪一章？",description:text});let ref=made.result.item_ref;
  const file=await request(host,{method:"home_get",bot_id:bot.bot_ref.bot_id,path:"SOUL.md"});await request(host,{method:"home_write",expected_ref:file.bot_ref,expected_file_ref:file.file_ref,content:text,operation_key:"markdown-soul"});
  const comment=async(value:string)=>{const receipt=await request(host,{method:"items_comment",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,expected_item_ref:ref,text:value,operation_key:"comment-"+value});ref=receipt.result.item_ref;};
  for(let n=1;n<=11;n++)await comment("之前的资料 "+n);
  let externalImages=0;page.on("request",request=>{if(request.url().startsWith("https://image.invalid/"))externalImages++;});
  const errors:string[]=[];page.on("pageerror",error=>errors.push(error.message));
  await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();const pane=page.getByRole("region",{name:"Bot 事项",exact:true});await pane.locator(".bot-item-open").filter({hasText:"分清问题与答复"}).click();
  const checkMarkdown=async(selector:string)=>{const content=page.locator(selector);await expect(content.locator("p").first()).toHaveText("第1~2章，参考3~4项\n下一行\n强调\n继续");await expect(content.locator("p").first().locator("br")).toHaveCount(3);await expect(content.locator("del")).toHaveText("撤回");await expect(content.locator("pre code")).toHaveText("原代码1~2\n保持\n");await expect(content.locator("img,script")).toHaveCount(0);};
  await checkMarkdown(".bot-item-description .bot-item-markdown");
  const input=pane.getByRole("textbox",{name:"事项评论",exact:true});await input.fill("作者选择第二章");await input.press("Enter");await expect(pane.getByRole("region",{name:"事项评论"})).toContainText("作者选择第二章");await expect(input).toHaveText("");
  ref=(await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:ref.item_id})).item_ref;
  const reads=()=>host.calls.filter(call=>JSON.stringify(call.args).includes('"method":"session_read"')).length;
  const startReads=reads();
  await expect.poll(reads).toBeGreaterThan(startReads);
  await page.evaluate(()=>(window as any).sessionFixture.visible(false));
  await page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  const hiddenReads=reads();
  for(let n=1;n<=11;n++)await comment("之后的资料 "+n);
  await page.waitForTimeout(1100);
  expect(reads()).toBe(hiddenReads);
  await writeFile(path.join(host.folder,"control.json"),JSON.stringify({action:"complete",answer_text:text}));
  await expect.poll(async()=>(await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"})).state).toBe("ready");
  await page.evaluate(()=>(window as any).sessionFixture.visible(true));
  await pane.getByRole("button",{name:"返回",exact:true}).click();await pane.locator(".bot-item-open").filter({hasText:"分清问题与答复"}).click();const comments=pane.getByRole("region",{name:"事项评论",exact:true});await expect(comments.locator("article")).toHaveCount(20);await pane.getByRole("button",{name:"更早的评论",exact:true}).click();await expect(comments.locator("article")).toHaveCount(23);
  expect(await comments.locator("article > .bot-item-markdown").allTextContents()).toEqual([...Array.from({length:11},(_,n)=>"之前的资料 "+(n+1)),"作者选择第二章",...Array.from({length:11},(_,n)=>"之后的资料 "+(n+1))]);await expect(comments.locator("article").nth(11).locator("header strong")).toHaveText("你");await expect(pane.locator(".bot-item-question")).toHaveText("选哪一章？");await expect(pane.locator("time")).toHaveCount(0);
  await checkMarkdown('.bot-main .agent-chat-message[data-role="assistant"]');
  await expect(page.locator('.bot-main .agent-chat-message[data-role="user"]').first()).toContainText("分清问题与答复：作者选择第二章");await expect(page.locator('.bot-main .agent-chat-message[data-role="user"]').first()).not.toContainText("事项 #");
  for(const theme of ["light","dark"]){await page.evaluate(theme=>(window as any).sessionFixture.theme(theme),theme);await page.screenshot({path:info.outputPath("markdown-comments-"+theme+".png")});}
  await page.evaluate(()=>(window as any).sessionFixture.visible(false));
  const current=await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:ref.item_id});
  const hiddenReply=await author(page,{method:"items_reply",bot_id:bot.bot_ref.bot_id,expected_item_ref:current.item_ref,text:"回到页面继续核对",operation_key:"hidden-reply"});expect(hiddenReply.state).toBe("succeeded");
  await writeFile(path.join(host.folder,"control.json"),JSON.stringify({action:"complete",answer_text:"隐藏期间原线程完成的回复🌿"}));await expect.poll(async()=>(await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"})).state).toBe("ready");
  await page.evaluate(()=>(window as any).sessionFixture.visible(true));await expect(page.locator('.bot-main .agent-chat-message[data-role="assistant"]').last()).toContainText("隐藏期间原线程完成的回复🌿");await expect(page.getByRole("textbox",{name:"发送给助手",exact:true})).toHaveText("作者尚未发送的草稿🌿");
  await author(page,{method:"items_acknowledge",operation_key:"hidden-reply"});
  await page.getByRole("button",{name:"Bot 设置",exact:true}).click();await page.locator('[data-bot-field="soul"]').click();await checkMarkdown(".bot-home-preview");
  await page.locator(".bot-home-preview").getByRole("link",{name:"公开资料",exact:true}).click();expect(host.calls.filter(call=>call.method==="agentSession"&&call.args[0]==="open_link").at(-1)?.args[1]).toEqual({url:"https://github.com/storytold/craft-anything"});
  expect(externalImages).toBe(0);expect(errors).toEqual([]);expect(await page.evaluate(()=>(window as any).untrustedItem)).toBeUndefined();expect((await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"})).draft).toBe("作者尚未发送的草稿🌿");expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(2);
 }finally{await page.close();await host.close();}
});

for(const surface of ["gui","tui"] as const)test(surface+" 真实事项分组、详情、状态与延后回读，返回焦点并保持原线程和未发送稿",async({page},info)=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const description="## 比较依据🌿\n\n请保留**原章**，比较两份资料。\n\n- [x] 核对来源\n- [ ] 等待作者选择\n\n| 来源 | 说明 |\n| --- | --- |\n| 原稿 | 保留中文与🌿 |\n\n```text\n原章节保持\n```\n\n[公开资料](https://github.com/storytold/craft-anything)\n\n<script>window.untrustedItem=true</script>";
  const {bot,session,add}=await seed(host,surface),ask=await add("选择原稿依据",{status:"needs_you",question:"使用哪一份固定来源？",description,done_means:"作者选择本次依据。"});
  await add("等待原资料",{status:"waiting",wait:"等待来源修订"});for(let n=1;n<=7;n++)await add("计划事项 "+n);
  const before=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"});
  await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();await expect(page.locator(".bot-profile h3")).toHaveText("事项助手");
  const pane=page.getByRole("region",{name:"Bot 事项",exact:true}),row=pane.locator('[data-item-id="'+ask.result.item_ref.item_id+'"]');await expect(row).toBeVisible();
  const planned=pane.getByRole("region",{name:"计划中",exact:true});await expect(planned.getByRole("button",{name:"计划中 7",exact:true})).toHaveAttribute("aria-expanded","false");await planned.getByRole("button",{name:"计划中 7",exact:true}).click();await expect(planned.getByRole("listitem")).toHaveCount(5);await planned.getByRole("button",{name:"再显示 2 项",exact:true}).click();await expect(planned.getByRole("listitem")).toHaveCount(7);
  const open=row.locator(".bot-item-open");await open.focus();await open.press("Enter");const detail=pane.getByLabel("事项详情",{exact:true}),goal=detail.getByText("处理目标",{exact:true});await goal.click();await expect(detail).toContainText("作者选择本次依据。");await expect(detail).toContainText("请保留原章，比较两份资料。");await expect(detail.getByRole("region",{name:"事项评论"})).toHaveCount(0);await expect(detail).not.toContainText("generic");await expect(detail.locator("time")).toHaveCount(0);await expect(detail.locator(".bot-item-chat")).toHaveCount(0);await expect(detail.getByRole("heading",{name:"选择原稿依据",exact:true})).toBeVisible();
  await expect(detail.getByRole("heading",{name:"比较依据🌿",exact:true})).toBeVisible();await expect(detail.getByRole("cell",{name:"保留中文与🌿",exact:true})).toBeVisible();await expect(detail.locator("pre code")).toHaveText("原章节保持\n");await expect(detail.getByRole("link",{name:"公开资料",exact:true})).toHaveAttribute("href","https://github.com/storytold/craft-anything");expect(await page.evaluate(()=>(window as any).untrustedItem)).toBeUndefined();await expect(detail.locator("script")).toHaveCount(0);
  const header=await detail.locator(":scope > header").evaluate(element=>({titleBottom:element.querySelector("h4")!.getBoundingClientRect().bottom,statusTop:element.querySelector(".bot-item-meta")!.getBoundingClientRect().top}));expect(header.statusTop).toBeGreaterThanOrEqual(header.titleBottom);await expect(pane.getByRole("textbox",{name:"事项评论",exact:true})).toHaveCSS("min-height","32px");
  for(const theme of ["light","dark"]){await page.evaluate(theme=>(window as any).sessionFixture.theme(theme),theme);await page.screenshot({path:info.outputPath("item-detail-"+surface+"-"+theme+".png")});}
  await expect(goal).toBeFocused();await goal.press("Escape");await expect(detail.locator(".bot-item-goal")).toHaveJSProperty("open",false);await expect(goal).toBeFocused();await goal.press("Escape");await expect(open).toBeFocused();
  await row.hover();expect(await row.evaluate(element=>element.getBoundingClientRect().height)).toBe(28);expect(await open.evaluate(element=>element.querySelector(".bot-item-title")!.getBoundingClientRect().left-element.getBoundingClientRect().left)).toBe(0);await row.getByRole("button",{name:"完成事项 选择原稿依据",exact:true}).click();await expect(pane.getByRole("alert")).toHaveCount(0);await expect(pane.getByRole("region",{name:"已关闭",exact:true})).toBeVisible();
  const list=await author(page,{method:"items_list",bot_id:bot.bot_ref.bot_id});expect(list.items.find((item:any)=>item.item_ref.item_id===ask.result.item_ref.item_id).status).toBe("done");
  const wait=pane.locator(".bot-item-row").filter({hasText:"等待原资料"}),snooze=wait.getByLabel("延后事项 等待原资料",{exact:true});await expect(snooze).not.toHaveAttribute("aria-disabled","true");await wait.hover();await expect(wait.locator(".bot-item-row-actions")).toHaveCSS("pointer-events","auto");await snooze.click();await wait.getByRole("button",{name:"明天上午 9 点",exact:true}).click();await expect(pane.getByRole("region",{name:"已延后",exact:true})).toBeVisible();
  const current=await author(page,{method:"items_list",bot_id:bot.bot_ref.bot_id}),waiting=current.items.find((item:any)=>item.title==="等待原资料");expect(waiting.status).toBe("waiting");expect(waiting.group).toBe("snoozed");
  for(const theme of ["light","dark"]){await page.evaluate(theme=>(window as any).sessionFixture.theme(theme),theme);await pane.screenshot({path:info.outputPath("items-"+surface+"-"+theme+".png")});}
  await page.setViewportSize({width:720,height:800});await expect(page.locator(".bot-workspace")).toHaveAttribute("data-inspector-open","false");await page.getByRole("button",{name:"关闭会话导航",exact:true}).click();await page.getByRole("button",{name:"切换 Bot 详情",exact:true}).click();await expect(pane).toBeVisible();expect(await pane.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);
  const after=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"});expect(after.thread_id).toBe(before.thread_id);expect(after.generation).toBe(before.generation);expect(after.draft).toBe(before.draft);expect(after.conversation.messages).toEqual(before.conversation.messages);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{await page.close();await host.close();}
});

test("事项决定丢回执后重开只查询原键，旧CAS不覆盖已更新状态",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,add}=await seed(host,"gui"),original=await add("保留原事项",{status:"working"});await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();
  let lose=true;await page.route("**/rpc",async route=>{const body=route.request().postDataJSON();if(lose&&body.method==="settings"&&body.args[0]==="bot_items"&&body.args[1]?.method==="items_set"){lose=false;const response=await route.fetch();expect(response.ok()).toBe(true);await route.fulfill({json:{error:"原事项回执暂未送达"}});}else await route.continue();});
  const pane=page.getByRole("region",{name:"Bot 事项",exact:true}),row=pane.locator(".bot-item-row").filter({hasText:"保留原事项"});await row.hover();await row.getByRole("button",{name:"完成事项 保留原事项",exact:true}).click();await expect(pane.getByRole("alert").filter({hasText:"原事项操作待核对"})).toBeVisible();
  const pending=await author(page,{method:"items_pending"});expect(pending.bot_id).toBe(bot.bot_ref.bot_id);
  const current=await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:original.result.item_ref.item_id});expect(current.status).toBe("done");expect(current.events_total).toBe(2);
  await page.reload();await page.locator(".external-bot-row").click();await expect(pane.getByRole("button",{name:"查询原操作",exact:true})).toBeVisible();await pane.getByRole("button",{name:"查询原操作",exact:true}).click();await expect(pane.getByRole("alert")).toHaveCount(0);expect(await author(page,{method:"items_pending"})).toBeNull();
  const inputs=host.calls.filter(row=>row.method==="settings"&&row.args[0]==="bot_items"&&row.args[1]?.method==="items_set");expect(inputs).toHaveLength(1);
  const stale=await author(page,{method:"items_set",bot_id:bot.bot_ref.bot_id,expected_item_ref:original.result.item_ref,patch:{title:"旧稿不可覆盖"},operation_key:"stale"});expect(stale.state).toBe("rejected");expect((await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:original.result.item_ref.item_id})).title).toBe("保留原事项");expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{await page.close();await host.close();}
});

test("状态原因在版本冲突后保持，返回重开仍可核对并提交原输入",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,add}=await seed(host,"gui"),created=await add("保留状态原因",{status:"working"});
  await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();
  const pane=page.getByRole("region",{name:"Bot 事项",exact:true});await pane.locator(".bot-item-open").filter({hasText:"保留状态原因"}).click();
  await pane.getByLabel("事项状态",{exact:true}).click();await pane.getByRole("button",{name:"等待中",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"等待中事项",exact:true}),note=dialog.getByRole("textbox",{name:"正在等什么",exact:true});
  await note.fill("等作者核对新版资料🌿");
  await request(host,{method:"items_set",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,expected_item_ref:created.result.item_ref,patch:{title:"已更新的事项"},operation_key:"concurrent-title"});
  await dialog.getByRole("button",{name:"确定",exact:true}).click();await expect(dialog.getByRole("alert")).toContainText("事项已变化");await expect(note).toHaveValue("等作者核对新版资料🌿");
  expect((await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:created.result.item_ref.item_id})).status).toBe("working");
  await dialog.getByRole("button",{name:"返回",exact:true}).click();await expect(dialog).toHaveCount(0);await expect(pane.getByLabel("事项详情",{exact:true})).toContainText("已更新的事项");
  await pane.getByLabel("事项状态",{exact:true}).click();await pane.getByRole("button",{name:"等待中",exact:true}).click();await expect(note).toHaveValue("等作者核对新版资料🌿");
  await dialog.getByRole("button",{name:"确定",exact:true}).click();await expect(dialog).toHaveCount(0);
  const item=await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:created.result.item_ref.item_id});expect(item.status).toBe("waiting");expect(item.wait).toBe("等作者核对新版资料🌿");expect(item.events_total).toBe(3);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{await page.close();await host.close();}
});

test("公开MCP按原Bot聊天写入与回读事项，原键重连不重复事件且拒绝作者身份",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 let client:Client|undefined;
 const connect=async()=>{const mcp=new Client({name:"hetu-items-parity",version:"1"},{}),transport=new StdioClientTransport({command:machineBinary("hetu-mcp"),args:["--client","generic","--collaboration-dir",host.collaboration],env:Object.fromEntries(Object.entries({...process.env,HETU_LOCAL_SETTINGS_DIR:path.join(host.folder,"profile/local-settings")}).filter((entry):entry is [string,string]=>typeof entry[1]==="string")),stderr:"pipe"});await mcp.connect(transport);transport.stderr?.resume();client=mcp;return mcp;};
 const call=async(input:any)=>{const result=await client!.callTool({name:"hetu_bots",arguments:{...input,work_ref:host.work}});return result.structuredContent as any;};
 try{
  const {bot,session}=await seed(host,"gui");await connect();const input={method:"items_add",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,title:"MCP固定事项🌿",description:"## 原依据\n\n保留作者原文。",operation_key:"mcp-original-item"};
  const first=await call(input);expect(first.status).toBe("succeeded");const reference=first.data.result.item_ref;
  const changed=await call({...input,title:"不能替换原输入"});expect(changed.status).toBe("blocked");expect(changed.error.code).toBe("operation_conflict");
  await client!.close();await connect();expect(await call(input)).toEqual(first);
  const comment=await call({method:"items_comment",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,expected_item_ref:reference,text:"普通Agent的固定意见🌿",operation_key:"mcp-comment"});expect(comment.status).toBe("succeeded");expect(comment.data.result.sent).toBe(false);
  const read=await call({method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:reference.item_id});expect(read.status).toBe("succeeded");expect(read.data.events_total).toBe(2);expect(read.data.description).toContain("保留作者原文。");
  const events=await call({method:"items_events",bot_id:bot.bot_ref.bot_id,expected_item_ref:read.data.item_ref});expect(events.status).toBe("succeeded");expect(events.data.events[0].actor).toEqual({kind:"agent",client:"generic",source_session_id:session.session_id});
  const forged=await call({method:"items_set",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,expected_item_ref:read.data.item_ref,patch:{status:"done"},actor:{kind:"owner"},operation_key:"forged-author"});expect(forged.status).toBe("blocked");expect(forged.error.code).toBe("invalid_input");
  await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();const pane=page.getByRole("region",{name:"Bot 事项",exact:true});await pane.getByRole("button",{name:"计划中 1",exact:true}).click();await pane.locator(".bot-item-open").filter({hasText:input.title}).click();await expect(pane.getByRole("region",{name:"事项评论"})).toContainText("普通Agent的固定意见🌿");
  const closed=await author(page,{method:"items_set",bot_id:bot.bot_ref.bot_id,expected_item_ref:read.data.item_ref,patch:{status:"done"},operation_key:"owner-close"});expect(closed.state).toBe("succeeded");await author(page,{method:"items_acknowledge",operation_key:"owner-close"});
  const supplement=await call({method:"items_comment",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,expected_item_ref:closed.result.item_ref,text:"关闭后补充的资料🌿",operation_key:"closed-supplement"});expect(supplement.status).toBe("succeeded");
  const final=await call({method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:reference.item_id});expect(final.data.status).toBe("done");expect(final.data.events_total).toBe(4);
  await page.reload();await page.locator(".external-bot-row").click();await pane.getByRole("button",{name:"已关闭 1",exact:true}).click();await pane.locator(".bot-item-open").filter({hasText:input.title}).click();await expect(pane.getByRole("region",{name:"事项评论"})).toContainText("关闭后补充的资料🌿");await expect(pane.getByRole("textbox",{name:"事项评论",exact:true})).toBeVisible();
  const after=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"});expect(after.draft).toBe("作者尚未发送的草稿🌿");expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{await client?.close();await page.close();await host.close();}
});

for(const surface of ["gui","tui"] as const)test(surface+" 事项回复沿原线程投递一次，重开恢复评论输入且原聊天草稿保持",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,add}=await seed(host,surface),made=await add("核对作者回复",{status:"needs_you",question:"本次使用哪份来源？"});
  const before=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"});
  await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();const pane=page.getByRole("region",{name:"Bot 事项",exact:true});await pane.locator(".bot-item-open").filter({hasText:"核对作者回复"}).click();
  const input=pane.getByRole("textbox",{name:"事项评论",exact:true});await input.fill("使用原稿固定来源🌿");await input.press("Shift+Enter");await input.press("a");expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await page.evaluate(()=>(window as any).sessionFixture.beforeClose());
  const saved=await author(page,{method:"items_draft_get",bot_id:bot.bot_ref.bot_id,item_id:made.result.item_ref.item_id});expect(saved.text).toBe("使用原稿固定来源🌿\na");
  await page.reload();await page.locator(".external-bot-row").click();await pane.locator(".bot-item-open").filter({hasText:"核对作者回复"}).click();await expect(input).toHaveText("使用原稿固定来源🌿a");
  if(surface==="gui"){const settings=await page.evaluate(()=>(window as any).hetuDesktop.settings("get"));await page.evaluate(revision=>(window as any).hetuDesktop.settings("update",{expected_revision:revision,patch:{execution_mode:"confirm"}}),settings.revision);}
  await input.press("Enter");await expect(pane.getByRole("region",{name:"事项评论"})).toContainText("使用原稿固定来源🌿");await expect(pane.locator('[data-delivery="accepted"]')).toHaveCount(0);await expect(input).toHaveText("");
  const after=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"});expect(after.thread_id).toBe(before.thread_id);expect(after.generation).toBe(before.generation);expect(after.surface).toBe(surface);expect(after.draft).toBe(before.draft);
  const turns=(await host.wire()).filter(row=>row.method==="turn/start");expect(turns).toHaveLength(1);expect(turns[0].threadId).toBe(before.thread_id);expect(JSON.stringify(turns[0])).toContain("使用原稿固定来源🌿");
  const item=await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:made.result.item_ref.item_id});expect(item.events_total).toBe(2);expect(item.status).toBe("needs_you");expect(await author(page,{method:"items_pending"})).toBeNull();expect((await host.wire()).filter(row=>row.kind==="native-input")).toHaveLength(0);
 }finally{await page.close();await host.close();}
});

test("事项回复丢回执后重开只查询原投递，不新增评论或模型输入",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,add}=await seed(host,"tui"),made=await add("回复的原键恢复",{status:"needs_you",question:"确认此次依据？"});
  await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();const pane=page.getByRole("region",{name:"Bot 事项",exact:true});await pane.locator(".bot-item-open").filter({hasText:"回复的原键恢复"}).click();
  const input=pane.getByRole("textbox",{name:"事项评论",exact:true});await expect(input).toBeVisible();await pane.focus();await page.keyboard.type("OK");await expect(input).toHaveText("OK");
  let lose=true;await page.route("**/rpc",async route=>{const body=route.request().postDataJSON();if(lose&&body.method==="settings"&&body.args[0]==="bot_items"&&body.args[1]?.method==="items_reply"){lose=false;const response=await route.fetch();expect(response.ok()).toBe(true);expect((await author(page,{method:"items_draft_get",bot_id:bot.bot_ref.bot_id,item_id:made.result.item_ref.item_id})).text).toBe("");await route.fulfill({json:{error:"原事项回复回执暂未送达"}});}else await route.continue();});
  await input.press("Enter");await expect(pane.getByRole("button",{name:"查询原操作",exact:true})).toBeVisible();await expect(input).toHaveText("");
  await page.reload();await page.locator(".external-bot-row").click();await pane.getByRole("button",{name:"查询原操作",exact:true}).click();await expect(pane.getByRole("button",{name:"查询原操作",exact:true})).toHaveCount(0);
  expect(host.calls.filter(row=>row.method==="settings"&&row.args[0]==="bot_items"&&row.args[1]?.method==="items_reply")).toHaveLength(1);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(1);
  const item=await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:made.result.item_ref.item_id});expect(item.events_total).toBe(2);expect((await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"})).draft).toBe("作者尚未发送的草稿🌿");expect(await author(page,{method:"items_pending"})).toBeNull();
 }finally{await page.close();await host.close();}
});

for(const surface of ["gui","tui"] as const)test(surface+" 参考资料按需读取，完整地址打开且保持原聊天",async({page},info)=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,add}=await seed(host,surface),links=Array.from({length:127},(_,n)=>({kind:"url",ref:"https://github.com/storytold/craft-anything/issues/"+(n+1)}));
  await add("选择下一章的叙述视角",{status:"needs_you",question:"下一章继续用女主视角，还是切到男主视角？",links});
  const before=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"});
  await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();const pane=page.getByRole("region",{name:"Bot 事项",exact:true});await pane.locator(".bot-item-open").filter({hasText:"选择下一章的叙述视角"}).click();
  const detail=pane.getByLabel("事项详情",{exact:true}),trigger=pane.getByRole("button",{name:"参考资料",exact:true});await expect(trigger).toBeVisible();await expect(detail).toContainText("下一章继续用女主视角，还是切到男主视角？");
  await expect(detail).not.toContainText("generic");await expect(detail).not.toContainText("创建了事项");await expect(detail).not.toContainText("+125");await expect(detail.locator("time")).toHaveCount(0);await expect(detail.locator(".bot-item-chat")).toHaveCount(0);await expect(detail.getByRole("region",{name:"事项评论"})).toHaveCount(0);
  const reads=()=>host.calls.filter(call=>call.method==="settings"&&call.args[0]==="bot_items"&&call.args[1]?.method==="items_links").map(call=>call.args[1]);expect(reads()).toHaveLength(0);
  for(const theme of ["light","dark"]){await page.evaluate(theme=>(window as any).sessionFixture.theme(theme),theme);await detail.screenshot({path:info.outputPath("decision-"+surface+"-"+theme+".png")});}
  await trigger.click();const popup=page.getByRole("dialog",{name:"事项全部链接",exact:true});await expect(popup).toBeFocused();await expect(popup.getByRole("listitem")).toHaveCount(50);await popup.getByRole("button",{name:"再显示 50 项",exact:true}).click();await expect(popup.getByRole("listitem")).toHaveCount(100);await popup.getByRole("button",{name:"再显示 27 项",exact:true}).click();await expect(popup.getByRole("listitem")).toHaveCount(127);
  expect(await popup.locator("[role=listitem]>button").evaluateAll(buttons=>buttons.map(button=>button.getAttribute("title")))).toEqual(links.map(link=>link.ref).reverse());await popup.getByRole("button",{name:links[126].ref,exact:true}).click();expect(host.calls.filter(call=>call.method==="agentSession"&&call.args[0]==="open_link").at(-1)?.args[1]).toEqual({url:links[126].ref});
  await popup.press("Escape");await expect(popup).toHaveCount(0);await expect(trigger).toBeFocused();expect(reads()).toHaveLength(8);expect(reads().map(read=>read.offset)).toEqual([77,97,117,27,47,67,0,20]);
  await trigger.click();await page.getByRole("button",{name:"关闭 Bot 详情",exact:true}).click();await expect(popup).toHaveCount(0);await page.getByRole("button",{name:"切换 Bot 详情",exact:true}).click();await expect(trigger).toBeVisible();expect(reads()).toHaveLength(8);
  const after=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"});expect(after.thread_id).toBe(before.thread_id);expect(after.draft).toBe(before.draft);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{await page.close();await host.close();}
});

test("参考资料读取失败及版本冲突保留已读依据与评论，重新读取后恢复",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,add}=await seed(host,"gui"),links=Array.from({length:127},(_,n)=>({kind:"url",ref:"https://github.com/storytold/craft-anything/issues/"+(n+1)})),made=await add("核对这一章的参考资料",{status:"needs_you",question:"这一章的历史细节采用哪份资料？",links});
  await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();const pane=page.getByRole("region",{name:"Bot 事项",exact:true});await pane.locator(".bot-item-open").filter({hasText:"核对这一章的参考资料"}).click();const comment=pane.getByRole("textbox",{name:"事项评论",exact:true});await comment.fill("保留尚未提交的意见🌿");
  let unavailable=true;await page.route("**/rpc",async route=>{const body=route.request().postDataJSON();if(unavailable&&body.method==="settings"&&body.args[0]==="bot_items"&&body.args[1]?.method==="items_links"){unavailable=false;await route.fulfill({json:{error:"参考资料暂时无法读取"}});}else await route.continue();});
  await pane.getByRole("button",{name:"参考资料",exact:true}).click();const popup=page.getByRole("dialog",{name:"事项全部链接",exact:true});await expect(popup.getByRole("alert")).toContainText("参考资料暂时无法读取");await expect(popup.getByRole("listitem")).toHaveCount(0);await expect(comment).toHaveText("保留尚未提交的意见🌿");await popup.getByRole("button",{name:"重新读取事项",exact:true}).click();await expect(popup.getByRole("listitem")).toHaveCount(50);await expect(popup.getByRole("alert")).toHaveCount(0);
  let change=true;await page.route("**/rpc",async route=>{const body=route.request().postDataJSON();if(change&&body.method==="settings"&&body.args[0]==="bot_items"&&body.args[1]?.method==="items_links"&&body.args[1].offset===27){change=false;await request(host,{method:"items_set",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,expected_item_ref:made.result.item_ref,patch:{links:[{kind:"url",ref:"https://github.com/storytold/craft-anything"}]},operation_key:"changed-links"});}await route.continue();});
  await popup.getByRole("button",{name:"再显示 50 项",exact:true}).click();await expect(popup.getByRole("alert")).toContainText("事项已变化");await expect(popup.getByRole("listitem")).toHaveCount(50);await expect(comment).toHaveText("保留尚未提交的意见🌿");
  await popup.getByRole("button",{name:"重新读取事项",exact:true}).click();await expect(popup).toHaveCount(0);await expect(pane.getByRole("button",{name:"参考资料",exact:true})).toBeVisible();await pane.getByRole("button",{name:"参考资料",exact:true}).click();await expect(popup.getByRole("listitem")).toHaveCount(1);await expect(popup.getByRole("button",{name:"https://github.com/storytold/craft-anything",exact:true})).toBeVisible();await expect(comment).toHaveText("保留尚未提交的意见🌿");expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{await page.close();await host.close();}
});

for(const surface of ["gui","tui"] as const)test(surface+" 事项深页刷新保持展开深度，分页冲突保留完整旧列表和原聊天",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const {bot,session,add}=await seed(host,surface);
  for(let n=1;n<=65;n++)await add("固定事项 "+n,{status:"working"});
  const before=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"});
  await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();const pane=page.getByRole("region",{name:"Bot 事项",exact:true}),refresh=pane.getByRole("button",{name:"刷新事项",exact:true});
  const first=await author(page,{method:"items_list",bot_id:bot.bot_ref.bot_id,limit:50});expect(first.next_offset).not.toBeNull();
  const group=pane.getByRole("region",{name:"进行中",exact:true});await group.getByRole("button",{name:"再显示 "+(first.items.length-5)+" 项",exact:true}).click();await pane.getByRole("button",{name:"更多事项",exact:true}).click();await expect(pane.getByRole("button",{name:"进行中 65",exact:true})).toBeVisible();await group.getByRole("button",{name:"再显示 "+(65-first.items.length)+" 项",exact:true}).click();await expect(group.getByRole("listitem")).toHaveCount(65);
  await refresh.click();await expect(refresh).toBeEnabled();await expect(group.getByRole("listitem")).toHaveCount(65);
  await add("新增固定依据",{status:"working"});await refresh.click();await expect(refresh).toBeEnabled();await expect(pane.getByRole("button",{name:"进行中 66",exact:true})).toBeVisible();await expect(group.getByRole("listitem")).toHaveCount(66);
  let change=true;await page.route("**/rpc",async route=>{const body=route.request().postDataJSON(),input=body.method==="settings"&&body.args[0]==="bot_items"?body.args[1]:undefined;if(change&&input?.method==="items_list"&&input.offset){change=false;await add("分页间的新依据",{status:"working"});}await route.continue();});
  await refresh.click();await expect(pane.getByRole("alert")).toContainText("事项目录已变化");await expect(group.getByRole("listitem")).toHaveCount(66);await expect(pane.getByRole("button",{name:"进行中 66",exact:true})).toBeVisible();
  await refresh.click();await expect(refresh).toBeEnabled();await expect(pane.getByRole("button",{name:"进行中 67",exact:true})).toBeVisible();await expect(pane.getByRole("alert")).toHaveCount(0);await group.getByRole("button",{name:"再显示 2 项",exact:true}).click();await expect(group.getByRole("listitem")).toHaveCount(67);
  const after=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"});expect(after.thread_id).toBe(before.thread_id);expect(after.draft).toBe(before.draft);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{await page.close();await host.close();}
});
