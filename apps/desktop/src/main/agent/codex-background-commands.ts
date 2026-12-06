import { createHash } from "node:crypto";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { CodexBackgroundCommand, CodexBackgroundCommandList, CodexCommandStopInput, CodexCommandStopResult } from "../../shared/codex-background-commands.ts";
import { CodexRpcError } from "./codex-rpc.ts";

type Request = (method: string, params: unknown) => Promise<any>;
const listMethod = "thread/backgroundTerminals/list";
const stopMethod = "thread/backgroundTerminals/terminate";
const identity = (value: unknown): value is string => typeof value === "string"
  && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f\u007f]/.test(value);
const notSent = (error: unknown) => Object.assign(error instanceof Error ? error : Error("后台命令未发送。"), { notSent: true });

export async function readCodexBackgroundCommands(threadId: string, request: Request, check: () => void): Promise<CodexBackgroundCommandList> {
  const commands: CodexBackgroundCommand[] = [];
  const cursors = new Set<string>();
  const processes = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 8; page++) {
    check();
    let result;
    try {
      result = await request(listMethod, { threadId, limit: 32, ...(cursor ? { cursor } : {}) });
    } catch (error) {
      check();
      if (page === 0 && error instanceof CodexRpcError && error.code === -32601) return { state: "unsupported" };
      if (page === 0 && error instanceof CodexRpcError && error.code === -32600 && /thread (?:is )?not loaded/i.test(error.message)) return { state: "unloaded" };
      throw Error("暂时无法核对原线程的后台命令。");
    }
    check();
    if (!Array.isArray(result?.data) || result.data.length > 32) throw Error("原后台命令目录不完整。");
    for (const row of result.data) {
      if (!identity(row?.processId) || !identity(row.itemId) || processes.has(row.processId)
          || typeof row.command !== "string" || row.command.length > 128000
          || typeof row.cwd !== "string" || row.cwd.length > 4096) throw Error("原后台命令身份或内容无效。");
      processes.add(row.processId);
      commands.push({ process_id: row.processId, item_id: row.itemId, command: row.command, cwd: row.cwd,
        cpu_percent: Number.isFinite(row.cpuPercent) && row.cpuPercent >= 0 ? row.cpuPercent : undefined,
        rss_kb: Number.isSafeInteger(row.rssKb) && row.rssKb >= 0 ? row.rssKb : undefined });
    }
    if (Buffer.byteLength(JSON.stringify(commands)) > 900 * 1024) throw Error("原后台命令目录超过读取上限。");
    if (result.nextCursor == null) return { state: "available", commands };
    if (typeof result.nextCursor !== "string" || !result.nextCursor || result.nextCursor.length > 8192 || cursors.has(result.nextCursor))
      throw Error("原后台命令分页无法核对。");
    cursor = result.nextCursor;
    cursors.add(cursor!);
  }
  throw Error("原后台命令目录超过分页上限。");
}

type Listed = Awaited<ReturnType<typeof readCodexBackgroundCommands>>;
const target = (list: Listed, input: CodexCommandStopInput) =>
  list.state === "available" ? list.commands.find(row => row.process_id === input.process_id && row.item_id === input.item_id) : undefined;

export async function stopCodexBackgroundCommand(input: CodexCommandStopInput, folder: string, request: Request,
    check: () => void, authorize: () => void | Promise<void>, observeOnly = false): Promise<CodexCommandStopResult> {
  if (!identity(input.process_id) || !identity(input.item_id)) throw notSent(Error("后台命令身份无效。"));
  const threadId = input.child_thread_id ?? input.parent_thread_id;
  const fixed = JSON.stringify([input.parent_thread_id, threadId, input.process_id, input.item_id]);
  const file = path.join(folder, createHash("sha256").update(fixed).digest("hex") + ".json");
  const read = () => readCodexBackgroundCommands(threadId, request, check);
  const list = await read().catch(error => { throw notSent(error); });
  if (list.state !== "available") throw notSent(Error("原执行端暂时无法核对后台命令。"));
  const command = target(list, input);
  const alreadySent = await readFile(file, "utf8").then(value => {
    if (value !== fixed + "\n") throw Error("原停止记录无法核对。");
    return true;
  }, error => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  });
  if (!command) return alreadySent ? "stopped" : "ended";
  if (alreadySent || observeOnly) return "pending";
  await authorize();
  check();
  await mkdir(folder, { recursive: true, mode: 0o700 });
  try {
    await writeFile(file, fixed + "\n", { flag: "wx", mode: 0o600, flush: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return "pending";
    throw notSent(error);
  }
  try {
    // 再读目录可以在本机记录写入期间识别已经退出或被替换的进程。
    const current = await read();
    if (current.state !== "available") throw Error("后台命令归属暂时无法核对。");
    if (!target(current, input)) { await unlink(file); return "ended"; }
    await authorize();
    check();
  } catch (error) {
    await unlink(file);
    throw notSent(error);
  }
  let acknowledged: boolean | undefined;
  try {
    const reply = await request(stopMethod, { threadId, processId: input.process_id });
    if (typeof reply?.terminated === "boolean") acknowledged = reply.terminated;
  } catch (error) {
    if (error instanceof CodexRpcError && error.delivery === "not_sent") {
      await unlink(file);
      throw notSent(Error("原 Codex 连接中断，停止请求尚未发送。"));
    }
    if (error instanceof CodexRpcError && error.delivery === "rejected") acknowledged = false;
  }
  check();
  const after = await read().catch(() => undefined);
  check();
  if (after?.state !== "available") return "pending";
  if (!target(after, input)) return "stopped";
  if (acknowledged === false) { await unlink(file); return "rejected"; }
  return acknowledged === true ? "running" : "pending";
}
