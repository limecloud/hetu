import {useCallback,useEffect,useRef,useState} from "react";
import {desktop} from "./bridge.ts";
import type {BotItem,BotItemsList} from "../shared/bot-items.ts";

export const botItemsRequest=(input:Record<string,unknown>)=>desktop.settings("bot_items",input);
export function useBotItems(botId:string,visible:boolean){
 const [state,setState]=useState<BotItemsList>(),[error,setError]=useState(""),[reading,setReading]=useState(true),[pending,setPending]=useState<{bot_id:string;operation_key:string}|null>(null);
 const live=useRef(true),sequence=useRef(0),loading=useRef<Promise<BotItemsList>>(),stateRef=useRef(state),seenAtOpen=useRef<number>();stateRef.current=state;
 const load=useCallback(async(more=false):Promise<BotItemsList>=>{
  if(loading.current)return loading.current;
  const previous=stateRef.current;
  if(more&&previous?.next_offset===null)return previous;
  const ticket=++sequence.current,original=more?previous:undefined,depth=Math.max(50,previous?.items.length??0);setReading(true);
  const attempt=(async()=>{
   const [value,recovery]:[BotItemsList,any]=await Promise.all([botItemsRequest({method:"items_list",bot_id:botId,limit:50,...(seenAtOpen.current===undefined?{}:{seen_event_id:seenAtOpen.current}),...(original?{offset:original.next_offset,expected_catalog_revision:original.catalog_revision,at_ms:original.now_ms}:{})}),botItemsRequest({method:"items_pending"})]);
   seenAtOpen.current??=value.seen_event_id;
   const items=original?[...original.items,...value.items]:[...value.items];let cursor=value.next_offset;
   // 刷新读取已经展开的深度，所有页固定同一目录、时间及未读水位。
   while(!more&&items.length<depth&&cursor!==null&&live.current){
    const offset=cursor,page:BotItemsList=await botItemsRequest({method:"items_list",bot_id:botId,limit:50,offset,expected_catalog_revision:value.catalog_revision,at_ms:value.now_ms,seen_event_id:seenAtOpen.current});
    if(page.catalog_revision!==value.catalog_revision||page.now_ms!==value.now_ms||page.seen_event_id!==value.seen_event_id||page.next_offset!==null&&page.next_offset<=offset)throw Error("事项分页与原列表不同，请重新读取。");
    items.push(...page.items);cursor=page.next_offset;
   }
   const next={...value,items,next_offset:cursor};
   if(live.current&&ticket===sequence.current){stateRef.current=next;setState(next);setPending(recovery);setError("");}return next;
  })().catch(error=>{if(live.current&&ticket===sequence.current)setError(error.message);throw error;}).finally(()=>{if(loading.current===attempt)loading.current=undefined;if(live.current&&ticket===sequence.current)setReading(false);});loading.current=attempt;return attempt;
 },[botId]);
 useEffect(()=>{live.current=true;if(visible)void load().catch(()=>{});return()=>{live.current=false;++sequence.current;loading.current=undefined;};},[load,visible]);
 useEffect(()=>{if(!visible)return;const refresh=()=>{if(document.visibilityState!=="hidden")void load().catch(()=>{});},release=desktop.onAgentSession(event=>{if(event.type==="bots/activity"&&event.bot_id===botId&&event.kind==="items")refresh();});const timer=setInterval(refresh,15000);window.addEventListener("focus",refresh);document.addEventListener("visibilitychange",refresh);return()=>{clearInterval(timer);release();window.removeEventListener("focus",refresh);document.removeEventListener("visibilitychange",refresh);};},[botId,load,visible]);
 return {state,error,setError,reading,pending,load};
}
export async function readBotItem(botId:string,itemId:string):Promise<BotItem>{
 const value:BotItem=await botItemsRequest({method:"items_get",bot_id:botId,item_id:itemId});
 for(const field of ["description","done_means","question","close_note"]){const read=value[field+"_read"] as any;if(read)value[field]=await readBotItemText(read);}
 return value;
}
export async function readBotItemText(reference:any){
 const {sha256,total_chars,...request}=reference;
 let offset=0,text="";for(let page=0;page<32;page++){
  const result=await botItemsRequest({...request,offset,limit:4000});
  if(result.sha256!==reference.sha256||result.item_ref.sha256!==reference.expected_item_ref.sha256||result.offset!==offset)throw Error("事项正文已变化，原输入保持。");
  text+=result.text;if(result.next_offset===null){const bytes=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(text)),sha=[...new Uint8Array(bytes)].map(byte=>byte.toString(16).padStart(2,"0")).join("");if(sha!==reference.sha256)throw Error("事项正文与原摘要不同。");return text;}
  if(!Number.isSafeInteger(result.next_offset)||result.next_offset<=offset)throw Error("事项正文分页未推进。");offset=result.next_offset;
 }throw Error("事项正文超过读取预算。");
}
