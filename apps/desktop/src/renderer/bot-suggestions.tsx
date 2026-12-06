import React,{useEffect,useRef,useState} from "react";
import {Icon,IconButton} from "@hetu/workbench-ui";
import {desktop} from "./bridge.ts";
import {useBotLook} from "./use-bot-look.ts";
import {useBotRowPreview} from "./bot-row-preview.tsx";
import "./bot-suggestions.css";

const folds=new Map<string,boolean>();
function SuggestionRow({item,disabled,visible,onStart,onDismiss,onError}:{item:any;disabled:boolean;visible:boolean;onStart():void;onDismiss():void;onError(message:string):void}){
 const preview=useBotRowPreview(<p>{item.why}</p>,visible);
 return <article className="bot-suggestion" data-chat-keyboard-owner data-pending={!!item.start_request||undefined}>
  <button type="button" className="bot-suggestion-title" ref={preview.trigger} {...preview.events} aria-disabled={!item.link||undefined} aria-describedby={preview.describedBy} onClick={()=>{if(item.link)void desktop.agentSession("open_link",{url:item.link}).catch(error=>onError(error.message));}}><span className="bot-suggestion-source">{item.link&&<Icon name="link" size={14}/>}</span><span>{item.title}</span></button>
  <span className="bot-suggestion-actions"><button type="button" disabled={disabled} onClick={onStart}>{item.start_request?"继续放入草稿":"开始"}</button><IconButton icon="close" label="忽略" disabled={disabled} onClick={onDismiss}/></span>
  {preview.node}
 </article>;
}
export function BotSuggestions({botId,revision,busy,onPlaceDraft,visible=true}:{botId:string;revision:string;busy:boolean;visible?:boolean;onPlaceDraft?(id:string,ask:string,key:string):Promise<void>}){
 const {state,error:readError,load}=useBotLook(botId,revision,visible),[open,setOpen]=useState(()=>folds.get(botId)??true),[acting,setActing]=useState(false),[error,setError]=useState("");
 const live=useRef(true),pending=useRef(false),keys=useRef(new Map<string,string>()),lookOperation=useRef<string>();
 useEffect(()=>{live.current=true;return()=>{live.current=false;};},[]);
 const items=[...(state?.pending_starts??[]),...(state?.items??[])],working=!!state?.active_run_id;
 const decide=async(item:any,decision:"start"|"dismiss")=>{
  if(pending.current||busy)return;pending.current=true;setActing(true);setError("");
  const identity=item.suggestion_id+":"+decision;let key=keys.current.get(identity);if(!key){key="look-decision-"+crypto.randomUUID();keys.current.set(identity,key);}
  try{
   const input=decision==="start"&&item.start_request?item.start_request:{method:"look_decide",bot_id:botId,expected_revision:state.revision,suggestion_id:item.suggestion_id,decision,operation_key:key};
   let receipt=await desktop.settings("bots",input);
   if(decision==="start"){
    if(!onPlaceDraft)throw Error("原聊天工作面尚未就绪。");
    if(!live.current)return;
    await onPlaceDraft(receipt.result.session_id,receipt.result.ask,receipt.operation_key);
    if(!live.current)return;
    const latest=await load(receipt.result.revision);
    receipt=await desktop.settings("bots",{method:"look_decide",bot_id:botId,expected_revision:latest.revision,suggestion_id:item.suggestion_id,decision:"placed",start_operation_key:receipt.operation_key,operation_key:receipt.operation_key+"-placed-"+latest.revision});
   }
   keys.current.delete(identity);await load(receipt.result.revision);
  }catch(error){if(live.current){setError((error as Error).message);await load().catch(()=>{});}}
  finally{pending.current=false;if(live.current)setActing(false);}
 };
 const run=async()=>{if(pending.current||busy)return;pending.current=true;setActing(true);setError("");lookOperation.current??="look-now-"+crypto.randomUUID();try{await desktop.settings("bots",{method:"look_now",bot_id:botId,operation_key:lookOperation.current});lookOperation.current=undefined;await load();}catch(error){if(live.current)setError((error as Error).message);}finally{pending.current=false;if(live.current)setActing(false);}};
 if(!items.length&&!working&&!error&&!readError)return null;
 return <section className="bot-suggestions" aria-label="建议" aria-busy={acting||working}>
  <header><button type="button" className="bot-suggestions-toggle" aria-expanded={open} onClick={()=>{const next=!open;folds.set(botId,next);if(folds.size>128)folds.delete(folds.keys().next().value!);setOpen(next);}}><Icon name="chevron" size={12}/><strong>建议</strong>{!open&&<span>{items.length}</span>}</button><IconButton icon="refresh" label={working?"正在巡视":"立即巡视"} disabled={busy||acting||working} data-working={working||undefined} onClick={()=>void run()}/></header>
  {open&&<>
   {working&&<p className="bot-suggestions-state" role="status">正在巡视…</p>}
   {items.map(item=><SuggestionRow key={item.suggestion_id} item={item} visible={visible} disabled={busy||acting||working||!onPlaceDraft} onStart={()=>void decide(item,"start")} onDismiss={()=>void decide(item,"dismiss")} onError={setError}/>)}
  </>}
  {(error||readError)&&<div className="bot-suggestions-error" role="alert">{error||readError}<button type="button" disabled={acting} onClick={()=>void load().catch(()=>{})}>重新读取</button></div>}
 </section>;
}
