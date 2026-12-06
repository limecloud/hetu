import type {BotToolsRef} from "./bot-tools.ts";
import type {AgentSkill} from "./agent-skills.ts";
export type BotSkillsRef=BotToolsRef;
export type BotSkillSource={source_id:string;label:string;kind:"own"|"project";root?:string;package_id?:string;package_sha256?:string;file_count?:number};
export type BotSkillsCatalog={bot_ref:BotSkillsRef;skills_ref:BotSkillsRef;sources:BotSkillSource[];supported:boolean;read_only:boolean};
export type BotSkillSourceView=BotSkillSource&{status:"ready"|"empty"|"missing"|"invalid";skills:AgentSkill[];skills_dir?:string;error?:string};
export type BotSkillInventory=Omit<BotSkillsCatalog,"sources">&{sources:BotSkillSourceView[];inventory_sha256:string;conflicts:string[];loading?:"live"|"launch"|"before-input"|"instruction-list"|"launch-or-instruction"|"versioned-launch"};
export type BotSkillsLoaded={skills_ref:BotSkillsRef;inventory_sha256:string;conflicts:string[];conflict_count?:number};
export type BotSkillProject={id:string;label:string;root?:string;status:"ready"|"empty"|"missing"|"invalid";skills:number};
