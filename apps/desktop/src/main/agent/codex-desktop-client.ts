import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import type { AgentSessionEvent, SessionSnapshot } from "../../agent-session-contract.ts";
import type { WorkRef } from "@hetu/plugin-sdk";
import type { CrewSession } from "../../shared/crew.ts";
import type { CrewMcpOperation } from "./crew-mcp-caller.ts";
import { codexDesktopIdentity, type CodexDesktopLaunch, type CodexDesktopMethod, type ExternalDesktopMethod } from "./codex-desktop-worker.ts";
import type { ExternalAgentSession } from "./external-agent-session.ts";
import type { CodexSession } from "./codex-session.ts";
import { matchesPtyProof, ptyFrameLimit, ptyProof, readPtyEndpoint, type PtyEndpoint } from "./pty-host-protocol.ts";
import { originalProcessAlive } from "./process-identity.ts";

type Reply = { id: number; result?: unknown; proof?: string; error?: string; notSent?: boolean };
type Pending = { received(reply: Reply): void; reject(error: Error): void; check?: () => void | Promise<void> };
type Runtime = { node: string; script: string; nodeArgs?: string[] };
type CrewCall = { crew_call: number; coordinator: CrewSession; work: WorkRef; operation: CrewMcpOperation };
export type RunCrewForAgent = (work: WorkRef, coordinator: CrewSession, operation: CrewMcpOperation, check: () => Promise<void>) => Promise<unknown>;
const handshakeTimeout = 5000;
const callTimeout = 120_000;

export class CodexDesktopClient {
  #socket?: WebSocket;
  #pending = new Map<number, Pending>();
  #next = 0;
  #config: CodexDesktopLaunch;
  #runtime: Runtime;
  #observe: (event: AgentSessionEvent) => void;
  #disconnected: () => void;
  #connecting?: Promise<SessionSnapshot | undefined>;
  #runCrew?: RunCrewForAgent;

  constructor(config: CodexDesktopLaunch, runtime: Runtime,
    observe: (event: AgentSessionEvent) => void, disconnected: () => void, runCrew?: RunCrewForAgent) {
    this.#config = config;
    this.#runtime = runtime;
    this.#observe = observe;
    this.#disconnected = disconnected;
    this.#runCrew = runCrew;
  }

