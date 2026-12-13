import React,{useLayoutEffect,useRef,useState} from "react";
import {createPortal} from "react-dom";
import {Icon} from "@hetu/workbench-ui";
import type {SessionSnapshot} from "../agent-session-contract.ts";
import {idleCompactWindowMs,type ExternalHistoryPage} from "../shared/external-session.ts";
import {externalMessageIdentity,externalToolStatus} from "../shared/external-message.ts";
import {desktop} from "./bridge.ts";
import {useSessionView} from "./session-view.tsx";
import {ExternalQuestionForm} from "./external-question-form.tsx";
import {ExternalApprovalActions} from "./external-approval-actions.tsx";
import {ExternalElicitationForm} from "./external-elicitation-form.tsx";

function IdleCompaction({due,run}:{due:number;run:()=>void}){
  const [scheduled,setScheduled]=useState(false);
  const [expired,setExpired]=useState(()=>Date.now()>due+idleCompactWindowMs);
  const action=useRef(run);
  useLayoutEffect(()=>{action.current=run;});
  useLayoutEffect(()=>{
    if(expired)return;
    const timer=setTimeout(()=>{
      setExpired(true);
      if(scheduled&&Date.now()<=due+idleCompactWindowMs&&!document.hidden)action.current();
    },Math.max(0,due+(scheduled?0:idleCompactWindowMs)-Date.now()));
    return ()=>clearTimeout(timer);
  },[scheduled,due,expired]);
  if(expired)return null;
  return <label><input type="checkbox" checked={scheduled} onChange={event=>setScheduled(event.target.checked)}/>
    本轮空闲压缩一次（可能计费）</label>;
}

