import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import WebSocket from "ws";
import { crewAnswerTool, crewListTool, crewMcpCall, crewMcpOperation, crewMcpServer, crewMessagesTool, crewReasonsTool, type CrewMcpCall } from "./crew-mcp-caller.ts";
import { ptyProof, readPtyEndpoint, type PtyHostIdentity } from "./pty-host-protocol.ts";

async function query(identity: PtyHostIdentity, call: CrewMcpCall): Promise<unknown> {
  const endpoint = await readPtyEndpoint(identity);
  if (!endpoint) throw Error("原协调聊天宿主未连接。");
  return new Promise((resolve, reject) => {
    const socket = new WebSocket("ws://127.0.0.1:" + endpoint.port, { handshakeTimeout: 2000, maxPayload: 512 * 1024 });
    const timer = setTimeout(() => socket.terminate(), 20_000);
    socket.once("open", () => {
      const nonce = randomBytes(24).toString("hex");
      socket.send(JSON.stringify({ type: "crew_mcp", id: 1, nonce, proof: ptyProof(endpoint.secret, "crew-mcp", nonce), call }));
    });
    socket.once("message", data => {
      try {
        const reply = JSON.parse(data.toString());
        if (reply.id !== 1 || reply.error) throw Error(reply.error ?? "原协调聊天回执无效。");
        resolve(reply.result);
      } catch (error) { reject(error); }
      finally { socket.close(); }
    });
    socket.once("error", () => reject(Error("原协调聊天连接失败。")));
    socket.once("close", () => { clearTimeout(timer); reject(Error("原协调聊天连接已关闭。")); });
  });
}

export async function serveCrewMcp(identity: PtyHostIdentity) {
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.id === undefined || message.jsonrpc !== "2.0") continue;
    let result: unknown;
    let error: { code: number; message: string } | undefined;
    if (message.method === "initialize") {
      result = { protocolVersion: message.params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} },
        serverInfo: { name: crewMcpServer, version: "1" } };
    } else if (message.method === "ping") result = {};
    else if (message.method === "tools/list") {
      const readSchema = { type: "object", properties: {}, additionalProperties: false };
      result = { tools: [
        { name: crewListTool, description: "查看当前协调聊天中原派发的待审请求。", inputSchema: readSchema, annotations: { readOnlyHint: true } },
        { name: crewReasonsTool, description: "执行方读取发到其原派发的审批理由。", inputSchema: readSchema, annotations: { readOnlyHint: true } },
        { name: crewMessagesTool, description: "读取发给此聊天的 Crew 回报与审批理由。", inputSchema: readSchema, annotations: { readOnlyHint: true } },
        { name: crewAnswerTool, description: "沿原派发提交单次审批及理由。按同一输入恢复已记录的答复。", inputSchema: {
          type: "object", additionalProperties: false, required: ["operation_key", "approval_token", "decision", "reason"],
          properties: { operation_key: { type: "string" }, approval_token: { type: "string" },
            decision: { enum: ["allow", "deny"] }, reason: { type: "string", minLength: 1, maxLength: 2000 } },
        } },
      ] };
    } else if (message.method === "tools/call") {
      try {
        const operation = crewMcpOperation(message.params?.name, message.params?.arguments ?? {});
        result = { content: [{ type: "text", text: JSON.stringify(await query(identity, crewMcpCall(message.params?._meta, operation))) }] };
      } catch (cause) {
        result = { isError: true, content: [{ type: "text", text: (cause as Error).message }] };
      }
    } else error = { code: -32601, message: "当前 Crew 工具不可用。" };
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(error ? { error } : { result }) }) + "\n");
  }
}
