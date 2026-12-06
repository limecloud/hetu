import {test,expect,type Page} from "@playwright/test";
import {build} from "esbuild";
import {createServer,type Server} from "node:http";
import path from "node:path";

let server:Server,url:string;
const pageErrors=new WeakMap<Page,string[]>();
test.beforeAll(async()=>{
  const bundle=await build({entryPoints:[path.resolve("tests/headless/bot-settings-fixture.tsx")],bundle:true,write:false,outdir:"fixture",format:"esm",loader:{".woff2":"dataurl"}});
  server=createServer((request,response)=>{
    const name=request.url==="/fixture.js"?".js":request.url==="/fixture.css"?".css":undefined;
    response.setHeader("Content-Type",name===".js"?"application/javascript":name===".css"?"text/css":"text/html");
    response.end(name?bundle.outputFiles.find(file=>file.path.endsWith(name))!.contents:'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script>');
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  url="http://127.0.0.1:"+(server.address() as {port:number}).port;
});
test.afterAll(async()=>{if(server)await new Promise<void>((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeAllConnections();});});
test.beforeEach(async({page})=>{
  const errors:string[]=[];pageErrors.set(page,errors);page.on("pageerror",error=>errors.push(error.message));
  await page.addInitScript(()=>{
    const closeHandlers=new Set<()=>Promise<void>>();
    (window as any).botCloseHandlers=closeHandlers;
    const hostCalls:string[]=[];(window as any).botHostCalls=hostCalls;
    window.hetuDesktop={
      onBeforeClose:handler=>{closeHandlers.add(handler);return()=>closeHandlers.delete(handler);},
      onAgentSession:()=>()=>{},
      agentSession:async method=>{hostCalls.push(method);if(method!=="model_options")throw Error("未授权的夹具调用："+method);return [{id:"gpt-6.1-sol",name:"GPT-6.1 Sol",efforts:["high","xhigh"]}];},
      settings:async(method,input)=>{if(method!=="bots")throw Error("未授权的设置调用");if(input.method==="tools_pending"||input.method==="skills_pending")return null;if(input.method==="skills_view")return (window as any).botFixture.skillSources(input);if(input.method==="tools_list")return {bot_ref:{bot_id:input.bot_id,revision:1},tools_ref:{bot_id:input.bot_id,revision:1},tools:[],supported:true,read_only:false};if(input.method!=="resources")throw Error("未授权的设置调用");return (window as any).botFixture.resources(input);},
    } as typeof window.hetuDesktop;
  });
  await page.goto(url);await expect(page.getByRole("button",{name:"重命名 资料助手",exact:true})).toBeVisible();
});
test.afterEach(async({page})=>{expect(pageErrors.get(page)).toEqual([]);});

test("Bot配置修订变化保留工具弹层和未保存输入，关窗与离开守卫仍绑定原编辑",async({page})=>{
 await page.locator('[data-bot-field="tools"]').click();await page.getByRole("button",{name:"添加工具",exact:true}).click();const dialog=page.getByRole("dialog",{name:"添加工具",exact:true});await dialog.getByRole("textbox",{name:"工具来源",exact:true}).fill("https://reference.invalid/mcp");
 expect(await page.evaluate(async()=>{try{await (window as any).botFixture.close();return "closed";}catch(error){return (error as Error).message;}})).toContain("保存或取消工具编辑");
 expect(await page.evaluate(async()=>{try{await (window as any).botFixture.leave();return "left";}catch(error){return (error as Error).message;}})).toContain("保存或取消工具编辑");
 await page.evaluate(()=>(window as any).botFixture.revision(2));await expect(dialog).toBeVisible();await expect(dialog.getByRole("textbox",{name:"工具来源",exact:true})).toHaveValue("https://reference.invalid/mcp");await page.keyboard.press("Escape");await expect(dialog).toHaveCount(0);await expect(page.getByRole("button",{name:"添加工具",exact:true})).toBeFocused();expect(await page.evaluate(()=>(window as any).botFixture.state.attempts)).toEqual([]);
});

test("权限沿原设置内页单选，保存和键盘焦点保持；浅暗窄窗无溢出",async({page},info)=>{
  const entry=()=>page.getByRole("button",{name:/^权限 /});await entry().click();
  const group=page.getByRole("radiogroup",{name:"Bot 权限",exact:true}),inherit=group.getByRole("radio",{name:/^与聊天相同/}),ask=group.getByRole("radio",{name:/^请求批准/});
  await expect.poll(()=>page.evaluate(()=>(window as any).botFixture.state.editing)).toBe(false);
  await expect(inherit).toBeFocused();await expect(group.getByRole("radio")).toHaveCount(4);await expect(group.getByRole("radio",{name:/^接受编辑/})).toHaveCount(0);
  for(const theme of ["light","dark"]){await page.evaluate(theme=>(window as any).botFixture.theme(theme),theme);for(const width of [1280,360]){
    await page.setViewportSize({width,height:720});expect(await group.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);
    const text=await ask.locator("strong").evaluate(element=>({size:getComputedStyle(element).fontSize,line:getComputedStyle(element).lineHeight}));expect(text).toEqual({size:"13px",line:"18px"});
    await page.locator(".bot-settings-content").screenshot({path:info.outputPath(`permissions-${theme}-${width}.png`)});
  }}
  await ask.click();await expect(group).toHaveAttribute("aria-busy","false");await expect(ask).toBeFocused();await expect(ask).toHaveAttribute("aria-checked","true");
  await expect.poll(()=>page.evaluate(()=>(window as any).botFixture.state.editing)).toBe(false);
  await ask.press("ArrowDown");const auto=group.getByRole("radio",{name:/^代我批准/});await expect(group).toHaveAttribute("aria-busy","false");await expect(auto).toBeFocused();await expect(auto).toHaveAttribute("aria-checked","true");
  await auto.click();expect(await page.evaluate(()=>(window as any).botFixture.state.permissionAttempts)).toEqual([{bot:"first",permission_mode:"ask"},{bot:"first",permission_mode:"auto"}]);
  await auto.press("Escape");await expect(entry()).toBeFocused();await expect(entry()).toContainText("代我批准");await expect(page.locator("output")).toHaveText("settings");
  await entry().click();await group.getByRole("radio",{name:/^与聊天相同/}).click();await expect(group).toHaveAttribute("aria-busy","false");await page.keyboard.press("Escape");await expect(entry()).toContainText("与聊天相同");
  expect(await page.evaluate(()=>(window as any).botFixture.state.hostCalls)).toEqual([]);
});

test("即时保存的权限页只在未完成保存和失败时阻止设置离开",async({page})=>{
  await page.getByRole("button",{name:/^权限 /}).click();const group=page.getByRole("radiogroup",{name:"Bot 权限",exact:true});
  await expect.poll(()=>page.evaluate(()=>(window as any).botFixture.state.editing)).toBe(false);
  await page.evaluate(()=>{(window as any).botFixture.delay(true);(window as any).botFixture.refuse(true);});await group.getByRole("radio",{name:/^请求批准/}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).botFixture.state.editing)).toBe(true);
  await page.evaluate(()=>(window as any).botFixture.release());await expect(group.getByRole("alert")).toBeVisible();expect(await page.evaluate(()=>(window as any).botFixture.state.editing)).toBe(true);
  await group.getByRole("radio",{name:/^与聊天相同/}).click();await expect(group.getByRole("alert")).toHaveCount(0);await expect.poll(()=>page.evaluate(()=>(window as any).botFixture.state.editing)).toBe(false);
});

