import React, {useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject} from "react";
import {IconButton} from "@hetu/workbench-ui";
import {parse} from "csv-parse/browser/esm/sync";
import {attachmentTextCopyMaxBytes, type SessionAttachment} from "../shared/session-attachments.ts";
import {AttachmentTextFormatError, canPreviewAttachmentAsText, decodeAttachmentText, readAttachmentBytes, readAttachmentRange, type AttachmentClient} from "./attachment-bytes.ts";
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

const readingTags = new Set("h1 h2 h3 h4 h5 h6 p br hr ol ul li dl dt dd b strong i em s u sub sup pre code blockquote table thead tbody tfoot tr th td caption div section article".split(" "));
function htmlReadingPage(contents: string) {
  if ((contents.match(/</g)?.length ?? 0) > 10000) return null;
  // 模板内容始终离线，只重建阅读标签和文字，不复制原节点或属性。
  const template = document.createElement("template");
  template.innerHTML = contents;
  let count = 0;
  function read(node: Node, depth: number): React.ReactNode {
    if (++count > 20000 || depth > 64) throw Error("页面过于复杂");
    if (node.nodeType === Node.TEXT_NODE) return node.textContent;
    if (!(node instanceof HTMLElement) || node.matches("script,style,title,noscript,iframe,object,template,textarea,[hidden]")) return null;
    const tag = readingTags.has(node.localName) ? node.localName : React.Fragment;
    const props = {key: count};
    if (tag === "br" || tag === "hr") return React.createElement(tag, props);
    return React.createElement(tag, props, Array.from(node.childNodes, child => read(child, depth + 1)));
  }
  const children = Array.from(template.content.childNodes, node => read(node, 0));
  return <article className="attachment-html" aria-label="离线阅读" tabIndex={0}>{children}</article>;
}

function csvDelimiter(contents: string) {
  if (!contents.includes(";")) return ",";
  // 用完整记录取样，避免引号里的逗号、换行干扰列数判断。
  const consistent = (delimiter: string) => {
    try {
      const sample = parse(contents, {delimiter, bom: true, skip_empty_lines: true, to: 12});
      return sample.length >= 2 && sample[0].length > 1;
    } catch { return false; }
  };
  return !consistent(",") && consistent(";") ? ";" : ",";
}

function AttachmentGrid({rows}: {rows: string[][]}) {
  const [page, setPage] = useState(0);
  const size = 50, pages = Math.ceil(rows.length / size);
  return <>
    {pages > 1 && <div className="attachment-text-tools">
      <button type="button" disabled={!page} onClick={() => setPage(page - 1)}>上一页</button>
      <span>{page + 1} / {pages}</span>
      <button type="button" disabled={page + 1 >= pages} onClick={() => setPage(page + 1)}>下一页</button>
    </div>}
    <div className="attachment-grid" tabIndex={0} key={page}><table aria-label="附件表格"><tbody>
      {rows.slice(page * size, (page + 1) * size).map((row, index) => <tr key={index}>
        <th scope="row">{page * size + index + 1}</th>{row.map((field, i) => <td key={i}>{field}</td>)}
      </tr>)}
    </tbody></table></div>
  </>;
}

