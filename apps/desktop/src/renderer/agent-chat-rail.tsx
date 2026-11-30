import React,{useEffect,useId,useLayoutEffect,useMemo,useRef,useState} from "react";
import "./agent-chat-rail.css";

export type AgentChatRailItem={id:string;text:string;reply:string;index:number};
const summary=(text:string)=>text.trim().replace(/\s+/g," ")||"空消息";

/** 定位原用户消息；采样只影响刻度，不缩减键盘和列表可达的历史。 */
export function AgentChatRail({items,scroll,onSelect,onRead}:{items:AgentChatRailItem[];scroll:React.RefObject<HTMLDivElement>;onSelect(item:AgentChatRailItem):void;onRead():void}){
 const root=useRef<HTMLDivElement>(null),list=useRef<HTMLDivElement>(null),focusRequest=useRef<string>(),opener=useRef<string>();
 const [wide,setWide]=useState(false),[active,setActive]=useState<string>(),[focused,setFocused]=useState<string>(),[preview,setPreview]=useState<string>(),[open,setOpen]=useState(false);
 const panelId=useId(),long=items.length>20,current=[focused,active].find(id=>items.some(item=>item.id===id))??items[0]?.id;
 const ticks=useMemo(()=>{
  if(items.length<=20)return items;
  const indexes=new Set(Array.from({length:20},(_,at)=>Math.round(at*(items.length-1)/19)));
  for(const id of [active,focused]){const index=items.findIndex(item=>item.id===id);if(index<0||indexes.has(index))continue;const replace=[...indexes].filter(at=>at!==0&&at!==items.length-1&&items[at].id!==focused).sort((a,b)=>Math.abs(a-index)-Math.abs(b-index))[0];if(replace!==undefined)indexes.delete(replace);indexes.add(index);}
  return [...indexes].sort((a,b)=>a-b).map(at=>items[at]);
 },[items,active,focused]);
 useEffect(()=>{
  const element=scroll.current;if(!element)return;
  const resize=new ResizeObserver(()=>setWide(element.clientWidth>=512));resize.observe(element);
  return()=>resize.disconnect();
 },[scroll]);
 useEffect(()=>{
  const element=scroll.current;if(!element)return;let timer:ReturnType<typeof setTimeout>|undefined;
  const update=()=>{const top=element.getBoundingClientRect().top+24,ids=new Set(items.map(item=>item.id));let next:string|undefined;for(const node of element.querySelectorAll<HTMLElement>("[data-entry]")){if(!ids.has(node.dataset.entry!))continue;if(!next)next=node.dataset.entry;if(node.getBoundingClientRect().top<=top)next=node.dataset.entry;else break;}setActive(next);};
  const read=()=>{clearTimeout(timer);timer=setTimeout(update,120);};element.addEventListener("scroll",read);update();
  return()=>{clearTimeout(timer);element.removeEventListener("scroll",read);};
 },[items,scroll]);
 useEffect(()=>{if(!wide){setOpen(false);setPreview(undefined);setFocused(undefined);}},[wide]);
 useLayoutEffect(()=>{
  const id=focusRequest.current;if(!id)return;
  const scope=open?list.current:root.current,button=[...scope?.querySelectorAll<HTMLButtonElement>("[data-message-id]")??[]].find(node=>node.dataset.messageId===id);
  if(button){focusRequest.current=undefined;button.focus({preventScroll:true});button.scrollIntoView({block:"nearest"});}
 },[focused,open,ticks]);
 const focusItem=(index:number)=>{const item=items[Math.max(0,Math.min(items.length-1,index))];if(!item)return;focusRequest.current=item.id;setFocused(item.id);setPreview(item.id);};
 const close=(restore=false)=>{setOpen(false);setPreview(undefined);if(restore){const id=items.some(item=>item.id===opener.current)?opener.current:current;focusRequest.current=id;setFocused(id);}};
 const select=(item:AgentChatRailItem,restore=false)=>{close(restore);onSelect(item);};
 const keyboard=(event:React.KeyboardEvent)=>{
  if(event.defaultPrevented||event.nativeEvent.isComposing)return;
  if(event.key==="Escape"){event.preventDefault();event.stopPropagation();close(open);return;}
  if(event.altKey&&event.key==="ArrowDown"&&long){event.preventDefault();opener.current=current;focusRequest.current=current;setOpen(true);return;}
  const index=items.findIndex(item=>item.id===current),next=event.key==="Home"?0:event.key==="End"?items.length-1:event.key==="ArrowDown"?index+1:event.key==="ArrowUp"?index-1:null;
  if(next===null||event.altKey||event.metaKey||event.ctrlKey)return;event.preventDefault();event.stopPropagation();focusItem(next);
 };
 if(!wide||!items.length)return null;
 const shown=items.find(item=>item.id===preview);
 return <div ref={root} className="agent-chat-rail" data-chat-keyboard-owner onKeyDown={keyboard} onPointerEnter={event=>{if(long&&event.pointerType!=="touch")setOpen(true);}} onPointerLeave={()=>{setPreview(undefined);if(!root.current?.contains(document.activeElement))setOpen(false);}} onBlur={event=>{if(!event.currentTarget.contains(event.relatedTarget)){setFocused(undefined);setPreview(undefined);setOpen(false);}}}>
  <div role="toolbar" aria-label="你的消息" aria-orientation="vertical" className="agent-chat-rail-ticks" onWheel={event=>{if(event.ctrlKey||!scroll.current)return;onRead();scroll.current.scrollTop+=event.deltaY*(event.deltaMode===1?16:event.deltaMode===2?scroll.current.clientHeight:1);}}>
   {ticks.map(item=><button key={item.id} type="button" data-message-id={item.id} tabIndex={item.id===current?0:-1} aria-current={item.id===active?"true":undefined} aria-label={`第 ${items.indexOf(item)+1} / ${items.length} 条消息：${summary(item.text).slice(0,120)}`} aria-expanded={long&&item.id===current?open:undefined} aria-controls={long&&open?panelId:undefined} aria-keyshortcuts={long?"Alt+ArrowDown":undefined} onPointerEnter={event=>{if(event.pointerType==="touch")return;if(long)setOpen(true);else setPreview(item.id);}} onFocus={event=>{setFocused(item.id);if(event.currentTarget.matches(":focus-visible")&&!long)setPreview(item.id);}} onClick={()=>select(item)}><span aria-hidden data-active={item.id===(preview??active)}/></button>)}
  </div>
  {!long&&shown&&<div className="agent-chat-rail-preview" role="tooltip" style={{top:(ticks.indexOf(shown)+.5)*11-24}}><p>{summary(shown.text)}</p>{shown.reply&&<p>{summary(shown.reply)}</p>}</div>}
  {long&&open&&<div ref={list} id={panelId} className="agent-chat-rail-list" role="dialog" aria-label="你的消息列表"><header>你的消息 <span>{items.length}</span></header><div>{items.map((item,index)=><button key={item.id} type="button" data-message-id={item.id} tabIndex={item.id===current?0:-1} aria-current={item.id===active?"true":undefined} onFocus={()=>setFocused(item.id)} onClick={event=>select(item,event.detail===0)}><span>{index+1}</span><p>{summary(item.text)}</p></button>)}</div></div>}
 </div>;
}
