import React, {useRef, useState} from "react";
import type {PluginChangeSelection} from "../main/management.ts";

export type ValuePreview = {text: string; shortened: boolean} | null;
type ChangeRow = {index: number; path: string[]; before: ValuePreview; after: ValuePreview};
type FieldPage = {
  content: string;
  sha256: string;
  range: {byte_start: number};
  next_range: {byte_start: number} | null;
};
type Read = (selection: PluginChangeSelection) => Promise<any>;

export function PagedProfessionalText({value, readPage}: {
  value: ValuePreview; readPage: (offset: number) => Promise<FieldPage | undefined>;
}) {
  const [detail, setDetail] = useState<{content: string; sha256: string; next?: number}>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function load() {
    if (busy) return;
    setBusy(true);
    setError("");
    const offset = detail?.next ?? 0;
    try {
      const value = await readPage(offset);
      if (!value || value.range.byte_start !== offset ||
          (detail && detail.sha256 !== value.sha256) ||
          (value.next_range && value.next_range.byte_start <= offset))
        throw new Error("字段内容与原记录不一致。");
      setDetail({content: (detail?.content ?? "") + value.content, sha256: value.sha256,
        next: value.next_range?.byte_start});
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法读取字段。");
    } finally {
      setBusy(false);
    }
  }

  return <>
    <p>{detail ? detail.content : value ? value.text || "空文本" : "无此字段"}
      {(!detail && value?.shortened || detail?.next !== undefined) ? "…" : ""}</p>
    {error && <p role="alert">{error}</p>}
    {(value?.shortened && !detail || detail?.next !== undefined) && <button type="button"
      disabled={busy} onClick={() => void load()}>{error ? "重试" : detail ? "继续读取字段" : "查看完整字段"}</button>}
    {busy && <p role="status">正在读取字段…</p>}
  </>;
}

function FieldValue({value, side, index, read, sha256}: {
  value: ValuePreview; side: "before" | "after"; index: number; read: Read; sha256: string;
}) {
  const label = side === "before" ? "变更前" : "变更后";
  return <dd aria-label={label}>
    <span className="muted">{label}</span>
    <PagedProfessionalText value={value} readPage={async offset => {
      const {field, page} = await read({candidate_sha256: sha256, field: {index, side, offset}});
      return field.index === index && field.side === side ? page : undefined;
    }}/>
  </dd>;
}

export function ProfessionalChangeDetails({title, sha256, read, names}: {
  title: string; sha256: string; read: Read; names: Record<string, string>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [page, setPage] = useState<{rows: ChangeRow[]; next: number | null}>();
  const trigger = useRef<HTMLButtonElement>(null);

  async function load() {
    if (busy) return;
    setBusy(true);
    setError("");
    const offset = page?.next ?? 0;
    try {
      const result = await read({candidate_sha256: sha256, offset});
      if (result.offset !== offset || result.rows.some((row: ChangeRow, index: number) => row.index !== offset + index) ||
          (result.next_offset !== null && (result.rows.length === 0 || result.next_offset !== offset + result.rows.length)))
        throw new Error("字段分页与原记录不一致。");
      setPage({rows: [...(page?.rows ?? []), ...result.rows], next: result.next_offset});
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法读取专业改动。");
    } finally {
      setBusy(false);
    }
  }

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  return <>
    <button ref={trigger} type="button" aria-expanded={open} onClick={() => {
      if (open) return close();
      setOpen(true);
      if (!page) void load();
    }}>{open ? "收起完整对照" : "查看完整对照"}</button>
    {open && <section aria-label={`完整对照 ${title}`} aria-busy={busy}>
      {page && (page.rows.length ? <dl>{page.rows.map(row => <div className="work-change-field" key={row.index}>
        <dt>{row.path.map(key => names[key] ?? key).join(" / ") || "内容"}</dt>
        <FieldValue value={row.before} side="before" index={row.index} sha256={sha256} read={read}/>
        <FieldValue value={row.after} side="after" index={row.index} sha256={sha256} read={read}/>
      </div>)}</dl> : <p>内容字段未变。</p>)}
      {busy && <p role="status">正在读取改动…</p>}
      {error && <p role="alert">{error}</p>}
      {(error || (page && page.next !== null)) && <button type="button" disabled={busy}
        onClick={() => void load()}>{error ? "重试" : "继续查看改动"}</button>}
      <button type="button" onClick={close}>返回专业工程</button>
    </section>}
  </>;
}
