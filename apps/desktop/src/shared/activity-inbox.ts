import type { AgentAttentionTarget } from "../agent-session-contract.ts";
import type { WorkRef } from "@hetu/plugin-sdk";
import type { BotItemRef } from "./bot-items.ts";

export type ActivityRow = {
  id: string;
  kind: "input" | "complete" | "failed";
  target: AgentAttentionTarget;
  title: string;
  at: number;
  unread: boolean;
};

export type BotActivity = {
  kind: "item";
  id: string;
  target: { item_ref: BotItemRef; work_ref?: WorkRef };
  title: string;
  bot: string;
  at: number;
  unread: boolean;
};

export type ActivityItemRequest = { id: string; item_ref: BotItemRef; opened(): void };

export type BotAccessActivity = {
  kind: "access";
  id: string;
  target: { bot_id: string; request_id: string; work_ref?: WorkRef };
  title: string;
  bot: string;
  at: number;
  unread: boolean;
};
