/*!
Program status protocol and records (17fb16cbe82).
MIT License

Copyright (c) 2026 Lovecast Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/
// Program Status Protocol (OSC 7501) wire grammar: a program reports idle/working/blocked/done/error
// for itself (root record) or for ids beneath it. Spec: https://www.superlogical.com/rex/docs/build/program-status

import path from "node:path";
import { hostname } from "node:os";
import type { TerminalObservation } from "../../shared/terminal-observation.ts";

const isUtf8ByteLengthWithinLimit = (text: string, limit: number) => text.length <= limit && Buffer.byteLength(text) <= limit;

export const PROGRAM_STATUS_OSC_PREFIX = '\x1b]7501;'

const PROGRAM_STATUS_STATES = ['idle', 'working', 'done', 'blocked', 'error'] as const
export type ProgramStatusState = (typeof PROGRAM_STATUS_STATES)[number]

const PROGRAM_STATUS_KINDS = ['permission', 'question', 'auth'] as const
export type ProgramStatusKind = (typeof PROGRAM_STATUS_KINDS)[number]

/** The only bytes a supporting terminal ever writes back. Explicit lists so a later-revision
 *  program can tell exactly which states and kinds this terminal accepts. */
export const PROGRAM_STATUS_QUERY_REPLY = `${PROGRAM_STATUS_OSC_PREFIX}?:states=${PROGRAM_STATUS_STATES.join(',')}:kinds=${PROGRAM_STATUS_KINDS.join(',')}\x1b\\`

/** The spec caps the whole sequence at 4096 bytes; `ESC ] 7501 ;` and `ESC \\` take 9 of them. */
export const PROGRAM_STATUS_MAX_BODY_BYTES = 4087
const MAX_KEY_BYTES = 16
const MAX_MSG_ENCODED = 2732
const MAX_MSG_DECODED = 2048
const MAX_TITLE_ENCODED = 256
const MAX_TITLE_DECODED = 192
const MAX_ID_LENGTH = 128
const MAX_ID_DEPTH = 8
const MAX_APP_BYTES = 32

export type ProgramStatusReport = {
  /** Null addresses the root record. */
  id: string | null
  state: ProgramStatusState | 'clear'
  kind?: ProgramStatusKind
  progress?: number
  app?: string
  title?: string
  msg?: string
}

export type ProgramStatusMessage =
  | { type: 'query' }
  | { type: 'report'; report: ProgramStatusReport }

const KEY_RE = /^[a-z]+$/
const VALUE_RE = /^[A-Za-z0-9_.,+/=-]*$/
const SEGMENT_RE = /^[A-Za-z0-9_.+-]{1,32}$/
const APP_RE = /^[A-Za-z0-9_.+-]+$/
const PROGRESS_RE = /^0*(\d{1,3})$/
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/
// oxlint-disable-next-line no-control-regex -- the spec refuses decoded C0/DEL/C1 controls
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/

const utf8Decoder = new TextDecoder('utf-8', { fatal: true })

export function isProgramStatusState(value: unknown): value is ProgramStatusState {
  return PROGRAM_STATUS_STATES.some((state) => state === value)
}

export function isProgramStatusKind(value: unknown): value is ProgramStatusKind {
  return PROGRAM_STATUS_KINDS.some((kind) => kind === value)
}

/** Live states: the only ones whose reports may carry `progress`. */
export function programStatusStateCarriesProgress(state: ProgramStatusState | 'clear'): boolean {
  return state === 'working' || state === 'blocked'
}

/** done/error outlive the program that reported them, so the user still finds the result. */
export function programStatusStateOutlivesProgram(state: ProgramStatusState): boolean {
  return state === 'done' || state === 'error'
}

export function isProgramStatusQueryBody(body: string): boolean {
  return body.trim() === '?'
}

function isValidId(id: string): boolean {
  if (id.length > MAX_ID_LENGTH) {
    return false
  }
  const segments = id.split('/')
  return segments.length <= MAX_ID_DEPTH && segments.every((segment) => SEGMENT_RE.test(segment))
}

