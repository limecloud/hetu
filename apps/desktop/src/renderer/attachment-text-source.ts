// Portions copyright (c) 2026 Lovecast Inc. MIT licensed. See Third-party-MIT.txt in the package licenses.
import {decodeAttachmentText} from "./attachment-bytes.ts"

const SEAM_BYTES = 1024
const ATTACHMENT_TEXT_BLOCK_BYTES = 15 * 1024 - 8
export type AttachmentTextWindow = {
  block: number
  row: number
  rows: number
  fraction?: number
  tail?: boolean
}

function attachmentTextSegments(text: string): string[] {
  const segments: string[] = []
  let line = ''
  let columns = 0
  for (const character of text) {
    line += character
    columns++
    if (character === '\n' || columns === 256) {
      segments.push(line)
      line = ''
      columns = 0
    }
  }
  if (line || !segments.length) {
    segments.push(line)
  }
  return segments
}

export class AttachmentTextSource {
  private readonly blocks = new Map<number, string[]>()
  disposed = false

  constructor(
    readonly size: number,
    private readonly read: (offset: number, limit: number) => Promise<Uint8Array>,
    private readonly publish: (error?: unknown) => void,
  ) {}

  dispose(): void {
    this.disposed = true
    this.demand = null
    this.blocks.clear()
  }

  get blockCount(): number {
    return Math.max(1, Math.ceil(this.size / ATTACHMENT_TEXT_BLOCK_BYTES))
  }

  private async block(index: number) {
    let segments = this.blocks.get(index) ?? (this.rowCounts.get(index) === 0 ? [] : undefined)
    if (!segments) {
      const offset = index * ATTACHMENT_TEXT_BLOCK_BYTES
      const start = Math.max(0, offset - 3)
      const bytes = await this.read(start, ATTACHMENT_TEXT_BLOCK_BYTES + SEAM_BYTES + 6)
      if (this.disposed) return
      const eof = start + bytes.length === this.size
      // 相邻块应独立计算出同一个边界，避免截断 UTF-8 字符或 CRLF。
      const boundary = (at: number) => {
        let aligned = Math.min(at, bytes.length)
        while (aligned < bytes.length && (bytes[aligned]! & 0xc0) === 0x80) {
          aligned++
        }
        if (!at || bytes[at - 1] === 10 || (bytes[at - 1] === 13 && bytes[at] !== 10)) {
          return aligned
        }
        const limit = Math.min(bytes.length, at + SEAM_BYTES)
        for (let end = aligned; end < limit; end++) {
          if (bytes[end] === 10) {
            return end + 1
          }
          if (bytes[end] === 13) {
            return end + (bytes[end + 1] === 10 ? 2 : 1)
          }
        }
        return eof && bytes.length <= at + SEAM_BYTES ? bytes.length : aligned
      }
      const from = boundary(offset - start)
      const to = boundary(offset + ATTACHMENT_TEXT_BLOCK_BYTES - start)
      const text = decodeAttachmentText(bytes.subarray(from, to))
      segments = text
        ? attachmentTextSegments(text.replace(/\r\n?/g, '\n'))
        : this.size === 0
          ? ['']
          : []
      this.blocks.set(index, segments)
    }
    this.rowCounts.set(index, segments.length)
    this.rowWidths.set(
      index,
      Math.max(
        0,
        ...segments.map((row) =>
          Array.from(row).reduce(
            (units, character) =>
              units +
              (character === '\n'
                ? 0
                : character === '\t'
                  ? 8
                  : character.codePointAt(0)! > 127
                    ? 2
                    : 1),
            0
          )
        )
      )
    )
    const keep = this.demand ? this.windowBlocks(this.demand) : [index]
    for (const key of this.blocks.keys()) {
      if (!keep.includes(key)) {
        this.blocks.delete(key)
      }
    }
  }

  private readonly rowCounts = new Map<number, number>()
  private readonly rowWidths = new Map<number, number>()
  get displayUnits(): number {
    return Math.max(0, ...this.rowWidths.values())
  }
  private demand: AttachmentTextWindow | null = null
  private failed = false
  private reading = false

  cachedBlock(index: number): readonly string[] | undefined {
    return this.blocks.get(index) ?? (this.rowCounts.get(index) === 0 ? [] : undefined)
  }
  rowCount(index: number): number {
    return this.rowCounts.get(index) ?? Math.ceil(ATTACHMENT_TEXT_BLOCK_BYTES / 256)
  }

  rowKnown(index: number): boolean {
    return this.rowCounts.has(index)
  }
  private windowBlocks(window: AttachmentTextWindow): number[] {
    const indices: number[] = []
    let remaining = window.rows
    let index = window.tail ? this.blockCount - 1 : window.block
    while (index >= 0 && index < this.blockCount && remaining > 0) {
      const count = this.rowCount(index)
      const first =
        index === window.block && !window.tail
          ? Math.floor(window.fraction === undefined ? window.row : window.fraction * count)
          : 0
      if (count) {
        indices.push(index)
      }
      remaining -= Math.max(0, count - first)
      index += window.tail ? -1 : 1
    }
    return indices
  }

  // 滚动时只保留最新可见范围的读取需求。
  requestViewport(window: AttachmentTextWindow): void {
    if (this.disposed) return
    this.demand = window
    if (this.failed) return
    const keep = this.windowBlocks(window)
    for (const key of this.blocks.keys()) {
      if (!keep.includes(key)) {
        this.blocks.delete(key)
      }
    }
    if (!this.reading) {
      void this.drainViewport()
    }
  }
  retry(): void {
    this.failed = false
    if (!this.reading && this.demand) void this.drainViewport()
  }
  private async drainViewport(): Promise<void> {
    this.reading = true
    let changed = false
    try {
      while (this.demand && !this.disposed && !this.failed) {
        const next = this.windowBlocks(this.demand).find(index => !this.cachedBlock(index))
        if (next === undefined) {
          this.demand = null
          if (changed) this.publish()
          continue
        }
        try {
          await this.block(next)
          changed = true
        } catch (error) {
          if (this.demand && !this.disposed && this.windowBlocks(this.demand).includes(next)) {
            this.failed = true
            this.publish(error)
          }
        }
      }
    } finally {
      this.reading = false
    }
  }
}
