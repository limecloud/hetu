import type { AgentSessionEvent } from "../../agent-session-contract.ts";
import type { CodexSession } from "./codex-session.ts";
type ControlledSession = Pick<CodexSession,"snapshot" | "renewDesktopControl"> & {load(): Promise<unknown>};

// 桌面连接的排他权独立于 Codex 的线程与会话租约。连接关闭时原引擎继续投影事件。
export class CodexDesktopControl<Owner extends object> {
  #owner?: Owner;
  #reserving?: Owner;
  #inFlight = new Set<Promise<unknown>>();
  #opened = false;
  #session: ControlledSession;
  #publish: (owner: Owner, event: AgentSessionEvent) => void;

  constructor(session: ControlledSession, publish: (owner: Owner, event: AgentSessionEvent) => void) {
    this.#session = session;
    this.#publish = publish;
  }

  async acquire(owner: Owner, connected: () => boolean, accept: (snapshot: ReturnType<CodexSession["snapshot"]>) => void) {
    if (this.#owner || this.#reserving) throw Error("原会话仍有桌面控制端。");
    this.#reserving = owner;
    try {
      await Promise.allSettled([...this.#inFlight]);
      if (!connected()) throw Error("新的桌面连接已经关闭。");
      if (this.#opened) await this.#session.renewDesktopControl();
      else await this.#session.load();
      if (!connected()) throw Error("新的桌面连接已经关闭。");
      // 初始快照先于后续事件发到同一个连接。
      accept(this.#session.snapshot());
      this.#owner = owner;
      this.#opened = true;
    } finally { this.#reserving = undefined; }
  }

  release(owner: Owner) {
    if (owner !== this.#owner) return false;
    this.#owner = undefined;
    return true;
  }

  run<Result>(owner: Owner, action: (assertCurrent: () => void) => Result) {
    const check = () => {
      if (this.#owner !== owner) throw Error("桌面控制权已变化，旧会话请求未发送。");
    };
    check();
    const pending = Promise.resolve().then(() => { check(); return action(check); });
    this.#inFlight.add(pending);
    const release = () => { this.#inFlight.delete(pending); };
    void pending.then(release, release);
    return pending;
  }

  emit(event: AgentSessionEvent) {
    if (this.#owner) this.#publish(this.#owner, event);
  }

  currentOwner() { return this.#owner; }
  get unused() { return !this.#owner && !this.#reserving && !this.#inFlight.size; }
}
