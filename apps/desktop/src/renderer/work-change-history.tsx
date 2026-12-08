import React, {useContext, useEffect, useRef, useState} from "react";
import {IconButton, ManuscriptComparison} from "@hetu/workbench-ui";
import {desktop} from "./bridge.ts";
import type {SurfaceContext} from "./contributions.tsx";
import {WorkChangeComparison, type WorkChangeReview} from "./management.tsx";
import {Preferences} from "./preferences.tsx";
import {PageActions} from "./workbench.tsx";
import {MethodUseComparison} from "./method-use-comparison.tsx";
import "./surface-pages.css";

type ChangeRef = {change_id: string; sha256: string};
type ChangeRow = {
  change_ref: ChangeRef;
  document_ids: string[];
  created_at: string;
  restores: ChangeRef | null;
  structure_changed: boolean;
  canon_changed: boolean;
  resource_count?: number;
  resource_usage_count?: number;
  media_count?: number;
  plugin_count?: number;
};
type HistoryReview = Omit<WorkChangeReview, "documents"> & {
  can_retain_method?: boolean;
  method_calculations?: {professional: {candidate_ref: {owner_plugin_id: string; kind: string; operation_key: string; sha256: string}}}[];
  change_ref: ChangeRef;
  created_at: string;
  restores: ChangeRef | null;
  documents: {document_id: string; title: string}[];
};
type Side = "before" | "after";
type TextVersion = {
  side: Side;
  document_ref: {document_id: string; revision_id: string; sha256: string};
  change_ref: ChangeRef;
  source_format: string;
  page: {
    content: string; sha256: string;
    range: {byte_start: number; byte_end: number};
    next_range: {byte_start: number} | null;
  };
};
type DocumentPair = {id: string; title: string; before: TextVersion; after: TextVersion};
type RestorePreview = {
  token: string;
  preview: Pick<ChangeRow, "structure_changed" | "canon_changed" | "resource_count" | "resource_usage_count" | "media_count" | "plugin_count"> & {
    documents: {title: string}[];
  };
};

const date = new Intl.DateTimeFormat("zh-CN", {dateStyle: "medium", timeStyle: "medium"});
function dateLabel(value: string) {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? "时间未记录" : date.format(parsed);
}
function impact(count: number, change: RestorePreview["preview"] | ChangeRow) {
  const {structure_changed, canon_changed, resource_count, resource_usage_count, media_count, plugin_count} = change;
  return [count ? `${count} 篇文稿` : "", structure_changed ? "目录" : "", canon_changed ? "设定" : "",
    resource_count ? `${resource_count} 份资料` : "", resource_usage_count ? `${resource_usage_count} 条资料用法` : "",
    media_count ? `${media_count} 项视频成果` : "", plugin_count ? `${plugin_count} 项专业工程` : ""]
    .filter(Boolean).join("、");
}

