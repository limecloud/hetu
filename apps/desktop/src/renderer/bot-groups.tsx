import React,{useEffect,useRef,useState} from "react";
import {IconButton} from "@hetu/workbench-ui";
import type {BotRequest} from "./bot-session-view.ts";
import {readGroupReply} from "../shared/bot-group-reply.ts";
import {pastePromptField} from "./prompt-paste.ts";

type Member={bot_id:string;revision:number;sha256:string};
type Bot={bot_ref:Member;bot:{status:string;config:{name:string}}};
type Topic={thread_id:string;title:string;member_refs:Member[];sessions:Record<string,string>};
type Summary={group_id:string;name:string;revision:number};
type Group=Summary&{member_refs:Member[];threads:Topic[]};
type Target={bot_id:string;session_id:string;thread_id?:string;turn_id?:string;state:string;error?:{message:string}};
type Message={operation_key:string;state:string;result:{data:string;targets:Target[]}};

export function BotGroups({request,close,open,visible,suspend}:{request:BotRequest;close():void;open(bot:string,session:string):Promise<void>;visible:boolean;suspend():void}){
  const dialog=useRef<HTMLDialogElement>(null),pending=useRef(false);
  const [busy,setBusy]=useState(false),[error,setError]=useState(""),[recover,setRecover]=useState("");
  const [groups,setGroups]=useState<Summary[]>([]),[group,setGroup]=useState<Group>();
  const [bots,setBots]=useState<Bot[]>([]),[members,setMembers]=useState<string[]>([]);
  const [name,setName]=useState(""),[title,setTitle]=useState(""),[topic,setTopic]=useState<Topic>();
  const [chat,setChat]=useState<Topic>(),[messages,setMessages]=useState<Message[]>([]);
  const [reply,setReply]=useState<{target:Target;text:string}>();
  const readReply=async(target:Target)=>{
    setReply(undefined);
    setReply({target,text:await readGroupReply(target,request)??"尚未读到本轮完整答复，请核对原聊天。"});
  };
  const [targets,setTargets]=useState<{session_id:string;generation:number}[]>([]),[draft,setDraft]=useState("");
  const [pendingSend,setPendingSend]=useState("");
  const checkSend=async(t:Topic)=>{
    let receipt;
    try{receipt=await request({method:"operation",operation_key:pendingSend});}
    catch(e){if((e as {notSent?:boolean}).notSent&&!(e as {outcomeUnknown?:boolean}).outcomeUnknown){
      const page=await request({method:"group_messages",group_id:group!.group_id,thread_id:t.thread_id});
      setMessages(page.messages);
      if(page.messages.some((m:Message)=>m.operation_key===pendingSend&&m.state==="rejected"))setPendingSend("");
    }throw e;}
    if(receipt.operation_key!==pendingSend||receipt.state!=="succeeded")throw Error("原群消息仍待核对。");
    setPendingSend("");setDraft("");setTargets([]);await history(t);
  };
  const history=async(t:Topic)=>{
    const result=await request({method:"group_messages",group_id:group!.group_id,thread_id:t.thread_id});
    setReply(undefined);setMessages(result.messages);setChat(t);
  };
  const run=async(action:()=>Promise<void>)=>{
    if(pending.current)return;
    pending.current=true;setBusy(true);setError("");
    try{await action();}catch(e){setError((e as Error).message);}finally{pending.current=false;setBusy(false);}
  };
  const select=async(group_id?:string)=>{
    const next:Group|undefined=group_id?(await request({method:"group_read",group_id})).group:undefined;
    setGroup(next);setName(next?.name??"");setMembers(next?.member_refs.map(ref=>ref.bot_id)??[]);
    setTitle("");setTopic(undefined);
  };
  const load=async(id?:string)=>{
    const list:Bot[]=[];
    let offset=0,revision:number|undefined;
    do{
      const page=await request({method:"list",limit:128,offset,...(revision?{expected_catalog_revision:revision}:{})});
      list.push(...page.bots);revision=page.catalog_revision;offset=page.next_offset??0;
    }while(offset);
    const rows:Summary[]=(await request({method:"group_list"})).groups;
    setGroups(rows);setBots(list);await select(id??rows[0]?.group_id);setRecover("");
  };
  useEffect(()=>{if(visible)dialog.current?.showModal();else dialog.current?.close();},[visible]);
  useEffect(()=>{void run(()=>load());},[]);
  const save=(method:string,values:Record<string,unknown>)=>void run(async()=>{
    const operation_key=crypto.randomUUID();
    try{
      const receipt=await request({method,operation_key,...(group?{group_id:group.group_id,expected_revision:group.revision}:{}),...values});
      if(method==="group_rename_thread"||method==="group_new_thread")await select(receipt.result.group_id);
      else await load(receipt.result.group_id);
    }catch(e){if(!(e as {notSent?:boolean}).notSent)setRecover(operation_key);throw e;}
  });
  const names=new Map(bots.map(b=>[b.bot_ref.bot_id,b.bot.config.name]));
  const memberChat=(room:Group,t:Topic,ref:Member)=>void run(async()=>{
    let session=t.sessions[ref.bot_id];
    if(!session){
      const operation_key=crypto.randomUUID();
      try{
        const receipt=await request({method:"group_member_session",group_id:room.group_id,thread_id:t.thread_id,expected_ref:ref,expected_revision:room.revision,operation_key});
        session=receipt.result.session_id;
      }catch(e){if(!(e as {notSent?:boolean}).notSent)setRecover(operation_key);throw e;}
    }
    await open(ref.bot_id,session);close();
  });
  const chosen=members.map(id=>bots.find(b=>b.bot_ref.bot_id===id&&b.bot.status==="active")?.bot_ref);
  const dismiss=pendingSend||recover?suspend:close;
  const cannotClose=busy||!!draft&&!pendingSend;
  return <dialog ref={dialog} className="bot-create-dialog bot-groups" aria-label="管理群聊" onCancel={e=>{e.preventDefault();if(!cannotClose)dismiss();}} onKeyDown={e=>e.stopPropagation()}>
    <header><strong>管理群聊</strong><IconButton icon="close" label="关闭群聊管理" disabled={cannotClose} onClick={dismiss}/></header>
    {error&&<p role="alert">{error}</p>}
    {recover?<button disabled={busy} onClick={()=>void run(async()=>{
      const receipt=await request({method:"operation",operation_key:recover});
      const id=receipt.result?.group_id??(receipt.result?.session_id?group?.group_id:undefined);
      if(receipt.state!=="succeeded"||!id)throw Error("原操作仍待核对。");
      await load(id);
    })}>查询原操作</button>:chat&&group?<fieldset disabled={busy}>
      <div><button disabled={!!draft} onClick={()=>{setChat(undefined);setTargets([]);}}>返回群聊</button><span>{chat.title}</span><button onClick={()=>void run(()=>history(chat))}>刷新消息</button></div>
      <section aria-label="最近群消息">{messages.map(({operation_key,result})=><p key={operation_key}>{result.data}{result.targets.map(row=><small key={row.bot_id}>
        {names.get(row.bot_id)??"原成员"} {row.state==="succeeded"?"已受理":row.state==="rejected"?row.error?.message??"未发送":"待核对"}
        {row.thread_id&&row.turn_id&&<button onClick={()=>void run(()=>readReply(row))}>查看答复</button>}
        <button disabled={!!draft} onClick={()=>void run(async()=>{await open(row.bot_id,row.session_id);close();})}>打开原聊天</button>
        {reply?.target===row&&<span style={{whiteSpace:"pre-wrap",overflowWrap:"anywhere"}}>{reply.text}</span>}
      </small>)}</p>)}</section>
      <section>{chat.member_refs.map(ref=>{
        const session_id=chat.sessions[ref.bot_id],checked=targets.some(t=>t.session_id===session_id);
        return <label key={ref.bot_id}><input type="checkbox" disabled={!!pendingSend||!session_id||!group.member_refs.some(m=>m.sha256===ref.sha256)} checked={checked} onChange={()=>void run(async()=>{
          if(checked){setTargets(targets.filter(t=>t.session_id!==session_id));return;}
          const live=await request({method:"session_read",session_id,limit:1});
          if(live.state!=="ready"||live.surface!=="gui"||live.draft_available)throw Error("请先核对成员聊天的连接与草稿。");
          setTargets([...targets,{session_id,generation:live.generation}]);
        })}/>{names.get(ref.bot_id)??"原成员"}{!session_id&&"（尚未打开）"}</label>;
      })}</section>
      <textarea aria-label="群消息" readOnly={!!pendingSend} onPaste={event=>pastePromptField(event,setError)} value={draft} onChange={e=>setDraft(e.target.value)} maxLength={65536}/>
      {pendingSend&&<button onClick={()=>void run(()=>checkSend(chat))}>查询原群消息</button>}
      <div><button disabled={!draft||!!pendingSend} onClick={()=>{setDraft("");setTargets([]);}}>清空</button><button className="primary" disabled={!!pendingSend||!targets.length||!draft.trim()} onClick={()=>void run(async()=>{
        const operation_key=crypto.randomUUID();
        try{await request({method:"group_send",operation_key,group_id:group.group_id,thread_id:chat.thread_id,expected_revision:group.revision,data:draft,targets});}
        catch(e){if(!(e as {notSent?:boolean}).notSent)setPendingSend(operation_key);throw e;}
        setDraft("");setTargets([]);await history(chat);
      })}>发送给所选成员</button></div>
    </fieldset>:<fieldset disabled={busy}>
      <div><select aria-label="选择群聊" value={group?.group_id??""} onChange={e=>{const id=e.target.value;void run(()=>select(id));}}>
        <option value="">新建群聊</option>{groups.map(row=><option value={row.group_id} key={row.group_id}>{row.name}</option>)}
      </select><button onClick={()=>void run(()=>load(group?.group_id))}>刷新</button></div>
      <form onSubmit={e=>{e.preventDefault();save(group?"group_update":"group_create",{name:name.trim(),member_refs:chosen});}}>
        <input aria-label="群聊名称" placeholder="群聊名称" value={name} maxLength={100} onChange={e=>setName(e.target.value)}/>
        <strong>成员（{members.length}/32）</strong>
        <section>{bots.filter(b=>b.bot.status==="active"||members.includes(b.bot_ref.bot_id)).map(({bot_ref,bot})=>{
          const id=bot_ref.bot_id,checked=members.includes(id),original=group?.member_refs.find(m=>m.bot_id===id);
          return <label key={id}><input type="checkbox" checked={checked} disabled={!checked&&(members.length>=32||bot.status!=="active")} onChange={()=>setMembers(checked?members.filter(m=>m!==id):[...members,id])}/>{bot.config.name}{bot.status!=="active"?"（已停用）":original&&original.sha256!==bot_ref.sha256?"（配置已更新）":""}</label>;
        })}{!bots.length&&!busy&&<p>暂无可选成员</p>}</section>
        <button className="primary" disabled={!name.trim()||!members.length||chosen.some(m=>!m)}>{group?"保存群聊":"创建群聊"}</button>
      </form>
      {group&&<><strong>话题</strong>{group.threads.map(t=><div key={t.thread_id}><span><button onClick={()=>void run(()=>history(t))}>{t.title}</button><small>{t.member_refs.map(m=><button type="button" key={m.bot_id} aria-label={`打开 ${t.title} ${names.get(m.bot_id)??"原成员"}`} disabled={!t.sessions[m.bot_id]&&!group.member_refs.some(current=>current.sha256===m.sha256)} onClick={()=>memberChat(group,t,m)}>{names.get(m.bot_id)??"原成员"}</button>)}</small></span><button onClick={()=>{setTopic(t);setTitle(t.title);}}>重命名</button></div>)}
        <form onSubmit={e=>{e.preventDefault();save(topic?"group_rename_thread":"group_new_thread",{title:title.trim(),...(topic?{thread_id:topic.thread_id}:{})});}}>
          <input aria-label="话题名称" placeholder="话题名称" value={title} maxLength={100} onChange={e=>setTitle(e.target.value)}/>
          <div>{topic&&<button type="button" onClick={()=>{setTopic(undefined);setTitle("");}}>取消</button>}<button disabled={!title.trim()}>{topic?"保存名称":"新建话题"}</button></div>
        </form></>}
    </fieldset>}
  </dialog>;
}
