import React,{useEffect,useId,useRef,useState} from "react";
import {Icon,IconButton} from "@hetu/workbench-ui";
import {shortcutGroups,shortcutScope,effectiveChords,shortcutKeyLabels,searchShortcuts,workbenchShortcuts,shortcutConfig,shortcutConflicts,captureShortcut,setRuntimeShortcuts,type ShortcutGroup,type ShortcutConfig} from "./workbench-shortcuts.ts";
import {desktop} from "./bridge.ts";
import type {SettingsSectionContext} from "./settings.tsx";
import "./shortcut-settings.css";

type Filter="all"|"modified"|"unassigned"|"conflicts";
type Recording={id:string;index:number};
const filterLabels:Record<Filter,string>={all:"全部",modified:"已修改",unassigned:"未绑定",conflicts:"冲突"};
export function ShortcutSettings({preferences,disabled,onPreferenceChange,onRecoverPreference,onEditing}:SettingsSectionContext){
 const mac=/Mac/i.test(navigator.platform),[query,setQuery]=useState(""),[group,setGroup]=useState<ShortcutGroup>(),[filter,setFilter]=useState<Filter>("all"),search=useRef<HTMLInputElement>(null),id=useId();
 const config=shortcutConfig(preferences.shortcuts),configRef=useRef(config);configRef.current=config;
 const [recording,setRecording]=useState<Recording>(),[saving,setSaving]=useState(false),[error,setError]=useState<{id:string;message:string}>(),[pending,setPending]=useState<{id:string;config:ShortcutConfig}>();
 const recorder=useRef<Recording>(),starting=useRef(false),recordSequence=useRef(0),mounted=useRef(true),returnFocus=useRef<HTMLButtonElement>(),current=useRef({disabled,onPreferenceChange,onRecoverPreference,onEditing});current.current={disabled,onPreferenceChange,onRecoverPreference,onEditing};
 const conflicts=shortcutConflicts(config,mac),conflictIds=new Set(conflicts.flatMap(value=>value.ids)),all=workbenchShortcuts.filter(row=>!row.macOnly||mac);
 const selected=(row:typeof all[number],value:Filter)=>value==="modified"?Object.hasOwn(config.bindings,row.id):value==="unassigned"?!effectiveChords(row,mac,config).length:value==="conflicts"?conflictIds.has(row.id):true;
 const rows=searchShortcuts(query,mac,group,config).filter(row=>selected(row,filter)),groups=Object.keys(shortcutGroups) as ShortcutGroup[];
 function finish(focus=true){recordSequence.current++;starting.current=false;recorder.current=undefined;setRecording(undefined);delete document.documentElement.dataset.shortcutRecording;void desktop.shortcutState?.({recording:false}).catch(()=>{});current.current.onEditing(false);if(focus)queueMicrotask(()=>returnFocus.current?.isConnected&&returnFocus.current.focus({preventScroll:true}));}
 async function save(id:string,next:ShortcutConfig){
  const checked=shortcutConfig(next),conflict=shortcutConflicts(checked,mac).find(value=>value.ids.includes(id));
  if(conflict){setError({id,message:"此按键与“"+workbenchShortcuts.find(row=>row.id===conflict.ids.find(key=>key!==id))?.title+"”冲突，请先解除原绑定。"});finish();return;}
  setSaving(true);setError(undefined);finish(false);current.current.onEditing(true);
  try{if(await current.current.onPreferenceChange("shortcuts",checked)){setRuntimeShortcuts(checked);setPending(undefined);current.current.onEditing(false);}else{setPending({id,config:checked});setError({id,message:"保存结果待核对，请沿原操作继续。"});}}
  catch(error){setPending({id,config:checked});setError({id,message:(error as Error).message});}
  finally{if(mounted.current){setSaving(false);queueMicrotask(()=>returnFocus.current?.isConnected&&returnFocus.current.focus({preventScroll:true}));}}
 }
 async function begin(id:string,index:number,button:HTMLButtonElement){
  if(disabled||saving||pending)return;finish(false);setError(undefined);returnFocus.current=button;
  const sequence=recordSequence.current;starting.current=true;
  try{await desktop.shortcutState?.({recording:true});if(!mounted.current||sequence!==recordSequence.current)return;starting.current=false;recorder.current={id,index};document.documentElement.dataset.shortcutRecording="true";setRecording({id,index});onEditing(true);button.focus({preventScroll:true});}
  catch(error){setError({id,message:(error as Error).message});}
 }
 useEffect(()=>{
  mounted.current=true;
  const capture=(event:KeyboardEvent)=>{
   const fixed=recorder.current;if(!fixed)return;
   event.preventDefault();event.stopImmediatePropagation();if(event.isComposing||event.keyCode===229||event.repeat)return;
   if(event.key==="Escape"){finish();return;}
   if(/^(Control|Alt|Shift|Meta)(Left|Right)?$/.test(event.code)||["Control","Alt","Shift","Meta"].includes(event.key))return;
   try{const chord=captureShortcut(event,fixed.id),row=workbenchShortcuts.find(row=>row.id===fixed.id)!,next=structuredClone(configRef.current),keys=[...effectiveChords(row,mac,next)];keys.splice(fixed.index,fixed.index<keys.length?1:0,chord);if(keys.length>4)throw Error("每个操作最多四组按键。");next.bindings[fixed.id]=keys;void save(fixed.id,next);}
   catch(error){setError({id:fixed.id,message:(error as Error).message});finish();}
  };
  const blur=()=>{if(starting.current||recorder.current)finish(false);};window.addEventListener("keydown",capture,true);window.addEventListener("blur",blur);
  const removeWindow=desktop.onWindowChrome?.(value=>{if(value.blurred)blur();});
  return()=>{mounted.current=false;removeWindow?.();delete document.documentElement.dataset.shortcutRecording;void desktop.shortcutState?.({recording:false}).catch(()=>{});current.current.onEditing(false);window.removeEventListener("keydown",capture,true);window.removeEventListener("blur",blur);};
 },[]);
 async function recover(){
  if(!pending)return;setSaving(true);
  try{if(!await current.current.onRecoverPreference())return;const state=await desktop.settings("preferences"),actual=shortcutConfig(state.preferences.shortcuts);setRuntimeShortcuts(actual,state.revision);setPending(undefined);setError(undefined);onEditing(false);}
  catch(error){setError({id:pending.id,message:(error as Error).message});}finally{setSaving(false);}
 }
 const mutate=(action:string,change:(next:ShortcutConfig)=>void)=>{const next=structuredClone(config);change(next);void save(action,next);};
 const blocked=disabled||saving||!!pending;
 return <section className="shortcut-settings" aria-label="快捷键">
  <header><h2>快捷键</h2><p>按操作名称或按键查找，点击按键重新录制。</p></header>
  <label className="shortcut-terminal-policy"><span>终端内快捷键<small>选择应用或当前终端优先处理按键。</small></span><select aria-label="终端内快捷键" value={config.terminal_policy} disabled={blocked||!!recording} onChange={event=>mutate("terminal-policy",next=>{next.terminal_policy=event.target.value as ShortcutConfig["terminal_policy"];})}><option value="app-first">应用优先</option><option value="terminal-first">终端优先</option></select></label>
  {error?.id==="terminal-policy"&&<p role="alert">{error.message}</p>}
  {pending&&<div className="shortcut-save-recovery" role="status">原快捷键保存结果待核对。<button type="button" disabled={saving} onClick={()=>void recover()}>核对原保存</button></div>}
  <div className="shortcut-settings-layout">
   <aside aria-label="快捷键筛选"><div className="shortcut-settings-search-heading"><label htmlFor={id}>查找快捷键</label><span role="status" aria-label="匹配快捷键">{rows.length}/{all.length}</span></div>
    <div className="shortcut-settings-search"><Icon name="search" size={14}/><input ref={search} id={id} type="search" maxLength={2048} placeholder="搜索操作或按键" value={query} onChange={event=>setQuery(event.target.value)} onKeyDown={event=>{if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229)return;if(event.key==="Escape"&&query){event.preventDefault();event.stopPropagation();setQuery("");}}}/>{query&&<IconButton icon="close" label="清除快捷键搜索" onClick={()=>{setQuery("");search.current?.focus();}}/>}</div>
    <nav aria-label="快捷键状态">{(Object.keys(filterLabels) as Filter[]).map(value=><button type="button" key={value} aria-pressed={filter===value} onClick={()=>setFilter(value)}><span>{filterLabels[value]}</span><span>{all.filter(row=>selected(row,value)).length}</span></button>)}</nav>
    <nav aria-label="快捷键分组">{([undefined,...groups] as (ShortcutGroup|undefined)[]).map(value=><button type="button" key={value??"all"} aria-pressed={group===value} onClick={()=>setGroup(value)}><span>{value?shortcutGroups[value]:"所有分组"}</span><span>{all.filter(row=>!value||row.group===value).length}</span></button>)}</nav>
   </aside>
   <div className="shortcut-settings-list">{rows.length?groups.flatMap(value=>{const items=rows.filter(row=>row.group===value);return items.length?[<section key={value} aria-label={shortcutGroups[value]}><h3>{shortcutGroups[value]}</h3>{items.map(item=>{
    const keys=effectiveChords(item,mac,config),modified=Object.hasOwn(config.bindings,item.id);
    return <div key={item.id} className="shortcut-settings-row" data-shortcut={item.id} data-modified={modified}>
     <div className="shortcut-settings-command"><div><strong>{item.title}</strong>{modified&&<span className="shortcut-state">已修改</span>}{!keys.length&&<span className="shortcut-state">未绑定</span>}</div><p>{shortcutScope(item,mac,config)}</p></div>
     <div className="shortcut-settings-actions">{modified&&<IconButton icon="refresh" label={"恢复默认 "+item.title} disabled={blocked||!!recording} onClick={()=>mutate(item.id,next=>{delete next.bindings[item.id];if(next.remembered)delete next.remembered[item.id];})}/> }<IconButton icon="plus" label={"添加快捷键 "+item.title} disabled={blocked||keys.length>=4||!!recording} onClick={event=>void begin(item.id,keys.length,event.currentTarget)}/>{keys.length>0&&<button type="button" aria-label={"停用快捷键 "+item.title} disabled={blocked||!!recording} onClick={()=>mutate(item.id,next=>{next.remembered={...next.remembered,[item.id]:keys};next.bindings[item.id]=[];})}>停用</button>}</div>
     <div className="shortcut-settings-keys" aria-label={keys.map(chord=>shortcutKeyLabels(chord,mac).join("+")).join(" 或 ")}>{keys.map((chord,index)=><span key={index}><button type="button" className="shortcut-record" aria-label={"录制 "+item.title+" "+(index+1)} disabled={blocked} aria-pressed={recording?.id===item.id&&recording.index===index} onClick={event=>void begin(item.id,index,event.currentTarget)}>{recording?.id===item.id&&recording.index===index?"请按快捷键…":shortcutKeyLabels(chord,mac).map((key,index)=><kbd key={index}>{key}</kbd>)}</button>{keys.length>1&&<IconButton icon="close" label={"移除 "+item.title+" "+(index+1)} disabled={blocked||!!recording} onClick={()=>mutate(item.id,next=>{next.bindings[item.id]=keys.filter((_,at)=>at!==index);})}/>}</span>)}{!keys.length&&<button type="button" aria-label={"启用快捷键 "+item.title} disabled={blocked||!!recording} onClick={event=>{const remembered=config.remembered?.[item.id];if(remembered?.length)mutate(item.id,next=>{next.bindings[item.id]=remembered;delete next.remembered?.[item.id];});else if(effectiveChords(item,mac,{bindings:{},terminal_policy:config.terminal_policy}).length)mutate(item.id,next=>{delete next.bindings[item.id];});else void begin(item.id,0,event.currentTarget);}}>{config.remembered?.[item.id]?.length||effectiveChords(item,mac,{bindings:{},terminal_policy:config.terminal_policy}).length?"启用":"添加"}</button>}{recording?.id===item.id&&recording.index>=keys.length&&<span role="status">请按快捷键…</span>}</div>
     {recording?.id===item.id&&<p className="shortcut-row-feedback" role="status">按 Escape 取消，修饰键需与其他按键组合。</p>}{error?.id===item.id&&<p className="shortcut-row-feedback" role="alert">{error.message}</p>}
    </div>;
   })}</section>]:[];}):<div className="shortcut-settings-empty" role="status">没有匹配的快捷键<button type="button" onClick={()=>{setQuery("");setGroup(undefined);setFilter("all");search.current?.focus();}}>清除筛选</button></div>}</div>
  </div>
 </section>;
}
