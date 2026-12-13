import React,{useLayoutEffect,useRef,useState} from "react";
import {IconButton} from "@hetu/workbench-ui";
import {locationOffset,type TerminalFileLocation} from "./terminal-file-location.ts";
import "./terminal-file-preview.css";

export const BotFileNavigation=React.createContext<((target:TerminalFileLocation)=>Promise<void>)|undefined>(undefined);

export function TerminalFilePreview({target,close,label="终端文件定位"}:{target:TerminalFileLocation;close():void;label?:string}){
  const dialog=useRef<HTMLDialogElement>(null),editor=useRef<HTMLTextAreaElement>(null);
  const selection=useRef(0);
  const [text,setText]=useState<string>(),[error,setError]=useState("");
  const name=target.path.split(/[\\/]/).at(-1)!;
  useLayoutEffect(()=>{
    const node=dialog.current!;
    node.showModal();
    return ()=>{selection.current++;node.close();};
  },[]);
  useLayoutEffect(()=>{
    const node=editor.current;
    if(!node)return;
    const offset=locationOffset(node.value,target);
    if(offset===undefined){setError("指定行列超出文件范围。");return;}
    node.focus();
    const width=(node.value.codePointAt(offset)??0)>0xffff?2:1;
    node.setSelectionRange(offset,offset+width);
    node.scrollTop=(target.line-1)*parseFloat(getComputedStyle(node).lineHeight)-node.clientHeight/2;
  },[text,target]);
  async function choose(file:File){
    const revision=++selection.current;
    setError("");
    if(file.name!==name)return setError(`请选择 ${name}。`);
    if(file.size>4*1024*1024)return setError("预览文件最多 4 MiB。");
    try{
      const bytes=await file.arrayBuffer();
      if(revision!==selection.current)return;
      const content=new TextDecoder("utf-8",{fatal:true}).decode(bytes);
      if(content.includes("\0"))throw Error();
      setText(content);
    }catch{if(revision===selection.current)setError("无法按 UTF-8 文本读取文件。");}
  }
  return <dialog ref={dialog} className="terminal-file-preview" aria-label={label} onCancel={event=>{event.preventDefault();close();}}
    onKeyDown={event=>event.stopPropagation()}>
    <header><strong title={target.path}>{name}</strong><span>第 {target.line} 行，第 {target.column} 列</span><IconButton icon="close" label="关闭预览" onClick={close}/></header>
    {text===undefined?<label>选择本机文本文件<input type="file" onChange={event=>{const file=event.target.files?.[0];event.target.value="";if(file)void choose(file);}}/></label>:
      <textarea ref={editor} aria-label="文件正文" readOnly wrap="off" value={text}/>}
    {error&&<p role="alert">{error}</p>}
  </dialog>;
}
