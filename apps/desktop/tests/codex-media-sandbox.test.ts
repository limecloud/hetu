import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdtemp, mkdir, readFile, realpath, rm, stat, writeFile} from "node:fs/promises";
import {createServer} from "node:http";
import os from "node:os";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {test} from "node:test";
import {CodexRpc} from "../src/main/agent/codex-rpc.ts";
import type {CodexWireMessage} from "../src/main/agent/codex-rpc.ts";

const root = path.resolve(import.meta.dirname, "../../..");
const codex = process.env.HETU_TEST_MEDIA_CODEX;
const ffmpeg = process.env.HETU_TEST_FFMPEG;

type MediaChunk = {
  asset_ref: unknown;
  offset: number;
  blob_sha256: string;
  base64: string;
  size_bytes: number;
  next_offset: number | null;
};

function hash(bytes: Buffer | string) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function waitFor<T>(check: () => T | undefined | Promise<T | undefined>) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const observed = await check();
    if (observed !== undefined) return observed;
    await delay(50);
  }
  throw Error("未观察到预期的媒体处理状态。");
}

// 本机服务只发出预先约定的工具请求。媒体处理和轮次终态来自实际引擎。
function mediaTurnProvider(commands: {interrupt: string; resume: string}) {
  let requested = 0;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url?.split("?")[0] !== "/v1/responses") {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const block of request) chunks.push(block);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const confirmed = (body.input ?? []).some((item: {type: string; call_id?: string}) =>
      item.type === "function_call_output" && item.call_id === "call_resume");
    const resuming = JSON.stringify(body.input).includes("从原线程继续媒体处理");
    const key = resuming ? "resume" : "interrupt";
    const id = `resp_hetu_${++requested}`;
    const result = {id, object: "response", created_at: Math.floor(Date.now() / 1000),
      model: body.model, status: "in_progress", output: []};
    const emit = (type: string, data: object) => response.write(
      `event: ${type}\ndata: ${JSON.stringify({type, ...data})}\n\n`,
    );
    response.writeHead(200, {"Content-Type": "text/event-stream"});
    emit("response.created", {response: result});
    const stdout = "已完成媒体处理。";
    const argumentsJson = JSON.stringify({cmd: commands[key], yield_time_ms: 10000});
    const item = confirmed
      ? {id: `msg_${id}`, type: "message", role: "assistant", status: "completed",
        content: [{type: "output_text", text: stdout, annotations: []}]}
      : {id: `fc_${id}`, type: "function_call", name: "exec_command", call_id: `call_${key}`,
        arguments: argumentsJson, status: "completed"};
    emit("response.output_item.added", {output_index: 0,
      item: {...item, status: "in_progress", ...(confirmed ? {content: []} : {arguments: ""})}});
    if (confirmed) {
      emit("response.content_part.added", {item_id: item.id, output_index: 0, content_index: 0,
        part: {type: "output_text", text: "", annotations: []}});
      emit("response.output_text.delta", {item_id: item.id, output_index: 0, content_index: 0, delta: stdout});
      emit("response.output_text.done", {item_id: item.id, output_index: 0, content_index: 0, text: stdout});
    } else {
      emit("response.function_call_arguments.delta", {item_id: item.id, output_index: 0, delta: argumentsJson});
      emit("response.function_call_arguments.done", {item_id: item.id, output_index: 0, arguments: argumentsJson});
    }
    emit("response.output_item.done", {output_index: 0, item});
    emit("response.completed", {response: {...result, status: "completed", output: [item],
      usage: {input_tokens: 10, output_tokens: 10, total_tokens: 20}}});
    response.end();
  });
  return {server, requested: () => requested};
}

