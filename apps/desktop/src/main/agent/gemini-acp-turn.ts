import { createHash } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync,
} from "node:fs";
import path from "node:path";
import { homedir } from "node:os";
import { terminalUuid } from "./codex-session-identity.ts";

const headerLimit = 4096;
const turnLimit = 512 * 1024;
const projectLimit = 256 * 1024;

type GeminiHistoryCursor = { file: string; device: number; inode: number; offset: number };
type GeminiHistoryProject = { chats: string; hash: string };
type GeminiTurnResult = "completed" | "failed" | "interrupted";
type NativeMessage = { type: string; model?: string; content?: unknown; toolCalls?: unknown };

export function geminiRuntimeDirectory(env: NodeJS.ProcessEnv, cwd: string) {
  const base = env.GEMINI_CLI_HOME || (process.platform === "win32" ? env.USERPROFILE : env.HOME) || homedir();
  return path.resolve(cwd, base, ...(env.SANDBOX === "sandbox-exec" ? [".cache"] : []), ".gemini");
}

export const geminiPromptDigest = (text: string) => createHash("sha256").update(text).digest("hex");

function withRegularFile<T>(file: string, read: (fd: number) => T): T {
  if (!lstatSync(file).isFile()) throw Error("Invalid Gemini history file");
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!fstatSync(fd).isFile()) throw Error("Invalid Gemini history file");
    return read(fd);
  } finally {
    closeSync(fd);
  }
}

function readBytes(fd: number, offset: number, length: number) {
  const data = Buffer.alloc(length);
  let used = 0;
  while (used < length) {
    const count = readSync(fd, data, used, length - used, offset + used);
    if (!count) break;
    used += count;
  }
  return data.subarray(0, used);
}

export function geminiHistoryProject(runtime: string, cwd: string): GeminiHistoryProject | undefined {
  try {
    const root = realpathSync(runtime), project = realpathSync(cwd);
    const directory = withRegularFile(path.join(root, "projects.json"), fd => {
      const data = readBytes(fd, 0, projectLimit + 1);
      if (data.length <= projectLimit) return JSON.parse(data.toString("utf8"))?.projects?.[project];
    });
    if (typeof directory !== "string" || !/^[\p{L}\p{N}_.-]+$/u.test(directory) ||
        directory === "." || directory === "..") return;
    const chats = path.join(root, "tmp", directory, "chats");
    if (realpathSync(chats) === chats) return { chats, hash: geminiPromptDigest(project) };
  } catch {}
}

/** 固定原生会话文件，只读取项目登记和会话头。 */
export function captureGeminiAcpTurn(runtime: string, cwd: string, sessionId: string): GeminiHistoryCursor | undefined {
  if (!terminalUuid.test(sessionId)) return;
  try {
    const project = geminiHistoryProject(runtime, cwd);
    if (!project) return;
    const {chats, hash: projectHash} = project;
    const directory = opendirSync(chats);
    let cursor: GeminiHistoryCursor | undefined;
    try {
      for (let count = 0; count < 512; count++) {
        const entry = directory.readSync();
        if (!entry) return cursor;
        if (!entry.isFile() || !entry.name.startsWith("session-") ||
            !entry.name.endsWith("-" + sessionId.slice(0, 8) + ".jsonl")) continue;
        const file = path.join(chats, entry.name);
        const candidate = withRegularFile(file, fd => {
          const data = readBytes(fd, 0, headerLimit);
          const end = data.indexOf(10);
          if (end < 0) return;
          const header = JSON.parse(data.subarray(0, end).toString("utf8"));
          if (header.sessionId !== sessionId || header.projectHash !== projectHash) return;
          const { dev, ino, size } = fstatSync(fd);
          if (readBytes(fd, size - 1, 1)[0] !== 10) return;
          return { file, device: dev, inode: ino, offset: size };
        });
        if (!candidate) continue;
        if (cursor) return;
        cursor = candidate;
      }
    } finally {
      directory.closeSync();
    }
  } catch {
    // 缺少可核对的原生记录时，由会话保留待核对状态。
  }
}

