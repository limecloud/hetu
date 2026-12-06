/** 本地时刻仅用于选择，保存和恢复仍沿原until_ms及Core的365天预算。 */
export const snoozeMaxMs=365*24*60*60_000;
export const snoozeAt=(day:Date,minutes:number)=>new Date(day.getFullYear(),day.getMonth(),day.getDate(),0,minutes).getTime();
export function snoozeSlots(day:Date,now:number){
 const slots:number[]=[];
 for(let minutes=0;minutes<1440;minutes+=15){const until=snoozeAt(day,minutes),wall=new Date(until);if(until>now&&until<=now+snoozeMaxMs&&wall.getHours()*60+wall.getMinutes()===minutes)slots.push(minutes);}
 return slots;
}
export function snoozeSlot(day:Date,minutes:number,now:number){const slots=snoozeSlots(day,now);return slots.find(slot=>slot>=minutes)??slots.at(-1)??null;}
export function snoozeRange(now:number){
 const first=new Date(now);first.setHours(0,0,0,0);if(!snoozeSlots(first,now).length)first.setDate(first.getDate()+1);
 const last=new Date(now+snoozeMaxMs);last.setHours(0,0,0,0);return {first,last};
}
export function snoozePresets(now:number,picker=false){
 const today=new Date(now),tomorrow=new Date(now),monday=new Date(now),week=new Date(now);
 tomorrow.setDate(today.getDate()+1);monday.setDate(today.getDate()+((8-today.getDay())%7||7));week.setDate(today.getDate()+7);
 const later=new Date(now);later.setHours(today.getHours()<17?18:today.getHours()+3+(today.getMinutes()>0?1:0),0,0,0);
 const options=[{label:today.getHours()<17?"今天稍晚":"3 小时后",at:later.getTime()},{label:"明天上午 9 点",at:snoozeAt(tomorrow,540)},{label:"下周一上午 9 点",at:snoozeAt(monday,540)}];
 return picker?[...options.filter(option=>option.at!==snoozeAt(week,540)),{label:"一周后",at:snoozeAt(week,540)}]:options;
}
export function snoozeTime(until:number,now:number){
 const time={hour:"numeric",minute:"2-digit"} as const,day=new Date(until),today=new Date(now);
 return new Intl.DateTimeFormat("zh-CN",day.toDateString()===today.toDateString()?time:until-now<6*86400000?{weekday:"short",...time}:{month:"short",day:"numeric",...time}).format(until);
}
