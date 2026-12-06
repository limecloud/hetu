import {spawnSync} from "node:child_process";
import {mkdtemp} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {expect, test} from "@playwright/test";
import {machineBinary} from "../../desktop/tests/acceptance-paths.ts";

for (const scenario of ["completed", "blocked"] as const) {
  test(`MCP 进程中断后由 CLI 和新连接回读原计划 ${scenario}`, async () => {
    test.setTimeout(90_000);
    const folder = await mkdtemp(path.join(tmpdir(), "hetu-execution-recovery-"));
    const workspace = path.join(folder, "作品"), collaboration = path.join(folder, "collaboration");
    const env = {HETU_LOCAL_SETTINGS_DIR: path.join(folder, "settings")};
    const clientArgs = ["--client", "codex", "--collaboration-dir", collaboration];
    const cli = (action: string, input: unknown, adapter = "codex") => {
      const child = spawnSync(machineBinary("hetu"), [
        "--client", adapter, "--collaboration-dir", collaboration, "call", action, "--input", "-",
      ], {encoding: "utf8", input: JSON.stringify(input), env: {...process.env, ...env}, timeout: 15_000});
      expect(child.error).toBeUndefined();
      expect(child.stderr).toBe("");
      return JSON.parse(child.stdout);
    };
    const command = (action: string, input: unknown) => ({action, contract_revision: "1", input});
    const invoke = (action: string, input: unknown) => cli("hetu.execution.invoke", {
      workspace_path: workspace, command: command(action, input),
    });
    const open = async () => {
      const transport = new StdioClientTransport({
        command: machineBinary("hetu-mcp"), args: clientArgs, env, stderr: "pipe",
      });
      transport.stderr?.on("data", () => {});
      const client = new Client({name: "hetu-execution-recovery", version: "1"});
      await client.connect(transport);
      return {
        client, transport,
        call: async (action: string, input: Record<string, unknown>) =>
          (await client.callTool({name: "hetu_call_action", arguments: {action, input}})).structuredContent as any,
      };
    };
    const initial = cli("hetu.execution.initialize", {
      workspace_path: workspace,
      create: {title: "断连恢复", locale: "zh-CN", operation_key: "initialize"},
    });
    expect(initial.status).toBe("succeeded");
    const original = "雾港来信。\r\n末段保留。🌿";
    const document = {kind: "novel_chapter", source_format: "markdown", content: original};
    const seed = invoke("hetu.documents.create", {...document, title: "原章", operation_key: "seed"});
    expect(seed.status).toBe("succeeded");
    const {document_id} = seed.data.result.data.document;
    const base_revision_id = seed.data.result.data.revision.revision_id;
    const first = command("hetu.documents.rename", {
      document_id, base_revision_id, title: "第一步改名", operation_key: "rename",
    });
    const second = scenario === "completed"
      ? command("hetu.documents.create", {...document, title: "第二步新章", operation_key: "create-second"})
      : command("hetu.documents.save", {
        document_id, base_revision_id, content: "过期替换", source_format: "markdown", operation_key: "stale-save",
      });
    const prepare = {
      workspace_path: workspace, commands: [first, second], summary: "两步固定修改", operation_key: "固定计划🌿",
    };
    const mcp = await open();
    let reference: {plan_ref: {plan_id: string; sha256: string}};
    let initialPid: number;
    try {
      const plan = await mcp.call("hetu.execution.prepare", prepare);
      expect(plan.status).toBe("succeeded");
      reference = {plan_ref: {plan_id: plan.data.plan_id, sha256: plan.data.sha256}};
      expect(mcp.transport.pid).toBeGreaterThan(0);
      initialPid = mcp.transport.pid!;
      const receive = mcp.transport.onmessage;
      let interrupted = false;
      mcp.transport.onmessage = message => {
        if ("result" in message &&
            (message.result.structuredContent as {action?: string})?.action === "hetu.execution.execute") {
          // Core 的实际回执已到达传输层。断开进程，调用方只收到连接关闭。
          interrupted = process.kill(initialPid, "SIGKILL");
          return;
        }
        receive?.(message);
      };
      await expect(mcp.call("hetu.execution.execute", reference)).rejects.toThrow(/connection closed/i);
      expect(interrupted).toBe(true);
    } finally {
      await mcp.client.close();
    }

    // 先通过另一入口读取原结果，再允许同一计划重放。
    const recovered = cli("hetu.execution.get_plan", reference);
    expect(recovered.status).toBe("succeeded");
    expect(recovered.data.state).toBe(scenario);
    expect(recovered.data.results).toHaveLength(scenario === "completed" ? 2 : 1);
    expect(recovered.data.results[0].data.document.current_revision_id).not.toBe(base_revision_id);
    const originalReceipt = invoke("hetu.operations.get", {action: first.action, key: "rename"});
    expect(originalReceipt.status).toBe("succeeded");
    expect(originalReceipt.data.result.data.original_result).toEqual(recovered.data.results[0]);
    expect(cli("hetu.execution.get_plan", reference, "generic").error.code).toBe("forbidden");
    expect(cli("hetu.execution.prepare", {...prepare, summary: "不同输入"}).error.code).toBe("idempotency_conflict");

    const reopened = await open();
    try {
      expect(reopened.transport.pid).not.toBe(initialPid);
      expect((await reopened.call("hetu.execution.get_plan", reference)).data).toEqual(recovered.data);
      const replay = await reopened.call("hetu.execution.execute", reference);
      if (scenario === "completed") {
        expect(replay.status).toBe("succeeded");
        expect(replay.data).toEqual(recovered.data);
      } else {
        expect(replay.error.code).toBe("revision_conflict");
        expect(replay.error.resolution.input).toEqual(reference);
        expect((await reopened.call("hetu.execution.get_plan", reference)).data.results).toEqual(recovered.data.results);
      }
      const listing = invoke("hetu.documents.list", {kind: "novel_chapter"});
      expect(listing.status).toBe("succeeded");
      expect(listing.data.result.data.documents.map((entry: {title: string}) => entry.title).sort())
        .toEqual(scenario === "completed" ? ["第一步改名", "第二步新章"] : ["第一步改名"]);
      const text = invoke("hetu.documents.get", {document_id});
      expect(text.data.result.data.content).toBe(original);
      expect(text.data.result.data.document.current_revision_id)
        .toBe(recovered.data.results[0].data.document.current_revision_id);
    } finally {
      await reopened.client.close();
    }
  });
}
