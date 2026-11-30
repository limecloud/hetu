export type BotUpkeepFrequency="night"|"week";
export type BotMemoryUpkeep={enabled:boolean;every:BotUpkeepFrequency;since_ms?:number};
export type BotUpkeepTiming={
 enabled:boolean;every:BotUpkeepFrequency;since_ms:number;
 checked_at_ms?:number;through_ms?:number;offered_at_ms?:number;
 runs:{run_id:string;started_ms:number;ended_ms?:number;missed?:"sleep"|"usage";resets_at_ms?:number}[];
};
const DAY=24*60*60*1000,RETRY_AFTER=15*60*1000;

/** 本地日历推进保留夏令时；唤醒只考虑当前夜晚，不追赶已错过的全部时段。 */
export function upkeepSlot(now:number){
 if(!Number.isSafeInteger(now)||now<0)throw Error("计划运行时间无效。");
 const date=new Date(now);date.setHours(3,0,0,0);
 if(date.getTime()>now){date.setDate(date.getDate()-1);date.setHours(3,0,0,0);}
 return date.getTime();
}

/** 到期仅表示可以核对原运行与新聊天；不能据此重发休眠或用量中断的输入。 */
export function upkeepDue(state:BotUpkeepTiming,now:number){
 const from=upkeepSlot(now);if(!state.enabled||(state.offered_at_ms??0)>from)return false;
 const until=new Date(from);until.setHours(8,0,0,0);
 if((state.checked_at_ms??0)>=from||now>=until.getTime()&&state.since_ms>from)return false;
 const current=state.runs.filter(run=>run.started_ms>=from);
 if(current.some(run=>run.missed===undefined))return false;
 const missed=current.at(-1);
 if(missed&&now-(missed.ended_ms??missed.started_ms)<RETRY_AFTER)return false;
 if(state.runs.some(run=>run.missed==="usage"&&run.resets_at_ms!==undefined&&run.resets_at_ms>now))return false;
 return state.every==="night"||(state.through_ms??0)<from-6*DAY;
}
