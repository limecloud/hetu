import React, {useEffect, useLayoutEffect, useRef, useState} from "react";
import {sameWork, type WorkRef} from "@hetu/plugin-sdk";
import {data, desktop} from "./bridge.ts";
import {TaskPanel} from "./task-review.tsx";
import type {AdoptedDocument} from "./author-review.tsx";
import {pendingRevisionTask, verifiedReviewBatch, type RevisionTask, type ReviewBatch} from "../shared/revision-review.ts";
import "./revision-review.css";

/** 刷新任务与批次时只更新提示，正文组件和输入状态沿原生命周期。 */
export function useRevisionReview(work: WorkRef, documentId?: string, enabled = true) {
  const [state, setState] = useState<{work: WorkRef; documentId?: string; batch?: ReviewBatch; error?: string}>();
  const refresh = useRef<() => void>(() => {});
  useEffect(() => {
    if (!enabled || work.kind === "video") return;
    let active = true;
    let reading = false;
    let refreshRequested = false;
    let verified: {task: RevisionTask; batch: ReviewBatch} | undefined;
    const read = async (explicit = false) => {
      if (!active || (!explicit && document.hidden)) return;
      if (reading) {
        refreshRequested ||= explicit;
        return;
      }
      reading = true;
      try {
        const key = {work, documentId};
        const task = await pendingRevisionTask(async cursor => data(await desktop.tasks("list", undefined, {
          ...(documentId ? {target_document_id: documentId} : {}), ...(cursor ? {cursor} : {}),
        })), work, documentId, () => active);
        if (!active) return;
        if (!task) {
          verified = undefined;
          setState(key);
          return;
        }
        if (verified?.task.task_ref.task_id === task.task_ref.task_id &&
            verified.task.task_ref.request_revision === task.task_ref.request_revision &&
            verified.task.request_sha256 === task.request_sha256 && verified.task.submission_count === task.submission_count &&
            verified.task.state === task.state &&
            verified.task.episode_revision?.submission_ref.sha256 === task.episode_revision?.submission_ref.sha256) {
          const batch = verified.batch;
          setState(previous => previous?.batch === batch && !previous.error ? previous : {...key, batch});
          return;
        }
        const episodeBatch = task.episode_revision?.submission_ref;
        const value = data((await desktop.tasks("call", task.task_ref, {
          name: "hetu_open_task_view", arguments: {task_ref: task.task_ref, detail: "review",
            ...(episodeBatch ? {submission_id: episodeBatch.submission_id} : {})},
        })).structuredContent);
        if (!active) return;
        const batch = verifiedReviewBatch(value, task, work);
        if (!batch) {
          setState(key);
          return;
        }
        verified = {task, batch};
        setState({...key, batch});
      } catch (error) {
        if (active) setState({work, documentId, error: (error as Error).message});
      } finally {
        reading = false;
        if (refreshRequested) {
          refreshRequested = false;
          void read(true);
        }
      }
    };
    const check = () => {void read();};
    refresh.current = () => {void read(true);};
    check();
    const timer = desktop.agentSessionHost === true ? window.setInterval(check, 5000) : undefined;
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      active = false;
      refresh.current = () => {};
      if (timer !== undefined) window.clearInterval(timer);
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [work.workspace_id, work.kind, work.object_id, documentId, enabled]);
  const current = enabled && state?.documentId === documentId && state && sameWork(state.work, work) ? state : undefined;
  return {batch: current?.batch, error: current?.error, refresh: () => refresh.current()};
}

export function RevisionReviewLink({review, work, notify, documentId, showChapter = false, waiting, onAdopted}: {
  review: ReturnType<typeof useRevisionReview>; work: WorkRef; notify(message: string): void; documentId?: string;
  showChapter?: boolean; waiting?: string;
  onAdopted?: (reference: AdoptedDocument) => Promise<void>;
}) {
  const [opened, setOpened] = useState<{batch: ReviewBatch; documentId?: string}>();
  const open = opened?.documentId === documentId ? opened?.batch : undefined;
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  const session = useRef({drafts: new Map<string, unknown>(), capture: undefined as (() => Promise<void>) | undefined});
  const [closing, setClosing] = useState(false);
  const [closeError, setCloseError] = useState("");
  const batch = review.batch;
  const impact = batch?.task.task_kind === "drama_change_impact";
  const resultStatus = batch && (impact && !batch.episodeDocumentId
    ? (batch.complete ? "改动影响可比较" : "部分改动影响可查看")
    : (batch.complete ? "新参考稿" : "部分参考稿可查看"));
  useEffect(() => {setOpened(undefined);}, [documentId]);
  useEffect(() => {if (open) dialog.current?.showModal();}, [open]);
  useLayoutEffect(() => {
    if (open || !restoreFocus.current) return;
    restoreFocus.current = false;
    trigger.current?.focus({preventScroll: true});
  }, [open]);
  const close = async () => {
    if (closing) return;
    const current = dialog.current;
    setClosing(true);
    setCloseError("");
    try {
      await session.current.capture?.();
      if (dialog.current !== current) return;
      restoreFocus.current = true;
      setOpened(undefined);
      review.refresh();
    } catch (error) {
      if (dialog.current === current) setCloseError((error as Error).message);
    } finally {
      setClosing(false);
    }
  };
  return <>
    <div className="revision-review-link">
      {!review.error && showChapter && batch?.chapterName && <span className="revision-review-chapter">{batch.chapterName}</span>}
      <span role="status" aria-live="polite" aria-atomic="true">
        {review.error ? <span title={review.error}>结果读取失败</span>
          : batch ? <span key={batch.submissionId}>{resultStatus}</span> : waiting}
      </span>
      {review.error ? <button type="button" onClick={review.refresh}>重试读取</button>
        : batch && <button ref={trigger} type="button" onClick={() => setOpened({batch, documentId})}>
          {batch.episodeDocumentId ? "查看本集改动" : impact ? "查看改动影响" : batch.changes ? "查看改动" : "查看参考稿"}
        </button>}
    </div>
    {open && <dialog ref={dialog} className="revision-review-dialog manuscript-review-dialog" aria-label={open.task.task_kind === "drama_change_impact" ? "比较改动影响" : "查看固定参考稿"} onCancel={event => {event.preventDefault(); void close();}}>
      <header><h2>{open.chapterName || "参考稿"}</h2><button type="button" autoFocus aria-disabled={closing} onClick={() => void close()}>返回正文</button></header>
      <div className="manuscript-review-body">
        {closeError && <p className="notice" role="alert">{closeError}</p>}
        <TaskPanel task={open.task} work={work} workKind={work.kind} submissionId={open.submissionId}
          submissionSha256={open.submissionSha256} episodeDocumentId={open.episodeDocumentId} notify={notify}
          reviewSession={session.current} reviewDocumentId={documentId} onAdopted={onAdopted} quiet/>
      </div>
    </dialog>}
  </>;
}
