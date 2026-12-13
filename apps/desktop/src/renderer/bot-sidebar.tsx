import React,{useEffect,useRef,useState} from "react";
import {mostUrgent,type BotActivity,type BotState} from "../shared/bot-activity.ts";
import {desktop} from "./bridge.ts";
import {workChoiceKey} from "./agent-business.tsx";
import {botActivity} from "./bot-configuration.tsx";
import {IconButton} from "@hetu/workbench-ui";
import type {BotNavigationItem} from "./execution-navigation.tsx";
import {matchPreview,normalizeSearch,searchTerms,composing} from "./session-search.ts";
import {AgentProviderIcon} from "./agent-provider-icons.tsx";

type Layout={order:string[];groups:Record<string,string>;collapsed:string[]};
const layoutChanges=new EventTarget();
const activityLabel=(state?:BotState)=>state?botActivity("active",state,Number(state==="waiting"),"").label:undefined;
function readLayout(key:string):Layout{
  try{
    const saved=JSON.parse(localStorage.getItem(key)??"null");
    if(Array.isArray(saved?.order)&&Array.isArray(saved.collapsed)&&saved.groups&&typeof saved.groups==="object"&&Object.values(saved.groups).every(value=>typeof value==="string"))return saved;
  }catch{/* 无存储时保留本次视图。 */}
  return {order:[],groups:{},collapsed:[]};
}
function highlight(value:string,terms:string[]){
  if(!terms.length)return value;
  const pattern=new RegExp("("+terms.map(term=>term.replace(/[.*+?^${}()|[\]\\]/g,"\\$&")).join("|")+")","giu");
  return value.split(pattern).map((chunk,index)=>index%2?<mark key={index}>{chunk}</mark>:chunk);
}
export function BotSidebar({bots,scope,query,selected,busy,open,children}:{bots:BotNavigationItem[];scope:string;query:string;selected?:string;busy?:boolean;open(id:string):void;children:React.ReactNode}){
  const key="hetu-bot-sidebar:"+scope;
  const [live,setLive]=useState(new Map<string,BotState>());
  useEffect(()=>desktop.onAgentSession(event=>{
    if(event?.type!=="bots/session-states")return;
    const next=new Map<string,BotState>();
    for(const row of event.activity as BotActivity[]){
      if(workChoiceKey(row.work_ref)===scope)next.set(row.bot_id,row.state);
    }
    setLive(previous=>previous.size===next.size&&[...next].every(([id,state])=>previous.get(id)===state)?previous:next);
  },true),[scope]);
  const [layout,setLayout]=useState(()=>readLayout(key)),[editing,setEditing]=useState<string>();
  useEffect(()=>{
    const receive=(event:Event)=>setLayout((event as CustomEvent<Layout>).detail);
    const reload=(event:StorageEvent)=>{if(event.key===key)setLayout(readLayout(key));};
    layoutChanges.addEventListener(key,receive);window.addEventListener("storage",reload);
    return()=>{layoutChanges.removeEventListener(key,receive);window.removeEventListener("storage",reload);};
  },[key]);
  const drag=useRef<{id:string;section:boolean}>(),terms=searchTerms(query);
  const [hint,setHint]=useState<{id:string;edge:"before"|"after"|"join"}>();
  const finishDrag=()=>{drag.current=undefined;setHint(undefined);};
  const save=(next:Layout)=>{
    layoutChanges.dispatchEvent(new CustomEvent(key,{detail:next}));
    try{localStorage.setItem(key,JSON.stringify(next));}catch{/* 仅保留本次视图。 */}
  };
  const ranks=new Map(layout.order.map((id,index)=>[id,index]));
  const rank=(id:string)=>ranks.get(id)??Infinity;
  const ordered=[...bots].sort((a,b)=>rank(a.id)-rank(b.id));
  const matches=(value:string)=>terms.every(term=>normalizeSearch(value).includes(term));
  const group=(id:string)=>layout.groups[id]??"";
  const visible=ordered.filter(bot=>matches([bot.name,bot.purpose,group(bot.id)].join(" ")));
  if(terms.length)visible.sort((a,b)=>Number(matches(b.name))-Number(matches(a.name)));
  const sections=new Map<string,{name:string;members:BotNavigationItem[]}>();
  for(const bot of visible){
    const name=terms.length?"":group(bot.id);
    const id=terms.length?"search":name?"group:"+name:bot.id;
    if(!sections.has(id))sections.set(id,{name,members:[]});
    sections.get(id)!.members.push(bot);
  }
  const keys=[...sections.keys()];
  const moveSection=(from:string,to:string)=>{
    const index=keys.indexOf(from),dest=keys.indexOf(to);
    if(terms.length||index<0||dest<0||index===dest)return;
    const sorted=keys.slice();sorted.splice(index,1);sorted.splice(dest,0,from);
    save({...layout,order:sorted.flatMap(id=>sections.get(id)!.members.map(bot=>bot.id))});
  };
  const move=(from:string,to:string)=>{
    const order=ordered.map(bot=>bot.id),index=order.indexOf(from),dest=order.indexOf(to);
    if(terms.length||index<0||dest<0||dest===index)return;
    order.splice(index,1);order.splice(dest,0,from);
    save({...layout,order,groups:{...layout.groups,[from]:group(to)}});
  };
  const draggable=(id:string,section:boolean,sectionId:string)=>({
    draggable:!terms.length&&!busy&&!editing,
    onDragStart:(event:React.DragEvent)=>{drag.current={id,section};event.dataTransfer.effectAllowed="move";event.dataTransfer.setData("application/x-hetu-bot-row","move");},
    onDragEnd:finishDrag,
    onDragLeave:(event:React.DragEvent)=>{
      if(!(event.relatedTarget instanceof Node&&event.currentTarget.contains(event.relatedTarget)))setHint(undefined);
    },
    onDragOver:(event:React.DragEvent)=>{
      const source=drag.current;
      if(!source||busy||editing||terms.length)return;
      event.preventDefault();
      const whole=source.section&&sections.get(source.id)?.name;
      const target=sections.get(sectionId)!;
      const join=!whole&&target.name&&target.name!==group(source.id);
      const targetId=whole||join?sectionId:id;
      const destination=section?target.members[0].id:id;
      if(whole?source.id===sectionId:source.id===destination)return setHint(undefined);
      const after=whole?keys.indexOf(source.id)<keys.indexOf(sectionId):ordered.findIndex(bot=>bot.id===source.id)<ordered.findIndex(bot=>bot.id===destination);
      const edge=join?"join":after?"after":"before";
      setHint(old=>old?.id===targetId&&old.edge===edge?old:{id:targetId,edge});
    },
    onDrop:(event:React.DragEvent)=>{
      const source=drag.current;if(!source)return;
      event.preventDefault();finishDrag();
      if(busy||editing)return;
      if(source.section&&sections.get(source.id)?.name)moveSection(source.id,sectionId);
      else if(!section)move(source.id,id);
      else move(source.id,sections.get(sectionId)!.members[0].id);
    },
  });
  const moveKey=(event:React.KeyboardEvent,action:(delta:number)=>void)=>{
    if(terms.length||busy||editing||composing(event.nativeEvent)||!event.altKey||!["ArrowUp","ArrowDown"].includes(event.key))return;
    event.preventDefault();event.stopPropagation();action(event.key==="ArrowUp"?-1:1);
  };
  return <>{keys.map((sectionId,position)=>{
    const {name,members}=sections.get(sectionId)!;
    const closed=!!name&&layout.collapsed.includes(name);
    const summary=name&&activityLabel(mostUrgent(new Set(members.flatMap(bot=>bot.status==="active"&&live.has(bot.id)?[live.get(bot.id)!]:[]))));
    return <div key={sectionId} data-bot-drop={hint?.id===sectionId?hint.edge:undefined}>
      {!!name&&<button className="execution-group-toggle bot-subgroup" aria-expanded={!closed} {...draggable(sectionId,true,sectionId)}
        onKeyDown={event=>moveKey(event,delta=>moveSection(sectionId,keys[position+delta]))}
        onClick={()=>save({...layout,collapsed:closed?layout.collapsed.filter(item=>item!==name):[...layout.collapsed,name]})}>
        <span>{name} ({members.length})</span>{summary&&<span role="img" className="execution-status-dot" data-state={summary} title={summary} aria-label={summary}/>}
      </button>}
      {!closed&&members.map((bot,index)=>{
        const runtime=activityLabel(live.get(bot.id))??bot.runtime;
        const label=bot.status==="paused"?"已停用":bot.status!=="active"?"已归档":runtime??"已启用";
        return <div key={bot.id} data-bot-drop={name&&hint?.id===bot.id?hint.edge:undefined}>
          <div className="bot-sidebar-row" {...draggable(bot.id,!name,sectionId)}>
            <button className="external-bot-row" aria-current={selected===bot.id?"true":undefined} disabled={busy} onClick={()=>open(bot.id)} onKeyDown={event=>moveKey(event,delta=>{
              if(!name)moveSection(sectionId,keys[position+delta]);
              else if(members[index+delta])move(bot.id,members[index+delta].id);
            })}>
              <span className="bot-avatar" aria-hidden>{bot.provider?<AgentProviderIcon client={bot.provider} size={16}/>:Array.from(bot.name)[0]}</span>
              <span><strong>{highlight(bot.name,terms)}</strong><small>{terms.length?highlight(matchPreview(bot.purpose,terms)??"",terms):bot.status==="active"?bot.purpose:label}</small></span>
              <span className="execution-status-dot" role="img" data-state={bot.status==="active"?runtime??bot.status:bot.status} aria-label={label} title={label}/>
            </button>
            <IconButton icon="layers" label={"设置分组 "+bot.name} disabled={busy} onClick={()=>setEditing(editing===bot.id?undefined:bot.id)}/>
          </div>
          {editing===bot.id&&<form className="bot-group-edit" onSubmit={event=>{
            event.preventDefault();const value=String(new FormData(event.currentTarget).get("group")??"").trim();
            save({...layout,groups:{...layout.groups,[bot.id]:value},collapsed:layout.collapsed.filter(item=>item!==value)});setEditing(undefined);
          }}><input autoFocus aria-label="分组名称" name="group" maxLength={32} placeholder="未分组" defaultValue={group(bot.id)} onKeyDown={event=>{if(!composing(event.nativeEvent)&&event.key==="Escape"){event.preventDefault();setEditing(undefined);}}}/><button type="submit">保存</button></form>}
          {selected===bot.id&&children}
        </div>;
      })}
    </div>;
  })}{query&&!visible.length&&<p className="execution-nav-empty">没有匹配的 Bot</p>}</>;
}
