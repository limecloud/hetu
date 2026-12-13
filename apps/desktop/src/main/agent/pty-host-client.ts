import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import type { ClaudeCrewContinuation } from "./claude-crew-receipts.ts";
import type { TerminalOutput } from "./codex-terminal.ts";
import {terminalReplayTail} from "../../shared/terminal-replay.ts";
import {
  matchesPtyProof, ptyEndpointActive, ptyFrameLimit, ptyProof, ptyReplayLimit, readPtyEndpoint,
  type PtyEndpoint, type PtyHostFrame, type PtyHostIdentity, type PtyLaunch, type PtyReply, type PtyRequest, type PtyView,
} from "./pty-host-protocol.ts";

type TerminalEvents = { onData: TerminalOutput; onExit(): void; onDisconnect(): void; onAttach?(): void; onCrewReceipt?(mail?: boolean): void };
type Pending = { socket: WebSocket; accept(reply: PtyReply): void; reject(error: Error): void };
const requestTimeout = 5000;

export class PtyHostClient {
  #socket?: WebSocket;
  #pending = new Map<number, Pending>();
  #requestId = 0;
  #view: PtyView = { replay: "", sequence: 0, outputEnd: 0 };
  #enginePid?: number;
  #resumeId?: string;
  #closing = false;

  private identity: PtyHostIdentity;
  private runtime: { node: string; script: string };
  constructor(identity: PtyHostIdentity, runtime: { node: string; script: string }) {
    this.identity = identity;
    this.runtime = runtime;
  }

