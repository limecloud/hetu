import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { originalProcessAlive, pidAlive } from "./process-identity.ts";
export { pidAlive };
import type { TerminalCheckpoint } from "../../shared/terminal-checkpoint.ts";
import type { TerminalObservation } from "../../shared/terminal-observation.ts";
import type { TerminalReplaySize } from "../../shared/terminal-replay.ts";
import { validClaudeResume, type ClaudeCrewSpec, type ClaudeCrewContinuation } from "./claude-crew-receipts.ts";
import type { CrewNote, CrewResourceReceipt } from "../../shared/crew.ts";
import type { WorkRef } from "@hetu/plugin-sdk";
import type { AgentBotContext, GeminiTerminalActivity } from "../../agent-session-contract.ts";
import type { ClaudeTerminalLaunch } from "./claude-terminal-attention.ts";
import type { GeminiTerminalLaunch } from "./gemini-terminal-session.ts";
import type { PiTerminalLaunch } from "./pi-terminal-session.ts";

export {ptyReplayLimit} from "../../shared/terminal-replay.ts";
export const ptyFrameLimit = 12 * 1024 * 1024;

export type PtyHostIdentity = { profile: string; record: string };
export type ClaudeCrewResume = { id: string; dispatch_id: string };
export type PtyHookRuntime = { node: string; script: string };
export type PtyLaunch = { binary: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; claudeCrew?: ClaudeCrewSpec;
  machineRuntime?: string;
  observeGemini?: boolean;
  claudeTerminal?: ClaudeTerminalLaunch; geminiTerminal?: GeminiTerminalLaunch;
  piTerminal?: PiTerminalLaunch;
  openCodeRoute?: string;
  claudeResume?: ClaudeCrewResume; crewWork?: WorkRef;
  claudeBotSkills?: { directory: string; context: AgentBotContext; work?: WorkRef } };
export type PtyHostLaunch = PtyHostIdentity & { launch: PtyLaunch };
const runtimeUuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
export const fixedRuntimeName = new RegExp("^runtime-" + runtimeUuid + "$");
const stagingRuntimeName = new RegExp("^staging-([1-9][0-9]{0,9})-" + runtimeUuid + "$");
export function stagingRuntimePid(name: string) {
  const pid = Number(stagingRuntimeName.exec(name)?.[1]);
  return pid >= 2 && pid <= 0x7fffffff ? pid : undefined;
}
export const terminalReleaseId = /^[a-f0-9]{64}$/;
export type PtyEndpoint = { version: 1; hostPid: number; enginePid?: number; port: number; secret: string; resume_id?: string; resume_ready?: true;
  hostStart?: string; engineStart?: string;
  runtimeRelease?: {name: string; id: string} };
export type TerminalPermission = { id: string; firstSeen: number };
export type PtyView = {
  replay: string;
  replaySizes?: TerminalReplaySize[];
  sequence: number;
  outputEnd: number;
  clearSequence?: number;
  checkpoint?: TerminalCheckpoint;
  geminiActivity?: GeminiTerminalActivity;
  geminiActivityId?: string;
  geminiPermission?: TerminalPermission;
  observation?: TerminalObservation;
};

export type PtyRequest =
  | { type: "attach"; nonce: string; proof: string }
  | { type: "claude_inbox"; nonce: string; proof: string; message_id?: string; before?: string }
  | { type: "write"; data: string }
  | { type: "claude_quote" | "claude_shortcut" | "gemini_quote" | "gemini_shortcut" | "pi_quote" | "pi_shortcut" | "opencode_quote" | "opencode_shortcut"; thread: string; text: string }
  | { type: "gemini_interrupt"; activityId: string }
  | { type: "crew_ready"; runtime: string; predecessor: string }
  | { type: "crew_stage"; runtime: string; text: string; continuation?: ClaudeCrewContinuation }
  | { type: "crew_submit"; runtime: string; dispatch_id?: string }
  | { type: "crew_close"; runtime: string; turn: string; stopRunning: boolean; dispatch_id?: string; idle_since?: number }
  | { type: "resize"; cols: number; rows: number }
  | { type: "read" | "detach" | "stop" | "clear" | "reset_input_modes" | "terminal_shortcut_ready" };

