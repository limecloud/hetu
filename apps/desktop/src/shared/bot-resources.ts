import type {AgentMcpServer} from "./agent-mcp.ts";
import type {AgentSkill} from "./agent-skills.ts";

export type BotResourceKind="tools"|"skills";
export type BotResourceQuery={kind:BotResourceKind;offset?:number;limit?:number;catalog_revision?:number;expected_session_id?:string;expected_generation?:number};
export type ReportedSkill=Pick<AgentSkill,"name"|"description"> & {path?:string};
export type ReportedSkillCatalog={revision:number;skills?:ReportedSkill[]};
export type BotResourceCatalog={
 bot_ref:{bot_id:string;revision:number;sha256:string};chat_bot_ref?:{bot_id:string;revision:number;sha256:string};
 kind:BotResourceKind;status:"ready"|"no-chat"|"not-connected"|"unsupported"|"awaiting-report"|"instruction-list"|"provider-managed";read_only:true;provider_id?:string;session_id?:string;generation?:number;
 loaded?:import("./bot-tools.ts").BotToolsLoaded|null;
 loaded_skills?:import("./bot-skills.ts").BotSkillsLoaded|null;
 tools?:Pick<AgentMcpServer,"name"|"environment_id"|"source"|"status"|"tool_count">[];
 skills?:ReportedSkill[];skill_identity?:"reported";owned_skill_paths?:string[];total?:number;next_offset?:number|null;catalog_revision?:number;errors?:number;
};
