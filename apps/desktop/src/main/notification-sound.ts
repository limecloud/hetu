import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { notificationSoundOptions, type CustomNotificationSound, type NotificationAudio, type NotificationSound } from "../shared/notification-sound.ts";

const formats = { mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac" } as const;
export const notificationAudioExtensions = Object.keys(formats);
const maxBytes = 10 * 1024 * 1024;
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export async function macosNotificationFocusActive(home: string) {
  try {
    const { data } = JSON.parse(await readFile(path.join(home, "Library", "DoNotDisturb", "DB", "Assertions.json"), "utf8"));
    return Array.isArray(data) && data.some(entry =>
      Array.isArray(entry?.storeAssertionRecords) && entry.storeAssertionRecords.length > 0);
  } catch {
    return false;
  }
}

async function readAudio(file: string) {
  const extension = path.extname(file).slice(1).toLowerCase();
  if (!Object.hasOwn(formats, extension)) throw Error("不支持此音频格式。");
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) throw Error("请选择 10 MB 以内的音频文件。");
    const bytes = new Uint8Array(stat.size);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== bytes.length) throw Error("音频文件读取不完整。");
    return { bytes, extension, mime: formats[extension as keyof typeof formats] };
  } finally {
    await handle.close();
  }
}

export async function importNotificationSound(source: string, directory: string): Promise<CustomNotificationSound> {
  const { bytes, extension } = await readAudio(source);
  const file = digest(bytes) + "." + extension;
  const staging = path.join(directory, randomUUID() + ".tmp");
  await mkdir(directory, { recursive: true });
  try {
    await writeFile(staging, bytes, { flag: "wx", mode: 0o600 });
    await rename(staging, path.join(directory, file));
  } finally {
    await rm(staging, { force: true });
  }
  const name = Array.from(path.basename(source).replace(/\p{Cc}/gu, "")).slice(0, 200).join("");
  return { file, name };
}

export async function loadNotificationAudio(sound: NotificationSound, builtIn: string, custom: string): Promise<NotificationAudio | undefined> {
  if (sound.id === "system" || sound.id === "none") return;
  if (sound.id === "custom") {
    const file = sound.custom?.file;
    if (!file || !/^[0-9a-f]{64}\.(mp3|wav|ogg|m4a|aac|flac)$/.test(file)) throw Error("请重新选择通知声音文件。");
    const { bytes, mime } = await readAudio(path.join(custom, file));
    if (digest(bytes) !== file.slice(0, 64)) throw Error("自选通知声音已损坏，请重新选择文件。");
    return { bytes, mime, volume: sound.volume };
  }
  if (!Object.hasOwn(notificationSoundOptions, sound.id)) throw Error("未知的通知声音。");
  const { bytes, mime } = await readAudio(path.join(builtIn, sound.id + ".mp3"));
  return { bytes, mime, volume: sound.volume };
}
