import {expect as baseExpect} from "./fixtures/prompt.ts";
import {test,type Page} from "@playwright/test";
import {spawnSync} from "node:child_process";
import {readFile,writeFile,mkdir} from "node:fs/promises";
import path from "node:path";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {launchExecutionWorkspace,createExecutionChat} from "./fixtures/execution-workspace.ts";
import {machineBinary} from "./acceptance-paths.ts";
import {openSettings,closeSettings,closeApplication} from "./navigation.ts";
import computerContract from "../../../contracts/computer-helper.json" with {type:"json"};

const root=path.resolve(import.meta.dirname,"../../.."),expect=baseExpect.configure({timeout:30000});
const output=process.env.HETU_TEST_OUTPUT??path.join(root,"output/verification/orca-global-settings-2026-11-28");

test("默认打开方式保存后决定新会话表面，原线程不切换且Shell继续使用PTY",async({},info)=>{
  test.setTimeout(180000);
  const r=await launchExecutionWorkspace({openAIWorkspace:false,evidence:info.outputPath("fixture")});
  try{
    const settings=await openSettings(r.application,r.page);
    await settings.getByRole("tab",{name:"智能体",exact:true}).click();
    const choice=settings.getByRole("radiogroup",{name:"新会话默认界面",exact:true});
    await choice.getByRole("radio",{name:"聊天",exact:true}).check();
    await expect.poll(()=>settings.evaluate(async()=>(await window.hetuDesktop.settings("preferences")).preferences.agent_session.default_surface)).toBe("gui");
    await expect(settings.locator('.agent-settings-engine[data-client="kilo"]')).toContainText("已安装");
    await closeSettings(settings);
    await r.page.getByRole("button",{name:"AI 工作区",exact:true}).click();
    const creation=r.page.getByRole("dialog",{name:"创建会话",exact:true});
    await creation.getByRole("button",{name:/^引擎(?: |$)/}).click();
    const catalog=await r.page.evaluate(()=>window.hetuDesktop.agentSession("catalog"));
    await creation.getByRole("tab",{name:catalog.find((engine:any)=>engine.id==="kilo").name,exact:true}).click();
    await r.page.keyboard.press("Escape");
    await creation.getByRole("button",{name:"创建",exact:true}).click();
    await expect(creation).toHaveCount(0);
    await expect.poll(()=>r.page.evaluate(()=>window.hetuDesktop.agentSession("get"))).toMatchObject({client:"kilo",surface:"gui",state:"ready",thread_id:"session-fixed"});
    const original=await r.page.evaluate(()=>window.hetuDesktop.agentSession("get"));
    const again=await openSettings(r.application,r.page);
    await again.getByRole("tab",{name:"智能体",exact:true}).click();
    await again.getByRole("radiogroup",{name:"新会话默认界面",exact:true}).getByRole("radio",{name:"终端",exact:true}).check();
    await expect.poll(()=>again.evaluate(async()=>(await window.hetuDesktop.settings("preferences")).preferences.agent_session.default_surface)).toBe("tui");
    await closeSettings(again);
    const unchanged=await r.page.evaluate(()=>window.hetuDesktop.agentSession("get"));
    expect([unchanged.session_id,unchanged.thread_id,unchanged.surface,unchanged.messages.length]).toEqual([original.session_id,original.thread_id,"gui",original.messages.length]);
    const shellPreference=await openSettings(r.application,r.page);
    await shellPreference.getByRole("tab",{name:"智能体",exact:true}).click();
    await shellPreference.getByRole("radiogroup",{name:"新会话默认界面",exact:true}).getByRole("radio",{name:"聊天",exact:true}).check();
    await expect.poll(()=>shellPreference.evaluate(async()=>(await window.hetuDesktop.settings("preferences")).preferences.agent_session.default_surface)).toBe("gui");
    await closeSettings(shellPreference);
    await r.page.getByRole("button",{name:"新建会话",exact:true}).click();
    await creation.getByRole("button",{name:/^引擎(?: |$)/}).click();
    await creation.getByRole("tab",{name:"终端",exact:true}).click();
    await r.page.keyboard.press("Escape");
    await creation.getByRole("button",{name:"创建",exact:true}).click();
    await expect(creation).toHaveCount(0);
    await expect.poll(()=>r.page.evaluate(()=>window.hetuDesktop.agentSession("get"))).toMatchObject({client:"shell",surface:"tui",terminal_connected:true});
    await writeFile(info.outputPath("result.json"),JSON.stringify({default_gui_started_structured_session:true,original_thread_unchanged:true,shell_started_real_pty_with_gui_default:true,packaged:!!process.env.HETU_PACKAGED_APP},null,2));
  }finally{await closeApplication(r.application);}
});

