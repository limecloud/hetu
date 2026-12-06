import type { AgentAttentionTarget, AgentSessionEvent, SessionSnapshot } from "../agent-session-contract.ts";
import type { NotificationSound } from "../shared/notification-sound.ts";

type Attention = Extract<AgentSessionEvent, { type: "agent_attention" }>;
const terminalBellGraceMs = 250;
export type NotificationPreferences = {
  notifications_enabled?: boolean;
  notify_agent_complete?: boolean;
  notify_agent_input?: boolean;
  notifications_suppress_focused?: boolean;
  notify_terminal_bell?: boolean;
  notification_sound?: NotificationSound;
};

export function agentAttention(snapshot: SessionSnapshot, kind: Attention["kind"], id: string): Attention | undefined {
  const { session_id, thread_id, generation, work_ref, bot_context, surface } = snapshot;
  if (!session_id || generation === undefined || bot_context?.background_run || !id) return;
  const bot_id = bot_context?.bot_ref.bot_id;
  if (bot_context && (typeof bot_id !== "string" || !/^bot_[a-f0-9-]{36}$/.test(bot_id))) return;
  if (kind === "bell" ? surface !== "tui" : !thread_id || surface === "tui" && !snapshot.terminal_connected) return;
  const turn_id = kind === "complete" || kind === "failed" ? id : snapshot.turn_id;
  return { type: "agent_attention", kind, id, session_id, thread_id, generation, work_ref, surface, turn_id,
    ...(typeof bot_id === "string" ? { bot_id } : {}) };
}

export function attentionAllowed(kind: Attention["kind"], preferences: NotificationPreferences, focused: boolean, bot = false) {
  return preferences.notifications_enabled !== false &&
    (!focused || preferences.notifications_suppress_focused === false) &&
    (kind === "complete" && preferences.notify_agent_complete !== false ||
      kind === "input" && preferences.notify_agent_input !== false ||
      kind === "bell" && preferences.notify_terminal_bell === true ||
      kind === "failed" && bot);
}

const sameTurn = (left?: string, right?: string) => !left || !right || left === right;

export class AgentAttention {
  #seen = new Set<string>();
  #bells = new Map<string, Map<string | undefined, NodeJS.Timeout>>();
  #completed = new Map<string, { at: number; turn?: string }>();

  observe(event: Attention, preferences: NotificationPreferences, focused: boolean,
    show: (body: string, target: AgentAttentionTarget) => void) {
    if (event.kind === "failed" && !event.bot_id) return;
    const identity = JSON.stringify([event.session_id, event.thread_id, event.kind,
      event.kind === "complete" || event.kind === "failed" ? null : event.generation, event.id]);
    if (this.#seen.has(identity)) return;
    this.#seen.add(identity);
    if (this.#seen.size > 2048) this.#seen.delete(this.#seen.values().next().value!);
    if (!attentionAllowed(event.kind, preferences, focused, !!event.bot_id)) return;
    const { session_id, thread_id, generation, work_ref, bot_id } = event;
    const message = {
      complete: "智能体已完成一轮。",
      input: "智能体正在等待你的答复。",
      bell: "终端发出响铃。",
      failed: "智能体未能完成这一轮。",
    }[event.kind];
    const showOriginal = () => show(message, {
      session_id, thread_id, generation, work_ref,
      ...(bot_id ? { bot_id } : {}), ...(event.kind === "input" ? { request_id: event.id } : {}),
    });
    if (event.surface !== "tui" || event.kind === "input") return showOriginal();

    const key = JSON.stringify([session_id, thread_id, generation]);
    const pending = this.#bells.get(key);
    if (event.kind === "complete" || event.kind === "failed") {
      const now = Date.now();
      for (const [id, entry] of this.#completed) if (now - entry.at >= terminalBellGraceMs) this.#completed.delete(id);
      this.#completed.set(key, { at: now, turn: event.turn_id });
      if (pending) {
        for (const [turn, timer] of pending) {
          if (!sameTurn(turn, event.turn_id)) continue;
          clearTimeout(timer);
          pending.delete(turn);
        }
        if (!pending.size) this.#bells.delete(key);
      }
      return showOriginal();
    }
    const completed = this.#completed.get(key);
    if (completed && Date.now() - completed.at < terminalBellGraceMs && sameTurn(completed.turn, event.turn_id)) return;
    const turn = event.turn_id;
    if (pending?.has(turn) || pending?.has(undefined) || !turn && pending?.size) return;
    const bells = pending ?? new Map<string | undefined, NodeJS.Timeout>();
    const timer = setTimeout(() => {
      bells.delete(turn);
      if (!bells.size) this.#bells.delete(key);
      showOriginal();
    }, terminalBellGraceMs);
    timer.unref?.();
    bells.set(turn, timer);
    this.#bells.set(key, bells);
  }
}
