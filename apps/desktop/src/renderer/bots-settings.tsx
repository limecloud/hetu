import React,{useEffect,useRef,useState} from "react";
import {Icon} from "@hetu/workbench-ui";
import type {AgentEngine} from "../agent-session-contract.ts";
import {desktop} from "./bridge.ts";
import {engineTitle} from "./agent-launch-picker.tsx";
import {BotSettingsContent} from "./bot-settings-content.tsx";
import {BotShareReceive} from "./bot-share-receive.tsx";
import {BotSharedLinks} from "./bot-shared-links.tsx";
import {ExecutionSettingsHeading} from "./computer-use-settings.tsx";
import "./execution-workspace.css";
import "./execution-settings.css";

const loadModels=(client:string)=>desktop.settings("runtime_models",{client});

export function BotsSettings({preferences,disabled,onChange,notify,onEditing}:{preferences:any;disabled:boolean;onChange(patch:Record<string,unknown>):void;notify(message:string):void;onEditing(editing:boolean):void}){
  const enabled=preferences.agent_session?.bots_enabled!==false;
  const [rows,setRows]=useState<any[]>([]),[engines,setEngines]=useState<AgentEngine[]>([]),[selected,setSelected]=useState<any>(),[loading,setLoading]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const [receiving,setReceiving]=useState(false);
  const [sharedLinks,setSharedLinks]=useState(false);
  const sequence=useRef(0),attempt=useRef<{input:Record<string,any>;signature:string}>();
  const signature=(input:Record<string,any>)=>JSON.stringify([input.expected_ref.bot_id,input.method,input.patch]);
  const load=async()=>{const ticket=++sequence.current;setLoading(true);try{
    const pending=await desktop.settings("bots",{method:"pending"});if(ticket!==sequence.current)return;
    attempt.current=pending?{input:pending,signature:signature(pending)}:undefined;
    const items:any[]=[];let offset:number|undefined,revision:number|undefined;do{const result=await desktop.settings("bots",{method:"list",limit:128,...(offset?{offset,expected_catalog_revision:revision}:{})});if(ticket!==sequence.current)return;items.push(...result.bots);revision=result.catalog_revision;offset=result.next_offset??undefined;}while(offset!==undefined);
    setRows(items);setError(pending?"原Bot配置操作结果待核对，请查询或继续原操作。":"");
  }catch(error){if(ticket===sequence.current)setError((error as Error).message);}finally{if(ticket===sequence.current)setLoading(false);}};
  useEffect(()=>{if(enabled)void load();else{++sequence.current;setLoading(false);}return()=>{++sequence.current;};},[enabled]);
  useEffect(()=>{let active=true;void desktop.settings("runtime_catalog").then(value=>{if(active)setEngines(value);}).catch(error=>{if(active)setError(error.message);});return()=>{active=false;};},[]);
  const open=async(row:any)=>{setBusy(true);try{const value=await desktop.settings("bots",{method:"get",bot_id:row.bot_ref.bot_id});setSelected({...value,work_title:row.work_title??value.work_title});setError(attempt.current?"原Bot配置操作结果待核对，请查询或继续原操作。":"");}catch(error){setError((error as Error).message);}finally{setBusy(false);}};
  const configure=async(method:string,patch?:Record<string,unknown>)=>{
    const fixed=selected,identity=JSON.stringify([fixed.bot_ref.bot_id,method,patch]);
    if(!attempt.current){const pending=await desktop.settings("bots",{method:"pending"});if(pending)attempt.current={input:pending,signature:signature(pending)};}
    if(attempt.current&&attempt.current.signature!==identity)throw Error("原配置操作结果待核对，请先查询原操作。");
    const input=attempt.current?.signature===identity?attempt.current.input:{method,expected_ref:fixed.bot_ref,...(patch?{patch}:{}),operation_key:crypto.randomUUID()};
    attempt.current={input,signature:identity};setBusy(true);setError("");
    try{let result;try{result=await desktop.settings("bots",input);}catch(error){result=await desktop.settings("bots",{method:"operation",operation_key:input.operation_key}).catch(()=>undefined);if(result?.state!=="succeeded")throw error;}
      if(result?.state==="rejected"){attempt.current=undefined;throw Error(result.error.message);}
      const value=await desktop.settings("bots",{method:"get",bot_id:fixed.bot_ref.bot_id});setSelected((current:any)=>current?.bot_ref.bot_id===fixed.bot_ref.bot_id?{...value,work_title:fixed.work_title}:current);
      setRows(current=>current.map(row=>row.bot_ref.bot_id===fixed.bot_ref.bot_id?{...row,...value}:row));
      await desktop.settings("bots",{method:"acknowledge",operation_key:input.operation_key});attempt.current=undefined;
    }catch(error){setError((error as Error).message);throw error;}finally{setBusy(false);}
  };
  const recover=async(continueOriginal=false)=>{
    const pending=attempt.current;if(!pending||busy)return;setBusy(true);setError("");
    try{
      const result=await desktop.settings("bots",continueOriginal?pending.input:{method:"operation",operation_key:pending.input.operation_key});
      if(!["succeeded","rejected"].includes(result?.state))throw Error("原配置操作仍待核对。");
      await desktop.settings("bots",{method:"acknowledge",operation_key:pending.input.operation_key});
      attempt.current=undefined;
      if(result.state==="rejected")throw Error(result.error.message);
      if(selected?.bot_ref.bot_id===pending.input.expected_ref.bot_id){const value=await desktop.settings("bots",{method:"get",bot_id:pending.input.expected_ref.bot_id});setSelected(value);}
      await load();notify("原Bot配置操作已核对，原聊天保持不变。");
    }catch(error){setError((error as Error).message);}finally{setBusy(false);}
  };
  const switchRow=(label:string,description:string,key:string,checked:boolean)=><label className="execution-settings-switch-row"><span><strong>{label}</strong><small>{description}</small></span><input type="checkbox" role="switch" className="settings-switch" aria-label={label} checked={checked} disabled={disabled||busy} onChange={event=>onChange({[key]:event.target.checked})}/></label>;
  return <div className="bots-settings" aria-busy={loading||busy}>
    <ExecutionSettingsHeading title={selected?selected.bot.config.name:"Bots"} description={selected?selected.work_title:"你的 AI 队友，围绕作品持续工作"}/>
    {sharedLinks?<BotSharedLinks local={new Map(rows.map(row=>[row.bot_ref.bot_id,row.bot.config.name]))} notify={notify}
      onBack={()=>setSharedLinks(false)} onOpen={botId=>{const row=rows.find(row=>row.bot_ref.bot_id===botId);if(row)void open(row).then(()=>setSharedLinks(false));}}/>:
      receiving?<BotShareReceive engines={engines} onBack={()=>setReceiving(false)}
      onCreated={async botId=>{const created=await desktop.settings("bots",{method:"get",bot_id:botId});setSelected(created);setReceiving(false);await load();}}/>:!selected?<>
      <div className="bots-global-switches">{switchRow("启用 bots","在此电脑上显示 bots，并允许它们接收新请求。关闭后会隐藏它们；配置、草稿和聊天仍保留在原处。","bots_enabled",enabled)}{enabled&&switchRow("开始新的主聊天前询问","在新的主聊天替换 bot 当前的对话之前进行确认","confirm_new_bot_chat",preferences.agent_session?.confirm_new_bot_chat!==false)}</div>
      {enabled&&<button type="button" disabled={busy||disabled} onClick={()=>setReceiving(true)}>从链接创建 Bot</button>}
      {enabled&&<button type="button" disabled={busy||disabled} onClick={()=>setSharedLinks(true)}>共享链接</button>}
      {enabled&&<details className="bots-computer-group" open><summary><Icon name="laptop" size={14}/><strong>本地{navigator.platform.includes("Mac")?" Mac":"电脑"}</strong><Icon name="chevron" size={14}/></summary><div><p className="bots-list-label">Bots</p>{loading&&!rows.length?<p role="status" className="execution-settings-note">正在读取 bots…</p>:!rows.length&&!error?<p className="bots-settings-empty">还没有 bots。打开会话工作面即可创建。</p>:rows.map(row=><button type="button" className="bots-settings-row" key={row.bot_ref.bot_id} disabled={busy||loading} onClick={()=>void open(row)}><span className="bot-avatar" aria-hidden>{Array.from(String(row.bot.config.name))[0]}</span><span><strong>{row.bot.config.name}</strong><small>{engineTitle(row.bot.config.execution.provider_id)}　{row.bot.status==="active"?"已启用":row.bot.status==="paused"?"已停用":"已归档"}<span>{row.work_title}</span></small></span><Icon name="chevron" size={12}/></button>)}</div></details>}
    </>:<div className="bots-settings-detail"><BotSettingsContent selected={selected} engines={engines} busy={busy||disabled} onSave={patch=>configure("update",patch)} onStatus={method=>configure(method)} onBack={()=>{setSelected(undefined);setError(attempt.current?"原Bot配置操作结果待核对，请查询或继续原操作。":"");}} notify={notify} loadModels={loadModels} onEditing={onEditing}/></div>}
    {(error||attempt.current)&&<div className={error?"execution-settings-error":"execution-settings-note"} role={error?"alert":"status"}><p>{error||"正在核对原Bot配置操作…"}</p>{attempt.current?<div><button type="button" disabled={busy||loading} onClick={()=>void recover()}>查询原配置操作</button><button type="button" disabled={busy||loading} onClick={()=>void recover(true)}>继续原配置操作</button></div>:<button type="button" disabled={busy||loading} onClick={()=>void (selected?open(selected):load())}>重新读取{selected?"配置":"Bots"}</button>}</div>}
  </div>;
}
