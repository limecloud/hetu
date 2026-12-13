import {test,expect} from "@playwright/test";
import {writeFile} from "node:fs/promises";
import {connectSessionWorkspacePage,sessionWorkspaceHost} from "./session-workspace-host.ts";
import {claude} from "../fixtures/external-protocol-fixture.ts";

test("Claude Bot 的拒绝说明经原会话返回",async({page})=>{
 test.setTimeout(60000);
 const fixture=claude.replace(/^const directory=.*;$/m,"").replace("process.env.TEST_PROTOCOL_LOG","path.join(__dirname,'external-wire.jsonl')");
 const host=await sessionWorkspaceHost({client:"claude-code",surface:"gui",title:"审阅"},false,true,"novel",fixture);
 try{
  const request=async(input:Record<string,unknown>)=>{
   const value=await host.botRequest(input);expect(value.status,value.error?.message).toBe("succeeded");return value.data;
  };
  const {bot_ref}=await request({method:"create",config:{name:"校对",purpose:"检查",execution:{provider_id:"claude-code",surface:"gui",model_id:"test-model"}},operation_key:"reviewer"});
  const {result:created}=await request({method:"session_create",expected_ref:bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"home"});
  const {result:started}=await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"start"});
  const pending=await host.botRequest({method:"session_send",session_id:started.session_id,generation:started.generation,data:"核对原稿",operation_key:"send"});
  expect(pending.status).toBe("unknown");
  await connectSessionWorkspacePage(page,host);
  await page.locator(".external-bot-row:visible").first().click();
  await page.locator(".bot-pending-request:visible").first().click({timeout:15000});
  await page.getByRole("button",{name:"说明原因并拒绝"}).click();
  await page.getByLabel("拒绝说明",{exact:true}).fill("仅核对原稿");
  await page.getByRole("button",{name:"拒绝并发送说明"}).click();
  await expect.poll(async()=>(await host.wire()).filter(row=>row.type==="control_response").map(row=>row.response.response),{timeout:10000}).toEqual([{behavior:"deny",message:"仅核对原稿"}]);
  await expect.poll(async()=>(await host.botRequest({method:"operation",operation_key:"send"})).status,{timeout:10000}).toBe("succeeded");
  expect((await host.wire()).filter(row=>row.type==="user")).toHaveLength(1);
 }finally{await page.close();await host.close();}
});

