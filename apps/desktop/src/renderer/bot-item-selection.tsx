import React,{useLayoutEffect,useMemo,useRef,useState} from "react";
import {Icon,IconButton,type IconName} from "@hetu/workbench-ui";
import {itemStatuses,type BotItem,type BotItemStatus} from "../shared/bot-items.ts";
import {snoozePresets,snoozeTime} from "../shared/bot-item-snooze.ts";
export const itemStatusIcon:Record<BotItemStatus,IconName>={planned:"circle-dashed",working:"play",waiting:"pause",needs_you:"message-circle-question",done:"checkmark",canceled:"close"};

/** 菜单打开时固定本地时刻，延后保持原状态且不唤醒模型。 */
function SnoozeOptions({open,disabled,snoozed,onSnooze,onPickTime}:{open:boolean;disabled:boolean;snoozed:boolean;onSnooze(until:number|null):void;onPickTime():void}){
 const now=useMemo(()=>Date.now(),[open]),options=snoozePresets(now);
 return <>{options.map(option=><button type="button" key={option.label} disabled={disabled} onClick={()=>onSnooze(option.at)}><span>{option.label}</span><small aria-hidden>{snoozeTime(option.at,now)}</small></button>)}<button type="button" disabled={disabled} onClick={onPickTime}>选择时间…</button>{snoozed&&<button type="button" disabled={disabled} onClick={()=>onSnooze(null)}>取消延后</button>}</>;
}
/** 与新建聊天菜单一样脱离滚动裁切，并根据触发点的可用空间展开。 */
function ItemMenu({label,disabled,above=false,trigger,children}:{label:string;disabled:boolean;above?:boolean;trigger:React.ReactNode;children(open:boolean):React.ReactNode}){
 const menu=useRef<HTMLDetailsElement>(null),[open,setOpen]=useState(false),[position,setPosition]=useState<React.CSSProperties>({});
 useLayoutEffect(()=>{
  if(!open)return;
  const anchor=menu.current!.querySelector<HTMLElement>("summary")!,panel=menu.current!.querySelector<HTMLElement>(".menu-panel")!;
  const place=()=>{
   const bounds=anchor.getBoundingClientRect(),size=panel.getBoundingClientRect(),up=bounds.top-size.height-4,down=bounds.bottom+4;
   setPosition({left:Math.max(8,Math.min(bounds.left+(bounds.width-size.width)/2,innerWidth-size.width-8)),top:Math.max(8,Math.min(above&&up>=8?up:down+size.height<=innerHeight-8?down:up,innerHeight-size.height-8))});
  };
  place();const observer=new ResizeObserver(place);observer.observe(anchor);observer.observe(panel);window.addEventListener("resize",place);window.addEventListener("scroll",place,true);
  return()=>{observer.disconnect();window.removeEventListener("resize",place);window.removeEventListener("scroll",place,true);};
 },[open,above]);
 return <details ref={menu} className="popover-menu bot-item-action-menu" onToggle={event=>setOpen(event.currentTarget.open)}><summary aria-label={label} aria-expanded={open} aria-disabled={disabled||undefined} onClick={event=>{if(disabled)event.preventDefault();}} onKeyDown={event=>{if(disabled&&["Enter"," ","ArrowDown","ArrowUp","Home","End"].includes(event.key)){event.preventDefault();event.stopPropagation();}}}>{trigger}</summary><div className="menu-panel" style={position}>{children(open)}</div></details>;
}
export function BotItemSnoozeMenu({label,disabled,snoozed,onSnooze,onPickTime}:{label:string;disabled:boolean;snoozed:boolean;onSnooze(until:number|null):void;onPickTime():void}){
 return <ItemMenu label={label} disabled={disabled} trigger={<Icon name="pause" size={14}/>}>{open=><SnoozeOptions open={open} disabled={disabled} snoozed={snoozed} onSnooze={onSnooze} onPickTime={onPickTime}/>}</ItemMenu>;
}
export function BotItemSelection({items,disabled,onStatus,onSnooze,onPickTime,onClear}:{items:BotItem[];disabled:boolean;onStatus(status:BotItemStatus):void;onSnooze(until:number|null):void;onPickTime():void;onClear():void}){
 const active=items.filter(item=>!["done","canceled"].includes(item.status)),closed=active.length!==items.length;
 return <div className="bot-item-selection" role="group" aria-label="所选事项操作">
  <strong>已选 {items.length} 项</strong><ItemMenu label="批量移至" disabled={disabled} above trigger={<>移至<Icon name="chevron" size={12}/></>}>{open=><>
   <div className="bot-item-selection-label">将 {items.length} 项移至</div>
   {Object.entries(itemStatuses).map(([value,label])=><button type="button" key={value} disabled={disabled||closed&&!["planned","working"].includes(value)} onClick={()=>onStatus(value as BotItemStatus)}><Icon name={itemStatusIcon[value as BotItemStatus]} size={14}/>{label}</button>)}
   {active.length>0&&<><div className="bot-item-selection-divider"/><SnoozeOptions open={open} disabled={disabled} snoozed={active.some(item=>!!item.snoozed_until)} onSnooze={onSnooze} onPickTime={onPickTime}/></>}
  </>}</ItemMenu><IconButton icon="close" label="清除事项选择" disabled={disabled} onClick={onClear}/>
 </div>;
}