/** 原协议目录与请求共用工作面；答复固定原身份、代次及请求版本。 */
export function ExternalSessionControls({snapshot,notify,settingsTarget,idle}:{snapshot:SessionSnapshot;notify(message:string):void;settingsTarget:HTMLElement|null;idle:boolean}){
  const agentSession=useSessionView();
  const value=snapshot.external;
  const [busy,setBusy]=useState(false),[history,setHistory]=useState<ExternalHistoryPage & {cursors:string[]}>();
  const historyRequest=useRef(0);
  const historyTitle=useRef<HTMLElement>(null),settingsTitle=useRef<HTMLElement>(null);
  useLayoutEffect(()=>{
    if(!history||!historyTitle.current)return;
    const panel=historyTitle.current.closest("details");
    if(panel){panel.open=true;panel.scrollTop=0;}
    historyTitle.current.focus({preventScroll:true});
    historyTitle.current.scrollIntoView({block:"nearest"});
  },[history]);
  useLayoutEffect(()=>{
    setHistory(undefined);
    return ()=>{historyRequest.current++;};
  },[snapshot.session_id,snapshot.generation,value?.history_revision,value?.capabilities?.history]);
  if(!value)return null;
  const scope=snapshot.work_ref?{work_ref:snapshot.work_ref}:{scope:"library"};
  const call=async(method:string,input:Record<string,unknown>={})=>{setBusy(true);try{return (await agentSession("external",{...scope,session_id:snapshot.session_id,generation:snapshot.generation,external_method:method,external_input:input})).result;}finally{setBusy(false);}};
  const run=(method:string,input:Record<string,unknown>={})=>{void call(method,input).catch(error=>notify(error.message));};
  const readHistory=async(cursors:string[],expectedNext?:string)=>{
    const request=++historyRequest.current;
    try{
      const result=await call("history",{history_revision:value.history_revision,cursor:cursors.at(-1)});
      if(request!==historyRequest.current)return;
      const page:ExternalHistoryPage=result.conversation?.history_page??result;
      if(!Array.isArray(page?.messages))throw Error("未收到引擎历史记录。");
      if(expectedNext!==undefined&&page.next_cursor!==expectedNext)throw Error("外部历史已变化，请重新读取。");
      setHistory({...page,cursors});
    }catch(error){
      if(request!==historyRequest.current)return;
      setHistory(undefined);settingsTitle.current?.focus();notify((error as Error).message);
    }
  };
  const messages=value.messages.filter(message=>message.channel==="reasoning"||message.plan);
  const hasSettings=!!value.configuration?.length||value.capabilities?.compact||value.capabilities?.history||!!value.context;
  const hasInteractions=!!value.approvals.length||!!value.questions?.length||!!value.elicitations?.length||!!messages.length||!!history;
  const settings=<details className="popover-menu external-session-settings"><summary ref={settingsTitle} aria-label="引擎会话设置" title="引擎会话设置"><Icon name="more" size={14}/></summary><div className="menu-panel external-session-options">
      {!!value.configuration?.length&&<div>{value.configuration.map(option=><label key={option.id}>{option.label}<select aria-label={option.label} disabled={busy||value.status!=="ready"} value={String(option.value)} onChange={event=>run("configure",{option_id:option.id,value:typeof option.value==="boolean"?event.target.value==="true":event.target.value,configuration_revision:value.configuration_revision})}>{typeof option.value==="boolean"?<><option value="true">启用</option><option value="false">关闭</option></>:(option.choices??[]).map(choice=><option key={choice.id} value={choice.id}>{choice.label}</option>)}</select></label>)}</div>}
      {value.context&&<div>上下文{value.context.estimated?"约":""} {value.context.used_tokens.toLocaleString("zh-CN")}{value.context.window_tokens?` / ${value.context.window_tokens.toLocaleString("zh-CN")}`:""} tokens</div>}
      {value.capabilities?.compact&&<button disabled={busy||value.status!=="ready"} onClick={()=>run("compact")}>压缩上下文</button>}
      {idle&&snapshot.client==="claude-code"&&value.capabilities?.compact&&value.context?.idle_compact_at&&value.outcome==="completed"&&
        value.status==="ready"&&snapshot.state==="ready"&&!snapshot.draft&&!snapshot.gui_attachments?.length&&!snapshot.queued_drafts?.length&&
        <IdleCompaction key={JSON.stringify([value.history_revision,value.model,value.effort,snapshot.draft_version])}
          due={value.context.idle_compact_at} run={()=>run("compact",{idle_compact_at:value.context?.idle_compact_at,history_revision:value.history_revision})}/>}
      {value.capabilities?.history&&<button disabled={busy||value.status!=="ready"} onClick={event=>{event.currentTarget.closest("details")?.removeAttribute("open");void readHistory([]);}}>读取历史</button>}
    </div></details>;
  return <>{hasSettings&&settingsTarget&&createPortal(settings,settingsTarget)}{hasInteractions&&<section className="external-session-controls" aria-label="引擎会话交互">
    {value.approvals.map(request=><div className="external-conversation-approval" key={JSON.stringify([snapshot.session_id,snapshot.generation,request.id])}><strong>{request.title}</strong><p>{request.detail}</p>
      <ExternalApprovalActions client={snapshot.client} busy={busy} options={request.options} answer={input=>run("approve",{approval_id:request.id,...input})}/>
    </div>)}
    {value.questions?.map(request=><ExternalQuestionForm key={JSON.stringify([snapshot.generation,request.id])} request={request} answer={answers=>call("answer",{request_id:request.id,answers})} error={notify}/>)}
    {value.elicitations?.map(request=><ExternalElicitationForm key={JSON.stringify([snapshot.generation,request.id,request.revision])} request={request} respond={response=>call("respond",{request_id:request.id,request_revision:request.revision,response})} open={()=>call("open_url",{request_id:request.id})} error={notify}/>)}
    {messages.map(message=><details key={message.id}><summary>{message.plan?"执行计划":"思考过程"}</summary>{message.plan?<ol>{message.plan.map((step,index)=><li key={index}>{step.content} <small>{step.status}</small></li>)}</ol>:<pre>{message.text}</pre>}</details>)}
    {history&&<details className="external-history" open><summary ref={historyTitle}>历史记录</summary>{history.messages.map(message=>message.presentation==="compaction"&&message.role==="system"
      ?<div key={externalMessageIdentity(message)} className="agent-chat-context-boundary" role="separator" aria-label={message.text}><span>{message.text}</span></div>
      :<pre key={externalMessageIdentity(message)}>{message.tool
        ?[message.tool.name+"（"+externalToolStatus[message.tool.status]+"）",message.tool.input,message.text,message.tool.error].filter(Boolean).join("\n")
        :message.text}</pre>)}
      {!history.messages.length&&<p>本页没有可显示的记录。</p>}
      {history.truncated&&<p>部分记录已截断。</p>}
      {history.cursors.length>0&&<button disabled={busy||value.status!=="ready"} onClick={()=>void readHistory(history.cursors.slice(0,-1),history.cursors.at(-1))}>上一页</button>}
      {history.next_cursor&&<button disabled={busy||value.status!=="ready"} onClick={()=>void readHistory([...history.cursors,history.next_cursor!])}>下一页</button>}
      <button onClick={()=>{historyRequest.current++;setHistory(undefined);settingsTitle.current?.focus();}}>收起历史</button></details>}
  </section>}</>;
}
