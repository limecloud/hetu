import React,{useCallback,useEffect,useLayoutEffect,useRef,useState} from "react";
import {Icon,IconButton} from "@hetu/workbench-ui";
import {attachmentLimits,attachmentImageMime,validateAttachments,isAttachmentImage,type SessionAttachment} from "../shared/session-attachments.ts";
import {AttachmentImagePreview} from "./attachment-image-preview.tsx";
import {AttachmentTextPreview} from "./attachment-text-preview.tsx";
import {readAttachmentBytes,type AttachmentClient} from "./attachment-bytes.ts";
import {useAttachmentImageCopy} from "./attachment-image-copy.ts";
import {cleanPromptPaste} from "./prompt-paste.ts";
import {contextKey} from "./text-context-menus.tsx";
import "./composer-attachments.css";

export type {AttachmentClient} from "./attachment-bytes.ts";
type Pending={file:File;key:string;error?:string};
const base64=(bytes:Uint8Array)=>{let text="";for(let at=0;at<bytes.length;at+=8192)text+=String.fromCharCode(...bytes.subarray(at,at+8192));return btoa(text);};
/** 文件来自浏览器明确交接的字节；重试使用同一开始键及宿主已接收的偏移。 */
export function useComposerAttachments(scope:string,refs:SessionAttachment[],request:AttachmentClient|undefined,change:(refs:SessionAttachment[])=>void,disabled:boolean,pasteThreshold=32*1024,imagesOnly=false,visible=true){
 const [pending,setPending]=useState<Pending[]>([]),[error,setError]=useState(""),[busy,setBusy]=useState(false);
 const current=useRef({scope,refs,request,change,disabled}),live=useRef(true),work=useRef<Promise<void>>(),input=useRef<HTMLInputElement>(null),pendingRef=useRef<Pending[]>([]);current.current={scope,refs,request,change,disabled};
 const updatePending=(update:(rows:Pending[])=>Pending[])=>{pendingRef.current=update(pendingRef.current);if(live.current)setPending(pendingRef.current);};
 useEffect(()=>{live.current=true;return()=>{live.current=false;};},[scope]);
 const flush=async()=>{await work.current;if(pendingRef.current.some(row=>row.error))throw Error("附件尚未就绪，请重试原上传或移除。");};
 const upload=async(row:Pending)=>{
  const fixed=current.current,call=fixed.request;if(!call)throw Error("当前引擎尚未接入附件。");
  const check=()=>{if(!live.current||current.current.scope!==fixed.scope)throw Error("附件所属输入已切换，原上传保留。");};
  if(row.file.size>attachmentLimits.file)throw Error("每个附件最多50MiB。");
  const bytes=new Uint8Array(await row.file.arrayBuffer()),sha256=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),byte=>byte.toString(16).padStart(2,"0")).join("");check();
  const mime_type=attachmentImageMime(bytes)??(/^[\w.+-]+\/[\w.+-]+$/.test(row.file.type)?row.file.type:"application/octet-stream");
  const start=await call({method:"begin",name:row.file.name,mime_type,byte_length:bytes.length,sha256,operation_key:row.key});check();
  if(!Number.isSafeInteger(start.received)||start.received<0||start.received>bytes.length)throw Error("原附件接收偏移无法核对。");
  for(let offset=start.received;!start.committed&&(offset<bytes.length||bytes.length===0&&offset===0);){
   const chunk=bytes.subarray(offset,offset+attachmentLimits.chunk);await call({method:"append",attachment_id:start.attachment_id,offset,data:base64(chunk),operation_key:row.key+"-"+offset});check();offset+=chunk.length;if(!chunk.length)break;
  }
  const result=await call({method:"commit",attachment_id:start.attachment_id,operation_key:row.key+"-commit"});check();
  const next=validateAttachments([...current.current.refs,result.attachment]);current.current.refs=next;current.current.change(next);
 };
 const run=(rows:Pending[])=>{
  if(work.current||current.current.disabled||!current.current.request)return;
  setBusy(true);setError("");updatePending(old=>[...old.filter(value=>!rows.some(row=>row.key===value.key)),...rows.map(row=>({...row,error:undefined}))]);
  const operation=(async()=>{for(const row of rows){try{await upload(row);updatePending(old=>old.filter(value=>value.key!==row.key));}catch(error){row.error=(error as Error).message;updatePending(old=>old.map(value=>value.key===row.key?{...row}:value));}}})();work.current=operation;
  void operation.finally(()=>{if(work.current===operation)work.current=undefined;if(live.current)setBusy(false);});
 };
 const add=(files:File[])=>{if(!files.length)return;if(pending.length){setError("请先恢复或移除原附件上传。");return;}if(files.length+current.current.refs.length>30){setError("附件数量超过单条消息预算。");return;}run(files.map(file=>({file,key:"attachment-"+crypto.randomUUID()})));};
 const addNote=(file:File)=>{
  if(!live.current||current.current.scope!==scope||!current.current.request||current.current.disabled||work.current||pendingRef.current.length)throw Error("请先核对原输入和待上传附件。");
  const images=current.current.refs.filter(isAttachmentImage);
  if(images.length>=attachmentLimits.images||images.reduce((total,image)=>total+image.byte_length,file.size)>attachmentLimits.imageBytes)throw Error("图片超出附件预算，请先移除部分图片。");
  add([file]);
 };
 const onPasteCapture=(event:React.ClipboardEvent)=>{
  if((event.target as HTMLElement).closest(".composer-attachment-preview"))return;
  if(!request||disabled)return;const files=Array.from(event.clipboardData.files);
  if(files.length){event.preventDefault();event.stopPropagation();add(files);return;}
  if(imagesOnly)return;
  const text=event.clipboardData.getData("text/plain"),size=new TextEncoder().encode(text).length;
  if(size<pasteThreshold)return;
  event.preventDefault();event.stopPropagation();
  if(size>16*1024*1024){setError("粘贴文字超过16MiB，请选择原文件。");return;}
  let warning="";
  const clean=cleanPromptPaste(text,message=>{warning=message;});
  if(clean)add([new File([clean],"粘贴的文字.txt",{type:"text/plain"})]);
  if(warning)setError(warning);
 };
 const onDragOver=(event:React.DragEvent)=>{if(event.dataTransfer.types.includes("Files")&&request){event.preventDefault();event.dataTransfer.dropEffect=disabled?"none":"copy";}};
 const onDrop=(event:React.DragEvent)=>{if(!event.dataTransfer.files.length||!request)return;event.preventDefault();event.stopPropagation();if(!disabled)add(Array.from(event.dataTransfer.files));};
 const picker=request?<input ref={input} type="file" multiple hidden accept={imagesOnly?"image/png,image/jpeg,image/gif,image/webp":undefined} aria-label="选择聊天附件" onChange={event=>{add(Array.from(event.currentTarget.files??[]));event.currentTarget.value="";}}/>:null;
 return {busy,addNote:request&&!disabled&&!busy?addNote:undefined,blocked:busy||pending.length>0,flush,picker,pick:()=>input.current?.click(),events:{onPasteCapture,onDragOver,onDrop},button:request?<>{picker}<IconButton icon="plus" label={imagesOnly?"附加图片":"附加图片或文件"} disabled={disabled||busy} onClick={()=>input.current?.click()}/></>:null,list:<>
  {!!refs.length&&<AttachmentChips key={scope} refs={refs} request={request} disabled={disabled||busy} addNote={disabled||busy?undefined:addNote} visible={visible} onRemove={id=>change(refs.filter(ref=>ref.attachment_id!==id))}/>}
  {pending.length>0&&<div className="composer-attachment-pending">{pending.map(row=><div key={row.key}><span>{row.file.name}</span>{row.error?<><span role="alert">{row.error}</span><button type="button" disabled={busy||disabled} onClick={()=>run([row])}>重试原上传</button><button type="button" disabled={busy||disabled} onClick={()=>updatePending(old=>old.filter(value=>value.key!==row.key))}>移除</button></>:<span role="status">正在上传…</span>}</div>)}</div>}
  {error&&<p role="alert" className="composer-attachment-error">{error}</p>}
 </>};
}

