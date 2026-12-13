import React,{useEffect,useId,useRef} from "react";
import {Icon,IconButton} from "@hetu/workbench-ui";
import type {AgentEngine} from "../agent-session-contract.ts";
import type {ExecutionSessionItem} from "./execution-navigation.tsx";
import type {BotConfig} from "./bot-execution-picker.tsx";
import {BotSettingsContent} from "./bot-settings-content.tsx";
import {flushBotNames} from "./bot-name-inline.tsx";
import {BotSuggestions} from "./bot-suggestions.tsx";
import {BotItemsPanel} from "./bot-items-panel.tsx";
import {BotAccessSettings} from "./bot-access-settings.tsx";
export {BotExecutionPicker} from "./bot-execution-picker.tsx";
export type {BotConfig} from "./bot-execution-picker.tsx";

export const botSessionStatus: Record<string, string> = {ready: "已连接", running: "处理中", starting: "正在连接", stopping: "正在停止", switching:"正在切换", stopped: "已停止", idle: "尚未启动", uncertain: "结果待核对", failed: "连接失败", disconnected: "连接中断"};

/** 活动只来自原聊天回读；没有执行端时不显示已连接或正常空闲。 */
export function botActivity(status:string,state:string|undefined,pending:number,name:string){
  const label=status==="paused"?"已停用":status==="archived"?"已归档":pending?"需要你答复":state==="ready"?"空闲":state?botSessionStatus[state]??"状态待核对":"尚未开始";
  const mark=status!=="active"?undefined:pending?"waiting":!state||state==="idle"?undefined:state==="running"?"working":state==="ready"?"idle":["failed","disconnected"].includes(state)?"failed":["starting","stopping","switching","stopped"].includes(state)?"stopped":"unconfirmed";
  const content=pending?{title:"需要你答复",description:"查看当前会话的原请求并继续。"}
    :status==="paused"?{title:"Bot 已停用",description:"启用后可接收新请求，原聊天和草稿保留。"}
    :status==="archived"?{title:"Bot 已归档",description:"在设置中恢复后可接收新请求，原聊天和草稿保留。"}
    :state==="running"?{title:"正在处理当前任务",description:"进展和成果会在原会话中更新。"}
    :state==="failed"||state==="disconnected"?{title:label,description:"打开原聊天查看错误并继续恢复。"}
    :state==="uncertain"?{title:"原操作待核对",description:"在原聊天核对结果，再继续操作。"}
    :state==="stopped"?{title:"聊天已停止",description:"原聊天、历史和草稿保留。"}
    :["starting","stopping","switching"].includes(state??"")?{title:label,description:"原聊天和草稿保留。"}
    :state&&!["ready","idle"].includes(state)?{title:"状态待核对",description:"打开原聊天查看当前状态。"}
    :{title:"还没有事项",description:`当 ${name} 为你接手任务时，会在这里显示它正在做什么，以及需要你做什么。`};
  return {label,mark,...content};
}

import type {ActivityItemRequest} from "../shared/activity-inbox.ts";
import type {BotRunNoticeDetails} from "../shared/bot-notifications.ts";

