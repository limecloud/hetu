import { randomUUID } from "node:crypto";
import path from "node:path";
import type { RecoveryStore } from "./recovery.ts";

export class BotShareReception {
  private readonly journal: string;

  constructor(profile: string, private readonly recovery: RecoveryStore,
    private readonly core: (input: Record<string, unknown>) => Promise<any>) {
    this.journal = path.join(profile, "bot-share-reception.json");
  }

  async request(input: Record<string, unknown>) {
    const { method } = input;
    if (method === "share_receive_review") {
      return this.core({ method: "receive_review", link: input.link });
    }
    const pending = await this.recovery.read(this.journal) as Record<string, unknown> | null;
    if (method === "share_receive_status") return { pending: !!pending };
    if (method === "share_receive_acknowledge") {
      if (!pending || pending.operation_key !== input.operation_key) throw Error("接收回执与原操作不同。");
      const result = await this.core({ method: "receive_operation", operation_key: pending.operation_key });
      if (result?.state !== "succeeded") throw Error("原分享接收尚待核对。");
      await this.recovery.write(this.journal, null, 8192);
      return result;
    }
    if (method === "share_receive_recover") {
      if (!pending) return { pending: false };
      const result = await this.core({ method: "receive_operation", operation_key: pending.operation_key });
      if (result) return { pending: true, result };
      if (input.continue_original !== true) return { pending: true };
      return this.apply(pending);
    }
    if (method !== "share_receive_create" || pending) throw Error("请先核对上一次接收操作。");
    const { link, source, name, execution, tools } = input;
    const fixed = { method: "receive_create", link, source, name, execution, tools, operation_key: randomUUID() };
    await this.recovery.write(this.journal, fixed, 8192);
    return this.apply(fixed);
  }

  private async apply(fixed: Record<string, unknown>) {
    try {
      return { pending: true, result: await this.core(fixed) };
    } catch (error) {
      if (["invalid_input", "not_found", "revision_conflict", "unsupported_capability", "hetu.budget_exceeded"].includes(
        (error as { code?: string }).code ?? ""
      )) await this.recovery.write(this.journal, null, 8192);
      throw error;
    }
  }
}
