import { execFile, spawn, fork, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import {StringDecoder} from "node:string_decoder";
import {codexHttpStatus,type CodexHttpStatus} from "./codex-http-status.ts";
import type { ReserveRuntimeProcess } from "./desktop-runtime-recovery.ts";

export async function readCodexModels(rpc:Pick<CodexRpc,"request">){
  const data:Record<string,any>[]=[],seen=new Set<string>();
  let cursor:string|undefined;
  for(let page=0;page<64;page++){
    const result=await rpc.request("model/list",{includeHidden:false,...(cursor?{cursor}:{})});
    if(!Array.isArray(result?.data))throw Error("模型目录格式无效。");
    if(data.length+result.data.length>500)throw Error("模型目录超过核对预算，原配置保持。");
    if(result.data.some((row:unknown)=>!row||typeof row!=="object"||Array.isArray(row)))throw Error("模型条目格式无效。");
    data.push(...result.data);
    const next=result.nextCursor;
    if(next==null||next==="")return {data,nextCursor:null};
    if(typeof next!=="string"||seen.has(next))throw Error("模型目录分页游标异常。");
    seen.add(next);cursor=next;
  }
  throw Error("模型目录分页超过核对预算，原配置保持。");
}

export class CodexRpcError extends Error {
  delivery: "not_sent" | "rejected" | "unknown";
  code?:number;
  constructor(message: string, delivery: "not_sent" | "rejected" | "unknown",code?:number) { super(message); this.delivery = delivery;this.code=code; }
}
export type CodexWireMessage = { id?: string | number; method?: string; params?: any; result?: any; error?: { message?: string;code?:number } };
export type CodexRpcOptions = {
  binary: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv;
  transport?: "socket" | "stdio"; timeout?: number;
  message: (value: CodexWireMessage) => void; disconnected: (reason: string) => void;
  guardian?: {node:string;script:string}; spawned?: (pid:number)=>Promise<void>;
  reserveRuntimeProcess?: ReserveRuntimeProcess;
  httpStatus?:(status:CodexHttpStatus)=>void;
  outgoing?:(value:CodexWireMessage)=>CodexWireMessage;
};
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
const reconnectDelays = [1000, 3000];
class HandshakeTimeout extends Error {}

/** 仅负责Codex传输与受管进程，不推断轮次或作品执行结果。 */
export class CodexRpc {
  #child?: ChildProcessWithoutNullStreams;
  #socket?: WebSocket;
  #connecting?: WebSocket;
  #recovery?: Promise<void>;
  #pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  #next = 0;
  #parts: Buffer[] = [];
  #size = 0;
  #discardLine = false;
  #closed = false;
  #lastError?: string;
  #directory?: string;
  #endpoint?: string;
  #token?: string;
  #exit?: Promise<void>;
  private options: CodexRpcOptions;
  constructor(options: CodexRpcOptions) { this.options = options; }
  get endpoint() { return this.#endpoint; }
  get pid() { return this.#child?.pid; }
  get running() { return !!this.#child?.pid && this.#child.exitCode === null && this.#child.signalCode === null; }
  get token() { return this.#token; }
  get connected() { return !this.#closed && !!this.#child && (this.options.transport === "stdio" || this.#socket?.readyState === WebSocket.OPEN); }
  async waitForExit(milliseconds:number){
    if(!this.running)return true;
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{await Promise.race([this.#exit,new Promise(resolve=>{timer=setTimeout(resolve,milliseconds);})]);return !this.running;}
    finally{if(timer)clearTimeout(timer);}
  }

  async open(): Promise<void> {
    const args = [...this.options.args];
    if (this.options.transport !== "stdio") {
      this.#directory = await mkdtemp(path.join(os.tmpdir(), "hetu-codex-"));
      if (process.platform === "win32") {
        const port = await new Promise<number>((resolve, reject) => {
          const server = net.createServer(); server.once("error", reject);
          server.listen(0, "127.0.0.1", () => { const value = server.address() as net.AddressInfo; server.close(error => error ? reject(error) : resolve(value.port)); });
        });
        this.#endpoint = `ws://127.0.0.1:${port}`;
        this.#token = randomBytes(32).toString("hex");
        const tokenPath = path.join(this.#directory, "transport-token");
        await writeFile(tokenPath, this.#token, { mode: 0o600 });
        args.push("--ws-auth", "capability-token", "--ws-token-file", tokenPath);
      } else this.#endpoint = "unix://" + path.join(this.#directory, "rpc.sock");
      args.push("--listen", this.#endpoint);
    }
    const guardian=this.options.guardian;
    const env=this.options.httpStatus?{...this.options.env,RUST_LOG:[this.options.env.RUST_LOG??"warn","codex_http_client::client=debug"].filter(Boolean).join(",")}:this.options.env;
    const recordGroup = await this.options.reserveRuntimeProcess?.();
    let child: ChildProcessWithoutNullStreams;
    try {
      child = (guardian?fork(guardian.script,[this.options.binary,...args],{execPath:guardian.node,execArgv:[],cwd:this.options.cwd,env,stdio:["pipe","pipe","pipe","ipc"],windowsHide:true,detached:process.platform!=="win32"}):spawn(this.options.binary, args, { cwd: this.options.cwd, env, stdio: "pipe", windowsHide: true, shell: false, detached: process.platform !== "win32" })) as ChildProcessWithoutNullStreams;
    } catch (error) {
      await recordGroup?.(undefined);
      throw error;
    }
    this.#child = child;
    this.#exit = new Promise(resolve => child.once("exit", () => resolve()));
    child.once("error", error => this.#disconnect(error.message));
    child.once("exit", (code, signal) => this.#disconnect(`Codex进程已退出（${code ?? signal ?? "未知"}）。`));
    const decoder=new StringDecoder("utf8");let diagnostic="",cut=false;
    child.stderr.on("data",(chunk:Buffer)=>{
      if(!this.options.httpStatus||this.#closed)return;
      for(const segment of decoder.write(chunk).split(/(?<=\n)/)){
        diagnostic+=segment;
        if(diagnostic.length>8192){diagnostic=diagnostic.slice(0,8192);cut=true;}
        if(segment.endsWith("\n")){
          const status=cut?undefined:codexHttpStatus(diagnostic);
          diagnostic="";cut=false;if(status)this.options.httpStatus(status);
        }
      }
    });
    child.stdin.on("error", error => this.#disconnect(error.message));
    child.stdout.on("data", (chunk: Buffer) => {
      if (this.options.transport !== "stdio" || this.#closed) return;
      let start = 0;
      while (start < chunk.length && !this.#closed) {
        const end = chunk.indexOf(10, start);
        const part = chunk.subarray(start, end < 0 ? chunk.length : end);
        if (!this.#discardLine) {
          this.#parts.push(part);
          this.#size += part.length;
          if (this.#size > MAX_MESSAGE_BYTES) {
            this.#discardLine = true;
            this.#rejectOversizedReply(Buffer.concat(this.#parts, 512).toString("utf8"));
          } else if (end < 0) return;
          else if (this.#size) this.#receive((this.#parts.length === 1 ? part : Buffer.concat(this.#parts)).toString("utf8"));
          this.#parts = [];
          this.#size = 0;
        }
        if (end < 0) return;
        this.#discardLine = false;
        start = end + 1;
      }
    });
    await recordGroup?.(child.pid);
    if(!child.pid)throw new CodexRpcError("无法启动受管Codex执行端。","not_sent");
    await this.options.spawned?.(child.pid);
    if(guardian)await new Promise<void>((resolve,reject)=>child.send({type:"start"},error=>error?reject(error):resolve()));
    if (this.options.transport === "stdio") return;
    const deadline = Date.now() + (this.options.timeout ?? 30_000);
    while (!this.#closed && Date.now() < deadline) {
      try { await this.#connect(); return; }
      catch { if (!this.#closed) await new Promise(resolve => setTimeout(resolve, 100)); }
    }
    throw new CodexRpcError(this.#lastError ?? "无法连接受管Codex服务，请核对安装版是否支持App Server与remote模式。", "not_sent");
  }

  reconnect() {
    return this.#recovery ??= this.#restoreSocket().finally(() => { this.#recovery = undefined; });
  }

  async #restoreSocket() {
    if (!this.running || this.options.transport === "stdio") throw new Error("原服务已退出，无法仅恢复观察连接。");
    if (this.connected) return;
    const original = this.#child;
    const previous = this.#socket;
    this.#socket = undefined;
    previous?.terminate();
    this.#closed = false;
    for (let attempt = 0; ; attempt++) {
      if (this.#closed || !this.running || this.#child !== original) throw Error("原Codex观察连接已停止恢复。");
      try { await this.#connect(); return; }
      catch (error) {
        if (!(error instanceof HandshakeTimeout) || attempt >= reconnectDelays.length || this.#closed) {
          this.#closed = true;
          throw new Error("Codex观察连接尚未恢复："+(error as Error).message);
        }
        await Promise.race([this.#exit, new Promise(resolve => setTimeout(resolve, reconnectDelays[attempt]))]);
      }
    }
  }

  async #connect() {
    const endpoint = this.#endpoint!;
    const url = endpoint.startsWith("unix://") ? "ws+unix://" + endpoint.slice(7) + ":/" : endpoint;
    const socket = new WebSocket(url, { maxPayload: MAX_MESSAGE_BYTES, perMessageDeflate: false, ...(this.#token ? { headers: { Authorization: "Bearer " + this.#token } } : {}) });
    this.#connecting = socket;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { reject(new HandshakeTimeout("握手超时。")); socket.terminate(); }, 1000);
        socket.once("open", () => { clearTimeout(timer); resolve(); });
        socket.once("error", error => { clearTimeout(timer); reject(error); });
      });
    } finally { this.#connecting = undefined; }
    if (this.#closed || !this.running) { socket.terminate(); throw Error("原Codex服务已关闭。"); }
    this.#socket = socket;
    socket.on("message", value => { if (socket === this.#socket) this.#receive(value.toString()); });
    socket.on("close", () => { if (socket === this.#socket) this.#disconnect("Codex连接中断，待核对原线程和原操作。"); });
    socket.on("error", error => { if (socket === this.#socket) this.#disconnect(error.message); });
  }

  request(method: string, params: unknown, onWritten?: () => void): Promise<any> {
    if (!this.connected) return Promise.reject(new CodexRpcError("Codex连接不可用，尚未发送。", "not_sent"));
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.#pending.delete(id); reject(new CodexRpcError("Codex请求超时，结果待核对；请查询原线程。", "unknown")); }, this.options.timeout ?? 30_000);
      this.#pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }, onWritten); }
      catch (error) { clearTimeout(timer); this.#pending.delete(id); reject(new CodexRpcError((error as Error).message, "not_sent")); }
    });
  }

  write(value: unknown, onWritten?: () => void): void {
    if (!this.connected) throw new CodexRpcError("Codex连接已关闭。", "not_sent");
    const outgoing=this.options.outgoing&&value&&typeof value==="object"&&!Array.isArray(value)?this.options.outgoing(value as CodexWireMessage):value;
    const bytes = JSON.stringify(outgoing);
    if (Buffer.byteLength(bytes) > MAX_MESSAGE_BYTES) throw new CodexRpcError("消息超过传输预算。", "not_sent");
    const socket = this.#socket;
    const written = (error?: Error | null) => {
      if (socket !== this.#socket || this.#closed) return;
      if (error) this.#disconnect(error.message); else onWritten?.();
    };
    if (this.options.transport === "stdio") this.#child!.stdin.write(bytes + "\n", written);
    else this.#socket!.send(bytes, written);
  }

  #rejectOversizedReply(prefix: string) {
    // 仅识别顶层回执头，不能用通知正文中的 id 匹配等待请求。
    const header = /^\s*\{\s*(?:"jsonrpc"\s*:\s*"2\.0"\s*,\s*)?"id"\s*:\s*([1-9]\d*)\s*,\s*"(?:result|error)"\s*:/.exec(prefix);
    const id = Number(header?.[1]);
    if (!Number.isSafeInteger(id) || id > this.#next) {
      this.#disconnect("Codex消息超过传输预算。");
      return;
    }
    const pending = this.#pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pending.delete(id);
    pending.reject(new CodexRpcError("Codex回执超过传输预算，请核对原操作。", "unknown"));
  }

  #receive(text: string) {
    if (this.#closed) return;
    try {
      const value = JSON.parse(text) as CodexWireMessage;
      if (value.id !== undefined && ("result" in value || "error" in value)) {
        const pending = this.#pending.get(value.id as number);
        if (!pending) return;
        clearTimeout(pending.timer); this.#pending.delete(value.id as number);
        if (value.error) pending.reject(new CodexRpcError(value.error.message || "Codex拒绝了请求。", "rejected",value.error.code));
        else pending.resolve(value.result);
      } else this.options.message(value);
    } catch { this.#disconnect("Codex返回了无效的协议消息，已保留原会话。"); }
  }
  #disconnect(reason: string) {
    if (this.#closed) return;
    this.#closed = true; this.#lastError=reason;
    this.#connecting?.terminate();
    for (const request of this.#pending.values()) { clearTimeout(request.timer); request.reject(new CodexRpcError(reason, "unknown")); }
    this.#pending.clear(); this.options.disconnected(reason);
  }
  async close(): Promise<void> {
    const child = this.#child;
    this.#disconnect("Codex受管服务已关闭，未完成的请求保留待核对。");
    const socket=this.#socket;
    // 先完成关闭握手，让已发送的拒绝答复先于进程终止送达；超时仍回收原执行端。
    if(socket&&(socket.readyState===WebSocket.OPEN||socket.readyState===WebSocket.CLOSING)){
      await new Promise<void>(resolve=>{
        const timer=setTimeout(()=>{socket.terminate();finish();},1000);
        const finish=()=>{clearTimeout(timer);socket.removeListener("close",finish);resolve();};
        socket.once("close",finish);socket.close();
      });
    }else socket?.terminate();
    if (child?.pid) {
      if (process.platform === "win32") {
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>((resolve,reject)=>execFile("taskkill",["/PID",String(child.pid),"/T","/F"],{windowsHide:true},error=>error?reject(new Error("Codex进程树退出仍待核对。")):resolve()));
          await this.#exit;
        }
      } else {
        const active = () => { try { process.kill(-child.pid!,0);return true; } catch(error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; } };
        const kill = (signal: NodeJS.Signals) => { try { process.kill(-child.pid!,signal); } catch(error) { if((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; } };
        const until = async(milliseconds:number) => { const deadline=Date.now()+milliseconds;while(active() && Date.now()<deadline) await new Promise(resolve=>setTimeout(resolve,25));return !active(); };
        if(active()) { kill("SIGTERM");if(!await until(1500)) { kill("SIGKILL");if(!await until(3000)) throw new Error("无法确认Codex受管进程组退出，已保留会话占用。"); } }
      }
    }
    this.#child = undefined;
    if (this.#directory) await rm(this.#directory, { recursive: true, force: true });
  }
}
