import { constants } from "node:fs";
import { mkdir, open, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { validOpenCodeTerminalId } from "./opencode-terminal-session.ts";
import { nativeQuoteReader, validNativeQuoteResult, writeNativeTerminalQuote, type NativeQuoteResult } from "./terminal-native-quote.ts";

export const validOpenCodeRouteNonce = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{32}$/.test(value);

const receiptPath = (cwd: string, nonce: string) =>
  path.join(cwd, ".opencode", ".hetu-route-" + nonce + ".json");
const routeReceiptLimit = 8192;

type NativeTurn = { id: string; started: number };
type NativeTurnResult = NativeTurn & { outcome: "complete" | "failed"; finished?: number };
type NativeRequest = { id: string; firstSeen: number };
type RouteReceipt = { id: string; active?: NativeTurn; results?: NativeTurnResult[]; requests?: NativeRequest[];
  quoteReady?: true; quoteResult?: NativeQuoteResult; visible?: boolean; shortcutReady?: true };
const requestIdPattern = /^(frm|per)_[a-zA-Z0-9_-]{1,72}$/;

// 只报告同目录当前主会话的路由和实时执行事件。
const source = String.raw`
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
${nativeQuoteReader}
const requestIdPattern = ${requestIdPattern};

export default {
  id: "hetu-terminal-route",
  setup(ctx) {
    const config = process.env.HETU_OPENCODE_ROUTE;
    if (!config || typeof ctx?.ui?.router?.current !== "function") return;
    const { file, directory, initial, nonce } = JSON.parse(config);
    let last;
    let visible;
    let active;
    let results = [];
    let requests = [];
    let requestTimes = new Map();
    let quoteResult;
    let shortcutReady;
    let shortcutAttempted = false;
    let shortcut;
    const renderer = ctx.renderer;
    const quoteReady = typeof renderer?.prependInputHandler === "function" &&
      typeof renderer.removeInputHandler === "function" ? true : undefined;
    const resolved = new Set();
    try {
      const prior = JSON.parse(readFileSync(file, "utf8"));
      if (prior.nonce === nonce) {
        last = prior.id;
        shortcutAttempted = prior.shortcutAttempted === true;
        active = prior.active;
        results = prior.results ?? [];
        requests = prior.requests ?? [];
        requestTimes = new Map(requests.map(({ id, firstSeen }) => [id, firstSeen]));
      }
    } catch {}

    const publish = (id) => {
      const temporary = file + "." + randomUUID() + ".tmp";
      writeFileSync(temporary, JSON.stringify({ id, nonce, active, results, requests, quoteReady, quoteResult, visible, shortcutReady, shortcutAttempted }), { flag: "wx", mode: 0o600 });
      try { renameSync(temporary, file); }
      catch (error) { unlinkSync(temporary); throw error; }
    };
    const sessions = ctx.data?.session;
    const currentSession = () => {
      const route = ctx.ui.router.current();
      const id = route?.type === "session" ? route.sessionID : undefined;
      const session = id && sessions?.get?.(id);
      if (id && (last || id === initial) && session?.id === id &&
          sessions.root?.(id) === id && session.location?.directory === directory) return id;
    };
    const emptyEditor = (id) => {
      const editor = renderer?.currentFocusedEditor;
      const owners = [id, ...(sessions.family?.(id) ?? [])];
      if (!id || currentSession() !== id || active || requests.length ||
          owners.some(owner => sessions.status?.(owner) === "running" || sessions.permission?.list?.(owner)?.length ||
            sessions.form?.list?.(owner)?.length) || ctx.ui.panel?.current?.() ||
          !editor || editor !== renderer.currentFocusedRenderable || !editor.focused ||
          editor.plainText !== "" || typeof editor.insertText !== "function") return;
      return editor;
    };
    const userMessages = (id) => sessions.message?.list?.(id)?.filter(message => message.type === "user");
    const canSubmit = (id, editor) => {
      const model = ctx.ui.model?.current?.();
      return id === initial && !shortcutAttempted && typeof editor?.submit === "function" &&
        !!model?.providerID && !!model.modelID && !sessions.message?.loading?.(id) &&
        userMessages(id)?.length === 0;
    };
    const observe = (details) => {
      const id = currentSession();
      if (!id) {
        if (last && (visible !== false || requests.length)) {
          visible = false;
          requests = [];
          shortcutReady = undefined;
          publish(last);
        }
        return;
      }
      let changed = id !== last || visible !== true;
      visible = true;
      if (id !== last) {
        active = undefined;
        results = [];
        requests = [];
      }
      const data = details?.data;
      if (data?.sessionID === id) {
        switch (details.type) {
          case "session.execution.started":
            if (!active) {
              active = { id: randomUUID(), started: Date.now() };
              changed = true;
            }
            break;
          case "session.execution.succeeded":
          case "session.execution.failed":
            if (active) {
              results = [...results.slice(-15), { ...active, finished: Date.now(),
                outcome: details.type.endsWith(".succeeded") ? "complete" : "failed" }];
              active = undefined;
              changed = true;
            }
            break;
          case "session.execution.interrupted":
            if (active) {
              active = undefined;
              changed = true;
            }
            break;
        }
      }
      const owners = new Set([id, ...(sessions.family?.(id) ?? [])]);
      const requestId = details?.type === "permission.replied" ? data?.requestID :
        details?.type === "form.replied" || details?.type === "form.cancelled" ? data?.id : undefined;
      if (owners.has(data?.sessionID) && typeof requestId === "string" && requestIdPattern.test(requestId)) {
        resolved.add(requestId);
        if (resolved.size > 256) resolved.delete(resolved.values().next().value);
      }

      const now = Date.now();
      const nextTimes = new Map();
      const pending = [];
      const collect = (rows, owner, settleMs) => {
        for (const row of rows ?? []) {
          if (nextTimes.size >= 32) break;
          if (row?.sessionID !== owner || typeof row.id !== "string" || !requestIdPattern.test(row.id) ||
              resolved.has(row.id) || nextTimes.has(row.id)) continue;
          const firstSeen = requestTimes.get(row.id) ?? now;
          nextTimes.set(row.id, firstSeen);
          if (now - firstSeen >= settleMs && pending.length < 16) pending.push({ id: row.id, firstSeen });
        }
      };
      if (Array.from(owners).some(owner => sessions.status?.(owner) === "running")) {
        for (const owner of owners) {
          collect(sessions.permission?.list?.(owner), owner, 500);
          collect(sessions.form?.list?.(owner), owner, 0);
        }
      }
      requestTimes = nextTimes;
      if (pending.length !== requests.length || pending.some((item, index) => item.id !== requests[index].id)) {
        requests = pending;
        changed = true;
      }
      if (shortcut?.thread === id) {
        const users = userMessages(id);
        if (users?.length === 1 && users[0].text === shortcut.text) {
          quoteResult = { id: shortcut.id, written: true };
          shortcut = undefined;
          changed = true;
        } else if (Date.now() >= shortcut.expires) shortcut = undefined;
      }
      const ready = canSubmit(id, emptyEditor(id)) ? true : undefined;
      if (ready !== shortcutReady) {
        shortcutReady = ready;
        changed = true;
      }
      if (changed) {
        publish(id);
        last = id;
      }
    };
    const refresh = (details) => {
      try { observe(details); }
      catch {}
    };
    const handleQuote = (data) => {
      const match = quoteInput.exec(data);
      if (!match) return false;
      const id = Number(match[1]);
      if (quoteResult?.id === id) return true;
      const request = readNativeQuote(file.slice(0, -5) + "-quote-", id);
      if (!request || !last) return true;
      const editor = request.thread === last ? emptyEditor(last) : undefined;
      if (request.submit === true && canSubmit(last, editor)) {
        shortcutReady = undefined;
        shortcutAttempted = true;
        shortcut = request;
        publish(last);
        editor.insertText(request.text);
        editor.submit();
        return true;
      }
      const written = !!editor && request.submit !== true;
      if (written) editor.insertText(request.text);
      quoteResult = { id, written };
      publish(last);
      return true;
    };
    if (quoteReady) renderer.prependInputHandler(handleQuote);
    const timer = setInterval(refresh, 100);
    refresh();
    const unsubscribe = ctx.data?.listen?.(({ details } = {}) => refresh(details));
    return () => {
      clearInterval(timer);
      if (quoteReady) renderer.removeInputHandler(handleQuote);
      if (typeof unsubscribe === "function") unsubscribe();
    };
  },
};
`;

export async function prepareOpenCodeRoute(cwd: string, env: NodeJS.ProcessEnv, id: string, nonce: string) {
  const directory = await realpath(cwd);
  const plugin = path.join(directory, ".opencode", "plugins", "hetu-terminal-route");
  await mkdir(plugin, { recursive: true, mode: 0o700 });
  await writeFile(path.join(plugin, "tui.js"), source, { mode: 0o600 });
  env.HETU_OPENCODE_ROUTE = JSON.stringify({ file: receiptPath(directory, nonce), directory, initial: id, nonce });
}

function validNativeTurn(value: unknown): value is NativeTurn {
  const turn = value as Partial<NativeTurn> | null;
  return !!turn && typeof turn.id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(turn.id) &&
    Number.isSafeInteger(turn.started) && turn.started! > 0;
}

export async function readOpenCodeRoute(cwd: string, nonce: string): Promise<RouteReceipt | undefined> {
  const handle = await open(receiptPath(cwd, nonce), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!handle) return;
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > routeReceiptLimit) return;
    const bytes = Buffer.alloc(routeReceiptLimit + 1);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead > routeReceiptLimit) return;
    const receipt = JSON.parse(bytes.subarray(0, bytesRead).toString("utf8"));
    if (receipt?.nonce !== nonce || !validOpenCodeTerminalId(receipt.id)) return;
    const { id, active, results, requests, quoteReady, quoteResult, visible, shortcutReady } = receipt;
    if (active !== undefined && !validNativeTurn(active) ||
        results !== undefined && (!Array.isArray(results) || results.length > 16 || !results.every((result: NativeTurnResult) =>
          validNativeTurn(result) && ["complete", "failed"].includes(result.outcome) &&
          (result.finished === undefined || Number.isSafeInteger(result.finished) && result.finished >= result.started))) ||
        requests !== undefined && (!Array.isArray(requests) || requests.length > 16 || !requests.every(item =>
          typeof item?.id === "string" && requestIdPattern.test(item.id) &&
          Number.isSafeInteger(item.firstSeen) && item.firstSeen > 0)) ||
        visible !== undefined && typeof visible !== "boolean" ||
        quoteReady !== undefined && quoteReady !== true || shortcutReady !== undefined && shortcutReady !== true ||
        quoteResult !== undefined && !validNativeQuoteResult(quoteResult)) return;
    return { id, active, results, requests, quoteReady, quoteResult, visible, shortcutReady };
  } finally {
    await handle.close();
  }
}

export async function pasteOpenCodeTerminalQuote(cwd: string, nonce: string, thread: string, text: string,
  write: (input: string) => void, current: () => boolean, submit = false) {
  const refused = () => Object.assign(Error(submit ? "新 OpenCode 终端的线程或输入已变化，快捷提示词仍在草稿中。"
    : "请在原 OpenCode 终端的完整空输入框就绪后添加引用。"), {notSent: true});
  const receipt = await readOpenCodeRoute(cwd, nonce).catch(() => undefined);
  if (!receipt?.quoteReady || receipt.id !== thread || receipt.active || receipt.requests?.length ||
      submit && !receipt.shortcutReady) throw refused();
  const prefix = receiptPath(cwd, nonce).slice(0, -5) + "-quote-";
  return writeNativeTerminalQuote(prefix, thread, text, write, current,
    async () => (await readOpenCodeRoute(cwd, nonce))?.quoteResult, refused, submit);
}
