import React,{useEffect,useRef,useState} from "react";
import {Icon} from "@hetu/workbench-ui";
import type {AgentEngine,AgentModel} from "../agent-session-contract.ts";
import {AgentLaunchPicker,type AgentPickerValue} from "./agent-launch-picker.tsx";
import {desktop} from "./bridge.ts";
import {botExecutionChoice,fixedBotExecution,botSurfaceChoice,botExecutionModels,type BotExecution} from "./bot-execution-choice.ts";

export type BotConfig={name:string;purpose:string;execution:BotExecution;permission_mode?:import("../shared/agent-permissions.ts").AgentPermissionMode|null;memory_upkeep?:import("../shared/bot-upkeep-schedule.ts").BotMemoryUpkeep;look_around?:import("../shared/bot-look-around.ts").BotLookAround;notifications?:import("../shared/bot-notifications.ts").BotNotifications};
const sessionModels=(client:string)=>desktop.agentSession("model_options",{client});

/** 模型选择只提交固定执行配置；原聊天和执行端不会随配置修改而重启。 */
export function BotExecutionPicker({config, engines, disabled, compact, onSave, notify,loadModels=sessionModels}: {
  config: BotConfig; engines: AgentEngine[]; disabled?: boolean; compact?: boolean;
  onSave(patch: Record<string, unknown>): Promise<void>; notify(message: string): void;
  loadModels?(client:string):Promise<AgentModel[]>;
}) {
  const [choice, setChoice] = useState<AgentPickerValue>(()=>botExecutionChoice(config.execution));
  const [surface, setSurface] = useState(config.execution.surface);
  const [models, setModels] = useState<AgentModel[]>([]), [loading, setLoading] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [dismiss, setDismiss] = useState(0);
  const saving = useRef(false);
  const reset = () => {setChoice(botExecutionChoice(config.execution)); setSurface(config.execution.surface); setError("");};
  useEffect(reset, [config.execution.provider_id, config.execution.model_id, config.execution.surface,config.execution.reasoning_effort,config.execution.service_tier]);
  useEffect(() => {
    let active = true; setModels([]); setLoading(true);
    void loadModels(choice.client).then(value => {if(active)setModels(value);}).catch(error => {if(active)setError(error.message);}).finally(() => {if(active)setLoading(false);});
    return () => {active = false;};
  }, [choice.client,loadModels]);
  const execution = fixedBotExecution(choice,surface);
  const changed = JSON.stringify(execution)!==JSON.stringify(fixedBotExecution(botExecutionChoice(config.execution),config.execution.surface));
  const save = async () => {
    if(saving.current || !choice.model?.trim() || !changed) return;
    saving.current = true; setBusy(true); setError("");
    try {await onSave({execution}); setDismiss(value => value + 1);}
    catch(error) {setError((error as Error).message); notify((error as Error).message);} finally {saving.current = false; setBusy(false);}
  };
  return <div className={compact ? "bot-composer-model" : "bot-execution-setting"}>
    <AgentLaunchPicker value={choice} onOpen={reset} dismissKey={dismiss} onChange={value => {const target=engines.find(item => item.id === value.client)?.chat===false?"tui":surface;setChoice(botSurfaceChoice(value,target));setSurface(target);}} engines={engines.filter(item => item.id !== "shell")} models={botExecutionModels(models,choice.client,surface)} loading={loading} label={compact ? "助手模型" : "智能体"} showEngine={!compact} customModelLabel="助手模型" allowDefault={false} disabled={disabled || busy} speed={choice.client==="codex"?{value:choice.service_tier,onChange:tier=>setChoice(value=>({...value,service_tier:tier}))}:undefined} footer={<div className="bot-picker-footer">
      <div className="bot-surface-choice" role="group" aria-label="运行方式"><button type="button" disabled={busy || !engines.find(item => item.id === choice.client)?.chat} aria-pressed={surface === "gui"} onClick={() => setSurface("gui")}><Icon name="comment" size={14}/>聊天</button><button type="button" disabled={busy} aria-pressed={surface === "tui"} onClick={() => {setSurface("tui");setChoice(value=>botSurfaceChoice(value,"tui"));}}><Icon name="terminal" size={14}/>终端</button></div>
      <p>新聊天使用此配置，原聊天保留。</p>{error && <p role="alert">{error}</p>}
      <button type="button" className="primary" disabled={disabled || busy || !changed || !choice.model?.trim() || !engines.find(item => item.id === choice.client)?.available} onClick={() => void save()}>{busy ? "正在保存…" : "保存配置"}</button>
    </div>}/>
  </div>;
}