test("群聊目录和话题按原成员回读，配置操作不派发",async({page})=>{
 test.setTimeout(90000);
 const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"普通会话"},false,true);
 try{
  for(const [i,name] of ["校对","分镜"].entries()){
   const created=await host.botRequest({method:"create",config:{name,purpose:"核对原稿",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol"}},operation_key:"member-"+i});
   expect(created.status,created.error?.message).toBe("succeeded");
  }
  await connectSessionWorkspacePage(page,host);
  await page.locator(".external-bot-row:visible").first().click();
  await page.getByRole("button",{name:"管理群聊"}).click();
  const dialog=page.getByRole("dialog",{name:"管理群聊"});
  await dialog.getByLabel("群聊名称").fill("镜头复核");
  await dialog.getByLabel("校对").check();
  await dialog.getByRole("button",{name:"创建群聊"}).click();
  await expect(dialog.getByText("主话题",{exact:true})).toBeVisible();
  await dialog.getByLabel("分镜").check();
  await dialog.getByRole("button",{name:"保存群聊"}).click();
  await dialog.getByLabel("话题名称").fill("第一集");
  await dialog.getByRole("button",{name:"新建话题"}).click();
  await expect(dialog.getByText("第一集",{exact:true})).toBeVisible();
  await dialog.getByRole("button",{name:"重命名"}).last().click();
  await dialog.getByLabel("话题名称").fill("片头");
  await dialog.getByRole("button",{name:"保存名称"}).click();
  await expect(dialog.getByRole("button",{name:"片头",exact:true})).toBeVisible({timeout:15000});
  const group_id=await dialog.getByLabel("选择群聊").inputValue();
  const {group}=(await host.botRequest({method:"group_read",group_id})).data;
  expect(group.revision).toBe(4);
  expect(group.threads.map((t:any)=>[t.title,t.member_refs.length])).toEqual([["主话题",1],["片头",2]]);
  const input={method:"group_new_thread",group_id,expected_revision:4,title:"结尾",operation_key:"topic-original"};
  const result=await host.botRequest(input);expect(result.status).toBe("succeeded");
  expect((await host.botRequest({method:"operation",operation_key:input.operation_key})).data).toEqual(result.data);
  expect((await host.botRequest({...input,operation_key:"topic-stale"})).status).not.toBe("succeeded");
  await dialog.getByRole("button",{name:"刷新",exact:true}).click();
  await dialog.getByRole("button",{name:"打开 主话题 校对"}).click();
  await expect(dialog).toHaveCount(0);
  const member=group.member_refs[0];
  const current=(await host.botRequest({method:"group_read",group_id})).data.group;
  const first=current.threads[0].sessions[member.bot_id];expect(first).toBeTruthy();
  const open=async(i:number)=>{
   const value=await host.botRequest({method:"group_member_session",group_id,thread_id:current.threads[i].thread_id,expected_ref:member,expected_revision:current.revision,operation_key:"member-chat-"+i});
   expect(value.status,value.error?.message).toBe("succeeded");return value.data.result.session_id;
  };
  expect(await open(0)).toBe(first);const second=await open(1);expect(second).not.toBe(first);
  const chats=(await host.botRequest({method:"sessions",bot_id:member.bot_id})).data;
  expect(chats.home_session_id).toBeNull();expect(chats.total).toBe(2);
  expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  const live=(await host.botRequest({method:"session_read",session_id:first})).data;
  const ready=live.state==="ready"?live:(await host.botRequest({method:"session_start",session_id:first,generation:live.generation,operation_key:"group-start"})).data.result;
  const send={method:"group_send",group_id,thread_id:current.threads[0].thread_id,expected_revision:current.revision,targets:[{session_id:first,generation:ready.generation}],data:"复核片头",operation_key:"group-send"};
  expect((await host.botRequest({...send,thread_id:current.threads[1].thread_id,operation_key:"group-wrong"})).status).not.toBe("succeeded");
  const sent=await host.botRequest(send);expect(sent.status,JSON.stringify(sent.error)).toBe("succeeded");
  expect(sent.data.result.targets[0].state,JSON.stringify(sent.data.result)).toBe("succeeded");
  expect((await host.botRequest(send)).data).toEqual(sent.data);
  expect((await host.botRequest({method:"operation",operation_key:send.operation_key})).data).toEqual(sent.data);
  expect((await host.botRequest({method:"group_messages",group_id,thread_id:send.thread_id})).data.messages).toEqual([sent.data]);
  const other=await host.botRequest({method:"group_member_session",group_id,thread_id:current.threads[1].thread_id,expected_ref:group.member_refs[1],expected_revision:current.revision,operation_key:"group-other-member"});
  expect(other.status,JSON.stringify(other.error)).toBe("succeeded");
  const {session_id,generation}=other.data.result;
  const otherStarted=await host.botRequest({method:"session_start",session_id,generation,operation_key:"group-other-start"});
  expect(otherStarted.data?.result?.state,JSON.stringify(otherStarted.error)).toBe("ready");
  await page.getByRole("button",{name:"管理群聊"}).click();
  await dialog.getByRole("button",{name:"主话题",exact:true}).click();
  await expect(dialog.getByLabel("最近群消息")).toContainText("已受理",{timeout:15000});
  const target=sent.data.result.targets[0];
  expect(target.thread_id).toBeTruthy();expect(target.turn_id).toBeTruthy();
  await dialog.getByRole("button",{name:"查看答复"}).click();
  await expect(dialog.getByText(/尚未读到本轮/)).toBeVisible();
  const longReply="片".repeat(3999)+"𠮷"+"头".repeat(18000)+"片头核对完毕";
  await writeFile(host.folder+"/control.json",JSON.stringify({action:"complete",action_thread_id:target.thread_id,answer_text:longReply,answer_phase:"final_answer"}));
  await expect.poll(async()=>(await host.botRequest({method:"session_read",session_id:first})).data.state).toBe("ready");
  await dialog.getByRole("button",{name:"查看答复"}).click();
  const preview=(await host.botRequest({method:"session_read",session_id:first,format:"conversation"})).data.conversation;
  expect(preview.text_truncated).toBe(true);
  expect(preview.messages[0].text.length).toBe(3999);
  await expect(dialog.getByText("片头核对完毕")).toHaveText(longReply);
  expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(1);
  const side=(await host.botRequest({method:"session_read",session_id:second})).data;
  const started=await host.botRequest({method:"session_start",session_id:second,generation:side.generation,operation_key:"group-side-start"});
  expect(started.data?.result?.state,JSON.stringify(started.error)).toBe("ready");
  await dialog.getByRole("button",{name:"返回群聊"}).click();
  await dialog.getByRole("button",{name:"片头",exact:true}).click();
  await expect(dialog.getByLabel("最近群消息")).toBeEmpty();
  const recipient=dialog.getByRole("checkbox",{name:"校对"});
  await recipient.click();await expect(recipient).toBeChecked({timeout:15000});
  const peer=dialog.getByRole("checkbox",{name:"分镜"});
  await peer.click();await expect(peer).toBeChecked({timeout:15000});
  await dialog.getByLabel("群消息",{exact:true}).fill("再检查时间线");
  await dialog.getByLabel("群消息",{exact:true}).evaluate((field:HTMLTextAreaElement)=>{
    field.setSelectionRange(1,3);
    const clipboardData=new DataTransfer();clipboardData.setData("text/plain","核\u202e对");
    field.dispatchEvent(new ClipboardEvent("paste",{clipboardData,bubbles:true,cancelable:true}));
  });
  await expect(dialog.getByRole("alert")).toContainText("隐藏字符");
  let lost=false;
  await page.route("**/rpc",async route=>{
    if(!lost&&route.request().postDataJSON()?.args?.[1]?.input?.method==="group_send"){
      await route.fetch();lost=true;await route.abort();return;
    }
    await route.continue();
  });
  await dialog.getByRole("button",{name:"发送给所选成员"}).click();
  await expect(dialog.getByRole("button",{name:"查询原群消息"})).toBeVisible({timeout:15000});
  await expect(dialog.getByLabel("群消息",{exact:true})).toHaveValue("再核对时间线");
  await expect(dialog.getByRole("button",{name:"发送给所选成员"})).toBeDisabled();
  await expect(dialog.getByRole("button",{name:"清空"})).toBeDisabled();
  await expect(recipient).toBeDisabled();await expect(peer).toBeDisabled();
  await dialog.getByRole("button",{name:"关闭群聊管理"}).click();
  await expect(dialog).toBeHidden();
  await page.getByRole("button",{name:"管理群聊"}).click();
  await expect(dialog.getByLabel("群消息",{exact:true})).toHaveValue("再核对时间线");
  await expect(recipient).toBeChecked();await expect(peer).toBeChecked();
  await dialog.getByRole("button",{name:"查询原群消息"}).click();
  await expect(dialog.getByLabel("最近群消息").getByText(/再核对时间线/)).toContainText("分镜 已受理",{timeout:15000});
  const messages=(await host.botRequest({method:"group_messages",group_id,thread_id:current.threads[1].thread_id})).data.messages;
  expect(messages).toHaveLength(1);
  const [delivery]=messages;
  expect(delivery.result.delivery).toBe("accepted");
  expect(delivery.result.data).toBe("再核对时间线");
  expect(delivery.result.targets.map((t:any)=>t.session_id)).toEqual([second,session_id]);
  expect((await host.botRequest({method:"operation",operation_key:delivery.operation_key})).data).toEqual(delivery);
  expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(3);
  for(const [index,member] of [...delivery.result.targets.entries()].reverse()){
   const answer=`第 ${index+1} 位复核完成`;
   await writeFile(host.folder+"/control.json",JSON.stringify({action:"complete",action_thread_id:member.thread_id,answer_text:answer,answer_phase:"final_answer"}));
   await expect.poll(async()=>(await host.botRequest({method:"session_read",session_id:member.session_id})).data.state).toBe("ready");
   await dialog.getByRole("button",{name:"查看答复"}).nth(index).click();
   await expect(dialog.getByLabel("最近群消息").locator("small span")).toHaveText([answer]);
  }
  await writeFile(host.folder+"/control.json",JSON.stringify({reject_thread_id:delivery.result.targets[1].thread_id}));
  const partial={...send,thread_id:current.threads[1].thread_id,data:"再核对一次",operation_key:"group-partial",targets:delivery.result.targets.map(({session_id,generation}:any)=>({session_id,generation}))};
  const receipt=await host.botRequest(partial);
  expect(receipt.data?.result?.delivery,JSON.stringify(receipt)).toBe("partial");
  expect(receipt.data.result.targets.map((t:any)=>t.state)).toEqual(["succeeded","rejected"]);
  expect((await host.botRequest({method:"operation",operation_key:partial.operation_key})).data).toEqual(receipt.data);
  expect((await host.botRequest(partial)).data).toEqual(receipt.data);
  await dialog.getByRole("button",{name:"关闭群聊管理"}).click();
  await page.getByRole("button",{name:"管理群聊"}).click();
  await dialog.getByRole("button",{name:current.threads[1].title,exact:true}).click();
  await expect(dialog.getByLabel("最近群消息")).toContainText(/再核对时间线[\s\S]*再核对一次/);
  const reopened=await host.botRequest({method:"group_messages",group_id,thread_id:partial.thread_id});
  expect(reopened.data.messages.map((row:any)=>row.operation_key)).toEqual([delivery.operation_key,partial.operation_key]);
  expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(5);
 }finally{await page.close();await host.close();}
});

test("Bot 分组刷新保留，搜索优先名称并穿透折叠组",async({page})=>{
 test.setTimeout(90000);
 let member="";
 const errors:string[]=[];page.on("pageerror",error=>errors.push(error.message));
 const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"普通会话"},false,true);
 try{
  for(const [name,purpose] of [["校对","整理分镜资料"],["分镜","检查镜头衔接"]]){
   const result=await host.botRequest({method:"create",config:{name,purpose,execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"sidebar-"+name.length+"-"+(name==="校对"?1:2)});
   expect(result.status,result.error?.message).toBe("succeeded");
   if(name==="分镜")member=result.data.bot_ref.bot_id;
  }
  await connectSessionWorkspacePage(page,host);
  const nav=page.locator(".execution-navigation:visible"),rows=nav.locator(".external-bot-row");
  await expect(rows).toHaveCount(2);
  await nav.getByRole("button",{name:"设置分组 分镜"}).click();
  const group=nav.getByLabel("分组名称");
  await group.fill("制作");await group.press("Enter");
  const header=nav.getByRole("button",{name:"制作 (1)"});
  const order=nav.locator(".bot-subgroup,.external-bot-row");
  await header.click();
  await expect(rows).toHaveCount(1);
  const first=await order.first().textContent();
  await header.press(first?.includes("制作")?"Alt+ArrowDown":"Alt+ArrowUp");
  await expect(order.first()).not.toHaveText(first!);
  const moved=await order.first().textContent();
  host.broadcast({type:"bots/session-states",activity:[{bot_id:member,work_ref:host.work,state:"waiting"}]});
  host.broadcast({type:"bots/activity",bot_id:member,kind:"items"});
  await expect(header.getByRole("img",{name:"需要你答复"})).toBeVisible();
  const split=nav.getByRole("separator",{name:"调整 Bots 与作品高度"});
  const before=await split.evaluate(el=>el.parentElement!.offsetHeight);
  await split.press("ArrowDown");
  await expect(split).toHaveAttribute("aria-valuenow",String(before+8));
  await page.reload();
  await expect(nav.getByRole("button",{name:"制作 (1)"})).toHaveAttribute("aria-expanded","false");
  await expect(order.first()).toHaveText(moved!);
  await expect(split).toHaveAttribute("aria-valuenow",String(before+8));
  const search=nav.getByRole("searchbox");
  await search.fill("分镜");await expect(rows).toHaveCount(2);
  await expect(rows.first().locator("strong mark")).toHaveText("分镜");
  await expect(rows.last().locator("small mark")).toHaveText("分镜");
  await search.press("ArrowDown");await expect(rows.first()).toBeFocused();
  await rows.first().press("Escape");await expect(search).toBeFocused();
  await search.press("Escape");await expect(rows).toHaveCount(1);
  await rows.first().hover();await page.mouse.down();await header.hover();await header.hover();
  await expect(nav.locator('[data-bot-drop="join"]')).toHaveCSS("outline-style","solid");
  await page.keyboard.press("Escape");await page.mouse.up();
  await expect(nav.locator("[data-bot-drop]")).toHaveCount(0);
  await rows.first().dragTo(header);
  await expect(nav.getByRole("button",{name:"制作 (2)"})).toHaveAttribute("aria-expanded","false");
  await expect(rows).toHaveCount(0);
  expect(errors).toEqual([]);
  expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{await page.close();await host.close();}
});

for(const surface of ["gui","tui"] as const)test(surface+" 打开资料文件保留原聊天与输入，关闭回到原输入位置",async({page},info)=>{
 test.setTimeout(60000);
 const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"普通会话"},false,true),errors:string[]=[];page.on("pageerror",error=>errors.push(error.message));
 const request=async(input:any)=>{const value=await host.botRequest(input);expect(value.status,value.error?.message).toBe("succeeded");return value.data;};
 const releaseResize=Promise.withResolvers<void>();
 let resizePending=false;
 try{
  const bot=await request({method:"create",config:{name:"资料与聊天 "+surface,purpose:"保留原聊天和作者判断。",execution:{provider_id:"codex",surface,model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"active-home-bot"});
  const created=(await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"active-home-chat"})).result;
  const original=(await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"active-home-start"})).result;
  if(surface==="tui")await page.route("**/rpc",async route=>{
   const call=route.request().postDataJSON();
   const input=call?.args?.[1]?.input;
   if(!resizePending&&input?.method==="session_resize"&&input.session_id===original.session_id){
    resizePending=true;
    await releaseResize.promise;
   }
   await route.continue();
  });
  await request({method:"session_draft",session_id:original.session_id,generation:original.generation,data:"保留原聊天的草稿。",operation_key:"active-home-draft"});
  const read=()=>request({method:"session_read",session_id:original.session_id,format:"conversation"});
  await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();const bots=page.getByRole("region",{name:"Bots",exact:true});await expect(bots.locator(".bot-main")).toHaveAttribute("data-session-id",original.session_id,{timeout:20000});
  if(surface==="tui")await expect.poll(()=>resizePending).toBe(true);
  await bots.getByRole("button",{name:"Bot 设置",exact:true}).click();await bots.locator('[data-bot-field="soul"]').click();await bots.getByRole("button",{name:"作为文件打开",exact:true}).click();
  await expect(bots.getByRole("tabpanel",{name:"SOUL.md",exact:true})).toBeVisible();const input=bots.locator(".bot-workspace-document:not([hidden]) textarea");await expect(input).toBeFocused();
  releaseResize.resolve();
  await input.pressSequentially("资料输入只进入这份文稿。");
  const originalEditor=await input.elementHandle(),panes=bots.locator(".execution-pane"),home=panes.first();
  await home.getByRole("tab",{name:"SOUL.md",exact:true}).press("Shift+F10");
  await page.getByRole("menuitem",{name:"移动标签到分屏",exact:true}).press("ArrowRight");
  await page.getByRole("menuitem",{name:"向右",exact:true}).press("Enter");
  const side=panes.nth(1);
  await expect(side.locator("textarea")).toBeFocused();
  expect(await side.locator("textarea").evaluate((element,old)=>element===old,originalEditor)).toBe(true);
  await expect(side.locator("textarea")).toHaveValue(/资料输入只进入这份文稿/);
  if(surface==="gui"){
   const sideId=await side.getAttribute("data-pane-id");
   await page.evaluate(()=>(window as any).sessionFixture.beforeClose());
   await page.reload();
   await page.locator(".external-bot-row").click();
   await expect(side).toHaveAttribute("data-pane-id",sideId!);
   await expect(side).toHaveAttribute("data-active","true");
   await expect(side.getByRole("tab",{name:"SOUL.md",exact:true})).toHaveAttribute("aria-selected","true");
   await expect(side.getByRole("textbox",{name:"Bot 灵魂文稿",exact:true})).toHaveValue(/资料输入只进入这份文稿/);
   await expect(home.getByRole("tab",{name:"主聊天",exact:true})).toBeVisible();
  }
  const sideTab=side.getByRole("tab",{name:"SOUL.md",exact:true});
  await sideTab.click({button:"right"});
  const moveMenu = page.getByRole("menuitem",{name:"移动到已有窗格",exact:true});
  await moveMenu.hover();
  await expect(moveMenu).toHaveAttribute("aria-expanded","true");
  if(surface==="tui"){
   await page.evaluate(async()=>{
    const settings=(window as any).hetuDesktop.settings;
    const current=await settings("get");
    await settings("update",{expected_revision:current.revision,patch:{agent_session:{terminal_font_size:19}}});
   });
   await expect(home.locator(".codex-terminal")).toHaveAttribute("data-terminal-metrics",/"fontSize":19/);
   await expect(moveMenu).toHaveAttribute("aria-expanded","true");
   const viewport=page.viewportSize()!;
   await page.setViewportSize({width:viewport.width,height:viewport.height+40});
   await expect(moveMenu).toHaveCount(0);
   await sideTab.click({button:"right"});
   await moveMenu.hover();
  }
  await page.getByRole("menuitem",{name:/^窗格 1/}).click();
  await expect(home.getByRole("textbox",{name:"Bot 灵魂文稿",exact:true})).toBeFocused();
  await expect(side.getByRole("tab",{name:"SOUL.md",exact:true})).toHaveCount(0);
  await side.locator('summary[aria-label="聊天操作"]').click();
  await side.getByRole("button",{name:"关闭窗格",exact:true}).click();
  await expect(panes).toHaveCount(1);
  await expect(home.locator(".bot-main")).toHaveAttribute("data-session-id",original.session_id);
  await expect(home.getByRole("tab",{name:"主聊天",exact:true})).toBeEnabled();
  await input.focus();
  await expect(input).toBeFocused();
  const during=await read();expect(during.thread_id).toBe(original.thread_id);expect(during.generation).toBe(original.generation);expect(during.draft).toBe("保留原聊天的草稿。");expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);expect((await host.wire()).filter(row=>row.kind==="native-input").map(row=>row.data).join("")).not.toContain("资料输入只进入");
  await page.keyboard.press("Control+Tab");await expect(bots.getByRole("tab",{name:"SOUL.md",exact:true})).toHaveAttribute("aria-selected","false");await page.keyboard.press("Control+Tab");await expect(input).toBeFocused();
  await bots.getByRole("button",{name:"关闭预览 SOUL.md",exact:true}).click();await expect(bots.getByRole("tab",{name:"SOUL.md",exact:true})).toHaveCount(0);
  const chatInput=bots.locator(surface==="tui"?".xterm-helper-textarea":".agent-prompt-editor");await expect(chatInput).toBeFocused();
  if(surface==="gui")await expect(chatInput).toContainText("保留原聊天的草稿。");else await expect(bots.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");
  const modifier=process.platform==="darwin"?"Meta":"Control";
  await page.keyboard.press(modifier+"+Shift+t");
  await expect(input).toBeFocused();
  const soulTab=bots.getByRole("tab",{name:"SOUL.md",exact:true});
  await soulTab.press("Shift+F10");
  await expect(page.getByRole("menuitem",{name:"关闭左侧标签",exact:true})).toBeDisabled();
  await page.keyboard.press("Escape");
  const homeTab=bots.getByRole("tab",{name:"主聊天",exact:true});
  await homeTab.click({button:"right"});
  await page.getByRole("menuitem",{name:"关闭右侧标签",exact:true}).click(); await page.getByRole("dialog",{name:"关闭右侧标签？",exact:true}).getByRole("button",{name:"关闭标签",exact:true}).click();
  await expect(soulTab).toHaveCount(0);
  await expect(chatInput).toBeFocused();
  const saved=await request({method:"home_get",bot_id:bot.bot_ref.bot_id,path:"SOUL.md"});
  expect(saved.content).toContain("资料输入只进入这份文稿。");
  await page.keyboard.press(modifier+"+Shift+t");
  await expect(input).toBeFocused();
  await page.keyboard.press(modifier+"+w");
  await expect(soulTab).toHaveCount(0);
  await expect(chatInput).toBeFocused();
  const after=await read();expect(after.thread_id).toBe(original.thread_id);expect(after.generation).toBe(original.generation);expect((await request({method:"sessions",bot_id:bot.bot_ref.bot_id})).total).toBe(1);
  await writeFile(info.outputPath("result.json"),JSON.stringify({surface,original_thread_retained:true,input_generation_retained:true,draft_retained:true,no_model_turn:true},null,2)+"\n");
 }finally{releaseResize.resolve();await writeFile(info.outputPath("fixture.json"),JSON.stringify({folder:host.folder,collaboration:host.collaboration},null,2)+"\n");await writeFile(info.outputPath("calls.json"),JSON.stringify(host.calls,null,2)+"\n");if(info.status!==info.expectedStatus)await page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});await page.close();await host.close();expect(errors).toEqual([]);}
});

