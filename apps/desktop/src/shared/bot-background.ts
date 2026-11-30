export type BotBackgroundRun={run_id:string;kind:"memory-upkeep"};
export function validBotBackgroundRun(value:any):value is BotBackgroundRun{
 return !!value&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).length===2&&Object.keys(value).every(key=>["run_id","kind"].includes(key))&&value.kind==="memory-upkeep"&&typeof value.run_id==="string"&&/^botrun_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value.run_id);
}
