import React,{useEffect,useId,useLayoutEffect,useRef,useState} from "react";
import {Icon,IconButton} from "@hetu/workbench-ui";
import type {AgentEngine,AgentModel} from "../agent-session-contract.ts";
import {BotExecutionPicker,type BotConfig} from "./bot-execution-picker.tsx";
import {BotResourceSettings} from "./bot-resource-settings.tsx";
import type {BotResourceKind} from "../shared/bot-resources.ts";
import {engineTitle} from "./agent-launch-picker.tsx";
import {AgentProviderIcon} from "./agent-provider-icons.tsx";
import {BotNameInline,flushBotNames} from "./bot-name-inline.tsx";
import {BotPermissionSettings,botPermissionLabel,botPermissionIcon} from "./bot-permission-settings.tsx";
import {botNotificationFields,defaultBotNotifications} from "../shared/bot-notifications.ts";
import {BotHomeDocument} from "./bot-home-document.tsx";
import {BotMemorySettings} from "./bot-memory-settings.tsx";
import {BotUpkeepSettings} from "./bot-upkeep-settings.tsx";
import {BotComputerSettings} from "./bot-computer-settings.tsx";
import {BotAccessSettings} from "./bot-access-settings.tsx";
import {BotSharePreviewPage} from "./bot-share-preview.tsx";
import {BotLookSettings} from "./bot-look-settings.tsx";
import {lookDefaults} from "../shared/bot-look-around.ts";

function scrollContainer(root:HTMLElement|null):HTMLElement|null{
  for(let node=root?.parentElement;node;node=node.parentElement)if(["auto","scroll"].includes(getComputedStyle(node).overflowY))return node;
  return document.scrollingElement as HTMLElement|null;
}