for(const surface of ["tui","gui"] as const)test(`Bot ${surface==="tui"?"终端":"聊天"}文件定位复用原资料并保留原文`, async ({page}) => {
  test.setTimeout(60000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"普通会话"},false,true);
  try{
    const request=async(input:Record<string,unknown>)=>{
      const receipt=await host.botRequest(input);
      expect(receipt.status,receipt.error?.message).toBe("succeeded");
      return receipt.data;
    };
    const bot=await request({method:"create",config:{name:"文稿定位",purpose:"核对原资料。",execution:{provider_id:"codex",surface,model_id:"gpt-6.1-sol"}},operation_key:"location-bot"});
    const read=()=>request({method:"home_get",bot_id:bot.bot_ref.bot_id,path:"SOUL.md"});
    const file=await read();
    await request({method:"home_write",expected_ref:file.bot_ref,expected_file_ref:file.file_ref,content:"首行\n第二行",operation_key:"location-soul"});
    const saved=await read();
    const created=(await request({method:"session_create",expected_ref:saved.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"location-chat"})).result;
    const original=(await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"location-start"})).result;
    if(surface==="tui")await request({method:"session_input",session_id:original.session_id,generation:original.generation,data:"\x1b[2J\x1b[HSOUL.md:2:2\r\n",operation_key:"location-print"});
    else {
      const sent=await host.botRequest({method:"session_send",session_id:original.session_id,generation:original.generation,data:"定位资料",operation_key:"location-ask"});
      expect(["succeeded","unknown"]).toContain(sent.status);
      const live=await request({method:"session_read",session_id:original.session_id});
      await writeFile(host.folder+"/control.json",JSON.stringify({action:"complete",action_thread_id:live.thread_id,answer_text:"[查看原稿](SOUL.md:2:2)",answer_phase:"final_answer"}));
    }
    await connectSessionWorkspacePage(page,host);
    await page.locator(".external-bot-row").click();
    const bots=page.getByRole("region",{name:"Bots",exact:true});
    if(surface==="tui"){
      await expect(bots.locator(".codex-terminal:visible")).toHaveAttribute("data-terminal-input-ready","true",{timeout:20000});
      await expect(bots.locator(".xterm-accessibility-tree > div").first()).toContainText("SOUL.md:2:2");
      const screen=bots.locator(".xterm-screen");
      await screen.hover({position:{x:24,y:8}});
      await expect(screen).toHaveClass(/xterm-cursor-pointer/);
      await screen.click({position:{x:24,y:8}});
    }else await bots.getByRole("button",{name:"查看原稿",exact:true}).click({timeout:15000});
    const editor=bots.getByRole("textbox",{name:"Bot 灵魂文稿"});
    await expect(editor).toBeFocused();
    await expect.poll(()=>editor.evaluate((node:HTMLTextAreaElement)=>node.selectionStart)).toBe(4);
    expect((await read()).file_ref).toEqual(saved.file_ref);
  }finally{await page.close();await host.close();}
});

