import React,{useLayoutEffect,useRef,useState} from "react";
import {IconButton} from "@hetu/workbench-ui";

const monthStart=(day:Date)=>new Date(day.getFullYear(),day.getMonth(),1);
const addDays=(day:Date,count:number)=>new Date(day.getFullYear(),day.getMonth(),day.getDate()+count);
const sameDay=(a:Date,b:Date)=>a.toDateString()===b.toDateString();
const dayKey=(day:Date)=>`${day.getFullYear()}-${day.getMonth()+1}-${day.getDate()}`;
function addMonths(day:Date,count:number){const first=new Date(day.getFullYear(),day.getMonth()+count,1),last=new Date(first.getFullYear(),first.getMonth()+1,0).getDate();return new Date(first.getFullYear(),first.getMonth(),Math.min(day.getDate(),last));}

/** 月历使用本地日期、单一Tab停点和方向键规则，保存时才换算为时刻。 */
export function MonthCalendar({selected,onSelect,today,min,max,disabled=false}:{selected:Date;onSelect(day:Date):void;today:Date;min:Date;max:Date;disabled?:boolean}){
 const clamp=(day:Date)=>day<min?min:day>max?max:day;
 const [focused,setFocused]=useState(selected),[shown,setShown]=useState(()=>monthStart(selected)),grid=useRef<HTMLTableElement>(null),moved=useRef(true);
 const firstMonth=monthStart(min),lastMonth=monthStart(max),month=shown<firstMonth?firstMonth:shown>lastMonth?lastMonth:shown;
 const reachable=(day:Date)=>day.getMonth()===month.getMonth()&&day.getFullYear()===month.getFullYear()&&sameDay(day,clamp(day));
 const tabStop=reachable(focused)?focused:reachable(selected)?selected:clamp(month),caption=new Intl.DateTimeFormat("zh-CN",{year:"numeric",month:"long"}).format(month);
 const move=(day:Date)=>{const next=clamp(day);moved.current=true;setFocused(next);setShown(monthStart(next));};
 useLayoutEffect(()=>{if(moved.current){moved.current=false;grid.current?.querySelector<HTMLButtonElement>('[data-day="'+dayKey(tabStop)+'"]')?.focus({preventScroll:true});}},[focused,month.getTime(),tabStop.getTime()]);
 const cells:(Date|null)[]=Array.from({length:month.getDay()},()=>null),count=new Date(month.getFullYear(),month.getMonth()+1,0).getDate();
 for(let n=1;n<=count;n++)cells.push(new Date(month.getFullYear(),month.getMonth(),n));while(cells.length%7)cells.push(null);
 return <div className="bot-snooze-calendar"><header><span aria-live="polite">{caption}</span><div><IconButton icon="back" label="上个月" disabled={disabled||month<=firstMonth} onClick={()=>setShown(addMonths(month,-1))}/><IconButton icon="chevron" label="下个月" disabled={disabled||month>=lastMonth} onClick={()=>setShown(addMonths(month,1))}/></div></header>
  <table ref={grid} role="grid" aria-label={caption}><thead><tr role="row">{["日","一","二","三","四","五","六"].map(word=><th key={word} role="columnheader" scope="col" abbr={"星期"+word}>{word}</th>)}</tr></thead><tbody onKeyDown={event=>{
   if(disabled||event.nativeEvent.isComposing||event.keyCode===229||event.altKey||event.ctrlKey||event.metaKey)return;
   const next:Record<string,()=>Date>={ArrowLeft:()=>addDays(focused,-1),ArrowRight:()=>addDays(focused,1),ArrowUp:()=>addDays(focused,-7),ArrowDown:()=>addDays(focused,7),Home:()=>addDays(focused,-focused.getDay()),End:()=>addDays(focused,6-focused.getDay()),PageUp:()=>addMonths(focused,-1),PageDown:()=>addMonths(focused,1)};
   if(next[event.key]){event.preventDefault();event.stopPropagation();move(next[event.key]());}
  }}>{Array.from({length:cells.length/7},(_,row)=><tr key={row} role="row">{cells.slice(row*7,row*7+7).map((day,column)=><td key={column} role="gridcell" aria-selected={day?sameDay(day,selected):undefined}>{day&&<button type="button" data-day={dayKey(day)} aria-label={new Intl.DateTimeFormat("zh-CN",{year:"numeric",month:"long",day:"numeric",weekday:"long"}).format(day)} aria-current={sameDay(day,today)?"date":undefined} tabIndex={sameDay(day,tabStop)?0:-1} disabled={disabled||day<min||day>max} onFocus={()=>setFocused(day)} onClick={()=>onSelect(day)}>{day.getDate()}</button>}</td>)}</tr>)}</tbody></table>
 </div>;
}