type GeminiHistoryMetadata = { device: bigint; inode: bigint; size: number; changed: bigint };
type GeminiHistoryPosition = GeminiHistoryMetadata & { migrating?: GeminiHistoryMetadata };
export type GeminiHistorySelection = { thread: string; changed: string };

function matchesLegacyHistory(file: string, previous: GeminiHistoryMetadata, thread: string, projectHash: string) {
  if (previous.size > turnLimit) return false;
  return withRegularFile(file, fd => {
    const before = fstatSync(fd, {bigint:true});
    if (before.nlink !== 1n || before.dev !== previous.device || before.ino !== previous.inode ||
        before.mtimeNs !== previous.changed || before.size !== BigInt(previous.size)) return false;
    const data = readBytes(fd, 0, previous.size);
    const after = fstatSync(fd, {bigint:true});
    if (data.length !== previous.size || after.size !== before.size || after.mtimeNs !== before.mtimeNs) return false;
    const session = JSON.parse(data.toString("utf8"));
    return session.sessionId === thread && session.projectHash === projectHash;
  });
}

/** 从同一原生项目读取本次运行追加的会话身份记录及旧历史迁移。 */
export class GeminiHistorySelections {
  #positions = new Map<string, GeminiHistoryPosition>();
  readonly #project: GeminiHistoryProject;

  constructor(project: GeminiHistoryProject) {
    this.#project = project;
  }

