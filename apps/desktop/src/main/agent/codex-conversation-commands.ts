import {createHash} from "node:crypto";
import type {DeliveryState,SessionSnapshot} from "../../agent-session-contract.ts";
import type {ThreadProjection} from "./session-storage.ts";
import {CODEX_COMMAND_REVISION,type CodexConversationCommand} from "../../shared/codex-conversation.ts";
import {codexGoalCommand,readCodexGoal,validCodexGoalChange,type CodexGoalChange,type CodexThreadGoal} from "../../shared/codex-goal.ts";
import {validMcpChange,type AgentMcpChange,type AgentMcpInput} from "../../shared/agent-mcp.ts";

export type CodexCommandInput={command_name:string;command_arguments:string;command_revision:number;generation:number;attempt_id:string;draft_version?:number};
export type CodexMcpOperation={change:AgentMcpChange;phase:"prepared"|"dispatching"|"finished";owner?:{file:string;version:string};login_id?:string;expires_at?:number};
export type CodexCommandOperation={operation_key:string;sha256:string;command:CodexConversationCommand|"mcp";command_revision?:number;generation:number;thread_id?:string;draft_version:number;state:DeliveryState;at:string;before_turn_ids:string[];turn_id?:string;completion:"pending"|"completed"|"failed";compacted?:boolean;error?:string;goal_change?:CodexGoalChange;goal_before?:CodexThreadGoal|null;goal_phase?:"prepared"|"settings"|"clearing"|"cleared"|"setting"|"finished";mcp?:CodexMcpOperation};
export type CodexContextArchive={operation_key:string;thread_id?:string;at:string;projection:ThreadProjection;threads:Record<string,ThreadProjection>};
const hash=(input:CodexCommandInput)=>createHash("sha256").update(JSON.stringify([input.command_name,input.command_arguments,input.command_revision,input.generation,input.draft_version])).digest("hex");
const mcpHash=(input:AgentMcpInput)=>createHash("sha256").update(JSON.stringify(["mcp",input.action,input.name,input.environment_id,input.action==="toggle"?input.enabled:null,input.action==="toggle"?input.expected_config_version:null,input.generation])).digest("hex");
const bounded=(value:unknown,max=160):value is string=>typeof value==="string"&&value.length>0&&value.length<=max;
export function validateCodexConversationState(value:{command_operations?:unknown;context_archives?:unknown}){
 if(value.command_operations!==undefined&&(!Array.isArray(value.command_operations)||value.command_operations.length>256))throw Error("原会话命令记录超过预算。");
 const keys=new Set<string>();
 for(const row of value.command_operations as CodexCommandOperation[]??[]){
  if(!row||!bounded(row.operation_key)||keys.has(row.operation_key)||!/^[a-f0-9]{64}$/.test(row.sha256)||!["clear","compact","goal","mcp"].includes(row.command)||!Number.isSafeInteger(row.generation)||row.generation<0||!Number.isSafeInteger(row.draft_version)||row.draft_version<0||!Array.isArray(row.before_turn_ids)||row.before_turn_ids.length>10000||row.before_turn_ids.some(id=>!bounded(id,256))||!['prepared','written','accepted','rejected','unknown'].includes(row.state)||!['pending','completed','failed'].includes(row.completion)||!bounded(row.at)||row.thread_id!==undefined&&!bounded(row.thread_id,256)||row.turn_id!==undefined&&!bounded(row.turn_id,256)||row.command_revision!==undefined&&(!Number.isSafeInteger(row.command_revision)||row.command_revision<1))throw Error("原会话命令记录损坏，已保留原文件。");
  if(row.command==="goal"){
   if(!row.thread_id||!validCodexGoalChange(row.goal_change)||!["prepared","settings","clearing","cleared","setting","finished"].includes(row.goal_phase!)||row.goal_before===undefined)throw Error("原生目标命令记录损坏，已保留原文件。");
   readCodexGoal(row.goal_before,row.thread_id);
  }else if(row.goal_change!==undefined||row.goal_phase!==undefined||row.goal_before!==undefined)throw Error("非目标命令包含错误的目标记录。");
  if(row.command==="mcp"){
   const mcp=row.mcp;
   if(!mcp||!validMcpChange(mcp.change)||!["prepared","dispatching","finished"].includes(mcp.phase)||mcp.owner!==undefined&&(!bounded(mcp.owner.file,4096)||!bounded(mcp.owner.version,256))||mcp.login_id!==undefined&&!bounded(mcp.login_id,256)||mcp.expires_at!==undefined&&(!Number.isSafeInteger(mcp.expires_at)||mcp.expires_at<0))throw Error("原MCP操作记录损坏，已保留原文件。");
  }else if(row.mcp!==undefined)throw Error("非MCP命令包含错误的MCP记录。");
  keys.add(row.operation_key);
 }
 if(value.context_archives!==undefined&&(!Array.isArray(value.context_archives)||value.context_archives.length>64))throw Error("原上下文记录超过预算。");
 const archives=new Set<string>();
 for(const row of value.context_archives as CodexContextArchive[]??[]){
  if(!row||!bounded(row.operation_key)||archives.has(row.operation_key)||!bounded(row.at)||row.thread_id!==undefined&&!bounded(row.thread_id,256)||!row.projection||!Array.isArray(row.projection.messages)||!row.threads||typeof row.threads!=="object"||Array.isArray(row.threads)||Object.values(row.threads).some(projection=>!projection||!Array.isArray(projection.messages)))throw Error("原上下文边界损坏，已保留原文件。");
  archives.add(row.operation_key);
 }
}

