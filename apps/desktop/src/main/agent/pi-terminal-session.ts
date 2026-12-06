import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { terminalContinuationMessage, terminalContinuationText } from "./external-history.ts";
import { nativeQuoteReader, validNativeQuoteResult, writeNativeTerminalQuote, type NativeQuoteResult } from "./terminal-native-quote.ts";

export type PiTerminalLaunch = { nonce: string; thread: string; file?: string };
type PiRoute = { thread: string; file: string };
type PiTerminalReceipt = {
  initial: PiRoute;
  current: PiRoute;
  available: boolean;
  entered: boolean;
  branch?: string;
  dialogueLeaf?: string | null;
  turn?: string;
  request?: { id: string; firstSeen: number };
  quoteReady?: true;
  quoteResult?: NativeQuoteResult;
  shortcutAttempted?: true;
  results: { id: string; finished: number; outcome: "complete" | "failed" }[];
};

const validId = (value: unknown): value is string => typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const validFile = (value: unknown): value is string => typeof value === "string" &&
  value.length <= 4096 && path.isAbsolute(value) && value.endsWith(".jsonl") && !value.includes("\0");
export const validPiTerminalLaunch = (value: unknown): value is PiTerminalLaunch => {
  const launch = value as PiTerminalLaunch | undefined;
  return !!launch && validId(launch.nonce) && validId(launch.thread) && (launch.file === undefined || validFile(launch.file));
};
const validRoute = (route?: PiRoute) => !!route && validId(route.thread) && validFile(route.file);
const validEntryId = (value: unknown): value is string => validId(value) ||
  typeof value === "string" && /^[a-f0-9]{8}$/i.test(value);
const time = (value: number) => Number.isSafeInteger(value) && value > 0;
const directory = (profile: string, launch: PiTerminalLaunch) => path.join(profile, "pi-terminal", launch.nonce);

async function readPrefix(file: string, limit: number) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!handle) return;
  try {
    const info = await handle.stat();
    // A new native receipt can replace this inode between open and stat.
    if (info.nlink === 0) return;
    if (!info.isFile() || info.nlink !== 1) throw Error("Pi 原会话记录无法核对。");
    const buffer = Buffer.alloc(limit);
    const { bytesRead } = await handle.read(buffer);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally { await handle.close(); }
}

export async function verifyPiTerminalFile(cwd: string, route: PiRoute) {
  const content = await readPrefix(route.file, 16 * 1024);
  if (content === undefined) return false;
  const end = content.indexOf("\n");
  if (end < 0) throw Error("Pi 原会话文件头无法读取。");
  const header = JSON.parse(content.slice(0, end));
  if (header?.type !== "session" || header.id !== route.thread || header.cwd !== await realpath(cwd))
    throw Error("Pi 原会话文件与当前线程或工作目录不一致。");
  return true;
}

export async function readPiTerminalContinuation(cwd: string, route: PiRoute, leaf: string | null) {
  if (leaf === null) return terminalContinuationText([]);
  const handle = await open(route.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || before.size > 32 * 1024 * 1024)
      throw Error("Pi 原会话文件无法读取或超出读取范围。");
    const data = Buffer.alloc(before.size);
    let offset = 0;
    while (offset < data.length) {
      const {bytesRead} = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const unchanged = (current: typeof before) => current.dev === before.dev && current.ino === before.ino &&
      current.size === before.size && current.mtimeMs === before.mtimeMs && current.ctimeMs === before.ctimeMs;
    if (offset !== before.size || data.at(-1) !== 10 || !unchanged(await lstat(route.file)))
      throw Error("Pi 原会话文件已变化，请重新打开接续。");
    const rows = new TextDecoder("utf-8", {fatal:true}).decode(data).trimEnd().split("\n");
    const header = JSON.parse(rows[0]);
    if (header?.type !== "session" || header.id !== route.thread || header.cwd !== await realpath(cwd))
      throw Error("Pi 原会话文件与当前线程或工作目录不一致。");
    const records = new Map<string, {parent: string | null; text: string}>();
    for (const row of rows.slice(1)) {
      const entry = JSON.parse(row);
      if (!validEntryId(entry?.id) || entry.parentId !== null && !validEntryId(entry.parentId) || records.has(entry.id))
        throw Error("Pi 原会话分支记录无效。");
      const message = entry.type === "message" ? entry.message : undefined;
      let text = "";
      if (message?.role === "user" || message?.role === "assistant") {
        const content = message.content;
        const value = typeof content === "string" ? content : Array.isArray(content) ?
          content.filter(part => part?.type === "text" && typeof part.text === "string").map(part => part.text).join("\n") : "";
        text = terminalContinuationMessage(message.role, value);
      }
      records.set(entry.id, {parent:entry.parentId,text});
    }
    const messages: string[] = [], seen = new Set<string>();
    for (let id: string | null = leaf; id !== null;) {
      const entry = records.get(id);
      if (!entry || seen.has(id)) throw Error("Pi 当前分支链无法核对。");
      seen.add(id);
      if (entry.text) messages.push(entry.text);
      id = entry.parent;
    }
    if (!unchanged(await handle.stat()) || !unchanged(await lstat(route.file)))
      throw Error("Pi 原会话文件已变化，请重新打开接续。");
    return terminalContinuationText(messages.reverse());
  } finally { await handle.close(); }
}

