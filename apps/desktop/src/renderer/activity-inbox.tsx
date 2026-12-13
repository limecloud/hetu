import React, { createContext, useContext, useEffect, useRef, useState } from "react";
import { Icon, IconButton, useContextMenu } from "@hetu/workbench-ui";
import type { AgentAttentionTarget } from "../agent-session-contract.ts";
import type { ActivityRow, BotActivity, BotAccessActivity } from "../shared/activity-inbox.ts";
import { desktop } from "./bridge.ts";
import "./activity-inbox.css";

type Row = ActivityRow | BotActivity | BotAccessActivity;
type Inbox = {
  query: string;
  status: string;
  setQuery(value: string): void;
  setStatus(value: string): void;
  open: boolean;
  show(trigger: HTMLButtonElement): void;
  close(restoreFocus?: boolean): void;
  rows?: Row[];
  retained: string[];
  unread: number;
  selected?: string;
  error: string;
  busy: boolean;
  refresh(): Promise<void>;
  openRow(row: Row): void;
  mark(ids: string[], unread: boolean, itemIds?: string[]): void;
  scroll: React.MutableRefObject<number>;
};
const ActivityContext = createContext<Inbox | undefined>(undefined);
export const useActivityInbox = () => useContext(ActivityContext);
const outcome = (row: Row): row is ActivityRow => row.kind === "complete" || row.kind === "failed";
const needsReview = (row: Row) => row.kind === "input" || row.unread;

export function ActivityInboxProvider({ enabled = true, open, setOpen, onOpen, onItem, onAccess, children }: {
  enabled?: boolean;
  open: boolean;
  setOpen(open: boolean): void;
  onOpen(target: AgentAttentionTarget): Promise<boolean>;
  onItem(target: BotActivity["target"], id: string): Promise<boolean>;
  onAccess?(target: BotAccessActivity["target"]): Promise<boolean>;
  children: React.ReactNode;
}) {
  const [rows, setRows] = useState<Row[]>();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState("all");
  const [selected, setSelected] = useState<string>();
  const [readOutcomes, setReadOutcomes] = useState<string[]>([]);
  const [openedItem, setOpenedItem] = useState<string>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const trigger = useRef<HTMLButtonElement>();
  const request = useRef(0);
  const scroll = useRef(0);
  const reading = useRef<string[]>([]);
  const visible = useRef(open);
  visible.current = open;
  reading.current = openedItem ? [...readOutcomes.slice(-255), openedItem] : readOutcomes;

  async function refresh() {
    if (!enabled) return;
    const epoch = ++request.current;
    try {
      const retained = visible.current ? reading.current : [];
      const result: Row[] = await desktop.agentSession("activity_list", { retained,include_read:visible.current });
      if (epoch === request.current) { setRows(result); setError(""); }
    } catch (cause) {
      if (epoch === request.current) setError((cause as Error).message);
    }
  }
  useEffect(() => {
    if (!enabled) return;
    const release = desktop.onAgentSession(event => {
      if (event.type === "activity_changed" || event.type === "bots/configuration" ||
          event.type === "bots/activity" && event.kind === "items") void refresh();
    });
    return () => { ++request.current; release(); };
  }, [enabled]);
  useEffect(() => { void refresh(); }, [open, readOutcomes, openedItem]);
  useEffect(() => {
    if (open) return;
    setQuery("");
    setStatus("all");
    setSelected(undefined);
    setReadOutcomes(current => current.length ? [] : current);
    setOpenedItem(undefined);
    scroll.current = 0;
  }, [open]);

  async function change(action: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (cause) { setError((cause as Error).message); }
    finally { inFlight.current = false; setBusy(false); }
  }
  const close = (restoreFocus = true) => {
    setOpen(false);
    if (restoreFocus) requestAnimationFrame(() => {
      const opener = trigger.current;
      const target = opener?.isConnected && opener.checkVisibility({ visibilityProperty: true }) ? opener
        : [...document.querySelectorAll<HTMLButtonElement>(".activity-inbox-trigger")]
          .find(button => button.checkVisibility({ visibilityProperty: true }));
      target?.focus({ preventScroll: true });
    });
  };
  const show = (opener: HTMLButtonElement) => {
    if (open) { close(false); return; }
    trigger.current = opener;
    setOpen(true);
    requestAnimationFrame(() => document.getElementById("activity-inbox-heading")?.focus({ preventScroll: true }));
  };
  const mark = (ids: string[], unread: boolean, itemIds?: string[]) => void change(async () => {
    await desktop.agentSession("activity_mark", { ids, unread, item_ids: itemIds });
    await refresh();
  });
  const openRow = (row: Row) => void change(async () => {
    if (row.kind === "access") {
      const target = await desktop.agentSession("activity_access", { id: row.id });
      if (await onAccess?.(target) && visible.current) setSelected(row.id);
      return;
    }
    if (row.kind === "item") {
      const target = await desktop.agentSession("activity_item", { id: row.id, item_ref: row.target.item_ref });
      if (await onItem(target, row.id) && visible.current) {
        setSelected(row.id);
        setOpenedItem(row.id);
      }
      return;
    }
    const target = await desktop.agentSession("activity_open", { id: row.id });
    if (!await onOpen(target)) return;
    if (visible.current) {
      setSelected(row.id);
      setOpenedItem(undefined);
    }
    if (outcome(row)) {
      if (visible.current) {
        const retained = [...new Set([...readOutcomes, row.id])].slice(-256);
        reading.current = retained;
        setReadOutcomes(retained);
      }
      await desktop.agentSession("activity_mark", { ids: [row.id], unread: false });
      await refresh();
    }
  });
  const unread = rows?.filter(needsReview).length ?? 0;
  return <ActivityContext.Provider value={{ open, show, close, query, status, setQuery, setStatus, rows, retained:readOutcomes, unread, selected, error, busy, refresh, openRow, mark, scroll }}>
    {children}
  </ActivityContext.Provider>;
}

