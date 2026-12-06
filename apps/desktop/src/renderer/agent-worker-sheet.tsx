import React, { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "@hetu/workbench-ui";
import type { CodexWorker, CodexWorkerHistoryPage, CodexWorkerInterruptState, CodexWorkerItem, CodexWorkerRequest, CodexWorkerTurn } from "../shared/codex-workers.ts";
import { AgentToolRun } from "./agent-tool-run.tsx";
import { CodexRequest } from "./codex-request.tsx";

type Values = Record<string, unknown>;

export function AgentWorkerSheet({ worker, read, interrupt, readRequests, respond, drafts, render, onCopy, onClose, notify }: {
  worker: CodexWorker;
  read(cursor?: string): Promise<CodexWorkerHistoryPage>;
  interrupt?(turn: string): Promise<CodexWorkerInterruptState>;
  readRequests?(): Promise<CodexWorkerRequest[]>;
  respond?(token: string, response: unknown): Promise<unknown>;
  drafts: Map<string, Values>;
  render(message: Extract<CodexWorkerItem, { kind: "message" }>): React.ReactNode;
  onCopy(text: string): void;
  onClose(): void;
  notify(message: string): void;
}) {
  const title = useId();
  const sheet = useRef<HTMLElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const alive = useRef(false);
  const position = useRef<{ top: number; height: number }>();
  const [turns, setTurns] = useState<CodexWorkerTurn[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [requests, setRequests] = useState<CodexWorkerRequest[]>([]);
  const [requestError, setRequestError] = useState("");
  const [answering, setAnswering] = useState<string>();
  const [, updateDraft] = useState(0);
  const [error, setError] = useState("");
  const [interrupting, setInterrupting] = useState(false);
  const [stopNotice, setStopNotice] = useState<{ turn: string; text: string; pending: boolean }>();
  const retryCursor = useRef<string>();
  const pending = useRef(false);
  const readPage = useRef(read);
  readPage.current = read;
  const requestRead = useRef(readRequests);
  requestRead.current = readRequests;
  const lastRequests = useRef(new Set<string>());
  const requestVersion = useRef(0);
  const prompt = useRef<HTMLDivElement>(null);
  const latest = turns.at(-1);
  const activeTurn = latest?.status === "inProgress" ? latest.id : undefined;
  const pendingStopTurn = stopNotice?.pending ? stopNotice.turn : undefined;
  const stopTarget = pendingStopTurn ?? activeTurn;

  async function refreshRequests() {
    if (!requestRead.current) return;
    const version = ++requestVersion.current;
    try {
      const current = await requestRead.current();
      if (!alive.current || version !== requestVersion.current) return;
      const tokens = new Set(current.map(row => row.token));
      for (const token of lastRequests.current) if (!tokens.has(token)) drafts.delete(token);
      lastRequests.current = tokens;
      if (prompt.current?.contains(document.activeElement)
          && !tokens.has(document.activeElement?.closest<HTMLElement>("[data-worker-request]")?.dataset.workerRequest ?? "")) {
        sheet.current?.focus({ preventScroll: true });
      }
      setRequests(current);
      setRequestError("");
    } catch (error) {
      if (alive.current && version === requestVersion.current) setRequestError((error as Error).message);
    }
  }
  async function answer(token: string, result: unknown) {
    if (!respond || answering || requestError) return;
    setAnswering(token);
    try { await respond(token, result); }
    catch (error) { if (alive.current) notify((error as Error).message); }
    finally {
      await refreshRequests();
      if (alive.current) setAnswering(undefined);
    }
  }

  async function stop() {
    if (!interrupt || !stopTarget || interrupting || loading) return;
    setInterrupting(true);
    try {
      const state = await interrupt(stopTarget);
      if (!alive.current) return;
      const message = { pending: "停止结果待核对。", interrupted: "已停止原子代理轮次。", completed: "原子代理轮次已结束。",
        failed: "原子代理轮次已失败。", rejected: "Codex 未接受停止请求。" }[state];
      setStopNotice({ turn: stopTarget, text: message, pending: state === "pending" });
      await load();
    } catch (error) {
      if (alive.current) setStopNotice({ turn: stopTarget, text: (error as Error).message, pending: !!pendingStopTurn });
    } finally {
      if (alive.current) setInterrupting(false);
    }
  }

  async function load(cursor?: string) {
    if (pending.current) return;
    pending.current = true;
    retryCursor.current = cursor;
    setError("");
    setLoading(true);
    try {
      const page = await readPage.current(cursor);
      if (!alive.current) return;
      const view = scroll.current;
      position.current = cursor && view ? { top: view.scrollTop, height: view.scrollHeight } : undefined;
      setTurns(current => cursor
        ? [...page.turns.filter(turn => !current.some(shown => shown.id === turn.id)), ...current]
        : page.turns);
      setNext(page.next_cursor);
    } catch (error) {
      if (alive.current) setError((error as Error).message);
    } finally {
      pending.current = false;
      if (alive.current) setLoading(false);
    }
  }
  useEffect(() => {
    alive.current = true;
    void load();
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (!requestRead.current) return;
    void refreshRequests();
  }, [worker.waiting]);
  // 同一待答数量也可能换成另一个原生请求。只在阅读面板开启且有待答时回读。
  useEffect(() => {
    if (!requests.length) return;
    const timer = setInterval(() => { void refreshRequests(); }, 1800);
    return () => clearInterval(timer);
  }, [requests.length]);
  useLayoutEffect(() => { sheet.current?.focus({ preventScroll: true }); }, []);
  useLayoutEffect(() => {
    const view = scroll.current, anchor = position.current;
    if (!view) return;
    view.scrollTop = anchor ? anchor.top + view.scrollHeight - anchor.height : view.scrollHeight;
    position.current = undefined;
  }, [turns]);

  return <>
    <div className="agent-worker-scrim" aria-hidden="true" onClick={onClose}/>
    <section ref={sheet} className="agent-worker-sheet" role="dialog" aria-modal="true" aria-labelledby={title} tabIndex={-1}
      onKeyDown={event => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing && event.nativeEvent.keyCode !== 229) {
          event.stopPropagation();
          event.preventDefault();
          onClose();
        } else if (event.key === "Tab") {
          const targets = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex="0"]')]
            .filter(target => target.getClientRects().length > 0);
          const first = targets[0], last = targets.at(-1);
          if (event.shiftKey ? event.target === first || event.target === sheet.current : event.target === last) {
            event.preventDefault();
            (event.shiftKey ? last : first)?.focus();
          }
        }
      }}>
      <header><h2 id={title}>{worker.label ?? "子代理记录"}</h2>
        {interrupt && stopTarget && <button type="button" aria-disabled={loading || interrupting}
          onClick={() => void stop()}>{pendingStopTurn ? "核对停止结果" : "停止子代理"}</button>}
        <button type="button" aria-disabled={loading} onClick={() => { void load(); void refreshRequests(); }}>刷新</button>
        <button type="button" className="icon-button" aria-label="关闭子代理记录" onClick={onClose}><Icon name="close" size={14}/></button>
      </header>
      <div ref={scroll} className="agent-chat-scroll agent-worker-scroll" role="region" aria-label="子代理记录" tabIndex={0}>
        <div className="agent-chat-column">
          {stopNotice && <p role="status">{stopNotice.text}</p>}
          {next && <button type="button" className="agent-chat-earlier" disabled={loading} onClick={() => void load(next)}>加载更早记录</button>}
          {error && <p className="agent-chat-turn-error" role="alert">{error} <button type="button" onClick={() => void load(retryCursor.current)}>重试</button></p>}
          {turns.flatMap(turn => turn.items.map((item, index) => {
            const key = JSON.stringify([worker.thread_id, turn.id, item.id, index]);
            return item.kind === "tool"
              ? <AgentToolRun key={key} id={key} tools={[item.tool]} active={turn.status === "inProgress"} live={false} onCopy={onCopy} onInspect={() => {}}/>
              : <article key={key} className="agent-chat-message" data-role={item.role}>{render(item)}</article>;
          }))}
          {loading ? <p role="status">正在读取子代理记录…</p>
            : !error && turns.every(turn => !turn.items.length) && <p>暂无消息</p>}
        </div>
      </div>
      {(requests.length > 0 || requestError) && <div ref={prompt} className="agent-worker-prompts" aria-label="子代理待答">
        {requestError && <p role="alert">{requestError} <button type="button" onClick={() => void refreshRequests()}>重新核对</button></p>}
        {requests.map(row => <div data-worker-request={row.token} key={row.token}>
          <CodexRequest request={row.request} values={drafts.get(row.token) ?? {}}
            onValues={values => { drafts.set(row.token, values); updateDraft(version => version + 1); }}
            busy={!!answering || !!row.checking || !!requestError || !respond}
            onAnswer={result => void answer(row.token, result)} notify={notify}/>
          {row.checking && <p role="status">已提交，等待原执行端确认。</p>}
        </div>)}
      </div>}
    </section>
  </>;
}