test("权限保存中关闭和离开受阻，失败保留选择并可沿原输入重试",async({page})=>{
  await page.goto(url+"?surface=home");await page.getByRole("button",{name:"Bot 设置",exact:true}).click();await page.getByRole("button",{name:/^权限 /}).click();
  const group=page.getByRole("radiogroup",{name:"Bot 权限",exact:true}),full=group.getByRole("radio",{name:/^完全访问/});
  await page.evaluate(()=>{(window as any).botFixture.delay(true);(window as any).botFixture.refuse(true);});await full.click();await expect(group).toHaveAttribute("aria-busy","true");
  await page.keyboard.press("Escape");await expect(group).toBeVisible();await expect(page.getByRole("button",{name:"返回 Bot 设置",exact:true})).toBeDisabled();
  await expect(page.getByRole("tab",{name:"主页",exact:true})).toBeDisabled();await expect(group).toBeVisible();
  expect(await page.evaluate(async()=>{try{await (window as any).botFixture.close();return "closed";}catch(error){return (error as Error).message;}})).toContain("正在保存");
  await page.evaluate(()=>(window as any).botFixture.release());await expect(group).toHaveAttribute("aria-busy","false");await expect(group.getByRole("alert")).toContainText("配置已变化");await expect(full).toHaveAttribute("aria-checked","true");
  await page.evaluate(()=>(window as any).botFixture.permission("auto"));await expect(group.getByRole("alert")).toContainText("配置已变化");await expect(full).toHaveAttribute("aria-checked","true");
  await page.evaluate(()=>{(window as any).botFixture.delay(false);(window as any).botFixture.refuse(false);});await full.click();await expect(group).toHaveAttribute("aria-busy","false");await expect(group.getByRole("alert")).toHaveCount(0);
  await page.keyboard.press("Escape");await expect(page.getByRole("button",{name:/^权限 /})).toContainText("完全访问");
  expect(await page.evaluate(()=>(window as any).botFixture.state.permissionAttempts)).toEqual([{bot:"first",permission_mode:"full-access"},{bot:"first",permission_mode:"full-access"}]);
  expect(await page.evaluate(()=>(window as any).botFixture.state.hostCalls)).toEqual([]);
});

