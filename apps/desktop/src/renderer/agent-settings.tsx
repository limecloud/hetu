import React, { useEffect, useRef, useState } from "react";
import { agentPreferences, Icon, type AgentPreferences } from "@hetu/workbench-ui";
import type { AgentEngine } from "../agent-session-contract.ts";
import { desktop } from "./bridge.ts";
import { AgentProviderIcon } from "./agent-provider-icons.tsx";
import { SettingsGroup } from "./settings-group.tsx";

function SurfacePreview({ surface }: {surface: "gui" | "tui"}) {
  return <div className="agent-surface-preview" aria-hidden="true"><div className="agent-surface-mini">
    <header><span><AgentProviderIcon client="codex" size={12}/>{surface === "gui" ? "梳理故事线" : "Codex"}<Icon name="close" size={10}/></span><Icon name="plus" size={12}/></header>
    {surface === "gui" ? <><div className="agent-surface-mini-chat"><span>梳理一下故事线</span><small><Icon name="eye" size={11}/>读取了 草稿</small><p>从人物目标开始，保留已经确认的线索，整理场景与章节之间的联系。</p><div className="agent-surface-mini-flow">{["人物", "线索", "场景", "章节"].map((label,index)=><React.Fragment key={label}>{index>0&&<span>→</span>}<b>{label}</b></React.Fragment>)}</div></div><footer><span>随心输入，@ 引用，/ 使用命令</span><div><Icon name="plus" size={11}/><span>请求批准</span><span>GPT-6.1</span><Icon name="arrow-up" size={11}/></div></footer></> : <div className="agent-surface-mini-terminal"><strong>Codex</strong><small>GPT-6.1　~/stories</small><p>› 梳理一下故事线</p><p>● Read(草稿)</p><p>　Read 84 lines</p><p>● 从人物目标开始，保留已经确认的线索。</p><span>› ▌</span></div>}
  </div></div>;
}

export function AgentDefaultSurface({preferences, disabled, onChange}: {preferences:any; disabled?:boolean; onChange(patch:Partial<AgentPreferences>):void}) {
  const selected=agentPreferences(preferences).default_surface;
  return <SettingsGroup title="智能体打开方式" description="此电脑上新智能体的默认打开方式。" bodyClassName="agent-surface-card">
    <div className="agent-surface-choices" role="radiogroup" aria-label="新会话默认界面">
      {([{surface:"gui",title:"聊天",description:"富文本消息、可视化内容和图片。"},{surface:"tui",title:"终端",description:"每个智能体自己的 CLI。"}] as const).map(item=><label className="agent-surface-tile" key={item.surface} data-selected={selected===item.surface}>
        <input type="radio" name="agent-default-surface" aria-label={item.title} checked={selected===item.surface} disabled={disabled} onChange={()=>onChange({default_surface:item.surface})}/>
        <SurfacePreview surface={item.surface}/><div className="agent-surface-caption"><span className="agent-surface-check">{selected===item.surface&&<Icon name="checkmark" size={12}/>}</span><strong>{item.title}</strong><small>{item.description}</small></div>
      </label>)}
    </div>
  </SettingsGroup>;
}

export function AgentTabSettings({preferences,disabled,onChange}:{preferences:any;disabled?:boolean;onChange(patch:Partial<AgentPreferences>):void}){
  return <SettingsGroup title="标签"><label className="settings-field"><span>标签切换顺序</span><select aria-label="标签切换顺序" style={{width:180}} value={agentPreferences(preferences).ctrl_tab_order} disabled={disabled} onChange={event=>onChange({ctrl_tab_order:event.target.value})}><option value="mru">最近使用</option><option value="sequential">标签栏顺序</option></select></label></SettingsGroup>;
}

export function CrewSettings({ preferences, disabled, onPreferenceChange }: {
  preferences: { crew_coordinator_approvals?: boolean; crew_auto_close?: boolean };
  disabled: boolean;
  onPreferenceChange(key: string, value: unknown): Promise<boolean>;
}) {
  return <SettingsGroup title="Crew" description="协调智能体仍需说明理由。仅限作者处理的请求由作者答复。">
    <label className="settings-field">
      <span>允许协调智能体批准本次执行</span>
      <input type="checkbox" checked={preferences.crew_coordinator_approvals === true} disabled={disabled}
        onChange={event => void onPreferenceChange("crew_coordinator_approvals", event.currentTarget.checked)}/>
    </label>
    <label className="settings-field">
      <span>自动关闭已完成的执行端<small>空闲两分钟后关闭。继续执行会重新计时，也可选择保留会话。</small></span>
      <input type="checkbox" checked={preferences.crew_auto_close !== false} disabled={disabled}
        onChange={event => void onPreferenceChange("crew_auto_close", event.currentTarget.checked)}/>
    </label>
  </SettingsGroup>;
}

/** 与创建面板共用真实引擎发现；设置读取不启动会话。 */
export function AgentEnginesSettings() {
  const [engines,setEngines]=useState<AgentEngine[]>([]),[loading,setLoading]=useState(true),[error,setError]=useState("");
  const sequence=useRef(0);
  async function refresh() {
    const ticket=++sequence.current;setLoading(true);setError("");
    try { const value=await desktop.settings("runtime_catalog");if(ticket===sequence.current)setEngines(value); }
    catch(error) {if(ticket===sequence.current)setError((error as Error).message);}
    finally {if(ticket===sequence.current)setLoading(false);}
  }
  useEffect(()=>{void refresh();return()=>{++sequence.current;};},[]);
  const available=engines.filter(engine=>engine.available), missing=engines.filter(engine=>!engine.available);
  const rows=(items:AgentEngine[])=>items.map(engine=><div className="agent-settings-engine" key={engine.id} data-client={engine.id}><AgentProviderIcon client={engine.id} size={18}/><span>{engine.name}</span><span className="agent-settings-surfaces">{engine.chat&&<span>聊天</span>}{engine.terminal!==false&&<span>终端</span>}</span><span className="agent-settings-detection">{engine.available?"已安装":"未检测到"}</span></div>);
  return <div className="agent-engines-settings" aria-busy={loading}>
    <SettingsGroup title="已安装" action={<button type="button" disabled={loading} onClick={()=>void refresh()}><Icon name="refresh" size={12}/>刷新</button>}>
      {loading&&!engines.length?<p role="status" className="settings-note">正在检测本机智能体…</p>:error?<p role="alert" className="settings-note">{error}</p>:available.length?rows(available):<p className="settings-note">未检测到已安装的智能体</p>}
    </SettingsGroup>
    {!!missing.length&&<SettingsGroup title="未检测到">{rows(missing)}</SettingsGroup>}
  </div>;
}
