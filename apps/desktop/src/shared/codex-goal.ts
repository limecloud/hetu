export const CODEX_GOAL_STATUSES=["active","paused","blocked","complete","usageLimited","budgetLimited"] as const;
export type CodexGoalStatus=typeof CODEX_GOAL_STATUSES[number];
/** 原生目标保留提供方秒级时间与计数，不转换成作品任务。 */
export type CodexThreadGoal={threadId:string;objective:string;status:CodexGoalStatus;tokenBudget:number|null;tokensUsed:number;timeUsedSeconds:number;createdAt:number;updatedAt:number};
export type CodexGoalChange={kind:"set";objective:string}|{kind:"status";status:"active"|"paused"}|{kind:"clear"};
const count=(value:unknown):value is number=>typeof value==="number"&&Number.isSafeInteger(value)&&value>=0;
const objective=(value:unknown):value is string=>typeof value==="string"&&!!value.trim()&&value.length<=4000&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);

export function readCodexGoal(value:unknown,threadId:string):CodexThreadGoal|null{
 if(value===null)return null;
 const row=value as Partial<CodexThreadGoal>|undefined;
 if(!row||Array.isArray(row)||row.threadId!==threadId||!objective(row.objective)||!CODEX_GOAL_STATUSES.includes(row.status as CodexGoalStatus)||![row.tokensUsed,row.timeUsedSeconds,row.createdAt,row.updatedAt].every(count)||row.tokenBudget!==undefined&&row.tokenBudget!==null&&!count(row.tokenBudget)||row.updatedAt!<row.createdAt!)throw Error("原生目标与当前线程不一致或记录无效，已保留原目标。");
 return {threadId,objective:row.objective,status:row.status as CodexGoalStatus,tokenBudget:row.tokenBudget??null,tokensUsed:row.tokensUsed!,timeUsedSeconds:row.timeUsedSeconds!,createdAt:row.createdAt!,updatedAt:row.updatedAt!};
}

export function codexGoalCommand(argumentsText:string):CodexGoalChange{
 if(typeof argumentsText!=="string")throw Error("原目标输入无效。");
 const value=argumentsText.trim();
 if(value==="pause")return {kind:"status",status:"paused"};
 if(value==="resume")return {kind:"status",status:"active"};
 if(value==="clear")return {kind:"clear"};
 if(!objective(value))throw Error("请输入1～4000字的目标；暂停、恢复或清除使用pause、resume或clear。");
 return {kind:"set",objective:value};
}

export function validCodexGoalChange(value:unknown):value is CodexGoalChange{
 const row=value as Partial<CodexGoalChange>|undefined;
 if(!row||Array.isArray(row))return false;
 return row.kind==="clear"&&Object.keys(row).length===1||row.kind==="status"&&["active","paused"].includes(row.status!)&&Object.keys(row).length===2||row.kind==="set"&&objective(row.objective)&&Object.keys(row).length===2;
}
export const codexGoalStartsWork=(change:CodexGoalChange)=>change.kind==="set"||change.kind==="status"&&change.status==="active";
export function codexGoalStatusChange(status:CodexGoalStatus):"active"|"paused"|undefined{
 return status==="active"?"paused":["paused","blocked","usageLimited"].includes(status)?"active":undefined;
}
export function codexGoalLabel(status:CodexGoalStatus,running:boolean):string|undefined{
 return {active:running?"正在执行目标":"已设置目标",paused:"目标已暂停",blocked:"目标受阻",usageLimited:"目标达到用量限制",budgetLimited:"目标达到预算",complete:undefined}[status];
}
export function codexGoalElapsed(goal:CodexThreadGoal,now:number,runningSince?:number){
 const seconds=goal.timeUsedSeconds+(goal.status==="active"&&runningSince!==undefined?Math.max(0,Math.floor(now/1000-Math.max(goal.updatedAt,runningSince/1000))):0);
 const hours=Math.floor(seconds/3600),minutes=Math.floor(seconds%3600/60);
 return hours?`${hours}小时${minutes}分`:minutes?`${minutes}分${seconds%60}秒`:`${seconds}秒`;
}
