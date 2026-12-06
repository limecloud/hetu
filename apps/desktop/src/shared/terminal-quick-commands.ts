import {sameWork, type WorkRef} from "@hetu/plugin-sdk";

type QuickCommandBase = {
  id: string;
  label: string;
  work_ref?: WorkRef;
};

export type ShellQuickCommand = QuickCommandBase & {
  action?: never;
  command: string;
  append_enter: boolean;
};

export type AgentQuickPrompt = QuickCommandBase & {
  action: "agent-prompt";
  client: string;
  prompt: string;
};
export type TerminalQuickCommand = ShellQuickCommand | AgentQuickPrompt;

export const terminalQuickCommandsKey = "terminal_quick_commands";

export function supportsTerminalQuickPrompt(client: string) {
  return client === "codex" || client === "claude-code" || client === "gemini" || client === "opencode" || client === "opencode2" || client === "pi";
}

export function terminalQuickCommands(preferences: Record<string, unknown>): TerminalQuickCommand[] {
  const value = preferences[terminalQuickCommandsKey];
  return Array.isArray(value) ? value : [];
}

export function quickCommandsForWork(rows: TerminalQuickCommand[], work?: WorkRef) {
  return rows.filter(row => !row.work_ref || work && sameWork(row.work_ref, work));
}

export function sameQuickCommand(saved: TerminalQuickCommand | undefined, fixed: TerminalQuickCommand) {
  if (!saved || saved.id !== fixed.id || saved.label !== fixed.label ||
      (saved.work_ref ? !fixed.work_ref || !sameWork(saved.work_ref, fixed.work_ref) : fixed.work_ref !== undefined))
    return false;
  if (saved.action === "agent-prompt")
    return fixed.action === "agent-prompt" && saved.client === fixed.client && saved.prompt === fixed.prompt;
  return fixed.action === undefined && saved.command === fixed.command && saved.append_enter === fixed.append_enter;
}

export function quickCommandInput(row: ShellQuickCommand, execute = row.append_enter) {
  const command = row.command.split(/\r\n|\r|\n/).map(line => line.trim()).filter(Boolean).join("; ");
  return command + (execute ? "\r" : "");
}
