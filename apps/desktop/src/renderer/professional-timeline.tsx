import React, {useEffect, useRef, useState} from "react";
import {sameWork, type WorkRef} from "@hetu/plugin-sdk";
import {data, desktop} from "./bridge.ts";
import type {PluginChangeSelection, TimelineSelection, VideoClipSelection} from "../main/management.ts";
import {MediaPreview} from "./media-preview.tsx";
import type {CaptionTrack} from "./media-captions.tsx";

type TimeBase = {num: number; den: number};
type EffectRange = {start_tick: number; end_tick: number};
type Clip = {
  id: string; take_id: string; track: "video" | "audio" | "subtitle";
  source_start: number; source_end: number; source_time_base: TimeBase;
  output_start: number; output_end: number; output_time_base: TimeBase;
  speed_num: number; speed_den: number; brightness_percent?: number; saturation_percent?: number;
  brightness_range?: EffectRange; saturation_range?: EffectRange;
  saturation_keyframes?: {retimed_source_tick: number; percent: number; interpolation: "linear" | "hold"}[];
};
export type TimelineAssetRef = {kind: "asset"; work_ref: WorkRef; asset_id: string; revision: number; sha256: string};
type Edit = {
  id: string; title: string; duration: number; time_base: TimeBase; clip_count: number; archived: boolean;
};
type EditSummary = Edit & {status: "only_this_side" | "unchanged" | "changed"};
type TimelinePage = {
  timeline: TimelineSelection;
  edit: Edit;
  clips: {clip: Clip; label: string; reference: TimelineAssetRef | null}[];
  rendered: TimelineAssetRef | null;
  captions: {id: string; language: string; burn_in: boolean; reference: TimelineAssetRef | null}[];
  total: number;
  next_offset: number | null;
};
type Side = "before" | "after";
type Read = (selection: PluginChangeSelection) => Promise<any>;
type ClipDisplay = {edit_title: string; clip: Clip};
export type VideoClipFocus = {selection: VideoClipSelection; description: string};
type Player = {label: string; reference: TimelineAssetRef} &
  ({interval: {start: number; end: number}; captions?: never} | {captions: CaptionTrack[]; interval?: never});

const tracks = [["video", "画面"], ["audio", "声音"], ["subtitle", "字幕"]] as const;
const compactComparisonThreshold = 24;
const seconds = (tick: number, base: TimeBase) => tick * base.num / base.den;
const number = new Intl.NumberFormat("zh-CN", {maximumFractionDigits: 6, useGrouping: false});
const time = (tick: number, base: TimeBase) => number.format(seconds(tick, base));
const range = (start: number, end: number, base: TimeBase) => `${time(start, base)}–${time(end, base)} 秒`;
const describeClip = ({edit_title, clip}: ClipDisplay, side: Side, label?: string) =>
  [side === "before" ? "变更前" : "变更后", edit_title, label,
    range(clip.output_start, clip.output_end, clip.output_time_base)].filter(Boolean).join("，");

export function RevisionClipLocation({work, proposal_id, proposal_sha256, selection}: {
  work: WorkRef; proposal_id: string; proposal_sha256: string; selection: VideoClipSelection;
}) {
  const [description, setDescription] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    void desktop.management("source", {proposal_id, proposal_sha256, source: {plugin_change: selection}})
      .then(result => {
        if (!active) return;
        const comparison = result.comparison;
        if (result.proposal_id !== proposal_id || result.proposal_sha256 !== proposal_sha256 ||
            !sameWork(result.work_ref, work) || comparison?.candidate_sha256 !== selection.candidate_sha256 ||
            comparison.clip?.selection.side !== selection.clip.side ||
            comparison.clip.selection.edit_id !== selection.clip.edit_id ||
            comparison.clip.selection.clip_id !== selection.clip.clip_id)
          throw new Error("片段位置与原方案不一致。");
        setDescription(describeClip(comparison.clip, selection.clip.side));
      }).catch(cause => {
        if (active) setError(cause instanceof Error ? cause.message : "无法读取原片段位置。");
      });
    return () => {active = false;};
  }, [work, proposal_id, proposal_sha256, selection, attempt]);
  if (error) return <><p role="alert">{error}</p>
    <button type="button" onClick={() => setAttempt(value => value + 1)}>重试读取片段</button></>;
  return description ? <p>{description}</p> : <p role="status">正在读取原片段位置…</p>;
}

function verifyTimelinePage(result: any, selection: TimelineSelection, length: number) {
  const {timeline, next_offset} = result;
  if (timeline.side !== selection.side || timeline.offset !== selection.offset ||
      timeline.edit_id !== selection.edit_id || timeline.changed_only !== selection.changed_only ||
      (next_offset !== null && (length === 0 || next_offset !== selection.offset + length)))
    throw new Error("剪辑分页与原记录不一致。");
}

