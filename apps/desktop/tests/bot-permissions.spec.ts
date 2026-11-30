import {test,type Page} from "@playwright/test";
import {expect} from "./fixtures/prompt.ts";
import {openCodexConversation} from "./fixtures/codex-conversation.ts";
import {closeApplication,openSettings} from "./navigation.ts";
import {writeFile} from "node:fs/promises";

test("Bot权限在工作面和全局设置共用原配置，旧聊天保持原生策略",async({},info)=>{
  test.setTimeout(150000);const r=await openCodexConversation(info.outputDir);let settings:Page|undefined,bot:any;
  const request=async(input:any)=>{const response=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(response.status).toBe("succeeded");return response.data;};
  try{
    bot=await request({method:"create",config:{name:"固定权限助手",purpose:"核对原权限和草稿，不发送模型。",permission_mode:"ask",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"permissions-bot"});
    const home=(await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"permissions-home"})).result;
    await request({method:"session_start",session_id:home.session_id,generation:home.generation,operation_key:"permissions-start"});
    const before=await request({method:"session_read",session_id:home.session_id,format:"conversation"});expect(before.permission_mode).toBe("ask");
    await r.page.getByRole("button",{name:"Bots",exact:true}).click();const bots=r.page.getByRole("region",{name:"Bots",exact:true});await bots.getByRole("button",{name:"Bot 设置",exact:true}).click();
    const side=bots.locator(".bot-settings-content"),entry=side.getByRole("button",{name:/^权限 /});await entry.click();const group=side.getByRole("radiogroup",{name:"Bot 权限",exact:true});
    await expect(group.getByRole("radio",{name:/^请求批准/})).toBeFocused();await expect(group.getByRole("radio")).toHaveCount(4);await group.getByRole("radio",{name:/^完全访问/}).click();await expect(group).toHaveAttribute("aria-busy","false");
    await expect.poll(async()=>(await request({method:"get",bot_id:bot.bot_ref.bot_id})).bot.config.permission_mode).toBe("full-access");
    await side.screenshot({path:info.outputPath("sidebar-permissions.png")});await r.page.keyboard.press("Escape");await expect(entry).toBeFocused();
    settings=await openSettings(r.application,r.page);await settings.getByRole("tab",{name:"Bots",exact:true}).click();await settings.locator(".bots-settings-row").filter({hasText:"固定权限助手"}).click();await settings.getByRole("button",{name:/^权限 /}).click();
    const global=settings.getByRole("radiogroup",{name:"Bot 权限",exact:true});await expect(global.getByRole("radio",{name:/^完全访问/})).toHaveAttribute("aria-checked","true");await global.getByRole("radio",{name:/^代我批准/}).click();await expect(global).toHaveAttribute("aria-busy","false");
    const current=await request({method:"get",bot_id:bot.bot_ref.bot_id});expect(current.bot.config.permission_mode).toBe("auto");expect(current.bot_ref.revision).toBe(3);
    await settings.locator(".bot-settings-content").screenshot({path:info.outputPath("global-permissions.png")});await settings.getByRole("button",{name:"关闭设置",exact:true}).click();await expect.poll(()=>settings!.isClosed()).toBe(true);settings=undefined;
    const after=await request({method:"session_read",session_id:home.session_id,format:"conversation"});expect(after.permission_mode).toBe("ask");expect(after.bot_ref).toEqual(before.bot_ref);expect(after.thread_id).toBe(before.thread_id);expect(after.draft).toBe(before.draft);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
    await writeFile(info.outputPath("result.json"),JSON.stringify({two_settings_surfaces:true,original_chat_permissions_retained:true,current_config_revision:3,new_model_turns:0},null,2)+"\n");
  }finally{
    if(settings&&!settings.isClosed()){await settings.keyboard.press("Escape");await settings.getByRole("button",{name:"关闭设置",exact:true}).click();await expect.poll(()=>settings!.isClosed()).toBe(true);}
    if(bot){for(const row of (await request({method:"sessions",bot_id:bot.bot_ref.bot_id})).sessions){const read=await request({method:"session_read",session_id:row.session_id});await request({method:"session_stop",session_id:row.session_id,generation:read.generation,operation_key:"cleanup-"+row.session_id});}}
    await closeApplication(r.application);
  }
});
