import {test,expect as baseExpect} from "@playwright/test";
import {writeFile} from "node:fs/promises";
import {launchExecutionWorkspace} from "./fixtures/execution-workspace.ts";
import {closeApplication} from "./navigation.ts";
import {machineBinary} from "./acceptance-paths.ts";
import {AppServer} from "../src/main/rpc.ts";
const expect=baseExpect.configure({timeout:30000});

test("快速打开复用当前文稿和资料，键盘、失败、取消迟到读取及浅暗窄窗保持原稿",async({},info)=>{
 test.setTimeout(150000);
 const r=await launchExecutionWorkspace({seedWork:true,openAIWorkspace:false,evidence:info.outputPath("fixture")}),core=await AppServer.open(machineBinary("hetu-app-server"),r.workspace);
 const call=async(action:string,input:Record<string,unknown>)=>{const value=await core.request("workspace/request",{action,contract_revision:"1",input});expect(value.status,JSON.stringify(value)).toBe("succeeded");return value.data as any;};
 try{
  const second=await call("hetu.documents.create",{kind:"novel_chapter",title:"第二章 潮声",source_format:"markdown",content:"潮声的固定原稿。",operation_key:"quick-open-second"});
  const third=await call("hetu.documents.create",{kind:"novel_chapter",title:"第三章 夜航",source_format:"markdown",content:"夜航的固定原稿。",operation_key:"quick-open-third"});
  await call("hetu.resources.create",{work_ref:r.work,title:"港口考据",category:"research",body:"港口潮汐的固定资料。",tags:[],project_id:null,entity_refs:[],source_notes:"隔离验收",operation_key:"quick-open-resource"});
  await r.page.setViewportSize({width:1440,height:960});
  await r.page.getByRole("button",{name:"打开作品 外部执行隔离小说",exact:true}).click();await r.page.getByRole("region",{name:"卷章目录",exact:true}).getByRole("button",{name:"第一章 灯塔",exact:true}).click();
  const firstEditor=r.page.locator('.agent-content-document:visible .cm-content');await expect(firstEditor).toBeVisible();
  const before=await r.page.evaluate(()=>window.hetuDesktop.agentSession("get")),documents=await call("hetu.documents.list",{});
  const palette=r.page.getByRole("dialog",{name:"快速打开",exact:true}),query=palette.getByRole("combobox",{name:"查找文稿和资料",exact:true});
  await firstEditor.focus();await r.page.keyboard.press(process.platform==="darwin"?"Meta+p":"Control+p");
  await expect(query).toBeFocused();await expect(palette.getByRole("option")).toHaveCount(4);
  const geometry=await palette.evaluate(element=>{const box=element.getBoundingClientRect(),input=element.querySelector("input")!;return{width:box.width,top:box.top,radius:getComputedStyle(element).borderRadius,inputHeight:input.getBoundingClientRect().height};});
  expect(geometry).toEqual({width:660,top:192,radius:"10px",inputHeight:36});
  await query.fill("没有的内容");await expect(palette.getByText("没有匹配的内容。",{exact:true})).toBeVisible();
  await query.evaluate(element=>element.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",isComposing:true,bubbles:true,cancelable:true})));await expect(palette).toBeVisible();
  await query.press("Escape");await expect(palette).toHaveCount(0);await expect(firstEditor).toBeFocused();
  await r.application.evaluate(({ipcMain},ids)=>{
    const state=globalThis as any;state.__quickOpenFault={failure:ids.second,delayed:ids.third,failList:false};
    const handlers=(ipcMain as any)._invokeHandlers,read=handlers.get("desktop:read");
    handlers.set("desktop:read",async(event:any,action:string,input:any)=>{
      const fault=state.__quickOpenFault;
      if(action==="hetu.documents.list"&&fault.failList)throw Error("隔离文稿目录故障");
      if(action==="hetu.documents.get"&&input.document_id===fault.failure){fault.failure=undefined;throw Error("隔离文稿读取故障");}
      const result=await read(event,action,input);
      if(action==="hetu.documents.get"&&input.document_id===fault.delayed){fault.delayed=undefined;fault.waiting=true;await new Promise(resolve=>{fault.release=resolve;});}
      return result;
    });
  },{second:second.document.document_id,third:third.document.document_id});
  await r.page.getByRole("button",{name:"快速打开文稿或资料",exact:true}).click();await query.fill("第二 潮声");await expect(palette.getByRole("option")).toHaveCount(1);await query.press("Enter");
  await expect(palette.getByRole("alert")).toContainText("隔离文稿读取故障");await expect(query).toHaveValue("第二 潮声");await expect(firstEditor).toContainText("灯塔亮了");
  await query.press("Enter");await expect(palette).toHaveCount(0);await expect(firstEditor).toContainText("潮声的固定原稿");
  const retained=await firstEditor.elementHandle();
  await r.page.getByRole("button",{name:"快速打开文稿或资料",exact:true}).click();await expect(palette.getByRole("option").first()).toContainText("第二章 潮声");
  await query.fill("第三章");await query.press("Enter");await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__quickOpenFault.waiting)).toBe(true);
  await query.press("Escape");await expect(palette).toHaveCount(0);await r.application.evaluate(()=>(globalThis as any).__quickOpenFault.release());
  await expect(firstEditor).toContainText("潮声的固定原稿");expect(await retained!.evaluate(element=>element.isConnected)).toBe(true);
  for(const appearance of ["light","dark"] as const){
    await r.page.evaluate(async appearance=>{const state=await window.hetuDesktop.settings("preferences");await window.hetuDesktop.settings("update",{expected_revision:state.revision,patch:{appearance}});},appearance);
    await r.page.setViewportSize({width:520,height:720});await r.page.getByRole("button",{name:"快速打开文稿或资料",exact:true}).click();
    await query.fill("考据");await expect(palette.getByRole("option")).toHaveCount(1);await query.press("ArrowDown");await expect(query).toBeFocused();
    expect(await palette.evaluate(element=>{const box=element.getBoundingClientRect();return box.left>=0&&box.right<=innerWidth&&box.bottom<=innerHeight&&element.scrollWidth<=element.clientWidth;})).toBe(true);
    await r.page.screenshot({path:info.outputPath("quick-open-"+appearance+"-520.png")});await query.press("Escape");
  }
  await r.page.setViewportSize({width:1440,height:960});
  await r.application.evaluate(()=>(globalThis as any).__quickOpenFault.failList=true);await r.page.evaluate(()=>window.dispatchEvent(new Event("hetu:work-changed")));
  await r.page.getByRole("button",{name:"快速打开文稿或资料",exact:true}).click();await expect(palette.getByRole("alert")).toContainText("隔离文稿目录故障");await expect(palette.getByRole("option")).toHaveCount(1);
  await r.application.evaluate(()=>(globalThis as any).__quickOpenFault.failList=false);await palette.getByRole("button",{name:"重新读取目录",exact:true}).click();await expect(palette.getByRole("option")).toHaveCount(4);await query.fill("考据");await query.press("Enter");
  await expect(r.page.getByRole("region",{name:"作品内容预览",exact:true})).toContainText("港口潮汐的固定资料。");
  const after=await r.page.evaluate(()=>window.hetuDesktop.agentSession("get"));expect([after.session_id,after.thread_id,after.generation,after.gui_draft,after.tui_draft,after.messages.length]).toEqual([before.session_id,before.thread_id,before.generation,before.gui_draft,before.tui_draft,before.messages.length]);
  expect(await call("hetu.documents.list",{})).toEqual(documents);
  await writeFile(info.outputPath("result.json"),JSON.stringify({geometry,keyboard_and_composition:true,recent_order:true,read_failure_retained_query:true,cancel_ignored_delayed_read:true,partial_directory_error_and_refresh:true,light_dark_narrow:true,no_model_turns:true,original_documents_and_session_retained:true,packaged:!!process.env.HETU_PACKAGED_APP},null,2));
 }finally{await r.application.evaluate(()=>(globalThis as any).__quickOpenFault?.release?.()).catch(()=>{});await writeFile(info.outputPath("final-aria.txt"),await r.page.locator("body").ariaSnapshot().catch(error=>String(error)));await closeApplication(r.application);await core.close();}
});
