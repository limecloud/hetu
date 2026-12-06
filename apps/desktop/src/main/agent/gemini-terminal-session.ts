import { constants, watch, type FSWatcher } from "node:fs";
import { randomUUID } from "node:crypto";
import { open, readFile, realpath, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  captureGeminiAcpTurn, geminiHistoryProject, GeminiHistorySelections, geminiPromptDigest, geminiRuntimeDirectory, readGeminiTurn,
  type GeminiHistorySelection,
} from "./gemini-acp-turn.ts";

export type GeminiTerminalLaunch = { id: string; nonce: string; source: "startup" | "resume" };
export const validGeminiSessionId = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
export function validGeminiTerminalLaunch(value: unknown): value is GeminiTerminalLaunch {
  if (!value || typeof value !== "object") return false;
  const { id, nonce, source } = value as GeminiTerminalLaunch;
  return validGeminiSessionId(id) && validGeminiSessionId(nonce) && (source === "startup" || source === "resume");
}

const shellArg = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
const receiptPath = (cwd: string, nonce: string, active = false) =>
  path.join(cwd, ".gemini", ".hetu-session-" + nonce + (active ? "-active" : "") + ".json");
const turnPath = (cwd: string, nonce: string) => path.join(cwd, ".gemini", ".hetu-turn-" + nonce + ".json");
const selectionPath = (cwd: string, nonce: string) => path.join(cwd, ".gemini", ".hetu-selection-" + nonce + ".json");
const firstPromptPath = (cwd: string, nonce: string) => path.join(cwd, ".gemini", ".hetu-first-prompt-" + nonce + ".json");

type GeminiTerminalTurn = {
  id: string; thread: string; promptDigest: string;
  device: number; inode: number; offset: number; finished?: number;
  origin?: { id: string; promptDigest: string };
};
const validPromptDigest = (value: unknown): value is string => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

/** Gemini loads the project settings from the session sandbox under its own trust policy. */
export async function prepareGeminiTerminal(cwd: string, node: string, worker: string, launch: GeminiTerminalLaunch) {
  const file = path.join(cwd, ".gemini", "settings.json");
  const settings = JSON.parse(await readFile(file, "utf8"));
  const command = [node, worker, "--gemini-session-hook", await realpath(cwd), JSON.stringify(launch)].map(shellArg).join(" ");
  const hooks = settings.hooks ?? {};
  const hookNames = {
    SessionStart: "hetu-session-start", BeforeAgent: "hetu-before-agent",
    AfterAgent: "hetu-after-agent", SessionEnd: "hetu-session-end",
  };
  for (const [event,name] of Object.entries(hookNames)) {
    hooks[event] = [...hooks[event] ?? [], { hooks: [{ type: "command", name, command }] }];
  }
  await writeFile(file, JSON.stringify({
    ...settings, hooks,
  }), { mode: 0o600 });
  return [launch.source === "resume" ? "--resume" : "--session-id", launch.id];
}

async function readReceiptState(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!handle) return;
  try {
    const info = await handle.stat({bigint:true});
    if (info.nlink === 0n) return;
    if (!info.isFile() || info.nlink !== 1n || info.size > 1024n) throw Error("Gemini 原会话回执无法核对。");
    const bytes = Buffer.alloc(1025);
    const { bytesRead } = await handle.read(bytes);
    return { value: bytes.subarray(0, bytesRead).toString("utf8"), changed: info.mtimeNs };
  } finally { await handle.close(); }
}

async function readReceipt(file: string) {
  return (await readReceiptState(file))?.value;
}

async function writeReceipt(file: string, value: string) {
  const pending = file + "." + randomUUID() + ".tmp";
  await writeFile(pending, value, { flag: "wx", mode: 0o600, flush: true });
  try { await rename(pending, file); }
  finally { await unlink(pending).catch(error => { if (error.code !== "ENOENT") throw error; }); }
}

async function readTurn(cwd: string, nonce: string): Promise<GeminiTerminalTurn | undefined> {
  const raw = await readReceipt(turnPath(cwd, nonce));
  if (!raw) return;
  const row = JSON.parse(raw);
  if (!validGeminiSessionId(row?.id) || !validGeminiSessionId(row.thread) ||
      !validPromptDigest(row.promptDigest) ||
      ![row.device, row.inode, row.offset].every(value => Number.isSafeInteger(value) && value >= 0) ||
      row.origin !== undefined && (!validGeminiSessionId(row.origin?.id) || !validPromptDigest(row.origin.promptDigest)) ||
      row.finished !== undefined && !Number.isSafeInteger(row.finished)) return;
  return row;
}

export async function readGeminiTerminalResult(
  cwd: string, launch: GeminiTerminalLaunch, thread: string, profile: string, readyAt: number, observeAfter: number,
) {
  const turn = await readTurn(cwd, launch.nonce);
  if (!turn || turn.thread !== thread || turn.finished === undefined ||
      turn.finished < observeAfter || turn.finished > readyAt) return;
  for (const directory of [path.join(profile, ".gemini"), path.join(profile, ".cache", ".gemini")]) {
    const current = captureGeminiAcpTurn(directory, cwd, thread);
    if (!current || current.device !== turn.device || current.inode !== turn.inode || current.offset <= turn.offset) continue;
    const outcome = readGeminiTurn({ ...current, offset: turn.offset }, turn.promptDigest);
    if (outcome === "completed" || outcome === "failed")
      return { id: turn.origin?.id ?? turn.id, finished: turn.finished, outcome: outcome === "completed" ? "complete" as const : "failed" as const };
  }
}

export async function readGeminiTerminalReceipt(cwd: string, launch: GeminiTerminalLaunch) {
  return await readReceipt(receiptPath(cwd, launch.nonce)) === JSON.stringify(launch);
}

