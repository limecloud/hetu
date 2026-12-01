import {test,expect} from "@playwright/test";
import {writeFile} from "node:fs/promises";
import {connectSessionWorkspacePage,sessionWorkspaceHost} from "./session-workspace-host.ts";

for(const surface of ["gui","tui"] as const)test(surface+" 打开资料文件保留原聊天与输入，关闭回到原输入位置",async({page},info)=>{
 test.setTimeout(60000);
 const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"普通会话"},false,true),errors:string[]=[];page.on("pageerror",error=>errors.push(error.message));
 const request=async(input:any)=>{const value=await host.botRequest(input);expect(value.status,value.error?.message).toBe("succeeded");return value.data;};
 try{
  const bot=await request({method:"create",config:{name:"资料与聊天 "+surface,purpose:"保留原聊天和作者判断。",execution:{provider_id:"codex",surface,model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"active-home-bot"});
  const created=(await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"active-home-chat"})).result;
  const original=(await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"active-home-start"})).result;
  await request({method:"session_draft",session_id:original.session_id,generation:original.generation,data:"保留原聊天的草稿。",operation_key:"active-home-draft"});
  const read=()=>request({method:"session_read",session_id:original.session_id,format:"conversation"});
  await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();const bots=page.getByRole("region",{name:"Bots",exact:true});await expect(bots.locator(".bot-main")).toHaveAttribute("data-session-id",original.session_id,{timeout:20000});
  await bots.getByRole("button",{name:"Bot 设置",exact:true}).click();await bots.locator('[data-bot-field="soul"]').click();await bots.getByRole("button",{name:"作为文件打开",exact:true}).click();
  await expect(bots.getByRole("tabpanel",{name:"SOUL.md",exact:true})).toBeVisible();const input=bots.locator(".bot-workspace-document:not([hidden]) textarea");await expect(input).toBeFocused();await input.pressSequentially("资料输入只进入这份文稿。");
  const during=await read();expect(during.thread_id).toBe(original.thread_id);expect(during.generation).toBe(original.generation);expect(during.draft).toBe("保留原聊天的草稿。");expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);expect((await host.wire()).filter(row=>row.kind==="native-input").map(row=>row.data).join("")).not.toContain("资料输入只进入");
  await page.keyboard.press("Control+Tab");await expect(bots.getByRole("tab",{name:"SOUL.md",exact:true})).toHaveAttribute("aria-selected","false");await page.keyboard.press("Control+Tab");await expect(input).toBeFocused();
  await bots.getByRole("button",{name:"关闭预览 SOUL.md",exact:true}).click();await expect(bots.getByRole("tab",{name:"SOUL.md",exact:true})).toHaveCount(0);
  const chatInput=bots.locator(surface==="tui"?".xterm-helper-textarea":".agent-prompt-editor");await expect(chatInput).toBeFocused();
  if(surface==="gui")await expect(chatInput).toContainText("保留原聊天的草稿。");else await expect(bots.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");
  const modifier=process.platform==="darwin"?"Meta":"Control";await page.keyboard.press(modifier+"+Shift+t");await expect(input).toBeFocused();await page.keyboard.press(modifier+"+w");await expect(bots.getByRole("tab",{name:"SOUL.md",exact:true})).toHaveCount(0);await expect(chatInput).toBeFocused();
  const after=await read();expect(after.thread_id).toBe(original.thread_id);expect(after.generation).toBe(original.generation);expect((await request({method:"sessions",bot_id:bot.bot_ref.bot_id})).total).toBe(1);
  await writeFile(info.outputPath("result.json"),JSON.stringify({surface,original_thread_retained:true,input_generation_retained:true,draft_retained:true,no_model_turn:true},null,2)+"\n");
 }finally{await writeFile(info.outputPath("fixture.json"),JSON.stringify({folder:host.folder,collaboration:host.collaboration},null,2)+"\n");await writeFile(info.outputPath("calls.json"),JSON.stringify(host.calls,null,2)+"\n");if(info.status!==info.expectedStatus)await page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});await page.close();await host.close();expect(errors).toEqual([]);}
});
