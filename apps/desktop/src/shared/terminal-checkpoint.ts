import { replayTerminal, type TerminalReplaySize } from "./terminal-replay.ts";
import { restoreTerminalLinks, type TerminalLinkCore, type TerminalLinks } from "./terminal-checkpoint-links.ts";
import { restoreTerminalIntensity, type TerminalIntensity } from "./terminal-checkpoint-intensity.ts";

type CharacterMap = Record<string, string>;
type BufferState = {
  lines: { length: number; get(row: number): { isWrapped: boolean } | undefined };
  x: number;
  y: number;
  ybase: number;
  savedX: number;
  savedY: number;
  scrollTop: number;
  scrollBottom: number;
  tabs: Record<number, boolean>;
  savedCharset?: CharacterMap;
  savedCurAttrData: { fg: number; bg: number };
};

// xterm 的浏览器端与无头端固定同版。这里集中适配 ANSI 无法还原的输入状态。
export type TerminalCheckpointCore = {
  buffers: { normal: BufferState; alt: BufferState };
  coreService: { isCursorHidden: boolean; decPrivateModes: { origin: boolean } };
  coreMouseService: { activeEncoding: string };
  _charsetService: { charset?: CharacterMap; _charsets: Array<CharacterMap | undefined>; glevel: number };
  _inputHandler: { _parser: { currentState: number; initialState: number; precedingJoinState: number } };
};

/** 将无头解析端收到的 OSC 颜色事件固定为完整的颜色变更序列。 */
export type TerminalColorChange =
  | { type: 0; index: number }
  | { type: 1; index: number; color: [number, number, number] }
  | { type: 2; index?: number };

export const resetTerminalColors = "\x1b]104\x07\x1b]110\x07\x1b]111\x07\x1b]112\x07";

export function terminalColorSequences(colors: ReadonlyMap<number, [number, number, number]>) {
  return Array.from(colors, ([index, rgb]) => {
    const command = index < 256 ? "4;" + index : String(10 + index - 256);
    const color = rgb.map(channel => channel.toString(16).padStart(2, "0")).join("/");
    return "\x1b]" + command + ";rgb:" + color + "\x07";
  }).join("");
}

function captureBuffer(buffer: BufferState) {
  return {
    x: buffer.x,
    y: buffer.y,
    savedX: buffer.savedX,
    savedRow: buffer.savedY - buffer.ybase,
    scrollTop: buffer.scrollTop,
    scrollBottom: buffer.scrollBottom,
    tabs: { ...buffer.tabs },
    savedCharset: buffer.savedCharset,
    savedAttributes: { fg: buffer.savedCurAttrData.fg, bg: buffer.savedCurAttrData.bg },
  };
}

export function captureTerminalRegisters(core: TerminalCheckpointCore) {
  return {
    normal: captureBuffer(core.buffers.normal),
    alternate: captureBuffer(core.buffers.alt),
    originMode: core.coreService.decPrivateModes.origin,
    cursorHidden: core.coreService.isCursorHidden,
    mouseEncoding: core.coreMouseService.activeEncoding,
    joins: core._inputHandler._parser.precedingJoinState,
    charset: core._charsetService.charset,
    charsets: Array.from(core._charsetService._charsets, value => value ?? null),
    charsetLevel: core._charsetService.glevel,
  };
}

type TerminalWraps = { normal: number[]; alternate: number[] };

function restoreWrappedRows(buffer: BufferState, rows: number[]) {
  for (const row of rows) {
    const index = buffer.ybase + row;
    if (index < 0 || index >= buffer.lines.length) continue;
    const line = buffer.lines.get(index);
    if (line) line.isWrapped = true;
  }
}

export function serializeTerminalRows(
  core: TerminalCheckpointCore,
  visibleRows: number,
  scrollback: number,
  serialize: () => string,
) {
  const { normal, alt } = core.buffers;
  const wraps: TerminalWraps = { normal: [], alternate: [] };
  const clearWraps = (buffer: BufferState, first: number, rows: number[]) => {
    for (let index = first; index < buffer.lines.length; index++) {
      const line = buffer.lines.get(index);
      if (!line?.isWrapped) continue;
      rows.push(index - buffer.ybase);
      line.isWrapped = false;
    }
  };
  // 序列化器会写入占位字符来强制换行，在空续行中可能留下可见字符。
  // 先按物理行序列化，再按行恢复 xterm 的自动换行标记。
  try {
    clearWraps(normal, Math.max(0, normal.lines.length - visibleRows - scrollback), wraps.normal);
    clearWraps(alt, 0, wraps.alternate);
    return { ansi: serialize(), wraps: wraps.normal.length || wraps.alternate.length ? wraps : undefined };
  } finally {
    restoreWrappedRows(normal, wraps.normal);
    restoreWrappedRows(alt, wraps.alternate);
  }
}

export type TerminalCheckpoint = {
  offset: number;
  sizes: TerminalReplaySize[];
  image: {
    ansi: string;
    cols: number;
    rows: number;
    registers: ReturnType<typeof captureTerminalRegisters>;
    links?: TerminalLinks;
    wraps?: TerminalWraps;
    intensity?: TerminalIntensity;
  };
};

function restoreBuffer(buffer: BufferState, state: ReturnType<typeof captureBuffer>) {
  buffer.x = state.x;
  buffer.y = state.y;
  buffer.savedX = state.savedX;
  buffer.savedY = buffer.ybase + state.savedRow;
  buffer.scrollTop = state.scrollTop;
  buffer.scrollBottom = state.scrollBottom;
  buffer.tabs = state.tabs;
  buffer.savedCharset = state.savedCharset;
  buffer.savedCurAttrData.fg = state.savedAttributes.fg;
  buffer.savedCurAttrData.bg = state.savedAttributes.bg;
}

export async function restoreTerminalCheckpoint(
  checkpoint: TerminalCheckpoint,
  text: string,
  end: number,
  terminal: { resize(cols: number, rows: number): void; write(text: string): Promise<void>; core: TerminalCheckpointCore },
) {
  const start = end - text.length;
  const { offset, image, sizes } = checkpoint;
  if (!Number.isSafeInteger(offset) || offset < start || offset > end ||
      !Number.isInteger(image.cols) || image.cols < 2 || image.cols > 1000 ||
      !Number.isInteger(image.rows) || image.rows < 2 || image.rows > 500) {
    throw Error("终端检查点与原输出不连续。");
  }
  terminal.resize(image.cols, image.rows);
  await terminal.write(image.ansi);
  const state = image.registers;
  const core = terminal.core;
  restoreBuffer(core.buffers.normal, state.normal);
  restoreBuffer(core.buffers.alt, state.alternate);
  if (image.wraps) {
    restoreWrappedRows(core.buffers.normal, image.wraps.normal);
    restoreWrappedRows(core.buffers.alt, image.wraps.alternate);
  }
  core.coreService.decPrivateModes.origin = state.originMode;
  core.coreService.isCursorHidden = state.cursorHidden;
  core.coreMouseService.activeEncoding = state.mouseEncoding;
  core._inputHandler._parser.precedingJoinState = state.joins;
  core._charsetService.glevel = state.charsetLevel;
  core._charsetService._charsets = state.charsets.map(value => value ?? undefined);
  core._charsetService.charset = state.charset;
  if (image.links) restoreTerminalLinks(core as TerminalCheckpointCore & TerminalLinkCore, image.links);
  if (image.intensity) restoreTerminalIntensity(core as TerminalCheckpointCore & TerminalLinkCore, image.intensity, image.cols);
  await replayTerminal(text.slice(offset - start), sizes, terminal);
}
