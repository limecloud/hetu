import test from "node:test";
import assert from "node:assert/strict";
import {constants} from "node:fs";
import fs, {appendFile,copyFile,mkdir,mkdtemp,readFile,readdir,realpath,rename,rm,stat,symlink,writeFile} from "node:fs/promises";
import {fork,spawnSync} from "node:child_process";
import {once} from "node:events";
import {createServer} from "node:http";
import {syncBuiltinESMExports} from "node:module";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath,pathToFileURL} from "node:url";
import os from "node:os";
import path from "node:path";
import {CodexTerminal, spawnWithBundledConpty} from "../src/main/agent/codex-terminal.ts";
import headless from "@xterm/headless";
import {restoreTerminalCheckpoint, type TerminalCheckpointCore, type TerminalColorChange} from "../src/shared/terminal-checkpoint.ts";
import {captureTerminalLinks, type TerminalLinkCore} from "../src/shared/terminal-checkpoint-links.ts";
import {AgentSessions} from "../src/main/agent/session-manager.ts";
import {ProcessSession} from "../src/main/agent/process-session.ts";
import {pidAlive,ptyEndpointPath,readPtyEndpoint} from "../src/main/agent/pty-host-protocol.ts";
import {PtyHostClient} from "../src/main/agent/pty-host-client.ts";
import {recordPath} from "../src/main/agent/session-storage.ts";
import {randomUUID} from "node:crypto";
import {TerminalStatus, parseTerminalCwd, PROGRAM_STATUS_QUERY_REPLY} from "../src/main/agent/terminal-status.ts";
import {prepareShellStartup} from "../src/main/agent/shell-startup.ts";
import {TerminalScreen} from "../src/main/agent/terminal-checkpoint.ts";
import {terminalInputModeReset} from "../src/shared/terminal-replay.ts";
import type {AgentSessionEvent} from "../src/agent-session-contract.ts";
import {ClaudeCrewReceipts,claudeCrewDigest,claudeCrewInput,claudeCrewNotice} from "../src/main/agent/claude-crew-receipts.ts";
import {ClaudeCrewPty} from "../src/main/agent/claude-crew-pty.ts";
import {preparePiTerminal,readPiTerminalContinuation,readPiTerminalReceipt,verifyPiTerminalFile} from "../src/main/agent/pi-terminal-session.ts";
import {GeminiHistorySelections,geminiHistoryProject,geminiPromptDigest} from "../src/main/agent/gemini-acp-turn.ts";
import {readGeminiActiveSession,readGeminiFirstPrompt,readGeminiTerminalResult,watchGeminiHistory} from "../src/main/agent/gemini-terminal-session.ts";
import {readClaudeTerminalJournal} from "../src/main/agent/claude-terminal-attention.ts";
import {assignDesktopRuntime,reclaimDesktopRuntimes} from "../src/main/agent/desktop-runtime-recovery.ts";
import {resolveEngine} from "../src/main/agent/engines.ts";

test("Gemini 停止钩子续跑沿原提示结算，后续相同提问取得新轮次", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-gemini-terminal-test-")));
  const launch = { id: randomUUID(), nonce: randomUUID(), source: "startup" as const };
  const runtime = path.join(cwd, ".gemini"), chats = path.join(runtime, "tmp", "test", "chats");
  const history = path.join(chats, "session-fixture-" + launch.id.slice(0, 8) + ".jsonl");
  await mkdir(chats, {recursive:true});
  await writeFile(path.join(runtime, "projects.json"), JSON.stringify({projects:{[cwd]:"test"}}));
  await writeFile(history, JSON.stringify({sessionId:launch.id,projectHash:geminiPromptDigest(cwd)}) + "\n");
  const worker = fileURLToPath(new URL("../dist/agent-pty-host.cjs", import.meta.url));
  const hook = (hook_event_name: string, fields: Record<string, unknown>) => {
    const result = spawnSync(process.execPath, [worker, "--gemini-session-hook", cwd, JSON.stringify(launch)], {
      input:JSON.stringify({hook_event_name, cwd, session_id:launch.id, ...fields}), encoding:"utf8",
      env:{...process.env, GEMINI_CLI_HOME:cwd, SANDBOX:""},
    });
    assert.equal(result.status, 0, result.stderr);
  };
  const message = (type: string, content: string) =>
    appendFile(history, JSON.stringify({id:randomUUID(),type,content,model:"fixture"}) + "\n");
  const result = () => readGeminiTerminalResult(cwd,launch,launch.id,cwd,Date.now(),0);
  const prompt = "原提问", continuation = "停止钩子要求核对";
  hook("SessionStart", {source:"startup"});
  hook("BeforeAgent", {prompt});
  await message("user",prompt);
  await message("gemini","初次答复");
  hook("AfterAgent", {prompt,stop_hook_active:false});
  const first = await result();
  assert.equal(first?.outcome,"complete");
  hook("BeforeAgent", {prompt:continuation});
  assert.equal(await readGeminiFirstPrompt(cwd,launch),geminiPromptDigest(prompt));
  assert.equal(await result(),undefined);
  await message("user",continuation);
  await message("gemini","最终答复");
  hook("AfterAgent", {prompt:continuation,stop_hook_active:true});
  assert.equal(await result(),undefined);
  hook("AfterAgent", {prompt,stop_hook_active:true});
  assert.equal((await result())?.id,first?.id);
  await message("info","Request cancelled.");
  assert.equal(await result(),undefined);
  hook("BeforeAgent", {prompt});
  await message("user",prompt);
  await message("gemini","新一轮答复");
  hook("AfterAgent", {prompt,stop_hook_active:false});
  const next = await result();
  assert.equal(next?.outcome,"complete");
  assert.notEqual(next?.id,first?.id);
});

test("Gemini 快捷提示词核对完整边框及反显的编辑器光标", () => {
  const prompt = " >   Type your message or @path/to/file";
  const screen = new TerminalScreen(true);
  const frame = (line: string, cursor: number) =>
    "\x1b[H\x1b[2J\x1b]0;◇  Ready (work)\x07\x1b[?25l\x1b[?2004h" +
    "▄".repeat(100) + "\r\n" + line + "\r\n" + "▀".repeat(100) + "\x1b[2;" + cursor + "H";
  try {
    screen.write(frame(prompt,4),100);
    assert.equal(screen.geminiPrompt(),undefined);
    screen.write("\x1b[?1004h" + frame(prompt,4),120);
    assert.equal(screen.geminiPrompt(),"unfocused-empty");
    screen.write("\x1b[?2026h" + frame(prompt,4),140);
    assert.equal(screen.geminiPrompt(),undefined);
    screen.write("\x1b[?2026l",160);
    screen.write(frame(" > \x1b[7m \x1b[27m" + prompt.slice(4),4),200);
    assert.equal(screen.geminiPrompt(),"empty");
    screen.write(frame(" > \x1b[7m \x1b[27m",4),300);
    assert.equal(screen.geminiPrompt(),undefined);
    screen.write(frame(" > 已输入\x1b[7m \x1b[27m",10),400);
    assert.equal(screen.geminiPrompt(),"occupied");
    assert.equal(screen.geminiPrompt("已输入"),"occupied");
    assert.equal(screen.geminiPrompt("已替换"),undefined);
    screen.write(frame(" > 第一行\r\n   第二行\x1b[7m \x1b[27m",10)+"\x1b[3;10H",500);
    assert.equal(screen.geminiPrompt("第一行\n第二行"),"occupied");
    assert.equal(screen.geminiPrompt("第一行\n另一行"),undefined);
    assert.equal(screen.geminiPrompt("第一行第二行"),undefined);
    assert.equal(screen.geminiPrompt("第一行 第二行"),undefined);
    const wide = "文".repeat(47);
    screen.write(frame(` > ${wide}\r\n   续写\x1b[7m \x1b[27m`,8)+"\x1b[3;8H",530);
    assert.equal(screen.geminiPrompt(wide + "续写"),"occupied");
    assert.equal(screen.geminiPrompt(wide + "续读"),undefined);
    const word = "a".repeat(90);
    screen.write(frame(` > ${word}\r\n   next\x1b[7m \x1b[27m`,8)+"\x1b[3;8H",550);
    assert.equal(screen.geminiPrompt(word + " next"),"occupied");
    assert.equal(screen.geminiPrompt(word + "next"),undefined);
    screen.write(frame(" > [Pasted Text: 20 lines]\x1b[7m \x1b[27m",27),600);
    assert.equal(screen.geminiPrompt(),"occupied");
    assert.equal(screen.geminiPrompt("[Pasted Text: 20 lines]"),undefined);
    screen.write(frame(" > \x1b[7m \x1b[27m",4),700);
    assert.equal(screen.geminiPrompt("原稿"),undefined);
  } finally { screen.dispose(); }
});

test("Gemini 只认领当前项目中此次运行追加的原生历史选择", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-gemini-selection-")));
  const runtime = path.join(cwd, ".gemini"), chats = path.join(runtime, "tmp", "test", "chats");
  const launch = { id:randomUUID(), nonce:randomUUID(), source:"startup" as const };
  const selected = randomUUID(), foreign = randomUUID(), later = randomUUID();
  const file = (id: string) => path.join(chats,"session-2026-01-02T03-04-" + id.slice(0,8) + ".jsonl");
  const header = (id: string, project = cwd) => JSON.stringify({sessionId:id,projectHash:geminiPromptDigest(project)}) + "\n";
  const marker = (id: string) => JSON.stringify({$set:{sessionId:id}}) + "\n";
  await mkdir(chats,{recursive:true});
  await writeFile(path.join(runtime,"projects.json"),JSON.stringify({projects:{[cwd]:"test"}}));
  await writeFile(path.join(runtime,".hetu-session-" + launch.nonce + ".json"),JSON.stringify(launch));
  await writeFile(file(selected),header(selected) + marker(selected));
  await writeFile(file(foreign),header(foreign,path.dirname(cwd)));
  const project = geminiHistoryProject(runtime,cwd);
  assert(project);
  const observed = new GeminiHistorySelections(project);
  assert.equal(observed.read(),undefined);
  await appendFile(file(selected),marker(foreign));
  await appendFile(file(foreign),marker(foreign));
  assert.equal(observed.read(),undefined);
  await appendFile(file(selected),marker(selected).slice(0,-1));
  assert.equal(observed.read(),undefined);
  await appendFile(file(selected),"\n");
  assert.equal(observed.read()?.thread,selected);
  assert.equal(observed.read(),undefined);
  const stop = await watchGeminiHistory(cwd,{GEMINI_CLI_HOME:cwd},launch);
  assert.equal(await readGeminiActiveSession(cwd,launch),launch.id);
  try { await appendFile(file(selected),marker(selected)); }
  finally { await stop(); }
  assert.equal(await readGeminiActiveSession(cwd,launch),selected);
  await writeFile(path.join(runtime,".hetu-session-" + launch.nonce + "-active.json"),later);
  assert.equal(await readGeminiActiveSession(cwd,launch),later);
});

test("Gemini 核对原生迁移记录并拒绝未经核验的新历史文件", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-gemini-migration-")));
  const chats = path.join(cwd,"chats");
  await mkdir(chats);
  const hash = geminiPromptDigest(cwd);
  const migrate = async (seed: boolean, sourceHash = hash) => {
    const thread = randomUUID();
    const legacy = path.join(chats,"session-2026-01-02T03-04-" + thread.slice(0,8) + ".json");
    const header = JSON.stringify({sessionId:thread,projectHash:hash});
    const marker = JSON.stringify({$set:{sessionId:thread}});
    if (seed) await writeFile(legacy,JSON.stringify({sessionId:thread,projectHash:sourceHash,messages:[]}));
    return {thread,legacy,file:legacy + "l",header,marker};
  };
  const selected = await migrate(true);
  const foreign = await migrate(true,"foreign");
  const replaced = await migrate(true);
  const invented = await migrate(false);
  const observed = new GeminiHistorySelections({chats,hash});
  assert.equal(observed.read(),undefined);
  for (const candidate of [foreign,replaced,invented]) {
    if (candidate === replaced) await appendFile(candidate.legacy," ");
    await writeFile(candidate.file,candidate.header + "\n" + candidate.marker + "\n");
  }
  assert.equal(observed.read(),undefined);
  await writeFile(selected.file,selected.header + "\n");
  assert.equal(observed.read(),undefined);
  await appendFile(selected.file,selected.marker);
  assert.equal(observed.read(),undefined);
  await appendFile(selected.file,"\n");
  assert.equal(observed.read()?.thread,selected.thread);
  assert.equal(observed.read(),undefined);
});

test("Pi 终端只在最终结算时记录结果，核对原线程和文件归属", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-pi-terminal-test-")));
  const launch = { nonce: randomUUID(), thread: randomUUID() };
  const file = path.join(cwd, "provider-session.jsonl");
  const args = await preparePiTerminal(cwd, cwd, launch);
  assert.deepEqual(args.slice(2), ["--session-dir", path.dirname(args[1]), "--session-id", launch.thread]);
  const extension = (await import(pathToFileURL(args[1]).href)).default;
  const events = new Map<string, (value: Record<string, unknown>, ctx: unknown) => void>();
  extension({on: (name: string, handler: (value: Record<string, unknown>, ctx: unknown) => void) => events.set(name, handler)});
  const ctx = {sessionManager: {getCwd: () => cwd, getSessionId: () => launch.thread, getSessionFile: () => file}};
  const signal = (name: string, value = {}) => events.get(name)?.(value, ctx);
  const receipt = () => readPiTerminalReceipt(cwd, launch);
  signal("session_start", {reason: "startup"});
  signal("agent_start");
  const turn = (await receipt())!.turn;
  signal("ui_prompt_start");
  const request = (await receipt())!.request;
  signal("ui_prompt_start");
  signal("ui_prompt_end");
  assert.deepEqual((await receipt())!.request, request);
  signal("ui_prompt_end");
  assert.equal((await receipt())!.request, undefined);
  signal("agent_before_settle", {outcome: "completed"});
  signal("agent_start");
  assert.equal((await receipt())!.turn, turn);
  assert.deepEqual((await receipt())!.results, []);
  signal("agent_before_settle", {outcome: "error"});
  signal("agent_settled", {aborted: false});
  assert.deepEqual((await receipt())!.results.map(({id, outcome}) => ({id, outcome})), [{id: turn, outcome: "failed"}]);
  signal("agent_start");
  signal("agent_settled", {aborted: true});
  assert.equal((await receipt())!.results.length, 1);
  assert.equal((await receipt())!.turn, undefined);
  await assert.rejects(readPiTerminalReceipt(cwd, {...launch, thread: randomUUID()}), /回执无法核对/);
  const route = {thread: launch.thread, file};
  assert.equal(await verifyPiTerminalFile(cwd, route), false);
  await writeFile(file, JSON.stringify({type: "session", cwd: path.dirname(cwd), id: launch.thread}) + "\n");
  await assert.rejects(verifyPiTerminalFile(cwd, route), /工作目录不一致/);
  await writeFile(file, JSON.stringify({type: "session", cwd, id: launch.thread}) + "\n");
  assert.equal(await verifyPiTerminalFile(cwd, route), true);
});

