import {test,expect as baseExpect,_electron as electron} from "@playwright/test";
import {mkdtemp,mkdir,writeFile,readFile,chmod,rename} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {createRequire} from "node:module";
import {closeApplication} from "./navigation.ts";
import {recordPath} from "../src/main/agent/session-storage.ts";
import {machineBinary} from "./acceptance-paths.ts";

const expect=baseExpect.configure({timeout:30000});

test("旧终端身份核对失败只显示一次恢复状态，迟到快照不重复通知，原线程与双表面草稿保持",async({},info)=>{
  test.setTimeout(180000);test.skip(process.platform==="win32","隔离引擎夹具使用Unix可执行入口。");
  const root=path.resolve(import.meta.dirname,"../../.."),folder=await mkdtemp(path.join(os.tmpdir(),"hetu-connection-feedback-")),profile=path.join(folder,"profile"),binary=path.join(folder,"codex"),stateFile=path.join(folder,"identity.json");
  await mkdir(profile);const identity={account:{account:{type:"chatgpt",email:"feedback@test.invalid",workspaceName:"QA"},userId:"feedback-original",requiresOpenaiAuth:true},configuration:{config:{model_provider:"openai",model_providers:{openai:{base_url:"https://api.openai.com/v1",requires_openai_auth:true,wire_api:"responses"}}}},login_completed:true};
  const setIdentity=async(value:unknown)=>{await writeFile(stateFile+".next",JSON.stringify(value));await rename(stateFile+".next",stateFile);};await setIdentity(identity);
  const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
  await writeFile(binary,"#!/bin/sh\nexec "+[process.execPath,createRequire(import.meta.url).resolve("./fixtures/identity-engine.mjs"),folder].map(quote).join(" ")+" \"$@\"\n");await chmod(binary,0o755);
  const executable=process.env.HETU_PACKAGED_APP,args=executable?[]:[path.join(root,"apps/desktop")];
  const env={...process.env,HETU_DESKTOP_PROFILE:profile,HETU_COLLABORATION_DIR:path.join(folder,"collaboration"),HETU_LOCAL_SETTINGS_DIR:path.join(profile,"LocalSettings"),HETU_PLUGIN_STATE_DIR:profile,HETU_CODEX_BIN:binary,CODEX_HOME:path.join(folder,"codex-home"),HETU_APP_SERVER:machineBinary("hetu-app-server"),HETU_CLI:machineBinary("hetu"),HETU_MCP:machineBinary("hetu-mcp"),HETU_PLUGIN_NODE:process.execPath};delete env.ELECTRON_RUN_AS_NODE;
  const launch=()=>electron.launch({...(executable?{executablePath:executable}:{}),args,env});
  let app=await launch();
  try{
    let page=await app.firstWindow();await expect(page.getByRole("button",{name:"刷新创作库",exact:true})).toBeEnabled();await page.getByRole("button",{name:"AI 工作区",exact:true}).click();
    const creation=page.getByRole("dialog",{name:"创建会话",exact:true});await creation.getByRole("button",{name:/^引擎(?: |$)/}).click();await creation.getByRole("button",{name:"打开聊天",exact:true}).click();
    const get=()=>page.evaluate(()=>window.hetuDesktop.agentSession("get",{scope:"library"}));
    await expect.poll(async()=>(await get()).state).toBe("ready");const original=await get(),guiDraft="保留原GUI草稿与原线程。",tuiDraft="保留原终端草稿。";
    expect(original.client).toBe("codex");expect(original.authentication?.state).toBe("ready");expect(original.thread_id).toBeTruthy();
    const input=page.getByRole("textbox",{name:"发送给 Agent",exact:true});await input.fill(guiDraft);await input.blur();await expect.poll(async()=>(await get()).gui_draft).toBe(guiDraft);
    await page.evaluate(()=>window.hetuDesktop.agentSession("stop",{scope:"library"}));
    await closeApplication(app,"window");
    // 准备已正常退出的旧TUI记录；不建立执行端、不修改身份绑定或作品。
    const file=recordPath(profile,undefined,original.session_id),record=JSON.parse(await readFile(file,"utf8"));record.surface="tui";record.draft=tuiDraft;record.tui_draft=tuiDraft;await writeFile(file,JSON.stringify(record));
    await setIdentity({...identity,account:{...identity.account,userId:"feedback-different"}});
    app=await launch();page=await app.firstWindow();await page.setViewportSize({width:1440,height:900});await expect(page.getByRole("button",{name:"刷新创作库",exact:true})).toBeEnabled();
    await app.evaluate(({BrowserWindow})=>{const receipt=(globalThis as any).__connectionFeedback={queued:0,delivered:0};for(const window of BrowserWindow.getAllWindows()){const send=window.webContents.send.bind(window.webContents);window.webContents.send=(channel,...args)=>{if(args.some(value=>value?.type==="snapshot"&&value.snapshot?.state==="failed")){receipt.queued++;setTimeout(()=>{send(channel,...args);receipt.delivered++;},300);}else send(channel,...args);};}});
    await page.getByRole("button",{name:"AI 工作区",exact:true}).click();await expect.poll(async()=>(await get()).authentication?.state).toBe("changed");
    const waitForReceipts=()=>expect.poll(()=>app.evaluate(()=>{const receipt=(globalThis as any).__connectionFeedback;return receipt.queued>0&&receipt.delivered===receipt.queued;})).toBe(true);
    await waitForReceipts();
    const failure=await get(),message=failure.error!;expect(message).toContain("登录身份或工作区");
    await expect(page.getByRole("heading",{name:"身份核对未通过",exact:true})).toBeVisible();await expect(page.getByText(message,{exact:true})).toHaveCount(1);await expect(page.locator(".notice")).toHaveCount(0);
    await expect(page.getByRole("button",{name:"重新连接",exact:true})).toHaveCount(1);await expect(page.getByRole("button",{name:"开始新会话",exact:true})).toBeVisible();await expect(page.getByRole("button",{name:"检查 AI 设置",exact:true})).toBeVisible();
    await expect(page.locator(".codex-terminal-shell")).not.toBeVisible();expect(failure.session_id).toBe(original.session_id);expect(failure.thread_id).toBe(original.thread_id);expect(failure.gui_draft).toBe(guiDraft);expect(failure.tui_draft).toBe(tuiDraft);
    await page.screenshot({path:info.outputPath("identity-mismatch-light.png"),scale:"css"});
    await page.evaluate(async()=>{const state=await window.hetuDesktop.settings("preferences");await window.hetuDesktop.settings("update",{expected_revision:state.revision,patch:{appearance:"dark"}});});await page.setViewportSize({width:520,height:900});
    await expect(page.getByRole("heading",{name:"身份核对未通过",exact:true})).toBeVisible();expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1)).toBe(false);await page.screenshot({path:info.outputPath("identity-mismatch-dark-520.png"),scale:"css"});
    const delivered=await app.evaluate(()=>(globalThis as any).__connectionFeedback.delivered);
    await page.getByRole("button",{name:"重新连接",exact:true}).click();await expect.poll(()=>app.evaluate(()=>(globalThis as any).__connectionFeedback.delivered)).toBeGreaterThan(delivered);await waitForReceipts();await expect(page.getByText(message,{exact:true})).toHaveCount(1);await expect(page.locator(".notice")).toHaveCount(0);
    const wire=(await readFile(path.join(folder,"protocol.jsonl"),"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));expect(wire.filter(row=>row.method==="turn/start")).toEqual([]);expect(wire.filter(row=>row.method==="thread/start")).toHaveLength(1);
    await writeFile(info.outputPath("result.json"),JSON.stringify({packaged:!!executable,protocol_fixture:true,model_requests:0,late_snapshot_delay_ms:300,error_display_count:1,no_duplicate_toast:true,original_thread_preserved:true,gui_draft_preserved:true,tui_draft_preserved:true,identity_guard_preserved:true,empty_terminal_hidden:true},null,2)+"\n");
  }finally{await closeApplication(app,"window");}
});
