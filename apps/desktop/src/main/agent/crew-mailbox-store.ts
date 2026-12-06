import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import type { WorkRef } from "@hetu/plugin-sdk";
import type { CrewNote, CrewSession } from "../../shared/crew.ts";

export const crewDigest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const crewDirectory = (profile: string, work: WorkRef) =>
  path.join(profile, "crew", crewDigest([work.workspace_id, work.kind, work.object_id]));
export const crewNoteId = (id: unknown): id is string => typeof id === "string" && /^crew-note-[a-f0-9]{64}$/.test(id);
export const crewNoteLimit = 32;

export function crewNoteFile(directory: string, dispatchId: string) {
  if (!/^crew-dispatch-[a-f0-9]{64}$/.test(dispatchId)) throw Error("原 Crew 派发身份无效。");
  return path.join(directory, "notes-" + dispatchId.slice("crew-dispatch-".length) + ".json");
}

export const crewAckFile = (directory: string, recipient: Pick<CrewSession, "session_id" | "thread_id">, id: string) =>
  path.join(directory, "mail-" + crewDigest([recipient.session_id, recipient.thread_id, id]) + ".json");

async function readLedger(file: string, limit: number) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.size > limit || (process.platform !== "win32" && (info.mode & 0o077) !== 0))
      throw Error("原 Crew 消息记录无法核对。");
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

export async function readCrewNotes(file: string): Promise<CrewNote[]> {
  const record = await readLedger(file, 256 * 1024);
  if (record === undefined) return [];
  const { notes, sha256 } = record;
  if (!Array.isArray(notes) || notes.length > crewNoteLimit || sha256 !== crewDigest(notes) ||
      notes.some(note => note?.kind !== "note" || !crewNoteId(note.id) || typeof note.text !== "string" ||
        typeof note.at !== "string" || !Number.isFinite(Date.parse(note.at))))
    throw Error("原 Crew 消息记录无法核对。");
  return notes;
}

export async function readCrewAcknowledgement(file: string) {
  const record = await readLedger(file, 4096);
  if (record === undefined) return;
  const { at, sha256 } = record;
  if (typeof at !== "string" || !Number.isFinite(Date.parse(at)) || sha256 !== crewDigest([path.basename(file), at]))
    throw Error("原 Crew 消费回执无法核对。");
  return at;
}
