import React, {useEffect, useRef, useState} from "react";
import {agentPreferences, agentSessionDefaults, chatTypography, Icon, type AgentPreferences} from "@hetu/workbench-ui";
import {desktop} from "./bridge.ts";

type ChatWidth = "comfortable" | "wide" | "full";
const widths = [["comfortable", "舒适"], ["wide", "宽"], ["full", "全宽"]] as const;
const defaultSize = agentSessionDefaults.chat_font_size;
const fontActions = [
  {label: "增大字号", icon: "zoom-in", next: (size: number) => Math.min(28, size + 1)},
  {label: "减小字号", icon: "zoom-out", next: (size: number) => Math.max(12, size - 1)},
  {label: "恢复默认字号", icon: "refresh", next: () => defaultSize},
] as const;

export function AgentChatSettings({preferences, notify}: {preferences: Parameters<typeof agentPreferences>[0]; notify(message: string): void}) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const menu = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const settings = agentPreferences(preferences);
  const {fontSize} = chatTypography(settings);

  function close() {
    if (menu.current?.open) {
      menu.current.open = false;
      trigger.current?.focus();
    }
  }

  async function update(change: (current: AgentPreferences) => Partial<AgentPreferences> | undefined, closeAfter = false) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    try {
      const current = await desktop.settings("get");
      const patch = change(agentPreferences(current.preferences));
      if (patch) await desktop.settings("update", {expected_revision: current.revision, patch: {agent_session: patch}});
      if (closeAfter) close();
    } catch (error) {
      notify((error as Error).message);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }

  function chooseWidth(width: ChatWidth) {
    void update(current => current.chat_width === width ? undefined : {chat_width: width}, true);
  }

  function chooseSize(action: typeof fontActions[number]) {
    void update(current => {
      const size = action.next(current.chat_font_size);
      if (!current.match_terminal && size !== current.chat_font_size) return {chat_font_size: size};
    });
  }

  useEffect(() => {
    const chat = menu.current?.closest(".agent-chat");
    const zoom = (event: Event) => {
      const direction = (event as CustomEvent<-1 | 0 | 1>).detail;
      event.preventDefault();
      chooseSize(direction === 1 ? fontActions[0] : direction === -1 ? fontActions[1] : fontActions[2]);
    };
    chat?.addEventListener("hetu:chat-zoom", zoom);
    return () => chat?.removeEventListener("hetu:chat-zoom", zoom);
  }, [notify]);

  return <details ref={menu} className="popover-menu agent-chat-settings" data-keep-open-on-action>
    <summary ref={trigger} aria-label="聊天设置" title="聊天设置"><Icon name="settings" size={14}/></summary>
    <div className="menu-panel">
      <span>对话字号 <output>{fontSize} px</output></span>
      <div role="group" aria-label="对话字号" className="agent-chat-font-actions">
        {fontActions.map(action => {
          const unavailable = busy || settings.match_terminal || action.next(fontSize) === fontSize;
          return <button key={action.label} type="button" aria-disabled={unavailable} onClick={() => {
            if (unavailable) return;
            chooseSize(action);
          }}><Icon name={action.icon} size={14}/>{action.label}</button>;
        })}
      </div>
      {settings.match_terminal && <span>跟随终端字号</span>}
      <span>宽度</span>
      <div role="group" aria-label="聊天宽度">
        {widths.map(([value, title]) => <button key={value} type="button" aria-pressed={settings.chat_width === value} aria-disabled={busy} onClick={() => chooseWidth(value)}>{title}</button>)}
      </div>
    </div>
  </details>;
}
