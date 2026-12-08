import React, {useEffect, useRef, useState} from "react";
import {data, desktop, requestAgent} from "./bridge.ts";

type DocumentChoice = {document_id: string; title: string};
type DraftChoice = {
  document_ref: {document_id: string; revision_id: string; sha256: string};
  content_sha256: string;
  title: string;
  blocking_reason?: string;
};

export function DocumentDraftTrial({documents, onClose, onHandoff}: {
  documents: DocumentChoice[];
  onClose(): void;
  onHandoff(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [rows, setRows] = useState<DraftChoice[]>();
  const [selected, setSelected] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const active = useRef(false);
  const submitting = useRef(false);
  const operation = useRef<{selection: string; key: string}>();

  useEffect(() => {
    dialog.current?.showModal();
    active.current = true;
    return () => {active.current = false;};
  }, []);
  useEffect(() => {
    let current = true;
    setRows(undefined);
    setSelected([]);
    setError("");
    const directory = new Map(documents.map(doc => [doc.document_id, doc]));
    void desktop.workChanges("listDrafts", {document_ids: [...directory.keys()]}).then((drafts: DraftChoice[]) => {
      if (!current) return;
      setRows(drafts.map(draft => ({
        ...draft, title: directory.get(draft.document_ref.document_id)?.title ?? draft.title,
      })));
    }).catch(cause => {
      if (current) {setRows([]); setError(cause.message);}
    });
    return () => {current = false;};
  }, [documents, reload]);

  async function submit() {
    if (submitting.current || !selected.length) return;
    const drafts = rows?.filter(row => selected.includes(row.document_ref.document_id)) ?? [];
    if (drafts.length !== selected.length || drafts.some(row => row.blocking_reason)) return;
    const input = drafts.map(({document_ref, content_sha256}) => ({document_ref, content_sha256}));
    const selection = JSON.stringify(input);
    if (operation.current?.selection !== selection) operation.current = {selection, key: crypto.randomUUID()};
    submitting.current = true;
    setBusy(true);
    setError("");
    try {
      const {drafts} = data(await desktop.workChanges("captureDrafts", {
        selected: input, operation_key: operation.current.key,
      }));
      if (!active.current) return;
      await requestAgent("work.changes.trial", {draft_refs: drafts.map((draft: any) => draft.draft_ref)});
      if (active.current) {onHandoff(); dialog.current?.close();}
    } catch (cause) {
      if (active.current) setError((cause as Error).message);
    } finally {
      submitting.current = false;
      if (active.current) setBusy(false);
    }
  }

  return <dialog ref={dialog} className="document-rename draft-trial-dialog" aria-label="选择未保存稿试算"
    onCancel={event => {if (submitting.current) event.preventDefault();}} onClose={onClose}>
    <header><h2>选择未保存稿</h2></header>
    {!rows && <p role="status">正在核对本机草稿…</p>}
    {rows?.length === 0 && !error && <p>当前作品没有未保存稿。</p>}
    {!!rows?.length && <ul aria-label="本机未保存稿">{rows.map(row => {
      const id = row.document_ref.document_id;
      const checked = selected.includes(id);
      return <li key={id}><label>
        <input type="checkbox" checked={checked} disabled={busy || !!row.blocking_reason || !checked && selected.length >= 24}
          onChange={event => setSelected(event.target.checked ? [...selected, id] : selected.filter(item => item !== id))}/>
        <span>{row.title}{row.blocking_reason && <small>{row.blocking_reason}</small>}</span>
      </label></li>;
    })}</ul>}
    {selected.length === 24 && <p role="status">一组最多选择 24 篇。</p>}
    {error && <p role="alert">{error}</p>}
    <footer>
      {error && <button type="button" disabled={busy} onClick={() => setReload(value => value + 1)}>重新读取草稿</button>}
      <button type="button" disabled={busy} onClick={() => dialog.current?.close()}>取消</button>
      <button type="button" className="primary" disabled={busy || !selected.length} onClick={() => void submit()}>交给 AI 试算</button>
    </footer>
  </dialog>;
}
