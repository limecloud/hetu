export type BotHomeRef={bot_id:string;path:string;revision:number;sha256:string};
export type BotHomeSnapshot={version:1;sha256:string;soul:{file_ref:BotHomeRef;text:string;complete:boolean};memory:{file_ref:BotHomeRef;text:string;complete:boolean;omitted_lines:number};topics:BotHomeRef[]};
export type BotHomeFile={bot_ref:{bot_id:string;revision:number;sha256:string};file_ref:BotHomeRef;content:string;exists:boolean;archived:boolean;read_only:boolean;offset:number;total_units:number;next_offset:number|null};
export type BotMemoryFact={line:number;text:string;date:string|null;fact_ref:{line:number;sha256:string};source:string|null;text_complete:boolean};
export type BotMemoryFacts={file_ref:BotHomeRef;facts:BotMemoryFact[];total:number;line_count:number;loaded_line_cap:number;next_offset:number|null;read_only:boolean};
export type BotHomeCatalog={bot_ref:{bot_id:string;revision:number;sha256:string};home_revision:number;files:{file_ref:BotHomeRef;exists:boolean;archived:boolean}[];read_only:boolean};
export type BotHomeHistoryDocument={before_ref:BotHomeRef;after_ref:BotHomeRef;archived_before:boolean;archived_after:boolean;added:string[];removed:string[];added_count:number;removed_count:number};
export type BotHomeHistory={history_id:string;kind:string;actor:string;at:string;before_ref:BotHomeRef;after_ref:BotHomeRef;added:string[];removed:string[];added_count:number;removed_count:number;undo_of:string|null;undoable:boolean;documents?:BotHomeHistoryDocument[]};
export const validBotHomePath=(path:unknown):path is string=>typeof path==="string"&&(/^(SOUL\.md|MEMORY\.md)$/.test(path)||/^memory\/[\p{L}\p{N}_-]{1,80}\.md$/u.test(path));
const object=(value:any)=>!!value&&typeof value==="object"&&!Array.isArray(value);
const only=(value:any,keys:string[])=>object(value)&&Object.keys(value).every(key=>keys.includes(key));
export const validBotHomeRef=(ref:any,botId?:string):ref is BotHomeRef=>only(ref,["bot_id","path","revision","sha256"])&&typeof ref.bot_id==="string"&&/^bot_[a-f0-9-]{36}$/.test(ref.bot_id)&&(!botId||botId===ref.bot_id)&&validBotHomePath(ref.path)&&Number.isSafeInteger(ref.revision)&&ref.revision>=0&&typeof ref.sha256==="string"&&/^[a-f0-9]{64}$/.test(ref.sha256);
export function validBotHomeSnapshot(value:any,botId:string):value is BotHomeSnapshot{
 if(!only(value,["version","sha256","soul","memory","topics"])||value.version!==1||typeof value.sha256!=="string"||!/^[a-f0-9]{64}$/.test(value.sha256)||new TextEncoder().encode(JSON.stringify(value)).length>40000)return false;
 for(const name of ["soul","memory"]){const file=value[name];if(!only(file,["file_ref","text","complete",...(name==="memory"?["omitted_lines"]:[])])||!validBotHomeRef(file.file_ref,botId)||file.file_ref.path!==(name==="soul"?"SOUL.md":"MEMORY.md")||typeof file.text!=="string"||new TextEncoder().encode(file.text).length>12000||typeof file.complete!=="boolean")return false;}
 return Number.isSafeInteger(value.memory.omitted_lines)&&value.memory.omitted_lines>=0&&Array.isArray(value.topics)&&value.topics.length<=32&&value.topics.every((ref:any)=>validBotHomeRef(ref,botId)&&ref.path.startsWith("memory/"));
}
import type {WorkRef} from "@hetu/plugin-sdk";
export type BotHomeOpen={request_id:string;bot_id:string;path:string;work_ref?:WorkRef};
