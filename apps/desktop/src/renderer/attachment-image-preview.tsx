import React, {useEffect, useRef, useState} from "react";
import {IconButton} from "@hetu/workbench-ui";
import {useAttachmentImageCopy} from "./attachment-image-copy.ts";
import {contextKey} from "./text-context-menus.tsx";
import {useAttachmentNotes} from "./attachment-notes.tsx";

type Point = {x: number; y: number};
type Size = {width: number; height: number};
type View = {zoom: number; offset: Point};
const fitted: View = {zoom: 1, offset: {x: 0, y: 0}};
const zoomStep = 1.25;
const clamp = (value: number, minimum: number, maximum: number) => Math.max(minimum, Math.min(maximum, value));

export function AttachmentImagePreview({name, url, error, retry, close,add}: {
  add?(file:File):void;
  name: string;
  url: string;
  error: string;
  retry(): void;
  close(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const image = useRef<HTMLImageElement>(null);
  const drag = useRef<{id: number; start: Point; view: View; moved: boolean}>();
  const [viewport, setViewport] = useState<Size>({width: 0, height: 0});
  const [natural, setNatural] = useState<Size>();
  const [view, setView] = useState(fitted);
  const [decodeFailed, setDecodeFailed] = useState(false);
  const imageCopy = useAttachmentImageCopy(image);
  const notes=useAttachmentNotes(name,image,add,close);
  const padding = Math.min(96, viewport.width / 3, viewport.height / 3);
  const fit = natural && viewport.width && viewport.height
    ? Math.min(1, (viewport.width - padding * 2) / natural.width, (viewport.height - padding * 2) / natural.height)
    : 1;
  const maximum = Math.max(8, 1 / fit);
  const atFit = view.zoom === 1 && view.offset.x === 0 && view.offset.y === 0;

  useEffect(() => {
    const element = dialog.current!;
    const opener = document.activeElement;
    element.showModal();
    element.focus({preventScroll: true});
    const region = canvas.current!;
    const resize = () => setViewport({width: region.clientWidth, height: region.clientHeight});
    const observer = new ResizeObserver(resize);
    observer.observe(region);
    resize();
    return () => {
      observer.disconnect();
      element.close();
      const focused = document.activeElement;
      if (opener instanceof HTMLElement && opener.isConnected && (focused === document.body || element.contains(focused)))
        opener.focus({preventScroll: true});
    };
  }, []);

  const inside = (offset: Point, zoom: number): Point => {
    if (!natural) return fitted.offset;
    const halfWidth = natural.width * fit * zoom / 2;
    const halfHeight = natural.height * fit * zoom / 2;
    return {x: clamp(offset.x, -halfWidth, halfWidth), y: clamp(offset.y, -halfHeight, halfHeight)};
  };
  const zoomAt = (factor: number, anchor = fitted.offset) => setView(current => {
    const zoom = clamp(current.zoom * factor, 0.25, maximum);
    const ratio = zoom / current.zoom;
    const offset = {
      x: anchor.x + (current.offset.x - anchor.x) * ratio,
      y: anchor.y + (current.offset.y - anchor.y) * ratio,
    };
    return {zoom, offset: inside(offset, zoom)};
  });
  const panBy = (x: number, y: number) => setView(current => ({
    zoom: current.zoom,
    offset: inside({x: current.offset.x + x, y: current.offset.y + y}, current.zoom),
  }));
  const anchor = (clientX: number, clientY: number) => {
    const rect = canvas.current!.getBoundingClientRect();
    return {x: clientX - rect.left - rect.width / 2, y: clientY - rect.top - rect.height / 2};
  };
  const wheelHandler = useRef<(event: WheelEvent) => void>();
  wheelHandler.current = event => {
    event.preventDefault();
    if (!natural) return;
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 800 : 1;
    if (event.ctrlKey) {
      const delta = clamp(event.deltaY * unit, -100, 100);
      zoomAt(Math.exp(-delta / 150), anchor(event.clientX, event.clientY));
    } else if (!atFit) {
      const sideways = event.shiftKey && event.deltaX === 0;
      panBy(-unit * (sideways ? event.deltaY : event.deltaX), sideways ? 0 : -unit * event.deltaY);
    }
  };
  useEffect(() => {
    const element = canvas.current!;
    const wheel = (event: WheelEvent) => wheelHandler.current!(event);
    element.addEventListener("wheel", wheel, {passive: false});
    return () => element.removeEventListener("wheel", wheel);
  }, []);

  const problem = error || (decodeFailed ? "无法解码图片。" : "");
  const picture=natural?{width:natural.width*fit*view.zoom,height:natural.height*fit*view.zoom,
    transform:`translate(-50%, -50%) translate(${view.offset.x}px, ${view.offset.y}px)`}:undefined;
  return <dialog ref={dialog} tabIndex={-1} className="composer-attachment-preview" aria-label={name}
    onCancel={event => {event.preventDefault(); notes.dismiss();}}
    onKeyDown={event => {
      if (contextKey(event) && event.target === event.currentTarget) imageCopy.openMenu(event);
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        notes.dismiss();
      }
      if (!natural || event.altKey || !(event.metaKey || event.ctrlKey)) return;
      if (!["=", "+", "-", "0"].includes(event.key)) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "0") setView(fitted);
      else zoomAt(event.key === "-" ? 1 / zoomStep : zoomStep);
    }}>
    <div ref={canvas} className="attachment-image-canvas" data-pannable={natural && !atFit ? "" : undefined}
      onPointerDown={event => {
        if (event.button !== 0 || drag.current || event.target !== image.current) return;
        drag.current = {id: event.pointerId, start: {x: event.clientX, y: event.clientY}, view, moved: false};
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={event => {
        const active = drag.current;
        if (!active || active.id !== event.pointerId) return;
        const x = event.clientX - active.start.x, y = event.clientY - active.start.y;
        if (!active.moved && Math.hypot(x, y) < 4) return;
        active.moved = true;
        if (!atFit || event.altKey)
          setView({...active.view, offset: inside({x: active.view.offset.x + x, y: active.view.offset.y + y}, active.view.zoom)});
      }}
      onPointerUp={event => {
        const active = drag.current;
        if (active?.id === event.pointerId) {
          drag.current = undefined;
          if (active.moved || event.altKey) return;
          if (atFit) zoomAt(fit < 1 ? 1 / fit : 2, anchor(event.clientX, event.clientY));
          else setView(fitted);
        } else if (event.button === 0 && event.target === event.currentTarget) {
          notes.dismiss();
        }
      }}
      onLostPointerCapture={() => {drag.current = undefined;}}>
      {url && !problem && <img ref={image} src={url} alt={name} draggable={false} onContextMenu={imageCopy.openMenu}
        className="attachment-image-original" data-loaded={natural ? "" : undefined}
        style={picture}
        onLoad={event => {
          const {naturalWidth: width, naturalHeight: height} = event.currentTarget;
          if (width && height) setNatural({width, height});
          else setDecodeFailed(true);
        }}
        onError={() => setDecodeFailed(true)}/>}
      {picture&&!problem&&notes.panel&&notes.layer(picture)}
      {problem ? <div className="attachment-image-state"><p role="alert">{problem}</p><button type="button" onClick={() => {
        setNatural(undefined);
        setDecodeFailed(false);
        setView(fitted);
        retry();
      }}>重试</button></div> : !natural && <p className="attachment-image-state" role="status">正在读取原图…</p>}
    </div>
    <header className="attachment-image-tools">
      <span className="attachment-image-title" title={name}>{name}</span>
      <div role="group" aria-label="图片预览工具">
        <IconButton icon="zoom-out" label="缩小图片" disabled={!natural || view.zoom <= 0.25} onClick={() => zoomAt(1 / zoomStep)}/>
        <IconButton icon="zoom-in" label="放大图片" disabled={!natural || view.zoom >= maximum} onClick={() => zoomAt(zoomStep)}/>
        <IconButton icon="maximize" label="适应窗口" disabled={!natural || atFit} onClick={() => setView(fitted)}/>
        {imageCopy.available && <IconButton icon="copy" label="复制 PNG" disabled={!natural || imageCopy.copying} onClick={() => void imageCopy.copy()}/>}
        {picture&&!problem&&notes.button}
        <IconButton icon="close" label="关闭附件预览" onClick={notes.dismiss}/>
      </div>
    </header>
    {notes.panel}
    {imageCopy.status && <p className="attachment-image-feedback" role="status">{imageCopy.status}</p>}
    {imageCopy.error && <p className="attachment-image-feedback" role="alert">{imageCopy.error}</p>}
  </dialog>;
}