export async function readGeminiFirstPrompt(cwd: string, launch: GeminiTerminalLaunch) {
  const raw = await readReceipt(firstPromptPath(cwd, launch.nonce));
  if (raw === undefined) return;
  if (!validPromptDigest(raw)) throw Error("Gemini 首条提示词回执无法核对。");
  return raw;
}

export async function readGeminiActiveSession(cwd: string, launch: GeminiTerminalLaunch) {
  if (!await readGeminiTerminalReceipt(cwd, launch)) return;
  const [active, selected] = await Promise.all([
    readReceiptState(receiptPath(cwd, launch.nonce, true)),
    readReceipt(selectionPath(cwd, launch.nonce)),
  ]);
  if (active && !validGeminiSessionId(active.value)) throw Error("Gemini 当前会话标识无法核对。");
  if (selected !== undefined) {
    const row: GeminiHistorySelection = JSON.parse(selected);
    if (!validGeminiSessionId(row?.thread) || typeof row.changed !== "string" || !/^\d{1,24}$/.test(row.changed))
      throw Error("Gemini 历史选择无法核对。");
    if (!active || BigInt(row.changed) > active.changed) return row.thread;
  }
  return active?.value ?? launch.id;
}

/** 每个 PTY 观察自己的项目目录。断开桌面连接后仍保留原生选择。 */
export async function watchGeminiHistory(cwd: string, env: NodeJS.ProcessEnv, launch: GeminiTerminalLaunch) {
  const runtime = geminiRuntimeDirectory(env, cwd);
  let history: GeminiHistorySelections | undefined;
  let watcher: FSWatcher | undefined;
  let pending = Promise.resolve();
  let closed = false;
  const scan = () => {
    pending = pending.then(async () => {
      if (!history) {
        const project = geminiHistoryProject(runtime, cwd);
        if (!project) return;
        history = new GeminiHistorySelections(project);
        if (!closed) {
          watcher = watch(project.chats, () => { if (!closed) scan(); });
          watcher.on("error", () => { watcher?.close(); watcher = undefined; });
        }
      }
      const current = history.read();
      if (current) await writeReceipt(selectionPath(cwd, launch.nonce), JSON.stringify(current));
    }).catch(() => {});
    return pending;
  };
  await scan();
  const discovery = setInterval(() => { if (!watcher && !closed) scan(); }, 180);
  discovery.unref();
  return async () => {
    closed = true;
    clearInterval(discovery);
    watcher?.close();
    await scan();
  };
}

export async function runGeminiTerminalHook() {
  const [cwd, serialized] = process.argv.slice(3);
  const launch: unknown = JSON.parse(serialized ?? "null");
  if (!cwd || !path.isAbsolute(cwd) || !validGeminiTerminalLaunch(launch)) return;
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 64 * 1024) return;
    chunks.push(chunk);
  }
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!validGeminiSessionId(event?.session_id) || typeof event.cwd !== "string" || await realpath(event.cwd) !== cwd) return;
  if (event.hook_event_name === "SessionStart" && event.session_id === launch.id && event.source === launch.source) {
    await writeFile(receiptPath(cwd, launch.nonce), JSON.stringify(launch), { flag: "wx", mode: 0o600, flush: true }).catch(error => {
      if (error.code !== "EEXIST") throw error;
    });
  } else if (await readGeminiTerminalReceipt(cwd, launch)) {
    const name = event.hook_event_name;
    if (name === "SessionStart" && event.source === "clear" ||
        name === "SessionEnd" && event.reason === "exit" || name === "BeforeAgent") {
      await writeReceipt(receiptPath(cwd, launch.nonce, true), event.session_id);
    }
    if (name === "BeforeAgent") {
      if (launch.source === "startup" && event.session_id === launch.id && typeof event.prompt === "string") {
        await writeFile(firstPromptPath(cwd, launch.nonce), geminiPromptDigest(event.prompt), {
          flag: "wx", mode: 0o600, flush: true,
        }).catch(error => { if (error.code !== "EEXIST") throw error; });
      }
      const cursor = typeof event.prompt === "string" &&
        captureGeminiAcpTurn(geminiRuntimeDirectory(process.env, cwd), cwd, event.session_id);
      const prior = cursor ? await readTurn(cwd, launch.nonce) : undefined;
      const origin = cursor && prior?.finished !== undefined && prior.thread === event.session_id &&
        prior.device === cursor.device && prior.inode === cursor.inode && prior.offset < cursor.offset
        ? prior.origin ?? { id: prior.id, promptDigest: prior.promptDigest }
        : undefined;
      const turn: GeminiTerminalTurn | null = cursor ? {
        id: randomUUID(), thread: event.session_id, promptDigest: geminiPromptDigest(event.prompt),
        device: cursor.device, inode: cursor.inode, offset: cursor.offset, origin,
      } : null;
      await writeReceipt(turnPath(cwd, launch.nonce), JSON.stringify(turn));
    } else if (name === "AfterAgent" && typeof event.prompt === "string") {
      const turn = await readTurn(cwd, launch.nonce);
      if (turn && turn.thread === event.session_id && turn.finished === undefined) {
        // Gemini passes the original prompt here and the continuation prompt to BeforeAgent.
        const continues = event.stop_hook_active === true;
        const origin = continues ? turn.origin : undefined;
        const expectedDigest = continues ? origin?.promptDigest : turn.promptDigest;
        if (expectedDigest === geminiPromptDigest(event.prompt)) {
          await writeReceipt(turnPath(cwd, launch.nonce), JSON.stringify({ ...turn, origin, finished: Date.now() }));
        }
      }
    }
  }
  process.stdout.write("{}\n");
}
