import { createHash } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { WorkRef } from "@hetu/plugin-sdk";
import type { SessionLaunch } from "../agent-session-contract.ts";
import type { AgentSessions } from "./agent/session-manager.ts";
import { CodexSession } from "./agent/codex-session.ts";
import { RecoveryStore } from "./recovery.ts";

type Reference = {
  id: string;
  app_id: string;
  installation_id: string;
  repository_id: string;
  thread_number: number;
  event_type: "issue_comment" | "pull_request_review_comment";
  comment_id: string;
  root_comment_id?: string | null;
  sender_id: string;
  bot_id: string;
  policy_revision: string;
  link_revision?: number | null;
  member_revision?: string | null;
  expires_at: number;
};
type Delivery = { reference: Reference; work_ref: WorkRef | null };
type Receipt = Delivery & { connection: string; received_at: number | null; outcome: string | null };
type Conversation = { sessionId: string; launch: SessionLaunch };
type Options = {
  profile: string;
  request(input: Record<string, unknown>): Promise<any>;
  bot(id: string): Promise<any>;
  sessions(): Promise<AgentSessions>;
  allowed(work: WorkRef | null): boolean;
};

const denied = (error: unknown) => ["not_found", "forbidden"].includes((error as {code?: string})?.code ?? "");
const hex = /^[a-f0-9]{64}$/;

function replyText(text: string) {
  // Leave room for the website's reply marker and GitHub's comment limit.
  const bytes = Buffer.from(text);
  if (bytes.length <= 63_000) return text;
  let end = 63_000;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString() + "\n\n（回复已截断）";
}

/** 将设备收到的原评论交给固定会话，回复结算由 Core 和网站持有。 */
export class GitHubBotService {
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

  suspend() { this.#sleeping = true; }
  resume() { this.#sleeping = false; void this.tick().catch(() => {}); }
  async close() {
    this.#closed = true;
    clearInterval(this.#timer);
    await this.#running?.catch(() => {});
  }

  get #available() { return !this.#closed && !this.#sleeping; }
  tick() {
    if (!this.#available) return Promise.resolve();
    this.#running ??= this.#process().finally(() => { this.#running = undefined; });
    return this.#running;
  }

  async #process() {
    const request = this.options.request;
    const pending: {deliveries: Array<{id: string}>} = await request({method: "pending"});
    for (const {id} of pending.deliveries) {
      if (!this.#available) return;
      if (hex.test(id)) await this.#advance(id).catch(() => {});
    }
    if (!this.#available) return;
    const incoming: {deliveries: Delivery[]} = await request({method: "list"});
    for (const {reference, work_ref} of incoming.deliveries) {
      if (!this.#available) return;
      if (!hex.test(reference.id) || !this.options.allowed(work_ref)) continue;
      const bot = await this.options.bot(reference.bot_id).catch(() => undefined);
      if (bot?.bot?.config?.execution?.provider_id !== "codex") continue;
      try {
        await request({method: "claim", delivery_id: reference.id});
        await this.#advance(reference.id);
      } catch { /* 原领取及执行回执留给下次轮询。 */ }
    }
  }

  async #advance(id: string) {
    const request = this.options.request;
    const call = (method: string, fields = {}) => request({method, delivery_id: id, ...fields});
    const finish = (outcome: string) => call("finish", {outcome});
    let receipt: Receipt = await call("get");
    const expired = () => Date.now() >= receipt.reference.expires_at * 1000;
    if (receipt.outcome || receipt.reference.id !== id || !this.options.allowed(receipt.work_ref)) return;
    if (!receipt.received_at) {
      try { receipt = await call("claim"); }
      catch (error) {
        if (denied(error)) await finish(expired() ? "expired" : "revoked");
        return;
      }
    }
    if (receipt.outcome || (await call("reply-status")).state !== "none") return;
    const session = await this.#conversation(receipt);
    if (!session) return;
    const attempt = "github-" + id;
    let turn = await session.readConnectorTurn(attempt);
    if (turn.state === "new") {
      if (expired()) { await finish("expired"); return; }
      const authorize = async (): Promise<{text: string}> => {
        if (!this.#available || !this.options.allowed(receipt.work_ref)) throw Error("GitHub 执行宿主已暂停。");
        const {bot} = await this.options.bot(receipt.reference.bot_id);
        if (bot.status !== "active" || !isDeepStrictEqual(bot.work_ref, receipt.work_ref) ||
            bot.config.execution.provider_id !== "codex") throw Error("原 GitHub Bot 配置已变化。");
        return call("authorize");
      };
      try {
        const {text} = await authorize();
        await session.start();
        await session.send("GitHub 原投递 " + id + "\n" + text, text, {
          attempt_id: attempt, attachments: [], skill_refs: [],
          crew_guard: async () => { await authorize(); },
        });
      } catch (error) {
        if (denied(error)) await finish(expired() ? "expired" : "revoked");
        return;
      }
      turn = await session.readConnectorTurn(attempt);
    }
    if (turn.state === "stopped") { await finish("stopped"); return; }
    if (turn.state === "failed") { await finish("ignored"); return; }
    if (!this.#available || turn.state !== "completed") return;
    try { await call("reply", {text: replyText(turn.text)}); }
    catch (error) {
      if (denied(error)) await finish("revoked");
    }
  }

  async #conversation({reference, work_ref, connection}: Receipt) {
    const {bot, bot_ref} = await this.options.bot(reference.bot_id);
    if (bot.status !== "active" || !isDeepStrictEqual(bot.work_ref, work_ref) ||
        bot.config.execution.provider_id !== "codex") return;

    const grant = reference.link_revision ? ["link", reference.link_revision]
      : reference.member_revision ? ["member", reference.member_revision] : ["original", reference.id];
    const key = createHash("sha256").update(JSON.stringify([
      connection, reference.app_id, reference.installation_id, reference.repository_id, reference.thread_number,
      reference.bot_id, reference.policy_revision, reference.sender_id, grant, work_ref, reference.event_type,
      reference.event_type === "pull_request_review_comment" ? reference.root_comment_id ?? reference.comment_id : null,
    ])).digest("hex");
    const uuid = [key.slice(0,8), key.slice(8,12), "4"+key.slice(13,16), "8"+key.slice(17,20), key.slice(20,32)].join("-");
    const sessionId = "codex-" + uuid;
    const file = path.join(this.options.profile, "github-conversations", key + ".json");
    let conversation = await this.#recovery.read(file) as Conversation | null;
    if (!conversation) {
      conversation = {sessionId, launch: {
        client: "codex", surface: "gui", title: "GitHub",
        model: bot.config.execution.model_id, reasoning_effort: bot.config.execution.reasoning_effort,
        bot_context: {bot_ref, name: bot.config.name, purpose: bot.config.purpose,
          background_run: {run_id: "botrun_" + uuid, kind: "github"}},
      }};
      await this.#recovery.write(file, conversation, 24 * 1024);
    }
    const {launch} = conversation;
    if (conversation.sessionId !== sessionId || launch.bot_context?.background_run?.kind !== "github" ||
        launch.bot_context.background_run.run_id !== "botrun_" + uuid ||
        launch.bot_context.bot_ref.bot_id !== reference.bot_id) throw Error("GitHub 原会话身份无效。");
    const session = await (await this.options.sessions()).get(work_ref ?? undefined, "gui", sessionId, "background", launch);
    if (!(session instanceof CodexSession) ||
        !isDeepStrictEqual(session.snapshot(false).bot_context, launch.bot_context)) throw Error("GitHub 原会话配置已变化。");
    return session;
  }
}
