import {test,expect as playwrightExpect,type Page} from "@playwright/test";
import {writeFile} from "node:fs/promises";
import {connectSessionWorkspacePage,sessionWorkspaceHost} from "./session-workspace-host.ts";

// 本文件跨真实Core/PTY回读；读取和可见状态使用同一有界等待预算。
const expect=playwrightExpect.configure({timeout:20000});

for(const surface of ["gui","tui"] as const)test.describe(surface,()=>{
  let host:Awaited<ReturnType<typeof sessionWorkspaceHost>>,bot:any,original:any;
  test.setTimeout(60000);
  const errors=new WeakMap<Page,string[]>();
  const request=async(input:Record<string,unknown>)=>{
    const result=await host.botRequest(input);expect(result.status,result.error?.message).toBe("succeeded");return result.data;
  };
  const read=()=>request({method:"session_read",session_id:original.session_id,format:"conversation"});
  test.beforeEach(async({page})=>{
    test.setTimeout(120000);
    host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"普通会话"},false,true);
    const messages:string[]=[];errors.set(page,messages);page.on("pageerror",error=>messages.push(error.message));
    bot=await request({method:"create",config:{name:"原身份助手",purpose:"保留原角色和作者意见。",permission_mode:"ask",execution:{provider_id:"codex",surface,model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"bot-create"});
    const created=(await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"home-create"})).result;
    const started=(await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"home-start"})).result;
    await request({method:"session_draft",session_id:created.session_id,generation:started.generation,data:"原配置保留的中文草稿🌿",operation_key:"original-draft"});
    original=await request({method:"session_read",session_id:created.session_id,format:"conversation"});
    await connectSessionWorkspacePage(page,host);await expect(page.locator(".external-bot-row")).toBeVisible();await page.locator(".external-bot-row").click();
    await expect(page.getByRole("region",{name:"Bots",exact:true})).toBeVisible();
    await expect(page.locator(".bot-main")).toHaveAttribute("data-session-id",original.session_id,{timeout:20000});
  });
  test.afterEach(async({page},info)=>{
    if(host)await writeFile(info.outputPath("fixture.json"),JSON.stringify({folder:host.folder,collaboration:host.collaboration},null,2)+"\n");
    if(host)await writeFile(info.outputPath("calls.json"),JSON.stringify(host.calls,null,2)+"\n");
    if(info.status!==info.expectedStatus)await page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});
    await page.close();await host.close();expect(errors.get(page)).toEqual([]);
  });

  test("替换主聊天后打开并启动新回执，原线程停止且草稿保持",async({page})=>{
    const bots=page.getByRole("region",{name:"Bots",exact:true});
    await bots.getByLabel("新建聊天",{exact:true}).click();await bots.getByRole("menuitem",{name:"新的主聊天 重新开始",exact:true}).click();
    const confirm=page.getByRole("dialog",{name:"开始新的主聊天？",exact:true});await confirm.getByRole("button",{name:"开始新的主聊天",exact:true}).click();await expect(confirm).toHaveCount(0);
    await expect.poll(async()=>(await request({method:"sessions",bot_id:bot.bot_ref.bot_id})).home_session_id).not.toBe(original.session_id);
    const home=(await request({method:"sessions",bot_id:bot.bot_ref.bot_id})).home_session_id;
    await expect(bots.locator(".bot-main")).toHaveAttribute("data-session-id",home,{timeout:20000});
    await expect.poll(async()=>(await request({method:"session_read",session_id:home,format:"conversation"})).state,{timeout:20000}).toBe("ready");
    const previous=await read();expect(previous.state).toBe("stopped");expect(previous.draft).toBe("原配置保留的中文草稿🌿");
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  });

  test("新分屏沿新建回执打开原Bot旁支，目录提交迟到仍启动确切聊天",async({page})=>{
    test.setTimeout(60000);
    const bots=page.getByRole("region",{name:"Bots",exact:true});
    if(surface==="tui")await expect(bots.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true",{timeout:20000});
    await bots.getByRole("button",{name:"向右分屏",exact:true}).click();
    const panes=bots.locator(".execution-pane");await expect(panes).toHaveCount(2,{timeout:20000});
    const right=panes.nth(1);
    if(surface==="gui")await right.getByRole("button",{name:"新建旁支聊天",exact:true}).click();
    await expect(right.locator(".bot-main")).toHaveAttribute("data-session-id",/terminal-/,{timeout:20000});
    const id=await right.locator(".bot-main").getAttribute("data-session-id");expect(id).not.toBe(original.session_id);
    await expect.poll(async()=>(await request({method:"session_read",session_id:id,format:"conversation"})).state,{timeout:20000}).toBe("ready");
    const current=await request({method:"session_read",session_id:id,format:"conversation"});
    expect(current.bot_ref).toEqual(bot.bot_ref);expect(current.thread_id).not.toBe(original.thread_id);
    expect((await read()).draft).toBe("原配置保留的中文草稿🌿");
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  });

  test("修改默认身份和权限后，原聊天可重连并保留固定配置、草稿与输入",async({page},info)=>{
    // 创建、配置、停止、原线程恢复及浅暗截图共用本次用例预算；单次动作仍保留各自超时。
    test.setTimeout(60000);
    const bots=page.getByRole("region",{name:"Bots",exact:true});
    await bots.getByRole("button",{name:"Bot 设置",exact:true}).click();const settings=bots.locator(".bot-settings-content");
    await settings.getByRole("button",{name:/^权限 /}).click();const group=settings.getByRole("radiogroup",{name:"Bot 权限",exact:true});
    await group.getByRole("radio",{name:/^完全访问/}).click();await expect(group).toHaveAttribute("aria-busy","false");
    await page.keyboard.press("Escape");await settings.getByRole("button",{name:"重命名 原身份助手",exact:true}).click();
    const name=settings.getByRole("textbox",{name:"Bot 名称",exact:true});await name.fill("新的默认助手");await name.press("Enter");await expect(settings.getByRole("button",{name:"重命名 新的默认助手",exact:true})).toBeVisible();
    const current=await request({method:"get",bot_id:bot.bot_ref.bot_id});
    await request({method:"update",expected_ref:current.bot_ref,patch:{purpose:"只属于新聊天的角色。",execution:{provider_id:"claude-code",surface:"gui",model_id:"new-default-model"}},operation_key:"change-default-engine"});
    await expect(bots.getByText("此聊天继续使用原配置。",{exact:true})).toBeVisible();
    const stopped=(await request({method:"session_stop",session_id:original.session_id,generation:original.generation,operation_key:"stop-original"})).result;
    // 页面重载重新读取原目录；不能靠留在内存中的执行端冒充恢复。
    await page.reload();await expect(page.locator(".external-bot-row")).toBeVisible();await page.locator(".external-bot-row").click();
    await bots.getByRole("button",{name:"连接原会话",exact:true}).click();
    await expect.poll(async()=>(await read()).state).toBe("ready");
    const restored=await read();expect(restored.thread_id).toBe(original.thread_id);expect(restored.bot_ref).toEqual(original.bot_ref);expect(restored.bot_context).toEqual(original.bot_context);expect(restored.permission_mode).toBe("ask");expect(restored.client).toBe("codex");expect(restored.model).toBe("gpt-6.1-sol");expect(restored.generation).toBeGreaterThan(stopped.generation);expect(restored.draft).toBe(original.draft);
    if(surface==="gui"){
      await expect(bots.locator(".bot-original-model")).toContainText("gpt-6.1-sol");
      const input=bots.locator(".agent-prompt-editor");await expect(input).toContainText(original.draft);await expect(input).toBeEditable();
      await bots.getByRole("button",{name:"发送",exact:true}).click();
      await expect.poll(async()=>(await host.wire()).filter(row=>row.method==="turn/start").length).toBe(1);
      const sent=(await host.wire()).find(row=>row.method==="turn/start");expect(sent.approvalPolicy).toBe("on-request");expect(sent.approvalsReviewer).toBe("user");expect(JSON.stringify(sent.input)).toContain("原身份助手");expect(JSON.stringify(sent.input)).not.toContain("只属于新聊天");
    }else{
      await expect.poll(async()=>(await read()).terminal_connected).toBe(true);await expect(bots.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");const input=bots.locator(".xterm-helper-textarea");await input.focus();await page.keyboard.type("original-input");
      await expect.poll(async()=>(await host.wire()).filter(row=>row.kind==="native-input").map(row=>row.data).join("")).toContain("original-input");
      expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
      await expect(bots.locator(".external-runtime-recovery")).toHaveCount(0);
    }
    for(const appearance of ["light","dark"]){await page.evaluate(appearance=>(window as any).sessionFixture.theme(appearance),appearance);await page.setViewportSize({width:1280,height:850});await bots.screenshot({path:info.outputPath(`${surface}-${appearance}.png`)});}
    await writeFile(info.outputPath("result.json"),JSON.stringify({surface,original_session:original.session_id,original_thread:original.thread_id,original_context_and_permissions_retained:true,paid_model_calls:0,real_engine:false},null,2)+"\n");
  });

  test("停用后旧聊天保留草稿和停止，重新启用才能接续",async({page})=>{
    // 真实PTY的创建、停止及再次连接共用整条旅程预算，操作断言保持原超时。
    test.setTimeout(60000);
    const paused=await request({method:"pause",expected_ref:bot.bot_ref,operation_key:"pause"});
    await expect(page.getByText("Bot已停用或归档，原聊天、草稿和停止入口保留。",{exact:true})).toBeVisible();
    const denied=await host.botRequest({method:"session_restore",session_id:original.session_id,generation:original.generation,operation_key:"paused-restore"});expect(denied.status).not.toBe("succeeded");
    await request({method:"session_draft",session_id:original.session_id,generation:original.generation,data:"停用后仍可保留的草稿。",operation_key:"paused-draft"});
    await request({method:"session_stop",session_id:original.session_id,generation:original.generation,operation_key:"paused-stop"});
    await request({method:"resume",expected_ref:paused.bot_ref,operation_key:"enable"});
    await page.reload();await page.locator(".external-bot-row").click();await page.getByRole("button",{name:"连接原会话",exact:true}).click();
    await expect.poll(async()=>(await read()).state).toBe("ready");expect((await read()).draft).toBe("停用后仍可保留的草稿。");expect((await read()).thread_id).toBe(original.thread_id);
  });

  test("旁支标签关闭后从侧栏重开，停止的原Codex线程自动连接",async({page})=>{
    // 主聊天与旁支均启动真实PTY，保留原输入、锁拒绝及恢复断言。
    test.setTimeout(60000);
    const side=(await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"side",operation_key:"side-create"})).result;
    const started=(await request({method:"session_start",session_id:side.session_id,generation:side.generation,operation_key:"side-start"})).result;
    await request({method:"session_draft",session_id:side.session_id,generation:started.generation,data:"旁支未发送的稿件。",operation_key:"side-draft"});
    const info=await request({method:"session_get",session_id:side.session_id});
    await page.reload();await page.locator(".external-bot-row").click();const bots=page.getByRole("region",{name:"Bots",exact:true});
    const entry=bots.locator(".bot-sidebar-chat").filter({hasText:info.title});await entry.click();
    await expect(bots.locator(".bot-main")).toHaveAttribute("data-session-id",side.session_id);
    await bots.getByRole("button",{name:"关闭标签 "+info.title,exact:true}).click();
    await expect(bots.getByRole("tab",{name:info.title,exact:true})).toHaveCount(0);
    await expect(bots.locator(".bot-main")).toHaveAttribute("data-session-id",original.session_id,{timeout:20000});
    if(surface==="tui"){
      // 固定复现后台尺寸变化被锁明确拒绝；不能靠重复运行碰过原竞态。
      await expect(bots.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true",{timeout:20000});
      host.refuseNextBotResize();await page.setViewportSize({width:1200,height:760});await expect.poll(()=>host.refusedBotResizes()).toBe(1);
    }
    await request({method:"session_stop",session_id:side.session_id,generation:started.generation,operation_key:"side-stop"});
    await request({method:"update",expected_ref:bot.bot_ref,patch:{permission_mode:"full-access"},operation_key:"side-default-update"});
    await entry.click();await expect.poll(async()=>(await request({method:"session_read",session_id:side.session_id})).state).toBe("ready");
    const after=await request({method:"session_read",session_id:side.session_id,format:"conversation"});expect(after.thread_id).toBe(started.thread_id);expect(after.bot_ref).toEqual(bot.bot_ref);expect(after.draft).toBe("旁支未发送的稿件。");expect(after.permission_mode).toBe("ask");
    if(surface==="tui")await expect(bots.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");
    else await expect(bots.locator(".agent-prompt-editor")).toContainText("旁支未发送的稿件。");
  });

  if(surface==="gui")test("真实待核对记录保留原键入口，查询不重发输入",async({page})=>{
    const input={method:"session_draft",session_id:original.session_id,generation:original.generation,data:"模拟回执未送达的原输入",operation_key:"unresolved-original"};
    await host.journal.before(host.work,"bots",input);await host.journal.after(host.work,"bots",input.operation_key,{status:"unknown"});
    await page.reload();await page.locator(".external-bot-row").click();
    const recovery=page.locator(".external-runtime-recovery");await expect(recovery).toContainText("原操作结果待核对");
    const before=host.calls.length;await recovery.getByRole("button",{name:"查询原操作",exact:true}).click();
    await expect.poll(()=>host.calls.slice(before).filter(row=>row.method==="agentSession"&&row.args[0]==="runtime"&&row.args[1].input?.method==="operation").length).toBe(1);
    const calls=host.calls.slice(before).filter(row=>row.method==="agentSession"&&row.args[0]==="runtime").map(row=>row.args[1].input);
    expect(calls.find(row=>row.method==="operation").operation_key).toBe(input.operation_key);expect(calls.some(row=>["session_send","session_input","session_draft"].includes(row.method))).toBe(false);
    await expect(recovery).toBeVisible();expect((await read()).draft).toBe(original.draft);
  });

  if(surface==="gui")test("全局Bot权限经过真实设置服务与Core保存、清除和回读",async({page})=>{
    await page.goto(host.url+"?view=settings");await page.getByRole("tab",{name:"Bots",exact:true}).click();
    await page.locator(".bots-settings-row").filter({hasText:"原身份助手"}).click();await page.getByRole("button",{name:/^权限 /}).click();
    const group=page.getByRole("radiogroup",{name:"Bot 权限",exact:true});await group.getByRole("radio",{name:/^完全访问/}).click();
    await expect(group).toHaveAttribute("aria-busy","false");await expect(group.getByRole("alert")).toHaveCount(0);
    let current=await request({method:"get",bot_id:bot.bot_ref.bot_id});expect(current.bot.config.permission_mode).toBe("full-access");expect(current.bot_ref.revision).toBe(2);
    await group.getByRole("radio",{name:/^与聊天相同/}).click();await expect(group).toHaveAttribute("aria-busy","false");await expect(group.getByRole("alert")).toHaveCount(0);
    current=await request({method:"get",bot_id:bot.bot_ref.bot_id});expect(current.bot.config).not.toHaveProperty("permission_mode");expect(current.bot_ref.revision).toBe(3);
    expect(await page.evaluate(()=>window.hetuDesktop.settings("bots",{method:"pending"}))).toBeNull();
    const after=await read();expect(after.bot_context).toEqual(original.bot_context);expect(after.permission_mode).toBe("ask");expect(after.thread_id).toBe(original.thread_id);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  });
});