test("Pi 接续读取固定分支，原生切换通过回执更新当前分支", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-pi-history-")));
  const launch = {nonce:randomUUID(),thread:randomUUID()};
  const args = await preparePiTerminal(cwd,cwd,launch);
  const file = path.join(path.dirname(args[1]),"history.jsonl");
  const question = {id:"12345678",parentId:null,type:"message",message:{role:"user",content:"共同问题"}};
  const first = {id:"12345679",parentId:question.id,type:"message",message:{role:"assistant",content:[{type:"text",text:"原分支回复"}]}};
  const second = {id:"1234567a",parentId:question.id,type:"message",message:{role:"assistant",content:[{type:"text",text:"另一分支回复"}]}};
  const header = {type:"session",cwd,id:launch.thread};
  const save = (...rows: unknown[]) => writeFile(file,[header,...rows].map(row=>JSON.stringify(row)).join("\n")+"\n");
  await save(question,first,second);
  const extension = (await import(pathToFileURL(args[1]).href)).default;
  const handlers = new Map<string,(event: object, context: unknown)=>void>();
  extension({on:(name: string,handler: (event: object,context: unknown)=>void)=>handlers.set(name,handler)});
  let branch = [question,first];
  const context = {sessionManager:{getCwd:()=>cwd,getSessionId:()=>launch.thread,getSessionFile:()=>file,getBranch:()=>branch}};
  handlers.get("session_start")!({reason:"resume"},context);
  const original = (await readPiTerminalReceipt(cwd,launch))!;
  assert.equal(original.dialogueLeaf,first.id);
  assert.deepEqual(await readPiTerminalContinuation(cwd,original.current,original.dialogueLeaf!),
    {complete:true,text:"作者\n共同问题\n\n助手\n原分支回复"});
  branch = [question,second];
  handlers.get("session_tree")!({},context);
  const current = (await readPiTerminalReceipt(cwd,launch))!;
  assert.notEqual(current.branch,original.branch);
  assert.equal(current.current.thread,original.current.thread);
  assert.deepEqual(await readPiTerminalContinuation(cwd,current.current,current.dialogueLeaf!),
    {complete:true,text:"作者\n共同问题\n\n助手\n另一分支回复"});
  await assert.rejects(readPiTerminalContinuation(cwd,{...current.current,thread:randomUUID()},second.id), /工作目录不一致/);
  await save(question,{...second,parentId:second.id});
  await assert.rejects(readPiTerminalContinuation(cwd,current.current,second.id), /分支链无法核对/);
});

test("真实 Pi 终端按原输入顺序添加引用并保留非空草稿", {
  skip: !process.env.HETU_TEST_PI_CLI, timeout: 20_000,
}, async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-pi-quote-")));
  const launch = { nonce: randomUUID(), thread: randomUUID() };
  const args = await preparePiTerminal(cwd, cwd, launch);
  const worker = process.env.HETU_PTY_TEST_WORKER ?? fileURLToPath(new URL("../dist/agent-pty-host.cjs", import.meta.url));
  const client = () => new PtyHostClient({profile:cwd,record:path.join(cwd,"session.json")}, {node:process.execPath,script:worker});
  let terminal = client();
  const screen = new headless.Terminal({cols:80,rows:24,allowProposedApi:true});
  const events = {onData: (chunk: string) => screen.write(chunk), onExit: () => {}, onDisconnect: () => {}};
  screen.onData(input => {if (terminal.connected) void terminal.write(input).catch(() => {});});
  const submitted = path.join(cwd,"submitted");
  const fixture = path.join(cwd,"monitor.mjs");
  await writeFile(fixture, `import {writeFileSync} from "node:fs";
export default pi => {
  pi.on("input", () => {
    writeFileSync(${JSON.stringify(submitted)}, "submitted");
    return {action: "handled"};
  });
  pi.on("session_start", (_, ctx) => ctx.ui.onTerminalInput(data => {
    if (data !== "\\x1b[23~") return;
    void ctx.ui.select("引用测试的原生待答", ["继续"]);
    return {consume: true};
  }));
};`);
  try {
    await terminal.startProcess({...events,piTerminal:launch,binary:process.execPath,cwd,
      args:[process.env.HETU_TEST_PI_CLI!,"--offline","--no-approve","--no-skills","--no-context-files",
        "--agent-dir",path.join(cwd,"agent"),...args,"--extension",fixture],
      env:{PATH:process.env.PATH,LANG:"en_US.UTF-8"}});
    const deadline = Date.now() + 8000;
    while (!(await readPiTerminalReceipt(cwd,launch))?.quoteReady) {
      assert(Date.now() < deadline, "Pi 未报告引用能力");
      await delay(30);
    }
    const pid = terminal.pid;
    await terminal.write("\x1b[23~");
    const prompted = Date.now() + 3500;
    while (!(await readPiTerminalReceipt(cwd,launch))?.request) {
      assert(Date.now() < prompted, "Pi 未报告原生待答");
      await delay(25);
    }
    await assert.rejects(terminal.pastePiQuote(launch.thread,"不能填入原生待答"),{notSent:true});
    await terminal.write("\x1b");
    const dismissed = Date.now() + 3500;
    while ((await readPiTerminalReceipt(cwd,launch))?.request) {
      assert(Date.now() < dismissed, "Pi 待答未取消");
      await delay(25);
    }
    await terminal.write(" ");
    await assert.rejects(terminal.pastePiQuote(launch.thread,"不能覆盖空格"),{notSent:true});
    await terminal.write("\x7f");
    await assert.rejects(terminal.pastePiQuote(randomUUID(),"错线程"),{notSent:true});
    const raced = await Promise.allSettled([terminal.pastePiQuote(launch.thread,"原选区\n第二行"), terminal.pastePiQuote(launch.thread,"重复引用")]);
    assert.equal(raced.filter(result=>result.status==="fulfilled").length,1);
    const rendered = Date.now() + 3500;
    while (!terminal.replay.includes("第二行")) {
      assert(Date.now() < rendered, "原终端没有显示引用草稿");
      await delay(20);
    }
    await terminal.detach();
    terminal = client();
    assert(await terminal.attach(events));
    assert.equal(terminal.pid,pid);
    assert.match(terminal.replay,/第二行/);
    assert.doesNotMatch(terminal.replay,/重复引用/);
    await assert.rejects(terminal.pastePiQuote(launch.thread,"重接后保留已写入的草稿"),{notSent:true});
    assert((await readdir(path.dirname(args[1]))).every(name=>!name.startsWith("quote-")));
    await assert.rejects(readFile(submitted),{code:"ENOENT"});
  } finally {
    await terminal.close();
    screen.dispose();
    await rm(cwd,{recursive:true,force:true});
  }
});

test("真实 Pi 终端只向初始线程提交一次快捷提示词", {
  skip: !process.env.HETU_TEST_PI_CLI, timeout: 25_000,
}, async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-pi-shortcut-")));
  const agent = path.join(cwd, "agent");
  const launch = { nonce: randomUUID(), thread: randomUUID() };
  const args = await preparePiTerminal(cwd, cwd, launch);
  const worker = process.env.HETU_PTY_TEST_WORKER ?? fileURLToPath(new URL("../dist/agent-pty-host.cjs", import.meta.url));
  const connect = () => new PtyHostClient({profile:cwd,record:path.join(cwd,"session.json")}, {node:process.execPath,script:worker});
  const events = {onData: () => {}, onExit: () => {}, onDisconnect: () => {}};
  let terminal = connect();
  const prompt = "固定首稿\n第二行";
  const answer = "本地环回答复";
  const requests: unknown[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    if (!request.url?.endsWith("/chat/completions")) return response.writeHead(404).end();
    const input = JSON.parse(body);
    requests.push(input.messages.at(-1).content);
    response.writeHead(200, {"Content-Type":"text/event-stream"});
    const event = (delta: object, finish_reason: string | null) => ({
      id:"pi-shortcut-fixture",object:"chat.completion.chunk",created:1,model:input.model,
      choices:[{index:0,delta,finish_reason}],
    });
    response.end([event({role:"assistant",content:answer},null),event({},"stop")]
      .map(value => "data: " + JSON.stringify(value) + "\n\n").join("") + "data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert(address && typeof address === "object");
  try {
    await mkdir(agent);
    await writeFile(path.join(agent, "models.json"), JSON.stringify({providers:{fixture:{
      baseUrl:"http://127.0.0.1:" + address.port + "/v1",api:"openai-completions",apiKey:"local-fixture",
      models:[{id:"test",name:"Fixture",reasoning:false,input:["text"],contextWindow:32768,maxTokens:1024,
        cost:{input:0,output:0,cacheRead:0,cacheWrite:0}}],
    }}}));
    await writeFile(path.join(agent, "settings.json"), JSON.stringify({defaultProvider:"fixture",defaultModel:"test"}));
    await terminal.startProcess({...events,binary:process.execPath,cwd,piTerminal:launch,
      args:[process.env.HETU_TEST_PI_CLI!,"--offline","--no-approve","--no-skills","--no-context-files","--agent-dir",agent,...args],
      env:{PATH:process.env.PATH,LANG:"en_US.UTF-8",TERM:"xterm-256color"}});
    const wait = async (condition: () => Promise<unknown>, failure: string) => {
      const deadline = Date.now() + 8000;
      while (!await condition()) {
        assert(Date.now() < deadline, failure);
        await delay(30);
      }
    };
    await wait(() => terminal.terminalShortcutReady(), "Pi 未确认新线程就绪");
    await assert.rejects(terminal.submitPiShortcut(randomUUID(), prompt), {notSent:true});
    const submissions = await Promise.allSettled([
      terminal.submitPiShortcut(launch.thread, prompt),
      terminal.submitPiShortcut(launch.thread, prompt),
    ]);
    assert.equal(submissions.filter(result => result.status === "fulfilled").length, 1);
    await wait(async () => (await readPiTerminalReceipt(cwd, launch))?.results.some(result => result.outcome === "complete"),
      "Pi 未报告原生轮次完成");
    const receipt = (await readPiTerminalReceipt(cwd, launch))!;
    assert.deepEqual(await readPiTerminalContinuation(cwd, receipt.current, receipt.dialogueLeaf!),
      {complete:true,text:"作者\n" + prompt + "\n\n助手\n" + answer});
    const pid = terminal.pid;
    await terminal.detach();
    terminal = connect();
    assert(await terminal.attach(events));
    assert.equal(terminal.pid, pid);
    await assert.rejects(terminal.submitPiShortcut(launch.thread, prompt), {notSent:true});
    assert.deepEqual(requests, [[{type:"text",text:prompt}]]);
  } finally {
    await terminal.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(cwd,{recursive:true,force:true});
  }
});

test("Claude Bot 的运行中终端在原提交前更新技能，重接保持原宿主", {
  skip: !["darwin","linux"].includes(process.platform), timeout: 18000,
}, async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "hetu-claude-pty-skills-"));
  const profile = path.join(folder, "profile"), cwd = path.join(folder, "sandbox");
  const binary = path.join(folder, "claude"), project = path.join(folder, "project");
  const botId = "bot_" + randomUUID(), id = "terminal-" + randomUUID();
  const sources = path.join(folder, "bots/skill-profiles", botId + ".json");
  const skill = path.join(project, ".claude/skills/probe");
  await Promise.all(["bots/profiles","bots/skill-profiles"].map(name=>mkdir(path.join(folder,name),{recursive:true})));
  await mkdir(skill, {recursive:true});
  await writeFile(path.join(skill,"SKILL.md"), "---\nname: probe\ndescription: Test an isolated skill\n---\nProbe.\n");
  await writeFile(path.join(folder,"bots/profiles",botId+".json"), JSON.stringify({
    bot_id:botId,revision:1,status:"active",work_ref:null,config:{execution:{provider_id:"claude-code"}},
  }));
  const link = (revision: number, enabled: boolean) => writeFile(sources, JSON.stringify({
    bot_id:botId,revision,sources:enabled?[{source_id:"project",kind:"project",label:"项目",root:project}]:[],
  }));
  await link(1,false);
  await writeFile(binary, `#!${process.execPath}
const { readdirSync } = require("node:fs");
const args = process.argv.slice(2), mount = args[args.indexOf("--add-dir") + 1];
const { join } = require("node:path");
let input = "";
process.stdout.write("READY " + process.pid + "\\n");
process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
process.stdin.on("data", chunk => {
  input += chunk;
  const end = input.indexOf("\\r");
  if (end < 0) return;
  const names = readdirSync(join(mount, ".claude/skills")).join(",") || "empty";
  process.stdout.write("RECEIVED " + input.slice(0, end) + " " + names + " " + process.pid + "\\n");
  input = input.slice(end + 1);
});
`, {mode:0o700});
  const key = "HETU_CLAUDE_CODE_BIN", previous = process.env[key];
  process.env[key] = binary;
  const worker = process.env.HETU_PTY_TEST_WORKER ?? fileURLToPath(new URL("../dist/agent-pty-host.cjs",import.meta.url));
  const options = {profile,cwd,id,launch:{client:"claude-code",surface:"tui" as const,bot_context:{
    bot_ref:{bot_id:botId,revision:1,sha256:"0".repeat(64)},name:"Bot",purpose:"核对技能刷新",
  }},machineDirectory:folder,machineMcpBinary:"/usr/bin/false",machineNodeBinary:process.execPath,
  machineRelay:"/usr/bin/false",ptyHostScript:worker,emit:()=>{}};
  let session = new ProcessSession(options);
  const identity = {profile,record:recordPath(profile,undefined,id)};
  const waitFor = async (pattern: RegExp) => {
    const deadline = Date.now() + 5000;
    while (!pattern.test(session.snapshot().terminal_replay ?? "")) {
      assert(Date.now() < deadline, "未收到原终端的输入回执");
      await delay(25);
    }
  };
  try {
    const started = await session.start();
    const endpoint = await readPtyEndpoint(identity);
    assert.ok(endpoint?.enginePid);
    const pid = endpoint.enginePid;
    await waitFor(/READY /);
    await link(2,true);
    await Promise.all(["/reload-","skills","\r"].map(data=>session.terminalInput(data,started.generation!)));
    await waitFor(new RegExp("RECEIVED /reload-skills probe "+pid));
    await session.detach();
    session = new ProcessSession(options);
    const reconnected = await session.start();
    assert.equal((await readPtyEndpoint(identity))?.enginePid,pid);
    assert.notEqual(reconnected.generation,started.generation);
    await assert.rejects(async()=>session.terminalInput("stale\r",started.generation!), /旧输入未发送/);
    await session.terminalInput("/reload-skills",reconnected.generation!);
    await writeFile(sources,"{");
    await assert.rejects(async()=>session.terminalInput("\r",reconnected.generation!),
      (error: any)=>error.notSent===true && /技能来源未能刷新/.test(error.message));
    await link(3,false);
    await session.terminalInput("\r",reconnected.generation!);
    await waitFor(new RegExp("RECEIVED /reload-skills empty "+pid));
    assert.equal((session.snapshot().terminal_replay ?? "").match(/RECEIVED /g)?.length,2);
  } finally {
    try { await session.stop(); }
    finally { if (previous===undefined) delete process.env[key]; else process.env[key]=previous; }
  }
});

test("终端解析器区分真实响铃和跨块 OSC 结束符", () => {
  const screen = new TerminalScreen();
  try {
    assert.equal(screen.write("\x1b", 1), false);
    assert.equal(screen.write("]0;title", 9), false);
    assert.equal(screen.write("\x07", 10), false);
    assert.equal(screen.write("\x07\x1b]0;", 15), true);
    assert.equal(screen.write("another title\x07", 29), false);
  } finally { screen.dispose(); }
});

test("OpenCode 完整空输入区可与侧栏和页脚目录同屏", () => {
  const screen = new TerminalScreen();
  const frame = [
    "  ┃                         新会话",
    "  ┃                         历史记录",
    "  ┃                         连接提供方",
    "  ┃  Build · 模型",
    "  ╹" + "▀".repeat(20) + "    侧栏",
    "  ctrl+p commands    /当前目录",
  ].join("\r\n");
  const empty = "\x1b[?1049h\x1b[?2004h" + frame + "\x1b[2;6H";
  try {
    screen.write(empty, empty.length);
    assert.equal(screen.openCodePromptEmpty(), true);
    screen.write("x\x1b[2;6H", empty.length + 7);
    assert.equal(screen.openCodePromptEmpty(), false);
  } finally { screen.dispose(); }
});

