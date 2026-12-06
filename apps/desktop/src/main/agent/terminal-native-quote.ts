import { randomInt } from "node:crypto";
import { unlink } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { validTerminalQuote } from "../../shared/terminal-replay.ts";
import { atomicJson } from "./session-storage.ts";

export type NativeQuoteResult = { id: number; written: boolean };
export function validNativeQuoteResult(value: unknown): value is NativeQuoteResult {
  const result = value as Partial<NativeQuoteResult> | null;
  return !!result && Number.isSafeInteger(result.id) && typeof result.written === "boolean";
}

export async function writeNativeTerminalQuote(prefix: string, thread: string, text: string,
  write: (data: string) => void, current: () => boolean, readResult: () => Promise<NativeQuoteResult | undefined>,
  refused: () => Error, submit = false) {
  if (!validTerminalQuote(text) || !current()) throw refused();
  const id = randomInt(490_000_000_000_000, 500_000_000_000_000);
  const file = `${prefix}${id}.json`;
  const expires = Date.now() + 2000;
  try {
    try { await atomicJson(file, { id, thread, text, expires, ...(submit ? {submit: true} : {}) }); }
    catch { throw refused(); }
    if (!current() || Date.now() >= expires) throw refused();
    // The original input stream carries the operation ID. The editor reads the text only after checking focus.
    write(`\x1b[?${id};0$y`);
    do {
      const result = await readResult();
      if (result?.id === id) {
        if (!result.written) throw refused();
        return;
      }
      await delay(25);
    } while (Date.now() < expires);
    throw Error(submit ? "快捷提示词的发送结果待核对，原草稿已保留。" : "原终端引用的写入结果待核对。");
  } finally { await unlink(file).catch(() => {}); }
}

// Loaded only by extensions that can handle the original input stream and check their own editor.
export const nativeQuoteReader = String.raw`
import { closeSync, constants, fstatSync, openSync, readFileSync as readQuoteFileSync } from "node:fs";
const quoteInput = /^\x1b\[\?(49\d{13});0\$y$/;
function readNativeQuote(prefix, id) {
  try {
    const fd = openSync(prefix + id + ".json", constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      if (!info.isFile() || info.nlink !== 1 || info.size > 200000) return;
      const request = JSON.parse(readQuoteFileSync(fd, "utf8"));
      if (request?.id === id && Number.isSafeInteger(request.expires) &&
          Date.now() < request.expires && typeof request.text === "string" && request.text.trim() &&
          Buffer.byteLength(request.text) <= 32000 && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(request.text)) return request;
    } finally { closeSync(fd); }
  } catch {}
}
`;