test("权限按引擎支持列出，归档只读且旧Bot迟到保存不覆盖新Bot",async({page})=>{
  await page.evaluate(()=>(window as any).botFixture.provider("claude-code"));await page.getByRole("button",{name:/^权限 /}).click();
  const group=page.getByRole("radiogroup",{name:"Bot 权限",exact:true});await expect(group.getByRole("radio")).toHaveCount(5);
  await page.evaluate(()=>(window as any).botFixture.provider("opencode"));await expect(group.getByRole("radio")).toHaveCount(1);await expect(group).toContainText("沿用原生配置");
  await page.evaluate(()=>(window as any).botFixture.provider("codex"));await page.evaluate(()=>(window as any).botFixture.activity(undefined,false,"archived"));
  for(const item of await group.getByRole("radio").all())await expect(item).toBeDisabled();
  await page.evaluate(()=>(window as any).botFixture.activity(undefined,false,"active"));await page.evaluate(()=>(window as any).botFixture.delay(true));await group.getByRole("radio",{name:/^请求批准/}).click();
  await page.evaluate(()=>(window as any).botFixture.switchBot());await expect(page.getByRole("button",{name:"重命名 另一位助手",exact:true})).toBeVisible();
  await page.evaluate(()=>(window as any).botFixture.release());await expect(page.getByRole("button",{name:/^权限 /})).toContainText("与聊天相同");
  expect(await page.evaluate(()=>(window as any).botFixture.state.permissionAttempts)).toEqual([{bot:"first",permission_mode:"ask"}]);
});

