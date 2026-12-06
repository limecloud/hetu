import React,{useEffect,useLayoutEffect,useRef,useState} from "react";
import {Icon,IconButton} from "@hetu/workbench-ui";
import {desktop} from "./bridge.ts";
import {itemGroups,itemStatuses,type BotItem,type BotItemGroup,type BotItemStatus} from "../shared/bot-items.ts";
import {botItemsRequest,readBotItem,readBotItemText,useBotItems} from "./use-bot-items.ts";
import {BotItemMarkdown} from "./bot-item-markdown.tsx";
import {BotItemComment,type BotItemCommentHandle} from "./bot-item-comment.tsx";
import {BotItemLinks} from "./bot-item-links.tsx";
import {AttachmentChips} from "./composer-attachments.tsx";
import {BotItemSelection,BotItemSnoozeMenu,itemStatusIcon as statusIcon} from "./bot-item-selection.tsx";
import {BotItemSnoozeDialog} from "./bot-item-snooze-dialog.tsx";
import {BotItemQuestions,type BotItemQuestionsHandle} from "./bot-item-questions.tsx";
import {useBotRowPreview} from "./bot-row-preview.tsx";
import "./bot-items.css";

import type {ActivityItemRequest} from "../shared/activity-inbox.ts";

type View={itemId?:string;folded:Set<BotItemGroup>;shown:Partial<Record<BotItemGroup,number>>;needsYou:boolean;chatId?:string;statusDrafts?:Record<string,string>;selection?:Record<string,BotItem>;anchor?:string};
const views=new Map<string,View>();
const active=(item:BotItem)=>!["done","canceled"].includes(item.status);
function ItemRow({item,visible,unseen,selected,selecting,disabled,openDisabled,onOpen,onStatus,onSnooze,onPickTime,onSelect}:{item:BotItem;visible:boolean;unseen:boolean;selected:boolean;selecting:boolean;disabled:boolean;openDisabled:boolean;onOpen():void;onStatus(status:BotItemStatus):void;onSnooze(until:number|null):void;onPickTime():void;onSelect(on:boolean,range:boolean):void}){
 const shape=item.ask_preview as {questions:{prompt:string;line?:string;options:{label:string}[];recommended?:number;multi?:boolean}[]}|undefined,question=item.status==="needs_you"&&!["snoozed","stale"].includes(item.group),wait=item.status==="waiting"&&item.group!=="snoozed";
 const preview=useBotRowPreview(question||wait?<><p className="bot-preview-title">{item.title}</p>{(question?item.question_gist:item.wait)&&<p className="bot-preview-gist">{question?item.question_gist:item.wait}</p>}{question&&shape?.questions.map((q,i)=><div key={i} className="bot-preview-decision"><p>{q.line??q.prompt}</p>{q.options.length>0&&<div className="bot-preview-options">{q.options.map((option,n)=><span key={n}>{option.label}{q.recommended===n&&<small>推荐</small>}</span>)}</div>}</div>)}</>:null,visible);
 return <div className="bot-item-row" role="listitem" data-item-id={item.item_ref.item_id} data-selected={selected||undefined} data-unseen={unseen||undefined} data-muted={["snoozed","stale","closed"].includes(item.group)||undefined}>
  <span className="bot-item-state" title={itemStatuses[item.status]} data-selecting={selecting||undefined}><Icon name={statusIcon[item.status]} size={14}/><input type="checkbox" className="bot-item-check" aria-label={"选择事项 "+item.title} checked={selected} disabled={disabled} onChange={()=>{}} onClick={event=>onSelect(!selected,event.shiftKey)}/></span>
  <button type="button" className="bot-item-open" ref={preview.trigger} {...preview.events} aria-describedby={preview.describedBy} onClick={()=>{preview.close();onOpen();}} disabled={openDisabled} title={question||wait?undefined:item.title}><span className="bot-item-title">{item.title}</span></button>
  {item.snoozed_until&&item.group==="snoozed"?<time className="bot-item-age" dateTime={new Date(item.snoozed_until).toISOString()}>{new Date(item.snoozed_until).toLocaleDateString()}</time>:null}
  {preview.node}{active(item)&&<div className="bot-item-row-actions"><IconButton icon="checkmark" label={"完成事项 "+item.title} disabled={disabled} onClick={()=>onStatus("done")}/><BotItemSnoozeMenu label={"延后事项 "+item.title} disabled={disabled} snoozed={!!item.snoozed_until} onSnooze={onSnooze} onPickTime={onPickTime}/><IconButton icon="close" label={"取消事项 "+item.title} disabled={disabled} onClick={()=>onStatus("canceled")}/></div>}
 </div>;
}
export function BotItemsPanel({botId,visible,busy,sessions,currentSessionId,onOpenSession,activityItem,registerFlush}:{registerFlush?(flush?:()=>Promise<void>):void;activityItem?:ActivityItemRequest;botId:string;visible:boolean;busy:boolean;sessions:{session_id:string;title:string}[];currentSessionId?:string;onOpenSession(id:string):Promise<void>}){
 const initial=views.get(botId),[view,setView]=useState<View>(()=>initial??{folded:new Set(["planned","snoozed","stale","closed"]),shown:{},needsYou:false});
 const [snooze,setSnooze]=useState<{items:BotItem[];bulk:boolean;opener:HTMLElement}>();
 const [replyTarget,setReplyTarget]=useState(""),[composerDirty,setComposerDirty]=useState(false),[questionWorking,setQuestionWorking]=useState(false),questions=useRef<BotItemQuestionsHandle>(null);
 const {state,error,setError,reading,pending,load}=useBotItems(botId,visible),[item,setItem]=useState<BotItem>(),[events,setEvents]=useState<any[]>([]),[eventPage,setEventPage]=useState<number|null>(null),[detailReading,setDetailReading]=useState(false),[acting,setActing]=useState(false),[status,setStatus]=useState<{items:BotItem[];value:BotItemStatus;bulk:boolean;draftKey:string}>(),[note,setNote]=useState(""),[actionError,setActionError]=useState("");
 const root=useRef<HTMLElement>(null),dialog=useRef<HTMLDialogElement>(null),opener=useRef<HTMLElement>(),returnRow=useRef<string>(),scroll=useRef(0),live=useRef(true),ticket=useRef(0),working=useRef(false),seen=useRef<number>(),comment=useRef<BotItemCommentHandle>(null);
 const changeView=(patch:Partial<View>)=>setView(current=>({...current,...patch}));
 const pendingActivity=useRef<ActivityItemRequest>();
 useLayoutEffect(()=>{
  registerFlush?.(async()=>{await comment.current?.flush();await questions.current?.flush();});
  return()=>registerFlush?.();
 },[registerFlush]);
 useEffect(()=>{views.delete(botId);views.set(botId,view);if(views.size>128)views.delete(views.keys().next().value!);},[botId,view]);
 useEffect(()=>{live.current=true;return()=>{live.current=false;++ticket.current;};},[]);
 const readDetail=async(itemId:string,append=false)=>{
  const current=++ticket.current;setDetailReading(true);
  try{const next=await readBotItem(botId,itemId);if(append&&item?.item_ref.sha256!==next.item_ref.sha256)throw Error("事项动态已变化，请重新读取原事项。");const page=await botItemsRequest({method:"items_events",bot_id:botId,expected_item_ref:next.item_ref,offset:append?eventPage:0,limit:20});
   for(const event of page.events)if(event.kind==="commented"&&event.text_read)event.text=await readBotItemText(event.text_read);
   if(!live.current||current!==ticket.current)return;
   const target = pendingActivity.current;
   if (target?.item_ref.item_id === itemId) {
    if (next.item_ref.sha256 !== target.item_ref.sha256 || next.group !== "needs_you")
     throw Error("原事项已变化，请从列表重新打开。");
    pendingActivity.current = undefined;
   }
   setItem(next);setEvents(previous=>append?[...previous,...page.events]:page.events);setEventPage(page.next_offset);setError("");
   if (target?.item_ref.item_id === itemId) target.opened();
   return next;
  }catch(error){if(live.current&&current===ticket.current)setError((error as Error).message);throw error;}
  finally{if(live.current&&current===ticket.current)setDetailReading(false);}
 };
 useEffect(()=>{if(view.itemId&&visible)void readDetail(view.itemId).catch(()=>{});else{++ticket.current;setDetailReading(false);}},[botId,view.itemId,visible,state?.catalog_revision]);
 useLayoutEffect(()=>{if(view.itemId&&visible)root.current?.focus({preventScroll:true});},[view.itemId,visible]);
 useEffect(()=>{if(status&&visible){if(!dialog.current?.open)dialog.current?.showModal();return;}if(dialog.current?.open)dialog.current.close();},[!!status,visible]);
 const openItem=(next:BotItem)=>{scroll.current=root.current?.closest<HTMLElement>(".bot-inspector-body")?.scrollTop??0;returnRow.current=next.item_ref.item_id;setItem(undefined);setEvents([]);changeView({itemId:next.item_ref.item_id});};
 const seenActivity=useRef<ActivityItemRequest>();
 useEffect(() => {
  if (!visible || !activityItem || seenActivity.current === activityItem) return;
  let current = true;
  void (async () => {
   await comment.current?.flush();
   await questions.current?.flush();
   if (!current) return;
   seenActivity.current = activityItem;
   pendingActivity.current = activityItem;
   setItem(undefined);
   setEvents([]);
   const itemId = activityItem.item_ref.item_id;
   if (view.itemId === itemId) await readDetail(itemId);
   else changeView({itemId});
  })().catch(error => { if (current) setActionError(error.message); });
  return () => { current = false; };
 }, [activityItem, visible]);
 const back=()=>{if(acting)return;void (async()=>{await comment.current?.flush();await questions.current?.flush();changeView({itemId:undefined});requestAnimationFrame(()=>{const scroller=root.current?.closest<HTMLElement>(".bot-inspector-body");if(scroller)scroller.scrollTop=scroll.current;const row=root.current?.querySelector<HTMLElement>('[data-item-id="'+returnRow.current+'"] .bot-item-open');(row??root.current)?.focus({preventScroll:true});});})().catch(error=>setActionError(error.message));};
 const refreshAfter=async(receipt:any)=>{let next=await load();if(next.catalog_revision<receipt.result?.catalog_revision)next=await load();if(next.catalog_revision<receipt.result?.catalog_revision)throw Error("事项最新版本尚未回读，请查询原操作。");if(view.itemId)await readDetail(view.itemId);await botItemsRequest({method:"items_acknowledge",operation_key:receipt.operation_key});if(receipt.item_bot_id===botId&&Array.isArray(receipt.result?.items)){const selection={...view.selection};for(const row of receipt.result.items)delete selection[row.item_ref.item_id];changeView({selection,anchor:undefined});}await load();};
 const changeItems=async(method:string,fields:Record<string,unknown>)=>{
  if(working.current||busy||!visible)return false;working.current=true;setActing(true);setActionError("");
  try{const receipt=await botItemsRequest({method,bot_id:botId,...fields,operation_key:"item-"+crypto.randomUUID()});if(!live.current)return false;if(receipt.state!=="succeeded")throw Error(receipt.error?.message??"原事项决定尚未完成。");await refreshAfter(receipt);return true;}
  catch(error){if(live.current){await load().catch(()=>{});setActionError((error as Error).message);}return false;}
  finally{working.current=false;if(live.current)setActing(false);}
 };
 const mutate=(method:string,target:BotItem,fields:Record<string,unknown>)=>changeItems(method,{expected_item_ref:target.item_ref,...fields});
 const mutateMany=(method:string,targets:BotItem[],fields:Record<string,unknown>)=>changeItems(method,{expected_item_refs:targets.map(item=>item.item_ref),...fields});
 const pickTime=(target:BotItem|BotItem[])=>{
  if(working.current||busy||pending||!visible)return;
  const focused=document.activeElement as HTMLElement,opener=focused.closest<HTMLDetailsElement>("details.popover-menu")?.querySelector<HTMLElement>(":scope > summary")??focused;
  root.current?.querySelectorAll<HTMLDetailsElement>("details[open]").forEach(menu=>{menu.open=false;});setActionError("");
  setSnooze({items:(Array.isArray(target)?target:[target]).filter(active),bulk:Array.isArray(target),opener});
 };
 const leaveSnooze=()=>{const trigger=snooze?.opener;setSnooze(undefined);requestAnimationFrame(()=>{if(root.current?.checkVisibility())(trigger?.checkVisibility()?trigger:root.current)?.focus({preventScroll:true});});};
 const selectStatus=(target:BotItem|BotItem[],value:BotItemStatus)=>{
  const focused=document.activeElement as HTMLElement,trigger=focused.closest<HTMLDetailsElement>("details.popover-menu")?.querySelector<HTMLElement>(":scope > summary");
  root.current?.querySelectorAll<HTMLDetailsElement>("details[open]").forEach(menu=>{menu.open=false;});
  const bulk=Array.isArray(target),items=bulk?target:[target],first=items[0],draftKey=items.map(item=>item.item_ref.item_id).sort().join(",")+":"+value;
  if(["waiting","needs_you"].includes(value)){opener.current=trigger??focused;setNote(view.statusDrafts?.[draftKey]??(items.length===1?(value==="waiting"?first.wait??"":String(first.question??first.question_gist??"")):""));setStatus({items,value,bulk,draftKey});}
  else if(bulk)void mutateMany("items_set_many",items,{patch:{status:value}});else void mutate("items_set",first,{patch:{status:value}});
 };
 const recover=async(continueOriginal=false)=>{
  if(!pending||working.current)return false;working.current=true;setActing(true);setActionError("");try{const receipt=await botItemsRequest({method:"items_recover",operation_key:pending.operation_key,continue_original:continueOriginal});if(!live.current)return false;if(receipt.state==="not_found")throw Error("原事项决定尚无回执，可继续同一操作。");if(receipt.state==="rejected"){await botItemsRequest({method:"items_acknowledge",operation_key:receipt.operation_key});await load();}if(receipt.state!=="succeeded")throw Error(receipt.error?.message??"原决定仍待核对。");await refreshAfter(receipt);return true;}catch(error){if(live.current)setActionError((error as Error).message);return false;}finally{working.current=false;if(live.current)setActing(false);}
 };
 const leaveStatus=()=>{setStatus(undefined);requestAnimationFrame(()=>{if(root.current?.checkVisibility()&&opener.current?.checkVisibility())opener.current.focus({preventScroll:true});});};
 const finishStatus=()=>{if(status){const drafts={...view.statusDrafts};delete drafts[status.draftKey];changeView({statusDrafts:drafts});}leaveStatus();};
 useEffect(()=>{
  if(!visible||!state||view.itemId||activityItem||pending||seen.current===state.through_event_id)return;
  seen.current=state.through_event_id;
  // 只固定打开时的列表水位；保留本次原水位以呈现新变化，不随每次轮询标记新事件。
  void botItemsRequest({method:"items_seen",bot_id:botId,through_event_id:state.through_event_id,expected_catalog_revision:state.catalog_revision,operation_key:"items-seen-"+crypto.randomUUID()}).catch(()=>{});
 },[botId,visible,!!state,pending?.operation_key,view.itemId,activityItem?.id]);
 const locked=busy||acting||!!pending;
 const matching=(row:BotItem)=>(!view.needsYou||row.status==="needs_you")&&(!view.chatId||row.source.session_id===view.chatId);
 const rows=state?.items.filter(matching)??[],filtered=view.needsYou||!!view.chatId,allClear=!!state&&state.total>0&&!filtered&&!state.groups.needs_you&&!state.groups.working;
 const selected=Object.values(view.selection??{});
 const clearSelection=()=>changeView({selection:{},anchor:undefined});
 const select=(target:BotItem,on:boolean,range:boolean)=>{
  if(locked)return;const ordered=Object.keys(itemGroups).flatMap(group=>rows.filter(row=>row.group===group)),from=ordered.findIndex(row=>row.item_ref.item_id===view.anchor),to=ordered.indexOf(target),picked=range&&from>=0?ordered.slice(Math.min(from,to),Math.max(from,to)+1):[target],selection={...view.selection};
  for(const row of picked)if(on){selection[row.item_ref.item_id]??=row;}else delete selection[row.item_ref.item_id];
  if(Object.keys(selection).length>100){setActionError("每次最多选择 100 项。");return;}changeView({selection,anchor:target.item_ref.item_id});
 };
 const fault=actionError||error;
 const comments=[...events].reverse().filter(event=>event.kind==="commented"&&event.text);
 const chatTarget=item?.chat_target;
 return <section className="bot-items" aria-label="Bot 事项" ref={root} tabIndex={-1} data-chat-keyboard-owner onKeyDown={event=>{
  if(event.defaultPrevented||event.nativeEvent.isComposing||event.keyCode===229||status||snooze)return;
  if(view.itemId&&questions.current?.key(event))return;
  const menu=(event.target as Element).closest<HTMLDetailsElement>("details[open]");
  if(event.key==="Escape"&&menu){event.preventDefault();event.stopPropagation();menu.open=false;menu.querySelector<HTMLElement>("summary")?.focus();return;}
  if(!view.itemId&&selected.length&&event.key==="Escape"){event.preventDefault();event.stopPropagation();clearSelection();return;}
  if(view.itemId&&(event.key==="Escape"||event.metaKey&&event.key==="["||event.altKey&&event.key==="ArrowLeft")){
   event.preventDefault();event.stopPropagation();back();return;
  }
  if(view.itemId&&!event.metaKey&&!event.ctrlKey&&!event.altKey&&event.key.length===1&&!(event.target as Element).closest('button,summary,a,input,select,textarea,[contenteditable="true"]')&&comment.current?.type(event.key)){event.preventDefault();event.stopPropagation();}
 }}>
  {pending&&<div className="bot-items-error" role="alert">{pending.bot_id===botId?"原事项操作待核对。":"另一位 Bot 的事项操作待核对。"}<button type="button" disabled={acting} onClick={()=>void recover()}>查询原操作</button><button type="button" disabled={acting} onClick={()=>void recover(true)}>继续原操作</button></div>}
  {fault&&<div className="bot-items-error" role="alert">{fault}<button type="button" disabled={reading||acting} onClick={()=>void (view.itemId?readDetail(view.itemId):load()).then(()=>setActionError("")).catch(()=>{})}>重新读取</button></div>}
  {view.itemId?<>
   <div className="bot-item-back"><button type="button" disabled={acting} onClick={back}><Icon name="arrow-left" size={14}/>返回</button></div>
   {detailReading&&!item&&<p role="status">正在读取事项…</p>}
   {item&&<div className="bot-item-detail" aria-label="事项详情">
    <header><h4>{item.title}</h4><div className="bot-item-meta"><details className="popover-menu"><summary aria-label="事项状态" aria-disabled={locked||undefined} onClick={event=>{if(locked)event.preventDefault();}}><Icon name={statusIcon[item.status]} size={14}/>{itemStatuses[item.status]}<Icon name="chevron" size={12}/></summary><div className="menu-panel">{Object.entries(itemStatuses).map(([value,label])=><button type="button" key={value} disabled={locked||item.status===value||!active(item)&&!["planned","working"].includes(value)} onClick={()=>selectStatus(item,value as BotItemStatus)}>{label}</button>)}</div></details></div>
    {item.snoozed_until&&<p className="bot-item-note">延后至 {new Date(item.snoozed_until).toLocaleString(undefined,{month:"short",day:"numeric",hour:"2-digit",minute:"2-digit"})} <button type="button" disabled={locked} onClick={()=>void mutate("items_snooze",item,{until_ms:null})}>取消延后</button></p>}
    </header>
    {item.question&&!item.ask&&<div className="bot-item-question"><BotItemMarkdown text={String(item.question)} onError={setError}/></div>}
    <BotItemQuestions key={"questions:"+item.item_ref.item_id} ref={questions} item={item} locked={locked} visible={visible} composerDirty={composerDirty} onWorking={setQuestionWorking} onTarget={setReplyTarget} onType={async(text,attachments)=>{if(!comment.current)throw Error("回复框尚未就绪，原答案保持。");await comment.current.append(text,attachments);}} onSend={(text,reply_to,expected_item_ref,draft_text,attachments,draft_attachments)=>changeItems("items_reply",{text,reply_to,expected_item_ref,draft_text,attachments,draft_attachments})}/>
    {item.description&&<div className="bot-item-description"><BotItemMarkdown text={String(item.description)} onError={setError}/></div>}
    {item.done_means&&<details className="bot-item-goal"><summary>处理目标</summary><BotItemMarkdown text={String(item.done_means)} onError={setError}/></details>}
    {item.wait&&<div className="bot-item-content"><strong>正在等待</strong><BotItemMarkdown text={item.wait} onError={setError}/></div>}
    {item.close_note&&<div className="bot-item-content"><strong>{itemStatuses[item.status]}</strong><BotItemMarkdown text={String(item.close_note)} onError={setError}/></div>}
    <BotItemLinks key={item.item_ref.sha256} item={item} visible={visible} onOpen={url=>desktop.agentSession("open_link",{url})} onRefresh={()=>readDetail(item.item_ref.item_id)}/>
    {chatTarget&&chatTarget.session_id!==currentSessionId&&<div className="bot-item-chat"><Icon name={chatTarget.is_home?"house":"comment"} size={14}/><button type="button" disabled={busy} title={chatTarget.fallback?"原聊天已不存在，继续打开当前主聊天。":undefined} onClick={()=>void onOpenSession(chatTarget.session_id).catch(error=>setError(error.message))}>{chatTarget.fallback?"打开主聊天":"查看相关对话"}</button></div>}
    {eventPage!==null&&<button type="button" disabled={detailReading} onClick={()=>void readDetail(item.item_ref.item_id,true).catch(()=>{})}>更早的评论</button>}
    {comments.length>0&&<section className="bot-item-activity" aria-label="事项评论"><h5>评论</h5>{comments.map(event=><article key={event.event_id}><header><strong>{event.actor.kind==="owner"?"你":"AI"}</strong></header><BotItemMarkdown text={event.text} onError={setActionError}/>{event.attachments?.length?<AttachmentChips refs={event.attachments} request={input=>{const {method,...fields}=input;return botItemsRequest({method:"items_attachment_"+method,bot_id:botId,item_id:item.item_ref.item_id,...fields});}}/>:null}{event.delivery&&event.delivery.state!=="accepted"&&<p className="bot-item-delivery" role="status" data-delivery={event.delivery.state}>{event.delivery.state==="rejected"?"发送未成功，评论已保留":"发送结果待确认，请勿重复提交"}{event.delivery.error&&"："+event.delivery.error}</p>}</article>)}</section>}
    <BotItemComment key={item.item_ref.item_id} ref={comment} botId={botId} itemId={item.item_ref.item_id} locked={locked} visible={visible} waiting={questionWorking} replyTarget={replyTarget} onDraft={(text,attachments)=>{setComposerDirty(!!text.trim()||attachments.length>0);if(!text.trim()&&!attachments.length)questions.current?.cleared();}} onDraftStart={()=>questions.current?.started()} onClearTarget={()=>questions.current?.dismiss()} onSend={async(text,attachments,draft_text)=>{if(replyTarget)return await questions.current?.fromBox(text,attachments,draft_text)??false;const accepted=await mutate("items_reply",item,{text,attachments,draft_text,draft_attachments:attachments});if(accepted)return true;const original=await botItemsRequest({method:"items_pending"});return original?.bot_id===botId;}}/>
   </div>}
  </>:<>
   <div className="bot-items-toolbar"><details className="popover-menu"><summary aria-label="筛选事项"><Icon name="sliders" size={14}/></summary><div className="menu-panel"><label><input type="checkbox" checked={view.needsYou} onChange={event=>changeView({needsYou:event.target.checked,selection:{},anchor:undefined})}/>只看需要你的事项</label><label>聊天<select aria-label="按聊天筛选事项" value={view.chatId??""} onChange={event=>changeView({chatId:event.target.value||undefined,selection:{},anchor:undefined})}><option value="">全部聊天</option>{sessions.map(chat=><option key={chat.session_id} value={chat.session_id}>{chat.title}</option>)}</select></label></div></details><IconButton icon="refresh" label="刷新事项" disabled={reading} onClick={()=>void load().catch(()=>{})}/></div>
   {!state&&reading&&<p className="bot-items-empty" role="status">正在读取事项…</p>}
   {state&&state.total===0&&!filtered&&<p className="bot-items-empty">暂无事项</p>}
   {allClear&&<p className="bot-items-clear"><Icon name="checkmark" size={14}/>目前没有需要你处理的事项</p>}
   {Object.entries(itemGroups).map(([value,label])=>{const group=value as BotItemGroup,groupRows=rows.filter(row=>row.group===group),folded=view.folded.has(group),shown=view.shown[group]??5,limit=groupRows.length===shown+1?shown+1:shown;if(!groupRows.length)return null;return <section className="bot-item-group" key={group} aria-label={label}><button type="button" className="bot-item-group-toggle" aria-expanded={!folded} onClick={()=>{const next=new Set(view.folded);folded?next.delete(group):next.add(group);changeView({folded:next});}}><Icon name="chevron" size={12}/><strong>{label}</strong><span>{groupRows.length}</span></button>{!folded&&<div role="list" aria-label={label+"事项"}>{groupRows.slice(0,limit).map(row=><ItemRow key={row.item_ref.item_id} item={row} visible={visible} unseen={row.others_last_event_id>(state?.seen_event_id??0)} selected={!!view.selection?.[row.item_ref.item_id]} selecting={selected.length>0} onSelect={(on,range)=>select(row,on,range)} disabled={locked} openDisabled={busy||acting} onOpen={()=>openItem(row)} onStatus={status=>selectStatus(row,status)} onSnooze={until_ms=>void mutate("items_snooze",row,{until_ms})} onPickTime={()=>pickTime(row)}/>)}{groupRows.length>limit&&<button type="button" className="bot-items-more" onClick={()=>changeView({shown:{...view.shown,[group]:groupRows.length}})}>再显示 {groupRows.length-limit} 项</button>}</div>}</section>;})}
   {state?.next_offset!==null&&state?.next_offset!==undefined&&<button type="button" className="bot-items-more" disabled={reading} onClick={()=>void load(true).catch(()=>{})}>更多事项</button>}
   {selected.length>0&&<BotItemSelection items={selected} disabled={locked} onClear={clearSelection} onStatus={value=>selectStatus(selected,value)} onPickTime={()=>pickTime(selected)} onSnooze={until_ms=>{root.current?.querySelectorAll<HTMLDetailsElement>("details[open]").forEach(menu=>{menu.open=false;});void mutateMany("items_snooze_many",selected.filter(active),{until_ms});}}/>}
   {state&&filtered&&!rows.length&&<div className="bot-items-empty"><p>没有匹配的事项</p><button type="button" onClick={()=>changeView({needsYou:false,chatId:undefined,selection:{},anchor:undefined})}>清除筛选</button></div>}
  </>}
  {snooze&&<BotItemSnoozeDialog visible={visible} busy={busy||acting} pending={!!pending} error={fault} onClose={leaveSnooze} onSubmit={async until_ms=>{const saved=snooze.bulk?await mutateMany("items_snooze_many",snooze.items,{until_ms}):await mutate("items_snooze",snooze.items[0],{until_ms});if(saved)leaveSnooze();}} recovery={<div className="bot-items-error" role="alert">原延后操作待核对。<button type="button" disabled={acting} onClick={()=>void recover().then(saved=>{if(saved)leaveSnooze();})}>查询原操作</button><button type="button" disabled={acting} onClick={()=>void recover(true).then(saved=>{if(saved)leaveSnooze();})}>继续原操作</button></div>}/>}
  {status&&<dialog ref={dialog} className="bot-item-status-dialog" aria-label={itemStatuses[status.value]+"事项"} onCancel={event=>{event.preventDefault();if(!acting)leaveStatus();}}>
   <form onSubmit={event=>{event.preventDefault();const target=status,patch={status:target.value,...(target.value==="waiting"?{wait:note}:{question:note})};void (target.bulk?mutateMany("items_set_many",target.items,{patch}):mutate("items_set",target.items[0],{patch})).then(saved=>{if(saved)finishStatus();});}}>
    <h4>{itemStatuses[status.value]}事项{status.items.length>1?"（"+status.items.length+" 项）":""}</h4>
    <label>{status.value==="waiting"?"正在等什么":"需要你决定什么"}{status.value==="waiting"?<input autoFocus disabled={acting||!!pending} value={note} maxLength={200} onChange={event=>{const text=event.target.value;setNote(text);changeView({statusDrafts:{...view.statusDrafts,[status.draftKey]:text}});}}/>:<textarea autoFocus disabled={acting||!!pending} value={note} maxLength={8000} rows={3} onChange={event=>{const text=event.target.value;setNote(text);changeView({statusDrafts:{...view.statusDrafts,[status.draftKey]:text}});}}/>}</label>
    {fault&&<p role="alert" className="bot-items-error">{fault}</p>}{pending&&<div className="bot-items-error" role="alert">原事项操作待核对。<button type="button" disabled={acting} onClick={()=>void recover().then(saved=>{if(saved)finishStatus();})}>查询原操作</button><button type="button" disabled={acting} onClick={()=>void recover(true).then(saved=>{if(saved)finishStatus();})}>继续原操作</button></div>}
    <footer><button type="button" disabled={acting} onClick={leaveStatus}>返回</button><button type="submit" className="primary" disabled={acting||!!pending||!note.trim()}>确定</button></footer>
   </form>
  </dialog>}
 </section>;
}
