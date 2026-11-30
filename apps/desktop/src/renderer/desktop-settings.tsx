import React from "react";
import {LocalSettings, type SettingsAssembly} from "./settings.tsx";
import {CodexSettings} from "./codex-settings.tsx";
import {AgentEnginesSettings,AgentTabSettings} from "./agent-settings.tsx";
import {BotsSettings} from "./bots-settings.tsx";
import {ComputerUseSettings, ExecutionSettingsHeading} from "./computer-use-settings.tsx";
import {flushBotNames} from "./bot-name-inline.tsx";
import {ShortcutSettings} from "./shortcut-settings.tsx";
import {matchesShortcut,shortcutLabel} from "./workbench-shortcuts.ts";

const assembly: SettingsAssembly = {
  tabs: [
    {id: "agents", title: "智能体", icon: "bot"},
    {id: "models", title: "模型服务", icon: "globe"},
    {id: "computer", title: "计算机控制", icon: "mouse-pointer-click"},
    {id: "general", title: "通用", icon: "sliders"},
    {id: "storage", title: "存储空间", icon: "layers"},
    {id: "bots", title: "Bots", icon: "bot"},
    {id: "versions", title: "版本", icon: "branch"},
    {id: "terminal", title: "终端", icon: "terminal"},
    {id: "appearance", title: "外观", icon: "brush"},
    {id: "chat", title: "聊天界面", icon: "comment"},
    {id: "input", title: "输入与编辑", icon: "type"},
    {id: "shortcuts", title: "快捷键", icon: "keyboard"},
    {id: "writing", title: "写作", icon: "book"},
    {id: "about", title: "关于", icon: "info"},
  ],
  categories: [
    {title: "AI 能力", ids: ["agents", "models", "computer"]},
    {title: "设置", ids: ["general", "storage"]},
    {title: "工作流程", ids: ["bots", "versions", "terminal"]},
    {title: "界面", ids: ["appearance", "chat", "input", "shortcuts", "writing"]},
    {title: "河图洛书", ids: ["about"]},
  ],
  sessionPreferences: true,
  beforeLeave:flushBotNames,
  matchesSearch:event=>matchesShortcut("settings.find",event),
  searchKeyHint:()=>shortcutLabel("settings.find"),
  renderSection(tab, context) {
    if (tab === "shortcuts") return <ShortcutSettings {...context}/>;
    if (tab === "computer") return <ComputerUseSettings notify={context.notify}/>;
    if (tab === "bots") return <BotsSettings {...context}/>;
    if (tab === "agents") return <><ExecutionSettingsHeading title="智能体" description="管理智能体、默认项与接入"/><CodexSettings {...context} section="session"/><AgentEnginesSettings/></>;
    if (tab === "appearance") return <AgentTabSettings {...context}/>;
    if (tab === "chat" || tab === "terminal" || tab === "input") return <CodexSettings key={tab} {...context} section={tab}/>;
    return null;
  },
};

export function DesktopSettings(props: Omit<React.ComponentProps<typeof LocalSettings>, "assembly">) {
  return <LocalSettings {...props} assembly={assembly}/>;
}
