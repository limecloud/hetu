import React, { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { WorkRef } from "@hetu/plugin-sdk";
import { impactClipKey, maxAdditionalImpactSources, toolsForWork, type ImpactEpisode, type WritingTool, type WritingPromptRequest } from "../writing-prompts.ts";
import { desktop } from "./bridge.ts";
import { readWorkContent, type DocumentGroup } from "./work-content.ts";
import { Icon, IconButton } from "./workbench.tsx";
import {ProfessionalToolsDialog} from "./professional-tools.tsx";
import type {ProfessionalTarget} from "../professional-contract.ts";
import { removeStagedImpactClip, stagedImpactClips, type StagedImpactClip } from "./view-storage.ts";

type EpisodeOption = ImpactEpisode & {title: string};
export type ImpactReselectionDraft = {
  previousRevision: string;
  goal: string;
  clips: StagedImpactClip[];
  episodes: EpisodeOption[];
  selectedEpisodes: string[];
};

export function impactEpisodeOptions(groups: DocumentGroup[]): EpisodeOption[] {
  return groups.flatMap(group => group.episode_id
    ? group.documents.filter(doc => !doc.archived && doc.kind === "drama_script" && !doc.draft_source_id)
      .map(doc => ({title: group.title, document_id: doc.document_id, revision_id: doc.current_revision_id}))
    : []);
}

function PromptPreview({ tool, request, episodes: initialEpisodes, draft, close, reselect }: {
  tool: WritingTool; request: WritingPromptRequest; episodes: EpisodeOption[]; close(): void;
  draft?: ImpactReselectionDraft;
  reselect?(draft: ImpactReselectionDraft): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null), attempt = useRef(0);
  const prepareAction = useRef<HTMLButtonElement>(null);
  const [prompt, setPrompt] = useState(""), [error, setError] = useState(""), [busy, setBusy] = useState(false), [copied, setCopied] = useState(false);
  const [goal, setGoal] = useState(draft?.goal ?? "");
  const impact = tool.id === "change-impact";
  const [clips, setClips] = useState(() => draft?.clips ?? (impact ? stagedImpactClips(request.work_ref) : []));
  const [episodes, setEpisodes] = useState(initialEpisodes);
  const [subject, setSubject] = useState(request.object_ref);
  const [selectedEpisodes, setSelectedEpisodes] = useState(draft?.selectedEpisodes ?? []);
  const [fixedInput, setFixedInput] = useState<WritingPromptRequest>();
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [changedSubject, setChangedSubject] = useState<ImpactEpisode>();
  const [notice, setNotice] = useState("");
  const delivery = desktop.promptDelivery;
  const [deliveryState, setDeliveryState] = useState<"idle" | "sending" | "accepted" | "drafted" | "rejected" | "unknown">("idle");
  const delivering = useRef(false);
  async function generate() {
    const id = ++attempt.current;
    setBusy(true); setError(""); setPrompt(""); setCopied(false);
    try {
      const impactEpisodes = episodes.filter(episode => selectedEpisodes.includes(episode.document_id))
        .map(({document_id, revision_id}) => ({document_id, revision_id}));
      const input = fixedInput ?? (impact ? {...request, object_ref:subject, change_goal:goal.trim(),
        ...(clips.length ? {impact_clips:clips.map(clip => clip.reference)} : {}),
        ...(impactEpisodes.length ? {impact_episodes:impactEpisodes} : {}),
        impact_task_id:"task_" + crypto.randomUUID()} : request);
      if (input.impact_task_id && !fixedInput) setFixedInput(input);
      const result = await desktop.writingPrompt(input);
      if (id !== attempt.current) return;
      if ("prompt" in result) setPrompt(result.prompt);
      else {
        setNeedsRefresh(true);
        setNotice("");
        setError("所选分集已有新修订。刷新后再准备请求。");
      }
    } catch (error) { if (id === attempt.current) setError((error as Error).message); }
    finally { if (id === attempt.current) setBusy(false); }
  }
  async function refreshEpisodes() {
    const id = ++attempt.current;
    setBusy(true);
    setError("");
    try {
      const result = await readWorkContent(request.work_ref, {active: () => id === attempt.current});
      if (id !== attempt.current) return;
      const refreshed = impactEpisodeOptions(result.groups);
      const current = refreshed.find(item => item.document_id === subject.document_id);
      if (!current) throw new Error("当前分集已移出可选范围。请返回剧本选择分集。");
      const {document_id, revision_id} = current;
      const alternatives = refreshed.filter(item => item.document_id !== document_id);
      const available = selectedEpisodes.filter(value => alternatives.some(item => item.document_id === value));
      const revised = alternatives.filter(episode => available.includes(episode.document_id) &&
        episodes.some(previous => previous.document_id === episode.document_id && previous.revision_id !== episode.revision_id));
      const messages: string[] = [];
      if (revised.length) messages.push(`对照分集${revised.map(episode => `「${episode.title}」`).join("、")}已有新修订。`);
      if (available.length !== selectedEpisodes.length) messages.push("有对照分集已移出可选范围，请核对分集清单。");
      setNotice(messages.join("") || "分集已刷新。");
      setEpisodes(alternatives);
      setSelectedEpisodes(available);
      if (revision_id !== subject.revision_id) {
        const latest = {document_id, revision_id};
        if (subject.quote) {
          setChangedSubject(latest);
          setError("起始分集已更新。可比较当前整集，或回到正文刷新后重新选段。");
        } else setSubject(latest);
      }
      setFixedInput(undefined);
      setNeedsRefresh(false);
    } catch (error) { if (id === attempt.current) setError((error as Error).message); }
    finally { if (id === attempt.current) setBusy(false); }
  }
  useEffect(() => {
    dialog.current?.showModal();
    if (!impact) void generate();
    return () => { attempt.current++; };
  }, []);
  useEffect(() => {
    if (!busy && (needsRefresh || notice)) prepareAction.current?.focus();
  }, [busy, changedSubject, needsRefresh, notice]);
  async function copy() {
    const id = attempt.current;
    setBusy(true); setError("");
    try { await desktop.copy(prompt); if (id === attempt.current) setCopied(true); }
    catch (error) { if (id === attempt.current) setError((error as Error).message); }
    finally { if (id === attempt.current) setBusy(false); }
  }
  async function send(mode: "send" | "draft") {
    if (!delivery || !prompt || busy || delivering.current || deliveryState !== "idle") return;
    delivering.current = true;
    const id = attempt.current;
    setBusy(true); setCopied(false); setError(""); setDeliveryState("sending");
    try {
      const result = await delivery.send(prompt, mode, request.work_ref);
      if (id === attempt.current) { setDeliveryState(result.isError ? "rejected" : mode === "send" ? "accepted" : "drafted");if (!result.isError && desktop.agentSessionHost === true) { dialog.current?.close(); window.dispatchEvent(new CustomEvent("hetu:agent-open",{detail:{work_ref:request.work_ref}})); } }
    } catch { if (id === attempt.current) setDeliveryState("unknown"); }
    finally { if (id === attempt.current) setBusy(false); }
  }
  const deliveryMessage = {
    idle: "", sending: "正在交给当前 Agent…", accepted: "宿主已接收请求，等待 Agent 处理。",
    drafted: "已放入当前对话草稿，请在对话中发送。", rejected: "宿主未接收请求，可复制提示词后继续。",
    unknown: "发送结果尚未确认，请先查看当前对话，避免重复执行。",
  }[deliveryState];
  const prepareLabel = needsRefresh ? "刷新分集" : changedSubject ? "改为比较整集" : "准备请求";
  function prepare() {
    if (needsRefresh) void refreshEpisodes();
    else if (changedSubject) {
      setSubject(changedSubject);
      setChangedSubject(undefined);
      setError("");
    } else void generate();
  }
  return createPortal(<dialog ref={dialog} className="writing-prompt" aria-label={tool.label + "提示词"} onClose={close}>
    <header><h2>{tool.label}提示词</h2><IconButton icon="close" label="关闭提示词" onClick={() => dialog.current?.close()}/></header>
    {impact && !prompt && <label>想调整的情节
      <textarea autoFocus value={goal} maxLength={4000} disabled={busy || !!fixedInput} placeholder="例如，把真相从第 4 集推迟到第 6 集。"
        onChange={event => setGoal(event.target.value)}/>
    </label>}
    {impact && episodes.length > 0 && <details className="impact-source-options" open={draft ? true : undefined}>
      <summary>补充对照分集{selectedEpisodes.length > 0 && `（已选 ${selectedEpisodes.length} 集）`}</summary>
      <div role="group" aria-label="对照分集">
        {episodes.map(episode => {
          const checked = selectedEpisodes.includes(episode.document_id);
          return <label key={episode.document_id}><input type="checkbox" checked={checked}
            disabled={busy || !!fixedInput || (!checked && selectedEpisodes.length + clips.length >= maxAdditionalImpactSources)}
            onChange={() => setSelectedEpisodes(ids => checked
              ? ids.filter(id => id !== episode.document_id) : [...ids, episode.document_id])}/>{episode.title}</label>;
        })}
      </div>
    </details>}
    {clips.length > 0 && <ul className="impact-selected-clips" aria-label="所选片段">
      {clips.map(clip => {
        const key = impactClipKey(clip.reference);
        const label = `${clip.title}，${clip.seconds[0]}–${clip.seconds[1]} 秒`;
        return <li key={key}>
          <span>{label}</span>
          {!fixedInput && <button type="button" aria-label={`移除片段 ${label}`} disabled={busy}
            onClick={() => {
              removeStagedImpactClip(request.work_ref, key);
              setClips(items => items.filter(item => impactClipKey(item.reference) !== key));
            }}>移除</button>}
        </li>;
      })}
    </ul>}
    <p>{delivery ? desktop.agentSessionHost ? "放入河图内的当前终端，核对后按Enter发送。也可复制请求。" : "交给当前对话中的 Agent 处理，也可复制提示词。" : "复制到 Codex、Claude Code 等外部 Agent 中继续。"}</p>
    {busy && !prompt && <p role="status">{needsRefresh ? "正在刷新分集…" : "正在准备固定上下文…"}</p>}
    {notice && !prompt && <p role="status">{notice}</p>}
    {prompt && <textarea aria-label="外部 Agent 提示词" readOnly value={prompt} spellCheck={false}/>}
    {error && <p role="alert">{error}</p>}
    {copied && <p role="status">提示词已复制，请在外部 Agent 中粘贴。</p>}
    {deliveryMessage && <p role="status">{deliveryMessage}</p>}
    <footer>
      <button type="button" onClick={() => dialog.current?.close()}>关闭</button>
      {changedSubject && reselect && <button type="button" disabled={busy} onClick={() => {
        dialog.current?.close();
        reselect({previousRevision: subject.revision_id, goal, clips, episodes, selectedEpisodes});
      }}>返回正文重新选段</button>}
      {impact && !prompt
        ? <button type="button" className="primary" ref={prepareAction} disabled={busy || (!needsRefresh && !changedSubject && !goal.trim())} onClick={prepare}>{prepareLabel}</button>
        : <>
          {!prompt && error && <button type="button" disabled={busy} onClick={() => void generate()}>重试</button>}
          <button type="button" className={delivery ? undefined : "primary"} disabled={busy || !prompt} onClick={() => void copy()}>复制提示词</button>
          {delivery?.drafts && <button type="button" className={delivery?.directSend === false ? "primary" : undefined} disabled={busy || !prompt || deliveryState !== "idle"} onClick={() => void send("draft")}>{desktop.agentSessionHost ? "放入当前终端" : "放入对话草稿"}</button>}
          {delivery && delivery.directSend !== false && <button type="button" className="primary" disabled={busy || !prompt || deliveryState !== "idle"} onClick={() => void send("send")}>发送给当前 Agent</button>}
        </>}
    </footer>
  </dialog>, document.body);
}

export function WritingTools({ work, documentId, revisionId, selection, disabled, blocked, episodes = [],
  impactDraft, onReselect, onResume }: {
  work: WorkRef;
  documentId: string;
  revisionId: string;
  selection?: { byte_start: number; byte_end: number; quote: string } | null;
  disabled?: boolean;
  blocked?: string;
  episodes?: EpisodeOption[];
  impactDraft?: ImpactReselectionDraft;
  onReselect?(draft: ImpactReselectionDraft): void;
  onResume?(): void;
}) {
  const menu = useRef<HTMLDetailsElement>(null);
  const [preview, setPreview] = useState<{tool: WritingTool; request: WritingPromptRequest; episodes: EpisodeOption[]; draft?: ImpactReselectionDraft}>();
  const [professional,setProfessional]=useState<ProfessionalTarget>();
  useEffect(()=>{setProfessional(undefined);},[work.workspace_id,work.kind,work.object_id,documentId]);
  return <><details ref={menu} className="popover-menu writing-tools">
    <summary aria-label="外部 Agent 写作工具" title="外部 Agent 写作工具"><Icon name="sparkles"/></summary>
    <div className="menu-panel writing-tools-panel" role="menu" aria-label="写作工具">
      <p className="writing-tools-hint">{blocked || (desktop.promptDelivery ? "预览请求，交给当前 Agent 处理" : "生成提示词，复制到外部 Agent 中继续")}</p>
      {toolsForWork(work.kind).map(tool => {
        const draft = tool.id === "change-impact" ? impactDraft : undefined;
        const waitingForRange = !!draft && (draft.previousRevision === revisionId || !selection);
        const description = waitingForRange ? "在当前分集重新选择原文" : tool.description;
        return <button key={tool.id} type="button" role="menuitem" disabled={disabled || !!blocked || waitingForRange} title={description} onClick={() => {
          if (menu.current) menu.current.open = false;
          setPreview({tool, draft, episodes: tool.id === "change-impact" ? draft?.episodes ?? episodes : [],
            request: {work_ref: work, tool_id: tool.id, object_ref: {document_id: documentId, revision_id: revisionId, ...(selection ?? {})}}});
          if (draft) onResume?.();
        }}><strong>{draft ? "继续比较改动影响" : tool.label}</strong><span>{description}</span></button>;
      })}
      <button type="button" role="menuitem" disabled={disabled||!!blocked} onClick={()=>{if(menu.current)menu.current.open=false;setProfessional({page:work.kind==="drama"?"drama.reader":"novel.reader",object:{document_id:documentId,revision_id:revisionId,...(selection??{})}});}}>专业工具</button>
    </div>
  </details>{preview && <PromptPreview {...preview} close={() => setPreview(undefined)} reselect={onReselect}/>} {professional&&<ProfessionalToolsDialog work={work} target={professional} onClose={()=>setProfessional(undefined)}/>}</>;
}
