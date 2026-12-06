import { createHash, randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import path from "node:path";
import type { BotSharePicks, BotShareReceipt, BotShareStatus, BotSharedLink } from "../shared/bot-share.ts";
import type { BotShares } from "./bot-share.ts";
import type { RecoveryStore } from "./recovery.ts";

type Account = { origin: string; account_ref: string; environment: string };
type Action = "publish" | "update" | "revoke";
type Operation = {
  action: Action;
  operation_key: string;
  expected_version_id: string | null;
  content: string | null;
  content_sha256: string | null;
};
type Journal = { account: Account; operation: Operation; outside?: string[] };
type PublishedOutside = { account_key: string; version_id: string; choices: string[] };
type State = { account: Account; share: BotShareReceipt | null; picks?: BotSharePicks | null };
const budget = 512 * 1024;
const hex = /^[a-f0-9]{64}$/;
const nativeBot = /^bot_[a-f0-9-]{36}$/;
const accountKey = (account: Account) => createHash("sha256")
  .update(JSON.stringify([account.origin, account.account_ref, account.environment])).digest("hex");
const linkOf = (account: Account, share: string) => new URL("/share/bot/#" + share, account.origin).href;

export class BotSharePublication {
  constructor(
    private readonly profile: string,
    private readonly recovery: RecoveryStore,
    private readonly previews: BotShares,
    private readonly cloud: (input: Record<string, unknown>) => Promise<any>,
  ) {}

  private journalFile(botId: string) {
    return path.join(this.profile, "bot-share-operations", botId + ".json");
  }
  private choicesFile(botId: string) {
    return path.join(this.profile, "bot-share-choices", botId + ".json");
  }

  async list(after: unknown) {
    const state: { account: Account; shares: Omit<BotSharedLink, "link">[]; next_after: string | null } =
      await this.cloud({ method: "list", after: after ?? null });
    const pending: string[] = [];
    const directory = path.dirname(this.journalFile("bot"));
    const files = await readdir(directory, { withFileTypes: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    });
    for (const file of files) {
      const botId = file.name.slice(0, -5);
      if (!file.isFile() || !file.name.endsWith(".json") || !nativeBot.test(botId)) continue;
      const journal = await this.recovery.read(this.journalFile(botId)) as Journal | null;
      if (journal?.account && accountKey(journal.account) === accountKey(state.account)) pending.push(botId);
    }
    return {
      shares: state.shares.map(item => ({ ...item, link: linkOf(state.account, item.share_id) })),
      next_after: state.next_after, account_key: accountKey(state.account), pending
    };
  }

  async request(input: Record<string, unknown>): Promise<BotShareStatus> {
    const { method, bot_id } = input;
    if (typeof bot_id !== "string" || !nativeBot.test(bot_id)) throw Error("请提供确切 Bot。");
    const file = this.journalFile(bot_id);
    const pending = await this.recovery.read(file) as Journal | null;
    const status = async (): Promise<State> => this.cloud({ method: "status", bot_id });
    const result = async (state: State, pending: boolean): Promise<BotShareStatus> => {
      const scope = accountKey(state.account);
      const saved = state.picks ? await this.recovery.read(this.choicesFile(bot_id)) as PublishedOutside | null : null;
      const picks = state.picks && saved && saved.account_key === scope && saved.version_id === state.share?.version_id
        ? { ...state.picks, outside: saved.choices } : state.picks;
      return { share: state.share, link: state.share?.version_id ? linkOf(state.account, state.share.share_id) : null,
        picks: picks ?? null, pending, account_key: scope };
    };
    if (method === "share_status") return result(await status(), !!pending);
    if (method === "share_recover") {
      if (!pending) return result(await status(), false);
      const { account, operation } = pending;
      const recovered = await this.cloud({ method: "operation", bot_id, account, operation_key: operation.operation_key });
      if (!recovered.share && input.continue_original !== true) return result(await status(), true);
      await this.settle(file, bot_id, pending, recovered.share);
      return result(await status(), false);
    }
    if (method !== "share_change") throw Error("分享操作无效。");
    if (pending) throw Error("请先核对上一次分享操作。");
    const { action, expected_version_id: expected, candidate_id, sha256 } = input;
    if (!["publish", "update", "revoke"].includes(action as string) ||
        !(expected === null || (typeof expected === "string" && hex.test(expected))) ||
        ((action === "publish") !== (expected === null))) {
      throw Error("请核对当前分享链接的版本。");
    }
    const state = await status();
    if (input.account_key !== accountKey(state.account)) throw Error("河图账号已切换，请重新核对分享设置。");
    if ((state.share?.version_id ?? null) !== expected) throw Error("分享链接已变化，请刷新后重试。");
    let content: string | null = null;
    let outside: string[] = [];
    if (action !== "revoke") {
      if (typeof candidate_id !== "string" || typeof sha256 !== "string" || !hex.test(sha256)) {
        throw Error("请先查看本次准备发布的分享内容。");
      }
      ({ content, outside } = this.previews.reviewed(bot_id, candidate_id, sha256));
    }
    const operation: Operation = {
      action: action as Action,
      operation_key: randomUUID(),
      expected_version_id: expected,
      content,
      content_sha256: content === null ? null : createHash("sha256").update(content).digest("hex")
    };
    const journal = { account: state.account, operation, outside };
    await this.recovery.write(file, journal, budget);
    const share = await this.settle(file, bot_id, journal);
    return result({ account: state.account, share }, false);
  }

  private async settle(file: string, bot_id: string, pending: Journal, original?: BotShareReceipt) {
    const { account, operation } = pending;
    let share = original;
    if (!share) {
      try {
        const result = await this.cloud({ method: "change", bot_id, account, operation });
        share = result.share;
      } catch (error) {
        if (["revision_conflict", "operation_conflict", "invalid_input", "hetu.budget_exceeded"].includes(
          (error as { code?: string }).code ?? ""
        )) await this.recovery.write(file, null, budget);
        throw error;
      }
    }
    if (!share || share.operation_key !== operation.operation_key ||
        share.content_sha256 !== operation.content_sha256 || !hex.test(share.share_id) ||
        (operation.action === "revoke" ? share.version_id !== null : !hex.test(share.version_id ?? ""))) {
      throw Error("分享操作的回执暂时无法核对。");
    }
    const choices: PublishedOutside | null = share.version_id && pending.outside?.length
      ? { account_key: accountKey(account), version_id: share.version_id, choices: pending.outside } : null;
    await this.recovery.write(this.choicesFile(bot_id), choices, 24 * 1024);
    await this.recovery.write(file, null, budget);
    return share;
  }
}