/** Decoded single-line text, or null when the report must be discarded whole. */
function decodeText(encoded: string, maxDecoded: number): string | null {
  if (!BASE64_RE.test(encoded)) {
    return null
  }
  const unpadded = encoded.replace(/=+$/, '')
  if (unpadded.length % 4 === 1) {
    return null
  }
  let binary: string
  try {
    binary = atob(unpadded + '='.repeat((4 - (unpadded.length % 4)) % 4))
  } catch {
    return null
  }
  if (binary.length > maxDecoded) {
    return null
  }
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  let text: string
  try {
    text = utf8Decoder.decode(bytes)
  } catch {
    return null
  }
  return CONTROL_RE.test(text) ? null : text
}

/** Parse the body between `OSC 7501;` and ST. Null means ignore (no state, bad id, over a limit). */
export function parseProgramStatusBody(body: string): ProgramStatusMessage | null {
  // Why: the scanner already caps bodies, but this is exported and must stay bounded on its own.
  if (!isUtf8ByteLengthWithinLimit(body, PROGRAM_STATUS_MAX_BODY_BYTES)) {
    return null
  }
  if (isProgramStatusQueryBody(body)) {
    return { type: 'query' }
  }
  const pairs = new Map<string, string>()
  const texts: Partial<Record<'msg' | 'title', string>> = {}
  for (const pair of body.split(':')) {
    const equals = pair.indexOf('=')
    if (equals === -1) {
      continue
    }
    const key = pair.slice(0, equals).trim()
    const value = pair.slice(equals + 1).trim()
    // Why per occurrence and before the grammar skip: a broken cap voids the report, even if a duplicate follows.
    // The encoded text caps also bound decoding work.
    if (
      !isUtf8ByteLengthWithinLimit(key, MAX_KEY_BYTES) ||
      (key === 'app' && !isUtf8ByteLengthWithinLimit(value, MAX_APP_BYTES)) ||
      (key === 'msg' && !isUtf8ByteLengthWithinLimit(value, MAX_MSG_ENCODED)) ||
      (key === 'title' && !isUtf8ByteLengthWithinLimit(value, MAX_TITLE_ENCODED)) ||
      (key === 'id' && !isValidId(value))
    ) {
      return null
    }
    // Malformed pairs are skipped; the rest of the report still applies.
    if (!KEY_RE.test(key) || !VALUE_RE.test(value)) {
      continue
    }
    if (key === 'msg' || key === 'title') {
      // Every occurrence is checked, so a later duplicate cannot launder an over-limit one.
      const text = decodeText(value, key === 'msg' ? MAX_MSG_DECODED : MAX_TITLE_DECODED)
      if (text === null) {
        return null
      }
      texts[key] = text
      continue
    }
    pairs.set(key, value)
  }

  const state = pairs.get('state')
  if (state === undefined || (state !== 'clear' && !isProgramStatusState(state))) {
    return null
  }
  // Every id occurrence was validated above: a malformed id must not overwrite the root record.
  const rawId = pairs.get('id')
  const report: ProgramStatusReport = { id: rawId ?? null, state }

  const kind = pairs.get('kind')
  if (state === 'blocked' && kind !== undefined && isProgramStatusKind(kind)) {
    report.kind = kind
  }
  const progressDigits = PROGRESS_RE.exec(pairs.get('progress') ?? '')?.[1]
  if (programStatusStateCarriesProgress(state) && progressDigits !== undefined) {
    const value = Number.parseInt(progressDigits, 10)
    if (value <= 100) {
      report.progress = value
    }
  }
  const app = pairs.get('app')
  if (app !== undefined && APP_RE.test(app)) {
    report.app = app
  }
  if (texts.msg) {
    report.msg = texts.msg
  }
  if (texts.title) {
    report.title = texts.title
  }
  return { type: 'report', report }
}

export type ProgramStatusRecord = {
  /** Null is the root record. */
  id: string | null
  state: ProgramStatusState
  kind?: ProgramStatusKind
  progress?: number
  /** Own `app`, or the nearest ancestor's when the report omitted it. */
  app?: string
  title?: string
  msg?: string
}

