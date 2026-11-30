import React,{createContext,useContext,useEffect,useId,useLayoutEffect,useRef,useState} from "react";
import {Icon} from "@hetu/workbench-ui";
import type {AgentEngine,AgentModel} from "../agent-session-contract.ts";
import {externalProviders} from "../shared/external-ai.ts";
import {AgentProviderIcon} from "./agent-provider-icons.tsx";
import {AgentSpeedControl} from "./agent-speed-control.tsx";

export type AgentPickerValue={client:string;model?:string;reasoning_effort?:string;service_tier?:string|null};
export type AgentModelPickerRequest={id:string;consume():void};
export const AgentModelPickerRequests=createContext<AgentModelPickerRequest|undefined>(undefined);
const effortName:Record<string,string>={none:"无",minimal:"最低",low:"Low",medium:"Med",high:"High",xhigh:"XHigh",max:"Max",ultra:"极致"};
export const engineTitle=(client:string)=>client==="shell"?"终端":externalProviders.find(provider=>provider.id===client)?.label??"Agent";

/** 创建、Bot配置与会话模型共用Orca的图标标签、搜索、模型和强度选择。 */
export function AgentLaunchPicker({value,onChange,engines,models,loading=false,label="智能体",disabled=false,showEngine=true,allowDefault=true,customModelLabel,footer,onDefaultAction,onOpen,dismissKey,speed}:{value:AgentPickerValue;onChange(value:AgentPickerValue):void;engines:AgentEngine[];models:AgentModel[];loading?:boolean;label?:string;disabled?:boolean;showEngine?:boolean;allowDefault?:boolean;customModelLabel?:string;footer?:React.ReactNode;onDefaultAction?():void;onOpen?():void;dismissKey?:number;speed?:{value?:string|null;onChange(value:string|null):void};}){
 const root=useRef<HTMLDivElement>(null),popover=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null),search=useRef<HTMLInputElement>(null),drafts=useRef(new Map<string,AgentPickerValue>()),restoreFocus=useRef(false);
 const id=useId(),panelId=id+"-models";
 const [open,setOpen]=useState(false),[query,setQuery]=useState(""),[more,setMore]=useState(false),[position,setPosition]=useState<React.CSSProperties>({});
 const pickerRequest=useContext(AgentModelPickerRequests);
 const engine=engines.find(item=>item.id===value.client),chosen=models.find(item=>item.id===value.model);
 const filtered=models.filter(item=>(item.name+" "+item.id+" "+(item.description??"")).toLowerCase().includes(query.trim().toLowerCase())),visible=query||more||!showEngine?filtered:filtered.slice(0,5),showTabs=showEngine||engines.length>1;
 const close=()=>{restoreFocus.current=true;setOpen(false);};
 useEffect(()=>{if(open)close();},[dismissKey]);
 useEffect(()=>{
  if(!pickerRequest)return;pickerRequest.consume();if(disabled)return;
  if(open)(search.current??popover.current?.querySelector<HTMLElement>('[role="option"]'))?.focus();
  else{onOpen?.();setOpen(true);}
 },[pickerRequest?.id]);
 const chooseEngine=(client:string)=>{drafts.current.set(value.client,value);onChange(drafts.current.get(client)??{client});setQuery("");setMore(false);};
 useEffect(()=>{setQuery("");setMore(false);},[value.client]);
 useLayoutEffect(()=>{
  if(open){restoreFocus.current=false;(search.current??popover.current?.querySelector<HTMLElement>('[role="option"]'))?.focus();}
  else if(restoreFocus.current){restoreFocus.current=false;trigger.current?.focus();}
 },[open,value.client]);
 useLayoutEffect(()=>{
  // 异步保存会临时停用当前按钮；失败后恢复弹层焦点，Escape仍归当前选择器。
  if(open&&!disabled&&document.activeElement===document.body)(search.current??popover.current?.querySelector<HTMLElement>('[role="option"]:not(:disabled)'))?.focus();
 },[open,disabled]);
 useLayoutEffect(()=>{
  if(!open)return;
  const place=()=>{const anchor=trigger.current!.getBoundingClientRect(),width=Math.min(384,innerWidth-16),height=popover.current!.getBoundingClientRect().height,above=anchor.top-height-4,below=anchor.bottom+4;setPosition({width,left:Math.max(8,Math.min(showEngine?anchor.left:anchor.right-width,innerWidth-width-8)),top:Math.max(8,Math.min(!showEngine&&above>=8?above:below+height<=innerHeight-8?below:above,innerHeight-height-8))});};
  place();const observer=new ResizeObserver(place);observer.observe(popover.current!);window.addEventListener("resize",place);
  return()=>{observer.disconnect();window.removeEventListener("resize",place);};
 },[open]);
 useEffect(()=>{const down=(event:PointerEvent)=>{if(open&&!root.current?.contains(event.target as Node))setOpen(false);};document.addEventListener("pointerdown",down);return()=>document.removeEventListener("pointerdown",down);},[open]);
 return <div className="agent-launch-choice" ref={root}>
  <span id={id+"-label"}>{label}</span>
  <button ref={trigger} type="button" className="agent-engine-trigger" disabled={disabled} aria-labelledby={id+"-label "+id+"-selection"} aria-controls={open?id+"-picker":undefined} aria-haspopup="dialog" aria-expanded={open} onKeyDown={event=>{
   if(event.nativeEvent.isComposing||event.keyCode===229)return;
   if(event.key==="ArrowDown"){event.preventDefault();if(!open)onOpen?.();setOpen(true);}
   else if(!open&&!event.metaKey&&!event.ctrlKey&&!event.altKey&&event.key.length===1&&/\S/.test(event.key)){
    event.preventDefault();setQuery(event.key);setMore(false);onOpen?.();setOpen(true);
   }
  }} onClick={()=>{if(!open)onOpen?.();setOpen(!open);}}>{showEngine&&<AgentProviderIcon client={value.client}/>}<span id={id+"-selection"}>{showEngine?engineTitle(value.client):chosen?.name??value.model??"模型"}{value.model&&<span className="agent-launch-muted"> {showEngine?chosen?.name??value.model:""}{value.reasoning_effort?" "+(effortName[value.reasoning_effort]??value.reasoning_effort):""}</span>}</span><Icon name="chevron" size={12}/></button>
  {open&&<div id={id+"-picker"} ref={popover} style={position} className="agent-engine-picker" role="dialog" aria-label="选择引擎与模型" onKeyDown={event=>{
   if(event.nativeEvent.isComposing)return;
   if(event.key==="Escape"){event.preventDefault();event.stopPropagation();close();return;}
   if(event.key==="Tab"&&event.shiftKey&&event.target===search.current&&showTabs){event.preventDefault();popover.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();return;}
   if(["ArrowDown","ArrowUp","Home","End"].includes(event.key)&&!(event.target as HTMLElement).closest('[role="tablist"], [role="group"], .agent-custom-model')&&(!(event.target instanceof HTMLInputElement)||!["Home","End"].includes(event.key))){const items=[...popover.current!.querySelectorAll<HTMLButtonElement>('[role="option"]')];if(items.length){event.preventDefault();const index=items.indexOf(event.target as HTMLButtonElement),next=event.key==="Home"?0:event.key==="End"?items.length-1:(index+(event.key==="ArrowDown"?1:-1)+items.length)%items.length;items[next].focus();}}
   if(event.key==="Enter"&&!event.metaKey&&!event.ctrlKey&&event.target===search.current){event.preventDefault();onDefaultAction?.();}
  }}>
   {showTabs&&<div className="agent-engine-tabs" role="tablist" aria-label="引擎" onWheel={event=>{if(Math.abs(event.deltaY)>Math.abs(event.deltaX))event.currentTarget.scrollLeft+=event.deltaY;}} onKeyDown={event=>{
    if(event.nativeEvent.isComposing||event.key==="Escape")return;
    const items=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')],index=items.indexOf(event.target as HTMLButtonElement);
    if(["ArrowRight","ArrowLeft","Home","End"].includes(event.key)){event.preventDefault();event.stopPropagation();const next=event.key==="Home"?0:event.key==="End"?items.length-1:(index+(event.key==="ArrowRight"?1:-1)+items.length)%items.length;items[next]?.focus();}
    else if(event.key==="ArrowDown"||event.key==="Tab"&&!event.shiftKey){event.preventDefault();event.stopPropagation();(search.current??popover.current?.querySelector<HTMLElement>('[role="option"]'))?.focus();}
   }}>
    {engines.map(item=><button key={item.id} type="button" role="tab" aria-label={item.name} title={item.name+(item.available?"":" 未安装")} aria-selected={item.id===value.client} aria-controls={panelId} tabIndex={item.id===value.client?0:-1} data-available={item.available} onMouseDown={event=>event.preventDefault()} onClick={()=>chooseEngine(item.id)}><AgentProviderIcon client={item.id}/></button>)}
   </div>}
   <div id={panelId} className="agent-engine-panel" role="tabpanel" aria-label={engineTitle(value.client)}>
    {value.client!=="shell"&&<div className="agent-model-search"><Icon name="search" size={14}/><input ref={search} type="search" aria-label="搜索模型" placeholder={showEngine?"搜索 "+engineTitle(value.client)+" 模型…":"搜索模型…"} value={query} onChange={event=>setQuery(event.target.value)}/></div>}
    <div className="agent-model-options"><div className="agent-model-list" role="listbox" aria-label="可用模型" aria-busy={loading||disabled}>{allowDefault&&<button type="button" role="option" tabIndex={!value.model?0:-1} aria-selected={!value.model} disabled={disabled} onClick={()=>onChange({client:value.client})}><span className="agent-model-body"><span>{value.client==="shell"?"系统默认 Shell":"使用已配置的默认模型"}</span></span><span className="agent-model-check" aria-hidden>{!value.model&&<Icon name="checkmark" size={14}/>}</span></button>}{visible.map(item=><button type="button" role="option" aria-label={item.name} aria-describedby={item.description?id+"-description-"+item.id:undefined} tabIndex={item.id===value.model?0:-1} aria-selected={item.id===value.model} disabled={disabled} key={item.id} onMouseDown={event=>event.preventDefault()} onClick={()=>{search.current?.focus();if(item.id!==value.model)onChange({client:value.client,model:item.id,...(item.default_effort?{reasoning_effort:item.default_effort}:{})});}}><span className="agent-model-body"><span>{item.name}</span>{item.description&&<small id={id+"-description-"+item.id}>{item.description}</small>}</span><span className="agent-model-check" aria-hidden>{item.id===value.model&&<Icon name="checkmark" size={14}/>}</span></button>)}</div>{loading&&<p role="status">正在读取模型…</p>}{engine&&!engine.available&&<p role="status">当前引擎未安装</p>}{showEngine&&!query&&filtered.length>5&&<button className="agent-model-more" type="button" onClick={()=>setMore(!more)}>{more?"收起更多模型":"更多模型（"+(filtered.length-5)+"）"}<Icon name="chevron" size={12}/></button>}{query&&!filtered.length&&!loading&&<p role="status">没有匹配的模型</p>}</div>
    {customModelLabel&&(!models.length||value.model&&!chosen)&&<label className="agent-custom-model">模型<input aria-label={customModelLabel} maxLength={255} value={value.model??""} placeholder="原生引擎的模型名称" onChange={event=>onChange({...value,model:event.target.value})}/></label>}
    {!!chosen?.efforts.length&&<div className="agent-efforts" role="group" aria-label="推理强度"><span>推理强度</span><div>{chosen.efforts.map(effort=><button type="button" key={effort} disabled={disabled} title={chosen.effort_descriptions?.[effort]} aria-pressed={effort===(value.reasoning_effort??chosen.default_effort)} onMouseDown={event=>event.preventDefault()} onClick={()=>{search.current?.focus();onChange({...value,reasoning_effort:effort});}}>{effortName[effort]??effort}</button>)}</div></div>}
    {speed&&!!chosen?.service_tiers?.length&&<AgentSpeedControl tiers={chosen.service_tiers} value={speed.value===undefined?chosen.default_service_tier:speed.value} disabled={disabled} onChange={tier=>{search.current?.focus();speed.onChange(tier);}}/>}
    {footer&&<footer>{footer}</footer>}
   </div>
  </div>}
 </div>;
}
