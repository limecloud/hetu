import { randomBytes, createHash } from "node:crypto";
import { copyFile, mkdtemp, realpath, rm, unlink } from "node:fs/promises";
import { constants, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket, WebSocketServer } from "ws";
import { CodexTerminal } from "./codex-terminal.ts";
import { claudeBotTerminalInput, prepareClaudeBotSkillMount } from "./bot-skills.ts";
import { atomicJson, crewTerminalArchivePath, loadRecord } from "./session-storage.ts";
import { SessionLease } from "./session-lease.ts";
import { ClaudeCrewPty, claudeCrewLaunch, ownsClaudeForeground } from "./claude-crew-pty.ts";
import { ClaudeCrewReceipts, claudeCrewDirectory, validClaudeCrew, validClaudeResume, validCrewDispatch } from "./claude-crew-receipts.ts";
import { attachClaudeCrewInbox } from "./claude-crew-inbox.ts";
import { prepareGeminiTerminal, readGeminiActiveSession, readGeminiFirstPrompt, validGeminiTerminalLaunch, watchGeminiHistory } from "./gemini-terminal-session.ts";
import { claudeTerminalAttentionArgs, readClaudeTerminalJournal, validClaudeTerminalLaunch } from "./claude-terminal-attention.ts";
import { pastePiTerminalQuote, piTerminalShortcutReady, readPiTerminalReceipt, validPiTerminalLaunch } from "./pi-terminal-session.ts";
import { pasteOpenCodeTerminalQuote, readOpenCodeRoute, validOpenCodeRouteNonce } from "./opencode-terminal-route.ts";
import { validTerminalQuote } from "../../shared/terminal-replay.ts";
import { runPtyHook } from "./pty-native-hooks.ts";
import { ptyMachineRuntimePath, releasePtyMachineRuntime } from "./pty-machine-runtime.ts";
import { trackDesktopRuntime } from "./desktop-runtime-recovery.ts";
import { crewAckFile, crewDirectory, crewNoteFile, crewNoteId, projectCrewQuestion, readCrewAcknowledgement,
  readCrewNotes } from "./crew-mailbox-store.ts";
import {
  fixedRuntimeName, matchesPtyProof, ptyEndpointPath, ptyFrameLimit, ptyProof, pidAlive,
  type PtyEndpoint, type PtyHostFrame, type PtyHostLaunch, type PtyReply, type PtyRequest, type PtyView,
} from "./pty-host-protocol.ts";

async function launchFromStdin(): Promise<PtyHostLaunch> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1024 * 1024) throw Error("终端启动配置超过预算。");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

