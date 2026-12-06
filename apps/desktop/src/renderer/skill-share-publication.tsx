import React, { useEffect, useState } from "react";
import type { SkillSharePreview, SkillSharedLink } from "../shared/skill-share.ts";
import { desktop } from "./bridge.ts";

const request = (method: string, data?: Record<string, unknown>) => desktop.settings("skill_share", { method, ...data });

export function SkillSharePublication({ preview }: { preview?: SkillSharePreview }) {
  const [page, setPage] = useState<{ shares: SkillSharedLink[]; next_after: string | null }>();
  const [pending, setPending] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [receipt, setReceipt] = useState<SkillSharedLink>();
  const [target, setTarget] = useState<{ candidate: SkillSharePreview; current: SkillSharedLink | null; account_key: string }>();
  const [stop, setStop] = useState<SkillSharedLink>();
  const [notes, setNotes] = useState("");
  const [notice, setNotice] = useState("");

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    setNotice("");
    try { await action(); }
    catch (failure) { setError((failure as Error).message); }
    finally {
      setPending(!!await request("publication_pending").catch(() => null));
      setBusy(false);
    }
  }

  useEffect(() => {
    void request("publication_pending").then(result => setPending(!!result)).catch(() => {});
  }, []);

  async function load(after?: string) {
    const result = await request("publication_list", { after: after ?? "" });
    setPage(previous => previous && after ? { ...result, shares: [...previous.shares, ...result.shares] } : result);
  }

  async function apply(method: string, data?: Record<string, unknown>) {
    const result = await request(method, data);
    if (result?.pending) return;
    if (result?.share) {
      setReceipt(result.share);
      setNotice("技能包已发布。");
    }
    if (result?.revoked) {
      setReceipt(undefined);
      setNotice("已停止分享。");
    }
    if (page) await load();
  }

  return <div className="bot-share-preview" aria-label="技能链接发布">
    {error && <p role="alert">{error}</p>}
    {busy && <p role="status">正在处理技能分享…</p>}
    {notice && <p role="status">{notice}</p>}
    {pending && <div>
      <p>技能分享结果待核对。</p>
      <button type="button" disabled={busy} onClick={() => void run(() => apply("publication_status"))}>查询原操作</button>
      <button type="button" disabled={busy} onClick={() => void run(() => apply("publication_resume"))}>继续原操作</button>
    </div>}
    {preview && !target && !stop && <button type="button" disabled={busy || pending} onClick={() => void run(async () => {
      setNotes("");
      const { share, account_key } = await request("publication_package", { name: preview.name });
      setTarget({ candidate: preview, current: share, account_key });
    })}>发布技能包…</button>}
    {target && <form className="bot-field-editor" onSubmit={event => {
      event.preventDefault();
      const { candidate, current, account_key } = target;
      if (preview?.candidate_id !== candidate.candidate_id) return;
      setTarget(undefined);
      void run(() => apply("publication_publish", { name: candidate.name, candidate_id: candidate.candidate_id,
        digest: candidate.digest, expected_version_id: current?.version_id ?? null, release_notes: notes, account_key }));
    }}>
      <p>{target.current ? "发布新版本后，原链接将指向本次预览的技能包。" : "发布后，持有链接的人可下载本次预览的技能包。"}</p>
      <label>版本说明<textarea maxLength={4000} rows={3} value={notes} onChange={event => setNotes(event.target.value)}/></label>
      <footer>
        <button type="button" onClick={() => setTarget(undefined)}>取消</button>
        <button type="submit" className="primary" disabled={busy || pending || preview?.candidate_id !== target.candidate.candidate_id}>确认发布</button>
      </footer>
    </form>}
    {receipt && <div className="bot-share-publish"><label>技能分享链接<input readOnly value={receipt.link}
      onFocus={event => event.currentTarget.select()}/></label>
      <button type="button" onClick={() => void navigator.clipboard.writeText(receipt.link)
        .then(() => setNotice("已复制链接。"), () => setError("无法复制链接，请选中地址后复制。"))}>复制链接</button>
    </div>}
    <button type="button" disabled={busy} onClick={() => void run(() => load())}>{page ? "刷新技能链接" : "查看技能链接"}</button>
    {page && (page.shares.length ? <ul className="bot-share-list">{page.shares.map(share => <li key={share.share_id}>
      <strong>{share.name}</strong>
      <button type="button" onClick={() => void navigator.clipboard.writeText(share.link)
        .then(() => setNotice("已复制链接。"), () => setError("暂时无法复制链接。"))}>复制链接</button>
      <button type="button" disabled={busy || pending} onClick={() => setStop(share)}>停止分享…</button>
    </li>)}</ul> : <p>当前账号没有技能分享链接。</p>)}
    {page?.next_after && <button type="button" disabled={busy} onClick={() => void run(() => load(page.next_after!))}>加载更多</button>}
    {stop && <div>
      <p>停止分享后，持有 {stop.name} 链接的人将无法访问。</p>
      <button type="button" onClick={() => setStop(undefined)}>取消</button>
      <button type="button" className="primary" disabled={busy || pending} onClick={() => {
        setStop(undefined);
        void run(() => apply("publication_revoke", { name: stop.name, version_id: stop.version_id }));
      }}>确认停止分享</button>
    </div>}
  </div>;
}
