import {test,expect as playwrightExpect,type Page} from "@playwright/test";
import {writeFile} from "node:fs/promises";
import path from "node:path";
import {connectSessionWorkspacePage,sessionWorkspaceHost} from "./session-workspace-host.ts";
import {atomicJson} from "../../src/main/agent/session-storage.ts";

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
    // 隔离Core/真实PTY前置和接续各保留60秒；动作仍沿各自5/15秒预算。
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
    // 原目录/详情和原会话分别回读；等待各自真实宿主状态。
    await expect(page.getByRole("complementary",{name:"Bot 详情",exact:true})).toBeVisible({timeout:20000});
    await expect(page.locator(".bot-main")).toHaveAttribute("data-session-id",original.session_id,{timeout:20000});
  });
  test.afterEach(async({page},info)=>{
    if(host)await writeFile(info.outputPath("fixture.json"),JSON.stringify({folder:host.folder,collaboration:host.collaboration},null,2)+"\n");
    if(host)await writeFile(info.outputPath("calls.json"),JSON.stringify(host.calls,null,2)+"\n");
    if(info.status!==info.expectedStatus)await page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});
    await page.close();await host.close();expect(errors.get(page)).toEqual([]);
  });

  if (surface === "gui") test("Bot 聊天从原菜单调整共享字号并保留原线程", async ({page}) => {
    const chat = page.locator(".bot-main .agent-chat:visible");
    const menu = chat.locator(".agent-chat-settings");
    await menu.getByLabel("聊天设置").click();
    await menu.getByRole("button",{name:"增大字号",exact:true}).click();
    await expect(menu.locator("output")).toHaveText("14 px");
    await expect(chat).toHaveCSS("font-size","14px");
    const retained = await read();
    expect(retained.thread_id).toBe(original.thread_id);
    expect(retained.draft).toBe("原配置保留的中文草稿🌿");
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  });

  if(surface==="gui")test("Bot 从原角色及窗格读取子代理记录，保留主聊天草稿",async({page})=>{
    const child="bot-child",parent=original.thread_id;
    const control=path.join(host.folder,"control.json");
    const nativeChild=(status:string)=>({thread:{id:child,source:{subAgent:{thread_spawn:{parent_thread_id:parent}}}},keep_running:true,
      pages:{latest:{data:[{id:"original-child-turn",itemsView:"full",status,items:[{id:"answer",type:"agentMessage",text:"原 Bot 子线程的记录"}]}],nextCursor:null}}});
    await atomicJson(control,{action:"worker-events",worker_threads:{[child]:nativeChild("inProgress")},record_answers:true,
      requests:[{id:702,method:"item/tool/requestUserInput",params:{threadId:child,turnId:"original-child-turn",itemId:"bot-prompt",questions:[{id:"document",header:"选择原 Bot 资料",question:"用哪份资料？",options:[{label:"原记录",description:"已固定"}]}]}}],
      events:[{method:"item/completed",params:{item:{
      id:"bot-child-spawn",type:"collabAgentToolCall",senderThreadId:parent,tool:"spawnAgent",status:"completed",
      receiverThreadIds:[child],agentsStates:{[child]:{status:"completed"}},prompt:"核对原 Bot 资料",
    }}}]});
    await expect.poll(async()=>(await read()).workers?.[0]?.thread_id).toBe(child);
    await page.reload();
    await page.locator(".external-bot-row").click();
    const bots=page.getByRole("region",{name:"Bots",exact:true});
    await bots.getByRole("button",{name:"1 个待答复，1 个子代理",exact:true}).click();
    await bots.getByRole("button",{name:/核对原 Bot 资料.*待答复/}).click();
    await bots.getByRole("button",{name:"打开记录",exact:true}).click();
    const reader=bots.getByRole("dialog",{name:"核对原 Bot 资料",exact:true});
    await expect(reader).toContainText("原 Bot 子线程的记录");
    await reader.getByRole("radio",{name:/原记录/}).check();
    await reader.getByRole("button",{name:"提交答复",exact:true}).click();
    await expect(reader.getByRole("radio",{name:/原记录/})).toHaveCount(0);
    expect((await host.wire()).filter(row=>row.kind==="native-answer")).toEqual([{kind:"native-answer",id:702,result:{answers:{document:{answers:["原记录"]}}}}]);
    await reader.getByRole("button",{name:"停止子代理",exact:true}).click();
    await expect(reader.getByRole("status").filter({hasText:"停止结果待核对。"})).toBeVisible();
    await atomicJson(control,{worker_threads:{[child]:nativeChild("interrupted")}});
    const refresh=reader.getByRole("button",{name:"刷新",exact:true});
    await refresh.click();
    await expect(refresh).toBeEnabled();
    await reader.getByRole("button",{name:"核对停止结果",exact:true}).click();
    await expect(reader.getByRole("status").filter({hasText:"已停止原子代理轮次。"})).toBeVisible();
    expect((await host.wire()).filter(row=>row.method==="turn/interrupt").map(row=>row.params))
      .toEqual([{threadId:child,turnId:"original-child-turn"}]);
    await reader.press("Escape");
    await expect(reader).toHaveCount(0);
    const saved=await read();
    expect(saved.draft).toBe("原配置保留的中文草稿🌿");
    expect(saved.thread_id).toBe(parent);
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  });

  if(surface==="gui")test("Bot 后台命令沿原操作键查询停止状态",async({page})=>{
    const parent=original.thread_id, control=path.join(host.folder,"control.json");
    await atomicJson(control,{background_keep_running:true,background_commands:{[parent]:[
      {processId:"bot-process",itemId:"original-command",command:"sleep 20",cwd:host.folder},
    ]}});
    await page.reload();
    await page.locator(".external-bot-row").click();
    const bots=page.getByRole("region",{name:"Bots",exact:true});
    await bots.getByRole("button",{name:"1 条后台命令",exact:true}).click();
    const group=bots.getByRole("group",{name:"后台命令",exact:true});
    await group.getByRole("button",{name:/sleep 20.*运行中/}).click();
    await group.getByRole("button",{name:"停止命令",exact:true}).click();
    await expect(group.getByRole("status")).toHaveText("停止结果待核对。");
    await atomicJson(control,{background_commands:{[parent]:[]}});
    await group.getByRole("button",{name:"核对停止结果",exact:true}).click();
    await expect(group.getByRole("status")).toHaveText("原后台命令已退出。");
    expect((await host.wire()).filter(row=>row.method==="thread/backgroundTerminals/terminate").map(row=>row.params))
      .toEqual([{threadId:parent,processId:"bot-process"}]);
    expect((await read()).draft).toBe("原配置保留的中文草稿🌿");
  });

  if(surface==="tui")test("原 Bot 终端输出换页时仍显示处理及待答状态",async({page})=>{
    const terminal=page.getByRole("region",{name:"Bots",exact:true}).locator(".codex-terminal");
    const status=page.locator(".bot-connection-state");
    await expect(terminal).toHaveAttribute("data-terminal-input-ready","true");
    let activity:"ready"|"running"|"waiting"="running";
    let invalidated=0;
    await page.route("**/rpc",async route=>{
      const request=route.request().postDataJSON();
      const input=request.args?.[1]?.input;
      if(request.method!=="agentSession"||request.args[0]!=="runtime"||input?.method!=="session_read"||
         input.session_id!==original.session_id||input.format||input.offset===undefined)return route.continue();
      if(input.offset!==0){
        invalidated++;
        return route.fulfill({json:{value:{status:"failed",error:{message:"原会话输出已变化，请重新读取。"}}}});
      }
      const response=await route.fetch();
      const payload=await response.json();
      if(payload.value?.status!=="succeeded")return route.fulfill({response,json:payload});
      return route.fulfill({response,json:{value:{...payload.value,data:{...payload.value.data,
        state:activity==="ready"?"ready":"running",terminal_waiting:activity==="waiting",
        terminal_sequence:payload.value.data.terminal_sequence+1,
        terminal_tail_offset:1,next_offset:2}}}});
    });
    await expect.poll(()=>invalidated).toBeGreaterThan(0);
    await expect(status).toHaveText("处理中");
    activity="waiting";
    await expect(status).toHaveText("需要你答复");
    activity="ready";
    await expect(status).toHaveText("已连接");
    await expect(terminal).toHaveAttribute("data-terminal-generation",String(original.generation));
  });

  if(surface==="tui")test("原 Bot 终端经 Core 回读截断检查点，重开接续同一原生会话",async({page})=>{
    const terminal=page.getByRole("region",{name:"Bots",exact:true}).locator(".codex-terminal");
    await expect(terminal).toHaveAttribute("data-terminal-input-ready","true");
    const fixed={session_id:original.session_id,generation:original.generation};
    if (process.platform !== "win32") {
      await request({method:"session_input",...fixed,operation_key:"fixture-terminal-observation",data:"\x1c"});
      const status=page.locator(".bot-connection-state");
      await expect(status.locator(".terminal-status-label")).toHaveText("等待答复");
      await expect(status.getByText("12%",{exact:true})).toBeVisible();
      await expect(status.locator(".terminal-status-message")).toHaveText("Waiting");
      await expect(page.locator(".bot-main .terminal-location-path")).toHaveText("/tmp/bot context");
    }
    await request({method:"session_input",...fixed,operation_key:"fixture-long-output",data:"\x1d"});
    const raw={method:"session_read",session_id:original.session_id,limit:100};
    await expect.poll(async()=>(await request(raw)).terminal_output_end).toBeGreaterThan(1_000_000);
    const source=await request(raw);
    expect(source.terminal_checkpoint_available).toBe(true);
    const check={...raw,format:"terminal_checkpoint",expected_generation:source.generation,expected_sequence:source.terminal_sequence};
    const first=await request(check);
    expect(first.cursor).toMatch(/^[a-f0-9]{64}$/);
    const wrong=await host.botRequest({...check,expected_sequence:source.terminal_sequence-1});
    expect(wrong.status).not.toBe("succeeded");
    await page.reload();
    await page.locator(".external-bot-row").click();
    await expect(terminal).toHaveAttribute("data-terminal-input-ready","true",{timeout:45000});
    await expect(terminal.locator(".xterm-accessibility-tree")).toContainText("原备用屏");
    await request({method:"session_input",...fixed,operation_key:"fixture-continued-output",data:"3H*\x1b[?1049l"});
    await expect(terminal.locator(".xterm-accessibility-tree")).toContainText("旧普通屏");
    const current=await read();
    expect(current.thread_id).toBe(original.thread_id);
    expect(current.generation).toBe(original.generation);
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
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
    if(surface==="tui"){
      const screen=bots.locator(".codex-terminal:visible");
      await expect(screen).toHaveAttribute("data-terminal-input-ready","true",{timeout:20000});
      expect(original.thread_id).toBeTruthy();
      await screen.locator(".xterm-helper-textarea").press("Shift+F10");
      const menu=page.getByRole("menu",{name:"终端操作",exact:true});
      await expect(menu.getByRole("menuitem",{name:"切换到聊天",exact:true})).toHaveCount(0);
      await menu.getByRole("menuitem",{name:"复制原生会话标识",exact:true}).click();
      await expect.poll(()=>host.calls.filter(row=>row.method==="copy").at(-1)?.args[0]).toBe(original.thread_id);
      await expect(screen.locator(".xterm-helper-textarea")).toBeFocused();
      await screen.click({button:"right"});
      await page.getByRole("menuitem",{name:/^向下分屏/}).click();
    }else await bots.getByRole("button",{name:"向右分屏",exact:true}).click();
    const panes=bots.locator(".execution-pane");await expect(panes).toHaveCount(2,{timeout:20000});
    const right=panes.nth(1);
    if(surface==="gui")await right.getByRole("button",{name:"新建旁支聊天",exact:true}).click();
    await expect(right.locator(".bot-main")).toHaveAttribute("data-session-id",/terminal-/,{timeout:20000});
    const id=await right.locator(".bot-main").getAttribute("data-session-id");expect(id).not.toBe(original.session_id);
    await expect.poll(async()=>(await request({method:"session_read",session_id:id,format:"conversation"})).state,{timeout:20000}).toBe("ready");
    const current=await request({method:"session_read",session_id:id,format:"conversation"});
    expect(current.bot_ref).toEqual(bot.bot_ref);expect(current.thread_id).not.toBe(original.thread_id);
    if(surface==="tui"){
      const screen=right.locator(".codex-terminal:visible");
      await expect(screen).toHaveAttribute("data-terminal-input-ready","true",{timeout:20000});
      await screen.click({button:"right"});
      await page.getByRole("menuitem",{name:/^展开窗格/}).click();
      await expect(panes.first()).toBeHidden();
      await screen.click({button:"right"});
      await page.getByRole("menuitem",{name:/^还原窗格/}).click();
      await expect(panes.first()).toBeVisible();
      await screen.click({button:"right"});
      await page.getByRole("menuitem",{name:"平均分配窗格",exact:true}).click();
      await screen.click({button:"right"});
    }else await right.getByRole("tab",{selected:true}).press("Shift+F10");
    await page.getByRole("menuitem",{name:"关闭窗格",exact:true}).click();
    await expect(panes).toHaveCount(1);
    await expect(panes.locator(".bot-main")).toHaveAttribute("data-session-id",original.session_id);
    const background=await request({method:"session_read",session_id:id,format:"conversation"});
    expect(background.generation).toBe(current.generation);
    expect(background.state).toBe("ready");
    const home=await read();
    expect(home.draft).toBe("原配置保留的中文草稿🌿");
    expect(home.thread_id).toBe(original.thread_id);
    expect(home.generation).toBe(original.generation);
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  });

  test("修改默认身份和权限后，原聊天可重连并保留固定配置、草稿与输入",async({page},info)=>{
    // 创建、配置、停止、原线程恢复及浅暗截图共用本次用例预算；单次动作仍保留各自超时。
    const bots=page.getByRole("region",{name:"Bots",exact:true});
    await bots.getByRole("button",{name:"Bot 设置",exact:true}).click();const settings=bots.locator(".bot-settings-content");
    await settings.getByRole("button",{name:/^权限 /}).click();const group=settings.getByRole("radiogroup",{name:"Bot 权限",exact:true});
    // 保存还会回读最新Bot和目录；沿宿主动作预算等待完整回执。
    await group.getByRole("radio",{name:/^完全访问/}).click();await expect(group).toHaveAttribute("aria-busy","false",{timeout:15000});
    await page.keyboard.press("Escape");await settings.getByRole("button",{name:"重命名 原身份助手",exact:true}).click();
    const name=settings.getByRole("textbox",{name:"Bot 名称",exact:true});await name.fill("新的默认助手");await name.press("Enter");await expect(settings.getByRole("button",{name:"重命名 新的默认助手",exact:true})).toBeVisible();
    const current=await request({method:"get",bot_id:bot.bot_ref.bot_id});
    await request({method:"update",expected_ref:current.bot_ref,patch:{purpose:"只属于新聊天的角色。",execution:{provider_id:"claude-code",surface:"gui",model_id:"new-default-model"}},operation_key:"change-default-engine"});
    await expect(bots.getByText("此聊天继续使用原配置。",{exact:true})).toBeVisible();
    const stopped=(await request({method:"session_stop",session_id:original.session_id,generation:original.generation,operation_key:"stop-original"})).result;
    // 页面重载重新读取原目录；不能靠留在内存中的执行端冒充恢复。
    await page.reload();await expect(page.locator(".external-bot-row")).toBeVisible();await page.locator(".external-bot-row").click();
    await bots.getByRole("button",{name:"连接原会话",exact:true}).click();
    // 先等原生终端实际连接，避免测试轮询排在恢复请求之前读到旧idle投影。
    if(surface==="tui")await expect(bots.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true",{timeout:15000});
    else await expect.poll(async()=>(await read()).state).toBe("ready");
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
    const paused=await request({method:"pause",expected_ref:bot.bot_ref,operation_key:"pause"});
    await expect(page.getByText("Bot已停用或归档，原聊天、草稿和停止入口保留。",{exact:true})).toBeVisible();
    const denied=await host.botRequest({method:"session_restore",session_id:original.session_id,generation:original.generation,operation_key:"paused-restore"});expect(denied.status).not.toBe("succeeded");
    await request({method:"session_draft",session_id:original.session_id,generation:original.generation,data:"停用后仍可保留的草稿。",operation_key:"paused-draft"});
    await request({method:"session_stop",session_id:original.session_id,generation:original.generation,operation_key:"paused-stop"});
    await request({method:"resume",expected_ref:paused.bot_ref,operation_key:"enable"});
    await page.reload();await page.locator(".external-bot-row").click();await page.getByRole("button",{name:"连接原会话",exact:true}).click();
    if(surface==="tui")await expect(page.getByRole("region",{name:"Bots",exact:true}).locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true",{timeout:15000});
    else await expect.poll(async()=>(await read()).state).toBe("ready");
    const restored=await read();expect(restored.state).toBe("ready");expect(restored.draft).toBe("停用后仍可保留的草稿。");expect(restored.thread_id).toBe(original.thread_id);
  });

  test("旁支标签关闭后从侧栏重开，停止的原Codex线程自动连接",async({page})=>{
    // 主聊天与旁支均启动真实PTY，保留原输入、锁拒绝及恢复断言。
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
    await entry.click();
    if(surface==="tui"){
      await expect(bots.locator(".bot-main")).toHaveAttribute("data-session-id",side.session_id,{timeout:15000});
      await expect(bots.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true",{timeout:15000});
    }else await expect.poll(async()=>(await request({method:"session_read",session_id:side.session_id})).state).toBe("ready");
    const after=await request({method:"session_read",session_id:side.session_id,format:"conversation"});expect(after.thread_id).toBe(started.thread_id);expect(after.bot_ref).toEqual(bot.bot_ref);expect(after.draft).toBe("旁支未发送的稿件。");expect(after.permission_mode).toBe("ask");
    expect(after.state).toBe("ready");
    if(surface==="tui")await expect(bots.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");
    else await expect(bots.locator(".agent-prompt-editor")).toContainText("旁支未发送的稿件。");
  });

  test("权限保存不等待旁侧目录回执，原聊天和草稿保持",async({page})=>{
    const bots=page.getByRole("region",{name:"Bots",exact:true});
    await bots.getByRole("button",{name:"Bot 设置",exact:true}).click();
    await bots.locator(".bot-settings-content").getByRole("button",{name:/^权限 /}).click();
    const group=bots.getByRole("radiogroup",{name:"Bot 权限",exact:true});
    host.holdBotCatalog();
    const pending=page.evaluate(work_ref=>window.hetuDesktop.agentSession("runtime",{work_ref,domain:"bots",input:{method:"list",limit:128}}),host.work);
    try{
      await expect.poll(()=>host.botCatalogPending(),{timeout:15000}).toBeGreaterThan(0);
      await group.getByRole("radio",{name:/^完全访问/}).click();
      await expect(group).toHaveAttribute("aria-busy","false",{timeout:15000});
      expect(host.botCatalogPending()).toBeGreaterThan(0);
      await expect(group.getByRole("radio",{name:/^完全访问/})).toBeChecked();
      const current=await request({method:"get",bot_id:bot.bot_ref.bot_id});expect(current.bot.config.permission_mode).toBe("full-access");
      const after=await read();expect(after.permission_mode).toBe("ask");expect(after.thread_id).toBe(original.thread_id);expect(after.draft).toBe(original.draft);
      expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
    }finally{host.releaseBotCatalog();await pending;}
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

  if(surface==="gui")test("全局权限保存不等待目录回执，配置原键已确认",async({page})=>{
    await page.goto(host.url+"?view=settings");await page.getByRole("tab",{name:"Bots",exact:true}).click();
    await page.locator(".bots-settings-row").filter({hasText:"原身份助手"}).click();await page.getByRole("button",{name:/^权限 /}).click();
    const group=page.getByRole("radiogroup",{name:"Bot 权限",exact:true});
    host.holdBotCatalog();
    const pending=page.evaluate(()=>window.hetuDesktop.settings("bots",{method:"list",limit:128}));
    try{
      await expect.poll(()=>host.botCatalogPending(),{timeout:15000}).toBeGreaterThan(0);
      await group.getByRole("radio",{name:/^完全访问/}).click();
      await expect(group).toHaveAttribute("aria-busy","false",{timeout:15000});
      expect(host.botCatalogPending()).toBeGreaterThan(0);
      expect(await page.evaluate(()=>window.hetuDesktop.settings("bots",{method:"pending"}))).toBeNull();
      const current=await request({method:"get",bot_id:bot.bot_ref.bot_id});expect(current.bot.config.permission_mode).toBe("full-access");
      const after=await read();expect(after.bot_context).toEqual(original.bot_context);expect(after.draft).toBe(original.draft);expect(after.thread_id).toBe(original.thread_id);
    }finally{host.releaseBotCatalog();await pending;}
  });
});