test("名称在浅暗窄窗原位编辑，创建表单不覆盖字号和布局",async({page},info)=>{
  for(const theme of ["light","dark"]){
    await page.evaluate(theme=>(window as any).botFixture.theme(theme),theme);
    for(const width of [1280,360]){
      await page.setViewportSize({width,height:800});
      const button=page.getByRole("button",{name:"重命名 资料助手",exact:true});
      const before=await button.locator("strong").boundingBox();
      await button.click();const input=page.getByRole("textbox",{name:"Bot 名称",exact:true});
      const metrics=await input.evaluate(element=>{
        const root=element.closest(".bot-settings-content")!,field=element.parentElement!,style=getComputedStyle(element),rect=element.getBoundingClientRect(),row=root.querySelector(".bot-setting-row")!;
        return {font:style.fontSize,line:style.lineHeight,display:getComputedStyle(field).display,left:rect.left,top:rect.top,height:rect.height,overflow:root.scrollWidth-root.clientWidth,row_height:row.getBoundingClientRect().height,separator:getComputedStyle(row,"::after").left,avatar:root.querySelector(".bot-avatar")!.getBoundingClientRect().width};
      });
      expect(metrics.font).toBe("14px");expect(metrics.line).toBe("20px");expect(metrics.display).toBe("inline-grid");expect(metrics.height).toBe(20);expect(metrics.overflow).toBeLessThanOrEqual(1);
      expect(metrics.row_height).toBe(36);expect(metrics.separator).toBe("38px");expect(metrics.avatar).toBe(32);
      expect(Math.abs(metrics.left-before!.x)).toBeLessThanOrEqual(1);expect(Math.abs(metrics.top-before!.y)).toBeLessThanOrEqual(1);
      await input.fill("这是一个很长的助手名称".repeat(8));
      expect(await page.locator("main").evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);
      await page.locator(".bot-settings-content").screenshot({path:info.outputPath(`name-${theme}-${width}.png`)});
      await input.press("Escape");await expect(button).toBeFocused();
      await page.locator(".bot-settings-content").screenshot({path:info.outputPath(`settings-${theme}-${width}.png`)});
      expect(await page.getByRole("textbox",{name:"创建名称",exact:true}).evaluate(element=>getComputedStyle(element).fontSize)).toBe("20px");
      expect(await page.locator(".bot-create-dialog .bot-avatar").evaluate(element=>element.getBoundingClientRect().width)).toBe(64);
    }
  }
  expect(await page.evaluate(()=>(window as any).botFixture.state.attempts)).toEqual([]);
});

test("Enter、失焦、输入法与空名称遵循单次保存和焦点归属",async({page})=>{
  const rename=()=>page.getByRole("button",{name:/^重命名 /}),input=page.getByRole("textbox",{name:"Bot 名称",exact:true});
  await rename().click();await expect(input).toBeFocused();
  expect(await input.evaluate(element=>[(element as HTMLInputElement).selectionStart,(element as HTMLInputElement).selectionEnd])).toEqual([0,4]);
  await input.fill("保留原稿");await input.dispatchEvent("keydown",{key:"Enter",isComposing:true,keyCode:229});await expect(input).toHaveCount(1);
  expect(await page.evaluate(()=>(window as any).botFixture.state.attempts)).toHaveLength(0);
  await input.press("Enter");await expect(rename()).toHaveAccessibleName("重命名 保留原稿");await expect(rename()).toBeFocused();
  for(const value of ["   "," 保留原稿 "]){await rename().click();await input.fill(value);await input.press("Enter");await expect(rename()).toBeFocused();}
  expect(await page.evaluate(()=>(window as any).botFixture.state.attempts)).toHaveLength(1);
  await rename().click();await input.fill("失焦保存");await page.locator("#outside").click();await expect(rename()).toHaveAccessibleName("重命名 失焦保存");await expect(page.locator("#outside")).toBeFocused();
  expect(await page.evaluate(()=>(window as any).botFixture.state.attempts)).toEqual([{bot:"first",name:"保留原稿"},{bot:"first",name:"失焦保存"}]);
});

test("失败保留输入并阻止离开和关窗，Escape只取消名称",async({page})=>{
  await page.getByRole("button",{name:"重命名 资料助手",exact:true}).click();const input=page.getByRole("textbox",{name:"Bot 名称",exact:true});await input.fill("待核对名称");
  await page.evaluate(()=>(window as any).botFixture.refuse(true));await input.press("Enter");
  await expect(input).toHaveValue("待核对名称");await expect(input).toHaveAttribute("aria-invalid","true");await expect(input).toBeFocused();
  expect(await page.evaluate(async()=>{try{await (window as any).botFixture.close();return "closed";}catch(error){return (error as Error).message;}})).toContain("配置已变化");
  expect(await page.evaluate(async()=>{try{await (window as any).botFixture.leave();return "left";}catch(error){return (error as Error).message;}})).toContain("配置已变化");
  await expect(input).toHaveValue("待核对名称");await input.press("Escape");await expect(page.getByRole("button",{name:"重命名 资料助手",exact:true})).toBeFocused();await expect(page.locator("output")).toHaveText("settings");
});

