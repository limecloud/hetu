import React, {useEffect, useRef, useState} from "react";
import {sameWork, type WorkRef} from "@hetu/plugin-sdk";
import {data, desktop} from "./bridge.ts";
import type {PluginChangeSelection, VideoClipSelection} from "../main/management.ts";
import {MediaPreview} from "./media-preview.tsx";
import type {CaptionTrack} from "./media-captions.tsx";

type TimeBase = {num: number; den: number};
type Clip = {
  id: string; take_id: string; track: "video" | "audio" | "subtitle";
  source_start: number; source_end: number; source_time_base: TimeBase;
  output_start: number; output_end: number; output_time_base: TimeBase;
  speed_num: number; speed_den: number; brightness_percent?: number;
};
type Asset = {kind: "asset"; work_ref: WorkRef; asset_id: string; revision: number; sha256: string};
type Edit = {
  id: string; title: string; duration: number; time_base: TimeBase; clips: Clip[];
  caption_tracks?: {id: string; language: string; burn_in: boolean; source_index: number}[];
  render_source_index: number | null; archived: boolean;
};
type Snapshot = {
  schema_version: string;
  content: {
    edits: Edit[];
    takes: {id: string; node_ids: string[]; media_source_index: number | null}[];
    nodes: {id: string; title: string}[];
  };
  source_refs: ({kind: string} | Asset)[];
};
type Side = "before" | "after";
type Read = (selection: PluginChangeSelection) => Promise<any>;
type ClipDisplay = {edit_title: string; clip: Clip};
export type VideoClipFocus = {selection: VideoClipSelection; description: string};
type Player = {label: string; reference: Asset} &
  ({interval: {start: number; end: number}; captions?: never} | {captions: CaptionTrack[]; interval?: never});

const tracks = [["video", "画面"], ["audio", "声音"], ["subtitle", "字幕"]] as const;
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

async function readSnapshot(read: Read, candidate_sha256: string, side: Side, signal: AbortSignal): Promise<Snapshot> {
  let offset = 0;
  let sha: string | undefined;
  const parts: string[] = [];
  for (;;) {
    signal.throwIfAborted();
    const result = await read({candidate_sha256, snapshot: {side, offset}});
    const {page} = result;
    if (result.snapshot.side !== side || page.range.byte_start !== offset ||
        (sha && sha !== page.sha256) ||
        (page.next_range && (page.next_range.byte_start <= offset || page.next_range.byte_start !== page.range.byte_end)))
      throw new Error("剪辑内容与原记录不一致。");
    sha = page.sha256;
    parts.push(page.content);
    if (!page.next_range) break;
    offset = page.next_range.byte_start;
  }
  const snapshot: Snapshot = JSON.parse(parts.join(""));
  if (snapshot.schema_version !== "1.0.0" || !Array.isArray(snapshot.content?.edits) ||
      !Array.isArray(snapshot.content.takes) || !Array.isArray(snapshot.content.nodes) || !Array.isArray(snapshot.source_refs))
    throw new Error("此工程版本暂无法展开时间线。");
  return snapshot;
}

function assetAt(snapshot: Snapshot, index: number | null): Asset | undefined {
  if (index === null) return;
  const reference = snapshot.source_refs[index];
  return reference?.kind === "asset" && "asset_id" in reference ? reference : undefined;
}

function timeline(edit: Edit, snapshot: Snapshot) {
  const takes = new Map(snapshot.content.takes.map(take => [take.id, take]));
  const nodes = new Map(snapshot.content.nodes.map(node => [node.id, node.title]));
  return [...edit.clips].sort((a, b) => a.output_start - b.output_start).map(clip => {
    const take = takes.get(clip.take_id);
    const label = take?.node_ids.map(id => nodes.get(id)).filter(Boolean).join("、") || "素材片段";
    return {clip, label, reference: assetAt(snapshot, take?.media_source_index ?? null)};
  });
}

