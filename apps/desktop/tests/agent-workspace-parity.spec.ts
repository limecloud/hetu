import {test} from "@playwright/test";
import {expect} from "./fixtures/prompt.ts";
import {writeFile} from "node:fs/promises";
import {openCodexConversation} from "./fixtures/codex-conversation.ts";
import {closeApplication,closeExternalWorkspace} from "./navigation.ts";

test("独立工作台通过本机协议加载附件缩略图与原图", async ({}, info) => {
  test.setTimeout(150000);
  const conversation = await openCodexConversation(info.outputDir);
  try {
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf9sAAAAASUVORK5CYII=", "base64");
    const {page} = conversation;
    await page.getByLabel("选择聊天附件", {exact: true}).setInputFiles({
      name: "原图.png", mimeType: "image/png", buffer: png,
    });
    const thumbnail = page.getByRole("button", {name: "查看附件 原图.png", exact: true});
    await expect.poll(() => thumbnail.locator("img").evaluateAll(images =>
      (images[0] as HTMLImageElement | undefined)?.naturalWidth)).toBe(1);
    await thumbnail.click();
    const preview = page.getByRole("dialog", {name: "原图.png", exact: true});
    await expect(preview.getByRole("button", {name: "复制 PNG", exact: true})).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(preview).toBeHidden();
    await expect(thumbnail).toBeFocused();
  } finally {
    await closeApplication(conversation.application);
  }
});