test("名称保存后进入智能体内页，模型弹层与路径返回各归还原焦点",async({page})=>{
  await page.getByRole("button",{name:"重命名 资料助手",exact:true}).click();await page.getByRole("textbox",{name:"Bot 名称",exact:true}).fill("与弹层一起保存");
  await page.evaluate(()=>(window as any).botFixture.delay(true));await page.getByRole("button",{name:/^智能体 /}).click();
  await expect.poll(()=>page.evaluate(()=>(window as any).botFixture.state.attempts.length)).toBe(1);
  await page.evaluate(()=>(window as any).botFixture.release());
  const screen=page.locator(".bot-settings-screen");await expect(page.getByRole("region",{name:"Bot 智能体",exact:true})).toBeVisible();await expect(screen).toBeFocused();
  await page.getByRole("button",{name:/^智能体 /}).click();
  const dialog=page.getByRole("dialog",{name:"选择引擎与模型",exact:true});
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate(element=>element.contains(document.activeElement))).toBe(true);
  expect(await page.evaluate(()=>(window as any).botFixture.state.attempts)).toEqual([{bot:"first",name:"与弹层一起保存"}]);
  await page.keyboard.press("Escape");await expect(dialog).toHaveCount(0);await expect(page.locator("output")).toHaveText("settings");
  await expect(page.getByRole("button",{name:/^智能体 /})).toBeFocused();await page.keyboard.press("Escape");await expect(page.locator('[data-bot-field="agent"]')).toBeFocused();
});

test("延迟保存不把旧名称写入新Bot，卸载后原关闭监听释放",async({page})=>{
  await page.getByRole("button",{name:"重命名 资料助手",exact:true}).click();await page.getByRole("textbox",{name:"Bot 名称",exact:true}).fill("旧Bot的新名称");
  await page.evaluate(()=>(window as any).botFixture.delay(true));await page.getByRole("textbox",{name:"Bot 名称",exact:true}).press("Enter");
  await expect.poll(()=>page.evaluate(()=>(window as any).botFixture.state.attempts.length)).toBe(1);
  await page.evaluate(()=>(window as any).botFixture.switchBot());await expect(page.getByRole("button",{name:"重命名 另一位助手",exact:true})).toBeVisible();
  await page.evaluate(()=>(window as any).botFixture.release());await expect(page.getByRole("button",{name:"重命名 另一位助手",exact:true})).toBeEnabled();
  await page.evaluate(()=>(window as any).botFixture.close());await expect(page.locator(".bot-settings-content")).toHaveCount(0);
  expect(await page.evaluate(()=>(window as any).botFixture.state.attempts)).toEqual([{bot:"first",name:"旧Bot的新名称"}]);
});

