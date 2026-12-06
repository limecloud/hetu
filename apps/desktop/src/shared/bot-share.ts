export type BotShareKind = "identity" | "soul" | "skills" | "automations" | "tools" | "memory" | "note";
export type BotShareRef = { bot_id: string; revision: number; sha256: string };
export type BotSharePart = { id: string; kind: BotShareKind; title: string; selected: boolean; outside?: boolean };
export type BotShareDocument = { path: string; content: string };
export type BotShareFlag = { part_id: string; path: string; line: number; kind: "credential" | "local_reference" };
export type BotShareSelection = { memory: string[]; excluded: string[]; note: string; outside?: string[] };
export type BotSharePreview = {
  bot_id: string;
  candidate_id: string;
  sha256: string;
  parts: BotSharePart[];
  excluded_reasons: string[];
  flags: BotShareFlag[];
};
export type BotShareReceipt = {
  share_id: string;
  version_id: string | null;
  content_sha256: string | null;
  operation_key: string;
  updated_at: number;
};
export type BotSharePicks = { note: string; parts: Pick<BotSharePart, "kind" | "title">[]; outside?: string[] };
export type BotShareStatus = {
  share: BotShareReceipt | null; link: string | null; pending: boolean; account_key: string; picks: BotSharePicks | null;
};
export type BotSharedLink = {
  bot_id: string; share_id: string; version_id: string; updated_at: number; name: string; link: string;
};
export type BotShareReview = {
  source: { share_id: string; version_id: string; sha256: string; published_at: number };
  payload: {
    version: 1;
    identity: [string, string, string];
    parts: { kind: BotShareKind; title: string; documents: BotShareDocument[] }[];
  };
};