test("Orca空聊天在剩余记录区居中，浅暗窄短窗保留原输入与线程",async({},info)=>{
 test.setTimeout(150000);const r=await openCodexConversation(info.outputDir),metrics:any[]=[];
 try{
  const original=await r.get(),chat=r.page.locator(".agent-chat"),empty=chat.locator(".agent-chat-empty"),content=empty.locator(".agent-chat-empty-content");
  await expect(empty).toContainText("开始与 Codex 聊天");await expect(content).toBeVisible();const composer=await chat.locator(".codex-composer").evaluate(node=>({height:node.getBoundingClientRect().height,padding:getComputedStyle(node).padding,radius:getComputedStyle(node).borderRadius,input_padding:getComputedStyle(node.querySelector(".agent-prompt-editor")!).padding}));expect(composer).toEqual({height:96,padding:"6px",radius:"14px",input_padding:"4px 8px"});
  await r.input.fill("未发送的中文草稿🌿");
  for(const appearance of ["light","dark"] as const){
   const state=await r.page.evaluate(()=>window.hetuDesktop.settings("get"));await r.page.evaluate(({revision,appearance})=>window.hetuDesktop.settings("update",{expected_revision:revision,patch:{appearance}}),{revision:state.revision,appearance});
   const surfaces=await chat.evaluate(node=>{
    const canvas=document.createElement("canvas"),context=canvas.getContext("2d")!,base=getComputedStyle(node).backgroundColor,card=getComputedStyle(node.querySelector(".codex-composer")!);
    const paint=(overlay?:string)=>{context.clearRect(0,0,1,1);context.fillStyle=base;context.fillRect(0,0,1,1);if(overlay){context.fillStyle=overlay;context.fillRect(0,0,1,1);}return [...context.getImageData(0,0,1,1).data];};
    return {canvas:paint(),card:paint(card.backgroundColor),border:paint(card.borderTopColor)};
   });const expected=appearance==="light"?{canvas:255,card:255,border:228}:{canvas:22,card:30,border:41};for(const key of ["canvas","card","border"] as const){for(const channel of surfaces[key].slice(0,3))expect(Math.abs(channel-expected[key])).toBeLessThanOrEqual(1);}metrics.push({appearance,surfaces});
   for(const width of [1440,520,360]){
    await r.page.setViewportSize({width,height:960});if(width===1440){const expand=r.page.getByRole("button",{name:"展开左侧栏",exact:true});if(await expand.isVisible())await expand.click();}const value=await empty.evaluate(node=>{
     const rect=(e:Element)=>{const r=e.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height};},bounds=rect(node),icon=rect(node.querySelector(".agent-chat-empty-icon")!),title=node.querySelector(".agent-chat-empty-title")!,subtitle=node.querySelector(".agent-chat-empty-subtitle")!,group=[icon,rect(title),rect(subtitle)];
     return {bounds,icon,title_size:getComputedStyle(title).fontSize,subtitle_size:getComputedStyle(subtitle).fontSize,center_x:Math.abs(icon.x+icon.width/2-(bounds.x+bounds.width/2)),center_y:Math.abs((group[0].y+group[2].y+group[2].height)/2-(bounds.y+bounds.height/2)),overflow:document.documentElement.scrollWidth-innerWidth};
    });metrics.push({appearance,width,...value});expect(value.icon.width).toBe(48);expect(value.title_size).toBe("13px");expect(value.subtitle_size).toBe("12px");expect(value.center_x).toBeLessThanOrEqual(1);expect(value.center_y).toBeLessThanOrEqual(1);expect(value.overflow).toBeLessThanOrEqual(1);await expect(r.input).toHavePromptText("未发送的中文草稿🌿");await empty.click({position:{x:8,y:8}});await r.page.screenshot({path:info.outputPath(`empty-${appearance}-${width}.png`)});
   }
  }
  await r.page.setViewportSize({width:760,height:300});await expect(empty.locator(".agent-chat-empty-icon")).toBeHidden();await expect(r.input).toBeVisible();await expect(chat.getByRole("button",{name:"发送",exact:true})).toBeVisible();await r.page.screenshot({path:info.outputPath("empty-short.png")});
  const after=await r.get();expect(after.thread_id).toBe(original.thread_id);expect(after.generation).toBe(original.generation);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);await writeFile(info.outputPath("result.json"),JSON.stringify({metrics,small_height_hides_icon:true,original_thread_draft:true,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("Bot空列表沿原配置新建，搜索空结果与聊天身份分别显示且普通会话保持",async({},info)=>{
 test.setTimeout(150000);const r=await openCodexConversation(info.outputDir);let home:any;
 const call=async(input:any)=>{const value=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(value.status,JSON.stringify(value)).toBe("succeeded");return value.data;};
 try{
  const ordinary=await r.get(),navigation=r.page.getByRole("complementary",{name:"会话导航",exact:true}),intro=navigation.locator(".execution-bots-empty");await expect(intro).toContainText("你的 AI 队友");await intro.getByRole("button",{name:"新建 Bot",exact:true}).click();const create=r.page.getByRole("dialog",{name:"新建 bot",exact:true});await expect(create).toBeVisible();await create.getByRole("button",{name:"关闭 Bot 配置",exact:true}).click();
  const search=navigation.getByRole("searchbox",{name:"搜索 bots、作品和会话",exact:true});await search.fill("未匹配助手");await expect(intro).toHaveCount(0);await expect(navigation).toContainText("没有匹配的 Bot");await search.fill("");await expect(intro).toBeVisible();
  const bot=await call({method:"create",config:{name:"人物审阅助手",purpose:"保留人物动机与原稿表达。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"parity-persona"});home=(await call({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"parity-persona-home"})).result;await call({method:"session_start",session_id:home.session_id,generation:home.generation,operation_key:"parity-persona-start"});
  await navigation.getByRole("button",{name:"刷新会话导航",exact:true}).click();const row=navigation.locator(".external-bot-row").filter({hasText:"人物审阅助手"});await expect(row).toBeVisible();await row.click();const bots=r.page.getByRole("region",{name:"Bots",exact:true});await expect(bots.locator(".agent-chat-empty-title")).toHaveText("开始与 人物审阅助手 聊天");await expect(bots.locator(".agent-chat-empty-subtitle")).toHaveText("保留人物动机与原稿表达。");await bots.getByRole("textbox",{name:"发送给助手",exact:true}).fill("Bot独立草稿");await r.page.screenshot({path:info.outputPath("bot-persona.png")});
  await closeExternalWorkspace(r.page);expect((await call({method:"session_read",session_id:home.session_id,format:"conversation"})).draft).toBe("Bot独立草稿");
  expect((await r.get()).thread_id).toBe(ordinary.thread_id);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);await writeFile(info.outputPath("result.json"),JSON.stringify({actionable_empty:true,search_empty_separate:true,bot_persona:true,ordinary_thread_preserved:true,model_turns:0},null,2));
 }finally{await closeExternalWorkspace(r.page);if(home){const current=await call({method:"session_read",session_id:home.session_id});await call({method:"session_stop",session_id:home.session_id,generation:current.generation,operation_key:"parity-persona-stop"}).catch(()=>{});}await closeApplication(r.application);}
});

test("消息定位条采样但键盘与长列表覆盖全部原消息，跨历史窗保留草稿与阅读位置",async({},info)=>{
 test.setTimeout(180000);const r=await openCodexConversation(info.outputDir),clipboard=await r.application.evaluate(({clipboard})=>clipboard.readText()),mod=process.platform==="darwin"?"Meta":"Control";
 try{
  await r.page.setViewportSize({width:1440,height:960});const original=await r.get();let snapshot={...original,messages:[{id:"short-user",role:"user",text:"核对这条原消息",at:"",sequence:1},{id:"short-reply",role:"assistant",text:"原答复可以在预览里读取。",at:"",sequence:2}]};
  const publish=async()=>{
   const turns:{id:string;status:string;items:any[]}[]=[];
   for(const message of snapshot.messages){
    if(message.role==="user")turns.push({id:"rail-turn-"+turns.length,status:"completed",items:[{id:message.id,type:"userMessage",content:[{type:"text",text:message.text}]}]});
    else if(message.role==="assistant")turns.at(-1)?.items.push({id:message.id,type:"agentMessage",text:message.text});
   }
   await writeFile(r.modelFolder+"/control.json",JSON.stringify({history_turns:turns}));await r.page.evaluate(work=>window.hetuDesktop.agentSession("recover",{work_ref:work}),r.work);
  };
  await publish();const chat=r.page.locator(".agent-chat"),rail=chat.getByRole("toolbar",{name:"你的消息",exact:true}),records=chat.getByRole("region",{name:"会话记录",exact:true});await expect(rail.getByRole("button")).toHaveCount(1);await rail.getByRole("button").hover();await expect(chat.getByRole("tooltip")).toContainText("核对这条原消息");await expect(chat.getByRole("tooltip")).toContainText("原答复可以在预览里读取。");const tickBox=(await rail.getByRole("button").boundingBox())!,previewBox=(await chat.getByRole("tooltip").locator("p").first().boundingBox())!;expect(Math.abs(tickBox.y+tickBox.height/2-previewBox.y-previewBox.height/2)).toBeLessThanOrEqual(1);
  await r.input.hover();
  snapshot={...snapshot,messages:Array.from({length:90},(_,index)=>[{id:"user-"+index,role:"user",text:`第${index+1}条原问题 `+"保留原判断。".repeat(8),at:"",sequence:index*2+1},{id:"reply-"+index,role:"assistant",text:`第${index+1}条原答复\n\n`+"灯塔的光照向海面。\n\n".repeat(8),at:"",sequence:index*2+2}]).flat()};await publish();await expect(rail.getByRole("button")).toHaveCount(20);await r.application.evaluate(({clipboard})=>clipboard.writeText("原草稿"));await r.input.focus();await r.input.press(mod+"+v");await expect(r.input).toHavePromptText("原草稿");await r.page.keyboard.type("新增");
  const firstTick=rail.getByRole("button").first();await firstTick.press("Home");await expect(firstTick).toBeFocused();await expect(chat.getByRole("dialog",{name:"你的消息列表",exact:true})).toHaveCount(0);await firstTick.press("ArrowDown");const firstLongTick=rail.getByRole("button",{name:/^第 2 \/ 91 条/});await expect(firstLongTick).toBeFocused();await firstLongTick.press("ArrowDown");await expect(rail.getByRole("button",{name:/^第 3 \/ 91 条/})).toBeFocused();await r.page.keyboard.press("Enter");await expect(records.getByText(/^第2条原问题/)).toBeAttached();await expect.poll(()=>records.locator('[data-entry]').first().getAttribute("data-entry")).not.toBe(null);
  const topBefore=await records.evaluate(element=>element.scrollTop);snapshot={...snapshot,messages:[...snapshot.messages,{id:"late-reply",role:"assistant",text:"之后抵达的流式文字。",at:"",sequence:181}]};await publish();expect(Math.abs(await records.evaluate(element=>element.scrollTop)-topBefore)).toBeLessThanOrEqual(1);
  await r.page.keyboard.press("Alt+ArrowDown");const list=chat.getByRole("dialog",{name:"你的消息列表",exact:true});await expect(list.getByRole("button")).toHaveCount(91);await expect(list.getByRole("button").nth(2)).toBeFocused();await r.page.keyboard.press("Escape");await expect(list).toHaveCount(0);await expect(rail.getByRole("button",{name:/^第 3 \/ 91 条/})).toBeFocused();
  await r.page.keyboard.press("Alt+ArrowDown");await expect(list.getByRole("button").nth(2)).toBeFocused();await r.page.keyboard.press("ArrowDown");await r.page.keyboard.press("Enter");await expect(list).toHaveCount(0);await expect(rail.getByRole("button",{name:/^第 3 \/ 91 条/})).toBeFocused();await expect(records.getByText(/^第3条原问题/)).toBeAttached();
  await r.page.mouse.move(500,200);await rail.hover();await expect(list).toBeVisible();
  const railBox=(await rail.boundingBox())!,listBox=(await list.boundingBox())!,middle=railBox.y+railBox.height/2;await r.page.mouse.move(railBox.x+railBox.width/2,middle);await r.page.mouse.move(listBox.x+listBox.width-16,middle,{steps:16});await expect(list).toBeVisible();await r.page.screenshot({path:info.outputPath("rail-message-list.png")});
  await list.getByRole("button",{name:/第81条原问题/}).click();await expect(list).toHaveCount(0);await expect(records.getByText(/^第81条原问题/)).toBeAttached();await r.input.focus();await expect(r.input).toHavePromptText("原草稿新增");await r.input.press((process.platform==="darwin"?"Meta":"Control")+"+z");await expect(r.input).toHavePromptText("原草稿");await r.page.screenshot({path:info.outputPath("rail-wide.png")});
  snapshot={...snapshot,messages:snapshot.messages.slice(0,10)};await publish();await expect(rail.getByRole("button")).toHaveCount(20);await expect(rail.getByRole("button").first()).toHaveAttribute("aria-label",/^第 1 \/ 91 条/);await expect(rail.locator('button[tabindex="0"]')).toHaveCount(1);
  await r.page.setViewportSize({width:850,height:900});await expect(rail).toBeVisible();await r.page.setViewportSize({width:500,height:900});await expect(rail).toHaveCount(0);await expect(r.input).toHavePromptText("原草稿");expect((await r.get()).thread_id).toBe(original.thread_id);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);await writeFile(info.outputPath("result.json"),JSON.stringify({preview:true,all_messages:91,max_ticks:20,unsampled_keyboard:true,history_window_jump:true,stream_preserves_reader:true,long_list_and_escape:true,pointer_crosses_gap:true,partial_history_preserves_messages_and_tabstop:true,draft_undo_preserved:true,pane_width_gate:512,model_turns:0},null,2));
 }finally{await r.application.evaluate(({clipboard},text)=>clipboard.writeText(text),clipboard);await closeApplication(r.application);}
});
