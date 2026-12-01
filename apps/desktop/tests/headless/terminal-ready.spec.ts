import {test,expect} from "@playwright/test";
import {build} from "esbuild";
import {createServer,type Server} from "node:http";
import path from "node:path";

let server:Server,url:string;
test.beforeAll(async()=>{
  const bundle=await build({stdin:{resolveDir:path.resolve("."),loader:"tsx",contents:`
    import React,{useState} from "react";
    import {createRoot} from "react-dom/client";
    import {CodexTerminal} from "./src/renderer/codex-terminal.tsx";
    const snapshot={session_id:"fixed-terminal",generation:7,state:"ready",surface:"tui",terminal_connected:true,terminal_sequence:0,terminal_replay:"",messages:[],updated_at:""};
    let release,receive;window.resizes=[];window.inputs=[];window.reads=0;
    const transport={read:()=>{window.reads++;return new Promise(resolve=>{release=()=>resolve({...snapshot});});},resize:async value=>window.resizes.push(value),input:async value=>{window.inputs.push(value.data);snapshot.terminal_sequence+=2;snapshot.terminal_replay+=value.data;receive({type:"terminal_snapshot",snapshot:{...snapshot}});},subscribe:listener=>{receive=listener;return()=>{};}};
    function App(){const [blocked,setBlocked]=useState(true);window.setBlocked=setBlocked;window.releaseRead=()=>release();return <CodexTerminal snapshot={snapshot} preferences={{agent_session:{terminal_gpu:"off"}}} readOnly={blocked} transport={transport} notify={message=>{throw Error(message);}}/>;}
    createRoot(document.getElementById("root")).render(<App/>);
  `},bundle:true,write:false,outdir:"fixture",format:"esm",loader:{".woff2":"dataurl",".woff":"dataurl",".ttf":"dataurl",".png":"dataurl",".svg":"dataurl"}});
  server=createServer((request,response)=>{
    const extension=request.url==="/fixture.js"?".js":request.url==="/fixture.css"?".css":undefined;
    response.setHeader("Content-Type",extension===".js"?"text/javascript":extension===".css"?"text/css":"text/html");
    response.end(extension?bundle.outputFiles.find(file=>file.path.endsWith(extension))!.contents:'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"><style>.codex-terminal{width:900px;height:600px}</style><div id="root"></div><script>window.hetuDesktop={agentSession:async()=>{},onAgentSession:()=>()=>{}}</script><script type="module" src="/fixture.js"></script>');
  });
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  url="http://127.0.0.1:"+(server.address() as {port:number}).port;
});

test("Bot轮询合并输出期间连续输入完整受理，保持原会话和输入代次",async({page})=>{
  await page.goto(url);
  await expect(page.locator(".codex-terminal")).toHaveAttribute("data-terminal-metrics",/.+/);
  await page.evaluate(()=>{(window as any).setBlocked(false);(window as any).releaseRead();});
  await expect(page.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");
  const input=page.locator(".xterm-helper-textarea");await input.focus();await input.pressSequentially("LEFT-FIXED",{delay:10});
  await expect.poll(()=>page.evaluate(()=>(window as any).inputs.join(""))).toBe("LEFT-FIXED");
  await expect(page.locator(".xterm-accessibility-tree")).toContainText("LEFT-FIXED");
  expect(await page.evaluate(()=>(window as any).reads)).toBe(1);
  await expect(page.locator(".codex-terminal")).toHaveAttribute("data-terminal-generation","7");
  await expect(page.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready","true");
});
test.afterAll(async()=>{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));});

for(const readFirst of [false,true])test(`终端${readFirst?"先回放后解除只读":"先解除只读后回放"}均核对当前尺寸`,async({page})=>{
  const errors:string[]=[];page.on("pageerror",error=>errors.push(error.message));
  await page.goto(url);
  const terminal=page.locator(".codex-terminal");
  await expect(terminal).toHaveAttribute("data-terminal-metrics",/.+/);
  const release=()=>page.evaluate(()=>(window as any).releaseRead());
  const unblock=()=>page.evaluate(()=>(window as any).setBlocked(false));
  const frame=()=>page.evaluate(()=>new Promise<void>(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
  if(readFirst)await release();else await unblock();
  await frame();
  expect(await page.evaluate(()=>(window as any).resizes)).toEqual([]);
  if(readFirst)await unblock();else await release();
  await expect(terminal).toHaveAttribute("data-terminal-input-ready","true");
  await expect.poll(()=>page.evaluate(()=>(window as any).resizes.length)).toBe(1);
  const [size]=await page.evaluate(()=>(window as any).resizes);
  expect(size).toMatchObject({session_id:"fixed-terminal",generation:7});
  expect(size.cols).toBeGreaterThan(0);expect(size.rows).toBeGreaterThan(0);expect(errors).toEqual([]);
});
