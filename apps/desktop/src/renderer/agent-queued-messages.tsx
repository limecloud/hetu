import React,{useEffect,useRef,useState} from "react";
import {IconButton} from "@hetu/workbench-ui";
import type {QueuedChatDraft} from "../agent-session-contract.ts";
import {composing} from "./session-search.ts";

export type QueueAction=(id:string,action:"restore"|"discard"|"move"|"edit"|"hold"|"resume"|"detach",input?:{original?:string;text?:string;order?:string[];target?:string})=>Promise<boolean>;

export function QueuedMessages({items,change,busy}:{items:QueuedChatDraft[];change:QueueAction;busy:boolean}){
  const [editing,setEditing]=useState<QueuedChatDraft>(),[text,setText]=useState(""),[saving,setSaving]=useState(false);
  const drag=useRef<string>(),release=useRef<(action:"resume"|"detach")=>void>();
  useEffect(()=>()=>{release.current?.("detach");release.current=undefined;},[]);
  const locked=busy||saving||!!editing;
  const move=(id:string,target?:string)=>{
    if(!locked&&target&&target!==id)void change(id,"move",{target,order:items.map(item=>item.id)});
  };
  const edit=async(item:QueuedChatDraft)=>{
    if(release.current)return;
    release.current=action=>void change(item.id,action);
    if(!await change(item.id,"hold")){release.current=undefined;return;}
    setEditing(item);setText(item.text);
  };
  const finish=()=>{release.current?.("resume");release.current=undefined;setEditing(undefined);};
  const save=async()=>{
    if(!editing||saving)return;
    setSaving(true);
    try{if(await change(editing.id,"edit",{original:editing.text,text}))finish();}
    finally{setSaving(false);}
  };
  return <ul aria-label="待发消息">{items.map((item,index)=><li key={item.id} draggable={!locked}
    onDragStart={event=>{drag.current=item.id;event.dataTransfer.effectAllowed="move";}}
    onDragEnd={()=>{drag.current=undefined;}} onDragOver={event=>{if(drag.current)event.preventDefault();}}
    onDrop={event=>{if(drag.current){event.preventDefault();move(drag.current,item.id);drag.current=undefined;}}}
    onKeyDown={event=>{
      if(locked||composing(event.nativeEvent)||!event.altKey||!["ArrowUp","ArrowDown"].includes(event.key))return;
      event.preventDefault();event.stopPropagation();move(item.id,items[index+(event.key==="ArrowUp"?-1:1)]?.id);
    }}>
    {editing?.id===item.id?<>
      <textarea autoFocus aria-label="编辑待发消息" value={text} disabled={saving} onChange={event=>setText(event.target.value)} onKeyDown={event=>{
        if(composing(event.nativeEvent))return;
        event.stopPropagation();
        if(event.key==="Escape"){event.preventDefault();finish();}
        if(event.key==="Enter"&&(event.metaKey||event.ctrlKey)){event.preventDefault();void save();}
      }}/>
      <button type="button" disabled={busy||saving||!text.trim()&&!item.attachments.length} onClick={()=>void save()}>保存</button>
      <button type="button" disabled={saving} onClick={finish}>取消</button>
    </>:<>
      <span title={item.text}>{item.text.trim()||item.attachments[0]?.name}</span>
      {!!item.attachments.length&&<small>{item.attachments.length} 个附件</small>}
      {items.length>1&&<><IconButton icon="arrow-up" label="上移" disabled={locked||!index} onClick={()=>move(item.id,items[index-1]?.id)}/>
      <IconButton icon="arrow-up" className="queue-down" label="下移" disabled={locked||index===items.length-1} onClick={()=>move(item.id,items[index+1]?.id)}/></>}
      <IconButton icon="file-pen-line" label="编辑待发消息" disabled={locked} onClick={()=>void edit(item)}/>
      <button type="button" disabled={locked} onClick={()=>void change(item.id,"restore")}>放回输入框</button>
      <button type="button" disabled={locked} onClick={()=>void change(item.id,"discard")}>移除</button>
    </>}
  </li>)}</ul>;
}
