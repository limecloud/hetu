import type { AppHost } from "./host/bridge.ts";
import {McpUiResourceTeardownRequestSchema, McpUiResourceTeardownResultSchema} from "@modelcontextprotocol/ext-apps";
import { sameTask, continuationText, type TaskRef, type FeedbackRef } from "./task-reference.ts";
import React from "react";
import {createRoot, type Root} from "react-dom/client";
import {CanonEntityDetails,ManuscriptReading, readingProfile, readingStyle,type MappedSelection} from "@hetu/workbench-ui";
import {readSourceEntity,readSourceProfessional,type EntityProjection,type ProfessionalProjection} from "./source-json.ts";
import {ProfessionalSourceDetails} from "./source-details.tsx";
import {acceptTextSourcePage,nextTextSourceRange,previousTextSourceRange,type TextSourcePage,type TextSourceReading,type SourceRange} from "./source-text.ts";
import {feedbackTextSelection,type FeedbackTarget} from "./feedback-target.ts";
import {ImageRegionPreview,TaskFeedbackHistory,readTaskFeedbackPage,readTaskReview,type ImageRegion,type TaskFeedbackEntry} from "@hetu/workbench-ui";
import {WorkingCopyReview,type WorkingCopy} from "./working-review.ts";
import type {ReferenceText} from "./reference-reading.ts";
import {sourceOffsets} from "@hetu/workbench-ui/annotation-anchors";

type CandidateRef = { task_ref: TaskRef; submission_id: string; candidate_id: string };
type SubmissionRef = { submission_id: string; sha256: string };
type ResourceRef = { resource_id: string; revision: number; sha256: string };
type Patch = { quote: string; replacement: string; byte_start: number; byte_end: number };
type ClipRef = {work_ref?: {workspace_id: string; kind: string; object_id: string};
  media_ref?: {media_id: string; revision: number; sha256: string}; start_tick?: number; end_tick?: number};
type TimeBase = {numerator: number; denominator: number};
type VideoClip = ClipRef & {start_tick: number; end_tick: number; time_base: TimeBase};
type SourceRef = ClipRef & {kind?: string; entity_ref?: string; document_id?: string; revision_id?: string; sha256?: string};
function sameClip(a: ClipRef, b: ClipRef) {
  return !!a.media_ref && !!b.media_ref && !!a.work_ref && !!b.work_ref &&
    a.media_ref.media_id === b.media_ref.media_id && a.media_ref.revision === b.media_ref.revision && a.media_ref.sha256 === b.media_ref.sha256 &&
    a.work_ref.workspace_id === b.work_ref.workspace_id && a.work_ref.kind === b.work_ref.kind && a.work_ref.object_id === b.work_ref.object_id &&
    a.start_tick === b.start_tick && a.end_tick === b.end_tick;
}
type ImpactCost = {amount: string; currency: string; basis: string; source_ref_index: number};
type Candidate = { candidate_id: string; kind: string; title: string; content?: string; source_refs?: SourceRef[]; sha256?:string;size_bytes?:number;content_read_action?:string;width?: number; height?: number; patches?: Patch[]; impact_costs?: {estimated?: ImpactCost; incurred?: ImpactCost} };
type FixedFeedback = Pick<TaskFeedbackEntry["feedback"], "intent" | "public_comment" | "target_refs" | "reuse_clips">;
type TaskData = {
  task_ref?: TaskRef;
  request_sha256?: string;
  request: TaskRef & { task_kind: string; brief: string; prompt_language: string;
    edit_scope?: {document_id: string; revision_id: string};
    focus_range?: SourceRange & {quote: string};
    input_snapshot: { scope_context?: {work_ref?: {kind: string}}; sources: { title?: string; content?: string; size_bytes?:number; sha256?: string; blueprint?: Record<string, unknown>; reference?: SourceRef }[] } };
  observation: { state: string; submission_refs?: SubmissionRef[] };
  expected: { revision: number; sha256: string };
  submission: { submission_id: string; candidates: Candidate[]; complete: boolean; missing_items: string[]; feedback_refs?: FeedbackRef[] } | null;
  submission_ref?: SubmissionRef | null;
  decision: { candidate_refs: CandidateRef[]; comment: string } | null;
  feedback_head?: FeedbackRef | null;
  last_feedback?: FixedFeedback | null;
  feedback_ref?: FeedbackRef;
  feedback?: FixedFeedback & {future_resource_ref?: ResourceRef};
  working_copies?:WorkingCopy[];
  working_copies_next_cursor?:string|null;
  allowed_actions?: string[];
  image_previews?: { candidate_id: string; media_type: string; base64: string; width: number; height: number }[];
  impact_sources?: {source_index: number; status: "current" | "changed" | "unavailable"}[];
  impact_clip_time_bases?: Record<number, TimeBase>;
};
type Envelope = { status: string; data?: TaskData; error?: { code: string; message: string } };
type ToolResult = { structuredContent?: unknown; content?: { type: string; text?: string }[]; isError?: boolean };

