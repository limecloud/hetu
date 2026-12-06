import type { AgentRequest, AgentTool } from "../agent-session-contract.ts";

export type CodexWorkerState = "pendingInit" | "running" | "interrupted" | "completed" | "errored" | "shutdown" | "notFound";
export type CodexWorker = {
  thread_id: string;
  state?: CodexWorkerState;
  label?: string;
  model?: string;
  effort?: string;
  result?: string;
  waiting?: number;
};
export type CodexWorkerHistoryInput = {
  generation: number;
  parent_thread_id: string;
  child_thread_id: string;
  cursor?: string;
};
export type CodexWorkerTurn = {
  id: string;
  status?: "inProgress" | "interrupted" | "completed" | "failed";
  items: CodexWorkerItem[];
};
export type CodexWorkerItem =
  | { id: string; kind: "message"; role: "user" | "assistant"; text: string }
  | { id: string; kind: "tool"; tool: AgentTool };
export type CodexWorkerHistoryPage = {
  turns: CodexWorkerTurn[];
  next_cursor: string | null;
};
export type CodexWorkerRequest = {
  token: string;
  request: AgentRequest;
  checking?: boolean;
};
export type CodexWorkerRequestsInput = Omit<CodexWorkerHistoryInput, "cursor">;
export type CodexWorkerRespondInput = CodexWorkerRequestsInput & { request_token: string; response: unknown };
export type CodexWorkerInterruptInput = Omit<CodexWorkerHistoryInput, "cursor"> & { turn_id: string };
export type CodexWorkerInterruptState = "pending" | "interrupted" | "completed" | "failed" | "rejected";

const states = new Set<string>(["pendingInit", "running", "interrupted", "completed", "errored", "shutdown", "notFound"]);
const calls = new Set(["spawnAgent", "sendInput", "resumeAgent", "wait", "closeAgent", "sendMessage", "followupTask", "interruptAgent", "listAgents"]);
const thread = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(value);
const text = (value: unknown, limit: number) => typeof value === "string" && value.trim() ? value.trim().slice(0, limit) : undefined;

export function readCodexWorkerObservations(
  item: Record<string, unknown>, parent: string | undefined, complete: boolean,
): CodexWorker[] | undefined {
  if (!parent) return;
  if (item.type === "subAgentActivity") {
    const id = item.agentThreadId;
    const label = text(item.agentPath, 160);
    if (!thread(id) || id === parent || !label || /^\/?root\/?$/i.test(label)) return;
    const state = item.kind === "started" ? "running" : item.kind === "completed" ? "completed" : item.kind === "interrupted" ? "interrupted" : undefined;
    if (item.kind !== "interacted" && !state) return;
    return [{ thread_id: id, state, label, model: text(item.model, 120), effort: text(item.reasoningEffort, 48) }];
  }
  if (item.type !== "collabAgentToolCall" || item.senderThreadId !== parent || typeof item.tool !== "string"
      || !calls.has(item.tool) || !Array.isArray(item.receiverThreadIds)) return;
  const reported = item.agentsStates && typeof item.agentsStates === "object" && !Array.isArray(item.agentsStates)
    ? item.agentsStates as Record<string, { status?: unknown; message?: unknown }> : {};
  const ids = [...new Set([...item.receiverThreadIds, ...Object.keys(reported)])]
    .filter(id => thread(id) && id !== parent).slice(0, 64) as string[];
  return ids.map(id => {
    const report = Object.hasOwn(reported, id) ? reported[id] : undefined;
    const raw = report?.status;
    const state = complete && item.status === "completed" && item.tool === "closeAgent" ? "shutdown"
      : typeof raw === "string" && states.has(raw) ? raw as CodexWorkerState
      : item.tool === "spawnAgent" && !complete ? "pendingInit" : undefined;
    return {
      thread_id: id, state,
      ...(item.tool === "spawnAgent" ? {
        label: text(item.prompt, 120)?.split("\n")[0],
        model: text(item.model, 120),
        effort: text(item.reasoningEffort, 48),
      } : {}),
      result: text(report?.message, 4096),
    };
  });
}

export function codexWorkerRoster(tools: readonly AgentTool[]): CodexWorker[] {
  const roster = new Map<string, CodexWorker>();
  const ordering = tools.filter(tool => tool.worker_observations?.length)
    .sort((a, b) => (a.worker_sequence ?? a.sequence ?? 0) - (b.worker_sequence ?? b.sequence ?? 0));
  for (const tool of ordering) {
    for (const update of tool.worker_observations ?? []) {
      const prior = roster.get(update.thread_id);
      roster.set(update.thread_id, {
        thread_id: update.thread_id,
        label: update.label ?? prior?.label,
        state: update.state ?? prior?.state,
        model: update.model ?? prior?.model,
        effort: update.effort ?? prior?.effort,
        result: update.result ?? prior?.result,
      });
    }
  }
  return Array.from(roster.values()).reverse();
}
