import { createHash, randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CodexWorkerHistoryInput, CodexWorkerHistoryPage, CodexWorkerInterruptInput, CodexWorkerInterruptState, CodexWorkerTurn } from "../../shared/codex-workers.ts";
import { codexToolItem } from "./codex-tool-item.ts";
import { CodexRpcError } from "./codex-rpc.ts";

type Request = (method: string, params: unknown) => Promise<any>;
type Cursor = { scope: string; native: string; prior: string[] };
const pageSize = 10;
const turnStates = new Set(["inProgress", "interrupted", "completed", "failed"]);
const toolTypes = new Set(["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch", "collabAgentToolCall"]);

export async function verifyCodexChild(parent: string, child: string, request: Request, check: () => void) {
  check();
  const { thread } = await request("thread/read", { threadId: child, includeTurns: false }) ?? {};
  check();
  if (thread?.id !== child || thread.source?.subAgent?.thread_spawn?.parent_thread_id !== parent
      || thread.parentThreadId != null && thread.parentThreadId !== parent) {
    throw Error("原执行端无法确认该子代理属于当前会话。");
  }
}

export class CodexWorkerHistory {
  #cursors = new Map<string, Cursor>();

  async read(input: CodexWorkerHistoryInput, request: Request, check: () => void): Promise<CodexWorkerHistoryPage> {
    const { parent_thread_id: parent, child_thread_id: child, generation, cursor } = input;
    const scope = JSON.stringify([parent, child, generation]);
    const previous = cursor === undefined ? undefined : this.#cursors.get(cursor);
    if (cursor !== undefined && previous?.scope !== scope) throw Error("子代理记录分页已过期，请重新打开。");
    if (previous && previous.prior.length >= 64) throw Error("已达到本次子代理历史的读取上限。");
    await verifyCodexChild(parent, child, request, check);
    const page = await request("thread/turns/list", {
      threadId: child, sortDirection: "desc", itemsView: "full", limit: pageSize,
      ...(previous ? { cursor: previous.native } : {}),
    });
    check();
    const next = page?.nextCursor;
    if (!Array.isArray(page?.data) || page.data.length > pageSize
        || next != null && (typeof next !== "string" || !next || next.length > 8192)) {
      throw Error("无法读取原子代理记录。");
    }
    const prior = previous ? [...previous.prior, previous.native] : [];
    if (next && prior.includes(next)) throw Error("原子代理记录分页重复，请重新打开。");
    const seen = new Set<string>();
    const turns: CodexWorkerTurn[] = [];
    for (const turn of page.data) {
      if (!validId(turn?.id) || seen.has(turn.id) || !Array.isArray(turn.items)
          || turn.itemsView != null && turn.itemsView !== "full") throw Error("原子代理轮次记录不完整。");
      seen.add(turn.id);
      const items: CodexWorkerTurn["items"] = [];
      for (const item of turn.items) {
        if (!validId(item?.id)) continue;
        if (item.type === "agentMessage" && typeof item.text === "string" && item.text.trim()) {
          items.push({ id: item.id, kind: "message", role: "assistant", text: item.text });
        } else if (item.type === "userMessage" && Array.isArray(item.content)) {
          const text = item.content.flatMap((part: any) => part?.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n");
          if (text.trim()) items.push({ id: item.id, kind: "message", role: "user", text });
        } else if (toolTypes.has(item.type)) {
          const tool = codexToolItem(item, turn.id, item.status !== "inProgress");
          items.push({ id: item.id, kind: "tool", tool });
        }
      }
      turns.push({ id: turn.id, status: turnStates.has(turn.status) ? turn.status : undefined, items });
    }
    if (Buffer.byteLength(JSON.stringify(turns)) > 900 * 1024) throw Error("该页子代理记录超过读取上限。");
    const token = next ? randomUUID() : null;
    if (token) {
      this.#cursors.set(token, { scope, native: next, prior });
      while (this.#cursors.size > 128) this.#cursors.delete(this.#cursors.keys().next().value!);
    }
    return { turns: turns.reverse(), next_cursor: token };
  }

  async interrupt(input: CodexWorkerInterruptInput, folder: string, request: Request, check: () => void,
      authorize: () => Promise<void>): Promise<CodexWorkerInterruptState> {
    if (!validId(input.turn_id)) throw Object.assign(Error("子代理轮次身份无效。"), { notSent: true });
    const target = { threadId: input.child_thread_id, turnId: input.turn_id };
    const read = () => this.read({ ...input, cursor: undefined }, request, check);
    const original = await read().catch(error => { throw Object.assign(error as Error, { notSent: true }); });
    const turn = original.turns.find(row => row.id === target.turnId);
    if (!turn?.status) throw Object.assign(Error("无法核对原子代理轮次。"), { notSent: true });
    if (turn.status !== "inProgress") return turn.status;
    if (original.turns.at(-1)?.id !== target.turnId) throw Object.assign(Error("原子代理轮次已变化，请刷新记录。"), { notSent: true });

    const identity = [input.parent_thread_id, target.threadId, target.turnId];
    const name = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const record = path.join(folder, name + ".json");
    await authorize();
    check();
    await mkdir(folder, { recursive: true, mode: 0o700 });
    try {
      await writeFile(record, JSON.stringify(identity) + "\n", { flag: "wx", mode: 0o600, flush: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return "pending";
      throw Object.assign(error as Error, { notSent: true });
    }
    // 先保存确切原轮次。只在可证实未发送时移除意图。
    try {
      await authorize();
      check();
    } catch (error) {
      await unlink(record);
      throw Object.assign(error as Error, { notSent: true });
    }
    let rejected = false;
    try {
      await request("turn/interrupt", target);
    } catch (error) {
      if (error instanceof CodexRpcError && error.delivery === "not_sent") {
        await unlink(record);
        throw Object.assign(Error("原 Codex 连接已中断，停止请求尚未发送。"), { notSent: true });
      }
      if (error instanceof CodexRpcError && error.delivery === "rejected") {
        await unlink(record);
        rejected = true;
      }
    }
    check();
    const status = (await read()).turns.find(row => row.id === target.turnId)?.status;
    if (status && status !== "inProgress") return status;
    return rejected ? "rejected" : "pending";
  }
}

const validId = (id: unknown): id is string => typeof id === "string" && id.length > 0 && id.length <= 256;
