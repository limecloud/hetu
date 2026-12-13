import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, mkdir, mkdtemp, realpath, rm, unlink } from "node:fs/promises";
import path from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { CodexDesktopControl } from "./codex-desktop-control.ts";
import { CodexSession, type CodexSessionOptions } from "./codex-session.ts";
import { fixedRuntimeName, matchesPtyProof, ptyEndpointPath, ptyFrameLimit, ptyProof } from "./pty-host-protocol.ts";
import { preparePtyMachineRuntime, releasePtyMachineRuntime } from "./pty-machine-runtime.ts";
import { reclaimDesktopRuntimes, trackDesktopRuntime } from "./desktop-runtime-recovery.ts";
import { SessionLease } from "./session-lease.ts";
import { atomicJson, recordPath } from "./session-storage.ts";
import type { CrewMcpCall } from "./crew-mcp-caller.ts";
import { ExternalAgentSession } from "./external-agent-session.ts";

const externalMethods = new Set([
  "start","stop","rename","updateDraft","insertDraft","attachContext","removeContext","send","command","commandOperation",
  "attachmentRequest","requestExternal","portableRewind","respond","interrupt","recover","recoverDelivery","readTools","reportedSkillPage",
  "sendCrewTask","sendCrewNote","crewReceipt","stopCrewTask","releaseCrewResource","chatQueue",
] as const satisfies readonly (keyof ExternalAgentSession)[]);
export type ExternalDesktopMethod = typeof externalMethods extends Set<infer M> ? M : never;

const methods = new Set([
  "start", "snapshot", "terminalCheckpoint", "stop", "switchSurface", "terminalInput", "terminalResize", "terminalClear", "terminalReset",
  "updateDraft", "insertDraft", "pasteTerminalQuote", "sendTerminalShortcut", "attachContext", "removeContext", "send", "sendCrewTask", "sendCrewMessage", "readCrewTurn", "readCrewReport", "stopCrewTurn", "readCrewApprovals", "readCrewApprovalReasons", "answerCrewApproval", "interrupt", "respond",
  "rename", "recover", "models", "commands", "command", "commandOperation", "nativeHistory", "workerHistory", "workerInterrupt", "workerRequests", "workerRespond", "backgroundCommands", "stopBackgroundCommand",
  "prepareNativeImport", "selectModel", "fork", "forkOperation", "mcp", "mcpAction", "mcpLogin", "accountUsage", "accountReset",
  "readTerminalContinuation",
  "attachmentRequest", "login", "terminalRecovery", "sendQueued", "chatQueue",
  "releaseCrewResource",
] as const);
export type CodexDesktopMethod = typeof methods extends Set<infer Item> ? Item : never;
export type CodexDesktopLaunch = Omit<CodexSessionOptions, "emit" | "reserveRuntimeProcess"> & {machineRelay?:string};

export const codexDesktopIdentity = (options: Pick<CodexDesktopLaunch, "profile" | "work" | "id"> & {client?:string}) => ({
  profile: options.profile, record: recordPath(options.profile, options.work, options.id) + (options.client && options.client!=="codex"?":structured-desktop":":codex-desktop"),
});