export function WorkChangeHistory({work, notify, ai}: SurfaceContext) {
  const preferences = useContext(Preferences);
  const [rows, setRows] = useState<ChangeRow[]>();
  const [cursor, setCursor] = useState<string>();
  const [selected, setSelected] = useState<HistoryReview>();
  const [pair, setPair] = useState<DocumentPair>();
  const [restore, setRestore] = useState<RestorePreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [compareMethods, setCompareMethods] = useState(false);
  const pending = useRef(false);
  const detail = useRef<HTMLElement>(null);

  async function run(task: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try { await task(); }
    catch (failure) { setError((failure as Error).message); }
    finally { pending.current = false; setBusy(false); }
  }
  async function load(next?: string) {
    const page = await desktop.workChanges("list", next ? {cursor: next} : {});
    setRows(previous => next ? [...previous ?? [], ...page.changes] : page.changes);
    setCursor(page.next_cursor ?? undefined);
  }
  useEffect(() => { void run(load); }, [work.workspace_id, work.kind, work.object_id]);
  useEffect(() => { if (selected) detail.current?.focus({preventScroll: true}); }, [selected]);

  async function open(change_ref: ChangeRef) {
    const review = await desktop.workChanges("review", {change_ref});
    setSelected(review);
    setRestore(undefined);
    setPair(undefined);
  }
  async function openDocument(document_id: string, title: string) {
    if (!selected) return;
    const [before, after] = await Promise.all((["before", "after"] as const).map(side =>
      desktop.workChanges("review", {change_ref: selected.change_ref, document_id, side})));
    setPair({id: document_id, title, before, after});
  }
  async function moreText(side: Side) {
    if (!selected || !pair) return;
    const current = pair[side];
    const offset = current.page.next_range?.byte_start;
    if (offset === undefined) return;
    const next: TextVersion = await desktop.workChanges("review", {
      change_ref: selected.change_ref, document_id: pair.id, side, offset,
    });
    if (next.page.sha256 !== current.page.sha256 || next.page.range.byte_start !== offset ||
        next.document_ref.revision_id !== current.document_ref.revision_id || next.side !== side)
      throw new Error("历史文稿分页依据已变化，请重新打开。");
    setPair({...pair, [side]: next});
  }
  async function showRestored(reference: ChangeRef) {
    await open(reference);
    await load();
    notify("已撤销整组变更。");
  }

  return <section className="work-change-history surface-page" aria-label="作品变更历史" aria-busy={busy}>
    <PageActions>
      <IconButton icon="refresh" label="刷新变更历史" disabled={busy} onClick={() => void run(load)}/>
      <button type="button" aria-expanded={compareMethods} onClick={() => setCompareMethods(value => !value)}>
        对照方法使用
      </button>
      <button type="button" disabled={busy} onClick={() => ai(selected ? {change_ref: selected.change_ref} : {})}>
        让 AI 核对变更
      </button>
    </PageActions>
    {compareMethods && <MethodUseComparison work={work} key={JSON.stringify(work)}/>}
    {!rows && busy && <p role="status">正在读取变更历史…</p>}
    {error && <p role="alert">{error}</p>}
    {rows?.length === 0 && <p>此作品还没有成组变更。</p>}
    {!!rows?.length && <ul className="work-change-history-list">
      {rows.map(row => <li key={row.change_ref.change_id}>
        <button type="button" disabled={busy} aria-current={selected?.change_ref.change_id === row.change_ref.change_id ? "true" : undefined}
          onClick={() => void run(() => open(row.change_ref))}>
          <strong>{row.restores ? "撤销" : "变更"} {impact(row.document_ids.length, row)}</strong>
          <time dateTime={row.created_at}>{dateLabel(row.created_at)}</time>
        </button>
      </li>)}
    </ul>}
    {cursor && <button type="button" disabled={busy} onClick={() => void run(() => load(cursor))}>更多变更</button>}
    {selected && <section ref={detail} tabIndex={-1} aria-label="固定变更详情" className="work-change-history-detail">
      <h2>{selected.restores ? "撤销详情" : "变更详情"}</h2>
      {selected.restores && <button type="button" disabled={busy}
        onClick={() => selected.restores && void run(() => open(selected.restores!))}>查看被撤销的记录</button>}
      {!!selected.documents.length && <section aria-label="涉及文稿">
        <h3>文稿</h3>
        <ul>{selected.documents.map(item => <li key={item.document_id}>
          <button type="button" disabled={busy} aria-pressed={pair?.id === item.document_id}
            onClick={() => void run(() => openDocument(item.document_id, item.title))}>{item.title}</button>
        </li>)}</ul>
        {pair && <section className="work-change-text-review" aria-label={`比较${pair.title}`} key={pair.id}>
          {pair.before.page.range.byte_start === 0 && pair.after.page.range.byte_start === 0 &&
            !pair.before.page.next_range && !pair.after.page.next_range ?
            <ManuscriptComparison before={pair.before.page.content} after={pair.after.page.content}
              beforeLabel="变更前" afterLabel="变更后" format={pair.after.source_format} title={pair.title}
              kind={work.kind === "drama" ? "screenplay" : "novel"} preferences={preferences}/> :
            <div className="work-change-pair">
              {(["before", "after"] as const).map(side => <section key={side} aria-label={side === "before" ? "变更前正文" : "变更后正文"}>
                <h4>{side === "before" ? "变更前" : "变更后"}</h4>
                <pre>{pair[side].page.content}</pre>
                {pair[side].page.next_range && <button type="button" disabled={busy}
                  onClick={() => void run(() => moreText(side))}>继续阅读</button>}
              </section>)}
            </div>}
        </section>}
      </section>}
      {(selected.structure || selected.canon || selected.resource_changes || selected.resource_usages || selected.media_changes || selected.plugin_changes) &&
        <WorkChangeComparison key={selected.change_ref.sha256} historical work={work}
          change={selected.change_ref} review={{...selected, documents: []}}/>}
      {selected.can_retain_method && (selected.method_calculations && selected.method_calculations.length > 1
        ? selected.method_calculations.map(({professional}) => {
          const candidate = professional.candidate_ref;
          const title = selected.plugin_changes?.find(change => change.candidate_ref?.sha256 === candidate.sha256)?.next_title ?? candidate.kind;
          return <button key={candidate.sha256} type="button" disabled={busy}
            onClick={() => ai({change_ref: selected.change_ref, method_candidate_ref: candidate, retain_method_requested: true})}>留存 {title} 的方法</button>;
        }) : <button type="button" disabled={busy}
          onClick={() => ai({change_ref: selected.change_ref, retain_method_requested: true})}>让 AI 留存此次剪法</button>)}
      {restore ? <section className="work-change-history-confirm" aria-label="确认整组撤销">
        <p>将恢复{impact(restore.preview.documents.length, restore.preview)}的原状态，并保存为新修订。</p>
        <button type="button" disabled={busy} onClick={() => void run(async () => {
          const result = await desktop.workChanges("restore", {token: restore.token});
          await showRestored(result.change_ref);
        })}>确认整组撤销</button>
        <button type="button" disabled={busy} onClick={() => setRestore(undefined)}>取消</button>
      </section> : selected.plugin_changes?.length
        ? <button type="button" disabled={busy}
          onClick={() => ai({change_ref: selected.change_ref, restore_requested: true})}>让 AI 准备撤销方案</button>
        : <button type="button" disabled={busy} onClick={() => void run(async () => {
        const prepared = await desktop.workChanges("prepare", {change_ref: selected.change_ref});
        if (prepared.restored) await showRestored(prepared.restored);
        else setRestore(prepared);
      })}>检查能否撤销</button>}
    </section>}
  </section>;
}
