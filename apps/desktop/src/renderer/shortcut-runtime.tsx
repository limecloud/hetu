import React,{useEffect,useState} from "react";
import {setRuntimeShortcuts,matchesShortcut,shortcutUnavailable} from "./workbench-shortcuts.ts";
import {desktop} from "./bridge.ts";

/** 只在独立应用装配；MCP App继续使用宿主键盘。 */
export function ShortcutRuntime(){
 const [error,setError]=useState(""),[attempt,setAttempt]=useState(0),[loading,setLoading]=useState(true);
 useEffect(()=>{
  let active=true;
  setLoading(true);
  shortcutUnavailable("正在读取快捷键设置。");
  const apply=(value:any)=>{if(active){setError(setRuntimeShortcuts(value.shortcuts,value.settings_revision));setLoading(false);}};
  const applied=(event:Event)=>apply((event as CustomEvent).detail);
  const remove=desktop.onPreferences(apply);
  const focus=()=>{const element=document.activeElement;const context=element?.closest(".local-settings")?"settings":element?.closest(".codex-terminal")?"terminal":element?.closest(".agent-chat")?"chat":element?.closest(".cm-editor")?"editor":"workspace";void desktop.shortcutState?.({context}).catch(error=>{if(active)setError(error.message);});};
  document.addEventListener("focusin",focus);focus();
  window.addEventListener("hetu:preferences-applied",applied);
  void desktop.settings("preferences").then(value=>apply({...value.preferences,settings_revision:value.revision})).catch(error=>{if(active){shortcutUnavailable((error as Error).message);setError((error as Error).message);setLoading(false);}});
  const open=(event:KeyboardEvent)=>{if(event.defaultPrevented||event.isComposing||event.keyCode===229||event.repeat||document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')||!matchesShortcut("settings.open",event))return;event.preventDefault();event.stopImmediatePropagation();void desktop.settingsWindow("open").catch(error=>setError(error.message));};
  window.addEventListener("keydown",open,true);
  return()=>{active=false;remove();document.removeEventListener("focusin",focus);window.removeEventListener("hetu:preferences-applied",applied);window.removeEventListener("keydown",open,true);};
 },[attempt]);
 return error?<div className="shortcut-runtime-error" role="alert" aria-busy={loading}>快捷键设置读取失败：{error}<button type="button" disabled={loading} onClick={()=>setAttempt(value=>value+1)}>重新读取快捷键</button></div>:null;
}