async function serve(config: PtyHostLaunch) {
  const workerRuntime = path.resolve(path.dirname(process.argv[1]), "../..");
  const runtimeName = path.basename(workerRuntime);
  const machineRuntime = config.launch.machineRuntime;
  const dedicatedRuntime = machineRuntime && ptyMachineRuntimePath(config.profile, machineRuntime);
  const lease = new SessionLease(config.profile, config.record + ":pty");
  let dedicatedUse: Awaited<ReturnType<typeof trackDesktopRuntime>> | undefined;
  try {
    await lease.acquire();
    if (dedicatedRuntime && process.platform !== "win32")
      dedicatedUse = await trackDesktopRuntime(dedicatedRuntime, "pty");
  }
  catch (error) {
    try {
      if (machineRuntime) await releasePtyMachineRuntime(config.profile, machineRuntime);
    } finally { await lease.release(); }
    throw error;
  }
  const runtimeRelease = process.platform !== "win32" && fixedRuntimeName.test(runtimeName) &&
    path.dirname(workerRuntime) === path.dirname(await realpath(config.profile))
    ? {name: runtimeName, id: randomBytes(32).toString("hex")} : undefined;
  const file = ptyEndpointPath(config);
  const terminal = new CodexTerminal();
  const spec = config.launch.claudeCrew;
  const original = validClaudeCrew(spec) ? new ClaudeCrewReceipts(claudeCrewDirectory(config.record, spec.runtime), spec) : undefined;
  const resume = config.launch.claudeResume;
  const crew = original && !resume ? new ClaudeCrewPty(original, config.launch, terminal) : undefined;
  let recovery: ClaudeCrewReceipts | undefined;
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, maxPayload: 512 * 1024 });
  const secret = randomBytes(32).toString("hex");
  const work = config.launch.crewWork;
  const mailbox = crew && work && crewDirectory(config.profile, work);
  const inboxToken = mailbox ? randomBytes(32).toString("hex") : undefined;
  let controller: WebSocket | undefined;
  let finishing: Promise<void> | undefined;
  let published = false;
  let launched = false;
  let enginePid: number | undefined;
  let receiptsWatch: FSWatcher | undefined;
  let finishGeminiHistory: (() => Promise<void>) | undefined;
  let noticeTimer: ReturnType<typeof setInterval> | undefined;
  let delivering = false;
  let botSkillInput: ReturnType<typeof claudeBotTerminalInput> | undefined;
  let pendingBotWrites = 0;
  let pendingNativeQuote = false;
  let hookDirectory: string | undefined;

  function send(socket: WebSocket | undefined, frame: PtyHostFrame) {
    if (socket?.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > ptyFrameLimit) { socket.terminate(); return; }
    socket.send(JSON.stringify(frame));
  }
  function stopServer() {
    clearInterval(noticeTimer);
    receiptsWatch?.close();
    server.close();
    for (const socket of server.clients) socket.close();
  }
  async function deliverNotice() {
    if (!crew || !mailbox || !work || !launched || finishing || delivering || !terminal.connected ||
        terminal.claudePrompt() !== "empty" && !terminal.claudeInterruptReady()) return;
    delivering = true;
    try {
      const active = await crew.receipts.active();
      const stopped=await active.read("stop");
      if (await active.read("released")||!stopped&&(!terminal.claudeInterruptReady()||await active.read("interrupt"))) return;
      const recipient = { session_id: path.basename(config.record, ".json"), thread_id: active.spec.runtime };
      for (const note of await readCrewNotes(crewNoteFile(mailbox, active.spec.dispatch_id))) {
        if(!stopped&&(!note.interrupt_turn_id||Date.now()-Date.parse(note.at)>=10000))continue;
        const ackFile = crewAckFile(mailbox, recipient, note.id);
        if (await active.notice(note.id).read("paste") || await readCrewAcknowledgement(ackFile)) continue;
        const noteLease = new SessionLease(config.profile, ackFile);
        await noteLease.acquire();
        try {
          let draftScope: string | undefined;
          const current = () => {
            if (finishing || !terminal.connected) throw Error("原 Claude 终端已退出。");
          };
          const guard = async () => {
            const saved = await loadRecord(config.record, work, config.launch.cwd);
            if (!saved || saved.session_id !== recipient.session_id || saved.thread_id !== recipient.thread_id ||
                saved.claude_crew?.dispatch_id !== crew.receipts.spec.dispatch_id || saved.draft || saved.context_refs?.length ||
                await readCrewAcknowledgement(ackFile)) return false;
            const revision = JSON.stringify([saved.input_generation, saved.draft_version]);
            draftScope ??= revision;
            return draftScope === revision;
          };
          if(!stopped){
            await crew.interruptForNote(active,note,async()=>{current();return guard();});
            break;
          }
          if (await crew.notify(active, note.id, current, guard)) {
            send(controller, { type: "crew_receipt", mail: true });
            break;
          }
        } finally { await noteLease.release(); }
      }
    } finally { delivering = false; }
  }
  function finish() {
    return finishing ??= (async () => {
      await terminal.close();
      await finishGeminiHistory?.();
      if ((crew || recovery || machineRuntime) && enginePid && process.platform !== "win32") {
        for (let i = 0; i < 40 && pidAlive(-enginePid); ++i) await delay(50);
        if (pidAlive(enginePid) || pidAlive(-enginePid)) throw Error("原终端进程组退出待核对。");
      }
      if (recovery) await recovery.record("end");
      if (hookDirectory) await rm(hookDirectory, { recursive: true, force: true });
      if (machineRuntime && (!dedicatedUse || await dedicatedUse.close()))
        await releasePtyMachineRuntime(config.profile, machineRuntime);
      if (runtimeRelease && (!enginePid || !pidAlive(enginePid) && !pidAlive(-enginePid))) {
        await atomicJson(path.join(workerRuntime, "pty-released", runtimeRelease.id), true, true).catch(() => {});
      }
      if (published) await unlink(file);
      await lease.release();
    })();
  }
  function view(): PtyView {
    return {
      replay: terminal.replay, replaySizes: terminal.replaySizes, sequence: terminal.sequence,
      outputEnd: terminal.outputEnd, checkpoint: terminal.checkpoint(),
      clearSequence: terminal.clearSequence,
      observation: terminal.observation,
      geminiActivity: terminal.geminiActivity,
      geminiActivityId: terminal.geminiActivityId,
      geminiPermission: terminal.geminiPermission,
    };
  }
  function stopped() {
    void finish().then(() => {
      send(controller, { type: "exit" });
      stopServer();
    }, stopServer);
  }
  async function request(socket: WebSocket, message: PtyRequest): Promise<PtyReply> {
    if (message.type === "claude_inbox") {
      const { nonce, message_id, before } = message;
      if (!inboxToken || !mailbox || !crew || !launched || finishing || !terminal.connected ||
          typeof nonce !== "string" || !/^[a-f0-9]{48}$/.test(nonce) ||
          !matchesPtyProof(message.proof, ptyProof(inboxToken, "crew-mcp", nonce)) ||
          message_id !== undefined && (!crewNoteId(message_id) || before !== undefined) ||
          before !== undefined && !crewNoteId(before))
        throw Error("原 Crew 收件请求无法核对。");
      const active = await crew.receipts.active();
      if (!await active.read("submit") || await crew.receipts.read("end"))
        throw Error("原 Claude 派发尚未接收任务或已经退出。");
      const recipient = { session_id: path.basename(config.record, ".json"), thread_id: active.spec.runtime };
      const rows = await readCrewNotes(crewNoteFile(mailbox, active.spec.dispatch_id));
      const end = before ? rows.findIndex(row => row.id === before) : rows.length;
      const selected = message_id ? rows.filter(row => row.id === message_id) : rows.slice(Math.max(0, end - 12), end);
      if (end < 0 || message_id && !selected.length) throw Error("当前收件记录中没有此消息。");
      const messages = await Promise.all(selected.map(async note => {
        const acknowledged_at = await readCrewAcknowledgement(crewAckFile(mailbox, recipient, note.id));
        const message = await active.projectNotice(projectCrewQuestion(note, rows));
        return acknowledged_at ? { ...message, acknowledged_at } : message;
      }));
      if (finishing || !terminal.connected || (await crew.receipts.active()).spec.dispatch_id !== active.spec.dispatch_id)
        throw Error("原 Claude 派发已变化。");
      return { type: "claude_inbox", proof: ptyProof(inboxToken, "host", nonce), messages,
        next_before: !message_id && end > 12 ? selected[0].id : null };
    }
    if (message.type === "attach") {
      const nonce = message.nonce;
      if (typeof nonce !== "string" || !/^[a-f0-9]{48}$/.test(nonce)
        || !matchesPtyProof(message.proof, ptyProof(secret, "client", nonce))) {
        return { type: "error", message: "原终端连接无法核对。" };
      }
      // 普通终端的 PID 一经发布便可重接，原生恢复仍须等待回执。
      if (controller || finishing || !terminal.connected || (resume ? !launched : !enginePid)) {
        return { type: "error", message: "原终端暂无法接入，已保留现有连接。" };
      }
      const initial = view();
      controller = socket;
      return { type: "attached", proof: ptyProof(secret, "host", nonce), view: initial };
    }
    if (controller !== socket || finishing) throw Error("终端输入权已变化。");
    switch (message.type) {
      case "read": return { type: "view", view: view() };
      case "clear":
        terminal.clear();
        return { type: "ok" };
      case "reset_input_modes":
        terminal.resetInputModes();
        return { type: "ok" };
      case "gemini_interrupt":
        terminal.interruptGemini(message.activityId);
        return { type: "ok" };
      case "terminal_shortcut_ready": {
        if (terminal.inputRevision !== 0 || !terminal.connected)
          return { type: "terminal_shortcut_ready", ready: false };
        const {openCodeRoute, piTerminal, claudeTerminal, geminiTerminal, cwd} = config.launch;
        if (geminiTerminal?.source === "startup")
          return { type: "terminal_shortcut_ready", ready: terminal.geminiPrompt() === "empty" };
        if (validPiTerminalLaunch(piTerminal)) {
          const receipt = await readPiTerminalReceipt(config.profile, piTerminal);
          return { type: "terminal_shortcut_ready", ready: piTerminalShortcutReady(piTerminal, receipt) };
        }
        if (validOpenCodeRouteNonce(openCodeRoute)) {
          const ready = terminal.openCodeQuoteReady && !!(await readOpenCodeRoute(cwd, openCodeRoute))?.shortcutReady;
          return { type: "terminal_shortcut_ready", ready };
        }
        return { type: "terminal_shortcut_ready", ready: claudeTerminal?.source === "startup" && terminal.claudeQuoteReady };
      }
      case "gemini_quote": {
        const {cwd, geminiTerminal: launch} = config.launch;
        const current = () => controller === socket && socket.readyState === WebSocket.OPEN && !finishing && terminal.connected;
        const refused = { type: "error", notSent: true, message: "请在原 Gemini 终端的完整空输入框就绪后添加引用。" } as const;
        if (!validGeminiTerminalLaunch(launch) || pendingNativeQuote || !validTerminalQuote(message.text))
          return refused;
        const input = terminal.inputRevision;
        const sameThread = async () => await readGeminiActiveSession(cwd, launch) === message.thread && current();
        pendingNativeQuote = true;
        try {
          if (!await sameThread() || terminal.inputRevision !== input ||
              !await terminal.pasteGeminiQuote(message.text, sameThread)) return refused;
          return { type: "ok" };
        } finally { pendingNativeQuote = false; }
      }
      case "gemini_shortcut": {
        const {cwd, geminiTerminal: launch} = config.launch;
        const current = (revision: number) => controller === socket && socket.readyState === WebSocket.OPEN &&
          !finishing && terminal.connected && terminal.inputRevision === revision;
        if (launch?.source !== "startup" || launch.id !== message.thread || !validTerminalQuote(message.text) ||
            message.text.trimStart().startsWith("/") || await readGeminiActiveSession(cwd, launch) !== message.thread ||
            await readGeminiFirstPrompt(cwd, launch) || !current(0) || terminal.geminiPrompt() !== "empty")
          return { type: "error", notSent: true, message: "新 Gemini 终端的线程、提示词或输入已变化，提示词仍在草稿中。" };
        terminal.write("\x1b[200~" + message.text + "\x1b[201~");
        const earliest = Date.now() + 80;
        const deadline = earliest + 3000;
        while (current(1) && Date.now() < deadline) {
          if (Date.now() >= earliest && terminal.geminiPrompt(message.text) === "occupied" &&
              await readGeminiActiveSession(cwd, launch) === message.thread &&
              !await readGeminiFirstPrompt(cwd, launch) && Date.now() < deadline &&
              current(1) && terminal.geminiPrompt(message.text) === "occupied") {
            terminal.write("\r");
            return { type: "ok" };
          }
          await delay(40);
        }
        return { type: "error", notSent: true, message: "无法确认新 Gemini 终端的输入框，请核对保留的草稿。" };
      }
      case "claude_quote":
      case "claude_shortcut": {
        const launch = config.launch.claudeTerminal;
        const submit = message.type === "claude_shortcut";
        const refused = { type: "error", notSent: true, message: submit
          ? "新 Claude 终端的线程或输入已变化，快捷提示词仍在草稿中。"
          : "请在原 Claude 终端的完整空输入框就绪后添加引用。" } as const;
        if (!launch || crew || resume || typeof message.thread !== "string" ||
            !validTerminalQuote(message.text) || !terminal.claudeQuoteReady || pendingBotWrites) return refused;
        const inputRevision = terminal.inputRevision;
        if (submit && (launch.source !== "startup" || launch.thread !== message.thread || inputRevision !== 0)) return refused;
        let receipt;
        try { receipt = await readClaudeTerminalJournal(config.launch.cwd, launch); }
        catch { return refused; }
        if (!receipt || receipt.thread !== message.thread || submit && receipt.firstPrompt || receipt.active || receipt.childPrompt ||
            receipt.requests.length || receipt.dialogs.length || receipt.ended ||
            controller !== socket || socket.readyState !== WebSocket.OPEN || finishing || pendingBotWrites ||
            terminal.inputRevision !== inputRevision || !terminal.claudeQuoteReady ||
            !ownsClaudeForeground(terminal.pid, config.launch.binary)) return refused;
        terminal.writeClaudeQuote(message.text, submit);
        return { type: "ok" };
      }
      case "pi_quote":
      case "pi_shortcut":
      case "opencode_quote":
      case "opencode_shortcut": {
        const launch = config.launch.piTerminal;
        const route = config.launch.openCodeRoute;
        const submit = message.type === "opencode_shortcut" || message.type === "pi_shortcut";
        const openCode = message.type === "opencode_quote" || message.type === "opencode_shortcut";
        if (pendingNativeQuote || (openCode ? !validOpenCodeRouteNonce(route) : !validPiTerminalLaunch(launch)))
          return { type: "error", message: "原终端尚未就绪，请检查当前输入框。", notSent: true };
        const inputRevision = terminal.inputRevision;
        const current = () => controller === socket && socket.readyState === WebSocket.OPEN &&
          !finishing && terminal.connected && terminal.inputRevision === inputRevision &&
          (!submit || inputRevision === 0) && (!openCode || terminal.openCodeQuoteReady);
        const write = (data: string) => terminal.write(data);
        pendingNativeQuote = true;
        try {
          if (openCode) await pasteOpenCodeTerminalQuote(config.launch.cwd, route!, message.thread, message.text, write, current, submit);
          else await pastePiTerminalQuote(config.profile, launch!, message.thread, message.text, write, current, submit);
        } finally { pendingNativeQuote = false; }
        return { type: "ok" };
      }
      case "write": {
        if (botSkillInput) {
          if (typeof message.data !== "string" || Buffer.byteLength(message.data) > 64 * 1024)
            return { type: "error", message: "终端输入超过预算。", notSent: true };
          ++pendingBotWrites;
          try {
            await botSkillInput(message.data, () => {
              if (controller !== socket || finishing || !terminal.connected || socket.readyState !== WebSocket.OPEN)
                throw Object.assign(Error("终端输入权已变化，原输入未提交。"), { notSent: true });
            }, () => terminal.write(message.data));
          } finally { --pendingBotWrites; }
        } else terminal.write(message.data);
        crew?.inputChanged(message.data);
        return { type: "ok" };
      }
      case "crew_ready":
      case "crew_stage":
      case "crew_submit": {
        if (!crew || message.runtime !== crew.receipts.spec.runtime) throw Error("原 Claude 终端已变化。");
        const current = () => {
          if (controller !== socket || finishing) throw Error("终端输入权已变化。");
        };
        if (message.type === "crew_ready")
          return { type: "crew_ready", ready: await crew.readyForContinuation(message.predecessor, current) };
        if (message.type === "crew_stage" && message.continuation !== undefined &&
            (!message.continuation || !validCrewDispatch(message.continuation.dispatch_id) ||
              !validCrewDispatch(message.continuation.predecessor)))
          return { type: "error", message: "Claude 派发身份无效。", notSent: true };
        const state = message.type === "crew_stage" ? await crew.stage(message.text, current, message.continuation)
          : await crew.submit(current, message.dispatch_id);
        return { type: "crew_stage", state };
      }
      case "crew_close": {
        if (!crew || message.runtime !== crew.receipts.spec.runtime || typeof message.stopRunning !== "boolean")
          return { type: "error", message: "原 Claude 终端已变化。", notSent: true };
        const attempt = await crew.checkRelease(message.turn, message.stopRunning, () => {
          if (controller !== socket || finishing) throw Object.assign(Error("终端输入权已变化。"), { notSent: true });
        }, message.dispatch_id, message.idle_since);
        const archive = terminal.archiveTail();
        const { runtime, dispatch_id } = attempt.spec;
        const original = { runtime, dispatch_id, thread_id: runtime };
        await finish();
        if (archive) await atomicJson(crewTerminalArchivePath(config.profile, path.basename(config.record, ".json"), original), archive, true);
        const receipt = { ...original, released_at: new Date().toISOString(),
          ...(archive ? { terminal_sha256: createHash("sha256").update(JSON.stringify(archive)).digest("hex") } : {}) };
        await attempt.record("released", { release: receipt });
        return { type: "crew_closed", receipt };
      }
      case "resize":
        terminal.resize(message.cols, message.rows);
        return { type: "resized", sizes: terminal.replaySizes };
      case "detach": controller = undefined; return { type: "ok" };
      case "stop": await finish(); return { type: "ok" };
      default: throw Error("未知终端宿主请求。");
    }
  }
  server.on("connection", socket => {
    const timer = setTimeout(() => { if (controller !== socket) socket.terminate(); }, 3000);
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      clearTimeout(timer);
      if (controller === socket) controller = undefined;
    });
    socket.on("message", raw => {
      let frame: { id: number; request: PtyRequest };
      try {
        frame = JSON.parse(raw.toString());
        if (!Number.isSafeInteger(frame.id) || typeof frame.request?.type !== "string") throw Error();
      } catch {
        socket.terminate();
        return;
      }
      void request(socket, frame.request).then(reply => {
        send(socket, { id: frame.id, reply });
        if ((frame.request.type === "stop" && reply.type === "ok") || reply.type === "crew_closed") stopServer();
      }, error => send(socket, { id: frame.id, reply: { type: "error", message: (error as Error).message,
        ...(error.notSent === true ? { notSent: true } : {}) } }));
    });
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw Error("终端宿主无法监听。");
    if (resume && (!original || !validClaudeResume(resume.id) || !validCrewDispatch(resume.dispatch_id)))
      throw Error("Claude 恢复配置无法核对。");
    const endpoint: PtyEndpoint = { version: 1, hostPid: process.pid, port: address.port, secret, runtimeRelease,
      hostStart: lease.hostStart,
      ...(resume ? { resume_id: resume.id } : {}) };
    await atomicJson(file, endpoint, true);
    published = true;
    let launch = config.launch;
    if (original || launch.claudeTerminal || launch.geminiTerminal) {
      const fixed = dedicatedRuntime || (runtimeRelease && workerRuntime);
      let runtime: { node: string; script: string };
      if (fixed) {
        runtime = { node: path.join(fixed, "bin", process.platform === "win32" ? "node.exe" : "node"),
          script: path.join(fixed, "app", "dist", "agent-pty-hook.cjs") };
      } else {
        hookDirectory = await mkdtemp(path.join(path.dirname(file), "hooks-"));
        runtime = { node: path.join(hookDirectory, path.basename(process.execPath)), script: path.join(hookDirectory, "hooks.cjs") };
        await copyFile(process.execPath, runtime.node, constants.COPYFILE_FICLONE);
        await copyFile(path.join(path.dirname(process.argv[1]), "agent-pty-hook.cjs"), runtime.script, constants.COPYFILE_EXCL);
      }
      if (crew) launch = await crew.prepare(runtime);
      if (inboxToken) launch = { ...launch, ...attachClaudeCrewInbox(launch.args, launch.env, address.port, inboxToken, runtime) };
      if (resume && original) launch = claudeCrewLaunch(launch, original, runtime, resume.id);
      if (launch.claudeTerminal) {
        if (!validClaudeTerminalLaunch(launch.claudeTerminal)) throw Error("Claude 终端启动配置无法核对。");
        const args = await claudeTerminalAttentionArgs(launch.cwd, runtime.node, runtime.script, launch.claudeTerminal);
        launch = { ...launch, args: [...launch.args, ...args] };
      }
      if (launch.geminiTerminal) {
        if (!validGeminiTerminalLaunch(launch.geminiTerminal)) throw Error("Gemini 终端启动配置无法核对。");
        const args = await prepareGeminiTerminal(launch.cwd, runtime.node, runtime.script, launch.geminiTerminal);
        launch = { ...launch, args: [...launch.args, ...args] };
      }
    }
    if (launch.claudeBotSkills) {
      const { directory, context, work } = launch.claudeBotSkills;
      if (crew || resume || context.background_run)
        throw Error("Claude 终端技能范围无效。");
      const mount = await prepareClaudeBotSkillMount(launch.cwd, directory, context, work);
      if (!launch.args.some((arg, index) => arg === "--add-dir" && launch.args[index + 1] === mount.root))
        throw Error("Claude 未绑定原终端技能目录。");
      botSkillInput = claudeBotTerminalInput(mount.refresh);
    }
    if (resume && original) {
      const active = await original.active();
      const released = (await active.read("released"))?.release;
      if (released?.dispatch_id !== resume.dispatch_id || active.spec.dispatch_id !== resume.dispatch_id ||
          released.thread_id !== original.spec.runtime || released.runtime !== original.spec.runtime)
        throw Error("原 Claude 终端尚未确认关闭。");
      const previous = await original.lastResume();
      if (previous && await original.resume(previous).read("launch") && !await original.resume(previous).read("end"))
        throw Error("原 Claude 恢复仍待核对。");
      const attempt = original.resume(resume.id);
      if (await attempt.read("launch")) throw Error("此 Claude 恢复标识已使用。");
      await atomicJson(path.join(original.directory, "last-resume.json"), resume.id, true);
      if (!await attempt.record("launch")) throw Error("此 Claude 恢复标识已使用。");
      recovery = attempt;
    }
    if (crew) {
      receiptsWatch = watch(crew.receipts.directory, { recursive: true }, (_event, filename) => {
        if (filename && ["active.json", "submit.json", "stop.json", "end.json"].includes(path.basename(filename))) {
          const mail = filename.split(path.sep).includes("notices");
          send(controller, { type: "crew_receipt", ...(mail ? { mail: true } : {}) });
        }
      });
      receiptsWatch.on("error", () => receiptsWatch?.close());
    }
    const recordGroup = await dedicatedUse?.reserve();
    let previousObservation = terminal.observation;
    if (launch.geminiTerminal) finishGeminiHistory = await watchGeminiHistory(launch.cwd, launch.env, launch.geminiTerminal);
    terminal.startProcess({
      ...launch,
      onData: (data, bell, cleared) => {
        const observation = terminal.observation;
        send(controller, {
          type: "data", sequence: terminal.sequence, outputEnd: terminal.outputEnd, data,
          geminiActivity: terminal.geminiActivity,
          geminiActivityId: terminal.geminiActivityId,
          geminiPermission: terminal.geminiPermission,
          ...(observation !== previousObservation ? { observation } : {}),
          ...(bell ? { bell: true } : {}),
          ...(cleared ? { cleared: true } : {}),
        });
        previousObservation = observation;
      },
      onExit: () => { if (launched) stopped(); },
    });
    enginePid = terminal.pid;
    await recordGroup?.(enginePid);
    await lease.update(enginePid);
    endpoint.engineStart = lease.engineStart;
    if (terminal.connected) await atomicJson(file, { ...endpoint, enginePid }, true);
    if (recovery) {
      const deadline = Date.now() + 12_000;
      while (terminal.connected && !await recovery.read("start") && Date.now() < deadline) await delay(50);
      if (!terminal.connected || !await recovery.read("start")) throw Error("Claude 未确认恢复原生会话。");
      launched = true;
      await atomicJson(file, { ...endpoint, enginePid, resume_ready: true }, true);
    } else if (terminal.connected) {
      launched = true;
    }
    if (!terminal.connected) stopped();
    if (mailbox) {
      noticeTimer = setInterval(() => { void deliverNotice().catch(() => {}); }, 1000);
      noticeTimer.unref();
    }
    process.once("SIGTERM", stopped);
  } catch (error) {
    await finish().finally(stopServer);
    throw error;
  }
}

const run = runPtyHook() ?? launchFromStdin().then(serve);
void run.catch(() => { process.exitCode = 1; });
