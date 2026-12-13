import React,{useRef,useState} from "react";
import {Icon} from "@hetu/workbench-ui";
import type {AgentModel} from "../agent-session-contract.ts";

// 顺序和拖动提交规则对应 effort-level-order 与 NativeChatEffortSlider。
const effortRank = new Map([
  ["none",0],["off",0],["minimal",1],["low",2],["medium",3],
  ["high",4],["xhigh",5],["max",6],["ultra",7]
]);
const effortLabel:Record<string,string> = {
  none:"无",off:"关闭",minimal:"最低",low:"Low",medium:"Med",high:"High",xhigh:"XHigh",max:"Max",ultra:"极致",default:"默认"
};
const rank=(value:string)=>effortRank.get(value.toLowerCase());
const isDefault=(value:string)=>value.toLowerCase()==="default";
function orderEffortLevels(choices:readonly string[]){
  const levels=choices.filter(value=>!isDefault(value));
  const ranked=levels.filter(value=>rank(value)!==undefined).sort((a,b)=>rank(a)!-rank(b)!);
  let next=0;
  return [...levels.map(value=>rank(value)===undefined?value:ranked[next++]!),...choices.filter(isDefault)];
}
const thumbWidth=22;
const keySteps:Readonly<Record<string,number>>={
  ArrowRight:1,ArrowUp:1,PageUp:1,ArrowLeft:-1,ArrowDown:-1,PageDown:-1,
};
type Drag={pointerId:number;start:number;value:string;fraction:number;moving:boolean;levels:string};

export function AgentEffortSlider({model,value,disabled,onChange}:{
  model:AgentModel;value?:string;disabled:boolean;onChange(value:string):void
}){
  const stops=orderEffortLevels(model.efforts);
  const levels=JSON.stringify(stops);
  const [drag,setDrag]=useState<Drag>(),[picked,setPicked]=useState<{from?:string;value:string}>();
  const selected=disabled&&picked&&picked.from===value?picked.value:value;
  const preview=drag?.levels===levels&&!disabled?drag:undefined;
  const active=preview?.value??selected;
  const index=active===undefined?-1:stops.indexOf(active);
  const fractionOf=(at:number)=>stops.length>1?Math.max(0,at)/(stops.length-1):0;
  const fraction=preview?.moving?preview.fraction:fractionOf(index);
  const off=disabled||!stops.length;
  const commit=(next:string|undefined)=>{
    if(off||next===undefined||next===value)return;
    setPicked({from:value,value:next});
    onChange(next);
  };
  const pointAt=(event:React.PointerEvent)=>{
    const bounds=event.currentTarget.getBoundingClientRect();
    const position=bounds.width<=thumbWidth?0:Math.min(1,Math.max(0,(event.clientX-bounds.left-thumbWidth/2)/(bounds.width-thumbWidth)));
    const at=Math.round(position*(stops.length-1));
    return {position,at};
  };
  const label=!stops.length?"—":active===undefined?"默认":effortLabel[active.toLowerCase()]??active;
  const position=(at:number)=>`calc(${thumbWidth/2}px + ${at} * (100% - ${thumbWidth}px))`;
  return <div className="agent-effort-slider">
    <span className="agent-effort-label" aria-hidden>{Object.values(effortLabel).map(text=><span key={text}>{text}</span>)}<strong>{label}</strong></span>
    <div role="slider" aria-label="推理强度" aria-disabled={off||undefined} aria-valuemin={0} aria-valuemax={Math.max(0,stops.length-1)}
      aria-valuenow={Math.max(0,index)} aria-valuetext={stops.length?label:"没有可用强度"} title={active?model.effort_descriptions?.[active]:undefined}
      tabIndex={off?undefined:0} className="agent-effort-track" data-dragging={preview?.moving||undefined}
      onPointerDown={event=>{
        if(off||event.button!==0||drag)return;
        event.preventDefault();
        event.currentTarget.focus({preventScroll:true});
        try{event.currentTarget.setPointerCapture(event.pointerId);}catch{/* 合成事件或指针已释放时仍允许完成滑块操作。 */}
        const {at}=pointAt(event);
        setDrag({pointerId:event.pointerId,start:event.clientX,value:stops[at],fraction:fractionOf(at),moving:false,levels});
      }}
      onPointerMove={event=>{
        if(!preview||preview.pointerId!==event.pointerId||!preview.moving&&Math.abs(event.clientX-preview.start)<3)return;
        const {at,position}=pointAt(event);
        setDrag({...preview,value:stops[at],fraction:position,moving:true});
      }}
      onPointerUp={event=>{
        if(drag?.pointerId!==event.pointerId)return;
        setDrag(undefined);
        if(preview)commit(preview.value);
      }}
      onPointerCancel={event=>{if(drag?.pointerId===event.pointerId)setDrag(undefined);}}
      onLostPointerCapture={event=>{if(drag?.pointerId===event.pointerId)setDrag(undefined);}}
      onKeyDown={event=>{
        if(event.nativeEvent.isComposing||event.keyCode===229||event.metaKey||event.ctrlKey||event.altKey)return;
        const step=keySteps[event.key];
        const next=step!==undefined?Math.min(stops.length-1,Math.max(0,index+step)):event.key==="Home"?0:event.key==="End"?stops.length-1:undefined;
        if(next===undefined)return;
        event.preventDefault();
        event.stopPropagation();
        commit(stops[next]);
      }}>
      <span className="agent-effort-rail" aria-hidden>{index>=0&&<span style={{width:position(fraction)}}/>}</span>
      {stops.map((stop,at)=><span className="agent-effort-stop" key={stop} aria-hidden data-on={index>=0&&fractionOf(at)<=fraction+.001} style={{left:position(fractionOf(at))}}/>)}
      {index>=0&&<span className="agent-effort-thumb" aria-hidden style={{left:position(fraction)}}/>}
    </div>
  </div>;
}

