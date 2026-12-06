import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import WebSocket from "ws";
import { matchesPtyProof, ptyProof, type PtyHookRuntime } from "./pty-host-protocol.ts";

const tokenName = "HETU_CLAUDE_CREW_INBOX_TOKEN";
const inboxTool = "read_inbox";

export function attachClaudeCrewInbox(args: string[], env: NodeJS.ProcessEnv, port: number, token: string, runtime: PtyHookRuntime) {
  const index = args.indexOf("--mcp-config");
  const config = index < 0 ? { mcpServers: {} } : JSON.parse(args[index + 1]);
  const server = { command: runtime.node, args: [runtime.script, "--claude-crew-inbox", String(port)] };
  const mcpConfig = JSON.stringify({ ...config, mcpServers: { ...config.mcpServers, hetu_crew: server } });
  const launchArgs = index < 0 ? [...args, "--strict-mcp-config", "--mcp-config", mcpConfig] : [...args];
  if (index >= 0) launchArgs[index + 1] = mcpConfig;
  return { args: launchArgs, env: { ...env, [tokenName]: token } };
}

function readInbox(port: number, token: string, input: { message_id?: unknown; before?: unknown }) {
  return new Promise<unknown>((resolve, reject) => {
    const socket = new WebSocket("ws://127.0.0.1:" + port, { handshakeTimeout: 2000, maxPayload: 256 * 1024 });
    const nonce = randomBytes(24).toString("hex");
    const timer = setTimeout(() => socket.terminate(), 2500);
    socket.once("open", () => socket.send(JSON.stringify({ id: 1, request: {
      type: "claude_inbox", nonce, proof: ptyProof(token, "crew-mcp", nonce), message_id: input.message_id, before: input.before,
    } })));
    socket.once("error", () => reject(Error("原 Crew 终端无法连接。")));
    socket.once("close", () => { clearTimeout(timer); reject(Error("原 Crew 终端未返回收件结果。")); });
    socket.once("message", data => {
      try {
        const { id, reply } = JSON.parse(data.toString());
        if (id !== 1 || reply.type !== "claude_inbox" || !matchesPtyProof(reply.proof, ptyProof(token, "host", nonce)))
          throw Error("原 Crew 收件无法核对，请检查当前派发或消息键。");
        resolve({ messages: reply.messages, next_before: reply.next_before });
      } catch (error) { reject(error); }
      finally { socket.close(); }
    });
  });
}

export async function serveClaudeCrewInbox(portText: string) {
  const port = Number(portText), token = process.env[tokenName];
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !token || !/^[a-f0-9]{64}$/.test(token))
    throw Error("原 Crew 收件服务不可用。");
  const tools = [{ name: inboxTool, description: "读取发给当前 Claude Crew 派发的消息。提供 message_id 可定位原消息。",
    inputSchema: { type: "object", properties: { message_id: { type: "string", pattern: "^crew-note-[a-f0-9]{64}$" },
      before: { type: "string", pattern: "^crew-note-[a-f0-9]{64}$" } },
      additionalProperties: false, not: { required: ["message_id", "before"] } }, annotations: { readOnlyHint: true } }];
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message?.id === undefined || message.jsonrpc !== "2.0") continue;
    let result: unknown;
    if (message.method === "initialize") {
      result = { protocolVersion: message.params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} },
        serverInfo: { name: "hetu_crew", version: "1" } };
    } else if (message.method === "ping") result = {};
    else if (message.method === "tools/list") result = { tools };
    else if (message.method === "tools/call" && message.params?.name === inboxTool) {
      try {
        const data = await readInbox(port, token, message.params.arguments ?? {});
        result = { content: [{ type: "text", text: JSON.stringify(data) }] };
      } catch (error) {
        result = { isError: true, content: [{ type: "text", text: (error as Error).message }] };
      }
    }
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, ...(result === undefined ?
      { error: { code: -32601, message: "当前 Crew 工具不可用。" } } : { result }) }) + "\n");
  }
}