async function readDirectory(read: Read, candidate_sha256: string, side: Side, signal: AbortSignal) {
  let offset = 0;
  const edits: EditSummary[] = [];
  for (;;) {
    signal.throwIfAborted();
    const timeline = {side, offset};
    const result = await read({candidate_sha256, timeline});
    verifyTimelinePage(result, timeline, result.edits.length);
    edits.push(...result.edits);
    if (result.next_offset === null) return edits;
    offset = result.next_offset;
  }
}

function TimelineSide({edit, label, side, scale, changedOnly, sha256, read, open, closePlayer, onClipFeedback}: {
  edit?: Edit; label: string; side: Side; scale: number; changedOnly: boolean; sha256: string; read: Read;
  open: (player: Player, button: HTMLButtonElement) => void;
  closePlayer: () => void;
  onClipFeedback?: (edit: Edit, clip: Clip, label: string) => void;
}) {
  const [offsets, setOffsets] = useState([0]);
  const [page, setPage] = useState<TimelinePage>();
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const readRef = useRef(read);
  readRef.current = read;
  const editId = edit?.id;
  const offset = offsets.at(-1)!;
  useEffect(() => {
    if (!editId) return;
    let active = true;
    const timeline = {side, edit_id: editId, changed_only: changedOnly, offset};
    setBusy(true);
    setError("");
    void readRef.current({candidate_sha256: sha256, timeline}).then((result: TimelinePage) => {
      if (!active) return;
      verifyTimelinePage(result, timeline, result.clips.length);
      if (result.edit.id !== editId) throw new Error("剪辑与原记录不一致。");
      setPage(result);
    }).catch(cause => {
      if (active) setError(cause instanceof Error ? cause.message : "无法读取剪辑片段。");
    }).finally(() => {if (active) setBusy(false);});
    return () => {active = false;};
  }, [editId, side, changedOnly, sha256, offset, attempt]);
  if (!edit) return <section aria-label={label}><h5>{label}</h5><p>尚无此剪辑。</p></section>;
  const duration = seconds(edit.duration, edit.time_base);
  const clips = page?.clips ?? [];
  const rendered = page?.rendered;
  const captions = (page?.captions ?? []).flatMap(track => {
    const asset = track.reference;
    if (track.burn_in || !asset) return [];
    const {asset_id, revision, sha256} = asset;
    return [{id: track.id, label: track.id, language: track.language, asset_ref: {asset_id, revision, sha256}}];
  });
  return <section aria-label={label} className="professional-timeline-side" aria-busy={busy}>
    <h5>{label}</h5>
    <p>{edit.title}，{number.format(duration)} 秒{edit.archived && "（已归档）"}</p>
    {rendered ? <button type="button" onClick={event => open({
      label: edit.title + "成片", reference: rendered, captions,
    }, event.currentTarget)}>
      播放固定成片
    </button> : page && <p>暂无固定成片。</p>}
    {busy && <p role="status">正在读取剪辑片段…</p>}
    {error && <p role="alert">{error} <button type="button" onClick={() => setAttempt(attempt + 1)}>重试读取片段</button></p>}
    {page?.total === 0 && <p>{changedOnly ? "此侧没有改动片段。" : "尚无片段。"}</p>}
    {tracks.map(([track, name]) => {
      const entries = clips.filter(({clip}) => clip.track === track);
      if (!entries.length) return null;
      return <section key={track} aria-label={name}>
        <h6>{name}</h6>
        <div className="professional-timeline-track" aria-hidden="true">
          {entries.map(({clip, label}) => <span key={clip.id} title={label} style={{
            left: `${seconds(clip.output_start, clip.output_time_base) / scale * 100}%`,
            width: `${seconds(clip.output_end - clip.output_start, clip.output_time_base) / scale * 100}%`,
          }}>{label}</span>)}
        </div>
        <ol>{entries.map(({clip, label, reference}) => <li key={clip.id}>
          <strong>{label}</strong>
          <p>输出 {range(clip.output_start, clip.output_end, clip.output_time_base)}</p>
          <p>来源 {range(clip.source_start, clip.source_end, clip.source_time_base)}
            {reference && `，素材第 ${reference.revision} 版`}</p>
          <p>速度 {number.format(clip.speed_num / clip.speed_den)} 倍
            {clip.brightness_percent !== undefined && `，亮度 ${clip.brightness_percent}%`}
            {clip.track === "video" && !clip.saturation_keyframes && `，饱和度 ${clip.saturation_percent ?? 100}%`}</p>
          {clip.brightness_range && <p>亮度生效于素材 {range(clip.brightness_range.start_tick, clip.brightness_range.end_tick, clip.output_time_base)}</p>}
          {clip.saturation_range && <p>饱和度生效于素材 {range(clip.saturation_range.start_tick, clip.saturation_range.end_tick, clip.output_time_base)}</p>}
          {!!clip.saturation_keyframes?.length && <details>
            <summary>饱和度关键帧 {clip.saturation_keyframes.length} 个</summary>
            <ol>{clip.saturation_keyframes.map(point => <li key={point.retimed_source_tick}>
              素材 {time(point.retimed_source_tick, clip.output_time_base)} 秒，{point.percent}%，{point.interpolation === "hold" ? "保持" : "线性"}
            </li>)}</ol>
          </details>}
          {reference && <button type="button" onClick={event => open({label, reference, interval: {
            start: seconds(clip.source_start, clip.source_time_base),
            end: seconds(clip.source_end, clip.source_time_base),
          }}, event.currentTarget)}>播放{label}原区间</button>}
          {onClipFeedback && <button type="button" aria-label={`就${label}片段提意见`}
            onClick={() => onClipFeedback(edit, clip, label)}>就此片段提意见</button>}
        </li>)}</ol>
      </section>;
    })}
    {!!page && (page.total > clips.length || offsets.length > 1) && <nav aria-label={label + "分页"}>
      <p>片段 {page.timeline.offset + 1}–{page.timeline.offset + clips.length}，共 {page.total} 段</p>
      <button type="button" disabled={busy || offsets.length <= 1} onClick={() => {
        closePlayer();
        setOffsets(offsets.slice(0, -1));
      }}>上一页</button>
      <button type="button" disabled={busy || page.next_offset === null || page.timeline.offset !== offset} onClick={() => {
        closePlayer();
        setOffsets([...offsets, page.next_offset!]);
      }}>下一页</button>
    </nav>}
    {!!page?.captions.length && <section aria-label="文字字幕">
      <h6>文字字幕</h6>
      <ul>{page.captions.map(track => <li key={track.id}>
        {track.id}（{track.language}），{track.burn_in ? "叠加" : "独立轨"}
        {track.reference && `，素材第 ${track.reference.revision} 版`}
      </li>)}</ul>
    </section>}
  </section>;
}

