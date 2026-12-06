import { randomUUID } from "node:crypto";
import type { AgentRequest } from "../../agent-session-contract.ts";
import type { CodexWorker, CodexWorkerRequest } from "../../shared/codex-workers.ts";
import type { CodexWireMessage } from "./codex-rpc.ts";
import { requestKind } from "../../agent-request.ts";

const endings = new Set(["turn/completed", "turn/failed", "turn/cancelled"]);
const nativeId = (value: unknown): value is string | number =>
  typeof value === "string" && value.length > 0 && value.length <= 256 || Number.isSafeInteger(value);
type Pending = CodexWorkerRequest & { parent: string; child: string; bytes: number; verified?: boolean };

/** 待答只活在原 RPC 连接，令牌与原生请求 ID 分开。 */
export class CodexWorkerRequests {
  #pending = new Map<string, Pending>();
  #settled = new Set<string>();
  #bytes = 0;

  observe(parent: string, child: string, message: CodexWireMessage) {
    const params = message.params ?? {};
    const turn = params.turnId ?? params.turn?.id;
    if (message.method === "serverRequest/resolved" || endings.has(message.method ?? "")) {
      let changed = false;
      for (const [token, row] of this.#pending) {
        if (row.parent !== parent || row.child !== child) continue;
        if (message.method === "serverRequest/resolved" ? row.request.id === params.requestId
          : typeof turn === "string" && row.request.turn_id === turn) {
          this.#settle(token, row);
          changed = true;
        }
      }
      return changed;
    }
    if (!nativeId(message.id) || !message.method) return false;
    const request: AgentRequest = {
      id: message.id, method: message.method, params,
      turn_id: typeof turn === "string" && turn.length <= 256 ? turn : undefined,
    };
    if (requestKind(request) === "unsupported") return false;
    if (this.#settled.has(JSON.stringify([child, request.id]))
        || [...this.#pending.values()].some(row => row.parent === parent && row.child === child && row.request.id === request.id)) return false;
    const bytes = Buffer.byteLength(JSON.stringify(request));
    if (bytes > 32 * 1024 || this.#bytes + bytes > 256 * 1024 || this.#pending.size >= 64) return false;
    const token = randomUUID();
    this.#pending.set(token, { token, request, parent, child, bytes });
    this.#bytes += bytes;
    return true;
  }

  get(parent: string, child: string, token: string) {
    const row = this.#pending.get(token);
    return row?.parent === parent && row.child === child ? row : undefined;
  }
  ownsNativeId(id: string | number, exceptToken?: string) {
    return [...this.#pending.values()].some(row => row.token !== exceptToken && row.request.id === id);
  }

  list(parent: string, child: string): CodexWorkerRequest[] {
    return Array.from(this.#pending.values()).filter(row => row.parent === parent && row.child === child)
      .map(({ token, request, checking }) => ({ token, request: structuredClone(request), checking }));
  }

  verify(parent: string, child: string) {
    let changed = false;
    for (const row of this.#pending.values()) {
      if (row.parent === parent && row.child === child && !row.verified) { row.verified = true; changed = true; }
    }
    return changed;
  }

  roster(parent: string, roster: CodexWorker[]) {
    const counts = new Map<string, number>();
    for (const row of this.#pending.values()) {
      if (row.parent === parent && row.verified) counts.set(row.child, (counts.get(row.child) ?? 0) + 1);
    }
    return roster.map(worker => counts.has(worker.thread_id) ? { ...worker, waiting: counts.get(worker.thread_id) } : worker);
  }

  #settle(token: string, row: Pending) {
    this.#pending.delete(token);
    this.#bytes -= row.bytes;
    this.#settled.add(JSON.stringify([row.child, row.request.id]));
    if (this.#settled.size > 256) this.#settled.delete(this.#settled.values().next().value!);
  }

  clear() {
    this.#pending.clear();
    this.#settled.clear();
    this.#bytes = 0;
  }
}
