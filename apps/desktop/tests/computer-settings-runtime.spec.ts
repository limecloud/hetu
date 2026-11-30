import {test,expect} from "@playwright/test";
import {mkdir,writeFile} from "node:fs/promises";
import {spawn,spawnSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import path from "node:path";
import {launchExecutionWorkspace} from "./fixtures/execution-workspace.ts";
import {machineBinary} from "./acceptance-paths.ts";
import {openSettings,closeSettings,closeApplication} from "./navigation.ts";

const root=path.resolve(import.meta.dirname,"../../..");

for(const imageOnly of [false,true])test(imageOnly?"计算机设置与公开CLI保留截图接管，缺少AX时拒绝元素动作":"计算机设置与公开CLI核对原窗口AX动作、接管与恢复",async({},info)=>{
 test.setTimeout(180000);test.skip(process.platform!=="darwin","本轮原生电脑helper为macOS。");
 const r=await launchExecutionWorkspace({openAIWorkspace:false,evidence:info.outputDir});
 const fixtureBundle=path.join(r.folder,"ComputerFixture.app"),fixtureBin=path.join(fixtureBundle,"Contents/MacOS/ComputerFixture");
 await mkdir(path.dirname(fixtureBin),{recursive:true});
 await writeFile(path.join(fixtureBundle,"Contents/Info.plist"),`<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>run.limeai.hetu.verification.${randomUUID()}</string><key>CFBundleExecutable</key><string>ComputerFixture</string><key>CFBundleName</key><string>ComputerFixture</string><key>CFBundlePackageType</key><string>APPL</string><key>LSUIElement</key><true/></dict></plist>`);
 const compiled=spawnSync("xcrun",["swiftc",path.join(root,"apps/desktop/tests/fixtures/computer-window.swift"),"-o",fixtureBin],{encoding:"utf8"});expect(compiled.status,compiled.stderr).toBe(0);
 const signed=spawnSync("codesign",["--force","--sign","-",fixtureBundle],{encoding:"utf8"});expect(signed.status,signed.stderr).toBe(0);
 const fixture=spawn(fixtureBin,imageOnly?["--screenshot-only"]:[],{stdio:["ignore","pipe","pipe"]});
 const calls:any[]=[];
 const call=(input:any)=>{
  const command=spawnSync(machineBinary("hetu"),["--client","generic","--collaboration-dir",r.collaboration,"call","hetu.computer.request","--input","-"],{input:JSON.stringify(input),encoding:"utf8",timeout:20000,env:{...process.env,HETU_LOCAL_SETTINGS_DIR:path.join(r.profile,"local-settings")}});
  if(command.error)throw command.error;
  const result=JSON.parse(command.stdout);calls.push({input,result});return result;
 };
 const succeeded=(input:any)=>{const value=call(input);expect(value.status,JSON.stringify(value)).toBe("succeeded");return value.data;};
 let settings;
 try{
  await new Promise<void>((resolve,reject)=>{const timer=setTimeout(()=>reject(Error("隔离窗口未就绪")),15000);fixture.stdout!.once("data",()=>{clearTimeout(timer);resolve();});fixture.once("error",reject);});
  expect(await r.page.getByRole("button",{name:"计算机控制",exact:true}).count()).toBe(0);
  settings=await openSettings(r.application,r.page);await settings.getByRole("tab",{name:"计算机控制",exact:true}).click();
  const access=settings.getByRole("region",{name:"计算机控制权限",exact:true});await expect(access).toHaveAttribute("aria-busy","false");
  const status=await settings.evaluate(()=>window.hetuDesktop.settings("computer",{method:"status"}));
  const capabilities=succeeded({method:"capabilities"}),permissions=succeeded({method:"permissions"});expect(capabilities.available).toBe(true);expect(permissions).toEqual(status.permissions);expect(permissions.prompt_requested).toBe(false);
  expect(permissions.session_locked,"真实窗口与AX验收需要唤醒并解锁Mac；锁屏拒绝另行验收。").toBe(false);
  await expect(settings.getByRole("button",{name:"查看应用窗口",exact:true})).toHaveCount(0);await expect(settings.locator("body")).toContainText("河图 Computer Use 技能");
  await expect.poll(()=>succeeded({method:"apps",limit:128}).items.some((row:any)=>row.pid===fixture.pid)).toBe(true);
  const windows=succeeded({method:"windows",app:{pid:fixture.pid},limit:128});const window=windows.items.find((row:any)=>row.title==="HETU-COMPUTER-FIXTURE");expect(window).toBeTruthy();
  const session="computer-"+randomUUID();
  const observe=()=>succeeded({method:"snapshot",session_id:session,app:{pid:fixture.pid},window_id:window.window_id,screenshot:{max_edge:800,ocr:false}});
  let snapshot=observe();expect(snapshot.screenshot.data).toBeTruthy();expect(snapshot.window.window_id).toBe(window.window_id);expect(snapshot.app.pid).toBe(fixture.pid);
  const png=Buffer.from(snapshot.screenshot.data,"base64");expect(png.subarray(0,8).toString("hex")).toBe("89504e470d0a1a0a");await writeFile(info.outputPath("fixed-window.png"),png);
  if(imageOnly){
   expect(snapshot.accessibility_status.state).toBe("unavailable");expect(snapshot.elements).toEqual([]);
   expect(call({method:"act",session_id:session,snapshot_ref:snapshot.snapshot_ref,element_index:0,action:{kind:"set_value",text:"MUST-NOT-BE-WRITTEN"},operation_key:"image-only-reject"}).status).not.toBe("succeeded");
  }else{
   await expect.poll(()=>{snapshot=observe();return snapshot.elements.some((row:any)=>row.identifier==="hetu-fixture-input");},{timeout:10000}).toBe(true);
   const field=snapshot.elements.find((row:any)=>row.identifier==="hetu-fixture-input"),value="SAFE-CLI-AX-VALUE";
   const action={method:"act",session_id:session,snapshot_ref:snapshot.snapshot_ref,element_index:field.index,action:{kind:"set_value",text:value},operation_key:"fixed-ax-value"};
   const delivered=succeeded(action);expect(delivered.state).toBe("succeeded");expect(succeeded({method:"operation",session_id:session,operation_key:action.operation_key})).toEqual(delivered);
   snapshot=observe();expect(snapshot.elements.find((row:any)=>row.identifier==="hetu-fixture-input").value).toBe(value);
  }
  const original=snapshot.snapshot_ref;
  const takeover=succeeded({method:"takeover",session_id:session,snapshot_ref:original,operation_key:"original-takeover"});expect(takeover.state).toBe("succeeded");
  await closeSettings(settings);settings=await openSettings(r.application,r.page);await settings.getByRole("tab",{name:"计算机控制",exact:true}).click();await expect(settings.getByRole("region",{name:"计算机控制权限",exact:true})).toHaveAttribute("aria-busy","false");
  snapshot=observe();expect(snapshot.control).toMatchObject({state:"taken_over",owned:true});
  const field=snapshot.elements.find((row:any)=>row.identifier==="hetu-fixture-input");
  expect(call({method:"act",session_id:session,snapshot_ref:snapshot.snapshot_ref,element_index:field?.index??0,action:{kind:"set_value",text:"FROZEN-MUST-NOT-BE-WRITTEN"},operation_key:"frozen-input"}).status).not.toBe("succeeded");
  const resume=succeeded({method:"resume",session_id:session,snapshot_ref:snapshot.snapshot_ref,operation_key:"original-resume"});expect(resume.state).toBe("succeeded");
  snapshot=observe();expect(snapshot.control.state).toBe("active");expect(snapshot.snapshot_ref).not.toEqual(original);
  await r.page.screenshot({path:info.outputPath("workbench-no-computer-navigation.png")});await settings.screenshot({path:info.outputPath("computer-settings.png")});
  await writeFile(info.outputPath("result.json"),JSON.stringify({packaged:!!process.env.HETU_PACKAGED_APP,settings_only:true,public_cli:true,actual_native_window:true,screenshot:true,ax_action_verified:!imageOnly,image_only_rejects_ax:imageOnly,original_session_takeover_resume:true,model_calls:0},null,2));
 }finally{
  await writeFile(info.outputPath("machine-calls.json"),JSON.stringify(calls,null,2));
  if(settings)await closeSettings(settings).catch(()=>{});fixture.kill("SIGTERM");await closeApplication(r.application);
 }
});