test("Bot 右键重置终端与清屏保留原线程，重开后接续新输出", async ({page}) => {
  test.setTimeout(75000);
  const host = await sessionWorkspaceHost({client:"codex", surface:"gui", title:"普通会话"}, false, true);
  try {
    const request = async (input: Record<string, unknown>) => {
      const receipt = await host.botRequest(input);
      expect(receipt.status, receipt.error?.message).toBe("succeeded");
      return receipt.data;
    };
    const bot = await request({method:"create", config:{name:"终端清屏", purpose:"验证原终端输出。", execution:{provider_id:"codex",surface:"tui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}}, operation_key:"clear-bot"});
    const created = (await request({method:"session_create", expected_ref:bot.bot_ref, chat_kind:"home", expected_home_session_id:null, operation_key:"clear-bot-chat"})).result;
    const original = (await request({method:"session_start", session_id:created.session_id, generation:created.generation, operation_key:"clear-bot-start"})).result;
    const target = {session_id:original.session_id, generation:original.generation};
    const start = "BOT-CLEAR-OLD\r\nBOT-CLEAR-KEEP\x1b[?1049h\x1b[HBOT-RESET-ALTERNATE\x1b[?1;66;2004h";
    await request({method:"session_input", ...target, data:start, operation_key:"clear-bot-before"});
    await connectSessionWorkspacePage(page, host);
    await page.locator(".external-bot-row").click();
    const screen = page.getByRole("region", {name:"Bots", exact:true}).locator(".codex-terminal:visible");
    const rows = screen.locator(".xterm-accessibility-tree");
    await expect(screen).toHaveAttribute("data-terminal-input-ready", "true", {timeout: 20000});
    await expect(rows).toContainText("BOT-RESET-ALTERNATE");
    await expect(rows).not.toContainText("BOT-CLEAR-OLD");
    await screen.click({button:"right"});
    await page.getByRole("menuitem", {name:"复制上下文", exact:true}).click();
    await expect.poll(() => host.calls.filter(row => row.method === "copy").at(-1)?.args[0])
      .toContain("BOT-CLEAR-OLD\nBOT-CLEAR-KEEP\nBOT-RESET-ALTERNATE");
    await expect(screen.locator(".xterm-helper-textarea")).toBeFocused();
    await screen.click({button:"right"});
    await page.getByRole("menuitem", {name:"重置终端", exact:true}).click();
    await expect(rows).toContainText("BOT-CLEAR-OLD");
    await expect(rows).not.toContainText("BOT-RESET-ALTERNATE");
    await screen.click({button:"right"});
    await page.getByRole("menuitem", {name:"清屏", exact:true}).click();
    const read = () => request({method:"session_read", session_id:target.session_id});
    await expect.poll(async()=>(await read()).terminal_clear_sequence??0,{timeout:15000}).toBeGreaterThan(0);
    await expect(rows).not.toContainText("BOT-CLEAR-OLD",{timeout:15000});
    await expect(rows).toContainText("BOT-CLEAR-KEEP");
    const cleared = await read();
    expect(cleared.output).toBe("");
    await request({method:"session_input", ...target, data:"-AFTER", operation_key:"clear-bot-after"});
    await expect(rows).toContainText("BOT-CLEAR-KEEP-AFTER");
    await page.reload();
    await page.locator(".external-bot-row").click();
    await expect(screen).toHaveAttribute("data-terminal-input-ready", "true", {timeout: 20000});
    await expect(rows).toContainText("BOT-CLEAR-KEEP-AFTER");
    await expect(rows).not.toContainText("BOT-CLEAR-OLD");
    await expect(screen).toHaveAttribute("data-terminal-generation", String(target.generation));
    const reopened = await read();
    expect(reopened.thread_id).toBe(original.thread_id);
    expect(reopened.terminal_clear_sequence).toBe(cleared.terminal_clear_sequence);
    await screen.locator(".xterm-helper-textarea").press("ArrowUp");
    const wire = async () => (await host.wire()).filter(row=>row.kind==="native-input").map(row=>row.data).join("");
    await expect.poll(wire).toBe(start + "-AFTER\x1b[A");
  } finally {
    await page.close();
    await host.close();
  }
});

test("Bot 切换读取失败后原终端继续观察同一线程",async({page})=>{
  test.setTimeout(90000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"普通会话"},false,true);
  try{
    const request=async(input:Record<string,unknown>)=>{
      const receipt=await host.botRequest(input);
      expect(receipt.status,receipt.error?.message).toBe("succeeded");
      return receipt.data;
    };
    const execution={provider_id:"codex",surface:"tui",model_id:"gpt-6.1-sol"};
    const bot=await request({method:"create",config:{name:"终端观察",purpose:"核对原终端",execution},operation_key:"observe-bot"});
    const home=(await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"observe-home"})).result;
    const running=(await request({method:"session_start",session_id:home.session_id,generation:home.generation,operation_key:"observe-start"})).result;
    const side=(await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"side",execution:{...execution,surface:"gui"},operation_key:"observe-side"})).result;
    await connectSessionWorkspacePage(page,host);
    await page.locator(".external-bot-row").click();
    const terminal=page.locator(".codex-terminal:visible");
    await expect(terminal).toHaveAttribute("data-terminal-input-ready","true",{timeout:20000});
    let failed=false;
    await page.route("**/rpc",async route=>{
      const arg=route.request().postDataJSON().args?.[1];
      if(failed||!arg?.view_id||arg.input?.method!=="session_read"||arg.input.session_id!==side.session_id)return route.continue();
      failed=true;
      // 让旧终端经历至少一次轮询。
      await new Promise(resolve=>setTimeout(resolve,1100));
      await route.fulfill({json:{error:"测试聊天读取失败"}});
    });
    const title=(await request({method:"session_read",session_id:side.session_id,format:"conversation"})).title;
    await page.locator(".bot-sidebar-chat").filter({hasText:title}).click();
    await expect.poll(()=>failed,{timeout:20000}).toBe(true);
    await expect(page.getByRole("status",{name:"操作反馈"})).toContainText("测试聊天读取失败",{timeout:20000});
    await request({method:"session_input",session_id:home.session_id,generation:running.generation,data:"BOT-AFTER-ROLLBACK",operation_key:"observe-output"});
    await expect(terminal.locator(".xterm-accessibility-tree")).toContainText("BOT-AFTER-ROLLBACK",{timeout:15000});
    expect((await request({method:"session_read",session_id:home.session_id,format:"conversation"})).thread_id).toBe(running.thread_id);
  }finally{await page.close();await host.close();}
});

