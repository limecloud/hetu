import { VideoFeedbackFields, type FixedAssetRef } from "@hetu/workbench-ui";
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { SurfaceContext } from "./contributions.tsx";
import {sameWork} from "@hetu/plugin-sdk";
import type {VideoResultReference} from "../session-results.ts";
import { desktop, data } from "./bridge.ts";
import { MediaPreview } from "./media-preview.tsx";
import {VideoDecision} from "./video-decision.tsx";
import {VideoScriptSource} from "./video-script-source.tsx";
import { Icon, IconButton, PageActions } from "./workbench.tsx";
import { stageImpactClip } from "./view-storage.ts";
import "./surface-pages.css";

const purposes: Record<string, string> = { previsualization: "预演", clip: "片段", final: "成片候选" };
type TimeBase = { numerator: number; denominator: number };
type TickRange = { start_tick: number; end_tick: number };
type VideoFeedbackRef = {feedback_id: string; revision: number; sha256: string};
type MediaRef = VideoResultReference["media_ref"];
type ClipMapping = {
  source_media_ref: {media_id: string; revision: number; sha256: string};
  source_title: string;
  source_range: TickRange;
  source_time_base: TimeBase;
  output_range: TickRange;
  output_time_base: TimeBase;
};
const seconds = (ticks: number, base: TimeBase) => ticks * base.numerator / base.denominator;
const sameMedia = (left: MediaRef | undefined, right: MediaRef | undefined) =>
  !!left && !!right && left.media_id === right.media_id && left.revision === right.revision && left.sha256 === right.sha256;
const timeLabel = new Intl.NumberFormat("zh-CN", {maximumFractionDigits: 3, useGrouping: false});
function rangeLabel(range: TickRange, base: TimeBase) {
  return `${timeLabel.format(seconds(range.start_tick, base))}–${timeLabel.format(seconds(range.end_tick, base))} 秒`;
}
function clipMappingLabel(mapping: ClipMapping) {
  return `《${mapping.source_title}》${rangeLabel(mapping.source_range, mapping.source_time_base)} → 本版 ${rangeLabel(mapping.output_range, mapping.output_time_base)}`;
}
const feedbackRange = (ranged: boolean, start: string, end: string, base: any) => ranged ? {
  start_tick: Math.round(Number(start) * base.denominator / base.numerator),
  end_tick: Math.round(Number(end) * base.denominator / base.numerator),
} : null;
const matchesFeedback = (input: any, media: any, comment: string, range: any) => input &&
  input.media_ref?.media_id === media.media_id && input.media_ref?.sha256 === media.sha256 && input.media_ref?.revision === media.revision &&
  input.comment === comment && (range === null ? input.range == null : input.range?.start_tick === range.start_tick && input.range?.end_tick === range.end_tick);

