import React,{useState} from "react";
import type {CrewApprovalDecision} from "../shared/crew.ts";
import type {AgentRequest} from "../agent-session-contract.ts";
import {acceptsQuestionFiles,elicitationContent,enumOptions,oneTimeApprovalOption,requestKind,validateServerAnswer} from "../agent-request.ts";
import {useComposerAttachments,type AttachmentClient} from "./composer-attachments.tsx";
import type {SessionAttachment} from "../shared/session-attachments.ts";
import {desktop} from "./bridge.ts";
import {pastePromptField} from "./prompt-paste.ts";

function QuestionField({id,client,busy,update,children}:{id:string;client?:AttachmentClient;busy:boolean;update(id:string,refs:SessionAttachment[],blocked:boolean):void;children:React.ReactNode}){
 const [refs,setRefs]=useState<SessionAttachment[]>([]);
 const files=useComposerAttachments(id,refs,client,setRefs,busy,Infinity);
 React.useLayoutEffect(()=>{if(client)update(id,refs,files.blocked);},[id,refs,files.blocked,!!client]);
 return <fieldset {...files.events}>{children}{files.button}{files.list}</fieldset>;
}

export function CodexRequest({request,busy,onAnswer,notify,values:retained,onValues,onceOnly=false,detail,attachmentClient}:{request:AgentRequest;busy:boolean;onAnswer(result:unknown,decision?:CrewApprovalDecision):void;onceOnly?:boolean;detail?:string;notify(message:string):void;values?:Record<string,any>;onValues?(values:Record<string,any>):void;attachmentClient?:AttachmentClient}){
 const params=request.params as any,kind=requestKind(request);
 const [local,setValues]=useState<Record<string,any>>({}),[error,setError]=useState("");
 const values=retained??local;
 const [files,setFiles]=useState<Record<string,{refs:SessionAttachment[];blocked:boolean}>>({});
 const blocked=Object.values(files).some(row=>row.blocked);
 const answer=(result:unknown,decision?:CrewApprovalDecision)=>{try{validateServerAnswer(request,result,!!attachmentClient);setError("");onAnswer(result,decision);}catch(value){setError((value as Error).message);}};
 const change=(key:string,value:any)=>{if(onValues)onValues({...values,[key]:value});else setValues(current=>({...current,[key]:value}));};
 if(kind==="approval"){
  const fileChange=request.method==="item/fileChange/requestApproval";
  const network=params.networkApprovalContext;
  const choices=[oneTimeApprovalOption(request,false),oneTimeApprovalOption(request,true)].filter(decision=>decision&&
   !(onceOnly&&fileChange&&params.grantRoot&&decision==="accept"));
  return <section className="codex-pending" aria-label="Codex工具确认">
   <h3>{fileChange?"Codex 请求修改文件":network?"Codex 请求访问网络":params.kind==="stdin"?"Codex 请求写入终端":"Codex 请求执行命令"}</h3>
   {params.reason&&<p>{params.reason}</p>}
   {network?.host&&<p>目标 <code>{network.host}</code></p>}
   {params.cwd&&<p>工作目录 <code>{params.cwd}</code></p>}
   {params.grantRoot&&<p>会话写入范围 <code>{params.grantRoot}</code></p>}
   {params.command&&<pre>{Array.isArray(params.command)?params.command.join(" "):String(params.command)}</pre>}
   {(params.changes||detail)&&<details><summary>本次文件变化</summary><pre>{detail??JSON.stringify(params.changes,null,2)}</pre></details>}
   {params.additionalPermissions&&<details><summary>额外权限</summary><pre>{JSON.stringify(params.additionalPermissions,null,2)}</pre></details>}
   <div>{choices.map(decision=><button type="button" key={decision} disabled={busy}
    onClick={()=>answer({decision},decision==="accept"?"allow":"deny")}>{decision==="accept"?"允许本次":"拒绝"}</button>)}
   {!onceOnly&&params.availableDecisions?.includes("acceptForSession")&&<button type="button" disabled={busy}
    onClick={()=>answer({decision:"acceptForSession"})}>本会话允许</button>}</div>
   {error&&<p role="alert">{error}</p>}
  </section>;
 }
 if(kind==="questions")return <form className="codex-pending" aria-label="Codex问题" onPaste={event=>pastePromptField(event,setError)}
  onSubmit={event=>{
   event.preventDefault();if(busy||blocked)return;
   answer({answers:Object.fromEntries((params.questions??[]).map((q:any)=>{
    const refs=files[q.id]?.refs;
    return [q.id,{answers:[values[q.id]??""],...(refs?.length?{attachments:refs}:{})}];
   }))});
  }}>{(params.questions??[]).map((q:any)=><QuestionField key={q.id} id={q.id} busy={busy} client={acceptsQuestionFiles(q)?attachmentClient:undefined} update={(id,refs,blocked)=>setFiles(current=>({...current,[id]:{refs,blocked}}))}>
   <legend>{q.header||q.question}</legend>{q.header&&<p>{q.question}</p>}
   {q.options?.map((option:any)=><label key={option.label}><input type="radio" name={q.id} value={option.label} checked={values[q.id]===option.label} onChange={()=>change(q.id,option.label)} disabled={busy}/><span>{option.label}{option.description&&<small>{option.description}</small>}</span></label>)}
   {(!q.options?.length||q.isOther)&&<input type={q.isSecret?"password":"text"} aria-label={q.header||q.question} value={q.options?.some((option:any)=>option.label===values[q.id])?"":values[q.id]??""} onChange={event=>change(q.id,event.target.value)} disabled={busy} placeholder={q.isOther?"填写其他答复":undefined}/>}
  </QuestionField>)}{error&&<p role="alert">{error}</p>}<div><button type="button" disabled={busy} onClick={()=>answer({answers:{}})}>取消回答</button><button disabled={busy||blocked}>提交答复</button></div></form>;
 if(kind==="permissions")return <section className="codex-pending" aria-label="Codex权限请求"><h3>Codex 请求额外权限</h3>{params.reason&&<p>{params.reason}</p>}{params.cwd&&<p>工作目录 <code>{params.cwd}</code></p>}<pre>{JSON.stringify(params.permissions,null,2)}</pre><div><button disabled={busy} onClick={()=>answer({permissions:{},scope:"turn"},"deny")}>拒绝</button><button disabled={busy} onClick={()=>answer({permissions:params.permissions,scope:"turn"},"allow")}>仅本轮允许</button></div>{error&&<p role="alert">{error}</p>}</section>;
 if(kind==="elicitation"){
  const schema=params.requestedSchema,fields=schema?.properties??{};
  return <form className="codex-pending" aria-label="连接器请求" onSubmit={event=>{event.preventDefault();const content=elicitationContent(schema,values);answer({action:"accept",...(params.mode==="url"?{}:{content})});}}><h3>{params.serverName||"连接器"}请求答复</h3><p>{params.message}</p>{params.mode==="url"?<button type="button" onClick={()=>void desktop.agentSession("open_link",{url:params.url}).catch(value=>notify(value.message))}>打开验证页面</button>:Object.entries(fields).map(([key,field]:[string,any])=>{const selected=Object.hasOwn(values,key)?values[key]:field.default,options=enumOptions(field);return <label className="codex-form-field" key={key}><span>{field.title??key}{schema.required?.includes(key)?" *":""}</span>{field.description&&<small>{field.description}</small>}{field.type==="boolean"?<input type="checkbox" checked={!!selected} disabled={busy} onChange={event=>change(key,event.target.checked)}/>:options.length?<select multiple={field.type==="array"} aria-label={field.title??key} value={selected??(field.type==="array"?[]:"")} disabled={busy} onChange={event=>change(key,field.type==="array"?[...event.target.selectedOptions].map(option=>option.value):event.target.value)}>{field.type!=="array"&&<option value="">请选择</option>}{options.map(option=><option value={option.value} key={option.value}>{option.label}</option>)}</select>:<input aria-label={field.title??key} type={["number","integer"].includes(field.type)?"number":field.format==="email"?"email":field.format==="uri"?"url":field.format==="date"?"date":"text"} value={selected??""} required={schema.required?.includes(key)} min={field.minimum} max={field.maximum} step={field.type==="integer"?1:"any"} minLength={field.minLength} maxLength={field.maxLength??64000} disabled={busy} onChange={event=>change(key,["number","integer"].includes(field.type)&&event.target.value!==""?Number(event.target.value):event.target.value)}/>}</label>;})}{error&&<p role="alert">{error}</p>}<div><button type="button" disabled={busy} onClick={()=>answer({action:"decline"})}>拒绝</button><button type="button" disabled={busy} onClick={()=>answer({action:"cancel"})}>取消</button><button disabled={busy||(!schema&&params.mode!=="url")}>确认答复</button></div></form>;
 }
 return <section className="codex-pending" aria-label="不支持的Codex请求"><h3>当前客户端无法处理此请求</h3><p>{request.method}</p><button disabled={busy} onClick={()=>answer({unsupported:true})}>拒绝并返回引擎</button>{error&&<p role="alert">{error}</p>}</section>;
}