test("Bot 终端选区追加到后台主聊天并可新建旁支草稿", async ({page}) => {
  test.setTimeout(120000);
  await page.setViewportSize({width:1400,height:900});
  const host = await sessionWorkspaceHost({client:"codex",surface:"gui",title:"普通会话"},false,true);
  try {
    const request = async (input:Record<string,unknown>) => {
      const receipt = await host.botRequest(input);
      expect(receipt.status,receipt.error?.message).toBe("succeeded");
      return receipt.data;
    };
    const execution = {provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"};
    const bot = await request({method:"create",config:{name:"终端引用",purpose:"核对聊天草稿",execution},operation_key:"quote-bot"});
    const home = (await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"quote-home"})).result;
    const side = (await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"side",execution:{...execution,surface:"tui"},operation_key:"quote-side"})).result;
    const running = (await request({method:"session_start",session_id:side.session_id,generation:side.generation,operation_key:"quote-start"})).result;
    const read = (id:string) => request({method:"session_read",session_id:id,format:"conversation"});
    await request({method:"session_input",session_id:side.session_id,generation:running.generation,data:"BOT-TERMINAL-QUOTE",operation_key:"quote-output"});
    await connectSessionWorkspacePage(page,host);
    await page.locator(".external-bot-row").click();
    const bots = page.getByRole("region",{name:"Bots",exact:true});
    const input = bots.getByRole("textbox",{name:"发送给助手",exact:true});
    await input.fill("保留 Bot 未发送稿");
    await input.blur();
    const title = (await bots.locator(".execution-pane").getByRole("tab",{selected:true}).textContent())!.trim();
    await bots.locator(".bot-sidebar-chat").filter({hasText:(await read(side.session_id)).title}).click();
    const screen = bots.locator(".codex-terminal");
    await expect(screen).toHaveAttribute("data-terminal-input-ready","true",{timeout:20000});
    const terminal = screen.locator(".xterm-helper-textarea");
    await expect(screen.locator(".xterm-accessibility-tree")).toContainText("BOT-TERMINAL-QUOTE");
    await terminal.press("Shift+F10");
    await page.getByRole("menuitem",{name:"全选",exact:true}).click();
    await terminal.press("Shift+F10");
    await page.getByRole("menuitem",{name:"添加到聊天",exact:true}).press("ArrowRight");
    const menu = page.getByRole("menu",{name:"终端操作",exact:true});
    await page.getByRole("menuitem",{name:title,exact:true}).press("Enter");
    await expect(menu).toHaveCount(0);
    await expect(bots.locator(".execution-pane").getByRole("tab",{name:title,exact:true})).toHaveAttribute("aria-selected","true",{timeout:20000});
    await expect(input).toBeFocused();
    await expect.poll(async()=>(await read(home.session_id)).draft).toContain("BOT-TERMINAL-QUOTE");
    expect((await read(home.session_id)).draft).toMatch(/^保留 Bot 未发送稿/);
    await bots.locator(".bot-sidebar-chat").filter({hasText:(await read(side.session_id)).title}).click();
    await expect(screen).toHaveAttribute("data-terminal-input-ready","true");
    await terminal.press("Shift+F10");
    await page.getByRole("menuitem",{name:"全选",exact:true}).click();
    await terminal.press("Shift+F10");
    await page.getByRole("menuitem",{name:"添加到聊天",exact:true}).press("ArrowRight");
    await page.getByRole("menuitem",{name:"新建聊天…",exact:true}).press("Enter");
    const dialog=page.getByRole("dialog",{name:"新的旁支聊天",exact:true});
    let release!:()=>void,creates=0;
    const hold=new Promise<void>(resolve=>{release=resolve;});
    await page.route("**/rpc",async route=>{
      if(route.request().postDataJSON()?.args?.[1]?.input?.method!=="session_create")return route.continue();
      creates++;
      const response=await route.fetch();
      await hold;
      await route.fulfill({response});
    });
    try{
      await dialog.getByRole("button",{name:"开始聊天",exact:true}).click();
      await expect.poll(()=>creates).toBe(1);
      await page.keyboard.press("Enter");
      await page.keyboard.press("Escape");
      await expect(page.locator(".bot-side-chat-dialog [role=status]")).toHaveText("正在打开旁支聊天…");
    }finally{release();}
    await expect(page.locator(".bot-side-chat-dialog")).toHaveCount(0,{timeout:30000});
    await expect(input).toContainText("BOT-TERMINAL-QUOTE",{timeout:30000});
    await expect(page.getByRole("status",{name:"操作反馈"})).not.toContainText("旧请求未发送");
    expect(creates).toBe(1);
    const listed = await request({method:"sessions",bot_id:bot.bot_ref.bot_id,limit:10});
    expect(listed.home_session_id).toBe(home.session_id);
    const newChat = listed.sessions.find((entry:any)=>![home.session_id,side.session_id].includes(entry.session_id));
    expect(await read(newChat.session_id)).toMatchObject({draft:expect.stringContaining("BOT-TERMINAL-QUOTE"),surface:"gui"});
    expect((await read(home.session_id)).draft).toMatch(/^保留 Bot 未发送稿/);
    expect(await read(side.session_id)).toMatchObject({generation:running.generation,thread_id:running.thread_id});

    await bots.locator(".bot-sidebar-chat").filter({hasText:(await read(side.session_id)).title}).click();
    await expect(screen).toHaveAttribute("data-terminal-input-ready","true");
    await terminal.press("Shift+F10");
    await page.getByRole("menuitem",{name:"在新会话中接续…",exact:true}).click();
    const continuation=page.getByRole("dialog",{name:"在新会话中接续",exact:true});
    await expect(continuation.locator("pre")).toContainText("BOT-TERMINAL-QUOTE");
    const continuationDraft=await continuation.locator("pre").textContent();
    await continuation.getByRole("button",{name:"创建接续聊天",exact:true}).click();
    await expect(page.locator(".bot-side-chat-dialog")).toHaveCount(0,{timeout:30000});
    await expect(input).toContainText("BOT-TERMINAL-QUOTE",{timeout:30000});
    const after=await request({method:"sessions",bot_id:bot.bot_ref.bot_id,limit:10});
    expect(after.home_session_id).toBe(home.session_id);
    const branches=after.sessions.filter((entry:any)=>!listed.sessions.some((previous:any)=>previous.session_id===entry.session_id));
    expect(branches).toHaveLength(1);
    expect(await read(branches[0].session_id)).toMatchObject({draft:continuationDraft,surface:"gui"});
    expect(await read(side.session_id)).toMatchObject({generation:running.generation,thread_id:running.thread_id});
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  } finally {
    await page.close();
    await host.close();
  }
});

