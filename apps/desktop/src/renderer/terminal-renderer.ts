import type { IBuffer, Terminal } from "@xterm/xterm";
import type { SessionSnapshot } from "../agent-session-contract.ts";
import { sessionTranscript } from "../session-transcript.ts";

const CONTEXT_SCROLLBACK_ROWS = 800;
const CONTEXT_TEXT_LIMIT = 36_000;
const OMITTED_CONTEXT = "［已省略较早的终端输出］\n\n";

export type ContinuationOption = { label: string; draft: string };
export type NativeTerminalContinuation = { text: string; complete: boolean; thread_id: string; generation: number };
export type TerminalContinuation = {
  title?: string;
  options: ContinuationOption[];
  source: { session_id: string; generation: number; thread_id?: string; reply?:import("../shared/chat-continuation.ts").ReplyBoundary };
  assertCurrent(): void;
};

export function terminalContinuationOptions(snapshot: SessionSnapshot, output: string, native?: NativeTerminalContinuation): ContinuationOption[] {
  const messages = snapshot.thread_id ? sessionTranscript(snapshot).flatMap(entry => {
    if (entry.kind !== "message") return [];
    const { role, text, turn_id, delivery } = entry.message;
    if (role === "system" || !turn_id || !text.trim() || (delivery && delivery !== "accepted")) return [];
    return [`${role === "user" ? "作者" : "助手"}\n${text.trim()}`];
  }) : [];
  const options: ContinuationOption[] = [];
  const source = snapshot.title?.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").trim() || "终端会话";
  const add = (label: string, text: string, native = false) => {
    const content = text.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").trim();
    if (!content) return;
    let start = native ? 0 : Math.max(0, content.length - 9_000);
    if (start && /[\uDC00-\uDFFF]/.test(content[start])) start++;
    const excerpt = start ? "［已省略较早的内容］\n\n" + content.slice(start) : content;
    options.push({
      label,
      draft: `请根据原会话“${source}”的资料，简述已完成的工作并接续尚未完成的事项。\n下面的内容仅供回顾，请以当前作品和作者本次要求为准。\n\n${label}\n${excerpt}`,
    });
  };
  if (native?.text.trim()) add(native.complete ? "完整会话消息" : "原生会话消息节选", native.text, true);
  else add("已同步的会话消息", messages.join("\n\n"));
  add("最近的终端输出", output);
  return options;
}

/** 读取已经渲染的单元格，合并软折行并排除控制报文。 */
export function readTerminalContext(terminal: Pick<Terminal, "buffer" | "cols">): string {
  const {active, normal, alternate} = terminal.buffer;
  const firstRow = Math.max(0, normal.baseY - CONTEXT_SCROLLBACK_ROWS);
  const screens = [readScreen(normal, firstRow, terminal.cols)];
  if (active.type === "alternate") screens.push(readScreen(alternate, 0, terminal.cols));
  const content = screens.filter(Boolean).join("\n").trim();
  if (!content || (firstRow === 0 && content.length <= CONTEXT_TEXT_LIMIT)) return content;
  let start = Math.max(0, content.length - CONTEXT_TEXT_LIMIT + OMITTED_CONTEXT.length);
  const first = content.charCodeAt(start);
  if (first >= 0xdc00 && first <= 0xdfff) start++;
  return OMITTED_CONTEXT + content.slice(start);
}

function readScreen(buffer: IBuffer, firstRow: number, cols: number): string {
  const lines: string[] = [];
  let logicalLine = "";
  for (let row = firstRow; row < buffer.length; row++) {
    const line = buffer.getLine(row);
    if (!line) continue;
    const next = buffer.getLine(row + 1);
    // 宽字符无法放入行末时，xterm 在自动折行前保留一个空单元格。
    const lastCell = line.getCell(cols - 1);
    const widePadding = next?.isWrapped && next.getCell(0)?.getWidth() === 2 &&
      lastCell?.getWidth() === 1 && lastCell.getChars() === "";
    logicalLine += line.translateToString(false, 0, widePadding ? cols - 1 : cols);
    if (!next?.isWrapped) {
      lines.push(logicalLine.trimEnd());
      logicalLine = "";
    }
  }
  return lines.join("\n").trimEnd();
}

type Renderer = {
  _canvas?: HTMLCanvasElement; _gl?: { canvas?: HTMLCanvasElement }; _devicePixelRatio?: number;
  dimensions?: { device?: { canvas?: { width: number; height: number } } };
  handleDevicePixelRatioChange?: () => void; handleResize?: (cols: number, rows: number) => void;
};
/** 按 DPR 核验画布像素尺寸；隔离固定xterm版本的内部适配。 */
export function repairTerminalScale(terminal: Terminal) {
  const renderer = (terminal as unknown as { _core?: { _renderService?: { _renderer?: { value?: Renderer } } } })._core?._renderService?._renderer?.value;
  const canvas = renderer?._canvas ?? renderer?._gl?.canvas;
  const expected = renderer?.dimensions?.device?.canvas;
  const dpr = terminal.element?.ownerDocument.defaultView?.devicePixelRatio;
  if (!renderer || !canvas?.isConnected || !expected?.width || !dpr) return;
  const tolerance = Math.max(1, Math.ceil(dpr / 2));
  if (renderer._devicePixelRatio === dpr && Math.abs(canvas.width - expected.width) <= tolerance && Math.abs(canvas.height - expected.height) <= tolerance) return;
  renderer.handleDevicePixelRatioChange?.(); renderer.handleResize?.(terminal.cols, terminal.rows);
  terminal.clearTextureAtlas(); terminal.refresh(0, terminal.rows - 1);
}