export async function readPiTerminalReceipt(profile: string, launch: PiTerminalLaunch) {
  const content = await readPrefix(path.join(directory(profile, launch), "state.json"), 16 * 1024);
  if (content === undefined) return;
  const receipt: PiTerminalReceipt = JSON.parse(content);
  if (!receipt || !validRoute(receipt.initial) || !validRoute(receipt.current) ||
      receipt.initial.thread !== launch.thread || launch.file && receipt.initial.file !== launch.file ||
      typeof receipt.available !== "boolean" || typeof receipt.entered !== "boolean" ||
      (receipt.branch !== undefined || receipt.dialogueLeaf !== undefined) &&
        (!validId(receipt.branch) || receipt.dialogueLeaf !== null && !validEntryId(receipt.dialogueLeaf)) ||
      receipt.turn !== undefined && !validId(receipt.turn) ||
      receipt.request !== undefined && (!validId(receipt.request?.id) || !time(receipt.request.firstSeen)) ||
      receipt.quoteReady !== undefined && receipt.quoteReady !== true ||
      receipt.shortcutAttempted !== undefined && receipt.shortcutAttempted !== true ||
      receipt.quoteResult !== undefined && !validNativeQuoteResult(receipt.quoteResult) ||
      !Array.isArray(receipt.results) || receipt.results.length > 32 || receipt.results.some(result =>
        !validId(result?.id) || !time(result.finished) || !["complete", "failed"].includes(result.outcome)))
    throw Error("Pi 原生启动回执无法核对。");
  return receipt;
}

export function piTerminalShortcutReady(launch: PiTerminalLaunch, receipt: PiTerminalReceipt | undefined) {
  return !launch.file && receipt?.quoteReady === true && receipt.available &&
    receipt.current.thread === launch.thread && receipt.current.file === receipt.initial.file &&
    !receipt.entered && !receipt.turn && !receipt.request && !receipt.shortcutAttempted && receipt.dialogueLeaf === null;
}

export async function pastePiTerminalQuote(profile: string, launch: PiTerminalLaunch, thread: string, text: string,
  write: (input: string) => void, current: () => boolean, submit = false) {
  const refused = () => Object.assign(Error(submit ? "新 Pi 终端的线程、模型或输入已变化，快捷提示词仍在草稿中。"
    : "请在原 Pi 终端的完整空输入框就绪后添加引用。"), { notSent: true });
  const receipt = await readPiTerminalReceipt(profile, launch).catch(() => undefined);
  if (!receipt?.quoteReady || !receipt.available || receipt.current.thread !== thread || receipt.turn || receipt.request ||
      submit && !piTerminalShortcutReady(launch, receipt))
    throw refused();
  return writeNativeTerminalQuote(path.join(directory(profile, launch), "quote-"), thread, text, write, current,
    async () => (await readPiTerminalReceipt(profile, launch))?.quoteResult, refused, submit);
}

export async function preparePiTerminal(cwd: string, profile: string, launch: PiTerminalLaunch) {
  const root = directory(profile, launch);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const extension = path.join(root, "attention.mjs");
  const nativeRoot = await realpath(root);
  await writeFile(extension, piExtension(await realpath(cwd), nativeRoot), { mode: 0o600, flag: "wx" });
  // Pi otherwise encodes the entire sandbox path in one directory name, which can exceed NAME_MAX.
  return ["--extension", extension, "--session-dir", launch.file ? path.dirname(launch.file) : nativeRoot,
    ...(launch.file ? ["--session", launch.file] : ["--session-id", launch.thread])];
}