export function mountTaskReview(app: AppHost, root: HTMLElement) {
type ReadingItem={renderer:Root;content:string;title:string;label:string;selectionHost:HTMLDivElement;feedback?:{target:FeedbackTarget;offset:number};markdown?:boolean};
const manuscriptRoots: ReadingItem[] = [];
const imageRegions=new Map<string,ImageRegion|undefined>();
let feedbackSelection:{target:FeedbackTarget;title:string}|undefined;
const revisionPassages = new Map<string, {target: FeedbackTarget; title: string}>();
const detailRoots=new Map<string,{element:HTMLDivElement;renderer:Root}>();
let readingPreferences: Record<string, any> = {}, readingKind: "novel" | "screenplay" = "novel";
let renderPreferences: Record<string, any> = {};
function syncReading(context = app.getHostContext()) {
  const previousKind = readingKind;
  const appearance=context?.theme??document.documentElement.dataset.theme;
  root.style.setProperty("--application-color-scheme",appearance==="light"||appearance==="dark"?appearance:"light dark");
  const value = context?.["hetu/reading"] as {kind?: string; preferences?: Record<string, any>} | undefined;
  if (value?.preferences) readingPreferences = value.preferences;
  const kind = value?.kind ?? data?.request.input_snapshot.scope_context?.work_ref?.kind;
  readingKind = kind === "screenplay" || kind === "drama" || (!kind && data?.request.task_kind === "drama_draft") ? "screenplay" : "novel";
  root.classList.add("reading-surface"); root.dataset.documentTheme = readingPreferences.document_theme ?? "system";
  const profile = readingProfile(readingPreferences, readingKind);
  if (!Object.keys(readingPreferences).length && readingKind === "novel") profile.font_size = 20;
  renderPreferences = {...readingPreferences, reading_profiles: {...(readingPreferences.reading_profiles ?? {}), [readingKind]: profile}};
  for (const [key, value] of Object.entries(readingStyle(profile))) root.style.setProperty(key, value);
  for (const item of manuscriptRoots) renderManuscript(item);
  return previousKind !== readingKind;
}
function renderManuscript(item:ReadingItem) {
  const {renderer,content,title,label}=item;
  const kind = item.markdown ? "novel" : readingKind;
  renderer.render(React.createElement(ManuscriptReading, {text: content, title, label, format: kind === "screenplay" ? "fountain" : "markdown", kind, preferences: renderPreferences, language: locale,
    ...(item.feedback?{onSelection:(selection:MappedSelection)=>{
      for(const reading of manuscriptRoots)reading.selectionHost.replaceChildren();
      if(!connected||busy||pending||stale||!data?.allowed_actions?.includes("hetu.task_feedback.save")||data.observation.state==="closed"||!manuscriptRoots.includes(item))return;
      try{
        const target=feedbackTextSelection(item.feedback!.target,content,selection,item.feedback!.offset);
        const key = target.kind === "context" ? JSON.stringify(target) : undefined;
        const inPlan = key && target.kind === "context" && canAddRevisionPassage(target.context_ref.context_id);
        const action = inPlan
          ? button(language("加入本次返工", "Include in this revision"), () => {
              if (!key || !canContinue()) return;
              revisionPassages.set(key, {target, title});
              dirty = true;
              render();
              document.getElementById("revision-passages")?.focus();
            })
          : button(t("quoteFeedback"), () => {
              feedbackSelection = {target, title};
              dirty = true;
              render();
              document.getElementById("comment")?.focus();
            });
        if (inPlan) {
          action.disabled ||= revisionPassages.size >= 15 || revisionPassages.has(key!);
        }
        action.addEventListener("mousedown",event=>event.preventDefault());item.selectionHost.append(action);
        const selected=window.getSelection(),bounds=item.selectionHost.parentElement!.getBoundingClientRect();
        if(selected?.rangeCount){const rect=selected.getRangeAt(0).getBoundingClientRect();item.selectionHost.style.top=`${Math.max(0,rect.bottom-bounds.top+6)}px`;item.selectionHost.style.left=`${Math.max(0,Math.min(rect.left-bounds.left,bounds.width-item.selectionHost.offsetWidth))}px`;}
      }catch(error){const note=element("p",error instanceof Error?error.message:String(error),"source-read-error");note.setAttribute("role","alert");item.selectionHost.append(note);}
    }}:{}),
  }));
}
function manuscript(content: string, title: string,label=title,feedback?:ReadingItem["feedback"],markdown?:boolean) {
  const element = document.createElement("div"); element.className = "reference-content";
  const reader=document.createElement("div"),selectionHost=document.createElement("div");selectionHost.className="selection-feedback-action";element.append(reader,selectionHost);
  const item = {renderer: createRoot(reader), content, title,label,selectionHost,feedback,markdown}; manuscriptRoots.push(item);
  renderManuscript(item);
  return element;
}
function clearCollapsedSelection(){if(!window.getSelection()?.isCollapsed)return;for(const item of manuscriptRoots)if(!item.selectionHost.contains(document.activeElement))item.selectionHost.replaceChildren();}
document.addEventListener("selectionchange",clearCollapsedSelection);
const messages = {
  "zh-CN": {
    wholeWorkingFeedback:"意见所指工作稿",removeWorkingFeedback:"移除工作稿引用",saveWorkingFeedback:"保存工作稿意见",
    quoteFeedback:"对此处提意见",feedbackQuote:"意见所指原文",removeFeedbackQuote:"移除原文引用",saveFeedbackQuote:"保存位置意见",savedFeedbackQuote:"已保存的位置意见",imageRegion:"原图区域",imageFeedback:"意见所指图片区域",removeImageRegion:"移除图片区域",
    readCandidate:"读取参考稿",retryCandidate:"重新读取参考稿",candidateCoverage:"参考稿读取范围",candidateLoading:"正在读取参考稿…",continueCandidate:"继续阅读下一页",
    draft: "放入当前草稿", newDraft: "在新对话中准备", drafted: "已放入宿主草稿，尚未发送。", attach: "附加当前任务", attached: "当前任务引用已附加，尚未请求执行。",
    title: "比较参考方案", boundary: "此处保存偏好，采纳与定稿需在河图确认。",
    empty: "暂未收到参考方案。你可以回到外部 AI 客户端继续创作，再读取最新结果。",
    refresh: "读取最新结果", reloadPinned: "重新读取本版", discard: "放弃未保存选择并读取最新结果", comment: "补充要求或意见", placeholder: "例如：保留第二个方案的节奏，结尾再收敛一些。",
    save: "保存选择与意见", saving: "正在保存…", saved: "已记录偏好，尚未采纳。外部 Agent 可回读本任务查看你的意见。",
    revise: "按此修改", feedbackSaved: "修改意见已保存，尚未发送给 Agent。", send: "发送给当前 Agent", accepted: "宿主已接收继续请求，等待后续稿。", rejected: "宿主未接收继续请求。可复制下方提示词。", deliveryUnknown: "发送结果尚未确认。请先查看当前会话，不自动重发。", copyPrompt: "继续提示词", copy: "复制继续提示词", copied: "提示词已复制，尚未确认 Agent 接收。", copyManually: "请选择下方提示词复制。", followup: "已收到针对这条意见的新方案，请核对修改。",
    unknown: "保存结果尚未确认。请查询原操作，勿重复提交。", recover: "查询原保存结果", noOperation: "尚未找到原操作。可以沿原键重试保存。", retry: "沿原键重试保存",
    dirty: "有未保存的选择或意见。", changed: "任务收到新结果，当前选择尚未覆盖；请读取最新结果后重新比较。",
    connecting: "正在连接任务…", disconnected: "面板连接已结束。已保存的意见仍保留在原任务中。", waiting: "等待宿主提供任务结果。", unavailable: "此页面需要支持 MCP Apps 的宿主。请在河图洛书查看原任务。",
    error: "任务操作未完成：", source: "查看固定参考资料（只读）", readSource: "读取原文", nextSource: "下一页", previousSource:"上一页",firstSource:"回到开头",retrySource:"重新读取原文",sourceCoverage:"原文读取范围",sourcePage:"第{page}页",sourceLoaded:"已载入 {percent}%",sourceFull:"全文已载入",sourceEmpty:"原文为空",sourceLoading:"正在读取原文…",sourceReference:"原文位置与引用", sourceIndex: "返回设定目录", moreSourceEntries: "更多设定", characters: "人物", factions: "势力", locations: "地点", timeline: "时间线", world: "世界观", rules: "规则", imageMissing: "此候选没有可显示的缩略图，请回桌面端核对原图。",
    partial: "部分结果", missing: "缺少的结果", select: "选择这个方案", selected: "已记录的意见", closed: "任务已关闭，请回桌面端查看历史。",
    scopeChanged: "此面板绑定原任务，不能切换作品或任务。请重新打开对应任务面板。",
    concept: "故事方向", titleKind: "书名", synopsis: "简介", outline: "大纲", text: "参考稿", image: "图片候选", before: "原文", after: "建议", change: "改动", bible: "设定集", noSources: "这个任务没有附加参考资料。", readonly: "宿主未提供工具交互能力，请回桌面端保存意见。",
  },
  en: {
    wholeWorkingFeedback:"Working copy for this feedback",removeWorkingFeedback:"Remove working copy reference",saveWorkingFeedback:"Save working copy feedback",
    quoteFeedback:"Comment on this passage",feedbackQuote:"Passage for this feedback",removeFeedbackQuote:"Remove passage reference",saveFeedbackQuote:"Save passage feedback",savedFeedbackQuote:"Saved position feedback",imageRegion:"Original image region",imageFeedback:"Image region for this feedback",removeImageRegion:"Remove image region",
    readCandidate:"Read reference",retryCandidate:"Retry reading reference",candidateCoverage:"Reference reading range",candidateLoading:"Loading reference…",continueCandidate:"Continue to next page",
    draft: "Add to current draft", newDraft: "Prepare in new conversation", drafted: "Added to the host draft; not sent.", attach: "Attach current task", attached: "Task references attached; execution has not been requested.",
    title: "Compare references", boundary: "Preferences only. Adopt and finalize in Hetu Luoshu.",
    empty: "No references received yet. Continue in your external AI client, then load the latest results.",
    refresh: "Load latest results", reloadPinned: "Reload this draft", discard: "Discard unsaved choices and load latest", comment: "Requirements or feedback", placeholder: "For example: keep the pacing of option two and simplify the ending.",
    save: "Save preferences", saving: "Saving…", saved: "Preferences saved; content has not been adopted. Your external agent can read this task for your feedback.",
    revise: "Request changes", feedbackSaved: "Revision feedback saved; it has not been sent to the agent.", send: "Send to current agent", accepted: "The host accepted the continuation request. Awaiting follow-up work.", rejected: "The host did not accept the request. Copy the prompt below.", deliveryUnknown: "Message delivery is unconfirmed. Check this conversation before resending.", copyPrompt: "Continuation prompt", copy: "Copy continuation prompt", copied: "Prompt copied. Agent receipt is unconfirmed.", copyManually: "Select and copy the prompt below.", followup: "A new reference addresses this feedback. Review the changes.",
    unknown: "The save result is unconfirmed. Check the original operation before submitting again.", recover: "Check original save", noOperation: "The original operation was not found. You can retry with the same key.", retry: "Retry original save",
    dirty: "You have unsaved choices or feedback.", changed: "New results are available. Your choices have been preserved; load the latest results before comparing again.",
    connecting: "Connecting to task…", disconnected: "This view has disconnected. Saved preferences remain in the original task.", waiting: "Waiting for the host to supply task results.", unavailable: "This page requires an MCP Apps host. Open the original task in Hetu Luoshu.",
    error: "Task operation did not complete: ", source: "View fixed reference material (read-only)", readSource: "Read source", nextSource: "Next page",previousSource:"Previous page",firstSource:"Back to start",retrySource:"Retry source read",sourceCoverage:"Source reading coverage",sourcePage:"Page {page}",sourceLoaded:"{percent}% loaded",sourceFull:"Full source loaded",sourceEmpty:"Source is empty",sourceLoading:"Reading source…",sourceReference:"Source position and reference", sourceIndex: "Back to story bible index", moreSourceEntries: "More entries", characters: "Characters", factions: "Factions", locations: "Locations", timeline: "Timeline", world: "World", rules: "Rules", imageMissing: "A preview is unavailable. Inspect the original image in the desktop app.",
    partial: "Partial results", missing: "Missing results", select: "Choose this option", selected: "Recorded feedback", closed: "This task is closed. Open its history in the desktop app.",
    scopeChanged: "This view is bound to its original task. Open a new panel to change tasks or books.",
    concept: "Story direction", titleKind: "Book title", synopsis: "Synopsis", outline: "Outline", text: "Reference draft", image: "Image candidate", before: "Original", after: "Suggestion", change: "Change", bible: "Story bible", noSources: "No additional reference material is attached to this task.", readonly: "The host has not enabled tool interactions. Save feedback in the desktop app.",
  },
};

let locale: keyof typeof messages = "zh-CN";
const language = (zh: string, en: string) => locale === "en" ? en : zh;
let data: TaskData | undefined;
type SourceSection = "characters" | "factions" | "locations" | "timeline" | "world" | "rules";
type SourceSelector = { section?: SourceSection; entity_id?: string; cursor?: string;range?:SourceRange };
type SourcePreview = { content?: string; blueprint?: Record<string, unknown>; entity?: Record<string, unknown>; professional?:Record<string,unknown>; fixed_ref?:{entity_ref?:string};coverage?:{kind?:string};section?: SourceSection; sections?: { section: SourceSection; count: number }[]; entities?: { entity_id: string; title: string }[]; next_cursor?: string | null; next_range?: { byte_start: number; byte_end: number } | null;
  video_clip?: VideoClip;
  scene_dependency?: {status: "unregistered" | "outside_scope"} |
    {status: "registered"; source_index: number; heading: string; range: SourceRange} };
const sourcePreviews = new Map<number, SourcePreview>();
const textReadings=new Map<number,TextSourceReading>(),sourceReadFailures=new Map<number,{selector:SourceSelector;message:string}>(),sourceReferencesOpen=new Set<number>();
let sourceReadGeneration=0,sourceReadingIndex:number|undefined;
let impactSourceOrigin: {index: number; key: string} | undefined;
let clipPlayback: {key: string; phase: "opening" | "playing" | "failed"} | undefined;
let clipPlaybackReturn = 0;
function clearSourcePreviews(){sourceReadGeneration++;sourceReadingIndex=undefined;sourcePreviews.clear();textReadings.clear();sourceReadFailures.clear();sourceReferencesOpen.clear();impactSourceOrigin=undefined;clipPlayback=undefined;}
let sourcesOpen = false;
let visibleImpactPlan: string | undefined;
let boundRef: TaskRef | undefined;
let boundSubmission:string|undefined,pinnedSubmission:string|undefined,reviewReading:AbortController|undefined;
let observing = false;
let availableResult: { ref: SubmissionRef; complete: boolean } | undefined;
let focusOpenedBatch = false;
let reportedReviewBatch: SubmissionRef | undefined;
let accessLost = false;
type ReviewDraft = {
  batch: SubmissionRef;
  expected: string;
  comment: string;
  selected: string[];
  target: typeof feedbackSelection;
  passages: [string, {target: FeedbackTarget; title: string}][];
  clips: number[];
  future: typeof futureDraft;
  viewedPlan?: string;
};
let interruptedDraft: ReviewDraft | undefined;
let draftExpected: string | undefined;
let candidateGeneration=0,candidateLoading:string|undefined;
const candidateReadings=new Map<string,TextSourceReading>(),candidateFailures=new Map<string,{range?:SourceRange;message:string}>();
const patchSelections = new Map<string, {index: number; side: "before" | "after"; navigated: boolean}>();
const patchFeedback = new Map<string, TaskFeedbackEntry["feedback"]>();
const patchFeedbackReads = new Map<string, Promise<TaskFeedbackEntry["feedback"]>>();
const candidateKey=(candidate:Candidate)=>JSON.stringify([boundRef,data?.submission?.submission_id,candidate.candidate_id,candidate.sha256]);
let connected = false;
let connecting = true;
let busy = false;
let dirty = false;
let stale = false;
let status = "";
let statusError = false;
let pending: Record<string, unknown> | undefined;
let pendingAction = "hetu.interactions.save_selection";
const futureDraft = {open: false, scope: "", rule: ""};
let feedbackReceipt: { feedback_ref: FeedbackRef; task_ref: TaskRef; feedback?: FixedFeedback } | undefined;
type DeliveryState="not_requested" | "accepted" | "drafted" | "rejected" | "unknown";
let delivery: DeliveryState = "not_requested";
let deliverySubmission:string|undefined;
const deliveries=new Map<string,{state:DeliveryState;submission_id?:string}>();
const feedbackKey=(ref:FeedbackRef)=>JSON.stringify([ref.feedback_id,ref.sha256]);
let canRetry = false;
let selected = new Set<string>();
const reuseSelection = new Set<number>();
let comment = "";
const t = (key: keyof typeof messages["en"]) => messages[locale][key];
const taskRef = (value: TaskData): TaskRef => value.task_ref ?? ({ scope_ref: value.request.scope_ref, task_id: value.request.task_id, request_revision: value.request.request_revision });
const sameSubmission = (a?: SubmissionRef | null, b?: SubmissionRef | null) =>
  !!a && !!b && a.submission_id === b.submission_id && a.sha256 === b.sha256;
function feedbackForBatch(view: TaskData, feedback?: FixedFeedback | null, ref?: FeedbackRef | null) {
  if (!feedback || view.request.task_kind !== "drama_change_impact") return feedback;
  const batch = view.submission;
  const isTarget = batch && feedback.target_refs?.some(target =>
    target.kind === "candidate" && target.candidate_ref.submission_id === batch.submission_id);
  const isFollowup = ref && batch?.feedback_refs?.some(opinion =>
    opinion.feedback_id === ref.feedback_id && opinion.sha256 === ref.sha256);
  return isTarget || isFollowup ? feedback : undefined;
}
const workingReview=new WorkingCopyReview({
 call:async(name,input)=>{const result=envelope(await app.callServerTool({name,arguments:input}));if(result.error)throw Object.assign(Error(result.error.message),{code:result.error.code});return result.data;},
 changed:()=>render(),available:()=>connected&&!busy&&!pending,language:()=>locale,
 feedback:(target,title)=>{if(stale||!data?.allowed_actions?.includes("hetu.task_feedback.save")||data.observation.state==="closed")return;feedbackSelection={target,title};dirty=true;render();document.getElementById("comment")?.focus();},
 text:pagedReference,readText:readReference,
});

function element<K extends keyof HTMLElementTagNameMap>(name: K, text?: string, className?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(name);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(label: string, handler: () => void | Promise<void>, primary = false) {
  const node = element("button", label, primary ? "primary" : undefined);
  node.type = "button";
  node.disabled = busy;
  node.addEventListener("click", () => { void handler(); });
  return node;
}
const resultNotice = element("div", undefined, "new-task-result");
const resultAnnouncement = element("span");
resultAnnouncement.setAttribute("aria-live", "polite");
resultAnnouncement.setAttribute("aria-atomic", "true");
const openNewResult = button("", () => openObservedResult(false));
openNewResult.hidden = true;
resultNotice.append(resultAnnouncement, openNewResult);
root.append(resultNotice);

function focusSource(index: number) {
  const panel = root.querySelector(`[data-task-source-index="${index}"]`);
  const details = panel?.closest("details");
  if (details) {
    sourcesOpen = true;
    details.open = true;
  }
  const heading = panel?.querySelector("h2");
  if (heading) {
    heading.tabIndex = -1;
    heading.focus({preventScroll: true});
    heading.scrollIntoView({block: "nearest"});
  }
}
function updateSourceReturn() {
  for (const control of root.querySelectorAll<HTMLButtonElement>("[data-impact-source-return]")) {
    control.hidden = Number(control.dataset.impactSourceReturn) !== impactSourceOrigin?.index;
  }
}
function impactSourceButton(label: string, index: number, candidateId: string, kind: string) {
  const key = `${candidateId}:${index}:${kind}`;
  const control = button(label, () => {
    impactSourceOrigin = {index, key};
    updateSourceReturn();
    focusSource(index);
  });
  control.dataset.impactSourceTrigger = key;
  return control;
}
function returnToImpactPlan() {
  if (!impactSourceOrigin) return;
  const control = root.querySelector<HTMLButtonElement>(`[data-impact-source-trigger="${CSS.escape(impactSourceOrigin.key)}"]`);
  impactSourceOrigin = undefined;
  updateSourceReturn();
  if (!control) return;
  revealImpactPlan(control);
  const details = control.closest("details");
  if (details) details.open = true;
  control.focus({preventScroll: true});
  control.scrollIntoView({block: "nearest"});
}
function syncClipPlaybackControls() {
  const locked = clipPlayback?.phase === "opening" || clipPlayback?.phase === "playing";
  for (const control of root.querySelectorAll<HTMLButtonElement>("[data-clip-playback-trigger]")) {
    if (locked) control.setAttribute("aria-disabled", "true");
    else control.removeAttribute("aria-disabled");
    const note = control.parentElement?.querySelector(".clip-playback-status");
    if (!note) continue;
    const phase = clipPlayback && clipPlayback.key === control.dataset.clipPlaybackTrigger ? clipPlayback.phase : undefined;
    note.classList.toggle("source-read-error", phase === "failed");
    const message = phase === "opening" ? language("正在打开片段…", "Opening clip…") : phase === "failed"
      ? language("片段打开失败，可再次播放。", "Could not open the clip. Try playing it again.") : "";
    if (note.textContent !== message) note.textContent = message;
  }
}
function clipInterval(index: number, reference?: SourceRef) {
  if (reference?.kind !== "video_clip" || reference.start_tick === undefined || reference.end_tick === undefined) return;
  const timeBase = sourcePreviews.get(index)?.video_clip?.time_base ?? data?.impact_clip_time_bases?.[index];
  if (!timeBase) return;
  const scale = timeBase.numerator / timeBase.denominator;
  const format = new Intl.NumberFormat(locale, {maximumFractionDigits: 6});
  return `${format.format(reference.start_tick * scale)}–${format.format(reference.end_tick * scale)} ${locale === "en" ? "seconds" : "秒"}`;
}
function feedbackPosition(target:FeedbackTarget){
 const region=target.kind==="candidate"?target.image_region:undefined;
 return region?`${t("imageRegion")} ${region.x}, ${region.y}　${region.width} × ${region.height} px`:target.range?.quote??"";
}
function envelope(result: ToolResult): Envelope {
  const value = (result.structuredContent ?? JSON.parse(result.content?.find(item => item.type === "text")?.text ?? "null")) as Record<string, unknown> | null;
  if (!value || typeof value !== "object" || typeof value.status !== "string") throw new Error("Invalid task response");
  return value as Envelope;
}
function showError(error: unknown) {
  status = t("error") + (error instanceof Error ? error.message : String(error));
  statusError = true;
}
function reviewDraft(): ReviewDraft | null | undefined {
  if (!data?.submission_ref) return interruptedDraft;
  if (!dirty) return null;
  return {batch: data.submission_ref, expected: draftExpected ?? data.expected.sha256, comment, selected: [...selected],
    target: feedbackSelection, passages: [...revisionPassages], clips: [...reuseSelection], future: {...futureDraft},
    ...(visibleImpactPlan ? {viewedPlan: visibleImpactPlan} : {})};
}
function loseReviewAccess(code: unknown, message: string) {
  if (!["forbidden", "hetu.stale_request", "task_closed"].includes(String(code))) return false;
  if (data && !pending) interruptedDraft = reviewDraft() ?? undefined;
  accessLost = true;
  reportedReviewBatch = undefined;
  availableResult = undefined;
  data = undefined;
  busy = false;
  workingReview.close();
  clearSourcePreviews();
  patchFeedback.clear();
  patchFeedbackReads.clear();
  candidateGeneration++;
  candidateLoading = undefined;
  candidateReadings.clear();
  candidateFailures.clear();
  selected.clear();
  clearRevisionScope();
  comment = "";
  feedbackSelection = undefined;
  Object.assign(futureDraft, {open: false, scope: "", rule: ""});
  feedbackReceipt = undefined;
  pending = undefined;
  dirty = false;
  stale = true;
  showError(message);
  return true;
}
function disableOnStale<T extends HTMLButtonElement | HTMLInputElement>(control: T) {
  control.dataset.disableOnStale = "";
  return control;
}
function markDraftStale(announce = true) {
  stale = true;
  // Keep the active textarea and any IME composition mounted while blocking writes against the old revision.
  for (const control of root.querySelectorAll<HTMLButtonElement | HTMLInputElement>("[data-disable-on-stale]")) {
    control.disabled = true;
  }
  if (announce) updateStatus(t("changed"), true);
}
function receive(result: ToolResult, replace = false, restoring = interruptedDraft) {
  const value = envelope(result);
  if (accessLost && !replace && !value.error) return false;
  const partial=(value.data as any)?.response?.complete===false||(value.data as any)?.detail==="summary"||value.error?.code==="hetu.budget_exceeded";
  if(partial&&boundRef){
    if(dirty||pending){markDraftStale();return false;}
    void hydrateReview((value.data as any)?.submission_ref?.submission_id??boundSubmission);return false;
  }
  if((value.data as any)?.task_page||(value.data as any)?.candidate_ref||(value.data as any)?.working_page||(value.data as any)?.working_copy_ref||Array.isArray((value.data as any)?.working_copies)&&!(value.data as any)?.request)return false;
  if (value.error) {
    loseReviewAccess(value.error.code, value.error.message);
    throw new Error(`${value.error.code}: ${value.error.message}`);
  }
  const next = value.data;
  if (!next?.request?.scope_ref || !next.expected || !next.observation || !(next.submission === null || Array.isArray(next.submission?.candidates))) throw new Error("Invalid task projection");
  const ref = taskRef(next);
  if (boundRef && !sameTask(boundRef, ref)) throw new Error(t("scopeChanged"));
  if (pinnedSubmission && next.submission?.submission_id !== pinnedSubmission) throw new Error(t("scopeChanged"));
  const pinnedDigest = app.getHostContext()?.["hetu/reviewSubmissionSha256"];
  if (pinnedSubmission && typeof pinnedDigest === "string" &&
      !sameSubmission(next.submission_ref, {submission_id: pinnedSubmission, sha256: pinnedDigest}))
    throw Error(language("固定成果摘要变化，请重新读取本版。", "The fixed result digest changed. Reload this draft."));
  const restored = sameSubmission(restoring?.batch, next.submission_ref) ? restoring : undefined;
  interruptedDraft = undefined;
  accessLost = false;
  boundRef = ref;
  boundSubmission=next.submission?.submission_id??undefined;
  if (!replace && data && (dirty || pending)) {
    if (data.expected.sha256 !== next.expected.sha256) markDraftStale();
    // 保留本地意见时，相同通知也要保留控件，避免吞掉按下与抬起之间的点击。
    return false;
  }
  if (!data) {
    const hostLocale = app.getHostContext()?.locale;
    locale = hostLocale ? hostLocale.startsWith("en") ? "en" : "zh-CN" : next.request.prompt_language === "en" ? "en" : "zh-CN";
  }
  const previousSubmission = data?.submission?.submission_id;
  if (previousSubmission !== next.submission?.submission_id) visibleImpactPlan = restored?.viewedPlan;
  const previousCandidate = selected.values().next().value;
  if (!data || (next.request.task_kind === "drama_change_impact" && previousSubmission !== next.submission?.submission_id)) {
    const previousFeedback = feedbackForBatch(next, feedbackReceipt?.feedback, feedbackReceipt?.feedback_ref);
    if (!previousFeedback) {
      const latestFeedback = feedbackForBatch(next, next.last_feedback, next.feedback_head);
      feedbackReceipt = latestFeedback?.intent === "request_changes" && next.feedback_head
        ? {feedback_ref: next.feedback_head, task_ref: ref, feedback: latestFeedback} : undefined;
      const priorDelivery = feedbackReceipt && deliveries.get(feedbackKey(feedbackReceipt.feedback_ref));
      delivery = priorDelivery?.state ?? "not_requested";
      deliverySubmission = priorDelivery?.submission_id;
    }
  }
  if(previousSubmission!==next.submission?.submission_id){impactSourceOrigin=undefined;clipPlayback=undefined;candidateGeneration++;candidateLoading=undefined;for(const map of [candidateReadings,candidateFailures])for(const key of map.keys())if(!key.startsWith("working:"))map.delete(key);}
  data = next;
  if (sameSubmission(next.submission_ref, availableResult?.ref)) availableResult = undefined;
  workingReview.update(ref,next.working_copies??[],next.working_copies_next_cursor);
  if(replace){feedbackSelection=undefined;imageRegions.clear();}
  draftExpected = restored?.expected;
  stale = !!restored && restored.expected !== next.expected.sha256;
  dirty = !!restored;
  if (restored) {
    status = stale ? t("changed") : t("dirty");
    statusError = stale;
  }
  const currentSubmission = next.submission?.submission_id;
  selected = restored && !stale ? new Set(restored.selected) :
    new Set(next.decision?.candidate_refs.filter(item => item.submission_id === currentSubmission).map(item => item.candidate_id) ?? []);
  if (next.request.task_kind === "drama_change_impact" && selected.size) {
    selected = new Set(reviewCandidates(next).filter(candidate => selected.has(candidate.candidate_id))
      .map(candidate => candidate.candidate_id));
  }
  if (previousSubmission !== currentSubmission || previousCandidate !== selected.values().next().value) clearRevisionScope();
  if (restored) {
    clearRevisionScope();
    if (stale) Object.assign(futureDraft, {open: false, scope: "", rule: ""});
    else {
      feedbackSelection = restored.target;
      for (const [id, passage] of restored.passages) revisionPassages.set(id, passage);
      for (const clip of restored.clips) reuseSelection.add(clip);
      Object.assign(futureDraft, restored.future);
    }
  }
  const decisionBelongsToBatch = next.request.task_kind !== "drama_change_impact" ||
    next.decision?.candidate_refs.some(candidate => candidate.submission_id === currentSubmission);
  comment = restored?.comment ?? (decisionBelongsToBatch ? next.decision?.comment : undefined) ?? "";
  document.documentElement.lang = locale;
  return true;
}
async function fixedReview(ref:TaskRef,submission?:string,signal?:AbortSignal){
 const object=await readTaskReview(async input=>{
  const response=envelope(await app.callServerTool({name:"hetu_open_task_view",arguments:{task_ref:ref,...(submission?{submission_id:submission}:{}),...input}}));
  if(response.error)throw Object.assign(Error(response.error.message), {code: response.error.code});return response.data as any;
 },signal);
 return {structuredContent:{status:"succeeded",data:object}};
}
async function loadView(ref:TaskRef,submission?:string,detail?:"review"){
 submission??=pinnedSubmission;
 const result=await app.callServerTool({name:"hetu_open_task_view",arguments:{task_ref:ref,...(submission?{submission_id:submission}:{}),...(detail?{detail}:{})}});
 const value=envelope(result);
 return (value.data as any)?.response?.complete===false||value.error?.code==="hetu.budget_exceeded"?fixedReview(ref,submission):result;
}
async function hydrateReview(submission?:string){
 if(!boundRef)return;
 reviewReading?.abort();const controller=new AbortController();reviewReading=controller;const ref=boundRef;
 busy=true;render();
 try {
  const result = await fixedReview(ref, submission, controller.signal);
  if (!controller.signal.aborted && boundRef && sameTask(ref, boundRef) && receive(result, true)) {
    status = stale ? t("changed") : "";
    statusError = stale;
  }
 }
 catch(error){if(!controller.signal.aborted)showError(error);}
 finally{if(reviewReading===controller){reviewReading=undefined;busy=false;render();}}
}
async function observeResults() {
  if (!connected || !boundRef || !data || observing || busy || pending || document.hidden || !app.features().tools) return;
  const ref = boundRef;
  const current = data;
  const requestSha = current.request_sha256;
  const episodeReview = typeof app.getHostContext()?.["hetu/reviewEpisodeDocumentId"] === "string";
  if (!requestSha || current.observation.state === "closed" ||
      !episodeReview && current.request.task_kind !== "revision" && (!current.submission_ref || !feedbackReceipt)) return;
  observing = true;
  try {
    const reply = envelope(await app.callServerTool(episodeReview ? {name: "hetu_review_episode_batch"} : {
      name: "hetu_open_task_view",
      arguments: { task_ref: ref, detail: "summary", result_path: "/observation/submission_refs", max_bytes: 1024 },
    }));
    if (!connected || data !== current || !boundRef || !sameTask(boundRef, ref)) return;
    if (reply.error) throw Object.assign(Error(reply.error.message), {code: reply.error.code});
    const latest = episodeReview ? reply.data?.submission_ref :
      (reply.data as {task_page?: {items?: SubmissionRef[]}} | undefined)?.task_page?.items?.at(-1);
    if (!latest || !/^[a-f0-9]{64}$/.test(latest.sha256) || typeof latest.submission_id !== "string") return;
    if (sameSubmission(latest, current.submission_ref) || sameSubmission(latest, availableResult?.ref)) return;
    const outcome = envelope(await loadView(ref, latest.submission_id));
    if (!connected || data !== current || !boundRef || !sameTask(boundRef, ref)) return;
    if (outcome.error) throw Object.assign(Error(outcome.error.message), {code: outcome.error.code});
    const verified = outcome.data;
    if (!verified || !sameTask(taskRef(verified), ref) || verified.request_sha256 !== requestSha ||
      !sameSubmission(verified.submission_ref, latest) || verified.submission?.submission_id !== latest.submission_id ||
      !verified.observation.submission_refs?.some(item => sameSubmission(item, latest))) return;
    if (verified.expected?.sha256 && verified.expected.sha256 !== current.expected.sha256) markDraftStale(false);
    availableResult = {ref: latest, complete: verified.submission.complete};
    updateResultNotice();
  } catch (error) {
    if (connected && data === current) {
      const failure = error as Error & {code?: string};
      if (loseReviewAccess(failure.code, failure.message)) render();
      else updateStatus((locale === "en" ? "Could not check for new results. " : "结果读取失败。") + failure.message, true);
    }
  } finally {
    observing = false;
  }
}
function updateResultNotice() {
  const available = data ? availableResult : undefined;
  const description = !available ? "" : available.complete
    ? language("新参考稿", "New reference draft")
    : language("部分参考稿可查看", "Partial reference draft available");
  if (resultAnnouncement.textContent !== description) resultAnnouncement.textContent = description;
  openNewResult.hidden = !available;
  openNewResult.disabled = busy || !!pending;
  if (available) openNewResult.textContent = data?.submission
    ? language("查看改动", "Review changes") : language("查看参考稿", "Review reference draft");
  const refresh = root.querySelector<HTMLButtonElement>("#reload-task-result");
  if (refresh) refresh.textContent = refreshLabel();
}
function reportReviewBatch() {
  const fixed = data?.submission_ref;
  if (!connected || busy || app.getHostContext()?.["hetu/reviewBatchNavigation"] !== true ||
      !fixed || data?.submission?.submission_id !== fixed.submission_id ||
      !data.observation.submission_refs?.some(item => sameSubmission(item, fixed)) || sameSubmission(reportedReviewBatch, fixed)) return;
  reportedReviewBatch = fixed;
  void app.callServerTool({name: "hetu_review_batch_ready", arguments: fixed}).then(result => {
    if (result.isError) throw Error(result.content?.find(item => item.type === "text")?.text ?? t("scopeChanged"));
  }).catch(error => {
    if (!connected || reportedReviewBatch !== fixed || !sameSubmission(data?.submission_ref, fixed)) return;
    reportedReviewBatch = undefined;
    updateStatus(error instanceof Error ? error.message : String(error), true);
  });
}
function refreshLabel() {
  if (!pinnedSubmission || availableResult) return t(dirty ? "discard" : "refresh");
  return dirty ? language("放弃未保存选择并重新读取本版", "Discard unsaved choices and reload this draft")
    : t("reloadPinned");
}
async function openObservedResult(discard: boolean) {
  const result = availableResult;
  if (result) await openFixedBatch(() => Promise.resolve(result.ref), discard,
    typeof app.getHostContext()?.["hetu/reviewEpisodeDocumentId"] === "string");
}
async function openFixedBatch(resolveBatch: () => Promise<SubmissionRef | undefined>, discard = false, keepEpisode = false) {
  if (!data || !boundRef || busy || pending) return;
  if (dirty && !discard) {
    updateStatus(language("请先保存当前意见或选择，再打开新参考稿。", "Save your feedback or choices before switching drafts."), false);
    return;
  }
  const original = data, ref = boundRef;
  busy = true;
  render();
  try {
    const batch = await resolveBatch();
    if (!connected || data !== original || pending) return;
    if (!batch) throw Error(t("scopeChanged"));
    if (app.getHostContext()?.["hetu/reviewBatchNavigation"] === true) {
      const result = await app.callServerTool({name: "hetu_show_review_batch", arguments: {...batch, ...(keepEpisode ? {keep_episode: true} : {})}});
      if (result.isError) throw Error(result.content?.find(item => item.type === "text")?.text ?? t("scopeChanged"));
      return;
    }
    const result = await loadView(ref, batch.submission_id);
    if (!connected || data !== original || pending) return;
    const value = envelope(result);
    if (value.error) throw Error(value.error.message);
    if (!sameSubmission(value.data?.submission_ref, batch) || value.data?.request_sha256 !== original.request_sha256 ||
        value.data?.submission?.submission_id !== batch.submission_id || !sameTask(taskRef(value.data), ref)) throw Error(t("scopeChanged"));
    pinnedSubmission = batch.submission_id;
    if (receive(result, true)) {
      focusOpenedBatch = true;
      status = "";
      statusError = false;
    }
  } catch (error) {
    if (connected && data === original) showError(error);
  } finally {
    busy = false;
    if (connected) render();
  }
}
async function openOriginalPlan() {
  const snapshot = data, ref = boundRef, opinions = snapshot?.submission?.feedback_refs;
  if (!snapshot || !ref || !opinions?.length) return;
  await openFixedBatch(async () => {
    for (const opinion of opinions) {
      const feedback = patchFeedback.get(feedbackKey(opinion)) ?? await readPatchFeedback(ref, opinion);
      if (!feedback.reuse_clips || !feedback.target_refs.some(target => target.kind === "context" && target.range)) continue;
      const origin = feedback.target_refs.find(target => target.kind === "candidate");
      if (origin?.kind === "candidate") {
        return snapshot.observation.submission_refs?.find(batch => batch.submission_id === origin.candidate_ref.submission_id);
      }
    }
    return undefined;
  });
}
function observeOnReturn() { void observeResults(); }
window.addEventListener("focus", observeOnReturn);
document.addEventListener("visibilitychange", observeOnReturn);
function canContinue() {
  return data?.request.task_kind !== "drama_change_impact" ||
    (selected.size === 1 && !data.impact_sources?.some(source => source.status !== "current"));
}
function clearRevisionScope() {
  reuseSelection.clear();
  revisionPassages.clear();
}
function canAddRevisionPassage(contextId: string) {
  if (data?.request.task_kind !== "drama_change_impact" || !canContinue()) return false;
  const source = data.request.input_snapshot.sources[Number(contextId.replace(/^context_/, ""))]?.reference;
  const plan = data.submission?.candidates.find(candidate => selected.has(candidate.candidate_id));
  return source?.kind === "document" && plan?.source_refs?.some(reference =>
    reference.kind === "document" && reference.document_id === source.document_id &&
    reference.revision_id === source.revision_id);
}
function reviewCandidates(view: TaskData) {
  const candidates = view.submission?.candidates ?? [];
  const episodeId = app.getHostContext()?.["hetu/reviewEpisodeDocumentId"];
  if (view.request.task_kind !== "drama_change_impact" || typeof episodeId !== "string") return candidates;
  return candidates.filter(candidate => candidate.kind === "text" && candidate.source_refs?.some(source =>
    source.kind === "document" && source.document_id === episodeId));
}
function showImpactPlan(comparison: HTMLElement, id: string) {
  visibleImpactPlan = id;
  for (const card of comparison.querySelectorAll<HTMLElement>("[data-impact-plan]"))
    card.dataset.impactCurrent = String(card.dataset.impactPlan === id);
  for (const button of comparison.querySelectorAll<HTMLButtonElement>("[data-impact-plan-choice]"))
    button.setAttribute("aria-pressed", String(button.dataset.impactPlanChoice === id));
}
function revealImpactPlan(control: HTMLElement) {
  const comparison = control.closest<HTMLElement>(".desktop-impact-comparison");
  const id = control.closest<HTMLElement>("[data-impact-plan]")?.dataset.impactPlan;
  if (comparison && id) showImpactPlan(comparison, id);
}
function renderReviewCandidates(view: TaskData, activeEntities: Set<string>) {
  const candidates = reviewCandidates(view);
  if (!candidates.length) return [];
  const cards = element("div", undefined, "candidates");
  const plans = view.request.task_kind === "drama_change_impact" &&
    candidates.length > 1 && candidates.every(candidate => candidate.kind === "outline");
  const desktopComparison = plans && app.getHostContext()?.["hetu/impactPlanSwitcher"] === true;
  const nodes = candidates.map(candidate => candidateCard(candidate, activeEntities));
  cards.append(...nodes);
  if (!plans) return [cards];
  cards.classList.add(desktopComparison ? "desktop-impact-plans" : "embedded-impact-plans");
  if (!desktopComparison) return [cards];

  const comparison = element("div", undefined, "desktop-impact-comparison");
  const switcher = element("div", undefined, "impact-plan-switcher");
  switcher.setAttribute("role", "group");
  switcher.setAttribute("aria-label", language("浏览方案", "Browse plans"));
  candidates.forEach((candidate, index) => {
    const id = candidate.candidate_id;
    const card = nodes[index];
    card.id = `impact-plan-${id}`;
    card.dataset.impactPlan = id;
    card.addEventListener("focusin", () => showImpactPlan(comparison, id));
    const control = button(candidate.title, () => showImpactPlan(comparison, id));
    control.disabled = false;
    control.dataset.impactPlanChoice = id;
    control.setAttribute("aria-controls", card.id);
    switcher.append(control);
  });
  const initial = candidates.find(candidate => candidate.candidate_id === visibleImpactPlan) ??
    candidates.find(candidate => selected.has(candidate.candidate_id)) ?? candidates[0];
  comparison.append(switcher, cards);
  showImpactPlan(comparison, initial.candidate_id);
  return [comparison];
}
function render() {
  for (const {renderer} of manuscriptRoots.splice(0)) renderer.unmount();
  const activeEntities=new Set<string>();
  syncReading();
  for (const child of Array.from(root.children)) if (child !== resultNotice) child.remove();
  root.setAttribute("aria-busy", String(busy || connecting));
  const top = element("div", undefined, "top");
  const compact = app.getHostContext()?.["hetu/compactReview"] === true;
  const impact = data?.request.task_kind === "drama_change_impact";
  const invalidSources = data?.impact_sources?.filter(source => source.status !== "current") ?? [];
  top.append(element("h1", impact ? language("比较改动影响", "Compare the impact of a change") : t("title")), button(locale === "en" ? "中文" : "English", () => {
    locale = locale === "en" ? "zh-CN" : "en"; document.documentElement.lang = locale; render();
  }));
  if (!compact) root.prepend(top);
  updateResultNotice();
  if (data) {
    if (!compact || impact) root.append(element("p", data.request.brief, "brief"));
    if (impact && data.request.focus_range) {
      const focus = element("details", undefined, "feedback-quote");
      focus.append(element("summary", language("起始选段", "Starting passage")),
        element("blockquote", data.request.focus_range.quote));
      root.append(focus);
    }
    if (impact && invalidSources.length) {
      const notice = element("p", language("部分剧本依据已变化或无法读取。请核对原文，再准备新的比较。",
        "Some scripts changed or could not be read. Check the original sources before preparing another comparison."), "source-read-error");
      notice.setAttribute("role", "alert");
      root.append(notice);
    }
    if (impact) {
      const recheck = button(language("重新核对依据", "Recheck script sources"), recheckImpact);
      recheck.id = "recheck-impact-sources";
      recheck.disabled ||= !connected || !!pending || !app.features().tools;
      root.append(recheck);
    }
    if (impact && data.submission?.feedback_refs?.length &&
        data.submission.candidates.some(candidate => candidate.kind === "text" && candidate.patches?.length)) {
      const original = button(language("查看原方案", "View original plan"), openOriginalPlan);
      original.disabled ||= !connected || !!pending || !app.features().tools;
      root.append(original);
    }
    if (data.submission && !data.submission.complete) {
      root.append(element("span", t("partial"), "badge"));
      root.append(element("p", `${t("missing")}: ${data.submission.missing_items.join("; ")}`, "muted"));
    }
    const comparisons = renderReviewCandidates(data, activeEntities);
    if (comparisons.length) root.append(...comparisons);
    else if (!workingReview.count) root.append(element("p", t("empty"), "empty"));
    if(workingReview.count)root.append(workingReview.render(!data.submission,!stale&&!!data.allowed_actions?.includes("hetu.task_feedback.save")&&data.observation.state!=="closed"));
    const details = element("details", undefined, "detail");
    details.open = sourcesOpen;
    details.addEventListener("toggle", () => { sourcesOpen = details.open; });
    details.append(element("summary", t("source")));
    for (const [index, fixed] of data.request.input_snapshot.sources.entries()) {
      const source = { ...fixed, ...sourcePreviews.get(index) };
      const title=source.title?.trim()||t("bible"),panel=element("section",undefined,"task-source");
      const interval = clipInterval(index, fixed.reference);
      panel.setAttribute("aria-label", interval ? `${title} ${interval}` : title);
      details.append(panel);
      panel.dataset.taskSourceIndex = String(index);
      const selectedEntity=!!(fixed.reference?.entity_ref||source.fixed_ref?.entity_ref||source.coverage?.kind==="entity");
      const titleHeading = element("h2", title);
      if (impact) {
        const header = element("div", undefined, "task-source-heading");
        const back = button(language("返回方案", "Return to plan"), returnToImpactPlan);
        back.dataset.impactSourceReturn = String(index);
        back.hidden = impactSourceOrigin?.index !== index;
        header.append(titleHeading, back);
        panel.append(header);
      } else panel.append(titleHeading);
      if (interval) panel.append(element("p", interval, "muted"));
      if (source.video_clip) {
        const dependency = source.scene_dependency;
        if (dependency?.status === "registered") {
          const label = language("读取已登记场次", "Read linked scene") + ` ${dependency.heading}`;
          const open = button(label, async () => {
            const reference = boundRef;
            const origin = impactSourceOrigin;
            await readSource(dependency.source_index, {range:dependency.range});
            if (!reference || !boundRef || !sameTask(reference, boundRef) || impactSourceOrigin !== origin) return;
            if (origin?.index === index) {
              impactSourceOrigin = {...origin, index: dependency.source_index};
              updateSourceReturn();
            }
            focusSource(dependency.source_index);
          });
          open.disabled ||= !connected || !!pending;
          panel.append(open);
        } else if (dependency) {
          panel.append(element("p", dependency.status === "outside_scope"
            ? language("已登记场次的原修订需要加入比较。", "Add the linked scene’s script revision to the comparison.")
            : language("此片段尚未登记对应场次。", "This clip has no registered scene."), "muted"));
        }
      }
      const invalid = invalidSources.find(item => item.source_index === index);
      if (invalid) panel.append(element("p", invalid.status === "changed"
        ? language("剧本已有新修订", "The script has a newer revision")
        : language("无法核对当前修订", "Current revision could not be verified"), "source-read-error"));
      const reading=textReadings.get(index),failed=sourceReadFailures.get(index);
      if(reading){
        const coverage=element("div",undefined,"source-text-coverage");coverage.setAttribute("role","group");coverage.setAttribute("aria-label",t("sourceCoverage"));coverage.setAttribute("aria-live","polite");
        coverage.append(element("span",t("sourcePage").replace("{page}",String(reading.page_index+1))),document.createTextNode(" "),element("span",reading.page.size_bytes===0?t("sourceEmpty"):reading.complete?t("sourceFull"):t("sourceLoaded").replace("{percent}",String(reading.percentage))));panel.append(coverage);
        const actions=element("div",undefined,"source-text-actions"),previous=previousTextSourceRange(reading),next=nextTextSourceRange(reading);
        const control=(key:string,label:string,range?:SourceRange)=>{const item=button(label,()=>readSource(index,{range}));item.disabled||=!connected||!!pending||!range;item.dataset.sourceTextControl=`${index}:${key}`;return item;};
        if(reading.pages.length>1)actions.append(control("previous",t("previousSource"),previous));
        if(next)actions.append(control("next",t("nextSource"),next));
        if(reading.page.range.byte_start>0&&(reading.page_index>1||!previous))actions.append(control("first",t("firstSource"),{byte_start:0,byte_end:reading.page.size_bytes}));
        panel.append(actions);
        const reference=element("details",undefined,"source-text-reference");reference.open=sourceReferencesOpen.has(index);reference.addEventListener("toggle",()=>{if(reference.open)sourceReferencesOpen.add(index);else sourceReferencesOpen.delete(index);});
        reference.append(element("summary",t("sourceReference")));const raw=element("pre",JSON.stringify({reference:reading.page.fixed_ref,sha256:reading.page.sha256,range:reading.page.range,size_bytes:reading.page.size_bytes},null,2));raw.tabIndex=0;reference.append(raw);panel.append(reference);
      }
      if(sourceReadingIndex===index)panel.append(element("p",t("sourceLoading"),"source-reading"));
      if (failed) {
        const error = element("p", failed.message, "source-read-error");
        error.setAttribute("role", "alert");
        const label = fixed.reference?.kind === "video_clip"
          ? language("重试读取片段信息", "Retry reading clip details") : t("retrySource");
        const retry = button(label, () => readSource(index, failed.selector));
        retry.disabled ||= !connected || !!pending;
        retry.dataset.sourceTextControl = `${index}:retry`;
        panel.append(error, retry);
      }
      if (fixed.content === undefined && fixed.blueprint === undefined && data.allowed_actions?.includes("hetu.task_context.read")) {
        const preview = sourcePreviews.get(index);
        if (!reading&&!failed&&(!preview || preview.next_range)) {
          const load = button(fixed.reference?.kind === "video_clip" ? language("读取片段信息", "Read clip details") : t(preview ? "nextSource" : "readSource"), () => readSource(index));
          load.disabled ||= !connected || !!pending;
          if (fixed.reference?.kind === "video_clip") load.dataset.sourceTextControl = `${index}:clip`;
          panel.append(load);
        }
      }
      if (source.content !== undefined) panel.append(manuscript(source.content, title,`${locale==="en"?"Source text":"来源原文"}: ${title}`,
        source.sha256?{target:{kind:"context",context_ref:{context_id:`context_${index}`,sha256:source.sha256}},offset:reading?.page.range.byte_start??0}:undefined));
      if(source.professional){
        const key=JSON.stringify([index,source.sha256,"professional"]);activeEntities.add(key);
        let content=detailRoots.get(key);if(!content){const node=element('div');content={element:node,renderer:createRoot(node)};detailRoots.set(key,content);}panel.append(content.element);
        content.renderer.render(React.createElement(ProfessionalSourceDetails,{record:source.professional,language:locale}));
      }
      for (const section of source.sections ?? []) {
        panel.append(button(t(section.section), () => readSource(index, { section: section.section })));
      }
      for (const entity of source.entities ?? []) {
        panel.append(button(entity.title, () => readSource(index, { section: source.section, entity_id: entity.entity_id })));
      }
      if (source.next_cursor) panel.append(button(t("moreSourceEntries"), () => readSource(index, { section: source.section, cursor: source.next_cursor! })));
      if (source.section&&!selectedEntity) panel.append(button(t("sourceIndex"), () => readSource(index, {})));
      if (source.blueprint || source.entity) {
        const kinds=[['characters','character','character_id'],['factions','faction','faction_id'],['locations','location','location_id'],['timeline','event','event_id'],['world','world','entry_id'],['rules','rule','rule_id']];
        const entries=source.entity?[source.entity]:kinds.flatMap(([section])=>(source.blueprint?.[section]??[]) as Record<string,unknown>[]);
        const name=(id:string)=>{const entry=entries.find(item=>kinds.some(([, ,key])=>item[key]===id));return (entry?.name??entry?.title??entry?.rationale) as string|undefined ?? (selectedEntity?(locale==='en'?'Referenced entry not attached':'所引设定未附加'):(locale==='en'?'Referenced entry not loaded':'所引设定尚未读取'));};
        for(const [entryIndex,entry] of entries.entries()){
          if(!entry||typeof entry!=='object')continue;
          const entityTitle=entry.name??entry.title;
          if(typeof entityTitle==='string'&&(!source.entity||entityTitle!==title))panel.append(element('h3',entityTitle));
          if(entry.archived)panel.append(element('p',locale==='en'?'Archived':'已归档','meta'));
          const category=kinds.find(([, ,key])=>typeof entry[key]==='string'),key=JSON.stringify([index,source.sha256,category?entry[category[2]]:entryIndex]);activeEntities.add(key);
          let content=detailRoots.get(key);if(!content){const node=element('div');content={element:node,renderer:createRoot(node)};detailRoots.set(key,content);}panel.append(content.element);
          content.renderer.render(React.createElement(CanonEntityDetails,{entity:entry,kind:category?.[1],name,language:locale}));
        }
      }
    }
    if (!data.request.input_snapshot.sources.length) details.append(element("p", t("noSources"), "muted"));
    root.append(details);
    const label = element("label", impact ? language("选择理由或返工范围", "Reason for the choice or revision scope") : t("comment"), "comment-label"); label.htmlFor = "comment";
    const field = element("textarea"); field.id = "comment"; field.maxLength = 4000; field.placeholder = t("placeholder"); field.value = comment;
    field.disabled = !connected || busy || !!pending || data.observation.state === "closed";
    const count = element("p", `${comment.length} / 4000`, "meta");
    field.addEventListener("input", () => {
      comment = field.value; count.textContent = `${comment.length} / 4000`; dirty = true;
      if (!stale) updateStatus(t("dirty"), false);
      const readLatest = document.getElementById("reload-task-result");
      if (readLatest) readLatest.textContent = refreshLabel();
      const revise = document.getElementById("request-changes") as HTMLButtonElement | null;
      if (revise) revise.disabled = !connected || busy || !!pending || stale || !comment.trim() || data?.observation.state === "closed" || !canContinue();
    });
    if (impact && revisionPassages.size) {
      const heading = element("h2", language("本次返工原文", "Passages for this revision"));
      heading.id = "revision-passages";
      heading.tabIndex = -1;
      const scope = element("section", undefined, "feedback-quote");
      scope.setAttribute("aria-labelledby", heading.id);
      const list = element("ul", undefined, "impact-reuse-summary");
      scope.append(heading, list);
      for (const [key, passage] of revisionPassages) {
        const row = element("li");
        const remove = button(language("移除原句", "Remove passage"), () => {
          revisionPassages.delete(key);
          dirty = true;
          render();
          (document.getElementById(heading.id) ?? document.getElementById("comment"))?.focus();
        });
        remove.disabled ||= !connected || !!pending;
        row.append(element("strong", passage.title), element("blockquote", passage.target.range?.quote), remove);
        list.append(row);
      }
      root.append(scope);
    }
    root.append(label);
    if(feedbackSelection){
      const image=feedbackSelection.target.kind==="candidate"&&!!feedbackSelection.target.image_region;
      const whole=feedbackSelection.target.kind==="working_copy"&&!feedbackSelection.target.range;
      const quote=element("section",undefined,"feedback-quote");quote.setAttribute("aria-label",t(image?"imageFeedback":whole?"wholeWorkingFeedback":"feedbackQuote"));
      quote.append(element("strong",feedbackSelection.title));if(!whole)quote.append(element("blockquote",feedbackPosition(feedbackSelection.target)));
      const remove=button(t(image?"removeImageRegion":whole?"removeWorkingFeedback":"removeFeedbackQuote"),()=>{feedbackSelection=undefined;dirty=true;render();document.getElementById("comment")?.focus();});remove.disabled||=!connected||!!pending;quote.append(remove);root.append(quote);
    }
    root.append(field, count);
    const actions = element("div", undefined, "actions");
    const wholeWorking=feedbackSelection?.target.kind==="working_copy"&&!feedbackSelection.target.range;
    const preferenceLabel = impact ? language("保存所选方案", "Save selected plan") : t("save");
    const saveButton = button(busy ? t("saving") : pending ? canRetry ? t("retry") : t("recover") : feedbackSelection?t(wholeWorking?"saveWorkingFeedback":"saveFeedbackQuote"):preferenceLabel, pending ? canRetry ? savePending : recover : feedbackSelection?requestChanges:save, true);
    if (!pending) disableOnStale(saveButton);
    saveButton.disabled ||= !connected || !app.getHostCapabilities()?.serverTools || data.observation.state === "closed" || (stale && !pending);
    if(!data.submission&&!feedbackSelection&&!pending)saveButton.disabled=true;
    if (!pending && !feedbackSelection && !canContinue()) saveButton.disabled = true;
    if(feedbackSelection&&!pending){saveButton.id="request-changes";saveButton.disabled||=!comment.trim();}
    const refreshButton = button(refreshLabel(), refresh);
    refreshButton.id = "reload-task-result";
    refreshButton.disabled ||= !connected || !!pending;
    actions.append(saveButton, refreshButton); root.append(actions, element("p", t("boundary"), "boundary"));
    if (app.features().context) {
      const attach = disableOnStale(button(t("attach"), attachContext));
      attach.disabled ||= !connected || !!pending || stale || data.observation.state === "closed";
      actions.append(attach);
    }
    if (data.allowed_actions?.includes("hetu.task_feedback.save") && data.submission?.candidates.length&&!feedbackSelection) {
      const revise = disableOnStale(button(impact ? language("按所选方案继续", "Continue with the selected plan") : t("revise"), requestChanges));
      revise.id = "request-changes";
      revise.disabled ||= !connected || !!pending || stale || !comment.trim() || data.observation.state === "closed" || !canContinue();
      actions.append(revise);
    }
    if (impact && app.getHostContext()?.["hetu/impactConstraintDraft"] === true &&
        data.allowed_actions?.includes("hetu.task_feedback.save") && data.submission?.candidates.length) {
      root.append(futureConstraintForm());
    }
    const positionFeedback = feedbackForBatch(data, data.last_feedback, data.feedback_head);
    const anchored=positionFeedback?.target_refs?.filter(target=>target.range||target.kind==="candidate"&&target.image_region);
      if(anchored?.length){
        const saved=element("section",undefined,"feedback-quote");saved.setAttribute("aria-label",t("savedFeedbackQuote"));saved.append(element("h2",t("savedFeedbackQuote")));
        for(const target of anchored)saved.append(element("blockquote",feedbackPosition(target)));
        saved.append(element("p",positionFeedback!.public_comment));
        const reference=element("details",undefined,"source-text-reference");reference.append(element("summary",t("sourceReference")),element("pre",JSON.stringify(anchored,null,2)));saved.append(reference);root.append(saved);
      }
    if(boundRef){
      const ref=boundRef,key=JSON.stringify(["feedback-history",ref]);activeEntities.add(key);
      let history=detailRoots.get(key);if(!history){const node=element("div");history={element:node,renderer:createRoot(node)};detailRoots.set(key,history);}root.append(history.element);
      history.renderer.render(React.createElement(TaskFeedbackHistory,{task:ref,revision:data.expected.sha256,language:locale,available:connected&&!!app.getHostCapabilities()?.serverTools,
        disabled:busy||!!pending||stale||dirty||data.observation.state==="closed",
        renderDetails: impact ? ({feedback}) => {
          const labels = reuseLabels(feedback);
          if (!labels) return null;
          return labels.length
            ? React.createElement("ul", {className:"impact-reuse-summary", "aria-label":language("选定的试剪片段", "Selected clips for the rough cut")},
                labels.map((label, index) => React.createElement("li", {key:index}, label)))
            : React.createElement("p", {className:"muted"}, scriptOnlyLabel());
        } : undefined,
        onContinue:data.observation.state==="closed"?undefined:entry=>{
          if(!connected||busy||pending||stale||dirty)return;
          if(feedbackReceipt?.feedback_ref.feedback_id!==entry.feedback_ref.feedback_id||feedbackReceipt.feedback_ref.sha256!==entry.feedback_ref.sha256){
            const previous=deliveries.get(feedbackKey(entry.feedback_ref));delivery=previous?.state??"not_requested";deliverySubmission=previous?.submission_id;
          }
          feedbackReceipt={task_ref:ref,feedback_ref:entry.feedback_ref,feedback:entry.feedback};
          render();root.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${t("copyPrompt")}"]`)?.focus();
        },
        read:(after?:string,signal?:AbortSignal)=>readTaskFeedbackPage(async input=>{
          if(!connected||!boundRef||!sameTask(ref,boundRef))throw Error(t("disconnected"));
          const raw=await app.callServerTool({name:"hetu_list_task_feedback",arguments:{task_ref:ref,...input}});
          if(!connected||!boundRef||!sameTask(ref,boundRef))throw Error(t("disconnected"));
          const response = envelope(raw);
          if (response.error) {
            if (loseReviewAccess(response.error.code, response.error.message)) render();
            throw Error(response.error.message);
          }
          return response.data as any;
        },after,signal),
      }));
    }
    if (feedbackReceipt && data.observation.state !== "closed" && invalidSources.length === 0) {
      const continuation = element("section", undefined, "detail continuation-preview");
      continuation.setAttribute("aria-label", locale === "en" ? "Revision handoff" : "返工交接");
      const fixedFeedback = feedbackReceipt.feedback;
      if (fixedFeedback?.target_refs?.some(target => target.range)) {
        continuation.append(element("h2", language("本次返工原文", "Passages for this revision")));
        for (const target of fixedFeedback.target_refs) {
          if (target.range) continuation.append(element("blockquote", target.range.quote));
        }
        continuation.append(element("p", fixedFeedback.public_comment),
          element("p", locale === "en" ? "Return a reference draft for this passage." : "交回这段的修改参考稿。", "meta"));
      }
      const labels = reuseLabels(fixedFeedback);
      if (labels) {
        if (labels.length) {
          const list = element("ul", undefined, "impact-reuse-summary");
          list.append(...labels.map(label => element("li", label)));
          continuation.append(element("h2", language("本次复用片段", "Clips selected for reuse")), list);
        } else {
          continuation.append(element("p", scriptOnlyLabel()));
        }
      }
      const prompt = element("textarea"); prompt.readOnly = true; prompt.value = continuationPrompt(); prompt.setAttribute("aria-label", t("copyPrompt"));
      continuation.append(prompt);
      const copy = button(t("copy"), async () => {
        if (!await validateContinuation()) return;
        try { await navigator.clipboard.writeText(continuationPrompt()); updateStatus(t("copied"), false); }
        catch { prompt.focus(); prompt.select(); updateStatus(t("copyManually"), false); }
      });
      copy.disabled ||= !connected || !!pending || stale;
      continuation.append(disableOnStale(copy));
      if (app.features().messages && app.features().directSend) {
        const send = button(t("send"), () => sendContinuation());
        send.disabled ||= !connected || !!pending || stale || delivery !== "not_requested";
        continuation.append(disableOnStale(send));
      }
      if (app.features().drafts) {
        for (const [label, target] of [["draft", "active"], ["newDraft", "new"]] as const) {
          const draft = button(t(label), () => sendContinuation(target, false));
          draft.disabled ||= !connected || !!pending || stale || delivery !== "not_requested";
          continuation.append(disableOnStale(draft));
        }
      }
      const followup = data.submission?.feedback_refs?.some(ref => ref.feedback_id === feedbackReceipt!.feedback_ref.feedback_id && ref.sha256 === feedbackReceipt!.feedback_ref.sha256)
        && (delivery==="not_requested"||deliverySubmission!==data.submission.submission_id);
      continuation.append(element("p", t(followup ? "followup" : delivery === "drafted" ? "drafted" : delivery === "accepted" ? "accepted" : delivery === "rejected" ? "rejected" : delivery === "unknown" ? "deliveryUnknown" : "feedbackSaved"), "meta"));
      root.append(continuation);
    }
    if (!app.getHostCapabilities()?.serverTools) root.append(element("p", t("readonly"), "muted"));
    if (data.observation.state === "closed") status = t("closed");
  } else {
    if (!accessLost) root.append(element("p", connected ? t("waiting") : t("connecting"), "empty"));
    if (boundRef && connected && statusError) {
      const retry = button(t(pinnedSubmission ? "reloadPinned" : "refresh"), () => hydrateReview(boundSubmission));
      retry.disabled ||= busy;
      root.append(retry);
    }
  }
  const note = element("p", status, "status"); note.id = "status"; note.setAttribute("role", "status"); note.dataset.error = String(statusError); root.append(note);
  for(const [key,value] of detailRoots)if(!activeEntities.has(key)){value.renderer.unmount();detailRoots.delete(key);}
  if (focusOpenedBatch && connected) {
    const heading = root.querySelector<HTMLElement>(
      ".desktop-impact-plans [data-impact-current='true'] .candidate-heading h2, .candidates:not(.desktop-impact-plans) .candidate-heading h2",
    );
    if (heading) { focusOpenedBatch = false; heading.focus(); }
  }
  syncClipPlaybackControls();
  reportReviewBatch();
}
function scriptOnlyLabel() {
  return language("本次只交接剧本返工。", "This handoff covers script revision only.");
}
function reuseLabels(feedback?: FixedFeedback) {
  if (!Array.isArray(feedback?.reuse_clips) || !data) return undefined;
  const sources = data.request.input_snapshot.sources;
  return feedback.reuse_clips.map(clip => {
    const index = sources.findIndex(({reference}) => reference?.kind === "video_clip" && sameClip(reference, clip));
    const source = sources[index];
    if (!source) return language("固定片段暂不可读。", "The fixed clip is unavailable.");
    const interval = clipInterval(index, source.reference) ?? language("区间暂不可读", "Range unavailable");
    return [source.title, interval].filter(Boolean).join(" ");
  });
}
async function readSource(index: number, selector?: SourceSelector) {
  if (!boundRef || !connected || busy || pending) return;
  const ref = boundRef;
  const source = data?.request.input_snapshot.sources[index];
  if (!source?.sha256) return;
  const submission = data?.submission_ref;
  const generation=++sourceReadGeneration;
  const active=()=>generation===sourceReadGeneration&&connected&&boundRef&&sameTask(ref,boundRef)&&data?.request.input_snapshot.sources[index]?.sha256===source.sha256;
  const isText=["document","resource","outline"].includes(source.reference?.kind??"");
  const clip = source.reference?.kind === "video_clip" ? source.reference : undefined;
  const reading=textReadings.get(index),next=reading?nextTextSourceRange(reading):sourcePreviews.get(index)?.next_range;
  const input = { task_ref: ref, context_ref: { context_id: `context_${index}`, sha256: source.sha256 }, max_bytes: 16 * 1024,...(selector??(next?{range:next}:{})) };
  const focus=(document.activeElement as HTMLElement|null)?.dataset.sourceTextControl;
  const remember=(preview:SourcePreview)=>{sourcePreviews.set(index,preview);sourceReadFailures.delete(index);status=dirty?t("dirty"):"";statusError=false;};
  const failClip = (denied = false) => {
    sourcePreviews.delete(index);
    const message = denied
      ? language("此片段的依据目前不可访问。", "The source for this clip cannot be accessed.")
      : language("暂时无法读取片段信息。", "Clip details could not be read.");
    sourceReadFailures.set(index, {selector: selector ?? {}, message});
  };
  busy = true; sourceReadingIndex=index; render();
  try {
    const result = await app.callServerTool({ name: "hetu_read_task_context", arguments: input });
    if (!active()) return;
    const value = envelope(result);
    if(value.error?.code==='hetu.budget_exceeded'&&(source.reference?.entity_ref||selector?.entity_id)){
      const entity=await readSourceEntity(async(result_path,offset)=>{
        if(!active())throw Error('固定来源已关闭。');
        const raw=await app.callServerTool({name:'hetu_read_task_context',arguments:{task_ref:ref,context_ref:input.context_ref,...(selector?.entity_id?{section:selector.section,entity_id:selector.entity_id}:{}),result_path,offset,max_bytes:16384}});
        if(!active())throw Error('固定来源已关闭。');
        const response=envelope(raw);if(response.error){receive(raw);throw Error(response.error.message);}
        return response.data as unknown as EntityProjection;
      });
      if(active())remember(entity as SourcePreview);return;
    }
    if (value.error) {
      if (!clip) { receive(result); return; }
      const {code, message} = value.error;
      if (code === "forbidden" && submission) {
        // 来源拒绝和任务撤权共用 forbidden，沿原批次核对权限。
        const batch = await app.callServerTool({name: "hetu_open_task_view", arguments: {
          task_ref: ref, submission_id: submission.submission_id, detail: "review",
          result_path: "/submission_ref", max_bytes: 1024,
        }}).then(envelope).catch(() => undefined);
        if (!active() || !sameSubmission(data?.submission_ref, submission)) return;
        const fixed = (batch?.data as {task_page?: {value?: SubmissionRef}} | undefined)?.task_page?.value;
        if (!batch?.error && sameSubmission(fixed, submission)) {
          failClip(true);
          return;
        }
      }
      if (!loseReviewAccess(code, message)) failClip();
      return;
    }
    if(source.reference?.kind==="plugin_object"){
      const professional=await readSourceProfessional(async(result_path,offset)=>{
        if(!active())throw Error('固定来源已关闭。');
        const raw=await app.callServerTool({name:'hetu_read_task_context',arguments:{...input,result_path,offset}});
        if(!active())throw Error('固定来源已关闭。');
        const response=envelope(raw);if(response.error){receive(raw);throw Error(response.error.message);}
        return response.data as unknown as ProfessionalProjection;
      },{context_ref:input.context_ref,fixed_ref:source.reference,sha256:source.sha256},value.data as unknown as ProfessionalProjection);
      if(active())remember(professional);return;
    }
    if (clip) {
      const preview = value.data as unknown as SourcePreview & {sha256?: string};
      if (!preview.video_clip || preview.sha256 !== source.sha256 || !sameClip(clip, preview.video_clip))
        throw Error(t("scopeChanged"));
      remember(preview);
    } else if(isText){
      const received=acceptTextSourcePage(reading,{context_ref:input.context_ref,fixed_ref:source.reference!,sha256:source.sha256,size_bytes:source.size_bytes},value.data as unknown as TextSourcePage,input.range);
      textReadings.set(index,received);remember(received.page);
    }else remember(value.data as unknown as SourcePreview);
  } catch (error) {
    if (active()) {
      if (clip) failClip();
      else {
        if (isText) sourceReadFailures.set(index, {selector:input.range?{range:input.range}:{},message:error instanceof Error?error.message:String(error)});
        showError(error);
      }
    }
  }
  finally { const current=generation===sourceReadGeneration;
    if(current){busy = false;sourceReadingIndex=undefined;}
    if(current||!data&&connected)render();
    if(focus&&active()&&document.hasFocus()){
      const controls=Array.from(root.querySelectorAll<HTMLButtonElement>("[data-source-text-control]"));
      const target=controls.find(item=>item.dataset.sourceTextControl===focus&&!item.disabled)??controls.find(item=>item.dataset.sourceTextControl?.startsWith(`${index}:`)&&!item.disabled);
      if (target) target.focus({preventScroll:true});
      else if (clip) focusSource(index);
    }
  }
}
function updateStatus(value: string, error: boolean) {
  status = value; statusError = error;
  const note = document.getElementById("status");
  if (note) { note.textContent = value; note.dataset.error = String(error); }
}
async function readReference(reference:ReferenceText,range?:SourceRange){
 if(!boundRef||!connected||busy||pending)return;
 const key=reference.key,ref=boundRef,generation=++candidateGeneration;
 const active=()=>generation===candidateGeneration&&connected&&boundRef&&sameTask(ref,boundRef);
 const focus=(document.activeElement as HTMLElement|null)?.dataset.candidateTextControl;
 const expected=reference.expected;
 busy=true;candidateLoading=key;render();
 try{
  const page=await reference.read(range);
  if(!active())return;
  if(page?.sha256!==expected.sha256)throw Error("参考稿正文与固定修订摘要不一致。");
  const fixed={...expected,...page,source_ref:{...expected.fixed_ref,byte_start:page.range.byte_start,byte_end:page.range.byte_end,quote:page.content}};
  const accepted=acceptTextSourcePage(candidateReadings.get(key),expected,fixed,range);
  candidateReadings.set(key,accepted);candidateFailures.delete(key);status=dirty?t("dirty"):"";statusError=false;
 }catch(error){if(active()){candidateFailures.set(key,{range,message:error instanceof Error?error.message:String(error)});showError(error);}}
 finally{if(generation===candidateGeneration){busy=false;candidateLoading=undefined;render();}
  if(focus&&active()&&document.hasFocus()){
   const footer=focus===key+":footer",controls=Array.from(root.querySelectorAll<HTMLElement>("[data-candidate-text-control]"));
   const target=controls.find(item=>item.dataset.candidateTextControl===(footer?key+":next":focus)&&!(item as HTMLButtonElement).disabled)??(footer?controls.find(item=>item.dataset.candidateTextControl===key+":coverage"):undefined);
   target?.focus({preventScroll:!footer});if(footer)target?.closest(".candidate,.working-review")?.scrollIntoView({block:"start"});
  }
 }
}
function pagedReference(card:HTMLElement,reference:ReferenceText){
 const key=reference.key,reading=candidateReadings.get(key),failed=candidateFailures.get(key);
 if(candidateLoading===key)card.append(element("p",t("candidateLoading"),"source-reading"));
 if(failed){const error=element("p",failed.message,"source-read-error");error.setAttribute("role","alert");const retry=button(t("retryCandidate"),()=>readReference(reference,failed.range));retry.disabled||=!connected||!!pending;card.append(error,retry);}
 if(!reading){if(!failed){const load=button(t("readCandidate"),()=>readReference(reference));load.disabled||=!connected||!!pending;card.append(load);}return;}
 const coverage=element("div",undefined,"source-text-coverage");coverage.setAttribute("role","group");coverage.setAttribute("aria-label",t("candidateCoverage"));coverage.setAttribute("aria-live","polite");coverage.tabIndex=-1;coverage.dataset.candidateTextControl=key+":coverage";
 coverage.append(element("span",t("sourcePage").replace("{page}",String(reading.page_index+1))),element("span",reading.complete?t("sourceFull"):t("sourceLoaded").replace("{percent}",String(reading.percentage))));card.append(coverage);
 const actions=element("div",undefined,"source-text-actions");
 const control=(name:string,label:string,range?:SourceRange)=>{const item=button(label,()=>readReference(reference,range));item.disabled||=!connected||!!pending||!range;item.dataset.candidateTextControl=key+":"+name;return item;};
 if(reading.pages.length>1)actions.append(control("previous",t("previousSource"),previousTextSourceRange(reading)));
 const next=nextTextSourceRange(reading);if(next)actions.append(control("next",t("nextSource"),next));
 if(reading.page_index>1)actions.append(control("first",t("firstSource"),{byte_start:0,byte_end:reading.page.size_bytes}));card.append(actions);
 const content=reading.page.content;
 const impact = data?.request.task_kind === "drama_change_impact";
 card.append(reference.kind==="text" || impact ? manuscript(content,reference.title,reference.title,{target:reference.target,offset:reading.page.range.byte_start},impact):element("pre",content,"content"));
 if(next){const footer=control("footer",t("continueCandidate"),next);card.append(footer);}
}
function pagedCandidate(card:HTMLElement,candidate:Candidate){
 const ref=boundRef!,submission=data!.submission!.submission_id,candidate_ref={task_ref:ref,submission_id:submission,candidate_id:candidate.candidate_id};
 pagedReference(card,{key:candidateKey(candidate),title:candidate.title,kind:candidate.kind,target:{kind:"candidate",candidate_ref},
  expected:{context_ref:{context_id:candidate.candidate_id,sha256:candidate.sha256!},fixed_ref:candidate_ref,sha256:candidate.sha256!,size_bytes:candidate.size_bytes},
  read:async range=>{
   const value=envelope(await app.callServerTool({name:"hetu_read_task_candidate",arguments:{task_ref:ref,candidate_ref,...(range?{range}:{}),max_bytes:16384}}));
   if(value.error)throw Error(value.error.message);const received=value.data as any;
   if(!received?.candidate_ref||received.candidate_ref.candidate_id!==candidate_ref.candidate_id||received.candidate_ref.submission_id!==submission||!sameTask(received.candidate_ref.task_ref,ref))throw Error("参考稿与固定批次不一致。");
   return received.page;
  }});
}
function candidateCard(candidate: Candidate,activeEntities:Set<string>) {
  const impact = data?.request.task_kind === "drama_change_impact";
  const scopedRevision = impact && candidate.kind === "text";
  const card = element("section", undefined, "candidate");
  card.setAttribute("aria-label",`${locale==="en"?"Candidate":"候选"} ${candidate.title}`);
  const heading = element("div", undefined, "candidate-heading");
  const input = disableOnStale(element("input")); input.type = impact ? "radio" : "checkbox"; input.name = impact ? "impact-plan" : ""; input.id = candidate.candidate_id; input.checked = selected.has(candidate.candidate_id); input.disabled = !connected || busy || !!pending || stale || data?.observation.state === "closed";
  input.addEventListener("change", () => {
    if (impact) {
      selected.clear();
      clearRevisionScope();
    }
    if (input.checked) selected.add(candidate.candidate_id);
    else selected.delete(candidate.candidate_id);
    dirty = true;
    const readLatest = document.getElementById("reload-task-result");
    if (readLatest) readLatest.textContent = refreshLabel();
    updateStatus(t("dirty"), false);
    if (impact) {
      render();
      document.getElementById(candidate.candidate_id)?.focus({preventScroll: true});
    }
  });
  const label = element("label"); label.htmlFor = input.id;
  const title = element("h2", candidate.title); title.tabIndex = -1;
  label.append(title);
  const kind = candidate.kind === "title" ? "titleKind" : candidate.kind as "concept" | "synopsis" | "outline" | "text" | "image";
  if (!impact) label.append(element("span", messages[locale][kind] ?? candidate.kind, "badge"));
  heading.append(input, label); card.append(heading);
  if (impact) {
    const sources = element("div", undefined, "source-text-actions");
    const reuse = element("fieldset", undefined, "impact-reuse");
    reuse.append(element("legend", language("本次试剪片段", "Clips for this rough cut")));
    data?.request.input_snapshot.sources.forEach((source, index) => {
      const fixed = source.reference;
      if (!fixed || !candidate.source_refs?.some(reference => reference.kind === fixed.kind &&
        (fixed.kind === "document"
          ? reference.document_id === fixed.document_id && reference.revision_id === fixed.revision_id
          : fixed.kind === "video_clip" ? sameClip(reference, fixed)
          : reference.sha256 && reference.sha256 === fixed.sha256))) return;
      const title = source.title || t("readSource");
      const interval = clipInterval(index, fixed);
      const clipLabel = interval ? `${title} ${interval}` : title;
      if (fixed.kind === "video_clip" && interval && selected.has(candidate.candidate_id) &&
          data?.allowed_actions?.includes("hetu.task_feedback.save")) {
        const option = element("label");
        const checkbox = element("input");
        checkbox.type = "checkbox";
        disableOnStale(checkbox);
        checkbox.checked = reuseSelection.has(index);
        checkbox.disabled = !connected || busy || !!pending || stale || data.observation.state === "closed" ||
          data.impact_sources?.some(source => source.status !== "current") === true;
        checkbox.addEventListener("change", () => {
          if (checkbox.checked) reuseSelection.add(index);
          else reuseSelection.delete(index);
          dirty = true;
          const reload = document.getElementById("reload-task-result");
          if (reload) reload.textContent = refreshLabel();
          updateStatus(t("dirty"), false);
        });
        option.append(checkbox, element("span", clipLabel));
        reuse.append(option);
      }
      const label = fixed.kind === "video_clip"
        ? (locale === "en" ? `View clip source ${clipLabel}` : `查看片段依据 ${clipLabel}`)
        : title;
      const evidence = impactSourceButton(label, index, candidate.candidate_id, "source");
      if (fixed.kind === "video_clip" && source.sha256 && app.getHostContext()?.["hetu/taskClipPlayback"] === true) {
        const key = `${candidate.candidate_id}:${index}`;
        const play = button(locale === "en" ? `Play clip ${clipLabel}` : `播放片段 ${clipLabel}`, async () => {
          if (clipPlayback && clipPlayback.phase !== "failed") return;
          const opening = {key, phase: "opening"} as const;
          clipPlayback = opening;
          syncClipPlaybackControls();
          try {
            const result = await app.callServerTool({name: "hetu_preview_task_clip", arguments: {
              context_ref: {context_id: `context_${index}`, sha256: source.sha256},
            }});
            if (clipPlayback === opening) clipPlayback = {key, phase: result.isError ? "failed" : "playing"};
          } catch {
            if (clipPlayback === opening) clipPlayback = {key, phase: "failed"};
          }
          syncClipPlaybackControls();
        });
        play.dataset.clipPlaybackTrigger = key;
        play.disabled = !connected || busy || !!pending;
        const group = element("div", undefined, "clip-playback-actions");
        const note = element("span", undefined, "clip-playback-status muted");
        note.setAttribute("aria-live", "polite");
        group.append(play, evidence, note);
        sources.append(group);
      } else sources.append(evidence);
    });
    if (sources.childElementCount) card.append(sources);
    if (reuse.childElementCount > 1) {
      reuse.append(element("p", language("留空时只交接剧本返工。", "Leave empty to hand off script revision only."), "muted"));
      card.append(reuse);
    }
    const {estimated, incurred} = candidate.impact_costs ?? {};
    if (estimated || incurred) {
      const costs = element("section", undefined, "impact-costs");
      costs.setAttribute("aria-label", language("制作费用", "Production costs"));
      const sources = element("details");
      sources.append(element("summary", language("费用依据", "Cost sources")));
      for (const [kind, label, cost] of [
        ["estimated", language("预计新增支出", "Estimated additional cost"), estimated],
        ["incurred", language("已发生费用（据提交凭证）", "Incurred cost (reported receipt)"), incurred],
      ] as const) {
        if (!cost) continue;
        const row = element("p", undefined, "impact-cost-row");
        row.append(element("span", label), element("strong", `${cost.amount} ${cost.currency}`));
        costs.append(row);
        const evidence = element("div", undefined, "impact-cost-source");
        evidence.append(element("p", cost.basis, "muted"));
        const source = data?.request.input_snapshot.sources[cost.source_ref_index];
        if (source) {
          const action = kind === "estimated" ? language("查看预计支出依据", "View estimate source")
            : language("查看已发生费用依据", "View incurred cost source");
          evidence.append(impactSourceButton(`${action} ${source.title ?? ""}`.trim(), cost.source_ref_index, candidate.candidate_id, kind));
        }
        sources.append(evidence);
      }
      if (!estimated) costs.append(element("p", language("预计费用待核对", "Estimate pending"), "muted"));
      costs.append(sources);
      card.append(costs);
    } else if (!scopedRevision) {
      card.append(element("p", language("费用待核对", "Costs pending"), "muted"));
    }
  }
  if (candidate.kind === "image") {
    const preview = data?.image_previews?.find(item => item.candidate_id === candidate.candidate_id);
    if (preview?.media_type === "image/jpeg" && /^[A-Za-z0-9+/]*={0,2}$/.test(preview.base64) && preview.base64.length <= 350000) {
      const key=JSON.stringify(["image",data!.submission!.submission_id,candidate.candidate_id]),submission=data!.submission!.submission_id;
      activeEntities.add(key);
      let content=detailRoots.get(key);if(!content){const node=element("div");content={element:node,renderer:createRoot(node)};detailRoots.set(key,content);}
      card.append(content.element);
      const saved=data?.last_feedback?.target_refs?.find(target=>target.kind==="candidate"&&target.candidate_ref.submission_id===submission&&target.candidate_ref.candidate_id===candidate.candidate_id);
      const renderPreview=()=>content!.renderer.render(React.createElement(ImageRegionPreview,{src:`data:image/jpeg;base64,${preview.base64}`,title:candidate.title,width:candidate.width!,height:candidate.height!,value:imageRegions.has(key)?imageRegions.get(key):saved?.kind==="candidate"?saved.image_region:undefined,language:locale,disabled:!connected||busy||!!pending||stale||!data?.allowed_actions?.includes("hetu.task_feedback.save")||data.observation.state==="closed",
        onChange:(region:ImageRegion|undefined)=>{
          if(!connected||busy||pending||stale||data?.submission?.submission_id!==submission)return;
          imageRegions.set(key,region);
          if(feedbackSelection?.target.kind==="candidate"&&feedbackSelection.target.candidate_ref.candidate_id===candidate.candidate_id&&feedbackSelection.target.image_region){
            feedbackSelection=region?{...feedbackSelection,target:{...feedbackSelection.target,image_region:region}}:undefined;dirty=true;render();
          }else renderPreview();
        },
        onSelect:(region:ImageRegion)=>{if(!connected||busy||pending||stale||!boundRef||data?.submission?.submission_id!==submission)return;feedbackSelection={title:candidate.title,target:{kind:"candidate",candidate_ref:{task_ref:boundRef,submission_id:submission,candidate_id:candidate.candidate_id},image_region:region}};dirty=true;render();document.getElementById("comment")?.focus();},
      }));
      renderPreview();
    } else card.append(element("p", t("imageMissing"), "unavailable"));
    card.append(element("p", `${candidate.width} × ${candidate.height}`, "meta"));
  } else if (candidate.patches?.length) {
    renderPatches(card, candidate, candidate.patches);
  } else if(candidate.content_read_action){pagedCandidate(card,candidate);
  } else card.append(candidate.kind === "text" || impact ? manuscript(candidate.content ?? "", candidate.title,candidate.title,
    boundRef&&data?.submission?{target:{kind:"candidate",candidate_ref:{task_ref:boundRef,submission_id:data.submission.submission_id,candidate_id:candidate.candidate_id}},offset:0}:undefined,impact) : element("pre", candidate.content ?? "", "content"));
  return card;
}
function renderPatches(card: HTMLElement, candidate: Candidate, patches: Patch[]) {
  const en = locale === "en", key = candidateKey(candidate);
  const snapshot = data, ref = boundRef;
  const opinions = [...new Map(snapshot?.submission?.feedback_refs?.map(opinion => [feedbackKey(opinion), opinion])).values()];
  const editScope = snapshot?.request.task_kind === "drama_change_impact"
    ? candidate.source_refs?.find(source => source.kind === "document") : snapshot?.request.edit_scope;
  const baseline = snapshot?.request.input_snapshot.sources.find(source => source.reference?.kind === "document" &&
    source.reference.document_id === editScope?.document_id && source.reference.revision_id === editScope?.revision_id)?.content;
  const sourceIndex = snapshot?.request.input_snapshot.sources.findIndex(source => source.reference?.kind === "document" &&
    source.reference.document_id === editScope?.document_id && source.reference.revision_id === editScope?.revision_id);
  const matches = (opinion: FixedFeedback, patch: Patch) => opinion.target_refs?.some(target => {
    if (target.kind !== "context" || !target.range || target.context_ref.context_id !== `context_${sourceIndex}`) return false;
    const {byte_start, byte_end} = target.range;
    return patch.byte_start === patch.byte_end
      ? byte_start <= patch.byte_start && patch.byte_start <= byte_end
      : byte_start < patch.byte_end && patch.byte_start < byte_end;
  });
  const getOpinion = (opinion: FeedbackRef) => {
    const key = feedbackKey(opinion);
    return patchFeedback.get(key) ??
      (snapshot?.feedback_head && key === feedbackKey(snapshot.feedback_head) ? snapshot.last_feedback : undefined);
  };
  const selection = patchSelections.get(key) ?? {index: 0, side: "before", navigated: false};
  const section = element("section", undefined, "patch");
  section.setAttribute("aria-label", en ? "Changes" : "改动");
  const tools = element("div", undefined, "patch-navigation");
  const count = element("span", undefined, "meta");
  count.tabIndex = -1;
  count.setAttribute("aria-live", "polite");
  const before = element("div", undefined, "patch-before"), after = element("div", undefined, "patch-after"),
    pair = element("div", undefined, "patch-pair");
  pair.append(before, after);
  const previous = button(en ? "Previous change" : "上处", () => {selection.navigated = true; selection.index--; update();});
  const next = button(en ? "Next change" : "下处", () => {selection.navigated = true; selection.index++; update();});
  const sides = element("div", undefined, "patch-side-buttons");
  const beforeLabel = en ? "Original" : "原文", afterLabel = en ? "Reference draft" : "参考稿";
  const showBefore = button(beforeLabel, () => {selection.side = "before"; update();});
  const showAfter = button(afterLabel, () => {selection.side = "after"; update();});
  sides.append(showBefore, showAfter);
  const comment = element("div", undefined, "patch-feedback");
  const batchFeedback = element("details");
  batchFeedback.append(element("summary", en ? "Batch feedback" : "批次意见"));
  const batchComments = element("div");
  batchFeedback.append(batchComments);
  const recovery = element("div", undefined, "patch-feedback-recovery");
  const readStatus = element("span", undefined, "muted");
  readStatus.setAttribute("aria-live", "polite");
  readStatus.setAttribute("aria-atomic", "true");
  let unread = opinions.filter(opinion => !getOpinion(opinion));
  let readingOpinions = false;
  const retry = button(en ? "Retry reading feedback" : "重试读取意见", async () => {
    if (readingOpinions || !unread.length) return;
    selection.navigated = true;
    readStatus.textContent = en ? "Reading feedback…" : "正在读取意见…";
    await loadOpinions();
  });
  retry.hidden = true;
  recovery.append(readStatus, retry);
  const full = element("details");
  full.append(element("summary", en ? "Full text" : "全文"));
  full.addEventListener("toggle", () => {
    if (!full.open || full.childElementCount !== 1) return;
    if (baseline !== undefined) {
      const original = element("details");
      original.append(element("summary", beforeLabel), manuscript(baseline, beforeLabel));
      full.append(original);
    }
    if (candidate.content !== undefined) full.append(manuscript(candidate.content, afterLabel));
    else pagedCandidate(full, candidate);
  });
  function update() {
    patchSelections.set(key, selection);
    const patch = patches[selection.index];
    if (!patch) return;
    count.textContent = `${selection.index + 1} / ${patches.length} ${t("change")}`;
    previous.disabled = busy || selection.index === 0;
    next.disabled = busy || selection.index === patches.length - 1;
    pair.dataset.side = selection.side;
    showBefore.setAttribute("aria-pressed", String(selection.side === "before"));
    showAfter.setAttribute("aria-pressed", String(selection.side === "after"));
    const offsets = baseline === undefined ? null : sourceOffsets(baseline, patch);
    const lead = baseline && offsets ? Array.from(baseline.slice(Math.max(0, offsets.from - 128), offsets.from)).slice(-48).join("") : "";
    const tail = baseline && offsets ? Array.from(baseline.slice(offsets.to, offsets.to + 128)).slice(0, 48).join("") : "";
    before.replaceChildren(element("strong", beforeLabel), document.createTextNode(lead),
      element("del", patch.quote || (en ? "Insertion point" : "插入位置")), document.createTextNode(tail));
    after.replaceChildren(element("strong", afterLabel), document.createTextNode(lead),
      element("ins", patch.replacement || (en ? "Deleted" : "已删除")), document.createTextNode(tail));
    const remarks = opinions.map(getOpinion).filter((item): item is FixedFeedback => !!item?.public_comment);
    comment.replaceChildren(...remarks.filter(item => matches(item, patch)).map(item => element("p", item.public_comment)));
    comment.hidden = !comment.childElementCount;
    batchComments.replaceChildren(...remarks.filter(item => !item.target_refs?.some(target => target.kind === "context" && target.range))
      .map(item => element("p", item.public_comment)));
    batchFeedback.hidden = !batchComments.childElementCount;
  }
  function locateOpinion() {
    if (!selection.navigated) {
      for (const item of opinions.map(getOpinion).reverse()) {
        if (!item) continue;
        const index = patches.findIndex(patch => matches(item, patch));
        if (index >= 0) { selection.index = index; break; }
      }
    }
    update();
  }
  async function loadOpinions() {
    if (!ref || !connected || !unread.length) return;
    readingOpinions = true;
    retry.setAttribute("aria-disabled", "true");
    await Promise.allSettled(unread.map(opinion => readPatchFeedback(ref, opinion)));
    if (!connected || data !== snapshot || !section.isConnected) return;
    readingOpinions = false;
    retry.removeAttribute("aria-disabled");
    unread = unread.filter(opinion => !getOpinion(opinion));
    locateOpinion();
    readStatus.textContent = unread.length ? (en ? "Some feedback could not be read." : "部分意见读取失败。") : "";
    if (!unread.length && document.activeElement === retry) count.focus({preventScroll: true});
    retry.hidden = !unread.length;
  }
  locateOpinion();
  tools.append(count, previous, next);
  section.append(tools, sides, pair, comment, batchFeedback, recovery, full);
  card.append(section);
  void loadOpinions();
}
function readPatchFeedback(ref: TaskRef, opinion: FeedbackRef) {
  const key = feedbackKey(opinion);
  const existing = patchFeedbackReads.get(key);
  if (existing) return existing;
  const reading = readFixedFeedback(ref, opinion).then(feedback => {
    if (patchFeedbackReads.get(key) === reading) patchFeedback.set(key, feedback);
    return feedback;
  }).finally(() => {
    if (patchFeedbackReads.get(key) === reading) patchFeedbackReads.delete(key);
  });
  patchFeedbackReads.set(key, reading);
  return reading;
}
async function readFixedFeedback(ref: TaskRef, opinion: FeedbackRef) {
  const page = await readTaskFeedbackPage(async input => {
    const response = envelope(await app.callServerTool({name: "hetu_list_task_feedback", arguments: {task_ref: ref, feedback_ref: opinion, ...input}}));
    if (response.error) throw Error(response.error.message);
    return response.data as any;
  });
  const selected = page.feedback.find(item => feedbackKey(item.feedback_ref) === feedbackKey(opinion) && sameTask(item.feedback.task_ref, ref));
  if (!selected) throw Error(t("scopeChanged"));
  return selected.feedback;
}
async function refresh() {
  if (!boundRef || pending) return;
  if (availableResult) { await openObservedResult(true); return; }
  busy = true; render();
    try {
      if (receive(await loadView(boundRef), true)) {
        clearRevisionScope();
        Object.assign(futureDraft, {open: false, scope: "", rule: ""});
        status = "";
        statusError = false;
      }
    }
  catch (error) { showError(error); }
  finally { busy = false; render(); }
}
async function readImpactSources(current: TaskData, ref: TaskRef) {
  const result = await loadView(ref, current.submission_ref?.submission_id, "review");
  if (!connected || data !== current || !boundRef || !sameTask(ref, boundRef)) return;
  const value = envelope(result);
  if (value.error) {
    receive(result);
    return;
  }
  const reviewed = value.data;
  if (!reviewed || !sameTask(ref, taskRef(reviewed)) || reviewed.request_sha256 !== current.request_sha256 ||
      !Array.isArray(reviewed.impact_sources)) throw new Error(t("scopeChanged"));
  current.impact_sources = reviewed.impact_sources;
  return reviewed.impact_sources;
}
async function recheckImpact() {
  if (!boundRef || !data || busy || pending || !connected) return;
  const original = data;
  const reference = boundRef;
  busy = true;
  render();
  let firstInvalid: number | undefined;
  try {
    const sources = await readImpactSources(original, reference);
    if (!sources) return;
    firstInvalid = sources.find(source => source.status !== "current")?.source_index;
    status = firstInvalid !== undefined ? "" : locale === "en" ? "The script sources are current." : "剧本依据仍是当前修订。";
    statusError = false;
  } catch (error) { if (data === original || !data) showError(error); }
  finally {
    busy = false;
    render();
    if (data === original && document.hasFocus()) {
      if (firstInvalid !== undefined) focusSource(firstInvalid);
      else root.querySelector<HTMLButtonElement>("#recheck-impact-sources")?.focus({preventScroll:true});
    }
  }
}
async function save() {
  if (!data || !boundRef || stale || pending) return;
  pendingAction = "hetu.interactions.save_selection";
  pending = {
    task_ref: boundRef, expected: data.expected,
    candidate_refs: [...selected].map(candidate_id => ({ task_ref: boundRef, submission_id: data!.submission!.submission_id, candidate_id })),
    comment, operation_key: `app-selection-${crypto.randomUUID()}`,
  };
  await savePending();
}
async function requestChanges() {
  if (!data || (!data.submission&&!feedbackSelection) || !boundRef || stale || pending || !comment.trim()) return;
  let targets:FeedbackTarget[] = feedbackSelection?[feedbackSelection.target]:(data.submission?.candidates??[]).map(item => ({ kind: "candidate", candidate_ref: { task_ref: boundRef, submission_id: data!.submission!.submission_id, candidate_id: item.candidate_id } }));
  const selectedTargets = targets.filter(item => item.kind === "candidate" && selected.has(String(item.candidate_ref.candidate_id)));
  if (!feedbackSelection && data.request.task_kind === "drama_change_impact") {
    if (selectedTargets.length !== 1) return;
    targets = [...selectedTargets, ...Array.from(revisionPassages.values(), passage => passage.target)];
  }
  const reuseClips = !feedbackSelection && data.request.task_kind === "drama_change_impact"
    ? data.request.input_snapshot.sources.flatMap(({reference}, index) =>
      reference?.kind === "video_clip" && reuseSelection.has(index) ? [reference] : [])
    : undefined;
  pendingAction = "hetu.task_feedback.save";
  pending = { task_ref: boundRef, target_refs: targets, expected_feedback_head: data.feedback_head ?? null,
    intent: "request_changes", public_comment: comment, selected_refs: selectedTargets,
    ...(reuseClips ? {reuse_clips: reuseClips} : {}), operation_key: `app-feedback-${crypto.randomUUID()}` };
  await savePending();
}
function futureConstraintForm() {
  const panel = element("details", undefined, "detail");
  panel.open = futureDraft.open;
  panel.addEventListener("toggle", () => { futureDraft.open = panel.open; });
  panel.append(element("summary", language("用于后续创作", "Use in future drafts")));
  const candidate = data?.submission?.candidates.find(item => selected.has(item.candidate_id));
  if (!candidate || selected.size !== 1) {
    panel.append(element("p", language("先选择一个方案。", "Choose one plan first."), "muted"));
    return panel;
  }
  panel.append(element("p", candidate.title));
  const locked = !connected || busy || !!pending || stale || data?.observation.state === "closed" ||
    data?.impact_sources?.some(source => source.status !== "current") === true;
  const save = disableOnStale(button(language("保存为作品资料草稿", "Save to project as a draft"), saveFutureConstraint));
  function field(key: "scope" | "rule", caption: string, limit: number) {
    const label = element("label", caption, "comment-label");
    const input = element("textarea");
    input.value = futureDraft[key];
    input.maxLength = limit;
    input.disabled = locked;
    input.addEventListener("input", () => {
      futureDraft[key] = input.value;
      dirty = true;
      if (!stale) updateStatus(t("dirty"), false);
      save.disabled = locked || stale || !futureDraft.scope.trim() || !futureDraft.rule.trim();
    });
    label.append(input);
    return label;
  }
  save.disabled = locked || !futureDraft.scope.trim() || !futureDraft.rule.trim();
  panel.append(field("scope", language("适用范围", "Scope"), 1000),
    field("rule", language("创作约束", "Creative constraint"), 4000), save);
  return panel;
}
async function saveFutureConstraint() {
  if (!boundRef || !data?.submission || !connected || pending || busy || stale ||
      data.observation.state === "closed" || selected.size !== 1 ||
      data.impact_sources?.some(source => source.status !== "current")) return;
  const scope = futureDraft.scope.trim(), rule = futureDraft.rule.trim();
  const candidate_id = data.submission.candidates.find(item => selected.has(item.candidate_id))?.candidate_id;
  if (!scope || !rule || !candidate_id) return;
  const target = {kind:"candidate", candidate_ref:{task_ref:boundRef, submission_id:data.submission.submission_id, candidate_id}};
  pendingAction = "hetu.task_feedback.save";
  pending = {task_ref:boundRef, expected_feedback_head:data.feedback_head ?? null, intent:"preference",
    target_refs:[target], selected_refs:[target], future_constraint:{scope, rule},
    public_comment:comment.trim() || language("将所选方案用于后续创作。", "Use this plan in future drafts."),
    operation_key:`app-constraint-${crypto.randomUUID()}`};
  await savePending();
}
function continuationPrompt() {
  if (!feedbackReceipt) return "";
  const prompt = continuationText(feedbackReceipt.task_ref, feedbackReceipt.feedback_ref, locale);
  return data?.request.task_kind === "drama_change_impact"
    ? prompt + "\n\n" + language("按这条继续意见的原文选区返工。有原文选区时，每集提交一份引用对应分集的补丁参考稿。用 reuse_clips 核对所选镜头与固定区间。",
        "Use the source passages in this feedback as the revision scope. When passages are selected, submit one patch-based draft per episode with its fixed source. Read reuse_clips for the selected shots and ranges.")
    : prompt;
}
async function validateContinuation() {
  if (!feedbackReceipt || !boundRef || !connected || pending || stale) return false;
  const original=feedbackReceipt,ref=boundRef;
  try {
    const feedback=envelope(await app.callServerTool({name:"hetu_list_task_feedback",arguments:{task_ref:ref,feedback_ref:original.feedback_ref,limit:1,result_path:"/feedback/0/feedback_ref",max_bytes:1024}}));
    if(!connected||feedbackReceipt!==original||!boundRef||!sameTask(ref,boundRef))return false;
    if(feedback.error)throw Error(feedback.error.message);
    const fixed=(feedback.data as any)?.feedback_page?.value;
    if(fixed?.feedback_id!==original.feedback_ref.feedback_id||fixed?.sha256!==original.feedback_ref.sha256)throw Error(t("scopeChanged"));
    const result = await loadView(ref,undefined,"review");
    const value = envelope(result);
    if(!connected||feedbackReceipt!==original||!boundRef||!sameTask(ref,boundRef))return false;
    if (value.error) { receive(result); return false; }
    if (!value.data || !sameTask(boundRef, taskRef(value.data)) || value.data.observation.state === "closed") throw new Error(t("closed"));
    if (value.data.impact_sources?.some(source => source.status !== "current")) {
      if (data) data.impact_sources = value.data.impact_sources;
      throw new Error(locale === "en" ? "Check the current scripts before continuing." : "请核对当前剧本后再继续。");
    }
    return connected && feedbackReceipt===original && !stale;
  } catch (error) { if(connected&&feedbackReceipt===original){showError(error);render();} return false; }
}
async function sendContinuation(target: "active" | "new" = "active", send = true) {
  if (busy || delivery !== "not_requested" || !app.features().messages) return;
  busy = true; render();
  if (!await validateContinuation()) { busy = false; render(); return; }
  const original = feedbackReceipt;
  delivery = "unknown"; deliverySubmission=data?.submission?.submission_id;deliveries.set(feedbackKey(original!.feedback_ref),{state:delivery,submission_id:deliverySubmission}); render();
  try {
    const result = await app.sendText(continuationPrompt(), target, send);
    if (!connected || feedbackReceipt !== original) return;
    delivery = result.isError ? "rejected" : send ? "accepted" : "drafted";
    deliveries.set(feedbackKey(original!.feedback_ref),{state:delivery,submission_id:deliverySubmission});
  } catch { if (connected && feedbackReceipt === original) delivery = "unknown"; }
  finally { busy = false; render(); }
}
async function attachContext() {
  if (!boundRef || !data || busy || pending || stale || !app.features().context) return;
  const original = boundRef, expected = data.expected.sha256;
  busy = true; render();
  try {
    const result = await app.callServerTool({ name: "hetu_open_task_view", arguments: { task_ref: original } });
    const value = envelope(result);
    if (value.error) { receive(result); return; }
    if (!connected || !boundRef || !sameTask(original, boundRef)) return;
    if (!value.data || value.data.expected.sha256 !== expected || value.data.observation.state === "closed") {
      stale = true; throw new Error(t("changed"));
    }
    const references = { task_ref: original, submission_id: data!.submission?.submission_id ?? null,
      candidate_refs: [...selected].map(candidate_id => ({ task_ref: original, submission_id: data!.submission?.submission_id, candidate_id })),
      feedback_ref: feedbackReceipt?.feedback_ref ?? null };
    await app.attachText(`河图洛书固定任务引用 / Fixed Hetu task references\n${JSON.stringify(references)}\n按原任务授权读取；引用不授予权限。Read within the task grant; references do not grant access.`);
    if (connected && boundRef && sameTask(original, boundRef)) { status = t("attached"); statusError = false; }
  } catch (error) { if (connected) showError(error); }
  finally { busy = false; render(); }
}
async function savePending() {
  if (!pending) return;
  busy = true; canRetry = false; render();
  try {
    const result = envelope(await app.callServerTool({ name: pendingAction === "hetu.task_feedback.save" ? "hetu_save_task_feedback" : "hetu_save_task_selection", arguments: pending }));
    if (result.status === "succeeded") await finishSave(result);
    else if (result.status === "blocked" && result.error?.code !== "workspace_busy") {
      pending = undefined; showError(new Error(`${result.error?.code}: ${result.error?.message}`));
      if (result.error?.code === "revision_conflict" && data?.request.task_kind === "drama_change_impact" && boundRef)
        await readImpactSources(data, boundRef).catch(() => undefined);
    } else { status = t("unknown"); statusError = true; }
  } catch { status = t("unknown"); statusError = true; }
  finally { busy = false; render(); }
}
async function finishSave(result: Envelope) {
  const savedConstraint = captureFeedback(result);
  const keepsDraft = pendingAction === "hetu.interactions.save_selection" &&
    (revisionPassages.size || reuseSelection.size || futureDraft.scope || futureDraft.rule);
  const draft = keepsDraft ? reviewDraft() : undefined;
  if (draft && result.data?.expected?.sha256) draft.expected = result.data.expected.sha256;
  pending = undefined;
  dirty = !!draft;
  draftExpected = draft?.expected;
  try {
    if (boundRef) {
      const view = await loadView(boundRef, draft?.batch.submission_id);
      const reply = envelope(view);
      if (draft && !reply.error && !sameSubmission(reply.data?.submission_ref, draft.batch))
        throw Error(t("scopeChanged"));
      receive(view, true, draft ?? undefined);
    }
  } catch (error) {
    stale = true;
    if (draft) { showError(error); return; }
  }
  if (draft && stale) return;
  status = savedConstraint
    ? language("创作约束已保存为作品资料草稿。", "Creative constraint saved as a project draft.")
    : t(pendingAction === "hetu.task_feedback.save" ? "feedbackSaved" : "saved");
  statusError = false;
}
function captureFeedback(result: Envelope) {
  if (result.data?.feedback?.future_resource_ref) {
    Object.assign(futureDraft, {open:false, scope:"", rule:""});
    return true;
  }
  if (pendingAction === "hetu.task_feedback.save" && result.data?.feedback_ref && boundRef) {
    feedbackReceipt = {feedback_ref: result.data.feedback_ref, task_ref: boundRef, feedback: result.data.feedback};
    if (pending && Array.isArray(pending.reuse_clips)) revisionPassages.clear();
    delivery = "not_requested";deliverySubmission=undefined;
  }
  return false;
}
async function recover() {
  if (!pending || !boundRef) return;
  busy = true; render();
  try {
    const uri = `hetu://task/${boundRef.scope_ref.kind}/${boundRef.scope_ref.id}/${boundRef.task_id}/operations/by-key?action=${pendingAction}&key=${encodeURIComponent(String(pending.operation_key))}`;
    let result;
    if (boundRef.sha256) {
      result = envelope(await app.callServerTool({ name: "hetu_read_task_operation", arguments: { task_ref: boundRef, action: pendingAction, key: pending.operation_key } }));
    } else {
      const resource = await app.readServerResource({ uri });
      const text = resource.contents.find(item => "text" in item);
      result = JSON.parse(text && "text" in text ? text.text : "null");
    }
    if (result?.data?.original_result?.status === "succeeded") await finishSave(result.data.original_result);
    else if (result?.error?.code === "not_found") { canRetry = true; status = t("noOperation"); statusError = false; }
    else { status = t("unknown"); statusError = true; }
  } catch { status = t("unknown"); statusError = true; }
  finally { busy = false; render(); }
}

app.setRequestHandler("ui/hetu/read-review-draft", {
  params: McpUiResourceTeardownRequestSchema.shape.params,
  result: McpUiResourceTeardownResultSchema,
}, async () => {
  if (app.getHostContext()?.["hetu/reviewDraft"] !== true) return {};
  if (pending || busy || workingReview.busy) return {pending: true};
  const draft = reviewDraft();
  return draft === undefined ? {} : {draft};
});
app.ontoolinput = ({ arguments: input }) => {
  const ref = input?.task_ref as TaskRef | undefined;
  if (!ref?.scope_ref || !ref.task_id) return;
  if (boundRef && !sameTask(boundRef, ref)) { showError(new Error(t("scopeChanged"))); render(); return; }
  boundRef = ref;
  focusOpenedBatch = app.getHostContext()?.["hetu/focusReviewBatch"] === true;
  if(typeof input?.submission_id==="string"){boundSubmission=input.submission_id;pinnedSubmission=input.submission_id;}
  if (!data && app.getHostContext()?.["hetu/reviewDraft"] === true) {
    const draft = input?.review_draft as Partial<ReviewDraft> | undefined;
    if (draft?.batch?.submission_id === pinnedSubmission && typeof draft?.batch?.sha256 === "string" &&
        typeof draft.expected === "string" && typeof draft.comment === "string" && Array.isArray(draft.selected) &&
        Array.isArray(draft.passages) && Array.isArray(draft.clips) && draft.future) interruptedDraft = draft as ReviewDraft;
  }
};
app.ontoolresult = result => {
  try {
    const reply = envelope(result);
    if ((reply.data as any)?.task_page || (reply.data as any)?.feedback_page) return;
    if (data && (data.request.task_kind === "revision" || feedbackReceipt) &&
        reply.data?.submission_ref && !sameSubmission(data.submission_ref, reply.data.submission_ref)) {
      void observeResults();
      return;
    }
    if (data && !reply.error && !reply.data?.request && !(reply.data as any)?.response) return;
    if (receive(result)) render();
  } catch (error) { showError(error); render(); }
};
app.onhostcontextchanged = context => {
  if (context.theme) document.documentElement.dataset.theme = context.theme;
  let changed = syncReading(context);
  if (context.locale) { const next = context.locale.startsWith("en") ? "en" : "zh-CN"; if (next !== locale) { locale = next; document.documentElement.lang = locale; changed = true; } }
  if (changed) render();
  const revision = context["hetu/clipPlaybackReturn"];
  if (typeof revision === "number" && revision > clipPlaybackReturn) {
    clipPlaybackReturn = revision;
    const origin = clipPlayback;
    clipPlayback = undefined;
    syncClipPlaybackControls();
    if (origin) root.querySelector<HTMLButtonElement>(`[data-clip-playback-trigger="${CSS.escape(origin.key)}"]`)
      ?.focus({preventScroll:true});
  }
};
app.ontoolcancelled = () => { status = t("unknown"); statusError = true; render(); };
function stopResultObservation() {
  window.removeEventListener("focus", observeOnReturn);
  document.removeEventListener("visibilitychange", observeOnReturn);
  availableResult = undefined;
  updateResultNotice();
}
app.onteardown = async () => { stopResultObservation();workingReview.close();reviewReading?.abort();candidateGeneration++;candidateLoading=undefined;candidateReadings.clear();candidateFailures.clear();connected = false; connecting = false; busy = false; data = undefined; clearSourcePreviews(); feedbackSelection=undefined;feedbackReceipt = undefined; selected.clear(); comment = ""; status = t("disconnected"); statusError = false; render(); return {}; };
render();
return {
  receive(result: ToolResult) { if (receive(result)) render(); },
  canLeave() { return !dirty && !pending && !busy && !workingReview.busy; },
  ready() {
    connected = true;
    connecting = false;
    const theme = app.getHostContext()?.theme;
    if (theme) document.documentElement.dataset.theme = theme;
    render();
  },
  failed(error?: unknown) { workingReview.close();connected = false; connecting = false; busy = false; showError(error ?? new Error(t("unavailable"))); render(); },
  dispose() { app.removeRequestHandler("ui/hetu/read-review-draft");stopResultObservation();workingReview.close();reviewReading?.abort();candidateGeneration++;candidateLoading=undefined;candidateReadings.clear();candidateFailures.clear();connected = false; connecting = false; data = undefined; clearSourcePreviews(); pending = undefined; feedbackSelection=undefined;feedbackReceipt = undefined; selected.clear(); comment = "";document.removeEventListener("selectionchange",clearCollapsedSelection);for (const {renderer} of manuscriptRoots.splice(0)) renderer.unmount();for(const value of detailRoots.values())value.renderer.unmount();detailRoots.clear(); },
};
}
