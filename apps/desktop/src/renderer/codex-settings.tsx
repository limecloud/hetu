import React, { useEffect, useState } from "react";
import { desktop } from "./bridge.ts";
import { FontPicker, agentPreferences, agentSessionDefaults, chatTypography, type AgentPreferences } from "@hetu/workbench-ui";
import { SettingsGroup } from "./settings-group.tsx";
import {agentPreferenceLabels as labels} from "./settings-search.ts";
import { AgentDefaultSurface } from "./agent-settings.tsx";

type Props = { preferences: any; section?:"session"|"chat"|"input"|"terminal"; disabled?: boolean; onChange: (patch: Partial<AgentPreferences>) => void };
export function CodexSettings({ preferences, section, disabled, onChange }: Props) {
  const values = agentPreferences(preferences);
  const typography = chatTypography(values);
  const [font, setFont] = useState(values.terminal_font_family),[chatFont,setChatFont]=useState(values.chat_font_family);
  useEffect(() => setFont(values.terminal_font_family), [values.terminal_font_family]);
  useEffect(()=>setChatFont(values.chat_font_family),[values.chat_font_family]);
  const numeric = (key: keyof AgentPreferences, min: number, max: number, step = 1, locked = false) => <label className="settings-field" key={key}><span>{labels[key]}</span><input aria-label={labels[key]} type="number" min={min} max={max} step={step} value={Number(values[key])} disabled={disabled || locked} onChange={event => { if (event.target.validity.valid && event.target.value) onChange({ [key]: Number(event.target.value) }); }}/></label>;
  const select = (key: keyof AgentPreferences, options: [string, string][]) => <label className="settings-field" key={key}><span>{labels[key]}</span><select aria-label={labels[key]} value={String(values[key])} disabled={disabled} onChange={event => onChange({ [key]: event.target.value })}>{options.map(([value, title]) => <option value={value} key={value}>{title}</option>)}</select></label>;
  const toggle = (key: keyof AgentPreferences) => <label className="settings-field" key={key}><span>{labels[key]}</span><input className="settings-switch" role="switch" aria-label={labels[key]} type="checkbox" checked={Boolean(values[key])} disabled={disabled} onChange={event => onChange({ [key]: event.target.checked })}/></label>;
  const rendering: [string, string][] = [["auto", "自动"], ["on", "开启"], ["off", "关闭"]];
  const restore = (label: string, include: (key: string) => boolean) => <button type="button" disabled={disabled} onClick={() => onChange(Object.fromEntries(Object.entries(agentSessionDefaults).filter(([key]) => include(key))) as Partial<AgentPreferences>)}>{label}</button>;
  return <div className="codex-settings">
    {(!section||section==="session")&&<AgentDefaultSurface preferences={preferences} disabled={disabled} onChange={onChange}/>}
    {(!section||section==="chat")&&<SettingsGroup title="对话排版" action={restore("恢复对话排版", key => key.startsWith("chat_") || key === "code_font_size" || key === "match_terminal")} footer={<>
      <FontPicker load={refresh=>desktop.fonts(refresh)} language={preferences.language??"zh-CN"} disabled={!!disabled||values.match_terminal} select={name=>{setChatFont(name);onChange({chat_font_family:name});}}/>
      <div className="codex-font-preview" style={{fontFamily:values.match_terminal?values.terminal_font_family||"monospace":values.chat_font_family||"var(--ui-font, system-ui)",fontSize:typography.fontSize,lineHeight:`${typography.proseLineHeight}px`}}>让故事沿着已有的线索继续。<br/><code style={{fontSize:typography.codeFontSize,lineHeight:1.6}}>chapter.read(fixed_reference)</code></div>
    </>}>
      {toggle("match_terminal")}
      <label className="settings-field"><span>{labels.chat_font_family}</span><input aria-label={labels.chat_font_family} placeholder="系统字体" maxLength={300} value={chatFont} disabled={disabled||values.match_terminal} onChange={event=>setChatFont(event.target.value)} onBlur={event=>{if(event.target.value!==values.chat_font_family)onChange({chat_font_family:event.target.value});}}/></label>
      {numeric("chat_font_size",12,28,1,values.match_terminal)}{numeric("code_font_size",10,24,1,values.match_terminal)}{numeric("chat_line_height",1.2,2.2,0.01)}{select("chat_width",[["comfortable","舒适"],["wide","宽"],["full","全宽"]])}{numeric("chat_contrast",50,150,5)}
    </SettingsGroup>}
    {(!section||section==="input")&&<SettingsGroup title="对话交互" action={restore("恢复对话交互", key => ["enter_sends","composer_markdown","scroll_on_send","mark_new_messages","show_changes"].includes(key))}>{toggle("enter_sends")}{toggle("composer_markdown")}{toggle("scroll_on_send")}{toggle("mark_new_messages")}{toggle("show_changes")}</SettingsGroup>}
    {(!section||section==="terminal")&&<><SettingsGroup title="终端文字" action={restore("恢复终端默认设置", key => key.startsWith("terminal_"))} footer={<>
      <FontPicker load={refresh => desktop.fonts(refresh)} language={preferences.language ?? "zh-CN"} disabled={!!disabled} select={name => { setFont(name); onChange({ terminal_font_family:name }); }}/>
      <div className="codex-font-preview" style={{ fontFamily: values.terminal_font_family || "monospace", fontSize: values.terminal_font_size, lineHeight: values.terminal_line_height, fontWeight: values.terminal_font_weight }}>河图洛书 Codex 0123456789<br/>人物、章节与固定成果 <strong style={{ fontWeight: values.terminal_bold_weight }}>正在接续</strong></div>
    </>}>
      <label className="settings-field"><span>{labels.terminal_font_family}</span><input aria-label={labels.terminal_font_family} placeholder="系统等宽字体" maxLength={300} value={font} onChange={event => setFont(event.target.value)} disabled={disabled} onBlur={event => { if (event.target.value !== values.terminal_font_family) onChange({ terminal_font_family: event.target.value }); }}/></label>
      {numeric("terminal_font_size", 10, 24)}{numeric("terminal_line_height", 1, 2, .05)}{numeric("terminal_font_weight", 100, 900, 100)}{numeric("terminal_bold_weight", 100, 900, 100)}
    </SettingsGroup>
    <SettingsGroup title="终端外观">{select("terminal_theme", [["system", "跟随应用"], ["light", "浅色"], ["dark", "深色"]])}{select("terminal_cursor", [["block", "方块"], ["bar", "竖线"], ["underline", "下划线"]])}{toggle("terminal_cursor_blink")}{select("terminal_gpu", rendering)}{select("terminal_ligatures", rendering)}</SettingsGroup>
    <SettingsGroup title="终端交互与历史">{numeric("terminal_scrollback", 1000, 50000, 1000)}{numeric("terminal_scroll_sensitivity", .1, 10, .05)}{numeric("terminal_fast_scroll_sensitivity", 1, 20, .5)}{numeric("terminal_tui_scroll_sensitivity", .1, 10, .1)}{toggle("terminal_scroll_on_input")}{toggle("terminal_copy_on_select")}{toggle("terminal_focus_on_hover")}</SettingsGroup>
    </>}
  </div>;
}