export function BotInspector({selected, session, sessions, engines, view, onView, onClose, onOpenSession, onSave, onStatus, requests, onRequest, busy, notify,onPlaceDraft,visible=true,activityItem,registerItemFlush,runNotice,accessRequest}: {
  registerItemFlush?(flush?:()=>Promise<void>):void;
  activityItem?: ActivityItemRequest;
  runNotice?: BotRunNoticeDetails;
  accessRequest?: string;
  selected: any; session?: any; sessions: (ExecutionSessionItem & {state?: string; surface?: string})[]; engines: AgentEngine[];
  view: "home" | "history" | "settings"; onView(view: "home" | "history" | "settings"): void; onClose(): void;
  onOpenSession(id: string): Promise<void>; onSave(patch: Record<string, unknown>): Promise<void>;
  onStatus(method: "pause" | "resume" | "archive" | "restore"): Promise<void>;
  requests: any[]; onRequest(item: any): void; busy: boolean; notify(message: string): void;
  visible?:boolean;onPlaceDraft?(id:string,ask:string,key:string):Promise<void>;
}) {
  const config: BotConfig | undefined = selected?.bot.config;
  const activity=botActivity(selected?.bot.status,session?.state,requests.length+Number(session?.terminal_waiting===true),config?.name??"Bot");
  const id=useId();
  const noticeHeading=useRef<HTMLHeadingElement>(null);
  useEffect(()=>{if(visible&&runNotice)noticeHeading.current?.focus();},[visible,runNotice]);
  const move=(target:"home"|"history"|"settings")=>{if(busy)return;void flushBotNames().then(()=>onView(target)).catch(error=>notify(error.message));};
  const close=()=>{if(busy)return;void flushBotNames().then(onClose).catch(error=>notify(error.message));};
  return <aside className="bot-inspector" aria-label="Bot 详情" onKeyDown={event=>{if(event.key==="Escape"&&!event.defaultPrevented&&!event.nativeEvent.isComposing&&view==="settings"){event.preventDefault();event.stopPropagation();move("home");}}}>
    <header className="bot-inspector-toolbar"><div role="tablist" aria-label="Bot 详情页面" onKeyDown={event=>{if(event.nativeEvent.isComposing||!["ArrowLeft","ArrowRight","Home","End"].includes(event.key))return;event.preventDefault();const items=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')],index=items.indexOf(event.target as HTMLButtonElement);items[event.key==="Home"?0:event.key==="End"?items.length-1:(index+(event.key==="ArrowRight"?1:-1)+items.length)%items.length]?.focus();}}>{(["home","history"] as const).map(tab=><button type="button" role="tab" disabled={busy} id={id+"-"+tab} aria-controls={id+"-body"} tabIndex={(view==="history"?"history":"home")===tab?0:-1} aria-selected={(view==="history"?"history":"home")===tab} key={tab} onClick={()=>move(tab)}><Icon name={tab==="home"?"house":"comment"} size={14}/>{tab==="home"?"主页":"聊天"}</button>)}</div><span/><IconButton icon="inspector" label="关闭 Bot 详情" disabled={busy} onClick={close}/></header>
    {config && <div className="bot-inspector-body" id={id+"-body"} role="tabpanel" aria-labelledby={id+"-"+(view==="history"?"history":"home")}>
      {runNotice && <section className="bot-upkeep-settings" aria-label="后台运行" data-run-id={runNotice.run_id} onKeyDown={event=>{
        if(event.key==="Escape"&&!event.nativeEvent.isComposing){event.stopPropagation();move("home");}
      }}>
        <button type="button" onClick={()=>move("home")} aria-label="返回 Bot 主页"><Icon name="chevron" size={12}/>返回</button>
        <div className="bot-upkeep-field"><div className="bot-upkeep-copy">
          <h4 ref={noticeHeading} tabIndex={-1}>{runNotice.kind==="look-around"?"巡视":"记忆整理"}{runNotice.notice==="turned_off"?"已自动停用":"未能完成"}</h4>
          <time dateTime={new Date(runNotice.finished_ms).toISOString()}>{new Date(runNotice.finished_ms).toLocaleString()}</time>
          {runNotice.failure&&<p className="bot-upkeep-note">{runNotice.failure}</p>}
        </div></div>
      </section>}
      {accessRequest && <section aria-label="原访问申请" onKeyDown={event=>{
        if(event.key==="Escape"&&!event.nativeEvent.isComposing){event.stopPropagation();move("home");}
      }}>
        <button type="button" onClick={()=>move("home")}>返回 Bot 主页</button>
        <BotAccessSettings key={accessRequest} botId={selected.bot_ref.bot_id} focusedRequest={accessRequest} active={selected.bot.status==="active"}/>
      </section>}
      {!runNotice && !accessRequest && view === "home" && <>
        <div className="bot-profile"><span className="bot-profile-avatar" aria-hidden><span className="bot-avatar">{Array.from(config.name)[0]}</span>{activity.mark&&<span className="bot-activity-mark" data-state={activity.mark}>{activity.mark==="waiting"?<Icon name="message-circle-question" size={10}/>:activity.mark==="unconfirmed"?<Icon name="circle-dashed" size={10}/>:<span className="bot-state-dot"/>}</span>}</span><div><h3>{config.name}</h3><p role="status" aria-label="Bot 当前状态" title={activity.label}>{activity.label}</p></div><IconButton icon="settings" label="Bot 设置" onClick={() => move("settings")}/><details className="popover-menu"><summary aria-label="Bot 操作" title="Bot 操作"><Icon name="more" size={16}/></summary><div className="menu-panel"><button disabled={busy} onClick={event=>{event.currentTarget.closest("details")!.open=false;void onStatus(selected.bot.status==="archived"?"restore":selected.bot.status==="active"?"pause":"resume").catch(error=>notify(error.message));}}>{selected.bot.status==="archived"?"恢复 Bot":selected.bot.status==="active"?"暂停 Bot":"启用 Bot"}</button><button onClick={event=>{event.currentTarget.closest("details")!.open=false;move("settings");}}>管理 Bot…</button></div></details></div>
        {activity.title!=="还没有事项"&&<section className="bot-home-status" aria-label="Bot 当前事项"><Icon name={requests.length ? "shield" : activity.mark==="failed"||activity.mark==="waiting"?"info":"list-checks"} size={20}/><h4>{activity.title}</h4><p>{activity.description}</p></section>}
        {requests.map(item => <button className="bot-home-request" key={item.id} onClick={() => onRequest(item)}><Icon name="shield" size={14}/><span>{item.title ?? "查看待答请求"}</span><Icon name="chevron" size={12}/></button>)}
        <BotItemsPanel registerFlush={registerItemFlush} activityItem={activityItem} key={selected.bot_ref.bot_id+"-items"} botId={selected.bot_ref.bot_id} visible={visible} busy={busy} sessions={sessions} currentSessionId={session?.session_id} onOpenSession={onOpenSession}/>
        {config.execution.provider_id==="codex"&&<BotSuggestions visible={visible} key={selected.bot_ref.bot_id} botId={selected.bot_ref.bot_id} revision={selected.bot_ref.sha256} busy={busy} onPlaceDraft={onPlaceDraft}/>}
      </>}
      {view === "history" && <><h3 className="bot-pane-title">聊天</h3>{sessions.map(item => <button key={item.session_id} className="bot-history-row" aria-current={session?.session_id === item.session_id ? "true" : undefined} disabled={busy} onClick={() => void onOpenSession(item.session_id).catch(error => notify(error.message))}><Icon name={item.surface === "tui" ? "terminal" : "comment"} size={14}/><span><strong>{item.title}</strong><small>{botSessionStatus[item.state ?? ""] ?? item.state}</small></span><Icon name="chevron" size={12}/></button>)}{!sessions.length && <p className="bot-pane-empty">还没有聊天。</p>}</>}
      {view === "settings" && <BotSettingsContent visible={visible} selected={selected} engines={engines} busy={busy} onSave={onSave} onStatus={onStatus} onBack={()=>move("home")} backLabel="返回 Bot 主页" notify={notify}/>}
    </div>}
  </aside>;
}
