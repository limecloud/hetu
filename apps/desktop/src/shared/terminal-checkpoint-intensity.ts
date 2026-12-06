import type { TerminalLinkCore } from "./terminal-checkpoint-links.ts";

type Screen = TerminalLinkCore["buffers"]["normal"];
type IntensityRun = [row: number, start: number, end: number, mask: number, blankForeground?: number];
export type TerminalIntensity = { normal: IntensityRun[]; alternate: IntensityRun[]; pen: number };

// xterm 6.0 BufferLine stores bold on the foreground and dim on the background.
const intensityBit = 0x08000000;
const runLimit = 32_768;

function intensity(fg: number, bg: number) {
  return (fg & intensityBit ? 1 : 0) | (bg & intensityBit ? 2 : 0);
}

function setIntensity(cell: { fg: number; bg: number }, mask: number) {
  cell.fg = (cell.fg & ~intensityBit) | (mask & 1 ? intensityBit : 0);
  cell.bg = (cell.bg & ~intensityBit) | (mask & 2 ? intensityBit : 0);
}

export function captureTerminalIntensity(
  core: TerminalLinkCore, cols: number, rows: number, scrollback: number,
): TerminalIntensity | null | undefined {
  let remaining = runLimit;
  const capture = (buffer: Screen, first: number) => {
    const runs: IntensityRun[] = [];
    for (let index = first; index < buffer.lines.length; index++) {
      const line = buffer.lines.get(index);
      if (!line) continue;
      const width = Math.min(cols, line.length);
      let start = 0, previousMask = 0, previousBlankForeground = 0;
      for (let col = 0; col <= width; col++) {
        const fg = col < width ? line.getFg(col) : 0;
        const mask = col < width ? intensity(fg, line.getBg(col)) : 0;
        // ANSI 擦除会丢弃空单元格的前景色和反色等前景属性。
        const blankForeground = fg && !line.hasContent(col) ? (fg & ~intensityBit) >>> 0 : 0;
        if (mask === previousMask && blankForeground === previousBlankForeground) continue;
        if (previousMask || previousBlankForeground) {
          if (remaining-- === 0) return null;
          const run: IntensityRun = [index - buffer.ybase, start, col, previousMask];
          if (previousBlankForeground) run.push(previousBlankForeground);
          runs.push(run);
        }
        start = col;
        previousMask = mask;
        previousBlankForeground = blankForeground;
      }
    }
    return runs;
  };
  const { normal, alt } = core.buffers;
  const normalRuns = capture(normal, Math.max(0, normal.lines.length - rows - scrollback));
  const alternate = normalRuns && capture(alt, 0);
  if (!normalRuns || !alternate) return null;
  const { fg, bg } = core._inputHandler._curAttrData;
  const pen = intensity(fg, bg);
  if (normalRuns.length || alternate.length || pen) return { normal: normalRuns, alternate, pen };
}

export function restoreTerminalIntensity(core: TerminalLinkCore, saved: TerminalIntensity, cols: number) {
  const restore = (buffer: Screen, runs: IntensityRun[]) => {
    // getNullCell() returns the buffer's shared fill cell, including for resize.
    const cell = { ...buffer.getNullCell() };
    let offset = 0;
    for (let index = 0; index < buffer.lines.length; index++) {
      const line = buffer.lines.get(index);
      if (!line) continue;
      const row = index - buffer.ybase;
      while (offset < runs.length && runs[offset][0] < row) offset++;
      for (let col = 0; col < Math.min(cols, line.length); col++) {
        let run = runs[offset];
        if (run?.[0] === row && col >= run[2]) run = runs[++offset];
        const applies = run?.[0] === row && col >= run[1] && col < run[2];
        const mask = applies ? run[3] : 0;
        const blankForeground = applies ? run[4] : undefined;
        const fg = line.getFg(col);
        if (intensity(fg, line.getBg(col)) === mask &&
            (blankForeground === undefined || ((fg & ~intensityBit) >>> 0) === blankForeground)) continue;
        line.loadCell(col, cell);
        if (blankForeground !== undefined && !line.hasContent(col)) cell.fg = blankForeground;
        setIntensity(cell, mask);
        line.setCell(col, cell);
      }
    }
  };
  // SGR 22 resets both flags. The serializer can lose a flag that should remain set.
  restore(core.buffers.normal, saved.normal);
  restore(core.buffers.alt, saved.alternate);
  setIntensity(core._inputHandler._curAttrData, saved.pen);
}