  read(): GeminiHistorySelection | undefined {
    const {chats, hash} = this.#project;
    if (realpathSync(chats) !== chats) return;
    const directory = opendirSync(chats);
    const selections: GeminiHistorySelection[] = [];
    const positions = new Map<string, GeminiHistoryPosition>();
    try {
      for (let count = 0; count < 512; count++) {
        const entry = directory.readSync();
        if (!entry) {
          this.#positions = positions;
          const threads = new Set(selections.map(row => row.thread));
          return threads.size === 1 ? selections.at(-1) : undefined;
        }
        if (!entry.isFile() || !/^session-.*-[a-f0-9]{8}\.jsonl?$/.test(entry.name)) continue;
        const file = path.join(chats, entry.name);
        try {
          const metadata = lstatSync(file, {bigint:true});
          if (!metadata.isFile() || metadata.nlink !== 1n || metadata.size > BigInt(Number.MAX_SAFE_INTEGER)) continue;
          const current = { device: metadata.dev, inode: metadata.ino, size: Number(metadata.size), changed: metadata.mtimeNs };
          const previous = this.#positions.get(file);
          positions.set(file, current);
          if (!entry.name.endsWith(".jsonl")) continue;
          const legacyFile = file.slice(0,-1);
          const migrating = previous?.migrating ?? (!previous ? this.#positions.get(legacyFile) : undefined);
          if (previous && (previous.device !== current.device || previous.inode !== current.inode ||
              previous.size > current.size)) continue;
          const offset = migrating ? 0 : previous?.size;
          if (offset === undefined || current.size - offset > turnLimit) continue;
          if (migrating) positions.set(file, {...current, migrating});
          if (previous?.size === current.size) continue;
          const thread = withRegularFile(file, fd => {
            const before = fstatSync(fd, {bigint:true});
            if (before.dev !== current.device || before.ino !== current.inode || before.mtimeNs !== current.changed ||
                before.size !== metadata.size || !migrating && (offset === 0 || readBytes(fd, offset - 1, 1)[0] !== 10)) return;
            const appended = readBytes(fd, offset, current.size - offset);
            if (appended.length !== current.size - offset || appended.at(-1) !== 10) {
              if (previous && !migrating) positions.set(file, previous);
              return;
            }
            const header = readBytes(fd, 0, headerLimit);
            const end = header.indexOf(10);
            if (end < 0 || fstatSync(fd, {bigint:true}).mtimeNs !== current.changed) return;
            const session = JSON.parse(header.subarray(0, end).toString("utf8"));
            if (!terminalUuid.test(session?.sessionId) || session.projectHash !== hash ||
                !entry.name.endsWith("-" + session.sessionId.slice(0, 8) + ".jsonl")) return;
            const marker = JSON.stringify({$set:{sessionId:session.sessionId}});
            if (!appended.toString("utf8").split("\n").includes(marker)) return;
            if (!migrating || matchesLegacyHistory(legacyFile, migrating, session.sessionId, hash)) return session.sessionId as string;
          });
          if (thread) {
            positions.set(file, current);
            selections.push({thread, changed:current.changed.toString()});
          }
        } catch {
          if (this.#positions.has(file) && !positions.has(file)) positions.set(file, this.#positions.get(file)!);
        }
      }
    } finally { directory.closeSync(); }
  }
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(part => typeof part?.text === "string" ? part.text : "").join("");
}

/** 只解释本次请求期间追加的日志，旧轮次无法提供当前答复。 */
export function readGeminiAcpTurn(cursor: GeminiHistoryCursor, expected: string): GeminiTurnResult | undefined {
  return readGeminiTurn(cursor, geminiPromptDigest(expected));
}

export function readGeminiTurn(cursor: GeminiHistoryCursor, promptDigest: string): GeminiTurnResult | undefined {
  try {
    if (realpathSync(cursor.file) !== cursor.file) return;
    return withRegularFile(cursor.file, fd => {
      const { dev, ino, size } = fstatSync(fd);
      const length = size - cursor.offset;
      if (dev !== cursor.device || ino !== cursor.inode || length <= 0 || length > turnLimit) return;
      const data = readBytes(fd, cursor.offset, length);
      if (data.length !== length || data.at(-1) !== 10 || fstatSync(fd).size !== size) return;
      const messages = new Map<string, NativeMessage>();
      let inputId: string | undefined;
      let cancelled = false;
      for (const line of data.toString("utf8").trimEnd().split("\n")) {
        const row = JSON.parse(line);
        if (row.$set) continue;
        if (typeof row.$rewindTo === "string") {
          let rewinding = !messages.has(row.$rewindTo);
          for (const id of messages.keys()) {
            if (id === row.$rewindTo) rewinding = true;
            if (rewinding) messages.delete(id);
          }
          continue;
        }
        if (row.$patch) {
          const { updates = [], removeIds = [], orderIds } = row.$patch;
          if (orderIds !== undefined) return;
          for (const update of updates) {
            const prior = messages.get(update.id);
            if (prior && Object.hasOwn(update, "content")) prior.content = update.content;
          }
          for (const id of removeIds) messages.delete(id);
          continue;
        }
        if (typeof row.id !== "string" || typeof row.type !== "string") return;
        const content: unknown = row.content;
        if (row.type === "info" && messageText(content) === "Request cancelled.") cancelled = true;
        const toolResponse = Array.isArray(content) && content.some(part => part?.functionResponse);
        if (row.type === "user" && !toolResponse) {
          if (inputId || geminiPromptDigest(messageText(content)) !== promptDigest) return;
          inputId = row.id;
        }
        messages.set(row.id, row);
      }
      if (!inputId) return;
      if (cancelled) return "interrupted";
      if (!messages.has(inputId)) return "failed";
      const final = [...messages.values()].at(-1);
      const hasCalls = Array.isArray(final?.toolCalls) && final.toolCalls.length > 0;
      return final?.type === "gemini" && typeof final.model === "string" && final.model &&
        !hasCalls && messageText(final.content).trim()
        ? "completed" : "failed";
    });
  } catch {
    // 轮换、读入失败或未识别格式均保留待核对状态。
  }
}
