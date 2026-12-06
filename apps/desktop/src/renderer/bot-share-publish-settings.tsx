import React, { useEffect, useRef, useState } from "react";
import type { BotSharePicks, BotSharePreview, BotShareStatus } from "../shared/bot-share.ts";
import { desktop } from "./bridge.ts";

type Action = "publish" | "update" | "revoke";
const verb = { publish: "发布链接", update: "更新链接", revoke: "停止分享" };

export function BotSharePublishSettings({ preview, onRestore }: { preview: BotSharePreview; onRestore(picks: BotSharePicks): void }) {
  const [status, setStatus] = useState<BotShareStatus>();
  const [confirmation, setConfirmation] = useState<Action>();
  const [working, setWorking] = useState(true);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const runId = useRef(0);

  async function run(method: string, params: Record<string, unknown> = {}) {
    const id = ++runId.current;
    setWorking(true);
    setError("");
    setCopied(false);
    try {
      const value: BotShareStatus = await desktop.settings("bots", { method, bot_id: preview.bot_id, ...params });
      if (id === runId.current) setStatus(value);
    } catch (fault) {
      if (id !== runId.current) return;
      setError((fault as Error).message);
      if (method === "share_change") {
        try {
          const value = await desktop.settings("bots", { method: "share_status", bot_id: preview.bot_id });
          if (id === runId.current) setStatus(value);
        } catch {}
      }
    } finally {
      if (id === runId.current) setWorking(false);
    }
  }
  useEffect(() => {
    void run("share_status");
    return () => { ++runId.current; };
  }, [preview.bot_id]);

  const blocked = preview.flags.some(flag => flag.kind === "credential");
  const active = !!status?.link;
  const selectionChanged = !!status && preview.sha256 !== status.share?.content_sha256;
  return <div className="bot-share-publish" aria-busy={working}>
    {working && <p role="status">正在核对分享链接…</p>}
    {error && <p role="alert">{error}</p>}
    {!status && !working && <button type="button" onClick={() => void run("share_status")}>重新核对</button>}
    {status?.link && <label>当前链接 <input readOnly value={status.link} onFocus={event => event.currentTarget.select()}/></label>}
    {status?.link && <button type="button" onClick={() => void navigator.clipboard.writeText(status.link!).then(
      () => setCopied(true), () => setError("无法复制链接，请选中地址后复制。")
    )}>{copied ? "已复制" : "复制链接"}</button>}
    {status?.pending && <div>
      <p>上一次分享操作的结果待核对。</p>
      <button type="button" disabled={working} onClick={() => void run("share_recover")}>查询原操作</button>
      <button type="button" disabled={working} onClick={() => void run("share_recover", { continue_original: true })}>继续原操作</button>
    </div>}
    {status && !status.pending && !confirmation && <div className="bot-share-publish-actions">
      {!active && <p>当前 Bot 尚未分享。</p>}
      {blocked && <p>请查看预览中的疑似凭据提醒。</p>}
      <button type="button" className="primary" disabled={working || blocked || !selectionChanged}
        onClick={() => setConfirmation(active ? "update" : "publish")}>{active ? "更新链接…" : "发布链接…"}</button>
      {status.picks && <button type="button" disabled={working} onClick={() => onRestore(status.picks!)}>恢复上次分享选择</button>}
      {active && <button type="button" disabled={working} onClick={() => setConfirmation("revoke")}>停止分享…</button>}
    </div>}
    {confirmation && status && <div>
      <p>{confirmation === "revoke" ? "停止后，持有旧链接的人将无法访问此 Bot 分享。" :
        "持有链接的人可查看刚才预览中的全部选中内容。"}</p>
      <button type="button" onClick={() => setConfirmation(undefined)}>取消</button>
      <button type="button" className="primary" disabled={working} onClick={() => {
        void run("share_change", {
          action: confirmation, account_key: status.account_key, expected_version_id: status.share?.version_id ?? null,
          candidate_id: preview.candidate_id, sha256: preview.sha256
        });
        setConfirmation(undefined);
      }}>{verb[confirmation]}</button>
    </div>}
  </div>;
}
