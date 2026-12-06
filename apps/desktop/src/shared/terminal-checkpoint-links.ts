// xterm 的链接随缓冲区行标记回收。恢复时使用同一注册表并为当前屏和历史行补回标记。
type Link = { uri: string; id?: string };
type Range = { row: number; from: number; to: number; link: number };
type Attributes = { fg: number; bg: number; extended: { urlId: number; clone(): Attributes["extended"] } };
type Cell = Attributes & { content: number; combinedData: string };
type Line = {
  length: number;
  getFg(column: number): number;
  getBg(column: number): number;
  hasContent(column: number): number;
  loadCell(column: number, cell: Cell): Cell;
  setCell(column: number, cell: Cell): void;
};
type ScreenBuffer = { ybase: number; y: number; lines: { length: number; get(row: number): Line | undefined }; getNullCell(): Cell };
export type TerminalLinkCore = {
  buffers: { normal: ScreenBuffer; alt: ScreenBuffer; _activeBuffer: ScreenBuffer };
  _oscLinkService: {
    _dataByLinkId: { size: number };
    getLinkData(id: number): Link | undefined;
    registerLink(link: Link): number;
    addLineToLink(id: number, row: number): void;
  };
  _inputHandler: { _curAttrData: Attributes & { updateExtended(): void } };
};
export type TerminalLinks = { data: Link[]; normal: Range[]; alternate: Range[]; current?: number };

const hasExtended = 0x10000000;
// 两块屏幕与链接共同占用检查点，链接另设预算以限制逐格恢复成本。
const linkBudget = 96 * 1024;

export function captureTerminalLinks(core: TerminalLinkCore, scrollback: number, columns: number): TerminalLinks | null | undefined {
  const service = core._oscLinkService;
  if (!service._dataByLinkId.size) return;
  const data: Link[] = [];
  const ids = new Map<number, number>();
  let units = 0;
  const remember = (id: number) => {
    const existing = ids.get(id);
    if (existing !== undefined) return existing;
    const link = service.getLinkData(id);
    if (!link) return undefined;
    units += JSON.stringify(link).length;
    ids.set(id, data.length);
    data.push(link);
    return data.length - 1;
  };
  const ranges = (buffer: ScreenBuffer, first: number) => {
    const result: Range[] = [];
    const cell = { ...buffer.getNullCell() };
    for (let row = first; row < buffer.lines.length && units <= linkBudget; row++) {
      const line = buffer.lines.get(row);
      if (!line) continue;
      let active = 0, from = 0;
      const end = Math.min(columns, line.length);
      for (let col = 0; col <= end; col++) {
        if (col < end) line.loadCell(col, cell);
        const id = col < end && (cell.bg & hasExtended) ? cell.extended.urlId : 0;
        if (id === active) continue;
        const link = active ? remember(active) : undefined;
        if (link !== undefined) {
          result.push({ row: row - buffer.ybase, from, to: col, link });
          units += 40;
        }
        active = id;
        from = col;
      }
    }
    return result;
  };
  const { normal, alt, _activeBuffer } = core.buffers;
  const current = remember(core._inputHandler._curAttrData.extended.urlId);
  const saved = {
    data,
    normal: ranges(normal, Math.max(0, normal.ybase - scrollback)),
    alternate: _activeBuffer === alt ? ranges(alt, 0) : [],
    current,
  };
  if (units > linkBudget) return null;
  if (data.length) return saved;
}

export function restoreTerminalLinks(core: TerminalLinkCore, links: TerminalLinks) {
  const buffers = core.buffers;
  const original = buffers._activeBuffer;
  const service = core._oscLinkService;
  const restore = (buffer: ScreenBuffer, ranges: Range[]) => {
    buffers._activeBuffer = buffer;
    const registered = new Map<number, number>();
    const cell = { ...buffer.getNullCell() };
    const emptyAttributes = cell.extended.clone();
    for (const { row, from, to, link } of ranges) {
      const index = row + buffer.ybase;
      if (index < 0 || index >= buffer.lines.length) continue;
      const line = buffer.lines.get(index);
      if (!line || !links.data[link]) continue;
      let id = registered.get(link);
      if (id === undefined) {
        // 在实际保留的行登记，包括光标上方的历史行。
        const y = buffer.y;
        try {
          buffer.y = row;
          id = service.registerLink(links.data[link]);
        } finally { buffer.y = y; }
        registered.set(link, id);
      }
      service.addLineToLink(id, index);
      for (let col = from; col < Math.min(line.length, to); col++) {
        line.loadCell(col, cell);
        cell.extended = (cell.bg & hasExtended ? cell.extended : emptyAttributes).clone();
        cell.extended.urlId = id;
        cell.bg |= hasExtended;
        line.setCell(col, cell);
      }
    }
    return registered;
  };
  try {
    const normal = restore(buffers.normal, links.normal);
    const alternate = original === buffers.alt ? restore(buffers.alt, links.alternate) : undefined;
    buffers._activeBuffer = original;
    const link = links.current;
    if (link === undefined || !links.data[link]) return;
    const registered = original === buffers.normal ? normal : alternate;
    const attributes = core._inputHandler._curAttrData;
    attributes.extended = attributes.extended.clone();
    attributes.extended.urlId = registered?.get(link) ?? service.registerLink(links.data[link]);
    service.addLineToLink(attributes.extended.urlId, original.ybase + original.y);
    attributes.updateExtended();
  } finally {
    buffers._activeBuffer = original;
  }
}
