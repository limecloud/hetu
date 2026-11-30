import React from "react";
import {LocalSettings, type SettingsAssembly} from "../../desktop/src/renderer/settings.tsx";

// 对话内工作面只装配业务与宿主接入设置。
const assembly: SettingsAssembly = {
  tabs: [
    {id: "agents", title: "智能体", icon: "bot"},
    {id: "models", title: "模型服务", icon: "globe"},
    {id: "general", title: "通用", icon: "sliders"},
    {id: "storage", title: "存储空间", icon: "layers"},
    {id: "versions", title: "版本", icon: "branch"},
    {id: "appearance", title: "外观", icon: "brush"},
    {id: "input", title: "输入与编辑", icon: "type"},
    {id: "writing", title: "写作", icon: "book"},
    {id: "about", title: "关于", icon: "info"},
  ],
  categories: [
    {title: "宿主与服务", ids: ["agents", "models"]},
    {title: "设置", ids: ["general", "storage"]},
    {title: "作品", ids: ["versions"]},
    {title: "界面", ids: ["appearance", "input", "writing"]},
    {title: "河图洛书", ids: ["about"]},
  ],
  sessionPreferences: false,
};

export function McpSettings(props: Omit<React.ComponentProps<typeof LocalSettings>, "assembly">) {
  return <LocalSettings {...props} assembly={assembly}/>;
}
