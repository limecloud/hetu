import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import WebSocket, { WebSocketServer } from "ws";
import type { CodexWireMessage } from "./codex-rpc.ts";

const passiveMethods=new Set(["initialize","initialized","ping","thread/read","thread/list","thread/loaded/list","thread/turns/list","thread/items/list","thread/goal/get","model/list","account/read","account/rateLimits/read","config/read","configRequirements/read","skills/list","plugin/list","app/list","mcpServerStatus/list"]);
export const passiveTerminalMessage=(message:CodexWireMessage)=>!!message.method&&passiveMethods.has(message.method);

/** 透传原生TUI协议，只在确切响应处核对线程归属；不解析终端画面。 */
export class CodexTerminalBridge {
  #directory?: string;
  #server?: http.Server;
  #websockets?: WebSocketServer;
  #peers = new Set<WebSocket>();
  #routes = new Set<{upstream:WebSocket;threads:Set<string>;request(method:string,params:unknown):Promise<any>;reject():void}>();
  #reconfiguration?:Promise<void>;
  #ready?: Promise<void>;
  #rejectReady?: (error: Error) => void;
  endpoint = "";
  token?: string;
  async open(options: {
    endpoint: string; token?: string;
    check(message: CodexWireMessage): void|Promise<void>;
    thread(thread: any,result?:any): Promise<void>;
    list(result: any): any;
  }) {
    this.#directory = await mkdtemp(path.join(os.tmpdir(), "hetu-codex-terminal-"));
    const server = http.createServer(); this.#server = server;
    const websockets = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024, perMessageDeflate: false }); this.#websockets = websockets;
    if (process.platform === "win32") this.token = randomBytes(32).toString("hex");
    server.on("upgrade", (request, socket, head) => {
      if (this.token && request.headers.authorization !== "Bearer " + this.token) { socket.destroy(); return; }
      websockets.handleUpgrade(request, socket, head, peer => websockets.emit("connection", peer));
    });
    let ready: () => void;
    this.#ready = new Promise((resolve, reject) => {
      ready = () => { this.#rejectReady = undefined; resolve(); };
      this.#rejectReady = reject;
    });
    // 原生客户端可能先回报失败，再由会话宿主等待；保留拒绝供原等待读取。
    void this.#ready.catch(() => {});
    websockets.on("connection", (downstream: WebSocket) => {
      const url = options.endpoint.startsWith("unix://") ? "ws+unix://" + options.endpoint.slice(7) + ":/" : options.endpoint;
      const upstream = new WebSocket(url, { maxPayload: 8 * 1024 * 1024, perMessageDeflate: false, ...(options.token ? { headers: { Authorization: "Bearer " + options.token } } : {}) });
      this.#peers.add(downstream); this.#peers.add(upstream);
      const pending = new Map<number | string, string>();
      const internal = new Map<string,{resolve(value:any):void;reject(error:Error):void;timer:NodeJS.Timeout}>();
      let incoming = Promise.resolve(), outgoing = Promise.resolve();
      const connected = new Promise<void>((resolve, reject) => { upstream.once("open", resolve); upstream.once("error", reject); });
      const send = (peer: WebSocket, message: unknown) => { if (peer.readyState === WebSocket.OPEN) peer.send(JSON.stringify(message)); };
      const route={upstream,threads:new Set<string>(),request:(method:string,params:unknown)=>new Promise<any>((resolve,reject)=>{
        if(upstream.readyState!==WebSocket.OPEN){reject(Error("原终端观察连接已断开。"));return;}
        const id="hetu-tools-"+randomBytes(16).toString("hex"),timer=setTimeout(()=>{internal.delete(id);reject(Error("原终端订阅更新待核对。"));},20_000);
        internal.set(id,{resolve,reject,timer});send(upstream,{id,method,params});
      }),reject:()=>{for(const request of internal.values()){clearTimeout(request.timer);request.reject(Error("原终端观察连接已断开。"));}internal.clear();}};
      this.#routes.add(route);
      const fail = () => {
        this.#routes.delete(route);route.reject();
        this.#failReady(new Error("Codex终端连接已断开，请重新连接原会话。"));
        downstream.close(); upstream.close();
      };
      void connected.catch(fail);
      downstream.on("message", raw => {
        incoming = incoming.then(async () => {
          await connected;
          await this.#reconfiguration;
          const message = JSON.parse(raw.toString()) as CodexWireMessage;
          try { await options.check(message); }
          catch (error) { if(message.method && message.id!==undefined)send(downstream, { id: message.id, error: { code: -32602, message: (error as Error).message } });return; }
          if (message.method && message.id !== undefined) {
            pending.set(message.id, message.method);
          }
          send(upstream, message);
        }).catch(fail);
      });
      upstream.on("message", raw => {
        // 宿主重订阅的响应不交给TUI，也不等待正在入站的turn/start，避免互相等待。
        try{const message=JSON.parse(raw.toString()),request=internal.get(message.id);if(request){internal.delete(message.id);clearTimeout(request.timer);message.error?request.reject(Error("原终端订阅更新未完成。")):request.resolve(message.result);return;}}catch{}
        outgoing = outgoing.then(async () => {
          const message = JSON.parse(raw.toString()) as CodexWireMessage;
          const method = message.id === undefined || !("result" in message || "error" in message) ? undefined : pending.get(message.id);
          if (method) {
            pending.delete(message.id!);
            if (message.result && ["thread/start", "thread/resume", "thread/fork"].includes(method)) {
              try { await options.thread(message.result.thread,message.result); }
              catch (error) {
                this.#failReady(error as Error);
                send(downstream, { id: message.id, error: { code: -32603, message: (error as Error).message } }); return;
              }
              route.threads.add(message.result.thread.id);
              send(downstream, message); ready(); return;
            }
            if (message.error && ["thread/start", "thread/resume", "thread/fork"].includes(method))
              this.#failReady(new Error(message.error.message || "Codex拒绝恢复原线程。"));
            if (method === "thread/list" && message.result) message.result = options.list(message.result);
          }
          send(downstream, message);
        }).catch(fail);
      });
      downstream.on("close", () => { this.#peers.delete(downstream); fail(); });
      upstream.on("close", () => { this.#peers.delete(upstream); fail(); });
      downstream.on("error", fail); upstream.on("error", fail);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      if (process.platform === "win32") server.listen(0, "127.0.0.1", resolve);
      else server.listen(path.join(this.#directory!, "terminal.sock"), resolve);
    });
    this.endpoint = process.platform === "win32" ? "ws://127.0.0.1:" + (server.address() as { port: number }).port : "unix://" + path.join(this.#directory, "terminal.sock");
  }
  /** 空闲边界重订阅同一线程。原生客户端及未发送输入保持，不向它伪造请求响应。 */
  async reconfigure(thread:string,apply:()=>Promise<Record<string,unknown>>){
    if(this.#reconfiguration)throw Error("原工具更新仍在处理中。");
    const routes=[...this.#routes].filter(route=>route.threads.has(thread));
    const run=(async()=>{
      for(const route of routes){const result=await route.request("thread/unsubscribe",{threadId:thread});if(result.status!=="unsubscribed"&&result.status!=="notSubscribed")throw Error("原终端订阅状态无法核对。");}
      const params=await apply();
      for(const route of routes){const result=await route.request("thread/resume",params);if(result.thread?.id!==thread)throw Error("终端未恢复确切的原线程。");}
    })();this.#reconfiguration=run;
    try{await run;}finally{if(this.#reconfiguration===run)this.#reconfiguration=undefined;}
  }
  #failReady(error: Error) { this.#rejectReady?.(error); this.#rejectReady = undefined; }
  observes(thread: string) {
    return [...this.#routes].some(route => route.upstream.readyState === WebSocket.OPEN && route.threads.has(thread));
  }
  async ready() {
    let timer: NodeJS.Timeout | undefined;
    try { await Promise.race([this.#ready, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Codex终端尚未恢复确切线程，请查看终端后继续。")), 30_000); })]); }
    finally { clearTimeout(timer); }
  }
  async close() {
    this.#failReady(new Error("Codex终端连接已关闭。"));
    for (const peer of this.#peers) peer.terminate(); this.#peers.clear();
    for(const route of this.#routes)route.reject();this.#routes.clear();
    this.#websockets?.close();
    if (this.#server) await new Promise<void>(resolve => this.#server!.close(() => resolve()));
    this.#server = undefined;
    if (this.#directory) await rm(this.#directory, { recursive: true, force: true });
    this.#directory = undefined;
  }
}
