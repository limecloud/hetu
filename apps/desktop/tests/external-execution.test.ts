import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,readFile,writeFile,symlink,open,link,realpath,readdir,rm,copyFile,rename,cp} from "node:fs/promises";
import {existsSync} from "node:fs";
import {fork,spawnSync} from "node:child_process";
import {once} from "node:events";
import {fileURLToPath} from "node:url";
import {AgentSessions} from "../src/main/agent/session-manager.ts";
import {codexDesktopIdentity} from "../src/main/agent/codex-desktop-worker.ts";
import {DatabaseSync} from "node:sqlite";
import os from "node:os";
import path from "node:path";
import {SessionMachine} from "../src/main/agent/agent-machine-service.ts";
import {readMachineRecord} from "../src/main/agent/machine-record.ts";
import {ProcessSession} from "../src/main/agent/process-session.ts";
import {ExternalAgentSession} from "../src/main/agent/external-agent-session.ts";
import {ExternalExecutionJournal} from "../src/main/external-execution.ts";
import {acp,acpEffort} from "./fixtures/external-protocol-fixture.ts";
import {TerminalWriteQueue} from "../src/renderer/external-terminal-write-queue.ts";
import {readSessionToolReceipts} from "../src/main/agent/session-tool-receipts.ts";
import {recordPath,atomicJson} from "../src/main/agent/session-storage.ts";
import {SessionLease} from "../src/main/agent/session-lease.ts";
import {createHash,randomUUID} from "node:crypto";
import {prepareCodexModelEngine} from "./fixtures/codex-model-engine.ts";
import type {CrewMessage} from "../src/shared/crew.ts";
import {readOpenCodeCrewPrompt} from "../src/main/agent/opencode-crew-history.ts";
import {machineRuntimeActivity,reclaimMachineRuntimes,terminalReleases} from "../src/main/agent/machine-runtime-recovery.ts";
import {ptyEndpointPath,readPtyEndpoint} from "../src/main/agent/pty-host-protocol.ts";
import {crewDirectory,crewNoteFile} from "../src/main/agent/crew-mailbox-store.ts";

test("无窗口宿主须收到启动许可并持有自己的租约", async () => {
 const dir = await mkdtemp(path.join(os.tmpdir(), "hetu-broker-start-"));
 try {
  const service = path.resolve(import.meta.dirname, "../dist/agent-machine-service.mjs");
  const env = {
   ...process.env,
   HETU_AGENT_SERVICE: "1",
   HETU_AGENT_SERVICE_DIR: dir,
   HETU_AGENT_PROFILE: path.join(dir, "profile"),
   HETU_AGENT_BIN_DIR: dir,
   HETU_AGENT_CLIENT: "generic",
   HETU_AGENT_SERVICE_INSTANCE: randomUUID(),
  };
  const lease = path.join(dir, "lease.json");
  const other = {pid: process.pid, instance: randomUUID()};
  await atomicJson(lease, other);
  const run = (input: string) => spawnSync(process.execPath, [service], {
   input, env, encoding: "utf8", timeout: 5000,
  });
  const withoutPermission = run("");
  assert.equal(withoutPermission.status, 0, withoutPermission.stderr);
  const wrongOwner = run("1");
  assert.equal(wrongOwner.status, 1, wrongOwner.stderr);
  assert.match(wrongOwner.stderr, /原宿主租约已变化/);
  assert.deepEqual(JSON.parse(await readFile(lease, "utf8")), other);
  assert.deepEqual(await readdir(dir), ["lease.json"]);
 } finally { await rm(dir, {recursive: true}); }
});

test("无窗口运行时在并发使用前持久撤销空闲证明，全部结清后恢复", async () => {
 const dir = await mkdtemp(path.join(os.tmpdir(), "hetu-broker-activity-"));
 const receipt = () => readFile(path.join(dir, "broker-owner.json"), "utf8").then(JSON.parse);
 let quiescent = true;
 const activity = machineRuntimeActivity(dir, async () => quiescent ? [] : undefined);
 const running = Promise.withResolvers<void>();
 try {
  await activity.run(async () => {});
  assert.equal((await receipt()).idle, true);
  const pending = activity.run(() => running.promise);
  await activity.run(async () => { assert.equal((await receipt()).idle, false); });
  assert.equal((await receipt()).idle, false);
  quiescent = false;
  running.resolve();
  await pending;
  assert.equal((await receipt()).idle, false);
  quiescent = true;
  await activity.run(async () => {});
  assert.deepEqual(await receipt(), {version: 1, pid: process.pid, idle: true});
  await activity.drain();
  await assert.rejects(activity.run(async () => {}), /正在退出/);
 } finally { running.resolve(); await activity.drain(); await rm(dir, {recursive: true}); }
});

test("原宿主已退出且每个受管终端均已释放后才回收运行时", async () => {
 const dir = await mkdtemp(path.join(os.tmpdir(), "hetu-broker-reclaim-"));
 const dead = spawnSync(process.execPath, ["-e", ""]).pid;
 assert(dead >= 2);
 const stage = async (record?: object) => {
  const name = "runtime-" + randomUUID();
  await mkdir(path.join(dir, name));
  if (record) await atomicJson(path.join(dir, name, "broker-owner.json"), record);
  return name;
 };
 try {
  const idle = await stage({version: 1, pid: dead, idle: true});
  const active = await stage({version: 1, pid: process.pid, idle: true});
  const unknown = await stage({version: 1, pid: dead, idle: false});
  const releaseIds = ["a".repeat(64), "b".repeat(64)];
  const terminals = await stage({version: 1, pid: dead, idle: false, terminals: releaseIds});
  const released = path.join(dir, terminals, "pty-released");
  await atomicJson(path.join(released, releaseIds[0]), true);
  const untracked = await stage();
  const current = await stage({version: 1, pid: dead, idle: true});
  await mkdir(path.join(dir, "profile"));
  await reclaimMachineRuntimes(dir, current);
  const kept = await readdir(dir);
  assert(!kept.includes(idle));
  assert.deepEqual(kept.sort(), [active, unknown, terminals, untracked, current, "profile"].sort());
  await atomicJson(path.join(released, releaseIds[1]), true);
  await reclaimMachineRuntimes(dir, current);
  assert.equal((await readdir(dir)).includes(terminals), process.platform === "win32");
 } finally { await rm(dir, {recursive: true}); }
});

test("仅从当前租约和终端端点记录本次机器运行时的使用者", async () => {
 const profile = await mkdtemp(path.join(os.tmpdir(), "hetu-broker-terminals-"));
 const record = recordPath(profile);
 const lease = new SessionLease(profile, record + ":pty");
 const unrelated = new SessionLease(profile, "other-execution");
 const name = "runtime-" + randomUUID();
 const id = "a".repeat(64);
 try {
  const endpoint = ptyEndpointPath({profile, record});
  await atomicJson(endpoint, {version: 1, port: 1234, secret: "b".repeat(64), hostPid: process.pid,
    enginePid: process.pid, runtimeRelease: {name, id}});
  assert.equal(await terminalReleases(profile, name, [record]), undefined);
  await lease.acquire();
  assert.deepEqual(await terminalReleases(profile, name, [record]), [id]);
  assert.deepEqual(await terminalReleases(profile, "runtime-" + randomUUID(), [record]), []);
  const structured=record+":structured-desktop",host=new SessionLease(profile,structured);
  const otherId="c".repeat(64);
  await atomicJson(ptyEndpointPath({profile,record:structured}),{version:1,port:1235,secret:"d".repeat(64),hostPid:process.pid,runtimeRelease:{name,id:otherId}});
  assert.equal(await terminalReleases(profile,name,[record,structured]),undefined);
  await host.acquire();
  try {
   assert.deepEqual(await terminalReleases(profile,name,[record,structured]),[id,otherId]);
   assert.equal(await terminalReleases(profile,name,[record]),undefined);
  } finally { await host.release(); }
  await unrelated.acquire();
  assert.equal(await terminalReleases(profile, name, [record]), undefined);
 } finally {
  await unrelated.release();
  await lease.release();
  await rm(profile, {recursive: true});
 }
});

