import { setTimeout as delay } from "node:timers/promises";
import type { CrewApprovalDecision, CrewSession } from "../../shared/crew.ts";

export const crewMcpServer = "hetu_crew";
export const crewListTool = "list_pending_approvals";
export const crewAnswerTool = "answer_approval";
export const crewReasonsTool = "read_approval_reasons";
export const crewMessagesTool = "read_messages";
export type CrewMcpOperation =
  | { tool: typeof crewListTool | typeof crewReasonsTool | typeof crewMessagesTool }
  | { tool: typeof crewAnswerTool; operation_key: string; approval_token: string; decision: CrewApprovalDecision; reason: string };
export type CrewMcpCall = { thread_id: string; turn_id: string; call_id: string; operation: CrewMcpOperation };
export const isCrewMailboxTool = (operation: CrewMcpOperation) =>
  operation.tool === crewMessagesTool || operation.tool === crewReasonsTool;

const id = (value: unknown): value is string =>
  typeof value === "string" && /^[\w.-]{1,256}$/.test(value);

export function crewMcpOperation(tool: unknown, input: unknown): CrewMcpOperation {
  const args = input as Record<string, unknown> | null;
  if (!args || typeof args !== "object" || Array.isArray(args)) throw Error("Crew 工具参数无效。");
  if ((tool === crewListTool || tool === crewReasonsTool || tool === crewMessagesTool) &&
      Object.keys(args).length === 0) return { tool };
  if (tool !== crewAnswerTool || Object.keys(args).length !== 4 ||
      typeof args.operation_key !== "string" || !/^[\w-]{8,80}$/.test(args.operation_key) ||
      typeof args.approval_token !== "string" || !/^[a-f0-9]{64}$/.test(args.approval_token) ||
      (args.decision !== "allow" && args.decision !== "deny") ||
      typeof args.reason !== "string" || !args.reason.trim() || args.reason.length > 2000)
    throw Error("请填写原派发、审批决定和理由。");
  return { tool, operation_key: args.operation_key, approval_token: args.approval_token, decision: args.decision, reason: args.reason.trim() };
}

export function crewMcpCall(metadata: unknown, operation: CrewMcpOperation = { tool: crewListTool }): CrewMcpCall {
  const meta = metadata as Record<string, unknown> | null;
  const turn = meta?.["x-codex-turn-metadata"] as Record<string, unknown> | null;
  if (!id(meta?.threadId) || !id(meta.callId) || !id(turn?.turn_id) || turn.thread_id !== meta.threadId)
    throw Error("此工具需要原协调聊天轮次的调用身份。");
  return { thread_id: meta.threadId, turn_id: turn.turn_id, call_id: meta.callId, operation };
}

type ObservedCall = CrewMcpCall & { generation: number; consumed?: true };

/** 核对 App Server 观察到的原调用，证明 MCP 请求来自当前输入轮次。 */
export class CrewMcpCaller {
  #observed = new Map<string, ObservedCall>();

  observe(thread: unknown, turn: unknown, item: unknown, generation: number) {
    const tool = item as Record<string, unknown> | null;
    if (!id(thread) || !id(turn) || tool?.type !== "mcpToolCall" || tool.server !== crewMcpServer || !id(tool.id)) return;
    if (this.#observed.has(tool.id) || this.#observed.size >= 64) return;
    try {
      const operation = crewMcpOperation(tool.tool, tool.arguments);
      this.#observed.set(tool.id, { thread_id: thread, turn_id: turn, call_id: tool.id, operation, generation });
    } catch { /* 参数无效的原生工具事件不取得执行权。 */ }
  }

  clear() { this.#observed.clear(); }

  async claim(call: CrewMcpCall, current: () => (CrewSession & { turn_id: string }) | undefined) {
    if (!id(call?.thread_id) || !id(call.turn_id) || !id(call.call_id)) throw Error("原调用身份无效。");
    // stdio 和 App Server 的观察连接可能以任意顺序送达。
    for (let attempt = 0; attempt < 30; attempt++) {
      const scope = current();
      if (!scope || scope.thread_id !== call.thread_id || scope.turn_id !== call.turn_id)
        throw Error("原协调聊天、轮次或输入权已变化。");
      const observed = this.#observed.get(call.call_id);
      if (observed?.thread_id === call.thread_id && observed.turn_id === call.turn_id &&
          observed.generation === scope.generation) {
        if (observed.consumed) throw Error("原调用已处理。");
        if (JSON.stringify(observed.operation) !== JSON.stringify(call.operation))
          throw Error("工具或参数与原调用不一致。");
        observed.consumed = true;
        const { session_id, thread_id, generation, turn_id } = scope;
        return { coordinator: { session_id, thread_id, generation }, turn_id };
      }
      await delay(20);
    }
    throw Error("未在原协调聊天核到此工具调用。");
  }
}