export type PtyReply =
  | { type: "attached"; proof: string; view: PtyView }
  | { type: "claude_inbox"; proof: string; messages: CrewNote[]; next_before: string | null }
  | { type: "view"; view: PtyView }
  | { type: "resized"; sizes?: TerminalReplaySize[] }
  | { type: "ok" }
  | { type: "terminal_shortcut_ready"; ready: boolean }
  | { type: "crew_stage"; state: "waiting" | "pasted" | "submitted" | "unknown" }
  | { type: "crew_ready"; ready: boolean }
  | { type: "crew_closed"; receipt: CrewResourceReceipt }
  | { type: "error"; message: string; notSent?: true };

export type PtyHostFrame =
  | { id: number; reply: PtyReply }
  | { type: "data"; sequence: number; outputEnd: number; data: string; bell?: true; cleared?: true; geminiActivity?: GeminiTerminalActivity; geminiActivityId?: string; geminiPermission?: TerminalPermission; observation?: TerminalObservation }
  | { type: "exit" }
  | { type: "crew_receipt"; mail?: true };

export function ptyEndpointPath({ profile, record }: PtyHostIdentity) {
  return path.join(profile, "agent-sessions", "pty-hosts", createHash("sha256").update(record).digest("hex") + ".json");
}

export async function readPtyEndpoint(identity: PtyHostIdentity): Promise<PtyEndpoint | undefined> {
  const file = ptyEndpointPath(identity);
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || stat.size > 4096 || (process.platform !== "win32" && (stat.mode & 0o077) !== 0)) throw Error();
    const value = JSON.parse(await readFile(file, "utf8"));
    if (value.version !== 1 || !Number.isSafeInteger(value.hostPid) || value.hostPid < 1
      || value.enginePid !== undefined && (!Number.isSafeInteger(value.enginePid) || value.enginePid < 1)
      || value.resume_id !== undefined && !validClaudeResume(value.resume_id)
      || value.resume_ready !== undefined && (value.resume_ready !== true || !value.resume_id || !value.enginePid)
      || value.runtimeRelease !== undefined && (!value.runtimeRelease ||
        typeof value.runtimeRelease.name !== "string" || !fixedRuntimeName.test(value.runtimeRelease.name) ||
        typeof value.runtimeRelease.id !== "string" || !terminalReleaseId.test(value.runtimeRelease.id))
      || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535
      || typeof value.secret !== "string" || !/^[a-f0-9]{64}$/.test(value.secret)) throw Error();
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw Error("终端宿主记录无法核对，已保留原会话。");
  }
}

export async function ptyEndpointActive(endpoint: PtyEndpoint) {
  if (await originalProcessAlive(endpoint.hostPid, endpoint.hostStart)) return true;
  if (!endpoint.enginePid || await originalProcessAlive(endpoint.enginePid, endpoint.engineStart) ||
      process.platform !== "win32" && pidAlive(-endpoint.enginePid)) {
    throw Error("原终端进程状态仍待核对，未启动替代终端。");
  }
  return false;
}

export function originalChildExited(pid: number) {
  return Number.isSafeInteger(pid) && pid > 1 && pid <= 0x7fffffff && !pidAlive(pid) &&
    (process.platform === "win32" || !pidAlive(-pid));
}

export function ptyProof(secret: string, side: "client" | "host" | "crew-mcp", nonce: string) {
  return createHmac("sha256", secret).update(side).update(nonce).digest("hex");
}

export function matchesPtyProof(value: unknown, expected: string) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value)
    && timingSafeEqual(Buffer.from(value), Buffer.from(expected));
}