/** 默认分集审阅消费Core固定成果，不依赖任何专业插件。 */
export function VideoReview({ work, notify, ai, videoResult }: SurfaceContext) {
  const [project, setProject] = useState<any>(), [episode, setEpisode] = useState(""), [items, setItems] = useState<any[]>([]),
    [next, setNext] = useState<string>(), [selected, setSelected] = useState<any>(), [view, setView] = useState<any>(),
    [previous, setPrevious] = useState<any>(), [feedback, setFeedback] = useState<any[]>([]), [feedbackCursor, setFeedbackCursor] = useState<string>(),
    [comment, setComment] = useState(""), [start, setStart] = useState("0"), [end, setEnd] = useState("0"), [ranged, setRanged] = useState(false),
    [position, setPosition] = useState(0), [projectLoading, setProjectLoading] = useState(true), [listLoading, setListLoading] = useState(false),
    [mediaLoading, setMediaLoading] = useState(false), [mediaError, setMediaError] = useState(""), [mediaReload, setMediaReload] = useState(0), [busy, setBusy] = useState(false),
    [error, setError] = useState(""), [journal, setJournal] = useState<any>(), [needsRecovery, setNeedsRecovery] = useState(false), [reload, setReload] = useState(0);
  const generation = useRef(0), pendingDraft = useRef<Promise<unknown>>(Promise.resolve()), dirty = useRef(false);
  const [captionExported,setCaptionExported]=useState<{media:string;asset:FixedAssetRef}>();
  const [clipStart, setClipStart] = useState(""), [clipEnd, setClipEnd] = useState("");
  const [seekTo, setSeekTo] = useState<{seconds: number}>();
  const [revisionResults, setRevisionResults] = useState<{feedbackId: string; items: any[]; cursor?: string}>();
  const [handoff, setHandoff] = useState<{feedbackId: string; prompt: string; state: "ready" | "unknown" | "sent" | "drafted" | "rejected"}>();
  const support = desktop.promptDelivery;
  // 固定选择跨外部刷新保持；只有作者切换分集或成果时才替换。
  const requested = useRef(videoResult);
  const versionSelect = useRef<HTMLSelectElement>(null);
  const focusVersionSelect = useRef(false);
  const refKey = selected ? JSON.stringify(selected) : "";
  const selectionKey=useRef(refKey);selectionKey.current=refKey;
  const active = useRef(true);
  useLayoutEffect(() => {
    if (busy || !focusVersionSelect.current) return;
    focusVersionSelect.current = false;
    versionSelect.current?.focus();
  }, [busy, refKey]);
  useEffect(() => () => { active.current = false; generation.current++; void desktop.dirty(false); }, []);
  const fail = (e: unknown) => { if (active.current) setError((e as Error).message); };
  useEffect(() => {
    let current = true;
    setProjectLoading(true); setError(""); setProject(undefined);
    desktop.read("hetu.video.projects.get", { video_project_id: work.object_id }).then(data).then(value => {
      if (current) {
        if(requested.current&&!value.episodes.some((r:any)=>r.episode.video_episode_id===requested.current!.video_episode_id))throw Error("原视频分集已不可读，请核对成果。");
        setProject(value); setEpisode(old => requested.current?.video_episode_id ?? (value.episodes.some((r: any) => r.episode.video_episode_id === old) ? old : value.episodes[0]?.episode.video_episode_id ?? ""));
      }
    }).catch(error => { if (current) fail(error); }).finally(() => { if (current) setProjectLoading(false); });
    return () => { current = false; };
  }, [work, reload]);
  useEffect(() => {
    const ticket = ++generation.current;
    setError(""); setItems([]); setNext(undefined); setSelected(undefined); setView(undefined);
    if (!episode) { setListLoading(false); return; }
    setListLoading(true);
    desktop.video("list", { video_episode_id: episode }).then(async value => {
      if (generation.current !== ticket) return;
      const fixed=requested.current?.video_episode_id===episode?requested.current:undefined;
      if(fixed){
        const matches = (row: {media_ref: MediaRef}) => sameMedia(row.media_ref, fixed.media_ref);
        if(!value.items.some(matches)){
          const original=await desktop.video("media",{media_ref:fixed.media_ref});
          if(generation.current!==ticket)return;
          if(!sameWork(original.media.work_ref,work)||original.media.video_episode_id!==episode||!matches(original))throw Error("原视频归属或版本不一致，请核对成果。");
          value={...value,items:[...value.items,{media:original.media,media_ref:fixed.media_ref}]};
        }
      }
      const selection=fixed?.media_ref??value.items.at(-1)?.media_ref;
      requested.current=selection?{video_episode_id:episode,media_ref:selection}:undefined;
      setItems(value.items); setNext(value.next_cursor ?? undefined); setSelected(selection);
    }).catch(error => { if (generation.current === ticket) fail(error); }).finally(() => { if (generation.current === ticket) setListLoading(false); });
    return () => { generation.current++; };
  }, [episode, reload, work]);
  useEffect(() => {
    let current = true;
    setView(undefined); setPrevious(undefined); setFeedback([]); setFeedbackCursor(undefined); setJournal(undefined); setNeedsRecovery(false); setComment(""); setMediaError(""); setPosition(0);
    if (!selected) { setMediaLoading(false); return; }
    setMediaLoading(true);
    Promise.all([desktop.video("media", { media_ref: selected }), desktop.video("feedback", { media_ref: selected }), desktop.video("draft", { media_ref: selected }), desktop.video("journal")]).then(([value, notes, draft, operation]) => {
      if (!current) return;
      setView(value); setFeedback(notes.items); setFeedbackCursor(notes.next_cursor ?? undefined); setJournal(operation);
      setComment(draft?.comment ?? ""); setStart(draft?.start ?? "0"); setEnd(draft?.end ?? String(seconds(value.media.duration_ticks, value.media.time_base))); setRanged(draft?.ranged ?? false);
      setNeedsRecovery(operation?.status === "pending" || !!(draft?.comment && operation?.status === "succeeded" && matchesFeedback(operation.input, selected, draft.comment, feedbackRange(draft.ranged, draft.start, draft.end, value.media.time_base))));
      dirty.current = !!draft?.comment; void desktop.dirty(dirty.current);
    }).catch(error => { if (current) setMediaError((error as Error).message); }).finally(() => { if (current) setMediaLoading(false); });
    return () => { current = false; };
  }, [refKey, work, mediaReload, reload]);
  function draft(changes: Record<string, unknown>) {
    const value = { comment, start, end, ranged, ...changes };
    dirty.current = true; void desktop.dirty(true);
    pendingDraft.current = desktop.video("draft", { media_ref: selected, value }).catch(fail);
  }
  async function run(action: () => Promise<unknown>, feedbackWrite = false) {
    setBusy(true); setError("");
    try { await pendingDraft.current; await action(); }
    catch (e) {
      fail(e);
      if (feedbackWrite) setNeedsRecovery(true);
      try {
        const operation = await desktop.video("journal"); setJournal(operation);
        if (feedbackWrite && operation?.status === "blocked") setNeedsRecovery(false);
      } catch { /* 保留原错误，未知写入仍沿原操作恢复。 */ }
    }
    finally { if (active.current) setBusy(false); }
  }
  async function refreshFeedback() {
    const notes = await desktop.video("feedback", { media_ref: selected });
    setFeedback(notes.items); setFeedbackCursor(notes.next_cursor ?? undefined);
  }
  async function save() {
    const base = view.media.time_base;
    const range = feedbackRange(ranged, start, end, base);
    await desktop.video("save_feedback", { media_ref: selected, comment, range });
    await desktop.video("draft", { media_ref: selected, value: null });
    setComment(""); dirty.current = false; await desktop.dirty(false);
    setJournal(await desktop.video("journal")); await refreshFeedback(); notify("意见已保存，可让 AI 沿原成果继续修改。");
  }
  async function recover() {
    const result = await desktop.video("recover"); setJournal(result);
    const input = result?.input, base = view.media.time_base;
    const range = feedbackRange(ranged, start, end, base);
    if (result?.status === "succeeded" && matchesFeedback(input, selected, comment, range)) {
      await desktop.video("draft", { media_ref: selected, value: null });
      setComment(""); dirty.current = false; await desktop.dirty(false);
    }
    setNeedsRecovery(result?.status === "pending");
    await refreshFeedback();
  }
  function changeSelection(fn: () => void) {
    if (dirty.current) { setError("请先保存意见或清除草稿，再切换成果。"); return; }
    setSeekTo(undefined);
    setRevisionResults(undefined);
    setHandoff(undefined);
    fn();
  }
  function selectMedia(media_ref: MediaRef | undefined) {
    setError("");
    requested.current = media_ref ? {video_episode_id: episode, media_ref} : undefined;
    setSelected(media_ref);
  }
  function openApproved(media_ref: MediaRef) {
    changeSelection(() => {
      if (items.some(row => sameMedia(row.media_ref, media_ref))) {
        focusVersionSelect.current = true;
        selectMedia(media_ref);
        return;
      }
      void run(async () => {
        const result = await desktop.video("media", {media_ref});
        if (!active.current || selectionKey.current !== refKey) return;
        if (!sameWork(result.media.work_ref, work) || result.media.video_episode_id !== episode || !sameMedia(result.media_ref, media_ref))
          throw Error("无法核对已认可的版本，请重新读取本版视频。");
        changeSelection(() => {
          setItems(old => [...old.filter(row => row.media_ref.media_id !== media_ref.media_id),
            {media: result.media, media_ref}]);
          focusVersionSelect.current = true;
          selectMedia(media_ref);
        });
      });
    });
  }
  async function prepareRevision(reference: VideoFeedbackRef) {
    const request = await desktop.handoff("video.review", {video_episode_id: episode,
      media_ref: selected, video_feedback_ref: reference}, "draft");
    if (!request || !sameWork(request.work_ref, work)) throw Error("无法核对原意见的交接，请重试。");
    if (active.current && selectionKey.current === refKey) {
      setHandoff({feedbackId: reference.feedback_id, prompt: request.prompt, state: "ready"});
    }
  }
  async function sendRevision(mode: "send" | "draft") {
    if (!handoff || handoff.state !== "ready" || !support) return;
    setHandoff({...handoff, state: "unknown"});
    const result = await support.send(handoff.prompt, mode, work);
    if (!active.current || selectionKey.current !== refKey) return;
    setHandoff({...handoff, state: result.isError ? "rejected" : mode === "send" ? "sent" : "drafted"});
    if (!result.isError && desktop.agentSessionHost) {
      window.dispatchEvent(new CustomEvent("hetu:agent-open", {detail: {work_ref: work}}));
    }
  }
  async function readRevisions(reference: VideoFeedbackRef, cursor?: string) {
    const page = await desktop.video("list", {video_episode_id: episode, feedback_ref: reference, cursor});
    if (!active.current || selectionKey.current !== refKey) return;
    setRevisionResults(previous => ({
      feedbackId: reference.feedback_id,
      items: cursor && previous?.feedbackId === reference.feedback_id ? [...previous.items, ...page.items] : page.items,
      cursor: page.next_cursor ?? undefined,
    }));
  }
  async function openReuseSource(mapping: ClipMapping, trigger: HTMLButtonElement) {
    const fixed = await desktop.video("media", {media_ref: mapping.source_media_ref});
    if (!active.current || selectionKey.current !== refKey) return;
    const source = mapping.source_media_ref;
    if (!sameWork(fixed.media.work_ref, work) || fixed.media_ref.media_id !== source.media_id ||
        fixed.media_ref.revision !== source.revision || fixed.media_ref.sha256 !== source.sha256)
      throw Error("原片版本无法核对，请重新读取本版视频。");
    setPrevious({...fixed, seekTo: {seconds: seconds(mapping.source_range.start_tick, mapping.source_time_base)},
      reuseRange: rangeLabel(mapping.source_range, mapping.source_time_base), returnFocus: trigger});
  }
  const media = view?.media;
  const viewingSelection = !!view && view.media_ref.media_id === selected?.media_id &&
    view.media_ref.revision === selected?.revision && view.media_ref.sha256 === selected?.sha256;
  const loading = projectLoading || listLoading || mediaLoading;
  const feedbackLocked = busy || needsRecovery || journal?.status === "pending";
  useEffect(() => {setClipStart(""); setClipEnd("");}, [refKey]);
  const clipRange = media && clipStart.trim() && clipEnd.trim()
    ? feedbackRange(true, clipStart, clipEnd, media.time_base) : undefined;
  const canStageClip = clipRange && Number.isSafeInteger(clipRange.start_tick) && Number.isSafeInteger(clipRange.end_tick) &&
    clipRange.start_tick >= 0 && clipRange.start_tick < clipRange.end_tick && clipRange.end_tick <= media.duration_ticks;
  const episodeTitles = new Map<string, number>();
  for (const {episode: {title}} of project?.episodes ?? []) {
    episodeTitles.set(title, (episodeTitles.get(title) ?? 0) + 1);
  }
  return <section className="video-workbench surface-page" aria-label="视频作品" aria-busy={loading || busy}>
    <PageActions>
      <IconButton icon="refresh" label="刷新视频作品" disabled={loading || busy} onClick={() => changeSelection(() => {if(selected)requested.current={video_episode_id:episode,media_ref:selected};setReload(n => n + 1);})}/>
      <button onClick={() => ai({ ...(episode ? { video_episode_id: episode } : {}), ...(selected ? { media_ref: selected } : {}) })}><Icon name="sparkles"/>让 AI 继续制作</button>
    </PageActions>
    {loading && <p role="status">正在读取视频作品…</p>}
    {error && <p role="alert">{error}</p>}
    {mediaError && <div><p role="alert">{mediaError}</p><button disabled={busy || mediaLoading} onClick={() => setMediaReload(value => value + 1)}>重新读取本版视频</button></div>}
    {project && <>
      <h2>{project.project.title}</h2>
      {!project.episodes.length ? <div className="surface-empty"><p>还没有视频分集</p><button onClick={() => ai()}>让 AI 开始制作</button></div> : <>
        <label>分集 <select aria-label="视频分集" value={episode} disabled={busy} onChange={e => changeSelection(() => {requested.current=undefined;setEpisode(e.target.value);})}>
          {project.episodes.map(({episode: {title, video_episode_id}, episode_number}: any) => (
            <option key={video_episode_id} value={video_episode_id}>
              {title}{(episodeTitles.get(title) ?? 0) > 1 ? `（列表第 ${episode_number} 项）` : ""}
            </option>
          ))}
        </select></label>
        {!loading && !error && !items.length && <p>本集还没有视频成果。可以让 AI 接收制作工具返回的视频。</p>}
        {!!items.length && <label>成果版本 <select ref={versionSelect} aria-label="视频成果版本" value={selected?.media_id ?? ""} disabled={busy} onChange={e => changeSelection(() => selectMedia(items.find(row => row.media_ref.media_id === e.target.value)?.media_ref))}>{items.map(r => <option key={r.media_ref.media_id} value={r.media_ref.media_id}>{r.media.title}（{purposes[r.media.purpose]}）</option>)}</select></label>}
        {next && <button disabled={busy} onClick={() => run(async () => { const page = await desktop.video("list", { video_episode_id: episode, cursor: next }); setItems(old => [...old, ...page.items.filter((row:any)=>!old.some(item=>item.media_ref.media_id===row.media_ref.media_id))]); setNext(page.next_cursor ?? undefined); })}>更多成果</button>}
      </>}
    </>}
    {viewingSelection && <article className="video-review-content">
      <h3>{media.title} <small>{purposes[media.purpose]}</small></h3>
      <MediaPreview key={refKey} asset={view.asset} sha256={media.asset_ref.sha256} captionTracks={media.caption_tracks} onPosition={setPosition} seekTo={seekTo}
        exportCaption={{busy,saved:captionExported?.media===refKey?captionExported.asset:undefined,save:track=>{setCaptionExported(undefined);void run(async()=>{const value=await desktop.video("export_caption",{media_ref:selected,caption_ref:track.asset_ref});if(value.saved&&active.current)setCaptionExported({media:refKey,asset:track.asset_ref});});}}}/>
      <div className="surface-filters">
        {media.previous_media_ref && <button disabled={busy} onClick={() => run(async () => setPrevious(await desktop.video("media", { media_ref: media.previous_media_ref })))}>查看前版</button>}
        <button disabled={busy} onClick={() => run(async () => { const value = await desktop.video("export", { media_ref: selected }); if (value.saved) notify("固定视频文件已导出。"); })}>导出本版视频</button>
        <button disabled={busy} onClick={() => run(async () => {
          const value = await desktop.video("delivery", { media_refs: [selected] });
          const entries = value.items.map((item: any) => [
            `${item.title}（${purposes[item.purpose]}）`,
            `文件：${item.filename}`,
            `大小：${item.blob.size_bytes} 字节`,
            ...(item.caption_files ?? []).map((file: any) => `字幕：${file.track.label}（${file.filename}）`),
            ...(item.clip_mappings ?? []).map((mapping: ClipMapping) => `复用来源：${clipMappingLabel(mapping)}`),
          ].join("\n"));
          await desktop.copy("视频文件交付\n\n" + entries.join("\n\n") + "\n\n交付范围包括所选固定视频与关联字幕。视频和字幕分别导出，剪辑工程由制作工具另行准备。");
          notify("交付清单已复制。");
        })}>复制交付清单</button>
      </div>
      {media.script_scene && <VideoScriptSource key={refKey} mediaRef={view.media_ref}/>}
      {!!view.clip_mappings?.length && <details className="task-clip-range">
        <summary>复用来源</summary>
        <ul>{view.clip_mappings.map((mapping: ClipMapping, index: number) =>
          <li key={index}>
            <span>{clipMappingLabel(mapping)}</span>
            <div className="video-reuse-actions">
              <button type="button" disabled={busy} onClick={event => {
                const trigger = event.currentTarget;
                void run(() => openReuseSource(mapping, trigger));
              }}>定位原片</button>
              <button type="button" onClick={() => setSeekTo({
                seconds: seconds(mapping.output_range.start_tick, mapping.output_time_base),
              })}>定位本版</button>
            </div>
          </li>)}</ul>
      </details>}
      {view.revision_source && <details className="task-clip-range">
        <summary>返工依据</summary>
        <p>《{view.revision_source.source_title}》{view.revision_source.source_range
          ? rangeLabel(view.revision_source.source_range, view.revision_source.source_time_base) : "整版"}</p>
        <p>{view.revision_source.comment}</p>
        <div className="surface-filters">
          {view.revision_source.source_range && <button type="button" disabled={busy} onClick={() => void run(async () => {
          const source = view.revision_source;
          const fixed = await desktop.video("media", {media_ref: source.source_media_ref});
          if (active.current && selectionKey.current === refKey) setPrevious({...fixed, seekTo: {
            seconds: seconds(source.source_range.start_tick, source.source_time_base),
          }});
          })}>定位前版 {rangeLabel(view.revision_source.source_range, view.revision_source.source_time_base)}</button>}
          {view.revision_source.output_range && <button type="button" onClick={() =>
            setSeekTo({seconds: seconds(view.revision_source.output_range.start_tick, view.revision_source.output_time_base)})}>
            定位本版 {rangeLabel(view.revision_source.output_range, view.revision_source.output_time_base)}
          </button>}
        </div>
      </details>}
      <details className="task-clip-range">
        <summary>用于剧本改动比较</summary>
        <div className="surface-filters">
          <label>开始（秒） <input aria-label="比较片段开始秒数" type="number" min="0" step="0.001" value={clipStart}
            onChange={event => setClipStart(event.currentTarget.value)}/></label>
          <label>结束（秒） <input aria-label="比较片段结束秒数" type="number" min="0" step="0.001" value={clipEnd}
            onChange={event => setClipEnd(event.currentTarget.value)}/></label>
          <button type="button" disabled={!canStageClip || busy || loading} onClick={() => {
            if (!canStageClip || !clipRange) return;
            const result = stageImpactClip(work, {reference:{kind:"video_clip", work_ref:work, media_ref:view.media_ref, ...clipRange},
              title:media.title, seconds:[seconds(clipRange.start_tick, media.time_base), seconds(clipRange.end_tick, media.time_base)]});
            notify(result === "full" ? "已选片段达到上限。可在剧本比较请求中移除片段。"
              : result === "existing" ? "此片段已选定。" : "已加入待比较片段。可继续选择，或回到剧本准备请求。");
          }}>选定片段</button>
        </div>
      </details>
      <VideoDecision key={refKey} view={view} locked={busy} openApproved={openApproved} changed={async()=>{const value=await desktop.video("media",{media_ref:selected});if(active.current&&selectionKey.current===refKey)setView(value);}}/>
      {previous && <section aria-label={previous.reuseRange ? "复用原片" : "前版视频"}>
        <h3>{previous.reuseRange ? "原片" : "前版"} {previous.media.title}</h3>
        {previous.reuseRange && <p>复用区间 {previous.reuseRange}</p>}
        <MediaPreview key={JSON.stringify(previous.media_ref)} asset={previous.asset}
          sha256={previous.media.asset_ref.sha256} captionTracks={previous.media.caption_tracks} seekTo={previous.seekTo}/>
        <button type="button" onClick={() => {
          setPrevious(undefined);
          previous.returnFocus?.focus({preventScroll: true});
        }}>{previous.reuseRange ? "收起原片" : "收起前版"}</button>
      </section>}
      <section aria-label="视频修改意见">
        <h3>修改意见</h3>
        {(needsRecovery || journal?.status === "pending") && <p role="status">前次意见的保存结果尚未确认。<button disabled={busy} onClick={() => run(recover)}>恢复原操作</button></p>}
        <VideoFeedbackFields value={{comment,start,end,ranged}} disabled={feedbackLocked} onChange={changes=>{if(changes.comment!==undefined)setComment(changes.comment);if(changes.start!==undefined)setStart(changes.start);if(changes.end!==undefined)setEnd(changes.end);if(changes.ranged!==undefined)setRanged(changes.ranged);draft(changes);}} onPosition={edge=>{const value=position.toFixed(3);if(edge==="start")setStart(value);else setEnd(value);draft({[edge]:value});}}/>

        <div className="surface-filters"><button disabled={feedbackLocked || !comment.trim()} onClick={() => run(save, true)}>保存意见</button><button disabled={feedbackLocked} onClick={() => run(async () => { await desktop.video("draft", { media_ref: selected, value: null }); setComment(""); dirty.current = false; await desktop.dirty(false); })}>清除草稿</button></div>
        {feedback.map(row => {
          const note = row.feedback;
          const reference: VideoFeedbackRef = {feedback_id: note.feedback_id, revision: note.revision, sha256: row.sha256};
          const prepared = handoff?.feedbackId === note.feedback_id ? handoff : undefined;
          const results = revisionResults?.feedbackId === note.feedback_id ? revisionResults : undefined;
          return <div key={note.feedback_id}>
            <blockquote><p>{note.comment}</p><small>{note.range ? rangeLabel(note.range, note.time_base) : "整版意见"}</small></blockquote>
            <div className="surface-filters">
              {note.range && <button type="button" onClick={() => setSeekTo({seconds: seconds(note.range.start_tick, note.time_base)})}>定位意见</button>}
              <button type="button" disabled={feedbackLocked || !!prepared} onClick={() => void run(() => prepareRevision(reference))}>按此返工</button>
              <button type="button" disabled={busy} onClick={() => void run(() => readRevisions(reference))}>查看返工成果</button>
            </div>
            {prepared && <div className="surface-filters">
              {support?.directSend && <button type="button" disabled={busy || prepared.state !== "ready"} onClick={() => void run(() => sendRevision("send"))}>交给 Agent</button>}
              {!support?.directSend && support?.drafts && <button type="button" disabled={busy || prepared.state !== "ready"} onClick={() => void run(() => sendRevision("draft"))}>放入对话草稿</button>}
              <button type="button" disabled={busy} onClick={() => void run(async () => {await desktop.copy(prepared.prompt); notify("已复制继续提示词");})}>复制继续提示词</button>
              {prepared.state !== "ready" && <span role="status">{{
                unknown:"投递结果待核对，请先查看原对话。", sent:"已交给 Agent",
                drafted:"已放入对话草稿", rejected:"宿主未接收交接，可复制继续提示词。",
              }[prepared.state]}</span>}
            </div>}
            {results && (
              results.items.length ? <ul>{results.items.map(result => <li key={result.media_ref.media_id}>
                <button type="button" disabled={busy} onClick={() => changeSelection(() => {
                  requested.current = {video_episode_id: episode, media_ref: result.media_ref};
                  setItems(current => current.some(row => row.media_ref.media_id === result.media_ref.media_id) ? current : [...current, result]);
                  setSelected(result.media_ref);
                })}>{result.media.title}</button>
              </li>)}{results.cursor && <li><button type="button" disabled={busy} onClick={() => void run(() => readRevisions(reference, results.cursor))}>更多返工成果</button></li>}</ul>
                : <p role="status">暂无对应的返工成果</p>
            )}
          </div>;
        })}
        {feedbackCursor && <button disabled={busy} onClick={() => run(async () => { const page = await desktop.video("feedback", { media_ref: selected, cursor: feedbackCursor }); setFeedback(old => [...old, ...page.items]); setFeedbackCursor(page.next_cursor ?? undefined); })}>更多意见</button>}
      </section>
    </article>}
  </section>;
}