/** 账本仅管理原会话的命令身份；协议与进程仍由CodexSession持有。 */
export class CodexConversationLedger{
 operations:CodexCommandOperation[]=[];
 archives:CodexContextArchive[]=[];
 restore(value:{command_operations?:CodexCommandOperation[];context_archives?:CodexContextArchive[]}){validateCodexConversationState(value);this.operations=structuredClone(value.command_operations??[]);this.archives=structuredClone(value.context_archives??[]);}
 find(key:string){return this.operations.find(row=>row.operation_key===key);}
 validateMcp(input:AgentMcpInput){
  if(!validMcpChange(input)||!bounded(input.operation_key)||!Number.isSafeInteger(input.generation)||input.generation<0)throw Error("MCP操作身份无效。");
  const prior=this.find(input.operation_key);if(prior&&prior.sha256!==mcpHash(input))throw Error("原MCP操作不能更换输入。");return prior;
 }
 prepareMcp(input:AgentMcpInput,snapshot:SessionSnapshot){
  if(this.operations.length>=256)throw Error("原会话操作记录已达预算，请保留历史后继续。");
  const {operation_key,generation}=input,change:AgentMcpChange={name:input.name,environment_id:input.environment_id,...(input.action==="toggle"?{action:"toggle",enabled:input.enabled,expected_config_version:input.expected_config_version}:{action:input.action})};
  const row:CodexCommandOperation={operation_key,sha256:mcpHash(input),command:"mcp",generation,thread_id:snapshot.thread_id,draft_version:snapshot.draft_version??0,state:"prepared",at:new Date().toISOString(),before_turn_ids:[],completion:"pending",mcp:{change,phase:"prepared"}};
  this.operations.push(row);return row;
 }
 unresolved(){return this.operations.find(row=>["prepared","written","unknown"].includes(row.state));}
 compact(){return this.operations.findLast(row=>row.command==="compact"&&row.state!=="rejected"&&row.completion==="pending");}
 validate(input:CodexCommandInput){
  if(!bounded(input.attempt_id)||typeof input.command_arguments!=="string")throw Error("原命令输入身份无效。");
  const prior=this.find(input.attempt_id);if(prior){if(prior.sha256!==hash(input))throw Error("原命令身份不能更换输入。");return prior;}
  if(input.command_revision!==CODEX_COMMAND_REVISION||!["clear","compact","goal"].includes(input.command_name)||input.command_name!=="goal"&&input.command_arguments.trim())throw Error("命令目录已变化或此命令不接受参数，请重新选择。");
  if(input.command_name==="goal")codexGoalCommand(input.command_arguments);
  if(!Number.isSafeInteger(input.generation)||input.generation<0||input.draft_version!==undefined&&(!Number.isSafeInteger(input.draft_version)||input.draft_version<0))throw Error("原命令输入身份无效。");
  return undefined;
 }
 prepare(input:CodexCommandInput,snapshot:SessionSnapshot,turns:any[]){
  if(this.operations.length>=256||input.command_name==="clear"&&this.archives.length>=64)throw Error("原会话命令或上下文记录已达预算，请保留历史后继续。");
  if(turns.length>10000||turns.some(turn=>!bounded(turn?.id,256)))throw Error("原线程轮次超出命令核验预算，未执行新命令。");
  const row:CodexCommandOperation={operation_key:input.attempt_id,sha256:hash(input),command:input.command_name as CodexConversationCommand,command_revision:input.command_revision,generation:input.generation,thread_id:snapshot.thread_id,draft_version:snapshot.draft_version??0,state:"prepared",at:new Date().toISOString(),before_turn_ids:turns.map(turn=>turn.id),completion:"pending",...(input.command_name==="goal"?{goal_change:codexGoalCommand(input.command_arguments),goal_before:structuredClone(snapshot.thread_goal??null),goal_phase:"prepared" as const}:{})};
  this.operations.push(row);return row;
 }
 state(snapshot:SessionSnapshot){
  if(!["ready","idle"].includes(snapshot.state))return snapshot.state;
  if(this.unresolved())return "uncertain";
  if(this.compact())return "running";
  return snapshot.state;
 }
}