/** Fast单档复用参考切换；多个原生档位使用独立列表，Escape只关闭子菜单。 */
export function AgentSpeedControl({tiers,value,disabled,onChange}:{tiers:NonNullable<AgentModel["service_tiers"]>;value?:string|null;disabled:boolean;onChange(value:string|null):void}){
 const menu=useRef<HTMLDetailsElement>(null),trigger=useRef<HTMLElement>(null),picked=tiers.find(tier=>tier.id===value);
 const fast=tiers.length===1&&["fast","priority"].includes(tiers[0].id)?tiers[0]:undefined;
 return <div className="agent-speed" role="group" aria-label="速度">{fast?<button type="button" disabled={disabled} title={fast.description} aria-pressed={!!picked} onClick={()=>onChange(picked?null:fast.id)}><Icon name="zap" size={12}/>{fast.name}</button>:<details ref={menu} onKeyDown={event=>{if(event.key==="Escape"&&!event.nativeEvent.isComposing&&menu.current?.open){event.preventDefault();event.stopPropagation();menu.current.open=false;trigger.current?.focus();}}}>
  <summary ref={trigger} aria-label="选择速度" onClick={event=>{if(disabled)event.preventDefault();}} aria-disabled={disabled}>{picked?.name??(value===null?"标准":"速度")}<Icon name="chevron" size={12}/></summary>
  <div role="menu" aria-label="速度档位">{[{id:null,name:"标准",description:"使用引擎标准速度。"},...tiers].map(tier=><button type="button" role="menuitemradio" aria-checked={value===tier.id} disabled={disabled} key={tier.id??"standard"} title={tier.description} onClick={()=>{menu.current!.open=false;trigger.current?.focus();onChange(tier.id);}}>{tier.name}{value===tier.id&&<Icon name="check" size={12}/>}</button>)}</div>
 </details>}</div>;
}