export async function serveCodexDesktop(options: CodexDesktopLaunch) {
  const external=options.client!=="codex";
  const allowed:ReadonlySet<string>=external?externalMethods:methods;
  if(external&&(!options.id||options.launch?.client!==options.client||options.launch?.surface!=="gui"||options.launch.bot_context?.background_run))throw Error("结构化会话启动配置无效。");
  const identity = codexDesktopIdentity(options);
  const runtime=path.resolve(path.dirname(process.argv[1]),"../.."),name=path.basename(runtime);
  const lease = new SessionLease(identity.profile, identity.record);
  await lease.acquire();
  let runtimeRelease:{name:string;id:string}|undefined;
  const endpoint = ptyEndpointPath(identity);
  let machineRuntime: Awaited<ReturnType<typeof preparePtyMachineRuntime>> | undefined;
  let runtimeUse: Awaited<ReturnType<typeof trackDesktopRuntime>> | undefined;
  let crewRuntime: string | undefined;
  let crewMcp: CodexSessionOptions["crewMcp"];
  try {
    if(external&&process.platform!=="win32"&&fixedRuntimeName.test(name)&&path.dirname(runtime)===path.dirname(await realpath(options.profile)))
      runtimeRelease={name,id:randomBytes(32).toString("hex")};
    if (options.packagedTerminalRuntime && options.machineMcpBinary && options.machineDirectory) {
      await reclaimDesktopRuntimes(options.profile).catch(() => {});
      machineRuntime = await preparePtyMachineRuntime(options.packagedTerminalRuntime, options.profile, "codex");
      if (process.platform !== "win32") runtimeUse = await trackDesktopRuntime(machineRuntime.directory, "codex");
    }
    if (!external && options.work && !options.launch?.bot_context) {
      // App Server can spawn this helper again after the desktop bundle is replaced.
      let command: string, script: string;
      if (machineRuntime) {
        command = machineRuntime.machine.node;
        script = path.join(machineRuntime.directory, "app", "dist", "agent-crew-mcp.cjs");
      } else {
        const parent = path.dirname(endpoint);
        await mkdir(parent, { recursive: true, mode: 0o700 });
        crewRuntime = await mkdtemp(path.join(parent, "codex-crew-"));
        command = path.join(crewRuntime, path.basename(process.execPath));
        script = path.join(crewRuntime, "agent-crew-mcp.cjs");
        await copyFile(process.execPath, command, constants.COPYFILE_FICLONE);
        await copyFile(path.join(path.dirname(process.argv[1]), path.basename(script)), script, constants.COPYFILE_EXCL);
      }
      crewMcp = { command, args: [script, JSON.stringify(identity)] };
    }
  } catch (error) {
    try { await cleanRuntime(); }
    finally { await lease.release(); }
    throw error;
  }
  const secret = randomBytes(32).toString("hex");
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, maxPayload: ptyFrameLimit, perMessageDeflate: false });
  const session = external ? new ExternalAgentSession({...options,id:options.id!,launch:options.launch!,
    fixedMachineDirectory:machineRuntime?.directory,
    reserveRuntimeProcess:runtimeUse?.reserve,
    ...(machineRuntime?{machineMcpBinary:machineRuntime.machine.mcp,machineNodeBinary:machineRuntime.machine.node,machineRelay:machineRuntime.machine.relay}:{}),
    emit:event=>{
      control.emit(event);
      if(event.type==="snapshot"&&event.snapshot.state==="stopped"&&!control.currentOwner())releaseStoppedHost();
    },
  }) : new CodexSession({ ...options,
    ...(machineRuntime ? {
      fixedMachineDirectory: machineRuntime.directory,
      machineMcpBinary: machineRuntime.machine.mcp,
      machineNodeBinary: machineRuntime.machine.node,
      engineGuard: options.engineGuard && path.join(machineRuntime.directory, "app", "dist", "agent-engine-guard.mjs"),
    } : {}),
    reserveRuntimeProcess: runtimeUse?.reserve,
    crewMcp,
    emit: event => control.emit(event),
  });
  const control: CodexDesktopControl<WebSocket> = new CodexDesktopControl(session, (owner, event) => send(owner, { event }));
  const crewCalls = new Map<number, { owner: WebSocket; check(): void; accept(value: unknown): void; reject(error: Error): void }>();
  let crewSequence = 0;
  let published = false;
  let stopping: Promise<void> | undefined;

  async function cleanRuntime() {
    if (machineRuntime && (!runtimeUse || await runtimeUse.close()))
      await releasePtyMachineRuntime(options.profile, machineRuntime.name);
    if (crewRuntime) await rm(crewRuntime, { recursive: true, force: true, maxRetries: 5 });
  }

  function send(socket: WebSocket, frame: object) {
    if (socket.readyState !== WebSocket.OPEN) return;
    const contents = JSON.stringify(frame);
    if (socket.bufferedAmount + Buffer.byteLength(contents) > ptyFrameLimit) {
      socket.terminate();
      return;
    }
    socket.send(contents);
  }
  function shutdown(alreadyStopped = false) {
    return stopping ??= (async () => {
      if (!alreadyStopped) await session.stop();
      await cleanRuntime();
      if (machineRuntime) await reclaimDesktopRuntimes(options.profile).catch(() => {});
      if (published) await unlink(endpoint);
      await lease.release();
      for (const socket of server.clients) socket.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
      if(runtimeRelease)await atomicJson(path.join(runtime,"pty-released",runtimeRelease.id),true,true);
    })();
  }

  async function runCrew(call: CrewMcpCall, relay: WebSocket) {
    if(!(session instanceof CodexSession))throw Error("当前会话没有此协调入口。");
    const owner = control.currentOwner();
    if (!owner || !options.work || crewCalls.size >= 8) throw Error("原协调聊天暂不可用。");
    const { coordinator, turn_id, identity } = await session.claimCrewMcpCall(call);
    if (control.currentOwner() !== owner) throw Error("原协调聊天连接已变化。");
    const ticket = ++crewSequence;
    const check = () => {
      if (control.currentOwner() !== owner || relay.readyState !== WebSocket.OPEN)
        throw Error("原协调聊天连接已变化。");
      session.assertCrewMcpCaller(coordinator, turn_id, identity, call);
    };
    let timer: ReturnType<typeof setTimeout>;
    try {
      const value = await new Promise<unknown>((accept, reject) => {
        timer = setTimeout(() => reject(Error("原协调聊天回执待核对。")), 15_000);
        crewCalls.set(ticket, { owner, check, accept, reject });
        send(owner, { crew_call: ticket, coordinator, work: options.work, operation: call.operation });
      });
      check();
      return value;
    } finally { clearTimeout(timer!); crewCalls.delete(ticket); }
  }

  function releaseStoppedHost() {
    setImmediate(() => {
      if (control.unused && session.snapshot(false).state === "stopped")
        void shutdown(!(session instanceof ExternalAgentSession && session.holdsSessionLease)).catch(() => { process.exitCode = 1; });
    });
  }
  server.on("connection", socket => {
    let authenticated = false;
    let relayUsed = false;
    let count = 0;
    let guardSequence = 0;
    const guards = new Map<number, { resolve(): void; reject(error: Error): void }>();
    const timer = setTimeout(() => { if (!authenticated && !relayUsed) socket.terminate(); }, 5000);
    const release = () => {
      if (control.release(socket)) releaseStoppedHost();
    };
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      clearTimeout(timer);
      release();
      for (const guard of guards.values()) guard.reject(Error("原桌面检查已断开。"));
      for (const request of crewCalls.values())
        if (request.owner === socket) request.reject(Error("原协调聊天连接已变化。"));
      guards.clear();
    });
    socket.on("message", raw => {
      let frame: { id: number; type: string; nonce?: string; proof?: string; method?: CodexDesktopMethod|ExternalDesktopMethod;
        args?: { value?: unknown }[]; allowed?: boolean; call?: CrewMcpCall; ticket?: number; value?: unknown; error?: string };
      try {
        frame = JSON.parse(raw.toString());
        if (!Number.isSafeInteger(frame.id) || typeof frame.type !== "string" || count >= 32 && frame.type !== "checked" || stopping) throw Error();
      } catch { socket.terminate(); return; }
      count++;
      void handle().catch(error => send(socket, {
        id: frame.id, error: (error as Error).message,
        notSent: (error as { notSent?: boolean }).notSent === true,
      })).finally(() => { count--; });

      async function handle() {
        if (relayUsed) throw Error("此协调调用已处理。");
        if (frame.type === "crew_mcp") {
          const nonce = frame.nonce;
          if (authenticated || !frame.call || typeof nonce !== "string" || !/^[a-f0-9]{48}$/.test(nonce) ||
              !matchesPtyProof(frame.proof, ptyProof(secret, "crew-mcp", nonce))) throw Error("原协调聊天身份无法核对。");
          relayUsed = true;
          send(socket, { id: frame.id, result: await runCrew(frame.call, socket) });
          return;
        }
        if (frame.type === "attach") {
          const nonce = frame.nonce;
          if (authenticated || typeof nonce !== "string" || !/^[a-f0-9]{48}$/.test(nonce)
            || !matchesPtyProof(frame.proof, ptyProof(secret, "client", nonce))) throw Error("原会话宿主连接无法核对。");
          await control.acquire(socket, () => socket.readyState === WebSocket.OPEN, snapshot => {
            send(socket, { id: frame.id, result: snapshot, proof: ptyProof(secret, "host", nonce) });
            authenticated = true;
            clearTimeout(timer);
          });
          return;
        }
        if (!authenticated) throw Error("请先接入原会话。");
        if (frame.type === "crew_check") {
          const pending = frame.ticket === undefined ? undefined : crewCalls.get(frame.ticket);
          if (!pending || pending.owner !== socket) throw Error("原协调调用已结束。");
          pending.check();
          send(socket, { id: frame.id, result: true });
          return;
        }
        if (frame.type === "crew_result") {
          const pending = crewCalls.get(frame.id);
          if (!pending || pending.owner !== socket || control.currentOwner() !== socket) return;
          if (frame.error) pending.reject(Error(frame.error));
          else pending.accept(frame.value);
          return;
        }
        if (frame.type === "checked") {
          const continuation = guards.get(frame.id);
          if (!continuation) throw Error("原桌面检查已结束。");
          guards.delete(frame.id);
          if (frame.allowed === true) continuation.resolve();
          else continuation.reject(Error("原作品或窗格已变化，未交付旧请求。"));
          return;
        }
        if (frame.type === "detach") {
          release();
          authenticated = false;
          send(socket, { id: frame.id, result: null });
          socket.close();
          return;
        }
        if (frame.type !== "call" || !frame.method || !allowed.has(frame.method) || !Array.isArray(frame.args)
          || frame.args.length > 5 || frame.args.some(arg => !arg || typeof arg !== "object" || Array.isArray(arg))) throw Error("未知会话宿主动作。");
        const action = frame.method, args = frame.args.map(arg => arg.value);
        const result = await control.run(socket, check => {
          const checkDesktop = async () => {
            check();
            await new Promise<void>((resolve, reject) => {
              const guard = ++guardSequence;
              guards.set(guard, { resolve, reject });
              send(socket, { request: frame.id, guard });
            });
            check();
          };
          if(session instanceof ExternalAgentSession){
            const method=action as ExternalDesktopMethod;
            switch(method){
              case "insertDraft": case "portableRewind": case "chatQueue": case "sendCrewTask": case "releaseCrewResource":
                args.splice(1,args.length,checkDesktop);break;
              case "attachContext": args[2]=checkDesktop;break;
              case "sendCrewNote": case "stopCrewTask": args[3]=checkDesktop;break;
              case "send": args[2]={...(args[2] as object),dispatch_guard:checkDesktop};break;
            }
            return (session[method] as (...values:unknown[])=>unknown).apply(session,args);
          }
          const method=action as CodexDesktopMethod;
          if (method === "insertDraft") return session.insertDraft(args[0] as string, checkDesktop);
          if (method === "readTerminalContinuation") return session.readTerminalContinuation(args[0] as Parameters<CodexSession["readTerminalContinuation"]>[0], checkDesktop);
          if (method === "pasteTerminalQuote") return session.pasteTerminalQuote(args[0] as string, args[1] as Parameters<CodexSession["pasteTerminalQuote"]>[1], checkDesktop);
          if (method === "sendTerminalShortcut") return session.sendTerminalShortcut(args[0] as Parameters<CodexSession["sendTerminalShortcut"]>[0], checkDesktop);
          if (method === "terminalClear" || method === "terminalReset") return session[method](args[0] as number, checkDesktop);
          if (method === "accountReset") return session.accountReset(args[0] as Parameters<CodexSession["accountReset"]>[0], checkDesktop);
          if (method === "workerHistory") return session.workerHistory(args[0] as Parameters<CodexSession["workerHistory"]>[0], check);
          if (method === "workerInterrupt") return session.workerInterrupt(args[0] as Parameters<CodexSession["workerInterrupt"]>[0], checkDesktop);
          if (method === "workerRequests") return session.workerRequests(args[0] as Parameters<CodexSession["workerRequests"]>[0], check);
          if (method === "workerRespond") return session.workerRespond(args[0] as Parameters<CodexSession["workerRespond"]>[0], checkDesktop);
          if (method === "backgroundCommands") return session.backgroundCommands(args[0] as Parameters<CodexSession["backgroundCommands"]>[0], check);
          if (method === "stopBackgroundCommand") return session.stopBackgroundCommand(args[0] as Parameters<CodexSession["stopBackgroundCommand"]>[0], checkDesktop, args[1] === true);
          if (method === "sendCrewTask") return session.sendCrewTask(args[0] as Parameters<CodexSession["sendCrewTask"]>[0],checkDesktop);
          if (method === "sendCrewMessage") return session.sendCrewMessage(args[0] as Parameters<CodexSession["sendCrewMessage"]>[0], checkDesktop);
          if (method === "chatQueue") {
            return session.chatQueue(args[0] as Parameters<CodexSession["chatQueue"]>[0],checkDesktop);
          }
          if (method === "sendQueued") {
            return session.sendQueued(args as Parameters<CodexSession["send"]>,checkDesktop);
          }
          if (method === "stopCrewTurn") return session.stopCrewTurn(args[0] as Parameters<CodexSession["stopCrewTurn"]>[0],checkDesktop);
          if (method === "releaseCrewResource") return session.releaseCrewResource(args[0] as Parameters<CodexSession["releaseCrewResource"]>[0], checkDesktop);
          if (method === "answerCrewApproval") return session.answerCrewApproval(args[0] as Parameters<CodexSession["answerCrewApproval"]>[0], checkDesktop);
          if (method === "attachContext") {
            const [reference, expected] = args as Parameters<CodexSession["attachContext"]>;
            return session.attachContext(reference, expected, checkDesktop);
          }
          return (session[method] as (...values: unknown[]) => unknown).apply(session, args);
        }).finally(()=>{
          if(external)control.emit({type:"snapshot",snapshot:session.snapshot()});
          if(!control.currentOwner())releaseStoppedHost();
        });
        send(socket, { id: frame.id, result: result ?? null });
      }
    });
  });

  try {
    await new Promise<void>((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
    const address = server.address();
    if (!address || typeof address === "string") throw Error("会话宿主无法监听。");
    await atomicJson(endpoint, { version: 1, hostPid: process.pid, hostStart: lease.hostStart, port: address.port, secret, runtimeRelease }, true);
    published = true;
    process.once("SIGTERM", () => { void shutdown().catch(() => { process.exitCode = 1; }); });
  } catch (error) {
    await shutdown();
    throw error;
  }
}

export async function startCodexDesktopWorker() {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 128 * 1024) throw Error("会话启动配置超过大小限制。");
    chunks.push(chunk);
  }
  await serveCodexDesktop(JSON.parse(Buffer.concat(chunks).toString("utf8")));
}

if (process.argv[2] === "--codex-desktop-host") {
  void startCodexDesktopWorker().catch(() => { process.exitCode = 1; });
}
