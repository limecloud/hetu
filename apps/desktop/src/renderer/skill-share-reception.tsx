import React, { useEffect, useRef, useState } from "react";
import type { SkillShareReview, SkillShareView } from "../shared/skill-share.ts";
import { desktop } from "./bridge.ts";
import { SkillShareInstallForm, SkillShareInstallStatus } from "./skill-share-install.tsx";

const request = (method: string, data: Record<string, unknown>) => desktop.settings("skill_share", { method, ...data });
const release = (review_id: string) => request("receive_release", { review_id }).catch(() => {});

export function SkillShareReception() {
  const [link, setLink] = useState("");
  const [review, setReview] = useState<SkillShareReview>();
  const [file, setFile] = useState<{ skill: string; result: SkillShareView }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [installRevision, setInstallRevision] = useState(0);
  const active = useRef(true);
  const current = useRef<string>();
  const detail = useRef<HTMLElement>(null);
  const opener = useRef<HTMLButtonElement>();
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      if (current.current) void release(current.current);
    };
  }, []);
  useEffect(() => { if (file?.result.offset === 0) detail.current?.focus(); }, [file]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try { await action(); }
    catch (failure) { if (active.current) setError((failure as Error).message); }
    finally { if (active.current) setBusy(false); }
  }

  async function open() {
    const result: SkillShareReview = await request("receive_review", { link: link.trim() });
    if (!active.current) { void release(result.review_id); return; }
    current.current = result.review_id;
    setReview(result);
    setFile(undefined);
  }

  async function view(skill: string, path: string, offset = 0) {
    if (!review) return;
    const result = await request("receive_view", { review_id: review.review_id, skill, path, offset });
    if (active.current) setFile({ skill, result });
  }

  function back() {
    setFile(undefined);
    requestAnimationFrame(() => opener.current?.focus());
  }

  return <section className="bot-share-preview" aria-label="查看收到的技能包">
    <form className="bot-field-editor" onSubmit={event => { event.preventDefault(); void run(open); }}>
      <label>技能分享链接<input type="url" value={link} required disabled={busy} onChange={event => setLink(event.target.value)}/></label>
      <footer><button type="submit" disabled={busy || !link.trim()}>查看技能包</button></footer>
    </form>
    {busy && <p role="status">正在核对技能包…</p>}
    {error && <p role="alert">{error}</p>}
    {review && <div className="bot-share-preview" aria-label="收到的技能包预览">
      <header><h4>{review.name}</h4><button type="button" disabled={busy} onClick={() => {
        void release(review.review_id);
        current.current = undefined;
        setReview(undefined);
        setFile(undefined);
      }}>关闭技能包</button></header>
      {review.description && <p>{review.description}</p>}
      {review.release_notes && <p>{review.release_notes}</p>}
      <div hidden={!!file}>{review.skills.map(skill => <details className="bot-inset-group" key={skill.name} open={review.skills.length === 1}>
        <summary>{skill.name}</summary>
        <p>{skill.description}</p>
        <ul className="bot-share-list">{skill.files.map(item => <li key={item.path}>
          <button type="button" disabled={busy} onClick={event => {
            opener.current = event.currentTarget;
            void run(() => view(skill.name, item.path));
          }}>{item.path}</button>
          {item.path.startsWith("scripts/") && " 脚本"}{item.executable && " 可执行"}{item.classification === "binary" && " 二进制"}
        </li>)}</ul>
      </details>)}</div>
      {file && <article ref={detail} tabIndex={-1} aria-label="收到的技能文件内容" onKeyDown={event => {
        if (event.key === "Escape" && !busy && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          back();
        }
      }}>
        <button type="button" disabled={busy} onClick={back}>返回文件列表</button>
        <strong>{file.result.file.path}</strong>
        <p>SHA-256 <code>{file.result.file.sha256}</code></p>
        {file.result.text === null ? <p>二进制文件</p> : <pre>{file.result.text}</pre>}
        {file.result.next_offset !== null && <button type="button" disabled={busy} onClick={() =>
          void run(() => view(file.skill, file.result.file.path, file.result.next_offset!))}>下一页</button>}
      </article>}
      <div hidden={!!file}><SkillShareInstallForm key={review.review_id} review={review}
        onSettled={() => setInstallRevision(revision => revision + 1)}/></div>
    </div>}
    <SkillShareInstallStatus revision={installRevision}/>
  </section>;
}