function AttachmentPages({attachment, request, mime}: {attachment: SessionAttachment; request: AttachmentClient; mime: string}) {
  const [page,setPage]=useState(1), [pages,setPages]=useState(1), [zoom,setZoom]=useState(100);
  const [url,setUrl]=useState(""), [error,setError]=useState("");
  const bytes=useRef<Uint8Array<ArrayBuffer>>();
  useEffect(()=>{
    let active=true, source="";
    setError("");setUrl("");
    async function load(){
      const original=bytes.current??await readAttachmentBytes(request,attachment,()=>active);
      if(!active)return;
      bytes.current=original;
      const pdf=mime==="application/pdf"?await desktop.attachmentPdfPage!(attachment,original,page):undefined;
      if(!active)return;
      setPages(pdf?.pages??1);
      source=URL.createObjectURL(new Blob([pdf?.bytes??original],{type:pdf?"image/png":mime}));
      setUrl(source);
    }
    void load().catch(reason=>{if(active)setError(errorMessage(reason));});
    return ()=>{active=false;if(source)URL.revokeObjectURL(source);};
  },[attachment,request,mime,page]);
  return <>
    <div className="attachment-text-tools">
      {pages>1&&<>
        <button type="button" disabled={page===1} onClick={()=>setPage(page-1)}>上一页</button>
        <input key={page} type="number" aria-label="PDF 页码" min={1} max={pages} defaultValue={page}
          onKeyDown={event=>{
            if(event.key!=="Enter"||event.nativeEvent.isComposing)return;
            event.preventDefault();event.stopPropagation();
            const target=event.currentTarget;
            if(target.validity.valid&&Number.isInteger(target.valueAsNumber))setPage(target.valueAsNumber);
            else target.value=String(page);
          }} onBlur={event=>{event.currentTarget.value=String(page);}}/>
        <span>/ {pages}</span>
        <button type="button" disabled={page===pages} onClick={()=>setPage(page+1)}>下一页</button>
      </>}
      <IconButton icon="zoom-out" label="缩小预览" disabled={zoom<=25} onClick={()=>setZoom(zoom-25)}/>
      <button type="button" onClick={()=>setZoom(100)}>{zoom}%</button>
      <IconButton icon="zoom-in" label="放大预览" disabled={zoom>=300} onClick={()=>setZoom(zoom+25)}/>
    </div>
    {error?<p role="alert">{error}</p>:url?<div key={page} className="attachment-page" tabIndex={0}>
      <img alt={attachment.name} src={url} style={{width:`${zoom}%`,height:`${zoom}%`}} onError={()=>setError("无法显示图片，可保存原附件。")}/>
    </div>:<p role="status">正在读取附件…</p>}
  </>;
}

function mediaKind(file: SessionAttachment) {
  if (file.mime_type.startsWith("audio/") || /\.(aac|flac|m4a|mp3|ogg|wav)$/i.test(file.name)) return "audio";
  if (file.mime_type.startsWith("video/") || /\.(avi|mkv|mov|mp4|webm)$/i.test(file.name)) return "video";
}

function AttachmentPlayer({kind: Player, attachment, request}: {kind: "audio" | "video"; attachment: SessionAttachment; request: AttachmentClient}) {
  const [url, setUrl] = useState("");
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true, source = "";
    readAttachmentBytes(request, attachment, () => active).then(bytes => {
      if (!active) return;
      source = URL.createObjectURL(new Blob([bytes], {type: attachment.mime_type}));
      setUrl(source);
    }).catch(error => {if (active) setError(errorMessage(error));});
    return () => {active = false; if (source) URL.revokeObjectURL(source);};
  }, [attachment, request, attempt]);
  if (error) return <div className="attachment-text-error"><p role="alert">{error}</p>
    {!url && <button type="button" onClick={() => {setError(""); setAttempt(attempt + 1);}}>重试</button>}</div>;
  return url ? <Player controls playsInline preload="auto" src={url} aria-label={attachment.name}
    onError={() => setError("当前文件无法播放，可保存原附件。")}/> : <p role="status">正在读取附件…</p>;
}