test("只从 Gemini 原生标题投影等待和活动，不把就绪或终端正文识别成结束", () => {
  const screen = new TerminalScreen(true), ordinary = new TerminalScreen();
  let end = 0;
  const write = (value: string) => {
    end += value.length;
    assert.equal(screen.write(value, end), false);
    assert.equal(ordinary.write(value, end), false);
    assert.equal(ordinary.geminiActivity, undefined);
  };
  try {
    write("✋  Action Required (正文中的文字)");
    assert.equal(screen.geminiActivity, undefined);
    write("\x1b]0;◇  Ready (work)\x07\x1b]2;✦");
    assert.equal(screen.geminiActivity, "idle");
    write("  Working… (work)\x1b\\");
    assert.equal(screen.geminiActivity, "working");
    const working = screen.geminiActivityId;
    assert.ok(working);
    write("\x1b]2;⏲  Working… (work)\x07");
    assert.equal(screen.geminiActivityId, working);
    write("\x1b]0;✋  Action Required (work)\x07");
    assert.equal(screen.geminiActivity, "permission");
    const first = screen.geminiPermission;
    assert.ok(first);
    assert.equal(screen.geminiActivityId, first.id);
    assert.notEqual(first.id, working);
    write("\x1b]2;✋  Action Required (another display context)\x07");
    assert.deepEqual(screen.geminiPermission, first);
    write("\x1b]777;notify;Gemini CLI session complete;Run finished | Gemini CLI finished responding.\x07");
    assert.equal(screen.geminiActivity, "permission");
    write("\x1b]0;◇  Ready (work)\x07");
    assert.equal(screen.geminiActivity, "idle");
    assert.equal(screen.geminiActivityId, undefined);
    assert.equal(screen.geminiPermission, undefined);
    write("\x1b]0;✋  Action Required (work)\x07");
    assert.notEqual(screen.geminiPermission?.id, first.id);
    write("\x1b]2;Gemini CLI (work)\x07");
    assert.equal(screen.geminiActivity, undefined);
    assert.equal(screen.geminiPermission, undefined);
  } finally {
    screen.dispose();
    ordinary.dispose();
  }
});

test("受管 Shell 的原生响铃携带当前 PTY 代次，重接不重放提醒", {
  skip: process.platform === "win32", timeout: 18000,
}, async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), "hetu-shell-bell-"));
  const worker = process.env.HETU_PTY_TEST_WORKER ?? fileURLToPath(new URL("../dist/agent-pty-host.cjs", import.meta.url));
  const previousShell = process.env.HETU_SHELL_BIN;
  process.env.HETU_SHELL_BIN = "/bin/sh";
  const events: AgentSessionEvent[] = [];
  const sessions = new AgentSessions({ profile, machineNodeBinary: process.execPath, ptyHostScript: worker, emit: event => events.push(event) });
  const bells = () => events.filter(event => event.type === "agent_attention" && event.kind === "bell");
  const wait = async (needle: string) => {
    const deadline = Date.now() + 4000;
    while (!events.some(event => event.type === "terminal" && event.data.includes(needle))) {
      assert(Date.now() < deadline, "原终端输出未到达");
      await delay(20);
    }
  };
  try {
    const terminal = await sessions.create(undefined, "tui", { client: "shell", surface: "tui" });
    const first = await terminal.start();
    assert(terminal instanceof ProcessSession);
    await terminal.terminalInput("printf '\\033]0;Fixture\\007\\n%s%s\\n' OBS ERVED\n", first.generation!);
    await wait("OBSERVED");
    assert.equal(bells().length, 0);
    await terminal.terminalInput("printf '\\007%s%s\\n' FIRST BELL\n", first.generation!);
    await wait("FIRSTBELL");
    assert.equal(bells().length, 1);
    assert.equal(bells()[0].session_id, first.session_id);
    assert.equal(bells()[0].generation, first.generation);
    assert(sessions.matchesNotification(bells()[0]));
    await sessions.detachAll();
    const reopened = await terminal.start();
    assert.equal(bells().length, 1);
    assert(!sessions.matchesNotification(bells()[0]));
    await terminal.terminalInput("printf '\\007%s%s\\n' SECOND BELL\n", reopened.generation!);
    await wait("SECONDBELL");
    assert.equal(bells().length, 2);
    assert.equal(bells()[1].generation, reopened.generation);
  } finally {
    await sessions.stopAll();
    if (previousShell === undefined) delete process.env.HETU_SHELL_BIN;
    else process.env.HETU_SHELL_BIN = previousShell;
  }
});

test("分屏目录校验期间优先读取原 PTY 新报告的目录", {
  skip: process.platform === "win32", timeout: 15000,
}, async () => {
  const profile = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-shell-split-report-")));
  const first = path.join(profile, "第一条");
  const latest = path.join(profile, "最新目录 100%");
  const worker = process.env.HETU_PTY_TEST_WORKER ?? fileURLToPath(new URL("../dist/agent-pty-host.cjs", import.meta.url));
  const previousShell = process.env.HETU_SHELL_BIN;
  const originalRealpath = fs.realpath;
  const firstRead = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const releaseFallback = Promise.withResolvers<void>();
  process.env.HETU_SHELL_BIN = "/bin/sh";
  const terminal = new ProcessSession({
    id: "terminal-" + randomUUID(), launch: { client: "shell", surface: "tui" }, cwd: profile, profile,
    machineNodeBinary: process.execPath, ptyHostScript: worker, emit() {},
  });
  try {
    await mkdir(first);
    await mkdir(latest);
    const { generation } = await terminal.start();
    assert(generation !== undefined);
    async function report(directory: string) {
      const uri = "'" + pathToFileURL(directory).href.replaceAll("'", "'\\''") + "'";
      await terminal.terminalInput("printf '\\033]7;%s\\007' " + uri + "\n", generation!);
      const until = Date.now() + 3000;
      while (terminal.snapshot(false).terminal_observation?.cwd !== directory) {
        assert(Date.now() < until, "原 PTY 未收到目录报告");
        await delay(10);
      }
    }
    await report(first);
    fs.realpath = async (...args: Parameters<typeof originalRealpath>) => {
      if (args[0] === first) {
        firstRead.resolve();
        await releaseFirst.promise;
      } else if (args[0] === profile) {
        await releaseFallback.promise;
      }
      return originalRealpath(...args);
    };
    syncBuiltinESMExports();
    const pending = terminal.shellSplitDirectory(generation);
    await firstRead.promise;
    await report(latest);
    // Keep the superseded filesystem lookup pending until after the split has settled.
    assert.equal(await pending, latest);
  } finally {
    fs.realpath = originalRealpath;
    syncBuiltinESMExports();
    releaseFirst.resolve();
    releaseFallback.resolve();
    if (previousShell === undefined) delete process.env.HETU_SHELL_BIN;
    else process.env.HETU_SHELL_BIN = previousShell;
    await terminal.stop();
    await rm(profile, { recursive: true, force: true });
  }
});

test("Claude 派发区分信任弹窗、任务粘贴确认和运行中的空行", () => {
  const screen = new TerminalScreen();
  const rules = "─".repeat(100);
  function draw(value: string, footer: string) {
    const chunks = "\x1b[?25l\x1b[?2004h\x1b[2J\x1b[23;1H" +
      rules + "\n\r❯ " + value + "\n\r" + rules + "\n\r" + footer +
      "\x1b[24;" + (value.length + 3) + "H";
    screen.write(chunks, chunks.length);
    return screen.claudePrompt();
  }
  try {
    assert.equal(draw("", "? for shortcuts"), "empty");
    assert.equal(draw("", "⏵⏵ auto mode on (shift+tab to cycle) · ← for agents"), "empty");
    assert.equal(draw("", "esc to interrupt"), undefined);
    assert.equal(screen.claudePrompt(true),"running");
    assert.equal(draw("作者原草稿","esc to interrupt"),undefined);
    assert.equal(screen.claudePrompt(true),undefined);
    assert.equal(draw("Yes, I trust this folder", "Enter to confirm · Esc to cancel"), undefined);
    assert.equal(draw("作者原草稿", "? for shortcuts"), undefined);
    assert.equal(draw("[Pasted text #1 +3 lines]", "paste again to expand"), "pasted");
  } finally { screen.dispose(); }
});

test("Claude 引用只粘贴到原 PTY 的完整空输入框，重接后仍核对线程", {
  skip: !["darwin", "linux"].includes(process.platform),
  timeout: 20_000,
}, async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-claude-quote-")));
  const worker = process.env.HETU_PTY_TEST_WORKER ?? fileURLToPath(new URL("../dist/agent-pty-host.cjs", import.meta.url));
  const launch = { nonce: randomUUID(), thread: randomUUID(), source: "startup" } as const;
  const journal = path.join(cwd, ".claude", ".hetu-terminal-" + launch.nonce + ".jsonl");
  const clearThread = randomUUID();
  const signal = (type: string, session: string, source?: string) => JSON.stringify({ type, session, source, at: Date.now() }) + "\n";
  const wire = path.join(cwd, "wire.log");
  const input = String.raw
`
    const {appendFileSync} = require("node:fs");
    const wire = process.argv[1];
    const border = "─".repeat(45);
    const draw = (text, footer, label) => process.stdout.write(
      "\x1b[?25l\x1b[?2004h\x1b[2J\x1b[1;1H" + label + "\x1b[6;1H" +
      border + "\r\n❯ " + text + "\r\n" + border + "\r\n" + footer +
      "\x1b[7;" + (text.length + 3) + "H");
    process.stdin.setRawMode(true);
    process.stdin.setEncoding("utf8");
    let pasteCount = 0;
    let pending = "";
    const inputToken = /^(?:\x1b\[200~[\s\S]*?\x1b\[201~|[tdeb])/;
    process.stdin.on("data", text => {
      appendFileSync(wire, JSON.stringify(text) + "\n");
      pending += text;
      for (let match; (match = inputToken.exec(pending));) {
        const [token] = match;
        pending = pending.slice(token.length);
        if (token === "t") draw("", "? for shortcuts", "READY");
        else if (token === "d") draw("draft", "? for shortcuts", "DRAFT");
        else if (token === "e") draw("", "? for shortcuts", "EMPTY");
        else if (token === "b") draw("", "esc to interrupt", "BUSY");
        else process.stdout.write("PASTE-COUNT-" + (++pasteCount));
      }
    });
    draw("", "Enter to confirm · Esc to cancel", "TRUST");
`;
  const identity = { profile: cwd, record: path.join(cwd, "session.json") };
  const client = () => new PtyHostClient(identity, { node: process.execPath, script: worker });
  let terminal = client();
  const events = { onData: () => {}, onExit: () => {}, onDisconnect: () => {} };
  async function wait(marker: string) {
    const until = Date.now() + 3500;
    while (!terminal.replay.includes(marker)) {
      assert(Date.now() < until, "原终端未显示 " + marker);
      await delay(20);
    }
  }
  const text = "引用\n原输出";
  try {
    await mkdir(path.dirname(journal));
    await writeFile(journal, signal("SessionStart", launch.thread, launch.source));
    await terminal.startProcess({ ...events, binary: process.execPath, args: ["-e", input, "--", wire],
      cwd, env: process.env, claudeTerminal: launch });
    const pid = terminal.pid;
    await wait("TRUST");
    await assert.rejects(terminal.pasteClaudeQuote(launch.thread, text), { notSent: true });
    await terminal.write("t");
    await wait("READY");
    await assert.rejects(terminal.pasteClaudeQuote(launch.thread, "\x1b[201~bad"), { notSent: true });
    const raced = await Promise.allSettled([terminal.pasteClaudeQuote(launch.thread, text), terminal.pasteClaudeQuote(launch.thread, text)]);
    assert.equal(raced.filter(result => result.status === "fulfilled").length, 1,
      raced.map(result => result.status === "rejected" ? String(result.reason) : "written").join(" | "));
    await terminal.write("d");
    await wait("DRAFT");
    await assert.rejects(terminal.pasteClaudeQuote(launch.thread, text), { notSent: true });
    await terminal.write("b");
    await wait("BUSY");
    await assert.rejects(terminal.pasteClaudeQuote(launch.thread, text), { notSent: true });
    await terminal.write("e");
    await wait("EMPTY");
    await appendFile(journal, signal("SessionStart", clearThread, "clear"));
    await terminal.detach();
    terminal = client();
    assert(await terminal.attach(events));
    assert.equal(terminal.pid, pid);
    await assert.rejects(terminal.pasteClaudeQuote(launch.thread, text), { notSent: true });
    await terminal.pasteClaudeQuote(clearThread, text);
    await wait("PASTE-COUNT-2");
    const data = (await readFile(wire, "utf8")).trim().split("\n").map(line => JSON.parse(line)).join("");
    assert.deepEqual(data.split("\x1b[200~" + text + "\x1b[201~"), ["t", "dbe", ""]);
  } finally {
    await terminal.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Claude 派发中断只写一次，过期、切换前台、作者输入和授权等待保持原任务",async()=>{
  for(const mode of ["正常","授权","输入","切换"]){
    const directory=await mkdtemp(path.join(os.tmpdir(),"hetu-crew-interrupt-"));
    const spec={runtime:randomUUID(),dispatch_id:"crew-dispatch-"+"1".repeat(64),input_sha256:claudeCrewDigest("任务")};
    const ledger=new ClaudeCrewReceipts(directory,spec);
    const writes:string[]=[];
    let foreground=true;
    const terminal={sequence:0,connected:true,claudePrompt:()=>writes.length?"pasted":"empty",claudeInterruptReady:()=>true,
      write(data:string){this.sequence++;writes.push(data);}};
    const crew=new ClaudeCrewPty(ledger,{binary:"fixture"} as any,terminal as any,()=>foreground);
    await ledger.record("start");
    assert.equal(await crew.stage("任务",()=>{}),"pasted");
    assert.equal(await crew.submit(()=>{}),"submitted");
    await ledger.record("submit",{prompt_id:"one"});
    const note={interrupt:true,interrupt_turn_id:"one",at:new Date().toISOString()} as const;
    const attempt=(change={})=>crew.interruptForNote(ledger,{...note,...change} as any,async()=>true);
    await attempt({at:new Date(Date.now()-11000).toISOString()});
    await attempt({interrupt_turn_id:"other"});await attempt({interrupt:false});
    assert.equal(await ledger.read("interrupt"),undefined);
    if(mode==="授权")await ledger.observe({session_id:spec.runtime,hook_event_name:"PermissionRequest"});
    if(mode==="输入")crew.inputChanged("a");
    if(mode==="切换")foreground=false;
    await Promise.all([attempt(),attempt()]);await attempt();
    assert.equal(writes.filter(data=>data==="\x1b").length,mode==="正常"?1:0);
  }
});

test("Claude 原生回执绑定固定摘要、会话、提交和结束轮次", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hetu-claude-crew-receipts-"));
  const text = claudeCrewInput("核对\n固定任务");
  const spec = { runtime: randomUUID(), dispatch_id: "crew-dispatch-" + "1".repeat(64), input_sha256: claudeCrewDigest(text) };
  const ledger = new ClaudeCrewReceipts(directory, spec);
  const event = { session_id: spec.runtime, hook_event_name: "UserPromptSubmit", prompt_id: "one" };
  const wrap = `\n\n<pasted_content id="abcd">\n${text}\n</pasted_content id="abcd">\n`;
  await ledger.observe({ ...event, hook_event_name: "SessionStart" });
  await ledger.record("paste");
  await ledger.observe({ ...event, prompt: wrap });
  assert.equal(await ledger.read("submit"), undefined);
  await ledger.record("enter");
  await ledger.observe({ ...event, session_id: randomUUID(), prompt: wrap });
  await ledger.observe({ ...event, prompt: wrap.replace("abcd\">\n", "abce\">\n") });
  await ledger.observe({ ...event, prompt: wrap + "另一条消息" });
  assert.equal(await ledger.read("submit"), undefined);
  await Promise.all([ledger.observe({ ...event, prompt: wrap }), ledger.observe({ ...event, prompt: wrap })]);
  assert.equal((await ledger.read("submit"))?.prompt_id, "one");
  const final = { ...event, hook_event_name: "Stop", last_assistant_message: '{"outcome":"blocked","summary":"缺少修订"}' };
  await ledger.observe({ ...final, prompt_id: "two" });
  assert.equal(await ledger.read("stop"), undefined);
  await ledger.observe(final);
  assert.deepEqual((await ledger.read("stop"))?.report, { item_id: "one", outcome: "blocked", summary: "缺少修订" });

  const next = ledger.attempt("crew-dispatch-" + "2".repeat(64));
  const nextText = claudeCrewInput("继续核对新修订");
  await next.record("paste");
  await ledger.activate({ ...next.spec, input_sha256: claudeCrewDigest(nextText) });
  await next.record("enter");
  await ledger.observe({ ...event, prompt_id: "two", prompt: wrap });
  await ledger.observe(final);
  assert.equal(await next.read("submit"), undefined);
  assert.equal(await next.read("stop"), undefined);
  await ledger.observe({ ...event, prompt_id: "two", prompt: nextText });
  await ledger.observe({ ...final, prompt_id: "two", last_assistant_message: '{"outcome":"succeeded","summary":"新修订已核对"}' });
  assert.equal((await next.read("stop"))?.report?.item_id, "two");
  assert.equal((await ledger.read("stop"))?.report?.item_id, "one");
});

