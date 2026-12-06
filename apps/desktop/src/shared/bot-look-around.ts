export const lookHours={"every-4h":[8,12,16,20],"every-2h":[8,10,12,14,16,18,20],"twice-daily":[8,13],mornings:[8]} as const;
export type LookEvery=keyof typeof lookHours;
export type BotLookAround={enabled:boolean;every:LookEvery;weekdays_only:boolean;focus:string;since_ms?:number};
export const lookDefaults:BotLookAround={enabled:true,every:"every-4h",weekdays_only:true,focus:""};
export const lookLabels:Record<LookEvery,string>={"every-4h":"每 4 小时一次，上午 8 点至晚上 8 点","every-2h":"每 2 小时一次，上午 8 点至晚上 8 点","twice-daily":"每天两次，上午 8 点和下午 1 点",mornings:"每天上午 8 点"};
export function validLookSetting(value:any):value is BotLookAround{return !!value&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).every(key=>["enabled","every","weekdays_only","focus"].includes(key))&&typeof value.enabled==="boolean"&&Object.hasOwn(lookHours,value.every)&&typeof value.weekdays_only==="boolean"&&typeof value.focus==="string"&&[...value.focus].length<=500&&!/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value.focus);}
export function lookInterval(every:LookEvery){const hours:readonly number[]=lookHours[every];return ((hours[1]??hours[0]+24)-hours[0])*3_600_000;}
export function lookSlot(setting:BotLookAround,now:number):number|undefined{
 const date=new Date(now),day=date.getDay();if(setting.weekdays_only&&(day===0||day===6))return;
 let slot:number|undefined;for(const hour of lookHours[setting.every]){const at=new Date(now);at.setHours(hour,0,0,0);if(at.getTime()<=now)slot=at.getTime();}return slot;
}
export function lookDue(setting:BotLookAround,state:any,now:number):number|undefined{
 if(!setting.enabled||state.effective_enabled===false||state.active_run_id||state.armed_at_ms==null||state.retry_after_ms>now)return;
 const slot=lookSlot(setting,now);if(slot===undefined||slot<state.armed_at_ms+lookInterval(setting.every)||slot<(setting.since_ms??0)||state.checked_at_ms>=slot||state.last_started_ms!=null&&slot-state.last_started_ms<3_600_000)return;
 return slot;
}
export function nextLook(setting:BotLookAround,state:any,now:number):number|undefined{
 if(!setting.enabled||state.armed_at_ms==null||state.active_run_id||state.effective_enabled===false)return;
 if(lookDue(setting,state,now)!==undefined)return now;
 if(state.retry_after_ms>now&&lookDue(setting,state,state.retry_after_ms)!==undefined)return state.retry_after_ms;
 for(let day=0;day<8;day++)for(const hour of lookHours[setting.every]){const date=new Date(now);date.setDate(date.getDate()+day);date.setHours(hour,0,0,0);const at=date.getTime();if(at>now&&lookDue(setting,state,at)!==undefined)return at;}
}