export function AttachmentTextPreview({attachment: original, request, opener, close, addImage}: {
  addImage?(file: File): void;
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
  const convertible = /\.(heic|tiff?)$/i.test(attachment.name);
  const media = mediaKind(attachment);
  const extension = attachment.name.split(".").at(-1)?.toLowerCase();
  const picture = extension==="svg"?"image/svg+xml":extension==="ico"?"image/x-icon":
    extension==="avif"||extension==="bmp"?`image/${extension}`:
    desktop.attachmentPdfPage&&(extension==="pdf"||attachment.mime_type==="application/pdf")?"application/pdf":undefined;
  const text = !media && canPreviewAttachmentAsText(attachment);
  const html = /\.html?$/i.test(attachment.name);
  const [rich, setRich] = useState<React.ReactElement | null | undefined>(() =>
    text && attachment.byte_length <= 1024 * 1024 && (html || /\.[ct]sv$/i.test(attachment.name)) ? undefined : null);
  const [raw, setRaw] = useState(false);
  const pagedText = text && (raw || (rich === null && !picture));
  useEffect(() => {
    if (rich !== undefined) return;
    let active = true;
    readAttachmentBytes(request, attachment, () => active).then(bytes => {
      if (!active) return;
      const contents = decodeAttachmentText(bytes);
      if (html) return setRich(htmlReadingPage(contents));
      // 密集分隔符、大量空行或过宽的表格沿用分页原文。
      if ((contents.match(/[\n\r,;\t]/g)?.length ?? 0) > 100000) return setRich(null);
      const delimiter = /\.tsv$/i.test(attachment.name) ? "\t" : csvDelimiter(contents);
      const rows = parse(contents, {delimiter, bom: true, relax_column_count: true});
      setRich(rows.length && rows.every(row => row.length <= 100) ? <AttachmentGrid rows={rows}/> : null);
    }).catch(() => {if (active) setRich(null);});
    return () => {active = false;};
  }, [attachment, rich, html, request]);
  const tooLarge = text && attachment.byte_length > attachmentTextCopyMaxBytes;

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
    if (!pagedText) return;
    const source = new AttachmentTextSource(attachment.byte_length,
      (offset, limit) => readAttachmentRange(request, attachment, offset, limit),
      problem => setPreview(state => state?.source === source && !source.disposed
        ? {source, revision: state.revision + 1, problem} : state));
    setPreview({source, revision: 0});
    return () => {source.dispose(); setPreview(undefined);};
  }, [attachment, request, pagedText]);

  async function exportAttachment(kind: "copy" | "save" | "convert") {
    if (action.current) return;
    action.current = true;
    setBusy(true);
    setFeedback({});
    try {
      const bytes = await readAttachmentBytes(request, attachment, () => live.current);
      if (kind === "convert") {
        const jpeg = await desktop.convertAttachmentImage!(attachment, bytes);
        if (!live.current) return;
        addImage!(new File([jpeg], attachment.name.replace(/\.[^.]+$/, ".jpg"), {type: "image/jpeg"}));
        close();
      } else if (kind === "copy") {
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
          <span>{!text && `${attachment.mime_type} `}{attachment.byte_length.toLocaleString()} 字节</span>
        </div>
        <IconButton icon="close" label="关闭附件预览" onClick={close}/>
      </header>
      <div className="attachment-text-tools">
        {(rich || picture && text) && <button type="button" onClick={() => setRaw(!raw)}>{raw ? html ? "查看页面" : rich ? "查看表格" : "查看图片" : "查看原文"}</button>}
        {text && <button type="button" onClick={() => void exportAttachment("copy")}
          disabled={busy || !desktop.copyAttachmentText || (!rich && !preview?.revision) || !!problem || tooLarge}>复制正文</button>}
        {convertible && desktop.convertAttachmentImage && addImage && <button type="button" disabled={busy}
          onClick={() => void exportAttachment("convert")}>添加首图 JPEG 副本</button>}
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
      {picture && !raw && <AttachmentPages mime={picture} attachment={attachment} request={request}/>}
      {!picture && media && <AttachmentPlayer kind={media} attachment={attachment} request={request}/>}
      {!raw && rich}
      {preview && !(problem instanceof AttachmentTextFormatError) &&
        <AttachmentTextBody source={preview.source} revision={preview.revision}/>}
      {(pagedText || rich === undefined) && !preview?.revision && !problem && <p role="status">正在读取附件…</p>}
    </section>
  </dialog>;
}
