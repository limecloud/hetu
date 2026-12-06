import {createHash} from "node:crypto";
import path from "node:path";
import {isDeepStrictEqual} from "node:util";
import type {WorkRef} from "@hetu/plugin-sdk";
import type {SessionLaunch} from "../agent-session-contract.ts";
import {CodexSession} from "./agent/codex-session.ts";
import type {AgentSessions} from "./agent/session-manager.ts";
import {RecoveryStore} from "./recovery.ts";

type Options = {
  profile: string;
  request(input: Record<string, unknown>): Promise<any>;
  bot(id: string): Promise<any>;
  sessions(): Promise<AgentSessions>;
  allowed(work: WorkRef | null): boolean;
};
type Conversation = { sessionId: string; launch: SessionLaunch };
const hex = /^[a-f0-9]{64}$/;
const completed = new Set(["posted","refused","unknown"]);
const denied = (error: unknown) => ["not_found","forbidden"].includes((error as {code?:string})?.code ?? "");

function fitReply(text: string) {
  if (Buffer.byteLength(text) <= 10_000) return text;
  const suffix = "\n\n（回复达到 Slack 长度上限）";
  let bytes = 0, end = 0;
  const budget = 10_000 - Buffer.byteLength(suffix);
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    if (bytes > budget) break;
    end += character.length;
  }
  return text.slice(0,end) + suffix;
}

/** 以 Core 已持久化的原 Slack 投递驱动固定会话。 */
export class SlackBotService {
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
    const request = this.options.request;
    const pending = await request({method:"pending"});
    for (const row of pending.deliveries) {
      if (!this.#available) return;
      if (hex.test(row.id)) await this.#advance(row.id).catch(() => {});
    }
    if (!this.#available) return;
    const incoming = await request({method:"list"});
    for (const row of incoming.deliveries) {
      if (!this.#available) return;
      if (!hex.test(row.id) || !this.options.allowed(row.work_ref)) continue;
      const bot = await this.options.bot(row.bot_id).catch(() => undefined);
      if (bot?.bot?.config?.execution?.provider_id !== "codex") continue;
      try {
        await request({method:"claim",delivery_id:row.id});
        await this.#advance(row.id);
      } catch { /* Core 保留领取记录，下次唤醒沿原投递恢复。 */ }
    }
  }

  async #advance(id: string) {
    const request = this.options.request;
    const finish = (outcome: string) => request({method:"finish",delivery_id:id,outcome});
    let receipt = await request({method:"get",delivery_id:id});
    const expires = receipt.delivery.reference.expires_at * 1000;
    if (!receipt.received_at) {
      try { receipt = await request({method:"claim",delivery_id:id}); }
      catch (error) { if (denied(error) && Date.now() >= expires) await finish("expired"); return; }
    }
    const {delivery} = receipt;
    const {reference,message,work_ref} = delivery;
    if (reference.id !== id || !this.options.allowed(work_ref)) return;
    const status = await request({method:"reply-status",delivery_id:id});
    if (completed.has(status.state)) { await finish(status.state); return; }
    const session = await this.#conversation(delivery);
    if (!session) return;
    const attempt = "slack-" + id;
    let turn = await session.readConnectorTurn(attempt);
    if (turn.state === "new") {
      if (Date.now() >= expires) { await finish("expired"); return; }
      const authorize = async () => {
        if (!this.#available || !this.options.allowed(work_ref)) throw Error("Slack 执行宿主已暂停。");
        const current = await this.options.bot(reference.bot_id);
        if (current.bot.status !== "active" || !isDeepStrictEqual(current.bot.work_ref, work_ref) ||
            current.bot.config.execution.provider_id !== "codex") throw Error("原 Slack Bot 配置已变化。");
        await request({method:"authorize",delivery_id:id});
      };
      try {
        await authorize();
        await session.start();
        const text = message.text.trim() || "你好，请简短介绍你能提供什么帮助。";
        await session.send("Slack 原投递 " + id + "\n" + text,text,
          {attempt_id:attempt,attachments:[],skill_refs:[],crew_guard:authorize});
      } catch (error) {
        if (denied(error)) await finish("failed");
        return;
      }
      turn = await session.readConnectorTurn(attempt);
    }
    if (turn.state === "failed" || turn.state === "stopped") { await finish("failed"); return; }
    if (!this.#available || turn.state !== "completed") return;
    try {
      const reply = await request({method:"reply",delivery_id:id,text:fitReply(turn.text)});
      if (completed.has(reply.state)) await finish(reply.state);
    } catch (error) {
      if (denied(error)) await finish("failed");
    }
  }

  async #conversation(delivery: any) {
    const {reference,message,work_ref,connection} = delivery;
    const row = await this.options.bot(reference.bot_id);
    const {bot,bot_ref} = row;
    if (bot.status !== "active" || !isDeepStrictEqual(bot.work_ref,work_ref) || bot.config.execution.provider_id !== "codex") return;
    const identity = [connection,reference.bot_id,reference.app_id,reference.workspace_id,reference.grant_id,
      message.channel_id,message.thread_ts,work_ref];
    const key = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
    const file = path.join(this.options.profile,"slack-conversations",key + ".json");
    let conversation = await this.#recovery.read(file) as Conversation | null;
    if (!conversation) {
      const id = [key.slice(0,8),key.slice(8,12),"4"+key.slice(13,16),"8"+key.slice(17,20),key.slice(20,32)].join("-");
      conversation = {sessionId:"codex-"+id,launch:{client:"codex",surface:"gui",title:"Slack",model:bot.config.execution.model_id,
        reasoning_effort:bot.config.execution.reasoning_effort,
        bot_context:{bot_ref,name:bot.config.name,purpose:bot.config.purpose,background_run:{run_id:"botrun_"+id,kind:"slack"}}}};
      await this.#recovery.write(file,conversation,24*1024);
    }
    const {sessionId,launch} = conversation;
    if (!/^codex-[a-f0-9-]{36}$/.test(sessionId) || launch.bot_context?.background_run?.kind !== "slack" ||
      launch.bot_context.bot_ref.bot_id !== reference.bot_id) throw Error("Slack 原会话身份无效。");
    const session = await (await this.options.sessions()).get(work_ref ?? undefined,"gui",sessionId,"background",launch);
    if (!(session instanceof CodexSession) ||
        !isDeepStrictEqual(session.snapshot(false).bot_context,launch.bot_context)) throw Error("Slack 原会话配置已变化。");
    return session;
  }
}
