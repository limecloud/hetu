import React,{useCallback,useEffect,useId,useLayoutEffect,useRef,useState} from "react";
import {createPortal} from "react-dom";
import {Icon} from "@hetu/workbench-ui";
import type {BotItem} from "../shared/bot-items.ts";
import {botItemsRequest} from "./use-bot-items.ts";
import "./bot-item-links.css";

type Link={kind:"url";ref:string};
const PAGE=50;
function LinkTitle({url}:{url:string}){
 const parsed=new URL(url),text=(parsed.host+parsed.pathname+parsed.search+parsed.hash).replace(/\/$/,""),cut=text.lastIndexOf("/")+1;
 return <span className="bot-item-link-title"><span>{text.slice(0,cut)}</span><span>{text.slice(cut)}</span></span>;
}
/** 参考资料按需展开；只在作者查看时读取固定事项版本。 */
export function BotItemLinks({item,visible,onOpen,onRefresh}:{item:BotItem;visible:boolean;onOpen(url:string):Promise<void>;onRefresh():Promise<BotItem|undefined>}){
 const initial=item.links_total<=8?[...(item.links??[])]:[],[links,setLinks]=useState<Link[]>(initial),[reading,setReading]=useState(false),[error,setError]=useState(""),[open,setOpen]=useState(false),[position,setPosition]=useState<React.CSSProperties>({});
 const remaining=useRef(item.links_total-initial.length),loading=useRef(false),live=useRef(true),root=useRef<HTMLDivElement>(null),trigger=useRef<HTMLButtonElement>(null),popup=useRef<HTMLDivElement>(null),id=useId();
 const load=useCallback(async()=>{
  if(loading.current||remaining.current===0)return;
  loading.current=true;setReading(true);setError("");
  const end=remaining.current,offset=Math.max(0,end-PAGE);
  try{
   const batch:Link[]=[];
   for(let next=offset;next<end;){
    const limit=Math.min(20,end-next),page=await botItemsRequest({method:"items_links",bot_id:item.item_ref.bot_id,expected_item_ref:item.item_ref,offset:next,limit});
    if(page.item_ref?.bot_id!==item.item_ref.bot_id||page.item_ref?.item_id!==item.item_ref.item_id||page.item_ref?.revision!==item.item_ref.revision||page.item_ref?.sha256!==item.item_ref.sha256||page.total!==item.links_total||!Array.isArray(page.links)||page.links.length!==limit)throw Error("事项链接与原版本不同，请重新读取事项。");
    if(!live.current)return;batch.push(...page.links);next+=limit;
   }
   if(!live.current)return;
   remaining.current=offset;setLinks(current=>[...current,...(item.links_total>PAGE?batch.reverse():batch)]);
  }catch(error){if(live.current)setError((error as Error).message);}
  finally{loading.current=false;if(live.current)setReading(false);}
 },[item.item_ref.sha256]);
 useEffect(()=>{live.current=true;return()=>{live.current=false;};},[]);
 useEffect(()=>{if(!visible)setOpen(false);},[visible]);
 useLayoutEffect(()=>{
  if(!open||!visible)return;
  const measure=()=>{const box=trigger.current?.getBoundingClientRect();if(!box)return;const width=Math.min(320,innerWidth-16),below=innerHeight-box.bottom-8,above=box.top-8,up=below<Math.min(240,above);setPosition({width,left:Math.max(8,Math.min(innerWidth-width-8,box.right-width)),maxHeight:Math.max(40,Math.min(240,up?above:below)),...(up?{bottom:innerHeight-box.top+4}:{top:box.bottom+4})});};
  measure();popup.current?.focus({preventScroll:true});window.addEventListener("resize",measure);return()=>window.removeEventListener("resize",measure);
 },[open,visible]);
 useEffect(()=>{
  if(!open)return;
  const outside=(event:PointerEvent)=>{if(!root.current?.contains(event.target as Node)&&!popup.current?.contains(event.target as Node))setOpen(false);};
  const scroll=(event:Event)=>{if(!popup.current?.contains(event.target as Node))setOpen(false);};
  document.addEventListener("pointerdown",outside);window.addEventListener("scroll",scroll,true);return()=>{document.removeEventListener("pointerdown",outside);window.removeEventListener("scroll",scroll,true);};
 },[open]);
 const visit=(url:string)=>{void onOpen(url).then(()=>{if(live.current)setError("");}).catch(error=>{if(live.current)setError(error.message);});};
 const refresh=()=>{void onRefresh().then(latest=>{if(live.current&&latest?.item_ref.sha256===item.item_ref.sha256)void load();}).catch(error=>{if(live.current)setError(error.message);});};
 if(item.links_total===0)return null;
 return <div ref={root} className="bot-item-link-area" data-chat-keyboard-owner>
  <button ref={trigger} type="button" className="bot-item-references" aria-haspopup="dialog" aria-expanded={open} aria-controls={open?id:undefined} onClick={()=>{setOpen(value=>!value);if(!open&&!links.length)void load();}}><Icon name="link" size={14}/>参考资料<Icon name="chevron" size={12}/></button>
  {error&&!open&&<p role="alert" className="bot-items-error">{error}<button type="button" disabled={reading} onClick={refresh}>重新读取事项</button></p>}
  {visible&&open&&createPortal(<div ref={popup} id={id} role="dialog" aria-label="事项全部链接" tabIndex={-1} className="bot-item-link-popup" style={position} data-chat-keyboard-owner onKeyDown={event=>{if(event.key==="Escape"&&!event.nativeEvent.isComposing){event.preventDefault();event.stopPropagation();setOpen(false);trigger.current?.focus({preventScroll:true});}}}><div role="list">{links.map(link=><div role="listitem" key={link.ref}><button type="button" title={link.ref} aria-label={link.ref} onClick={()=>visit(link.ref)}><Icon name="link" size={14}/><LinkTitle url={link.ref}/></button></div>)}</div>{reading?<p role="status">正在读取链接…</p>:remaining.current>0&&<button type="button" className="bot-item-links-more" onClick={()=>void load()}>再显示 {Math.min(PAGE,remaining.current)} 项</button>}{error&&<p role="alert" className="bot-items-error">{error}<button type="button" disabled={reading} onClick={refresh}>重新读取事项</button></p>}</div>,document.body)}
 </div>;
}