test("Bot 的未发送终端引用按原操作键送入现有线程", async () => {
  test.setTimeout(75000);
  const host = await sessionWorkspaceHost({client:"codex",surface:"gui",title:"普通会话"},false,true);
  try {
    const request = async (input:Record<string,unknown>) => {
      const receipt = await host.botRequest(input);
      expect(receipt.status,receipt.error?.message).toBe("succeeded");
      return receipt.data;
    };
    await writeFile(host.folder+"/control.json",JSON.stringify({crew_prompt_frame:true}));
    const bot = await request({method:"create",config:{
      name:"终端接收引用",purpose:"验证原操作回执",
      execution:{provider_id:"codex",surface:"tui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"},
    },operation_key:"receive-quote-bot"});
    const created = (await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"receive-quote-chat"})).result;
    const target = (await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"receive-quote-start"})).result;
    await expect.poll(async()=>(await request({method:"session_read",session_id:target.session_id})).output)
      .toContain("Ask Codex to do anything");
    const fixed = {
      method:"session_paste",session_id:target.session_id,generation:target.generation,
      terminal_quote_thread_id:target.thread_id,data:"终端引用\n原输出",operation_key:"receive-quote-paste",
    };
    const receipt = await request(fixed);
    expect(receipt).toMatchObject({state:"succeeded",result:{session_id:target.session_id,generation:target.generation,delivery:"written"}});
    const recovered = await request({method:"operation",operation_key:fixed.operation_key});
    expect(recovered).toMatchObject({state:"succeeded",result:{session_id:target.session_id,thread_id:target.thread_id}});
    const wire = await host.wire();
    expect(wire.filter(row=>row.kind==="native-input"&&row.thread===target.thread_id&&row.data.includes("原输出")))
      .toMatchObject([{data:"\x1b[200~终端引用\n原输出\x1b[201~"}]);
    expect(wire.filter(row=>row.method==="turn/start")).toHaveLength(0);
  } finally {
    await host.close();
  }
});

