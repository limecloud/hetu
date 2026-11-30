import { mkdir, readFile, rename, writeFile, unlink, readdir } from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import path from "node:path";
import type { WorkRef } from "@hetu/plugin-sdk";
import {externalProviders} from "../../shared/external-ai.ts";
import type { SessionSnapshot } from "../../agent-session-contract.ts";
import { agentSessionPersistPath } from "./context.ts";
import {validateContextRefs} from "../../agent-context.ts";
import {validIdentityBinding,type CodexIdentityBinding} from "./codex-identity.ts";
import {validExternalStorageBinding} from "../../shared/external-storage-binding.ts";
import {validBotContext} from "./bot-context.ts";
import {validateSkillRefs} from "../../shared/agent-skills.ts";
import {validateCodexConversationState,type CodexCommandOperation,type CodexContextArchive} from "./codex-conversation-commands.ts";
import {readCodexGoal} from "../../shared/codex-goal.ts";
import {validateForkRecords,type CodexForkOperation} from "./codex-fork.ts";
import {validNativeOrigin} from "../../shared/agent-native-history.ts";
import {validateBotPermission} from "../../shared/agent-permissions.ts";
export {validateContextRefs} from "../../agent-context.ts";

export type ThreadProjection = Pick<SessionSnapshot, "title" | "original_title" | "messages" | "tools" | "draft" | "gui_draft" | "tui_draft" | "gui_skill_refs" | "context_refs" | "model" | "model_provider" | "reasoning_effort" | "service_tier"|"thread_goal"|"native_origin">;
export type CodexRecord = Pick<SessionSnapshot, "session_id" | "title" | "original_title" | "work_ref" | "surface" | "thread_id" | "messages" | "tools" | "updated_at" | "draft" | "gui_draft" | "tui_draft" | "gui_skill_refs" | "draft_version" | "context_refs" | "model" | "model_provider" | "reasoning_effort" | "service_tier"|"bot_context"|"background_failure"|"background_deadline_ms"|"conversation_cleared"|"thread_goal"|"goal_stop_pending"|"forked_from"|"native_origin"> & { schema_version: 1; client?:string; cwd: string; input_generation?:number;request_generation?:number;engine_identity?:CodexIdentityBinding;threads?: Record<string, ThreadProjection>;command_operations?:CodexCommandOperation[];context_archives?:CodexContextArchive[];fork_operations?:CodexForkOperation[] };
function sameWork(a?: WorkRef, b?: WorkRef) { return !a && !b || !!a && !!b && a.workspace_id === b.workspace_id && a.kind === b.kind && a.object_id === b.object_id; }
export function defaultSessionId(work?: WorkRef) {
  return "codex-" + createHash("sha256").update(JSON.stringify(work ?? "library")).digest("hex").slice(0, 24);
}
export function recordPath(profile: string, work?: WorkRef, id = defaultSessionId(work)) {
  if (!/^(codex|terminal)-[a-zA-Z0-9-]{16,64}$/.test(id)) throw new Error("会话身份格式无效。");
  return id === defaultSessionId(work) && work ? agentSessionPersistPath(profile, work) : path.join(profile, "agent-sessions", id + ".json");
}
export async function atomicJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + "." + randomUUID() + ".tmp";
  try { await writeFile(temporary, JSON.stringify(value) + "\n", { mode: 0o600, flag: "wx" }); await rename(temporary, file); }
  finally { await unlink(temporary).catch(error => { if (error.code !== "ENOENT") throw error; }); }
}
export async function loadRecord(file: string, work: WorkRef | undefined, cwd: string): Promise<CodexRecord | undefined> {
  let value: any;
  try { value = JSON.parse(await readFile(file, "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw new Error("本机会话记录无法读取，已保留原文件，请检查后恢复。"); }
  if (value.cwd !== cwd || !sameWork(value.work_ref, work) || !Array.isArray(value.messages)
    || value.client!==undefined&&value.client!=="shell"&&!externalProviders.some(provider=>provider.id===value.client)
    || value.draft_version!==undefined&&(!Number.isSafeInteger(value.draft_version)||value.draft_version<0)
    || ["input_generation","request_generation"].some(key=>value[key]!==undefined&&(!Number.isSafeInteger(value[key])||value[key]<0))
    || value.engine_identity!==undefined&&!validIdentityBinding(value.engine_identity)
    || value.storage_binding!==undefined&&!validExternalStorageBinding(value.storage_binding,value.client)
    || value.bot_context!==undefined&&!validBotContext(value.bot_context)
    || value.bot_context?.background_run!==undefined&&((value.client??"codex")!=="codex"||value.surface!=="gui")
    || value.background_failure!==undefined&&(!value.bot_context?.background_run||typeof value.background_failure!=="string"||!value.background_failure||value.background_failure.length>2000)
    || value.background_deadline_ms!==undefined&&(!value.bot_context?.background_run||!Number.isSafeInteger(value.background_deadline_ms)||value.background_deadline_ms<=0)
    || (value.surface!==undefined && !["gui","tui"].includes(value.surface))
    || ["draft","gui_draft","tui_draft"].some(key=>value[key]!==undefined && (typeof value[key]!=="string" || value[key].length>512_000))
    || value.messages.some((message: any) => !message || !["user", "assistant", "system"].includes(message.role) || typeof message.text !== "string")
    || (value.thread_id !== undefined && typeof value.thread_id !== "string") || (value.schema_version !== undefined && value.schema_version !== 1)
    || (value.threads !== undefined && (!value.threads || Array.isArray(value.threads) || typeof value.threads !== "object" || Object.entries(value.threads).some(([id, projection]: [string, any]) => !id || !projection || !Array.isArray(projection.messages)))))
    throw new Error("本机会话记录与当前范围不一致，已保留原记录，未新建替代线程。");
  try{
    validateCodexConversationState(value);
    validateForkRecords(value);
    validateBotPermission(value.client??"codex",value.bot_context?.permission_mode);
    if(value.native_origin!==undefined&&!validNativeOrigin(value.native_origin,value.thread_id))throw Error("原生历史来源无效。");
    for(const [id,projection] of Object.entries(value.threads??{}) as [string,ThreadProjection][])if(projection.native_origin!==undefined&&!validNativeOrigin(projection.native_origin,id))throw Error("原生历史投影来源无效。");
    if(value.conversation_cleared!==undefined&&typeof value.conversation_cleared!=="boolean")throw Error("上下文状态无效。");
    if(value.goal_stop_pending!==undefined&&typeof value.goal_stop_pending!=="boolean")throw Error("原目标停止状态无效。");
    if(value.thread_goal!==undefined)readCodexGoal(value.thread_goal,value.thread_id);
    for(const [id,projection] of Object.entries(value.threads??{}) as [string,ThreadProjection][])if(projection.thread_goal!==undefined)readCodexGoal(projection.thread_goal,id);
    for(const archive of value.context_archives??[]){
      if(archive.projection.native_origin!==undefined&&!validNativeOrigin(archive.projection.native_origin,archive.thread_id))throw Error("原生历史边界来源无效。");
      for(const [id,projection] of Object.entries(archive.threads) as [string,ThreadProjection][])if(projection.native_origin!==undefined&&!validNativeOrigin(projection.native_origin,id))throw Error("原生历史边界投影来源无效。");
      if(archive.projection.thread_goal!==undefined)readCodexGoal(archive.projection.thread_goal,archive.thread_id);
      for(const [id,projection] of Object.entries(archive.threads) as [string,ThreadProjection][])if(projection.thread_goal!==undefined)readCodexGoal(projection.thread_goal,id);
    }
    if(value.conversation_cleared&&value.thread_id!==undefined)throw Error("已清除的上下文仍指向旧线程。");
    for(const projection of [value,...Object.values(value.threads??{}),...(value.context_archives??[]).flatMap((archive:CodexContextArchive)=>[archive.projection,...Object.values(archive.threads)])] as any[]){
      if(!Array.isArray(projection.messages)||projection.messages.some((message:any)=>!message||!["user","assistant","system"].includes(message.role)||typeof message.text!=="string"||message.presentation!==undefined&&(message.role!=="system"||!["context_clear","compaction"].includes(message.presentation))))throw Error("上下文消息投影无效。");
      if(projection.service_tier!==undefined&&projection.service_tier!==null&&(typeof projection.service_tier!=="string"||!projection.service_tier||projection.service_tier.length>100||/[\u0000-\u001f\u007f]/.test(projection.service_tier)))throw Error("速度档位记录无效。");
      if(projection.context_refs!==undefined)validateContextRefs(projection.context_refs);
      if(projection.gui_skill_refs!==undefined)validateSkillRefs(projection.gui_skill_refs);
      for(const message of projection.messages){if(message.context_refs!==undefined)validateContextRefs(message.context_refs);if(message.skill_refs!==undefined)validateSkillRefs(message.skill_refs);}
    }
  }catch{throw new Error("本机会话的固定上下文损坏，已保留原记录，请检查后恢复。");}
  return value;
}
export async function sessionDirectory(profile: string, work?: WorkRef) {
  return (await allSessionRecords(profile)).filter(value=>sameWork(value.work_ref,work));
}
export async function allSessionRecords(profile:string) {
  const directory = path.join(profile, "agent-sessions");
  const result: CodexRecord[] = [];
  let names: string[];
  try { names = await readdir(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  for (const name of names.filter(name => name.endsWith(".json") && !name.startsWith("claude-code-") && !name.startsWith("acp-"))) {
    const value = JSON.parse(await readFile(path.join(directory, name), "utf8"));
    result.push(value);
  }
  return result.sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}
