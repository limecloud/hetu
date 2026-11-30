import React,{useRef} from "react";
import {Icon} from "@hetu/workbench-ui";
import type {AgentModel} from "../agent-session-contract.ts";

/** Fast单档复用参考切换；多个原生档位使用独立列表，Escape只关闭子菜单。 */
export function AgentSpeedControl({tiers,value,disabled,onChange}:{tiers:NonNullable<AgentModel["service_tiers"]>;value?:string|null;disabled:boolean;onChange(value:string|null):void}){
 const menu=useRef<HTMLDetailsElement>(null),trigger=useRef<HTMLElement>(null),picked=tiers.find(tier=>tier.id===value);
 const fast=tiers.length===1&&["fast","priority"].includes(tiers[0].id)?tiers[0]:undefined;
 return <div className="agent-speed" role="group" aria-label="速度"><span>速度</span>{fast?<button type="button" disabled={disabled} title={fast.description} aria-pressed={!!picked} onClick={()=>onChange(picked?null:fast.id)}><Icon name="zap" size={12}/>{fast.name}</button>:<details ref={menu} onKeyDown={event=>{if(event.key==="Escape"&&!event.nativeEvent.isComposing&&menu.current?.open){event.preventDefault();event.stopPropagation();menu.current.open=false;trigger.current?.focus();}}}>
  <summary ref={trigger} aria-label="选择速度" onClick={event=>{if(disabled)event.preventDefault();}} aria-disabled={disabled}>{picked?.name??(value===null?"标准":"速度")}<Icon name="chevron" size={12}/></summary>
  <div role="menu" aria-label="速度档位">{[{id:null,name:"标准",description:"使用引擎标准速度。"},...tiers].map(tier=><button type="button" role="menuitemradio" aria-checked={value===tier.id} disabled={disabled} key={tier.id??"standard"} title={tier.description} onClick={()=>{menu.current!.open=false;trigger.current?.focus();onChange(tier.id);}}>{tier.name}{value===tier.id&&<Icon name="check" size={12}/>}</button>)}</div>
 </details>}</div>;
}
