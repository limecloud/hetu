import { randomUUID } from "node:crypto";
import headless from "@xterm/headless";
import serialization from "@xterm/addon-serialize";
import unicode from "@xterm/addon-unicode11";
import { captureTerminalRegisters, serializeTerminalRows, terminalColorSequences, type TerminalCheckpoint, type TerminalCheckpointCore, type TerminalColorChange } from "../../shared/terminal-checkpoint.ts";
import { terminalInitialSize, terminalReplaySizeLimit, type TerminalReplaySize } from "../../shared/terminal-replay.ts";
import { captureTerminalLinks, type TerminalLinkCore } from "../../shared/terminal-checkpoint-links.ts";
import { captureTerminalIntensity } from "../../shared/terminal-checkpoint-intensity.ts";
import { crewTerminalArchiveBytes, type CrewTerminalArchive } from "../../shared/crew.ts";
import type { GeminiTerminalActivity } from "../../agent-session-contract.ts";
import type { TerminalPermission } from "./pty-host-protocol.ts";

const captureInterval = 128 * 1024;
const imageBudget = 384 * 1024;

/** 镜像只解析 PTY 输出，不接收输入或转发终端应答。 */
export class TerminalScreen {
  #terminal = new headless.Terminal({ ...terminalInitialSize, scrollback: 1000, allowProposedApi: true, disableStdin: true, logLevel: "off" });
  #serializer = new serialization.SerializeAddon();
  #core = (this.#terminal as unknown as {
    _core: TerminalCheckpointCore & TerminalLinkCore & {
      writeSync(text: string): void;
      _inputHandler: TerminalCheckpointCore["_inputHandler"] & { onColor(listener: (changes: TerminalColorChange[]) => void): { dispose(): void } };
    };
  })._core;
  #colors = new Map<number, [number, number, number]>();
  #image?: TerminalCheckpoint["image"];
  #offset = 0;
  #sizeChanges: TerminalReplaySize[] = [];
  #lastAttempt = 0;
  #synchronizedFrame = 0;
  #rang = false;
  geminiActivity?: GeminiTerminalActivity;
  geminiActivityId?: string;
  geminiPermission?: TerminalPermission;

  constructor(observeGemini = false) {
    this.#terminal.loadAddon(new unicode.Unicode11Addon());
    this.#terminal.unicode.activeVersion = "11";
    this.#terminal.loadAddon(this.#serializer);
    this.#terminal.onBell(() => { this.#rang = true; });
    if (observeGemini) this.#terminal.onTitleChange(title => {
      const previous = this.geminiActivity;
      // Gemini 的动态标题是活动状态，无法证明一个原生轮次已成功。
      this.geminiActivity = title.startsWith("◇  Ready (") ? "idle" :
        title.startsWith("✋  Action Required (") ? "permission" :
          /^(?:✦  |⏲  Working… \()/.test(title) ? "working" : undefined;
      if (this.geminiActivity !== previous) {
        this.geminiActivityId = this.geminiActivity === "working" || this.geminiActivity === "permission"
          ? randomUUID() : undefined;
      }
      // Keep the active wait identity across title repaints and PTY reattachments.
      this.geminiPermission = this.geminiActivity === "permission" && this.geminiActivityId
        ? this.geminiPermission ?? { id: this.geminiActivityId, firstSeen: Date.now() }
        : undefined;
    });
    this.#terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, params => {
      if (params.includes(2026)) ++this.#synchronizedFrame;
      return false;
    });
    this.#core._inputHandler.onColor(changes => {
      for (const change of changes) {
        if (change.type === 1) this.#colors.set(change.index, change.color);
        if (change.type !== 2) continue;
        if (change.index !== undefined) this.#colors.delete(change.index);
        else for (const index of this.#colors.keys()) {
          if (index < 256) this.#colors.delete(index);
        }
      }
    });
  }

  get synchronizedFrame() { return this.#synchronizedFrame; }

  tail(): CrewTerminalArchive {
    const buffer = this.#terminal.buffer.active;
    const lines: string[] = [];
    let bytes = 0;
    let row = buffer.length - 1;
    for (; row >= 0 && lines.length < 200; --row) {
      const line = buffer.getLine(row)?.translateToString(true).replace(/[\x00-\x1f\x7f-\x9f]/g, "") ?? "";
      if (!line && !lines.length) continue;
      bytes += Buffer.byteLength(line) + (lines.length ? 1 : 0);
      if (bytes > crewTerminalArchiveBytes) break;
      lines.push(line);
    }
    return { text: lines.reverse().join("\n"), truncated: row >= 0 };
  }

  write(text: string, end: number) {
    this.#rang = false;
    this.#core.writeSync(text);
    if (end - this.#lastAttempt >= captureInterval) {
      this.#lastAttempt = end;
      this.#capture(end);
    }
    return this.#rang;
  }

  resize(cols: number, rows: number, end: number) {
    this.#terminal.resize(cols, rows);
    if (this.#sizeChanges.at(-1)?.offset === end) this.#sizeChanges.pop();
    this.#sizeChanges.push({ offset: end, cols, rows });
    if (this.#sizeChanges.length === terminalReplaySizeLimit) {
      if (!this.#capture(end)) {
        this.#image = undefined;
        this.#sizeChanges = [];
      }
    }
  }

  clear(end: number) {
    const parser = this.#core._inputHandler._parser;
    if (parser.currentState !== parser.initialState || this.#terminal.modes.synchronizedOutputMode)
      throw Object.assign(Error("终端正在重绘，请稍后清屏。"), {notSent: true});
    this.#terminal.clear();
    this.#image = undefined;
    this.#sizeChanges = [];
    this.#lastAttempt = end;
    this.#capture(end);
  }

  codexPrompt(): "empty" | "occupied" | undefined {
    const terminal = this.#terminal;
    const { currentState, initialState } = this.#core._inputHandler._parser;
    if (currentState !== initialState || terminal.modes.synchronizedOutputMode || this.#core.coreService.isCursorHidden)
      return;
    const { type, cursorX, cursorY, baseY } = terminal.buffer.active;
    if (type !== "alternate" || cursorY < 1 || cursorY >= terminal.rows - 2) return;
    const line = terminal.buffer.active.getLine(baseY + cursorY);
    const prompt = line?.getCell(0);
    if (!line || !prompt?.isBold() || prompt.getChars() !== "›" || line.isWrapped) return;
    let placeholder = false;
    for (let column = 2; column < terminal.cols; ++column) {
      const cell = line.getCell(column);
      if (!cell?.getChars().trim()) continue;
      if (!cell.isDim()) return "occupied";
      placeholder = true;
    }
    if (cursorX !== 2 || !placeholder) return;
    const nextLine = terminal.buffer.active.getLine(baseY + cursorY + 1)?.translateToString(true).trim();
    if (nextLine) {
      const divider = "─".repeat(terminal.cols);
      const previousLine = terminal.buffer.active.getLine(baseY + cursorY - 1)?.translateToString(true);
      if (nextLine !== divider || previousLine !== divider) return;
    }
    for (let row = cursorY + 2; row < terminal.rows; ++row) {
      const footer = terminal.buffer.active.getLine(baseY + row)?.translateToString(true) ?? "";
      if (/(?:^|\s)\? for shortcuts(?: {2,}⚠\uFE0F? [1-9]\d* warnings? · f2 to view)?\s*$/.test(footer)) return "empty";
    }
  }

  claudePrompt(includeRunning=false): "empty" | "pasted" | "running" | undefined {
    const terminal = this.#terminal;
    const parser = this.#core._inputHandler._parser;
    // Claude draws its own cursor while leaving the terminal cursor hidden.
    if (parser.currentState !== parser.initialState || terminal.modes.synchronizedOutputMode ||
        !terminal.modes.bracketedPasteMode) return;
    const { baseY, cursorX, cursorY } = terminal.buffer.active;
    const line = (row: number) => terminal.buffer.active.getLine(baseY + row)?.translateToString(true).trim() ?? "";
    if (cursorY < 1 || cursorY + 2 >= terminal.rows || !line(cursorY).startsWith("❯") ||
        !/^─{8,}$/.test(line(cursorY - 1)) || !/^─{8,}$/.test(line(cursorY + 1))) return;
    const footer = line(cursorY + 2);
    if(includeRunning&&cursorX===2&&line(cursorY)==="❯"&&/^esc to interrupt$/i.test(footer))return "running";
    if (/esc to (?:interrupt|cancel)|enter to confirm/i.test(footer)) return;
    if (cursorX === 2 && line(cursorY) === "❯" &&
        /\? for shortcuts|\(shift\+tab to cycle\)/.test(footer)) return "empty";
    if (cursorX > 2 && /^❯\s+\[Pasted text #\d+ \+\d+ lines?\]$/.test(line(cursorY)) &&
        footer === "paste again to expand") return "pasted";
  }

  openCodePromptEmpty() {
    const terminal = this.#terminal;
    const {currentState, initialState} = this.#core._inputHandler._parser;
    if (currentState !== initialState || terminal.modes.synchronizedOutputMode || !terminal.modes.bracketedPasteMode ||
        this.#core.coreService.isCursorHidden) return false;
    const {type, baseY, cursorX, cursorY} = terminal.buffer.active;
    if (type !== "alternate" || cursorX !== 5 || cursorY < 1 || cursorY + 4 >= terminal.rows) return false;
    const line = (row: number, end?: number) =>
      terminal.buffer.active.getLine(baseY + row)?.translateToString(true, 0, end) ?? "";
    const divider = line(cursorY + 3).match(/^ *╹▀{8,}/)?.[0];
    if (!divider || !/\bctrl\+p commands(?:\s|$)/.test(line(cursorY + 4))) return false;
    const inputRow = (row: number) => line(row, divider.length).trim();
    return inputRow(cursorY - 1) === "┃" && inputRow(cursorY) === "┃" && inputRow(cursorY + 1) === "┃" &&
      inputRow(cursorY + 2).startsWith("┃");
  }

  geminiPrompt(expected?: string): "empty" | "occupied" | "unfocused-empty" | undefined {
    const terminal = this.#terminal;
    const { currentState, initialState } = this.#core._inputHandler._parser;
    if (this.geminiActivity !== "idle" || currentState !== initialState ||
        terminal.modes.synchronizedOutputMode || !terminal.modes.bracketedPasteMode) return;
    const buffer = terminal.buffer.active;
    const { baseY, cursorX, cursorY } = buffer;
    const line = (row: number) => buffer.getLine(baseY + row)?.translateToString(true).trimEnd() ?? "";
    const placeholder = " >   Type your message or @path/to/file";
    const activeLine = buffer.getLine(baseY + cursorY);
    // Gemini hides the hardware cursor and inverts the focused editor cell.
    if (!activeLine?.getCell(cursorX)?.isInverse()) {
      if (!terminal.modes.sendFocusMode) return;
      for (let row = Math.min(cursorY,terminal.rows - 2); row > 0; --row) {
        if (!/^▀{8,}$/.test(line(row + 1))) continue;
        if (line(row) === placeholder && /^▄{8,}$/.test(line(row - 1)) &&
            !buffer.getLine(baseY + row)?.getCell(3)?.isInverse()) return "unfocused-empty";
        return;
      }
      return;
    }
    if (cursorX < 3 || cursorY < 1 || cursorY >= terminal.rows - 1) return;
    let first = cursorY;
    while (first > 1 && !/^▄{8,}$/.test(line(first - 1))) --first;
    const prompt = line(first);
    if (!prompt.startsWith(" > ") || !/^▄{8,}$/.test(line(first - 1))) return;
    let last = cursorY;
    while (last + 1 < terminal.rows && !/^▀{8,}$/.test(line(last + 1))) ++last;
    if (last + 1 >= terminal.rows) return;
    if (first === last && prompt === placeholder)
      return cursorX === 3 ? "empty" : undefined;
    if (cursorX <= 3 || first === last && prompt.length <= 3) return;
    if (expected !== undefined) {
      if (cursorY !== last || line(last) !== activeLine.translateToString(true, 0, cursorX).trimEnd()) return;
      // Gemini 在边框内为提示符、左右留白、滚动条与光标保留六列。
      const width = line(first - 1).length - 6;
      if (line(last + 1).length !== width + 6) return;
      const source = expected.replace(/\r\n?/g, "\n");
      if (/\[Pasted Text: \d+ (?:lines|chars)(?: #\d+)?\]/.test(source)) return;
      let offset = 0, previousWidth = 0;
      for (let row = first; row <= last; row++) {
        const text = line(row);
        if (row > first && text && !text.startsWith("   ")) return;
        const content = text.slice(3);
        const cells = buffer.getLine(baseY + row)!;
        if (row > first) {
          if (source[offset] === "\n") offset++;
          else if (source[offset] === " ") {
            let wordWidth = 0;
            while (wordWidth < width) {
              const char = cells.getCell(3 + wordWidth);
              if (!char?.getChars() || char.getChars() === " " || !char.getWidth()) break;
              wordWidth += char.getWidth();
            }
            if (!wordWidth || previousWidth + 1 + wordWidth <= width) return;
            offset++;
          } else if (!content || previousWidth + (cells.getCell(3)?.getWidth() ?? 0) <= width) return;
        }
        if (!source.startsWith(content, offset)) return;
        offset += content.length;
        previousWidth = cells.length;
        while (previousWidth > 3 && !cells.getCell(previousWidth - 1)?.getChars()?.trim()) previousWidth--;
        previousWidth = previousWidth > 3 ? previousWidth - 4 + cells.getCell(previousWidth - 1)!.getWidth() : 0;
        if (previousWidth > width) return;
      }
      if (offset !== source.length) return;
    }
    return "occupied";
  }

  #capture(end: number) {
    const parser = this.#core._inputHandler._parser;
    if (parser.currentState !== parser.initialState) return false;
    let scrollback = 1000;
    const colors = terminalColorSequences(this.#colors);
    let ansi: string;
    let links: ReturnType<typeof captureTerminalLinks>;
    let wraps: TerminalCheckpoint["image"]["wraps"];
    let intensity: ReturnType<typeof captureTerminalIntensity>;
    for (;;) {
      const rows = serializeTerminalRows(this.#core, this.#terminal.rows, scrollback,
        () => this.#serializer.serialize({ scrollback }));
      ansi = rows.ansi + colors;
      wraps = rows.wraps;
      links = captureTerminalLinks(this.#core, scrollback, this.#terminal.cols);
      intensity = captureTerminalIntensity(this.#core, this.#terminal.cols, this.#terminal.rows, scrollback);
      const bytes = Buffer.byteLength(ansi) + (links ? Buffer.byteLength(JSON.stringify(links)) : 0)
        + (wraps ? Buffer.byteLength(JSON.stringify(wraps)) : 0)
        + (intensity ? Buffer.byteLength(JSON.stringify(intensity)) : 0);
      if (links !== null && intensity !== null && bytes <= imageBudget) break;
      if (scrollback === 0) return false;
      scrollback = scrollback <= 32 ? 0 : Math.floor(scrollback / 2);
    }
    this.#offset = end;
    this.#image = {
      ansi,
      cols: this.#terminal.cols,
      rows: this.#terminal.rows,
      registers: captureTerminalRegisters(this.#core),
      links,
      wraps,
      intensity,
    };
    this.#sizeChanges = [];
    return true;
  }

  checkpoint(start: number, end: number): TerminalCheckpoint | undefined {
    if (!this.#image || end !== this.#offset || this.#sizeChanges.length) this.#capture(end);
    const image = this.#image;
    if (!image || this.#offset < start) return undefined;
    const sizes: TerminalReplaySize[] = [{ offset: 0, cols: image.cols, rows: image.rows }];
    for (const { offset, cols, rows } of this.#sizeChanges) {
      const size = { offset: offset - this.#offset, cols, rows };
      if (size.offset === 0) sizes[0] = size;
      else sizes.push(size);
    }
    return { offset: this.#offset, sizes, image };
  }

  dispose() { this.#terminal.dispose(); }
}