/** Spec ceiling; LRU-evicted past it so a runaway program cannot grow memory. */
export const PROGRAM_STATUS_MAX_RECORDS = 256

const ROOT_KEY = ''

function isAtOrBeneath(id: string, ancestor: string): boolean {
  return id === ancestor || id.startsWith(`${ancestor}/`)
}

/** One terminal's OSC 7501 records. Mutators return whether anything changed. */
export class ProgramStatusRecordSet {
  // Map order doubles as least-recently-updated order: every write re-inserts its key.
  private readonly records = new Map<
    string,
    Omit<ProgramStatusRecord, 'app'> & { ownApp?: string }
  >()

  apply(report: ProgramStatusReport): boolean {
    const key = report.id ?? ROOT_KEY
    if (report.state === 'clear') {
      if (report.id === null) {
        return this.reset()
      }
      let changed = false
      for (const existing of this.records.keys()) {
        if (existing !== ROOT_KEY && isAtOrBeneath(existing, key)) {
          this.records.delete(existing)
          changed = true
        }
      }
      return changed
    }
    // Each report replaces its record whole; a key missing here is missing afterwards.
    this.records.delete(key)
    if (this.records.size >= PROGRAM_STATUS_MAX_RECORDS) {
      const oldest = this.records.keys().next().value
      if (oldest !== undefined) {
        this.records.delete(oldest)
      }
    }
    this.records.set(key, {
      id: report.id,
      state: report.state,
      ...(report.kind !== undefined ? { kind: report.kind } : {}),
      ...(report.progress !== undefined ? { progress: report.progress } : {}),
      ...(report.app !== undefined ? { ownApp: report.app } : {}),
      ...(report.title !== undefined ? { title: report.title } : {}),
      ...(report.msg !== undefined ? { msg: report.msg } : {})
    })
    return true
  }

  /** The program ended (OSC 133 A; PTY exit clears the runtime's live facet alike). */
  endProgram(): boolean {
    let changed = false
    for (const [key, record] of this.records) {
      if (!programStatusStateOutlivesProgram(record.state)) {
        this.records.delete(key)
        changed = true
      }
    }
    return changed
  }

  /** The next command dismisses the previous program's retained result. */
  clearResults() {
    for (const [key, record] of this.records) {
      if (programStatusStateOutlivesProgram(record.state)) this.records.delete(key);
    }
  }

  /** RIS or a root `clear`: every record goes. */
  reset(): boolean {
    const changed = this.records.size > 0
    this.records.clear()
    return changed
  }

  root(): ProgramStatusRecord | undefined {
    return this.resolve(ROOT_KEY)
  }

  /** Non-root records, oldest update first. */
  descendants(): ProgramStatusRecord[] {
    const result: ProgramStatusRecord[] = []
    for (const key of this.records.keys()) {
      if (key !== ROOT_KEY) {
        const record = this.resolve(key)
        if (record) {
          result.push(record)
        }
      }
    }
    return result
  }

  private resolve(key: string): ProgramStatusRecord | undefined {
    const stored = this.records.get(key)
    if (!stored) {
      return undefined
    }
    const { ownApp, ...record } = stored
    const app = ownApp ?? this.inheritedApp(key)
    return app !== undefined ? { ...record, app } : record
  }

  private inheritedApp(key: string): string | undefined {
    let cursor = key
    while (cursor !== ROOT_KEY) {
      const slash = cursor.lastIndexOf('/')
      cursor = slash === -1 ? ROOT_KEY : cursor.slice(0, slash)
      const app = this.records.get(cursor)?.ownApp
      if (app !== undefined) {
        return app
      }
    }
    return undefined
  }
}

const OSC_BODY_LIMIT = 4096;
const PROMPT_START_LIMIT = 512;
const invalidPath = /[\x00-\x1f\x7f-\x9f]/;
const cwdUri = /^file:\/\/([^/]*)(\/[\s\S]*)$/i;
const localHosts = new Set(["", "localhost", hostname().toLowerCase()]);

