import type {TerminalCheckpoint} from "./shared/terminal-checkpoint.ts";
import type { WorkRef } from "@hetu/plugin-sdk";
import type {ExternalConversationSnapshot,ExternalSessionState} from "./shared/external-session.ts";
import type {ExternalStorageBinding} from "./shared/external-storage-binding.ts";
import type {TerminalReplaySize} from "./shared/terminal-replay.ts";

export type AgentSurface = "gui" | "tui";
export type AgentEngineId = string;
export type AgentBotContext={bot_ref:Record<string,unknown>;name:string;purpose:string;permission_mode?:import("./shared/agent-permissions.ts").AgentPermissionMode;home_snapshot?:import("./shared/bot-home.ts").BotHomeSnapshot;background_run?:import("./shared/bot-background.ts").BotBackgroundRun};
export type SessionLaunch = { client: AgentEngineId; surface: AgentSurface; title?: string; model?: string; reasoning_effort?: string;service_tier?:string|null;bot_context?:AgentBotContext };
export type AgentModel = { id: string; name: string; description?:string; efforts: string[]; effort_descriptions?:Record<string,string>; default_effort?: string;service_tiers?:{id:string;name:string;description:string}[];default_service_tier?:string|null };
export type AgentEngine = { id: AgentEngineId; name: string; available: boolean; chat: boolean; terminal?:boolean; models: boolean; protocol?:string; minimum_versions?:string[] };
export type SessionState = "idle" | "starting" | "ready" | "running" | "stopping" | "switching" | "uncertain" | "disconnected" | "stopped" | "failed";
export type GeminiTerminalActivity = "idle" | "working" | "permission";
export type DeliveryState = "prepared" | "written" | "accepted" | "rejected" | "unknown";
export type CodexAuthentication={state:"ready"|"required"|"changed"|"unavailable"|"signing_in";mode?:string};
export type SessionMessage = {
  id?: string; role: "user" | "assistant" | "system"; text: string; at: string;
  input_sha256?: string; delivery?: DeliveryState; turn_id?: string; item_id?: string; error?: string;
  phase?: "final_answer" | "commentary"; turn_completed?: boolean;
  payload_sha256?:string;
  sequence?:number;
  draft_version?:number;
  preserve_draft?:boolean;
  draft_surface?:"tui";
  context_refs?:AgentContextRef[];
  skill_refs?:import("./shared/agent-skills.ts").AgentSkillRef[];
  attachments?:import("./shared/session-attachments.ts").SessionAttachment[];
  presentation?:"context_clear"|"compaction";
};
export type AgentTool = {
  diffLengths?: [number,number,number];
  id: string; turn_id: string; kind: string; title: string;
  state: "running" | "completed" | "failed" | "unknown";
  input?: string; output?: string; started_at?: string; completed_at?: string; duration_ms?:number;sequence?:number;server?:string;name?:string;
  worker_observations?: import("./shared/codex-workers.ts").CodexWorker[];
  worker_sequence?: number;
};
export type AgentRequest = { id: number | string; method: string; params: unknown; turn_id?: string; generation?: number };
export type AgentContextRef = { label: string; reference: Record<string, unknown> };
export type QueuedChatDraft = {
  id: string;
  text: string;
  thread_id?: string;
  attachments: import("./shared/session-attachments.ts").SessionAttachment[];
  skill_refs: import("./shared/agent-skills.ts").AgentSkillRef[];
  context_refs: AgentContextRef[];
};
export type ChatQueueCommand = {
  id: string;
  action: "enqueue" | "restore" | "discard" | "edit" | "move";
  original?:string;
  text?:string;
  order?:string[];
  target?:string;
  draft_version?: number;
};
export type SessionSnapshot = {
  prior_chats?:{boundary:import("./shared/chat-continuation.ts").RewindBoundary;messages:SessionMessage[];tools?:AgentTool[];execution_id:string;delivery_count?:number}[];
  session_id?: string; title?: string; original_title?:string; state: SessionState; client: string; work_ref?: WorkRef;
  placeholder?:boolean;
  surface?: AgentSurface; generation?: number; thread_id?: string; turn_id?: string;
  crew_delivery_ready?: true;
  crew_runtime?: string;
  crew_terminal_blocked?: true;
  crew_rest?: { turn_id: string; since: number };
  crew_resource_receipt?: import("./shared/crew.ts").CrewResourceReceipt;
  forked_from?:import("./shared/agent-fork.ts").AgentForkOrigin;
  native_origin?:import("./shared/agent-native-history.ts").AgentNativeOrigin;
  fork_operation?:import("./shared/agent-fork.ts").AgentForkResult;
  messages: SessionMessage[]; tools?: AgentTool[]; pending_request?: AgentRequest;
  workers?: import("./shared/codex-workers.ts").CodexWorker[];
  requests?: AgentRequest[]; error?: string; updated_at: string;
  turn_error?:{turn_id?:string;message:string;retrying:boolean;retry_at?:number;code?:string;http_status?:number;native_failed?:true};
  service_notice?:{http_status:number;retry_after_seconds?:number;retry_at?:number;message:string};
  draft?: string; context_refs?: AgentContextRef[]; terminal_connected?: boolean;
  terminal_request_ids?: string[];
  terminal_activity?: GeminiTerminalActivity;
  terminal_activity_id?: string;
  terminal_fork_ready?: true;
  terminal_quote_ready?: true;
  terminal_observation?: import("./shared/terminal-observation.ts").TerminalObservation;
  gui_draft?:string; tui_draft?:string;
  gui_skill_refs?:import("./shared/agent-skills.ts").AgentSkillRef[];
  gui_attachments?:import("./shared/session-attachments.ts").SessionAttachment[];
  queued_drafts?: QueuedChatDraft[];
  draft_version?:number;
  terminal_replay?: string; terminal_checkpoint?:TerminalCheckpoint; terminal_checkpoint_available?:boolean; terminal_sequence?: number; terminal_replay_sizes?:TerminalReplaySize[]; terminal_output_end?:number; model?: string; model_provider?:string; reasoning_effort?: string; service_tier?:string|null;
  terminal_clear_sequence?: number;
  capabilities?: { terminal: boolean; steer: boolean; models: boolean; chat?: boolean;conversation?:boolean;goal?:boolean;mcp?:boolean;fork?:boolean;item_reply?:boolean;attachments?:boolean;attachment_images_only?:boolean };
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
export type AgentAttentionTarget = { session_id: string; thread_id?: string; generation: number; work_ref?: WorkRef; bot_id?: string; request_id?: string };

export type AgentSessionEvent =
  | { type: "snapshot"; snapshot: SessionSnapshot }
  | ({ type: "agent_attention"; kind: "complete" | "failed" | "input" | "bell"; id: string; surface?: AgentSurface; turn_id?: string } & AgentAttentionTarget)
  | { type: "agent_attention_open"; target: AgentAttentionTarget }
  | { type: "bot_run_notice_open"; run: import("./shared/bot-notifications.ts").BotRunNoticeDetails; work_ref?: WorkRef }
  | { type: "crew_approval_changed"; session_id: string; work_ref: WorkRef }
  | { type: "crew_messages_changed"; session_id: string; work_ref: WorkRef; thread_id?: string }
  | { type: "crew_resource_changed"; session_id: string; thread_id: string; work_ref: WorkRef }
  | { type: "crew_turn_ended"; session_id: string; work_ref: WorkRef; thread_id: string; turn_id: string }
  | { type: "delta"; text: string; session_id?: string }
  | { type: "notification"; method: string; params: unknown; session_id?: string;work_ref?:WorkRef }
  | { type: "server_request"; id: number | string; method: string; params: unknown; session_id?: string }
  | { type: "terminal"; session_id: string; data: string; generation: number; sequence: number; cleared?: true };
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
  terminalClear?(generation: number): void | Promise<void>;
  updateDraft?(text: string, refs?: AgentContextRef[]): Promise<SessionSnapshot>;
  models?(): Promise<unknown>;
  recover?(): Promise<SessionSnapshot>;
}
