import type { AgentSessionEvent } from "../agent-session-contract.ts";
import type {BotActivity} from "../shared/bot-activity.ts";

type BotAttention = Extract<AgentSessionEvent, { type: "agent_attention" }>;
type Feed = { events: { at: number; event: BotAttention }[];activity?:BotActivity[] } | null;

/** The machine host retains live events while the desktop has no open Bot view. */
export function watchBotAttention(read: () => Promise<Feed>, deliver: (event: BotAttention) => Promise<void>, now = Date.now,activity?:(rows:BotActivity[])=>void) {
  const opened = now();
  const seen = new Set<string>();
  let closed = false;
  let pending = false;
  const tick = async () => {
    if (closed || pending) return;
    pending = true;
    try {
      const feed = await read().catch(()=>null);
      if(closed)return;
      activity?.(feed?.activity??[]);
      for (const { at, event } of feed?.events ?? []) {
        if (closed || !event.bot_id || at < Math.max(opened, now() - 30_000)) continue;
        const key = JSON.stringify([event.session_id, event.thread_id, event.generation, event.kind, event.id]);
        if (seen.has(key)) continue;
        seen.add(key);
        if (seen.size > 256) seen.delete(seen.values().next().value!);
        await deliver(event).catch(() => {});
      }
    } catch { /* A later poll can read the same live host. */ }
    finally { pending = false; }
  };
  const timer = setInterval(() => void tick(), 700);
  return () => { closed = true; clearInterval(timer); };
}
