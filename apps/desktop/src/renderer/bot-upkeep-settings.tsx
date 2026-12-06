import React,{useEffect,useRef,useState} from "react";
import {desktop} from "./bridge.ts";
import type {BotMemoryUpkeep} from "../shared/bot-upkeep-schedule.ts";
import {registerBotSettingsGuard} from "./bot-name-inline.tsx";
import "./bot-upkeep-settings.css";

export function BotUpkeepSettings({botId,setting,disabled,busy,onSave,onReview,onEditing}:{botId:string;setting?:BotMemoryUpkeep;disabled:boolean;busy:boolean;onSave(patch:Record<string,unknown>):Promise<void>;onReview():void;onEditing?(value:boolean):void}){
 const [state,setState]=useState<any>(),[reading,setReading]=useState(false),[acting,setActing]=useState(false),[starting,setStarting]=useState(false),[error,setError]=useState("");
 const live=useRef(true),pending=useRef<Promise<void>>(),readingRequest=useRef<Promise<void>>(),ticket=useRef(0),operation=useRef<string>();
 const load=()=>{
  if(readingRequest.current)return readingRequest.current;
  const current=++ticket.current;setReading(true);
  const attempt=desktop.settings("bots",{method:"memory_upkeep_read",bot_id:botId}).then(value=>{if(live.current&&current===ticket.current){setState(value);setError("");}}).catch(error=>{if(live.current&&current===ticket.current)setError(error.message);}).finally(()=>{if(readingRequest.current===attempt)readingRequest.current=undefined;if(live.current&&current===ticket.current)setReading(false);});
  readingRequest.current=attempt;return attempt;
 };
 useEffect(()=>{live.current=true;void load();return()=>{live.current=false;ticket.current++;readingRequest.current=undefined;};},[botId]);
 useEffect(()=>desktop.onAgentSession(event=>{if(event.type==="bots/activity"&&event.bot_id===botId&&event.kind==="memory-upkeep")void load();}),[botId]);
 useEffect(()=>{if(!state?.active_run_id)return;const timer=setInterval(()=>{void load();},1500);return()=>clearInterval(timer);},[state?.active_run_id]);
 useEffect(()=>{const check=async()=>{await pending.current;};const release=registerBotSettingsGuard(check),close=desktop.onBeforeClose?.(check);return()=>{release();close?.();};},[]);
 useEffect(()=>{onEditing?.(acting);return()=>onEditing?.(false);},[acting,onEditing]);
 const change=async(patch:Partial<BotMemoryUpkeep>)=>{
  if(pending.current||busy||disabled)return;setActing(true);setError("");
  const attempt=onSave({memory_upkeep:{enabled:setting?.enabled??false,every:setting?.every??"night",...patch}}).then(()=>{if(live.current)void load();}).catch(error=>{if(live.current)setError(error.message);}).finally(()=>{pending.current=undefined;if(live.current)setActing(false);});pending.current=attempt;await attempt;
 };
 const run=async(stop=false)=>{
  if(pending.current||disabled||busy)return;ticket.current++;setActing(true);setStarting(!stop);setError("");if(!stop)operation.current??="memory-now-"+crypto.randomUUID();
  const attempt=(async()=>{try{const value=await desktop.settings("bots",{method:stop?"memory_upkeep_stop":"memory_upkeep_now",bot_id:botId,...(!stop?{operation_key:operation.current}:{})});if(live.current){ticket.current++;setState(value);setReading(false);operation.current=undefined;}}catch(error){if(live.current)setError((error as Error).message);}finally{pending.current=undefined;if(live.current){setActing(false);setStarting(false);}}})();pending.current=attempt;await attempt;
 };
 const last=state?.run,working=!!state?.active_run_id,unknown=last?.dispatches?.some((row:any)=>["unknown","dispatching"].includes(row.state)),locked=busy||acting||disabled;
 const duration=last?.finished_ms&&last.started_ms?Math.max(0,Math.round((last.finished_ms-last.started_ms)/1000)):undefined;
 const phases:Record<string,string>={prepared:"已准备",created:"正在连接",started:"正在连接",running:"正在整理",completed:"正在保存",applying:"正在保存",succeeded:"已整理",failed:"未完成",stopped:"已停止",disconnected:"连接中断",unknown:"原结果待核对",dispatching:"正在核对"};
 const frequencyId=React.useId();
 return <section className="bot-upkeep-settings" aria-label="记忆整理" aria-busy={acting}>
  <header className="bot-upkeep-header"><div><h4>记忆整理</h4><p>{setting?.enabled?setting.every==="week"?"每周凌晨 3 点后":"每夜凌晨 3 点后":"已关闭"}</p></div><button type="button" role="switch" aria-label="记忆整理" aria-checked={setting?.enabled??false} disabled={locked} onClick={()=>void change({enabled:!setting?.enabled})}><span/></button></header>
  {(!setting?.enabled||state?.turned_off)&&<p className="bot-upkeep-note">合并重复记忆，将细节整理到主题笔记。只修改 Bot 的记忆文件，保留原事实及可撤销历史。</p>}
  {state?.turned_off&&<p role="alert" className="bot-home-error">连续 10 次整理失败，自动运行已停止。{state.error} 请关闭后重新启用。</p>}
  {setting?.enabled&&<>
   <div className="bot-upkeep-field bot-upkeep-frequency"><div className="bot-upkeep-copy"><label htmlFor={frequencyId}>频率</label><p className="bot-upkeep-note">只整理启用后的新聊天；没有新聊天时不运行。电脑休眠后醒来补本次时段，每次使用所选 Codex 模型的一轮用量。</p></div><select id={frequencyId} aria-label="记忆整理频率" value={setting.every} disabled={locked} onChange={event=>void change({every:event.target.value as "night"|"week"})}><option value="night">每夜凌晨 3 点后</option><option value="week">每周凌晨 3 点后</option></select></div>
   <div className="bot-upkeep-field bot-upkeep-last"><div className="bot-upkeep-copy"><strong>上次整理</strong><div className="bot-upkeep-meta">{last?<><span>{phases[last.phase]??"状态待核对"}{last.finished_ms?" "+new Date(last.finished_ms).toLocaleString():""}</span>{duration!==undefined&&<span>{duration} 秒</span>}{last.changed_documents!==null&&last.changed_documents!==undefined&&<span>{last.changed_documents?`${last.changed_documents} 份文稿已更新`:"无需修改"}</span>}{last.result?.history_id&&<button type="button" onClick={onReview}>查看变更</button>}</>:<span>{reading?"正在读取…":"首次整理在有新聊天的夜晚进行。"}</span>}</div><p className="bot-upkeep-note">河图洛书需要在这台电脑上运行。</p></div><button type="button" disabled={locked||working||state?.execution_allowed===false} onClick={()=>void run()}>{working?"正在整理…":starting?"正在准备…":"立即整理"}</button></div>
  </>}
  {state?.execution_allowed===false&&<p className="bot-upkeep-note">Bots 已关闭或当前执行模式需要确认，自动整理暂停。</p>}
  {(last?.failure||state?.error)&&<p className="bot-home-error" role="alert">{last?.failure??state.error}</p>}
  {(working||unknown)&&<div className="bot-upkeep-actions"><button type="button" disabled={acting} onClick={()=>void load()}>查询原运行</button>{working&&<button type="button" disabled={acting} onClick={()=>void run(true)}>停止整理</button>}</div>}
  {error&&<div className="bot-home-error" role="alert">{error}<button type="button" disabled={acting} onClick={()=>void load()}>重新读取</button></div>}
 </section>;
}
