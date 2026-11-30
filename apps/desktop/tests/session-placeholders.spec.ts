import {test,expect,_electron as electron} from "@playwright/test";
import {mkdtemp,readFile,readdir,writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {closeApplication} from "./navigation.ts";

test("读取与取消创建不保留空白占位，单次明确新建会话退出重开仍只有原记录",async({},info)=>{
 test.setTimeout(180000);
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-ui-session-placeholder-")),executable=process.env.HETU_PACKAGED_APP;
 const env={...process.env,HETU_DESKTOP_PROFILE:profile,HETU_LOCAL_SETTINGS_DIR:path.join(profile,"settings"),HETU_COLLABORATION_DIR:path.join(profile,"collaboration"),HETU_PLUGIN_STATE_DIR:profile};delete env.ELECTRON_RUN_AS_NODE;
 const launch=()=>electron.launch({...executable?{executablePath:executable,args:[]}:{args:[path.resolve(import.meta.dirname,"..")]},env});
 const application=await launch();let sessionId:string|undefined;
 try{
  const page=await application.firstWindow();await page.setViewportSize({width:1440,height:900});await expect(page.getByRole("button",{name:"刷新创作库",exact:true})).toBeEnabled();await page.getByRole("button",{name:"AI 工作区",exact:true}).click();
  const dialog=page.getByRole("dialog",{name:"创建会话",exact:true});await expect(dialog).toBeVisible();await page.keyboard.press("Escape");await expect(dialog).toHaveCount(0);
  const list=()=>page.evaluate(()=>window.hetuDesktop.agentSession("list",{scope:"library"}));const before=await list();
  await writeFile(info.outputPath("before-explicit-create.json"),JSON.stringify({listed:before.length,expected:0},null,2));expect(before).toHaveLength(0);await expect(page.getByRole("tablist",{name:"会话标签",exact:true}).getByRole("tab")).toHaveCount(0);
  await page.getByRole("button",{name:"新建会话",exact:true}).click();await expect(dialog).toBeVisible();await dialog.getByRole("button",{name:/^引擎(?: |$)/}).click();await dialog.getByRole("tab",{name:"终端",exact:true}).click();await dialog.getByRole("button",{name:"创建",exact:true}).click();await expect(dialog).toHaveCount(0);
  await expect.poll(async()=>(await list()).length).toBe(1);const rows=await list();sessionId=rows[0].session_id;const current=await page.evaluate(()=>window.hetuDesktop.agentSession("get",{scope:"library"}));expect(current.session_id).toBe(sessionId);expect(current.client).toBe("shell");expect(current.terminal_connected).toBe(true);
  await expect(page.getByRole("tablist",{name:"会话标签",exact:true}).getByRole("tab")).toHaveCount(1);await page.screenshot({path:info.outputPath("single-created-session.png")});
 }finally{await closeApplication(application);}
 const records=(await readdir(path.join(profile,"agent-sessions"))).filter(name=>name.endsWith(".json"));expect(records).toEqual([sessionId+".json"]);
 const reopened=await launch();
 try{
  const page=await reopened.firstWindow();await page.setViewportSize({width:1440,height:900});await expect(page.getByRole("button",{name:"刷新创作库",exact:true})).toBeEnabled();await page.getByRole("button",{name:"AI 工作区",exact:true}).click();await expect(page.getByRole("dialog",{name:"创建会话",exact:true})).toHaveCount(0);
  const list=()=>page.evaluate(()=>window.hetuDesktop.agentSession("list",{scope:"library"}));await expect.poll(async()=>(await list()).length).toBe(1);expect((await list())[0].session_id).toBe(sessionId);await expect(page.getByRole("tablist",{name:"会话标签",exact:true}).getByRole("tab")).toHaveCount(1);
  await expect.poll(async()=>{const value=await page.evaluate(()=>window.hetuDesktop.agentSession("get",{scope:"library"}));return value.state==="ready"&&value.terminal_connected;},{timeout:30000}).toBe(true);
  const current=await page.evaluate(()=>window.hetuDesktop.agentSession("get",{scope:"library"}));expect(current.session_id).toBe(sessionId);await page.evaluate(current=>window.hetuDesktop.agentSession("stop",{scope:"library",session_id:current.session_id,generation:current.generation}),current);
  await page.screenshot({path:info.outputPath("single-session-reopened.png")});
 }finally{await closeApplication(reopened);}
 expect((await readdir(path.join(profile,"agent-sessions"))).filter(name=>name.endsWith(".json"))).toEqual(records);
 const record=JSON.parse(await readFile(path.join(profile,"agent-sessions",records[0]),"utf8"));expect(record.session_id).toBe(sessionId);
 await writeFile(info.outputPath("result.json"),JSON.stringify({read_does_not_list_placeholder:true,cancel_creates_no_record:true,single_explicit_creation:true,same_session_after_normal_exit:true,no_placeholder_file:true,real_shell:true,model_turns:0},null,2));
});

test("未创建的占位不允许从菜单或直接请求移除记录",async({},info)=>{
 test.setTimeout(90000);const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-placeholder-menu-")),executable=process.env.HETU_PACKAGED_APP;
 const env={...process.env,HETU_DESKTOP_PROFILE:profile,HETU_LOCAL_SETTINGS_DIR:path.join(profile,"settings"),HETU_COLLABORATION_DIR:path.join(profile,"collaboration"),HETU_PLUGIN_STATE_DIR:profile};delete env.ELECTRON_RUN_AS_NODE;
 const app=await electron.launch({...executable?{executablePath:executable,args:[]}:{args:[path.resolve(import.meta.dirname,"..")]},env});
 try{const page=await app.firstWindow();await expect(page.getByRole("button",{name:"刷新创作库",exact:true})).toBeEnabled();await page.getByRole("button",{name:"AI 工作区",exact:true}).click();await expect(page.getByRole("dialog",{name:"创建会话",exact:true})).toBeVisible();await page.keyboard.press("Escape");
  const current=await page.evaluate(()=>window.hetuDesktop.agentSession("get",{scope:"library"}));expect(current.placeholder).toBe(true);await page.getByRole("button",{name:"会话操作",exact:true}).click();const remove=page.getByRole("menuitem",{name:"移除会话记录",exact:true});
  await writeFile(info.outputPath("placeholder-menu-observed.json"),JSON.stringify({placeholder:current.placeholder,disabled:await remove.isDisabled()},null,2));await page.screenshot({path:info.outputPath("placeholder-menu.png")});await expect(remove).toBeDisabled();await page.keyboard.press("Escape");
  const reply=await page.evaluate(async current=>{try{await window.hetuDesktop.agentSession("remove",{scope:"library",session_id:current.session_id,generation:current.generation});return "unexpectedly-removed";}catch(error){return error.message;}},current);expect(reply).toContain("尚未创建");
  expect(await page.evaluate(()=>window.hetuDesktop.agentSession("list",{scope:"library"}))).toEqual([]);await writeFile(info.outputPath("result.json"),JSON.stringify({placeholder_menu_disabled:true,direct_remove_rejected:true,no_record_created:true,model_turns:0},null,2));
 }finally{await closeApplication(app);}
});
