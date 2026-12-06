import React,{useEffect,useId,useLayoutEffect,useRef,useState} from "react";
import {Icon,IconButton} from "@hetu/workbench-ui";
import {snoozeAt,snoozeMaxMs,snoozePresets,snoozeRange,snoozeSlot,snoozeSlots,snoozeTime} from "../shared/bot-item-snooze.ts";
import {MonthCalendar} from "./month-calendar.tsx";
import "./bot-item-snooze.css";

export function BotItemSnoozeDialog({visible,busy,pending,error,recovery,onClose,onSubmit}:{visible:boolean;busy:boolean;pending:boolean;error:string;recovery:React.ReactNode;onClose():void;onSubmit(until:number):Promise<void>}){
 const title=useId(),summary=useId();
 const [now,setNow]=useState(Date.now),[picking,setPicking]=useState(false),[day,setDay]=useState(()=>{const day=new Date();day.setDate(day.getDate()+1);day.setHours(0,0,0,0);return day;}),[minutes,setMinutes]=useState(540);
 const dialog=useRef<HTMLDialogElement>(null),locked=busy||pending,range=snoozeRange(now),picked=day<range.first?range.first:day>range.last?range.last:day,slot=snoozeSlot(picked,minutes,now),until=slot===null?null:snoozeAt(picked,slot);
 useLayoutEffect(()=>{const element=dialog.current!;if(visible&&!element.open){element.showModal();element.querySelector<HTMLButtonElement>(".bot-snooze-presets button")?.focus();}else if(!visible&&element.open)element.close();return()=>{element.close();};},[visible]);
 useEffect(()=>{if(!visible)return;const update=()=>setNow(Date.now());update();const timer=setInterval(update,30000);window.addEventListener("focus",update);document.addEventListener("visibilitychange",update);return()=>{clearInterval(timer);window.removeEventListener("focus",update);document.removeEventListener("visibilitychange",update);};},[visible]);
 const submit=(at:number)=>{const current=Date.now();setNow(current);if(!locked&&at>current&&at<=current+snoozeMaxMs)void onSubmit(at);};
 return <dialog ref={dialog} className="bot-item-snooze-dialog" aria-labelledby={title} onCancel={event=>{event.preventDefault();event.stopPropagation();if(!busy)onClose();}} onKeyDown={event=>event.stopPropagation()}>
  <header><h4 id={title}>延后至</h4><IconButton icon="close" label="关闭延后时间" disabled={busy} onClick={onClose}/></header>
  {picking?<form onSubmit={event=>{event.preventDefault();if(until!==null)submit(until);}}>
   <MonthCalendar selected={picked} onSelect={setDay} today={new Date(now)} min={range.first} max={range.last} disabled={locked}/>
   <label className="bot-snooze-time">时间<select aria-label="延后时间" value={slot??""} disabled={locked||slot===null} onChange={event=>setMinutes(Number(event.target.value))}>{slot===null&&<option value="">暂无可用时间</option>}{snoozeSlots(picked,now).map(value=><option key={value} value={value}>{new Intl.DateTimeFormat("zh-CN",{hour:"numeric",minute:"2-digit"}).format(snoozeAt(picked,value))}</option>)}</select></label>
   <footer><span className="bot-snooze-summary" id={summary}>{until===null?"当天没有可用时间":snoozeTime(until,now)}</span><button type="button" disabled={busy} onClick={()=>setPicking(false)}>返回</button><button type="submit" className="primary" disabled={locked||until===null} aria-describedby={summary}>延后</button></footer>
  </form>:<div className="bot-snooze-presets">{snoozePresets(now,true).map(option=><button type="button" key={option.label} disabled={locked} onClick={()=>submit(option.at)}><span>{option.label}</span><time dateTime={new Date(option.at).toISOString()}>{snoozeTime(option.at,now)}</time></button>)}<hr/><button type="button" disabled={locked} onClick={()=>setPicking(true)}><svg aria-hidden width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M8 2v4M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01M16 18h.01"/></svg><span>自定义时间</span><Icon name="chevron" size={16}/></button></div>}
  {error&&<p role="alert" className="bot-items-error">{error}</p>}{pending&&recovery}
 </dialog>;
}
