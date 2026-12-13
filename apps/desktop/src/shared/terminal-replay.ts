import {clipSessionText} from "./external-message.ts";

export const ptyReplayLimit = 1_000_000;
export function terminalReplayTail(text:string){
  return clipSessionText(text,ptyReplayLimit,true);
}

export type TerminalReplaySize = { offset: number; cols: number; rows: number };

export const terminalInitialSize = { cols: 100, rows: 30 };
export const terminalReplaySizeLimit = 256;

const resetKeyboard = "\x1b[<99u\x1b[=0u";

/** Restore input modes without erasing the normal screen. */
export function terminalInputModeReset(keepFocusReporting: boolean): string {
  const focus = keepFocusReporting ? "" : "\x1b[?1004l";
  // Cancel incomplete control strings, release synchronized output and reset both keyboard stacks.
  return "\x18\x1b[?2026l" + resetKeyboard + "\x1b7\x1b[?1049l" +
    "\x1b[?9;1000;1002;1003;1005;1006;1015;1016l" + focus +
    "\x1b[?2004;1;66l\x1b[?25h\x1b[0 q" + resetKeyboard + "\x1b[>4m\x1b[0m\x1b7";
}

export async function replayTerminal(
  text: string,
  sizes: TerminalReplaySize[] | undefined,
  terminal: { resize(cols: number, rows: number): void; write(text: string): Promise<void> },
) {
  if (!sizes?.length) {
    await terminal.write(text);
    return;
  }
  if (sizes.length > terminalReplaySizeLimit || sizes[0].offset !== 0 || sizes.some((size, index) =>
    !Number.isSafeInteger(size.offset) || size.offset > text.length || index > 0 && size.offset <= sizes[index - 1].offset ||
    !Number.isInteger(size.cols) || size.cols < 2 || size.cols > 1000 ||
    !Number.isInteger(size.rows) || size.rows < 2 || size.rows > 500
  )) throw Error("终端输出的尺寸记录无法核对。");
  for (const [index, size] of sizes.entries()) {
    terminal.resize(size.cols, size.rows);
    const end = sizes[index + 1]?.offset ?? text.length;
    if (end > size.offset) await terminal.write(text.slice(size.offset, end));
  }
}

export function validTerminalQuote(text: unknown): text is string {
  return typeof text === "string" && !!text.trim() && new TextEncoder().encode(text).length <= 32_000 &&
    !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(text);
}

export function terminalAcceptsQuote(client: string | undefined) {
  return client === "codex" || client === "claude-code" || client === "claude-agent-teams" || client === "pi" ||
    client === "gemini" || client === "opencode" || client === "opencode2";
}
