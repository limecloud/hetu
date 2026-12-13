import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,readFile,symlink,link,mkdir,rename,lstat} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {createHash} from "node:crypto";
import {spawn} from "node:child_process";
import {once} from "node:events";
import {SessionAttachments} from "../src/main/agent/session-attachments.ts";
import {withAttachmentStoreLock} from "../src/main/agent/attachment-store-lock.ts";
import {atomicJson,recordPath} from "../src/main/agent/session-storage.ts";
import {emptyAnswers} from "../src/shared/bot-item-questions.ts";
import {attachmentLimits,attachmentName,validateAttachments,type AttachmentOwner} from "../src/shared/session-attachments.ts";

const owner:AttachmentOwner={work_ref:null,session_id:"codex-attachments-test-session"};
const item:AttachmentOwner={work_ref:null,bot_id:"bot_11111111-1111-4111-8111-111111111111",item_id:"botitem_11111111-1111-4111-8111-111111111111"};
const sha=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
async function fixture(){const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-attachments-"));return {profile,store:new SessionAttachments(profile)};}
async function begin(store:SessionAttachments,bytes:Buffer,who=owner,name="原稿.txt",key="begin",tracked=false){
 return store.request(who,{method:"begin",name,mime_type:"text/plain",byte_length:bytes.length,sha256:sha(bytes),operation_key:key},tracked);
}
async function upload(store:SessionAttachments,bytes:Buffer,who=owner,name="原稿.txt",key="begin",tracked=false){
 const {attachment_id}=await begin(store,bytes,who,name,key,tracked);
 for(let offset=0;offset<bytes.length||offset===0;offset+=attachmentLimits.chunk)await store.request(who,{method:"append",attachment_id,offset,data:bytes.subarray(offset,offset+attachmentLimits.chunk).toString("base64"),operation_key:"append-"+offset});
 return (await store.request(who,{method:"commit",attachment_id,operation_key:"commit"})).attachment;
}

test("事项附件跨两个已登记桌面保留，待恢复记录、Core和清扫并发分别保护",async()=>{
 const {store}=await fixture(),a=await fixture(),b=await fixture();
 const now=Date.now(),week=7*24*60*60*1000;
 const ref=await upload(store,Buffer.from("原事项的引用"),item,"事项.txt","item",true);
 await assert.rejects(store.retain(item,[ref]),/须登记/);
 const draft=path.join(a.profile,"bot-item-drafts",item.bot_id,item.item_id+".json");
 const answers=path.join(b.profile,"bot-item-answers",item.bot_id,item.item_id+".json");
 const journal=path.join(b.profile,"bot-items-journal.json");
 const target={bot_id:item.bot_id,item_id:item.item_id,revision:1,sha256:"a".repeat(64)};
 const entry={...emptyAnswers(1,{questions:[{prompt:"需核对？",options:[]}]},target),attachments:[[ref]]};
 let coreRefs=new Set<string>(),unknown=false;
 const core=async(owners:{bot_id:string;item_id:string}[])=>{
  assert.deepEqual(owners,[{bot_id:item.bot_id,item_id:item.item_id}]);
  if(unknown)throw Error("原Core事务仍在发布");
  return coreRefs;
 };
 await store.publishItem(item,[[ref]],a.profile,()=>atomicJson(draft,{revision:1,text:"原评论",attachments:[ref]}));
 await store.publishItem(item,[[ref]],b.profile,()=>atomicJson(answers,{revision:1,entries:[entry]}));
 await atomicJson(draft,{revision:2,text:""});
 assert.equal(await store.sweep(now,core),0);
 assert.equal(await store.sweep(now+week,core),0);
 await store.publishItem(item,[[ref]],b.profile,()=>atomicJson(journal,{method:"items_reply",bot_id:item.bot_id,expected_item_ref:target,operation_key:"original",attachments:[ref]}));
 await atomicJson(answers,{revision:2,entries:[]});
 assert.equal(await store.sweep(now+2*week,core),0);
 assert.equal(await store.sweep(now+3*week,core),0);
 await atomicJson(journal,null);
 coreRefs=new Set([ref.attachment_id]);
 assert.equal(await store.sweep(now+4*week,core),0);
 assert.equal(await store.sweep(now+5*week,core),0);
 coreRefs.clear();
 assert.equal(await store.sweep(now+6*week,core),0);
 unknown=true;
 assert.equal(await store.sweep(now+7*week,core),0);
 unknown=false;
 assert.equal(await store.sweep(now+8*week,core),0);
 let entered=()=>{},release=()=>{};
 const started=new Promise<void>(resolve=>{entered=resolve;});
 const wait=new Promise<void>(resolve=>{release=resolve;});
 const publishing=store.publishItem(item,[[ref]],a.profile,async()=>{
  entered();await wait;await atomicJson(draft,{revision:3,text:"再次引用",attachments:[ref]});
 });
 await started;
 const sweeping=store.sweep(now+9*week,core);
 release();
 await publishing;
 assert.equal(await sweeping,0);
 await atomicJson(draft,{revision:4,text:""});
 assert.equal(await store.sweep(now+10*week,core),0);
 assert.equal(await store.sweep(now+11*week,core),1);
 await assert.rejects(store.publishItem(item,[[ref]],a.profile,async()=>assert.fail("被回收的附件不能发布")),/请重新附加/);
});
test("原键与字节偏移在重启后继续，重复块不重复写，提交读取原完整字节",async()=>{
 const {store,profile}=await fixture(),bytes=Buffer.alloc(attachmentLimits.chunk+17,65);bytes[bytes.length-1]=66;
 const start=await begin(store,bytes),first={method:"append",attachment_id:start.attachment_id,offset:0,data:bytes.subarray(0,attachmentLimits.chunk).toString("base64"),operation_key:"first"};
 await store.request(owner,first);const reopened=new SessionAttachments(profile);
 assert.equal((await begin(reopened,bytes)).received,attachmentLimits.chunk);
 assert.equal((await reopened.request(owner,first)).received,attachmentLimits.chunk);
 await assert.rejects(reopened.request(owner,{...first,data:Buffer.alloc(attachmentLimits.chunk,66).toString("base64")}),/不能更换/);
 await assert.rejects(reopened.request(owner,{method:"commit",attachment_id:start.attachment_id,operation_key:"commit"}),/尚未完成/);
 await reopened.request(owner,{method:"append",attachment_id:start.attachment_id,offset:attachmentLimits.chunk,data:bytes.subarray(attachmentLimits.chunk).toString("base64"),operation_key:"last"});
 const {attachment}=await reopened.request(owner,{method:"commit",attachment_id:start.attachment_id,operation_key:"commit"});
 assert.equal((await reopened.request(owner,{method:"commit",attachment_id:start.attachment_id,operation_key:"commit"})).attachment.sha256,sha(bytes));
 const read=await reopened.request(owner,{method:"read",attachment_id:start.attachment_id,offset:attachmentLimits.chunk,limit:17});assert.deepEqual(Buffer.from(read.data,"base64"),bytes.subarray(attachmentLimits.chunk));assert.equal(read.next_offset,null);
 assert.equal((await reopened.resolve(owner,[attachment]))[0].attachment.sha256,sha(bytes));
 await assert.rejects(begin(reopened,Buffer.from("different")),/开始键不能更换/);
});
test("空文件必须显式append，原文件名不能覆盖上传记录",async()=>{
 const {store}=await fixture(),bytes=Buffer.alloc(0),start=await begin(store,bytes,owner,"upload.json");
 await assert.rejects(store.request(owner,{method:"commit",attachment_id:start.attachment_id,operation_key:"commit"}),/尚未完成/);
 const attachment=await upload(store,bytes,owner,"upload.json");assert.equal(attachment.name,"upload.json");assert.equal((await store.request(owner,{method:"status",attachment_id:attachment.attachment_id})).committed,true);
 assert.equal((await store.request(owner,{method:"read",attachment_id:attachment.attachment_id,offset:0,limit:1})).data,"");
});
test("事项引用不能跨事项或作品使用，实际接收聊天认领后可读但不能改写",async()=>{
 const {store,profile}=await fixture(),ref=await upload(store,Buffer.from("固定事项输入"),item);
 await assert.rejects(store.resolve(owner,[ref]),/Owner不同/);
 await assert.rejects(store.resolve({...item,item_id:"botitem_22222222-2222-4222-8222-222222222222"},[ref]),/Owner不同/);
 const foreign={work_ref:{workspace_id:"workspace_11111111-1111-4111-8111-111111111111",kind:"novel",object_id:"novel-1"},session_id:"codex-foreign-work-session"} as AttachmentOwner;
 await assert.rejects(store.resolve(item,[ref],foreign),/不属于原作品/);
 await store.resolve(item,[ref],owner);
 const reopened=new SessionAttachments(profile);assert.equal((await reopened.resolve(owner,[ref]))[0].attachment.sha256,ref.sha256);
 await assert.rejects(reopened.request(owner,{method:"append",attachment_id:ref.attachment_id,offset:0,data:"",operation_key:"changed"}),/属于其他/);
 await assert.rejects(reopened.resolve(item,[{...ref,name:"假名称.txt"}]),/引用与原Owner不同/);
});
test("分块落盘但manifest未推进的中断可恢复；已提交字节变化明确拒绝",async()=>{
 const {store}=await fixture(),bytes=Buffer.from("字节先落盘"),start=await begin(store,bytes);
 await writeFile(path.join(store.root,start.attachment_id,"chunk-0"),bytes);
 await store.request(owner,{method:"append",attachment_id:start.attachment_id,offset:0,data:bytes.toString("base64"),operation_key:"append"});
 const {attachment}=await store.request(owner,{method:"commit",attachment_id:start.attachment_id,operation_key:"commit"});
 const content=(await store.resolve(owner,[attachment]))[0].path;await writeFile(content,"被替换");
 await assert.rejects(store.resolve(owner,[attachment]),/原字节已经变化/);
});
test("摘要、真实图片格式、顺序、规范base64与分块预算分别拒绝",async()=>{
 const {store}=await fixture(),bytes=Buffer.from("not an image");
 const {attachment_id}=await store.request(owner,{method:"begin",name:"fake.png",mime_type:"image/png",byte_length:bytes.length,sha256:sha(bytes),operation_key:"fake"});
 await assert.rejects(store.request(owner,{method:"append",attachment_id,offset:1,data:bytes.toString("base64"),operation_key:"bad-offset"}),/顺序/);
 await assert.rejects(store.request(owner,{method:"append",attachment_id,offset:0,data:"Zh==",operation_key:"bad-base64"}),/规范/);
 await store.request(owner,{method:"append",attachment_id,offset:0,data:bytes.toString("base64"),operation_key:"append"});
 await assert.rejects(store.request(owner,{method:"commit",attachment_id,operation_key:"commit"}),/实际图片格式/);
 const second=await store.request(owner,{method:"begin",name:"digest.txt",mime_type:"text/plain",byte_length:bytes.length,sha256:"0".repeat(64),operation_key:"digest"});
 await store.request(owner,{method:"append",attachment_id:second.attachment_id,offset:0,data:bytes.toString("base64"),operation_key:"append"});
 await assert.rejects(store.request(owner,{method:"commit",attachment_id:second.attachment_id,operation_key:"commit"}),/固定摘要/);
 await assert.rejects(store.request(owner,{method:"append",attachment_id:second.attachment_id,offset:0,data:Buffer.alloc(attachmentLimits.chunk+1).toString("base64"),operation_key:"too-big"}),/分块格式/);
});
test("符号链接与硬链接不成为宿主文件读取入口",async()=>{
 const {store,profile}=await fixture(),ref=await upload(store,Buffer.from("safe")),content=(await store.resolve(owner,[ref]))[0].path;
 await link(content,path.join(profile,"hardlink"));await assert.rejects(store.resolve(owner,[ref]),/有界普通文件/);
 const next=await fixture();await mkdir(path.join(next.profile,"outside"));
 await symlink(path.join(next.profile,"outside"),next.store.root,"dir");await assert.rejects(begin(next.store,Buffer.from("no")),/受管目录/);
 const last=await fixture(),started=await begin(last.store,Buffer.from("secret"));await writeFile(path.join(last.profile,"secret"),"secret");await symlink(path.join(last.profile,"secret"),path.join(last.store.root,started.attachment_id,"chunk-0"));
 await assert.rejects(last.store.request(owner,{method:"append",attachment_id:started.attachment_id,offset:0,data:Buffer.from("secret").toString("base64"),operation_key:"append"}),/有界普通文件/);
});
test("名称保留扩展名与UTF8边界，整条消息重查图片及文件预算",()=>{
 assert.equal(attachmentName("C:\\path\\CON.txt "),"_CON.txt");assert.equal(attachmentName("../../.."),"attachment");
 const name=attachmentName("汉".repeat(100)+".png");assert.ok(Buffer.byteLength(name)<=200);assert.ok(name.endsWith(".png"));assert.ok(!name.includes("�"));
 const refs=Array.from({length:21},(_,i)=>({attachment_id:"attachment_"+i.toString(16).padStart(64,"0"),name:"image.png",mime_type:"image/png",byte_length:1,sha256:"a".repeat(64)}));
 assert.throws(()=>validateAttachments(refs),/最多20张/);assert.throws(()=>validateAttachments([{...refs[0],byte_length:40*1024*1024},{...refs[1],byte_length:25*1024*1024}]),/64MiB/);
 assert.throws(()=>validateAttachments(refs.slice(0,11).map(ref=>({...ref,mime_type:"text/plain"}))),/10个文件/);
 assert.throws(()=>validateAttachments([refs[0],refs[0]]),/引用无效/);assert.throws(()=>validateAttachments([{...refs[0],path:"/secret"}]),/引用无效/);
});

test("清扫分别使用两种期限，并保留旧数据、坏记录、已认领上传和重试活动",async()=>{
 const {store,profile}=await fixture(),bytes=Buffer.from("原附件");
 const hour=60*60*1000,week=7*24*hour,now=Date.now();
 const partial=await begin(store,bytes,owner,"未结束.txt","partial");
 const recent=await begin(store,bytes,owner,"重新连接.txt","recent");
 const unclaimed=await upload(store,bytes,owner,"未引用.txt","unclaimed");
 const protectedRef=await upload(store,bytes,item,"已引用.txt","protected");
 const legacy=await upload(store,bytes,owner,"旧版.txt","legacy");
 const corrupt=await upload(store,bytes,owner,"待核对.txt","corrupt");
 const file=(id:string)=>path.join(store.root,id,"upload.json");
 async function age(id:string,active_at_ms:number){
  const metadata=JSON.parse(await readFile(file(id),"utf8"));
  await writeFile(file(id),JSON.stringify({...metadata,active_at_ms}));
 }
 await age(partial.attachment_id,now-hour);
 await age(recent.attachment_id,now-hour-10_000);
 await begin(store,bytes,owner,"重新连接.txt","recent");
 await age(unclaimed.attachment_id,now-week+1);
 await age(protectedRef.attachment_id,now-week);
 await store.retain(item,[protectedRef]);
 const old=JSON.parse(await readFile(file(legacy.attachment_id),"utf8"));
 const {active_at_ms:_active,retained:_retain,...previous}=old;
 await writeFile(file(legacy.attachment_id),JSON.stringify({...previous,version:1}));
 await writeFile(file(corrupt.attachment_id),"{");
 const reopened=new SessionAttachments(profile);
 assert.equal(await reopened.sweep(now),1);
 await assert.rejects(reopened.request(owner,{method:"status",attachment_id:partial.attachment_id}),/请重新附加/);
 assert.equal(await reopened.sweep(now+1),1);
 await assert.rejects(reopened.retain(owner,[unclaimed]),/请重新附加/);
 for(const id of [recent.attachment_id,protectedRef.attachment_id,legacy.attachment_id,corrupt.attachment_id])
  assert.ok((await lstat(file(id))).isFile());
 await assert.rejects(reopened.retain(owner,[protectedRef]),/Owner不同/);
});

test("清扫中断后沿原目录标记继续，并且不会删除普通目录",async()=>{
 const {store,profile}=await fixture();
 const ref=await upload(store,Buffer.from("原待清扫字节"));
 const staged=path.join(store.root,".sweep-"+ref.attachment_id);
 await rename(path.join(store.root,ref.attachment_id),staged);
 const corruptStage=path.join(store.root,".sweep-attachment_"+"a".repeat(64));
 await mkdir(corruptStage);
 await writeFile(path.join(corruptStage,"无法核对.txt"),"保留");
 await mkdir(path.join(store.root,".sweep-unrelated"));
 const restarted=new SessionAttachments(profile);
 assert.equal(await restarted.sweep(),1);
 await assert.rejects(lstat(staged),{code:"ENOENT"});
 assert.equal(await readFile(path.join(corruptStage,"无法核对.txt"),"utf8"),"保留");
 assert.ok((await lstat(path.join(store.root,".sweep-unrelated"))).isDirectory());
});

test("另一个进程持有附件锁时清扫等待，认领落盘后保留原字节",async()=>{
 const {store}=await fixture(),ref=await upload(store,Buffer.from("跨进程保留"));
 const manifest=path.join(store.root,ref.attachment_id,"upload.json");
 const record=JSON.parse(await readFile(manifest,"utf8"));
 await writeFile(manifest,JSON.stringify({...record,active_at_ms:1}));
 const module=new URL("../src/main/agent/session-attachments.ts",import.meta.url);
 let child:ReturnType<typeof spawn>|undefined;
 let completed:Promise<any[]>|undefined;
 await withAttachmentStoreLock(store.root,async()=>{
  child=spawn(process.execPath,["--experimental-transform-types","--input-type=module","-e",
   "const {DatabaseSync}=await import('node:sqlite');const {SessionAttachments}=await import(process.argv[1]);const store=new SessionAttachments(process.argv[2]);const db=new DatabaseSync(store.root+'/activity-lock.sqlite');let code;try{db.exec('BEGIN IMMEDIATE')}catch(error){code=error.errcode}finally{db.close()}process.send({code});process.send(await store.sweep());",
   module.href,path.dirname(store.root)],{stdio:["ignore","ignore","inherit","ipc"]});
  assert.deepEqual((await once(child,"message"))[0],{code:5});
  completed=once(child,"message");
  const {active_at_ms:_,...retained}=record;
  await writeFile(manifest,JSON.stringify({...retained,version:1,retained:true}));
 });
 assert.equal((await completed!)?.[0],0);
 if(child?.exitCode===null)assert.deepEqual(await once(child,"exit"),[0,null]);
 assert.ok((await lstat(manifest)).isFile());
});

test("普通附件直到当前草稿、消息、历史、归档和分叉引用全部解除才开始计时",async()=>{
 const {store,profile}=await fixture(),now=Date.now(),week=7*24*60*60*1000;
 const ref=await upload(store,Buffer.from("原引用"));
 const file=recordPath(profile,undefined,owner.session_id);
 const removed=path.join(path.dirname(file),"removed",owner.session_id+"-1.json");
 const base={schema_version:1 as const,session_id:owner.session_id,cwd:profile,surface:"gui" as const,title:"原会话",messages:[],draft:"",updated_at:new Date().toISOString()};
 const draft={gui_attachments:[ref],messages:[]};
 const message={messages:[{id:"m1",at:base.updated_at,role:"user" as const,text:"原消息",attachments:[ref]}]};
 for(const projection of [
  draft,
  message,
  {threads:{thread:draft}},
  {prior_chats:[message]},
  {context_archives:[{projection:message,threads:{thread:draft}}]},
  {context_archives:[{projection:{messages:[]},threads:{thread:draft}}]},
  {fork_operations:[{seed:message}]},
 ]){
  // 用固定投影片段构建历史与待恢复记录，活动草稿另经实际发布入口验证。
  await atomicJson(file,{...base,...projection});
  await store.retain(owner,[ref]);
  assert.equal(await store.sweep(now),0);
  assert.equal(await store.sweep(now+2*week),0);
 }
 await store.publishSession(file,{...base,...draft});
 await mkdir(path.dirname(removed));
 await store.moveSession(file,removed);
 assert.equal(await store.sweep(now+3*week),0);
 await atomicJson(removed,base);
 assert.equal(await store.sweep(now+4*week),0);
 assert.equal(await store.sweep(now+5*week-1),0);
 assert.equal(await store.sweep(now+5*week),1);
 await assert.rejects(store.publishSession(file,{...base,...draft}),/请重新附加/);
 await assert.rejects(lstat(file),{code:"ENOENT"});
});

test("重新保留与不完整扫描清除计时，重新核对后可从已暂存清扫恢复",async()=>{
 const {store,profile}=await fixture(),now=Date.now(),week=7*24*60*60*1000;
 const ref=await upload(store,Buffer.from("原草稿字节"));
 const file=recordPath(profile,undefined,owner.session_id),root=path.join(store.root,ref.attachment_id);
 const marker=async()=>JSON.parse(await readFile(path.join(root,"upload.json"),"utf8")).session_reclaim;
 await store.retain(owner,[ref]);
 await store.sweep(now);
 assert.deepEqual(await marker(),{unreferenced_at_ms:now});
 await store.resolve(owner,[ref]);
 assert.deepEqual(await marker(),{});
 await store.sweep(now+week);
 await mkdir(path.dirname(file));
 await writeFile(file,"{");
 assert.equal(await store.sweep(now+2*week),0);
 assert.deepEqual(await marker(),{});
 await atomicJson(file,{session_id:owner.session_id,messages:[]});
 const stage=path.join(profile,"LocalSettings","storage-staging","operation","0");
 await mkdir(path.dirname(stage),{recursive:true});
 await writeFile(stage,"原清理暂存");
 assert.equal(await store.sweep(now+3*week),0);
 assert.deepEqual(await marker(),{});
 await rename(stage,path.join(profile,"completed-stage-fixture"));
 assert.equal(await store.sweep(now+4*week),0);
 assert.deepEqual(await marker(),{unreferenced_at_ms:now+4*week});
 const staged=path.join(store.root,".sweep-"+ref.attachment_id);
 await rename(root,staged);
 assert.equal(await new SessionAttachments(profile).sweep(now+5*week),1);
 await assert.rejects(lstat(staged),{code:"ENOENT"});
});
