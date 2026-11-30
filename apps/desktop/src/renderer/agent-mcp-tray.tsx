import React,{useCallback,useEffect,useRef,useState} from "react";
import {Icon} from "@hetu/workbench-ui";
import {desktop} from "./bridge.ts";
import {mcpIdentityKey,managedMcpServer,type AgentMcpChange,type AgentMcpClient,type AgentMcpReceipt,type AgentMcpResult,type AgentMcpServer,type AgentMcpLogin} from "../shared/agent-mcp.ts";
import "./agent-mcp-tray.css";

const statusText={pending:"连接中",connected:"已连接","needs-auth":"需要登录",failed:"连接失败",disabled:"已停用","not-started":"未启动"};
const unresolved=(receipt?:AgentMcpReceipt)=>!!receipt&&["prepared","written","unknown"].includes(receipt.state);
type ActionFailure={identity?:string;message:string};
const receiptFailure=(receipt?:AgentMcpReceipt):ActionFailure|undefined=>receipt&&(receipt.state==="rejected"||receipt.completion==="failed")?{identity:receipt.server?mcpIdentityKey(receipt.server):undefined,message:receipt.error??"MCP操作未执行。"}:undefined;

/** 只在可见面板内读取，关闭面板不会销毁原会话或重新派发尚未核对的操作。 */
export function AgentMcpTray({client,refreshKey,disabled,onClose}:{client:AgentMcpClient;refreshKey:string;disabled:boolean;onClose():void}){
 const [result,setResult]=useState<AgentMcpResult>(),[error,setError]=useState(""),[failure,setFailure]=useState<ActionFailure>(),[reading,setReading]=useState(false),[pending,setPending]=useState<AgentMcpChange>(),[receipt,setReceipt]=useState<AgentMcpReceipt>(),[signIn,setSignIn]=useState<{key:string;server:AgentMcpServer;login:AgentMcpLogin}>();
 const current=useRef(client);current.current=client;
 const mounted=useRef(true),readingRef=useRef(false),readAgain=useRef(false),busy=useRef(false),actions=useRef(0),recoveredLogin=useRef<string>();
 useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
 const read=useCallback(async()=>{
  if(readingRef.current){readAgain.current=true;return;}
  readingRef.current=true;if(mounted.current)setReading(true);
  try{do{
   readAgain.current=false;const version=actions.current;
   try{const next=await current.current.read();if(mounted.current&&actions.current===version){setResult(next);setError("");setReceipt(next.operation);setFailure(current=>current??receiptFailure(next.operation));if(next.operation?.completion!=="pending")setSignIn(undefined);}}
   catch(failure){if(mounted.current&&actions.current===version)setError((failure as Error).message);}
  }while(readAgain.current&&mounted.current);}finally{readingRef.current=false;if(mounted.current)setReading(false);}
 },[]);
 useEffect(()=>{void read();},[read,refreshKey]);
 const connecting=result?.servers.some(row=>row.status==="pending")??false,waiting=receipt?.action==="sign_in"&&receipt.completion==="pending"?receipt.operation_key:"";
 useEffect(()=>{
  if(!connecting&&!waiting)return;
  const started=Date.now();let delay=2000,timer:ReturnType<typeof setTimeout>;
  const tick=()=>{if(!mounted.current||Date.now()-started>=300000)return;if(!busy.current)void read();delay=Math.min(15000,delay*1.5);timer=setTimeout(tick,delay);};
  timer=setTimeout(tick,delay);return()=>clearTimeout(timer);
 },[connecting,waiting,read]);
 // 重开原面板可以查看原登录，只有明确点击登录才自动打开浏览器。
 useEffect(()=>{
  if(!waiting||recoveredLogin.current===waiting||!result)return;
  const server=result.servers.find(row=>receipt?.server&&mcpIdentityKey(row)===mcpIdentityKey(receipt.server!));if(!server)return;
  recoveredLogin.current=waiting;let active=true;
  void current.current.login(waiting).then(login=>{if(active&&mounted.current&&login.status==="pending")setSignIn({key:waiting,server,login});}).catch(()=>{});
  return()=>{active=false;};
 },[waiting,result,receipt?.server]);
 const openUrl=async(login:AgentMcpLogin)=>{if(mounted.current&&login.status==="pending"&&login.url)await desktop.agentSession("open_link",{url:login.url});};
 const run=async(change:AgentMcpChange)=>{
  if(busy.current||disabled||unresolved(receipt)||waiting)return;
  busy.current=true;actions.current++;setPending(change);setError("");setFailure(undefined);const key=crypto.randomUUID(),owner=current.current;
  try{
   const value=await owner.act({...change,generation:result!.generation,operation_key:key});if(!mounted.current)return;setReceipt(value);
   if(value.state==="accepted"&&change.action==="sign_in"&&value.completion==="pending"){
    recoveredLogin.current=key;const login=await owner.login(key);if(!mounted.current)return;
    const server=result!.servers.find(row=>mcpIdentityKey(row)===mcpIdentityKey(change))!;setSignIn({key,server,login});await openUrl(login);
   }
   setFailure(receiptFailure(value));
  }catch(failure){
   if(!mounted.current)return;setFailure({identity:mcpIdentityKey(change),message:(failure as Error).message});
   try{const original=await owner.recover(key);if(mounted.current&&original.state!=="not_found"){setReceipt(original);if(original.state==="accepted"&&original.completion==="completed")setFailure(undefined);else if(receiptFailure(original))setFailure(receiptFailure(original));}}catch{}
  }finally{busy.current=false;actions.current++;if(mounted.current){setPending(undefined);void read();}}
 };
 const recover=async()=>{
  if(!receipt||busy.current)return;busy.current=true;actions.current++;setReading(true);
  try{const original=await current.current.recover(receipt.operation_key);if(mounted.current){setReceipt(original);setFailure(receiptFailure(original)??(unresolved(original)?{identity:original.server?mcpIdentityKey(original.server):undefined,message:"原操作结果仍待核对，没有再次派发。"}:undefined));}}
  catch(failure){if(mounted.current)setFailure({identity:receipt.server?mcpIdentityKey(receipt.server):undefined,message:(failure as Error).message});}
  finally{busy.current=false;actions.current++;if(mounted.current){setReading(false);void read();}}
 };
 const connected=result?.servers.filter(row=>row.status==="connected").length??0;
 const managed=result?.servers.filter(managedMcpServer)??[],others=result?.servers.filter(row=>!managed.includes(row))??[],ordered=[...managed,...others];
 const warnings=result?.servers.filter(row=>["failed","needs-auth"].includes(row.status)).length??0;
 const summary=!result?reading?"读取中":"":result.status==="unsupported"?"当前引擎版本不支持管理":!result.servers.length?"当前会话未配置服务器":`${connected} 项已连接${warnings?` ${warnings} 项待处理`:""}`;
 const blocked=disabled||!!pending||unresolved(receipt)||!!waiting;
 return <section className="agent-mcp-tray" aria-label="MCP服务器" data-chat-keyboard-owner onKeyDown={event=>{if(event.key==="Escape"&&!event.defaultPrevented&&!event.nativeEvent.isComposing){event.preventDefault();event.stopPropagation();onClose();}}}>
  <header><strong>MCP服务器</strong><span role="status" aria-live="polite">{summary}</span>{error&&!result&&<button type="button" disabled={reading} onClick={()=>void read()}>重试</button>}<button type="button" className="icon-button" aria-label="关闭MCP面板" title="关闭" onClick={onClose}><Icon name="close" size={14}/></button></header>
  {!!result?.servers.length&&<ul aria-label="MCP服务器列表" data-managed={managed.length>0}>{ordered.map((server,index)=>{
   const id=mcpIdentityKey(server),own=pending&&mcpIdentityKey(pending)===id,login=signIn&&mcpIdentityKey(signIn.server)===id?signIn:undefined;
   const line=login?"等待浏览器登录":server.status==="connected"&&server.tool_count!==null?`${server.tool_count} 项工具`:statusText[server.status];
   return <li key={id}>{managed.length>0&&(index===0||index===managed.length)&&<p className="agent-mcp-group">{index===0?"河图洛书":"其他服务器"}</p>}<div className="agent-mcp-row" data-status={server.status} data-environment={server.environment_id??""}>
    <span className="agent-mcp-dot" aria-hidden="true"/><strong title={server.name}>{server.name}</strong><span className="agent-mcp-status" title={line}>{line}</span>
    {server.environment_id!==null&&ordered.some(other=>other!==server&&other.name===server.name)&&<span className="agent-mcp-environment" title={server.environment_id}>{server.environment_id}</span>}
    {login?<><button type="button" disabled={!login.login.url} onClick={()=>void openUrl(login.login).catch(failure=>setError(failure.message))}>再次打开</button><button type="button" onClick={()=>setSignIn(undefined)}>收起</button></>:server.can_sign_in&&server.status==="needs-auth"?<button type="button" disabled={blocked} onClick={()=>void run({action:"sign_in",name:server.name,environment_id:server.environment_id})}>{own?"登录中":"登录"}</button>:server.can_reconnect?<button type="button" disabled={blocked} title="重新连接当前执行端的MCP服务器" onClick={()=>void run({action:"reconnect",name:server.name,environment_id:server.environment_id})}>{own?"重连中":"重连"}</button>:null}
    {server.can_toggle&&!login&&<button type="button" className="agent-mcp-switch" role="switch" aria-checked={own&&pending.action==="toggle"?pending.enabled:server.status!=="disabled"} aria-label={`使用 ${server.name}`} disabled={blocked} onClick={()=>void run({action:"toggle",name:server.name,environment_id:server.environment_id,enabled:server.status==="disabled",expected_config_version:server.config_version!})}><span/></button>}
   </div>{failure?.identity===id&&<p className="agent-mcp-failure" role="alert">{failure.message}</p>}</li>;
  })}</ul>}
  {failure&&!ordered.some(server=>mcpIdentityKey(server)===failure.identity)&&<p role="alert">{failure.message}</p>}
  {error&&<p role="alert">{error}{result&&!unresolved(receipt)&&<button type="button" disabled={reading} onClick={()=>void read()}>重新读取</button>}</p>}
  {unresolved(receipt)&&<p role="status">原MCP操作结果待核对<button type="button" disabled={reading||!!pending} onClick={()=>void recover()}>核对原操作</button></p>}
 </section>;
}
