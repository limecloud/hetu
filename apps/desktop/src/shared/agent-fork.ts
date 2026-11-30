import type {SessionSnapshot} from "../agent-session-contract.ts";

export type AgentForkInput={operation_key:string;generation:number;through_message_id:string};
export type AgentForkOrigin={session_id:string;thread_id:string;turn_id:string;operation_key:string;title:string};
export type AgentForkResult={operation_key:string;state:"prepared"|"written"|"accepted"|"rejected"|"unknown";session_id?:string;error?:string};
export function forkableMessages(snapshot:SessionSnapshot){
 if(snapshot.client!=="codex"||snapshot.bot_context||!snapshot.capabilities?.fork)return [];
 return snapshot.messages.filter((message,index,all)=>message.role==="assistant"&&!!message.id&&!!message.turn_id&&!message.presentation&&!all.slice(index+1).some(next=>next.turn_id===message.turn_id&&next.role==="assistant"));
}