test("Bot 终端可接续到保留同一 Bot 的新终端", async ({page}) => {
  test.setTimeout(120000);
  await page.setViewportSize({width:1400,height:900});
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"普通会话"},false,true);
  try {
    const request=async (input:Record<string,unknown>)=>{
      const receipt=await host.botRequest(input);
      expect(receipt.status,receipt.error?.message).toBe("succeeded");
      return receipt.data;
    };
    await writeFile(host.folder+"/control.json",JSON.stringify({crew_prompt_frame:true,crew_terminal_output:"BOT-NEW-PTY-CONTINUATION"}));
    const execution={provider_id:"codex",surface:"tui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"};
    const bot=await request({method:"create",config:{name:"终端接续",purpose:"回读接续草稿",execution},operation_key:"continuation-bot"});
    const home=(await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"continuation-home"})).result;
    const original=(await request({method:"session_start",session_id:home.session_id,generation:home.generation,operation_key:"continuation-start"})).result;
    const read=(id:string)=>request({method:"session_read",session_id:id,format:"conversation"});
    await writeFile(host.folder+"/control.json",JSON.stringify({
      crew_prompt_frame:true,crew_terminal_output:"BOT-NEW-PTY-CONTINUATION",continuation_thread:original.thread_id,
      continuation_pages:{first:{data:[{id:"bot-original-turn",status:"completed",items:[
        {type:"agentMessage",id:"bot-original-reply",text:"原生 Bot 接续全文"},
      ]}],nextCursor:null}},
    }));
    await connectSessionWorkspacePage(page,host);
    await page.locator(".external-bot-row").click();
    const bots=page.getByRole("region",{name:"Bots",exact:true});
    const terminal=bots.locator(".codex-terminal:visible");
    await expect(terminal).toHaveAttribute("data-terminal-input-ready","true",{timeout:20000});
    await terminal.locator(".xterm-helper-textarea").press("Control+u");
    await expect(terminal.locator(".xterm-accessibility-tree")).toContainText("BOT-NEW-PTY-CONTINUATION",{timeout:20000});
    await terminal.locator(".xterm-helper-textarea").press("Shift+F10");
    await page.getByRole("menuitem",{name:"在新会话中接续…",exact:true}).click();
    const dialog=page.getByRole("dialog",{name:"在新会话中接续",exact:true});
    await expect(dialog.locator("pre")).toContainText("原生 Bot 接续全文");
    const draft=await dialog.locator("pre").textContent();
    await dialog.getByRole("button",{name:"终端",exact:true}).click();
    await dialog.getByRole("button",{name:"创建接续终端",exact:true}).click();
    const place=bots.getByRole("button",{name:"放入终端",exact:true});
    await expect(place).toBeVisible({timeout:30000});
    const list=await request({method:"sessions",bot_id:bot.bot_ref.bot_id,limit:10});
    expect(list.home_session_id).toBe(home.session_id);
    const branches=list.sessions.filter((row:any)=>row.session_id!==home.session_id);
    expect(branches).toHaveLength(1);
    const target=await read(branches[0].session_id);
    expect(target).toMatchObject({surface:"tui",draft});
    expect(target.thread_id).not.toBe(original.thread_id);
    const pasted=async()=>(await host.wire()).filter(row=>row.kind==="native-input"&&row.thread===target.thread_id&&row.data.includes("\x1b[200~"));
    expect(await pasted()).toEqual([]);
    await expect(terminal).toHaveAttribute("data-terminal-input-ready","true",{timeout:20000});
    await request({method:"session_input",session_id:target.session_id,generation:target.generation,data:"\x15",operation_key:"continuation-target-prompt"});
    await expect.poll(async()=>(await read(target.session_id)).terminal_quote_ready).toBe(true);
    await expect(place).toBeEnabled({timeout:15000});
    await place.click();
    await expect(place).toHaveCount(0,{timeout:20000});
    expect((await pasted()).map(row=>row.data)).toEqual(["\x1b[200~"+draft+"\x1b[201~"]);
    expect((await read(target.session_id)).draft).toBe("");
    expect(await read(home.session_id)).toMatchObject({thread_id:original.thread_id,generation:original.generation});
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  } finally {
    await page.close();
    await host.close();
  }
});
