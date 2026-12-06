import {useRef, useState, type KeyboardEvent, type MouseEvent, type RefObject} from "react";
import {useContextMenu} from "@hetu/workbench-ui";
import {attachmentPngCopyLimits} from "../shared/session-attachments.ts";
import {desktop} from "./bridge.ts";

export function useAttachmentImageCopy(imageRef: RefObject<HTMLImageElement>) {
  const showMenu = useContextMenu();
  const inFlight = useRef(false);
  const [copying, setCopying] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const available = Boolean(desktop.copyAttachmentPng);

  async function copy() {
    const image = imageRef.current;
    if (!image?.naturalWidth || !image.naturalHeight || inFlight.current || !desktop.copyAttachmentPng) return;
    const {currentSrc, naturalWidth: width, naturalHeight: height} = image;
    inFlight.current = true;
    setCopying(true);
    setStatus("");
    setError("");
    try {
      if (width * height > attachmentPngCopyLimits.pixels) throw Error("图片超过复制预算。");
      const surface = document.createElement("canvas");
      Object.assign(surface, {width, height});
      const context = surface.getContext("2d");
      if (!context) throw Error("无法准备图片。");
      context.drawImage(image, 0, 0);
      const png = await new Promise<Blob>((resolve, reject) => {
        surface.toBlob(blob => blob ? resolve(blob) : reject(Error("无法转换图片。")), "image/png");
      });
      if (png.size > attachmentPngCopyLimits.bytes) throw Error("PNG 超过复制预算。");
      const bytes = new Uint8Array(await png.arrayBuffer());
      if (imageRef.current !== image || image.currentSrc !== currentSrc) return;
      await desktop.copyAttachmentPng(bytes);
      setStatus("已复制 PNG");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "无法复制图片。");
    } finally {
      inFlight.current = false;
      setCopying(false);
    }
  }

  function openMenu(event: MouseEvent | KeyboardEvent) {
    if (!available || !imageRef.current?.naturalWidth) return;
    showMenu(event, "图片操作", [{id: "copy-image", label: "复制图片", icon: "image", disabled: copying, action: copy}]);
  }

  return {available, copy, copying, error, openMenu, status};
}
