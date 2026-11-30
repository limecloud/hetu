import React,{useCallback,useEffect,useId,useLayoutEffect,useRef,useState} from "react";
import {Icon} from "@hetu/workbench-ui";
import {desktop} from "./bridge.ts";

type Edit={original:string;text:string;save(name:string):Promise<void>;pending?:Promise<void>};
const guards=new Set<()=>Promise<void>>();
export async function flushBotNames(){for(const save of [...guards])await save();}
export function registerBotSettingsGuard(check:()=>Promise<void>){guards.add(check);return()=>{guards.delete(check);};}

/** 名称原位保存；原引用由开始编辑时的回调固定，不把迟到写入转到新Bot。 */
export function BotNameInline({name,disabled,onSave,notify}:{name:string;disabled:boolean;onSave(name:string):Promise<void>;notify(message:string):void}){
 const [draft,setDraft]=useState<string|null>(null),[saving,setSaving]=useState(false),[error,setError]=useState("");
 const edit=useRef<Edit>(),live=useRef(true),closing=useRef(false),refocus=useRef(false),root=useRef<HTMLDivElement>(null),button=useRef<HTMLButtonElement>(null),input=useRef<HTMLInputElement>(null),notice=useRef(notify);notice.current=notify;
 const errorId=useId();
 const finish=useCallback((source:Edit)=>{if(edit.current!==source)return;edit.current=undefined;if(live.current){if(refocus.current&&(document.activeElement===input.current||document.activeElement===document.body))root.current?.focus({preventScroll:true});setDraft(null);setError("");}},[]);
 const save=useCallback(async()=>{
  const source=edit.current;if(!source)return;
  if(source.pending)return source.pending;
  const value=source.text.trim();if(!value||value===source.original.trim()){finish(source);return;}
  if(live.current){setSaving(true);setError("");}
  const pending=(async()=>{
   try{await Promise.resolve().then(()=>source.save(value));finish(source);}
   catch(error){if(live.current&&edit.current===source){setError((error as Error).message);input.current?.focus({preventScroll:true});}throw error;}
   finally{source.pending=undefined;if(live.current)setSaving(false);}
  })();source.pending=pending;return pending;
 },[finish]);
 useLayoutEffect(()=>{if(draft!==null&&input.current&&document.activeElement!==input.current){input.current.focus();input.current.select();}},[draft===null]);
 useLayoutEffect(()=>{if(error&&!saving&&!disabled&&draft!==null)input.current?.focus({preventScroll:true});},[error,saving,disabled]);
 useLayoutEffect(()=>{if(draft!==null||!refocus.current||disabled||saving)return;refocus.current=false;if(!document.activeElement||document.activeElement===document.body||document.activeElement===root.current)button.current?.focus({preventScroll:true});});
 useEffect(()=>{
  live.current=true;
  guards.add(save);
  const release=desktop.onBeforeClose?.(async()=>{await save();});
  const close=(event:BeforeUnloadEvent)=>{
   if(!edit.current)return;
   event.preventDefault();event.returnValue=false;
   if(closing.current)return;closing.current=true;
   void save().then(()=>window.close()).catch(error=>notice.current((error as Error).message)).finally(()=>{closing.current=false;});
  };
  window.addEventListener("beforeunload",close);
  return()=>{live.current=false;guards.delete(save);release?.();window.removeEventListener("beforeunload",close);void save().catch(error=>notice.current((error as Error).message));};
 },[save]);
 return <div ref={root} className="bot-name-inline" data-chat-keyboard-owner tabIndex={-1}>{draft===null?<button ref={button} type="button" className="bot-name-button" aria-label={"重命名 "+name} disabled={disabled} onClick={()=>{edit.current={original:name,text:name,save:onSave};refocus.current=false;setDraft(name);setError("");}}><strong>{name}</strong><Icon name="pencil" size={12}/></button>:<span className="bot-name-field"><span aria-hidden className="bot-name-measure">{draft||" "}</span><input ref={input} aria-label="Bot 名称" aria-invalid={!!error} aria-describedby={error?errorId:undefined} value={draft} maxLength={100} readOnly={disabled||saving} aria-busy={saving} spellCheck={false} autoComplete="off" onChange={event=>{if(edit.current)edit.current.text=event.target.value;setDraft(event.target.value);setError("");}} onBlur={event=>{if(edit.current)edit.current.text=event.currentTarget.value;void save().catch(()=>{});}} onKeyDown={event=>{
   if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229)return;
   if(event.key==="Enter"){event.preventDefault();event.stopPropagation();refocus.current=true;void save().catch(()=>{});}
   else if(event.key==="Escape"){event.preventDefault();event.stopPropagation();if(edit.current?.pending)return;refocus.current=true;edit.current=undefined;root.current?.focus({preventScroll:true});setDraft(null);setError("");}
  }}/></span>}{error&&<span id={errorId} role="alert" className="bot-name-error">{error}</span>}</div>;
}