  async connect(create: boolean) {
    if (this.#connecting) {
      const connected = await this.#connecting;
      if (connected || !create) return connected;
    }
    const attempt = this.#connect(create);
    this.#connecting = attempt;
    try { return await attempt; }
    finally { if (this.#connecting === attempt) this.#connecting = undefined; }
  }

  get connected() { return !!this.#socket; }

  async call<M extends CodexDesktopMethod>(method: M, ...args: Parameters<CodexSession[M]>): Promise<Awaited<ReturnType<CodexSession[M]>>> {
    return this.#call(method, args) as Promise<Awaited<ReturnType<CodexSession[M]>>>;
  }

  async callChecked<M extends "insertDraft" | "pasteTerminalQuote" | "sendTerminalShortcut" | "readTerminalContinuation" | "attachContext" | "workerInterrupt" | "workerRespond" | "stopBackgroundCommand" | "sendCrewTask" | "sendCrewMessage" | "stopCrewTurn" | "releaseCrewResource" | "answerCrewApproval" | "accountReset" | "sendQueued" | "chatQueue" | "terminalClear" | "terminalReset">(method: M, args: unknown[], check: () => void | Promise<void>) {
    return this.#call(method, args, check) as Promise<Awaited<ReturnType<CodexSession[M]>>>;
  }

  external<M extends ExternalDesktopMethod>(method:M,args:unknown[],check:()=>void|Promise<void>):Promise<Awaited<ReturnType<ExternalAgentSession[M]>>>{
    return this.#call(method,args,check) as Promise<Awaited<ReturnType<ExternalAgentSession[M]>>>;
  }

  async #call(method: CodexDesktopMethod|ExternalDesktopMethod, args: unknown[], check?: () => void | Promise<void>) {
    const socket = this.#socket;
    if (!socket) throw Object.assign(Error("会话连接已断开，请求尚未发送。"), { notSent: true });
    const supplied = Array.from(args,value => value === undefined ? {} : { value });
    const reply = await this.#request(socket, { type: "call", method, args: supplied }, callTimeout, undefined, check);
    return reply.result;
  }

  async detach() {
    if (this.#connecting) await this.#connecting.catch(() => {});
    const socket = this.#socket;
    if (!socket) return;
    try { await this.#request(socket, { type: "detach" }, handshakeTimeout); }
    finally { socket.terminate(); }
  }

  async #connect(create: boolean): Promise<SessionSnapshot | undefined> {
    const identity = codexDesktopIdentity(this.#config);
    const original = await readPtyEndpoint(identity);
    if (original && await originalProcessAlive(original.hostPid, original.hostStart)) return this.#attach(original);
    if (!create) return undefined;
    const input = JSON.stringify(this.#config);
    if (Buffer.byteLength(input) > 128 * 1024) throw Error("会话启动配置超过大小限制。");
    const child = spawn(this.#runtime.node, [
      ...(this.#runtime.nodeArgs ?? []), this.#runtime.script, "--codex-desktop-host",
    ], { detached: true, stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    let exited = false;
    child.once("exit", () => { exited = true; });
    child.once("error", () => { exited = true; });
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.unref();
    const deadline = Date.now() + (this.#config.packagedTerminalRuntime ? 35_000 : handshakeTimeout);
    while (!exited && Date.now() < deadline) {
      const endpoint = await readPtyEndpoint(identity);
      if (endpoint && endpoint.hostPid === child.pid) return this.#attach(endpoint);
      await delay(25);
    }
    throw Error("原会话宿主未就绪，请重新进入会话核对。");
  }

  async #attach(endpoint: PtyEndpoint) {
    const socket = new WebSocket("ws://127.0.0.1:" + endpoint.port, { handshakeTimeout, maxPayload: ptyFrameLimit, perMessageDeflate: false });
    socket.on("error", () => {});
    socket.on("close", () => {
      if (this.#socket !== socket) return;
      this.#socket = undefined;
      for (const request of this.#pending.values()) request.reject(Error("会话连接中断，请查询原操作。"));
      this.#disconnected();
    });
    socket.on("message", bytes => {
      try {
        const frame = JSON.parse(bytes.toString()) as Reply | { event: AgentSessionEvent } | { request: number; guard: number } | CrewCall;
        if ("id" in frame) this.#pending.get(frame.id)?.received(frame);
        else if (this.#socket === socket && "guard" in frame) {
          const check = this.#pending.get(frame.request)?.check;
          void Promise.resolve().then(async () => { if (!check) return false; await check(); return true; })
            .catch(() => false).then(allowed => {
              if (this.#socket === socket && socket.readyState === WebSocket.OPEN)
                socket.send(JSON.stringify({ type: "checked", id: frame.guard, allowed }));
            });
        } else if (this.#socket === socket && "crew_call" in frame) void this.#crewCall(socket, frame);
        else if (this.#socket === socket && "event" in frame) this.#observe(frame.event);
      } catch { socket.terminate(); }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", () => reject(Error("原会话宿主连接失败。")));
        socket.once("close", () => reject(Error("原会话宿主连接已关闭。")));
      });
      const nonce = randomBytes(24).toString("hex");
      const reply = await this.#request(socket, { type: "attach", nonce, proof: ptyProof(endpoint.secret, "client", nonce) }, handshakeTimeout,
        result => {
          if (!matchesPtyProof(result.proof, ptyProof(endpoint.secret, "host", nonce))) throw Error("原会话宿主身份无法核对。");
          this.#socket = socket;
        });
      const snapshot=reply.result as SessionSnapshot;
      if(this.#config.client!=="codex"&&(snapshot.client!==this.#config.client||snapshot.session_id!==this.#config.id))throw Error("原引擎或会话不一致。");
      return snapshot;
    } catch (error) { socket.terminate(); throw error; }
  }

  async #crewCall(socket: WebSocket, frame: CrewCall) {
    const { coordinator, crew_call: id, work, operation } = frame;
    const check = async () => {
      if (this.#socket !== socket || socket.readyState !== WebSocket.OPEN ||
          coordinator.session_id !== this.#config.id || work.workspace_id !== this.#config.work?.workspace_id ||
          work.kind !== this.#config.work.kind || work.object_id !== this.#config.work.object_id)
        throw Error("原协调聊天连接或作品范围已变化。");
      const reply = await this.#request(socket, { type: "crew_check", ticket: id }, 2500);
      if (reply.result !== true) throw Error("原协调聊天没有核验调用。");
    };
    try {
      await check();
      if (!this.#runCrew) throw Error("原协调聊天还未连接 Crew。");
      const value = await this.#runCrew(work, coordinator, operation, check);
      await check();
      socket.send(JSON.stringify({ type: "crew_result", id, value }));
    } catch (error) {
      if (this.#socket === socket && socket.readyState === WebSocket.OPEN)
        socket.send(JSON.stringify({ type: "crew_result", id, error: (error as Error).message }));
    }
  }

  #request(socket: WebSocket, message: object, timeout: number, verify?: (reply: Reply) => void, check?: () => void | Promise<void>) {
    return new Promise<Reply>((resolve, reject) => {
      const id = ++this.#next;
      const timer = setTimeout(() => { fail(Error("会话宿主原回执待核对。")); socket.terminate(); }, timeout);
      const done = () => { this.#pending.delete(id); clearTimeout(timer); };
      const fail = (error: Error) => { done(); reject(error); };
      this.#pending.set(id, { reject: fail, check, received: reply => {
        done();
        if (reply.error) { reject(Object.assign(Error(reply.error), { notSent: reply.notSent })); return; }
        try { verify?.(reply); resolve(reply); } catch (error) { reject(error); }
      } });
      socket.send(JSON.stringify({ ...message, id }), error => { if (error) fail(Error("会话宿主原回执待核对。")); });
    });
  }
}