export function FixedTimelineMedia({work, reference, interval, captions}: {
  work: WorkRef; reference: TimelineAssetRef; interval?: Player["interval"]; captions?: CaptionTrack[];
}) {
  const [asset, setAsset] = useState<any>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const {asset_id, revision, sha256} = reference;
  useEffect(() => {
    let active = true;
    setError("");
    void desktop.read("hetu.assets.get", {asset_id, revision}).then(response => {
      if (!active) return;
      const fixed = data(response);
      if (!sameWork(fixed.asset?.work_ref, work) || fixed.asset.asset_id !== asset_id ||
          fixed.asset.revision !== revision || fixed.sha256 !== sha256)
        throw new Error("素材与原剪辑中的版本不一致。");
      setAsset(fixed.asset);
    }).catch(cause => {
      if (active) setError(cause instanceof Error ? cause.message : "无法读取原片。");
    });
    return () => { active = false; };
  }, [work, asset_id, revision, sha256, attempt]);
  if (error) return <><p role="alert">{error}</p>
    <button type="button" onClick={() => setAttempt(value => value + 1)}>重试读取素材</button></>;
  if (!asset) return <p role="status">正在读取素材…</p>;
  return <MediaPreview asset={asset} sha256={sha256} interval={interval} captionTracks={captions}/>;
}