test("Claude 恢复回执只接受当前恢复键及原会话的 resume 钩子", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "hetu-claude-resume-"));
  const spec = { runtime: randomUUID(), dispatch_id: "crew-dispatch-" + "1".repeat(64), input_sha256: claudeCrewDigest("task") };
  const ledger = new ClaudeCrewReceipts(path.join(root, spec.runtime), spec);
  const resume = randomUUID();
  const old = randomUUID();
  await ledger.record("start");
  await ledger.record("end");
  await writeFile(path.join(ledger.directory, "last-resume.json"), JSON.stringify(resume), { mode: 0o600 });
  const originalStart = await ledger.read("start");
  const originalEnd = await ledger.read("end");
  const worker = process.env.HETU_PTY_TEST_WORKER ?? fileURLToPath(new URL("../dist/agent-pty-host.cjs", import.meta.url));
  const event = { session_id: spec.runtime, hook_event_name: "SessionStart", source: "resume" };
  function invoke(id: string, value: typeof event) {
    const result = spawnSync(process.execPath, [worker, "--claude-crew-hook", ledger.directory, JSON.stringify(spec), id],
      { input: JSON.stringify(value), encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);
  }
  invoke(old, event);
  invoke(resume, { ...event, session_id: randomUUID() });
  invoke(resume, { ...event, source: "startup" });
  assert.equal(await ledger.resume(old).read("start"), undefined);
  assert.equal(await ledger.resume(resume).read("start"), undefined);
  invoke(resume, event);
  assert.equal((await ledger.resume(resume).read("start"))?.session_id, spec.runtime);
  assert.deepEqual(await ledger.read("start"), originalStart);
  assert.deepEqual(await ledger.read("end"), originalEnd);
});

test("Claude 收件通知只绑定确切消息，独立记录原生受理及结束", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hetu-claude-mail-"));
  const spec = { runtime: randomUUID(), dispatch_id: "crew-dispatch-" + "1".repeat(64), input_sha256: claudeCrewDigest("task") };
  const ledger = new ClaudeCrewReceipts(directory, spec);
  const id = "crew-note-" + "2".repeat(64);
  const notice = await ledger.selectNotice(id);
  await ledger.record("start");
  await ledger.record("submit", { prompt_id: "task" });
  await notice.record("paste");
  const submit = { session_id: spec.runtime, hook_event_name: "UserPromptSubmit", prompt_id: "mail", prompt: claudeCrewNotice(id) };
  await ledger.observe(submit);
  assert.equal((await ledger.noticeStatus())?.turnId, undefined);
  await notice.record("enter");
  await ledger.observe({ ...submit, session_id: randomUUID() });
  await ledger.observe({ ...submit, prompt: claudeCrewNotice("crew-note-" + "3".repeat(64)) });
  assert.equal((await ledger.noticeStatus())?.turnId, undefined);
  await ledger.observe(submit);
  assert.deepEqual(await ledger.noticeStatus(), { turnId: "mail", since: undefined });
  await ledger.observe({ ...submit, hook_event_name: "Stop" });
  assert.equal((await ledger.noticeStatus())?.since, (await notice.read("stop"))?.at);
  assert.equal((await ledger.read("submit"))?.prompt_id, "task");
  assert.equal(await ledger.read("stop"), undefined);
  const canceled = await ledger.selectNotice("crew-note-" + "4".repeat(64));
  await canceled.record("paste");
  await canceled.record("canceled");
  assert.equal(await ledger.noticeStatus(), undefined);
});

test("真实PTY保留中文、组合输入、多行粘贴和控制字节，调整尺寸后可退出重开",{timeout:15000},async()=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),"hetu-pty-transport-"));
  await writeFile(path.join(cwd,"resume"),`
    process.stdin.setRawMode(true);
    process.stdout.write("ARGS:"+JSON.stringify(process.argv.slice(2))+"\\r\\n");
    process.stdout.write("\\x1b]7501;state=idle\\x07READY\\r\\n");
    process.stdin.on("data",bytes=>{
      process.stdout.write("INPUT:"+bytes.toString("hex")+"\\r\\n");
      if(bytes.includes(3))process.stdout.write("INTERRUPTED\\r\\n");
      if(bytes.includes(4))process.exit(0);
    });
    process.on("SIGWINCH",()=>process.stdout.write("SIZE:"+process.stdout.columns+"x"+process.stdout.rows+"\\r\\n"));
  `);
  const terminal=new CodexTerminal();let text="",exits=0;const sequences:number[]=[];
  const until=async(predicate:()=>boolean)=>{const end=Date.now()+5000;while(!predicate()){assert(Date.now()<end,"未收到预期PTY字节："+text);await new Promise(resolve=>setTimeout(resolve,10));}};
  const start=()=>terminal.start({binary:process.execPath,endpoint:"transport-only",thread:"transport-only",cwd,env:process.env,onData:chunk=>{text+=chunk;sequences.push(terminal.sequence);},onExit:()=>{exits++;}});
  try{
    start();await until(()=>text.includes("READY"));await terminal.readyForInput();
    assert(text.includes('ARGS:["--remote","transport-only","transport-only","-c","check_for_update_on_startup=false"]'));
    const input="中文🙂e\u0301\u001b[200~第一行\n第二行\u001b[201~";
    terminal.write(input);await until(()=>text.includes(Buffer.from(input).toString("hex")));
    const beforeResize=text.length;
    terminal.resize(84,27);await until(()=>text.includes("SIZE:84x27"));
    assert.deepEqual(terminal.replaySizes,[{offset:0,cols:100,rows:30},{offset:beforeResize,cols:84,rows:27}]);
    terminal.write("\u0003");await until(()=>text.includes("INTERRUPTED"));assert(terminal.connected);
    terminal.write("\u0004");await until(()=>!terminal.connected);assert.equal(exits,1);
    assert.deepEqual(sequences,sequences.map((_,index)=>index+1));assert.equal(terminal.replay,text);
    assert.equal(terminal.outputEnd,text.length);
    await assert.rejects(async()=>terminal.write("已退出"),/未连接/);
    text="";sequences.length=0;start();await until(()=>text.includes("READY"));assert(terminal.sequence>0);assert(!terminal.replay.includes("INPUT:"));
    assert.deepEqual(terminal.replaySizes,[{offset:0,cols:100,rows:30}]);
    assert.equal(terminal.outputEnd,text.length);
    assert.throws(()=>terminal.resize(1,0),/尺寸无效/);
  }finally{await terminal.close();}
});

test("应用替换后活动 Claude 终端继续调用原钩子并接回同一 PTY", {
  skip: !["darwin", "linux"].includes(process.platform), timeout: 25_000,
}, async () => {
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-pty-upgrade-")));
  const previous = path.join(folder, "旧应用"), next = path.join(folder, "新应用");
  const worker = process.env.HETU_PTY_TEST_WORKER ?? fileURLToPath(new URL("../dist/agent-pty-host.cjs", import.meta.url));
  const dependencyDirectory = fileURLToPath(new URL("../../../node_modules", import.meta.url));
  const workerName = "agent-pty-host.cjs";
  const hookName = "agent-pty-hook.cjs";
  for (const app of [previous, next]) {
    await mkdir(app);
    await symlink(dependencyDirectory, path.join(app, "node_modules"), "dir");
    await copyFile(worker, path.join(app, workerName));
    await copyFile(path.join(path.dirname(worker), hookName), path.join(app, hookName));
  }
  await copyFile(process.execPath, path.join(previous, "node"), constants.COPYFILE_FICLONE);
  const prompt = randomUUID();
  const engine = path.join(folder, "engine.cjs");
  await writeFile(engine, `
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const launch = JSON.parse(args[args.indexOf("--settings") + 1]);
const session_id = args[args.indexOf("--session-id") + 1];
function hook(hook_event_name, prompt_id) {
  const command = launch.hooks[hook_event_name][0].hooks[0].command;
  const result = spawnSync("/bin/sh", ["-c", command], {
    input: JSON.stringify({ cwd: process.cwd(), session_id, hook_event_name, prompt_id, source: "startup" }),
    timeout: 5000,
  });
  process.stdout.write(hook_event_name + ":" + (result.status ?? result.error?.code) + "\\n");
}
hook("SessionStart");
process.stdin.setRawMode(true);
process.stdin.on("data", () => {
  const prompt = ${JSON.stringify(prompt)};
  hook("UserPromptSubmit", prompt);
  hook("Stop", prompt);
});
`);
  const identity = { profile: folder, record: path.join(folder, "session.json") };
  let client = new PtyHostClient(identity, { node: path.join(previous, "node"), script: path.join(previous, workerName) });
  const events = { onData: () => {}, onExit: () => {}, onDisconnect: () => {} };
  const launch = { nonce: randomUUID(), thread: randomUUID(), source: "startup" as const };
  const waitFor = async (predicate: () => boolean) => {
    const deadline = Date.now() + 7000;
    while (!predicate()) {
      assert(Date.now() < deadline, client.replay);
      await delay(25);
    }
  };
  try {
    await client.startProcess({ ...events, binary: process.execPath, args: [engine], cwd: folder, env: process.env, claudeTerminal: launch });
    await waitFor(() => client.replay.includes("SessionStart:0"));
    assert.equal((await readClaudeTerminalJournal(folder, launch))?.thread, launch.thread);
    const original = await readPtyEndpoint(identity);
    assert(original?.enginePid);
    await client.detach();
    await rename(previous, path.join(folder, "已移走的旧应用"));
    await rename(next, previous);
    await assert.rejects(stat(path.join(previous, "node")), { code: "ENOENT" });
    client = new PtyHostClient(identity, { node: process.execPath, script: path.join(previous, workerName) });
    assert.equal(await client.attach(events), true);
    const current = await readPtyEndpoint(identity);
    assert.equal(current?.enginePid, original.enginePid);
    assert.equal(current?.hostPid, original.hostPid);
    await client.write("x");
    await waitFor(() => client.replay.includes("Stop:0"));
    const journal = await readClaudeTerminalJournal(folder, launch);
    assert.equal(journal?.thread, launch.thread);
    assert.deepEqual(journal?.stopped, [prompt]);
    await client.close();
    assert.deepEqual(await readdir(path.dirname(ptyEndpointPath(identity))), []);
  } finally {
    if (!client.connected) await client.attach(events);
    await client.close();
    await rm(folder, { recursive: true, force: true });
  }
});

test("普通终端运行时随原 PTY 独立存活，原宿主和进程组退出后才回收", {
  skip: process.platform === "win32", timeout: 25_000,
}, async () => {
  const profile = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-dedicated-pty-crash-")));
  const identity = { profile, record: path.join(profile, "session.json") };
  const name = "runtime-" + randomUUID();
  const directory = path.join(path.dirname(ptyEndpointPath(identity)), name);
  const owner = path.join(directory, "pty-owner.json");
  const worker = process.env.HETU_PTY_TEST_WORKER ?? fileURLToPath(new URL("../dist/agent-pty-host.cjs", import.meta.url));
  const client = () => new PtyHostClient(identity, { node: process.execPath, script: worker });
  let terminal = client();
  const events = { onData: () => {}, onExit: () => {}, onDisconnect: () => {} };
  const launch = { ...events, binary: "/bin/sh", args: ["-i"], cwd: profile, env: process.env, machineRuntime: name };
  try {
    await mkdir(directory, { recursive: true });
    await assignDesktopRuntime(directory, "pty", process.pid);
    await terminal.startProcess(launch, async pid => {
      assert.equal(await readPtyEndpoint(identity), undefined);
      await assignDesktopRuntime(directory, "pty", pid);
    });
    const original = await readPtyEndpoint(identity);
    assert(original?.enginePid);
    assert.deepEqual(JSON.parse(await readFile(owner, "utf8")), {
      version: 1, pid: original.hostPid, pending: 0, groups: [original.enginePid],
    });
    const unfinished = path.join(path.dirname(directory), `staging-${original.hostPid}-${randomUUID()}`);
    await mkdir(unfinished);
    await terminal.detach();
    await reclaimDesktopRuntimes(profile);
    assert((await stat(directory)).isDirectory());
    assert((await stat(unfinished)).isDirectory());
    terminal = client();
    assert(await terminal.attach(events));
    assert.equal(terminal.pid, original.enginePid);
    await terminal.detach();
    process.kill(original.hostPid, "SIGKILL");
    const deadline = Date.now() + 6000;
    while ([original.hostPid, original.enginePid, -original.enginePid].some(pidAlive)) {
      if (Date.now() >= deadline) {
        const processes = spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,stat="], { encoding: "utf8" }).stdout ?? "";
        const remaining = processes.split("\n").filter(line => {
          const [pid, , group] = line.trim().split(/\s+/).map(Number);
          return pid === original.hostPid || pid === original.enginePid || group === original.enginePid;
        });
        assert.fail(`原终端进程组仍在运行（PID PPID PGID STAT）\n${remaining.join("\n")}`);
      }
      await delay(50);
    }
    await reclaimDesktopRuntimes(profile);
    await assert.rejects(stat(directory), { code: "ENOENT" });
    await assert.rejects(stat(unfinished), { code: "ENOENT" });
    assert.equal(await client().attach(events), false);
  } finally {
    if (!terminal.connected) await terminal.attach(events).catch(() => {});
    if (terminal.connected) await terminal.close();
    await rm(profile, { recursive: true, force: true });
  }
});

