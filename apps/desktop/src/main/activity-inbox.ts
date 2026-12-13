import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { requestKind } from "../agent-request.ts";
import type { AgentSessionEvent, SessionSnapshot } from "../agent-session-contract.ts";
import type { ActivityRow } from "../shared/activity-inbox.ts";
import { atomicJson } from "./agent/session-storage.ts";

const limit = 256;
const itemLimit = 4096;
const identity = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

/** 只保存会话定位及阅读状态。待答始终由当前引擎请求投影。 */
export class ActivityInbox {
  #pending = new Map<string, ActivityRow>();
  #outcomes = new Map<string, ActivityRow>();
  #seenItems = new Set<string>();
  #load?: Promise<void>;
  #queue = Promise.resolve();
  #file: string;
  #changed: () => void;

  constructor(file: string, changed: () => void) {
    this.#file = file;
    this.#changed = changed;
  }

  observe(snapshot: SessionSnapshot) {
    const { session_id, thread_id, generation, work_ref } = snapshot;
    if (!session_id) return;
    const previous = this.#pending.get(session_id);
    const requests = [
      ...(snapshot.requests ?? (snapshot.pending_request ? [snapshot.pending_request] : []))
        .filter(request => requestKind(request) !== "unsupported").map(request => [request.turn_id, request.id]),
      ...(snapshot.external?.approvals ?? []).map(request => ["approval", request.id]),
      ...(snapshot.external?.questions ?? []).map(request => ["question", request.id]),
      ...(snapshot.external?.elicitations ?? []).map(request => ["elicitation", request.id]),
      ...(snapshot.terminal_request_ids ?? []).map(id => ["terminal", id]),
    ];
    if (!thread_id || generation === undefined || snapshot.bot_context || !requests.length ||
        !["ready", "running", "stopping"].includes(snapshot.state)) {
      if (this.#pending.delete(session_id)) this.#changed();
      return;
    }
    const id = identity([session_id, thread_id, generation, requests]);
    const title = snapshot.title ?? "会话";
    if (previous?.id === id && previous.title === title) return;
    this.#pending.set(session_id, {
      id, kind: "input", target: { session_id, thread_id, generation, work_ref },
      title, at: previous?.id === id ? previous.at : Date.now(), unread: false,
    });
    this.#changed();
  }

  settle(event: Extract<AgentSessionEvent, { type: "agent_attention" }>, title: string) {
    const kind = event.kind;
    if (event.bot_id || kind !== "complete" && kind !== "failed" || !event.thread_id) return Promise.resolve();
    const { session_id, thread_id, generation, work_ref } = event;
    const id = identity([session_id, thread_id, event.id]);
    return this.#write(rows => {
      if (rows.get(session_id)?.id === id) return false;
      rows.delete(session_id);
      rows.set(session_id, { id, kind, target: { session_id, thread_id, generation, work_ref },
        title, at: Date.now(), unread: true });
      if (rows.size > limit) rows.delete(rows.keys().next().value!);
      return true;
    });
  }

  async list(retained: readonly string[] = [], includeRead=false) {
    await this.#ready();
    await this.#queue;
    const opened = new Set(retained);
    const rows = [...this.#outcomes.values()].filter(row =>
      opened.has(row.id) || (row.unread ? !this.#pending.has(row.target.session_id) : includeRead));
    rows.push(...this.#pending.values());
    return rows.sort((a, b) => b.at - a.at);
  }

  async find(id: string) {
    return (await this.list([id])).find(row => row.id === id);
  }

  async flush() {
    await this.#queue;
  }

  async filterItems<T extends { id: string; unread: boolean }>(items: T[], retained: readonly string[] = []) {
    await this.#ready();
    await this.#queue;
    const opened = new Set(retained);
    return items.map(row => ({ ...row, unread: row.unread && !this.#seenItems.has(row.id) }))
      .filter(row => row.unread || opened.has(row.id));
  }

  markItem(id: string) {
    return this.mark([], false, [id]);
  }

  mark(ids: readonly string[], unread: boolean, itemIds: readonly string[] = []) {
    const selected = new Set(ids);
    return this.#write((rows, items) => {
      let changed = false;
      for (const [session, row] of rows) {
        if (!selected.has(row.id) || row.unread === unread) continue;
        rows.set(session, { ...row, unread });
        changed = true;
      }
      for (const id of itemIds) {
        if (items.has(id)) continue;
        items.add(id);
        changed = true;
      }
      while (items.size > itemLimit) items.delete(items.values().next().value!);
      return changed;
    });
  }

  remove(session: string) {
    if (this.#pending.delete(session)) this.#changed();
    return this.#write(rows => rows.delete(session));
  }

  #ready() {
    this.#load ??= readFile(this.#file, "utf8").then(source => {
      const value = JSON.parse(source) as { version: number; rows: ActivityRow[]; seen_items?: string[] };
      if (value.version !== 1 || !Array.isArray(value.rows) || value.rows.length > limit ||
          value.seen_items !== undefined && (!Array.isArray(value.seen_items) ||
            value.seen_items.length > itemLimit || value.seen_items.some(id => !/^[a-f0-9]{64}$/.test(id))) ||
          value.rows.some(row => (row.kind !== "complete" && row.kind !== "failed") || !/^[a-f0-9]{64}$/.test(row.id) ||
            !row.target.session_id || !row.target.thread_id || !Number.isSafeInteger(row.target.generation) ||
            typeof row.unread !== "boolean" || typeof row.title !== "string" || !Number.isSafeInteger(row.at))) {
        throw Error("活动收件箱记录无法核对。");
      }
      this.#outcomes = new Map(value.rows.map(row => [row.target.session_id, row]));
      this.#seenItems = new Set(value.seen_items);
    }).catch(error => {
      if (error.code !== "ENOENT") {
        this.#load = undefined;
        throw Error("活动收件箱无法读取，请检查本机存储后重试。");
      }
    });
    return this.#load;
  }

  #write(apply: (rows: Map<string, ActivityRow>, seenItems: Set<string>) => boolean) {
    const task = this.#queue.then(async () => {
      await this.#ready();
      const rows = new Map(this.#outcomes);
      const seenItems = new Set(this.#seenItems);
      if (!apply(rows, seenItems)) return;
      await atomicJson(this.#file, { version: 1, rows: [...rows.values()], seen_items: [...seenItems] }, true);
      this.#outcomes = rows;
      this.#seenItems = seenItems;
      this.#changed();
    });
    this.#queue = task.catch(() => {});
    return task;
  }
}
