import React,{useEffect,useRef,useState} from "react";
import {Icon} from "@hetu/workbench-ui";
import type {SessionSnapshot} from "../agent-session-contract.ts";
import {codexGoalElapsed,codexGoalLabel,codexGoalStatusChange} from "../shared/codex-goal.ts";

/** 原生目标使用输入上方共享行；暂停／清除不等待当前轮次空闲。 */
export function AgentGoalBanner({snapshot,visible,pending,unresolved,onCommand}:{snapshot:SessionSnapshot;visible:boolean;pending:boolean;unresolved:boolean;onCommand(argument:"pause"|"resume"|"clear"):void}){
 const [expanded,setExpanded]=useState(false),[now,setNow]=useState(Date.now),turn=useRef<{id?:string;since?:number}>({});
 const goal=snapshot.thread_goal,running=snapshot.state==="running"&&!!snapshot.turn_id;
 if(turn.current.id!==snapshot.turn_id)turn.current={id:snapshot.turn_id,since:running?Date.now():undefined};
 useEffect(()=>{if(!visible||!running||goal?.status!=="active")return;const timer=setInterval(()=>setNow(Date.now()),1000);return()=>clearInterval(timer);},[visible,running,goal?.status]);
 if(!goal)return null;const label=codexGoalLabel(goal.status,running);if(!label)return null;
 const action=codexGoalStatusChange(goal.status),resumeHeld=snapshot.state!=="ready"||!!snapshot.requests?.length||!!snapshot.goal_stop_pending;
 return <section className="agent-goal-banner" aria-label="会话目标" data-goal-status={goal.status}>
  <Icon name="goal" size={14}/><p className={expanded?"expanded":undefined}><strong>{label}</strong> <span>{goal.objective}</span> <time>{codexGoalElapsed(goal,now,running?turn.current.since:undefined)}</time></p>
  <div className="agent-goal-actions">
   <button type="button" aria-label="清除目标" title="清除目标" disabled={pending||unresolved} onClick={()=>onCommand("clear")}><Icon name="trash" size={14}/></button>
   {action&&<button type="button" aria-label={action==="paused"?"暂停目标":"恢复目标"} title={action==="paused"?"暂停目标":"恢复目标"} disabled={pending||unresolved||action==="active"&&resumeHeld} onClick={()=>onCommand(action==="paused"?"pause":"resume")}><Icon name={action==="paused"?"pause":"play"} size={14}/></button>}
   <button type="button" aria-label={expanded?"收起完整目标":"展开完整目标"} title={expanded?"收起完整目标":"展开完整目标"} aria-expanded={expanded} onClick={()=>setExpanded(value=>!value)}><Icon name="chevron" size={14}/></button>
  </div>
 </section>;
}
