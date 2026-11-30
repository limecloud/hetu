import type {DeliveryState} from "../agent-session-contract.ts";

export type AgentMcpIdentity={name:string;environment_id:string|null};
export type AgentMcpStatus="pending"|"connected"|"needs-auth"|"failed"|"disabled"|"not-started";
export type AgentMcpServer=AgentMcpIdentity&{status:AgentMcpStatus;source:"user"|"project"|"plugin"|"session"|"bot"|null;tool_count:number|null;can_sign_in:boolean;can_reconnect:boolean;can_toggle:boolean;config_version?:string};
export type AgentMcpChange=AgentMcpIdentity&({action:"toggle";enabled:boolean;expected_config_version:string}|{action:"reconnect"|"sign_in"});
export type AgentMcpInput=AgentMcpChange&{generation:number;operation_key:string};
export type AgentMcpReceipt={operation_key:string;state:DeliveryState|"not_found";completion?:"pending"|"completed"|"failed";error?:string;server?:AgentMcpIdentity;action?:AgentMcpChange["action"];expires_at?:number};
export type AgentMcpResult={session_id:string;generation:number;thread_id?:string;status:"ok"|"unsupported";servers:AgentMcpServer[];operation?:AgentMcpReceipt};
export type AgentMcpLogin={status:"pending"|"unavailable";url?:string;expires_at?:number};
export type AgentMcpClient={read():Promise<AgentMcpResult>;act(change:AgentMcpInput):Promise<AgentMcpReceipt>;recover(key:string):Promise<AgentMcpReceipt>;login(key:string):Promise<AgentMcpLogin>};
export const mcpIdentityKey=(value:AgentMcpIdentity)=>JSON.stringify([value.name,value.environment_id]);
export const managedMcpServer=(value:Pick<AgentMcpServer,"name"|"source">)=>value.name==="hetu"&&value.source==="session";
export function validMcpChange(value:unknown):value is AgentMcpChange{
 if(!value||typeof value!=="object")return false;
 const row=value as AgentMcpChange;
 return typeof row.name==="string"&&row.name.length>0&&row.name.length<=160&&/^[\w:@/.-]+$/.test(row.name)&&(row.environment_id===null||typeof row.environment_id==="string"&&row.environment_id.length>0&&row.environment_id.length<=256&&!/[\u0000-\u001f\u007f]/.test(row.environment_id))&&(["reconnect","sign_in"].includes(row.action)||row.action==="toggle"&&typeof row.enabled==="boolean"&&typeof row.expected_config_version==="string"&&row.expected_config_version.length>0&&row.expected_config_version.length<=256);
}