test("Orca全局Bots设置共享偏好、固定配置、CLI/MCP停用和新聊天确认，关闭重开保留原会话",async({},info)=>{
  test.setTimeout(300000);test.skip(process.platform==="win32","本轮协议夹具使用Unix可执行入口。");
  const r=await launchExecutionWorkspace({seedWork:true,evidence:output,node:process.env.HETU_TEST_NODE??process.execPath});
  if(process.env.HETU_TEST_BACKGROUND==="1")await r.application.evaluate(({app,BrowserWindow})=>{
    const isolate=(window:InstanceType<typeof BrowserWindow>)=>{window.webContents.setBackgroundThrottling(false);window.hide();window.on("show",()=>window.hide());};
    for(const window of BrowserWindow.getAllWindows())isolate(window);app.on("browser-window-created",(_event,window)=>isolate(window));
  });
  const checks:any[]=[],errors:string[]=[];r.page.on("pageerror",error=>errors.push(error.message));
  const cli=(input:any)=>{const result=spawnSync(machineBinary("hetu"),["--client","generic","--collaboration-dir",r.collaboration,"call","hetu.bots.request","--input","-"],{input:JSON.stringify(input),encoding:"utf8",env:{...process.env,HETU_LOCAL_SETTINGS_DIR:path.join(r.profile,"local-settings")},timeout:45000});if(result.error)throw result.error;return JSON.parse(result.stdout);};
  const request=async(input:any)=>{const value=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(value.status,JSON.stringify(value)).toBe("succeeded");return value.data;};
  const mcp=new Client({name:"hetu-global-settings-verification",version:"1"},{});
  const transport=new StdioClientTransport({command:machineBinary("hetu-mcp"),args:["--client","generic","--collaboration-dir",r.collaboration],env:Object.fromEntries(Object.entries({...process.env,HETU_LOCAL_SETTINGS_DIR:path.join(r.profile,"local-settings")}).filter((entry):entry is [string,string]=>typeof entry[1]==="string")),stderr:"pipe"});transport.stderr?.resume();
  const machine=async(input:any)=>(await mcp.callTool({name:"hetu_bots",arguments:input})).structuredContent as any;
  let setting:Page|undefined;
  const sessions:{id:string}[]=[];
  try{
    await r.page.getByRole("dialog",{name:"创建会话",exact:true}).getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});await createExecutionChat(r.page,"kilo");
    await mcp.connect(transport);
    const bot=await request({method:"create",config:{name:"全局设置助手",purpose:"保留固定角色与模型，使用原生终端继续。",execution:{provider_id:"kilo",surface:"gui",model_id:"test-model"}},operation_key:"global-bot"});
    const created=(await request({method:"session_create",expected_ref:bot.bot_ref,operation_key:"global-chat"})).result;sessions.push({id:created.session_id});
    const started=(await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"global-start"})).result;
    const draft="保留全局设置核对之前的中文草稿。";
    await request({method:"session_draft",session_id:started.session_id,generation:started.generation,data:draft,operation_key:"global-draft"});
    const original=cli({method:"session_read",session_id:started.session_id,format:"conversation"}).data;
    setting=await openSettings(r.application,r.page);
    await setting.getByRole("tab",{name:"Bots",exact:true}).click();
    const panel=setting.getByRole("tabpanel",{name:"Bots",exact:true});
    await expect(panel.getByRole("switch",{name:"启用 bots",exact:true})).toBeChecked();
    await expect(panel.getByRole("switch",{name:"开始新的主聊天前询问",exact:true})).toBeChecked();
    await expect(panel.locator(".bots-settings-row")).toContainText("全局设置助手");
    await panel.locator(".bots-settings-row").filter({hasText:"全局设置助手"}).click();
    await expect(panel.getByRole("button",{name:/^智能体 /})).toBeVisible();
    await panel.getByRole("button",{name:"重命名 全局设置助手",exact:true}).click();
    await panel.getByRole("textbox",{name:"Bot 名称",exact:true}).fill("全局设置后的助手");
    await panel.getByRole("textbox",{name:"Bot 名称",exact:true}).press("Enter");
    await expect(panel.getByRole("button",{name:"重命名 全局设置后的助手",exact:true})).toBeVisible();
    let updated=cli({method:"get",bot_id:bot.bot_ref.bot_id}).data;
    expect(updated.bot.config.name).toBe("全局设置后的助手");expect(updated.bot_ref.revision).toBe(bot.bot_ref.revision+1);
    const unchanged=cli({method:"session_read",session_id:original.session_id,format:"conversation"}).data;
    expect(unchanged.bot_ref).toEqual(original.bot_ref);expect(unchanged.thread_id).toBe(original.thread_id);expect(unchanged.draft).toBe(draft);expect(unchanged.generation).toBe(original.generation);
    const stale=await setting.evaluate(ref=>window.hetuDesktop.settings("bots",{method:"update",expected_ref:ref,patch:{purpose:"不能覆盖"},operation_key:"global-stale"}).then(value=>({accepted:value.state==="succeeded",message:value.error?.message}),error=>({accepted:false,message:error.message})),bot.bot_ref);expect(stale.accepted).toBe(false);
    await r.application.evaluate(({ipcMain})=>{
      const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:settings");
      const fault={injected:false,query:false,key:""};(globalThis as any).__botSettingsFault=fault;
      handlers.set("desktop:settings",async(event:any,method:string,input:any)=>{
        if(method==="bots"&&input?.method==="update"&&input.patch?.name==="丢回执后的助手"&&!fault.injected){fault.injected=true;fault.key=input.operation_key;await original(event,method,input);throw Error("隔离验证：配置回执丢失");}
        if(method==="bots"&&input?.method==="operation"&&input.operation_key===fault.key&&!fault.query)throw Error("隔离验证：原操作查询暂时不可用");
        return original(event,method,input);
      });
    });
    await panel.getByRole("button",{name:"重命名 全局设置后的助手",exact:true}).click();
    await panel.getByRole("textbox",{name:"Bot 名称",exact:true}).fill("丢回执后的助手");await panel.getByRole("textbox",{name:"Bot 名称",exact:true}).press("Enter");
    await expect(panel.getByRole("button",{name:"查询原配置操作",exact:true})).toBeEnabled();
    const pending=await setting.evaluate(()=>window.hetuDesktop.settings("bots",{method:"pending"}));expect(pending.patch.name).toBe("丢回执后的助手");
    const lost=cli({method:"get",bot_id:bot.bot_ref.bot_id}).data;expect(lost.bot_ref.revision).toBe(updated.bot_ref.revision+1);
    await panel.getByRole("textbox",{name:"Bot 名称",exact:true}).press("Escape");await panel.getByRole("button",{name:"返回 Bots",exact:true}).click();
    await setting.getByRole("tab",{name:"通用",exact:true}).click();await closeSettings(setting);
    setting=await openSettings(r.application,r.page);await setting.getByRole("tab",{name:"Bots",exact:true}).click();
    await expect(setting.locator(".bots-settings")).toHaveAttribute("aria-busy","false");
    expect(await setting.evaluate(()=>window.hetuDesktop.settings("bots",{method:"pending"}))).toEqual(pending);
    await setting.locator(".bots-settings-row").filter({hasText:"丢回执后的助手"}).click();await setting.getByRole("button",{name:"重命名 丢回执后的助手",exact:true}).click();
    const unknownName=setting.getByRole("textbox",{name:"Bot 名称",exact:true});await expect(unknownName).toHaveValue("丢回执后的助手");await unknownName.focus();await expect(unknownName).toBeFocused();
    await unknownName.press(process.platform==="darwin"?"Meta+A":"Control+A");await unknownName.press("Backspace");await expect(unknownName).toHaveValue("");await unknownName.fill("未知期间不得覆盖");await expect(unknownName).toHaveValue("未知期间不得覆盖");await setting.getByRole("textbox",{name:"Bot 名称",exact:true}).press("Enter");
    await expect(setting.getByRole("textbox",{name:"Bot 名称",exact:true})).toHaveValue("未知期间不得覆盖");expect(cli({method:"get",bot_id:bot.bot_ref.bot_id}).data.bot_ref).toEqual(lost.bot_ref);
    await setting.getByRole("textbox",{name:"Bot 名称",exact:true}).press("Escape");await expect(setting.getByRole("button",{name:"重命名 丢回执后的助手",exact:true})).toBeFocused();
    await r.application.evaluate(()=>(globalThis as any).__botSettingsFault.query=true);await setting.getByRole("button",{name:"查询原配置操作",exact:true}).click();
    await expect(setting.locator(".bots-settings")).toHaveAttribute("aria-busy","false");await expect(setting.getByRole("button",{name:"查询原配置操作",exact:true})).toHaveCount(0);expect(await setting.evaluate(()=>window.hetuDesktop.settings("bots",{method:"pending"}))).toBeNull();
    updated=cli({method:"get",bot_id:bot.bot_ref.bot_id}).data;expect(updated.bot_ref).toEqual(lost.bot_ref);checks.push({name:"lost_configuration_receipt",operation_key:pending.operation_key,reopened_same_input:true,revision_advanced_once:true});
    const panelAfterRecovery=setting.getByRole("tabpanel",{name:"Bots",exact:true});
    await panelAfterRecovery.getByRole("button",{name:"返回 Bots",exact:true}).click();
    await panelAfterRecovery.getByRole("switch",{name:"启用 bots",exact:true}).uncheck();
    await expect.poll(()=>setting!.evaluate(async()=> (await window.hetuDesktop.settings("preferences")).preferences.agent_session.bots_enabled)).toBe(false);
    await expect(panelAfterRecovery.locator(".bots-computer-group")).toHaveCount(0);
    for(const [method,extra] of [["session_create",{expected_ref:updated.bot_ref}],["session_start",{session_id:original.session_id,generation:original.generation}],["session_send",{session_id:original.session_id,generation:original.generation,data:"不得送达"}]] as const){
      const input={method,...extra,operation_key:"disabled-cli-"+method};const rejected=cli(input);expect(rejected.error.code).toBe("bots_disabled");checks.push({entry:"cli",method,error:rejected.error.code});
      const response=await machine({...input,operation_key:"disabled-mcp-"+method});expect(response.error.code).toBe("bots_disabled");checks.push({entry:"mcp",method,error:response.error.code});
    }
    expect(await readFile(r.wire,"utf8")).not.toContain("不得送达");
    const kept=await machine({method:"session_draft",session_id:original.session_id,generation:original.generation,data:draft+" 停用后仍可保留。",operation_key:"disabled-draft"});expect(kept.status).toBe("succeeded");
    const read=cli({method:"session_read",session_id:original.session_id,format:"conversation"});expect(read.status).toBe("succeeded");expect(read.data.draft).toBe(draft+" 停用后仍可保留。");
    await closeSettings(setting);setting=await openSettings(r.application,r.page);await setting.getByRole("tab",{name:"Bots",exact:true}).click();
    await expect(setting.getByRole("switch",{name:"启用 bots",exact:true})).not.toBeChecked();
    await setting.getByRole("switch",{name:"启用 bots",exact:true}).check();await expect(setting.locator(".bots-settings-row")).toContainText("丢回执后的助手");
    await closeSettings(setting);setting=undefined;
    await r.page.getByRole("button",{name:"Bots",exact:true}).click();const workspace=r.page.getByRole("region",{name:"Bots",exact:true});await expect(workspace).toBeVisible();
    await expect(workspace.getByRole("textbox",{name:"发送给助手",exact:true})).toHavePromptText(read.data.draft);
    await workspace.getByLabel("新建聊天",{exact:true}).click();await workspace.getByRole("menuitem",{name:"新的主聊天 重新开始",exact:true}).click();const confirmation=r.page.getByRole("dialog",{name:"开始新的主聊天？",exact:true});await expect(confirmation).toBeVisible();
    await confirmation.getByRole("button",{name:"取消",exact:true}).click();await expect(confirmation).toHaveCount(0);
    const afterCancel=cli({method:"sessions",bot_id:bot.bot_ref.bot_id}).data;expect(afterCancel.sessions).toHaveLength(1);await expect(workspace.getByRole("textbox",{name:"发送给助手",exact:true})).toHavePromptText(read.data.draft);
    setting=await openSettings(r.application,r.page);await setting.getByRole("tab",{name:"Bots",exact:true}).click();await setting.getByRole("switch",{name:"开始新的主聊天前询问",exact:true}).uncheck();
    await expect.poll(()=>setting!.evaluate(async()=> (await window.hetuDesktop.settings("preferences")).preferences.agent_session.confirm_new_bot_chat)).toBe(false);await closeSettings(setting);setting=undefined;
    const authorized=await machine({method:"session_create",expected_ref:updated.bot_ref,operation_key:"machine-new-chat"});expect(authorized.status).toBe("succeeded");sessions.push({id:authorized.data.session_id});
    expect((await machine({method:"operation",operation_key:"machine-new-chat"})).data.session_id).toBe(authorized.data.session_id);
    expect(cli({method:"session_read",session_id:original.session_id,format:"conversation"}).data.draft).toBe(read.data.draft);
    expect(errors).toEqual([]);checks.push({name:"original_session",id:original.session_id,generation:original.generation,draft_retained:true,new_chat_cancelled:true});
    await writeFile(info.outputPath("global-settings-checks.json"),JSON.stringify(checks,null,2)+"\n");
  }finally{
    await mcp.close().catch(()=>{});
    for(const session of sessions){const read=cli({method:"session_read",session_id:session.id});if(read.status==="succeeded")cli({method:"session_stop",session_id:session.id,generation:read.data.generation,operation_key:"cleanup-"+session.id});}
    await closeApplication(r.application,"window");
  }
});

