import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { WorkRef } from "@hetu/plugin-sdk";
import type { SessionLaunch } from "../agent-session-contract.ts";
import { CodexSession } from "./agent/codex-session.ts";
import type { AgentSessions } from "./agent/session-manager.ts";
import { RecoveryStore } from "./recovery.ts";

type Reference = {
  id: string;
  bot_id: string;
  client_id: string;
  workspace_id: string;
  session_id: string;
  app_user_id: string;
  generation: string;
  kind: "created" | "prompted" | "stop";
  occurred_at: number;
  expires_at: number;
};
type Delivery = {
  reference: Reference;
  work_ref: WorkRef | null;
  connection: unknown;
  text: string;
  received_at: number | null;
  outcome?: string;
};
type Active = { id: string; at: number };
type Conversation = { sessionId: string; launch: SessionLaunch; active?: Active };
type Stop = { target: string; attempted: boolean };
type Options = {
  profile: string;
  request(input: Record<string, unknown>): Promise<any>;
  bot(id: string): Promise<any>;
  sessions(): Promise<AgentSessions>;
  allowed(work: WorkRef | null): boolean;
};

const idPattern = /^[a-f0-9]{64}$/;
const denied = (error: unknown) => ["not_found", "forbidden"].includes((error as {code?: string})?.code ?? "");

function fitReply(text: string) {
  const bytes = Buffer.from(text);
  if (bytes.length <= 65_536) return text;
  const suffix = "\n\n（回复达到 Linear 长度上限）";
  let end = 65_536 - Buffer.byteLength(suffix);
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8") + suffix;
}

export class LinearBotService {
  #timer?: ReturnType<typeof setInterval>;
  #running?: Promise<void>;
  #closed = false;
  #sleeping = false;
  #recovery = new RecoveryStore();
  private readonly options: Options;
  constructor(options: Options) { this.options = options; }

