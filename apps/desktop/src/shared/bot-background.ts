export type BotBackgroundRun={run_id:string;kind:"memory-upkeep"|"look-around"|"slack"|"linear"|"github"};
export function connectorKind(run?:BotBackgroundRun){
  return run?.kind === "slack" || run?.kind === "linear" || run?.kind === "github" ? run.kind : undefined;
}
export function botBackgroundDuration(run:BotBackgroundRun){return run.kind==="look-around"?600_000:120_000;}
export function validBotBackgroundRun(value:any):value is BotBackgroundRun{
 return !!value&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).length===2&&Object.keys(value).every(key=>["run_id","kind"].includes(key))&&["memory-upkeep","look-around","slack","linear","github"].includes(value.kind)&&typeof value.run_id==="string"&&/^botrun_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.run_id);
}
