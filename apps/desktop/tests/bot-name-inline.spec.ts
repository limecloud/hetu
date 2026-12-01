import {test,type Page,type Locator} from "@playwright/test";
import {expect} from "./fixtures/prompt.ts";
import {openCodexConversation} from "./fixtures/codex-conversation.ts";
import {closeApplication,closeExternalWorkspace,openSettings} from "./navigation.ts";
import {writeFile} from "node:fs/promises";

async function closeNameSettings(page:Page){await page.getByRole("button",{name:"关闭设置",exact:true}).click();await expect.poll(()=>page.isClosed(),{timeout:30000}).toBe(true);}

test("Bot名称两处原位编辑、Enter/失焦/Escape和输入法，固定旧聊天并对齐浅暗窄窗",async({},info)=>{
 test.setTimeout(180000);const r=await openCodexConversation(info.outputDir);
 const request=async(input:any)=>{const response=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(response.status).toBe("succeeded");return response.data;};
 let setting:Page|undefined,bot:any;
 try{
  await r.page.setViewportSize({width:1600,height:950});
  bot=await request({method:"create",config:{name:"原位名称助手",purpose:"只核对固定资料，保留原稿。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"inline-bot"});
  const home=(await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"inline-home"})).result;
  await r.page.getByRole("button",{name:"Bots",exact:true}).click();const bots=r.page.getByRole("region",{name:"Bots",exact:true});await bots.getByRole("button",{name:"Bot 设置",exact:true}).click();const side=bots.locator(".bot-settings-content");await expect(side).toBeVisible();
  const before=await request({method:"session_read",session_id:home.session_id,format:"conversation"});
  async function editName(panel:Locator,old:string,value:string,action:"Enter"|"Escape"){
   await panel.getByRole("button",{name:"重命名 "+old,exact:true}).click();const input=panel.getByRole("textbox",{name:"Bot 名称",exact:true});await expect(input).toBeFocused();expect(await input.evaluate(node=>{const input=node as HTMLInputElement;return [input.selectionStart,input.selectionEnd];})).toEqual([0,old.length]);
    await expect(panel.locator('.bot-settings-path [aria-current="page"]')).toHaveText("设置");await input.fill(value);
   await input.press(action);
  }

  await editName(side,"原位名称助手","键盘名称🌿","Enter");await expect(side.getByRole("button",{name:"重命名 键盘名称🌿",exact:true})).toBeFocused();
  const revision=(await request({method:"get",bot_id:bot.bot_ref.bot_id})).bot_ref.revision;
  await editName(side,"键盘名称🌿","取消的新名称","Escape");expect((await request({method:"get",bot_id:bot.bot_ref.bot_id})).bot_ref.revision).toBe(revision);await expect(side.getByRole("button",{name:"重命名 键盘名称🌿",exact:true})).toBeFocused();
  await side.getByRole("button",{name:"重命名 键盘名称🌿",exact:true}).click();const name=side.getByRole("textbox",{name:"Bot 名称",exact:true});await name.fill("拼音组合名称");await name.dispatchEvent("keydown",{key:"Enter",code:"Enter",isComposing:true,keyCode:229});await expect(name).toBeVisible();expect((await request({method:"get",bot_id:bot.bot_ref.bot_id})).bot_ref.revision).toBe(revision);await name.press("Escape");
  await side.getByRole("button",{name:"重命名 键盘名称🌿",exact:true}).click();await name.fill("失焦后的名称");await side.getByRole("button",{name:/^智能体 /}).click();await expect(side.locator(".bot-execution-setting")).toBeVisible();await side.locator(".bot-execution-setting .agent-engine-trigger").click();const picker=r.page.getByRole("dialog",{name:"选择引擎与模型",exact:true});await expect(picker).toBeVisible();await expect(side.locator(".bot-settings-path").getByRole("button",{name:"失焦后的名称",exact:true})).toBeVisible();expect(await picker.evaluate(node=>node.contains(document.activeElement))).toBe(true);await r.page.keyboard.press("Escape");await expect(picker).toHaveCount(0);expect((await request({method:"get",bot_id:bot.bot_ref.bot_id})).bot_ref.revision).toBe(revision+1);await side.getByRole("button",{name:"返回 Bot 设置",exact:true}).click();
  const metrics:any[]=[];
  for(const appearance of ["light","dark"] as const){const state=await r.page.evaluate(()=>window.hetuDesktop.settings("get"));await r.page.evaluate(({revision,appearance})=>window.hetuDesktop.settings("update",{expected_revision:revision,patch:{appearance}}),{revision:state.revision,appearance});for(const width of [1600,480]){
   await r.page.setViewportSize({width,height:850});if(width<1180){const toggle=bots.getByRole("button",{name:"切换 Bot 详情",exact:true});await expect(toggle).toHaveAttribute("aria-pressed","false");await toggle.click();}await expect(side).toBeVisible();const result=await side.evaluate(node=>{const row=node.querySelector(".bot-setting-row")!,avatar=node.querySelector(".bot-avatar")!,name=node.querySelector(".bot-name-button")!;return {overflow:node.scrollWidth-node.clientWidth,row_height:row.getBoundingClientRect().height,row_size:getComputedStyle(row).fontSize,avatar_width:avatar.getBoundingClientRect().width,name_size:getComputedStyle(name).fontSize,separator_left:getComputedStyle(row,"::after").left,width:node.getBoundingClientRect().width,children:[...node.querySelectorAll("*")].map(child=>({tag:child.tagName,class:child.className,width:child.getBoundingClientRect().width,right:child.getBoundingClientRect().right-node.getBoundingClientRect().right,box:getComputedStyle(child).boxSizing})).filter(child=>child.right>1)};});await writeFile(info.outputPath(`metrics-${appearance}-${width}.json`),JSON.stringify(result,null,2));await r.page.screenshot({path:info.outputPath(`side-${appearance}-${width}.png`)});expect(result.overflow).toBeLessThanOrEqual(1);expect(result.row_height).toBe(36);expect(result.row_size).toBe("13px");expect(result.avatar_width).toBe(32);expect(result.name_size).toBe("14px");expect(result.separator_left).toBe("38px");metrics.push({appearance,width,...result});await r.page.screenshot({path:info.outputPath(`side-${appearance}-${width}.png`)});
  }}
  await r.page.setViewportSize({width:1600,height:950});await closeExternalWorkspace(r.page);setting=await openSettings(r.application,r.page);await setting.getByRole("tab",{name:"Bots",exact:true}).click();await setting.locator(".bots-settings-row").filter({hasText:"失焦后的名称"}).click();const global=setting.locator(".bot-settings-content");
  await global.getByRole("button",{name:"重命名 失焦后的名称",exact:true}).click();await global.getByRole("textbox",{name:"Bot 名称",exact:true}).fill("关窗保存名称");await closeNameSettings(setting);setting=undefined;
  const saved=await request({method:"get",bot_id:bot.bot_ref.bot_id});expect(saved.bot.config.name).toBe("关窗保存名称");expect(saved.bot_ref.revision).toBe(revision+2);
  const after=await request({method:"session_read",session_id:home.session_id,format:"conversation"});expect(after.bot_ref).toEqual(before.bot_ref);expect(after.thread_id).toBe(before.thread_id);expect(after.draft).toBe(before.draft);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await writeFile(info.outputPath("result.json"),JSON.stringify({both_surfaces_inline:true,keyboard_blur_escape_ime:true,old_chat_fixed:true,close_saves_name:true,new_model_turns:0,metrics},null,2));
 }catch(error){await writeFile(info.outputPath("failure.json"),JSON.stringify({error:String(error),active:await r.page.evaluate(()=>({tag:document.activeElement?.tagName,class:document.activeElement?.className,label:document.activeElement?.getAttribute("aria-label")}))},null,2));await r.page.screenshot({path:info.outputPath("failure.png")});throw error;}finally{
  if(setting&&!setting.isClosed())await closeNameSettings(setting);if(bot){const catalog=await request({method:"sessions",bot_id:bot.bot_ref.bot_id});for(const row of catalog.sessions){const read=await request({method:"session_read",session_id:row.session_id});await request({method:"session_stop",session_id:row.session_id,generation:read.generation,operation_key:"cleanup-"+row.session_id});}}
  await closeApplication(r.application);
 }
});

test("原位名称CAS失败保留输入、分类和窗口，取消后重新读取真实配置",async({},info)=>{
 test.setTimeout(150000);const r=await openCodexConversation(info.outputDir);let setting:Page|undefined;
 const request=async(input:any)=>{const response=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(response.status).toBe("succeeded");return response.data;};
 try{
  const bot=await request({method:"create",config:{name:"固定原名",purpose:"保留原引用和作者输入。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol"}},operation_key:"conflict-bot"});
  setting=await openSettings(r.application,r.page);await setting.getByRole("tab",{name:"Bots",exact:true}).click();await setting.locator(".bots-settings-row").filter({hasText:"固定原名"}).click();await setting.getByRole("button",{name:"重命名 固定原名",exact:true}).click();const input=setting.getByRole("textbox",{name:"Bot 名称",exact:true});await input.fill("冲突中保留的作者名称");
  const other=await request({method:"update",expected_ref:bot.bot_ref,patch:{name:"另一入口已保存"},operation_key:"external-rename"});
  await input.press("Enter");await expect(input).toHaveAttribute("aria-invalid","true");await expect(input).toHaveValue("冲突中保留的作者名称");await expect(input).toBeFocused();
  await setting.getByRole("tab",{name:"通用",exact:true}).click();await expect(setting.getByRole("tab",{name:"Bots",exact:true})).toHaveAttribute("aria-selected","true");await expect(input).toHaveValue("冲突中保留的作者名称");
  await setting.evaluate(()=>window.dispatchEvent(new Event("hetu:settings-close-request")));await expect(input).toBeVisible();await expect(input).toHaveAttribute("aria-invalid","true");expect(setting.isClosed()).toBe(false);const current=await request({method:"get",bot_id:bot.bot_ref.bot_id});expect(current.bot_ref).toEqual(other.bot_ref);
  await input.press("Escape");await setting.getByRole("button",{name:"重新读取配置",exact:true}).click();await expect(setting.getByRole("button",{name:"重命名 另一入口已保存",exact:true})).toBeVisible();expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await writeFile(info.outputPath("result.json"),JSON.stringify({cas_refusal_preserves_input:true,failed_leave_keeps_category:true,failed_close_keeps_window:true,cancel_then_read_current_config:true,revision_not_repeated:true,new_model_turns:0},null,2));
 }finally{if(setting&&!setting.isClosed()){const input=setting.getByRole("textbox",{name:"Bot 名称",exact:true});if(await input.isVisible())await input.press("Escape");await closeNameSettings(setting);}await closeApplication(r.application);}
});
