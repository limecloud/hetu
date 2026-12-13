import type {WorkRef} from "@hetu/plugin-sdk";
import type {SessionSnapshot} from "../agent-session-contract.ts";

const priority=["waiting","uncertain","failed","disconnected","running","starting","switching","stopping","ready"] as const;
export const mostUrgent=(states:ReadonlySet<BotState>)=>priority.find(state=>states.has(state));
export type BotState=typeof priority[number];
export type BotActivity={work_ref?:WorkRef;bot_id:string;state:BotState};

export class BotActivityIndex {
  #sessions=new Map<string,BotActivity>();
  remove(id:string){this.#sessions.delete(id);}
  observe(value:SessionSnapshot){
    const id=value.session_id,bot_id=value.bot_context?.bot_ref.bot_id;
    if(!id)return;
    if(typeof bot_id!=="string"||value.state==="idle"||value.state==="stopped")return this.remove(id);
    const external=value.external;
    const waiting=value.pending_request||value.requests?.length||value.terminal_request_ids?.length||value.terminal_activity==="permission"||
      external?.approvals.length||external?.questions?.length||external?.elicitations?.length;
    const state=waiting?"waiting":value.terminal_activity==="working"?"running":value.state;
    if(state==="ready"&&value.bot_context?.background_run)return this.remove(id);
    this.#sessions.set(id,{bot_id,work_ref:value.work_ref,state});
  }
  rows(){
    const rows=new Map<string,BotActivity>();
    for(const row of this.#sessions.values()){
      const work=row.work_ref;
      const key=JSON.stringify([work?.workspace_id,work?.kind,work?.object_id,row.bot_id]);
      const previous=rows.get(key);
      if(!previous||priority.indexOf(row.state)<priority.indexOf(previous.state))rows.set(key,row);
    }
    return [...rows.values()];
  }
}
