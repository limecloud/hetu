import {test} from "node:test";
import assert from "node:assert/strict";
import type {WorkRef} from "@hetu/plugin-sdk";
import {SessionViews} from "../src/main/agent/session-views.ts";
import {launchEngines,searchModels,matchPreview,previewPrefix} from "../src/renderer/session-search.ts";
import {searchSettings} from "../src/renderer/settings-search.ts";
import {externalProviders} from "../src/shared/external-ai.ts";

test("聊天摘要保留整字，设置多词搜索仅向独立桌面返回已安装引擎",()=>{
  for(const glyph of ["𠮷","e\u0301","👩‍💻"]){
    assert.equal(previewPrefix("甲"+glyph+"乙",2),"甲");
    assert.equal(previewPrefix("甲"+glyph+"乙",1+glyph.length),"甲"+glyph);
  }
  for(const query of ["installed Claude Code","provider Ｃｏｄｅｘ","Gemini CLI 检测","Shell 检测",...externalProviders.flatMap(({id,label})=>[`${label} 检测`,`installed ${id}`])]){
    const search=(host:boolean)=>searchSettings(query,[{id:"agents",title:"智能体",icon:"search"}],host);
    assert.equal(search(true)[0]?.title,"已安装");assert.deepEqual(search(false),[]);
  }
  assert.deepEqual(searchSettings("Claude Gemini",[{id:"agents",title:"智能体",icon:"search"}],true),[]);
});

test("启动目录保留可用、已选、按名称命中和仅 Shell 时的全部引擎",()=>{
  const shell={id:"shell",name:"终端",available:true,chat:false,models:false};
  const codex={id:"codex",name:"Codex",available:true,chat:true,models:true};
  const missing={...codex,id:"qoder-cn",name:"Qoder CLI China",available:false};
  const all=[shell,codex,missing];
  assert.deepEqual(launchEngines(all,"shell",""),[shell,codex]);
  assert.deepEqual(launchEngines(all,"codex","unknown"),[shell,codex]);
  assert.deepEqual(launchEngines(all,"codex","china ＱＯＤＥＲ"),all);
  assert.deepEqual(launchEngines(all,missing.id,""),all);
  assert.deepEqual(launchEngines([shell,missing],"shell",""),[shell,missing]);
});

test("模型分词及版本边界，长预览显示命中片段",()=>{
  const models=[{name:"测试",id:"gpt-5.5",efforts:[]}];
  for(const query of ["gpt5","ＧＰＴ 5","测试 gpt5-5"])assert.deepEqual(searchModels(models,query),models);
  for(const query of ["gpt55","5.6"])assert.deepEqual(searchModels(models,query),[]);
  assert.equal(matchPreview("长".repeat(60)+"原稿",["原稿"]),"…"+"长".repeat(18)+"原稿");
});

test("待发编辑与重排保留原标识，拒绝旧输入、过期顺序和未知投递",()=>{
  const record:SessionSnapshot={surface:"gui",state:"starting",client:"codex",messages:[],updated_at:""};
  const ids=[crypto.randomUUID(),crypto.randomUUID()];
  const idle=()=>undefined;
  ids.forEach((id,i)=>{record.draft="稿"+i;updateChatQueue(record,{id,action:"enqueue",draft_version:i},idle);});
  const move={id:ids[0],action:"move" as const,target:ids[1],order:ids};
  updateChatQueue(record,move,idle);
  assert.throws(()=>updateChatQueue(record,move,idle),/顺序/);
  const edit={id:ids[1],action:"edit" as const,original:"稿1",text:"新稿"};
  assert.throws(()=>updateChatQueue(record,edit,()=>"unknown"),/投递/);
  updateChatQueue(record,edit,idle);
  assert.throws(()=>updateChatQueue(record,edit,idle),/核对/);
  assert.deepEqual(record.queued_drafts?.map(row=>[row.id,row.text]),[[ids[1],"新稿"],[ids[0],"稿0"]]);
});
import type {SessionSnapshot} from "../src/agent-session-contract.ts";
import {bindChatQueueThread,pendingChatDrafts,updateChatQueue} from "../src/main/agent/session-chat-queue.ts";

function bind(views:SessionViews,id:string,session:string,work:WorkRef|undefined,epoch:number,instance=id){views.begin(id,instance,work,epoch);return views.bind(id,session,work,epoch,instance);}

test("窗格绑定隔离会话、作品与代次，关闭后的迟到请求不能借用新绑定",()=>{
  const views=new SessionViews(),work={workspace_id:"workspace-a",kind:"novel",object_id:"novel-a"} as any;
  const a={...bind(views,"pane-a","session-a",work,1),session_id:"session-a"};
  const b={...bind(views,"pane-b","session-b",work,1),session_id:"session-b"};
  views.assert(a,work,1);views.assert(b,work,1);
  assert.throws(()=>bind(views,"pane-b","session-a",work,1),/另一窗格/);
  assert.throws(()=>views.assert({...a,session_id:"session-b"},work,1),/已切换或关闭/);
  assert.throws(()=>views.assert(a,{...work,object_id:"novel-b"},1),/已切换或关闭/);
  assert.throws(()=>views.assert(a,work,2),/已切换或关闭/);
  const next={...bind(views,"pane-a","session-c",work,1),session_id:"session-c"};
  views.release(a);views.assert(next,work,1);assert.throws(()=>views.assert(a,work,1),/已切换或关闭/);
  views.release(next);assert.throws(()=>views.assert(next,work,1),/已切换或关闭/);
  views.assert(b,work,1);
});

