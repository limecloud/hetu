import {useCallback,useEffect,useRef,useState} from "react";
import {desktop} from "./bridge.ts";

export function useBotLook(botId:string,revision?:string,visible=true){
 const [state,setState]=useState<any>(),[reading,setReading]=useState(false),[error,setError]=useState("");
 const [foreground,setForeground]=useState(()=>document.visibilityState!=="hidden"),active=visible&&foreground;
 useEffect(()=>{const changed=()=>setForeground(document.visibilityState!=="hidden");document.addEventListener("visibilitychange",changed);return()=>document.removeEventListener("visibilitychange",changed);},[]);
 const live=useRef(true),ticket=useRef(0),pending=useRef<Promise<any>>();
 const load=useCallback(async(minimumRevision=0)=>{
  if(pending.current){const previous=await pending.current;if(previous.revision>=minimumRevision)return previous;}
  const current=++ticket.current;setReading(true);
  const attempt=desktop.settings("bots",{method:"look_read",bot_id:botId}).then(value=>{if(value.revision<minimumRevision)throw Error("建议最新修订尚未回读，请查询原决定。");if(live.current&&current===ticket.current){setState((previous:any)=>previous?.revision>value.revision?previous:value);setError("");}return value;}).catch(error=>{if(live.current&&current===ticket.current)setError(error.message);throw error;}).finally(()=>{if(pending.current===attempt)pending.current=undefined;if(live.current&&current===ticket.current)setReading(false);});pending.current=attempt;return attempt;
 },[botId]);
 useEffect(()=>{live.current=true;if(active)void load().catch(()=>{});return()=>{live.current=false;ticket.current++;pending.current=undefined;};},[load,revision,active]);
 useEffect(()=>{if(!active||!state?.active_run_id)return;const timer=setInterval(()=>void load().catch(()=>{}),1500);return()=>clearInterval(timer);},[load,state?.active_run_id,active]);
 useEffect(()=>{const focus=()=>{if(active)void load().catch(()=>{});};window.addEventListener("focus",focus);const release=desktop.onAgentSession(event=>{if(event.type==="bots/configuration"&&(!event.bot_ref||event.bot_ref.bot_id===botId)||event.type==="bots/activity"&&event.bot_id===botId&&event.kind==="look-around")focus();});return()=>{window.removeEventListener("focus",focus);release();};},[load,botId,active]);
 return {state,reading,error,load};
}