// Pi loads this extension for the owned PTY only. The receipt contains no messages or dialog text.
const piExtension = (cwd: string, root: string) => `
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
${nativeQuoteReader}

const cwd = ${JSON.stringify(cwd)};
const root = ${JSON.stringify(root)};
const file = join(root, "state.json");

export default function (pi) {
  let state;
  let outcome;
  let promptDepth = 0;
  let stopQuoteInput;
  const route = ctx => ({ thread: ctx.sessionManager.getSessionId(), file: ctx.sessionManager.getSessionFile() });
  const persist = () => {
    const temporary = file + "." + randomUUID() + ".tmp";
    try {
      writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: "wx" });
      renameSync(temporary, file);
    } finally { rmSync(temporary, { force: true }); }
  };
  const observing = ctx => state?.available && ctx.sessionManager.getCwd() === cwd &&
    ctx.sessionManager.getSessionId() === state.current.thread && ctx.sessionManager.getSessionFile() === state.current.file;
  const updateDialogueLeaf = ctx => {
    if (typeof ctx.sessionManager.getBranch !== "function") return;
    const dialogue = ctx.sessionManager.getBranch().findLast(entry => entry.type === "message" &&
      (entry.message.role === "user" || entry.message.role === "assistant"));
    state.dialogueLeaf = dialogue?.id ?? null;
    state.branch ??= randomUUID();
  };

  function attachQuoteInput(ctx) {
    if (ctx.mode !== "tui" || !ctx.hasUI || typeof ctx.ui.onTerminalInput !== "function" ||
        typeof ctx.ui.getEditorText !== "function" || typeof ctx.ui.pasteToEditor !== "function") return;
    let tui;
    ctx.ui.setWidget("hetu-terminal-quote", value => {
      tui = value;
      return { render: () => [], invalidate() {}, dispose() { tui = undefined; } };
    });
    stopQuoteInput = ctx.ui.onTerminalInput(data => {
      const match = quoteInput.exec(data);
      if (!match) return;
      const id = Number(match[1]);
      if (state?.quoteResult?.id === id) return { consume: true };
      const request = readNativeQuote(join(root, "quote-"), id);
      if (!state || !request) return { consume: true };
      const focused = tui?.getFocusedComponent?.();
      const written = request.thread === state.current.thread && observing(ctx) && !state.turn && !state.request && !promptDepth &&
        process.stdin.isRaw === true && ctx.isIdle() && !ctx.hasPendingMessages() && tui?.hasOverlay?.() === false &&
        typeof focused?.onSubmit === "function" && typeof focused?.getExpandedText === "function" &&
        !ctx.ui.getEditorComponent() && ctx.ui.getEditorText() === "" && focused.getExpandedText() === "";
      if (request.submit === true && written && typeof pi.sendUserMessage === "function" && ctx.model &&
          !state.entered && !state.shortcutAttempted && state.current.thread === state.initial.thread &&
          state.current.file === state.initial.file && state.dialogueLeaf === null) {
        state.shortcutAttempted = true;
        const owner = state;
        persist();
        const confirm = () => {
          if (state !== owner || !observing(ctx) || Date.now() >= request.expires) return;
          const users = ctx.sessionManager.getBranch().filter(entry => entry.type === "message" && entry.message.role === "user");
          if (!users.length) {
            setTimeout(confirm, 25).unref();
            return;
          }
          const content = users[0].message.content;
          const matches = content === request.text || Array.isArray(content) && content.length === 1 &&
            content[0]?.type === "text" && content[0].text === request.text;
          if (users.length === 1 && matches) {
            state.quoteResult = { id, written: true };
            persist();
          }
        };
        pi.sendUserMessage(request.text);
        confirm();
        return { consume: true };
      }
      const pasted = request.submit !== true && written;
      if (pasted) ctx.ui.pasteToEditor(request.text);
      state.quoteResult = { id, written: !!pasted };
      persist();
      return { consume: true };
    });
    state.quoteReady = true;
  }

  pi.on("session_start", (event, ctx) => {
    stopQuoteInput?.();
    stopQuoteInput = undefined;
    if (!state) {
      try { state = JSON.parse(readFileSync(file, "utf8")); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
    const current = route(ctx);
    if (ctx.sessionManager.getCwd() !== cwd || !current.file) {
      if (state) { state.available = false; persist(); }
      return;
    }
    const same = state?.current.thread === current.thread && state.current.file === current.file;
    state = { initial: state?.initial ?? current, current, available: true,
      entered: same ? state.entered : event.reason === "resume" || event.reason === "fork",
      shortcutAttempted: state?.shortcutAttempted,
      results: same ? state.results : [] };
    promptDepth = 0;
    outcome = undefined;
    updateDialogueLeaf(ctx);
    attachQuoteInput(ctx);
    persist();
  });

  pi.on("agent_start", (_event, ctx) => {
    if (!observing(ctx)) return;
    state.entered = true;
    state.turn ??= randomUUID();
    outcome = undefined;
    persist();
  });
  pi.on("agent_before_settle", (event, ctx) => {
    if (observing(ctx) && state.turn) outcome = event.outcome;
  });
  pi.on("agent_settled", (event, ctx) => {
    if (!observing(ctx) || !state.turn) return;
    if (event.aborted === false && (outcome === "completed" || outcome === "error")) {
      state.results.push({ id: state.turn, finished: Date.now(), outcome: outcome === "completed" ? "complete" : "failed" });
      if (state.results.length > 32) state.results.shift();
    }
    delete state.turn;
    outcome = undefined;
    updateDialogueLeaf(ctx);
    persist();
  });
  pi.on("session_tree", (_event, ctx) => {
    if (!observing(ctx) || typeof ctx.sessionManager.getBranch !== "function") return;
    state.branch = randomUUID();
    updateDialogueLeaf(ctx);
    persist();
  });
  pi.on("ui_prompt_start", (_event, ctx) => {
    if (!observing(ctx) || promptDepth++ > 0) return;
    state.request = { id: randomUUID(), firstSeen: Date.now() };
    persist();
  });
  pi.on("ui_prompt_end", (_event, ctx) => {
    if (!observing(ctx) || promptDepth === 0 || --promptDepth > 0) return;
    delete state.request;
    persist();
  });
}
`;
