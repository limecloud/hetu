import React, {useEffect, useRef, useState} from "react";
import type {WorkRef} from "@hetu/plugin-sdk";
import {IconButton} from "@hetu/workbench-ui";
import {ContextPickerDialog} from "./agent-context-dialog.tsx";
import {SettingsGroup} from "./settings-group.tsx";
import {desktop} from "./bridge.ts";
import type {AgentEngine} from "../agent-session-contract.ts";
import {engineTitle} from "./agent-launch-picker.tsx";
import {terminalQuickCommands, terminalQuickCommandsKey, type TerminalQuickCommand} from "../shared/terminal-quick-commands.ts";
import "./terminal-quick-commands.css";

export function QuickCommandEditor({value, work, onSave, onClose}: {
  value?: TerminalQuickCommand;
  work?: WorkRef;
  onSave(row: TerminalQuickCommand): Promise<boolean>;
  onClose(): void;
}) {
  const id = useRef(value?.id ?? crypto.randomUUID());
  const [label, setLabel] = useState(value?.label ?? "");
  const [action, setAction] = useState<"shell" | "agent-prompt">(value?.action ?? "shell");
  const [command, setCommand] = useState(value?.action === "agent-prompt" ? "" : value?.command ?? "");
  const [prompt, setPrompt] = useState(value?.action === "agent-prompt" ? value.prompt : "");
  const [client, setClient] = useState(value?.action === "agent-prompt" ? value.client : "");
  const [engines, setEngines] = useState<AgentEngine[]>([]);
  const [catalogError, setCatalogError] = useState("");
  const [appendEnter, setAppendEnter] = useState(value?.action === "agent-prompt" ? true : value?.append_enter ?? true);
  const [scoped, setScoped] = useState(!!work);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const isPrompt = action === "agent-prompt";
  const content = isPrompt ? prompt : command;
  useEffect(() => {
    if (!isPrompt) return;
    let active = true;
    setCatalogError("");
    void desktop.settings("runtime_catalog").then((items: AgentEngine[]) => {
      if (!active) return;
      const choices = items.filter(item => item.available && item.chat);
      setEngines(choices);
      setClient(current => current || choices[0]?.id || "");
    }, error => { if (active) setCatalogError(error.message); });
    return () => { active = false; };
  }, [isPrompt]);
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (pending.current || !label.trim() || !content.trim() || isPrompt && !client) return;
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(content)) {
      setError("内容包含控制字符。");
      return;
    }
    pending.current = true;
    setBusy(true);
    setError("");
    try {
      const base = {id:id.current, label:label.trim(), ...(scoped && work ? {work_ref:work} : {})};
      const row: TerminalQuickCommand = isPrompt
        ? {...base, action:"agent-prompt", client, prompt:prompt.trim()}
        : {...base, command:command.trim(), append_enter:appendEnter};
      if (await onSave(row)) onClose();
      else setError("快捷命令未保存，请核对本机设置后重试。");
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return <ContextPickerDialog title={value ? "编辑快捷命令" : "添加快捷命令"} className="quick-command-editor" disabled={busy} onClose={onClose}>
    <form onSubmit={save}>
      <label>名称<input autoFocus value={label} maxLength={80} disabled={busy} onChange={event=>setLabel(event.target.value)}/></label>
      <label>类型<select aria-label="类型" value={action} disabled={busy} onChange={event=>setAction(event.target.value==="agent-prompt"?"agent-prompt":"shell")}>
        <option value="shell">终端命令</option><option value="agent-prompt">Agent 提示词</option>
      </select></label>
      {isPrompt && <label>引擎<select aria-label="引擎" value={client} disabled={busy} onChange={event=>setClient(event.target.value)}>
        {!client && <option value="">请选择引擎</option>}
        {client && !engines.some(engine=>engine.id===client) && <option value={client}>{engineTitle(client)}</option>}
        {engines.map(engine=><option key={engine.id} value={engine.id}>{engine.name}</option>)}
      </select></label>}
      {isPrompt && catalogError && <p role="alert">{catalogError}</p>}
      <label>{isPrompt ? "提示词" : "命令"}<textarea value={content} maxLength={4000} rows={4} spellCheck={false}
        disabled={busy} onChange={event=>isPrompt?setPrompt(event.target.value):setCommand(event.target.value)}/></label>
      {work && <label className="quick-command-option"><input type="checkbox" checked={scoped} disabled={busy} onChange={event=>setScoped(event.target.checked)}/>仅限此作品</label>}
      {!isPrompt && <label className="quick-command-option"><input type="checkbox" checked={appendEnter} disabled={busy} onChange={event=>setAppendEnter(event.target.checked)}/>插入后执行</label>}
      {error && <p role="alert">{error}</p>}
      <footer><button type="button" disabled={busy} onClick={onClose}>取消</button><button type="submit" disabled={busy||!label.trim()||!content.trim()||isPrompt&&!client}>保存</button></footer>
    </form>
  </ContextPickerDialog>;
}

export function TerminalQuickCommandSettings({preferences, disabled, onPreferenceChange}: {
  preferences: Record<string, unknown>;
  disabled?: boolean;
  onPreferenceChange(key: string, value: unknown): Promise<boolean>;
}) {
  const rows = terminalQuickCommands(preferences);
  const [edit, setEdit] = useState<TerminalQuickCommand | "new">();
  const [remove, setRemove] = useState<TerminalQuickCommand>();
  const [removing, setRemoving] = useState(false);
  function save(next: TerminalQuickCommand[]) {
    return onPreferenceChange(terminalQuickCommandsKey, next);
  }
  return <SettingsGroup title="终端快捷命令" action={<button type="button" disabled={disabled||rows.length>=128} onClick={()=>setEdit("new")}>添加快捷命令</button>}>
    {!rows.length && <p className="quick-command-empty">暂无快捷命令</p>}
    {rows.map(row=><div className="settings-field quick-command-row" key={row.id}>
      <span><strong>{row.label}</strong><small>{row.work_ref ? "限定作品" : "全部作品"}　{row.action === "agent-prompt" ? engineTitle(row.client) : row.append_enter ? "插入后执行" : "仅插入"}</small></span>
      <IconButton icon="pencil" label={"编辑 "+row.label} disabled={disabled} onClick={()=>setEdit(row)}/>
      <IconButton icon="trash" label={"移除 "+row.label} disabled={disabled} onClick={()=>setRemove(row)}/>
    </div>)}
    {edit && <QuickCommandEditor value={edit==="new"?undefined:edit} work={edit==="new"?undefined:edit.work_ref}
      onClose={()=>setEdit(undefined)} onSave={row=>save(edit==="new"?[...rows,row]:rows.map(item=>item.id===row.id?row:item))}/>}
    {remove && <ContextPickerDialog title={"移除 "+remove.label} disabled={removing} onClose={()=>setRemove(undefined)}>
      <button type="button" disabled={removing} onClick={()=>setRemove(undefined)}>取消</button>
      <button type="button" disabled={removing} onClick={async()=>{
        setRemoving(true);
        try { if (await save(rows.filter(row=>row.id!==remove.id))) setRemove(undefined); }
        finally { setRemoving(false); }
      }}>移除</button>
    </ContextPickerDialog>}
  </SettingsGroup>;
}
