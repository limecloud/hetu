import {test,expect} from "@playwright/test";
import {writeFile} from "node:fs/promises";
import {connectSessionWorkspacePage,sessionWorkspaceHost} from "./session-workspace-host.ts";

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
    await dialog.getByRole("button",{name:"开始聊天",exact:true}).click();
    await expect(input).toContainText("BOT-TERMINAL-QUOTE",{timeout:15000});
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
    await expect(input).toContainText("BOT-TERMINAL-QUOTE",{timeout:15000});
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