for (const exit of ["detach", "crash"] as const) {
  test(`桌面控制端 ${exit} 后接回同一真实 Shell、检查点和唯一输入权`, { skip: process.platform === "win32", timeout: 30000 }, async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), "hetu-pty-adoption-"));
    const worker = process.env.HETU_PTY_TEST_WORKER ?? fileURLToPath(new URL("../dist/agent-pty-host.cjs", import.meta.url));
    const previousWorker = process.env.HETU_PTY_PREVIOUS_WORKER ?? worker;
    const controller = fork(fileURLToPath(new URL("fixtures/pty-host-controller.ts", import.meta.url)), [cwd, previousWorker], {
      env: { ...process.env, HETU_SHELL_BIN: "/bin/sh", ENV: "/dev/null", PS1: "$ " },
      execArgv: ["--experimental-strip-types"],
    });
    const sessions = new AgentSessions({ profile: cwd, machineNodeBinary: process.execPath, ptyHostScript: worker, emit: () => {} });
    const controllerExit = once(controller, "exit");
    let terminal: ProcessSession | undefined;
    async function waitFor(verify: () => boolean | Promise<boolean>) {
      const limit = Date.now() + 7000;
      while (!(await verify())) {
        assert(Date.now() < limit, "原终端状态未在等待范围内更新");
        await delay(20);
      }
    }
    async function request(input: object | "snapshot") {
      const reply = once(controller, "message");
      controller.send(input);
      return (await reply)[0];
    }
    async function send(input: object) {
      assert.deepEqual(await request(input), { acknowledged: true });
    }
    try {
      const [initial] = await Promise.race([
        once(controller, "message"),
        controllerExit.then(([code]) => { throw Error("控制端提前退出 " + code); }),
      ]);
      const { id, generation } = initial as { id: string; generation: number };
      const identity = { profile: cwd, record: recordPath(cwd, undefined, id) };
      const original = await readPtyEndpoint(identity);
      assert(original?.enginePid);
      const selected = await sessions.get(undefined, "tui", id, true);
      assert(selected instanceof ProcessSession);
      terminal = selected;
      await assert.rejects(terminal.start(), /占用/);
      const competing = new PtyHostClient(identity, { node: process.execPath, script: worker });
      await assert.rejects(competing.attach({ onData: () => {}, onExit: () => {}, onDisconnect: () => {} }), /已保留现有连接/);
      await send({ cols: 52, rows: 10 });
      await send({ data: "HETU_MARK=continuity; printf '\\nORIGINAL:%s:%s\\n' \"$$\" \"$HETU_MARK\"\n" });
      await waitFor(async () => (await request("snapshot")).end > 0);
      const detachAt = Date.now();
      if (exit === "detach") controller.send("detach");
      else controller.kill("SIGKILL");
      const [code, signal] = await controllerExit;
      if (exit === "detach") assert.equal(code, 0);
      else assert.equal(signal, "SIGKILL");

      const resumed = await terminal.start();
      assert(resumed.generation! > generation);
      assert(resumed.generation! >= detachAt);
      assert.equal(resumed.terminal_connected, true);
      assert.equal((await readPtyEndpoint(identity))?.enginePid, original.enginePid);
      assert.equal((await readPtyEndpoint(identity))?.hostPid, original.hostPid);
      assert.throws(() => terminal!.terminalInput("OLD_INPUT\n", generation), /旧输入/);
      assert.throws(() => terminal!.terminalResize(77, 24, generation), /执行权/);
      await waitFor(() => terminal!.snapshot().terminal_replay!.includes(`ORIGINAL:${original.enginePid}:continuity`));
      const before = terminal.snapshot();
      assert(before.terminal_replay_sizes?.some(size => size.cols === 52 && size.rows === 10));
      const changedDirectory = path.join(await realpath(cwd), "目录 100%");
      await mkdir(changedDirectory);
      const quotedDirectory = "'" + changedDirectory.replaceAll("'", "'\\''") + "'";
      await terminal.terminalInput("cd " + quotedDirectory + " && printf '\\nRESUMED:%s:%s\\n' \"$$\" \"$HETU_MARK\"\n", resumed.generation!);
      await waitFor(() => terminal!.snapshot().terminal_replay!.includes(`RESUMED:${original.enginePid}:continuity`));
      assert.equal(terminal.snapshot(false).terminal_observation?.cwd_local, undefined);
      assert.equal(await terminal.shellSplitDirectory(resumed.generation!), changedDirectory);
      const staleDirectory = path.join(changedDirectory, "原目录");
      await mkdir(staleDirectory);
      const staleUri = staleDirectory.split("/").map(encodeURIComponent).join("/");
      await terminal.terminalInput("printf '\\033]7;file://%s\\007' '" + staleUri + "'\n", resumed.generation!);
      await waitFor(() => terminal!.snapshot(false).terminal_observation?.cwd === staleDirectory);
      await rename(staleDirectory, path.join(changedDirectory, "已重命名"));
      assert.equal(await terminal.shellSplitDirectory(resumed.generation!), changedDirectory);
      await terminal.terminalInput("printf '\\033[?7l%1000100s\\033[?7h\\n' ''\n", resumed.generation!);
      await waitFor(() => (terminal!.snapshot(false).terminal_output_end ?? 0) > 1_000_000);
      const recovery = await terminal.terminalRecovery();
      assert(recovery.terminal_checkpoint);
      assert(recovery.terminal_sequence! > before.terminal_sequence!);
      assert(recovery.terminal_output_end! > before.terminal_output_end!);
      assert.equal(recovery.terminal_replay?.includes("OLD_INPUT"), false);
      await sessions.detachAll();
      const recovered = await terminal.start();
      assert(recovered.generation! > resumed.generation!);
      const checkpoint = await terminal.terminalRecovery();
      assert(checkpoint.terminal_checkpoint);
      assert(checkpoint.terminal_output_end! >= recovery.terminal_output_end!);
      assert(checkpoint.terminal_sequence! >= recovery.terminal_sequence!);
      assert.equal((await readPtyEndpoint(identity))?.enginePid, original.enginePid);
      assert.equal((await terminal.stop()).terminal_connected, false);
      await waitFor(async () => !await readPtyEndpoint(identity));
      assert.throws(() => process.kill(original.enginePid!, 0), { code: "ESRCH" });
    } finally {
      if (controller.exitCode === null && controller.signalCode === null) controller.kill("SIGKILL");
      await controllerExit;
      await terminal?.stop().catch(() => {});
    }
  });
}

test("超出回放窗口后由真实 PTY 检查点恢复备用屏、原光标样式和半截指令",{timeout:15000},async()=>{
  const cwd=await mkdtemp(path.join(os.tmpdir(),"hetu-pty-checkpoint-")), fixture=path.join(cwd,"fixture.cjs");
  await writeFile(fixture,`
    process.stdin.setRawMode(true);
    process.stdout.write("ORIGINAL");
    process.stdin.on("data",data=>{
      for(const action of data.toString()){
        if(action==="a"){
          const normal="\\x1b[3;4H\\x1b[31m\\x1b7\\x1b[5;5H";
          const alternate="\\x1b[?1049h\\x1b[?7l"+"x".repeat(1_010_000)+"\\x1b[?7h";
          process.stdout.write(normal+alternate+"\\x1b[2J\\x1b[2;6r\\x1b[6;1H01234567890123456789");
        }
        if(action==="b")process.stdout.write("Z\\x1b[2;");
        if(action==="c")process.stdout.write("3H*\\x1b[?1049l\\x1b8X");
      }
    });
  `);
  const terminal=new CodexTerminal(), restored=new headless.Terminal({allowProposedApi:true});
  const live=new headless.Terminal({cols:100,rows:30,allowProposedApi:true});
  const restoreCore=(restored as unknown as {_core:TerminalCheckpointCore})._core;
  const write=(term:typeof live,text:string)=>new Promise<void>(resolve=>term.write(text,resolve));
  const screen=(term:typeof live)=>{
    const buffer=term.buffer.active;
    return {type:buffer.type,x:buffer.cursorX,y:buffer.cursorY,lines:Array.from({length:term.rows},(_,row)=>buffer.getLine(buffer.baseY+row)?.translateToString(true))};
  };
  let delivered="";
  const until=async(match:string)=>{const end=Date.now()+5000;while(!delivered.endsWith(match)){assert(Date.now()<end,"未收到原终端输出");await new Promise(resolve=>setTimeout(resolve,10));}};
  try{
    terminal.startProcess({binary:process.execPath,args:[fixture],cwd,env:process.env,onData:chunk=>{delivered+=chunk;},onExit:()=>{}});
    await until("ORIGINAL");
    await write(live,delivered);
    terminal.resize(20,6);
    live.resize(20,6);
    const initialEnd=delivered.length;
    terminal.write("a");
    await until("01234567890123456789");
    assert.equal(terminal.replay.length,1_000_000);
    assert.equal(terminal.replaySizes,undefined);
    const stable=terminal.checkpoint();
    assert(stable);
    assert.equal(stable.offset,terminal.outputEnd);
    assert.equal(stable.image.registers.alternate.x,20);
    terminal.write("b");
    await until("Z\x1b[2;");
    const pending=terminal.checkpoint();
    assert(pending);
    assert.equal(pending.offset,stable.offset);
    await write(live,delivered.slice(initialEnd));
    await restoreTerminalCheckpoint(pending,terminal.replay,terminal.outputEnd,{resize:(cols,rows)=>restored.resize(cols,rows),write:text=>write(restored,text),core:restoreCore});
    assert.deepEqual(screen(restored),screen(live));
    assert.equal(restored.buffer.active.getLine(5)?.isWrapped,true);
    const before=delivered.length;
    terminal.write("c");
    await until("\x1b8X");
    const suffix=delivered.slice(before);
    await write(restored,suffix);
    await write(live,suffix);
    assert.deepEqual(screen(restored),screen(live));
    const normal=restored.buffer.active;
    const mark=normal.getLine(normal.baseY+4)?.getCell(4);
    assert.equal(mark?.getChars(),"X");
    assert.equal(mark?.getFgColor(),1);
    assert.equal(terminal.connected,true);
  }finally{await terminal.close();restored.dispose();live.dispose();}
});

test("截断检查点保留两个屏幕的续行、宽字符和改宽后的行", { timeout: 20000 }, async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-pty-wraps-")));
  const identity = { profile: cwd, record: path.join(cwd, "session.json") };
  const worker = process.env.HETU_PTY_TEST_WORKER ?? fileURLToPath(new URL("../dist/agent-pty-host.cjs", import.meta.url));
  const connect = () => new PtyHostClient(identity, { node: process.execPath, script: worker });
  let terminal = connect();
  const fixture = [
    'process.stdin.setRawMode(true);',
    'process.stdout.write("READY");',
    'process.stdin.on("data", data => {',
    '  if (data.includes(97)) process.stdout.write("\\x1b[?7l" + "x".repeat(1_010_000)',
    '    + "\\x1b[?7h\\x1b[2J\\x1b[H" + "1234567890".repeat(1010) + "HISTORY");',
    '  if (data.includes(98)) {',
    '    const frame = "123456789汉字报告abcd\\r\\n硬换行\\x1b[2;1H\\x1b[10X\\x1b[5;1H";',
    '    const intensity = "\\x1b[2mA\\x1b[22m\\x1b[1mB\\x1b[2mC\\x1b[22m\\x1b[1mD";',
    '    process.stdout.write("\\x1bc" + frame + intensity + "NORMAL"',
    '      + "\\x1b[?1049h\\x1b[H\\x1b[0m" + frame + intensity + "ALT");',
    '  }',
    '  if (data.includes(99)) process.stdout.write("追加\\x1b[?1049l!DONE");',
    '  if (data.includes(100)) process.stdout.write("\\x1bc\\x1b[31;44;7m123456789界\\x1b[?47h\\x1b[1;1H0123456789\\x1b[?47l");',
    '  if (data.includes(101)) process.stdout.write("Q");',
    '});',
  ].join("\n");
  const pathToFixture = path.join(cwd, "fixture.cjs");
  await writeFile(pathToFixture, fixture);
  const live = new headless.Terminal({ allowProposedApi: true, scrollback: 1000 });
  const restored = new headless.Terminal({ allowProposedApi: true, scrollback: 1000 });
  const write = (term: typeof live, value: string) => new Promise<void>(done => term.write(value, done));
  const core = (restored as unknown as { _core: TerminalCheckpointCore })._core;
  const flags = (line: NonNullable<ReturnType<typeof live.buffer.active.getLine>>) => {
    const reusable = live.buffer.active.getNullCell();
    return Array.from({ length: line.length }, (_, col) => {
      const cell = line.getCell(col, reusable)!;
      return (cell.isBold() ? 1 : 0) | (cell.isDim() ? 2 : 0);
    });
  };
  const buffers = (term: typeof live) => [term.buffer.normal, term.buffer.alternate].map(buffer => ({
    base: buffer.baseY, x: buffer.cursorX, y: buffer.cursorY,
    lines: Array.from({ length: buffer.length }, (_, row) => {
      const line = buffer.getLine(row)!;
      return [line.isWrapped, line.translateToString(true), flags(line)];
    }),
  }));
  let output = "";
  const events = {
    onData: (data: string) => { output += data; },
    onAttach: () => { if (!output) output = terminal.replay; },
    onExit: () => {},
    onDisconnect: () => {},
  };
  async function until(suffix: string) {
    const deadline = Date.now() + 5000;
    while (!output.endsWith(suffix)) {
      assert(Date.now() < deadline, "缺少原 PTY 输出 " + suffix);
      await delay(15);
    }
  }
  async function restore() {
    const view = await terminal.read();
    assert(view.checkpoint);
    assert.equal(view.outputEnd, output.length);
    restored.reset();
    await restoreTerminalCheckpoint(view.checkpoint, view.replay, view.outputEnd, {
      resize: (cols, rows) => restored.resize(cols, rows),
      write: text => write(restored, text),
      core,
    });
  }
  try {
    await terminal.startProcess({ ...events, binary: process.execPath, args: [pathToFixture], cwd, env: process.env });
    await until("READY");
    await terminal.resize(10, 6);
    live.resize(10, 6);
    await terminal.write("a");
    await until("HISTORY");
    assert.equal(terminal.replay.length, 1_000_000);
    await write(live, output);
    assert.equal(live.buffer.normal.getLine(0)?.isWrapped, true);
    await restore();
    assert.equal(restored.buffer.normal.getLine(0)?.isWrapped, true);
    assert.deepEqual(buffers(restored), buffers(live));

    let position = output.length;
    await terminal.write("b");
    await until("ALT");
    await write(live, output.slice(position));
    const pid = terminal.pid;
    assert(pid);
    await terminal.detach();
    terminal = connect();
    assert.equal(await terminal.attach(events), true);
    assert.equal(terminal.pid, pid);
    await restore();
    for (const buffer of [live.buffer.normal, live.buffer.alternate]) {
      assert.equal(buffer.getLine(1)?.isWrapped, true);
      assert.equal(buffer.getLine(1)?.translateToString(true), "");
      assert.equal(buffer.getLine(3)?.isWrapped, false);
      assert.deepEqual(flags(buffer.getLine(4)!).slice(0, 4), [2, 1, 3, 1]);
    }
    assert.deepEqual(buffers(restored), buffers(live));

    position = output.length;
    await terminal.write("c");
    await until("!DONE");
    await write(live, output.slice(position));
    await write(restored, output.slice(position));
    for (const cols of [10, 15, 7]) {
      live.resize(cols, 6);
      restored.resize(cols, 6);
      assert.deepEqual(buffers(restored), buffers(live));
    }

    live.resize(10, 6);
    position = output.length;
    await terminal.write("d");
    await until("\x1b[?47l");
    await write(live, output.slice(position));
    await terminal.detach();
    terminal = connect();
    assert.equal(await terminal.attach(events), true);
    assert.equal(terminal.pid, pid);
    await restore();

    const edge = (term: typeof live) => {
      const cell = term.buffer.normal.getLine(0)!.getCell(9)!;
      return [cell.getChars(), cell.getFgColor(), cell.getBgColor(), !!cell.isInverse()];
    };
    assert.deepEqual(edge(live), ["", 1, 4, true]);
    assert.deepEqual(edge(restored), edge(live));
    assert.equal(restored.buffer.active.cursorX, 10);

    position = output.length;
    await terminal.write("e");
    await until("Q");
    await write(live, output.slice(position));
    await write(restored, output.slice(position));
    assert.deepEqual(buffers(restored), buffers(live));
    assert.deepEqual(edge(restored), edge(live));
  } finally {
    try { await terminal.close(); }
    finally {
      live.dispose();
      restored.dispose();
      await rm(cwd, { recursive: true, force: true });
    }
  }
});

