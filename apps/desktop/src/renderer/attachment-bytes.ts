import {attachmentLimits, validateAttachments, type SessionAttachment} from "../shared/session-attachments.ts";

export type AttachmentClient = (input: Record<string, unknown>) => Promise<any>;

export async function readAttachmentRange(request: AttachmentClient, ref: SessionAttachment, offset: number, limit: number) {
  const reply = await request({method: "read", attachment_id: ref.attachment_id, offset, limit});
  const actual = validateAttachments([reply.attachment])[0];
  if (Object.keys(ref).some(key => actual[key as keyof SessionAttachment] !== ref[key as keyof SessionAttachment]) ||
    reply.offset !== offset) throw Error("附件预览与原固定引用不同。");
  const expectedLength = Math.min(limit, ref.byte_length - offset);
  const end = offset + expectedLength;
  if (typeof reply.data !== "string" || reply.data.length > Math.ceil(expectedLength / 3) * 4 ||
    reply.next_offset !== (end === ref.byte_length ? null : end)) throw Error("附件读取范围无法核对。");
  const bytes = Uint8Array.from(atob(reply.data), character => character.charCodeAt(0));
  if (bytes.length !== expectedLength) throw Error("附件读取范围无法核对。");
  return bytes;
}

export async function readAttachmentBytes(request: AttachmentClient, ref: SessionAttachment, current: () => boolean) {
  const contents = new Uint8Array(ref.byte_length);
  let offset = 0;
  do {
    const bytes = await readAttachmentRange(request, ref, offset, attachmentLimits.chunk);
    if (!current()) throw Error("已关闭原附件。");
    contents.set(bytes, offset);
    offset += bytes.length;
  } while (offset < contents.length);
  const digest = await crypto.subtle.digest("SHA-256", contents);
  const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
  if (hash !== ref.sha256) throw Error("附件与原摘要不同。");
  if (!current()) throw Error("已关闭原附件。");
  return contents;
}

export class AttachmentTextFormatError extends Error {
  constructor() {
    super("无法将此文件预览为文本。可以保存副本后用其他应用打开。");
  }
}

export function decodeAttachmentText(bytes: Uint8Array) {
  let text: string;
  try {
    text = new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(bytes);
  } catch {
    throw new AttachmentTextFormatError();
  }
  if (text.includes("\0")) throw new AttachmentTextFormatError();
  return text;
}

// MIME 为空时也支持无扩展名、日志与自定义后缀，交给 UTF-8 解码核验。
const binaryExtension = /\.(?:7z|bz2|gz|jar|rar|tar|tgz|war|xz|zip|zst|aac|avi|flac|m4a|mkv|mov|mp3|mp4|ogg|wav|webm|docx?|pdf|pptx?|xlsx?|eot|otf|ttc|ttf|woff2?|a|bin|class|dll|dylib|exe|idx|lockb|node|o|pack|pyc|pyd|so|sqlite3?|wasm|bmp|gif|heic|heif|ico|jpe?g|png|tiff?|webp|avif)$/i;

export function canPreviewAttachmentAsText(ref: SessionAttachment) {
  if (binaryExtension.test(ref.name)) return false;
  const mime = ref.mime_type.toLowerCase();
  return !/^(?:audio|video|font|image)\//.test(mime) || mime === "image/svg+xml";
}
