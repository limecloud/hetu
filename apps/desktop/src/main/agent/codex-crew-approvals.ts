import { createHash } from "node:crypto";
import type { AgentRequest } from "../../agent-session-contract.ts";
import type { CrewApproval, CrewApprovalDecision, CrewApprovalScope } from "../../shared/crew.ts";

const methods = new Set([
  "item/commandExecution/requestApproval", "item/fileChange/requestApproval", "item/permissions/requestApproval",
]);
export const isCrewApprovalMethod = (method: string) => methods.has(method);
const nativeId = (id: unknown): id is string | number =>
  Number.isSafeInteger(id) || typeof id === "string" && id.length > 0 && id.length <= 256;
const tokenPattern = /^[a-f0-9]{64}$/;
const states = new Set(["checking", "resolved", "unknown"]);

export type CrewApprovalReceipt = {
  token: string;
  id: string | number;
  method: string;
  thread_id: string;
  turn_id: string;
  dispatch_id: string;
  state: "checking" | "resolved" | "unknown";
  decision: CrewApprovalDecision;
  coordinator_reason?: string;
  resolved_at?: string;
  notify_agent?: true;
};

/** 原生连接持有待答。持久回执只保留身份和答复状态。 */
export class CodexCrewApprovals {
  receipts: CrewApprovalReceipt[] = [];
  #sent = new Map<string | number, CrewApprovalReceipt>();

  restore(value: CrewApprovalReceipt[] | undefined) {
    if (value === undefined) return;
    if (!Array.isArray(value) || value.length > 512 || value.some(row => !row || !tokenPattern.test(row.token) ||
      !nativeId(row.id) || !methods.has(row.method) || !states.has(row.state) ||
      ![row.thread_id,row.turn_id,row.dispatch_id].every(id => typeof id === "string" && id.length > 0 && id.length <= 256) ||
      row.decision !== "allow" && row.decision !== "deny" ||
      row.resolved_at !== undefined && (row.state !== "resolved" || typeof row.resolved_at !== "string" ||
        !Number.isFinite(Date.parse(row.resolved_at))) ||
      row.notify_agent !== undefined && (row.notify_agent !== true || row.coordinator_reason === undefined) ||
      row.coordinator_reason !== undefined && (typeof row.coordinator_reason !== "string" ||
        !row.coordinator_reason.trim() || row.coordinator_reason.length > 2000))) throw Error("原 Crew 审批回执无法核对。");
    this.receipts = value.map(row => ({ ...row, state: row.state === "checking" ? "unknown" : row.state }));
  }

  token(scope: CrewApprovalScope, request: AgentRequest) {
    const params = request.params as Record<string, unknown> | null;
    if (!nativeId(request.id) || !methods.has(request.method) || !params ||
        params.threadId !== scope.worker.thread_id || request.turn_id !== scope.turn_id ||
        params.turnId !== scope.turn_id || typeof params.itemId !== "string" || !params.itemId ||
        request.generation === undefined ||
        Buffer.byteLength(JSON.stringify(params)) > 32 * 1024) return;
    return createHash("sha256").update(JSON.stringify([scope, request])).digest("hex");
  }

  assigned(scope: CrewApprovalScope) {
    return this.receipts.filter(row => row.thread_id === scope.worker.thread_id && row.turn_id === scope.turn_id &&
      row.dispatch_id === scope.dispatch_id);
  }

  reasons(thread_id: string) {
    return this.receipts
      .filter(row => row.thread_id === thread_id && row.state === "resolved" && row.coordinator_reason)
      .map(({ token, dispatch_id, turn_id, decision, coordinator_reason, resolved_at, notify_agent }) =>
        ({ token, dispatch_id, turn_id, decision, coordinator_reason, resolved_at, notify_agent }));
  }

  hasAnswered(thread: unknown, turn: unknown, id: unknown) {
    return this.receipts.some(row => row.thread_id === thread && row.turn_id === turn && row.id === id);
  }

  list(scope: CrewApprovalScope, requests: AgentRequest[]): CrewApproval[] {
    const known = this.assigned(scope);
    const pending: CrewApproval[] = [];
    for (const request of requests) {
      if (known.some(row => row.id === request.id)) continue;
      const token = this.token(scope, request);
      if (token) pending.push({ token, request, method: request.method, state: "pending" });
      if (pending.length >= 8) break;
    }
    return [...pending, ...known.map(({ token, method, state, decision, coordinator_reason, resolved_at, notify_agent }) => ({
      token, method, state, decision, ...(coordinator_reason === undefined ? {} : { coordinator_reason }),
      ...(resolved_at === undefined ? {} : { resolved_at }),
      ...(notify_agent ? { notify_agent } : {}),
    }))];
  }

  prepare(receipt: CrewApprovalReceipt) {
    if (this.receipts.length >= 512) {
      const oldest = this.receipts.findIndex(row => row.turn_id !== receipt.turn_id && row.state !== "checking");
      if (oldest < 0) throw Error("本轮 Crew 审批已达读取预算，请从原会话处理。");
      this.receipts.splice(oldest,1);
    }
    this.receipts.push(receipt);
  }

  discard(receipt: CrewApprovalReceipt) {
    this.receipts = this.receipts.filter(row => row !== receipt);
  }

  sent(receipt: CrewApprovalReceipt) { this.#sent.set(receipt.id, receipt); }

  settle(thread: unknown, id: unknown) {
    if (!nativeId(id)) return false;
    const receipt = this.#sent.get(id);
    if (!receipt || receipt.thread_id !== thread) return false;
    this.#sent.delete(id);
    receipt.state = "resolved";
    receipt.resolved_at = new Date().toISOString();
    return true;
  }

  ended(thread?: string, turn?: string) {
    let updated = false;
    for (const receipt of this.receipts) {
      if (receipt.state !== "checking" || thread !== undefined && receipt.thread_id !== thread ||
          turn !== undefined && receipt.turn_id !== turn) continue;
      receipt.state = "unknown";
      if (this.#sent.get(receipt.id) === receipt) this.#sent.delete(receipt.id);
      updated = true;
    }
    return updated;
  }
}
