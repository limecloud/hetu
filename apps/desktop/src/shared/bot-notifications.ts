export const botNotificationFields = [
  { key: "needs_permission", label: "等待答复", detail: "Bot 或子代理等待权限批准或回答问题时提醒。" },
  { key: "task_complete", label: "任务完成", detail: "Bot 的轮次完成时提醒。" },
  { key: "could_not_finish", label: "未能完成", detail: "Bot 的轮次失败时提醒。" },
] as const;

type NotificationKey = typeof botNotificationFields[number]["key"];
export type BotNotifications = Record<NotificationKey, boolean> & { muted?: boolean };
export const defaultBotNotifications: BotNotifications = {
  muted: false, needs_permission: true, task_complete: true, could_not_finish: true,
};

export function validBotNotifications(value: unknown): value is BotNotifications {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const settings = value as Record<string, unknown>;
  if (Object.hasOwn(settings, "muted") && typeof settings.muted !== "boolean") return false;
  if (Object.keys(settings).length !== botNotificationFields.length + Number(Object.hasOwn(settings, "muted"))) return false;
  return botNotificationFields.every(({ key }) => Object.hasOwn(settings, key) && typeof settings[key] === "boolean");
}

export function botNotificationEnabled(kind: "bell" | "complete" | "failed" | "input", settings = defaultBotNotifications) {
  if (settings.muted) return false;
  if (kind === "bell") return true;
  const key = { complete: "task_complete", failed: "could_not_finish", input: "needs_permission" } as const;
  return settings[key[kind]];
}

export type BotRunNotice = {
  bot_id: string;
  run_id: string;
  kind: "look-around" | "memory-upkeep";
  notice: "first_failure" | "turned_off";
};

export type BotRunNoticeDetails = BotRunNotice & { failure?: string; finished_ms: number };

export type BotSessionReveal = {
  bot_id: string;
  work_ref?: import("@hetu/plugin-sdk").WorkRef;
  handled(): void;
} & ({ session_id: string } | { run: BotRunNoticeDetails } | { access: {request_id:string} });
