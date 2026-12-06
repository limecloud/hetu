import React, {useEffect, useRef, useState} from "react";
import type {WorkRef} from "@hetu/plugin-sdk";
import {data, desktop} from "./bridge.ts";
import type {SourceQuote} from "./annotation-anchors.ts";
import type {FeedbackRef} from "../../../../packages/workbench-ui/src/task-reference.ts";
import type {TaskRef} from "../main/task-review.ts";

type Target = Awaited<ReturnType<import("../main/task-review.ts").TaskReview["revisionTarget"]>>;
type Delivery = "idle" | "pending" | "accepted" | "drafted" | "rejected";
const deliveryLabels = {
  idle: "",
  pending: "投递结果待核对，请先查看原对话。",
  accepted: "已交给 Agent",
  drafted: "已放入对话草稿",
  rejected: "宿主未接收交接，可复制继续提示词。",
} satisfies Record<Delivery, string>;

export function RevisionFeedback({work, documentId, revisionId, title, range, active, valid, onClose, onDelivery}: {
  work: WorkRef; documentId: string; revisionId: string; title: string; range: SourceQuote;
  active: boolean; valid: boolean; onClose(): void; onDelivery(label: string): void;
}) {
  const [comment, setComment] = useState("");
  const [preview, setPreview] = useState(false);
  const [target, setTarget] = useState<Target>();
  const [receipt, setReceipt] = useState<FeedbackRef>();
  const [unknown, setUnknown] = useState<{ref: TaskRef; key: string}>();
  const [delivery, setDelivery] = useState<Delivery>("idle");
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const mounted = useRef(true);
  const output = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {mounted.current = true; return () => {mounted.current = false;};}, []);
  useEffect(() => {if (active) (preview ? output.current : field.current)?.focus();}, [active, preview]);
  const support = desktop.promptDelivery;
  const mode = support?.directSend ? "send" : support?.drafts ? "draft" : undefined;

  function run(action: () => Promise<void>) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError("");
    void action().catch(error => {
      if (mounted.current) setError((error as Error).message);
    }).finally(() => {
      submitting.current = false;
      if (mounted.current) setBusy(false);
    });
  }
  async function save() {
    if (receipt && target) return {ref: target.task_ref, feedback: receipt};
    const fixed: Target = target ?? await desktop.tasks("revision_target", undefined, {document_id: documentId, revision_id: revisionId, range});
    if (!mounted.current) return;
    setTarget(fixed);
    const operation = {ref: fixed.task_ref, key: crypto.randomUUID()};
    setUnknown(operation);
    const result = await desktop.tasks("call", fixed.task_ref, {
      name: "hetu_save_task_feedback", arguments: {
        task_ref: fixed.task_ref, target_refs: [fixed.target], expected_feedback_head: fixed.feedback_head ?? null,
        intent: "request_changes", public_comment: comment.trim(), selected_refs: [], operation_key: operation.key,
      },
    });
    if (!mounted.current) return;
    if (result.structuredContent?.status === "blocked" && result.structuredContent.error?.code !== "workspace_busy") {
      setUnknown(undefined);
      setTarget(undefined);
    }
    const feedback: FeedbackRef = data(result.structuredContent).feedback_ref;
    setUnknown(undefined);
    setReceipt(feedback);
    onDelivery("意见已保存");
    return {ref: fixed.task_ref, feedback};
  }
  async function recover() {
    if (!unknown) return;
    const result = data((await desktop.tasks("call", unknown.ref, {
      name: "hetu_read_task_operation", arguments: {task_ref: unknown.ref, action: "hetu.task_feedback.save", key: unknown.key},
    })).structuredContent);
    if (!mounted.current) return;
    const feedback: FeedbackRef = data(result.original_result).feedback_ref;
    setReceipt(feedback);
    setUnknown(undefined);
    onDelivery("意见已保存");
  }
  async function publish(action: "copy" | "send" | "draft") {
    const saved = await save();
    if (!saved || !mounted.current) return;
    const value = await desktop.tasks("continuation", saved.ref, {feedback_ref: saved.feedback});
    if (!mounted.current) return;
    if (action === "copy") {
      await desktop.copy(value.prompt);
      if (mounted.current) {
        setCopied(true);
        if (delivery === "idle") onDelivery("已复制");
      }
      return;
    }
    if (!support || delivery !== "idle") return;
    setDelivery("pending");
    onDelivery("投递结果待核对");
    let response: Awaited<ReturnType<typeof support.send>>;
    try { response = await support.send(value.prompt, action, work); }
    catch { return; }
    if (!mounted.current) return;
    const outcome = response.isError ? "rejected" : action === "send" ? "accepted" : "drafted";
    setDelivery(outcome);
    onDelivery(deliveryLabels[outcome]);
    if (!response.isError && desktop.agentSessionHost) {
      window.dispatchEvent(new CustomEvent("hetu:agent-open", {detail: {work_ref: work}}));
    }
  }
  const editable = valid && !busy && !unknown && !receipt;
  return <section className="revision-feedback" aria-label="原文返工意见">
    <strong>{title}</strong>
    <blockquote>{range.quote}</blockquote>
    {preview
      ? <><p className="revision-comment">{comment}</p><p className="muted">交回这段的修改参考稿。</p></>
      : <label>对这段的公开意见<textarea ref={field} value={comment} disabled={!editable} maxLength={4000}
        onChange={event => setComment(event.target.value)}/></label>}
    {error && <p role="alert">{error}</p>}
    {!valid && <p role="status">正文已变化，请保存后重新选择原文。</p>}
    {preview && delivery !== "idle" && <p role="status">{deliveryLabels[delivery]}</p>}
    {preview && copied && <p role="status">已复制继续提示词</p>}
    <div className="actions">
      {preview && !receipt && !unknown && <button type="button" disabled={busy} onClick={() => setPreview(false)}>修改意见</button>}
      <button type="button" disabled={busy} onClick={onClose}>返回选区</button>
      {unknown ? <button type="button" disabled={busy} onClick={() => run(recover)}>核对原保存</button>
        : preview ? <>
          <button ref={mode ? undefined : output} className={mode ? undefined : "primary"} type="button" disabled={!valid || busy}
            onClick={() => run(() => publish("copy"))}>复制继续提示词</button>
          {mode && <button ref={output} className="primary" type="button" disabled={!valid || busy || delivery !== "idle"}
            onClick={() => run(() => publish(mode))}>{mode === "send" ? "交给 Agent" : "放入对话草稿"}</button>}
        </>
        : <>
          <button type="button" disabled={!editable || !comment.trim()} onClick={() => run(async () => {if (await save()) setPreview(true);})}>保存意见</button>
          <button className="primary" type="button" disabled={!editable || !comment.trim()} onClick={() => setPreview(true)}>按此修改</button>
        </>}
    </div>
  </section>;
}