test("Bot主页使用原活动状态和待答，异常不落成无事项且不启动执行端",async({page},info)=>{
  await page.goto(url+"?surface=home");
  const status=page.getByRole("status",{name:"Bot 当前状态",exact:true}),items=page.getByRole("region",{name:"Bot 当前事项",exact:true});
  const cases=[
    {session:undefined,label:"尚未开始",mark:undefined},
    {session:"idle",label:"尚未启动",mark:undefined},
    {session:"ready",label:"空闲",mark:"idle"},
    {session:"running",label:"处理中",heading:"正在处理当前任务",mark:"working"},
    {session:"failed",label:"连接失败",heading:"连接失败",mark:"failed"},
    {session:"disconnected",label:"连接中断",heading:"连接中断",mark:"failed"},
    {session:"uncertain",label:"结果待核对",heading:"原操作待核对",mark:"unconfirmed"},
    {session:"stopped",label:"已停止",heading:"聊天已停止",mark:"stopped"},
    {session:"starting",label:"正在连接",heading:"正在连接",mark:"stopped"},
    {session:"future-state",label:"状态待核对",heading:"状态待核对",mark:"unconfirmed"},
  ];
  for(const value of cases){
    await page.evaluate(value=>(window as any).botFixture.activity(value.session),value);
    await expect(status).toHaveText(value.label);
    if(value.heading)await expect(items.getByRole("heading")).toHaveText(value.heading);else await expect(items).toHaveCount(0);
    if(value.mark)await expect(page.locator(".bot-activity-mark")).toHaveAttribute("data-state",value.mark);else await expect(page.locator(".bot-activity-mark")).toHaveCount(0);
    if(value.session==="running"){
      await page.emulateMedia({reducedMotion:"reduce"});const ring=page.locator(".bot-activity-mark .bot-state-dot");await expect(ring).toHaveCSS("animation-name","none");
      expect(await ring.evaluate(element=>{const style=getComputedStyle(element);return style.borderTopColor===style.borderRightColor;})).toBe(true);
      await page.emulateMedia({reducedMotion:"no-preference"});await expect(ring).toHaveCSS("animation-name","bot-working");await expect(ring).toHaveCSS("border-right-color","lab(76.3898 14.5258 98.4589)");
    }
  }
  await page.evaluate(()=>(window as any).botFixture.activity("running",true));await expect(status).toHaveText("需要你答复");await expect(items.getByRole("heading")).toHaveText("需要你答复");
  await expect(page.locator(".bot-activity-mark")).toHaveAttribute("data-state","waiting");await expect(page.locator(".bot-activity-mark svg")).toHaveCount(1);
  await page.getByRole("button",{name:"批准当前原请求",exact:true}).click();expect(await page.evaluate(()=>(window as any).botFixture.state.openedRequests)).toEqual(["approval-original"]);
  for(const theme of ["light","dark"]){await page.evaluate(theme=>(window as any).botFixture.theme(theme),theme);for(const width of [1280,360]){
    await page.setViewportSize({width,height:800});
    const metrics=await page.locator(".bot-profile").evaluate(element=>({overflow:element.scrollWidth-element.clientWidth,avatar:element.querySelector(".bot-avatar")!.getBoundingClientRect().width,mark:element.querySelector(".bot-activity-mark")!.getBoundingClientRect().width}));
    expect(metrics).toEqual({overflow:0,avatar:36,mark:14});await expect(page.locator(".bot-activity-mark")).toHaveCSS("color",theme==="light"?"lab(57.1026 64.2584 89.8886)":"lab(64.272 57.1788 90.3583)");await page.locator(".bot-inspector").screenshot({path:info.outputPath(`activity-${theme}-${width}.png`)});
  }}
  expect(await page.evaluate(()=>(window as any).botFixture.state.hostCalls)).toEqual([]);
});

test("Bot 终端原生待答沿当前会话显示和清除",async({page})=>{
  await page.goto(url+"?surface=home");
  const status=page.getByRole("status",{name:"Bot 当前状态",exact:true});
  await page.evaluate(()=>(window as any).botFixture.activity("running",false,"active",true));
  await expect(status).toHaveText("需要你答复");
  await expect(page.locator(".bot-activity-mark")).toHaveAttribute("data-state","waiting");
  await expect(page.getByRole("button",{name:"批准当前原请求",exact:true})).toHaveCount(0);
  await page.evaluate(()=>(window as any).botFixture.activity("running"));
  await expect(status).toHaveText("处理中");
});

test("停用与归档保留原待答，主页设置往返保持同一Bot及活动",async({page})=>{
  await page.goto(url+"?surface=home");const status=page.getByRole("status",{name:"Bot 当前状态",exact:true}),items=page.getByRole("region",{name:"Bot 当前事项",exact:true});
  await page.evaluate(()=>(window as any).botFixture.activity("running",false,"paused"));await expect(status).toHaveText("已停用");await expect(items.getByRole("heading")).toHaveText("Bot 已停用");await expect(page.locator(".bot-activity-mark")).toHaveCount(0);
  await page.evaluate(()=>(window as any).botFixture.activity("running",true,"archived"));await expect(status).toHaveText("已归档");await expect(items.getByRole("heading")).toHaveText("需要你答复");await expect(page.getByRole("button",{name:"批准当前原请求",exact:true})).toBeEnabled();
  await page.getByRole("button",{name:"Bot 设置",exact:true}).click();await expect(page.locator(".bot-settings-path")).toContainText(/资料助手\s*\/\s*设置/);await expect(page.getByRole("button",{name:"重命名 资料助手",exact:true})).toBeDisabled();
  await page.getByRole("button",{name:"返回 Bot 主页",exact:true}).click();await expect(status).toHaveText("已归档");await expect(page.getByRole("button",{name:"批准当前原请求",exact:true})).toBeVisible();
  expect(await page.evaluate(()=>(window as any).botFixture.state.hostCalls)).toEqual([]);
});

