import {test} from "@playwright/test";
import {expect} from "./fixtures/prompt.ts";
import {openCodexConversation} from "./fixtures/codex-conversation.ts";
import {closeApplication} from "./navigation.ts";
import {writeFile} from "node:fs/promises";

test("终端尺寸迟到拒绝不进入新GUI，当前执行端的尺寸失败仍明确提示",async({},info)=>{
 test.setTimeout(150000);const r=await openCodexConversation(info.outputDir);
 try{
  await r.input.fill("终端往返保留原草稿");await expect(r.page.getByRole("button",{name:"发送",exact:true})).toBeEnabled();
  await r.application.evaluate(({ipcMain})=>{
   const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:agent-session");
   const gate=(globalThis as any).__resizeFeedback={armed:true,held:false,settled:false,mode:"late",method:"terminal_resize",release:undefined,surfaceHold:false,surfaceHeld:false,releaseSurface:undefined};
   handlers.set("desktop:agent-session",async(event:any,method:string,input:any)=>{
    if(method==="surface"&&input.surface==="gui"&&gate.surfaceHold){gate.surfaceHeld=true;await new Promise<void>(resolve=>{gate.releaseSurface=resolve;});gate.surfaceHold=false;}
    if(method!==gate.method||!gate.armed)return original(event,method,input);
    gate.armed=false;gate.held=true;
    try{await new Promise<void>(resolve=>{gate.release=resolve;});if(gate.mode==="current")throw Error("隔离当前终端尺寸更新失败");if(gate.mode==="transition")throw Error("隔离切换期间旧终端已失去输入权");return await original(event,method,input);}
    catch(error){gate.error=(error as Error).message;throw error;}
    finally{gate.settled=true;}
   });
  });
  await r.page.getByRole("button",{name:"切换到终端",exact:true}).click();await expect.poll(async()=>(await r.get()).terminal_connected).toBe(true);
  await expect(r.page.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");
  await r.page.setViewportSize({width:1240,height:850});await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__resizeFeedback.held)).toBe(true);
  await r.application.evaluate(()=>Object.assign((globalThis as any).__resizeFeedback,{surfaceHold:true,surfaceHeld:false,mode:"transition"}));
  await r.page.getByRole("button",{name:"切换到聊天",exact:true}).click();await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__resizeFeedback.surfaceHeld)).toBe(true);
  await expect(r.page.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","false");
  await r.application.evaluate(()=>(globalThis as any).__resizeFeedback.release());await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__resizeFeedback.settled)).toBe(true);
  expect(await r.application.evaluate(()=>(globalThis as any).__resizeFeedback.error)).toBeTruthy();
  await r.page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  await expect(r.page.locator(".notice")).toHaveCount(0);
  await r.application.evaluate(()=>(globalThis as any).__resizeFeedback.releaseSurface());await expect(r.input).toHavePromptText("终端往返保留原草稿");
  await r.application.evaluate(()=>Object.assign((globalThis as any).__resizeFeedback,{armed:true,held:false,settled:false,mode:"current",release:undefined}));
  await r.page.getByRole("button",{name:"切换到终端",exact:true}).click();await expect(r.page.getByRole("button",{name:"切换到聊天",exact:true})).toBeEnabled();
  await expect(r.page.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");await r.page.setViewportSize({width:1180,height:850});
  await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__resizeFeedback.held)).toBe(true);
  await r.application.evaluate(()=>(globalThis as any).__resizeFeedback.release());await expect(r.page.getByText("隔离当前终端尺寸更新失败",{exact:true})).toBeVisible();
  await r.page.getByRole("button",{name:"关闭提示",exact:true}).click();
  await r.application.evaluate(()=>Object.assign((globalThis as any).__resizeFeedback,{armed:true,held:false,settled:false,mode:"late",method:"terminal_input",error:undefined,release:undefined}));
  await r.page.locator(".xterm-helper-textarea").press("a");await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__resizeFeedback.held)).toBe(true);
  await r.page.getByRole("button",{name:"切换到聊天",exact:true}).click();await expect(r.input).toBeVisible();
  await r.application.evaluate(()=>(globalThis as any).__resizeFeedback.release());await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__resizeFeedback.settled)).toBe(true);
  expect(await r.application.evaluate(()=>(globalThis as any).__resizeFeedback.error)).toBeTruthy();
  await r.page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));await expect(r.page.locator(".notice")).toHaveCount(0);await expect(r.input).toHavePromptText("终端往返保留原草稿");
  await writeFile(info.outputPath("result.json"),JSON.stringify({late_resize_rejection_not_shown_on_gui:true,late_input_rejection_not_shown_on_gui:true,current_resize_failure_visible:true,draft_preserved:true,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});
