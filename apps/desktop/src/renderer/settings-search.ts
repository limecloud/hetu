import type { IconName } from "@hetu/workbench-ui";
import {externalProviders} from "../shared/external-ai.ts";

export type SettingsTab = "computer" | "bots" | "storage" | "general" | "notifications" | "writing" | "agents" | "models" | "versions" | "plans" | "about" | "appearance" | "chat" | "input" | "terminal" | "shortcuts" | "shares";
export type SettingsCategory = {id: SettingsTab; title: string; icon: IconName};
export type SettingsSearchResult = {id:string; section:SettingsCategory; title:string; target?:string};

export const preferenceLabels:Record<string,string> = {
  language:"界面语言",appearance:"外观",library_list:"创作库布局",autosave:"自动保存正文",execution_mode:"执行模式",
  font_family:"字体",font_size:"字号",line_spacing:"行间距",first_line_indent:"小说段落首行缩进两字",
  git_author_name:"姓名",git_author_email:"邮箱",agent_client:"默认外部 Agent",document_theme:"文稿纸色",
  line_height:"行高",paragraph_spacing:"段距",line_width:"行宽",font_name:"本机字体",
  focus_paragraph:"聚焦当前段落",typewriter_scroll:"打字机滚动",smart_pairs:"智能配对括号与引号",
  bots_enabled:"启用 bots",confirm_new_bot_chat:"开始新的主聊天前询问",
};
export const agentPreferenceLabels:Record<string,string> = {
  ctrl_tab_order:"标签切换顺序",
  match_terminal:"跟随终端外观",chat_font_family:"对话字体",chat_font_size:"对话字号",code_font_size:"代码字号",chat_line_height:"正文行高",chat_width:"对话行宽",chat_contrast:"对话对比度",
  enter_sends:"Enter发送消息",composer_markdown:"输入时显示 Markdown 样式",scroll_on_send:"发送后滚到最新",mark_new_messages:"标记新消息",show_changes:"显示作品变更",
  terminal_font_family:"终端字体",terminal_font_size:"终端字号",terminal_line_height:"终端行高",terminal_font_weight:"终端常规字重",terminal_bold_weight:"终端粗体字重",
  terminal_theme:"终端主题",terminal_cursor:"终端光标",terminal_cursor_blink:"光标闪烁",terminal_gpu:"图形加速",terminal_ligatures:"字体连字",
  terminal_scrollback:"历史保留行数",terminal_scroll_sensitivity:"滚动速度",terminal_fast_scroll_sensitivity:"快速滚动速度",terminal_tui_scroll_sensitivity:"TUI滚动速度",
  terminal_scroll_on_input:"输入时滚到最新",terminal_copy_on_select:"选中即复制",terminal_focus_on_hover:"焦点随鼠标移动",
};
const fields:Partial<Record<SettingsTab,string[]>>={
  appearance:["ctrl_tab_order"],
  general:["language","library_list","execution_mode"], versions:["git_author_name","git_author_email"], input:["autosave","focus_paragraph","typewriter_scroll","smart_pairs","enter_sends","composer_markdown","scroll_on_send","mark_new_messages","show_changes"],
  chat:["match_terminal","chat_font_family","chat_font_size","code_font_size","chat_line_height","chat_width","chat_contrast"],
  terminal:Object.keys(agentPreferenceLabels).filter(key=>key.startsWith("terminal_")),
  bots:["bots_enabled","confirm_new_bot_chat"],
};
const engineAliases=["Shell",...externalProviders.map(provider=>`${provider.id} ${provider.label}`)]
  .map(name=>`引擎 检测 刷新 installed agents providers CLI ${name}`);
const sections:Partial<Record<SettingsTab,{title:string;aliases?:string|string[]}[]>>={
  terminal:[{title:"终端快捷命令",aliases:"Shell quick commands 插入 执行"}],
  notifications:[{title:"系统通知",aliases:"提醒 智能体完成 等待答复 终端响铃 前台 静默 通知声音 音量 notification"}],
  shares:[{title:"技能分享",aliases:"skill bundle 技能包 SKILL.md 共享链接"}],
  shortcuts:[{title:"查找快捷键",aliases:"键盘 按键 keyboard shortcuts 关闭 重开 标签 分屏 搜索"}],
  computer:[{title:"访问权限",aliases:"computer use 电脑 无障碍 录屏"},{title:"Computer Use 技能",aliases:"安装 重新检查"}],
  agents:[{title:"智能体打开方式",aliases:"GUI TUI 聊天 终端"},{title:"已安装",aliases:engineAliases},{title:"外部客户端、MCP App与Skills接入",aliases:"插件 安装 套件"}],
  models:[{title:"河图账号",aliases:"连接 断开 费用"},{title:"自定义渠道",aliases:"API Key 服务地址 模型"},{title:"文字模型"},{title:"图片模型"}],
  appearance:[{title:"外观",aliases:"浅色 深色 跟随系统 主题"},{title:"界面大小",aliases:"缩放 比例"}],
  storage:[{title:"存储空间",aliases:"目录 缓存 整理 空间"}],writing:[{title:"写作",aliases:"阅读 小说 剧本 字体 字号 行高 行宽 段距 缩进 排版"}],
};

export function searchSettings(query:string,categories:SettingsCategory[],agentSessionHost:boolean):SettingsSearchResult[] {
  const terms=query.normalize("NFKC").trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if(!terms.length)return [];
  const rows=categories.flatMap(section=>[
    {id:section.id,section,title:section.title,aliases:section.id==="computer"?"computer use 电脑 权限":section.id==="agents"?"AI agent":section.id==="terminal"?"TUI Shell":""},
    ...(fields[section.id]??[]).filter(key=>agentSessionHost||!agentPreferenceLabels[key]).map(key=>({id:section.id+":"+key,section,title:preferenceLabels[key]??agentPreferenceLabels[key],target:preferenceLabels[key]??agentPreferenceLabels[key],aliases:key})),
    ...(sections[section.id]??[]).filter(entry=>entry.title!==section.title&&(agentSessionHost||section.id!=="agents"||entry.title==="外部客户端、MCP App与Skills接入")).map(entry=>({id:section.id+":"+entry.title,section,title:entry.title,target:entry.title,aliases:entry.aliases??""})),
  ]).filter(row=>{
    const aliases=Array.isArray(row.aliases)?row.aliases:[row.aliases];
    return aliases.some(alias=>{
      const text=`${row.title} ${row.section.title} ${alias}`.normalize("NFKC").toLocaleLowerCase();
      return terms.every(term=>text.includes(term));
    });
  });
  const score=(row:typeof rows[number])=>row.title.toLocaleLowerCase()===terms.join(" ")?0:terms.every(term=>row.title.toLocaleLowerCase().includes(term))?1:2;
  return rows.sort((a,b)=>score(a)-score(b)).slice(0,50);
}
