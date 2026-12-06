import type {WorkRef} from "@hetu/plugin-sdk";

export const attachmentLimits={file:50*1024*1024,images:20,imageBytes:64*1024*1024,files:10,chunk:384*1024,name:200,uploads:1024,storage:2*1024*1024*1024} as const;
export const attachmentTextCopyMaxBytes = 16 * 1024 * 1024;
export const attachmentPngCopyLimits = {bytes: 64 * 1024 * 1024, pixels: 24_000_000} as const;
export type SessionAttachment={attachment_id:string;name:string;mime_type:string;byte_length:number;sha256:string};
export type AttachmentOwner={work_ref:WorkRef|null;session_id:string}|{work_ref:WorkRef|null;bot_id:string;item_id:string};
const utf8=(word:string)=>new TextEncoder().encode(word).length;
const truncate=(word:string,budget:number)=>{let result="",size=0;for(const character of word){size+=utf8(character);if(size>budget)break;result+=character;}return result;};
/** 保存原扩展名，使用跨平台安全的末级文件名；名称不构成文件读取授权。 */
export function attachmentName(name:string){
 let leaf=(name.split(/[\\/]/).filter(Boolean).at(-1)??"").replace(/[\u0000-\u001f\u007f<>:"|?*]/g,"_").trim().replace(/^\.+/,"").replace(/[. ]+$/,"")||"attachment";
 if(/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(leaf))leaf="_"+leaf;
 if(utf8(leaf)<=attachmentLimits.name)return leaf;
 const dot=leaf.lastIndexOf("."),extension=dot>0&&utf8(leaf.slice(dot))<=16?leaf.slice(dot):"";
 return (truncate(leaf.slice(0,leaf.length-extension.length),attachmentLimits.name-utf8(extension))+extension).replace(/[. ]+$/,"")||"attachment";
}
const object=(value:any,keys:string[])=>!!value&&typeof value==="object"&&!Array.isArray(value)&&Object.keys(value).every(key=>keys.includes(key));
export function validAttachmentOwner(value:any):value is AttachmentOwner{
 if(!object(value,["work_ref","session_id","bot_id","item_id"])||!Object.hasOwn(value,"work_ref"))return false;
 const work=value.work_ref;
 if(work!==null&&(!object(work,["workspace_id","kind","object_id"])||!/^workspace_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(work.workspace_id)||!["novel","drama","video"].includes(work.kind)||typeof work.object_id!=="string"||!work.object_id||work.object_id.length>80))return false;
 return value.session_id!==undefined?/^(codex|terminal)-[a-zA-Z0-9-]{16,64}$/.test(value.session_id)&&value.bot_id===undefined&&value.item_id===undefined:/^bot_[a-f0-9-]{36}$/.test(value.bot_id)&&/^botitem_[a-f0-9-]{36}$/.test(value.item_id);
}
export function validateAttachments(value:unknown):SessionAttachment[]{
 if(value===undefined)return [];
 if(!Array.isArray(value)||value.length>attachmentLimits.images+attachmentLimits.files)throw Error("附件数量超过单条消息预算。");
 let images=0,imageBytes=0,files=0;const ids=new Set<string>();
 return value.map(ref=>{
  if(!object(ref,["attachment_id","name","mime_type","byte_length","sha256"])||!/^attachment_[a-f0-9]{64}$/.test(ref.attachment_id)||ids.has(ref.attachment_id)||typeof ref.name!=="string"||attachmentName(ref.name)!==ref.name||typeof ref.mime_type!=="string"||!/^[-\w.+]+\/[-\w.+]+$/.test(ref.mime_type)||ref.mime_type.length>120||!Number.isSafeInteger(ref.byte_length)||ref.byte_length<0||ref.byte_length>attachmentLimits.file||!/^[a-f0-9]{64}$/.test(ref.sha256))throw Error("附件固定引用无效。");
  ids.add(ref.attachment_id);
  if(isAttachmentImage(ref)){images++;imageBytes+=ref.byte_length;if(!ref.byte_length)throw Error("图片附件不能为空。");}else files++;
  if(images>attachmentLimits.images||imageBytes>attachmentLimits.imageBytes||files>attachmentLimits.files)throw Error("每条消息最多20张图片共64MiB及10个文件。");
  return {...ref};
 });
}
export const isAttachmentImage=(ref:Pick<SessionAttachment,"mime_type">)=>["image/png","image/jpeg","image/webp","image/gif"].includes(ref.mime_type);
export function attachmentImageMime(bytes:Uint8Array){
 const start=String.fromCharCode(...bytes.subarray(0,12));
 return start.startsWith("\x89PNG\r\n\x1a\n")?"image/png":start.startsWith("\xff\xd8\xff")?"image/jpeg":start.startsWith("GIF87a")||start.startsWith("GIF89a")?"image/gif":start.startsWith("RIFF")&&start.slice(8,12)==="WEBP"?"image/webp":undefined;
}