test("截断后恢复真实 PTY 的动态索引色和主题覆盖并继续原颜色指令", { timeout: 15000 }, async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), "hetu-pty-colors-"));
  const fixture = path.join(cwd, "fixture.cjs");
  await writeFile(fixture, `
    process.stdin.setRawMode(true);
    process.stdout.write("READY");
    process.stdin.on("data", data => {
      if (data.includes(97)) {
        process.stdout.write("\\x1b]4;9;#123456;10;#fedcba\\x07\\x1b]10;#abcdef\\x1b\\\\"
          + "\\x1b]11;#010203\\x07\\x1b]12;#405060\\x07\\x1b]104;10\\x07"
          + "\\x1b[?7l" + "X".repeat(1_010_000) + "\\x1b[?7hEND");
      }
      if (data.includes(98)) process.stdout.write("\\x1b]111\\x07\\x1b]4;9;rgb:00/");
      if (data.includes(99)) process.stdout.write("ff/80\\x07\\x1b]112\\x07DONE");
    });
  `);
  const terminal = new CodexTerminal();
  const live = new headless.Terminal();
  const restored = new headless.Terminal();
  function colorsOf(instance: typeof live) {
    const colors = new Map<number, number[]>();
    const core = (instance as unknown as { _core: TerminalCheckpointCore & {
      _inputHandler: { onColor(listener: (changes: TerminalColorChange[]) => void): void };
    } })._core;
    core._inputHandler.onColor(changes => {
      for (const change of changes) {
        if (change.type === 1) colors.set(change.index, change.color);
        if (change.type === 2 && change.index !== undefined) colors.delete(change.index);
      }
    });
    return { colors, core };
  }
  const before = colorsOf(live), after = colorsOf(restored);
  const write = (instance: typeof live, value: string) => new Promise<void>(done => instance.write(value, done));
  let output = "";
  async function until(suffix: string) {
    const end = Date.now() + 5000;
    while (!output.endsWith(suffix)) {
      assert(Date.now() < end, "缺少原 PTY 颜色输出 " + suffix);
      await delay(15);
    }
  }
  try {
    terminal.startProcess({ binary: process.execPath, args: [fixture], cwd, env: process.env, onData: data => { output += data; }, onExit: () => {} });
    await until("READY");
    terminal.write("a");
    await until("END");
    assert.equal(terminal.replay.includes("#abcdef"), false);
    const lastColor = output.length;
    assert.equal(terminal.checkpoint()?.offset, lastColor);
    terminal.write("b");
    await until("rgb:00/");
    const checkpoint = terminal.checkpoint();
    assert(checkpoint);
    assert.equal(checkpoint.offset, lastColor);
    await write(live, output);
    await restoreTerminalCheckpoint(checkpoint, terminal.replay, terminal.outputEnd, {
      resize: (cols, rows) => restored.resize(cols, rows),
      write: text => write(restored, text),
      core: after.core,
    });
    assert.deepEqual(after.colors, before.colors);
    assert.deepEqual(after.colors, new Map([[9, [18, 52, 86]], [256, [171, 205, 239]], [258, [64, 80, 96]]]));
    const position = output.length;
    terminal.write("c");
    await until("DONE");
    await write(live, output.slice(position));
    await write(restored, output.slice(position));
    assert.deepEqual(after.colors, before.colors);
    assert.deepEqual(after.colors, new Map([[9, [0, 255, 128]], [256, [171, 205, 239]]]));
  } finally {
    await terminal.close();
    live.dispose();
    restored.dispose();
  }
});

test("截断后两块屏幕和历史行的 OSC 8 链接及打开状态随原 PTY 续写", { timeout: 15000 }, async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-pty-links-")));
  const fixture = path.join(cwd, "fixture.cjs");
  await writeFile(fixture, `
    const open = (name, id) => "\\x1b]8;" + (id ? "id=" + id : "") + ";https://example.com/" + name + "\\x07";
    const close = "\\x1b]8;;\\x07";
    process.stdin.setRawMode(true);
    process.stdout.write("READY");
    process.stdin.on("data", data => {
      if (data.includes(97)) process.stdout.write("\\r\\n" + open("history") + "历史" + close
        + "\\r\\n".repeat(8) + open("normal", "normal-id") + "normal" + close
        + "\\x1b[?1049h\\x1b[?7l" + "X".repeat(1_010_000) + "\\x1b[?7h\\x1b[2J\\x1b[H"
        + open("alternate", "alt-id") + "ALT");
      if (data.includes(98)) process.stdout.write("LINK" + close + "U\\x1b[?1049l!"
        + open("normal", "normal-id") + "Z" + close + "DONE");
    });
  `);
  const worker = process.env.HETU_PTY_TEST_WORKER ?? fileURLToPath(new URL("../dist/agent-pty-host.cjs", import.meta.url));
  const terminal = new PtyHostClient({ profile: cwd, record: path.join(cwd, "session.json") }, { node: process.execPath, script: worker });
  const live = new headless.Terminal({allowProposedApi: true}), restored = new headless.Terminal({allowProposedApi: true});
  const core = (instance: typeof live) => (instance as unknown as { _core: TerminalCheckpointCore & TerminalLinkCore })._core;
  const links = (instance: typeof live) => captureTerminalLinks(core(instance), 1000, instance.cols);
  // Unnamed links omit their optional id when the host sends the checkpoint as JSON.
  const wireLinks = (instance: typeof live) => JSON.parse(JSON.stringify(links(instance)));
  const write = (instance: typeof live, value: string) => new Promise<void>(done => instance.write(value, done));
  let output = "";
  async function until(suffix: string) {
    const end = Date.now() + 5000;
    while (!output.endsWith(suffix)) {
      assert(Date.now() < end, "缺少原 PTY 链接输出 " + suffix);
      await delay(15);
    }
  }
  try {
    await terminal.startProcess({ binary: process.execPath, args: [fixture], cwd, env: process.env,
      onData: data => { output += data; }, onAttach: () => { if (!output) output = terminal.replay; },
      onExit() {}, onDisconnect() {} });
    await until("READY");
    await terminal.resize(24, 6);
    live.resize(24, 6);
    await terminal.write("a");
    await until("ALT");
    const view = await terminal.read();
    assert.equal(view.replay.includes("https://example.com/history"), false);
    assert(view.checkpoint?.image.links);
    await write(live, output);
    assert(links(live)?.normal.some(range => range.row < 0 && range.to - range.from === 4));
    assert(links(live)?.alternate.some(range => range.to - range.from === 3));
    await restoreTerminalCheckpoint(view.checkpoint, view.replay, view.outputEnd, {
      resize: (cols, rows) => restored.resize(cols, rows),
      write: text => write(restored, text),
      core: core(restored),
    });
    assert.deepEqual(wireLinks(restored), wireLinks(live));
    const position = output.length;
    await write(restored, "LINK");
    const extended = links(restored);
    assert(extended?.alternate.some(range => range.to - range.from === 7));
    await terminal.write("b");
    await until("DONE");
    await write(live, output.slice(position));
    await write(restored, output.slice(position + "LINK".length));
    assert.deepEqual(wireLinks(restored), wireLinks(live));
    assert.equal(restored.buffer.active.type, "normal");
  } finally {
    await terminal.close();
    live.dispose();
    restored.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("Codex 完整空输入框识别上下全宽分隔线", () => {
  const border = "─".repeat(100);
  const draw = ({ top = border, bottom = border, text = "\x1b[2mAsk Codex to do anything\x1b[0m",
    footer = "← for agents · ? for shortcuts", complete = true } = {}) => {
    const screen = new TerminalScreen();
    const frame = "\x1b[?1049h\x1b[?2026h\x1b[?25l\x1b[7;1H" + top +
      "\x1b[8;1H\x1b[1m›\x1b[0m " + text + "\x1b[9;1H" + bottom +
      "\x1b[10;3Hgpt-5.2 default\x1b[11;3H" + footer + "\x1b[8;3H\x1b[?25h" +
      (complete ? "\x1b[?2026l" : "");
    try { screen.write(frame, frame.length); return screen.codexPrompt(); }
    finally { screen.dispose(); }
  };
  assert.equal(draw(), "empty");
  assert.equal(draw({ footer: "← for agents · ? for shortcuts     ⚠ 1 warning · f2 to view" }), "empty");
  assert.equal(draw({ footer: "← for agents · ? for shortcuts     ⚠ 2 warnings · f2 to view" }), "empty");
  assert.equal(draw({ footer: "? for shortcuts · other mode" }), undefined);
  assert.equal(draw({ top: "" }), undefined);
  assert.equal(draw({ bottom: border.slice(1) }), undefined);
  assert.equal(draw({ text: "作者未发送的内容" }), "occupied");
  assert.equal(draw({ complete: false }), undefined);
});

test("重置输入模式释放备用屏和半帧并保留正常屏光标", async () => {
  for (const keepFocus of [false, true]) {
    const terminal = new headless.Terminal({cols: 20, rows: 8, allowProposedApi: true});
    try {
      const write = (data: string) => new Promise<void>(resolve => terminal.write(data, resolve));
      const replies: string[] = [];
      terminal.onData(data => replies.push(data));
      await write("SHELL\x1b[?1049h\x1b[HALT\x1b[?1;66;1003;1004;1006;2004;2026h\x1b[?25l\x1b]7501;?");
      await write(terminalInputModeReset(keepFocus));
      await write("-NEXT");
      const modes = terminal.modes;
      assert.equal(terminal.buffer.active.type, "normal");
      assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), "SHELL-NEXT");
      assert.equal(modes.applicationCursorKeysMode, false);
      assert.equal(modes.applicationKeypadMode, false);
      assert.equal(modes.bracketedPasteMode, false);
      assert.equal(modes.synchronizedOutputMode, false);
      assert.equal(modes.mouseTrackingMode, "none");
      assert.equal(modes.sendFocusMode, keepFocus);
      assert.deepEqual(replies, []);
    } finally {
      terminal.dispose();
    }
  }
  const status = new TerminalStatus("/tmp");
  status.write("\x1b]7501;state=working\x07\x1b]7501;state=blocked:kind=question", () => {});
  status.abortPendingControl();
  status.write("\x07", () => {});
  assert.equal(status.observation.program?.state, "working");
});

test("OSC 7501/133/7 frame order, record lifetime and local directory", () => {
  const status = new TerminalStatus("/original");
  const replies: string[] = [];
  const feed = (chunk: string) => status.write(chunk, reply => replies.push(reply));
  for (const piece of ["\x1b", "]750", "1;state=blocked:kind=permission:app=codex", "\x07"])
    feed(piece);
  assert.equal(status.codexState, "blocked");
  assert.equal(status.observation.program?.kind, "permission");
  feed("\x1b]7501;app=codex:state=idle\x1b");
  assert.equal(status.codexState, "blocked");
  feed("\\");
  assert.equal(status.codexState, "idle");
  feed("\x1b]7501;id=worker:state=working:progress=0:title=V29ya2Vy\x07");
  assert.equal(status.codexState, "idle");
  assert.equal(status.observation.program?.state, "working");
  assert.equal(status.observation.program?.progress, 0);
  assert.equal(status.observation.program?.message, "Worker");
  feed("\x1b]7501;id=worker:state=clear\x07");
  const message = Buffer.from("  \u202e等待工具  ").toString("base64");
  feed("\x1b]7501;app=claude-code:state=working\x07\x1b]7501;id=child:kind=question:state=blocked\x07");
  assert.equal(status.codexState, undefined);
  assert.equal(status.records.descendants()[0]?.app, "claude-code");
  assert.equal(status.observation.program?.kind, "question");
  feed("\x1b]7501;id=child:state=blocked:kind=question:progress=42:msg=" + message + "\x1b\\");
  assert.equal(status.observation.program?.progress, 42);
  assert.equal(status.observation.program?.message, "等待工具");
  feed("\x1b]7501;id=child/sub:state=working\x07\x1b]7501;id=child:state=clear\x07");
  assert.deepEqual(status.records.descendants(), []);
  assert.equal(status.observation.program?.state, "working");
  assert.equal(status.observation.program?.progress, undefined);
  assert.equal(status.observation.program?.message, undefined);
  feed("\x1b]133;C\x07\x1b]133;D;7\x1b[0m");
  assert.deepEqual(status.observation.command, { state: "running" });
  feed("\x1b]133;D;13\x1b\\");
  assert.deepEqual(status.observation.command, { state: "finished", exit_code: 13 });
  assert.equal(status.observation.program, undefined);
  feed("\x1b]7501;app=claude-code:state=blocked:kind=auth\x07\x1b]133;A;id=test\x07");
  assert.equal(status.observation.program, undefined);
  feed("\x1b]7501;state=done\x07\x1b]133;A\x07");
  assert.equal(status.records.root()?.state, "done");
  feed("\x1b]7501;id=failed-child:state=error\x07\x1b]133;C\x07");
  assert.equal(status.observation.program, undefined);
  assert.deepEqual(status.records.descendants(), []);
  feed("\x1b]7501;state=done\x07");
  feed("\x1bc");
  assert.equal(status.records.root(), undefined);
  feed("\x1b]133;D;19\x07\x1b]7501;state=done\x07");
  feed("\x1b]133;A\x07\x1b]133;B\x07styled row\x1b]133;C\x07");
  assert.deepEqual(status.observation.command, { state: "finished", exit_code: 19 });
  feed("\x1b]133;D;0\x1b");
  feed("\\");
  assert.deepEqual(status.observation.command, { state: "finished", exit_code: 19 });
  assert.equal(status.observation.program?.state, "done");
  feed("\x1b]133;B\x07\x1b]133;C\x07real command output");
  assert.deepEqual(status.observation.command, { state: "running" });
  assert.equal(status.observation.program, undefined);
  feed("\x1b]7501;state=working\x07\x1b]133;B\x07\x1b]133;C\x07\x1b]133;D;0\x07");
  assert.equal(status.observation.program?.state, "working");
  assert.deepEqual(status.observation.command, { state: "running" });
  feed("\x1b]7501;state=clear\x07");
  assert.equal(status.observation.program, undefined);
  feed("\x1b]7501;?\x1b");
  assert.deepEqual(replies, []);
  feed("\\ordinary");
  feed("\x1b]7501;?:states=idle\x07\x1b]7501;?\x18\x1b]7501;?\x1b[0m");
  feed("\x1bPq7501;?\x07\x1b\\");
  assert.deepEqual(replies, [PROGRAM_STATUS_QUERY_REPLY]);
  feed("\x1b]7501;app=claude-code:state=blocked:kind=permission\x1b");
  assert.equal(status.observation.program, undefined);
  feed("[0m");
  assert.equal(status.observation.program?.kind, "permission");
  feed("\x1b]7501;state=clear\x18\x1b]133;A\x1a");
  assert.equal(status.observation.program?.kind, "permission");
  feed("\x1b]133;A;id=next\x1b[0m");
  assert.equal(status.observation.program, undefined);
  assert.deepEqual(replies, [PROGRAM_STATUS_QUERY_REPLY]);
  if (process.platform !== "win32") {
    feed("\x1b]7;file://remote.invalid/tmp/one%20two%25\x1b\\");
    assert.equal(status.observation.cwd, "/tmp/one two%");
    assert.equal(status.observation.cwd_local, false);
    feed("\x1b]7;file://localhost/tmp/one\n");
    feed("two%25\x1b\\");
    assert.equal(status.observation.cwd, "/tmp/one\ntwo%");
    assert.equal(status.observation.cwd_local, true);
    feed("\x1b]7;file:///tmp/one%20two%25\x07");
    assert.equal(status.observation.cwd_local, true);
    for (const path of ["https://example.test/dir", "file:///tmp/%00false", "file:///tmp/%FF"])
      feed("\x1b]7;" + path + "\x07");
    assert.equal(status.observation.cwd, "/tmp/one two%");
  }
});

test("OSC 133 提示符选项长度及状态清理与分片无关", () => {
  const marks = (payload: string) => "\x1b]133;" + payload;
  for (const end of ["\x07", "\x1b\\", "\x1b[0m"]) {
    for (const length of [511, 512, 513]) {
      const prompt = marks("A;id=" + "x".repeat(length - 5)) + end;
      for (const chunks of [[prompt], Array.from(prompt)]) {
        const status = new TerminalStatus("/original");
        const feed = (chunk: string) => status.write(chunk, () => assert.fail("提示符不应应答"));
        feed(marks("C") + "\x07\x1b]7501;state=blocked:kind=permission:app=claude-code\x07");
        for (const chunk of chunks) feed(chunk);
        if (length === 513) {
          assert.equal(status.observation.program?.kind, "permission");
          assert.deepEqual(status.observation.command, { state: "running" });
          feed(marks("A") + "\x07");
        }
        assert.equal(status.observation.program, undefined);
        assert.deepEqual(status.observation.command, { state: "finished", exit_code: null });
      }
    }
  }
});

test("OSC 7501 已报告的结果保留到下一条命令，原始空闲信号仍可读", () => {
  for (const result of ["done", "error"]) {
    const status = new TerminalStatus("/original");
    const feed = (chunk: string) => status.write(chunk, () => assert.fail("状态报告不能写入终端"));
    feed("\x1b]7501;app=codex:state=" + result + ":msg=UmVzdWx0\x07");
    feed("\x1b]7501;state=idle:app=codex\x07\x1b]7501;state=idle\x07");
    assert.equal(status.codexState, "idle");
    assert.equal(status.observation.program?.state, result);
    assert.equal(status.observation.program?.message, "Result");
    feed("\x1b]7501;id=child:state=blocked:kind=question\x07");
    assert.equal(status.observation.program?.kind, "question");
    feed("\x1b]133;D;0\x07\x1b]133;A\x07");
    assert.equal(status.codexState, undefined);
    assert.equal(status.observation.program?.state, result);
    feed("\x1b]133;C\x07");
    assert.equal(status.observation.program, undefined);
    feed("\x1b]7501;state=" + result + "\x07\x1b]7501;state=idle\x07\x1b]133;A\x07");
    feed("\x1b]7501;state=clear\x07");
    assert.equal(status.observation.program, undefined);
    feed("\x1b]7501;state=" + result + "\x07\x1b]7501;state=idle\x07\x1b]133;A\x07");
    feed("\x1b]7501;state=idle\x07");
    assert.equal(status.observation.program?.state, "idle");
  }
});