test("OpenCode Crew 只按原目录、线程、完整输入及原生结束记录恢复", async () => {
 const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-opencode-crew-history-")));
 const file = path.join(directory, "opencode.db");
 const database = new DatabaseSync(file);
 const input = "核对原章节。\n河图 Crew 投递标识 acp-turn-fixed";
 const digest = (text: string) => createHash("sha256").update(text).digest("hex");
 try {
  database.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, data TEXT);
  `);
  database.prepare("INSERT INTO session_v2 VALUES (?, ?)").run("session-original", directory);
  database.prepare("INSERT INTO session_v2 VALUES (?, ?)").run("session-other", directory);
  const insert = database.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?)");
  const add = (seq: number, type: string, data: object, session = "session-original") =>
    insert.run(session + ":" + seq, session, type, seq, JSON.stringify(data));
  const read = (text = input, session = "session-original", cwd = directory) =>
    readOpenCodeCrewPrompt(file, cwd, session, digest(text));
  const reply = { finish: "stop", time: { completed: 2000 },
    content: [{ type: "text", text: '{"outcome":"succeeded","summary":"核对完成"}' }] };
  add(1, "user", { text: input });
  add(2, "assistant", reply);
  add(3, "idle", { outcome: "succeeded" }, "session-other");
  assert.deepEqual(await read(), {});
  assert.equal(await read(input + "附加内容"), undefined);
  assert.equal(await read(input, "session-other"), undefined);
  assert.equal(await read(input, "session-original", path.dirname(directory)), undefined);
  add(3, "idle", { outcome: "succeeded" });
  assert.deepEqual(await read(), { completed: true, report: {
    item_id: "session-original:2", outcome: "succeeded", summary: "核对完成",
  } });
  assert.deepEqual(await read(), await read());
  add(4, "user", { text: "另一个任务" });
  add(5, "user", { text: "紧接着的新任务" });
  add(6, "assistant", reply);
  add(7, "idle", { outcome: "succeeded" });
  assert.deepEqual(await read("另一个任务"), {});
  add(8, "user", { text: input });
  assert.equal(await read(), undefined);
 } finally { database.close(); }
});

test("无窗口 Crew 复用本作品派发、送达、分页与原键账本", {skip: process.platform === "win32", timeout: 30000}, async () => {
 const folder = await mkdtemp(path.join(os.tmpdir(), "hetu-machine-crew-"));
 const profile = path.join(folder, "profile");
 const engine = await prepareCodexModelEngine(folder);
 const control = path.join(folder, "control.json");
 const fixtureState = {unique_native_thread: true, persist_native_turns: true};
 await atomicJson(control, fixtureState);
 const previous = process.env.HETU_CODEX_BIN;
 process.env.HETU_CODEX_BIN = engine.binary;
 const {SessionMachine: BundledMachine} = await import("../dist/agent-machine-service.mjs");
 const options = {profile, bin: path.join(root, "target/debug"), directory: folder, client: "generic"};
 let machine = new BundledMachine(options);
 const work_ref = {workspace_id: "workspace_10000000-0000-4000-8000-000000000001", kind: "novel", object_id: "novel-crew"};
 const start = async (label: string) => {
  const created = await machine.request({method: "create", work_ref, launch: {client: "codex", surface: "gui"}, operation_key: "create-" + label});
  const {session_id, thread_id, generation} = await machine.request({method: "start", session_id: created.session_id, operation_key: "start-" + label});
  return {session_id, thread_id, generation};
 };
 try {
  const coordinator = await start("coordinator");
  const worker = await start("worker");
  const scope = {...coordinator, work_ref};
  const deck = await machine.request({method: "crew_view", ...scope});
  assert.equal(deck.workers[0].session_id, worker.session_id);
  const dispatch = {method: "crew_dispatch", ...scope, worker, operation_key: "crew-native-once", title: "任务", task: "核对固定章节"};
  const read = {method: "crew_operation", ...scope, operation_key: dispatch.operation_key};
  await assert.rejects(machine.request({...dispatch, work_ref: {...work_ref, object_id: "other"}}), /不属于/);
  await assert.rejects(machine.request({...dispatch, worker: {...worker, generation: worker.generation + 1}}), /输入权已变化/);
  const first = await machine.request(dispatch);
  assert.equal(first.state, "running");
  await assert.rejects(machine.request({ ...read, method: "crew_release" }), /无法核对原派发的执行资源/);
  assert.deepEqual((await machine.request(dispatch)).assignment, first.assignment);
  assert.deepEqual((await machine.request(read)).assignment, first.assignment);
  await assert.rejects(machine.request({...read, ...worker}), /不属于当前协调会话/);
  await assert.rejects(machine.request({...dispatch, title: "不同任务"}), /另一项任务/);
  const native = (await readFile(engine.wire, "utf8")).trim().split("\n").map(row => JSON.parse(row));
  const turns = native.filter(row => row.method === "turn/start");
  assert.equal(turns.length, 1);
  assert.equal(turns[0].threadId, worker.thread_id);
  const inbox = { method: "crew_messages", ...scope };
  assert.deepEqual(await machine.request(inbox), { messages: [], next_before: null });
  const finish = (summary: string) => atomicJson(control, {
   ...fixtureState,
   action: "complete", action_thread_id: worker.thread_id, crew_steer: true,
   answer_phase: "final_answer", answer_text: JSON.stringify({ outcome: "succeeded", summary }),
  });
  const waitForInbox = async (query: typeof inbox, ready: (messages: CrewMessage[]) => boolean) => {
   for (let attempt = 0; attempt < 100; ++attempt) {
    const page = await machine.request(query);
    if (ready(page.messages)) return page.messages as CrewMessage[];
    await new Promise(resolve => setTimeout(resolve, 25));
   }
   throw Error("原收件线程未确认消息送达");
  };
  const accepted = (count: number) => (messages: CrewMessage[]) =>
   messages.length === count && messages.every(message => message.delivery === "accepted");
  await finish("第一次核对完成");
  await waitForInbox(inbox, accepted(1));
  await machine.request({ ...dispatch, operation_key: "crew-native-second", title: "再核对" });
  await finish("第二次核对完成");
  const [earlier, latest] = await waitForInbox(inbox, accepted(2));
  assert.equal(earlier.text, "第一次核对完成");
  assert.equal(latest.text, "第二次核对完成");
  assert.equal(latest.delivery_turn_id, earlier.delivery_turn_id);
  assert.ok(latest.delivery_turn_id);
  assert.equal((await machine.request({ ...inbox, ...worker })).messages.length, 0);
  await assert.rejects(machine.request({ ...inbox, ...worker, message_id: latest.id }), /没有该消息/);
  await assert.rejects(machine.request({ ...inbox, thread_id: worker.thread_id }), /代次已变化/);
  await assert.rejects(machine.request({ ...inbox, generation: scope.generation + 1 }), /代次已变化/);
  await machine.close();
  machine = new BundledMachine(options);
  const current = await machine.request({method: "describe", session_id: coordinator.session_id});
  const coldInbox = { ...inbox, generation: current.generation };
  const before = await readFile(engine.wire, "utf8");
  assert.deepEqual(await machine.request({ ...coldInbox, limit: 1 }), { messages: [latest], next_before: latest.id });
  assert.deepEqual(await machine.request({ ...coldInbox, before: latest.id, limit: 1 }), { messages: [earlier], next_before: null });
  assert.deepEqual(await machine.request({ ...coldInbox, message_id: latest.id }), { messages: [latest], next_before: null });
  assert.equal(await readFile(engine.wire, "utf8"), before);
  assert.equal(machine.connected, false);
  const reopened = await machine.request({...read, generation: current.generation});
  assert.equal(reopened.assignment.turn_id, first.assignment.turn_id);
  assert.equal(reopened.assignment.dispatch_id, first.assignment.dispatch_id);
  const workerRecord = await machine.request({ method: "describe", session_id: worker.session_id });
  const resumeWorker = await machine.request({ method: "start", session_id: worker.session_id,
   generation: workerRecord.generation, operation_key: "resume-original-crew-worker" });
  const currentWorker = { ...worker, generation: resumeWorker.generation };
  assert.equal(resumeWorker.thread_id, worker.thread_id);
  const followup = { ...dispatch, generation: current.generation, worker: currentWorker };
  const thirdDispatch = await machine.request({ ...followup, operation_key: "crew-native-third" });
  assert.notEqual(thirdDispatch.assignment.turn_id, first.assignment.turn_id);
  await finish("离线收件，体检已完成");
  const thirdInbox = await waitForInbox(coldInbox, rows => rows.some(row => row.operation_key === "crew-native-third"));
  const third = thirdInbox.find(row => row.operation_key === "crew-native-third")!;
  assert.equal(third.delivery, "queued");
  const ack = { ...coldInbox, method: "crew_acknowledge", operation_key: third.id };
  await assert.rejects(machine.request({ ...ack, ...currentWorker }), /没有该消息/);
  const receipt = await machine.request(ack);
  assert.ok(receipt.message.acknowledged_at);
  assert.deepEqual(await machine.request(ack), receipt);
  assert.deepEqual((await machine.request({ ...coldInbox, message_id: third.id })).messages, [receipt.message]);
  const resumed = await machine.request({ method: "start", session_id: coordinator.session_id,
   generation: current.generation, operation_key: "resume-original-crew-coordinator" });
  assert.equal(resumed.thread_id, coordinator.thread_id);
  const activeInbox = { ...coldInbox, generation: resumed.generation };
  await machine.request({ ...followup, generation: resumed.generation, operation_key: "crew-native-fourth" });
  await finish("再次核对完成");
  await waitForInbox(activeInbox, rows => rows.some(row => row.operation_key === "crew-native-fourth" && row.delivery === "accepted"));
  const wire = await readFile(engine.wire, "utf8");
  assert.ok(wire.includes("再次核对完成"));
  assert.ok(!wire.includes("离线收件，体检已完成"));
 } finally {
  await machine.close();
  if (previous === undefined) delete process.env.HETU_CODEX_BIN;
  else process.env.HETU_CODEX_BIN = previous;
 }
});

test("无窗口 Crew 创建专属会话并按原派发保留或关闭，重开可读历史", {
 skip: process.platform === "win32", timeout: 30000,
}, async () => {
 const folder = await mkdtemp(path.join(os.tmpdir(), "hetu-machine-crew-resource-"));
 const engine = await prepareCodexModelEngine(folder);
 const previous = process.env.HETU_CODEX_BIN;
 process.env.HETU_CODEX_BIN = engine.binary;
 const {SessionMachine: BundledMachine} = await import("../dist/agent-machine-service.mjs");
 const options = {
  profile: path.join(folder, "profile"), bin: path.join(root, "target/debug"), directory: folder, client: "generic",
 };
 let machine = new BundledMachine(options);
 const work_ref = {workspace_id: "workspace_10000000-0000-4000-8000-000000000001", kind: "novel", object_id: "novel-crew"};
 try {
  const created = await machine.request({method: "create", work_ref, launch: {client: "codex", surface: "gui"}, operation_key: "create-coordinator"});
  const {session_id, thread_id, generation} = await machine.request({method: "start", session_id: created.session_id, operation_key: "start-coordinator"});
  const scope = {work_ref, session_id, thread_id, generation, operation_key: "crew-machine-owned"};
  const launch = {method: "crew_launch", ...scope, title: "核对原章", task: "核对已经登记的原章节。"};
  const {assignment: first} = await machine.request(launch);
  assert.equal(first.state, "running");
  assert.equal(first.worker_created, true);
  assert.ok(first.worker_runtime);
  assert.notEqual(first.worker.thread_id, thread_id);
  assert.equal((await machine.request(launch)).assignment.turn_id, first.turn_id);
  await assert.rejects(machine.request({...launch, task: "换一篇稿件"}), /另一项派发/);
  const keep = {method: "crew_keep_open", ...scope};
  const release = {method: "crew_release", ...scope};
  const status = {method: "crew_resource_status", ...scope};
  await assert.rejects(machine.request({...release, generation: generation + 1}), /输入权已变化/);
  await assert.rejects(machine.request({...release, ...first.worker}), /无法核对原派发/);
  assert.equal((await machine.request(keep)).assignment.resource_kept_open, true);
  assert.equal((await machine.request(keep)).assignment.resource_kept_open, true);
  const crewDirectory = createHash("sha256").update(JSON.stringify([
   work_ref.workspace_id, work_ref.kind, work_ref.object_id,
  ])).digest("hex");
  const closingLease = new SessionLease(options.profile, path.join(options.profile, "crew", crewDirectory) + ":crew-dispatch");
  await closingLease.acquire();
  try {
   const observed = (await machine.request(status)).assignment;
   assert.equal(observed.dispatch_id, first.dispatch_id);
   assert.equal(observed.resource_kept_open, true);
   assert.equal(observed.resource_release, undefined);
   await assert.rejects(machine.request(keep), /另一执行端占用/);
  } finally { await closingLease.release(); }
  await assert.rejects(machine.request(release), /请等原执行轮次/);
  await atomicJson(path.join(folder, "control.json"), {
   action: "complete", action_thread_id: first.worker.thread_id,
   answer_phase: "final_answer", answer_text: JSON.stringify({outcome: "succeeded", summary: "原章节已核对。"}),
  });
  const operation = {method: "crew_operation", ...scope};
  for (let attempt = 0; attempt < 100; attempt++) {
   if ((await machine.request(operation)).assignment.report) break;
   await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal((await machine.request(operation)).assignment.report?.summary, "原章节已核对。");
  const closed = (await machine.request(release)).assignment.resource_release;
  assert.equal(closed.state, "released");
  assert.equal((await machine.request(status)).assignment.resource_kept_open, undefined);
  assert.deepEqual((await machine.request(release)).assignment.resource_release, closed);
  await machine.close();
  machine = new BundledMachine(options);
  const current = await machine.request({method: "describe", session_id});
  const wire = await readFile(engine.wire, "utf8");
  assert.deepEqual((await machine.request({...status, generation: current.generation})).assignment.resource_release, closed);
  assert.equal((await machine.request({...operation, generation: current.generation})).assignment.report.summary, "原章节已核对。");
  const saved = await machine.request({method: "describe", session_id: first.worker.session_id});
  assert.equal(saved.thread_id, first.worker.thread_id);
  assert.equal(machine.connected, false);
  assert.equal(await readFile(engine.wire, "utf8"), wire);
  const sent = wire.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(sent.filter(row => row.method === "turn/start" && row.threadId === first.worker.thread_id).length, 1);
 } finally {
  await machine.close();
  if (previous === undefined) delete process.env.HETU_CODEX_BIN;
  else process.env.HETU_CODEX_BIN = previous;
 }
});

test("无窗口会话固定字节分块和原键恢复独立于模型操作账本，读回引用后只发送一次",{skip:process.platform==="win32",timeout:20000},async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-machine-attachment-")),profile=path.join(folder,"profile"),engine=await prepareCodexModelEngine(folder),before=process.env.HETU_CODEX_BIN;process.env.HETU_CODEX_BIN=engine.binary;
 // 与真实无窗口宿主使用相同ESM产物，解析随包relay与guard的位置。
 const {SessionMachine:BundledMachine}=await import("../dist/agent-machine-service.mjs");
 const options={profile,bin:path.join(root,"target/debug"),directory:folder,client:"generic"};let machine=new BundledMachine(options);
 try{
  const created=await machine.request({method:"create",launch:{client:"codex",surface:"gui"},operation_key:"create"}),target={session_id:created.session_id,generation:created.generation},bytes=Buffer.from("公开机器固定字节🌿"),begin={method:"attachment_begin",...target,name:"公开参考.txt",mime_type:"text/plain",byte_length:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex"),operation_key:"file-begin"};
  const upload=await machine.request(begin);await machine.close();machine=new BundledMachine(options);await assert.rejects(machine.request(begin),/代次已变化/);target.generation=(await machine.request({method:"describe",session_id:created.session_id})).generation;assert.equal((await machine.request({...begin,generation:target.generation})).attachment_id,upload.attachment_id);
  const append={method:"attachment_append",...target,attachment_id:upload.attachment_id,offset:0,data:bytes.toString("base64"),operation_key:"file-append"};await machine.request(append);await machine.request(append);
  const result=await machine.request({method:"attachment_commit",...target,attachment_id:upload.attachment_id,operation_key:"file-commit"});assert.equal((await machine.request({method:"attachment_read",...target,attachment_id:upload.attachment_id,offset:0,limit:384*1024})).data,bytes.toString("base64"));
  const started=await machine.request({method:"start",...target,operation_key:"start"}),send={method:"send",session_id:started.session_id,generation:started.generation,data:"读取这份固定参考",attachments:[result.attachment],operation_key:"send-once"};
  await machine.request(send);await machine.request(send);const frames=(await readFile(engine.wire,"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));assert.equal(frames.filter(row=>row.method==="turn/start").length,1);
  const read=await machine.request({method:"read",session_id:started.session_id,format:"conversation"});assert.deepEqual(read.conversation.messages.find((row:any)=>row.role==="user").attachments,[result.attachment]);
  // 模拟会话已落盘、宿主尚未保存最终回执时中断。
  const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const file=path.join(profile,"machine-operations",digest(send.operation_key)+".json");
  const {record_sha256,result:savedResult,...pending}=JSON.parse(await readFile(file,"utf8"));
  pending.state="dispatching";
  await writeFile(file,JSON.stringify({...pending,record_sha256:digest(pending)}));
  const recovered=await machine.request({method:"operation",operation_key:send.operation_key});
  assert.equal(recovered.state,"succeeded");assert.equal(recovered.result.delivery,"accepted");
  assert.equal(recovered.result.turn_id,read.conversation.messages.find((row:any)=>row.role==="user").turn_id);
  assert.deepEqual(await machine.request(send),JSON.parse(JSON.stringify(recovered.result)));
  assert.equal((await readFile(engine.wire,"utf8")).split("\n").filter(Boolean).filter(line=>JSON.parse(line).method==="turn/start").length,1);
  await assert.rejects(machine.request({...send,attachments:[]}),/不能更换输入/);
 }finally{await machine.close();if(before===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=before;}
});

test("外部发送按固定线程和原键回读缺页回执，拒绝清理旧结果且不重发",async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-receipt-page-")),profile=path.join(folder,"profile");
 const options={profile,bin:folder,directory:folder,client:"generic"};
 let machine=new SessionMachine(options);
 const {session_id}=await machine.request({method:"create",launch:{client:"opencode",surface:"gui"},operation_key:"create"});
 await machine.close();
 const digest=(value:unknown)=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
 const file=recordPath(profile,undefined,session_id),saved=JSON.parse(await readFile(file,"utf8"));
 saved.external_state.provider_session_id=saved.thread_id="original";
 saved.external_state.has_started=true;
 saved.delivery_records=[];
 const cases=[
  ["accepted","original","accepted","turn-1","succeeded"],
  ["refused","original","rejected",undefined,"rejected"],
  ["other","different","accepted","turn-2","unknown"],
  ["unbound","original","accepted",undefined,"unknown"],
 ] as const;
 for(const [id,thread_id,state,turn_id] of cases){
  saved.delivery_records.push({id,thread_id,state,turn_id,selection:{},sha256:digest(id),plain:true});
  const record={version:1,method:"send",operation_key:id,session_id,state:"unknown",...(id==="refused"?{result:{delivery:"written"}}:{})};
  await atomicJson(path.join(profile,"machine-operations",digest(id)+".json"),{...record,record_sha256:digest(record)});
 }
 await atomicJson(file,saved);
 machine=new SessionMachine(options);
 try{
  for(const [operation_key,,,,expected] of cases){
   const query={method:"operation",operation_key};
   const value=await machine.request(query);
   assert.equal(value.state,expected,operation_key);
   if(expected==="succeeded")assert.equal(value.result.turn_id,"turn-1");
   else assert.equal(value.result,undefined);
   assert.equal((await machine.request(query)).state,expected);
  }
  assert.equal(machine.connected,false);
 }finally{await machine.close();}
});

test("原意图先于宿主回执时查询保持未知，原键随后只创建一次且损坏回执不被吞掉",async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-operation-before-receipt-")),profile=path.join(folder,"profile"),machine=new SessionMachine({profile,bin:folder,directory:folder,client:"generic"});
 const query={method:"operation",operation_key:"original-create"},file=path.join(profile,"machine-operations",createHash("sha256").update(JSON.stringify(query.operation_key)).digest("hex")+".json");
 try{
  assert.deepEqual(await machine.request(query),{state:"unknown",operation_key:query.operation_key,recorded:false});
  assert.deepEqual(await machine.request(query),{state:"unknown",operation_key:query.operation_key,recorded:false});
  await assert.rejects(readFile(file),{code:"ENOENT"});assert.equal((await machine.request({method:"list"})).total,0);
  const create={method:"create",launch:{client:"codex",surface:"gui",model:"fixed"},operation_key:query.operation_key},created=await machine.request(create);
  const receipt=await machine.request(query);assert.equal(receipt.state,"succeeded");assert.equal(receipt.result.session_id,created.session_id);
  assert.deepEqual(await machine.request(create),receipt.result);assert.equal((await machine.request({method:"list"})).total,1);
  await assert.rejects(machine.request({...create,launch:{...create.launch,model:"other"}}),/同一operation_key/);
  await writeFile(file,"{broken");await assert.rejects(machine.request(query),SyntaxError);
  await assert.rejects(machine.request({...query,operation_key:""}),/operation_key无效/);
 }finally{await machine.close();}
});

test("ACP Crew 收件经原轮次唤醒，保留任务回报、草稿与未知回执", {
 skip: process.platform === "win32", timeout: 40000,
}, async () => {
 const folder = await mkdtemp(path.join(os.tmpdir(), "hetu-machine-crew-acp-"));
 const engine = await prepareCodexModelEngine(folder);
 const binary = path.join(folder, "opencode");
 const wire = path.join(folder, "acp-wire.jsonl");
 const env = { HETU_CODEX_BIN: engine.binary, HETU_OPENCODE_BIN: binary, TEST_PROTOCOL_LOG: wire };
 const savedEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
 const report = JSON.stringify({ outcome: "succeeded", summary: "已核对原章节" });
 const fixture = acp.replace("NODE", process.execPath).replace("FIXTURE_VERSION", "2.0.18")
  .replace("ACP运行完成🌿", report)
  .replace("prompt=v.id;return", "prompt=v.id;if(v.params.prompt[0].text.includes('回执中断'))return process.exit(1);return");
 await writeFile(wire, "");
 await writeFile(binary, fixture, { mode: 0o700 });
 Object.assign(process.env, env);
 const { SessionMachine: BundledMachine } = await import("../dist/agent-machine-service.mjs");
 const options = { profile: path.join(folder, "profile"), bin: path.join(root, "target/debug"), directory: folder, client: "generic" };
 const work_ref = { workspace_id: "workspace_10000000-0000-4000-8000-000000000001", kind: "novel", object_id: "novel-crew" };
 let machine = new BundledMachine(options);
 const prompts = async () => (await readFile(wire, "utf8")).split("\n").filter(Boolean)
  .map(line => JSON.parse(line)).filter(row => row.method === "session/prompt");
 try {
  const created = await machine.request({ method: "create", work_ref, launch: { client: "codex", surface: "gui" }, operation_key: "create-coordinator" });
  const { session_id, thread_id, generation } = await machine.request({
   method: "start", session_id: created.session_id, operation_key: "start-coordinator",
  });
  const scope = { work_ref, session_id, thread_id, generation };
  const input = { ...scope, method: "crew_launch", operation_key: "crew-launch-acp", worker_client: "opencode",
   title: "原章节复核", task: "核对原章节。" };
  const view = await machine.request({ ...scope, method: "crew_view" });
  assert(view.acp_workers.some(row => row.client === "opencode"));
  const { assignment: first } = await machine.request(input);
  assert.equal(first.worker_client, "opencode");
  assert(first.worker_runtime);
  assert.notEqual(first.worker.thread_id, thread_id);
  assert.equal(first.report, undefined);
  const poll = async (read, ready) => {
   const deadline = Date.now() + 5000;
   for (;;) {
    const value = await machine.request(read);
    if (ready(value)) return value;
    assert(Date.now() < deadline, JSON.stringify(value));
    await new Promise(resolve => setTimeout(resolve, 40));
   }
  };
  const query = { ...scope, method: "crew_operation", operation_key: input.operation_key };
  const running = (await poll(query, row => row.assignment?.state === "running")).assignment;
  assert(running.turn_id);
  assert.equal((await machine.request(input)).assignment.dispatch_id, first.dispatch_id);
  await assert.rejects(machine.request({ ...input, task: "替换原任务" }), /另一项派发/);
  const workerScope = { work_ref, ...first.worker };
  const approvalScope = { work_ref, session_id: first.worker.session_id, generation: first.worker.generation };
  const noteInput = { ...scope, method: "crew_note_send", dispatch_key: input.operation_key,
   operation_key: "crew-acp-note-original", text: "沿原任务核对引用。" };
  const note = (await machine.request(noteInput)).message;
  assert.equal(note.delivery, "queued");
  assert.equal((await machine.request(noteInput)).message.id, note.id);
  await assert.rejects(machine.request({ ...noteInput, text: "覆盖原消息" }), /其他内容/);
  await assert.rejects(machine.request({ ...noteInput, interrupt:true }), /中断选项/);
  const inbox = { ...workerScope, method: "crew_messages", message_id: note.id };
  assert.equal((await machine.request(inbox)).messages[0].delivery, "queued");
  await assert.rejects(machine.request({ ...inbox, generation: workerScope.generation - 1 }), /代次/);
  const acknowledged = (await machine.request({ ...noteInput, operation_key: "crew-acp-note-confirmed", text: "作者已人工确认" })).message;
  const ask=async(key:string)=>{
    const message=(await machine.request({...noteInput,operation_key:key,text:key,question:true})).message;
    assert.equal(message.question,true);
    await machine.request({...workerScope,method:"crew_acknowledge",operation_key:message.id});
    return message.id;
  };
  const q1=await ask("question-one"),q2=await ask("question-two");
  const questionView=await machine.request({...scope,method:"crew_view"});
  assert.deepEqual(questionView.questions.filter((q:any)=>q.dispatch_id===first.dispatch_id).map((q:any)=>q.id),[q1,q2]);
  const follow={...noteInput,operation_key:"follow-first",for_question:q1};
  for(const for_question of ["",note.id,"crew-note-"+"0".repeat(64)])
    await assert.rejects(machine.request({...follow,for_question}),/问题/);
  await assert.rejects(machine.request({...follow,question:true}),/问题/);
  const reply=(await machine.request(follow)).message;
  assert.equal(reply.for_question,q1);
  assert.equal(reply.question_summary, "question-one");
  assert.equal((await machine.request(follow)).message.id,reply.id);
  await assert.rejects(machine.request({...follow,for_question:q2}),/问题关联/);
  await machine.request({...workerScope,method:"crew_acknowledge",operation_key:reply.id});
  const second=(await machine.request({...follow,operation_key:"follow-second",for_question:q2})).message;
  assert.equal(second.for_question,q2);
  const recent = await machine.request({ ...workerScope, method: "crew_messages", limit: 1 });
  assert.equal(recent.messages[0].id, second.id);
  assert.equal(recent.messages[0].question_summary, "question-two");
  await machine.request({...workerScope,method:"crew_acknowledge",operation_key:second.id});
  const ledger = crewNoteFile(crewDirectory(options.profile, work_ref), first.dispatch_id);
  const originalLedger = JSON.parse(await readFile(ledger, "utf8"));
  assert(originalLedger.notes.every(note => !("question_summary" in note)));
  await atomicJson(ledger, { ...originalLedger, sha256: "invalid" }, true);
  try {
   const degraded = await machine.request({ ...scope, method: "crew_view" });
   assert(degraded.assignments.some(row => row.dispatch_id === first.dispatch_id && row.state === "running"));
   assert.deepEqual(degraded.question_unavailable, [first.dispatch_id]);
   assert(!degraded.questions?.some(question => question.dispatch_id === first.dispatch_id));
  } finally { await atomicJson(ledger, originalLedger, true); }
  assert((await machine.request({ ...workerScope, method: "crew_acknowledge", operation_key: acknowledged.id })).message.acknowledged_at);
  assert.equal((await prompts()).length, 1);
  await machine.request({ ...workerScope, method: "draft", data: "保留作者草稿", operation_key: "crew-acp-author-draft" });
  await machine.request({ ...approvalScope, method: "approve", approval_id: "permission-fixed",
   option_id: "allow-once", operation_key: "approve-crew-acp" });
  const finished = (await poll(query, row => row.assignment?.state === "finished")).assignment;
  assert.equal(finished.turn_id, running.turn_id);
  assert.equal(finished.report?.summary, "已核对原章节");
  assert.equal((await machine.request(inbox)).messages[0].delivery, "queued");
  assert.equal((await prompts()).length, 1);
  await machine.request({ ...workerScope, method: "draft", data: "", operation_key: "crew-acp-clear-draft" });
  const accepted = (await poll(inbox, row => row.messages[0].delivery === "accepted")).messages[0];
  assert(accepted.delivery_turn_id && accepted.delivery_turn_id !== finished.turn_id);
  const notePrompts = await prompts();
  assert.equal(notePrompts.length, 2);
  assert.equal(notePrompts[1].params.sessionId, first.worker.thread_id);
  assert.match(notePrompts[1].params.prompt[0].text, /沿原任务核对引用/);
  assert.equal((await machine.request({ ...noteInput, method: "crew_note_status" })).message.delivery, "accepted");
  await machine.request({ ...approvalScope, method: "approve", approval_id: "permission-fixed",
   option_id: "allow-once", operation_key: "approve-crew-acp-note" });
  const lostNote = (await machine.request({ ...noteInput, operation_key: "crew-acp-note-unknown", text: "回执中断",
   for_question: q2 })).message;
  const lostInbox = { ...inbox, message_id: lostNote.id };
  await poll(lostInbox, row => row.messages[0].delivery === "checking");
  const followPrompt = (await prompts())[2].params.prompt[0].text;
  assert.deepEqual(JSON.parse(followPrompt.split("\n")[1]), { id: lostNote.id, title: first.title, text: "回执中断",
   for_question: q2, question_summary: "question-two" });
  await assert.rejects(machine.request({ ...workerScope, method: "crew_acknowledge", operation_key: lostNote.id }), /待核对/);
  const failed = { ...input, operation_key: "crew-acp-disconnected", task: "回执中断" };
  await machine.request(failed);
  const lost = { ...query, operation_key: failed.operation_key };
  await poll(lost, row => row.assignment?.state === "unknown");
  const crossDispatch = { ...follow, dispatch_key: failed.operation_key, operation_key: "cross-dispatch" };
  await assert.rejects(machine.request(crossDispatch), /原派发中没有这个问题/);
  assert.equal((await machine.request({ ...crossDispatch, method: "crew_note_status" })).message, null);
  assert.equal((await machine.request(failed)).assignment.state, "unknown");
  await machine.close();
  machine = new BundledMachine(options);
  const current = await machine.request({ method: "describe", session_id });
  const originalWorker = await machine.request({ method: "describe", session_id: workerScope.session_id });
  assert.equal((await machine.request({ ...lostInbox, generation: originalWorker.generation })).messages[0].delivery, "checking");
  const readNote = async (operation_key: string) => (await machine.request({ ...scope, generation: current.generation,
    method: "crew_note_status", dispatch_key: input.operation_key, operation_key })).message;
  const delivered = await readNote(noteInput.operation_key);
  assert.equal((await readNote("follow-first")).for_question,q1);
  assert.equal((await readNote("follow-second")).for_question,q2);
  assert.equal(delivered.id, note.id);
  assert.equal(delivered.text, noteInput.text);
  assert.equal(delivered.delivery_turn_id, accepted.delivery_turn_id);
  const confirmed = await readNote("crew-acp-note-confirmed");
  assert.equal(confirmed.id, acknowledged.id);
  assert(confirmed.acknowledged_at);
  const uncertain = await readNote("crew-acp-note-unknown");
  assert.equal(uncertain.id, lostNote.id);
  assert.equal(uncertain.delivery, "checking");
  assert.equal(uncertain.question_summary, "question-two");
  assert.equal((await machine.request({ ...query, generation: current.generation })).assignment.report.summary, "已核对原章节");
  assert.equal((await machine.request({ ...lost, generation: current.generation })).assignment.state, "unknown");
  assert.equal((await prompts()).length, 4);
 } finally {
  await machine.close();
  for (const [key, value] of Object.entries(savedEnv)) {
   if (value === undefined) delete process.env[key];
   else process.env[key] = value;
  }
 }
});

test("ACP Crew 的保留、关闭和同键重开保持原生线程及旧派发回报", {
 skip: process.platform === "win32", timeout: 30000,
}, async () => {
 const folder = await mkdtemp(path.join(os.tmpdir(), "hetu-acp-crew-resource-"));
 const engine = await prepareCodexModelEngine(folder);
 const binary = path.join(folder, "opencode");
 const wire = path.join(folder, "acp-wire.jsonl");
 const env = { HETU_CODEX_BIN: engine.binary, HETU_OPENCODE_BIN: binary, TEST_PROTOCOL_LOG: wire };
 const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
 const fixture = acp.replace("NODE", process.execPath).replace("FIXTURE_VERSION", "2.0.18")
  .replace("ACP运行完成🌿", JSON.stringify({ outcome: "succeeded", summary: "保留原回报" }));
 await writeFile(wire, "");
 await writeFile(binary, fixture, { mode: 0o700 });
 Object.assign(process.env, env);
 const { SessionMachine: BundledMachine } = await import("../dist/agent-machine-service.mjs");
 const profile = path.join(folder, "profile");
 const options = { profile, bin: path.join(root, "target/debug"), directory: folder, client: "generic" };
 const machine = new BundledMachine(options);
 const work_ref = { workspace_id: "workspace_10000000-0000-4000-8000-000000000001", kind: "novel", object_id: "novel-crew" };
 try {
  const created = await machine.request({ method: "create", work_ref, launch: { client: "codex", surface: "gui" }, operation_key: "resource-acp-coordinator" });
  const coordinator = await machine.request({ method: "start", session_id: created.session_id, operation_key: "resource-acp-start" });
  const scope = { work_ref, session_id: coordinator.session_id, thread_id: coordinator.thread_id,
   generation: coordinator.generation, operation_key: "resource-acp-launch" };
  const { assignment } = await machine.request({ ...scope, method: "crew_launch", worker_client: "opencode",
   title: "原章节复核", task: "核对原章节。" });
  const worker = { session_id: assignment.worker.session_id, generation: assignment.worker.generation };
  const sessionFile = recordPath(profile, work_ref, worker.session_id);
  const saved = () => readFile(sessionFile, "utf8").then(JSON.parse);
  const originalPid = (await saved()).external_state.process_id;
  assert(Number.isSafeInteger(originalPid));
  await machine.request({ ...worker, method: "draft", data: "作者草稿", operation_key: "resource-acp-draft" });
  await machine.request({ ...worker, method: "approve", approval_id: "permission-fixed",
   option_id: "allow-once", operation_key: "resource-acp-approval" });
  const deadline = Date.now() + 5000;
  let finished;
  do {
   finished = (await machine.request({ ...scope, method: "crew_operation" })).assignment;
   if (finished.state !== "finished") await new Promise(resolve => setTimeout(resolve, 20));
  } while (finished.state !== "finished" && Date.now() < deadline);
  assert.equal(finished.state, "finished");
  assert.equal((await machine.request({ ...scope, method: "crew_keep_open" })).assignment.resource_kept_open, true);
  await assert.rejects(machine.request({ ...scope, method: "crew_release" }), /草稿|输入/);
  assert.equal((await saved()).gui_draft, "作者草稿");
  assert.doesNotThrow(() => process.kill(originalPid, 0));
  await machine.request({ ...worker, method: "draft", data: "", operation_key: "resource-acp-clear-draft" });
  const releaseInput = { ...scope, method: "crew_release" };
  const released = (await machine.request(releaseInput)).assignment;
  assert.equal(released.resource_release.state, "released");
  assert.equal(released.report.summary, "保留原回报");
  assert.deepEqual((await machine.request(releaseInput)).assignment.resource_release, released.resource_release);
  assert.throws(() => process.kill(originalPid, 0), { code: "ESRCH" });
  const sessionRecord = await saved();
  delete sessionRecord.crew_resource_receipt;
  const dispatchFile = path.join(profile, "crew", createHash("sha256")
    .update(JSON.stringify([work_ref.workspace_id, work_ref.kind, work_ref.object_id])).digest("hex"),
    "dispatch-" + createHash("sha256").update(JSON.stringify(scope.operation_key)).digest("hex") + ".json");
  const pending = { ...released, resource_release: { state: "requested", requested_at: released.resource_release.requested_at } };
  await atomicJson(dispatchFile, { version: 1, assignment: pending,
   sha256: createHash("sha256").update(JSON.stringify(pending)).digest("hex") }, true);
  const intent = { runtime: assignment.worker_runtime, dispatch_id: assignment.dispatch_id,
   thread_id: assignment.worker.thread_id, pid: process.pid };
  await atomicJson(sessionFile, { ...sessionRecord, crew_close_intent: intent });
  const observe = { ...scope, method: "crew_resource_status" };
  assert.equal((await machine.request(observe)).assignment.resource_release.state, "requested");
  await atomicJson(sessionFile, { ...sessionRecord, crew_close_intent: { ...intent, pid: originalPid } });
  const recovered = (await machine.request(observe)).assignment;
  assert.equal(recovered.resource_release.state, "released");
  const stopped = await machine.request({ method: "describe", session_id: worker.session_id });
  const restore = { session_id: worker.session_id, generation: stopped.generation,
   method: "restore", operation_key: "resource-acp-restore" };
  const reopened = await machine.request(restore);
  assert.equal((await machine.request(restore)).generation, reopened.generation);
  assert.equal(reopened.thread_id, assignment.worker.thread_id);
  const newPid = (await saved()).external_state.process_id;
  assert.notEqual(newPid, originalPid);
  assert.deepEqual((await machine.request(releaseInput)).assignment.resource_release, recovered.resource_release);
  assert.doesNotThrow(() => process.kill(newPid, 0));
  const events = (await readFile(wire, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(events.filter(row => row.method === "session/new").length, 1);
  assert.equal(events.filter(row => row.method === "session/load").length, 1);
  assert.equal(events.filter(row => row.method === "session/prompt").length, 1);
 } finally {
  await machine.close();
  for (const [key, value] of Object.entries(previous)) {
   if (value === undefined) delete process.env[key];
   else process.env[key] = value;
  }
 }
});

const debugBin=path.resolve(import.meta.dirname,"../../../target/debug");
test("独立桌面 ACP 移走安装资源后原引擎仍可启动固定 MCP",{
 skip:process.platform==="win32"||!["hetu-app-server","hetu-mcp","hetu","hetu-plugin"].every(name=>existsSync(path.join(debugBin,name))),timeout:60000,
},async()=>{
 const root=await realpath(await mkdtemp(path.join(os.tmpdir(),"hetu-acp-upgrade-")));
 const profile=path.join(root,"profile"),resources=path.join(root,"Resources"),bin=path.join(resources,"bin");
 const app=path.join(resources,"app"),dist=path.resolve(import.meta.dirname,"../dist");
 const log=path.join(root,"wire.jsonl"),binary=path.join(root,"opencode"),directory=path.join(root,"collaboration");
 const script="agent-codex-desktop.cjs",id="terminal-"+randomUUID();
 const launch={client:"opencode",surface:"gui",model:"test-model"} as const;
 const options={profile,machineDirectory:directory,machineNodeBinary:path.join(bin,"node"),machineMcpBinary:path.join(bin,"hetu-mcp"),
  codexHostScript:path.join(app,"dist",script),packagedTerminalRuntime:resources,emit:()=>{}};
 const env={HETU_OPENCODE_BIN:binary,TEST_PROTOCOL_LOG:log,HETU_LOCAL_SETTINGS_DIR:path.join(root,"settings"),HETU_COLLABORATION_DIR:directory,
  HETU_PLUGIN_CLI:path.join(bin,"hetu-plugin"),HETU_INTEGRATIONS_DIR:path.join(resources,"integrations")};
 const previous=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]));
 let sessions=new AgentSessions(options);
 try{
  await mkdir(bin,{recursive:true});await mkdir(directory,{mode:0o700});
  for(const name of ["hetu-app-server","hetu-mcp","hetu","hetu-plugin"])await copyFile(path.join(debugBin,name),path.join(bin,name));
  await copyFile(process.execPath,options.machineNodeBinary);
  await cp(dist,path.join(app,"dist"),{recursive:true});
  for(const name of ["node-pty","ws"])await cp(path.dirname(fileURLToPath(import.meta.resolve(name+"/package.json"))),path.join(app,"node_modules",name),{recursive:true});
  await copyFile(path.resolve(dist,"../package.json"),path.join(app,"package.json"));
  for(const name of ["catalog.json","codex","computer-use"])await cp(path.resolve(dist,"../../../integrations",name),path.join(resources,"integrations",name),{recursive:true});
  await writeFile(binary,acp.replace("NODE",process.execPath).replace("FIXTURE_VERSION","2.0.14"),{mode:0o700});
  Object.assign(process.env,env);
  const first=await sessions.get(undefined,"gui",id,true,launch);
  assert(first instanceof ExternalAgentSession);
  await first.start();await first.send("升级后继续");
  await until(async()=>!!first.snapshot().external?.approvals.length);
  const before=first.snapshot(),pid=before.external_state?.process_id;assert(pid);
  const frames=(await readFile(log,"utf8")).trim().split("\n").map(line=>JSON.parse(line));
  const server=frames.find(row=>row.method==="session/new").params.mcpServers.find((item:{name:string})=>item.name==="hetu");
  const runtime=path.dirname(path.dirname(server.command));
  assert.equal(path.dirname(runtime),path.join(profile,"agent-sessions","pty-hosts"));
  const config=JSON.parse(await readFile(server.args[1],"utf8"));
  assert.equal(config.binary,path.join(runtime,"bin","hetu-mcp"));
  assert.equal(config.env.HETU_PLUGIN_CLI,path.join(runtime,"bin","hetu-plugin"));
  assert.equal(config.env.HETU_INTEGRATIONS_DIR,path.join(runtime,"integrations"));
  assert.equal(config.env.HETU_LOCAL_SETTINGS_DIR,env.HETU_LOCAL_SETTINGS_DIR);
  assert.equal(config.env.HETU_COLLABORATION_DIR,directory);
  const owner=JSON.parse(await readFile(path.join(runtime,"codex-owner.json"),"utf8"));
  assert.equal(owner.pending,0);assert(owner.groups.includes(pid));
  await sessions.detachAll();await rename(resources,path.join(root,"previous"));
  sessions=new AgentSessions({...options,machineNodeBinary:process.execPath,codexHostScript:path.join(dist,script)});
  const next=await sessions.get(undefined,"gui",id);assert(next instanceof ExternalAgentSession);
  const current=next.snapshot();assert.equal(current.external_state?.process_id,pid);
  assert.equal(current.thread_id,before.thread_id);assert(current.generation!>before.generation!);
  const input=[{id:1,method:"initialize",params:{protocolVersion:"2025-06-18",capabilities:{},clientInfo:{name:"hetu-test",version:"1"}}},
   {method:"notifications/initialized"},{id:2,method:"tools/list",params:{}}].map(row=>JSON.stringify({jsonrpc:"2.0",...row})).join("\n")+"\n";
  const result=spawnSync(server.command,server.args,{input,encoding:"utf8",timeout:10000,cwd:root});
  assert.equal(result.status,0,result.error?.message??result.stderr);
  const replies=result.stdout.trim().split("\n").map(line=>JSON.parse(line));
  assert(replies.find(row=>row.id===1)?.result?.serverInfo);
  assert(replies.find(row=>row.id===2)?.result?.tools.some((tool:{name:string})=>tool.name==="hetu_call_action"));
  await next.respond("permission-fixed","allow-once",current.generation);
  await until(async()=>next.snapshot().messages.some(row=>row.text.includes("ACP运行完成")));
  await next.stop();await sessions.detachAll();
  await until(async()=>!existsSync(runtime));
  assert.throws(()=>process.kill(pid,0),{code:"ESRCH"});
 }finally{
  await sessions.detachAll().catch(()=>{});
  for(const [key,value] of Object.entries(previous))if(value===undefined)delete process.env[key];else process.env[key]=value;
  const identity=codexDesktopIdentity({profile,id,client:launch.client});
  const host=await readPtyEndpoint(identity);
  if(host){
   process.kill(host.hostPid,"SIGTERM");
   await until(async()=>!await readPtyEndpoint(identity));
  }
  await rm(root,{recursive:true,force:true});
 }
});

for(const offlineExit of [false,true])test(offlineExit?"独立桌面 ACP 离线完成后退出，保留结果并释放宿主":"独立桌面 ACP 脱离和控制端崩溃后接回原审批与离线完成",{skip:process.platform==="win32",timeout:30000},async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-desktop-acp-"));
 const binary=path.join(folder,"opencode"),profile=path.join(folder,"profile"),log=path.join(folder,"wire.jsonl");
 await writeFile(binary,acp.replace("NODE",process.execPath).replace("FIXTURE_VERSION","2.0.14"),{mode:0o700});
 const script=path.resolve(import.meta.dirname,"../dist/agent-codex-desktop.cjs");
 const options={profile,machineMcpBinary:path.join(folder,"hetu-mcp"),machineNodeBinary:process.execPath,codexHostScript:script,emit:()=>{}};
 const launch={client:"opencode",surface:"gui",model:"test-model"} as const;
 const previous={HETU_OPENCODE_BIN:process.env.HETU_OPENCODE_BIN,TEST_PROTOCOL_LOG:process.env.TEST_PROTOCOL_LOG,TEST_RESTART_DIR:process.env.TEST_RESTART_DIR};
 Object.assign(process.env,{HETU_OPENCODE_BIN:binary,TEST_PROTOCOL_LOG:log,TEST_RESTART_DIR:folder});
 const runtime=path.join(await realpath(folder),"runtime-"+randomUUID()),dist=path.join(runtime,"app","dist");
 await mkdir(dist,{recursive:true});
 const pinned=path.join(dist,path.basename(script));
 await copyFile(script,pinned);
 await mkdir(path.join(runtime,"app","node_modules"));
 await symlink(path.dirname(fileURLToPath(import.meta.resolve("node-pty/package.json"))),path.join(runtime,"app","node_modules","node-pty"));
 const notifications:boolean[]=[];
 let sessions=new AgentSessions({...options,codexHostScript:pinned,emit:event=>{
  if(event.type==="agent_attention"&&event.kind==="input")notifications.push(sessions.hasNotificationRequest(event,event.id));
 }}),child:ReturnType<typeof fork>|undefined;
 const id="terminal-"+randomUUID(),identity=codexDesktopIdentity({profile,id,client:launch.client});
 try{
  const first=await sessions.get(undefined,"gui",id,true,launch);
  assert(first instanceof ExternalAgentSession);
  await first.updateDraft("旧稿");await first.start();
  let checks=0;
  await assert.rejects(first.send("旧稿","旧稿",{dispatch_guard:async()=>{
    if(++checks===2)await first.updateDraft("待审批");
  }}),{notSent:true});
  assert.equal(first.snapshot().draft,"待审批");
  await first.send("待审批");
  await until(async()=>!!first.snapshot().external?.approvals.length);
  await first.updateDraft("下一稿");
  const original=first.snapshot(),pid=original.external_state?.process_id;
  assert.deepEqual(notifications,[true]);
  assert(pid);assert.equal(original.thread_id,"session-fixed");
  const release=(await readPtyEndpoint(identity))?.runtimeRelease;
  assert.equal(release?.name,path.basename(runtime));assert(release);
  const marker=path.join(runtime,"pty-released",release.id);
  await rename(pinned,pinned+".previous");
  await assert.rejects(new AgentSessions(options).get(undefined,"gui",id),/原会话仍有桌面控制端/);
  await sessions.detachAll();
  await assert.rejects(first.respond("permission-fixed","allow-once",original.generation),/控制权已释放/);
  const config={...options,id,client:launch.client,launch,cwd:folder};
  child=fork(path.resolve(import.meta.dirname,"fixtures/codex-desktop-controller.ts"),[JSON.stringify(config),script],{execArgv:["--experimental-transform-types"]});
  const [middle]=await once(child,"message");
  assert.equal(middle.external_state.process_id,pid);assert(middle.generation>original.generation!);
  const exited=once(child,"exit");child.kill("SIGKILL");await exited;
  sessions=new AgentSessions(options);
  const second=await sessions.get(undefined,"gui",id);
  assert(second instanceof ExternalAgentSession);
  const current=second.snapshot();
  assert.equal(current.draft,"下一稿");assert.equal(current.external_state?.process_id,pid);
  assert.equal(current.thread_id,original.thread_id);assert(current.generation!>middle.generation);
  assert.deepEqual(current.external?.approvals,original.external?.approvals);
  const requestId=original.terminal_request_ids?.[0];assert(requestId);
  const target={session_id:id,thread_id:original.thread_id,generation:current.generation!};
  assert.equal(sessions.hasNotificationRequest({...target,generation:original.generation!},requestId),false);
  assert.equal(sessions.hasNotificationRequest(target,requestId),true);
  await assert.rejects(readFile(marker),{code:"ENOENT"});
  await assert.rejects(second.respond("permission-fixed","allow-once",middle.generation),/代次/);
  await second.respond("permission-fixed","allow-once",current.generation);
  assert.equal(sessions.hasNotificationRequest(target,requestId),false);
  await sessions.detachAll();await writeFile(path.join(folder,"release"),"");
  await until(async()=>!!(await readFile(path.join(folder,"sent")).catch(()=>undefined)));
  if(offlineExit){
   process.kill(pid,"SIGTERM");
   await until(async()=>!await readPtyEndpoint(identity));
   await until(async()=>existsSync(marker));
   const saved=JSON.parse(await readFile(recordPath(profile,undefined,id),"utf8"));
   assert.equal(saved.draft,"下一稿");
   assert.equal(saved.thread_id,original.thread_id);
   assert(saved.messages.some((row:{text:string})=>row.text.includes("ACP运行完成")));
   return;
  }
  sessions=new AgentSessions(options);
  const final=await sessions.get(undefined,"gui",id);
  await until(async()=>final.snapshot().state==="ready");
  assert.equal(final.snapshot().external_state?.process_id,pid);
  assert.equal(final.snapshot().draft,"下一稿");
  assert(final.snapshot().messages.some(row=>row.text.includes("ACP运行完成")));
  const wire=(await readFile(log,"utf8")).trim().split("\n").map(line=>JSON.parse(line));
  assert.equal(wire.filter(row=>row.method==="session/prompt").length,1);
  assert.equal(wire.filter(row=>row.id==="permission-fixed"&&row.result).length,1);
  await sessions.remove(undefined,id,"gui");
  await until(async()=>!await readPtyEndpoint(identity));
  await until(async()=>await readFile(marker,"utf8").then(value=>JSON.parse(value)===true,()=>false));
  assert.throws(()=>process.kill(pid,0),{code:"ESRCH"});
 }finally{
  if(child&&child.exitCode===null&&!child.signalCode)child.kill();
  await sessions.detachAll().catch(()=>{});
  const host=await readPtyEndpoint(identity);if(host)process.kill(host.hostPid,"SIGTERM");
  for(const [key,value] of Object.entries(previous))if(value===undefined)delete process.env[key];else process.env[key]=value;
 }
});

test("即时ACP完成后发布持久受理快照，下一条请求可继续且不重复发送",{skip:process.platform==="win32",timeout:30000},async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-acp-delivery-")),binary=path.join(folder,"opencode"),log=path.join(folder,"wire.jsonl");
 const fixture=acp.replace("NODE",process.execPath).replace("FIXTURE_VERSION","2.0.14").replace(/ if\(v\.method==='session\/prompt'\).*\n/," if(v.method==='session/prompt'){send({method:'session/update',params:{sessionId:'session-fixed',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'固定回复'}}}});return send({id:v.id,result:{stopReason:'end_turn'}});}\n");
 const gated=fixture.replace("if(v.method==='session/prompt'){",`if(v.method==='session/prompt'){
  if(v.params.prompt[0].text==='取消')return send({id:v.id,result:{stopReason:'cancelled'}});
  if(v.params.prompt[0].text==='延迟'){
   const timer=setInterval(()=>{if(fs.existsSync(process.env.TEST_PROTOCOL_LOG+'.continue')){clearInterval(timer);send({id:v.id,result:{stopReason:'end_turn'}});}},10);
   return;
  }`);
 await writeFile(log,"");await writeFile(binary,gated,{mode:0o700});
 const previousBinary=process.env.HETU_OPENCODE_BIN,previousLog=process.env.TEST_PROTOCOL_LOG;
 process.env.HETU_OPENCODE_BIN=binary;process.env.TEST_PROTOCOL_LOG=log;
 const events:any[]=[],waiters=new Set<()=>void>(),session=new ExternalAgentSession({id:"terminal-11111111-1111-4111-8111-111111111111",launch:{client:"opencode",surface:"gui",model:"test-model"},cwd:folder,profile:path.join(folder,"profile"),machineMcpBinary:path.join(folder,"hetu-mcp"),emit:event=>{events.push(event);for(const check of waiters)check();}});
 const ready=(from:number)=>new Promise<void>((resolve,reject)=>{
  const check=()=>{if(events.slice(from).some(event=>event.type==="snapshot"&&event.snapshot.state==="ready"&&event.snapshot.draft==="")){clearTimeout(timer);waiters.delete(check);resolve();}};
  const timer=setTimeout(()=>{waiters.delete(check);reject(Error("ACP原轮次完成后未发布已受理的空草稿快照。"));},10000);waiters.add(check);check();
 });
 try{
  await session.start();
  for(const text of ["第一条","第二条"]){
   await session.updateDraft(text);const from=events.length;await session.send(text);
   // 发送受理与整轮完成分开；等待公开事件，不依赖子进程恰好在落盘前完成。
   await ready(from);assert.equal(events.at(-1).snapshot.state,"ready");assert.equal(events.at(-1).snapshot.draft,"");
   const saved=JSON.parse(await readFile(recordPath(path.join(folder,"profile"),undefined,session.snapshot().session_id),"utf8"));assert.equal(saved.draft,"");assert(saved.delivery_records.every((record:any)=>record.state==="accepted"));
  }
  const wire=(await readFile(log,"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));assert.equal(wire.filter(row=>row.method==="session/prompt").length,2);
  await session.updateDraft("延迟");
  const pending=await session.send("延迟","延迟",{attempt_id:"late"});
  assert.equal(pending.draft,"延迟");
  assert.equal(pending.messages.find(row=>row.id==="late")?.delivery,"written");
  await session.updateDraft("下一稿");await writeFile(log+".continue","");
  await until(async()=>session.snapshot().state==="ready");
  assert.equal((await session.send("延迟","延迟",{attempt_id:"late"})).draft,"下一稿");
  await session.updateDraft("取消");await session.send("取消");
  await until(async()=>session.snapshot().state==="ready");
  assert.equal(session.snapshot().draft,"取消");
  await session.updateDraft("继续");const from=events.length;await session.send("继续","继续",{attempt_id:"explicit",require_receipt:true});await ready(from);
  assert.equal(session.snapshot().messages.find(row=>row.id==="explicit")?.delivery,"accepted");
  await session.stop();await session.start();
  assert.equal(session.snapshot().messages.some(row=>row.id==="late"),false);
  assert.equal(session.snapshot().messages.some(row=>row.id==="explicit"),false);
  assert.equal((await session.commandOperation("explicit")).state,"accepted");
  assert.equal((await session.commandOperation("late")).state,"accepted");
  await session.send("延迟","延迟",{attempt_id:"late"});
  assert.equal((await readFile(log,"utf8")).split("\n").filter(line=>line.includes('"method":"session/prompt"')).length,5);
 }finally{await session.stop();if(previousBinary===undefined)delete process.env.HETU_OPENCODE_BIN;else process.env.HETU_OPENCODE_BIN=previousBinary;if(previousLog===undefined)delete process.env.TEST_PROTOCOL_LOG;else process.env.TEST_PROTOCOL_LOG=previousLog;}
});

test("原 Bot 轮次移出近期摘要后可精确读取，分页不带入旁聊",async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-bot-turn-")),profile=path.join(folder,"profile"),options={profile,bin:folder,directory:folder,client:"generic"};
 const bot_context={bot_ref:{bot_id:"bot_00000000-0000-4000-8000-000000000001",revision:1,sha256:"a".repeat(64)},name:"原助手",purpose:"校对"};
 let machine=new SessionMachine(options);
 try{
  const {session_id}=await machine.request({method:"create",launch:{client:"codex",surface:"gui",model:"fixed",bot_context},operation_key:"create"});
  await machine.close();
  const file=recordPath(profile,undefined,session_id),saved=JSON.parse(await readFile(file,"utf8"));
  const answer={id:"answer",turn_id:"original",role:"assistant",text:"原答复",phase:"final_answer",turn_completed:true,at:new Date().toISOString()};
  saved.thread_id="original-thread";
  saved.messages=[{...answer,id:"progress",phase:"commentary",text:"进度"},answer,...Array.from({length:130},(_,i)=>({...answer,id:`later-${i}`,turn_id:`later-${i}`,text:"旁聊"}))];
  await writeFile(file,JSON.stringify(saved));
  machine=new SessionMachine(options);
  const read={method:"read",session_id,format:"conversation",expected_bot_context:bot_context};
  const target={...read,thread_id:saved.thread_id,turn_id:"original"};
  assert.equal((await machine.request(read)).conversation.messages.length,128);
  const view=await machine.request(target);
  assert.deepEqual(view.conversation.messages.map((row:any)=>row.text),[answer.text]);
  assert.equal(view.conversation.text_read.turn_id,target.turn_id);
  assert.equal(view.conversation.text_read.thread_id,target.thread_id);
  assert.equal(view.conversation.text_read.method,"session_read");
  assert.equal((await machine.request({...target,format:"text",offset:1})).output,"答复");
  assert.deepEqual((await machine.request({...target,turn_id:"missing"})).conversation.messages,[]);
  for(const thread_id of [undefined,"other"])await assert.rejects(machine.request({...target,thread_id}),/线程/);
 }finally{await machine.close();}
});

test("后台固定结果按摘要分页，不回显原输入，普通会话目录和读取不能解除限制",async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-background-result-")),profile=path.join(folder,"profile");
 const context={bot_ref:{bot_id:"bot_00000000-0000-4000-8000-000000000001",revision:1,sha256:"a".repeat(64)},name:"原助手",purpose:"只回复固定输入",background_run:{run_id:"botrun_00000000-0000-4000-8000-000000000001",kind:"memory-upkeep"}};
 let machine=new SessionMachine({profile,bin:folder,directory:folder,client:"generic"});
 const created=await machine.request({method:"create",launch:{client:"codex",surface:"gui",model:"gpt-6.1-sol",bot_context:context},operation_key:"create"});await machine.close();
 const file=recordPath(profile,undefined,created.session_id),saved=JSON.parse(await readFile(file,"utf8")),prompt="PRIVATE_FIXED_INPUT_"+"🌿".repeat(50000),answer=JSON.stringify({changes:[{path:"MEMORY.md",content:"🌿作者偏好\n".repeat(8000)}]});
 saved.thread_id="original-background-thread";saved.messages=[{id:"original-input",role:"user",text:prompt,input_sha256:createHash("sha256").update(prompt).digest("hex"),delivery:"accepted",at:new Date().toISOString()},{id:"original-answer",role:"assistant",text:answer,at:new Date().toISOString()}];await writeFile(file,JSON.stringify(saved));
 machine=new SessionMachine({profile,bin:folder,directory:folder,client:"generic"});
 try{
  assert.equal((await machine.request({method:"list"})).total,0);
  let output="",offset:number|null=0,sha:string|undefined;
  do{const page=await machine.request({method:"background_result",session_id:created.session_id,run_id:context.background_run.run_id,offset,limit:12000,...(sha?{expected_result_sha256:sha}:{})});assert(!JSON.stringify(page).includes("PRIVATE_FIXED_INPUT_"));assert(Buffer.byteLength(JSON.stringify(page))<64000);assert.equal(page.conversation.messages[0].input_sha256,saved.messages[0].input_sha256);assert.equal(page.execution_restriction,"reply-only");output+=page.conversation.messages[1].text;offset=page.next_offset;sha=page.result_sha256;}while(offset!==null);
  assert.equal(output,answer);assert.equal(sha,createHash("sha256").update(answer).digest("hex"));
  await assert.rejects(machine.request({method:"background_result",session_id:created.session_id,run_id:"other"}),/不属于/);
  await assert.rejects(machine.request({method:"background_result",session_id:created.session_id,run_id:context.background_run.run_id,expected_result_sha256:"a".repeat(64)}),/已变化/);
  assert.equal((await machine.request({method:"describe",session_id:created.session_id})).thread_id,saved.thread_id);
  const {background_run,...ordinaryContext}=context;
  const ordinary=await machine.request({method:"create",launch:{client:"codex",surface:"gui",model:"gpt-6.1-sol",bot_context:ordinaryContext},operation_key:"ordinary"});await machine.close();
  const ordinaryFile=recordPath(profile,undefined,ordinary.session_id),original=JSON.parse(await readFile(ordinaryFile,"utf8"));original.messages=[{id:"unknown-author-input",role:"user",text:"原请求",delivery:"unknown",at:new Date().toISOString()}];await writeFile(ordinaryFile,JSON.stringify(original));
  machine=new SessionMachine({profile,bin:folder,directory:folder,client:"generic"});await machine.request({method:"read",session_id:ordinary.session_id});
  assert.deepEqual(await machine.request({method:"start",session_id:created.session_id,operation_key:"blocked-background-start"}),
    {foreground_busy:true});
  assert.equal((await machine.request({method:"list"})).total,1);
 }finally{await machine.close();}
});

for(const [client,surface] of [["codex","gui"],["claude-code","gui"],["shell","tui"]] as const)test(client+" 建议草稿核对原版本，拒绝并发旧稿且冷启动保留作者新输入",async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-suggestion-draft-")),profile=path.join(folder,"profile"),options={profile,bin:folder,directory:folder,client:"generic"};
 let machine=new SessionMachine(options);
 try{
  const created=await machine.request({method:"create",launch:{client,surface,...(client==="shell"?{}:{model:"fixed"})},operation_key:"create"});
  await machine.request({method:"draft",session_id:created.session_id,generation:created.generation,data:"原未发送稿",operation_key:"original"});
  const before=await machine.request({method:"read",session_id:created.session_id,format:"conversation"});
  await machine.request({method:"draft",session_id:created.session_id,generation:before.generation,data:"作者后来输入🌿",operation_key:"author-edit"});
  const current=await machine.request({method:"read",session_id:created.session_id,format:"conversation"});
  await assert.rejects(machine.request({method:"draft",session_id:created.session_id,generation:current.generation,expected_draft_version:before.draft_version,data:"旧建议不得覆盖",operation_key:"stale-suggestion"}),/草稿已变化/);
  assert.equal((await machine.request({method:"read",session_id:created.session_id,format:"conversation"})).draft,"作者后来输入🌿");
  await machine.close();machine=new SessionMachine(options);const reopened=await machine.request({method:"read",session_id:created.session_id,format:"conversation"});
  assert.equal(reopened.draft,"作者后来输入🌿");assert.equal(reopened.draft_version,current.draft_version);
  await machine.request({method:"draft",session_id:created.session_id,generation:reopened.generation,expected_draft_version:reopened.draft_version,data:reopened.draft+"\n\n请核对原资料",operation_key:"fixed-suggestion"});
  const final=await machine.request({method:"read",session_id:created.session_id,format:"conversation"});assert.equal(final.draft,"作者后来输入🌿\n\n请核对原资料");assert.deepEqual(final.conversation.messages,[]);
 }finally{await machine.close();}
});

test("已打开的恢复快照原子替换后仍可读取，原路径只返回新快照",async()=>{
  const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-machine-record-")),file=path.join(folder,"original.json"),previous={session_id:"original",draft:"旧稿🌿"},next={session_id:"original",draft:"新稿🌱"};
  await atomicJson(file,previous);const snapshot=await open(file,"r");
  try{
    await atomicJson(file,next);
    if(process.platform!=="win32")assert.equal((await snapshot.stat()).nlink,0);
    assert.deepEqual(await readMachineRecord(snapshot,4096),previous);
    const current=await open(file,"r");try{assert.deepEqual(await readMachineRecord(current,4096),next);}finally{await current.close();}
  }finally{await snapshot.close();}
});

test("流式原子保存与机器读取并发时保留完整身份和代次",{timeout:20000},async()=>{
  const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-machine-record-stream-")),id="terminal-11111111-1111-4111-8111-111111111111",file=recordPath(profile,undefined,id);
  const record={client:"codex",session_id:id,surface:"gui",input_generation:7,model:"fixed-model",messages:[],tools:[]},machine=new SessionMachine({profile,bin:profile,directory:profile,client:"generic"});
  await atomicJson(file,record);let finished=false,written=0;
  const writer=(async()=>{while(!finished&&written<2000)await atomicJson(file,{...record,draft_version:written++});})();
  try{
    for(let index=0;index<2000;index++){const read=await machine.request({method:"describe",session_id:id});assert.equal(read.session_id,id);assert.equal(read.generation,7);assert.equal(read.model,"fixed-model");}
    assert(written>0);
  }finally{finished=true;await writer;await machine.close();}
});

test("机器恢复读取拒绝链接、目录、超预算和无效JSON",{skip:process.platform==="win32"},async()=>{
  const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-machine-record-invalid-")),machine=new SessionMachine({profile,bin:profile,directory:profile,client:"generic"});
  const original=path.join(profile,"source.json"),record={client:"codex",session_id:"terminal-11111111-1111-4111-8111-111111111111",surface:"gui",input_generation:1};await atomicJson(original,record);
  try{
    for(const kind of ["symlink","hardlink","directory","oversize","invalid"]){
      const id="terminal-"+kind.padEnd(20,"x"),file=recordPath(profile,undefined,id);await mkdir(path.dirname(file),{recursive:true});
      if(kind==="symlink")await symlink(original,file);
      else if(kind==="hardlink")await link(original,file);
      else if(kind==="directory")await mkdir(file);
      else await writeFile(file,kind==="oversize"?" ".repeat(8*1024*1024+1):"{broken");
      await assert.rejects(machine.request({method:"describe",session_id:id}));
    }
  }finally{await machine.close();}
});
import {externalSessionDirectory} from "../src/main/agent/terminal-workspace-state.ts";

test("原会话中继回执必须完整、有界且来自普通文件，不沿符号链接读取",async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-receipts-")),file=path.join(folder,"receipts.json"),receipt={id:"original",turn_id:"",kind:"mcp",title:"hetu_call_action",server:"hetu",state:"completed",output:JSON.stringify({structuredContent:{action:"hetu.documents.create",status:"succeeded",data:{}}})};
 assert.deepEqual(await readSessionToolReceipts(folder),[]);await writeFile(file,JSON.stringify([receipt]));assert.deepEqual(await readSessionToolReceipts(folder),[receipt]);
 for(const invalid of [[{...receipt,server:"other"}],[{...receipt,output:{}}],Array(65).fill(receipt),[{...receipt,output:"x".repeat(128001)}]]){await writeFile(file,JSON.stringify(invalid));await assert.rejects(readSessionToolReceipts(folder),/回执/);}
 await writeFile(file,"{" );await assert.rejects(readSessionToolReceipts(folder));
 const linked=path.join(folder,"linked");await mkdir(linked);await symlink(file,path.join(linked,"receipts.json"));await assert.rejects(readSessionToolReceipts(linked),/回执/);
});

test("会话读取保留工具来源，完整回执按条省略；原Bot范围和代次仍核对",async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-receipt-projection-")),profile=path.join(folder,"profile");
 const context={bot_ref:{bot_id:"bot_00000000-0000-4000-8000-000000000001",revision:1,sha256:"a".repeat(64)},name:"固定助手",purpose:"界".repeat(8000)};
 let machine=new SessionMachine({profile,bin:path.join(root,"target/debug"),directory:folder,client:"generic"});
 const created=await machine.request({method:"create",launch:{client:"shell",surface:"tui",bot_context:context},operation_key:"create"});await machine.close();
 // 隔离投影夹具；真实MCP回执及Core保存由公开入口与GUI旅程另验。
 const record=recordPath(profile,undefined,created.session_id),saved=JSON.parse(await readFile(record,"utf8"));
 const tool={id:"protocol",turn_id:"turn",kind:"mcp",title:"原工具",server:"hetu",name:"hetu_call_action",state:"completed",output:"{}"};saved.tools=[tool];await writeFile(record,JSON.stringify(saved));
 const sandbox=path.join(profile,"agent-sessions/sandbox/library",created.session_id);await mkdir(sandbox,{recursive:true});await writeFile(path.join(sandbox,"receipts.json"),JSON.stringify([{...tool,id:"receipt"}]));
 machine=new SessionMachine({profile,bin:path.join(root,"target/debug"),directory:folder,client:"generic"});
 try{
  const read={method:"read",session_id:created.session_id,work_ref:null,expected_bot_context:context,format:"conversation"},first=await machine.request(read);
  assert.deepEqual(first.bot_context,context);assert.equal(first.conversation.tools[0].server,"hetu");assert.equal(first.conversation.tools[0].name,"hetu_call_action");assert.equal(first.conversation.receipts_complete,true);
  const receipts=Array.from({length:4},(_,index)=>({...tool,id:"receipt-"+index,output:JSON.stringify({structuredContent:{action:"hetu.documents.create",status:"succeeded",data:{text:"x".repeat(30000)}}})}));
  await writeFile(path.join(sandbox,"receipts.json"),JSON.stringify(receipts));const bounded=await machine.request(read);
  assert(Buffer.byteLength(JSON.stringify(bounded))<64000);assert.equal(bounded.conversation.total_receipts,4);assert.equal(bounded.conversation.receipts_complete,false);assert(bounded.conversation.receipts.length>0);for(const receipt of bounded.conversation.receipts)assert.equal(JSON.parse(receipt.output).structuredContent.data.text.length,30000);
  await assert.rejects(machine.request({...read,expected_bot_context:{...context,purpose:"另一角色"}}),/原Bot/);await assert.rejects(machine.request({...read,work_ref:{workspace_id:"other",kind:"novel",object_id:"other"}}),/此作品/);await assert.rejects(machine.request({...read,generation:first.generation+1}),/代次/);
 }finally{await machine.close();}
});

const root=path.resolve(import.meta.dirname,"../../..");
const until=async(check:()=>Promise<boolean>)=>{const deadline=Date.now()+5000;while(!await check()){assert(Date.now()<deadline,"真实执行端未在期限内返回");await new Promise(resolve=>setTimeout(resolve,20));}};

test("终端输入仅合并未派发字节，尺寸保持顺序，关闭等待原回执",async()=>{
  const first=Promise.withResolvers<void>(),started=Promise.withResolvers<void>(),calls:any[]=[];
  const queue=new TerminalWriteQueue(async input=>{calls.push(structuredClone(input));if(calls.length===1){started.resolve();await first.promise;}return {state:"succeeded"};},error=>{throw error;});
  const target={session_id:"original",generation:1},initial=queue.enqueue({method:"session_input",...target,data:"先"});await started.promise;
  const pending=[queue.enqueue({method:"session_input",...target,data:"中文"}),queue.enqueue({method:"session_input",...target,data:"🍃\r"}),queue.enqueue({method:"session_resize",...target,cols:80,rows:24}),queue.enqueue({method:"session_resize",...target,cols:100,rows:30}),queue.enqueue({method:"session_input",...target,data:"后"})];
  let flushed=false;const flush=queue.flush().then(()=>{flushed=true;});await Promise.resolve();assert.equal(flushed,false);assert.equal(calls[0].data,"先");first.resolve();await Promise.all([initial,...pending,flush]);
  assert.deepEqual(calls.map(({operation_key,...input})=>input),[{method:"session_input",...target,data:"先"},{method:"session_input",...target,data:"中文🍃\r"},{method:"session_resize",...target,cols:100,rows:30},{method:"session_input",...target,data:"后"}]);assert.equal(new Set(calls.map(input=>input.operation_key)).size,4);assert.equal(flushed,true);
});

test("终端未知回执冻结后续输入，不换键重发",async()=>{
  const first=Promise.withResolvers<void>(),started=Promise.withResolvers<void>(),calls:any[]=[],errors:Error[]=[];
  const queue=new TerminalWriteQueue(async input=>{calls.push(input);started.resolve();await first.promise;return {state:"unknown"};},error=>errors.push(error));
  const target={session_id:"original",generation:1},initial=queue.enqueue({method:"session_input",...target,data:"原输入"});await started.promise;
  const next=queue.enqueue({method:"session_input",...target,data:"后续输入"}),settled=Promise.allSettled([initial,next]);first.resolve();assert((await settled).every(result=>result.status==="rejected"));
  await assert.rejects(queue.flush(),/待核对/);await assert.rejects(queue.enqueue({method:"session_input",...target,data:"再输入"}),/待核对/);assert.equal(calls.length,1);assert.equal(errors.length,1);
});

test("终端输入不跨代次合并，超预算不进入派发队列",async()=>{
  const first=Promise.withResolvers<void>(),started=Promise.withResolvers<void>(),calls:any[]=[],errors:Error[]=[];
  const queue=new TerminalWriteQueue(async input=>{calls.push(input);if(calls.length===1){started.resolve();await first.promise;}return {state:"succeeded"};},error=>errors.push(error));
  const target={session_id:"original"},initial=queue.enqueue({method:"session_input",...target,generation:1,data:"一"});await started.promise;
  const second=queue.enqueue({method:"session_input",...target,generation:2,data:"二"}),third=queue.enqueue({method:"session_input",...target,generation:3,data:"三"});
  await assert.rejects(queue.enqueue({method:"session_input",...target,generation:3,data:"超".repeat(30000)}),/预算/);first.resolve();await Promise.all([initial,second,third]);await queue.flush();assert.deepEqual(calls.map(input=>input.generation),[1,2,3]);assert.deepEqual(calls.map(input=>input.data),["一","二","三"]);assert.equal(errors.length,1);
});

test("GUI投影保留原消息，长草稿按原版本分页并在重开后回读",{skip:process.platform==="win32",timeout:20000},async()=>{
  const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-bot-draft-")),binary=path.join(folder,"opencode"),profile=path.join(folder,"profile"),log=path.join(folder,"wire.jsonl");
  await writeFile(log,"");await writeFile(binary,acp.replace("NODE",process.execPath).replace("FIXTURE_VERSION","2.0.14"),{mode:0o700});
  const previousBinary=process.env.HETU_OPENCODE_BIN,previousLog=process.env.TEST_PROTOCOL_LOG;process.env.HETU_OPENCODE_BIN=binary;process.env.TEST_PROTOCOL_LOG=log;
  let machine=new SessionMachine({profile,bin:path.join(root,"target/debug"),directory:folder,client:"generic"});
  try{
    const created=await machine.request({method:"create",launch:{client:"opencode",surface:"gui",model:"test-model"},operation_key:"create"});
    const started=await machine.request({method:"start",session_id:created.session_id,generation:created.generation,operation_key:"start"});
    const draft="长草稿🍃\n".repeat(2500),write={method:"draft",session_id:started.session_id,generation:started.generation,operation_key:"draft",data:draft};
    const original=await machine.request(write),record=JSON.parse(await readFile(recordPath(profile,undefined,started.session_id),"utf8"));
    const directory=externalSessionDirectory(profile,{workspace:record.cwd,accessDirectory:folder,localSettings:true,title:"验收"},record.external_state.id,"opencode"),receipt={id:"original-receipt",turn_id:"",kind:"mcp",title:"hetu_call_action",server:"hetu",state:"completed",output:"{}"};
    await writeFile(path.join(directory,"receipts.json"),JSON.stringify([receipt]));await machine.close();machine=new SessionMachine({profile,bin:path.join(root,"target/debug"),directory:folder,client:"generic"});
    const view=await machine.request({method:"read",session_id:started.session_id,format:"conversation"});assert.equal(view.draft_complete,false);assert.equal(view.draft_read.method,"draft_read");assert.deepEqual(view.conversation.receipts,[receipt],"重开读取原协议目录，不回退沙箱或启动引擎");assert(Buffer.byteLength(JSON.stringify(view))<64000);
    let text="",offset=0;
    do{const page=await machine.request({method:"draft_read",session_id:started.session_id,expected_draft_version:view.draft_version,offset,limit:4000});text+=page.draft;offset=page.next_offset;}while(offset!==null);
    assert.equal(text,draft);await assert.rejects(machine.request({method:"draft_read",session_id:started.session_id,expected_draft_version:view.draft_version+1,offset:0}),/草稿版本已变化/);
    assert.deepEqual(await machine.request(write),JSON.parse(JSON.stringify(original)),"原草稿键回读不派发新输入");
    assert.equal((await readFile(log,"utf8")).split("\n").filter(line=>line.includes('"method":"session/prompt"')).length,0);
  }finally{await machine.close();if(previousBinary===undefined)delete process.env.HETU_OPENCODE_BIN;else process.env.HETU_OPENCODE_BIN=previousBinary;if(previousLog===undefined)delete process.env.TEST_PROTOCOL_LOG;else process.env.TEST_PROTOCOL_LOG=previousLog;}
});

test("结构化引擎启动固定模型后仍应用原强度，未适配的速度不创建替代会话",{skip:process.platform==="win32",timeout:20000},async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-fixed-model-effort-")),profile=path.join(folder,"profile"),binary=path.join(folder,"opencode"),wire=path.join(folder,"wire.jsonl");
 await writeFile(wire,"");await writeFile(binary,acpEffort.replace("NODE",process.execPath).replace("FIXTURE_VERSION","2.0.14"),{mode:0o700});
 const before={HETU_OPENCODE_BIN:process.env.HETU_OPENCODE_BIN,TEST_PROTOCOL_LOG:process.env.TEST_PROTOCOL_LOG};process.env.HETU_OPENCODE_BIN=binary;process.env.TEST_PROTOCOL_LOG=wire;
 const machine=new SessionMachine({profile,bin:path.join(root,"target/debug"),directory:folder,client:"generic"});
 try{
  await assert.rejects(machine.request({method:"create",launch:{client:"opencode",surface:"gui",model:"test-model",service_tier:"fast"},operation_key:"unsupported-speed"}),/速度启动适配/);
  assert.equal((await machine.request({method:"list"})).total,0);
  const created=await machine.request({method:"create",launch:{client:"opencode",surface:"gui",model:"test-model",reasoning_effort:"high"},operation_key:"fixed-choice"});
  const started=await machine.request({method:"start",session_id:created.session_id,generation:created.generation,operation_key:"fixed-start"});assert.equal(started.reasoning_effort,"high");
  const target={session_id:started.session_id,generation:started.generation};
  const send={method:"send",...target,data:"固定协议请求",operation_key:"fixed-send"};
  const pending=await machine.request(send);
  assert.equal(pending.state,"unknown");assert.equal(pending.delivery,"written");
  assert.equal((await machine.request(send)).state,"unknown");
  await assert.rejects(machine.request({...send,operation_key:"other-send"}),/待核对/);
  await until(async()=>(await readFile(wire,"utf8")).split("\n").filter(Boolean).some(line=>JSON.parse(line).method==="session/prompt"));
  await until(async()=>(await machine.request({method:"read",session_id:target.session_id,format:"conversation"})).external.approvals.length===1);
  await machine.request({...target,method:"approve",approval_id:"permission-fixed",option_id:"allow-once",operation_key:"fixed-approve"});
  const receipt=()=>machine.request({method:"operation",operation_key:send.operation_key});
  await until(async()=>(await receipt()).state==="succeeded");
  assert.equal((await receipt()).result.delivery,"accepted");
  assert.ok((await receipt()).result.turn_id);
  const frames=(await readFile(wire,"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));
  assert(frames.some(row=>row.method==="session/set_model"&&row.params.modelId==="test-model"));assert(frames.some(row=>row.method==="session/set_config_option"&&row.params.value==="high"));assert.equal(frames.filter(row=>row.method==="session/prompt").length,1);
 }finally{await machine.close();for(const [key,value] of Object.entries(before)){if(value===undefined)delete process.env[key];else process.env[key]=value;}}
});

test("随包机器宿主只接回存活的原 Shell，旧代次与停止后恢复均拒绝",{skip:process.platform==="win32",timeout:15000},async()=>{
 const {SessionMachine:BundledMachine}=await import("../dist/agent-machine-service.mjs");
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-shell-restore-"));
 const machine=new BundledMachine({profile,bin:path.join(root,"target/debug"),directory:profile,client:"generic"});
 const session_id="terminal-"+randomUUID(),identity={profile,record:recordPath(profile,undefined,session_id)};
 const terminal=new ProcessSession({profile,id:session_id,cwd:path.join(profile,"agent-sessions","sandbox","library",session_id),launch:{client:"shell",surface:"tui"},machineNodeBinary:process.execPath,ptyHostScript:path.resolve(import.meta.dirname,"../dist/agent-pty-host.cjs"),emit:()=>{}});
 try{
  const first=await terminal.start(),pid=(await readPtyEndpoint(identity))?.enginePid;
  assert.ok(pid);
  await terminal.terminalInput("HETU_RESTORE_MARK=original\r",first.generation!);
  await terminal.detach();
  const restore={method:"restore",session_id,generation:first.generation,operation_key:"resume-live"};
  const resumed=await machine.request(restore);
  assert(resumed.generation>first.generation!);
  assert.equal((await readPtyEndpoint(identity))?.enginePid,pid);
  const input={method:"input",session_id,data:`printf '\\nLIVE:%s:%s\\n' "$$" "$HETU_RESTORE_MARK"\r`,operation_key:"live-input"};
  await assert.rejects(machine.request({...input,generation:first.generation}),/代次/);
  await machine.request({...input,generation:resumed.generation});
  await until(async()=>String((await machine.request({method:"read",session_id})).output).includes(`LIVE:${pid}:original`));
  const stopped=await machine.request({method:"stop",session_id,generation:resumed.generation,operation_key:"stop-live"});
  await assert.rejects(machine.request({...restore,generation:stopped.generation,operation_key:"restore-stopped"}),/原 Shell/);
  assert.equal(await readPtyEndpoint(identity),undefined);
 }finally{await machine.close();await terminal.stop();}
});

test("无窗口PTY保持原身份与代次；restore不以新Shell冒充线程恢复",{skip:process.platform==="win32",timeout:15000},async()=>{
  const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-machine-"));
  const machine=new SessionMachine({profile:path.join(folder,"profile"),bin:path.join(root,"target/debug"),directory:folder,client:"generic"});
  try{
    const created=await machine.request({method:"create",launch:{client:"shell",surface:"tui"},operation_key:"create"});
    await assert.rejects(machine.request({method:"restore",session_id:created.session_id,generation:created.generation,operation_key:"invalid-restore"}),/原生线程身份/);
    const started=await machine.request({method:"start",session_id:created.session_id,generation:created.generation,operation_key:"start"});
    const input={method:"input",session_id:started.session_id,generation:started.generation,data:"printf 'HETU-MACHINE-RESTORE-OK\\n'\r",operation_key:"input"};
    const delivered=await machine.request(input);assert.equal(delivered.delivery,"written");
    await until(async()=>String((await machine.request({method:"read",session_id:started.session_id})).output).includes("HETU-MACHINE-RESTORE-OK"));
    const first=await machine.request({method:"read",session_id:started.session_id,limit:8});
    assert.equal(first.terminal_output_end,first.total_units);
    assert.equal(first.terminal_replay_sizes[0].offset,0);
    const next=await machine.request({method:"read",session_id:started.session_id,offset:first.next_offset,limit:8,expected_generation:first.generation,expected_sequence:first.terminal_sequence});
    assert.equal(next.terminal_output_end,first.terminal_output_end);
    assert.equal(next.terminal_replay_sizes,undefined);
    await machine.request({method:"stop",session_id:started.session_id,generation:started.generation,operation_key:"stop"});
    assert.deepEqual(await machine.request(input),JSON.parse(JSON.stringify(delivered)),"原键回读不受新输入代次影响");
    await assert.rejects(machine.request({...input,operation_key:"stale"}),/代次/);
    await assert.rejects(machine.request({...input,data:"different"}),/不能更换输入/);
  }finally{await machine.close();}
});

test("PTY重开保留固定模型和存储位置；配置选择器变化拒绝启动",{skip:process.platform==="win32",timeout:15000},async()=>{
  const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-tui-config-")),binary=path.join(folder,"claude"),log=path.join(folder,"argv.json"),profile=path.join(folder,"profile"),cwd=path.join(folder,"sandbox");
  await writeFile(binary,`#!${process.execPath}\nimport {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(log)},JSON.stringify(process.argv.slice(2)));setInterval(()=>{},1000);\n`,{mode:0o700});
  const oldBinary=process.env.HETU_CLAUDE_CODE_BIN,oldConfig=process.env.CLAUDE_CONFIG_DIR;
  process.env.HETU_CLAUDE_CODE_BIN=binary;process.env.CLAUDE_CONFIG_DIR=path.join(folder,"config-a");
  const options={id:"terminal-12345678-1234-4234-8234-123456789abc",launch:{client:"claude-code",surface:"tui" as const,model:"fixed-model"},profile,cwd,emit:()=>{}};
  let session=new ProcessSession(options);
  try{
    await session.start();await until(async()=>{try{return JSON.parse(await readFile(log,"utf8")).includes("fixed-model");}catch{return false;}});
    await session.stop();session=new ProcessSession({...options,launch:{client:"claude-code",surface:"tui"}});
    await session.start();assert.equal(session.snapshot().model,"fixed-model");await session.stop();
    process.env.CLAUDE_CONFIG_DIR=path.join(folder,"config-b");
    await assert.rejects(session.start(),/存储目录已变化/);
  }finally{await session.stop();if(oldBinary===undefined)delete process.env.HETU_CLAUDE_CODE_BIN;else process.env.HETU_CLAUDE_CODE_BIN=oldBinary;if(oldConfig===undefined)delete process.env.CLAUDE_CONFIG_DIR;else process.env.CLAUDE_CONFIG_DIR=oldConfig;}
});

test("Hermes旧终端固定原profile，新活动选择不改写旧会话",{skip:process.platform==="win32",timeout:15000},async()=>{
  const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-hermes-profile-")),home=path.join(folder,"hermes"),binary=path.join(folder,"hermes-cli"),log=path.join(folder,"home.txt");
  for(const name of ["first","second"])await mkdir(path.join(home,"profiles",name),{recursive:true});
  await writeFile(path.join(home,"active_profile"),"first\n");
  await writeFile(binary,`#!${process.execPath}\nimport {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(log)},process.env.HERMES_HOME);setInterval(()=>{},1000);\n`,{mode:0o700});
  const priorBinary=process.env.HETU_HERMES_BIN,priorHome=process.env.HERMES_HOME;
  process.env.HETU_HERMES_BIN=binary;process.env.HERMES_HOME=home;
  const session=new ProcessSession({id:"terminal-12345678-1234-4234-8234-abcdef123456",launch:{client:"hermes",surface:"tui"},profile:path.join(folder,"profile"),cwd:path.join(folder,"sandbox"),emit:()=>{}});
  try{
    await session.start();await until(async()=>{try{return await readFile(log,"utf8")===path.join(home,"profiles","first");}catch{return false;}});await session.stop();
    await writeFile(path.join(home,"active_profile"),"second\n");await session.start();
    assert.equal(session.snapshot().storage_binding?.profile?.name,"first");
  }finally{await session.stop();if(priorBinary===undefined)delete process.env.HETU_HERMES_BIN;else process.env.HETU_HERMES_BIN=priorBinary;if(priorHome===undefined)delete process.env.HERMES_HOME;else process.env.HERMES_HOME=priorHome;}
});

test("CodeBuddy 终端配置漂移时保留原会话并拒绝替代启动", {skip:process.platform==="win32",timeout:15000}, async()=>{
  const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-codebuddy-tui-config-"));
  const binary=path.join(folder,"codebuddy"), log=path.join(folder,"cwd.txt"), cwd=path.join(folder,"sandbox");
  await writeFile(binary,`#!${process.execPath}\nimport {writeFileSync} from 'node:fs';writeFileSync(${JSON.stringify(log)},process.cwd());setInterval(()=>{},1000);\n`,{mode:0o700});
  const override="CODEBUDDY_PROJECT_CONFIG_DIR";
  const priorBinary=process.env.HETU_CODEBUDDY_BIN, priorConfig=process.env[override];
  process.env.HETU_CODEBUDDY_BIN=binary;
  process.env[override]="nested/profile";
  const options={id:"terminal-12345678-1234-4234-8234-afbcde123456",launch:{client:"codebuddy",surface:"tui" as const},
    profile:path.join(folder,"profile"),cwd,emit:()=>{}};
  let session=new ProcessSession(options);
  try {
    await session.start();
    await until(async()=>{try{return !!await readFile(log,"utf8");}catch{return false;}});
    const actualCwd=await readFile(log,"utf8");
    assert.equal(session.snapshot().storage_binding?.directories.find(row=>row.name===override)?.canonical,path.join(actualCwd,"nested/profile"));
    await session.stop();
    session=new ProcessSession(options);
    process.env[override]="other-profile";
    await assert.rejects(session.start(),/存储目录已变化/);
    process.env[override]="nested/profile";
    await session.start();
  } finally {
    await session.stop();
    if(priorBinary===undefined)delete process.env.HETU_CODEBUDDY_BIN;else process.env.HETU_CODEBUDDY_BIN=priorBinary;
    if(priorConfig===undefined)delete process.env[override];else process.env[override]=priorConfig;
  }
});

test("桌面原键与接管会话持久恢复，不缓存像素或把not_found当作成功",async()=>{
  const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-execution-journal-")),journal=new ExternalExecutionJournal(folder);
  const session="computer-12345678-1234-4234-8234-abcdef123456";
  const input={method:"takeover",session_id:session,operation_key:"take"};
  await journal.before(undefined,"computer",input);await journal.after(undefined,"computer","take",{status:"unknown"});
  await assert.rejects(journal.before(undefined,"computer",{...input,method:"act",operation_key:"other"}),/待核对/);
  await journal.after(undefined,"computer","take",{status:"succeeded",data:{state:"not_found"}});
  assert.equal((await journal.read())[0].state,"unknown");
  await journal.observed(undefined,{session_id:session},{app:{pid:123},window:{window_id:456},control:{state:"active"},screenshot:{data:"not-persisted"}});
  await journal.controlled(undefined,input,{result:{state:"taken_over"}});
  const reopened=new ExternalExecutionJournal(folder);
  assert.deepEqual(await reopened.computerSession(),{session_id:session,pid:123,window_id:456,state:"taken_over"});
  await journal.after(undefined,"computer","take",{status:"succeeded",data:{state:"succeeded"}});
  await journal.before(undefined,"computer",{...input,method:"act",operation_key:"other"});
});

test("宿主跨工作面的同范围写入等待原回执，其他领域独立，未知不解除围栏",async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-host-dispatch-")),journal=new ExternalExecutionJournal(folder),gate=Promise.withResolvers<void>(),started=Promise.withResolvers<void>(),order:string[]=[];
 const write=(key:string)=>({method:"session_resize",session_id:"original",operation_key:key,cols:80,rows:24});
 const first=journal.dispatch(undefined,"bots",write("first"),async()=>{await journal.before(undefined,"bots",write("first"));order.push("first");started.resolve();await gate.promise;await journal.after(undefined,"bots","first",{status:"succeeded"});});await started.promise;
 const second=journal.dispatch(undefined,"bots",write("second"),async()=>{await journal.before(undefined,"bots",write("second"));order.push("second");await journal.after(undefined,"bots","second",{status:"succeeded"});});
 const stop={method:"session_stop",session_id:"original",operation_key:"stop"};await journal.dispatch(undefined,"bots",stop,async()=>{await journal.before(undefined,"bots",stop);order.push("stop");await journal.after(undefined,"bots","stop",{status:"succeeded"});});
 await journal.dispatch(undefined,"computer",{method:"act"},async()=>{order.push("computer");});assert.deepEqual(order,["first","stop","computer"]);gate.resolve();await Promise.all([first,second]);assert.deepEqual(order,["first","stop","computer","second"]);
 await journal.dispatch(undefined,"bots",write("unknown"),async()=>{await journal.before(undefined,"bots",write("unknown"));await journal.after(undefined,"bots","unknown",{status:"unknown"});});
 await assert.rejects(journal.dispatch(undefined,"bots",write("new"),()=>journal.before(undefined,"bots",write("new"))),/待核对/);assert.equal((await journal.read()).find(row=>row.operation_key==="unknown").state,"unknown");
});