function shellArgument(value: string) {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

test("真实 Codex 媒体命令遵守工作目录、确认终止并接续原连接和派生记录", {
  skip: !codex || !ffmpeg || process.platform === "win32",
  timeout: 90000,
}, async (context) => {
  const directory = await realpath(await mkdtemp(path.join(os.tmpdir(), "hetu-codex-media-")));
  context.after(() => rm(directory, {recursive: true, force: true}));
  const scratch = path.join(directory, "session");
  const workspace = path.join(directory, "work");
  const connection = path.join(directory, "business");
  const sentinel = path.join(directory, "outside.txt");
  await mkdir(scratch);
  await writeFile(sentinel, "outside");
  const fixture = JSON.parse(execFileSync(path.join(root, "target/debug/examples/baseline_fixture"),
    [workspace, connection], {encoding: "utf8", timeout: 20000}));
  const call = (action: string, input: object) => {
    const output = execFileSync(path.join(root, "target/debug/hetu"),
      ["--client", "codex", "--collaboration-dir", connection, "call", action, "--input", "-", "--json"], {
        env: {...process.env, HETU_LOCAL_SETTINGS_DIR: path.join(directory, "settings")},
        input: JSON.stringify({...input, management_ref: fixture.grants.video}),
        encoding: "utf8", maxBuffer: 8 * 1024 * 1024, timeout: 15000,
      });
    const result = JSON.parse(output);
    assert.equal(result.status, "succeeded", output);
    return result;
  };
  const work = fixture.video;
  const source = call("hetu.video.media.get", {work_ref: work, media_ref: fixture.second}).data.media.asset_ref;
  const chunks: Buffer[] = [];
  let offset: number | null = 0;
  let sourceSha = "";
  do {
    const part: MediaChunk = call("hetu.assets.read_blob", {work_ref: work, asset_ref: source, offset, length: 24000}).data;
    assert.deepEqual(part.asset_ref, source);
    assert.equal(part.offset, offset);
    sourceSha ||= part.blob_sha256;
    assert.equal(part.blob_sha256, sourceSha);
    const bytes = Buffer.from(part.base64, "base64");
    assert.equal(bytes.length, part.size_bytes);
    chunks.push(bytes);
    offset = part.next_offset;
  } while (offset !== null);
  const sourceBytes = Buffer.concat(chunks);
  assert.equal(hash(sourceBytes), sourceSha);
  await writeFile(path.join(scratch, "source.mp4"), sourceBytes);

  const filters = ["-map", "0:v:0", "-vf", "hue=s=0:enable='gte(t,1)*lt(t,3)'",
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-qp", "0"];
  const provider = mediaTurnProvider({
    interrupt: `printf '%s' "$$" > turn-media.pid; exec ${shellArgument(ffmpeg!)} -nostdin -v error -stream_loop -1 -re -i source.mp4 -t 30 -map 0:v:0 -c:v libx264 turn-cancelled.mp4`,
    resume: [ffmpeg!, "-nostdin", "-v", "error", "-i", "source.mp4", ...filters, "derived.mp4"].map(shellArgument).join(" "),
  });
  context.after(() => { provider.server.close(); });
  await new Promise<void>((resolve, reject) => {
    provider.server.once("error", reject);
    provider.server.listen(0, "127.0.0.1", resolve);
  });
  const providerAddress = provider.server.address();
  assert(providerAddress && typeof providerAddress !== "string");
  const codexSettings = path.join(directory, "codex");
  await mkdir(codexSettings);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.toLowerCase().endsWith("_proxy")));
  let processOutput = "";
  const notifications: CodexWireMessage[] = [];
  const rpc = new CodexRpc({
    binary: codex!, args: ["app-server", "-c", 'model_provider="hetu-loopback"',
      "-c", 'model_providers.hetu-loopback.name="Hetu loopback"',
      "-c", `model_providers.hetu-loopback.base_url="http://127.0.0.1:${providerAddress.port}/v1"`,
      "-c", "model_providers.hetu-loopback.requires_openai_auth=false",
      "-c", "model_providers.hetu-loopback.supports_websockets=false",
      "-c", 'model_providers.hetu-loopback.wire_api="responses"', "-c", "analytics.enabled=false"],
    cwd: scratch, env: {...env, CODEX_HOME: codexSettings, NO_PROXY: "127.0.0.1,localhost"}, transport: "socket",
    timeout: 20000, disconnected: () => {},
    message: ({method, params}) => {
      if (method === "turn/completed") notifications.push({method, params});
      if (method === "command/exec/outputDelta" && params.processId === "cancel-media" && params.stream === "stdout") {
        processOutput += Buffer.from(params.deltaBase64, "base64").toString("utf8");
      }
    },
  });
  const initialize = async () => {
    const handshake = await rpc.request("initialize", {
      clientInfo: {name: "hetu-media-validation", version: "1"}, capabilities: {experimentalApi: true},
    });
    rpc.write({method: "initialized"});
    return handshake;
  };
  const run = (command: string[], options: object = {}) => rpc.request("command/exec", {
    command, cwd: scratch, timeoutMs: 15000, outputBytesCap: 128000,
    sandboxPolicy: {type: "workspaceWrite", networkAccess: false, writableRoots: [],
      excludeSlashTmp: true, excludeTmpdirEnvVar: true}, ...options,
  });
  const exited = (pid: number) => waitFor(() => {
    try {process.kill(pid, 0); return undefined;}
    catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
      return true;
    }
  });
  try {
    await rpc.open();
    const handshake = await initialize();
    const server = rpc.pid;
    const denied = await run(["/bin/sh", "-c", 'printf "%s" "changed" > "$1"', "sh", sentinel]);
    assert.notEqual(denied.exitCode, 0);
    assert.equal(await readFile(sentinel, "utf8"), "outside");

    let requests = 0;
    const listener = createServer((_, response) => {
      requests++;
      response.end("probe");
    });
    context.after(() => { listener.close(); });
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    const address = listener.address();
    assert(address && typeof address !== "string");
    const target = `http://127.0.0.1:${address.port}/`;
    const network = await run(["/usr/bin/curl", "--noproxy", "*", "--silent", "--max-time", "3", target]);
    assert.notEqual(network.exitCode, 0);
    assert.equal(requests, 0);

    const aborted = run(["/bin/sh", "-c", 'printf "%s\n" "$$"; exec "$@"', "sh", ffmpeg!,
      "-nostdin", "-v", "error", "-stream_loop", "-1", "-re", "-i", "source.mp4", "-t", "30",
      "-map", "0:v:0", "-c:v", "libx264", "cancelled.mp4"], {
      processId: "cancel-media", streamStdoutStderr: true,
    });
    // 在同时等待进程启动和终态时及时保留 RPC 拒绝。
    aborted.catch(() => {});
    const pid = await waitFor(async () => {
      const observed = Number(processOutput.match(/^(\d+)\n/)?.[1]);
      return observed && await stat(path.join(scratch, "cancelled.mp4")).then(() => true, () => false)
        ? observed : undefined;
    });
    process.kill(pid, 0);
    await rpc.request("command/exec/terminate", {processId: "cancel-media"});
    const stopped = await aborted;
    assert.notEqual(stopped.exitCode, 0);
    await exited(pid);
    await assert.rejects(rpc.request("command/exec/terminate", {processId: "cancel-media"}));

    await rpc.reconnect();
    assert.equal((await initialize()).userAgent, handshake.userAgent);
    assert.equal(rpc.pid, server);
    const thread = await rpc.request("thread/start", {cwd: scratch, model: "gpt-5.2",
      modelProvider: "hetu-loopback", approvalPolicy: "never", sandbox: "workspace-write"});
    assert.equal(thread.modelProvider, "hetu-loopback");
    assert.equal(thread.sandbox.networkAccess, false);
    const threadId = thread.thread.id;
    const startTurn = (text: string) => rpc.request("turn/start", {threadId, input: [{type: "text", text}]});
    const readTurn = (turnId: string) => waitFor(() => notifications.find(row =>
      row.params.threadId === threadId && row.params.turn.id === turnId)?.params.turn);
    const first = (await startTurn("准备取消本次媒体处理")).turn.id;
    const turnPid = await waitFor(async () => {
      const pidText = await readFile(path.join(scratch, "turn-media.pid"), "utf8").catch(() => "");
      return /^\d+$/.test(pidText) && await stat(path.join(scratch, "turn-cancelled.mp4")).then(() => true, () => false)
        ? Number(pidText) : undefined;
    });
    process.kill(turnPid, 0);
    await rpc.request("turn/interrupt", {threadId, turnId: first});
    assert.equal((await readTurn(first)).status, "interrupted");
    await exited(turnPid);
    await rpc.reconnect();
    await initialize();
    assert.equal(rpc.pid, server);
    const resumed = await rpc.request("thread/resume", {threadId, cwd: scratch});
    assert.equal(resumed.thread.id, threadId);
    const second = (await startTurn("从原线程继续媒体处理")).turn.id;
    assert.equal((await readTurn(second)).status, "completed");
    assert.equal(provider.requested(), 3);
    const decoded = await run([ffmpeg!, "-nostdin", "-v", "error", "-xerror", "-progress", "pipe:1",
      "-i", "derived.mp4", "-map", "0:v:0", "-f", "null", "-"]);
    assert.equal(decoded.exitCode, 0, decoded.stderr);
    assert.match(decoded.stdout, /progress=end/);
    const frames = [...decoded.stdout.matchAll(/^frame=(\d+)$/gm)].at(-1)?.[1];
    assert(Number(frames) > 0);
    const version = await run([ffmpeg!, "-version"]);
    assert.equal(version.exitCode, 0, version.stderr);
    const toolVersion = version.stdout.match(/^ffmpeg version (\S+)/)?.[1];
    assert(toolVersion);

    const data = await readFile(path.join(scratch, "derived.mp4"));
    const resultSha = hash(data);
    assert.notEqual(resultSha, sourceSha);
    const methodSource = JSON.stringify(filters);
    const input = {
      work_ref: work, title: "独立处理结果",
      inline_source: {filename: "derived.mp4", base64: data.toString("base64"), sha256: resultSha},
      expected_file: {sha256: resultSha, size_bytes: data.length},
      source: {source_type: "external_agent", creator_statement: "隔离媒体进程验证"},
      rights_status: "author_owned", redistribution_allowed: true, rights_statement: "隔离样本",
      derivation: {tool: "FFmpeg", asset_refs: [source], require_current_sources: true,
        method_sha256: hash(methodSource), method: {source: methodSource, tool_version: toolVersion}},
      operation_key: "sandbox-media-import",
    };
    const proposal = call("hetu.agent_operations.prepare", {
      action: "hetu.assets.import", input, summary: "登记已核对的派生素材", operation_key: "prepare-sandbox-import",
    }).data;
    const execution = {proposal_id: proposal.proposal_id, proposal_sha256: proposal.proposal_sha256,
      operation_key: "execute-sandbox-import"};
    const decision = call("hetu.agent_operations.record_decision", {
      ...execution, operation_key: "approve-sandbox-import", expected_state_revision: proposal.state_revision,
      authorization_note: "隔离测试的作者批准这一份固定素材。", decision: "approve",
    });
    assert.equal(decision.data.state, "approved");
    const imported = call("hetu.agent_operations.execute", execution);
    const saved = imported.data.result;
    assert.deepEqual(call("hetu.agent_operations.execute", execution), imported);
    const readback = call("hetu.assets.get", {asset_id: saved.asset.asset_id, revision: 1});
    assert.equal(readback.data.sha256, saved.sha256);
    assert.equal(readback.data.asset.blob.sha256, resultSha);
    assert.deepEqual(readback.data.asset.derivation, input.derivation);
    context.diagnostic(`FFmpeg ${toolVersion}，命令退出码 ${stopped.exitCode}，轮次中断后原线程接续，完整解码 ${frames} 帧`);
  } finally {
    await rpc.close();
  }
});
