import {test,expect} from "@playwright/test";
import {writeFile} from "node:fs/promises";
import {launchExecutionWorkspace} from "./fixtures/execution-workspace.ts";
import {openSettings,closeSettings,closeApplication} from "./navigation.ts";

test("锁屏与已授予权限分别显示，刷新恢复可操作状态且不触发权限变更",async({},info)=>{
 test.setTimeout(90000);const r=await launchExecutionWorkspace({openAIWorkspace:false,evidence:info.outputDir});
 try{
  await r.application.evaluate(({ipcMain})=>{
   const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:settings"),state={locked:true,accessibility:true,changes:[] as string[]};(globalThis as any).__computerSessionState=state;
   handlers.set("desktop:settings",async(event:any,method:string,input:any)=>{
    if(method!=="computer")return original(event,method,input);
    if(input?.method!=="status"){state.changes.push(input?.method);throw Error("隔离验证不允许修改系统权限");}
    return {capabilities:{available:true,platform:"macos"},permissions:{session_locked:state.locked,accessibility:state.accessibility,screen_capture:true,post_event:true,prompt_requested:false},reset_supported:true};
   });
  });
  const page=await openSettings(r.application,r.page);await page.getByRole("tab",{name:"计算机控制",exact:true}).click();
  const group=page.getByRole("region",{name:"计算机控制权限",exact:true});await expect(group).toHaveAttribute("aria-busy","false");
  for(const appearance of ["light","dark"]){
   await page.evaluate(async appearance=>{const current=await window.hetuDesktop.settings("get");await window.hetuDesktop.settings("update",{expected_revision:current.revision,patch:{appearance}});},appearance);
   for(const width of [1440,520]){
    await r.application.evaluate(({BrowserWindow},width)=>BrowserWindow.getAllWindows().find(window=>window.webContents.getURL().endsWith("?view=settings"))!.setContentSize(width,900),width);
    await expect(group).toContainText("解锁 Mac 以继续");await expect(group).toContainText("唤醒并解锁后");await expect(group.locator(".execution-settings-badge")).toHaveText(["已授予","已授予"]);
    await expect(group.getByText("计算机控制已就绪",{exact:true})).toHaveCount(0);await expect(group.getByRole("button",{name:"刷新",exact:true})).toBeEnabled();
    await expect(group.getByRole("button",{name:"打开无障碍设置",exact:true})).toBeDisabled();await expect(group.getByRole("button",{name:"重置访问权限",exact:true})).toBeDisabled();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1)).toBe(false);await page.screenshot({path:info.outputPath(`locked-${appearance}-${width}.png`),scale:"css"});
   }
  }
  await r.application.evaluate(()=>(globalThis as any).__computerSessionState.locked=false);await group.getByRole("button",{name:"刷新",exact:true}).click();
  await expect(group).toContainText("计算机控制已就绪");await expect(group.getByRole("button",{name:"打开无障碍设置",exact:true})).toBeEnabled();await expect(group.getByRole("button",{name:"重置访问权限",exact:true})).toBeEnabled();
  await r.application.evaluate(()=>(globalThis as any).__computerSessionState.accessibility=false);await group.getByRole("button",{name:"刷新",exact:true}).click();await expect(group).toContainText("完成设置以使用本地应用");await expect(group.locator(".execution-settings-badge")).toHaveText(["未启用","已授予"]);
  expect(await r.application.evaluate(()=>(globalThis as any).__computerSessionState.changes)).toEqual([]);
  await closeSettings(page);await writeFile(info.outputPath("result.json"),JSON.stringify({locked_and_permissions_independent:true,refresh_restores_state:true,light_dark_wide_narrow:true,system_permission_changes:0},null,2));
 }finally{await closeApplication(r.application);}
});