export function AttachmentChips({refs,request,onRemove,disabled=false,visible=true,addNote}:{refs:SessionAttachment[];request?:AttachmentClient;onRemove?(id:string):void;disabled?:boolean;visible?:boolean;addNote?(file:File):void}){
 return <div className="composer-attachments" aria-label="附件">{refs.map((ref,index)=><AttachmentChip key={ref.attachment_id+":"+ref.sha256} attachment={ref} number={index+1} request={request} addNote={addNote} onRemove={onRemove?()=>onRemove(ref.attachment_id):undefined} disabled={disabled} visible={visible}/>)}</div>;
}
function AttachmentChip({attachment:ref,number,request,onRemove,disabled,visible,addNote}:{attachment:SessionAttachment;number:number;request?:AttachmentClient;onRemove?():void;disabled:boolean;visible:boolean;addNote?(file:File):void}){
 const [url,setUrl]=useState(""),[error,setError]=useState(""),[preview,setPreview]=useState(false),[loading,setLoading]=useState(false);
 const image=isAttachmentImage(ref),live=useRef(true),source=useRef(""),inFlight=useRef(false);
 const trigger=useRef<HTMLButtonElement>(null);
 const currentRequest=useRef(request);
 currentRequest.current=request;
 const previewRequest=useCallback<AttachmentClient>(input=>{
  if(!currentRequest.current) return Promise.reject(Error("原附件读取入口不可用。"));
  return currentRequest.current(input);
 },[]);
 const chip=useRef<HTMLDivElement>(null);
 const thumbnail=useRef<HTMLImageElement>(null);
 const imageCopy=useAttachmentImageCopy(thumbnail);
 useEffect(()=>{live.current=true;return()=>{live.current=false;if(source.current)URL.revokeObjectURL(source.current);};},[]);
 useLayoutEffect(()=>{if(!visible||!request)setPreview(false);},[visible,!!request]);
 const read=async()=>{
  if(!request||inFlight.current)return;
  inFlight.current=true;setLoading(true);setError("");
  try{
  const bytes=await readAttachmentBytes(request,ref,()=>live.current);
   if(source.current)URL.revokeObjectURL(source.current);
   source.current=URL.createObjectURL(new Blob([bytes],{type:ref.mime_type}));setUrl(source.current);
  }catch(error){if(live.current)setError((error as Error).message);}finally{inFlight.current=false;if(live.current)setLoading(false);}
 };
 useEffect(()=>{
  if(!image||!request||!chip.current)return;
  const observer=new IntersectionObserver(entries=>{
   if(entries.some(entry=>entry.isIntersecting)){observer.disconnect();void read();}
  },{rootMargin:"128px"});
  observer.observe(chip.current);
  return ()=>observer.disconnect();
 },[image,!!request]);
 return <div ref={chip} className="composer-attachment" data-image={image||undefined}>
  <button ref={trigger} type="button" title={ref.name} aria-label={`查看附件 ${ref.name}`} aria-busy={loading} disabled={!request}
   onContextMenu={image ? imageCopy.openMenu : undefined}
   onKeyDown={image ? event => {if (contextKey(event)) imageCopy.openMenu(event);} : undefined}
   onClick={()=>{
   if(!visible)return;
   setPreview(true);
   if(image&&!url&&!error)void read();
  }}>{image&&url?<img ref={thumbnail} src={url} alt={ref.name}/>:<><Icon name={image?"image":"file"} size={16}/><span>{ref.name}</span></>}{image&&<span className="composer-attachment-number">#{number}</span>}</button>
  {onRemove&&<IconButton icon="close" label={`移除附件 ${ref.name}`} disabled={disabled} onClick={onRemove}/>}
  {imageCopy.status&&<span className="composer-attachment-saved" role="status">{imageCopy.status}</span>}
  {imageCopy.error&&<span className="composer-attachment-error" role="alert">{imageCopy.error}</span>}
  {preview&&visible&&request&&image&&<AttachmentImagePreview name={ref.name} add={addNote} url={url} error={error} retry={()=>{
   setUrl("");
   void read();
  }} close={()=>setPreview(false)}/>}
  {preview&&visible&&request&&!image&&<AttachmentTextPreview attachment={ref} request={previewRequest} opener={trigger} addImage={addNote} close={()=>setPreview(false)}/>}
 </div>;
}
