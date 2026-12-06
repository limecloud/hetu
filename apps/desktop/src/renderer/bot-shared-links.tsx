import React, { useEffect, useState } from "react";
import type { BotSharedLink } from "../shared/bot-share.ts";
import { desktop } from "./bridge.ts";
import "./bot-share-preview.css";

type Page = { shares: BotSharedLink[]; next_after: string | null; account_key: string; pending: string[] };

export function BotSharedLinks({ local = new Map(), onBack, onOpen, notify }: {
  local?: Map<string, string>; onBack?(): void; onOpen?(botId: string): void; notify(message: string): void;
}) {
  const [page, setPage] = useState<Page>();
  const [stopping, setStopping] = useState<BotSharedLink>();
  const [working, setWorking] = useState(true);
  const [error, setError] = useState("");
  async function load(after: string | null = null, clearError = true) {
    if (clearError) setError("");
    setWorking(true);
    try {
      const next: Page = await desktop.settings("bots", { method: "share_list", after });
      setPage(current => after && current?.account_key === next.account_key
        ? { ...next, shares: [...current.shares, ...next.shares] } : next);
    } catch (fault) {
      setError((fault as Error).message);
    } finally { setWorking(false); }
  }
  useEffect(() => { void load(); }, []);
  async function change(input: Record<string, unknown>) {
    setWorking(true);
    setError("");
    try {
      const result = await desktop.settings("bots", input);
      if (result.pending) setError("原分享操作还没有确定回执。");
    } catch (fault) {
      setError((fault as Error).message);
    }
    await load(null, false);
  }
  return <section className="bot-share-preview" aria-label={onBack ? "共享链接" : "Bot 链接"} aria-busy={working}>
    <header>{onBack && <button type="button" onClick={onBack}>返回 Bots</button>}<h4>{onBack ? "共享链接" : "Bots"}</h4></header>
    {working && <p role="status">正在核对链接…</p>}
    {error && <p role="alert">{error}</p>}
    {!page && !working && <button type="button" onClick={() => void load()}>重新读取</button>}
    {page && !page.shares.length && <p>当前账号没有 Bot 分享链接。</p>}
    {page && <ul className="bot-share-list">
      {page.shares.map(row => <li key={row.share_id}>
        <strong>{local.get(row.bot_id) ?? row.name}</strong>
        <div className="bot-share-publish-actions">
          <button type="button" onClick={() => void navigator.clipboard.writeText(row.link).then(
            () => notify("已复制链接。"), () => setError("暂时无法复制链接。")
          )}>复制链接</button>
          {onOpen && local.has(row.bot_id) && <button type="button" disabled={working} onClick={() => onOpen(row.bot_id)}>打开 Bot 设置</button>}
          <button type="button" disabled={working || page.pending.includes(row.bot_id)} onClick={() => setStopping(row)}>停止分享…</button>
        </div>
      </li>)}
    </ul>}
    {page?.pending.map(botId => <div key={botId}>
      <p>{local.get(botId) ?? page.shares.find(row => row.bot_id === botId)?.name ?? "分享链接"}的原操作待核对。</p>
      <button type="button" disabled={working} onClick={() => void change({ method: "share_recover", bot_id: botId })}>查询原操作</button>
      <button type="button" disabled={working} onClick={() => void change({ method: "share_recover", bot_id: botId, continue_original: true })}>继续原操作</button>
    </div>)}
    {page?.next_after && <button type="button" disabled={working} onClick={() => void load(page.next_after)}>加载更多</button>}
    {stopping && page && <div>
      <p>停止分享后，持有 {local.get(stopping.bot_id) ?? stopping.name} 链接的人将无法访问。</p>
      <button type="button" onClick={() => setStopping(undefined)}>取消</button>
      <button type="button" className="primary" disabled={working} onClick={() => {
        setStopping(undefined);
        void change({ method: "share_change", action: "revoke", bot_id: stopping.bot_id,
          expected_version_id: stopping.version_id, account_key: page.account_key });
      }}>停止分享</button>
    </div>}
  </section>;
}
