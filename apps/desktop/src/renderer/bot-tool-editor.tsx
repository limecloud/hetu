import React,{useEffect,useRef,useState} from "react";
import {IconButton} from "@hetu/workbench-ui";
import {desktop} from "./bridge.ts";
import {registerBotSettingsGuard} from "./bot-name-inline.tsx";
import {botToolInputError,freeBotToolName,parseBotToolSource,validBotToolName,type BotToolInput,type BotToolSecret,type BotToolView} from "../shared/bot-tools.ts";

type SecretRow={id:number;name:string;value:string;configured?:boolean};
type ArgumentRow={id:number;value:string};
let rowId=0;
export function BotToolEditor({saved,taken,pending,onRecover,onSave,onClose}:{saved?:BotToolView;taken:Set<string>;pending?:boolean;onRecover(continueOriginal:boolean):Promise<void>;onSave(name:string,server:BotToolInput,previousName?:string):Promise<void>;onClose():void}){
 const dialog=useRef<HTMLDialogElement>(null),sourceField=useRef<HTMLTextAreaElement>(null),nameField=useRef<HTMLInputElement>(null),live=useRef(true),busyRef=useRef(false),composing=useRef(false);
 const [source,setSource]=useState(""),[name,setName]=useState(saved?.name??""),[mode,setMode]=useState<"http"|"stdio">(saved?.command?"stdio":"http"),[url,setUrl]=useState(saved?.url??""),[command,setCommand]=useState(saved?.command??""),[args,setArgs]=useState<ArgumentRow[]>((saved?.args??[]).map(value=>({id:++rowId,value})));
 const [headers,setHeaders]=useState<SecretRow[]>((saved?.headers??[]).map(row=>({...row,id:++rowId,value:""}))),[env,setEnv]=useState<SecretRow[]>((saved?.env??[]).map(row=>({...row,id:++rowId,value:""}))),[expanded,setExpanded]=useState(!!saved),[busy,setBusy]=useState(false),[error,setError]=useState("");
 const [manual,setManual]=useState(!!saved),[pastePending,setPastePending]=useState(false),[pasteError,setPasteError]=useState("");
 useEffect(()=>{live.current=true;dialog.current?.showModal();(saved?nameField.current:sourceField.current)?.focus();const check=async()=>{throw Error(busyRef.current?"工具保存结果待核对，请先查询原操作。":"请先保存或取消工具编辑。");},release=desktop.onBeforeClose?.(check),leave=registerBotSettingsGuard(check);return()=>{live.current=false;release?.();leave();dialog.current?.close();};},[]);
 const cancel=()=>{if(!busyRef.current)onClose();};
 const edited=()=>{setManual(true);if(!pastePending)setSource("");setPasteError("");setError("");};
 const apply=(text:string)=>{
  setPastePending(false);setManual(false);setError("");setPasteError("");
  // 先清除旧解析；无效粘贴不能继续保存上一份配置。
  setName("");setMode("http");setUrl("");setCommand("");setArgs([]);setHeaders([]);setEnv([]);
  if(!text.trim())return;
  try{const value=parseBotToolSource(text,/Win/i.test(navigator.platform)?"win32":"posix");setName(value.name);if("url" in value.server){setUrl(value.server.url);setHeaders((value.server.headers??[]).map(row=>({id:++rowId,name:row.name,value:"value" in row?row.value:""})));}else{setMode("stdio");setCommand(value.server.command);setArgs(value.server.args.map(value=>({id:++rowId,value})));setEnv((value.server.env??[]).map(row=>({id:++rowId,name:row.name,value:"value" in row?row.value:""})));}}
  catch(error){setPasteError((error as Error).message);}
 };
 const changeSource=(text:string)=>{setSource(text);setError("");if(manual){setPastePending(true);setPasteError("");}else apply(text);};
 const secrets=(rows:SecretRow[]):BotToolSecret[]=>rows.map(row=>row.configured&&!row.value?{name:row.name,keep:true}:{name:row.name,value:row.value});
 const server:BotToolInput=mode==="http"?{url,headers:secrets(headers)}:{command,args:args.map(row=>row.value),env:secrets(env)};
 const invalid=botToolInputError(name,server,saved),collision=taken.has(name),suggested=freeBotToolName(name,taken);
 const save=async()=>{
  if(busyRef.current||pending||pastePending||pasteError||invalid||collision)return;setError("");
  try{
   busyRef.current=true;setBusy(true);await onSave(name,server,saved?.name);if(live.current)onClose();
  }catch(error){if(live.current)setError((error as Error).message);}
  finally{busyRef.current=false;if(live.current)setBusy(false);}
 };
 const fields=(rows:SecretRow[],change:(rows:SecretRow[])=>void,title:string)=>{const update=(rows:SecretRow[])=>{edited();change(rows);};return <fieldset className="bot-tool-secret-fields"><legend>{title}</legend>{rows.map((row,index)=><div key={row.id}><input aria-label={`${title}名称 ${index+1}`} value={row.name} autoComplete="off" spellCheck={false} placeholder="名称" onChange={event=>update(rows.map(item=>item.id===row.id?{...item,name:event.target.value}:item))}/><input type="password" aria-label={`${title}值 ${index+1}`} value={row.value} autoComplete="new-password" placeholder={row.configured?"已配置，留空保留":"值"} onChange={event=>update(rows.map(item=>item.id===row.id?{...item,value:event.target.value}:item))}/><IconButton icon="trash" label={`移除${title} ${index+1}`} onClick={()=>update(rows.filter(item=>item.id!==row.id))}/></div>)}<button type="button" disabled={rows.length>=64} onClick={()=>update([...rows,{id:++rowId,name:"",value:""}])}>添加{title}</button></fieldset>;};
 return <dialog ref={dialog} className="bot-tool-dialog" aria-labelledby="bot-tool-title" data-chat-keyboard-owner onCancel={event=>{event.preventDefault();cancel();}} onKeyDown={event=>{if(event.key==="Escape"){event.stopPropagation();if(composing.current||event.nativeEvent.isComposing||event.nativeEvent.keyCode===229)event.preventDefault();}}} onClick={event=>{if(event.target===event.currentTarget)cancel();}}>
  <form onCompositionStart={()=>{composing.current=true;}} onCompositionEnd={()=>{composing.current=false;}} onSubmit={event=>{event.preventDefault();if(!composing.current)void save();}} onKeyDown={event=>{if(event.key==="Enter"&&(composing.current||event.nativeEvent.isComposing||event.nativeEvent.keyCode===229))event.preventDefault();}} aria-busy={busy}>
   <header><h3 id="bot-tool-title">{saved?"编辑工具":"添加工具"}</h3><IconButton icon="close" label="关闭工具编辑" disabled={busy} onClick={cancel}/></header>
   <fieldset disabled={busy||!!pending}>
    {!saved&&<label>服务器URL或启动命令<textarea ref={sourceField} autoFocus aria-label="工具来源" aria-invalid={!!pasteError} rows={2} value={source} onChange={event=>changeSource(event.target.value)} placeholder="https://… 或 npx …" spellCheck={false}/><small>粘贴URL、启动命令或MCP配置，也可展开详情填写。</small></label>}
    {pastePending&&<div className="bot-tool-paste-decision" role="status"><p>你已编辑详情，使用粘贴内容将替换这些修改。</p><div><button type="button" onClick={()=>apply(source)}>使用粘贴内容</button><button type="button" onClick={()=>{setPastePending(false);setSource("");setPasteError("");setExpanded(true);}}>保留我的详情</button></div></div>}
    <button type="button" className="bot-tool-details-toggle" aria-expanded={expanded} aria-controls="bot-tool-details" onClick={()=>setExpanded(value=>!value)}>{expanded?"收起详情":"填写详情"}</button>
    {expanded&&<div id="bot-tool-details" className="bot-tool-details"><label>传输方式<select aria-label="工具传输方式" value={mode} onChange={event=>{edited();setMode(event.target.value as "http"|"stdio");}}><option value="http">HTTP</option><option value="stdio">本地命令</option></select></label><label>名称<input ref={nameField} aria-label="工具名称" aria-invalid={!!name&&(!validBotToolName(name)||collision)} autoFocus={!!saved} value={name} maxLength={64} autoComplete="off" spellCheck={false} onChange={event=>{edited();setName(event.target.value);}}/></label>{mode==="http"?<><label>服务器URL<input aria-label="工具服务器URL" value={url} spellCheck={false} autoComplete="off" onChange={event=>{edited();setUrl(event.target.value);}}/></label>{fields(headers,setHeaders,"请求头")}</>:<><label>启动命令<input aria-label="工具启动命令" value={command} spellCheck={false} autoComplete="off" onChange={event=>{edited();setCommand(event.target.value);}}/></label><fieldset className="bot-tool-argument-fields"><legend>参数</legend>{args.map((row,index)=><div key={row.id}><input aria-label={`工具参数 ${index+1}`} value={row.value} spellCheck={false} autoComplete="off" onChange={event=>{edited();setArgs(args.map(item=>item.id===row.id?{...item,value:event.target.value}:item));}}/><IconButton icon="trash" label={`移除参数 ${index+1}`} onClick={()=>{edited();setArgs(args.filter(item=>item.id!==row.id));}}/></div>)}<button type="button" disabled={args.length>=128} onClick={()=>{edited();setArgs([...args,{id:++rowId,value:""}]);}}>添加参数</button><small>每行一个参数，保留空值和空格。</small></fieldset>{fields(env,setEnv,"环境变量")}</>}</div>}
    {collision&&<div className="bot-tool-name-conflict" role="alert"><p>此名称已被另一项专属或继承工具使用。</p><button type="button" onClick={()=>{edited();setName(suggested);setExpanded(true);}}>使用名称 {suggested}</button></div>}
   </fieldset>
   {(pasteError||error||manual&&invalid)&&<p className="bot-resource-error" role="alert">{pasteError||error||invalid}</p>}
   {pending&&<div className="bot-tool-recovery" role="status"><p>原工具操作结果待核对。</p><button type="button" disabled={busy} onClick={()=>void onRecover(false)}>查询原工具操作</button><button type="button" disabled={busy} onClick={()=>void onRecover(true)}>继续原工具操作</button></div>}
   <footer><button type="button" disabled={busy} onClick={cancel}>取消</button><button className="primary" disabled={busy||!!pending||pastePending||!!pasteError||!!invalid||collision}>{busy?"正在保存…":"保存"}</button></footer>
  </form>
 </dialog>;
}