export function BotSettingsContent({selected,engines,busy,onSave,onStatus,onBack,notify,loadModels,onEditing,backLabel="返回 Bots",visible=true}:{
  selected:any;engines:AgentEngine[];busy:boolean;onSave(patch:Record<string,unknown>):Promise<void>;
  onStatus(method:"pause"|"resume"|"archive"|"restore"):Promise<void>;onBack():void;notify(message:string):void;
  loadModels?(client:string):Promise<AgentModel[]>;onEditing?(editing:boolean):void;backLabel?:string;visible?:boolean;
}){
  const config:BotConfig=selected.bot.config;
  const notifications = config.notifications ?? defaultBotNotifications;
  const notificationHeading = useId();
  const look=config.look_around??lookDefaults;
  const [field,setField]=useState<"purpose"|"permissions"|"agent"|"computer"|"soul"|"memory"|"upkeep"|"look"|"access"|"share"|BotResourceKind>(),[text,setText]=useState(""),[error,setError]=useState("");
  const [afterName,setAfterName]=useState<HTMLButtonElement>();
  const leavingName=useRef(false);
  const [counts,setCounts]=useState<Partial<Record<BotResourceKind,number>>>({});
  const root=useRef<HTMLDivElement>(null),returnField=useRef<"purpose"|"permissions"|"agent"|"computer"|"soul"|"memory"|"upkeep"|"look"|"access"|"share"|BotResourceKind>();
  const rootScroll=useRef(0);
  const [reviewing,setReviewing]=useState(false);useEffect(()=>setReviewing(false),[field,selected.bot_ref.bot_id]);
  useEffect(()=>{setField(undefined);setError("");setCounts({});},[selected.bot_ref.bot_id]);
  useEffect(()=>setCounts({}),[selected.bot_ref.sha256]);
  useEffect(()=>{if(!["permissions","soul","memory","upkeep","look"].includes(field??""))onEditing?.(field==="purpose");return()=>{if(!["permissions","soul","memory","upkeep","look"].includes(field??""))onEditing?.(false);};},[field,onEditing]);
  useLayoutEffect(()=>{
    const scroller=scrollContainer(root.current),active=document.activeElement,canFocus=!active||active===document.body||root.current?.contains(active);
    if(field){if(scroller)scroller.scrollTop=0;if(canFocus&&["agent","tools","skills","upkeep","computer","look","access","share"].includes(field))root.current?.querySelector<HTMLElement>(".bot-settings-screen")?.focus({preventScroll:true});}
    else if(returnField.current){if(scroller)scroller.scrollTop=rootScroll.current;if(canFocus)root.current?.querySelector<HTMLButtonElement>('[data-bot-field="'+returnField.current+'"]')?.focus({preventScroll:true});returnField.current=undefined;}
  },[field]);
  useLayoutEffect(()=>{if(!afterName||busy||root.current?.querySelector(".bot-name-field"))return;setAfterName(undefined);leavingName.current=false;if(afterName.isConnected&&!afterName.disabled)afterName.click();},[afterName,busy]);
  const open=(key:NonNullable<typeof field>)=>{rootScroll.current=scrollContainer(root.current)?.scrollTop??0;returnField.current=key;setField(key);};
  const edit=(key:"purpose")=>{setText(config[key]);open(key);setError("");};
  const back=()=>{void flushBotNames().then(onBack).catch(error=>notify((error as Error).message));};
  const leaveField=()=>{void flushBotNames().then(()=>setField(undefined)).catch(error=>notify((error as Error).message));};
  const save=async()=>{try{await onSave({purpose:text});setField(undefined);setError("");}catch(error){setError((error as Error).message);}};
  return <div ref={root} className="bot-settings-content" data-chat-keyboard-owner onPointerDownCapture={event=>{if(event.button===0&&root.current?.querySelector(".bot-name-field")&&(event.target as Element).closest("button:not(.bot-name-button)"))event.preventDefault();}} onClickCapture={event=>{
    const target=(event.target as Element).closest<HTMLButtonElement>("button");
    if(!target||!root.current?.contains(target)||target.closest(".bot-name-inline")||!root.current.querySelector(".bot-name-field"))return;
    event.preventDefault();event.stopPropagation();if(leavingName.current)return;leavingName.current=true;
    void flushBotNames().then(()=>setAfterName(target)).catch(error=>{leavingName.current=false;notify(error.message);});
  }} onKeyDown={event=>{if(event.nativeEvent.isComposing||event.nativeEvent.keyCode===229)return;if(event.key==="Escape"&&!event.defaultPrevented&&!busy){event.preventDefault();event.stopPropagation();if(field)leaveField();else back();}}}>
    <nav className="bot-settings-path" aria-label="Bot 设置路径"><IconButton icon="back" label={field?"返回 Bot 设置":backLabel} disabled={busy} onClick={()=>field?leaveField():back()}/><button type="button" className="bot-settings-crumb" disabled={busy} onClick={back}>{config.name}</button><span aria-hidden>/</span>{field?<><button type="button" className="bot-settings-crumb bot-settings-root-crumb" disabled={busy} onClick={leaveField}>设置</button><span className="bot-settings-root-crumb" aria-hidden>/</span><strong aria-current="page">{({agent:"智能体",permissions:"权限",purpose:"身份",tools:"工具",skills:"技能",soul:"灵魂",memory:"记忆",upkeep:"记忆整理",computer:"电脑",look:"巡视",access:"连接器与访问",share:"分享"})[field]}</strong></>:<strong aria-current="page">设置</strong>}</nav>
    <div className="bot-settings-screen" tabIndex={-1}>
    {field==="share"?<BotSharePreviewPage key={selected.bot_ref.bot_id} reference={selected.bot_ref}/>:field==="access"?<BotAccessSettings key={selected.bot_ref.bot_id} botId={selected.bot_ref.bot_id} active={selected.bot.status==="active"}/>:field==="look"?<BotLookSettings visible={visible} key={selected.bot_ref.bot_id} botId={selected.bot_ref.bot_id} setting={config.look_around} disabled={selected.bot.status!=="active"||config.execution.provider_id!=="codex"} busy={busy} onSave={onSave} onEditing={onEditing}/>:field==="computer"?<BotComputerSettings key={selected.bot_ref.bot_id} botId={selected.bot_ref.bot_id} revision={selected.bot_ref.sha256??String(selected.bot_ref.revision)} notify={notify}/>:field==="upkeep"?(reviewing?<BotMemorySettings key={selected.bot_ref.bot_id+"-review"} botId={selected.bot_ref.bot_id} revision={selected.bot_ref.sha256??String(selected.bot_ref.revision)} initialTab="history" onBack={()=>setReviewing(false)} onEditing={onEditing}/>:<BotUpkeepSettings key={selected.bot_ref.bot_id} botId={selected.bot_ref.bot_id} setting={config.memory_upkeep} disabled={selected.bot.status!=="active"||config.execution.provider_id!=="codex"} busy={busy} onSave={onSave} onEditing={onEditing} onReview={()=>setReviewing(true)}/>):field==="soul"?<BotHomeDocument key={selected.bot_ref.bot_id} botId={selected.bot_ref.bot_id} path="SOUL.md" revision={selected.bot_ref.sha256??String(selected.bot_ref.revision)} onEditing={onEditing}/>:field==="memory"?<BotMemorySettings key={selected.bot_ref.bot_id} botId={selected.bot_ref.bot_id} revision={selected.bot_ref.sha256??String(selected.bot_ref.revision)} onEditing={onEditing}/>:field==="agent"?<section className="bot-inset-group bot-agent-settings" aria-label="Bot 智能体"><h4>智能体</h4><p>用于新的聊天；原聊天保留当前模型和运行方式。</p><BotExecutionPicker config={config} engines={engines} disabled={busy||selected.bot.status==="archived"} onSave={onSave} notify={notify} loadModels={loadModels}/></section>:field==="tools"||field==="skills"?<BotResourceSettings botId={selected.bot_ref.bot_id} revision={selected.bot_ref.sha256??String(selected.bot_ref.revision)} kind={field} onCount={(kind,total)=>setCounts(current=>({...current,[kind]:total}))}/>:field==="permissions"?<BotPermissionSettings client={config.execution.provider_id} value={config.permission_mode} disabled={selected.bot.status==="archived"} busy={busy} onSave={onSave} onEditing={onEditing}/>:field?<form className="bot-field-editor" onSubmit={event=>{event.preventDefault();void save();}}><label>身份<textarea autoFocus aria-label="Bot 身份" maxLength={8000} rows={8} value={text} onChange={event=>setText(event.target.value)}/></label>{error&&<p role="alert">{error}</p>}<p>原聊天保留固定身份，新聊天使用更新后的配置。</p><footer><button type="button" disabled={busy} onClick={()=>setField(undefined)}>取消</button><button className="primary" disabled={busy||!text.trim()||text===config.purpose}>{busy?"正在保存…":"保存"}</button></footer></form>:<>
      <div className="bot-settings-profile"><span className="bot-avatar" aria-hidden>{Array.from(config.name)[0]}</span><BotNameInline key={selected.bot_ref.bot_id} name={config.name} disabled={busy||selected.bot.status==="archived"} onSave={name=>onSave({name})} notify={notify}/></div>
      {selected.shared_from?.source && <details className="bot-inset-group"><summary>来自 Bot 分享</summary>
        <time dateTime={new Date(selected.shared_from.source.published_at).toISOString()}>{new Date(selected.shared_from.source.published_at).toLocaleDateString()}</time>
        {selected.shared_from.note && <p>{selected.shared_from.note}</p>}
      </details>}
      <section className="bot-inset-group"><h4>智能体</h4><button type="button" className="bot-setting-row" data-bot-field="agent" disabled={busy} onClick={()=>open("agent")}><span className="bot-setting-icon" aria-hidden><AgentProviderIcon client={config.execution.provider_id} size={14}/></span><strong>智能体</strong><span>{engineTitle(config.execution.provider_id)}</span><Icon name="chevron" size={12}/></button><button type="button" className="bot-setting-row" data-bot-field="permissions" disabled={busy} onClick={()=>open("permissions")}><span className="bot-setting-icon" aria-hidden><Icon name={botPermissionIcon(config.permission_mode)} size={14}/></span><strong>权限</strong><span>{botPermissionLabel(config.permission_mode)}</span><Icon name="chevron" size={12}/></button><button type="button" className="bot-setting-row" data-bot-field="computer" disabled={busy} onClick={()=>open("computer")}><span className="bot-setting-icon" aria-hidden><Icon name="laptop" size={14}/></span><strong>电脑</strong><span>本地{navigator.platform.includes("Mac")?" Mac":"电脑"}</span><Icon name="chevron" size={12}/></button><div className="bot-setting-row"><span className="bot-setting-icon" aria-hidden><Icon name="check" size={14}/></span><strong>已启用</strong><button type="button" role="switch" aria-label="已启用" aria-checked={selected.bot.status==="active"} disabled={busy||selected.bot.status==="archived"} onClick={()=>void onStatus(selected.bot.status==="active"?"pause":"resume").catch(error=>notify(error.message))}><span/></button></div></section>
      <section className="bot-inset-group"><h4>身份</h4><button className="bot-setting-row bot-purpose-row" data-bot-field="purpose" disabled={busy||selected.bot.status==="archived"} onClick={()=>edit("purpose")}><span className="bot-setting-icon" aria-hidden><Icon name="file" size={14}/></span><span>{config.purpose}</span><Icon name="chevron" size={12}/></button></section>
      <section className="bot-inset-group"><h4>灵魂与记忆</h4>{(["soul","memory"]as const).map(kind=><button key={kind} type="button" className="bot-setting-row" data-bot-field={kind} disabled={busy} onClick={()=>open(kind)}><span className="bot-setting-icon" aria-hidden><Icon name={kind==="soul"?"smile":"brain"} size={14}/></span><strong>{kind==="soul"?"灵魂":"记忆"}</strong><Icon name="chevron" size={12}/></button>)}</section>
      <section className="bot-inset-group" aria-labelledby={notificationHeading}>
        <h4 id={notificationHeading}>通知</h4>
        {[{ key: "muted", label: "静音", detail: "暂停此 Bot 的提醒。" } as const, ...botNotificationFields].map(({key,label,detail}) => (
          <div className="bot-setting-row bot-notification-row" key={key}>
            <div><strong>{label}</strong><small>{detail}</small></div>
            <button type="button" role="switch" aria-label={label} aria-checked={!!notifications[key]}
              disabled={busy || selected.bot.status === "archived"}
              onClick={() => void onSave({ notifications: { ...notifications, [key]: !notifications[key] } }).catch(error => notify(error.message))}>
              <span/>
            </button>
          </div>
        ))}
      </section>
      {config.execution.provider_id==="codex"&&<section className="bot-inset-group"><h4>计划</h4><div className="bot-setting-row bot-upkeep-row"><button type="button" data-bot-field="look" disabled={busy} onClick={()=>open("look")}><span className="bot-setting-icon" aria-hidden><Icon name="eye" size={14}/></span><strong>巡视</strong><Icon name="chevron" size={12}/></button><button type="button" role="switch" aria-label="巡视" aria-checked={look.enabled} disabled={busy||selected.bot.status!=="active"} onClick={()=>void onSave({look_around:{enabled:!look.enabled,every:look.every,weekdays_only:look.weekdays_only,focus:look.focus}}).catch(error=>notify(error.message))}><span/></button></div><div className="bot-setting-row bot-upkeep-row"><button type="button" data-bot-field="upkeep" disabled={busy} onClick={()=>open("upkeep")}><span className="bot-setting-icon" aria-hidden><Icon name="moon" size={14}/></span><strong>记忆整理</strong><Icon name="chevron" size={12}/></button><button type="button" role="switch" aria-label="记忆整理" aria-checked={config.memory_upkeep?.enabled??false} disabled={busy||selected.bot.status!=="active"} onClick={()=>void onSave({memory_upkeep:{enabled:!config.memory_upkeep?.enabled,every:config.memory_upkeep?.every??"night"}}).catch(error=>notify(error.message))}><span/></button></div></section>}
      <section className="bot-inset-group"><h4>访问</h4><button type="button" className="bot-setting-row" data-bot-field="access" disabled={busy} onClick={()=>open("access")}><span className="bot-setting-icon" aria-hidden><Icon name="link" size={14}/></span><strong>连接器与访问</strong><Icon name="chevron" size={12}/></button>{(["tools","skills"] as const).map(kind=><button key={kind} type="button" className="bot-setting-row" data-bot-field={kind} disabled={busy} onClick={()=>open(kind)}><span className="bot-setting-icon" aria-hidden><Icon name={kind==="tools"?"wrench":"book"} size={14}/></span><strong>{kind==="tools"?"工具":"技能"}</strong><span>{counts[kind]!==undefined?String(counts[kind]):""}</span><Icon name="chevron" size={12}/></button>)}</section>
      <section className="bot-inset-group"><h4>分享</h4><button type="button" className="bot-setting-row" data-bot-field="share" disabled={busy} onClick={()=>open("share")}><span className="bot-setting-icon" aria-hidden><Icon name="export" size={14}/></span><strong>分享预览</strong><Icon name="chevron" size={12}/></button></section>
      {selected.bot.status==="archived"?<button className="bot-settings-link" disabled={busy} onClick={()=>void onStatus("restore").catch(error=>notify(error.message))}>恢复 bot</button>:<button className="bot-archive-link" disabled={busy} onClick={()=>void onStatus("archive").catch(error=>notify(error.message))}>归档 bot…</button>}
    </>}
    </div>
  </div>;
}