test("待确认的 Bot 发送只允许同代次原会话的答复和草稿", async () => {
 const folder = await mkdtemp(path.join(os.tmpdir(), "hetu-bot-reply-journal-"));
 const journal = new ExternalExecutionJournal(folder);
 const send = { method: "session_send", session_id: "original", generation: 7, operation_key: "send" };
 await journal.before(undefined, "bots", send);
 await journal.after(undefined, "bots", send.operation_key, { status: "unknown" });
 const answer = { ...send, method: "session_approve", operation_key: "answer", approval_id: "permission-fixed" };
 const draft = { ...send, method: "session_draft", operation_key: "draft", data: "下一轮草稿" };
 for (const input of [{ ...answer, session_id: "other" }, { ...answer, generation: 8 }, { ...draft, generation: 8 }])
  await assert.rejects(journal.before(undefined, "bots", input), /原操作结果待核对/);
 await journal.before(undefined, "bots", draft);
 await journal.after(undefined, "bots", draft.operation_key, { status: "succeeded" });
 await journal.before(undefined, "bots", answer);
 await journal.after(undefined, "bots", answer.operation_key, { status: "succeeded" });
 assert.equal((await journal.read()).find(row => row.operation_key === send.operation_key).state, "unknown");
 await assert.rejects(journal.before(undefined, "bots", { ...send, operation_key: "resend" }), /原操作结果待核对/);
});