test("工具与技能沿访问内页读取，折叠、路径与浅暗窄窗保持",async({page},info)=>{
  expect(await page.evaluate(()=>(window as any).botFixture.state.resourceCalls)).toEqual([]);
  for(const kind of ["tools","skills"] as const){
    const entry=page.locator(`[data-bot-field="${kind}"]`),title=kind==="tools"?"工具":"技能";
    await entry.click();const catalog=page.getByRole("region",{name:"Bot "+title,exact:true});await expect(catalog).toHaveAttribute("aria-busy","false");await expect(catalog).toContainText("来自此主聊天的 Codex");await expect(page.locator(".bot-settings-screen")).toBeFocused();
    await expect(page.getByRole("navigation",{name:"Bot 设置路径"})).toContainText(new RegExp("资料助手\\s*/\\s*设置\\s*/\\s*"+title));
    if(kind==="tools"){await expect(catalog.getByRole("list",{name:"河图洛书工具"})).toContainText("hetu");await expect(catalog.getByRole("list",{name:"来自 Codex工具"})).toBeHidden();await catalog.locator("summary",{hasText:"来自 Codex"}).click();await expect(catalog).toContainText("需要登录");}
    else{await catalog.locator("summary").click();await expect(catalog.getByRole("list",{name:"技能目录"})).toContainText("hetu-revise");}
    for(const theme of ["light","dark"]){await page.evaluate(theme=>(window as any).botFixture.theme(theme),theme);for(const width of [1280,360,280]){
      await page.setViewportSize({width,height:720});expect(await page.locator("main").evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);
      await expect(page.locator(".bot-settings-path")).toHaveCSS("min-height","44px");await expect(page.locator(".bot-settings-root-crumb").first())[width<300?"toBeHidden":"toBeVisible"]();
      await page.locator(".bot-settings-content").screenshot({path:info.outputPath(`${kind}-${theme}-${width}.png`)});
    }}
    await page.keyboard.press("Escape");await expect(entry).toBeFocused();await expect(entry).toContainText(kind==="tools"?"2":"1");
  }
  expect(await page.evaluate(()=>(window as any).botFixture.state.resourceCalls.map((input:any)=>[input.method,input.bot_id,input.kind]))).toEqual([["resources","first","tools"],["resources","first","skills"]]);
  expect(await page.evaluate(()=>(window as any).botFixture.state.hostCalls)).toEqual([]);
});

test("目录分页固定原会话与修订，失败保留原页并可重新读取",async({page})=>{
  await page.evaluate(()=>(window as any).botFixture.resourceCatalog({total:65,next_offset:64}));await page.locator('[data-bot-field="skills"]').click();
  const catalog=page.getByRole("region",{name:"Bot 技能",exact:true});await expect(catalog).toHaveAttribute("aria-busy","false");await catalog.locator("summary").click();
  await page.evaluate(()=>(window as any).botFixture.resourceError("后续页未完成。"));await catalog.getByRole("button",{name:"读取更多技能",exact:true}).click();await expect(catalog.getByRole("alert")).toContainText("后续页未完成");await expect(catalog.getByRole("listitem")).toHaveCount(1);
  expect(await page.evaluate(()=>(window as any).botFixture.state.resourceCalls[1])).toMatchObject({offset:64,catalog_revision:3,expected_session_id:"original-home",limit:64});
  await page.evaluate(()=>{(window as any).botFixture.resourceError("");(window as any).botFixture.resourceCatalog({skills:[{name:"hetu-outline",path:"/skills/hetu-outline/SKILL.md"}],total:65,next_offset:null});});
  await catalog.getByRole("button",{name:"读取更多技能",exact:true}).click();await expect(catalog.getByRole("listitem")).toHaveCount(2);await expect(catalog.getByRole("button",{name:"读取更多技能",exact:true})).toHaveCount(0);
  await page.evaluate(()=>(window as any).botFixture.resourceCatalog({session_id:"replacement",catalog_revision:4,skills:[],total:0}));await catalog.getByRole("button",{name:"刷新技能目录",exact:true}).click();await expect(catalog).toContainText("没有已加载的技能");
});