  get connected() { return !!this.#socket; }
  get pid() { return this.#enginePid; }
  get resumeId() { return this.#socket ? this.#resumeId : undefined; }
  get replay() { return this.#view.replay; }
  get replaySizes() { return this.#view.replaySizes; }
  get sequence() { return this.#view.sequence; }
  get outputEnd() { return this.#view.outputEnd; }
  get clearSequence() { return this.#view.clearSequence; }
  get geminiActivity() { return this.#socket ? this.#view.geminiActivity : undefined; }
  get geminiActivityId() { return this.#socket ? this.#view.geminiActivityId : undefined; }
  get geminiPermission() { return this.#socket ? this.#view.geminiPermission : undefined; }
  get observation() { return this.#socket ? this.#view.observation : undefined; }

  async attach(events: TerminalEvents) {
    const endpoint = await readPtyEndpoint(this.identity);
    if (!endpoint || !await ptyEndpointActive(endpoint)) return false;
    if (!endpoint.enginePid || endpoint.resume_id && !endpoint.resume_ready)
      throw Object.assign(Error("原终端仍在启动，请核对原操作。"), { unknown: true });
    await this.#connect(endpoint, events);
    return true;
  }

  async startProcess(options: PtyLaunch & TerminalEvents, spawned?: (pid: number) => void | Promise<void>) {
    const { onData, onExit, onDisconnect, onAttach, onCrewReceipt, ...launch } = options;
    const events = { onData, onExit, onDisconnect, onAttach, onCrewReceipt };
    const input = JSON.stringify({ ...this.identity, launch });
    if (Buffer.byteLength(input) > 1024 * 1024) throw Error("终端启动配置超过预算。");
    const child = spawn(this.runtime.node, [this.runtime.script], {
      detached: true, stdio: ["pipe", "ignore", "ignore"], windowsHide: true,
    });
    let exited = false;
    child.once("exit", () => { exited = true; });
    child.once("error", () => { exited = true; });
    child.stdin.on("error", () => {});
    child.unref();
    try {
      if (child.pid) await spawned?.(child.pid);
      child.stdin.end(input);
    } catch (error) {
      child.stdin.end();
      throw error;
    }
    const deadline = Date.now() + (launch.claudeResume ? 15_000 : requestTimeout);
    while (!exited && Date.now() < deadline) {
      const endpoint = await readPtyEndpoint(this.identity);
      if (endpoint && endpoint.hostPid === child.pid && endpoint.enginePid && (!launch.claudeResume ||
          endpoint.resume_id === launch.claudeResume.id && endpoint.resume_ready)) {
        await this.#connect(endpoint, events);
        return;
      }
      await delay(25);
    }
    throw Object.assign(Error("终端宿主未就绪，请重新进入原会话核对。"), { unknown: !!launch.claudeResume });
  }

  async read(): Promise<PtyView> {
    const socket = this.#socket;
    let view = this.#view;
    if (socket) {
      const reply = await this.#request(socket, { type: "read" });
      if (reply.type !== "view") throw Error("终端回放位置无法核对。");
      if (this.#socket === socket) return reply.view;
      view = reply.view;
    }
    return {
      ...view,
      observation: undefined,
      geminiActivity: undefined,
      geminiActivityId: undefined,
      geminiPermission: undefined,
    };
  }

  async write(data: string) {
    if (typeof data !== "string" || Buffer.byteLength(data) > 64 * 1024) throw Error("终端输入超过预算。");
    await this.#send({ type: "write", data });
  }
  async pasteClaudeQuote(thread: string, text: string) {
    return this.#pasteQuote("claude_quote", thread, text);
  }
  async terminalShortcutReady() {
    const socket = this.#socket;
    if (!socket || this.#closing) return false;
    const reply = await this.#request(socket, { type: "terminal_shortcut_ready" });
    return reply.type === "terminal_shortcut_ready" && reply.ready;
  }
  async submitClaudeShortcut(thread: string, text: string) {
    return this.#pasteQuote("claude_shortcut", thread, text);
  }
  async submitGeminiShortcut(thread: string, text: string) {
    return this.#pasteQuote("gemini_shortcut", thread, text);
  }
  async pasteGeminiQuote(thread: string, text: string) {
    return this.#pasteQuote("gemini_quote", thread, text);
  }
  async pastePiQuote(thread: string, text: string) {
    return this.#pasteQuote("pi_quote", thread, text);
  }
  async submitPiShortcut(thread: string, text: string) {
    return this.#pasteQuote("pi_shortcut", thread, text);
  }
  async pasteOpenCodeQuote(thread: string, text: string) {
    return this.#pasteQuote("opencode_quote", thread, text);
  }
  async submitOpenCodeShortcut(thread: string, text: string) {
    return this.#pasteQuote("opencode_shortcut", thread, text);
  }
  async #pasteQuote(type: Extract<PtyRequest, { thread: string; text: string }>["type"], thread: string, text: string) {
    const socket = this.#socket;
    if (!socket || this.#closing) throw Object.assign(Error("请连接原终端。"), { notSent: true });
    const reply = await this.#request(socket, { type, thread, text });
    if (reply.type !== "ok") throw Error(type.endsWith("_shortcut") ? "快捷提示词的发送结果待核对。" : "原终端引用的写入结果待核对。");
  }
  async clear() {
    await this.#send({ type: "clear" });
  }
  async resetInputModes() {
    await this.#send({ type: "reset_input_modes" });
  }
  interruptGemini(activityId: string) {
    return this.#send({ type: "gemini_interrupt", activityId });
  }
  async crewReady(runtime: string, predecessor: string) {
    const socket = this.#socket;
    if (!socket || this.#closing) return false;
    const reply = await this.#request(socket, { type: "crew_ready", runtime, predecessor });
    return reply.type === "crew_ready" && reply.ready === true && this.#socket === socket;
  }
  async stageCrew(runtime: string, text: string, check: () => void, continuation?: ClaudeCrewContinuation) {
    if (!this.#socket || this.#closing) throw Error("请连接原 Claude 终端。");
    const socket = this.#socket;
    check();
    let reply = await this.#request(socket, { type: "crew_stage", runtime, text, continuation });
    if (reply.type === "crew_stage" && reply.state === "pasted") {
      check();
      if (this.#socket !== socket || this.#closing) return "unknown";
      reply = await this.#request(socket, { type: "crew_submit", runtime, dispatch_id: continuation?.dispatch_id });
    }
    if (reply.type !== "crew_stage") throw Error("原派发回执待核对。");
    return reply.state;
  }
  async closeCrew(runtime: string, turn: string, stopRunning: boolean, dispatch_id?: string, idle_since?: number) {
    const socket = this.#socket;
    if (!socket || this.#closing) throw Object.assign(Error("请连接原 Claude 终端。"), { notSent: true });
    const reply = await this.#request(socket, { type: "crew_close", runtime, turn, stopRunning, dispatch_id, idle_since }, value => {
      if (value.type !== "crew_closed") throw Error("原 Claude 退出待核对。");
      this.#socket = undefined;
      this.#enginePid = undefined;
      socket.close();
    });
    if (reply.type !== "crew_closed") throw Error("原 Claude 退出待核对。");
    return reply.receipt;
  }
  async resize(cols: number, rows: number) {
    if (this.#socket) await this.#send({ type: "resize", cols, rows });
  }
  async close() {
    const socket = this.#socket;
    if (!socket) return;
    await this.#request(socket, { type: "stop" }, reply => {
      if (reply.type !== "ok") throw Error("原终端停止仍待核对。");
      this.#socket = undefined;
      this.#enginePid = undefined;
      socket.close();
    });
  }
  async detach() {
    const socket = this.#socket;
    if (!socket) return;
    this.#closing = true;
    try { await this.#request(socket, { type: "detach" }); }
    finally {
      if (this.#socket === socket) this.#socket = undefined;
      socket.terminate();
    }
  }

  async #send(request: PtyRequest) {
    if (!this.#socket || this.#closing) throw Error("终端未连接，输入尚未发送。");
    await this.#request(this.#socket, request, reply => {
      if (reply.type === "resized") this.#view.replaySizes = reply.sizes;
    });
  }
  async #connect(endpoint: PtyEndpoint, events: TerminalEvents) {
    const socket = new WebSocket("ws://127.0.0.1:" + endpoint.port, {
      handshakeTimeout: requestTimeout, maxPayload: ptyFrameLimit, followRedirects: false,
    });
    let connected = false;
    const fail = () => {
      if (!connected) return;
      const original = this.#socket === socket;
      if (original) this.#socket = undefined;
      for (const pending of this.#pending.values()) {
        if (pending.socket === socket) pending.reject(Error("原终端连接中断，输入结果待核对。"));
      }
      if (original && !this.#closing) events.onDisconnect();
    };
    socket.on("close", fail);
    socket.on("error", () => {});
    socket.on("message", raw => {
      try {
        const frame = JSON.parse(raw.toString()) as PtyHostFrame;
        if ("id" in frame) {
          const pending = this.#pending.get(frame.id);
          if (pending?.socket === socket) pending.accept(frame.reply);
        } else if (this.#socket === socket) {
          if (frame.type === "exit") { this.#socket = undefined; this.#enginePid = undefined; events.onExit(); }
          else if (frame.type === "crew_receipt") events.onCrewReceipt?.(frame.mail);
          else this.#output(frame, events);
        }
      } catch { socket.terminate(); }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", () => reject(Error("原终端宿主无法连接。")));
        socket.once("close", () => reject(Error("原终端宿主连接已关闭。")));
      });
      connected = true;
      const nonce = randomBytes(24).toString("hex");
      await this.#request(socket, { type: "attach", nonce, proof: ptyProof(endpoint.secret, "client", nonce) }, reply => {
        if (reply.type !== "attached" || !matchesPtyProof(reply.proof, ptyProof(endpoint.secret, "host", nonce))) {
          throw Error("原终端宿主身份无法核对。");
        }
        this.#view = reply.view;
        this.#enginePid = endpoint.enginePid;
        this.#resumeId = endpoint.resume_id;
        this.#socket = socket;
        this.#closing = false;
        events.onAttach?.();
      });
    } catch (error) {
      socket.terminate();
      throw error;
    }
  }

  #output(frame: Extract<PtyHostFrame, { type: "data" }>, events: TerminalEvents) {
    if (frame.sequence !== this.#view.sequence + 1 || frame.outputEnd !== this.#view.outputEnd + frame.data.length) {
      this.#socket?.terminate();
      return;
    }
    const replay = frame.cleared ? "" : this.replay + frame.data;
    this.#view = {
      replay: terminalReplayTail(replay), sequence: frame.sequence, outputEnd: frame.outputEnd,
      clearSequence: frame.cleared ? frame.sequence : this.#view.clearSequence,
      replaySizes: !frame.cleared && replay.length <= ptyReplayLimit ? this.replaySizes : undefined,
      geminiActivity: frame.geminiActivity,
      geminiActivityId: frame.geminiActivityId,
      geminiPermission: frame.geminiPermission,
      observation: frame.observation ?? this.#view.observation,
    };
    events.onData(frame.data, frame.bell === true, frame.cleared);
  }

  #request(socket: WebSocket, request: PtyRequest, receive?: (reply: PtyReply) => void): Promise<PtyReply> {
    return new Promise((resolve, reject) => {
      const id = ++this.#requestId;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        socket.terminate();
        reject(Error("原终端宿主回执待核对。"));
      }, requestTimeout);
      const finish = () => { clearTimeout(timer); this.#pending.delete(id); };
      const fail = (error: Error) => { finish(); reject(error); };
      this.#pending.set(id, {
        socket,
        accept: reply => {
          finish();
          if (reply.type === "error") { reject(Object.assign(Error(reply.message), { notSent: reply.notSent })); return; }
          try { receive?.(reply); resolve(reply); } catch (error) { reject(error); }
        },
        reject: fail,
      });
      socket.send(JSON.stringify({ id, request }), error => {
        if (error) fail(Error("原终端连接中断，输入结果待核对。"));
      });
    });
  }
}
