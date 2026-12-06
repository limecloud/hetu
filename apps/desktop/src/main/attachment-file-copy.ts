import {createHash, randomUUID} from "node:crypto";
import {open, rename, rm} from "node:fs/promises";
import path from "node:path";
import {validateAttachments} from "../shared/session-attachments.ts";

export async function saveAttachmentCopy(ref: unknown, bytes: unknown, choose: (name: string) => Promise<string | undefined>) {
  const attachment = validateAttachments([ref])[0];
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== attachment.byte_length)
    throw Error("附件字节与固定引用不同。");
  const contents = Buffer.from(bytes);
  if (createHash("sha256").update(contents).digest("hex") !== attachment.sha256)
    throw Error("附件字节与固定摘要不同。");

  const target = await choose(attachment.name);
  if (!target) return false;
  const temporary = path.join(path.dirname(target), ".hetu-attachment-" + randomUUID() + ".tmp");
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(contents);
    await file.sync();
    await file.close();
    await rename(temporary, target);
    return true;
  } catch (error) {
    await file.close().catch(() => {});
    await rm(temporary, {force: true});
    throw error;
  }
}
