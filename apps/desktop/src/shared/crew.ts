import type { AgentRequest } from "../agent-session-contract.ts";

export type CrewSession = { session_id: string; thread_id: string; generation: number };
export type CrewAssignmentInput = {
  operation_key: string;
  coordinator: CrewSession;
  worker: CrewSession;
  title: string;
  task: string;
};
export const crewAcpClients = ["gemini", "opencode", "opencode2"] as const;
export type CrewAcpClient = typeof crewAcpClients[number];
export type CrewWorkerClient = "claude-code" | CrewAcpClient;
export function isCrewAcpClient(value: unknown): value is CrewAcpClient {
  return crewAcpClients.some(client => client === value);
}
export type CrewLaunchInput = Omit<CrewAssignmentInput, "worker"> & { worker_client?: CrewWorkerClient };
export type CrewAssignmentState = "dispatching" | "running" | "finished" | "stopped" | "failed" | "unknown" | "rejected";
export type CrewReport = {
  item_id: string;
  outcome: "succeeded" | "failed" | "blocked";
  summary: string;
  received_at?: string;
  notify_agent?: true;
};
export type CrewAssignment = CrewAssignmentInput & {
  worker_client?: CrewWorkerClient;
  run_id: string;
  task_id: string;
  dispatch_id: string;
  created_at: string;
  state: CrewAssignmentState;
  turn_id?: string;
  stop_requested?: true;
  report_expected?: true;
  report?: CrewReport;
  report_pending?: true;
  error?: string;
  worker_created?: true;
  worker_runtime?: string;
  resource_predecessor?: string;
  resource_transferred?: true;
  resource_kept_open?: true;
  resource_resumed_at?: number;
  resource_release?: { state: "requested" | "released"; requested_at: string; released_at?: string; terminal_archived?: true; purpose?: "stop" };
};
export const crewAutoCloseGrace = 120_000;
export const crewTerminalArchiveBytes = 64 * 1024;
export type CrewTerminalArchive = { text: string; truncated: boolean };
export type CrewResourceScope = { worker: CrewSession; dispatch_id: string; runtime: string; turn_id: string;
  idle_turn?: string; idle_since?: number; stop_running?: true };
export type CrewResourceReceipt = { dispatch_id: string; runtime: string; thread_id: string; released_at: string;
  terminal_sha256?: string };
export type CrewLaunch = CrewLaunchInput & {
  created_at: string;
  worker_session_id: string;
  worker_thread_id?: string;
  worker_generation?: number;
  waiting_for_terminal?: true;
  state: "provisioning";
  start_requested?: true;
};
export type CrewWorker = CrewSession & { title: string; model?: string };
export type CrewView = { assignments: CrewAssignment[]; workers: CrewWorker[]; launches?: CrewLaunch[];
  questions?: { dispatch_id: string; id: string; summary: string }[];
  question_unavailable?: string[];
  claude_available?: true; acp_workers?: { client: CrewAcpClient; label: string }[] };
export type CrewApprovalScope = { worker: CrewSession; dispatch_id: string; turn_id: string };
export type CrewApprovalDecision = "allow" | "deny";
export type CrewApprovalAnswer = {
  token: string;
  decision: CrewApprovalDecision;
  coordinator_reason?: string;
};
export type CrewApproval = {
  token: string;
  method: string;
  request?: AgentRequest;
  detail?: string;
  state: "pending" | "checking" | "resolved" | "unknown";
  decision?: CrewApprovalDecision;
  coordinator_reason?: string;
  resolved_at?: string;
  notify_agent?: true;
};
export type CrewAssignmentApprovals = { operation_key: string; approvals: CrewApproval[] };
export type CrewApprovalEntry = CrewAssignmentApprovals & { title: string; worker: CrewSession };
export type CrewMessage = {
  id: string;
  at: string;
  operation_key: string;
  title: string;
  sender: CrewSession;
  text: string;
  delivery?: "queued" | "checking" | "accepted" | "rejected";
  delivery_turn_id?: string;
  acknowledged_at?: string;
} & ({ kind: "report"; outcome: CrewReport["outcome"] } |
  { kind: "approval_reason"; decision: CrewApprovalDecision } |
  { kind: "note"; question?: true; for_question?: string; question_summary?: string;
    interrupt?: true; interrupt_turn_id?: string });

export type CrewNote = Extract<CrewMessage, { kind: "note" }>;

export const crewMessageAttempt = (id: string) => "crew-mail-" + id;
export const isCrewMessageAttempt = (id: string | undefined) =>
  !!id && /^crew-mail-crew-(report|approval|note)-[a-f0-9]{64}$/.test(id);
export function crewMessageDelivery(state: string | undefined): NonNullable<CrewMessage["delivery"]> {
  if (state === "accepted" || state === "rejected") return state;
  return state ? "checking" : "queued";
}
export function withCrewDelivery(message: CrewMessage, attempt: string | undefined): CrewMessage {
  if (!attempt || !message.delivery || message.delivery === "accepted" || message.delivery === "rejected")
    return message;
  return { ...message, delivery: crewMessageDelivery(attempt) };
}