test("状态轮询完成前不投递待答写入，读取失败后原操作仍只执行一次",async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-poll-response-")),journal=new ExternalExecutionJournal(folder),started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>(),order:string[]=[];
 const read=journal.dispatch(undefined,"bots",{method:"session_get",session_id:"original"},async()=>{order.push("read");started.resolve();await release.promise;throw Error("读取回执丢失");});
 const failedRead=assert.rejects(read,/读取回执丢失/);await started.promise;
 const input={method:"session_respond",session_id:"original",request_id:"fixed-request",operation_key:"answer"};
 const answer=journal.dispatch(undefined,"bots",input,async()=>{await journal.before(undefined,"bots",input);order.push("answer");await journal.after(undefined,"bots","answer",{status:"succeeded"});});
 assert.deepEqual(order,["read"]);release.resolve();await Promise.all([failedRead,answer]);assert.deepEqual(order,["read","answer"]);
 const recovered=await new ExternalExecutionJournal(folder).read();assert.equal(recovered.length,1);assert.equal(recovered[0].operation_key,"answer");assert.equal(recovered[0].state,"succeeded");
});

test("Bot目录共享同一在途读取，写入后的新读取仍等待原写入",async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-catalog-dispatch-")),journal=new ExternalExecutionJournal(folder),gate=Promise.withResolvers<void>(),started=Promise.withResolvers<void>(),order:string[]=[];
 const input={method:"list",limit:128},read=()=>journal.dispatch(undefined,"bots",input,async()=>{order.push("catalog");started.resolve();await gate.promise;return {revision:1};});
 const first=read();await started.promise;const shared=read();
 const write=journal.dispatch(undefined,"bots",{method:"update",operation_key:"fixed-update"},async()=>{order.push("write");return {revision:2};});
 const after=journal.dispatch(undefined,"bots",input,async()=>{order.push("after");return {revision:2};});
 try{assert.equal(first,shared);assert.deepEqual(order,["catalog"]);}finally{gate.resolve();await Promise.all([first,shared,write,after]);}
 assert.deepEqual(order,["catalog","write","after"]);
 assert.deepEqual(await after,{revision:2});
});

