import {test,expect} from "@playwright/test";
import {writeFile} from "node:fs/promises";
import {launchExecutionWorkspace} from "./fixtures/execution-workspace.ts";
import {openSettings,closeSettings,closeApplication} from "./navigation.ts";

test("独立设置的快捷键查找、平台按键和浅暗窄窗不创建执行会话",async({},info)=>{
 test.setTimeout(120000);const r=await launchExecutionWorkspace({openAIWorkspace:false,evidence:info.outputDir});
 try{
  const before=await r.page.evaluate(()=>window.hetuDesktop.agentSession("list",{scope:"library"})),settings=await openSettings(r.application,r.page);
  const global=settings.getByRole("combobox",{name:"搜索设置",exact:true});await global.fill("keyboard");await settings.getByRole("option",{name:/查找快捷键/}).click();
  const pane=settings.getByRole("region",{name:"快捷键",exact:true}),search=pane.getByRole("searchbox",{name:"查找快捷键",exact:true});await expect(search).toBeFocused();await search.fill(process.platform==="darwin"?"⌘⇧T":"Ctrl+Shift+T");await expect(pane.locator('.shortcut-settings-row')).toHaveCount(1);await expect(pane.locator('[data-shortcut="tabs.reopen"]')).toBeVisible();
  await search.press("Escape");await expect(search).toHaveValue("");await expect(search).toBeFocused();
  await search.fill(process.platform==="darwin"?"⌃1":"Alt+1");await expect(pane.locator('.shortcut-settings-row')).toHaveCount(1);await expect(pane.locator('[data-shortcut="tabs.number"]')).toBeVisible();await search.press("Escape");
  const measurements=[];
  for(const appearance of ["light","dark"] as const)for(const width of [1440,900,360]){
   const state=await settings.evaluate(()=>window.hetuDesktop.settings("get"));await settings.evaluate(({revision,appearance})=>window.hetuDesktop.settings("update",{expected_revision:revision,patch:{appearance}}),{revision:state.revision,appearance});await settings.setViewportSize({width,height:850});await expect(pane).toBeVisible();
   const value=await pane.evaluate(node=>({overflow:node.scrollWidth-node.clientWidth,font:getComputedStyle(node.querySelector("kbd")!).fontSize}));expect(value.overflow).toBeLessThanOrEqual(1);expect(value.font).toBe("12px");measurements.push({appearance,width,...value});await settings.screenshot({path:info.outputPath("shortcuts-"+appearance+"-"+width+".png")});
  }
  await closeSettings(settings);expect(await r.page.evaluate(()=>window.hetuDesktop.agentSession("list",{scope:"library"}))).toEqual(before);
  await writeFile(info.outputPath("result.json"),JSON.stringify({passed:true,real_electron:true,no_session_created:true,platform:process.platform,measurements},null,2));
 }finally{await closeApplication(r.application);}
});

test("原生菜单在录制时让出按键，改绑分屏及终端优先沿真实PTY执行",async({},info)=>{
 test.setTimeout(150000);const r=await launchExecutionWorkspace({evidence:info.outputDir});
 try{
  const create=r.page.getByRole("dialog",{name:"创建会话",exact:true});await create.getByRole("button",{name:/^引擎(?: |$)/}).click();await create.getByRole("tab",{name:"终端",exact:true}).click();await create.getByRole("button",{name:"打开终端",exact:true}).click();await expect(create).toHaveCount(0);
  const settings=await openSettings(r.application,r.page);await settings.getByRole("tab",{name:"快捷键",exact:true}).click();const pane=settings.getByRole("region",{name:"快捷键",exact:true}),split=pane.locator('[data-shortcut="panes.right"]');
  const recorder=split.getByRole("button",{name:/^录制 /});await recorder.click();await expect(recorder).toHaveAttribute("aria-pressed","true");
  await settings.keyboard.press(process.platform==="darwin"?"Meta+q":"Alt+F4");await expect(split.getByRole("alert")).toContainText("保留");await expect(pane).toBeVisible();
  await recorder.click();await expect(recorder).toHaveAttribute("aria-pressed","true");await settings.keyboard.press("Control+Alt+F6");await expect(split.getByRole("button",{name:/^恢复默认 /})).toBeEnabled();
  await closeSettings(settings);await expect(r.page.locator(".execution-pane")).toHaveCount(1);await r.page.locator(".xterm-helper-textarea").focus();await r.page.keyboard.press("Control+Alt+F6");await expect(r.page.locator(".execution-pane")).toHaveCount(2);
  const reopened=await openSettings(r.application,r.page);await reopened.getByRole("tab",{name:"快捷键",exact:true}).click();await reopened.getByRole("combobox",{name:"终端内快捷键",exact:true}).selectOption("terminal-first");await expect.poll(async()=>reopened.evaluate(async()=>(await window.hetuDesktop.settings("preferences")).preferences.shortcuts.terminal_policy)).toBe("terminal-first");await closeSettings(reopened);
  await expect(r.page.locator("html")).toHaveAttribute("data-shortcut-policy","terminal-first");const terminal=r.page.locator('.execution-pane[data-active="true"] .xterm-helper-textarea');await terminal.focus();await r.page.keyboard.press("Control+Alt+F6");await expect(r.page.locator(".execution-pane")).toHaveCount(2);await r.page.keyboard.press("Control+u");await r.page.keyboard.type("printf 'NATIVE_SHORTCUT_PTY=%s' original\n");
  await expect.poll(async()=>JSON.stringify(await r.page.evaluate(()=>window.hetuDesktop.agentSession("get",{work_ref:undefined})))).toContain("NATIVE_SHORTCUT_PTY=original");
  await writeFile(info.outputPath("bindings-native.json"),JSON.stringify({passed:true,recording_keeps_native_window:true,rebound_split:true,terminal_first:true},null,2));
 }finally{await closeApplication(r.application);}
});
