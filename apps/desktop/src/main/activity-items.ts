import { createHash } from "node:crypto";
import type { WorkRef } from "@hetu/plugin-sdk";
import type { BotActivity } from "../shared/activity-inbox.ts";
import type { BotItem, BotItemsList } from "../shared/bot-items.ts";

type Settings = (domain: "bots" | "bot_items", input: Record<string, unknown>) => Promise<any>;
type BotRow = {
  bot_ref: { bot_id: string };
  bot: { status: string; work_ref: WorkRef | null; config: { name: string } };
};

export function itemActivityId(item: BotItem) {
  return createHash("sha256").update(JSON.stringify([
    item.item_ref.bot_id, item.item_ref.item_id, item.others_last_event_id,
  ])).digest("hex");
}

export async function readActivityItems(request: Settings, allowed: (work: WorkRef) => boolean) {
  const rows: BotActivity[] = [];
  let catalog: { bots: BotRow[]; catalog_revision: number; next_offset: number | null } =
    await request("bots", { method: "list", limit: 128 });
  for (;;) {
    for (const { bot_ref, bot } of catalog.bots) {
      if (bot.status !== "active" || bot.work_ref && !allowed(bot.work_ref)) continue;
      let page: BotItemsList = await request("bot_items", { method: "items_list", bot_id: bot_ref.bot_id });
      let remaining = page.groups.needs_you ?? 0;
      while (remaining > 0) {
        const active = page.items.filter(item => item.group === "needs_you");
        remaining -= active.length;
        rows.push(...active.map(item => ({
          kind: "item" as const, id: itemActivityId(item), title: item.title, bot: bot.config.name, at: item.last_activity_ms,
          unread: item.others_last_event_id > page.seen_event_id,
          target: { item_ref: item.item_ref, work_ref: bot.work_ref ?? undefined },
        })));
        if (remaining <= 0 || page.next_offset === null) break;
        if (!page.items.length) throw Error("Bot 事项分页未推进。");
        page = await request("bot_items", { method: "items_list", bot_id: bot_ref.bot_id,
          offset: page.next_offset, expected_catalog_revision: page.catalog_revision, seen_event_id: page.seen_event_id, at_ms: page.now_ms });
      }
    }
    if (catalog.next_offset === null) return rows;
    if (!catalog.bots.length) throw Error("Bot 目录分页未推进。");
    catalog = await request("bots", { method: "list", limit: 128,
      offset: catalog.next_offset, expected_catalog_revision: catalog.catalog_revision });
  }
}