test("Bot纯能力发现不等待轮询，原会话读取和写入顺序保持",async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-discovery-dispatch-")),journal=new ExternalExecutionJournal(folder),gate=Promise.withResolvers<void>(),started=Promise.withResolvers<void>(),order:string[]=[];
 const read=journal.dispatch(undefined,"bots",{method:"session_get",session_id:"original"},async()=>{order.push("session");started.resolve();await gate.promise;});await started.promise;
 const catalogs=["capabilities","providers","templates"].map(method=>journal.dispatch(undefined,"bots",{method},async()=>{order.push(method);return {method};}));
 const write=journal.dispatch(undefined,"bots",{method:"session_respond",operation_key:"original-answer"},async()=>{order.push("answer");});
 await new Promise<void>(resolve=>setImmediate(resolve));
 try{assert.deepEqual(order,["session","capabilities","providers","templates"]);}finally{gate.resolve();await Promise.all([read,write,...catalogs]);}
 assert.equal(order.at(-1),"answer");
});

test("原键查询隔开目录快照，不能让恢复后的读取复用较早目录",async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-recovered-catalog-")),journal=new ExternalExecutionJournal(folder),gate=Promise.withResolvers<void>(),started=Promise.withResolvers<void>(),order:string[]=[];
 const input={method:"list",limit:128},first=journal.dispatch(undefined,"bots",input,async()=>{order.push("before");started.resolve();await gate.promise;return 1;});await started.promise;
 const operation=journal.dispatch(undefined,"bots",{method:"operation",operation_key:"original-create"},async()=>{order.push("recover");return {state:"succeeded"};});
 const after=journal.dispatch(undefined,"bots",input,async()=>{order.push("after");return 2;});
 gate.resolve();await Promise.all([first,operation,after]);assert.equal(await after,2);assert.deepEqual(order,["before","recover","after"]);
});