test("OpenCode 的 OSC 7501 会话记录不覆盖当前终端", () => {
  const status = new TerminalStatus("/original");
  const report = (body: string) => status.write("\x1b]7501;" + body + "\x1b\\",
    () => assert.fail("状态报告不能写入终端"));
  report("id=ses_peer:app=opencode:state=blocked:kind=permission");
  assert.equal(status.observation.program, undefined);
  report("app=opencode:state=working:progress=23");
  for (let index = 0; index < 260; index++)
    report("id=ses_peer_" + index + ":state=blocked:kind=permission");
  assert.equal(status.observation.program?.state, "working");
  assert.equal(status.observation.program?.kind, undefined);
  assert.equal(status.observation.program?.progress, 23);
  assert.equal(status.observation.program?.children, 0);
  report("state=idle");
  report("id=ses_peer:state=blocked:kind=question");
  assert.equal(status.observation.program?.state, "idle");
  report("state=blocked:kind=question:app=opencode");
  assert.equal(status.observation.program?.kind, "question");
  status.write("\x1b]133;A\x07", () => assert.fail("提示符不能写入终端"));
  report("state=working:app=claude-code");
  report("id=child:state=blocked:kind=permission");
  assert.equal(status.observation.program?.kind, "permission");
  assert.equal(status.observation.program?.children, 1);
});

test("Windows OSC 7 保留远端路径并区分本机驱动器与启动共享目录", () => {
  const launch = "\\\\server\\share";
  const check = (uri: string, cwd: string, cwd_local: boolean) =>
    assert.deepEqual(parseTerminalCwd(uri, "win32", launch), {cwd, cwd_local});
  check("file:///C:/test%20dir", "C:\\test dir", true);
  check("file://SERVER/share/test", "\\\\server\\share\\test", true);
  check("file:////server/share/test", "\\\\server\\share\\test", true);
  check("file://remote.invalid/home/user%25", "/home/user%", false);
  check("file://other.invalid/C:/work", "C:\\work", false);
  check("file://localhost/home/user", "/home/user", false);
  check("file:///tmp/one%0Atwo", "/tmp/one\ntwo", false);
  assert.equal(parseTerminalCwd("file:///C:/bad%0Apath", "win32", launch), undefined);
  assert.equal(parseTerminalCwd("file://remote.invalid/tmp/%00bad", "win32", launch), undefined);
});

test("OSC 7 与终端解析器同步处理后续控制序列及取消", async () => {
  const uri = process.platform === "win32" ? "file:///C:/new%20%25" : "file:///tmp/new%20%25";
  const directory = process.platform === "win32" ? "C:\\new %" : "/tmp/new %";
  const report = "\x1b]7;" + uri;
  const cases: { chunks: string[]; applied: boolean }[] = [
    { chunks: [report + "\x07"], applied: true },
    { chunks: [report + "\x1b", "\\"], applied: true },
    { chunks: [report + "\x1b", "[0m"], applied: true },
    { chunks: [report + "\x1b]133;A\x07"], applied: true },
    { chunks: [report, "\x9c"], applied: true },
    { chunks: ["\x9d", "7;" + uri + "\x9c"], applied: true },
    { chunks: [report + "\x18\x1b[0m"], applied: false },
    { chunks: [report + "\x1a\x1b[0m"], applied: false },
    { chunks: ["\x9d7;" + uri + "\x18"], applied: false },
    { chunks: ["\x1b]0;" + "x".repeat(4200) + report + "\x07"], applied: true },
    { chunks: ["\x1b]0;" + "x".repeat(4200) + "\x1b", report.slice(1) + "\x07"], applied: true },
    { chunks: ["\x1bPqdata", report + "\x07"], applied: true },
    { chunks: ["\x1b_data", "\x9d7;" + uri + "\x9c"], applied: true },
    { chunks: ["\x1b^data\x1b", "\\", report + "\x07"], applied: true },
  ];
  for (const { chunks, applied } of cases) {
    const status = new TerminalStatus("/original");
    const screen = new headless.Terminal({ allowProposedApi: true });
    const received: string[] = [];
    screen.parser.registerOscHandler(7, body => {
      received.push(body);
      return true;
    });
    try {
      for (const chunk of chunks) {
        status.write(chunk, () => assert.fail("目录报告不能向输入端写入"));
        await new Promise<void>(resolve => screen.write(chunk, resolve));
      }
      assert.deepEqual(received, applied ? [uri] : []);
      assert.equal(status.observation.cwd, applied ? directory : "/original");
      assert.equal(status.observation.cwd_local, applied ? true : undefined);
    } finally {
      screen.dispose();
    }
  }
});

test("超限控制串之后的有效查询和提示符重新进入实时解析", () => {
  const status = new TerminalStatus("/original");
  const replies: string[] = [];
  const feed = (chunk: string) => status.write(chunk, reply => replies.push(reply));
  feed("\x1b]133;C\x07\x1b]7501;app=codex:state=working\x07");
  feed("\x1b]7501;?" + " ".repeat(4200));
  assert.equal(status.observation.program?.state, "working");
  assert.deepEqual(replies, []);
  feed("\x1b");
  feed("]7501;?\x07\x1bPqdata\x07\x1b]133;A\x1b");
  feed("\\");
  assert.deepEqual(replies, [PROGRAM_STATUS_QUERY_REPLY]);
  assert.equal(status.observation.program, undefined);
  assert.deepEqual(status.observation.command, { state: "finished", exit_code: null });
});

test("ConPTY 优先使用随包版本，仅在子进程创建前回退一次", () => {
  const attempts: (boolean | undefined)[] = [];
  const engine = { pid: 1 };
  function start(platform: NodeJS.Platform, firstError?: Error, secondError?: Error) {
    attempts.length = 0;
    return spawnWithBundledConpty(useConptyDll => {
      attempts.push(useConptyDll);
      if (attempts.length === 1 && firstError) throw firstError;
      if (attempts.length === 2 && secondError) throw secondError;
      return engine;
    }, platform);
  }
  assert.equal(start("win32"), engine);
  assert.deepEqual(attempts, [true]);
  for (const failure of ["Cannot launch conpty", "Cannot find conpty.dll at C:\\app", "Failed to load conpty.dll, error: 126"]) {
    assert.equal(start("win32", new Error(failure)), engine);
    assert.deepEqual(attempts, [true, false]);
  }
  const systemError = new Error("Cannot launch conpty");
  assert.throws(() => start("win32", new Error("Cannot launch conpty"), systemError), error => error === systemError);
  assert.deepEqual(attempts, [true, false]);
  const processError = new Error("Cannot create process");
  assert.throws(() => start("win32", processError), error => error === processError);
  assert.deepEqual(attempts, [true]);
  assert.equal(start("darwin"), engine);
  assert.deepEqual(attempts, [undefined]);
});

test("原 PTY 连续两次在接回快照时失去控制端，离线输出和后续输入保持原序号",{timeout:30000},async()=>{
  const cwd=await realpath(await mkdtemp(path.join(os.tmpdir(),"hetu-repeated-attach-")));
  const identity={profile:cwd,record:path.join(cwd,"session.json")};
  const runtime={node:process.execPath,script:process.env.HETU_PTY_TEST_WORKER??fileURLToPath(new URL("../dist/agent-pty-host.cjs",import.meta.url))};
  const client=new PtyHostClient(identity,runtime);
  const events={onData(){},onExit(){},onDisconnect(){}};
  const engine=`
    const fs=require('node:fs');
    process.stdin.setRawMode(true);
    process.stdin.on('data',data=>process.stdout.write('输入'+data));
    process.stdout.write('就绪');
    let n=1;
    setInterval(()=>{
      if(!fs.existsSync('permit'+n))return;
      const current=n++;
      process.stdout.write('离线'+current,()=>fs.writeFileSync('sent'+current,''));
    },10);
  `;
  const wait=async(probe:()=>boolean|Promise<boolean>)=>{
    const deadline=Date.now()+5000;
    while(!await probe()){assert(Date.now()<deadline,client.replay);await delay(20);}
  };
  try{
    await client.startProcess({...events,binary:process.execPath,args:["-e",engine],cwd,env:process.env});
    await wait(()=>client.replay.includes("就绪"));
    const pid=client.pid,initial=client.replay,sequence=client.sequence;
    await client.detach();
    // 控制端在收到快照时直接退出，模拟没有 detach 回执的连接中断。
    const controller=`
      import {PtyHostClient} from ${JSON.stringify(new URL("../src/main/agent/pty-host-client.ts",import.meta.url).href)};
      const client=new PtyHostClient(${JSON.stringify(identity)},${JSON.stringify(runtime)});
      await client.attach({onData(){},onExit(){},onDisconnect(){},onAttach(){
        process.exit(client.pid===${pid}&&client.replay.endsWith(process.argv[1])?0:2);
      }});
      process.exit(3);
    `;
    for(const n of [1,2]){
      const lost=spawnSync(process.execPath,["--experimental-transform-types","--input-type=module","-e",controller,n===1?"就绪":"离线1"],{timeout:7000,encoding:"utf8"});
      assert.equal(lost.status,0,lost.stderr);
      await writeFile(path.join(cwd,"permit"+n),"");
      await wait(async()=> (await readdir(cwd)).includes("sent"+n));
    }
    assert(await client.attach(events));assert.equal(client.pid,pid);
    await wait(()=>client.replay.endsWith("离线2"));
    assert(client.sequence>=sequence+2);
    const before=client.sequence;
    await client.write("x");await wait(()=>client.replay.endsWith("输入x"));
    assert(client.sequence>before);
    assert.equal(client.replay,initial+"离线1离线2输入x");
    assert.equal(client.outputEnd,client.replay.length);
  }finally{
    if(!client.connected)await client.attach(events);
    await client.close();
  }
});

test("original PTY answers OSC 7501 once without a controller and preserves live observations on reattach", async () => {
  const cwd = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-pty-osc-")));
  const directory = path.join(cwd, "目录 %");
  await mkdir(directory);
  const worker = process.env.HETU_PTY_TEST_WORKER ?? fileURLToPath(new URL("../dist/agent-pty-host.cjs", import.meta.url));
  const identity = { profile: cwd, record: path.join(cwd, "terminal-osc.json") };
  const runtime = { node: process.execPath, script: worker };
  const permit = path.join(cwd, "ready");
  const observed = path.join(cwd, "replies");
  const fixture = path.join(cwd, "engine.cjs");
  let exits = 0;
  const events = { onData() {}, onExit() { exits++; }, onDisconnect() {} };
  const wait = async (probe: () => boolean | Promise<boolean>) => {
    const until = Date.now() + 5000;
    while (!await probe()) {
      assert(Date.now() < until, "原 PTY 未收到预期状态");
      await delay(25);
    }
  };
  await writeFile(fixture, String.raw`
const fs = require("node:fs");
const [permit, replies, directory, directoryUri] = process.argv.slice(2);
process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
process.stdin.resume();
process.stdin.on("data", data => {
  if (data === "D") process.stdout.write("\x1b]133;D;9\x07\x1b]133;A\x07");
  else if (data === "M") process.stdout.write("\x1b]133;A\x07\x1b]133;B\x07app row\x1b]133;C\x07");
  else if (data === "E") process.stdout.write("\x1b]133;D;0\x1b\\app row complete");
  else if (data === "R") process.stdout.write("\x1b]7;file://remote.invalid/home/remote%20cwd\x07");
  else if (data === "L") process.stdout.write("\x1b]7;" + directoryUri + "\x07");
  else if (data === "O") process.stdout.write("\x1b]133;C\x07\x1b]7501;app=opencode:state=working:progress=23\x07" +
    "\x1b]7501;id=ses_peer:app=opencode:state=blocked:kind=permission\x1b\\peer status reported");
  else if (data === "Y") process.stdout.write("\x1b]133;A;id=" + "x".repeat(508) + "\x07long prompt reported");
  else if (data === "A") process.stdout.write("\x1bPqdiscarded\x1b]133;A\x07prompt reported");
  else if (data === "W") process.stdout.write("\x1b]7501;app=claude-code:state=working\x07working without shell marks");
  else if (data === "X") process.exit(0);
  else fs.appendFileSync(replies, data);
});
const timer = setInterval(() => {
  if (!fs.existsSync(permit)) return;
  clearInterval(timer);
  process.chdir(directory);
  process.stdout.write("\x1b]0;" + "x".repeat(4200) + "\x1b]7501;?\x1b");
  setTimeout(() => {
    process.stdout.write("\\\x1b]7;" + directoryUri + "\x1b[0m\x1b]133;C\x07");
    process.stdout.write("\x1b]7501;?\x1b[0m\x1b]7501;app=claude-code:state=blocked:kind=permission:progress=23:msg=V2FpdGluZyBmb3IgYXBwcm92YWw=\x1b");
    setTimeout(() => process.stdout.write("[0m"), 50);
  }, 50);
}, 20);
`);
  const first = new PtyHostClient(identity, runtime);
  const reopened = new PtyHostClient(identity, runtime);
  try {
    const args = [fixture, permit, observed, directory, pathToFileURL(directory).href];
    await first.startProcess({ binary: process.execPath, args, cwd, env: process.env, ...events });
    const pid = first.pid;
    assert.ok(pid);
    await first.detach();
    await writeFile(permit, "");
    await wait(async () => (await readFile(observed, "utf8").catch(() => "")) === PROGRAM_STATUS_QUERY_REPLY);
    assert.ok(await reopened.attach(events));
    assert.equal(reopened.pid, pid);
    await wait(() => reopened.observation?.program?.kind === "permission");
    const view = await reopened.read();
    assert.match(view.replay, /\x1b\]7501;\?\x1b\\/);
    assert.equal(view.observation?.program?.app, "claude-code");
    assert.equal(view.observation?.program?.progress, 23);
    assert.equal(view.observation?.program?.message, "Waiting for approval");
    assert.equal(view.observation?.cwd, directory);
    assert.equal(view.observation?.cwd_local, true);
    await reopened.write("R");
    await wait(() => reopened.observation?.cwd_local === false);
    assert.equal((await reopened.read()).observation?.cwd, "/home/remote cwd");
    await reopened.write("L");
    await wait(() => reopened.observation?.cwd_local === true);
    assert.equal((await reopened.read()).observation?.cwd, directory);
    const offline = new TerminalScreen();
    offline.write(view.replay, view.outputEnd);
    offline.dispose();
    await reopened.write("D");
    await wait(() => reopened.observation?.command?.state === "finished");
    assert.deepEqual(reopened.observation?.command, { state: "finished", exit_code: 9 });
    assert.equal(reopened.observation?.program, undefined);
    await reopened.write("M");
    await wait(async () => (await reopened.read()).replay.includes("app row\x1b]133;C\x07"));
    assert.deepEqual(reopened.observation?.command, { state: "finished", exit_code: 9 });
    await reopened.write("E");
    await wait(async () => (await reopened.read()).replay.includes("app row complete"));
    assert.deepEqual(reopened.observation?.command, { state: "finished", exit_code: 9 });
    await reopened.write("O");
    await wait(async () => (await reopened.read()).replay.includes("peer status reported"));
    const currentProgram = (await reopened.read()).observation?.program;
    assert.equal(currentProgram?.app, "opencode");
    assert.equal(currentProgram?.state, "working");
    assert.equal(currentProgram?.progress, 23);
    assert.equal(currentProgram?.children, 0);
    await reopened.write("Y");
    await wait(async () => (await reopened.read()).replay.includes("long prompt reported"));
    assert.deepEqual(reopened.observation?.program, currentProgram);
    assert.deepEqual(reopened.observation?.command, { state: "running" });
    await reopened.write("A");
    await wait(() => reopened.observation?.program === undefined);
    assert.deepEqual(reopened.observation?.command, { state: "finished", exit_code: null });
    assert.equal(await readFile(observed, "utf8"), PROGRAM_STATUS_QUERY_REPLY);
    await reopened.write("W");
    await wait(() => reopened.observation?.program?.state === "working");
    const beforeExit = await reopened.read();
    assert.equal(beforeExit.observation?.program?.app, "claude-code");
    await reopened.write("X");
    await wait(() => exits === 1 && !reopened.connected);
    assert.equal(reopened.observation, undefined);
    const afterExit = await reopened.read();
    assert.equal(afterExit.observation, undefined);
    assert.equal(afterExit.outputEnd, beforeExit.outputEnd);
    assert.ok(afterExit.replay.includes("working without shell marks"));
    assert.equal(await reopened.attach(events), false);
  } finally {
    if (!reopened.connected && !first.connected) await reopened.attach(events).catch(() => {});
    await Promise.allSettled([first.close(), reopened.close()]);
    await rm(cwd, { recursive: true, force: true });
  }
});