function TimelineSide({edit, snapshot, label, scale, open, onClipFeedback}: {
  edit?: Edit; snapshot: Snapshot; label: string; scale: number;
  open: (player: Player, button: HTMLButtonElement) => void;
  onClipFeedback?: (edit: Edit, clip: Clip, label: string) => void;
}) {
  if (!edit) return <section aria-label={label}><h5>{label}</h5><p>尚无此剪辑。</p></section>;
  const duration = seconds(edit.duration, edit.time_base);
  const clips = timeline(edit, snapshot);
  const rendered = assetAt(snapshot, edit.render_source_index);
  const captions = (edit.caption_tracks ?? []).flatMap(track => {
    const asset = assetAt(snapshot, track.source_index);
    if (track.burn_in || !asset) return [];
    const {asset_id, revision, sha256} = asset;
    return [{id: track.id, label: track.id, language: track.language, asset_ref: {asset_id, revision, sha256}}];
  });
  return <section aria-label={label} className="professional-timeline-side">
    <h5>{label}</h5>
    <p>{edit.title}，{number.format(duration)} 秒{edit.archived && "（已归档）"}</p>
    {rendered ? <button type="button" onClick={event => open({
      label: edit.title + "成片", reference: rendered, captions,
    }, event.currentTarget)}>
      播放固定成片
    </button> : <p>暂无固定成片。</p>}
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
            {clip.brightness_percent !== undefined && `，亮度 ${clip.brightness_percent}%`}</p>
          {reference && <button type="button" onClick={event => open({label, reference, interval: {
            start: seconds(clip.source_start, clip.source_time_base),
            end: seconds(clip.source_end, clip.source_time_base),
          }}, event.currentTarget)}>播放{label}原区间</button>}
          {onClipFeedback && <button type="button" aria-label={`就${label}片段提意见`}
            onClick={() => onClipFeedback(edit, clip, label)}>就此片段提意见</button>}
        </li>)}</ol>
      </section>;
    })}
    {!!edit.caption_tracks?.length && <section aria-label="文字字幕">
      <h6>文字字幕</h6>
      <ul>{edit.caption_tracks.map(track => <li key={track.id}>
        {track.id}（{track.language}），{track.burn_in ? "叠加" : "独立轨"}
        {assetAt(snapshot, track.source_index) && `，素材第 ${assetAt(snapshot, track.source_index)!.revision} 版`}
      </li>)}</ul>
    </section>}
  </section>;
}

function FixedTimelineMedia({work, player}: {work: WorkRef; player: Player}) {
  const [asset, setAsset] = useState<any>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const {asset_id, revision, sha256} = player.reference;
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
  return <MediaPreview asset={asset} sha256={sha256} interval={player.interval} captionTracks={player.captions}/>;
}

export function ProfessionalTimeline({sha256, read, work, onClipFeedback}: {
  sha256: string; read: Read; work: WorkRef; onClipFeedback?: (focus: VideoClipFocus) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [snapshots, setSnapshots] = useState<{before: Snapshot; after: Snapshot}>();
  const [beforeId, setBeforeId] = useState("");
  const [afterId, setAfterId] = useState("");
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
        .map(side => readSnapshot(read, sha256, side, pending.signal)));
      if (!pending.signal.aborted) setSnapshots({before, after});
    } catch (cause) {
      if (!pending.signal.aborted) setError(cause instanceof Error ? cause.message : "无法读取剪辑。");
    } finally {
      if (!pending.signal.aborted) setBusy(false);
    }
  }

  const before = new Map(snapshots?.before.content.edits.map(edit => [edit.id, edit]));
  const after = new Map(snapshots?.after.content.edits.map(edit => [edit.id, edit]));
  const afterEdits = snapshots?.after.content.edits ?? [];
  const beforeEdits = snapshots?.before.content.edits ?? [];
  const next = after.get(afterId) ?? afterEdits.find(edit => !before.has(edit.id)) ??
    afterEdits.find(edit => JSON.stringify(edit) !== JSON.stringify(before.get(edit.id))) ?? afterEdits.at(-1);
  const previous = before.get(beforeId) ?? (next && before.get(next.id)) ??
    beforeEdits.findLast(edit => !edit.archived) ?? beforeEdits.at(-1);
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
      if (!snapshots) void load();
    }}>{expanded ? "收起剪辑时间线" : "比较剪辑时间线"}</button>
    {expanded && <section aria-label="剪辑时间线对照" className="professional-timeline-review" aria-busy={busy}>
      {busy && <p role="status">正在读取固定剪辑…</p>}
      {error && <><p role="alert">{error}</p><button type="button" onClick={() => void load()}>重试</button></>}
      {snapshots && (previous || next) && <>
        {player && <section aria-label="剪辑素材播放">
          <FixedTimelineMedia key={JSON.stringify(player)} work={work} player={player}/>
          <button type="button" onClick={() => {setPlayer(undefined); origin.current?.focus();}}>
            {player.interval ? "返回片段" : "返回成片"}
          </button>
        </section>}
        <div className="work-change-pair">
          <div>
            {beforeEdits.length > 1 && <label>变更前剪辑 <select value={previous?.id} onChange={event => {
              setPlayer(undefined);
              setBeforeId(event.target.value);
            }}>
              {beforeEdits.map(edit => <option key={edit.id} value={edit.id}>{edit.title}</option>)}
            </select></label>}
            <TimelineSide edit={previous} snapshot={snapshots.before} label="变更前时间线" scale={scale} open={open}
              onClipFeedback={clipFeedback("before")}/>
          </div>
          <div>
            {afterEdits.length > 1 && <label>变更后剪辑 <select value={next?.id} onChange={event => {
              setPlayer(undefined);
              setAfterId(event.target.value);
            }}>
              {afterEdits.map(edit => <option key={edit.id} value={edit.id}>{edit.title}</option>)}
            </select></label>}
            <TimelineSide edit={next} snapshot={snapshots.after} label="变更后时间线" scale={scale} open={open}
              onClipFeedback={clipFeedback("after")}/>
          </div>
        </div>
      </>}
      {snapshots && !previous && !next && <p>这两个版本尚无剪辑。</p>}
      <button type="button" onClick={close}>返回专业工程</button>
    </section>}
  </>;
}