  start() {
    if (this.#timer || this.#closed) return;
    const wake = () => void this.tick().catch(() => {});
    this.#timer = setInterval(wake, 10_000);
    this.#timer.unref();
    wake();
  }
  async close() {
    this.#closed = true;
    clearInterval(this.#timer);
    await this.#running?.catch(() => {});
  }
  suspend() { this.#sleeping = true; }
  resume() { this.#sleeping = false; void this.tick().catch(() => {}); }
  get #available() { return !this.#closed && !this.#sleeping; }
  tick() {
    if (!this.#available) return Promise.resolve();
    this.#running ??= this.#process().finally(() => { this.#running = undefined; });
    return this.#running;
  }

  async #process() {
    const {request, bot, allowed} = this.options;
    const incoming = await request({method: "list"}).catch(() => ({deliveries: []}));
    for (const row of incoming.deliveries) {
      if (!this.#available) return;
      if (!idPattern.test(row.reference.id) || !allowed(row.work_ref)) continue;
      const profile = await bot(row.reference.bot_id).catch(() => undefined);
      if (profile?.bot?.config?.execution?.provider_id === "codex")
        await request({method: "claim", delivery_id: row.reference.id}).catch(() => {});
    }
    const pending = await request({method: "pending"});
    for (const row of pending.deliveries) {
      if (!this.#available) return;
      if (idPattern.test(row.id)) await this.#advance(row.id).catch(() => {});
    }
  }

  async #advance(id: string) {
    const {request, allowed} = this.options;
    const finish = (outcome: string, target = id) => request({method: "finish", delivery_id: target, outcome});
    let delivery: Delivery = await request({method: "get", delivery_id: id});
    const reference = delivery.reference;
    const expired = () => Date.now() >= reference.expires_at * 1000;
    if (delivery.outcome || id !== reference.id || !allowed(delivery.work_ref)) return;
    if (!delivery.received_at) {
      try { delivery = await request({method: "claim", delivery_id: id}); }
      catch (error) { if (denied(error) && expired()) await finish("expired"); return; }
    }
    const authorize = async () => {
      if (!this.#available || !allowed(delivery.work_ref)) throw Error("Linear 执行宿主已暂停。");
      const original = await this.options.bot(reference.bot_id);
      if (original.bot.status !== "active" || original.bot.config.execution.provider_id !== "codex" ||
          !isDeepStrictEqual(original.bot.work_ref, delivery.work_ref))
        throw Error("原 Linear Bot 配置已变化。");
      await request({method: "authorize", delivery_id: id});
    };

    const stop = reference.kind === "stop";
    const record = await this.#conversation(delivery, !stop);
    if (!record) {
      if (stop) await finish("ignored");
      return;
    }
    const {conversation, save, connect} = record;
    const clearActive = async (target: string) => {
      if (conversation.active?.id === target) {
        delete conversation.active;
        await save();
      }
    };
    if (stop) {
      const file = path.join(this.options.profile, "linear-stops", id + ".json");
      let original = await this.#recovery.read(file) as Stop | null;
      if (!original) {
        const active = conversation.active;
        if (!active || active.at > reference.occurred_at) { await finish("ignored"); return; }
        try { await authorize(); }
        catch (error) {
          if (denied(error)) await finish(expired() ? "expired" : "revoked");
          return;
        }
        original = {target: active.id, attempted: false};
        await this.#recovery.write(file, original, 1024);
      }
      if (!idPattern.test(original.target)) throw Error("Linear 原停止目标无效。");
      if (original.target !== conversation.active?.id) {
        const previous: Delivery = await request({method: "get", delivery_id: original.target});
        await finish(original.attempted && previous.outcome === "stopped" ? "stopped" : "ignored");
        return;
      }
      const target = original.target;
      const turn = await (await connect()).readConnectorTurn("linear-" + target, original.attempted ? undefined : async () => {
        await authorize();
        await this.#recovery.write(file, {target, attempted: true}, 1024);
      });
      if (turn.state !== "pending") {
        if (turn.state === "stopped" || turn.state === "new") await finish("stopped", target);
        await finish(turn.state === "stopped" || turn.state === "new" ? "stopped" : "ignored");
        await clearActive(target);
      }
      return;
    }

    if (conversation.active && conversation.active.id !== id) {
      const original: Delivery = await request({method: "get", delivery_id: conversation.active.id});
      if (!original.outcome) return;
    }
    const status = await request({method: "reply-status", delivery_id: id});
    if (status.state !== "none") { await clearActive(id); return; }
    const session = await connect();
    const attempt = "linear-" + id;
    let turn = await session.readConnectorTurn(attempt);
    if (turn.state === "new") {
      if (expired()) { await finish("expired"); return; }
      try {
        await authorize();
        if (conversation.active?.id !== id) {
          conversation.active = {id, at: reference.occurred_at};
          await save();
        }
        await session.start();
        await session.send("Linear 原投递 " + id + "\n" + delivery.text, delivery.text,
          {attempt_id: attempt, attachments: [], skill_refs: [], crew_guard: authorize});
      } catch (error) {
        if (denied(error)) await finish(expired() ? "expired" : "revoked");
        return;
      }
      turn = await session.readConnectorTurn(attempt);
    }
    if (turn.state === "new" || turn.state === "pending") return;
    await clearActive(id);
    if (turn.state === "stopped") { await finish("stopped"); return; }
    if (!this.#available) return;
    try {
      await request({method: "reply", delivery_id: id, kind: turn.state === "completed" ? "response" : "error",
        text: turn.state === "completed" ? fitReply(turn.text) : "河图未能完成本次请求。"});
    } catch (error) {
      if (denied(error)) await finish("revoked");
    }
  }

  async #conversation(delivery: Delivery, create: boolean) {
    const {reference, work_ref, connection} = delivery;
    const identity = [connection, reference.client_id, reference.workspace_id, reference.app_user_id,
      reference.bot_id, reference.generation, reference.session_id, work_ref];
    const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const file = path.join(this.options.profile, "linear-conversations", key + ".json");
    const uuid = [key.slice(0,8), key.slice(8,12), "4"+key.slice(13,16), "8"+key.slice(17,20), key.slice(20,32)].join("-");
    let conversation = await this.#recovery.read(file) as Conversation | null;
    if (!conversation) {
      if (!create) return;
      const {bot, bot_ref} = await this.options.bot(reference.bot_id);
      if (bot.status !== "active" || bot.config.execution.provider_id !== "codex" ||
          !isDeepStrictEqual(bot.work_ref, work_ref)) return;
      conversation = {sessionId: "codex-"+uuid, launch: {client: "codex", surface: "gui", title: "Linear",
        model: bot.config.execution.model_id, reasoning_effort: bot.config.execution.reasoning_effort,
        bot_context: {bot_ref, name: bot.config.name, purpose: bot.config.purpose,
          background_run: {run_id: "botrun_"+uuid, kind: "linear"}}}};
      await this.#recovery.write(file, conversation, 24 * 1024);
    }
    const {sessionId, launch} = conversation;
    if (sessionId !== "codex-"+uuid || launch.bot_context?.background_run?.kind !== "linear" ||
        launch.bot_context.background_run.run_id !== "botrun_"+uuid ||
        launch.bot_context.bot_ref.bot_id !== reference.bot_id)
      throw Error("Linear 原会话身份无效。");
    const save = () => this.#recovery.write(file, conversation, 24 * 1024);
    const connect = async () => {
      const session = await (await this.options.sessions()).get(work_ref ?? undefined, "gui", sessionId, "background", launch);
      if (!(session instanceof CodexSession) || !isDeepStrictEqual(session.snapshot(false).bot_context, launch.bot_context))
        throw Error("Linear 原会话配置已变化。");
      return session;
    };
    return {conversation, save, connect};
  }
}
