import type { WorkRef } from "@hetu/plugin-sdk";
import type {ExternalConversationSnapshot,ExternalSessionState} from "./shared/external-session.ts";
import type {ExternalStorageBinding} from "./shared/external-storage-binding.ts";

export type AgentSurface = "gui" | "tui";
export type AgentEngineId = string;
export type AgentBotContext={bot_ref:Record<string,unknown>;name:string;purpose:string;permission_mode?:import("./shared/agent-permissions.ts").AgentPermissionMode;home_snapshot?:import("./shared/bot-home.ts").BotHomeSnapshot;background_run?:import("./shared/bot-background.ts").BotBackgroundRun};
export type SessionLaunch = { client: AgentEngineId; surface: AgentSurface; title?: string; model?: string; reasoning_effort?: string;service_tier?:string|null;bot_context?:AgentBotContext };
export type AgentModel = { id: string; name: string; description?:string; efforts: string[]; effort_descriptions?:Record<string,string>; default_effort?: string;service_tiers?:{id:string;name:string;description:string}[];default_service_tier?:string|null };
export type AgentEngine = { id: AgentEngineId; name: string; available: boolean; chat: boolean; models: boolean; protocol?:string; minimum_versions?:string[] };
export type SessionState = "idle" | "starting" | "ready" | "running" | "stopping" | "switching" | "uncertain" | "disconnected" | "stopped" | "failed";
export type DeliveryState = "prepared" | "written" | "accepted" | "rejected" | "unknown";
export type CodexAuthentication={state:"ready"|"required"|"changed"|"unavailable"|"signing_in";mode?:string};
export type SessionMessage = {
  id?: string; role: "user" | "assistant" | "system"; text: string; at: string;
  input_sha256?: string; delivery?: DeliveryState; turn_id?: string; item_id?: string; error?: string;
  payload_sha256?:string;
  sequence?:number;
  draft_version?:number;
  context_refs?:AgentContextRef[];
  skill_refs?:import("./shared/agent-skills.ts").AgentSkillRef[];
  presentation?:"context_clear"|"compaction";
};
export type AgentTool = {
  id: string; turn_id: string; kind: string; title: string;
  state: "running" | "completed" | "failed" | "unknown";
  input?: string; output?: string; started_at?: string; completed_at?: string; duration_ms?:number;sequence?:number;server?:string;name?:string;
};
export type AgentRequest = { id: number | string; method: string; params: unknown; turn_id?: string; generation?: number };
export type AgentContextRef = { label: string; reference: Record<string, unknown> };
export type SessionSnapshot = {
  session_id?: string; title?: string; original_title?:string; state: SessionState; client: string; work_ref?: WorkRef;
  placeholder?:boolean;
  surface?: AgentSurface; generation?: number; thread_id?: string; turn_id?: string;
  forked_from?:import("./shared/agent-fork.ts").AgentForkOrigin;
  native_origin?:import("./shared/agent-native-history.ts").AgentNativeOrigin;
  fork_operation?:import("./shared/agent-fork.ts").AgentForkResult;
  messages: SessionMessage[]; tools?: AgentTool[]; pending_request?: AgentRequest;
  requests?: AgentRequest[]; error?: string; updated_at: string;
  turn_error?:{turn_id?:string;message:string;retrying:boolean;code?:string;http_status?:number};
  service_notice?:{http_status:number;retry_after_seconds?:number;message:string};
  draft?: string; context_refs?: AgentContextRef[]; terminal_connected?: boolean;
  gui_draft?:string; tui_draft?:string;
  gui_skill_refs?:import("./shared/agent-skills.ts").AgentSkillRef[];
  draft_version?:number;
  terminal_replay?: string; terminal_sequence?: number; model?: string; model_provider?:string; reasoning_effort?: string; service_tier?:string|null;
  capabilities?: { terminal: boolean; steer: boolean; models: boolean; chat?: boolean;conversation?:boolean;goal?:boolean;mcp?:boolean;fork?:boolean };
  conversation_cleared?:boolean;
  conversation_command?:{name:"clear"|"compact"|"goal"|"mcp";state:DeliveryState;completion:"pending"|"completed"|"failed"};
  mcp_revision?:number;
  thread_goal?:import("./shared/codex-goal.ts").CodexThreadGoal|null;
  goal_stop_pending?:boolean;
  authentication?:CodexAuthentication;
  external?:ExternalConversationSnapshot;
  external_state?:ExternalSessionState;
  storage_binding?:ExternalStorageBinding;
  bot_context?:AgentBotContext;
  background_failure?:string;
  background_deadline_ms?:number;
  bot_tools?:import("./shared/bot-tools.ts").BotToolsLoaded;
  bot_skills?:import("./shared/bot-skills.ts").BotSkillsLoaded;
};
export type AgentSessionEvent =
  | { type: "snapshot"; snapshot: SessionSnapshot }
  | { type: "delta"; text: string; session_id?: string }
  | { type: "notification"; method: string; params: unknown; session_id?: string;work_ref?:WorkRef }
  | { type: "server_request"; id: number | string; method: string; params: unknown; session_id?: string }
  | { type: "terminal"; session_id: string; data: string; generation: number; sequence: number };
export interface AgentSessionAdapter {
  start(): Promise<SessionSnapshot>;
  send(text: string, displayText?: string, options?: { attempt_id?: string; model?: string; reasoning_effort?: string; draft_version?:number; context_refs?:AgentContextRef[];skill_refs?:import("./shared/agent-skills.ts").AgentSkillRef[] }): Promise<SessionSnapshot>;
  interrupt(): Promise<SessionSnapshot>;
  respond(id: number | string, result: unknown, generation?: number): Promise<void>;
  stop(): Promise<SessionSnapshot>;
  snapshot(): SessionSnapshot;
  switchSurface?(surface: AgentSurface): Promise<SessionSnapshot>;
  terminalInput?(data: string, generation: number): void;
  terminalResize?(cols: number, rows: number, generation: number): void;
  updateDraft?(text: string, refs?: AgentContextRef[]): Promise<SessionSnapshot>;
  models?(): Promise<unknown>;
  recover?(): Promise<SessionSnapshot>;
}