test("MCP原登录链接读取保留原操作键，不能误入写入账本或改变原结果",async()=>{
 const {externalRequestWrites}=await import("../src/main/external-execution.ts");
 for(const method of ["operation","mcp_login","session_mcp_login"])assert.equal(externalRequestWrites({method,operation_key:"original"}),false);
 for(const method of ["mcp_action","session_mcp_action","draft"])assert.equal(externalRequestWrites({method,operation_key:"original"}),true);
});

test("明确未派发的尺寸变化不冻结离开，未知尺寸和真实输入仍沿原键阻断",async()=>{
 for(const kind of ["unsent-resize","unknown-resize","unsent-input"]){
  const calls:any[]=[],errors:Error[]=[];
  const queue=new TerminalWriteQueue(async input=>{calls.push(input);if(calls.length===1)throw Object.assign(Error("尺寸或输入未完成。"),{notSent:kind!=="unknown-resize"});return {state:"succeeded"};},error=>errors.push(error));
  const target={session_id:"original",generation:1};
  const input=kind==="unsent-input"?{method:"session_input" as const,...target,data:"保留原输入"}:{method:"session_resize" as const,...target,cols:80,rows:24};
  await assert.rejects(queue.enqueue(input),/未完成/);
  if(kind==="unsent-resize"){
   await queue.flush();assert.equal(errors.length,0);await queue.enqueue({method:"session_input",...target,data:"继续原聊天"});await queue.flush();assert.equal(calls.length,2);assert.notEqual(calls[0].operation_key,calls[1].operation_key);
  }else{await assert.rejects(queue.flush(),/未完成/);await assert.rejects(queue.enqueue({method:"session_input",...target,data:"不能自动重发"}),/未完成/);assert.equal(calls.length,1);assert.equal(errors.length,1);}
 }
});

test("读取资料只等待原输入，单独的尺寸请求可在后台完成",async()=>{
 const resize=Promise.withResolvers<{state:string}>(),input=Promise.withResolvers<{state:string}>();
 const started=Promise.withResolvers<void>();
 const queue=new TerminalWriteQueue(async request=>{
  if(request.method==="session_resize")return resize.promise;
  started.resolve();
  return input.promise;
 },()=>{});
 const target={session_id:"original",generation:1};
 const resizing=queue.enqueue({method:"session_resize",...target,cols:82,rows:25});
 await queue.flush("input");
 const typing=queue.enqueue({method:"session_input",...target,data:"保留原输入"});
 let ready=false;
 const opening=queue.flush("input").then(()=>{ready=true;});
 resize.resolve({state:"succeeded"});
 await started.promise;
 assert.equal(ready,false);
 input.resolve({state:"succeeded"});
 await Promise.all([resizing,typing,opening]);
 await queue.flush("input");
});
