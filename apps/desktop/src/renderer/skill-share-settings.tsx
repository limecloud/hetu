import React, { useEffect, useRef, useState } from "react";
import { IconButton } from "@hetu/workbench-ui";
import type { SkillShareFile, SkillSharePreview, SkillShareView } from "../shared/skill-share.ts";
import { desktop } from "./bridge.ts";
import { SkillSharePublication } from "./skill-share-publication.tsx";
import { SkillShareReception } from "./skill-share-reception.tsx";
import "./bot-share-preview.css";

const release = (id: string) => desktop.settings("skill_share", { method: "release", candidate_id: id }).catch(() => {});
const sizes = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 });
const fileSize = (value: number) => value < 1024 ? value + " B" : sizes.format(value / 1024) + " KiB";

export function SkillShareSettings() {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [preview, setPreview] = useState<SkillSharePreview>();
  const [view, setView] = useState<SkillShareView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const candidate = useRef<string>();
  const currentRequest = useRef(0);
  const returnFocus = useRef<HTMLButtonElement>();
  const viewer = useRef<HTMLElement>(null);

  useEffect(() => () => {
    currentRequest.current++;
    if (candidate.current) void release(candidate.current);
  }, []);
  useEffect(() => {
    if (view && view.offset === 0) viewer.current?.focus();
  }, [view]);

  async function prepare() {
    const request = ++currentRequest.current;
    setBusy(true);
    setError("");
    try {
      const result: SkillSharePreview | null = await desktop.settings("skill_share", { method: "prepare", name, description });
      if (!result) return;
      if (request !== currentRequest.current) {
        void release(result.candidate_id);
        return;
      }
      if (candidate.current) void release(candidate.current);
      candidate.current = result.candidate_id;
      setPreview(result);
      setView(undefined);
    } catch (failure) {
      if (request === currentRequest.current) setError((failure as Error).message);
    } finally {
      if (request === currentRequest.current) setBusy(false);
    }
  }

  async function viewFile(skill: string, file: SkillShareFile, offset: number) {
    if (!preview) return;
    const request = ++currentRequest.current;
    setBusy(true);
    setError("");
    try {
      const result: SkillShareView = await desktop.settings("skill_share", {
        method: "view", candidate_id: preview.candidate_id, skill, path: file.path, offset
      });
      if (request === currentRequest.current) setView(result);
    } catch (failure) {
      if (request === currentRequest.current) setError((failure as Error).message);
    } finally {
      if (request === currentRequest.current) setBusy(false);
    }
  }

  function closeView() {
    setView(undefined);
    requestAnimationFrame(() => returnFocus.current?.focus());
  }

  return <section className="bot-share-preview" aria-label="技能分享" aria-busy={busy}>
    <header><h4>技能分享</h4></header>
    <form className="bot-field-editor" onSubmit={event => { event.preventDefault(); void prepare(); }}>
      <label>技能包名称<input required maxLength={64} pattern="[a-z0-9][a-z0-9-]{0,63}" value={name}
        disabled={busy} onChange={event => setName(event.target.value)}/></label>
      <label>说明<textarea maxLength={4096} rows={3} value={description} disabled={busy}
        onChange={event => setDescription(event.target.value)}/></label>
      <footer><button type="submit" className="primary" disabled={busy || !name.trim()}>选择技能文件夹</button></footer>
    </form>
    {error && <p role="alert">{error}</p>}
    {busy && <p role="status">正在读取技能…</p>}
    {preview && <div className="bot-share-preview" aria-label="技能包预览">
      <header><h4>{preview.name}</h4><span>压缩后 {fileSize(preview.compressed_bytes)}</span>
        <IconButton icon="close" label="关闭预览" disabled={busy} onClick={() => {
          if (candidate.current) void release(candidate.current);
          candidate.current = undefined;
          setPreview(undefined);
          setView(undefined);
        }}/></header>
      {preview.description && <p>{preview.description}</p>}
      <div hidden={!!view}>
        {preview.skills.map(skill => <details key={skill.name} className="bot-inset-group" open={preview.skills.length === 1}>
          <summary>{skill.name}</summary>
          <p>{skill.description}</p>
          <ul className="bot-share-list">
            {skill.files.map(file => <li key={file.path}><button type="button" disabled={busy} onClick={event => {
              returnFocus.current = event.currentTarget;
              event.currentTarget.dataset.skillName = skill.name;
              void viewFile(skill.name, file, 0);
            }}>{file.path}</button>{" "}{fileSize(file.size)}
              {file.path.startsWith("scripts/") && " 脚本"}{file.executable && " 可执行"}{file.classification === "binary" && " 二进制"}
            </li>)}
          </ul>
        </details>)}
      </div>
      {view && <article ref={viewer} tabIndex={-1} aria-label="技能文件内容" onKeyDown={event => {
        if (event.key === "Escape" && !busy && !event.nativeEvent.isComposing) {
          event.preventDefault();
          event.stopPropagation();
          closeView();
        }
      }}>
        <IconButton icon="back" label="返回文件列表" disabled={busy} onClick={closeView}/>
        <strong>{view.file.path}</strong>
        <p>SHA-256 <code>{view.file.sha256}</code></p>
        {view.text === null ? <p>二进制文件</p> : <pre>{view.text}</pre>}
        {view.next_offset !== null && <button type="button" disabled={busy} onClick={() => {
          void viewFile(returnFocus.current?.dataset.skillName ?? "", view.file, view.next_offset!);
        }}>下一页</button>}
      </article>}
    </div>}
    <SkillSharePublication preview={view ? undefined : preview}/>
    <SkillShareReception/>
  </section>;
}
