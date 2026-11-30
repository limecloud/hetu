import {test} from "node:test";
import assert from "node:assert/strict";
import {ComputerSettings} from "../src/main/computer-settings.ts";
import contract from "../../../contracts/computer-helper.json" with {type:"json"};

test("电脑权限重置核对确切身份和真实确认，其他应用与迟到身份不能进入系统操作",async()=>{
  const reset:string[]=[],owner=contract.macos.development_bundle_id;
  let identity=owner,approved=false,changeOnConfirm=false;
  const settings=new ComputerSettings({platform:"darwin",helper:async()=>"/isolated/computer-helper",read:async method=>method==="capabilities"?{available:true,platform:"macos"}:{accessibility:true,screen_capture:true,permission_owner:identity},open:async()=>{},confirm:async()=>{if(changeOnConfirm)identity="another.application";return approved;},reset:async(service,id)=>{reset.push(service+":"+id);}});
  assert.equal((await settings.status()).reset_supported,true);
  assert.deepEqual(await settings.request({method:"reset_permissions"}),{cancelled:true});
  assert.deepEqual(reset,[]);
  approved=true;changeOnConfirm=true;
  await assert.rejects(()=>settings.request({method:"reset_permissions"}),/身份在确认期间发生变化/);
  assert.deepEqual(reset,[]);
  assert.equal((await settings.status()).reset_supported,false);
  await assert.rejects(()=>settings.request({method:"reset_permissions"}),/未重置系统权限/);
  identity=owner;changeOnConfirm=false;
  assert.equal((await settings.request({method:"reset_permissions"})).reset,true);
  assert.deepEqual(reset,["Accessibility:"+owner,"ScreenCapture:"+owner]);
  await assert.rejects(()=>settings.request({method:"reset_permissions",owner:"another.application"}),/参数无效/);
  assert.equal(reset.length,2);
});

test("权限操作在确认期间阻止并发打开，部分重置失败保留已完成项且不自动重试",async()=>{
  const reset:string[]=[],opened:string[]=[];
  let answer:(value:boolean)=>void=()=>{};
  const confirmed=new Promise<boolean>(resolve=>{answer=resolve;});
  const settings=new ComputerSettings({platform:"darwin",helper:async()=>"/isolated/computer-helper",read:async method=>method==="capabilities"?{available:true,platform:"macos"}:{accessibility:false,screen_capture:false,permission_owner:contract.macos.development_bundle_id},open:async url=>{opened.push(url);},confirm:()=>confirmed,reset:async service=>{reset.push(service);if(service==="ScreenCapture")throw Error("fixture failure");}});
  const pending=settings.request({method:"reset_permissions"});
  await assert.rejects(()=>settings.request({method:"open_permission",permission:"accessibility"}),/原权限操作尚未结束/);
  answer(true);
  await assert.rejects(()=>pending,/已重置无障碍。截图权限未取得重置回执/);
  assert.deepEqual(reset,["Accessibility","ScreenCapture"]);
  assert.deepEqual(opened,[]);
  await assert.rejects(()=>settings.request({method:"open_permission",permission:"unrelated"}),/系统权限页面无效/);
  assert.deepEqual(opened,[]);
});

test("权限打开仅接受明确类型并启动同一适配器，读取不触发设置或授权",async()=>{
  const events:string[]=[];
  const settings=new ComputerSettings({platform:"darwin",helper:async()=>"/isolated/Computer.app/Contents/MacOS/helper",read:async method=>method==="capabilities"?{available:true,platform:"macos"}:{accessibility:false,screen_capture:false,permission_owner:contract.macos.development_bundle_id},open:async url=>{events.push(url);},confirm:async()=>false,setup:async(helper,permission)=>{events.push(helper+":"+permission);}});
  await settings.request({method:"status"});assert.deepEqual(events,[]);
  await assert.rejects(()=>settings.request({method:"open_permission",permission:["accessibility"]}),/系统权限页面无效/);assert.deepEqual(events,[]);
  await settings.request({method:"open_permission",permission:"accessibility"});
  assert.deepEqual(events,["x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility","/isolated/Computer.app/Contents/MacOS/helper:accessibility"]);
});