export function ProfessionalTimeline({sha256, read, work, onClipFeedback}: {
  sha256: string; read: Read; work: WorkRef; onClipFeedback?: (focus: VideoClipFocus) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [directory, setDirectory] = useState<{before: EditSummary[]; after: EditSummary[]}>();
  const [beforeId, setBeforeId] = useState("");
  const [afterId, setAfterId] = useState("");
  const [showAll, setShowAll] = useState(false);
  const [player, setPlayer] = useState<Player>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController>();
  const trigger = useRef<HTMLButtonElement>(null);
  const origin = useRef<HTMLButtonElement>();
  useEffect(() => () => request.current?.abort(), []);

  async function load() {
    const pending = new AbortController();
    request.current?.abort();
    request.current = pending;
    setBusy(true);
    setError("");
    try {
      const [before, after] = await Promise.all((["before", "after"] as const)
        .map(side => readDirectory(read, sha256, side, pending.signal)));
      if (!pending.signal.aborted) setDirectory({before, after});
    } catch (cause) {
      if (!pending.signal.aborted) setError(cause instanceof Error ? cause.message : "无法读取剪辑。");
    } finally {
      if (!pending.signal.aborted) setBusy(false);
    }
  }

  const beforeEdits = directory?.before ?? [];
  const afterEdits = directory?.after ?? [];
  const next = afterEdits.find(edit => edit.id === afterId) ?? afterEdits.find(edit => edit.status === "only_this_side") ??
    afterEdits.find(edit => edit.status === "changed") ?? afterEdits.at(-1);
  const previous = beforeEdits.find(edit => edit.id === beforeId) ?? beforeEdits.find(edit => edit.id === next?.id) ??
    beforeEdits.findLast(edit => !edit.archived) ?? beforeEdits.at(-1);
  const filterAvailable = !!previous && !!next && previous.id === next.id &&
    Math.max(previous.clip_count, next.clip_count) > compactComparisonThreshold;
  const changedOnly = filterAvailable && !showAll;
  const closePlayer = () => setPlayer(undefined);
  const scale = Math.max(Number.EPSILON, ...[previous, next].map(edit =>
    edit ? seconds(edit.duration, edit.time_base) : 0));
  function close() {
    request.current?.abort();
    setBusy(false);
    setPlayer(undefined);
    setExpanded(false);
    trigger.current?.focus();
  }
  function open(media: Player, button: HTMLButtonElement) {
    origin.current = button;
    setPlayer(media);
  }
  function clipFeedback(side: Side) {
    if (!onClipFeedback) return undefined;
    return (edit: Edit, clip: Clip, label: string) => onClipFeedback({
      selection: {candidate_sha256: sha256, clip: {side, edit_id: edit.id, clip_id: clip.id}},
      description: describeClip({edit_title: edit.title, clip}, side, label),
    });
  }
  return <>
    <button type="button" ref={trigger} aria-expanded={expanded} onClick={() => {
      if (expanded) return close();
      setExpanded(true);
      if (!directory) void load();
    }}>{expanded ? "收起剪辑时间线" : "比较剪辑时间线"}</button>
    {expanded && <section aria-label="剪辑时间线对照" className="professional-timeline-review" aria-busy={busy}>
      {busy && <p role="status">正在读取固定剪辑…</p>}
      {error && <><p role="alert">{error}</p><button type="button" onClick={() => void load()}>重试</button></>}
      {directory && (previous || next) && <>
        {filterAvailable && <label>
          片段范围 <select value={showAll ? "all" : "changed"} onChange={event => {
            closePlayer();
            setShowAll(event.target.value === "all");
          }}>
            <option value="changed">仅改动片段</option>
            <option value="all">全部片段</option>
          </select>
        </label>}
        {player && <section aria-label="剪辑素材播放">
          <FixedTimelineMedia key={JSON.stringify(player)} work={work}
            reference={player.reference} interval={player.interval} captions={player.captions}/>
          <button type="button" onClick={() => {setPlayer(undefined); origin.current?.focus();}}>
            {player.interval ? "返回片段" : "返回成片"}
          </button>
        </section>}
        <div className="work-change-pair">
          <div>
            {beforeEdits.length > 1 && <label>变更前剪辑 <select value={previous?.id} onChange={event => {
              closePlayer();
              setShowAll(false);
              setBeforeId(event.target.value);
            }}>
              {beforeEdits.map(edit => <option key={edit.id} value={edit.id}>{edit.title}</option>)}
            </select></label>}
            <TimelineSide key={`${previous?.id}:${changedOnly}`} edit={previous} side="before"
              label="变更前时间线" scale={scale} open={open} closePlayer={closePlayer} changedOnly={changedOnly} sha256={sha256} read={read}
              onClipFeedback={clipFeedback("before")}/>
          </div>
          <div>
            {afterEdits.length > 1 && <label>变更后剪辑 <select value={next?.id} onChange={event => {
              closePlayer();
              setShowAll(false);
              setAfterId(event.target.value);
            }}>
              {afterEdits.map(edit => <option key={edit.id} value={edit.id}>{edit.title}</option>)}
            </select></label>}
            <TimelineSide key={`${next?.id}:${changedOnly}`} edit={next} side="after"
              label="变更后时间线" scale={scale} open={open} closePlayer={closePlayer} changedOnly={changedOnly} sha256={sha256} read={read}
              onClipFeedback={clipFeedback("after")}/>
          </div>
        </div>
      </>}
      {directory && !previous && !next && <p>这两个版本尚无剪辑。</p>}
      <button type="button" onClick={close}>返回专业工程</button>
    </section>}
  </>;
}
