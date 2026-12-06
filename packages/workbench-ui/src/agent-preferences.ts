import catalog from "../../../contracts/agent-session-defaults.json";
export const agentSessionDefaults = Object.freeze(catalog.preferences);
export type AgentPreferences = typeof catalog.preferences;
export function agentPreferences(value?: { agent_session?: Partial<AgentPreferences> }): AgentPreferences {
  return { ...agentSessionDefaults, ...value?.agent_session };
}

export function chatTypography(settings: AgentPreferences) {
  const fontSize = settings.match_terminal ? settings.terminal_font_size : settings.chat_font_size;
  const codeFontSize = settings.match_terminal ? settings.terminal_font_size : settings.code_font_size;
  const lineHeight = Math.round(fontSize * 20 / agentSessionDefaults.chat_font_size);
  const proseLineHeight = settings.chat_line_height === agentSessionDefaults.chat_line_height
    ? lineHeight : Math.round(fontSize * settings.chat_line_height);
  return { fontSize, codeFontSize, lineHeight, proseLineHeight };
}
