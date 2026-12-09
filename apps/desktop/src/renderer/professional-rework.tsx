import React, {useRef, useState} from "react";
import type {WorkRef} from "@hetu/plugin-sdk";
import type {PluginChangeSelection} from "../main/management.ts";
import {PagedProfessionalText, type ValuePreview} from "./professional-change.tsx";
import {FixedTimelineMedia, type TimelineAssetRef} from "./professional-timeline.tsx";

type Side = "before" | "after";
type Read = (selection: PluginChangeSelection) => Promise<any>;
type ReviewSide = {
  status: string;
  result_title: string | null;
  original_title?: string;
  original_asset?: TimelineAssetRef | null;
  archived?: boolean;
  feedback_count?: number;
  start?: number;
  end?: number;
  time_base?: {num: number; den: number};
  text?: ValuePreview;
  response?: ValuePreview;
  notes?: ValuePreview;
};
type Row = {id: string; collection: "feedback" | "reworks"; before: ReviewSide | null; after: ReviewSide | null};

const states: Record<string, string> = {
  open: "待处理", addressed: "已回应", declined: "不采用", planned: "待返工",
  running: "进行中", unknown: "结果待核对", complete: "已完成", cancelled: "已取消",
};
const time = new Intl.NumberFormat("zh-CN", {maximumFractionDigits: 6, useGrouping: false});

export function ProfessionalRework({sha256, read, work}: {sha256: string; read: Read; work: WorkRef}) {
  const [page, setPage] = useState<{rows: Row[]; next: number | null}>();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [playing, setPlaying] = useState<string>();
  const origin = useRef<HTMLButtonElement>();

  async function load() {
    if (busy) return;
    setBusy(true);
    setError("");
    const offset = page?.next ?? 0;
    try {
      const {rework_review, rows, next_offset} = await read({candidate_sha256: sha256, rework_review: {offset}});
      if (rework_review.offset !== offset || !Array.isArray(rows) ||
          (next_offset !== null && (!rows.length || next_offset !== offset + rows.length)))
        throw Error("返工分页与原记录不一致。");
      setPage({rows: [...(page?.rows ?? []), ...rows], next: next_offset});
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法读取返工对照。");
    } finally {
      setBusy(false);
    }
  }

  return <details onToggle={event => {
    if (!event.currentTarget.open) {
      setPlaying(undefined);
    } else if (!open) {
      setOpen(true);
      void load();
    }
  }}>
    <summary>比较审片意见与返工</summary>
    <section aria-label="审片意见与返工对照" className="professional-rework-review" aria-busy={busy}>
      {page?.rows.map(row => {
        const original = row.before ?? row.after;
        const originalSide = row.before ? "before" : "after";
        const {start, end, time_base: base, original_asset} = original ?? {};
        const isFeedback = row.collection === "feedback";
        const interval = isFeedback && base && base.num > 0 && base.den > 0 &&
          typeof start === "number" && typeof end === "number" ?
          {start: start * base.num / base.den, end: end * base.num / base.den} : undefined;
        const heading = isFeedback ? original?.original_title ?? "原成片" : "返工记录";
        const text = (value: ValuePreview | undefined, side: Side, field: "text" | "response" | "notes") =>
          value?.text ? <PagedProfessionalText value={value} readPage={async offset => {
            const selection = {id: row.id, side, field};
            const {rework_review, page} = await read({
              candidate_sha256: sha256, rework_review: {offset, text: selection},
            });
            return rework_review.offset === offset && rework_review.text.id === row.id &&
              rework_review.text.side === side && rework_review.text.field === field ? page : undefined;
          }}/> : null;
        return <section key={row.collection + ":" + row.id}>
          <h5>{heading}</h5>
          {interval && <p>{time.format(interval.start)}–{time.format(interval.end)} 秒</p>}
          {isFeedback && text(original?.text, originalSide, "text")}
          {interval && original_asset && <>
            <button type="button" aria-expanded={playing === row.id} onClick={event => {
              origin.current = event.currentTarget;
              setPlaying(row.id);
            }}>播放原意见区间</button>
            {playing === row.id && <section aria-label="原意见区间播放">
              <FixedTimelineMedia work={work} reference={original_asset} interval={interval}/>
              <button type="button" onClick={() => {
                setPlaying(undefined);
                origin.current?.focus();
              }}>返回意见</button>
            </section>}
          </>}
          <div className="work-change-pair">
            {(["before", "after"] as const).map(side => {
              const label = side === "before" ? "变更前" : "变更后";
              const value = row[side];
              return <div key={side} aria-label={label} role="group">
                <h6>{label}</h6>
                {value ? <>
                  <p>{value.archived ? "已归档" : states[value.status] ?? value.status}
                    {!isFeedback && value.feedback_count !== undefined && `，${value.feedback_count} 条关联意见`}</p>
                  {value.result_title && <p>对应剪辑 {value.result_title}</p>}
                  {isFeedback ? text(value.response, side, "response") : text(value.notes, side, "notes")}
                </> : <p>无记录</p>}
              </div>;
            })}
          </div>
        </section>;
      })}
      {busy && <p role="status">正在读取返工对照…</p>}
      {error && <p role="alert">{error}</p>}
      {!busy && (error || (page && page.next !== null)) &&
        <button type="button" onClick={() => void load()}>{error ? "重试" : "查看更多改动"}</button>}
    </section>
  </details>;
}
