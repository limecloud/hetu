import {useSyncExternalStore} from "react";
import {defaultShortcutConfig,effectiveChords,chordMatches,shortcutConfig,workbenchShortcuts,shortcutGroups,shortcutKeyLabels,type ShortcutGroup,type ShortcutKeys,type ShortcutConfig,type WorkbenchShortcut} from "../shared/shortcuts.ts";
export * from "../shared/shortcuts.ts";
let runtimeConfig=defaultShortcutConfig(),runtimeError="快捷键设置尚未载入。",revision=0,settingsRevision=-1;
const listeners=new Set<()=>void>();
export function shortcutUnavailable(message:string){runtimeError=message;revision++;for(const listener of listeners)listener();}
export function setRuntimeShortcuts(value:unknown,nextRevision?:number){
 if(nextRevision!==undefined&&nextRevision<settingsRevision)return runtimeError;
 const previous=JSON.stringify(runtimeConfig),previousError=runtimeError;
 try{runtimeConfig=shortcutConfig(value);runtimeError="";if(nextRevision!==undefined)settingsRevision=nextRevision;}catch(error){runtimeError=(error as Error).message;}
 document.documentElement.dataset.shortcutPolicy=runtimeConfig.terminal_policy;
 if(previous!==JSON.stringify(runtimeConfig)||previousError!==runtimeError){revision++;for(const listener of listeners)listener();}return runtimeError;
}
export function useRuntimeShortcuts(){useSyncExternalStore(listener=>{listeners.add(listener);return()=>listeners.delete(listener);},()=>revision);return {config:runtimeConfig,error:runtimeError};}
export function shortcutChords(item:WorkbenchShortcut,mac:boolean){return effectiveChords(item,mac,runtimeConfig);}
export function currentShortcutConfig(){return runtimeConfig;}
export function shortcutLabel(id:string,mac=/Mac/i.test(navigator.platform)){const item=workbenchShortcuts.find(row=>row.id===id);return item?shortcutChords(item,mac).map(chord=>shortcutKeyLabels(chord,mac).join("+")).join(" 或 "):"";}
export function shortcutScope(item:WorkbenchShortcut,mac:boolean,config:ShortcutConfig){return ["tabs.recent","tabs.reverseRecent"].includes(item.id)?"按住 "+effectiveChords(item,mac,config).map(chord=>shortcutKeyLabels(chord,mac).slice(0,-1).join("+")).join(" 或 ")+" 预选，松开后打开":item.scope;}
export function matchesShortcut(id:string,event:ShortcutKeys,mac=/Mac/i.test(navigator.platform)){
 if(runtimeError||document.documentElement.dataset.shortcutRecording==="true")return false;
 const item=workbenchShortcuts.find(row=>row.id===id);if(!item||item.macOnly&&!mac)return false;
 const target=(event as ShortcutKeys&{target?:EventTarget|null}).target;
 const element=target instanceof Element?target:document.activeElement;
 if(element?.closest(".codex-terminal")&&runtimeConfig.terminal_policy==="terminal-first"&&!item.terminalAlways)return false;
 return shortcutChords(item,mac).some(chord=>chordMatches(chord,event,mac));
}
export function searchShortcuts(query:string,mac:boolean,group?:ShortcutGroup,config=runtimeConfig){
 const terms=query.normalize("NFKC").toLocaleLowerCase().replaceAll("⌘"," cmd ").replaceAll("⌃"," ctrl ").replaceAll("⌥"," alt ").replaceAll("⇧"," shift ").trim().split(/[+\s]+/).filter(Boolean);
 return workbenchShortcuts.filter(item=>(!item.macOnly||mac)&&(!group||item.group===group)&&terms.every(term=>{
  const keyText=effectiveChords(item,mac,config).map(chord=>shortcutKeyLabels(chord,mac).join("+")).join(" ");
  const aliases=keyText.replaceAll("⌘","cmd command meta").replaceAll("⌃","ctrl control").replaceAll("⌥","alt option").replaceAll("⇧","shift").replaceAll("1–9","1–9 1 2 3 4 5 6 7 8 9");
  if(/^(cmd|command|meta|ctrl|control|alt|option|shift|[a-z0-9]|\[|\]|,|↑|↓)$/.test(term))return aliases.toLocaleLowerCase().split(/[+\s]+/).includes(term);
  return (item.title+" "+item.scope+" "+shortcutGroups[item.group]+" "+item.id+" "+(item.aliases??"")+" "+keyText+" "+aliases).toLocaleLowerCase().includes(term);
 }));
}
