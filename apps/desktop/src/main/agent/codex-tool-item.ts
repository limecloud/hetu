import type { AgentTool } from "../../agent-session-contract.ts";
import { toolOutput } from "./tool-output.ts";

export function codexToolItem(item: any, turn: string, complete: boolean): AgentTool {
  const failed = item.status === "failed" || item.status === "declined" || item.exitCode && item.exitCode !== 0
    || item.error != null || item.result?.isError === true || item.result?.structuredContent?.status === "failed";
  return {
    id: item.id, turn_id: turn, kind: item.type, server: item.server, name: item.tool,
    title: item.command ?? (item.tool ? `${item.server ?? ""} ${item.tool}`.trim() : item.type),
    state: complete ? failed ? "failed" : item.status === "interrupted" ? "unknown" : "completed" : "running",
    input: toolOutput(item.arguments ?? item.changes ?? item.command),
    output: toolOutput(item.result ?? item.aggregatedOutput ?? item.error),
    ...(typeof item.durationMs === "number" ? { duration_ms: item.durationMs } : {}),
  };
}
