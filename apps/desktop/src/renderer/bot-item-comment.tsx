import React,{forwardRef,useEffect,useImperativeHandle,useRef,useState} from "react";
import {IconButton} from "@hetu/workbench-ui";
import {desktop} from "./bridge.ts";
import {botItemsRequest} from "./use-bot-items.ts";
import {AgentPromptEditor} from "./agent-prompt-editor.tsx";
import type {AgentPromptInput} from "./agent-prompt-input.ts";
import {useComposerAttachments} from "./composer-attachments.tsx";
import {validateAttachments,type SessionAttachment} from "../shared/session-attachments.ts";

export type BotItemCommentHandle={flush():Promise<void>;focus():void;type(text:string):boolean;append(text:string,attachments?:SessionAttachment[]):Promise<void>};
/** 与聊天共用编辑器；评论草稿按事项保存，与主聊天的GUI/TUI草稿分离。 */
export const BotItemComment=forwardRef<BotItemCommentHandle,{botId:string;itemId:string;locked:boolean;visible:boolean;waiting?:boolean;replyTarget?:string;onDraft?(text:string,attachments:SessionAttachment[]):void;onDraftStart?():void;onClearTarget?():void;onSend(text:string,attachments:SessionAttachment[],draftText:string):Promise<boolean|"held">}>(function BotItemComment({botId,itemId,locked,visible,waiting,replyTarget,onDraft,onDraftStart,onClearTarget,onSend},ref){
 const [text,setText]=useState(""),[attachments,setAttachments]=useState<SessionAttachment[]>([]),[ready,setReady]=useState(false),[error,setError]=useState(""),[sending,setSending]=useState(false);
 const editor=useRef<AgentPromptInput>(null),draft=useRef({text:"",attachments:[] as SessionAttachment[],revision:0,version:0,dirty:false}),saving=useRef<Promise<void>>(),attempt=useRef<{version:number;input:Record<string,unknown>}>(),live=useRef(true),composing=useRef(false),enabled=useRef(visible);enabled.current=visible;
 const sendActive=useRef(false),sendWaiters=useRef(new Set<()=>void>());
 const attached=useComposerAttachments("item:"+botId+":"+itemId,attachments,input=>{const {method,...fields}=input;return botItemsRequest({method:"items_attachment_"+method,bot_id:botId,item_id:itemId,...fields});},refs=>{if(!draft.current.text.trim()&&!draft.current.attachments.length)onDraftStart?.();change(draft.current.text,refs);},locked||sending||!ready,8000);
 const save=async():Promise<void>=>{
  await attached.flush();
  if(saving.current){await saving.current;if(draft.current.dirty)return save();return;}
  if(!draft.current.dirty)return;
  const fixed=attempt.current??{version:draft.current.version,input:{method:"items_draft_put",bot_id:botId,item_id:itemId,text:draft.current.text,attachments:draft.current.attachments,expected_revision:draft.current.revision,operation_key:"item-draft-"+crypto.randomUUID()}};attempt.current=fixed;
  const work=botItemsRequest(fixed.input).then(value=>{draft.current.revision=value.revision;if(draft.current.version===fixed.version)draft.current.dirty=false;attempt.current=undefined;});saving.current=work;
  try{await work;}finally{if(saving.current===work)saving.current=undefined;}
  if(draft.current.dirty)return save();
 };
 const change=(value:string,refs=draft.current.attachments)=>{draft.current={...draft.current,text:value,attachments:refs,dirty:true,version:draft.current.version+1};setText(value);setAttachments(refs);onDraft?.(value,refs);};
 useEffect(()=>{live.current=true;void botItemsRequest({method:"items_draft_get",bot_id:botId,item_id:itemId}).then(value=>{if(!live.current)return;draft.current={text:value.text,attachments:value.attachments??[],revision:value.revision,version:0,dirty:false};setText(value.text);setAttachments(value.attachments??[]);onDraft?.(value.text,value.attachments??[]);setReady(true);},error=>{if(live.current)setError(error.message);});return()=>{live.current=false;void save().catch(()=>{});};},[botId,itemId]);
 useEffect(()=>{if(!ready||!draft.current.dirty||composing.current)return;const timer=setTimeout(()=>void save().catch(error=>{if(live.current)setError(error.message);}),180);return()=>clearTimeout(timer);},[text,attachments,ready]);
 useEffect(()=>{if(locked||!ready||draft.current.dirty)return;const version=draft.current.version;void botItemsRequest({method:"items_draft_get",bot_id:botId,item_id:itemId}).then(saved=>{if(!live.current||draft.current.dirty||draft.current.version!==version||saved.revision<=draft.current.revision)return;draft.current={text:saved.text,attachments:saved.attachments??[],revision:saved.revision,version:version+1,dirty:false};setText(saved.text);setAttachments(saved.attachments??[]);},error=>{if(live.current)setError(error.message);});},[locked,ready]);
 useEffect(()=>desktop.onBeforeClose?.(save),[]);
 useImperativeHandle(ref,()=>({flush:save,focus:()=>editor.current?.focus({preventScroll:true}),type:text=>{if(locked||sending||!ready||!enabled.current)return false;editor.current?.focus({preventScroll:true});return editor.current?.insertText(text)??false;},append:async(value,refs=[])=>{
  // 上一题的清稿保存仍在途时接续等待，不丢弃刚转来的下一题输入。
  if(sendActive.current)await new Promise<void>(resolve=>sendWaiters.current.add(resolve));
  if(locked||!live.current||!ready||!enabled.current)throw Error("回复框尚未就绪，原答案保持。");
  if(value&&!draft.current.text.endsWith(value)||refs.length){const next=[draft.current.text,value].filter(Boolean).join("\n\n");if([...next].length>8000)throw Error("合并回复超过预算，原稿保持。");change(next,validateAttachments([...draft.current.attachments,...refs]));}await save();editor.current?.focus({preventScroll:true});
 }}));
 const send=async()=>{
  if(sending||waiting||locked||!ready||!enabled.current||composing.current||attached.busy||!draft.current.text.trim()&&!draft.current.attachments.length)return;
  const fixed=draft.current.text,refs=draft.current.attachments,version=draft.current.version;sendActive.current=true;setSending(true);setError("");
  try{await save();if(!enabled.current)throw Error("原事项已关闭，评论输入保持。");const result=await onSend(fixed.trim()?fixed:refs.map(ref=>`[附件：${ref.name}]`).join("\n"),refs,fixed);if(result&&live.current&&draft.current.version===version){if(result==="held"){change("",[]);await save();return;}const saved=await botItemsRequest({method:"items_draft_get",bot_id:botId,item_id:itemId});if(!live.current||draft.current.version!==version)return;if(saved.text!==""||saved.attachments?.length)throw Error("原评论已保存；事项草稿另有新文字，请重新读取核对。");draft.current={text:"",attachments:[],revision:saved.revision,version:version+1,dirty:false};setText("");setAttachments([]);onDraft?.("",[]);}}
  catch(error){if(live.current)setError((error as Error).message);}finally{sendActive.current=false;for(const resolve of sendWaiters.current)resolve();sendWaiters.current.clear();if(live.current)setSending(false);}
 };
 return <div className="bot-item-comment" aria-label="事项回复" data-chat-keyboard-owner {...attached.events}>
  {replyTarget&&<div className="bot-item-reply-target"><span>正在回答：{replyTarget}</span><IconButton icon="close" label="作为普通评论" onClick={onClearTarget}/></div>}
  {error&&<p className="bot-items-error" role="alert">{error}<button type="button" onClick={()=>void save().then(()=>setError("")).catch(error=>setError(error.message))}>保存原输入</button></p>}
  {attached.list}{ready?<div className="bot-item-comment-box">{attached.button}<div className="bot-item-comment-field" ref={element=>{if(element)element.inert=locked||sending;}}>
   <AgentPromptEditor ref={editor} scope={"bot-item:"+botId+":"+itemId} value={text} label="事项评论" placeholder="回复或补充…" onChange={value=>{if(!draft.current.text.trim()&&value.trim())onDraftStart?.();change(value);}} onSelect={()=>{}} onFocus={()=>{}} onBlur={()=>void save().catch(error=>setError(error.message))} onError={setError} onCompositionStart={()=>{composing.current=true;}} onCompositionEnd={()=>{composing.current=false;}} onKeyDown={event=>{if(event.nativeEvent.isComposing||event.keyCode===229||composing.current)return;if(event.key==="Escape"&&text){event.stopPropagation();return;}if(event.key==="Enter"&&!event.shiftKey&&!event.altKey&&!event.repeat){event.preventDefault();event.stopPropagation();void send();}}}/>
  </div><IconButton icon="arrow-up" label="回复事项" disabled={locked||sending||attached.busy||waiting||!text.trim()&&!attachments.length||[...text].length>8000} onClick={()=>void send()}/></div>:<p role="status">正在读取回复草稿…</p>}
 </div>;
});
