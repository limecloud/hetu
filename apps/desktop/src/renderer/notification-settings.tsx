import React, { useState } from "react";
import type { NotificationPreferences } from "../main/agent-attention.ts";
import { defaultNotificationSound, notificationSoundOptions, type NotificationSound } from "../shared/notification-sound.ts";
import { desktop } from "./bridge.ts";
import { playNotificationAudio } from "./notification-audio.ts";
import { SettingsGroup } from "./settings-group.tsx";
import "./notification-settings.css";

const fields = [
  { key: "notifications_enabled", label: "启用系统通知", detail: "接收后台会话的系统提醒。" },
  { key: "notify_agent_complete", label: "智能体完成一轮", detail: "智能体完成回复并空闲时提醒。" },
  { key: "notify_agent_input", label: "智能体等待答复", detail: "需要批准权限或回答问题时提醒。" },
  { key: "notify_terminal_bell", label: "终端响铃", detail: "终端程序发出响铃时提醒。" },
  { key: "notifications_suppress_focused", label: "应用在前台时静默", detail: "河图窗口获得焦点时暂停系统提醒。" },
] as const;

export function NotificationSettings({ preferences, disabled, onPreferenceChange, notify }: {
  preferences: NotificationPreferences;
  disabled: boolean;
  onPreferenceChange(key: string, value: unknown): Promise<boolean>;
  notify(message: string): void;
}) {
  const [testing, setTesting] = useState(false);
  const [changingSound, setChangingSound] = useState(false);
  const [volumeDraft, setVolumeDraft] = useState<number>();
  const enabled = preferences.notifications_enabled !== false;
  const sound = preferences.notification_sound ?? defaultNotificationSound;
  const volume = volumeDraft ?? sound.volume;
  const soundDisabled = disabled || !enabled || changingSound;

  async function changeSound(choice: NotificationSound["id"] | "choose-file") {
    setChangingSound(true);
    try {
      const custom = choice === "choose-file" ? await desktop.settings("notification_sound_pick") : sound.custom;
      if (choice === "choose-file" && !custom) return;
      const id = choice === "choose-file" ? "custom" : choice;
      if (!await onPreferenceChange("notification_sound", { ...sound, id, custom })) return;
      const audio = await desktop.settings("notification_sound_preview");
      if (audio) await playNotificationAudio(audio);
    } catch {
      notify("无法试听通知声音，请检查音频文件或重新选择。");
    } finally {
      setChangingSound(false);
    }
  }

  async function saveVolume(value: number) {
    if (value === sound.volume || soundDisabled) return;
    setChangingSound(true);
    try {
      await onPreferenceChange("notification_sound", { ...sound, volume: value });
    } finally {
      setVolumeDraft(undefined);
      setChangingSound(false);
    }
  }

  async function sendTest() {
    setTesting(true);
    try {
      await desktop.settings("notification_test");
      notify("已请求系统显示测试通知。");
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setTesting(false);
    }
  }

  return <SettingsGroup title="系统通知" action={<button type="button" disabled={soundDisabled || testing}
    onClick={() => void sendTest()}>发送测试通知</button>}>
    {fields.map(({ key, label, detail }) => <label className="settings-field" key={key}>
      <span>{label}<small>{detail}</small></span>
      <input type="checkbox" aria-label={label} checked={preferences[key] ?? key !== "notify_terminal_bell"}
        disabled={disabled || key !== "notifications_enabled" && !enabled}
        onChange={event => void onPreferenceChange(key, event.currentTarget.checked)}/>
    </label>)}
    <label className="settings-field">
      <span>通知声音{sound.custom && <small className="notification-sound-file" title={sound.custom.name}>{sound.custom.name}</small>}</span>
      <select aria-label="通知声音" value={sound.id} disabled={soundDisabled}
        onChange={event => void changeSound(event.currentTarget.value as NotificationSound["id"] | "choose-file")}>
        {Object.entries(notificationSoundOptions).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        {sound.custom && <option value="custom">自选声音</option>}
        <option value="choose-file">{sound.custom ? "更换音频文件…" : "选择音频文件…"}</option>
      </select>
    </label>
    {sound.id !== "system" && sound.id !== "none" && <label className="settings-field notification-volume">
      <span>通知音量 <small>{volume}%</small></span>
      <input type="range" aria-label="通知音量" min={0} max={100} step={5} value={volume}
        disabled={disabled || !enabled} onChange={event => setVolumeDraft(event.currentTarget.valueAsNumber)}
        onPointerUp={event => void saveVolume(event.currentTarget.valueAsNumber)}
        onKeyUp={event => void saveVolume(event.currentTarget.valueAsNumber)}
        onBlur={event => void saveVolume(event.currentTarget.valueAsNumber)}/>
    </label>}
  </SettingsGroup>;
}
