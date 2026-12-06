import React,{useEffect,useLayoutEffect,useId,useRef,useState,type RefObject} from "react";
import {createPortal} from "react-dom";
import type {SessionMessage} from "../agent-session-contract.ts";
import type {ExternalCommand,ExternalCommandCatalog} from "../shared/external-command.ts";
import {recallPrompt,sentPrompts,type RecallPosition} from "./composer-history.ts";
import {skillToken,skillTrigger,type AgentSkillRef,type AgentSkill} from "../shared/agent-skills.ts";
import type {AgentPromptInput} from "./agent-prompt-input.ts";
import type {ComposerSkills} from "./agent-skills.ts";
import {Icon} from "@hetu/workbench-ui";

export type ComposerCommand={command_name:string;command_arguments:string;command_revision:number;operation_key:string};
export type ComposerCatalog=ExternalCommandCatalog|{revision:number;host:true;commands:ExternalCommand[]};
type Selection={name:string;revision:number};
type PickerItem={kind:"command";command:ExternalCommand}|{kind:"skill";skill:AgentSkill};

/** 候选与历史只编辑原草稿；明确提交才调用固定原生命令。 */
export function useAgentComposer({input,draft,onDraft,messages,catalog,onCommand,onRecover,hasAttachments,skills,enabled=true,claimedCommands=[],onGoalMode}:{input:RefObject<AgentPromptInput>;draft:string;onDraft(text:string,skills?:AgentSkillRef[]):void;messages:readonly SessionMessage[];catalog?:ComposerCatalog;onCommand?(command:ComposerCommand):Promise<void>;onRecover?(key:string):Promise<void>;hasAttachments:boolean;skills?:ComposerSkills;enabled?:boolean;claimedCommands?:readonly string[];onGoalMode?():void}){
 const [caret,setCaret]=useState(draft.length),[active,setActive]=useState(0),[dismissed,setDismissed]=useState(""),[focused,setFocused]=useState(false),[error,setError]=useState("");
 const menuRoot=useRef<HTMLDivElement>(null),[position,setPosition]=useState<React.CSSProperties>({visibility:"hidden"});
 const recall=useRef<RecallPosition>(),selection=useRef<Selection>(),attempt=useRef<{text:string;revision:number;name:string;key:string}>(),unresolved=useRef<ComposerCommand>(),dispatching=useRef(false);
 const listbox=useId(),option=(index:number)=>listbox+"-"+index;
 const triggerAt=(text:string,at:number)=>{
  if(skills)return skillTrigger(text,at);
  const prefix=text.slice(0,at),query=prefix.slice(1);
  if(!prefix.startsWith("/"))return;
  if(!/\s/u.test(query)||catalog?.commands.some(command=>command.name.startsWith(query)))return {query,start:0,skillsOnly:false};
 };
 const prefix=draft.slice(0,caret),match=triggerAt(draft,caret),query=match?.query,trigger=match?match.start+":"+prefix:"";
 const local=!!catalog&&"host" in catalog,available=!!catalog&&(local||"reported" in catalog&&catalog.reported);
 const pickerItems=(query:string|undefined,skillsOnly=false):PickerItem[]=>query===undefined?[]:[...(!skillsOnly&&available?catalog.commands.filter(command=>(command.name+" "+command.description).toLocaleLowerCase().includes(query.toLocaleLowerCase())).map(command=>({kind:"command" as const,command})):[]),...(skills?.items??[]).filter(skill=>(skill.name+" "+(skill.description??"")).toLocaleLowerCase().includes(query.toLocaleLowerCase())).map(skill=>({kind:"skill" as const,skill}))];
 const items=pickerItems(query,match?.skillsOnly);
 const open=enabled&&(!!onCommand&&available||!!skills)&&query!==undefined&&focused&&dismissed!==trigger;
 const index=Math.min(active,Math.max(0,items.length-1));
 useEffect(()=>{setActive(0);},[query,catalog?.revision]);
 useEffect(()=>{if(!enabled)setFocused(false);},[enabled]);
 useEffect(()=>{skills?.onDemand(open);return()=>skills?.onDemand(false);},[open,skills?.onDemand]);
 useEffect(()=>{if(open)document.getElementById(option(index))?.scrollIntoView({block:"nearest"});},[open,index,query,catalog?.revision]);
 useLayoutEffect(()=>{
  if(!open)return;
  const anchor=input.current?.element.closest(".codex-composer"),menu=menuRoot.current;if(!anchor||!menu)return;
  const place=()=>{const box=anchor.getBoundingClientRect(),width=Math.min(box.width,innerWidth-16),maximum=Math.min(288,Math.max(0,box.top-12));setPosition({width,left:Math.max(8,Math.min(box.left,innerWidth-width-8)),top:box.top-4-Math.min(menu.scrollHeight,maximum),maxHeight:maximum});};
  place();const observer=new ResizeObserver(place);observer.observe(anchor);observer.observe(menu);window.addEventListener("resize",place);window.addEventListener("scroll",place,true);return()=>{observer.disconnect();window.removeEventListener("resize",place);window.removeEventListener("scroll",place,true);};
 },[open]);
 const edit=(text:string,refs:AgentSkillRef[]=[])=>{
  recall.current=undefined;if(!unresolved.current)attempt.current=undefined;setDismissed("");if(!unresolved.current)setError("");
  if(selection.current&&!text.startsWith("/"+selection.current.name+" ")&&text!=="/"+selection.current.name)selection.current=undefined;
  onDraft(text,refs);setCaret(input.current?.selection().from??text.length);
 };
 const show=(text:string,refs:AgentSkillRef[]=[])=>{const field=input.current;if(field){field.replace(text,refs);field.focus({preventScroll:true});}onDraft(text,refs);setCaret(text.length);};
 const complete=(command:ExternalCommand)=>{
  if(!catalog)return;
  if(local&&command.name==="resume"){
   const text="/resume"+(input.current?.text()??draft).replace(/^\/\S*/,"");
   selection.current={name:command.name,revision:catalog.revision};show(text);setDismissed("0:"+text);void dispatch(commandFor(text)!).catch(()=>{});return;
  }
  if(command.name==="goal"&&onGoalMode){
   const field=input.current,original=field?.text()??draft,at=field?.selection().from??caret,prefix=original.slice(0,at),start=prefix.lastIndexOf("/"),rest=original.slice(at),through=at+(rest.match(/^[\p{L}\p{N}_:.-]*/u)?.[0].length??0);
   selection.current=undefined;setDismissed("");recall.current=undefined;show(original.slice(0,Math.max(0,start))+original.slice(through).replace(/^[ \t]/,""));onGoalMode();return;
  }
  const text="/"+command.name+(command.argument_hint!==undefined?" ":"");
  selection.current={name:command.name,revision:catalog.revision};if(!unresolved.current){attempt.current=undefined;setError("");}setDismissed("0:"+text);recall.current=undefined;show(text);
 };
 const completeSkill=(skill:AgentSkill)=>{
  const field=input.current;if(!field)return;
  const original=field.text(),at=field.selection().from,trigger=skillTrigger(original,at);if(!trigger)return;
  const rest=original.slice(at).match(/^[\p{L}\p{N}_:.-]*/u)?.[0]??"",name=trigger.query+rest;
  const end=at+(name&&skill.name.toLowerCase().includes(name.toLowerCase())?rest.length:0),through=end+(original[end]===" "?1:0),token=skillToken(skill)+" ";
  field.focus({preventScroll:true});
  try{if(!field.insertSkill(skill,trigger.start,through))return;}catch(error){setError((error as Error).message);return;}
  selection.current=undefined;recall.current=undefined;
  const text=field.text();onDraft(text,field.skills());setCaret(trigger.start+token.length);setDismissed(trigger.start+":"+text.slice(0,trigger.start+token.length));
 };
 const commandFor=(text:string):ComposerCommand|undefined=>{
  if(!onCommand)return;
  if(!text.startsWith("/")||!catalog)return;
  const command=text.slice(1);
  const candidates=[...catalog.commands.map(entry=>entry.name),...claimedCommands];
  if(selection.current)candidates.push(selection.current.name);
  const name=candidates.reduce((longest,candidate)=>{
   if(candidate.length<=longest.length||!command.startsWith(candidate))return longest;
   const next=command[candidate.length];
   return next===undefined||next===" "||next==="\t"?candidate:longest;
  },"");
  if(!name)return;
  const revision=selection.current?.name===name?selection.current.revision:catalog.revision;
  const argument=command.slice(name.length+1);
  if(!attempt.current||attempt.current.text!==text||attempt.current.revision!==revision||attempt.current.name!==name)attempt.current={text,revision,name,key:crypto.randomUUID()};
  return {command_name:name,command_arguments:argument,command_revision:revision,operation_key:attempt.current.key};
 };
 const dispatch=async(command:ComposerCommand)=>{
  if(unresolved.current){setError("原命令结果待核对，请先查询原命令。");throw Error("原命令结果待核对，请先查询原命令。");}
  if(dispatching.current)return;dispatching.current=true;
  let invoked=false;
  try{setError("");if(hasAttachments&&!local)throw Error("请先移除附加的上下文，再执行原生命令。");invoked=true;await onCommand!(command);attempt.current=undefined;selection.current=undefined;recall.current=undefined;setDismissed("");}
  catch(error){if(invoked&&!(error as Error&{notSent?:boolean}).notSent)unresolved.current=command;setError((error as Error).message);throw error;}
  finally{dispatching.current=false;}
 };
 const key=(event:React.KeyboardEvent,canSend:boolean)=>{
  if(event.defaultPrevented||event.nativeEvent.isComposing||event.keyCode===229)return false;
  if(open){
   if(event.key==="Escape"){event.preventDefault();event.stopPropagation();setDismissed(trigger);return true;}
   if(["ArrowDown","ArrowUp"].includes(event.key)){event.preventDefault();if(items.length)setActive((index+(event.key==="ArrowDown"?1:-1)+items.length)%items.length);return true;}
   if(!event.shiftKey&&!event.metaKey&&!event.ctrlKey&&!event.altKey&&(event.key==="Tab"||event.key==="Enter")){
    // Editor事务可先于React候选渲染；按下时重读原文和光标，不能选择上一帧的动作。
    const field=input.current,text=field?.text()??draft,at=field?.selection().from??caret,currentMatch=triggerAt(text,at),currentItems=pickerItems(currentMatch?.query,currentMatch?.skillsOnly),currentIndex=currentMatch?.query===query?Math.min(index,Math.max(0,currentItems.length-1)):0;
    const item=currentItems[currentIndex];if(!item)return false;event.preventDefault();if(event.repeat)return true;
    if(item.kind==="skill"){completeSkill(item.skill);return true;}
    const command=item.command;
    if(command.name==="goal"&&onGoalMode||local&&command.name==="resume"){complete(command);return true;}
    if(event.key==="Enter"&&canSend&&(!hasAttachments||local)){selection.current={name:command.name,revision:catalog!.revision};const text="/"+command.name;show(text);setDismissed("0:"+text);const fixed=commandFor(text)!;void dispatch(fixed).catch(()=>{});}
    else complete(command);
    return true;
   }
  }
  if(["ArrowUp","ArrowDown"].includes(event.key)&&!event.metaKey&&!event.ctrlKey&&!event.altKey&&!event.shiftKey&&!hasAttachments){
   const field=input.current;if(!field)return false;
   if(recall.current?.text!==draft)recall.current=undefined;
   if(!recall.current&&(event.key==="ArrowDown"||draft!==""))return false;
   if(!field.atVisualEdge(event.key==="ArrowUp"?"start":"end"))return false;
   const step=recallPrompt(sentPrompts(messages),recall.current,draft,event.key==="ArrowUp"?"back":"forward");
   if(step){event.preventDefault();selection.current=undefined;attempt.current=undefined;show(step.text,step.skillRefs??[]);recall.current=step.position;return true;}
  }
  return false;
 };
 const menu=open?createPortal(<div ref={menuRoot} className="agent-composer-menu" style={position} role="listbox" aria-label="命令建议" id={listbox} data-chat-keyboard-owner>
  {items.map((item,itemIndex)=>{
   const command=item.kind==="command"?item.command:undefined,skill=item.kind==="skill"?item.skill:undefined,choose=()=>skill?completeSkill(skill):complete(command!);
   const duplicate=skill&&skills!.items.filter(other=>other.name===skill.name).length>1;
   return <React.Fragment key={skill?"skill:"+skill.path:command!.name}>{skills&&(itemIndex===0||items[itemIndex-1].kind!==item.kind)&&<p className="agent-composer-heading" role="presentation">{skill?"技能":"命令"}</p>}<button className={skill?"agent-composer-skill":undefined} type="button" role="option" id={option(itemIndex)} aria-selected={index===itemIndex} tabIndex={-1} title={skill?.path} onPointerDown={event=>{event.preventDefault();if(event.button===0)choose();}} onClick={event=>{if(event.detail===0)choose();}} onMouseMove={event=>{if(event.movementX||event.movementY)setActive(itemIndex);}}>{skill?<><Icon name="package" size={14}/><span className="agent-composer-skill-copy"><strong>{skillToken(skill)}</strong>{skill.description&&<span>{skill.description}</span>}{duplicate&&<span className="agent-composer-skill-location">{skill.path}</span>}</span></>:<><span><strong>/{command!.name}</strong>{command?.argument_hint&&<small>{command.argument_hint}</small>}</span>{command?.description&&<span>{command.description}</span>}</>}</button></React.Fragment>;
  })}
  {skills&&!items.some(item=>item.kind==="skill")&&["checking","error"].includes(skills.state)&&<p className="agent-composer-heading" role="presentation">技能</p>}
  {skills?.state==="checking"?<p role="status">正在检查技能…</p>:skills?.error?<p role="status">{skills.error} <button type="button" onPointerDown={event=>event.preventDefault()} onClick={skills.retry}>重试</button></p>:skills?.state==="unsupported"?<p role="status">当前引擎未提供技能目录</p>:!items.length&&<p role="status">{skills?"没有匹配的命令或技能":"没有匹配的命令"}</p>}
 </div>,document.body):null;
 const recovery=error&&unresolved.current&&onRecover?<button type="button" disabled={dispatching.current} onClick={()=>{const fixed=unresolved.current;if(!fixed)return;void onRecover(fixed.operation_key).then(()=>{if(unresolved.current===fixed){unresolved.current=undefined;attempt.current=undefined;setError("");}},error=>setError((error as Error).message));}}>查询原命令</button>:null;
 return {edit,key,menu,error,recovery,unresolved:!!unresolved.current,commandFor,dispatch,inputProps:{"aria-autocomplete":"list" as const,"aria-controls":open?listbox:undefined,"aria-activedescendant":open&&items.length?option(index):undefined,onSelect:()=>setCaret(input.current?.selection().from??0),onFocus:()=>setFocused(true),onBlur:()=>setFocused(false)}};
}