test("同一窗格重挂载推进绑定，旧释放与迟到绑定不能覆盖新实例",()=>{
 const views=new SessionViews(),first={...bind(views,"pane-a","original",undefined,1,"mount-first"),session_id:"original"};
 const same=bind(views,"pane-a","original",undefined,1,"mount-first");assert.equal(same.view_generation,first.view_generation);
 views.begin("pane-a","mount-second",undefined,1);
 assert.throws(()=>views.bind("pane-a","original",undefined,1,"mount-first"),/已被替换/);
 const second={...views.bind("pane-a","original",undefined,1,"mount-second"),session_id:"original"};assert(second.view_generation>first.view_generation);
 views.release(first);views.assert(second,undefined,1);assert.throws(()=>views.assert(first,undefined,1),/已切换或关闭/);
 assert.throws(()=>views.begin("pane-a","mount-first",undefined,1),/已被替换/);
 assert.equal(views.read("pane-a",undefined,1,"mount-first"),undefined);
 views.release(second);const reopened={...bind(views,"pane-a","original",undefined,1,"mount-second"),session_id:"original"};assert(reopened.view_generation>second.view_generation);views.assert(reopened,undefined,1);
});

test("待发首稿随原窗格的后台标签保留，作用域、版本和关闭各自校验",()=>{
  const views=new SessionViews(),work={workspace_id:"workspace-a",kind:"novel",object_id:"novel-a"} as WorkRef;
  const original={...bind(views,"pane-a","original",work,1),session_id:"original",
    attempt_id:"45b567a6-662e-4833-b7af-7da750ed1a78",draft_version:3};
  views.prepareQueuedSend(original,work,1);
  const next=bind(views,"pane-a","other",work,1);
  views.assertQueuedSend(original,work,1);
  for(const [request,scope,epoch] of [
    [{...original,draft_version:4},work,1],
    [{...original,session_id:"other"},work,1],
    [original,{...work,object_id:"novel-b"},1],
    [original,work,2],
  ] as const)assert.throws(()=>views.assertQueuedSend(request,scope,epoch),/原标签/);
  views.releaseQueuedSend(original,work,1);
  assert.throws(()=>views.assertQueuedSend(original,work,1),/原标签/);
  views.prepareQueuedSend({...next,session_id:"other",attempt_id:original.attempt_id,draft_version:3},work,1);
  views.release(next);
  assert.throws(()=>views.assertQueuedSend({...original,session_id:"other"},work,1),/原标签/);
  const reopened={...original,...bind(views,"pane-a","original",work,1)};
  views.prepareQueuedSend(reopened,work,1);
  bind(views,"pane-a","other",work,1);
  bind(views,"pane-b","original",work,1);
  assert.throws(()=>views.assertQueuedSend(reopened,work,1),/原标签/);
});

test("待发消息固定独立草稿，只有已受理消息退出队列，未知消息不可还原或移除",()=>{
  const head="45b567a6-662e-4833-b7af-7da750ed1a78",next="ff36f71e-6ec0-45b7-9b5c-44a466bd49c5";
  const record:SessionSnapshot={surface:"gui",state:"idle",client:"codex",messages:[],draft:"第一条",updated_at:""};
  const delivery=(id:string)=>record.messages.find(message=>message.id===id)?.delivery;
  updateChatQueue(record,{id:head,action:"enqueue",draft_version:0},delivery);
  updateChatQueue(record,{id:head,action:"enqueue",draft_version:0},delivery);
  record.draft="第二条";
  updateChatQueue(record,{id:next,action:"enqueue",draft_version:1},delivery);
  assert.equal(record.draft,"");
  record.thread_id="native-thread";
  assert.throws(()=>bindChatQueueThread(record,pendingChatDrafts(record,delivery),next),/原会话/);
  bindChatQueueThread(record,pendingChatDrafts(record,delivery),head);
  assert.deepEqual(record.queued_drafts?.map(row=>[row.text,row.thread_id]),[["第一条","native-thread"],["第二条","native-thread"]]);
  const receipt={id:head,role:"user" as const,text:"第一条",at:"",delivery:"unknown" as const};
  record.messages.push(receipt);
  assert.throws(()=>updateChatQueue(record,{id:head,action:"discard"},delivery),/投递结果/);
  assert.deepEqual(pendingChatDrafts(record,delivery).map(row=>row.id),[head,next]);
  record.messages[0].delivery="accepted";
  assert.deepEqual(pendingChatDrafts(record,delivery).map(row=>row.id),[next]);
  assert.throws(()=>updateChatQueue(record,{id:next,action:"restore",draft_version:1},delivery),/当前输入/);
  updateChatQueue(record,{id:next,action:"restore",draft_version:2},delivery);
  assert.equal(record.draft,"第二条");
  assert.deepEqual(record.queued_drafts,[]);
});
