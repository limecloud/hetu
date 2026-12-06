import {test,expect} from "@playwright/test";
import {build} from "esbuild";
import {createServer,type Server} from "node:http";
import path from "node:path";
import {TerminalScreen} from "../../src/main/agent/terminal-checkpoint.ts";

let server:Server,url:string;
test.beforeAll(async()=>{
  const bundle=await build({stdin:{resolveDir:path.resolve("."),loader:"tsx",contents:`
    import React,{useState} from "react";
    import {createRoot} from "react-dom/client";
    import {CodexTerminal} from "./src/renderer/codex-terminal.tsx";
    const snapshot={session_id:"fixed-terminal",generation:7,state:"ready",surface:"tui",terminal_connected:true,terminal_sequence:0,terminal_replay:"",messages:[],updated_at:""};
    let release,receive;window.resizes=[];window.inputs=[];window.reads=0;
    window.setReplay=(text,sizes)=>{snapshot.terminal_replay=text;snapshot.terminal_replay_sizes=sizes;snapshot.terminal_sequence=1;};
    window.setCheckpoint=(checkpoint,text,end)=>{window.setReplay(text,undefined);snapshot.terminal_checkpoint=checkpoint;snapshot.terminal_output_end=end;};
    window.pushOutput=text=>{snapshot.terminal_replay+=text;snapshot.terminal_sequence++;receive({type:"terminal",session_id:snapshot.session_id,generation:snapshot.generation,sequence:snapshot.terminal_sequence,data:text});};
    window.pollOutput=(text,end)=>{snapshot.terminal_replay=text;snapshot.terminal_output_end=end;snapshot.terminal_sequence+=2;receive({type:"terminal_snapshot",snapshot:{...snapshot}});};
    const transport={read:()=>{window.reads++;return new Promise(resolve=>{release=()=>resolve({...snapshot});});},resize:async value=>window.resizes.push(value),input:async value=>{window.inputs.push(value.data);snapshot.terminal_sequence+=2;snapshot.terminal_replay+=value.data;receive({type:"terminal_snapshot",snapshot:{...snapshot}});},subscribe:listener=>{receive=listener;return()=>{};}};
    function App(){const [blocked,setBlocked]=useState(true);window.setBlocked=setBlocked;window.releaseRead=()=>release();return <CodexTerminal snapshot={snapshot} preferences={{agent_session:{terminal_gpu:"off"}}} readOnly={blocked} transport={transport} notify={message=>{throw Error(message);}}/>;}
    createRoot(document.getElementById("root")).render(<App/>);
  `},bundle:true,write:false,outdir:"fixture",format:"esm",loader:{".woff2":"dataurl",".woff":"dataurl",".ttf":"dataurl",".png":"dataurl",".svg":"dataurl"}});
  server=createServer((request,response)=>{
    const extension=request.url==="/fixture.js"?".js":request.url==="/fixture.css"?".css":undefined;
    response.setHeader("Content-Type",extension===".js"?"text/javascript":extension===".css"?"text/css":"text/html");
    response.end(extension?bundle.outputFiles.find(file=>file.path.endsWith(extension))!.contents:'<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"><style>.codex-terminal{width:900px;height:600px}</style><div id="root"></div><script>window.openedLinks=[];window.hetuDesktop={agentSession:async(method,input)=>{if(method==="open_link")window.openedLinks.push(input.url)},onAgentSession:()=>()=>{}}</script><script type="module" src="/fixture.js"></script>');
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

test("重开按原尺寸恢复满行和滚动区，等待中的输出接在已恢复的光标之后",async({page})=>{
  await page.goto(url);
  const terminal=page.locator(".codex-terminal");
  await expect(terminal).toHaveAttribute("data-terminal-metrics",/.+/);
  await page.evaluate(()=>{
    const host=window as any;
    host.setReplay("HEADER1\r\nHEADER2\r\nHEADER3\x1b[4;8r\x1b[8;1H0123456789",[{offset:0,cols:10,rows:8}]);
    host.releaseRead();
    host.pushOutput("Z");
  });
  const rows=terminal.locator(".xterm-rows > div");
  await expect(rows).toHaveCount(8);
  await expect(rows.nth(0)).toHaveText("HEADER1");
  await expect(rows.nth(2)).toHaveText("HEADER3");
  await expect(rows.nth(6)).toHaveText("0123456789");
  await expect(rows.nth(7)).toHaveText("Z");
  expect(await page.evaluate(()=>(window as any).resizes)).toEqual([]);
  await page.evaluate(()=>(window as any).setBlocked(false));
  await expect(terminal).toHaveAttribute("data-terminal-input-ready","true");
  await expect.poll(()=>page.evaluate(()=>(window as any).resizes.length)).toBe(1);
});

test("Bot 滚动回放窗口保留已显示输出及原 VT 模式",async({page})=>{
  await page.goto(url);
  const terminal=page.locator(".codex-terminal");
  await expect(terminal).toHaveAttribute("data-terminal-metrics",/.+/);
  await page.evaluate(()=>{
    const host=window as any;
    const first="\x1b[?7l在窗口外\r\nB";
    host.pollOutput(first,first.length);
    host.releaseRead();
    host.setBlocked(false);
  });
  await expect(terminal).toHaveAttribute("data-terminal-input-ready","true");
  await page.evaluate(()=>{
    const host=window as any;
    host.pollOutput("BC", "\x1b[?7l在窗口外\r\nBC".length);
  });
  await expect(terminal.locator(".xterm-accessibility-tree")).toContainText("在窗口外");
  await expect(terminal.locator(".xterm-accessibility-tree")).toContainText("BC");
  expect(await page.evaluate(()=>(window as any).reads)).toBe(1);
  await expect(terminal).toHaveAttribute("data-terminal-input-ready","true");
});

test("长输出重开用检查点恢复旧屏、滚动边界和仍在解析的转义序列",async({page})=>{
  const screen=new TerminalScreen();
  const prefix="原屏\x1b[?1049h\x1b[?7l"+"x".repeat(1_010_000)+"\x1b[?7h\x1b[2J\x1b[2;8r\x1b[8;1H0123456789";
  screen.resize(10,8,0);
  screen.write(prefix,prefix.length);
  const tail="Z\x1b[2;";
  screen.write(tail,prefix.length+tail.length);
  const checkpoint=screen.checkpoint(prefix.length-1000,prefix.length+tail.length);
  screen.dispose();
  expect(checkpoint?.offset).toBe(prefix.length);
  await page.goto(url);
  const terminal=page.locator(".codex-terminal");
  await expect(terminal).toHaveAttribute("data-terminal-metrics",/.+/);
  await page.evaluate(({checkpoint,tail,end})=>{
    const host=window as any;
    host.setCheckpoint(checkpoint,tail,end);
    host.releaseRead();
  },{checkpoint,tail,end:prefix.length+tail.length});
  const rows=terminal.locator(".xterm-rows > div");
  await expect(rows.nth(6)).toHaveText("0123456789");
  await expect(rows.nth(7)).toHaveText("Z");
  await page.evaluate(()=>(window as any).pushOutput("3H*"));
  await expect(rows.nth(1)).toContainText("*");
  await page.evaluate(()=>(window as any).pushOutput("\x1b[?1049l正常"));
  await expect(rows.nth(0)).toHaveText("原屏正常");
});

test("截断检查点重开后宽字符按原逻辑行重排", async ({ page }) => {
  const screen = new TerminalScreen();
  screen.resize(10, 8, 0);
  const logicalLine = "123456789汉字报告abcd";
  const prefix = "\x1b[?7l" + "x".repeat(1_010_000) + "\x1b[?7h\x1b[2J\x1b[H"
    + logicalLine + "\r\n硬换行"
    + "\x1b[?1049h\x1b[H" + logicalLine + "\x1b[2;1H\x1b[10X"
    + "\x1b[5;1H\x1b[2mA\x1b[22m\x1b[1mB\x1b[2mC\x1b[22m\x1b[1mD";
  screen.write(prefix, prefix.length);
  const checkpoint = screen.checkpoint(prefix.length, prefix.length);
  screen.dispose();
  expect(checkpoint?.offset).toBe(prefix.length);

  await page.goto(url);
  const terminal = page.locator(".codex-terminal");
  await expect(terminal).toHaveAttribute("data-terminal-metrics", /.+/);
  await page.evaluate(({ checkpoint, end }) => {
    const host = window as any;
    host.setCheckpoint(checkpoint, "", end);
    host.releaseRead();
  }, { checkpoint, end: prefix.length });
  const rows = terminal.locator(".xterm-rows > div");
  await expect(rows).toHaveCount(8);
  await expect(rows.nth(0)).toHaveText("123456789");
  await expect(rows.nth(1)).toHaveText("");
  await expect(rows.nth(2)).toHaveText("cd");
  const styledRow = rows.nth(4);
  const character = (fragment: RegExp) => styledRow.locator("span").filter({ hasText: fragment });
  await expect(character(/^A$/)).toHaveClass(/\bxterm-dim\b/);
  await expect(character(/^B$/)).toHaveClass(/\bxterm-bold\b/);
  await expect(character(/^B$/)).not.toHaveClass(/\bxterm-dim\b/);
  await expect(character(/^C$/)).toHaveClass(/\bxterm-bold\b/);
  await expect(character(/^C$/)).toHaveClass(/\bxterm-dim\b/);
  await page.evaluate(() => (window as any).pushOutput("E"));
  await expect(character(/^DE$/)).toHaveClass(/\bxterm-bold\b/);
  await expect(character(/^DE$/)).not.toHaveClass(/\bxterm-dim\b/);

  await page.evaluate(() => (window as any).pushOutput("\x1b[?1049l!"));
  await expect(rows.nth(1)).toHaveText("汉字报告ab");
  await expect(rows.nth(3)).toHaveText("硬换行!");
  await page.evaluate(() => (window as any).setBlocked(false));
  await expect(terminal).toHaveAttribute("data-terminal-input-ready", "true");
  await expect(rows.nth(0)).toHaveText(logicalLine);
  await expect(rows.nth(1)).toHaveText("硬换行!");
});

test("截断检查点保持行末反色空白，续写进入下一行", async ({ page }) => {
  const screen = new TerminalScreen();
  screen.resize(10, 8, 0);
  const prefix = "\x1b[?7l" + "x".repeat(1_010_000) + "\x1bc"
    + "\x1b[31;44;7m123456789界\x1b[?47h\x1b[1;1H0123456789\x1b[?47l";
  screen.write(prefix, prefix.length);
  const checkpoint = screen.checkpoint(prefix.length, prefix.length);
  screen.dispose();
  expect(checkpoint?.offset).toBe(prefix.length);

  await page.goto(url);
  const terminal = page.locator(".codex-terminal");
  await expect(terminal).toHaveAttribute("data-terminal-metrics", /.+/);
  await page.evaluate(({ checkpoint, end }) => {
    const host = window as any;
    host.setCheckpoint(checkpoint, "", end);
    host.releaseRead();
  }, { checkpoint, end: prefix.length });
  const rows = terminal.locator(".xterm-rows > div");
  const edge = rows.first().locator("span").last();
  await expect(rows.first()).toHaveText("123456789");
  await expect(rows.nth(1)).toHaveText("界");
  await expect(edge).toHaveClass(/\bxterm-bg-1\b/);
  await page.evaluate(() => (window as any).pushOutput("Q"));
  await expect(rows.nth(1)).toHaveText("Q");
  await expect(edge).toHaveClass(/\bxterm-bg-1\b/);
});

test("截断检查点恢复动态颜色和可点击的 OSC 8 链接", async ({ page }) => {
  const screen = new TerminalScreen();
  screen.resize(24, 8, 0);
  const prefix = "\x1b]4;9;#ff6020\x07\x1b[?7l" + "x".repeat(1_010_000)
    + "\x1b[?7h\x1b[2J\x1b[H\x1b[91m\x1b]8;;https://example.com/fixed\x07LINK";
  screen.write(prefix, prefix.length);
  expect(screen.checkpoint(prefix.length, prefix.length)?.offset).toBe(prefix.length);
  const tail = "\x1b]4;9;?\x07\x1b]7501;?\x1b\\\x1b[2";
  const outputEnd = prefix.length + tail.length;
  screen.write(tail, outputEnd);
  const checkpoint = screen.checkpoint(prefix.length, outputEnd);
  screen.dispose();
  expect(checkpoint?.image.links).toBeDefined();
  await page.goto(url);
  const terminal = page.locator(".codex-terminal");
  await expect(terminal).toHaveAttribute("data-terminal-metrics", /.+/);
  await page.evaluate(({ checkpoint, tail, end }) => {
    const host = window as any;
    host.setCheckpoint(checkpoint, tail, end);
    host.setBlocked(false);
    host.releaseRead();
  }, { checkpoint, tail, end: outputEnd });
  await expect(terminal).toHaveAttribute("data-terminal-input-ready", "true");
  const linkText = terminal.locator(".xterm-rows > div span").filter({ hasText: /^LINK$/ });
  await expect(linkText).toHaveCSS("color", "rgb(255, 96, 32)");
  await expect(linkText).toBeVisible();
  let box: Awaited<ReturnType<typeof linkText.boundingBox>> = null;
  // xterm can replace the row spans when the restored grid fits the viewport.
  await expect.poll(async () => {
    box = await linkText.boundingBox();
    return box !== null && box.width > 0 && box.height > 0;
  }).toBe(true);
  const linkBox = box!;
  await page.mouse.move(linkBox.x + linkBox.width / 2, linkBox.y + linkBox.height / 2);
  await expect(terminal.locator(".xterm-screen")).toHaveClass(/xterm-cursor-pointer/);
  await page.mouse.click(linkBox.x + linkBox.width / 2, linkBox.y + linkBox.height / 2);
  await expect.poll(() => page.evaluate(() => (window as any).openedLinks)).toEqual(["https://example.com/fixed"]);
  expect(await page.evaluate(() => (window as any).inputs)).toEqual([]);
  await page.evaluate(() => (window as any).pushOutput("m\x1b]8;;\x07\x1b]104;9\x07"));
  await expect(linkText).not.toHaveCSS("color", "rgb(255, 96, 32)");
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