test("全局计算机控制与Bots按Orca同视口展示真实状态，浅暗宽窄和分类搜索可用",async({},info)=>{
  test.setTimeout(180000);test.skip(process.platform==="win32","本轮协议夹具使用Unix可执行入口。");
  const r=await launchExecutionWorkspace({seedWork:true,evidence:output,node:process.env.HETU_TEST_NODE??process.execPath});
  const measurements:any[]=[];
  try{
    await r.page.getByRole("dialog",{name:"创建会话",exact:true}).getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});
    await createExecutionChat(r.page,"kilo");
    const bot=await r.page.evaluate(work=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input:{method:"create",config:{name:"审阅助手",purpose:"围绕固定作品核对结构与作者意见。",execution:{provider_id:"kilo",surface:"gui",model_id:"test-model"}},operation_key:"visual-bot"}}),r.work);expect(bot.status).toBe("succeeded");
    const page=await openSettings(r.application,r.page);await mkdir(output,{recursive:true});
    if(process.env.HETU_TEST_NATIVE_CAPTURE==="1"){
      expect(process.platform).toBe("darwin");const native:any[]=[];
      for(const [title,id] of [["计算机控制","computer"],["Bots","bots"]]){
        await page.getByRole("tab",{name:title,exact:true}).click();await expect(page.locator(id==="computer"?".computer-access-group":".bots-settings")).toHaveAttribute("aria-busy","false");
        const target=await r.application.evaluate(({BrowserWindow})=>{const window=BrowserWindow.getAllWindows().find(item=>item.webContents.getURL().endsWith("?view=settings"))!;return {source:window.getMediaSourceId(),bounds:window.getBounds(),pid:process.pid,minimizable:window.isMinimizable()};});
        const windowId=target.source.split(":")[1];expect(windowId).toMatch(/^[1-9]\d*$/);
        const image=info.outputPath(`${id}-native.png`),result=spawnSync("/usr/sbin/screencapture",["-x","-l",windowId,image],{encoding:"utf8",timeout:15000});expect(result.status,result.stderr).toBe(0);
        const bytes=await readFile(image);expect(bytes.subarray(0,8).toString("hex")).toBe("89504e470d0a1a0a");native.push({id,...target,image:path.basename(image),width:bytes.readUInt32BE(16),height:bytes.readUInt32BE(20),viewport:await page.evaluate(()=>({width:innerWidth,height:innerHeight}))});
      }
      await writeFile(info.outputPath("native-settings-captures.json"),JSON.stringify(native,null,2)+"\n");
    }
    for(const appearance of ["light","dark"] as const){
      await page.evaluate(async appearance=>{const state=await window.hetuDesktop.settings("get");await window.hetuDesktop.settings("update",{expected_revision:state.revision,patch:{appearance}});},appearance);
      for(const width of [2560,600]){
        await r.application.evaluate(({BrowserWindow},{width})=>BrowserWindow.getAllWindows().find(item=>item.webContents.getURL().endsWith("?view=settings"))!.setContentSize(width,1283),{width});
        for(const [title,id] of [["计算机控制","computer"],["Bots","bots"]]){
          await page.getByRole("tab",{name:title,exact:true}).click();const panel=page.getByRole("tabpanel",{name:title,exact:true});await expect(panel).toBeVisible();
          if(id==="computer"){await expect(panel.getByRole("button",{name:"刷新",exact:true})).toBeEnabled();await expect(panel.locator(".computer-access-group")).toHaveAttribute("aria-busy","false");await expect(panel.getByRole("button",{name:"重新检查",exact:true})).toBeEnabled();await expect(panel).toContainText("河图 Computer Use 技能");if(process.env.HETU_PACKAGED_APP&&process.platform==="darwin"){const state=await page.evaluate(()=>window.hetuDesktop.settings("computer",{method:"status"}));expect(state.capabilities.available).toBe(true);expect([computerContract.macos.bundle_id,computerContract.macos.development_bundle_id]).toContain(state.permissions?.permission_owner);expect(state.reset_supported).toBe(true);}}
          else{const control=panel.getByRole("switch",{name:"启用 bots",exact:true});await expect(control).toBeEnabled();await expect(panel.locator(".bots-settings")).toHaveAttribute("aria-busy","false");await expect(panel.locator(".bots-settings-row")).toContainText("审阅助手");await expect(control).toHaveCSS("appearance","none");await expect(control).toHaveCSS("width","36px");await expect(control).toHaveCSS("height","20px");expect(await control.evaluate(element=>getComputedStyle(element,"::after").width)).toBe("14px");}
          const result=await page.evaluate(()=>{const column=document.querySelector(".settings-content")!,sidebar=document.querySelector(".settings-navigation")!,title=document.querySelector(".execution-settings-heading h2")!;return {viewport:{width:innerWidth,height:innerHeight},column:{x:column.getBoundingClientRect().x,width:column.getBoundingClientRect().width},sidebar:sidebar.getBoundingClientRect().width,font:getComputedStyle(title).fontSize,overflow:document.documentElement.scrollWidth>innerWidth+1};});
          expect(result.overflow).toBe(false);if(width===2560){expect(result.column.width).toBe(720);expect(result.sidebar).toBe(280);expect(result.font).toBe("24px");}
          measurements.push({appearance,id,...result});await page.screenshot({path:info.outputPath(`${id}-${appearance}-${width}.png`),scale:"css"});
        }
      }
    }
    const search=page.getByRole("combobox",{name:"搜索设置",exact:true});await search.fill("computer use");await expect(page.getByRole("option",{name:"计算机控制",exact:true})).toBeVisible();await search.press("Escape");await search.fill("bots");await expect(page.getByRole("option",{name:"Bots",exact:true})).toBeVisible();await search.press("Escape");
    await page.getByRole("tab",{name:"计算机控制",exact:true}).click();const access=page.locator(".computer-access-group");await expect(access).toHaveAttribute("aria-busy","false");
    await r.application.evaluate(({ipcMain})=>{
      const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:settings"),fault={mode:"hold",release:undefined as (()=>void)|undefined};(globalThis as any).__computerSettingsFault=fault;
      handlers.set("desktop:settings",async(event:any,method:string,input:any)=>{
        if(method==="computer"&&input?.method==="status"){
          if(fault.mode==="error")throw Error("隔离验证：系统权限读取失败");
          const value=await original(event,method,input);
          if(fault.mode==="hold")return new Promise(resolve=>{fault.release=()=>resolve(value);});
          return value;
        }
        return original(event,method,input);
      });
    });
    await access.getByRole("button",{name:"刷新",exact:true}).click();await expect(access).toHaveAttribute("aria-busy","true");await expect(access.locator(".execution-settings-badge")).toHaveText(["检查中","检查中"]);await expect(access.getByText("计算机控制已就绪",{exact:true})).toHaveCount(0);
    await page.screenshot({path:info.outputPath("computer-loading-dark-600.png"),scale:"css"});
    await expect.poll(()=>r.application.evaluate(()=>typeof (globalThis as any).__computerSettingsFault.release)).toBe("function");
    await r.application.evaluate(()=>{const fault=(globalThis as any).__computerSettingsFault;fault.mode="error";fault.release();});await expect(access).toHaveAttribute("aria-busy","false");
    await access.getByRole("button",{name:"刷新",exact:true}).click();await expect(access.getByRole("alert")).toContainText("系统权限读取失败");await expect(access.locator(".execution-settings-badge")).toHaveText(["待核对","待核对"]);await expect(access.getByRole("button",{name:"打开无障碍设置",exact:true})).toBeDisabled();
    await page.screenshot({path:info.outputPath("computer-error-dark-600.png"),scale:"css"});
    await r.application.evaluate(()=>(globalThis as any).__computerSettingsFault.mode="normal");await access.getByRole("button",{name:"刷新",exact:true}).click();await expect(access).toHaveAttribute("aria-busy","false");await expect(access.getByRole("alert")).toHaveCount(0);
    await closeSettings(page);await writeFile(info.outputPath("global-settings-layout.json"),JSON.stringify(measurements,null,2)+"\n");
  }finally{await closeApplication(r.application,"window");}
});
