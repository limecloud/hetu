import React, { useEffect, useRef, useState } from "react";
import { sameWork, type WorkRef } from "@hetu/plugin-sdk";
import { CanonEntityDetails, ScreenplayText } from "@hetu/workbench-ui";
import { desktop, data, requestAgent } from "./bridge.ts";
import type { SurfaceContext } from "./contributions.tsx";
import { TransferDetails, transferKind, type TransferKind } from "./transfer-review.tsx";
import { Icon, IconButton, PageActions } from "./workbench.tsx";
import "./surface-pages.css";
import {ResourceProposal} from "./resource-proposal.tsx";
import {resourceCategories} from "./resource-source.ts";
import {managementTitle} from "../management-title.ts";
import { MediaPreview } from "./media-preview.tsx";
import type { VideoResultReference } from "../session-results.ts";
import type { ImpactMediaSelection, PluginChangeSelection } from "../main/management.ts";
import { canonKinds, entityName } from "./canon-model.ts";
import { ProfessionalChangeDetails } from "./professional-change.tsx";
import { ProfessionalRework } from "./professional-rework.tsx";
import { ProfessionalTimeline, RevisionClipLocation, type VideoClipFocus } from "./professional-timeline.tsx";
import { WorkChangeGroup } from "./work-change-group.tsx";