test("real zsh marks command exit and a changed working directory without replacing user startup", {
  skip: process.platform === "win32" || spawnSync("/bin/zsh", ["--version"]).status !== 0,
}, async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), "hetu-zsh-osc-"));
  const suffix = "目录 %\n制表\t控制\x07\x1b";
  const directory = path.join(profile, suffix);
  const userStartup = path.join(profile, ".zshrc");
  await mkdir(directory);
  await writeFile(userStartup, "export HETU_OSC_RC=loaded\nPROMPT='hetu> '\n");
  const launch = { binary: "/bin/zsh", env: { ...process.env, ZDOTDIR: profile } };
  const args = await prepareShellStartup(launch, profile);
  const terminal = new CodexTerminal();
  const wait = async (probe: () => boolean) => {
    const until = Date.now() + 5000;
    while (!probe()) {
      assert(Date.now() < until, JSON.stringify(terminal.observation));
      await delay(20);
    }
  };
  try {
    terminal.startProcess({ ...launch, args, cwd: profile, onData() {}, onExit() {} });
    await wait(() => terminal.replay.includes("hetu> "));
    const octal = Array.from(Buffer.from(suffix), byte => "\\" + byte.toString(8).padStart(3, "0")).join("");
    terminal.write("cd \"$(printf '" + octal + "')\"; printf 'rc=%s\\n' \"$HETU_OSC_RC\"; false\r");
    await wait(() => terminal.observation?.cwd === directory);
    assert.equal(terminal.observation?.cwd_local, true);
    assert.deepEqual(terminal.observation?.command, { state: "finished", exit_code: 1 });
    assert.match(terminal.replay, /rc=loaded/);
    const beforeInvalid = terminal.observation;
    terminal.write("printf '\\033]7;file:///invalid%%00directory\\007%s%s\\n' invalid- observed\r");
    await wait(() => terminal.replay.includes("invalid-observed"));
    assert.equal(terminal.observation?.cwd, beforeInvalid?.cwd);
    assert.equal(await readFile(userStartup, "utf8"), "export HETU_OSC_RC=loaded\nPROMPT='hetu> '\n");
  } finally {
    await terminal.close();
    await rm(profile, { recursive: true, force: true });
  }
});

for (const binary of new Set(["/bin/bash", process.env.HETU_TEST_BASH ?? "/bin/bash"])) {
  test(`真实 Bash (${binary}) 保留原提示符、退出状态和实时目录`, {
    skip: process.platform === "win32" || spawnSync(binary, ["--version"]).status !== 0,
  }, async () => {
    const profile = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-bash-osc-")));
    const directory = path.join(profile, "目录 %");
    const userStartup = path.join(profile, ".bashrc");
    const prompt = 'PS1="hetu-bash> "\n';
    const command = 'printf "user-prompt-status=%s\\n" "$?"';
    const version = spawnSync(binary, ["-c", 'printf "%s" "$BASH_VERSION"'], { encoding: "utf8" }).stdout;
    const supportsPromptArray = Number.parseFloat(version) >= 5.1;
    const configuredPrompt = supportsPromptArray
      ? `PROMPT_COMMAND=('${command}' 'printf "second-user-prompt\\n"')\n`
      : `PROMPT_COMMAND='${command}'\n`;
    const debug = `trap '[[ "$BASH_COMMAND" != false ]] || printf "user-debug-ran\\n"' DEBUG\n`;
    const startup = `export HETU_OSC_RC=loaded\nprintf 'user-bashrc-loaded\\n'\n${prompt}${configuredPrompt}${debug}`;
    const worker = process.env.HETU_PTY_TEST_WORKER ?? fileURLToPath(new URL("../dist/agent-pty-host.cjs", import.meta.url));
    const terminal = new PtyHostClient({ profile, record: path.join(profile, "shell-osc.json") }, { node: process.execPath, script: worker });
    const launch = { binary, env: { ...process.env, HOME: profile } };
    const args = await prepareShellStartup(launch, profile);
    async function waitFor(probe: () => boolean) {
      const deadline = Date.now() + 5000;
      while (!probe()) {
        assert(Date.now() < deadline, JSON.stringify(terminal.observation));
        await delay(20);
      }
    }

    try {
      await mkdir(directory);
      await writeFile(userStartup, startup);
      await terminal.startProcess({ ...launch, args, cwd: profile, onData() {}, onExit() {}, onDisconnect() {} });
      await waitFor(() => terminal.replay.includes("hetu-bash> "));
      assert.equal(terminal.observation?.command, undefined);
      await terminal.write("printf '\\033]7501;state=blocked:kind=permission:app=claude-code\\007'; read -r probe; cd '目录 %'; printf 'rc=%s\\n' \"$HETU_OSC_RC\"; false\r");
      await waitFor(() => terminal.observation?.program?.kind === "permission");
      assert.equal(terminal.observation?.command?.state, "running");
      await terminal.write("ready\r");
      await waitFor(() => terminal.observation?.cwd === directory && terminal.replay.includes("user-prompt-status=1"));
      assert.deepEqual(terminal.observation?.command, { state: "finished", exit_code: 1 });
      assert.equal(terminal.observation?.program, undefined);
      assert.match(terminal.replay, /rc=loaded/);
      assert.match(terminal.replay, /user-debug-ran/);
      if (supportsPromptArray) assert.equal(terminal.replay.split("second-user-prompt").length - 1, 2);
      assert.equal(terminal.replay.split("\x1b]133;C\x07").length - 1, 1);
      assert.equal(terminal.replay.split("\x1b]133;D;1\x07").length - 1, 1);
      assert.equal(terminal.replay.split("user-bashrc-loaded").length - 1, 1);
      assert.equal(await readFile(userStartup, "utf8"), startup);
    } finally {
      await terminal.close();
      await rm(profile, { recursive: true, force: true });
    }
  });
}

test("PowerShell 分屏继承实时目录，Windows 使用默认终端和共享目录", {
  skip: process.platform === "win32" ? !process.env.HETU_TEST_UNC : !process.env.HETU_TEST_PWSH,
  timeout: 45000,
}, async () => {
  const profile = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-power-shell-split-")));
  const worker = process.env.HETU_PTY_TEST_WORKER ?? fileURLToPath(new URL("../dist/agent-pty-host.cjs", import.meta.url));
  const windows = process.platform === "win32";
  const share = windows ? process.env.HETU_TEST_UNC! : profile;
  const directory = path.join(share, "目录 100% " + randomUUID());
  const savedShell = process.env.HETU_SHELL_BIN;
  const savedTarget = process.env.HETU_TEST_SPLIT_CWD;
  const launch = { client: "shell", surface: "tui" } as const;
  const work = { workspace_id: "ws-shell-split", kind: "novel", object_id: "novel-shell-split" } as const;
  const screens = new Map<string, headless.Terminal>();
  const terminals: ProcessSession[] = [];
  let terminalInputError: unknown;
  const sessions = new AgentSessions({
    profile, ptyHostScript: worker, machineNodeBinary: process.execPath,
    emit(event) {
      if (event.type === "terminal") screens.get(event.session_id)?.write(event.data);
    },
  });
  async function openShell(cwd?: string) {
    const terminal = await sessions.create(work, "tui", launch, cwd);
    assert(terminal instanceof ProcessSession);
    terminals.push(terminal);
    const screen = new headless.Terminal({ cols: 120, rows: 35, allowProposedApi: true });
    screens.set(terminal.snapshot(false).session_id!, screen);
    screen.onData(data => {
      const snapshot = terminal.snapshot(false);
      if (snapshot.terminal_connected && snapshot.generation !== undefined)
        void terminal.terminalInput(data, snapshot.generation).catch(error => { terminalInputError = error; });
    });
    await terminal.start();
    return terminal;
  }
  async function waitForDirectory(terminal: ProcessSession, cwd?: string) {
    const until = Date.now() + 10000;
    while (true) {
      if (terminalInputError) throw terminalInputError;
      const observation = terminal.snapshot(false).terminal_observation;
      if (observation?.cwd_local && observation.cwd && (!cwd || await realpath(observation.cwd) === cwd)) return observation;
      assert(Date.now() < until, `终端没有报告预期目录 ${cwd ?? "(初始本机目录)"}\n${JSON.stringify(terminal.snapshot().terminal_replay?.slice(-1200))}`);
      await delay(25);
    }
  }

  if (windows) delete process.env.HETU_SHELL_BIN;
  else process.env.HETU_SHELL_BIN = process.env.HETU_TEST_PWSH;
  process.env.HETU_TEST_SPLIT_CWD = directory;
  try {
    if (windows) assert.match(share, /^\\\\[^\\]+\\[^\\]+$/);
    const engine = await resolveEngine("shell");
    assert.match(path.basename(engine.binary), /^(?:pwsh|powershell)(?:\.exe)?$/i);
    await mkdir(directory);
    const expected = await realpath(directory);
    const source = await openShell();
    await waitForDirectory(source);
    const { session_id, generation } = source.snapshot(false);
    assert(session_id && generation !== undefined);
    const command = "Set-Location -LiteralPath $env:HETU_TEST_SPLIT_CWD";
    await source.terminalInput(command, generation);
    const inputDeadline = Date.now() + 10000;
    while (!source.snapshot().terminal_replay?.includes("$env:HETU_TEST_SPLIT_CWD")) {
      assert(Date.now() < inputDeadline, "PowerShell 没有显示完整的目录命令");
      await delay(25);
    }
    await source.terminalInput("\r", generation);
    await waitForDirectory(source, expected);
    await assert.rejects(sessions.shellSplitDirectory(work, { session_id, generation: generation + 1 }), /原终端已变化/);
    await assert.rejects(sessions.shellSplitDirectory({ ...work, object_id: "other" }, { session_id, generation }), /原终端不在当前工作区/);
    const splitDirectory = await sessions.shellSplitDirectory(work, { session_id, generation });
    assert.equal(splitDirectory, expected);
    const split = await openShell(splitDirectory);
    await waitForDirectory(split, expected);
    assert.deepEqual(split.snapshot(false).work_ref, work);
    assert.equal(source.snapshot(false).generation, generation);
  } finally {
    if (savedShell === undefined) delete process.env.HETU_SHELL_BIN;
    else process.env.HETU_SHELL_BIN = savedShell;
    if (savedTarget === undefined) delete process.env.HETU_TEST_SPLIT_CWD;
    else process.env.HETU_TEST_SPLIT_CWD = savedTarget;
    screens.forEach(screen => screen.dispose());
    try { await Promise.all(terminals.map(terminal => terminal.stop())); }
    finally {
      await rm(directory, { force: true, recursive: true });
      await rm(profile, { force: true, recursive: true });
    }
  }
});

const shellFixtures = [
  { name: "Fish", binary: process.env.HETU_TEST_FISH, prompt: "hetu-fish> ",
    failure: "cd '目录 %'; false", success: "true" },
  { name: "PowerShell", binary: process.env.HETU_TEST_PWSH,
    prompt: "hetu-pwsh> ", failure: "Set-Location -LiteralPath '目录 %'; Write-Error 'fixture failure'", success: "$null = 1" },
];

for (const { name, binary, prompt, failure, success } of shellFixtures) {
  test(`真实 ${name} 报告命令与目录并保留用户提示符`, {
    skip: !binary || (name === "Fish" && process.platform === "win32"),
    timeout: 30000,
  }, async () => {
    assert(binary);
    const profile = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-shell-osc-")));
    const config = path.join(profile, "config");
    const directory = path.join(profile, "目录 %");
    const worker = process.env.HETU_PTY_TEST_WORKER ?? fileURLToPath(new URL("../dist/agent-pty-host.cjs", import.meta.url));
    const terminal = new PtyHostClient({ profile, record: path.join(profile, "shell-osc.json") }, { node: process.execPath, script: worker });
    const screen = new headless.Terminal({ cols: 120, rows: 35, allowProposedApi: true });
    let responseError: unknown;
    const responses = screen.onData(data => {
      if (terminal.connected) void terminal.write(data).catch(error => { responseError = error; });
    });
    const env = { ...process.env, HOME: profile, USERPROFILE: profile, XDG_CONFIG_HOME: config, XDG_DATA_HOME: path.join(profile, "data"),
      XDG_STATE_HOME: path.join(profile, "state"), POWERSHELL_TELEMETRY_OPTOUT: "1", POWERSHELL_UPDATECHECK: "Off" };
    const launch = { binary, env };
    async function waitFor(probe: () => boolean) {
      const deadline = Date.now() + 7000;
      while (!probe()) {
        if (responseError) throw responseError;
        if (Date.now() >= deadline)
          assert.fail(JSON.stringify({ observation: terminal.observation, output: terminal.replay.slice(-4000) }));
        await delay(20);
      }
    }

    try {
      await mkdir(directory);
      const args = await prepareShellStartup(launch, profile);
      if (name === "Fish") {
        await mkdir(path.join(config, "fish"), { recursive: true });
        await writeFile(path.join(config, "fish/config.fish"), `function fish_prompt; printf '%s' '${prompt}'; end\n`);
      } else if (process.platform === "win32") {
        // Windows resolves the Documents known folder independently of USERPROFILE.
        const startup = Buffer.from(args.at(-1)!, "base64").toString("utf16le");
        args[args.length - 1] = Buffer.from("function prompt { '" + prompt + "' }\n" + startup, "utf16le").toString("base64");
        args.unshift("-NoProfile");
      } else {
        // Ask this engine for the current host profile in the isolated account.
        const probe = spawnSync(binary, ["-NoLogo", "-NoProfile", "-Command", "$PROFILE.CurrentUserCurrentHost"], {
          cwd: profile, env, encoding: "utf8", timeout: 5000,
        });
        assert.equal(probe.status, 0, probe.stderr);
        const userProfile = probe.stdout.trim();
        assert(userProfile.startsWith(profile + path.sep));
        await mkdir(path.dirname(userProfile), { recursive: true });
        await writeFile(userProfile, `function prompt { '${prompt}' }\n`);
      }
      await terminal.startProcess({ ...launch, args, cwd: profile,
        onAttach() { screen.write(terminal.replay); },
        onData(data) { screen.write(data); }, onExit() {}, onDisconnect() {} });
      await waitFor(() => terminal.replay.includes(prompt));
      await terminal.write(failure + "\r");
      await waitFor(() => terminal.observation?.cwd === directory && terminal.observation.command?.state === "finished");
      assert.deepEqual(terminal.observation?.command, { state: "finished", exit_code: 1 });
      assert.match(terminal.replay, /\x1b\]133;C(?:;|\x07|\x1b\\)/);
      await terminal.write(success + "\r");
      await waitFor(() => terminal.observation?.command?.exit_code === 0);
      if (name === "Fish") {
        assert.equal([...terminal.replay.matchAll(/\x1b\]133;C(?:;|\x07|\x1b\\)/g)].length, 2);
        assert.equal([...terminal.replay.matchAll(/\x1b\]133;D;[01](?:;|\x07|\x1b\\)/g)].length, 2);
      }
    } finally {
      responses.dispose();
      screen.dispose();
      await terminal.close();
      await rm(profile, { recursive: true, force: true });
    }
  });
}
