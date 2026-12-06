import { spawn } from "node:child_process";
import { realpath } from "node:fs/promises";
import { terminateExternalChild } from "./external-child-lifecycle.ts";
import { terminalContinuationBudget, terminalContinuationMessage, terminalContinuationText } from "./external-history.ts";

export const validOpenCodeTerminalId = (value: unknown): value is string =>
  typeof value === "string" && /^ses_(?:[a-f0-9]{32}|[a-f0-9]{12}[A-Za-z0-9]{14})$/.test(value);

type Launch = { binary: string; env: NodeJS.ProcessEnv; cwd: string };
type Model = { providerID: string; id: string };

async function nativeRequest(launch: Launch, method: "GET" | "POST", endpoint: string, input?: object, budget = 64 * 1024) {
  const args = ["api", "--standalone", method, endpoint, ...(input ? ["--data", JSON.stringify(input)] : [])];
  const child = spawn(launch.binary, args, {
    cwd: launch.cwd, env: launch.env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    detached: process.platform !== "win32",
  });
  let closed = false;
  let code: number | null = null;
  let fail!: () => void;
  const failure = new Promise<void>(resolve => { fail = resolve; });
  const exit = new Promise<void>(resolve => child.once("close", value => {
    closed = true;
    code = value;
    resolve();
  }));
  child.once("error", fail);
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  let size = 0;
  let oversized = false;
  const capture = (buffers: Buffer[]) => (chunk: Buffer) => {
    size += chunk.length;
    if (size > budget) {
      oversized = true;
      fail();
    } else buffers.push(chunk);
  };
  child.stdout.on("data", capture(stdout));
  child.stderr.on("data", capture(stderr));
  const timer = setTimeout(fail, 15_000);
  try {
    await Promise.race([exit, failure]);
    if (!closed) {
      await terminateExternalChild(child, exit, () => closed);
      throw Error("OpenCode 原生会话请求未取得回执，请沿原会话核对。");
    }
    if (oversized) throw Error("OpenCode 原生会话回执超出预算。");
    if (method === "GET" && code === 1 && Buffer.concat(stderr).toString("utf8").trim() === "HTTP 404 Not Found") return;
    if (code !== 0) throw Error("OpenCode 没有返回原生会话，请检查原配置或模型。");
    try {
      const body = JSON.parse(Buffer.concat(stdout).toString("utf8"));
      if (body && typeof body === "object" && !Array.isArray(body)) return body;
    } catch {}
    throw Error("OpenCode 原生会话回执无法读取。");
  } finally { clearTimeout(timer); }
}

async function nativeSession(launch: Launch, method: "GET" | "POST", endpoint: string, input?: object) {
  const body = (await nativeRequest(launch, method, endpoint, input))?.data;
  if (body && typeof body === "object" && !Array.isArray(body)) return body;
}

export async function readOpenCodeTerminalContinuation(launch: Launch, id: string, check: () => Promise<void>) {
  if (!validOpenCodeTerminalId(id)) throw Error("OpenCode 原生会话标识无效。");
  const endpoint = "/api/session/" + id;
  const cwd = await realpath(launch.cwd);
  const readSession = async () => {
    await check();
    const session = await nativeSession(launch, "GET", endpoint);
    if (session?.id !== id || typeof session.location?.directory !== "string" ||
        await realpath(session.location.directory) !== cwd || !Number.isSafeInteger(session.time?.updated))
      throw Error("OpenCode 原生会话或目录无法核对。");
    return JSON.stringify([session.time.updated,session.revert,session.fork]);
  };
  const original = await readSession();
  const messages: string[] = [], cursors = new Set<string>(), ids = new Set<string>();
  let cursor: string | undefined;
  let size = 0;
  do {
    await check();
    const query = new URLSearchParams({limit:"32",...(cursor ? {cursor} : {})});
    const page = await nativeRequest(launch, "GET", endpoint + "/message?" + query, undefined, 4 * 1024 * 1024);
    await check();
    if (!Array.isArray(page?.data) || page.data.length > 32 || !page.cursor || !Object.hasOwn(page.cursor,"next"))
      throw Error("OpenCode 原生会话分页无法核对。");
    for (const row of page.data) {
      if (typeof row?.id !== "string" || !row.id || row.id.length > 255 || ids.has(row.id) || ids.size >= 2000)
        throw Error("OpenCode 原生会话记录重复或超出读取范围。");
      ids.add(row.id);
      let message = "";
      if (row.type === "user" && typeof row.text === "string")
        message = terminalContinuationMessage("user", row.text);
      else if (row.type === "assistant" && Array.isArray(row.content))
        message = terminalContinuationMessage("assistant", row.content
          .filter((part: {type?: string; text?: unknown}) => part?.type === "text" && typeof part.text === "string")
          .map((part: {text: string}) => part.text).join("\n"));
      if (!message) continue;
      size += Buffer.byteLength(message) + (messages.length ? 2 : 0);
      messages.push(message);
      if (size > terminalContinuationBudget) break;
    }
    const next = page.cursor.next;
    if (next !== null && (typeof next !== "string" || !/^[a-zA-Z0-9_-]{1,1024}$/.test(next) || cursors.has(next) || page.data.length === 0))
      throw Error("OpenCode 原生会话游标无法推进。");
    cursor = next ?? undefined;
    if (cursor) cursors.add(cursor);
  } while (cursor && size <= terminalContinuationBudget);
  if (await readSession() !== original) throw Error("OpenCode 原生会话已变化，请重新打开接续。");
  await check();
  return terminalContinuationText(messages.reverse());
}

function sessionModel(selection?: string): Model | undefined {
  if (!selection) return;
  const divider = selection.indexOf("/");
  if (divider < 1 || divider === selection.length - 1) throw Error("OpenCode 终端模型须包含提供方和模型标识。");
  return { providerID: selection.slice(0, divider), id: selection.slice(divider + 1) };
}

/** Recovery validates the original native record before starting the private terminal client. */
export async function prepareOpenCodeTerminal(launch: Launch, id: string, confirmed: boolean, selection?: string) {
  if (!validOpenCodeTerminalId(id)) throw Error("OpenCode 原生会话标识无效。");
  const cwd = await realpath(launch.cwd);
  const endpoint = "/api/session";
  const model = confirmed ? undefined : sessionModel(selection);
  const existing = await nativeSession(launch, "GET", endpoint + "/" + id);
  if (confirmed && !existing) throw Error("OpenCode 原生会话已找不到，无法恢复。");
  const record = existing ?? await nativeSession(launch, "POST", endpoint, {
    id, location: { directory: cwd }, ...(model ? {model} : {}),
  });
  if (record?.id !== id || typeof record.location?.directory !== "string" ||
      await realpath(record.location.directory).catch(() => undefined) !== cwd)
    throw Error("OpenCode 返回的会话或所属目录与原记录不一致。");
  if (model && (record.model?.providerID !== model.providerID || record.model?.id !== model.id))
    throw Error("OpenCode 原生会话没有确认所选模型。");
  return ["--session", id];
}