/** Decode the path without URL dot-segment or percent normalization. */
export function parseTerminalCwd(body: string, platform = process.platform, launchCwd = ""):
  {cwd: string; cwd_local: boolean} | undefined {
  if (body.length > OSC_BODY_LIMIT || Buffer.byteLength(body) > OSC_BODY_LIMIT) return;
  const match = cwdUri.exec(body);
  if (!match || invalidPath.test(match[1])) return;
  const [, authority, rawPath] = match;
  const host = authority.toLowerCase();
  let directory: string;
  try {
    directory = decodeURIComponent(rawPath.replace(/%(?![\da-f]{2})/gi, "%25"));
  } catch {
    return;
  }
  // POSIX paths can contain terminal controls. Percent-encoded bytes are path data.
  if (directory.includes("\x00")) return;
  if (platform !== "win32")
    return {cwd: directory, cwd_local: localHosts.has(host)};
  const launchHost = /^\\\\([^\\]+)\\/.exec(launchCwd)?.[1];
  const fromLaunchServer = launchHost !== undefined && host === launchHost.toLowerCase();
  let windowsPath: string | undefined;
  if (/^\/[a-z]:\//i.test(directory)) windowsPath = directory.slice(1);
  else if (/^\/\/[^/]+\/[^/]+/.test(directory)) windowsPath = directory;
  else if (fromLaunchServer && /^\/[^/]+/.test(directory)) windowsPath = "//" + launchHost + directory;
  if (windowsPath)
    return invalidPath.test(windowsPath) ? undefined
      : {cwd: path.win32.normalize(windowsPath), cwd_local: localHosts.has(host) || fromLaunchServer};
  // POSIX reports can come from a remote shell or from WSL, even with a loopback authority.
  return {cwd: directory, cwd_local: false};
}

// The scanner shares the live byte order for program reports, shell commands and directory marks.
const escape = "\x1b";
const oscPrefix = "\x1b]";
const c1Osc = "\x9d";
const c1St = "\x9c";
const controlStringIntroducer = /^[PX^_]/;
const shellRowLimit = 16 * 1024;
const appShellZone = (markers: string, code: string | undefined) => markers === "BC" && code === "0";

const invisibleFormatting = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

function programStatusDisplayText(text?: string) {
  const cleaned = text?.replace(invisibleFormatting, "").trim();
  if (!cleaned) return;
  const characters = Array.from(cleaned);
  return characters.length > 400 ? characters.slice(0, 399).join("") + "…" : cleaned;
}

/** One observer for each live PTY. Only the current PTY can deliver its replies. */
export class TerminalStatus {
  readonly records = new ProgramStatusRecordSet();
  #observation: TerminalObservation;
  #launchCwd: string;
  #command?: TerminalObservation["command"];
  #promptReady?: true;
  #rootResult?: ProgramStatusRecord;
  #programEnded = false;
  #openCodeRoot = false;
  #carry = "";
  #discardString?: "osc" | "opaque";
  #shellMarkers = "";
  #shellRowLength = 0;

  constructor(cwd: string) {
    this.#launchCwd = cwd;
    this.#observation = { cwd };
  }

  get observation() { return this.#observation; }
  get codexState() {
    const root = this.records.root();
    if (!root?.app || root.app === "codex") return root?.state;
  }

  abortPendingControl() {
    this.#carry = "";
    this.#discardString = undefined;
  }

  write(data: string, reply: (data: string) => void) {
    if (!this.#carry && !this.#discardString && !data.includes(escape) && !data.includes(c1Osc)) {
      if (data) this.#output(data);
      return;
    }
    const combined = this.#carry + data;
    this.#carry = "";
    const introducers = /[\x1b\x9d]/g;
    let cursor = 0;
    while (cursor < combined.length) {
      if (this.#discardString) {
        // A new introducer ends the ignored string and must be processed by the normal scanner.
        const character = combined[cursor];
        const introducesControl = character === escape || character === c1Osc;
        if (introducesControl || character === c1St || character === "\x18" || character === "\x1a" ||
            (this.#discardString === "osc" && character === "\x07")) this.#discardString = undefined;
        if (!introducesControl) { cursor++; continue; }
      }
      introducers.lastIndex = cursor;
      const esc = introducers.exec(combined)?.index ?? -1;
      if (esc === -1) { this.#output(combined.slice(cursor)); break; }
      if (esc > cursor) this.#output(combined.slice(cursor, esc));
      const usesC1Osc = combined[esc] === c1Osc;
      if (esc + 1 === combined.length) { this.#carry = combined[esc]; break; }
      if (combined.startsWith("\x1bc", esc)) {
        this.records.reset();
        this.#command = undefined;
        this.#promptReady = undefined;
        this.#rootResult = undefined;
        this.#programEnded = false;
        this.#openCodeRoot = false;
        this.#shellMarkers = "";
        this.#shellRowLength = 0;
        this.#publish();
        cursor = esc + 2;
        continue;
      }
      if (!usesC1Osc && controlStringIntroducer.test(combined[esc + 1])) {
        this.#discardString = "opaque";
        this.#breakShellAdjacency();
        cursor = esc + 2;
        continue;
      }
      if (!usesC1Osc && !combined.startsWith(oscPrefix, esc)) {
        cursor = esc + (combined[esc + 1] === escape || combined[esc + 1] === c1Osc ? 1 : 2);
        this.#output(combined.slice(esc, cursor));
        continue;
      }

      const payload = esc + (usesC1Osc ? 1 : oscPrefix.length);
      let end = payload;
      for (; end < combined.length && end - payload <= OSC_BODY_LIMIT + 5; end++) {
        const character = combined[end];
        if (character === "\x07" || character === escape || character === c1Osc || character === c1St ||
            character === "\x18" || character === "\x1a") break;
      }
      if (end - payload > OSC_BODY_LIMIT + 5) {
        this.#discardString = "osc";
        this.#breakShellAdjacency();
        cursor = end;
        continue;
      }
      if (end === combined.length || combined[end] === escape && end + 1 === combined.length) {
        this.#carry = combined.slice(esc);
        break;
      }
      const terminator = combined[end];
      const st = terminator === escape && combined[end + 1] === "\\";
      const nextControl = !st && (terminator === escape || terminator === c1Osc);
      const c1Framing = usesC1Osc || terminator === c1St || terminator === c1Osc;
      // Directory reports follow the terminal parser's C1 framing as well.
      const acceptedFraming = !c1Framing || combined.startsWith("7;", payload);
      if (acceptedFraming && (st || terminator === "\x07" || terminator === c1St || nextControl))
        this.#osc(combined.slice(payload, end), reply, nextControl);
      else this.#breakShellAdjacency();
      cursor = end + (st ? 2 : nextControl ? 0 : 1);
    }
  }

  #osc(payload: string, reply: (data: string) => void, nextEscape = false) {
    const separator = payload.indexOf(";");
    if (separator < 0) { this.#breakShellAdjacency(); return; }
    const code = payload.slice(0, separator);
    const body = payload.slice(separator + 1);
    // Match xterm's next-ESC boundary for reports, prompt starts and directories.
    // Capability queries and command start/end marks use explicit terminators.
    const promptStart = code === "133" && (body === "A" || body.startsWith("A;"));
    if (nextEscape && code !== "7501" && code !== "7" && !promptStart) {
      this.#breakShellAdjacency();
      return;
    }
    if (code === "133") { this.#shellMark(body); return; }
    this.#output(payload);
    if (code === "7501") {
      const message = parseProgramStatusBody(body);
      if (message?.type === "query" && !nextEscape) reply(PROGRAM_STATUS_QUERY_REPLY);
      else if (message?.type === "report") this.#applyReport(message.report);
    } else if (code === "7") {
      const directory = parseTerminalCwd(body, process.platform, this.#launchCwd);
      if (directory) this.#publish(directory.cwd, directory.cwd_local);
    }
  }

  #output(span: string) {
    this.#shellRowLength += span.length;
    if (this.#shellMarkers !== "AB" || this.#shellRowLength > shellRowLimit || /[\r\n]/.test(span))
      this.#breakShellAdjacency();
  }

  #breakShellAdjacency() {
    if (this.#shellMarkers === "BC") {
      this.#startCommand();
      this.#publish();
    }
    this.#shellMarkers = "";
    this.#shellRowLength = 0;
  }

  #startCommand() {
    this.#promptReady = undefined;
    this.#command = { state: "running" };
    this.#rootResult = undefined;
    this.records.clearResults();
  }

  #endProgram() {
    this.records.endProgram();
    this.#programEnded = true;
    this.#openCodeRoot = false;
  }

  #applyReport(report: ProgramStatusReport) {
    // OpenCode repeats its root under a session id and reports peer sessions with the same framing.
    if (report.id !== null && (this.#openCodeRoot || report.app === "opencode")) return;
    const updated = this.records.apply(report);
    if (report.id === null) {
      if (report.state === "clear" || this.#programEnded || report.app !== undefined)
        this.#openCodeRoot = report.state !== "clear" && report.app === "opencode";
      const root = this.records.root();
      if (root && programStatusStateOutlivesProgram(root.state)) this.#rootResult = root;
      else if (root?.state !== "idle" || this.#programEnded || root.app && root.app !== this.#rootResult?.app)
        this.#rootResult = undefined;
      this.#programEnded = false;
    }
    if (updated || report.id === null) this.#publish();
  }

  #shellMark(body: string) {
    if (body.length > OSC_BODY_LIMIT) { this.#breakShellAdjacency(); return; }
    const [mark, code] = body.split(";", 2);
    // A prompt boundary can carry options, but an overlong frame cannot retire the active program.
    if (mark === "A" && body.length > PROMPT_START_LIMIT) {
      this.#breakShellAdjacency();
      return;
    }
    const previous = this.#shellMarkers;
    const closesAppZone = mark === "D" && appShellZone(previous, code);
    if (previous === "BC" && !closesAppZone) this.#breakShellAdjacency();
    this.#shellMarkers = (previous + mark.slice(0, 1)).slice(-2);
    this.#shellRowLength = 0;
    if (mark === "C") {
      // An adjacent B/C can be an application row. Its D;0 may arrive in the next PTY chunk.
      if (this.#shellMarkers === "BC") return;
      this.#startCommand();
    } else if (mark === "D") {
      if (closesAppZone) return;
      this.#promptReady = undefined;
      const parsed = Number.parseInt(code ?? "", 10);
      this.#command = { state: "finished", exit_code: Number.isSafeInteger(parsed) ? parsed : null };
      this.#endProgram();
    } else if (mark === "A") {
      this.#promptReady = true;
      if (this.#command?.state === "running") this.#command = { state: "finished", exit_code: null };
      this.#endProgram();
    } else return;
    this.#publish();
  }

  #publish(cwd = this.#observation.cwd, cwdLocal = this.#observation.cwd_local) {
    const liveRoot = this.records.root();
    const root = !liveRoot || liveRoot.state === "idle" ? this.#rootResult ?? liveRoot : liveRoot;
    const children = this.#openCodeRoot ? [] : this.records.descendants();
    const blocked = children.findLast(child => child.state === "blocked");
    const working = children.findLast(child => child.state === "working");
    const activeRoot = root?.state === "blocked" || root?.state === "working";
    const program = root?.state === "blocked" ? root : blocked ?? (activeRoot ? root : working ?? root ?? children.at(-1));
    const next: TerminalObservation = {
      cwd,
      cwd_local: cwdLocal,
      ...(this.#promptReady && {prompt_ready: this.#promptReady}),
      command: this.#command,
      program: program ? {
        app: program.app,
        state: program.state,
        kind: program.kind,
        progress: program.progress,
        message: programStatusDisplayText(program.msg) ?? (program.id ? programStatusDisplayText(program.title) : undefined),
        children: children.length,
      } : undefined,
    };
    if (JSON.stringify(next) !== JSON.stringify(this.#observation)) this.#observation = next;
  }
}
