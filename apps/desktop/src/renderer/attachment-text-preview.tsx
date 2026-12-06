import React, {useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject} from "react";
import {IconButton} from "@hetu/workbench-ui";
import {attachmentTextCopyMaxBytes, type SessionAttachment} from "../shared/session-attachments.ts";
import {AttachmentTextFormatError, decodeAttachmentText, readAttachmentBytes, readAttachmentRange, type AttachmentClient} from "./attachment-bytes.ts";
import {AttachmentTextSource} from "./attachment-text-source.ts";
import {AttachmentTextViewport} from "./attachment-text-viewport.ts";
import {desktop} from "./bridge.ts";

const rowHeight = 20;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : "无法读取附件。";

function AttachmentTextBody({source, revision}: {source: AttachmentTextSource; revision: number}) {
  const scroll = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  const [top, setTop] = useState(0);
  const layout = useMemo(() => new AttachmentTextViewport(source, rowHeight, height), [source, height, revision]);
  const previous = useRef(layout);

  useLayoutEffect(() => {
    const element = scroll.current!;
    const resize = () => setHeight(element.clientHeight);
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    resize();
    return () => observer.disconnect();
  }, []);

  // 重新计算块高时，保留当前顶行或已到达的文件末尾。
  useLayoutEffect(() => {
    const element = scroll.current!, before = previous.current;
    const restored = layout.restore(before, top);
    if (Math.abs(element.scrollTop - restored) > 0.5) element.scrollTop = restored;
    previous.current = layout;
    if (top !== element.scrollTop) setTop(element.scrollTop);
  }, [layout, top]);

  useEffect(() => {
    source.requestViewport(layout.window(top));
  }, [source, layout, top]);

  useEffect(() => {
    const element = scroll.current!;
    if (layout.scale === 1) return;
    const wheel = (event: WheelEvent) => {
      if (event.shiftKey || event.ctrlKey || !event.deltaY) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? rowHeight : event.deltaMode === 2 ? height : 1;
      element.scrollTop = layout.move(layout.anchor(element.scrollTop), event.deltaY * unit);
    };
    element.addEventListener("wheel", wheel, {passive: false});
    return () => element.removeEventListener("wheel", wheel);
  }, [layout, height]);

  function scrollTo(position: number) {
    const element = scroll.current!;
    element.scrollTop = position;
    setTop(element.scrollTop);
  }

  return <div ref={scroll} className="attachment-text-scroll" aria-label="附件正文" role="region" tabIndex={0}
    onScroll={event => setTop(event.currentTarget.scrollTop)}
    onKeyDown={event => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      const step = {ArrowDown: rowHeight, ArrowUp: -rowHeight, PageDown: height, PageUp: -height,
        " ": event.shiftKey ? -height : height}[event.key];
      if (step === undefined && event.key !== "Home" && event.key !== "End") return;
      event.preventDefault();
      event.stopPropagation();
      scrollTo(step !== undefined ? layout.move(layout.anchor(top), step) : event.key === "Home" ? 0 : layout.total);
    }}>
    <div className="attachment-text-track" style={{height: layout.total, minWidth: source.displayUnits + "ch"}}>
      {layout.rows(top).map(row => <div key={row.key} className="attachment-text-line"
        style={{top: row.top, height: rowHeight}}>{row.text.replace(/\n$/, "") || "\u00a0"}</div>)}
    </div>
  </div>;
}

export function AttachmentTextPreview({attachment: original, request, opener, close}: {
  attachment: SessionAttachment;
  request: AttachmentClient;
  opener: RefObject<HTMLButtonElement>;
  close(): void;
}) {
  const [attachment] = useState(original);
  const dialog = useRef<HTMLDialogElement>(null);
  const live = useRef(false);
  const action = useRef(false);
  const [preview, setPreview] = useState<{source: AttachmentTextSource; revision: number; problem?: unknown}>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{error?: string; status?: string}>({});
  const title = useId();
  const tooLarge = attachment.byte_length > attachmentTextCopyMaxBytes;

  useLayoutEffect(() => {
    const element = dialog.current!, trigger = opener.current;
    live.current = true;
    element.showModal();
    element.focus({preventScroll: true});
    return () => {
      live.current = false;
      element.close();
      const focused = document.activeElement;
      if (trigger?.isConnected && trigger.checkVisibility() && (focused === document.body || element.contains(focused)))
        trigger.focus({preventScroll: true});
    };
  }, [opener]);

  useLayoutEffect(() => {
    const source = new AttachmentTextSource(attachment.byte_length,
      (offset, limit) => readAttachmentRange(request, attachment, offset, limit),
      problem => setPreview(state => state?.source === source && !source.disposed
        ? {source, revision: state.revision + 1, problem} : state));
    setPreview({source, revision: 0});
    return () => source.dispose();
  }, [attachment, request]);

  async function exportAttachment(kind: "copy" | "save") {
    if (action.current) return;
    action.current = true;
    setBusy(true);
    setFeedback({});
    try {
      const bytes = await readAttachmentBytes(request, attachment, () => live.current);
      if (kind === "copy") {
        await desktop.copyAttachmentText!(decodeAttachmentText(bytes));
        if (live.current) setFeedback({status: "已复制正文"});
      } else {
        const saved = await desktop.saveAttachmentCopy!(attachment, bytes);
        if (live.current && saved) setFeedback({status: "已保存副本"});
      }
    } catch (error) {
      if (live.current) setFeedback({error: errorMessage(error)});
    } finally {
      action.current = false;
      if (live.current) setBusy(false);
    }
  }

  const problem = preview?.problem;
  return <dialog ref={dialog} tabIndex={-1} className="attachment-text-preview" aria-labelledby={title}
    onCancel={event => {event.preventDefault(); close();}}
    onKeyDown={event => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    }}
    onPointerDown={event => {if (event.button === 0 && event.target === event.currentTarget) close();}}>
    <section className="attachment-text-panel">
      <header>
        <div>
          <h2 id={title} title={attachment.name}>{attachment.name}</h2>
          <span>{attachment.byte_length.toLocaleString()} 字节</span>
        </div>
        <IconButton icon="close" label="关闭附件预览" onClick={close}/>
      </header>
      <div className="attachment-text-tools">
        <button type="button" onClick={() => void exportAttachment("copy")}
          disabled={busy || !desktop.copyAttachmentText || !preview?.revision || !!problem || tooLarge}>复制正文</button>
        <button type="button" onClick={() => void exportAttachment("save")}
          disabled={busy || !desktop.saveAttachmentCopy} aria-busy={busy}>保存附件副本</button>
        {tooLarge && <span>文件超过 16 MiB，可保存副本。</span>}
        {feedback.status && <span role="status">{feedback.status}</span>}
      </div>
      {(!!problem || feedback.error) && <div className="attachment-text-error">
        <p role="alert">{feedback.error || errorMessage(problem)}</p>
        {!!problem && !(problem instanceof AttachmentTextFormatError) &&
          <button type="button" disabled={busy} onClick={() => {
            setFeedback({});
            setPreview(state => state && {...state, problem: undefined});
            preview?.source.retry();
          }}>重试</button>}
      </div>}
      {preview && !(problem instanceof AttachmentTextFormatError) &&
        <AttachmentTextBody source={preview.source} revision={preview.revision}/>}
      {!preview?.revision && !problem && <p role="status">正在读取附件…</p>}
    </section>
  </dialog>;
}
