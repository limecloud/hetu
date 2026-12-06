import {createHash} from "node:crypto";
import {constants} from "node:fs";
import {mkdir,lstat,open,readdir,realpath,rename,rm,rmdir,unlink} from "node:fs/promises";
import path from "node:path";
import {isDeepStrictEqual} from "node:util";
import {atomicJson,sessionAttachmentRefs,type CodexRecord} from "./session-storage.ts";
import {withAttachmentStoreLock} from "./attachment-store-lock.ts";
import {validAnswers} from "../../shared/bot-item-questions.ts";
import {validateExternalImages,externalAttachmentBudget} from "../../shared/external-attachment.ts";
import {attachmentLimits,attachmentName,attachmentImageMime,isAttachmentImage,validAttachmentOwner,validateAttachments,type AttachmentOwner,type SessionAttachment} from "../../shared/session-attachments.ts";

type Chunk={offset:number;length:number;sha256:string;operation_key:string};
type UploadRecord={owner:AttachmentOwner;ref:SessionAttachment;begin_key:string;request_sha256:string;chunks:Chunk[];received:number;committed:boolean;claims:AttachmentOwner[]};
type ItemOwner=Extract<AttachmentOwner,{item_id:string}>;
type DesktopProfile={path:string;identity:string};
type TrackedItem={version:3;owner:ItemOwner;active_at_ms:number;retained?:true;desktops:DesktopProfile[];unreferenced_at_ms?:number};
type Upload=UploadRecord & ({version:1; retained?:true; session_reclaim?:{unreferenced_at_ms?:number}} | {version:2; active_at_ms:number} | TrackedItem);
type ItemReferences=(items:Pick<ItemOwner,"bot_id"|"item_id">[])=>Promise<Set<string>>;
const digest=(bytes:Uint8Array|string)=>createHash("sha256").update(bytes).digest("hex");
const key=(value:any)=>typeof value==="string"&&!!value&&value.length<=160&&!/[\u0000-\u001f\u007f]/.test(value);
const inputKeys=(input:Record<string,any>,keys:string[])=>{if(Object.keys(input).some(field=>!keys.includes(field)))throw Error("附件请求包含不支持的字段。");};
const queues=new Map<string,Promise<unknown>>();
const verifiedFiles=new Map<string,string>();
const uploadId = /^attachment_[a-f0-9]{64}$/;
const stagedPrefix = ".sweep-";
const partialGrace = 60 * 60 * 1000;
const unclaimedGrace = 7 * 24 * partialGrace;
const sessionRecordBudget = 16 * 1024 * 1024;
function validDesktopProfile(value:DesktopProfile){
 return !!value&&typeof value.path==="string"&&path.isAbsolute(value.path)&&value.path.length<=4096
  &&typeof value.identity==="string"&&/^\d+:\d+$/.test(value.identity);
}
async function desktopProfile(profile:string):Promise<DesktopProfile>{
 const canonical=await realpath(profile);
 const metadata=await lstat(canonical,{bigint:true});
 if(!metadata.isDirectory())throw Error("事项附件的原桌面资料目录无效。");
 return {path:canonical,identity:`${metadata.dev}:${metadata.ino}`};
}

