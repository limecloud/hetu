import React,{useEffect,useRef,useState} from "react";
import {desktop} from "./bridge.ts";
import {lookDefaults,lookLabels,nextLook,validLookSetting,type BotLookAround,type LookEvery} from "../shared/bot-look-around.ts";
import {useBotLook} from "./use-bot-look.ts";
import {registerBotSettingsGuard} from "./bot-name-inline.tsx";
import "./bot-upkeep-settings.css";
import "./bot-look-settings.css";

export function BotLookSettings({botId,setting,disabled,busy,onSave,onEditing,visible=true}:{botId:string;setting?:BotLookAround;disabled:boolean;busy:boolean;visible?:boolean;onSave(patch:Record<string,unknown>):Promise<void>;onEditing?(value:boolean):void}){
 const current=setting??lookDefaults,{state,reading,error:readError,load}=useBotLook(botId,undefined,visible);
 const [focus,setFocus]=useState(current.focus),[acting,setActing]=useState(false),[error,setError]=useState("");
 const draft=useRef(focus),saved=useRef(current.focus),pending=useRef<Promise<void>>(),flush=useRef<()=>Promise<void>>(async()=>{}),operation=useRef<string>(),live=useRef(true),running=useRef(false);
 draft.current=focus;
 useEffect(()=>{if(draft.current===saved.current)setFocus(current.focus);saved.current=current.focus;},[current.focus]);
 const change=async(patch:Partial<BotLookAround>)=>{
  if(pending.current)await pending.current;
  if(disabled||busy)throw Error("此Bot当前无法修改巡视设置。");
  const original=draft.current,value={enabled:current.enabled,every:current.every,weekdays_only:current.weekdays_only,focus:original.trim(),...patch};
  if(!validLookSetting(value)){const message="巡视重点最多 500 字，不能包含控制字符。";setError(message);throw Error(message);}
  setActing(true);setError("");const attempt=onSave({look_around:value}).then(()=>{saved.current=value.focus;if(live.current){if(draft.current===original){draft.current=value.focus;setFocus(value.focus);}void load().catch(()=>{});}}).catch(error=>{if(live.current)setError(error.message);throw error;}).finally(()=>{if(pending.current===attempt)pending.current=undefined;if(live.current&&!running.current)setActing(false);});pending.current=attempt;return attempt;
 };
 flush.current=async()=>{await pending.current;if(draft.current!==saved.current)await change({});};
 useEffect(()=>{live.current=true;const check=()=>flush.current(),release=registerBotSettingsGuard(check),close=desktop.onBeforeClose?.(check);return()=>{live.current=false;release();close?.();};},[]);
 useEffect(()=>{onEditing?.(acting||focus!==current.focus);return()=>onEditing?.(false);},[acting,focus,current.focus,onEditing]);
 const run=async(stop=false)=>{
  if(running.current||acting||busy||!stop&&disabled)return;running.current=true;setActing(true);setError("");
  try{await flush.current();if(!stop)operation.current??="look-now-"+crypto.randomUUID();await desktop.settings("bots",{method:stop?"look_stop":"look_now",bot_id:botId,...(!stop?{operation_key:operation.current}:{})});operation.current=undefined;await load();}catch(error){if(live.current)setError((error as Error).message);}finally{running.current=false;if(live.current)setActing(false);}
 };
 const locked=disabled||busy||acting,working=!!state?.active_run_id,last=state?.run,next=state?nextLook(current,state,Date.now()):undefined,id=React.useId();
 const phases:Record<string,string>={prepared:"已准备",created:"正在连接",started:"正在连接",running:"正在巡视",disconnected:"原连接中断",completed:"正在保存建议",succeeded:"已巡视",failed:"未完成",stopped:"已停止",unknown:"原结果待核对",dispatching:"正在核对"};
 return <section className="bot-upkeep-settings bot-look-settings" aria-label="巡视" aria-busy={acting}>
  <header className="bot-upkeep-header"><div><h4>巡视</h4><p>读取已连接的作品和项目，建议下一步。只读，不发布内容或修改文件。</p></div><button type="button" role="switch" aria-label="巡视" aria-checked={current.enabled} disabled={locked} onClick={()=>void change({enabled:!current.enabled}).catch(()=>{})}><span/></button></header>
  {current.enabled&&<>
   <div className="bot-upkeep-field bot-upkeep-frequency"><div className="bot-upkeep-copy"><label htmlFor={id+"-frequency"}>频率</label><p className="bot-upkeep-note">每次巡视使用所选 Codex 模型的一轮用量。</p></div><select id={id+"-frequency"} aria-label="巡视频率" value={current.every} disabled={locked} onChange={event=>void change({every:event.target.value as LookEvery}).catch(()=>{})}>{Object.entries(lookLabels).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></div>
   <div className="bot-upkeep-field bot-look-weekdays"><span className="bot-upkeep-copy"><strong>仅限工作日</strong></span><button type="button" role="switch" aria-label="仅限工作日" aria-checked={current.weekdays_only} disabled={locked} onClick={()=>void change({weekdays_only:!current.weekdays_only}).catch(()=>{})}><span/></button></div>
   <div className="bot-look-focus"><label htmlFor={id+"-focus"}>巡视重点</label><input id={id+"-focus"} aria-describedby={id+"-focus-note"} value={focus} disabled={locked} placeholder="待处理的审阅、需要核对的资料、本周要继续的事项" onChange={event=>setFocus(event.target.value)} onBlur={()=>{if(draft.current!==saved.current)void change({}).catch(()=>{});}} onKeyDown={event=>{if(event.key==="Enter"&&!event.nativeEvent.isComposing)event.currentTarget.blur();}}/><p id={id+"-focus-note"} className="bot-upkeep-note">可选。留空则留意所有等待你处理的内容。</p></div>
   <div className="bot-upkeep-field bot-upkeep-last"><div className="bot-upkeep-copy"><strong>上次巡视</strong><div className="bot-upkeep-meta">{last?<><span>{phases[last.phase]??"状态待核对"}{last.finished_ms?" "+new Date(last.finished_ms).toLocaleString():""}</span>{state?.took_ms!==null&&state?.took_ms!==undefined&&<span>{Math.max(1,Math.round(state.took_ms/60_000))} 分钟</span>}{last.result?.suggestions_count!==undefined&&<span>{last.result.suggestions_count} 条建议</span>}</>:<span>{reading?"正在读取…":state?.armed_at_ms?"尚未巡视":"首次巡视会在第一次对话的一个间隔后进行。"}</span>}</div>{next!==undefined&&<p className="bot-upkeep-note">下次巡视：{new Date(next).toLocaleString()}</p>}<p className="bot-upkeep-note">此电脑上的河图洛书需要保持运行。</p></div><button type="button" disabled={locked||working||state?.execution_allowed===false} onClick={()=>void run()}>{working?"正在巡视…":"立即巡视"}</button></div>
  </>}
  {state?.turned_off&&<p className="bot-home-error" role="alert">连续 10 次巡视失败，自动运行已停止。请关闭后重新启用。</p>}
  {state?.execution_allowed===false&&<p className="bot-upkeep-note">Bots 已关闭或当前执行模式需要确认，自动巡视暂停。</p>}
  {working&&<div className="bot-upkeep-actions"><button type="button" disabled={acting} onClick={()=>void load().catch(()=>{})}>查询原运行</button><button type="button" disabled={acting} onClick={()=>void run(true)}>停止巡视</button></div>}
  {(error||readError||last?.failure)&&<div className="bot-home-error" role="alert">{error||readError||last.failure}<button type="button" disabled={acting} onClick={()=>void load().catch(()=>{})}>重新读取</button></div>}
 </section>;
}