const states: Record<string, string> = {
  pending: "待审阅",
  approved: "已批准，待执行",
  rejected: "已拒绝",
  executed: "已执行",
  executing: "执行结果待确认",
};
const names: Record<string, string> = {
  title: "名称",
  author_name: "作者",
  synopsis: "简介",
  genre: "题材",
  status: "状态",
  language_tag: "语言",
  metadata: "作品资料",
  volumes: "卷",
  chapters: "章",
  plan: "创作计划",
  brief: "创作目标",
  summary: "摘要",
  name: "名称",
  description: "描述",
  order: "顺序",
  episodes: "分集",
  canon: "设定",
  characters: "人物",
  locations: "地点",
  rules: "规则",
  rationale: "理由",
  severity: "严重程度",
  scope: "适用范围",
  from_ref: "关系起点",
  to_ref: "关系终点",
  edits: "剪辑",
  clips: "片段",
  segments: "片段",
  caption_tracks: "字幕轨",
  take_id: "素材片段",
  speed_num: "速度分子",
  speed_den: "速度分母",
  source_start: "源起点",
  source_end: "源结束",
  output_start: "输出起点",
  output_end: "输出结束",
  source_index: "来源位置",
  language: "语言",
  mlt_language: "剪辑工程语言",
  burn_in: "叠加字幕",
  brightness_percent: "亮度",
  saturation_percent: "饱和度",
  brightness_range: "亮度范围",
  saturation_range: "饱和度范围",
  saturation_keyframes: "饱和度关键帧",
  retimed_source_tick: "变速素材位置",
  interpolation: "插值方式",
  notes: "备注",
};
function fields(
  before: any,
  after: any,
  prefix = "",
  omitIdentifiers = true,
): { field: string; before: string; after: string }[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  if (
    (before && typeof before === "object") ||
    (after && typeof after === "object")
  ) {
    return [
      ...new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]),
    ]
      .filter(
        (key) =>
          !/^(schema_version|revision|created_at|updated_at|(?:.*_)?sha256)$/.test(key) &&
          (!omitIdentifiers || !/_(?:id|ref)$/.test(key)),
      )
      .flatMap((key) =>
        fields(
          before?.[key],
          after?.[key],
          [
            prefix,
            /^\d+$/.test(key) ? String(Number(key) + 1) : (names[key] ?? key),
          ]
            .filter(Boolean)
            .join(" / "),
          omitIdentifiers,
        ),
      );
  }
  return [
    {
      field: prefix || "内容",
      before: before == null ? "（无）" : String(before),
      after: after == null ? "（无）" : String(after),
    },
  ];
}
function Changes({ view, work, onClipFeedback }: {
  view: any; work: WorkRef; onClipFeedback: (focus: VideoClipFocus) => void;
}) {
  if (transferKind(view.action)) return <TransferDetails key={view.proposal_id} view={view} />;
  if(["hetu.resources.create","hetu.resources.update"].includes(view.action)&&view.preview?.resource)return <ResourceProposal key={view.proposal_id} view={view}/>;
  if (["hetu.work_changes.apply", "hetu.work_changes.restore"].includes(view.action) && view.work_change_review)
    return <WorkChangeComparison key={view.proposal_sha256} review={view.work_change_review} work={work}
      proposal={{proposal_id: view.proposal_id, proposal_sha256: view.proposal_sha256}}
      onClipFeedback={view.action === "hetu.work_changes.apply" ? onClipFeedback : undefined}/>;
  if (view.action === "hetu.work_changes.methods.save") {
    if (view.work_change_review?.impact_requires_authorization)
      return <p role="status">请补齐关联作品的读取授权后查看试算。</p>;
    return <section aria-label="留存方法">
      <p>本方案保存方法和试算依据。下方为试算结果。</p>
      <WorkChangeComparison key={view.proposal_sha256} review={view.work_change_review} work={work}/>
    </section>;
  }
  if (view.action === "hetu.work_changes.methods.record_use") {
    if (view.work_change_review?.impact_requires_authorization)
      return <p role="status">请补齐关联作品的读取授权后查看使用记录。</p>;
    const {record} = view.preview;
    const diagnostic = record.evidence.transform_diagnostic;
    const retained = record.evidence.retained_method;
    return <section className="method-use-review" aria-label="方法使用记录">
      <p>{methodUseOutcomes[record.outcome] ?? record.outcome}</p>
      {record.goal && <p>创作目标 {record.goal}</p>}
      {record.note && <p>意见 {record.note}</p>}
      {record.evidence.error_code && <p>失败原因 {methodUseFailures[record.evidence.error_code] ?? record.evidence.error_code}</p>}
      {diagnostic && <p>发生在 {methodUsePhases[diagnostic.phase]}
        {diagnostic.line && `，第 ${diagnostic.line} 行${diagnostic.column ? `第 ${diagnostic.column} 列` : ""}`}</p>}
      {retained && <p>留存方法 {retained.title}</p>}
      <details>
        <summary>查看凭据</summary>
        {record.evidence.preview_sha256 && <p>原试算 <code>{record.evidence.preview_sha256}</code></p>}
        {record.evidence.change_ref && <p>正式变更 <code>{record.evidence.change_ref.sha256}</code></p>}
        <p>方法 <code>{record.evidence.execution.method_sha256}</code></p>
        {retained && <p>留存引用 <code>{retained.method_ref.sha256}</code></p>}
      </details>
      {view.work_change_review && <WorkChangeComparison key={view.proposal_sha256} review={view.work_change_review} work={work}
        change={record.evidence.change_ref}
        proposal={record.evidence.professional && !record.evidence.change_ref
          ? {proposal_id: view.proposal_id, proposal_sha256: view.proposal_sha256} : undefined}/>}
    </section>;
  }
  return (
    <section aria-label="方案具体变化">
      {view.changes.length ? (
        view.changes.map((change: any, index: number) => {
          let rows: ReturnType<typeof fields> | undefined;
          try {
            rows = fields(
              change.before === null ? null : JSON.parse(change.before),
              JSON.parse(change.after),
            );
          } catch {
            /* 正文和非 JSON 内容按文本差异展示。 */
          }
          return (
            <div className="proposal-change" key={index}>
              <h3>变化 {index + 1}</h3>
              {rows?.length ? (
                <table>
                  <thead>
                    <tr>
                      <th>项目</th>
                      <th>当前内容</th>
                      <th>方案内容</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.slice(0, 500).map((row, i) => (
                      <tr key={i}>
                        <th>{row.field}</th>
                        <td>{row.before}</td>
                        <td>{row.after}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : rows ? (
                <p>此项涉及记录信息，完整变化见下方固定预览。</p>
              ) : (
                <div className="compare">
                  <article>
                    <h4>当前内容</h4>
                    <pre>{change.before ?? "（新建）"}</pre>
                  </article>
                  <article>
                    <h4>方案内容</h4>
                    <pre>{change.after}</pre>
                  </article>
                </div>
              )}
              {rows && rows.length > 500 && (
                <p>此项变化较多，完整内容见下方固定详情。</p>
              )}
            </div>
          );
        })
      ) : (
        <p>此方案在执行时产生交付或外部操作，请核对下面的固定输入和预览。</p>
      )}
      <details>
        <summary>固定输入与完整预览</summary>
        <pre>
          {JSON.stringify(
            {
              action: view.action,
              input: view.input,
              preview: view.preview,
              changes: view.changes,
            },
            null,
            2,
          )}
        </pre>
      </details>
    </section>
  );
}
const methodUseOutcomes: Record<string, string> = {
  trial: "试算成功",
  failed: "试算失败",
  declined: "作者未采用",
  applied: "已正式应用",
};
const methodUseFailures: Record<string, string> = {
  "hetu.work_transform_failed": "转换程序运行失败",
  "hetu.budget_exceeded": "运行或结果超过限制",
  "invalid_input": "试算输入或结果格式无效",
  "revision_conflict": "引用的作品修订已变化",
  "hetu.blueprint_locked": "作品设定已锁定",
  "forbidden": "变更超出获权范围",
};
const methodUsePhases: Record<string, string> = {
  baseline: "读取固定依据",
  method: "校验方法",
  compile: "编译脚本",
  execute: "运行脚本",
  output: "校验变更结果",
  preview: "生成领域预览",
};

type ProposalRef = {proposal_id: string; proposal_sha256: string};
type WorkChangePatch = {byte_start: number; byte_end: number; quote: string; replacement: string};
type SourceContext = {prefix: string; suffix: string; byte_start: number; byte_end: number; size_bytes: number};

function ProposalSource({proposal, documentId, patch}: {proposal: ProposalRef; documentId: string; patch: WorkChangePatch}) {
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [context, setContext] = useState<SourceContext>();
  const [error, setError] = useState("");
  const {proposal_id, proposal_sha256} = proposal;
  const {byte_start, byte_end, quote} = patch;
  useEffect(() => {
    if (!open) return;
    let active = true;
    setContext(undefined);
    setError("");
    void desktop.management("source", {
      proposal_id, proposal_sha256, source: {document_id: documentId, byte_start},
    }).then(value => {
      if (!active) return;
      if (value.proposal_id !== proposal_id || value.proposal_sha256 !== proposal_sha256 ||
          value.document_ref.document_id !== documentId || value.span.byte_start !== byte_start ||
          value.span.byte_end !== byte_end || value.span.quote !== quote)
        throw new Error("原文位置与当前差异不一致。");
      setContext(value.context);
    }).catch(cause => {
      if (active) setError(cause instanceof Error ? cause.message : "原文未能读取。");
    });
    return () => { active = false; };
  }, [open, attempt, proposal_id, proposal_sha256, documentId, byte_start, byte_end, quote]);
  return <details className="work-change-source" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>查看原文位置</summary>
    {error ? <div><p role="alert">{error}</p><button onClick={() => setAttempt(value => value + 1)}>重试</button></div>
      : context ? <pre aria-label="固定原文上下文">{context.byte_start > 0 ? "…" : ""}{context.prefix}
        <mark>{quote || "〔插入点〕"}</mark>{context.suffix}{context.byte_end < context.size_bytes ? "…" : ""}</pre>
      : open && <p role="status">正在读取原文…</p>}
  </details>;
}

export type WorkChangeReview = {
  documents: {document_ref: {document_id: string}; title: string; patches: WorkChangePatch[]}[];
  restore?: {
    documents: {document_id: string; title: string}[];
    canon_changed: boolean;
    resource_count: number;
    resource_usage_count: number;
    media_count: number;
  };
  structure?: {previous_order: string[]; next_order: string[]; previous_titles?: string[]; next_titles?: string[]} | NovelDirectoryReview | EpisodeDirectoryReview;
  canon?: CanonChangeReview;
  resource_changes?: {before: ResourceChangeSide | null; after: ResourceChangeSide}[];
  resource_usages?: {before: ResourceUsageReview | null; after: ResourceUsageReview}[];
  media_changes?: {episode_title: string; before: MediaChangeSide; after: MediaChangeSide}[];
  plugin_changes?: {
    before: {owner_plugin_id: string; object_id: string; revision: number};
    candidate_ref?: {kind: string; sha256: string};
    next_title: string;
    previous_title: string;
    next_revision: number;
    content_review: {
      rework_changed?: boolean;
      abbreviated: boolean;
      fields: {path: string[]; before: ProfessionalValue; after: ProfessionalValue}[];
    };
  }[];
  impact?: ImpactPath[];
  impact_requires_authorization?: boolean;
  impact_unavailable_reason?: string;
  coverage?: {
    document_count: number;
    document_range_count?: number;
    ranged_document_count?: number;
    resource_count: number;
    media_count: number;
    canon: "fixed" | "missing";
    canon_field_count?: number;
    resource_usage_count?: number;
    episode_count?: number;
    plugin_object_count?: number;
    partial_plugin_object_count?: number;
    plugin_field_count?: number;
    partial_impact_plugin_object_count?: number;
    impact_plugin_field_count?: number;
    plugin_candidate_count?: number;
    derived_asset_count?: number;
    work_link_count?: number;
    work_link_granularity?: "work_revision";
  };
};

type CanonChangeEntity = {
  entity_ref: string;
  section: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
};
type CanonChangeReview = {
  entities: CanonChangeEntity[];
  referenced_names?: Record<"before" | "after", Record<string, string>>;
};

function CanonChanges({review, historical}: {review: CanonChangeReview; historical: boolean}) {
  const sides = [
    {key: "before", label: historical ? "变更前设定" : "当前设定"},
    {key: "after", label: historical ? "变更后设定" : "新设定"},
  ] as const;
  return <section aria-label="设定改动">
    <h3>设定改动</h3>
    {review.entities.map(entity => {
      const kind = canonKinds.find(item => item.section === entity.section);
      const entry = entity.after ?? entity.before;
      const title = kind && entry ? entityName({...kind, value: entry}) : "设定条目";
      return <section key={entity.entity_ref} aria-label={title}>
        <h4>{title}{kind && <> <small>{kind.label}</small></>}</h4>
        <div className="work-change-pair">
          {sides.map(({key, label}) => {
            const value = entity[key];
            const name = (reference: string) => {
              const fixed = review.referenced_names?.[key]?.[reference];
              if (fixed) return fixed;
              const linked = review.entities.find(item => item.entity_ref === reference);
              const linkedKind = canonKinds.find(item => item.section === linked?.section);
              const linkedValue = linked?.[key];
              return linkedKind && linkedValue ? entityName({...linkedKind, value: linkedValue}) : undefined;
            };
            const other = key === "before" ? entity.after : entity.before;
            const sideTitle = value && kind ? entityName({...kind, value}) : undefined;
            const status = value?.archived === true ? "已归档" : other?.archived === true ? "使用中" : "";
            return <div key={key} role="group" aria-label={label}>
              <h5>{label}</h5>
              {value && kind ? <>
                {sideTitle !== title && <p><strong>{sideTitle}</strong></p>}
                {status && <p>{status}</p>}
                <CanonEntityDetails entity={value} kind={kind.kind} name={name}/>
              </> : !value && <p>{key === "before" ? "尚无此条目" : "已移除"}</p>}
            </div>;
          })}
        </div>
        <details>
          <summary>查看字段差异</summary>
          <dl>{fields(entity.before, entity.after, "", false).map(row => <div className="work-change-field" key={row.field}>
            <dt>{row.field}</dt><dd aria-label={sides[0].label}>{row.before}</dd>
            <dd aria-label={sides[1].label}>{row.after}</dd>
          </div>)}</dl>
        </details>
      </section>;
    })}
  </section>;
}
type ProfessionalValue = string | number | boolean | null | {collection: true};

function professionalValue(value: ProfessionalValue) {
  if (value === null) return "无";
  if (typeof value === "boolean") return value ? "是" : "否";
  if (typeof value === "object") return "复合内容";
  return String(value);
}
type ResourceChangeSide = {
  content: {
    title: string;
    category: string;
    body: string;
    tags: string[];
    source_notes: string;
    entity_refs: {kind: string; entity_id: string; blueprint_revision: number}[];
  };
  state: string;
  resource_ref: {resource_id: string; revision: number; sha256: string} | null;
};
type VolumeRow = {volume_id: string; title: string};
type TimeBase = {numerator: number; denominator: number};
type ClipRange = {start_tick: number; end_tick: number};
type MediaAssetRef = {asset_id: string; revision: number; sha256: string};
type MediaRef = VideoResultReference["media_ref"];
type ReviewClip = {
  source_media_ref: MediaRef;
  source_title: string;
  source_range: ClipRange;
  source_time_base: TimeBase;
  output_range: ClipRange;
  output_time_base: TimeBase;
};
type MediaChangeSide = {
  title: string;
  asset_ref: MediaAssetRef;
  media_ref: MediaRef | null;
  derivation?: {tool: string; method_sha256: string; asset_refs: MediaAssetRef[];
    method?: {tool_version: string; source: string}};
  timing?: {stream_index: number; time_base: TimeBase; duration_ticks: number;
    feedback_linked: boolean; feedback_output_range: ClipRange | null};
  caption_tracks: {id: string; label: string; language?: string; asset_ref: MediaAssetRef}[];
  clip_mappings: ReviewClip[];
};
type ImpactClip = {
  source_title: string;
  source_range: ClipRange;
  source_time_base: TimeBase;
  output_range: ClipRange;
  output_time_base: TimeBase;
  coverage: string;
  query_overlap?: ClipRange;
  source_untraced_ranges?: ClipRange[];
  source_clips: ImpactClip[];
};
type ImpactScene = {
  scene_id?: string;
  heading: string;
  episode_number?: number | null;
  scene_number: number;
  document_ref: {document_id: string; revision_id: string; sha256: string};
  range: {byte_start: number; byte_end: number};
  canon_registration?: "location" | "character";
  novel_sources?: {title: string; quote: string; quote_truncated: boolean; stale: boolean}[];
};
type ImpactPluginResult = {
  work_ref: WorkRef;
  owner_plugin_id: string;
  object_id: string;
  revision: number;
  sha256: string;
  title: string;
  status: string;
};
type ImpactPath = {
  direction?: "upstream";
  source: {
    title: string;
    quote?: string;
    canon_source?: "registered_scene";
    resource_usage?: {title: string; role: string};
    canon_entity?: {
      title: string;
      entity_ref: {blueprint_revision: number};
      registered_ref?: {blueprint_revision: number};
    };
  };
  status: string;
  production?: {archived: boolean};
  adaptation?: {archived: boolean};
  registered_targets?: {adaptation_status: "found" | "missing"; production_status?: "found" | "missing" | "not_checked"};
  script_scope?: "selected" | "episode_directory";
  passage_coverage?: {
    status: "complete" | "partial" | "unmapped" | "not_checked";
    gaps: {byte_start: number; byte_end: number; quote: string}[];
  };
  scripts: {title: string; status: string; script_changed?: boolean; scenes: ImpactScene[];
    registered_canon_ref?: {revision: number}; canon_registration_source?: "adaptation_link"}[];
  scene_candidates?: {
    work_title: string; document_title: string; scene: ImpactScene;
    reason: string; current_revision_id: string; archived: boolean;
  }[];
  media: {title: string; status: string; range?: ClipRange; time_base?: TimeBase;
    clips: ImpactClip[]; untraced_ranges?: ClipRange[]}[];
  plugin_objects: ImpactPluginResult[];
  plugin_scope?: {script: string; video?: string};
};
const impactLabels: Record<string, string> = {
  archived: "已归档或解除关联",
  registered: "已核对登记来源",
  no_mapping: "缺少来源映射",
  no_match: "已选范围内无匹配",
  no_matching_scene: "已选剧本中未核对到匹配场次",
  no_adaptation_link: "原著与所选剧本之间没有活动改编关联",
  partially_registered: "部分区间可追溯",
  source_revision_changed: "原著修订已更新，需重核",
  resource_revision_changed: "资料修订已更新，需重核用法",
  resource_usage_archived: "资料用法已归档",
  canon_revision_changed: "设定版本需要复核",
  canon_scene_kind_unregistered: "改编骨架可按人物和地点直接核对",
  other_canon: "骨架使用另一份设定集",
  no_registered_canon_usage: "所查范围内没有登记的设定用法",
  resource_usage_without_span: "资料仅登记了插入位置，需要补充原文区间",
  script_revision_changed: "媒体引用了不同剧本修订",
  other_script: "媒体登记了另一部剧本",
  no_matching_novel_source: "场次缺少所选小说的原文映射",
};
const pluginScopeLabels: Record<string, string> = {
  selected: "已选范围",
  retained_work_results: "已登记成果目录",
};

function tickSeconds(tick: number, timeBase: TimeBase) {
  return Number((tick * timeBase.numerator / timeBase.denominator).toFixed(3));
}

function impactTime(range: ClipRange, timeBase: TimeBase) {
  return `${tickSeconds(range.start_tick, timeBase)} 至 ${tickSeconds(range.end_tick, timeBase)} 秒`;
}

function ImpactUntracedRanges({ranges, timeBase}: {ranges?: ClipRange[]; timeBase: TimeBase}) {
  if (!ranges?.length) return null;
  return <p>尚未完整追到场次的区间 {ranges.map(range => impactTime(range, timeBase)).join("、")}</p>;
}

function ImpactMediaSource({proposal, selection, label}: {
  proposal: ProposalRef; selection: ImpactMediaSelection; label: string;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <div>
    <button ref={trigger} type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{label}</button>
    {open && <section aria-label={label} className="work-impact-clip">
      <MediaPreview impact={{...proposal, source: {impact_media: selection}}}/>
      <button type="button" onClick={() => {
        setOpen(false);
        trigger.current?.focus();
      }}>返回影响结果</button>
    </section>}
  </div>;
}

function ImpactClips({clips, proposal, media, parent = []}: {
  clips: ImpactClip[]; proposal?: ProposalRef;
  media: {path_index: number; media_index: number}; parent?: number[];
}) {
  return <ul>{clips.map((clip, index) => {
    const clip_path = [...parent, index];
    return <li key={index}>
      {clip.source_title}（{impactTime(clip.source_range, clip.source_time_base)}）
      → 本版 {impactTime(clip.query_overlap ?? clip.output_range, clip.output_time_base)}
      {clip.coverage === "partial" && "（部分区间）"}
      {clip.query_overlap && `（${impactLabels[clip.coverage]}）`}
      <ImpactUntracedRanges ranges={clip.source_untraced_ranges} timeBase={clip.source_time_base}/>
      {proposal && <div className="work-impact-playback">
        <ImpactMediaSource proposal={proposal} selection={{...media, clip_path, side: "source"}} label="查看源片区间"/>
        <ImpactMediaSource proposal={proposal} selection={{...media, clip_path, side: "output"}} label="查看本版区间"/>
      </div>}
      {!!clip.source_clips.length &&
        <ImpactClips clips={clip.source_clips} proposal={proposal} media={media} parent={clip_path}/>}
    </li>;
  })}</ul>;
}

function impactSceneLabel(scene: ImpactScene) {
  const registration = scene.canon_registration === "location" ? "（登记地点）" :
    scene.canon_registration === "character" ? "（登记出场人物）" : "";
  const episode = scene.episode_number ? `第 ${scene.episode_number} 集` : "";
  return `${episode}第 ${scene.scene_number} 场 ${scene.heading}${registration}`;
}

function ImpactSceneSource({proposal, pathIndex, scene, candidateIndex}: {
  proposal: ProposalRef; pathIndex: number; scene: ImpactScene; candidateIndex?: number;
}) {
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<{content: string; next_offset: number | null}>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLElement>(null);
  const reading = useRef(false);
  async function read(offset = 0) {
    if (reading.current) return;
    reading.current = true;
    setLoading(true);
    setError("");
    try {
      const location = candidateIndex !== undefined ? {candidate_index: candidateIndex} :
        scene.scene_id ? {scene_id: scene.scene_id} :
          {revision_id: scene.document_ref.revision_id, byte_start: scene.range.byte_start};
      const result = await desktop.management("source", {...proposal, source: {
        document_id: scene.document_ref.document_id,
        impact_scene: {path_index: pathIndex, offset, ...location},
      }});
      const {evidence} = result;
      const {document_ref, range} = scene;
      if (result.proposal_sha256 !== proposal.proposal_sha256 ||
          result.proposal_id !== proposal.proposal_id || (result.scene_id ?? undefined) !== scene.scene_id ||
          result.path_index !== pathIndex || result.candidate_index !== candidateIndex ||
          evidence.document_ref.document_id !== document_ref.document_id ||
          evidence.document_ref.revision_id !== document_ref.revision_id || evidence.document_ref.sha256 !== document_ref.sha256 ||
          evidence.scene.range.byte_start !== range.byte_start || evidence.scene.range.byte_end !== range.byte_end ||
          evidence.offset !== offset)
        throw Error("场次原文与方案中的固定位置不一致。");
      setPage(previous => ({
        content: (offset ? previous?.content ?? "" : "") + evidence.content,
        next_offset: evidence.next_offset,
      }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法读取场次原文。");
    } finally {
      reading.current = false;
      setLoading(false);
    }
  }
  return <details open={open} onToggle={event => {
    setOpen(event.currentTarget.open);
    if (event.currentTarget.open && !page && !error) void read();
  }}>
    <summary ref={trigger}>{impactSceneLabel(scene)}</summary>
    {page && <ScreenplayText text={page.content} title="" aria-label="固定场次原文"/>}
    {loading && <p role="status">正在读取场次…</p>}
    {error && <p role="alert">{error}</p>}
    {(error || page?.next_offset != null) && <button type="button" disabled={loading}
      onClick={() => void read(page?.next_offset ?? 0)}>{error ? "重试读取场次" : "继续阅读场次"}</button>}
    {page && <button type="button" onClick={() => {
      setOpen(false);
      trigger.current?.focus({preventScroll: true});
    }}>返回场次列表</button>}
  </details>;
}

function ImpactPluginSource({proposal, pathIndex, resultIndex, item}: {
  proposal: ProposalRef; pathIndex: number; resultIndex: number; item: ImpactPluginResult;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [view, setView] = useState<{
    content: string; sha256: string; next?: number;
    sources: {title: string; source_ref: {kind: string; revision?: number}}[];
  }>();
  const pending = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);

  async function read() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    const offset = view?.next ?? 0;
    try {
      const result = await desktop.management("source", {...proposal, source: {
        impact_plugin: {path_index: pathIndex, result_index: resultIndex, offset},
      }});
      const {evidence, selector} = result;
      const page = evidence.page;
      if (result.proposal_id !== proposal.proposal_id || result.proposal_sha256 !== proposal.proposal_sha256 ||
          selector.path_index !== pathIndex || selector.result_index !== resultIndex ||
          !sameWork(evidence.work_ref, item.work_ref) || evidence.owner_plugin_id !== item.owner_plugin_id ||
          evidence.object_id !== item.object_id || evidence.revision !== item.revision || evidence.sha256 !== item.sha256 ||
          evidence.status !== item.status || page.range.byte_start !== offset || (view && view.sha256 !== page.sha256))
        throw Error("专业成果与原方案中的固定版本不一致。");
      setView({
        content: (view?.content ?? "") + page.content, sha256: page.sha256,
        next: page.next_range?.byte_start, sources: evidence.sources,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法读取专业成果。");
    } finally {
      pending.current = false;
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
      if (!view) void read();
    }}>查看成果</button>
    {open && <section aria-label={`固定成果 ${item.title}`} aria-busy={busy}>
      {view && <>
        <p>第 {item.revision} 版</p>
        <ul aria-label="已匹配的来源">{view.sources.map(({title, source_ref}, index) => <li key={index}>
          {source_ref.kind === "document" ? "文稿" : "素材"} {title}
          {source_ref.revision === undefined ? "" : ` 第 ${source_ref.revision} 版`}
        </li>)}</ul>
        <details>
          <summary>查看成果数据</summary>
          <pre className="work-impact-content">{view.content}</pre>
          {view.next !== undefined && !error && <button type="button" disabled={busy} onClick={() => void read()}>
            继续读取成果
          </button>}
        </details>
      </>}
      {busy && <p role="status">正在读取成果…</p>}
      {error && <p role="alert">{error} <button type="button" onClick={() => void read()}>重试</button></p>}
      <button type="button" onClick={close}>返回影响结果</button>
    </section>}
  </>;
}

function WorkImpact({paths, proposal}: {paths: ImpactPath[]; proposal?: ProposalRef}) {
  return <section className="work-change-impact" aria-label="跨作品影响">
    <h3>跨作品影响</h3>
    {paths.map((path, index) => <section key={index} aria-label={path.source.title}>
      <h4>{path.source.title}</h4>
      {path.source.canon_entity && path.source.canon_source !== "registered_scene" && <p>
        设定 <strong>{path.source.canon_entity.title}</strong>（第 {path.source.canon_entity.entity_ref.blueprint_revision} 版）
        {path.source.canon_entity.registered_ref &&
          path.source.canon_entity.registered_ref.blueprint_revision !== path.source.canon_entity.entity_ref.blueprint_revision &&
          `，资料关联第 ${path.source.canon_entity.registered_ref.blueprint_revision} 版`}
      </p>}
      {path.source.canon_source === "registered_scene" && path.source.canon_entity && <p>
        核对已登记场次（设定第 {path.source.canon_entity.entity_ref.blueprint_revision} 版）
      </p>}
      {path.source.resource_usage && <p>
        <strong>{path.source.resource_usage.title}</strong>（{path.source.resource_usage.role}）
      </p>}
      {path.source.quote && <blockquote>{path.source.quote}</blockquote>}
      {path.status !== "candidate_review" && <p>{impactLabels[path.status]}</p>}
      {path.passage_coverage?.status === "not_checked" && <p>所选范围内没有可核对的剧本。</p>}
      {!!path.passage_coverage?.gaps.length && <section aria-label="原文缺少场次映射">
        <h5>原文缺少场次映射</h5>
        <p>{path.script_scope === "selected" ? "核对范围为已选剧本。" : "核对范围为分集目录。"}</p>
        <ul>{path.passage_coverage.gaps.map(gap => <li key={gap.byte_start}>
          <blockquote>{gap.quote}</blockquote>
        </li>)}</ul>
      </section>}
      {path.scripts.map((script, scriptIndex) => <div key={scriptIndex}>
        <p><strong>{script.title}</strong>（{impactLabels[script.status]}
          {script.script_changed && "，沿旧版场次映射"}
          {script.registered_canon_ref &&
            `，${script.canon_registration_source === "adaptation_link" ? "改编关系" : "改编骨架"}登记第 ${script.registered_canon_ref.revision} 版设定`}）</p>
        {!!script.scenes.length && <ul>{script.scenes.map(scene => <li key={scene.scene_id ??
          `${scene.document_ref.revision_id}-${scene.range.byte_start}`}>
          {proposal ? <ImpactSceneSource proposal={proposal} pathIndex={index} scene={scene}/> :
            impactSceneLabel(scene)}
          {!!scene.novel_sources?.length && <ul aria-label="原著依据">{scene.novel_sources.map((source, sourceIndex) =>
            <li key={sourceIndex}><strong>{source.title}</strong>{source.stale && "（原著已有新修订）"}
              <blockquote>{source.quote}{source.quote_truncated && "…"}</blockquote>
            </li>)}</ul>}
        </li>)}</ul>}
      </div>)}
      {!!path.scene_candidates?.length && <section aria-label="待核对场次">
        <h5>待核对场次</h5>
        <ul>{path.scene_candidates.map((candidate, candidateIndex) => <li key={candidateIndex}>
          <p>{candidate.work_title} / {candidate.document_title}
            {candidate.archived ? "（已归档）" :
              candidate.current_revision_id !== candidate.scene.document_ref.revision_id && "（剧本已有新版）"}</p>
          <p>Agent 判断 {candidate.reason}</p>
          {proposal ? <ImpactSceneSource proposal={proposal} pathIndex={index} scene={candidate.scene}
            candidateIndex={candidateIndex}/> : impactSceneLabel(candidate.scene)}
        </li>)}</ul>
      </section>}
      {path.production?.archived && <p>视频制作关联已解除。</p>}
      {path.registered_targets?.production_status === "missing" && <p>所选剧本与视频之间没有活动制作关联。</p>}
      {path.adaptation?.archived && path.direction === "upstream" && <p>改编关联已解除。</p>}
      {path.media.map((media, media_index) => <div key={media_index}>
        <p>{path.direction === "upstream" && media.range && media.time_base
          ? <strong>{impactTime(media.range, media.time_base)}</strong>
          : <strong>{media.title}</strong>}（{impactLabels[media.status]}）</p>
        {media.time_base && <ImpactUntracedRanges ranges={media.untraced_ranges} timeBase={media.time_base}/>}
        {proposal && (path.direction === "upstream" || media.status === "registered") &&
          <ImpactMediaSource proposal={proposal} selection={{path_index: index, media_index}}
            label={path.direction === "upstream" ? "查看所选区间" : "查看整段"}/>}
        {!!media.clips.length && <ImpactClips clips={media.clips} proposal={proposal}
          media={{path_index: index, media_index}}/>}
      </div>)}
      {path.plugin_scope && <p>专业成果核验范围　改编{pluginScopeLabels[path.plugin_scope.script]}
        {path.plugin_scope.video && `、制作${pluginScopeLabels[path.plugin_scope.video]}`}
      </p>}
      {!!path.plugin_objects.length && <ul aria-label="专业成果">{path.plugin_objects.map((item, resultIndex) => <li key={resultIndex}>
        <span>{item.title}（{impactLabels[item.status]}）</span>
        {proposal && (item.status === "registered" || item.status === "partially_registered") &&
          <ImpactPluginSource proposal={proposal} pathIndex={index} resultIndex={resultIndex} item={item}/>}
      </li>)}</ul>}
    </section>)}
  </section>;
}
type ResourceUsageReview = {
  resource_title: string;
  document_title: string;
  target_ref: {quote: string};
  role: string;
  archived: boolean;
};
type ChapterRow = {title: string; volume_id: string | null};
type EpisodeRow = {
  episode_id?: string;
  title: string;
  archived: boolean;
  new_episode?: {plan?: string; brief?: string};
};
type EpisodeDirectoryReview = {previous_episodes: EpisodeRow[]; next_episodes: EpisodeRow[]};
type NovelDirectoryReview = {
  previous_volumes: VolumeRow[];
  next_volumes: VolumeRow[];
  previous_chapters: ChapterRow[];
  next_chapters: ChapterRow[];
  archive?: {title: string}[];
};

function NovelDirectorySide({volumes, chapters}: {volumes: VolumeRow[]; chapters: ChapterRow[]}) {
  const groups = volumes.map(volume => ({
    name: volume.title, items: chapters.filter(chapter => chapter.volume_id === volume.volume_id),
  }));
  const loose = chapters.filter(chapter => chapter.volume_id === null);
  if (loose.length) groups.unshift({name: "未分卷", items: loose});
  return groups.length ? groups.map((group, index) => <div key={index}>
    <h5>{group.name}</h5>
    {group.items.length
      ? <ol>{group.items.map((chapter, index) => <li key={index}>{chapter.title}</li>)}</ol>
      : <p>空卷</p>}
  </div>) : <p>空目录</p>;
}

function EpisodeDirectorySide({episodes, historical}: {episodes: EpisodeRow[]; historical?: boolean}) {
  return <ol>{episodes.map((episode, position) => <li key={episode.episode_id ?? position}>
    {episode.title}{episode.archived ? "（已归档）" : ""}
    {episode.new_episode && <>
      {historical ? "（已新增）" : "（将新增）"}
      {(episode.new_episode.plan || episode.new_episode.brief) &&
        <div>{episode.new_episode.plan || episode.new_episode.brief}</div>}
    </>}
  </li>)}</ol>;
}

function ResourceUsageSide({usage}: {usage: ResourceUsageReview | null}) {
  if (!usage) return <p>尚无此用法</p>;
  return <>
    <p><strong>{usage.resource_title}</strong>{usage.archived ? "（已归档）" : ""}</p>
    <p>{usage.document_title}（{usage.role}）</p>
    <p>{usage.target_ref.quote}</p>
  </>;
}

function ResourceChangeDetails({resource}: {resource: ResourceChangeSide | null}) {
  if (!resource) return <p>尚无此资料</p>;
  const {title, category, body, tags, source_notes, entity_refs} = resource.content;
  const status: Record<string, string> = {draft: "草稿", adopted: "已采用", archived: "已归档"};
  return <>
    <p><strong>{title}</strong></p>
    <p>{resourceCategories[category] ?? category}（{status[resource.state] ?? resource.state}）</p>
    {body && <pre aria-label="资料正文">{body}</pre>}
    {source_notes && <p>来源说明　{source_notes}</p>}
    {!!tags.length && <p>标签　{tags.join("、")}</p>}
    {!!entity_refs.length && <details>
      <summary>设定关联（{entity_refs.length}）</summary>
      <ul>{entity_refs.map((ref, index) => <li key={index}>
        <code>{ref.entity_id}</code>（修订 {ref.blueprint_revision}）
      </li>)}</ul>
    </details>}
  </>;
}

function FixedClipPreview({work, clip}: {work: WorkRef; clip: ReviewClip}) {
  const [fixed, setFixed] = useState<any>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const {source_media_ref, source_range, source_time_base} = clip;
  const {media_id, revision, sha256} = source_media_ref;
  useEffect(() => {
    let active = true;
    setFixed(undefined);
    setError("");
    void desktop.video("media", {media_ref: {media_id, revision, sha256}}).then(value => {
      if (!active) return;
      if (!sameWork(value.media.work_ref, work) || value.media_ref.media_id !== media_id ||
          value.media_ref.revision !== revision || value.media_ref.sha256 !== sha256)
        throw Error("原片的作品或修订无法核对。");
      setFixed(value);
    }).catch(cause => {
      if (active) setError(cause instanceof Error ? cause.message : "无法读取原片。");
    });
    return () => { active = false; };
  }, [work, media_id, revision, sha256, attempt]);
  const start = source_range.start_tick * source_time_base.numerator / source_time_base.denominator;
  const seekTo = React.useMemo(() => ({seconds: start}), [start]);
  if (error) return <div><p role="alert">{error}</p>
    <button type="button" onClick={() => setAttempt(value => value + 1)}>重试读取原片</button></div>;
  if (!fixed) return <p role="status">正在读取原片…</p>;
  return <MediaPreview asset={fixed.asset} sha256={fixed.media.asset_ref.sha256} seekTo={seekTo}/>;
}

function MediaChangeClip({work, clip}: {work: WorkRef; clip: ReviewClip}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <li>
    {clip.source_title}（{impactTime(clip.source_range, clip.source_time_base)}）
    → 本版 {impactTime(clip.output_range, clip.output_time_base)}
    <div><button ref={trigger} type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
      {open ? "收起原片" : "查看原片"}
    </button></div>
    {open && <section aria-label={`原片 ${clip.source_title}`}>
      <FixedClipPreview work={work} clip={clip}/>
      <button type="button" onClick={() => {
        setOpen(false);
        trigger.current?.focus({preventScroll: true});
      }}>返回差异</button>
    </section>}
  </li>;
}

function ReplacementVideoPreview({reference, work}: {reference: MediaAssetRef; work: WorkRef}) {
  const [asset, setAsset] = useState<any>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const {asset_id, revision, sha256} = reference;
  useEffect(() => {
    let active = true;
    setAsset(undefined);
    setError("");
    void desktop.read("hetu.assets.get", {asset_id, revision}).then(response => {
      if (!active) return;
      const fixed = data(response);
      if (!sameWork(fixed.asset?.work_ref, work) || fixed.asset?.asset_id !== asset_id ||
          fixed.asset?.revision !== revision || fixed.sha256 !== sha256)
        throw Error("视频素材的作品或修订无法核对。");
      setAsset(fixed.asset);
    }).catch(cause => {
      if (active) setError(cause instanceof Error ? cause.message : "无法读取视频素材。");
    });
    return () => {active = false;};
  }, [work, asset_id, revision, sha256, attempt]);
  if (error) return <div><p role="alert">{error}</p>
    <button type="button" onClick={() => setAttempt(value => value + 1)}>重试读取视频</button></div>;
  if (!asset) return <p role="status">正在读取视频…</p>;
  return <MediaPreview asset={asset} sha256={sha256}/>;
}

function MediaChangeDetails({media, work, replaced}: {media: MediaChangeSide; work: WorkRef; replaced: boolean}) {
  const [playing, setPlaying] = useState(false);
  const timing = media.timing;
  return <>
    <p><strong>{media.title}</strong></p>
    {timing && <>
      <p>时长 {tickSeconds(timing.duration_ticks, timing.time_base)} 秒</p>
      {timing.feedback_linked && <p>返工意见落点 {timing.feedback_output_range
        ? impactTime(timing.feedback_output_range, timing.time_base) : "未定位"}</p>}
      <details><summary>视频时间坐标</summary>
        <p>流索引 {timing.stream_index}，时基 {timing.time_base.numerator}/{timing.time_base.denominator}，共 {timing.duration_ticks} 刻度</p>
      </details>
    </>}
    {replaced && <div>
      <button type="button" aria-expanded={playing} onClick={() => setPlaying(!playing)}>
        {playing ? "收起视频" : "预览视频"}
      </button>
      {playing && <ReplacementVideoPreview key={media.asset_ref.sha256} reference={media.asset_ref} work={work}/>}
    </div>}
    {media.derivation && <details>
      <summary>派生来源与处理方法</summary>
      <p>{media.derivation.tool}{media.derivation.method && ` ${media.derivation.method.tool_version}`}</p>
      <p>来源 {media.derivation.asset_refs.length} 项</p>
      {media.derivation.method && <pre>{media.derivation.method.source}</pre>}
      <code>{media.derivation.method_sha256}</code>
    </details>}
    <h5>字幕轨</h5>
    {media.caption_tracks.length ? <ul>{media.caption_tracks.map(track => <li key={track.id}>
      {track.label}{track.language && `（${track.language}）`}
      <details><summary>字幕素材修订 {track.asset_ref.revision}</summary><code>{track.asset_ref.sha256}</code></details>
    </li>)}</ul> : <p>无字幕轨</p>}
    <h5>镜头来源</h5>
    {media.clip_mappings.length ? <ul>{media.clip_mappings.map((mapping, index) =>
      <MediaChangeClip key={index} work={work} clip={mapping}/>)}</ul> : <p>无镜头来源映射</p>}
    <details><summary>素材修订 {media.asset_ref.revision}</summary><code>{media.asset_ref.sha256}</code></details>
  </>;
}

export function WorkChangeComparison({review, work, historical = false, proposal, change, onClipFeedback}: {
  review: WorkChangeReview; work: WorkRef; historical?: boolean; proposal?: ProposalRef;
  change?: {change_id: string; sha256: string};
  onClipFeedback?: (focus: VideoClipFocus) => void;
}) {
  const {structure, coverage, restore} = review;
  async function readPluginChange(plugin_change: PluginChangeSelection) {
    const result = proposal
      ? await desktop.management("source", {...proposal, source: {plugin_change}})
      : await desktop.workChanges("review", {change_ref: change, plugin_change});
    const matches = proposal
      ? result.proposal_id === proposal.proposal_id && result.proposal_sha256 === proposal.proposal_sha256
      : result.change_ref?.change_id === change?.change_id && result.change_ref?.sha256 === change?.sha256;
    if (!matches || !sameWork(result.work_ref, work) || result.comparison?.candidate_sha256 !== plugin_change.candidate_sha256)
      throw new Error("专业对照与当前记录不一致。");
    return result.comparison;
  }
  return <section className="work-change-review" aria-label="整组改动">
    {restore && <section aria-label="撤销范围">
      <h3>撤销范围</h3>
      <p>恢复后的内容会保存为新修订。</p>
      {!!restore.documents.length && <ul>
        {restore.documents.map((document, index) => <li key={index}>{document.title}</li>)}
      </ul>}
      {restore.canon_changed && <p>恢复作品设定。</p>}
      {!!restore.resource_count && <p>恢复 {restore.resource_count} 份资料。</p>}
      {!!restore.resource_usage_count && <p>恢复 {restore.resource_usage_count} 条资料用法。</p>}
      {!!restore.media_count && <p>恢复 {restore.media_count} 项视频成果。</p>}
    </section>}
    {coverage && <section aria-label="固定依据">
      <h3>固定依据</h3>
      <p>文稿 {coverage.document_count} 篇，资料 {coverage.resource_count} 份，媒体 {coverage.media_count} 项。</p>
      {coverage.ranged_document_count !== undefined && <p>其中 {coverage.ranged_document_count} 篇文稿仅读取所选的 {coverage.document_range_count} 处正文。</p>}
      <p>{coverage.canon === "fixed" ? "已固定设定修订。" : "当前作品尚无设定集。"}
        {coverage.episode_count === undefined ? "" : `已固定 ${coverage.episode_count} 个分集。`}
        {coverage.plugin_object_count === undefined ? "" : `已固定 ${coverage.plugin_object_count} 项专业成果。`}
        {coverage.plugin_candidate_count === undefined ? "" : `已比较 ${coverage.plugin_candidate_count} 份专业候选。`}
        {coverage.derived_asset_count === undefined ? "" : `已固定 ${coverage.derived_asset_count} 项派生素材。`}
        {coverage.resource_usage_count === undefined ? "" : `已核对 ${coverage.resource_usage_count} 条登记的资料用法。`}
        {coverage.work_link_count ? `已固定 ${coverage.work_link_count} 项跨作品关系及其作品修订。` : ""}</p>
      {coverage.partial_plugin_object_count !== undefined && <p>其中 {coverage.partial_plugin_object_count} 项专业成果仅读取所选的 {coverage.plugin_field_count} 个字段。</p>}
      {coverage.canon_field_count !== undefined && <p>{coverage.canon_field_count === 0
        ? "试算只引用设定修订。"
        : `试算读取所选的 ${coverage.canon_field_count} 个设定字段。`}</p>}
      {coverage.partial_impact_plugin_object_count !== undefined && <p>已选取 {coverage.partial_impact_plugin_object_count} 项关联专业成果中的 {coverage.impact_plugin_field_count} 个字段。</p>}
      <p>覆盖范围限于所选对象及已登记的关系。</p>
    </section>}
    {review.impact_requires_authorization && <section aria-label="跨作品影响">
      <h3>跨作品影响</h3><p>{review.impact_unavailable_reason ?? "请核对来源作品的读取权限。"}</p>
    </section>}
    {!!review.impact?.length && <WorkImpact paths={review.impact} proposal={proposal}/>}
    {review.documents.map(document => <section key={document.document_ref.document_id}>
      <h3>{document.title}</h3>
      {document.patches.map(patch => <div className="work-change-pair" key={patch.byte_start}>
        <div><h4>原文</h4><p>{patch.quote || "（插入）"}</p></div>
        <div><h4>替换为</h4><p>{patch.replacement || "（删除）"}</p></div>
        {proposal && <ProposalSource proposal={proposal} documentId={document.document_ref.document_id} patch={patch}/>}
      </div>)}
    </section>)}
    {structure && "previous_volumes" in structure && <section aria-label="卷章目录变化">
      <h3>卷章目录</h3>
      <div className="work-change-pair">
        <div><h4>{historical ? "变更前目录" : "当前目录"}</h4>
          <NovelDirectorySide volumes={structure.previous_volumes} chapters={structure.previous_chapters}/></div>
        <div><h4>{historical ? "变更后目录" : "新目录"}</h4>
          <NovelDirectorySide volumes={structure.next_volumes} chapters={structure.next_chapters}/></div>
      </div>
      {!!structure.archive?.length && <div>
        <h4>{historical ? "已归档章节" : "将归档章节"}</h4>
        <ul>{structure.archive.map((chapter, index) => <li key={index}>{chapter.title}</li>)}</ul>
      </div>}
    </section>}
    {structure && "previous_episodes" in structure && <section aria-label="分集目录变化">
      <h3>分集目录</h3>
      <div className="work-change-pair">
        <div><h4>{historical ? "变更前目录" : "当前目录"}</h4>
          <EpisodeDirectorySide episodes={structure.previous_episodes}/></div>
        <div><h4>{historical ? "变更后目录" : "新目录"}</h4>
          <EpisodeDirectorySide episodes={structure.next_episodes} historical={historical}/></div>
      </div>
    </section>}
    {structure && "previous_order" in structure && <section>
      <h3>目录顺序</h3>
      <div className="work-change-pair">
        <div><h4>{historical ? "变更前顺序" : "当前顺序"}</h4><ol>{structure.previous_order.map((id, index) =>
          <li key={id}>{structure.previous_titles?.[index] || `原第 ${index + 1} 项`}</li>)}</ol></div>
        <div><h4>{historical ? "变更后顺序" : "新顺序"}</h4><ol>{structure.next_order.map((id, index) =>
          <li key={id}>{structure.next_titles?.[index] || `原第 ${structure.previous_order.indexOf(id) + 1} 项`}</li>)}</ol></div>
      </div>
    </section>}
    {review.canon && <CanonChanges review={review.canon} historical={historical}/>}
    {!!review.resource_changes?.length && <section aria-label="资料条目变化">
      <h3>资料条目</h3>
      {review.resource_changes.map(({before, after}, index) => <div className="work-change-pair" key={index}>
        <div><h4>变更前</h4><ResourceChangeDetails resource={before}/></div>
        <div><h4>变更后</h4><ResourceChangeDetails resource={after}/></div>
      </div>)}
    </section>}
    {!!review.media_changes?.length && <section aria-label="视频成果变化">
      <h3>视频成果</h3>
      {review.media_changes.map(({episode_title, before, after}, index) => <section key={index}>
        <h4>{episode_title}</h4>
        <div className="work-change-pair">
          <div><h4>变更前</h4><MediaChangeDetails media={before} work={work} replaced={before.asset_ref.sha256 !== after.asset_ref.sha256}/></div>
          <div><h4>变更后</h4><MediaChangeDetails media={after} work={work} replaced={before.asset_ref.sha256 !== after.asset_ref.sha256}/></div>
        </div>
      </section>)}
    </section>}
    {!!review.plugin_changes?.length && <section aria-label="专业工程变化">
      <h3>专业工程</h3>
      {review.plugin_changes.map(({before, candidate_ref, previous_title, next_title, next_revision, content_review}) =>
        <section key={before.object_id}>
          <h4>{next_title}</h4>
          <p>第 {before.revision} 版 → 第 {next_revision} 版</p>
          {previous_title !== next_title && <p>原名称 {previous_title}</p>}
          {candidate_ref?.kind === "video_studio_project" &&
            before.owner_plugin_id === "org.wordflowlab.video-studio" && (proposal || change) &&
            <ProfessionalTimeline key={`timeline-${candidate_ref.sha256}`} sha256={candidate_ref.sha256}
              read={readPluginChange} work={work} onClipFeedback={onClipFeedback}/>}
          {content_review.rework_changed && candidate_ref && (proposal || change) &&
            <ProfessionalRework key={`rework-${candidate_ref.sha256}`} sha256={candidate_ref.sha256} read={readPluginChange} work={work}/>}
          <dl>{content_review.fields.map((row, index) =>
            <div className="work-change-field" key={index}>
              <dt>{row.path.map(key => names[key] ?? key).join(" / ") || "内容"}</dt>
              <dd aria-label="变更前">{professionalValue(row.before)}</dd>
              <dd aria-label="变更后">{professionalValue(row.after)}</dd>
            </div>)}</dl>
          {content_review.abbreviated && <p>此处仅展示部分变更字段。</p>}
          {candidate_ref && (proposal || change) && <ProfessionalChangeDetails
            key={candidate_ref.sha256} title={next_title} sha256={candidate_ref.sha256} read={readPluginChange} names={names}/>}
        </section>)}
    </section>}
    {!!review.resource_usages?.length && <section aria-label="资料用法变化">
      <h3>资料用法</h3>
      {review.resource_usages.map(({before, after}, index) => <div className="work-change-pair" key={index}>
        <div><h4>变更前</h4><ResourceUsageSide usage={before}/></div>
        <div><h4>变更后</h4><ResourceUsageSide usage={after}/></div>
      </div>)}
    </section>}
  </section>;
}

export function Management({ work, notify, ai, workflow, managementRoute, navigateManagement }: SurfaceContext & { workflow?: TransferKind }) {
  const [proposals, setProposals] = useState<any[]>([]),
    [cursor, setCursor] = useState<string>(),
    [selected, setSelected] = useState<any>(),
    [preview, setPreview] = useState<any>(),
    [busy, setBusy] = useState(false),
    [recovering, setRecovering] = useState(false),
    [error, setError] = useState("");
  const [revisionNote, setRevisionNote] = useState("");
  const [revisionClip, setRevisionClip] = useState<VideoClipFocus>();
  const [revisionOriginOpen, setRevisionOriginOpen] = useState(false);
  const revisionDetails = useRef<HTMLDetailsElement>(null);
  const revisionInput = useRef<HTMLTextAreaElement>(null);
  const [groupOpen, setGroupOpen] = useState(managementRoute?.kind === "group");
  const groupTrigger = useRef<HTMLButtonElement>(null);
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
      notify((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function list(next?: string) {
    const page = data(
      await desktop.management("list", next ? { cursor: next } : {}),
    );
    const matching = workflow ? page.proposals.filter((proposal: any) => transferKind(proposal.action) === workflow) : page.proposals;
    setProposals((old) =>
      next ? [...old, ...matching] : matching,
    );
    setCursor(page.next_cursor ?? undefined);
  }
  async function load(proposal: any) {
    const value = await desktop.management("get", {
      proposal_id: proposal.proposal_id,
      proposal_sha256: proposal.proposal_sha256,
    });
    setSelected(value);
    setPreview(undefined);
    if (selected?.proposal_id !== value.proposal_id) {
      setRevisionNote("");
      setRevisionClip(undefined);
      setRevisionOriginOpen(false);
    }
  }
  useEffect(() => {
    void run(async () => {
      setSelected(undefined);
      setPreview(undefined);
      setRevisionNote("");
      setRevisionClip(undefined);
      setRevisionOriginOpen(false);
      await list();
      if (managementRoute?.kind === "proposal") await load(managementRoute.proposal);
    });
  }, [work.workspace_id, work.kind, work.object_id, workflow]);
  async function recover() {
    setRecovering(true);
    try {
    data(
      await desktop.management("recover", {
        proposal_id: selected.proposal_id,
      }),
    );
    const current = await desktop.management("get", {
      proposal_id: selected.proposal_id,
      proposal_sha256: selected.proposal_sha256,
    });
    if (current.journal?.status === "succeeded")
      await desktop.management("acknowledge", {
        proposal_id: current.proposal_id,
        operation_key: current.journal.input.operation_key,
      });
    setSelected({...current,journal:current.journal?.status === "succeeded"?null:current.journal});
    setPreview(undefined);
    notify("原审核决定已确认。");
    await list();
    } finally {
      setRecovering(false);
    }
  }
  if (!workflow && groupOpen && navigateManagement) {
    const group = managementRoute?.kind === "group" ? managementRoute.group : {work_ref: work, items: []};
    return <div className="management-review surface-page"><WorkChangeGroup group={group}
      navigate={navigateManagement} close={() => {
        setGroupOpen(false);
        requestAnimationFrame(() => groupTrigger.current?.focus());
      }}/></div>;
  }
  return (
    <div className="management-review surface-page" aria-busy={busy}>
      <PageActions>
        <IconButton icon="refresh" label="刷新管理方案" disabled={busy} onClick={() =>
            void run(async () => {
              await list();
              if (selected) await load(selected);
            })
          }
        />
        <button onClick={() => ai()}><Icon name="sparkles"/>{workflow === "import" ? "让 AI 准备导入" : workflow === "delivery" ? "让 AI 准备交付" : "让 AI 准备管理方案"}</button>
        {!workflow && navigateManagement && <button ref={groupTrigger} onClick={() =>
          managementRoute ? navigateManagement({kind: "group", group: managementRoute.group}) : setGroupOpen(true)}>
          {managementRoute?.kind === "proposal" ? "返回跨作品返工" : "跨作品返工"}
        </button>}
      </PageActions>
      {error && <p role="alert">{error}</p>}
      {!proposals.length && !selected ? (
        <div className="surface-empty">
          <Icon name={workflow === "delivery" ? "export" : workflow === "import" ? "file" : "shield"} size={20}/>
          <p>{error ? "方案目录未能读取" : workflow === "import" ? "还没有导入方案" : workflow === "delivery" ? "还没有交付方案" : "当前作品还没有管理方案"}</p>
          {cursor && <button disabled={busy} onClick={() => void run(() => list(cursor))}>更多方案</button>}
        </div>
      ) : (
        <>
          <label className="surface-task-selector">
            管理方案{" "}
            <select
              aria-label="当前管理方案"
              disabled={busy}
              value={selected?.proposal_id ?? ""}
              onChange={(e) => {
                const item = proposals.find(
                  (p) => p.proposal_id === e.target.value,
                );
                if (item) void run(() => load(item));
              }}
            >
              <option value="">选择方案</option>
              {selected && !proposals.some(proposal => proposal.proposal_id === selected.proposal_id) &&
                <option value={selected.proposal_id}>{selected.summary}</option>}
              {proposals.map((proposal) => (
                <option key={proposal.proposal_id} value={proposal.proposal_id}>
                  {proposal.summary}{" "}
                  {states[proposal.state] ?? proposal.state}
                </option>
              ))}
            </select>
          </label>
          {cursor && (
            <button
              disabled={busy}
              onClick={() => void run(() => list(cursor))}
            >
              更多方案
            </button>
          )}
          {selected && (
            <section aria-label="固定管理方案">
              <h2>{managementTitle(selected)}</h2>
              {managementTitle(selected)!==selected.summary&&<details><summary>方案说明</summary><p>{selected.summary}</p></details>}
              <p>
                {states[selected.state] ?? selected.state}
                {selected.is_expired ? " 已过期" : ""}
                {selected.state !== "executed" && !selected.is_current
                  ? " " + (selected.plugin_blocker?.message ?? "作品基线已有变化") : ""}
              </p>
              <Changes view={selected} work={work} onClipFeedback={focus => {
                setRevisionClip(focus);
                if (revisionDetails.current) revisionDetails.current.open = true;
                revisionInput.current?.focus();
              }} />
              {selected.revises && <details key={selected.proposal_id} className="management-revision"
                onToggle={event => setRevisionOriginOpen(event.currentTarget.open)}>
                <summary>原方案与调整意见</summary>
                <p>{selected.revises.note}</p>
                {revisionOriginOpen && selected.revises.video_clip && <RevisionClipLocation
                  work={work} proposal_id={selected.revises.proposal_id}
                  proposal_sha256={selected.revises.proposal_sha256} selection={selected.revises.video_clip}/>}
                <button disabled={busy} onClick={() => void run(() => load(selected.revises))}>查看原方案</button>
              </details>}
              {selected.action === "hetu.work_changes.apply" && <details key={`revise-${selected.proposal_id}`}
                ref={revisionDetails} className="management-revision">
                <summary>让 AI 调整此方案</summary>
                {revisionClip && <div>
                  <p>{revisionClip.description}</p>
                  <button type="button" onClick={() => {
                    setRevisionClip(undefined);
                    revisionInput.current?.focus();
                  }}>清除片段定位</button>
                </div>}
                <label>调整意见<textarea ref={revisionInput} maxLength={2000} value={revisionNote}
                  onChange={event => setRevisionNote(event.currentTarget.value)}/></label>
                <button disabled={busy || !revisionNote.trim()} onClick={() => void run(async () => {
                  await requestAgent("work.management", {revises: {
                    proposal_id: selected.proposal_id, proposal_sha256: selected.proposal_sha256,
                    note: revisionNote.trim(),
                    ...(revisionClip ? {video_clip: revisionClip.selection} : {}),
                  }});
                  notify(desktop.agentSessionHost ? "已放入当前会话草稿，请核对后发送。" : "已准备调整请求，请在当前对话继续。");
                })}>准备调整请求</button>
              </details>}
              {selected.journal && (
                <div className="recover">
                  <p aria-live="polite">{recovering?"正在核对原审核决定…":"发现待核对的原审核决定。"}</p>
                  <button disabled={busy} onClick={() => void run(recover)}>
                    恢复原审核决定
                  </button>
                  {selected.journal.status === "blocked" && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          await desktop.management("acknowledge", {
                            proposal_id: selected.proposal_id,
                            operation_key: selected.journal.input.operation_key,
                          });
                          await load(selected);
                        })
                      }
                    >
                      结束失败决定
                    </button>
                  )}
                </div>
              )}
              {!["executed", "executing"].includes(selected.state) && (
                <div className="actions">
                  {["approve", "reject"].map((decision) => (
                    <button
                      key={decision}
                      disabled={
                        busy ||
                        selected.journal?.status === "pending" ||
                        (decision === "approve" &&
                          (selected.is_expired || !selected.is_current))
                      }
                      onClick={() =>
                        void run(async () =>
                          setPreview(
                            await desktop.management("prepare", {
                              proposal_id: selected.proposal_id,
                              proposal_sha256: selected.proposal_sha256,
                              state_revision: selected.state_revision,
                              decision,
                            }),
                          ),
                        )
                      }
                    >
                      {decision === "approve" ? "批准此方案" : "拒绝此方案"}
                    </button>
                  ))}
                </div>
              )}
              {preview && (
                <section className="recover management-decision" aria-label="管理方案决定预览">
                  <h3>{preview.title}</h3>
                  <p>确认后记录这份固定方案的审核决定。</p>
                  <button
                    className="primary"
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        data(
                          await desktop.management("commit", {
                            token: preview.token,
                          }),
                        );
                        const current = await desktop.management("get", {
                          proposal_id: selected.proposal_id,
                          proposal_sha256: selected.proposal_sha256,
                        });
                        await desktop.management("acknowledge", {
                          proposal_id: current.proposal_id,
                          operation_key: current.journal.input.operation_key,
                        });
                        setSelected({...current,journal:null});
                        setPreview(undefined);
                        notify(
                          current.state === "approved"
                            ? "方案已批准，尚未执行。"
                            : "方案已拒绝。",
                        );
                        await list();
                      })
                    }
                  >
                    确认此审核决定
                  </button>
                  <button onClick={() => setPreview(undefined)}>
                    返回审阅
                  </button>
                </section>
              )}
              {selected.state === "approved" && (
                <button
                  disabled={busy || selected.is_expired || !selected.is_current}
                  onClick={() =>
                    void run(async () => {
                      await desktop.management("continue", {
                        proposal_id: selected.proposal_id,
                        proposal_sha256: selected.proposal_sha256,
                      });
                      notify("已复制固定方案接续请求，尚未发送给 Agent。");
                    })
                  }
                >
                  复制方案执行请求
                </button>
              )}
              {selected.state === "executed" && (
                selected.action === "hetu.work_changes.apply" && selected.result?.change_ref
                  ? <button disabled={busy} onClick={() => void run(async () => {
                    await desktop.management("restore-request", {
                      proposal_id: selected.proposal_id, proposal_sha256: selected.proposal_sha256,
                    });
                    notify("已复制整组撤销请求。");
                  })}>复制撤销请求</button>
                  : <p>方案已执行。返回对应工作面回读成果；正文采纳与定稿另行决定。</p>
              )}
            </section>
          )}
        </>
      )}
    </div>
  );
}