/** 附件只接收固定字节；原操作、Owner及分块落盘使重启恢复不依赖renderer。 */
export class SessionAttachments{
 readonly root:string;
 constructor(profile:string){this.root=path.resolve(profile,"session-attachments");}
 #run<T>(action:()=>Promise<T>):Promise<T>{
  const run=(queues.get(this.root)??Promise.resolve()).catch(()=>{}).then(async()=>{
   await this.#directory(this.root);
   return withAttachmentStoreLock(this.root,action);
  });
  queues.set(this.root,run);
  void run.finally(()=>{if(queues.get(this.root)===run)queues.delete(this.root);}).catch(()=>{});
  return run;
 }
 request(owner:AttachmentOwner,input:Record<string,any>,trackedItem=false){return this.#run(()=>this.#request(owner,input,trackedItem));}
 async #directory(folder:string){await mkdir(folder,{recursive:true,mode:0o700});const info=await lstat(folder);if(!info.isDirectory()||info.isSymbolicLink())throw Error("附件存储不是受管目录。");}
 async #bytes(file:string,budget:number){
  const before=await lstat(file);if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1||before.size>budget)throw Error("附件不是有界普通文件。");
  const handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{const info=await handle.stat();if(info.dev!==before.dev||info.ino!==before.ino||info.size!==before.size||info.nlink!==1)throw Error("附件读取期间变化。");
   const bytes=Buffer.alloc(info.size+1);let count=0;while(count<bytes.length){const next=await handle.read(bytes,count,bytes.length-count,count);if(!next.bytesRead)break;count+=next.bytesRead;}
   if(count!==info.size)throw Error("附件读取期间变化。");return bytes.subarray(0,count);
  }finally{await handle.close();}
 }
 async #write(file:string,bytes:Buffer){
  try{const handle=await open(file,constants.O_WRONLY|constants.O_CREAT|constants.O_EXCL|(constants.O_NOFOLLOW??0),0o600);try{await handle.writeFile(bytes);await handle.sync();}finally{await handle.close();}}
  catch(error){if((error as NodeJS.ErrnoException).code!=="EEXIST")throw error;if(!bytes.equals(await this.#bytes(file,bytes.length)))throw Error("原附件分块不同，未覆盖原字节。");}
 }
 #folder(id:string){if(!uploadId.test(id))throw Error("附件身份无效。");return path.join(this.root,id);}
 async #load(id:string,folder=this.#folder(id)){
  const info=await lstat(folder);if(!info.isDirectory()||info.isSymbolicLink())throw Error("附件目录无法核对。");
  const value=JSON.parse((await this.#bytes(path.join(folder,"upload.json"),96*1024)).toString("utf8")) as Upload;
  if(![1,2,3].includes(value.version)||!validAttachmentOwner(value.owner)||!key(value.begin_key)||!/^[a-f0-9]{64}$/.test(value.request_sha256)||typeof value.committed!=="boolean"||value.ref?.attachment_id!==id||!Number.isSafeInteger(value.received)||value.received<0||value.received>value.ref.byte_length||!Array.isArray(value.chunks)||value.chunks.length>256||!Array.isArray(value.claims)||value.claims.length>128||!value.claims.every(validAttachmentOwner))throw Error("原附件上传记录无法核对。");
  if(value.version!==1&&(!Number.isSafeInteger(value.active_at_ms)||value.active_at_ms<1))
   throw Error("原附件活动记录无法核对。");
  if(value.version===3&&(!("item_id" in value.owner)
   ||value.retained!==undefined&&(value.retained!==true||!value.committed)
   ||!Array.isArray(value.desktops)||value.desktops.length>16||value.desktops.some(profile=>!validDesktopProfile(profile))
   ||value.unreferenced_at_ms!==undefined&&(!value.retained||!Number.isSafeInteger(value.unreferenced_at_ms)||value.unreferenced_at_ms<1)))
   throw Error("原事项附件保留记录无法核对。");
  if(value.version===1&&value.session_reclaim!==undefined){
   const marker=value.session_reclaim;
   if(!marker||typeof marker!=="object"||Array.isArray(marker)||Object.keys(marker).some(key=>key!=="unreferenced_at_ms")
    ||value.retained!==true||!value.committed||!("session_id" in value.owner)||value.claims.some(claim=>!("session_id" in claim))
    ||marker.unreferenced_at_ms!==undefined&&(!Number.isSafeInteger(marker.unreferenced_at_ms)||marker.unreferenced_at_ms<1))
    throw Error("原会话附件保留记录无法核对。");
  }
  validateAttachments([value.ref]);let offset=0;const keys=new Set<string>();for(const chunk of value.chunks){if(chunk.offset!==offset||!Number.isSafeInteger(chunk.length)||chunk.length<0||chunk.length>attachmentLimits.chunk||!/^[a-f0-9]{64}$/.test(chunk.sha256)||!key(chunk.operation_key)||keys.has(chunk.operation_key))throw Error("原附件分块记录无法核对。");keys.add(chunk.operation_key);offset+=chunk.length;}
  if(offset!==value.received||value.committed&&(value.received!==value.ref.byte_length||!value.chunks.length))throw Error("原附件上传长度无法核对。");return value;
 }
 async #available(id:string){
  try{return await this.#load(id);}
  catch(error){
   if((error as NodeJS.ErrnoException).code==="ENOENT")throw Error("原附件已不存在，请重新附加。",{cause:error});
   throw error;
  }
 }
 #save(upload:Upload,touch=false){
  if(touch&&upload.version!==1)upload.active_at_ms=Math.max(upload.active_at_ms,Date.now());
  return atomicJson(path.join(this.#folder(upload.ref.attachment_id),"upload.json"),upload,true);
 }
 async #resolveOwned(owner:AttachmentOwner,ref:SessionAttachment){
  const upload=await this.#available(ref.attachment_id);
  if(!isDeepStrictEqual(upload.ref,ref)||!isDeepStrictEqual(upload.owner,owner)&&!upload.claims.some(claim=>isDeepStrictEqual(claim,owner)))
   throw Error("附件引用与原Owner不同。");
  if(!upload.committed)throw Error("附件尚未提交。");
  return upload;
 }
 async #retain(upload:Upload,changed=false){
  if(upload.version===3){
   if(changed||!upload.retained||upload.unreferenced_at_ms!==undefined){
    const {unreferenced_at_ms:_,...record}=upload;
    await this.#save({...record,retained:true});
   }
  }else if(upload.version===2){
   // 已被引用的字节继续使用旧宿主也能读取的记录格式。
   const {active_at_ms:_,...record}=upload;
   const retained={...record,version:1 as const,retained:true as const};
   if("session_id" in upload.owner&&upload.claims.every(claim=>"session_id" in claim))await this.#save({...retained,session_reclaim:{}});
   else await this.#save(retained);
  }else if("session_id" in upload.owner&&upload.claims.every(claim=>"session_id" in claim)){
   if(changed||!upload.session_reclaim||upload.session_reclaim.unreferenced_at_ms!==undefined)
    await this.#save({...upload,retained:true,session_reclaim:{}});
  }else if(changed)await this.#save(upload);
 }
 /** 在桌面草稿或 Core 回复意图落盘前保留固定引用。 */
 retain(owner:AttachmentOwner,refs:unknown){
  if(!validAttachmentOwner(owner))throw Error("附件归属无效。");
  const attachments=validateAttachments(refs);
  return this.#run(async()=>{
   for(const ref of attachments){
    const upload=await this.#resolveOwned(owner,ref);
    if(upload.version===3)throw Error("当前桌面须登记事项附件引用后再保存。");
    await this.#retain(upload);
   }
  });
 }
 managedImages(owner:AttachmentOwner,refs:SessionAttachment[]){
  if(refs.length>4||refs.some(ref=>!isAttachmentImage(ref))
   ||refs.reduce((size,ref)=>size+ref.byte_length,0)>externalAttachmentBudget)
   throw Error("当前引擎每条消息最多支持四张图片，总计512KiB。");
  return this.#run(async()=>{
   const images=[];
   for(const ref of refs){
    const upload=await this.#resolveOwned(owner,ref);
    const bytes=await this.#content(upload);
    await this.#retain(upload);
    images.push({name:ref.name,mime_type:ref.mime_type,data:bytes.toString("base64")});
   }
   return validateExternalImages(images);
  });
 }
 /** The profile and owner come from the trusted desktop and Core, never the renderer. */
 publishItem<T>(owner:ItemOwner,groups:SessionAttachment[][],profile:string,publish:()=>Promise<T>){
  const refs=new Map(groups.flatMap(validateAttachments).map(ref=>[ref.attachment_id,ref]));
  if(!refs.size)return publish();
  return this.#run(async()=>{
   const origin=await desktopProfile(profile);
   for(const ref of refs.values()){
    const upload=await this.#resolveOwned(owner,ref);
    if(upload.version===3&&!upload.desktops.some(existing=>isDeepStrictEqual(existing,origin))){
     if(upload.desktops.length>=16)throw Error("事项附件的桌面资料目录达到预算。");
     upload.desktops.push(origin);
     await this.#retain(upload,true);
    }else await this.#retain(upload);
   }
   return publish();
  });
 }
 async #sessionRefs(file:string){
  return sessionAttachmentRefs(JSON.parse((await this.#bytes(file,sessionRecordBudget)).toString("utf8")));
 }
 /** 每次发布新增引用时核对原字节仍由当前宿主持有。 */
 publishSession(file:string,record:CodexRecord,flush=false){
  const next=sessionAttachmentRefs(record);
  if(!next.size)return atomicJson(file,record,flush);
  return this.#run(async()=>{
   let previous:Map<string,SessionAttachment>|undefined;
   try{previous=await this.#sessionRefs(file);}
   catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
   for(const [id,ref] of next){
    if(isDeepStrictEqual(previous?.get(id),ref))continue;
    const upload=await this.#available(id);
    if(!upload.committed||!isDeepStrictEqual(upload.ref,ref))throw Error("会话附件发布与固定引用不同。");
    await this.#retain(upload);
   }
   await atomicJson(file,record,flush);
  });
 }
 moveSession(file:string,destination:string){
  return this.#run(()=>rename(file,destination));
 }
 async #entries(directory:string){
  try{
   const metadata=await lstat(directory);
   if(!metadata.isDirectory())throw Error("附件引用目录无法核对。");
   return await readdir(directory,{withFileTypes:true});
  }catch(error){
   if((error as NodeJS.ErrnoException).code==="ENOENT")return [];
   throw error;
  }
 }
 async #scanSessionRefs(){
  const profile=path.dirname(this.root),sessions=path.join(profile,"agent-sessions"),refs=new Set<string>();
  let files=0,bytes=0;
  for(const directory of [sessions,path.join(sessions,"removed")]){
   for(const entry of await this.#entries(directory)){
    if(!entry.name.endsWith(".json"))continue;
    const file=path.join(directory,entry.name);
    if(!entry.isFile()||++files>4096)throw Error("会话附件引用超出扫描范围。");
    bytes+=(await lstat(file)).size;
    if(bytes>128*1024*1024)throw Error("会话附件引用超出扫描预算。");
    for(const id of (await this.#sessionRefs(file)).keys())refs.add(id);
   }
  }
  // Core 清理可能正在移动已移除的记录，原暂存物未删除前保留附件。
  for(const settings of ["LocalSettings","local-settings"]){
   const staging=path.join(profile,settings,"storage-staging");
   const operations=await this.#entries(staging);
   if(operations.length>4096)throw Error("会话清理暂存超出扫描范围。");
   for(const entry of operations){
    if(!entry.isDirectory()||(await this.#entries(path.join(staging,entry.name))).length)
     throw Error("原会话清理仍有暂存记录。");
   }
  }
  return refs;
 }
 async #scanItemDesktop(desktop:DesktopProfile,owner:ItemOwner){
  if(!isDeepStrictEqual(await desktopProfile(desktop.path),desktop))
   throw Error("事项附件的原桌面资料目录已变化。");
  const refs=new Set<string>();
  const collect=(value:unknown)=>{
   for(const ref of validateAttachments(value))refs.add(ref.attachment_id);
  };
  const read=async(parts:string[],budget:number)=>{
   let directory=desktop.path;
   try{
    for(const part of parts.slice(0,-1)){
     directory=path.join(directory,part);
     if(!(await lstat(directory)).isDirectory())throw Error("原事项附件引用目录无法核对。");
    }
    return JSON.parse((await this.#bytes(path.join(directory,parts.at(-1)!),budget)).toString("utf8"));
   }catch(error){
    if((error as NodeJS.ErrnoException).code==="ENOENT")return null;
    throw error;
   }
  };
  const draft=await read(["bot-item-drafts",owner.bot_id,owner.item_id+".json"],64*1024);
  if(draft!==null){
   if(!Number.isSafeInteger(draft.revision)||draft.revision<0||typeof draft.text!=="string")
    throw Error("原事项草稿无法核对。");
   collect(draft.attachments);
  }
  const answers=await read(["bot-item-answers",owner.bot_id,owner.item_id+".json"],2*1024*1024);
  if(answers!==null){
   if(!Number.isSafeInteger(answers.revision)||answers.revision<0||!Array.isArray(answers.entries)||answers.entries.length>128)
    throw Error("原逐题草稿无法核对。");
   for(const entry of answers.entries){
    if(!validAnswers(entry)||entry.item_ref.bot_id!==owner.bot_id||entry.item_ref.item_id!==owner.item_id)
     throw Error("原逐题附件与事项不同。");
    for(const group of entry.attachments??[])collect(group);
   }
  }
  const journal=await read(["bot-items-journal.json"],128*1024);
  if(journal!==null){
   if(typeof journal.operation_key!=="string"||!["items_reply","items_comment","items_set","items_set_many","items_snooze","items_snooze_many","items_seen"].includes(journal.method))
    throw Error("原事项恢复记录无法核对。");
   if(journal.method==="items_reply"){
    const target=journal.expected_item_ref;
    if(!target||target.bot_id!==journal.bot_id||!/^bot_[a-f0-9-]{36}$/.test(target.bot_id)||!/^botitem_[a-f0-9-]{36}$/.test(target.item_id))
     throw Error("原事项回复归属无法核对。");
    if(target.bot_id===owner.bot_id&&target.item_id===owner.item_id){
     collect(journal.attachments);
     collect(journal.draft_attachments);
    }
   }
  }
  if(!isDeepStrictEqual(await desktopProfile(desktop.path),desktop))
   throw Error("核对事项附件期间桌面资料目录已变化。");
  return refs;
 }
 async #sweepChildren(folder:string,upload:Upload){
  const entries=await readdir(folder,{withFileTypes:true});
  for(const entry of entries){
   if(entry.name==="content"&&entry.isDirectory()){
    const files=await readdir(path.join(folder,entry.name),{withFileTypes:true});
    if(files.some(file=>file.name!==upload.ref.name||!file.isFile()))return;
   }else if(!entry.isFile()||!(entry.name==="upload.json"||/^chunk-\d+$/.test(entry.name)||/^upload\.json\.[a-f0-9-]{36}\.tmp$/.test(entry.name)))return;
  }
  return entries.map(entry=>entry.name).filter(name=>name!=="upload.json");
 }
 async #finishSweep(id:string,staged:string){
  if(!(await readdir(staged)).length){await rmdir(staged);return true;}
  const upload=await this.#load(id,staged).catch(()=>undefined);
  if(!upload)return false;
  if(upload.version===1&&!upload.session_reclaim?.unreferenced_at_ms)return false;
  if(upload.version!==1&&(upload.version===3&&upload.retained?!upload.unreferenced_at_ms:upload.claims.length))return false;
  const children=await this.#sweepChildren(staged,upload);
  if(!children)return false;
  // 上传记录最后移除，进程在删除任意分块后退出仍能核对同一清扫标记。
  for(const name of children)await rm(path.join(staged,name),{recursive:name==="content"});
  await unlink(path.join(staged,"upload.json"));
  await rmdir(staged);
  return true;
 }
 async sweep(now=Date.now(),itemReferences?:ItemReferences){
  try{await lstat(this.root);}
  catch(error){
   if((error as NodeJS.ErrnoException).code==="ENOENT")return 0;
   throw error;
  }
  return this.#run(async()=>{
   let removed=0;
   let references:Promise<Set<string>|undefined>|undefined;
   let coreRefs:Set<string>|undefined;
   const names=await readdir(this.root,{withFileTypes:true});
   const uploads:Upload[]=[];
   for(const entry of names){
    if(!entry.isDirectory()||!uploadId.test(entry.name))continue;
    const upload=await this.#load(entry.name).catch(()=>undefined);
    if(upload)uploads.push(upload);
   }
   const items=new Map(uploads.flatMap(upload=>upload.version===3&&upload.retained
    ?[[upload.owner.item_id,{bot_id:upload.owner.bot_id,item_id:upload.owner.item_id}] as const]:[]));
   if(items.size&&itemReferences)coreRefs=await itemReferences([...items.values()]).catch(()=>undefined);
   const itemLocalRefs=new Map<string,Promise<Set<string>>>();
   const stagedNames=names.filter(entry=>entry.isDirectory()&&entry.name.startsWith(stagedPrefix)&&uploadId.test(entry.name.slice(stagedPrefix.length)));
   for(const entry of stagedNames.slice(0,32)){
    if(await this.#finishSweep(entry.name.slice(stagedPrefix.length),path.join(this.root,entry.name)))removed++;
   }
   for(const upload of uploads){
    if(removed>=32)break;
    const name=upload.ref.attachment_id;
    if(upload.version===3&&upload.retained){
     let referenced=true;
     if(coreRefs&&!coreRefs.has(name)){
      const sessionRefs=await (references??=this.#scanSessionRefs().catch(()=>undefined));
      if(sessionRefs&&!sessionRefs.has(name)){
       try{
        referenced=false;
        for(const desktop of upload.desktops){
         const lookup=JSON.stringify([desktop,upload.owner.bot_id,upload.owner.item_id]);
         let pending=itemLocalRefs.get(lookup);
         if(!pending){pending=this.#scanItemDesktop(desktop,upload.owner);itemLocalRefs.set(lookup,pending);}
         if((await pending).has(name)){referenced=true;break;}
        }
       }catch{referenced=true;}
      }
     }
     const since=upload.unreferenced_at_ms;
     if(referenced){
      if(since!==undefined){const {unreferenced_at_ms:_,...reset}=upload;await this.#save(reset);}
      continue;
     }
     if(since===undefined){await this.#save({...upload,unreferenced_at_ms:now});continue;}
     if(now-since<unclaimedGrace)continue;
    }else if(upload.version!==1){
     const grace=upload.committed?unclaimedGrace:partialGrace;
     if(upload.claims.length||now-upload.active_at_ms<grace)continue;
    }else{
     if(!upload.session_reclaim)continue;
     const refs=await (references??=this.#scanSessionRefs().catch(()=>undefined));
     const since=upload.session_reclaim.unreferenced_at_ms;
     if(!refs||refs.has(name)){
      if(since!==undefined)await this.#save({...upload,session_reclaim:{}});
      continue;
     }
     if(since===undefined){
      await this.#save({...upload,session_reclaim:{unreferenced_at_ms:now}});
      continue;
     }
     if(now-since<unclaimedGrace)continue;
    }
    const folder=this.#folder(name);
    if(!await this.#sweepChildren(folder,upload))continue;
    const staged=path.join(this.root,stagedPrefix+name);
    await rename(folder,staged);
    if(await this.#finishSweep(name,staged))removed++;
   }
   return removed;
  });
 }
 async #request(owner:AttachmentOwner,input:Record<string,any>,trackedItem:boolean):Promise<any>{
  if(!validAttachmentOwner(owner)||!input||typeof input!=="object"||Array.isArray(input))throw Error("附件需要确切会话或事项Owner。");
  if(input.method==="begin"){
   inputKeys(input,["method","name","mime_type","byte_length","sha256","operation_key"]);
   if(!key(input.operation_key)||typeof input.name!=="string"||input.name.length>4096||typeof input.mime_type!=="string"||!/^[-\w.+]+\/[-\w.+]+$/.test(input.mime_type)||input.mime_type.length>120||!Number.isSafeInteger(input.byte_length)||input.byte_length<0||input.byte_length>attachmentLimits.file||!/^[a-f0-9]{64}$/.test(input.sha256))throw Error("附件声明无效或超过50MiB。");
   const work=owner.work_ref,work_ref=work?{workspace_id:work.workspace_id,kind:work.kind,object_id:work.object_id}:null;
   const normalized="session_id" in owner?{work_ref,session_id:owner.session_id}:{work_ref,bot_id:owner.bot_id,item_id:owner.item_id},id="attachment_"+digest(JSON.stringify([normalized,input.operation_key])),request_sha256=digest(JSON.stringify([input.name,input.mime_type,input.byte_length,input.sha256]));
   const folder=this.#folder(id);let prior:Upload|undefined;
   try{prior=await this.#load(id);}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
   if(prior){if(!isDeepStrictEqual(prior.owner,owner)||prior.request_sha256!==request_sha256)throw Error("原附件开始键不能更换文件。");await this.#save(prior,true);return {attachment_id:id,received:prior.received,committed:prior.committed};}
   const entries=await readdir(this.root);
   if(entries.some(name=>name.startsWith(stagedPrefix)&&uploadId.test(name.slice(stagedPrefix.length))))
    throw Error("原附件清扫尚待恢复，请稍后重试原上传。");
   const names=entries.filter(name=>uploadId.test(name));let total=input.byte_length;
   if(names.length>=attachmentLimits.uploads)throw Error("附件保留数量达到宿主预算，原草稿保持。");
   for(const name of names){try{total+=(await this.#load(name)).ref.byte_length;}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}}
   if(total>attachmentLimits.storage)throw Error("附件保留字节达到宿主预算，原草稿保持。");
   const ref={attachment_id:id,name:attachmentName(input.name),mime_type:input.mime_type,byte_length:input.byte_length,sha256:input.sha256};validateAttachments([ref]);
   await this.#directory(folder);
   const record={ref,begin_key:input.operation_key,request_sha256,chunks:[],received:0,committed:false,claims:[],active_at_ms:Date.now()};
   await this.#save(trackedItem&&"item_id" in normalized&&typeof normalized.item_id==="string"
    ?{...record,owner:normalized as ItemOwner,version:3,desktops:[]}
    :{...record,owner:normalized,version:2});
   return {attachment_id:id,received:0,committed:false};
  }
  const upload=await this.#available(input.attachment_id),original=isDeepStrictEqual(upload.owner,owner);
  if(!original&&(!["read","status"].includes(input.method)||!upload.claims.some(claim=>isDeepStrictEqual(claim,owner))))throw Error("附件属于其他会话、作品或事项。");
  const folder=this.#folder(input.attachment_id);
  if(input.method==="status"){inputKeys(input,["method","attachment_id"]);return {attachment_id:input.attachment_id,received:upload.received,committed:upload.committed,...(upload.committed?{attachment:upload.ref}:{})};}
  if(input.method==="append"){
   inputKeys(input,["method","attachment_id","offset","data","operation_key"]);
   if(!key(input.operation_key)||!Number.isSafeInteger(input.offset)||input.offset<0||typeof input.data!=="string"||input.data.length>attachmentLimits.chunk/3*4||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(input.data))throw Error("附件分块格式或偏移无效。");
   const bytes=Buffer.from(input.data,"base64");if(bytes.toString("base64")!==input.data)throw Error("附件分块不是规范base64。");
   const hash=digest(bytes),prior=upload.chunks.find(chunk=>chunk.operation_key===input.operation_key||chunk.offset===input.offset);
   if(prior){if(prior.offset!==input.offset||prior.sha256!==hash||prior.length!==bytes.length)throw Error("原附件分块不能更换字节或偏移。");await this.#verifyChunk(folder,prior);await this.#save(upload,true);return {received:upload.received,committed:upload.committed};}
   if(upload.committed||input.offset!==upload.received||input.offset+bytes.length>upload.ref.byte_length||!bytes.length&&upload.ref.byte_length!==0)throw Error("附件分块未按声明顺序上传。");
   await this.#write(path.join(folder,"chunk-"+input.offset),bytes);
   upload.chunks.push({offset:input.offset,length:bytes.length,sha256:hash,operation_key:input.operation_key});upload.received+=bytes.length;await this.#save(upload,true);return {received:upload.received,committed:false};
  }
  if(input.method==="commit"){
   inputKeys(input,["method","attachment_id","operation_key"]);if(!key(input.operation_key))throw Error("附件提交需要原操作键。");
   if(upload.received!==upload.ref.byte_length||!upload.chunks.length)throw Error("附件上传尚未完成，原输入保持。");
   const chunks:Buffer[]=[];for(const chunk of upload.chunks)chunks.push(await this.#verifyChunk(folder,chunk));const bytes=Buffer.concat(chunks);
   if(digest(bytes)!==upload.ref.sha256)throw Error("附件字节与固定摘要不同，未提交。");
   if(isAttachmentImage(upload.ref)&&attachmentImageMime(bytes)!==upload.ref.mime_type)throw Error("附件实际图片格式与声明不同，未提交。");
   await this.#directory(path.join(folder,"content"));await this.#write(path.join(folder,"content",upload.ref.name),bytes);upload.committed=true;await this.#save(upload,true);return {attachment:upload.ref};
  }
  if(input.method==="read"){
   inputKeys(input,["method","attachment_id","offset","limit"]);if(!Number.isSafeInteger(input.offset)||input.offset<0||!Number.isSafeInteger(input.limit)||input.limit<1||input.limit>attachmentLimits.chunk)throw Error("附件读取范围无效。");
   if(input.offset>upload.ref.byte_length)throw Error("附件读取偏移越界。");const bytes=await this.#range(upload,input.offset,input.limit),end=input.offset+bytes.length;return {attachment:upload.ref,offset:input.offset,data:bytes.toString("base64"),next_offset:end<upload.ref.byte_length?end:null};
  }
  throw Error("未知附件方法。");
 }
 async #verifyChunk(folder:string,chunk:Chunk){const bytes=await this.#bytes(path.join(folder,"chunk-"+chunk.offset),chunk.length);if(bytes.length!==chunk.length||digest(bytes)!==chunk.sha256)throw Error("原附件分块已变化，未使用。");return bytes;}
 async #range(upload:Upload,offset:number,limit:number){
  if(!upload.committed)throw Error("附件尚未提交。");const folder=path.join(this.#folder(upload.ref.attachment_id),"content"),directory=await lstat(folder);if(!directory.isDirectory()||directory.isSymbolicLink())throw Error("附件内容目录无法核对。");
  const file=path.join(folder,upload.ref.name),before=await lstat(file,{bigint:true});
  if(!before.isFile()||before.isSymbolicLink()||before.nlink!==1n||before.size!==BigInt(upload.ref.byte_length))throw Error("附件不是原有界普通文件。");
  const signature=(info:typeof before)=>[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs,info.nlink].join(":")+":"+upload.ref.sha256;
  const fixed=signature(before),handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{
   if(signature(await handle.stat({bigint:true}))!==fixed)throw Error("附件读取期间变化。");
   if(verifiedFiles.get(file)!==fixed){const hash=createHash("sha256"),buffer=Buffer.alloc(attachmentLimits.chunk);let at=0;
    while(at<upload.ref.byte_length){const {bytesRead}=await handle.read(buffer,0,Math.min(buffer.length,upload.ref.byte_length-at),at);if(!bytesRead)throw Error("附件原字节已经变化。");hash.update(buffer.subarray(0,bytesRead));at+=bytesRead;}
    if(hash.digest("hex")!==upload.ref.sha256)throw Error("附件原字节已经变化。");
    if(verifiedFiles.size>=attachmentLimits.uploads)verifiedFiles.delete(verifiedFiles.keys().next().value!);verifiedFiles.set(file,fixed);
   }
   const bytes=Buffer.alloc(Math.min(limit,upload.ref.byte_length-offset));let count=0;while(count<bytes.length){const {bytesRead}=await handle.read(bytes,count,bytes.length-count,offset+count);if(!bytesRead)throw Error("附件原字节已经变化。");count+=bytesRead;}
   if(signature(await handle.stat({bigint:true}))!==fixed)throw Error("附件读取期间变化。");return bytes;
  }finally{await handle.close();}
 }
 async #content(upload:Upload){if(!upload.committed)throw Error("附件尚未提交。");const folder=path.join(this.#folder(upload.ref.attachment_id),"content"),info=await lstat(folder);if(!info.isDirectory()||info.isSymbolicLink())throw Error("附件内容目录无法核对。");const bytes=await this.#bytes(path.join(folder,upload.ref.name),attachmentLimits.file);if(bytes.length!==upload.ref.byte_length||digest(bytes)!==upload.ref.sha256)throw Error("附件原字节已经变化，未使用。");return bytes;}
 /** 只从受管目录解析固定引用；外部调用者不能提交path代替字节。 */
 resolve(owner:AttachmentOwner,refs:unknown,recipient?:AttachmentOwner,verifiedItemPublication=false){
  return this.#run(async()=>{
   if(!validAttachmentOwner(owner)||recipient&&!validAttachmentOwner(recipient))throw Error("附件归属无效。");
   const attachments=validateAttachments(refs),result:{attachment:SessionAttachment;path:string}[]=[];
   for(const ref of attachments){
    const upload=await this.#resolveOwned(owner,ref);
    if(upload.version===3&&"item_id" in owner&&!recipient&&!verifiedItemPublication)
     throw Error("事项附件须在原Core发布期间核验。");
    await this.#content(upload);
    if(recipient&&!upload.claims.some(claim=>isDeepStrictEqual(claim,recipient))){
     if(upload.claims.length>=128||!isDeepStrictEqual(owner.work_ref,recipient.work_ref))throw Error("附件接收聊天不属于原作品或认领超限。");
     upload.claims.push(structuredClone(recipient));
     await this.#retain(upload,true);
    }else await this.#retain(upload);
    result.push({attachment:ref,path:path.join(this.#folder(ref.attachment_id),"content",ref.name)});
   }return result;
  });
 }
}

export function startAttachmentSweeps(profile:string,onError:()=>void,itemReferences?:ItemReferences){
 const store=new SessionAttachments(profile);
 let pending:Promise<unknown>|undefined;
 const sweep=()=>{
  if(pending)return;
  pending=store.sweep(Date.now(),itemReferences).catch(onError).finally(()=>{pending=undefined;});
 };
 const initial=setTimeout(sweep,60_000);
 const interval=setInterval(sweep,30*60_000);
 initial.unref();
 interval.unref();
 return async()=>{
  clearTimeout(initial);
  clearInterval(interval);
  await pending;
 };
}