export function ActivityInboxButton() {
  const inbox = useActivityInbox();
  if (!inbox) return null;
  return <button type="button" className="activity-inbox-trigger" aria-expanded={inbox.open}
    aria-label={inbox.unread ? `活动收件箱，${inbox.unread} 条待查看` : "活动收件箱"} title="活动收件箱"
    onClick={event => inbox.show(event.currentTarget)}>
    <Icon name="bell" size={16}/>{!!inbox.unread && <span aria-hidden="true"/>}
  </button>;
}

export function ActivityInboxSidebar() {
  const inbox = useActivityInbox();
  const menu = useContextMenu();
  const list = useRef<HTMLUListElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const query = inbox?.query ?? "";
  const status = inbox?.status ?? "all";
  function clearFilters() {
    inbox?.setQuery("");
    inbox?.setStatus("all");
  }
  const term = query.trim().toLowerCase();
  const filtered = status !== "all" || !!term;
  const shown = inbox?.rows?.filter(row => {
    if(status==="read")return outcome(row)&&!row.unread&&row.title.toLowerCase().includes(term);
    if(outcome(row)&&!row.unread&&!inbox.retained.includes(row.id))return false;
    const category = row.kind === "failed" || row.kind === "complete" ? row.kind : "attention";
    return (status === "all" || status === category) &&
      (row.title.toLowerCase().includes(term) || "bot" in row && row.bot.toLowerCase().includes(term));
  });
  const count = (status === "read" ? shown?.length : shown?.filter(needsReview).length) ?? 0;
  useEffect(() => {
    if (list.current && inbox) list.current.scrollTop = inbox.scroll.current;
  }, [!!shown?.length]);
  const previousFilter = useRef({ term, status });
  useEffect(() => {
    if (previousFilter.current.term === term && previousFilter.current.status === status) return;
    previousFilter.current = { term, status };
    if (inbox) inbox.scroll.current = 0;
    if (list.current) list.current.scrollTop = 0;
  }, [term, status]);
  if (!inbox?.open) return null;
  const pending = shown?.filter(row => outcome(row) && row.unread) ?? [];
  const items = shown?.filter(row => row.kind === "item" && row.unread) ?? [];
  function outcomeMenu(event: React.MouseEvent | React.KeyboardEvent, row: ActivityRow) {
    menu(event, "轮次阅读状态", [{ id: "read", label: row.unread ? "标记已读" : "标记未读",
      disabled: inbox!.busy, action: () => inbox!.mark([row.id], !row.unread) }]);
  }
  return <section className="activity-inbox" aria-labelledby="activity-inbox-heading" onKeyDown={event => {
    if (event.key === "Escape" && !event.defaultPrevented && !event.nativeEvent.isComposing) {
      event.preventDefault(); event.stopPropagation();
      if (event.target === search.current && query) inbox.setQuery("");
      else inbox.close();
    }
  }}>
    <header>
      <h2 id="activity-inbox-heading" tabIndex={-1}>活动收件箱</h2>
      <span className="activity-inbox-count" role="status">
        {shown && <><span aria-hidden="true">{count > 99 ? "99+" : count || null}</span>
          <span className="activity-inbox-spoken">{count} 条{status === "read" ? "已读结果" : "待查看"}</span></>}
      </span>
      <IconButton icon="check" label={filtered ? "将筛选结果标为已读" : "全部标为已读"} disabled={inbox.busy || !!inbox.error || pending.length + items.length === 0}
        onClick={() => inbox.mark(pending.map(row => row.id), false, items.map(row => row.id))}/>
      <IconButton icon="back" label="返回导航" onClick={() => inbox.close()}/>
    </header>
    <div className="activity-inbox-filters">
      <input ref={search} type="search" aria-label="搜索活动" placeholder="搜索活动" value={query} onChange={event => inbox.setQuery(event.target.value)}/>
      <select aria-label="活动状态" value={status} onChange={event => inbox.setStatus(event.target.value)}>
        <option value="all">全部</option><option value="attention">需处理</option>
        <option value="complete">已完成</option><option value="failed">运行失败</option>
        <option value="read">已读结果</option>
      </select>
    </div>
    {inbox.error && <p role="alert">{inbox.error} <button type="button" disabled={inbox.busy} onClick={() => void inbox.refresh()}>重试</button></p>}
    {!inbox.rows && !inbox.error && <p role="status">正在读取活动…</p>}
    {shown?.length === 0 && !inbox.error && <p>{filtered ? <>没有匹配的活动 <button type="button" onClick={() => { clearFilters(); search.current?.focus(); }}>清除筛选</button></> : "没有待查看的活动"}</p>}
    {!!shown?.length && <ul ref={list} onScroll={event => { inbox.scroll.current = event.currentTarget.scrollTop; }}>
      {shown.map(row => <li key={row.id}>
        <button type="button" aria-current={inbox.selected === row.id ? "true" : undefined} disabled={inbox.busy}
          onClick={() => inbox.openRow(row)}
          onContextMenu={outcome(row) ? event => outcomeMenu(event, row) : undefined}
          onKeyDown={outcome(row) ? event => {
            if (!event.nativeEvent.isComposing && (event.key === "ContextMenu" || event.shiftKey && event.key === "F10"))
              outcomeMenu(event, row);
          } : undefined}>
          <Icon name={row.kind === "access" ? "link" : row.kind === "input" ? "message-circle-question" : row.kind === "item" ? "list-checks" : row.kind === "failed" ? "triangle-alert" : "check"} size={14}/>
          <span>
            <strong>{row.title}</strong>
            <small>{row.kind === "input" ? "等待答复" : row.kind === "item" || row.kind === "access" ? row.bot : row.kind === "failed" ? "运行失败" : "已完成"}</small>
          </span>
          {outcome(row) && row.unread && <span className="activity-inbox-unread" aria-label="未读"/>}
        </button>
      </li>)}
    </ul>}
  </section>;
}
