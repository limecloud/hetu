import {useCallback,useEffect,useRef,useState,type KeyboardEvent} from "react";
import {desktop} from "./bridge.ts";
import type {BotHomeFile,BotHomeRef} from "../shared/bot-home.ts";

export function navigateBotHomeTabs(event:KeyboardEvent<HTMLElement>){
 if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229||!["ArrowLeft","ArrowRight","Home","End"].includes(event.key)||(event.target as HTMLElement).getAttribute("role")!=="tab")return;
 const tabs=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)')],at=tabs.indexOf(event.target as HTMLButtonElement);if(!tabs.length)return;
 event.preventDefault();event.stopPropagation();const next=event.key==="Home"?0:event.key==="End"?tabs.length-1:(at+(event.key==="ArrowLeft"?-1:1)+tabs.length)%tabs.length;tabs[next].click();tabs[next].focus({preventScroll:true});
}

export async function readBotHomeFile(botId:string,path:string,reference?:BotHomeRef):Promise<BotHomeFile>{
 let page:BotHomeFile=await desktop.settings("bots",{method:"home_get",bot_id:botId,...(reference?{file_ref:reference}:{path}),limit:8000}),content=page.content;
 const first=page;
 while(page.next_offset!==null){page=await desktop.settings("bots",{method:"home_get",bot_id:botId,file_ref:first.file_ref,offset:page.next_offset,limit:8000});if(JSON.stringify(page.file_ref)!==JSON.stringify(first.file_ref))throw Error("Bot资料版本在分页时发生变化。");content+=page.content;}
 return {...first,content,next_offset:null};
}

/** 页面只保留草稿；固定写入和未知回执沿主进程同一私密恢复记录处理。 */
export function useBotHomeClient(){
 const [pending,setPending]=useState<{operation_key:string;bot_id:string}|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState("");
 const active=useRef(true),writing=useRef(false),original=useRef<{key:string;applied?:(result:any)=>void}>(),pendingRef=useRef(pending);
 const remember=useCallback((value:typeof pending)=>{pendingRef.current=value;if(active.current)setPending(value);},[]);
 useEffect(()=>{active.current=true;void desktop.settings("bots",{method:"home_pending"}).then(value=>{if(active.current&&!writing.current)remember(value);}).catch(error=>{if(active.current)setError(error.message);});return()=>{active.current=false;};},[remember]);
 const acknowledge=useCallback(async(result:any,key:string)=>{
  if(result?.state==="rejected"){remember(await desktop.settings("bots",{method:"home_pending"}));if(pendingRef.current?.operation_key===key)await desktop.settings("bots",{method:"home_acknowledge",operation_key:key});remember(null);original.current=undefined;throw Object.assign(Error(result.error?.message??"原Bot资料操作已拒绝。"),{code:result.error?.code});}
  if(result?.state!=="succeeded")throw Error("原Bot资料操作仍待核对。");
  await desktop.settings("bots",{method:"home_acknowledge",operation_key:key});remember(null);
  if(active.current){setError("");if(original.current?.key===key){const applied=original.current.applied;original.current=undefined;applied?.(result);}}return result;
 },[remember]);
 const write=useCallback(async(input:Record<string,any>,applied?:(result:any)=>void)=>{
  if(writing.current)throw Error("Bot资料仍在保存。");writing.current=true;if(active.current){setBusy(true);setError("");}
  if(pendingRef.current){writing.current=false;if(active.current)setBusy(false);throw Error("原Bot资料操作仍待核对。");}
  const fixed={...input,operation_key:crypto.randomUUID()};
  original.current={key:fixed.operation_key,applied};
  try{const result=await desktop.settings("bots",fixed);return await acknowledge(result,fixed.operation_key);}
  catch(error){if(active.current){setError((error as Error).message);try{remember(await desktop.settings("bots",{method:"home_pending"}));}catch{} }throw error;}
  finally{writing.current=false;if(active.current)setBusy(false);}
 },[acknowledge,remember]);
 const recover=useCallback(async(continueOriginal:boolean)=>{
  const fixed=pendingRef.current;if(writing.current||!fixed)return;writing.current=true;setBusy(true);setError("");
  try{return await acknowledge(await desktop.settings("bots",{method:"home_recover",operation_key:fixed.operation_key,continue_original:continueOriginal}),fixed.operation_key);}
  catch(error){if(active.current)setError((error as Error).message);throw error;}
  finally{writing.current=false;if(active.current)setBusy(false);}
 },[acknowledge]);
 return {pending,busy,error,setError,write,recover};
}