test("目录加载中切Bot及配置修订拒绝迟到结果，不阻止新请求",async({page})=>{
  await page.evaluate(()=>(window as any).botFixture.resourceDelay(true));await page.locator('[data-bot-field="tools"]').click();await expect(page.getByRole("region",{name:"Bot 工具",exact:true}).getByRole("status").filter({hasText:"正在读取工具…"})).toHaveText("正在读取工具…");
  await page.evaluate(()=>(window as any).botFixture.switchBot());await page.locator('[data-bot-field="skills"]').click();await expect.poll(()=>page.evaluate(()=>(window as any).botFixture.state.resourceCalls.length)).toBe(2);
  await page.evaluate(()=>(window as any).botFixture.releaseResources());const catalog=page.getByRole("region",{name:"Bot 技能",exact:true});await expect(catalog).toHaveAttribute("aria-busy","false");await expect(catalog).toContainText("1 项技能");await expect(page.getByRole("region",{name:"Bot 工具",exact:true})).toHaveCount(0);
  await page.evaluate(()=>(window as any).botFixture.revision(2));await expect.poll(()=>page.evaluate(()=>(window as any).botFixture.state.resourceCalls.length)).toBe(3);
  await page.evaluate(()=>(window as any).botFixture.releaseResources());await expect(catalog).toHaveAttribute("aria-busy","false");await expect(catalog.getByRole("alert")).toHaveCount(0);
});

test("未建立、断连、不支持与真实空目录分别反馈；失败可原位重读",async({page})=>{
  await page.locator('[data-bot-field="tools"]').click();const catalog=page.getByRole("region",{name:"Bot 工具",exact:true});await expect(catalog).toHaveAttribute("aria-busy","false");
  for(const [status,message] of [["no-chat","还没有主聊天"],["not-connected","连接原主聊天"],["unsupported","尚未提供此目录"],["ready","没有配置工具"]]){
    await page.evaluate(status=>(window as any).botFixture.resourceCatalog({status,tools:[],total:0}),status);await catalog.getByRole("button",{name:"刷新工具目录"}).click();await expect(catalog).toContainText(message);
  }
  await page.evaluate(()=>(window as any).botFixture.resourceError("目录读取失败。"));await catalog.getByRole("button",{name:"刷新工具目录"}).click();await expect(catalog.getByRole("alert")).toContainText("目录读取失败");
  await page.evaluate(()=>(window as any).botFixture.resourceError(""));await catalog.getByRole("button",{name:"重新读取",exact:true}).click();await expect(catalog.getByRole("alert")).toHaveCount(0);
  expect(await page.evaluate(()=>(window as any).botFixture.state.hostCalls)).toEqual([]);
});

test("长目录滚动时路径保持可见，返回恢复根页滚动与原行焦点",async({page})=>{
  await page.setViewportSize({width:360,height:300});
  await page.locator("main").evaluate(element=>{element.style.height="240px";element.style.overflowY="auto";});
  await page.evaluate(()=>(window as any).botFixture.resourceCatalog({skills:Array.from({length:40},(_,index)=>({name:"source-"+index,path:"/skills/"+index,description:"原目录中的技能。"})),total:40}));
  const entry=page.locator('[data-bot-field="skills"]'),scroller=page.locator("main");await entry.scrollIntoViewIfNeeded();const previous=await scroller.evaluate(element=>element.scrollTop);expect(previous).toBeGreaterThan(0);
  await entry.click();const catalog=page.getByRole("region",{name:"Bot 技能",exact:true});await expect(catalog).toHaveAttribute("aria-busy","false");await expect.poll(()=>scroller.evaluate(element=>element.scrollTop)).toBe(0);
  await catalog.locator("summary").click();await catalog.getByRole("listitem").last().scrollIntoViewIfNeeded();await expect(page.getByRole("navigation",{name:"Bot 设置路径"})).toBeInViewport();
  await page.keyboard.press("Escape");await expect(entry).toBeFocused();expect(await scroller.evaluate(element=>element.scrollTop)).toBe(previous);
});
