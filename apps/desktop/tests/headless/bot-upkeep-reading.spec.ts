import {test,expect} from "@playwright/test";
import {build} from "esbuild";
import {createServer,type Server} from "node:http";
import path from "node:path";

let server:Server,url:string;
test.beforeAll(async()=>{
 const bundle=await build({stdin:{contents:'import React from "react";import {createRoot} from "react-dom/client";import {BotUpkeepSettings} from "../../src/renderer/bot-upkeep-settings.tsx";createRoot(document.getElementById("root")).render(<BotUpkeepSettings botId="original-bot" setting={{enabled:true,every:"night"}} disabled={false} busy={false} onSave={async()=>{}} onReview={()=>{}}/>);',resolveDir:path.resolve("tests/headless"),loader:"tsx"},bundle:true,write:false,outdir:"fixture",format:"esm"});
 server=createServer((request,response)=>{
  const extension=request.url==="/fixture.js"?".js":request.url==="/fixture.css"?".css":undefined;
  response.setHeader("Content-Type",extension===".js"?"application/javascript":extension===".css"?"text/css":"text/html");
  response.end(extension?bundle.outputFiles.find(file=>file.path.endsWith(extension))!.contents:'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"><div id="root"></div><script type="module" src="/fixture.js"></script>');
 });
 await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));url="http://127.0.0.1:"+(server.address() as {port:number}).port;
});
test.afterAll(async()=>{if(server)await new Promise<void>((resolve,reject)=>{server.close(error=>error?reject(error):resolve());server.closeAllConnections();});});

test("慢读取共用原请求，轮询与运行通知不使已完成结果失效",async({page})=>{
 const errors:string[]=[];page.on("pageerror",error=>errors.push(error.message));await page.clock.install();
 await page.addInitScript(()=>{
  const listeners=new Set<(value:any)=>void>();let reads=0,release:((value:any)=>void)|undefined;
  const running={active_run_id:"original-run",run:{phase:"running",changed_documents:null}},succeeded={active_run_id:null,run:{phase:"succeeded",changed_documents:1,result:{history_id:"original-history"}}};
  (window as any).upkeepFixture={reads:()=>reads,notify:()=>{for(const listener of listeners)listener({type:"bots/activity",bot_id:"original-bot",kind:"memory-upkeep"});},complete:()=>release?.(succeeded)};
  window.hetuDesktop={settings:async(method,input)=>{if(method!=="bots"||input.method!=="memory_upkeep_read"||input.bot_id!=="original-bot")throw Error("未预期的运行读取");reads++;if(reads===1)return running;return new Promise(resolve=>{release=resolve;});},onAgentSession:listener=>{listeners.add(listener);return()=>listeners.delete(listener);},onBeforeClose:()=>()=>{}} as typeof window.hetuDesktop;
 });
 await page.goto(url);const pane=page.getByRole("region",{name:"记忆整理",exact:true});await expect(pane).toContainText("正在整理");
 await pane.getByRole("button",{name:"查询原运行",exact:true}).click();await expect.poll(()=>page.evaluate(()=>(window as any).upkeepFixture.reads())).toBe(2);
 await page.clock.runFor(6000);await page.evaluate(()=>{(window as any).upkeepFixture.notify();(window as any).upkeepFixture.notify();});expect(await page.evaluate(()=>(window as any).upkeepFixture.reads())).toBe(2);
 await page.evaluate(()=>(window as any).upkeepFixture.complete());await expect(pane.getByRole("button",{name:"查看变更",exact:true})).toBeVisible();await expect(pane).toContainText("1 份文稿已更新");await expect(pane.getByRole("button",{name:"立即整理",exact:true})).toBeEnabled();
 await page.clock.runFor(6000);expect(await page.evaluate(()=>(window as any).upkeepFixture.reads())).toBe(2);expect(errors).toEqual([]);
});

test("启动与停止回执优先于早先读取，迟到快照不恢复旧运行",async({page})=>{
 await page.clock.install();await page.addInitScript(()=>{
  let reads=0,release:((value:any)=>void)|undefined;
  const idle={active_run_id:null,run:null},running={active_run_id:"original-run",run:{phase:"running",changed_documents:null}},stopped={active_run_id:null,run:{phase:"stopped",changed_documents:null}};
  (window as any).upkeepFixture={reads:()=>reads,release:(value:string)=>release?.(value==="idle"?idle:running)};
  window.hetuDesktop={settings:async(method,input)=>{if(method!=="bots"||input.bot_id!=="original-bot")throw Error("未预期的运行调用");if(input.method==="memory_upkeep_now")return running;if(input.method==="memory_upkeep_stop")return stopped;if(input.method!=="memory_upkeep_read")throw Error("未预期的运行调用");reads++;return new Promise(resolve=>{release=resolve;});},onAgentSession:()=>()=>{},onBeforeClose:()=>()=>{}} as typeof window.hetuDesktop;
 });
 await page.goto(url);const pane=page.getByRole("region",{name:"记忆整理",exact:true});await expect.poll(()=>page.evaluate(()=>(window as any).upkeepFixture.reads())).toBe(1);
 await pane.getByRole("button",{name:"立即整理",exact:true}).click();await expect(pane.getByRole("button",{name:"停止整理",exact:true})).toBeEnabled();
 await page.evaluate(()=>(window as any).upkeepFixture.release("idle"));await expect(pane.getByRole("button",{name:"停止整理",exact:true})).toBeVisible();
 await page.clock.runFor(1500);await expect.poll(()=>page.evaluate(()=>(window as any).upkeepFixture.reads())).toBe(2);
 await pane.getByRole("button",{name:"停止整理",exact:true}).click();await expect(pane).toContainText("已停止");await page.evaluate(()=>(window as any).upkeepFixture.release("running"));await expect(pane.getByRole("button",{name:"停止整理",exact:true})).toHaveCount(0);await expect(pane).toContainText("已停止");
 await page.clock.runFor(6000);expect(await page.evaluate(()=>(window as any).upkeepFixture.reads())).toBe(2);
});
