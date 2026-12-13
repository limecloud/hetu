import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import type { WorkRef } from "@hetu/plugin-sdk";
import { crewAutoCloseGrace, crewMessageAttempt, crewMessageDelivery, crewTerminalArchiveBytes, type CrewApprovalAnswer, type CrewApprovalDecision, type CrewApprovalEntry, type CrewAssignment, type CrewAssignmentApprovals, type CrewAssignmentInput, type CrewLaunch, type CrewLaunchInput, type CrewMessage, type CrewNote, type CrewResourceReceipt, type CrewSession, type CrewTerminalArchive, type CrewView } from "../../shared/crew.ts";
import { crewAnswerTool, crewListTool, crewMessagesTool, type CrewMcpOperation } from "./crew-mcp-caller.ts";
import type { AgentSessionEvent, SessionSnapshot } from "../../agent-session-contract.ts";
import { isDesktopCodex, type DesktopCodexSession } from "./desktop-codex-session.ts";
import type { CodexSession } from "./codex-session.ts";
import { CodexCrewApprovals } from "./codex-crew-approvals.ts";
import { clipSessionText } from "../../shared/external-message.ts";
import type { AgentSessions } from "./session-manager.ts";
import { allSessionRecords, atomicJson, crewTerminalArchivePath, loadRecord, recordPath, type CodexRecord } from "./session-storage.ts";
import { SessionLease } from "./session-lease.ts";
import { agentSessionSandbox } from "./context.ts";
import { ProcessSession } from "./process-session.ts";
import { claudeCrewDigest, claudeCrewDirectory, claudeCrewInput, ClaudeCrewReceipts, validClaudeResume } from "./claude-crew-receipts.ts";
import { engineName, resolveEngine } from "./engines.ts";
import { acpCrewNoteReceipt, acpCrewRelease, acpCrewThread, ExternalAgentSession } from "./external-agent-session.ts";
import { crewAcpClients, isCrewAcpClient, type CrewAcpClient } from "../../shared/crew.ts";
import { crewAckFile, crewDigest as digest, crewDirectory, crewNoteFile, crewNoteLimit, crewQuestionSummary,
  projectCrewQuestion, readCrewAcknowledgement, readCrewNotes, validQuestionLink } from "./crew-mailbox-store.ts";

const sessionId = (value: unknown): value is string => typeof value === "string" && /^(codex|terminal)-[a-z0-9-]{16,64}$/i.test(value);
const threadId = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9_-]{1,160}$/i.test(value);
const validScope = (value: CrewSession | undefined): value is CrewSession =>
  !!value && sessionId(value.session_id) && threadId(value.thread_id) && Number.isSafeInteger(value.generation) && value.generation >= 0;
const keyPattern = /^[a-zA-Z0-9_-]{8,80}$/;
const active = new Set(["dispatching", "unknown", "running"]);
const states = new Set([...active, "finished", "stopped", "failed", "rejected"]);

type CrewRecord = CrewAssignment | CrewLaunch;
type ResourceAction = "keep" | "allow" | "release" | "release-kept" | "observe";
const autoCloseRecheck = 15_000;
const scope = ({ session_id, thread_id, generation }: CrewSession) => ({ session_id, thread_id, generation });

function fixedLaunch(input: CrewLaunchInput): CrewLaunchInput {
  if (!input || typeof input.operation_key !== "string" || !keyPattern.test(input.operation_key)
      || !validScope(input.coordinator)
      || typeof input.title !== "string" || !input.title.trim() || input.title.length > 120
      || typeof input.task !== "string" || !input.task.trim() || Buffer.byteLength(input.task) > 24000
      || input.worker_client !== undefined && input.worker_client !== "claude-code" && !isCrewAcpClient(input.worker_client)
      || input.worker_client === "claude-code" && /[\x00-\x09\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(input.task)) {
    throw Error("请核对协调会话与任务内容。");
  }
  return {operation_key:input.operation_key,coordinator:scope(input.coordinator),title:input.title.trim(),task:input.task,
    ...(input.worker_client ? { worker_client: input.worker_client } : {})};
}

function fixedInput(input: CrewAssignmentInput): CrewAssignmentInput {
  const task = fixedLaunch({ operation_key: input.operation_key, coordinator: input.coordinator,
    title: input.title, task: input.task });
  if (!validScope(input.worker) || task.coordinator.session_id === input.worker.session_id || task.coordinator.thread_id === input.worker.thread_id)
    throw Error("请选择当前作品中空闲的独立会话。");
  return { ...task, worker: scope(input.worker) };
}

function usable(value: SessionSnapshot) {
  const acceptsTask = value.surface === "gui" || value.surface === "tui" && value.crew_delivery_ready;
  return value.client === "codex" && acceptsTask && value.state === "ready" && !value.bot_context
    && !value.requests?.length && !value.workers?.some(worker=>worker.waiting) && value.thread_goal?.status !== "active";
}

function usableAcpWorker(value: SessionSnapshot) {
  return isCrewAcpClient(value.client) && value.surface === "gui" && value.state === "ready" &&
    value.external?.status === "ready" && !value.bot_context && !value.draft && !value.context_refs?.length &&
    !value.gui_attachments?.length && !value.gui_skill_refs?.length;
}

function unused(value: SessionSnapshot) {
  return !value.draft && !value.messages.length && !value.context_refs?.length &&
    !value.gui_attachments?.length && !value.gui_skill_refs?.length;
}

function resourceClosed(row: CrewAssignment, requested_at: string, receipt: CrewResourceReceipt): CrewAssignment {
  const purpose = row.resource_release?.purpose;
  return { ...row, ...(purpose === "stop" ? { state: "stopped", error: undefined } : {}),
    resource_kept_open: undefined, resource_release: { state: "released", requested_at, released_at: receipt.released_at,
    ...(purpose ? { purpose } : {}),
    ...(receipt.terminal_sha256 ? { terminal_archived: true } : {}) } };
}

function reportMessage(row: CrewAssignment): CrewMessage | undefined {
  if (!row.report || !row.turn_id) return;
  return { id: "crew-report-" + digest([row.dispatch_id, row.turn_id, row.report.item_id]), kind: "report",
    at: row.report.received_at ?? row.created_at, operation_key: row.operation_key, title: row.title,
    sender: row.worker, text: row.report.summary, outcome: row.report.outcome,
    ...(row.report.notify_agent ? { delivery: "queued" } : {}),
  };
}

const messageOrder = (a: CrewMessage, b: CrewMessage) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id);
const sameRecipient = (a: CrewSession, b: CrewSession) => a.session_id === b.session_id && a.thread_id === b.thread_id;
function transferredResources(records: CrewAssignment[]) {
  return new Set(records.flatMap(row => row.resource_predecessor ? [row.resource_predecessor] : []));
}
function projectResource<T extends CrewAssignment>(row: T, transferred: Set<string>): T {
  return transferred.has(row.dispatch_id) ? { ...row, resource_transferred: true } : row;
}
const messageId = (value: unknown): value is string =>
  typeof value === "string" && /^crew-(report|approval|note)-[a-f0-9]{64}$/.test(value);

function approvalMessages(incoming: Map<string, CrewAssignment>, reasons: ReturnType<CodexCrewApprovals["reasons"]>) {
  return reasons.flatMap((approval): CrewMessage[] => {
    const row = incoming.get(approval.dispatch_id);
    if (!row || row.turn_id !== approval.turn_id || !approval.coordinator_reason) return [];
    return [{ id: "crew-approval-" + approval.token, kind: "approval_reason",
      at: approval.resolved_at ?? row.created_at, operation_key: row.operation_key, title: row.title,
      sender: row.coordinator, text: approval.coordinator_reason, decision: approval.decision,
      ...(approval.notify_agent ? { delivery: "queued" } : {}),
    }];
  });
}

function withDelivery(messages: CrewMessage[], sent: CodexRecord["messages"]) {
  const attempts = new Map(sent.filter(row => row.role === "user").map(row => [row.id, row]));
  return messages.map(message => {
    if (!message.delivery || message.kind === "note") return message;
    const attempt = attempts.get(crewMessageAttempt(message.id));
    const delivery = crewMessageDelivery(attempt?.delivery);
    return { ...message, delivery,
      ...(delivery === "accepted" && attempt?.turn_id ? { delivery_turn_id: attempt.turn_id } : {}),
    };
  });
}

/** 任务与派发的本机事实。执行状态来自原会话收据和原轮次。 */
export class CrewService {
  #wake = new Map<string, (() => Promise<void>) | undefined>();
  #deliveryPaused = false;
  #autoWorks = new Map<string, WorkRef>();
  #autoTimer?: ReturnType<typeof setTimeout>;
  #autoScan?: Promise<void>;
  #autoAgain = false;
  #resourceWrites = new Map<string, Promise<void>>();
  private readonly profile: string;
  private readonly sessions: AgentSessions;
  private readonly emit?: (event: AgentSessionEvent) => void;
  private readonly autoCloseEnabled?: () => Promise<boolean>;
  private readonly runLifecycle: (operation: () => Promise<void>) => Promise<void>;

  constructor(profile: string, sessions: AgentSessions, emit?: (event: AgentSessionEvent) => void,
    autoCloseEnabled?: () => Promise<boolean>,
    runLifecycle: (operation: () => Promise<void>) => Promise<void> = operation => operation()) {
    this.profile = profile;
    this.sessions = sessions;
    this.emit = emit;
    this.autoCloseEnabled = autoCloseEnabled;
    this.runLifecycle = runLifecycle;
  }
  async #projectClaudeNotes(work: WorkRef, row: CrewAssignment, notes: CrewNote[], saved?: CodexRecord) {
    if (!notes.length) return notes;
    const original = saved ?? await this.#workerRecord(work, row.worker.session_id);
    if (!original?.claude_crew || original.claude_crew.runtime !== row.worker.thread_id)
      throw Error("原 Claude 收件会话无法核对。");
    const receipts = new ClaudeCrewReceipts(claudeCrewDirectory(recordPath(this.profile, work, row.worker.session_id),
      original.claude_crew.runtime), original.claude_crew).attempt(row.dispatch_id);
    return Promise.all(notes.map(note => receipts.projectNotice(note)));
  }
  async #projectNotes(work: WorkRef, row: CrewAssignment, ledger: CrewNote[], saved?: CodexRecord, messageId?: string) {
    const notes = (messageId ? ledger.filter(note => note.id === messageId) : ledger)
      .map(note => projectCrewQuestion(note, ledger));
    if (!notes.length) return notes;
    if (row.worker_client === "claude-code") return this.#projectClaudeNotes(work, row, notes, saved);
    const original = saved ?? await this.#workerRecord(work, row.worker.session_id);
    if (!original || original.client !== row.worker_client || original.surface !== "gui" || original.bot_context ||
        original.session_id !== row.worker.session_id || acpCrewThread(original) !== row.worker.thread_id)
      throw Error("原 ACP 收件会话无法核对。");
    return notes.map(note => {
      const receipt = acpCrewNoteReceipt(original, row.worker, row.dispatch_id, note);
      const delivery = crewMessageDelivery(receipt?.state);
      return { ...note, delivery,
        ...(delivery === "accepted" && receipt?.turn_id ? { delivery_turn_id: receipt.turn_id } : {}) };
    });
  }

  async restoreAutoClose() {
    if (!this.autoCloseEnabled) return;
    const scopes = new Map<string, WorkRef>();
    for (const session of await allSessionRecords(this.profile)) {
      if (session.client !== "codex" && !session.claude_crew && !isCrewAcpClient(session.client) ||
          session.bot_context || !session.work_ref) continue;
      scopes.set(this.#directory(session.work_ref), session.work_ref);
    }
    for (const [directory, work] of scopes) {
      if ((await this.#records(work)).some(row => row.worker_runtime && row.resource_release?.state !== "released"))
        this.#autoWorks.set(directory, work);
    }
    this.refreshAutoClose();
  }

  refreshAutoClose() {
    if (!this.autoCloseEnabled || this.#deliveryPaused || !this.#autoWorks.size) return;
    if (this.#autoScan) { this.#autoAgain = true; return; }
    clearTimeout(this.#autoTimer);
    this.#autoTimer = setTimeout(() => {
      this.#autoTimer = undefined;
      const scan = this.runLifecycle(() => this.sweepAutoClose()).catch(() => {}).finally(() => {
        if (this.#autoScan === scan) this.#autoScan = undefined;
        if (this.#autoAgain) { this.#autoAgain = false; this.refreshAutoClose(); }
      });
      this.#autoScan = scan;
    }, 0);
    this.#autoTimer.unref();
  }

  async sweepAutoClose(now = Date.now()) {
    if (!this.autoCloseEnabled || this.#deliveryPaused) return;
    let next = Infinity;
    try {
      const enabled = await this.autoCloseEnabled();
      for (const work of this.#autoWorks.values()) {
        const records = await this.#records(work);
        const transferred = transferredResources(records);
        for (const row of records) {
          if (!row.worker_runtime || transferred.has(row.dispatch_id) ||
              row.resource_release?.state === "released" || row.resource_kept_open) continue;
          if (row.resource_release) {
            const result = await this.#resource(work, row.operation_key, "observe", () => {}, undefined).catch(() => undefined);
            if (result?.resource_release?.state !== "released") next = Math.min(next, now + autoCloseRecheck);
            continue;
          }
          if (row.state === "stopped" || row.state === "rejected") continue;
          if (!enabled) {
            next = Math.min(next, now + autoCloseRecheck);
            continue;
          }
          const worker = await this.#resourceWorker(work, row).then(async worker => {
            await worker.load();
            if (worker instanceof ProcessSession && !worker.snapshot(false).terminal_connected)
              await worker.start();
            return worker;
          }).catch(() => undefined);
          const snapshot = worker?.snapshot(false);
          if (snapshot?.crew_runtime && snapshot.crew_runtime !== row.worker_runtime) continue;
          const rest = snapshot?.crew_rest;
          if (!snapshot || snapshot.state !== "ready" || snapshot.crew_terminal_blocked || !rest || !snapshot.crew_runtime) {
            next = Math.min(next, now + autoCloseRecheck);
            continue;
          }
          const deadline = Math.max(rest.since, row.resource_resumed_at ?? 0) + crewAutoCloseGrace;
          if (deadline > now) { next = Math.min(next, deadline); continue; }
          const check = async () => {
            if (this.#deliveryPaused || !(await this.autoCloseEnabled?.()) || this.#deliveryPaused)
              throw Error("已暂停 Crew 自动关闭。");
          };
          const result = await this.#resource(work, row.operation_key, "release", check, undefined, { now, idleTurn: rest.turn_id })
            .catch(() => undefined);
          if (result?.resource_release?.state !== "released") next = Math.min(next, now + autoCloseRecheck);
        }
      }
    } catch { next = now + autoCloseRecheck; }
    finally {
      if (!this.#deliveryPaused && Number.isFinite(next)) {
        clearTimeout(this.#autoTimer);
        this.#autoTimer = setTimeout(() => this.refreshAutoClose(), Math.max(0, next - Date.now()));
        this.#autoTimer.unref();
      }
    }
  }

  #directory(work:WorkRef) { return crewDirectory(this.profile, work); }
  #file(work:WorkRef,key:string) { return path.join(this.#directory(work),"dispatch-"+digest(key)+".json"); }
  #mailReceipt(work: WorkRef, recipient: CrewSession, id: string) {
    return crewAckFile(this.#directory(work), recipient, id);
  }
  async #withAcknowledgements(work: WorkRef, recipient: CrewSession, messages: CrewMessage[]) {
    return Promise.all(messages.map(async message => {
      const acknowledged_at = await readCrewAcknowledgement(this.#mailReceipt(work, recipient, message.id));
      return acknowledged_at ? { ...message, acknowledged_at } : message;
    }));
  }
  async note(work: WorkRef, coordinator: CrewSession, dispatchKey: string, operationKey: string, check: () => void,
    input: { text: string; interrupt?:boolean;question?:true;for_question?:string } | undefined) {
    if(input&&!validQuestionLink(input))throw Error("请核对 Crew 提问或跟进的问题引用。");
    if(input?.interrupt!==undefined&&typeof input.interrupt!=="boolean")throw Error("中断选项无效。");
    if (typeof dispatchKey !== "string" || !keyPattern.test(dispatchKey) || typeof operationKey !== "string" ||
        !keyPattern.test(operationKey) || !validScope(coordinator) || input && (typeof input.text !== "string" ||
        !input.text.trim() || Buffer.byteLength(input.text) > 4000 || /[\x00-\x09\x0b-\x1f\x7f-\x9f]/.test(input.text)))
      throw Error("请核对原派发、消息和操作键。");
    const current = await this.#coordinatorCheck(work, coordinator, check);
    const file = crewNoteFile(this.#directory(work), "crew-dispatch-" + digest(dispatchKey));
    const id = "crew-note-" + digest([dispatchKey, operationKey]);
    const lease = this.#lease(work);
    // A read polls the immutable original message without taking the dispatch writer lease.
    if (input) await lease.acquire();
    try {
      current();
      const dispatchFile = this.#file(work, dispatchKey);
      const row = await this.#read(dispatchFile);
      if (!row || (row.worker_client !== "claude-code" && !isCrewAcpClient(row.worker_client)) ||
          !sameRecipient(row.coordinator, coordinator))
        throw Error("当前协调会话没有这个可收件的派发。");
      const notes = await readCrewNotes(file);
      const existing = notes.find(note => note.id === id);
      if(input?.for_question&&!notes.some(note=>note.question&&note.id===input.for_question&&sameRecipient(note.sender,coordinator)))
        throw Error("原派发中没有这个问题。");
      if(input&&existing&&(existing.question!==input.question||existing.for_question!==input.for_question))
        throw Error("原消息操作键对应其他问题关联。");
      if (!input || existing) {
        if (input && (existing?.text !== input.text||!!existing.interrupt!==!!input.interrupt)) throw Error("原消息操作键对应其他内容或中断选项。");
        current();
        const messages = await this.#projectNotes(work, row, notes, undefined, id);
        current();
        return { message: (await this.#withAcknowledgements(work, row.worker, messages))[0] ?? null };
      }
      if (notes.length >= crewNoteLimit) throw Error("原派发的消息已达到上限。");
      if (row.resource_release || transferredResources(await this.#records(work)).has(row.dispatch_id))
        throw Error("原派发已关闭、转交或等待确认。");
      const observed = await this.#observe(work, row);
      if (!observed.turn_id || !["running", "finished"].includes(observed.state))
        throw Error("请等待原执行会话确认接收任务。");
      if(input.interrupt&&row.worker_client!=="claude-code")throw Error("当前派发不支持终端中断。");
      const note: CrewNote = { id, kind: "note", at: new Date().toISOString(), operation_key: operationKey,
        ...(input.question?{question:true}:{}),...(input.for_question?{for_question:input.for_question}:{}),
        ...(input.interrupt?{interrupt:true,...(observed.state==="running"?{interrupt_turn_id:observed.turn_id}:{})}:{}),
        title: row.title, sender: coordinator, text: input.text, delivery: "queued" };
      notes.push(note);
      current();
      if (observed.state !== row.state || observed.turn_id !== row.turn_id || observed.report && !row.report) {
        await this.#save(dispatchFile, observed);
        if (observed.report && !row.report) this.#reportArrived(work, observed);
      }
      current();
      await atomicJson(file, { notes, sha256: digest(notes) }, true);
      this.emit?.({ type: "crew_messages_changed", work_ref: work, session_id: row.worker.session_id, thread_id: row.worker.thread_id });
      return { message: projectCrewQuestion(note, notes) };
    } finally { if (input) await lease.release(); }
  }
  #lease(work:WorkRef) { return new SessionLease(this.profile,this.#directory(work)+":crew-dispatch"); }
  async #record(file:string):Promise<CrewRecord|undefined> {
    let raw;
    try { raw=JSON.parse(await readFile(file,"utf8")); }
    catch(error) { if((error as NodeJS.ErrnoException).code==="ENOENT")return;throw error; }
    if(!raw||raw.version!==1||raw.sha256!==digest(raw.assignment)||
       !(states.has(raw.assignment?.state)||raw.assignment?.state==="provisioning"&&sessionId(raw.assignment.worker_session_id)))
      throw Error("原 Crew 派发记录无法核对。");
    return raw.assignment;
  }
  async #read(file: string) {
    const record = await this.#record(file);
    return record?.state === "provisioning" ? undefined : record;
  }
  async #save(file:string,assignment:CrewRecord) {
    await atomicJson(file,{version:1,assignment,sha256:digest(assignment)},true);
  }
  #reportArrived(work: WorkRef, row: CrewAssignment) {
    this.emit?.({ type: "crew_messages_changed", work_ref: work,
      session_id: row.coordinator.session_id, thread_id: row.coordinator.thread_id });
  }
  resumeMessages(work: WorkRef, session_id: string, thread_id: string) {
    if (this.#deliveryPaused) return;
    const key = digest([work.workspace_id, work.kind, work.object_id, session_id, thread_id]);
    const alreadyScheduled = this.#wake.has(key);
    this.#wake.set(key, () => this.#deliverNext(work, session_id, thread_id));
    if (!alreadyScheduled) void this.runLifecycle(() => this.#drainMessages(key)).catch(() => { this.#wake.delete(key); });
  }
  pauseMessages() {
    this.#deliveryPaused = true;
    this.#wake.clear();
    clearTimeout(this.#autoTimer);
  }
  async #drainMessages(key: string) {
    for (;;) {
      const run = this.#wake.get(key);
      if (!run) break;
      this.#wake.set(key, undefined);
      await run().catch(() => {});
    }
    this.#wake.delete(key);
  }
  async #deliverNext(work: WorkRef, session_id: string, thread_id: string) {
    const session = this.sessions.crewRecipient(work, session_id);
    if (!session) return;
    const snapshot = session.snapshot(false);
    if (!snapshot.crew_delivery_ready || snapshot.generation === undefined || snapshot.thread_id !== thread_id) return;
    const recipient = { session_id, thread_id, generation: snapshot.generation };
    const rows = await this.#records(work);
    if (this.#deliveryPaused) return;
    if (session instanceof ExternalAgentSession) {
      await this.#deliverAcpNotes(work, recipient, session, rows);
      return;
    }
    const expected_turn = snapshot.state === "running" ? snapshot.turn_id : undefined;
    const reports = rows.filter(row => sameRecipient(row.coordinator, recipient) && row.report?.notify_agent)
      .flatMap(row => reportMessage(row) ?? []);
    const reasons = await this.#approvalMessages(rows, recipient, session);
    const sent = new Set(session.snapshot(false).messages.map(receipt => receipt.id));
    const check = () => {
      const current = session.snapshot(false);
      if (this.#deliveryPaused || current.thread_id !== thread_id || current.generation !== recipient.generation)
        throw Error("原收件会话或输入权已变化。");
    };
    for (const message of [...reports, ...reasons].sort(messageOrder)) {
      if (message.delivery !== "queued" || sent.has(crewMessageAttempt(message.id))) continue;
      const file = this.#mailReceipt(work, recipient, message.id);
      if (await readCrewAcknowledgement(file)) continue;
      check();
      const lease = new SessionLease(this.profile, file);
      await lease.acquire();
      try {
        if (await readCrewAcknowledgement(file)) continue;
        await session.sendCrewMessage({ recipient, message, expected_turn, surface: snapshot.surface }, check);
        return;
      } finally { await lease.release(); }
    }
  }
  async #deliverAcpNotes(work: WorkRef, recipient: CrewSession, session: ExternalAgentSession, rows: CrewAssignment[]) {
    const client = session.snapshot(false).client;
    const transferred = transferredResources(rows);
    const pending = [];
    let saved: CodexRecord | undefined;
    for (const row of rows) {
      if (row.worker_client !== client || !sameRecipient(row.worker, recipient) || !row.turn_id ||
          row.resource_release || transferred.has(row.dispatch_id)) continue;
      const notes = await readCrewNotes(crewNoteFile(this.#directory(work), row.dispatch_id));
      if (!notes.length) continue;
      saved ??= await this.#workerRecord(work, recipient.session_id);
      if (!saved) return;
      for (const note of await this.#projectNotes(work, row, notes, saved)) {
        if (note.delivery === "queued") pending.push({ row, note });
      }
    }
    for (const { row, note } of pending.sort((a, b) => messageOrder(a.note, b.note))) {
      const file = this.#mailReceipt(work, recipient, note.id);
      if (await readCrewAcknowledgement(file)) continue;
      const lease = new SessionLease(this.profile, file);
      await lease.acquire();
      try {
        if (await readCrewAcknowledgement(file)) continue;
        const dispatch = await this.#read(this.#file(work, row.operation_key));
        if (!dispatch || dispatch.dispatch_id !== row.dispatch_id || dispatch.resource_release ||
            dispatch.worker_client !== client || !sameRecipient(dispatch.worker, recipient)) continue;
        await session.sendCrewNote(recipient, dispatch.dispatch_id, note, () => {
          if (this.#deliveryPaused) throw Error("当前会话的 Crew 收件已暂停。");
        });
        this.emit?.({ type: "crew_messages_changed", work_ref: work,
          session_id: recipient.session_id, thread_id: recipient.thread_id });
        return;
      } finally { await lease.release(); }
    }
  }
  async #session(work:WorkRef,id:string) {
    if(!sessionId(id)||!await this.sessions.contains(work,id))throw Error("会话不在当前作品中。");
    const session=await this.sessions.get(work,"gui",id,"background");
    if(!isDesktopCodex(session)||session.snapshot(false).bot_context)throw Error("当前会话没有 Crew 结构化执行能力。");
    return session;
  }
  async #claudeWorker(work: WorkRef, id: string, title?: string) {
    if (!sessionId(id) || title === undefined && !await this.sessions.contains(work, id))
      throw Error("Claude 终端不在当前作品中。");
    const worker = await this.sessions.get(work, "tui", id, "background",
      title === undefined ? undefined : { client: "claude-code", surface: "tui", title });
    if (!(worker instanceof ProcessSession) || worker.snapshot(false).client !== "claude-code")
      throw Error("原执行会话类型已变化。");
    return worker;
  }
  async #acpWorker(work: WorkRef, id: string, client: CrewAcpClient, title?: string) {
    if (!sessionId(id) || title === undefined && !await this.sessions.contains(work, id))
      throw Error("执行聊天不在当前作品中。");
    const worker = await this.sessions.get(work, "gui", id, "background",
      title === undefined ? undefined : { client, surface: "gui", title });
    if (!(worker instanceof ExternalAgentSession) || worker.snapshot(false).client !== client)
      throw Error("原执行会话类型已变化。");
    return worker;
  }
  async #fixed(work:WorkRef,ref:CrewSession, allowTerminal = false) {
    const session=await this.#session(work,ref.session_id);
    const value=session.snapshot(false);
    if(value.thread_id!==ref.thread_id||value.generation!==ref.generation||
        (value.surface!=="gui" && !(allowTerminal && value.surface==="tui")))
      throw Error("会话输入权已变化，请重新选取原会话。");
    return session;
  }
  async #allRecords(work:WorkRef) {
    const directory=this.#directory(work);
    const files=await readdir(directory).catch(error=>{
      if((error as NodeJS.ErrnoException).code==="ENOENT")return [];
      throw error;
    });
    const rows=[];
    for(const file of files) {
      if(!/^dispatch-[a-f0-9]{64}\.json$/.test(file))continue;
      const assignment=await this.#record(path.join(directory,file));
      if(assignment)rows.push(assignment);
    }
    return rows.sort((a,b)=>b.created_at.localeCompare(a.created_at));
  }
  async #records(work: WorkRef) {
    return (await this.#allRecords(work)).filter(row => row.state !== "provisioning");
  }
  async isDelegatedTurn(work: WorkRef, sessionId: string, threadId: string, turnId: string, acceptedDispatchId?: string) {
    return (await this.#records(work)).some(row => row.state !== "rejected" &&
      row.worker.session_id === sessionId && row.worker.thread_id === threadId &&
      row.coordinator.session_id !== sessionId &&
      (row.turn_id === turnId || !row.turn_id && row.dispatch_id === acceptedDispatchId));
  }
  async #observe(work:WorkRef,row:CrewAssignment):Promise<CrewAssignment> {
    if (row.resource_release?.purpose === "stop" && row.resource_release.state === "requested") {
      return await this.#reconcileRelease(work, row) ?? { ...row, state: "unknown" };
    }
    if(!active.has(row.state)&&!(row.state==="finished"&&row.report_expected&&!row.report))return row;
    if (isCrewAcpClient(row.worker_client)) {
      try {
        const worker = await this.#acpWorker(work, row.worker.session_id, row.worker_client);
        const receipt = await worker.crewReceipt(row.worker.thread_id, row.dispatch_id);
        if (!receipt || row.turn_id && row.turn_id !== receipt.turn_id)
          return row.state === "finished" ? row : { ...row, state: "unknown" };
        const state = receipt.outcome === "completed" ? "finished" : receipt.outcome === "failed" ? "failed"
          : receipt.outcome === "interrupted" ? "stopped" : receipt.running ? "running"
          : receipt.transfer === "rejected" ? "rejected" : receipt.transfer === "written" ? "dispatching" : "unknown";
        return { ...row, state, turn_id: receipt.turn_id,
          ...(receipt.report ? { report: { ...receipt.report, received_at: new Date().toISOString(), notify_agent: true } } : {}) };
      } catch { return row.state === "finished" ? row : { ...row, state: "unknown" }; }
    }
    if (row.worker_client === "claude-code") {
      try {
        const worker = await this.#claudeWorker(work, row.worker.session_id);
        const receipt = await worker.observeCrew(row.dispatch_id);
        if (!receipt || worker.crewSpec?.runtime !== row.worker.thread_id ||
            row.turn_id && row.turn_id !== receipt.turn_id) return { ...row, state: "unknown" };
        if (receipt.stop) {
          const report = receipt.stop.report;
          return { ...row, state: "finished", turn_id: receipt.turn_id, report_pending: undefined,
            ...(report ? { report: { ...report, notify_agent: true, received_at: new Date(receipt.stop.at).toISOString() } } : {}) };
        }
        return { ...row, state: receipt.end ? "failed" : "running", turn_id: receipt.turn_id };
      } catch { return { ...row, state: "unknown" }; }
    }
    try{
      const session=await this.#session(work,row.worker.session_id);
      const value=session.snapshot(false);
      const message=value.thread_id===row.worker.thread_id
        ? value.messages.find(message=>message.id===row.dispatch_id&&message.role==="user") : undefined;
      if(message?.delivery==="rejected")return {...row,state:"rejected",error:"原执行会话拒绝了任务。"};
      const turn_id=row.turn_id??(message?.delivery==="accepted"?message.turn_id:undefined);
      if(!turn_id)return {...row,state:"unknown"};
      const status=row.state==="finished"?"completed":value.turn_id===turn_id&&value.state==="running"?"inProgress":await session.readCrewTurn(row.worker.thread_id,turn_id);
      const state=status==="inProgress"?"running":status==="completed"?"finished":status==="interrupted"?"stopped":status==="failed"?"failed":"unknown";
      const observed:CrewAssignment={...row,state,turn_id,error:undefined};
      if (state==="finished"&&row.report_expected&&!row.report) {
        try {
          const report = await session.readCrewReport({thread_id:row.worker.thread_id,turn_id,dispatch_id:row.dispatch_id});
          if (report) observed.report = { ...report, received_at: new Date().toISOString(), notify_agent: true };
          observed.report_pending=undefined;
        } catch { observed.report_pending=true; }
      }
      return observed;
    }catch{return row.state==="finished"?{...row,report_pending:true}:{...row,state:"unknown"};}
  }
  // 回报在租约释放前已可读。同一宿主的关闭操作须等发布者完成释放。
  async #sequenceResource<T>(work: WorkRef, run: () => Promise<T>): Promise<T> {
    const key = this.#directory(work);
    const result = (this.#resourceWrites.get(key) ?? Promise.resolve()).then(run);
    const done = result.then(() => {}, () => {});
    this.#resourceWrites.set(key, done);
    try { return await result; }
    finally { if (this.#resourceWrites.get(key) === done) this.#resourceWrites.delete(key); }
  }
  async #persistReports(work:WorkRef,observed:CrewAssignment[],check:()=>void) {
    const reports=observed.filter(row=>row.report);
    if(!reports.length)return;
    return this.#sequenceResource(work, () => this.#writeReports(work, reports, check));
  }
  async #writeReports(work:WorkRef,reports:CrewAssignment[],check:()=>void) {
    const lease=this.#lease(work);
    // 并发派发或观察者正在写入时，读路径继续使用已发布的回执。
    try { await lease.acquire(); } catch { return; }
    try {
      for (const row of reports) {
        check();
        const file=this.#file(work,row.operation_key);
        const original=await this.#read(file);
        if(!original||original.resource_release?.purpose==="stop"||original.report||!original.report_expected||original.dispatch_id!==row.dispatch_id||
           (original.turn_id&&original.turn_id!==row.turn_id)||(!active.has(original.state)&&original.state!=="finished"))continue;
        check();
        await this.#save(file,{...original,state:"finished",turn_id:row.turn_id,report:row.report,report_pending:undefined,error:undefined});
        this.#reportArrived(work, original);
      }
    } finally { await lease.release(); }
  }
  async #publishedReport(work: WorkRef, observed: CrewAssignment): Promise<CrewAssignment> {
    if (!observed.report) return observed;
    const saved = await this.#read(this.#file(work, observed.operation_key));
    if (saved?.dispatch_id === observed.dispatch_id && saved.turn_id === observed.turn_id && saved.report)
      return { ...observed, report: saved.report };
    return { ...observed, report: undefined, report_pending: true };
  }
  async observeWorkerCompletion(event: Extract<AgentSessionEvent, { type: "crew_turn_ended" }>) {
    const { work_ref: work, session_id, thread_id, turn_id } = event;
    this.refreshAutoClose();
    const candidates = (await this.#records(work)).filter(row => row.report_expected && !row.report &&
      (active.has(row.state) || row.state === "finished") && row.worker.session_id === session_id &&
      row.worker.thread_id === thread_id && (!row.turn_id || row.turn_id === turn_id));
    if (!candidates.length) return;
    for (const row of candidates) {
      if (isCrewAcpClient(row.worker_client)) {
        const observed = await this.#observe(work, row);
        if (observed.turn_id !== turn_id) continue;
        await this.#persistReports(work, [observed], () => {});
        this.#resourceChanged(work, observed);
        continue;
      }
      if (row.worker_client) {
        const observed = await this.#observe(work, row);
        if (observed.turn_id === turn_id) await this.#persistReports(work, [observed], () => {});
        continue;
      }
      const worker = await this.#session(work, session_id);
      const report = await worker.readCrewReport({ thread_id, turn_id, dispatch_id: row.dispatch_id }).catch(() => undefined);
      if (!report) continue;
      await this.#persistReports(work, [{ ...row, turn_id, report: { ...report, received_at: new Date().toISOString(), notify_agent: true } }], () => {});
    }
  }
  async #approvalMessages(
    records: CrewAssignment[], caller: CrewSession, session: CodexSession | DesktopCodexSession,
    limit?: number,
  ): Promise<CrewMessage[]> {
    const incoming = new Map(records.filter(row => sameRecipient(row.worker, caller) && row.turn_id)
      .slice(0, limit).map(row => [row.dispatch_id, row]));
    if (!incoming.size) return [];
    return approvalMessages(incoming, await session.readCrewApprovalReasons(caller));
  }
  /** 机器读取只消费固定记录。运行时观察由原执行宿主维护。 */
  async storedMessages(work: WorkRef, recipient: CrewSession, saved: CodexRecord,
    query: { limit?: number; before?: string; message_id?: string }) {
    const acp = isCrewAcpClient(saved.client) && saved.surface === "gui";
    if (!validScope(recipient) || (saved.client !== "codex" && !saved.claude_crew && !acp) || saved.bot_context ||
        saved.work_ref?.workspace_id !== work.workspace_id || saved.work_ref.kind !== work.kind ||
        saved.work_ref.object_id !== work.object_id ||
        saved.session_id !== recipient.session_id || (acp ? acpCrewThread(saved) : saved.thread_id) !== recipient.thread_id ||
        (saved.input_generation ?? 0) !== recipient.generation)
      throw Error("Crew 收件会话或代次已变化。");
    const { limit = 12, before, message_id } = query;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 24 ||
        before !== undefined && !messageId(before) || message_id !== undefined && !messageId(message_id) ||
        before !== undefined && message_id !== undefined)
      throw Error("Crew 消息查询范围无效。");
    if (saved.messages !== undefined && !Array.isArray(saved.messages)) throw Error("原会话送达记录无法核对。");
    const records = await this.#records(work);
    const reports = records.filter(row => sameRecipient(row.coordinator, recipient)).flatMap(row => reportMessage(row) ?? []);
    const incoming = new Map(records.filter(row => sameRecipient(row.worker, recipient) && row.turn_id)
      .map(row => [row.dispatch_id, row]));
    const approvals = new CodexCrewApprovals();
    if (incoming.size) approvals.restore(saved.crew_approval_receipts);
    const notes = saved.claude_crew || acp ? (await Promise.all([...incoming.values()]
      .filter(row => row.worker_client === saved.client)
      .map(async row => this.#projectNotes(work, row,
        await readCrewNotes(crewNoteFile(this.#directory(work), row.dispatch_id)), saved)))).flat() : [];
    const messages = [...reports, ...approvalMessages(incoming, approvals.reasons(recipient.thread_id)), ...notes].sort(messageOrder);
    if (message_id) {
      const message = messages.find(row => row.id === message_id);
      if (!message) throw Error("当前 Crew 收件会话中没有该消息。");
      return { messages: await this.#withAcknowledgements(work, recipient, withDelivery([message], saved.messages ?? [])), next_before: null };
    }
    const end = before ? messages.findIndex(row => row.id === before) : messages.length;
    if (end < 0) throw Error("当前 Crew 收件会话中没有该分页位置。");
    const start = Math.max(0, end - limit);
    return { messages: await this.#withAcknowledgements(work, recipient, withDelivery(messages.slice(start, end), saved.messages ?? [])),
      next_before: start > 0 ? messages[start].id : null };
  }
  async acknowledgeMessage(work: WorkRef, recipient: CrewSession, id: string, readSession: () => Promise<CodexRecord>) {
    if (!validScope(recipient) || !messageId(id)) throw Error("请指定原收件会话和 Crew 消息键。");
    const readMessage = async () => {
      const { messages: [message] } = await this.storedMessages(work, recipient, await readSession(), { message_id: id });
      if (!message.acknowledged_at && message.delivery === "checking")
        throw Error("原消息送达待核对，请先读取原轮次回执。");
      return message;
    };
    const current = await readMessage();
    if (current.acknowledged_at) return { message: current };
    const file = this.#mailReceipt(work, recipient, id);
    const lease = new SessionLease(this.profile, file);
    await lease.acquire();
    try {
      const message = await readMessage();
      if (message.acknowledged_at) return { message };
      const acknowledged_at = new Date().toISOString();
      await atomicJson(file, { at: acknowledged_at, sha256: digest([path.basename(file), acknowledged_at]) }, true);
      this.emit?.({ type: "crew_messages_changed", work_ref: work,
        session_id: recipient.session_id, thread_id: recipient.thread_id });
      return { message: { ...message, acknowledged_at } };
    } finally { await lease.release(); }
  }
  async acknowledgeWorker(work: WorkRef, recipient: CrewSession, id: string, check: () => void) {
    return this.acknowledgeMessage(work, recipient, id, async () => {
      const saved = await this.#workerRecord(work, recipient.session_id);
      check();
      if (!saved || (!saved.claude_crew && !isCrewAcpClient(saved.client))) throw Error("当前会话没有 Crew 收件记录。");
      return saved;
    });
  }
  #workerRecord(work: WorkRef, id: string) {
    return loadRecord(recordPath(this.profile, work, id), work, path.join(agentSessionSandbox(this.profile, work), id));
  }
  async messages(work: WorkRef, caller: CrewSession, check: () => void | Promise<void>): Promise<CrewMessage[]> {
    if (!validScope(caller)) throw Error("请打开原 Crew 会话。");
    const saved = caller.session_id.startsWith("terminal-") ? await this.#workerRecord(work, caller.session_id) : undefined;
    if (saved?.claude_crew || saved?.surface === "gui" && isCrewAcpClient(saved.client)) {
      await check();
      const result = await this.storedMessages(work, caller, saved, { limit: 24 });
      await check();
      return result.messages;
    }
    const session = await this.#fixed(work, caller, true);
    await check();
    const records = await this.#records(work);
    const mine = records.filter(row => row.coordinator.session_id === caller.session_id &&
      row.coordinator.thread_id === caller.thread_id).slice(0, 24);
    const recovered = await Promise.all(mine.map(row => this.#observe(work, row)));
    const reasons = await this.#approvalMessages(records, caller, session, 24);
    await this.#fixed(work, caller, true);
    await check();
    await this.#persistReports(work, recovered.filter((row, index) => row.report && !mine[index].report), () => {});
    await check();
    const published = await Promise.all(recovered.map(row => this.#publishedReport(work, row)));
    await this.#fixed(work, caller, true);
    await check();
    const reports = published.flatMap(row => reportMessage(row) ?? []);
    return this.#withAcknowledgements(work, caller,
      withDelivery([...reports, ...reasons].sort(messageOrder).slice(-24), session.snapshot(false).messages));
  }
  async operation(work:WorkRef,coordinator:CrewSession,key:string,check:()=>void,persistReport=true) {
    if(!validScope(coordinator)||typeof key!=="string"||!keyPattern.test(key))throw Error("请打开原 Crew 派发。");
    await this.#fixed(work,coordinator);
    check();
    const original=await this.#record(this.#file(work,key));
    if(original&&!sameRecipient(original.coordinator,coordinator))
      throw Error("派发不属于当前协调会话。");
    const record = original?.state === "provisioning" ? await this.#observeClaudeLaunch(work, original) : original;
    const observed=record?await this.#observe(work,record):null;
    check();
    if(persistReport&&observed?.report&&!record?.report)await this.#persistReports(work,[observed],check);
    const result=observed?await this.#publishedReport(work,observed):null;
    check();
    return result?.worker_runtime ? projectResource(result, transferredResources(await this.#records(work))) : result;
  }
  async #observeClaudeLaunch(work: WorkRef, launch: CrewLaunch) {
    if (launch.worker_client !== "claude-code" || launch.worker_generation === undefined) return;
    const worker = await this.#claudeWorker(work, launch.worker_session_id);
    if (worker.crewSpec?.runtime === launch.worker_thread_id && await worker.hasCrewPaste())
      return this.#claudeAssignment(launch, launch.worker_generation);
  }
  async stop(work:WorkRef,coordinator:CrewSession,key:string,check:()=>void):Promise<CrewAssignment> {
    const lease=this.#lease(work);
    await lease.acquire();
    try {
      const row=await this.operation(work,coordinator,key,check,false);
      if(!row)throw Error("原派发已找不到。");
      if (row.stop_requested && row.resource_release?.state === "released") {
        const file = this.#file(work, key);
        if ((await this.#read(file))?.resource_release?.state === "requested") {
          check();
          await this.#save(file, row);
          this.#resourceChanged(work, row);
        }
      }
      if(row.stop_requested||!active.has(row.state))return row;
      if(row.state!=="running"||!row.turn_id)throw Error("请先核对原派发的执行轮次。");
      if (isCrewAcpClient(row.worker_client)) {
        const current = await this.#coordinatorCheck(work, coordinator, check);
        const worker = await this.#acpWorker(work, row.worker.session_id, row.worker_client);
        if (row.worker_runtime) {
          const value = worker.snapshot(false);
          if (row.resource_transferred || row.resource_kept_open || value.crew_runtime !== row.worker_runtime ||
              value.generation === undefined) throw Error("请核对原执行端归属或取消保留后再停止。");
          return await this.#closeResource(work, { ...row, worker_runtime: row.worker_runtime, turn_id: row.turn_id },
            worker, value.generation, current, { stop_running: true });
        }
        const file = this.#file(work, key);
        const attempted = { ...row, stop_requested: true as const };
        await this.#save(file, attempted);
        try { await worker.stopCrewTask(row.worker, row.dispatch_id, row.turn_id, current); }
        catch (error) {
          if ((error as Error & { notSent?: boolean }).notSent) {
            await this.#save(file, row);
            throw error;
          }
        }
        const observed = await this.#observe(work, attempted);
        await this.#save(file, observed);
        return observed;
      }
      if (row.worker_client === "claude-code" && row.worker_runtime) {
        const current = await this.#coordinatorCheck(work, coordinator, check);
        if (row.resource_kept_open) throw Error("原执行端已选择保留，请取消保留后停止。");
        const worker = await this.#claudeWorker(work, row.worker.session_id);
        const value = await worker.start();
        if (value.generation === undefined) throw Error("请核对原 Claude 输入代次。");
        return await this.#closeResource(work, { ...row, worker_runtime: row.worker_runtime, turn_id: row.turn_id },
          worker, value.generation, current, { stop_running: true });
      }
      const session=await this.#session(work,row.worker.session_id);
      const snapshot=session.snapshot(false);
      if(snapshot.thread_id!==row.worker.thread_id||snapshot.turn_id!==row.turn_id||snapshot.generation===undefined)
        throw Error("原执行轮次已变化，请刷新 Crew。");
      const current = await this.#coordinatorCheck(work, coordinator, check);
      if (row.worker_runtime) {
        if (row.resource_transferred || row.resource_kept_open || snapshot.crew_runtime !== row.worker_runtime)
          throw Error("请核对原执行端归属或取消保留后再停止。");
        return await this.#closeResource(work, { ...row, worker_runtime: row.worker_runtime, turn_id: row.turn_id },
          session, snapshot.generation, current, { stop_running: true });
      }
      current();
      const file=this.#file(work,key);
      const attempted:CrewAssignment={...row,stop_requested:true};
      await this.#save(file,attempted);
      try{
        await session.stopCrewTurn({worker:{...row.worker,generation:snapshot.generation},turn_id:row.turn_id},current);
      }catch(error){
        if((error as Error & {notSent?:boolean}).notSent){
          await this.#save(file,row);
          throw error;
        }
      }
      const observed=await this.#observe(work,attempted);
      await this.#save(file,observed);
      if (observed.report && !row.report) this.#reportArrived(work, observed);
      current();
      return observed;
    } finally {await lease.release();}
  }
  async resource(work: WorkRef, coordinator: CrewSession, key: string, action: ResourceAction, check: () => void) {
    if (!validScope(coordinator) || typeof key !== "string" || !keyPattern.test(key) ||
        !["keep", "allow", "release", "release-kept", "observe"].includes(action)) throw Error("请选择原 Crew 执行资源。");
    const current = await this.#coordinatorCheck(work, coordinator, check);
    return this.#resource(work, key, action, current, coordinator);
  }
  async launchStatus(work: WorkRef, coordinator: CrewSession, key: string, check: () => void) {
    if (!validScope(coordinator) || typeof key !== "string" || !keyPattern.test(key))
      throw Error("请打开原 Crew 派发。");
    const current = await this.#coordinatorCheck(work, coordinator, check);
    const row = await this.#record(this.#file(work, key));
    current();
    if (row && !sameRecipient(row.coordinator, coordinator)) throw Error("派发不属于当前协调会话。");
    return row?.state === "provisioning" ? row : undefined;
  }
  async #readResource(work: WorkRef, key: string, coordinator?: CrewSession) {
    const prior = await this.#read(this.#file(work, key));
    if (!prior || coordinator && !sameRecipient(prior.coordinator, coordinator) || !prior.worker_runtime)
      throw Error("无法核对原派发的执行资源。");
    return projectResource({ ...prior, worker_runtime: prior.worker_runtime }, transferredResources(await this.#records(work)));
  }
  async #resource(work: WorkRef, key: string, action: ResourceAction, current: () => void | Promise<void>,
    coordinator?: CrewSession, automatic?: { now: number; idleTurn: string }) {
    const run = () => this.#applyResource(work, key, action, current, coordinator, automatic);
    return action === 'observe' ? run() : this.#sequenceResource(work, run);
  }
  async #applyResource(work: WorkRef, key: string, action: ResourceAction, current: () => void | Promise<void>,
    coordinator?: CrewSession, automatic?: { now: number; idleTurn: string }) {
    const lease = this.#lease(work);
    try { await lease.acquire(); }
    catch (error) {
      if (action !== "observe") throw error;
      await current();
      const recorded = await this.#readResource(work, key, coordinator);
      await current();
      return recorded;
    }
    try {
      await current();
      const file = this.#file(work, key);
      const prior = await this.#readResource(work, key, coordinator);
      if (prior.resource_transferred) {
        if (action === "observe") return prior;
        throw Error("执行会话已交给后续任务。");
      }
      if (prior.resource_release?.state === "released") return prior;
      if (action === "keep" || action === "allow") {
        if (prior.resource_release) throw Error("请先核对原关闭回执。");
        const row = { ...prior, resource_kept_open: action === "keep" ? true as const : undefined,
          resource_resumed_at: action === "allow" && prior.resource_kept_open ? Date.now() : prior.resource_resumed_at };
        await current();
        await this.#save(file, row);
        this.refreshAutoClose();
        return row;
      }
      if (prior.resource_release) {
        const row = await this.#reconcileRelease(work, prior);
        if (!row) return prior;
        await current();
        await this.#save(file, row);
        this.#resourceChanged(work, row);
        return row;
      }
      if (action === "observe") return prior;
      if (prior.resource_kept_open && action !== "release-kept") throw Error("原执行会话已选择保留。");
      const worker = await this.#resourceWorker(work, prior);
      await worker.load();
      const value = worker instanceof ProcessSession ? await worker.start() : worker.snapshot(false);
      const row = await this.#observe(work, prior);
      const runtime = worker instanceof ProcessSession ? worker.crewSpec?.runtime : value.crew_runtime;
      if (!["finished", "failed", "stopped"].includes(row.state) || row.report_pending || !row.turn_id ||
          value.state !== "ready" || value.thread_id !== row.worker.thread_id || value.generation === undefined ||
          runtime !== prior.worker_runtime)
        throw Error("请等原执行轮次结束并核对原进程。");
      if (automatic && (row.state === "stopped" || value.crew_rest?.turn_id !== automatic.idleTurn ||
          Math.max(value.crew_rest.since, row.resource_resumed_at ?? 0) + crewAutoCloseGrace > automatic.now)) return row;
      if (worker instanceof ExternalAgentSession) {
        const notes = await readCrewNotes(crewNoteFile(this.#directory(work), row.dispatch_id));
        for (const note of await this.#projectNotes(work, row, notes)) {
          if (note.delivery !== "accepted" && note.delivery !== "rejected" &&
              !await readCrewAcknowledgement(this.#mailReceipt(work, row.worker, note.id)))
            throw Error("原 ACP 执行会话还有待送达或待核对的消息。");
        }
      }
      if (row.report && !prior.report) this.#reportArrived(work, row);
      return await this.#closeResource(work, { ...row, worker_runtime: prior.worker_runtime, turn_id: row.turn_id },
        worker, value.generation, current, { idle_turn: automatic?.idleTurn,
          idle_since: automatic && (worker instanceof ProcessSession || worker instanceof ExternalAgentSession) ? value.crew_rest?.since : undefined });
    } finally { await lease.release(); }
  }
  async #reconcileRelease(work: WorkRef, row: CrewAssignment) {
    if (!row.resource_release) return;
    const receipt = await this.#originalRelease(work, row);
    if (receipt)
      return resourceClosed(row, row.resource_release.requested_at, receipt);
  }
  async #originalRelease(work: WorkRef, row: CrewAssignment) {
    if (isCrewAcpClient(row.worker_client) && row.worker_runtime) {
      const saved = await this.#workerRecord(work, row.worker.session_id);
      if (saved?.session_id === row.worker.session_id && saved.client === row.worker_client)
        return acpCrewRelease(saved, row.dispatch_id, row.worker_runtime, row.worker.thread_id);
      return;
    }
    const saved = row.worker_client === "claude-code" ? undefined :
      await loadRecord(recordPath(this.profile, work, row.worker.session_id), work, agentSessionSandbox(this.profile, work));
    const receipt = row.worker_client === "claude-code"
      ? await (await this.#claudeWorker(work, row.worker.session_id)).readCrewRelease(row.dispatch_id)
      : saved?.session_id === row.worker.session_id ? saved.crew_resource_receipt : undefined;
    if (receipt?.dispatch_id === row.dispatch_id && receipt.runtime === row.worker_runtime &&
        receipt.thread_id === row.worker.thread_id) return receipt;
  }
  #resourceWorker(work: WorkRef, row: CrewAssignment) {
    if (isCrewAcpClient(row.worker_client)) return this.#acpWorker(work, row.worker.session_id, row.worker_client);
    if (row.worker_client === "claude-code") return this.#claudeWorker(work, row.worker.session_id);
    return this.#session(work, row.worker.session_id);
  }
  async #closeResource(work: WorkRef, row: CrewAssignment & { worker_runtime: string; turn_id: string },
    worker: CodexSession | DesktopCodexSession | ProcessSession | ExternalAgentSession, generation: number, current: () => void | Promise<void>,
    options: { idle_turn?: string; idle_since?: number; stop_running?: true }) {
    const file = this.#file(work, row.operation_key);
    const requested_at = new Date().toISOString();
    const request: CrewAssignment = {
      ...row, ...(options.stop_running ? { stop_requested: true } : {}),
      resource_release: { state: "requested", requested_at, ...(options.stop_running ? { purpose: "stop" } : {}) },
    };
    await current();
    await this.#save(file, request);
    this.#resourceChanged(work, request);
    let receipt;
    try {
      receipt = await worker.releaseCrewResource({ worker: { ...row.worker, generation },
        dispatch_id: row.dispatch_id, turn_id: row.turn_id, runtime: row.worker_runtime, ...options }, current);
    } catch (error) {
      if ((error as Error & { notSent?: boolean }).notSent) {
        await this.#save(file, row);
        this.#resourceChanged(work, row);
        throw error;
      }
      return request;
    }
    if (receipt.dispatch_id !== row.dispatch_id || receipt.runtime !== row.worker_runtime || receipt.thread_id !== row.worker.thread_id)
      return request;
    const result = resourceClosed(request, requested_at, receipt);
    await this.#save(file, result);
    this.#resourceChanged(work, result);
    await current();
    return result;
  }
  #resourceChanged(work: WorkRef, row: CrewAssignment) {
    this.emit?.({ type: "crew_resource_changed", work_ref: work,
      session_id: row.coordinator.session_id, thread_id: row.coordinator.thread_id });
  }
  async resumeClaude(work: WorkRef, coordinator: CrewSession, key: string, check: () => void,
    resumeKey: string | undefined, open: boolean) {
    if (!validScope(coordinator) || typeof key !== "string" || !keyPattern.test(key) ||
        (open || resumeKey !== undefined) && !validClaudeResume(resumeKey)) throw Error("请选择原 Claude 派发。");
    const current = await this.#coordinatorCheck(work, coordinator, check);
    const row = await this.#readResource(work, key, coordinator);
    if (row.worker_client !== "claude-code" || row.resource_transferred || !row.resource_release ||
        row.worker_runtime !== row.worker.thread_id || !await this.#originalRelease(work, row))
      throw Error("原 Claude 终端尚未确认关闭。");
    const worker = await this.#claudeWorker(work, row.worker.session_id);
    current();
    const result = open ? await worker.reopenCrew({ dispatch_id: row.dispatch_id, id: resumeKey! }, current)
      : await worker.crewResumeStatus(row.dispatch_id, resumeKey);
    current();
    return result;
  }
  async terminalArchive(work: WorkRef, coordinator: CrewSession, key: string, check: () => void): Promise<CrewTerminalArchive> {
    if (!validScope(coordinator) || typeof key !== "string" || !keyPattern.test(key)) throw Error("请选择原 Crew 派发。");
    const current = await this.#coordinatorCheck(work, coordinator, check);
    const row = await this.#read(this.#file(work, key));
    if (!row || !sameRecipient(row.coordinator, coordinator) || !row.worker_runtime || !row.resource_release)
      throw Error("没有可读取的原终端输出。");
    const receipt = await this.#originalRelease(work, row);
    if (!receipt?.terminal_sha256)
      throw Error("原终端关闭回执无法核对。");
    const file = crewTerminalArchivePath(this.profile, row.worker.session_id, receipt);
    const archive = JSON.parse(await readFile(file, "utf8"));
    if (!archive || typeof archive.text !== "string" || Buffer.byteLength(archive.text) > crewTerminalArchiveBytes ||
        typeof archive.truncated !== "boolean" || digest(archive) !== receipt.terminal_sha256)
      throw Error("原终端输出无法核对。");
    current();
    return { text: archive.text, truncated: archive.truncated };
  }
  async approvals(work: WorkRef, coordinator: CrewSession, key: string, check: () => void | Promise<void>,
    answer?: CrewApprovalAnswer, authorizeAnswer?: () => Promise<void>): Promise<CrewAssignmentApprovals> {
    if (!validScope(coordinator) || typeof key !== "string" || !keyPattern.test(key))
      throw Error("请打开原 Crew 派发。");
    if (answer && (typeof answer.token !== "string" || !/^[a-f0-9]{64}$/.test(answer.token) ||
        (answer.decision !== "allow" && answer.decision !== "deny"))) throw Error("审批答复无效。");
    const original = await this.#fixed(work, coordinator);
    const current = async () => {
      await check();
      const snapshot = original.snapshot(false);
      if (snapshot.thread_id !== coordinator.thread_id || snapshot.generation !== coordinator.generation ||
          snapshot.surface !== "gui") throw Error("原协调会话已变化。");
    };
    await current();
    const row = await this.#read(this.#file(work, key));
    if (!row || row.coordinator.session_id !== coordinator.session_id || row.coordinator.thread_id !== coordinator.thread_id)
      throw Error("派发不属于当前协调会话。");
    if (row.worker_client === "claude-code") {
      if (answer) throw Error("请在原 Claude 终端处理审批。");
      return { operation_key: key, approvals: [] };
    }
    const { session, scope } = await this.#approvalTarget(work, row);
    await current();
    if (!scope) {
      if (answer) throw Error("请先核对原派发的执行轮次。");
      return { operation_key: key, approvals: [] };
    }
    const currentApprovals = await session.readCrewApprovals(scope);
    const fixed = answer && currentApprovals.find(row => row.token === answer.token && row.state !== "pending");
    if (fixed && answer.coordinator_reason !== undefined &&
        (fixed.decision !== answer.decision || fixed.coordinator_reason !== answer.coordinator_reason))
      throw Error("原审批已经使用另一份答复。");
    const approvals = answer && !fixed
      ? await session.answerCrewApproval({ scope, ...answer }, async () => {
        await authorizeAnswer?.();
        await current();
      }) : currentApprovals;
    await current();
    return { operation_key: key, approvals };
  }
  async #approvalTarget(work: WorkRef, row: CrewAssignment) {
    const session = await this.#session(work, row.worker.session_id);
    const snapshot = session.snapshot(false);
    const attempt = snapshot.thread_id === row.worker.thread_id
      ? snapshot.messages.find(message => message.role === "user" && message.id === row.dispatch_id && message.delivery === "accepted")
      : undefined;
    const turn_id = row.turn_id ?? attempt?.turn_id;
    const scope = turn_id ? { worker: { ...row.worker, generation: snapshot.generation ?? row.worker.generation },
      dispatch_id: row.dispatch_id, turn_id } : undefined;
    return { session, scope };
  }
  async approvalFeed(work: WorkRef, coordinator: CrewSession, check: () => void): Promise<CrewApprovalEntry[]> {
    if (!validScope(coordinator)) throw Error("请在原协调会话读取审批。");
    await this.#fixed(work, coordinator);
    check();
    const records = (await this.#records(work)).filter(row => !row.worker_client && active.has(row.state) &&
      row.coordinator.session_id === coordinator.session_id && row.coordinator.thread_id === coordinator.thread_id);
    const entries = await Promise.allSettled(records.slice(0, 24).reverse().map(async row => {
      const { session, scope } = await this.#approvalTarget(work, row);
      if (!scope || session.snapshot(false).turn_id !== scope.turn_id) return;
      const approvals = (await session.readCrewApprovals(scope)).filter(approval =>
        approval.state === "pending" || approval.state === "checking");
      if (approvals.length) return { operation_key: row.operation_key, title: row.title, worker: row.worker, approvals };
    }));
    await this.#fixed(work, coordinator);
    check();
    return entries.flatMap(entry => entry.status === "fulfilled" && entry.value ? [entry.value] : []);
  }
  async pendingForCoordinator(work: WorkRef, coordinator: CrewSession, check: () => void) {
    const entries = await this.approvalFeed(work, coordinator, check);
    const rows = entries.flatMap(row => row.approvals.filter(approval => approval.state === "pending").map(approval => {
      const params = approval.request?.params as { reason?: unknown; command?: unknown } | undefined;
      return { operation_key: row.operation_key, title: row.title, approval_token: approval.token, method: approval.method,
        ...(typeof params?.reason === "string" ? { reason: clipSessionText(params.reason, 500) } : {}),
        ...(typeof params?.command === "string" ? { command: clipSessionText(params.command, 2000) } : {}),
      };
    }));
    return { approvals: rows.slice(0, 12), additional_pending: Math.max(0, rows.length - 12) };
  }
  async agentOperation(work: WorkRef, caller: CrewSession, operation: CrewMcpOperation,
    check: () => Promise<void>, approvalEnabled?: () => Promise<boolean>) {
    await check();
    if (operation.tool === crewListTool) {
      const result = await this.pendingForCoordinator(work, caller, () => {});
      await check();
      return result;
    }
    if (operation.tool === crewAnswerTool) {
      const { operation_key, approval_token, decision, reason } = operation;
      const result = await this.approvals(work, caller, operation_key, check,
        { token: approval_token, decision, coordinator_reason: reason }, async () => {
          if (decision === "allow" && !(await approvalEnabled?.())) throw Error("本机作者尚未允许协调智能体批准本次执行。");
        });
      const receipt = result.approvals.find(row => row.token === approval_token);
      if (!receipt || receipt.state === "pending") throw Error("原审批已变化，请查询原派发。");
      return { operation_key, approval_token, decision: receipt.decision, state: receipt.state };
    }
    if (operation.tool === crewMessagesTool) {
      const messages = await this.messages(work, caller, check);
      return { messages: messages.slice(-6) };
    }
    const records = (await this.#records(work)).filter(row => row.worker.session_id === caller.session_id &&
      row.worker.thread_id === caller.thread_id).slice(0, 12);
    const session = await this.#fixed(work, caller, true);
    const rows = await Promise.all(records.map(async record => {
      if (!record.turn_id) return [];
      const approvals = await session.readCrewApprovals({ worker: caller, dispatch_id: record.dispatch_id, turn_id: record.turn_id });
      return approvals.flatMap(row => row.state === "resolved" && row.coordinator_reason !== undefined ? [{
        approval_token: row.token, operation_key: record.operation_key, title: record.title,
        decision: row.decision, reason: row.coordinator_reason,
      }] : []);
    }));
    await check();
    return { reasons: rows.flat().slice(0, 12) };
  }
  async view(work:WorkRef,coordinator:CrewSession,check:()=>void):Promise<CrewView> {
    if(!validScope(coordinator))throw Error("请在原协调会话打开 Crew。");
    await this.#fixed(work,coordinator);
    check();
    const stored = await this.#allRecords(work);
    const records = stored.filter(row => row.state !== "provisioning");
    const transferred = transferredResources(records);
    const launches = stored.filter(row => row.state === "provisioning");
    const myLaunches = launches.filter(row => sameRecipient(row.coordinator, coordinator)).slice(0, 24);
    const mine=records.filter(row=>row.coordinator.session_id===coordinator.session_id&&row.coordinator.thread_id===coordinator.thread_id)
      .slice(0,24);
    const observedAssignments=await Promise.all(mine.map(row=>this.#observe(work,row)));
    await this.#persistReports(work,observedAssignments.filter((row,index)=>!mine[index]?.report&&row.report),check);
    const assignments=await Promise.all(observedAssignments.map(row=>this.#publishedReport(work,row)));
    const unavailable = new Set(launches.map(row => row.worker_session_id));
    for (const row of records) {
      if (row.resource_release?.state === "requested") unavailable.add(row.worker.session_id);
    }
    const observedById=new Map(assignments.map(row=>[row.dispatch_id,row]));
    for(const row of records){
      if(unavailable.has(row.worker.session_id)||!active.has(row.state))continue;
      const observed=observedById.get(row.dispatch_id)??await this.#observe(work,row);
      if(active.has(observed.state))unavailable.add(row.worker.session_id);
    }
    const workers=[];
    for(const row of (await this.sessions.list(work)).filter(row=>row.session_id!==coordinator.session_id&&row.state==="ready")) {
      if(unavailable.has(row.session_id))continue;
      const worker=await (isCrewAcpClient(row.client) ? this.#acpWorker(work,row.session_id,row.client)
        : row.client === "codex" ? this.#session(work,row.session_id) : Promise.resolve(undefined)).catch(()=>undefined);
      const value=worker?.snapshot();
      if(!value||!(worker instanceof ExternalAgentSession ? usableAcpWorker(value) : usable(value))||
        !value.thread_id||value.generation===undefined||value.thread_id===coordinator.thread_id)continue;
      workers.push({session_id:row.session_id,thread_id:value.thread_id,generation:value.generation,title:row.title,model:value.model});
    }
    for (const row of assignments) {
      if (row.worker_client !== "claude-code" || row.state !== "finished" || !row.worker_runtime ||
          row.resource_release || transferred.has(row.dispatch_id) || unavailable.has(row.worker.session_id)) continue;
      const worker = await this.#claudeWorker(work, row.worker.session_id).catch(() => undefined);
      if (!worker || !await worker.canContinueCrew(row.dispatch_id).catch(() => false)) continue;
      const value = worker.snapshot(false);
      if (value.generation !== undefined && value.crew_runtime === row.worker_runtime && value.thread_id === row.worker.thread_id)
        workers.push({ session_id: row.worker.session_id, thread_id: row.worker.thread_id,
          generation: value.generation, title: value.title ?? row.title, model: value.model });
    }
    check();
    const acp_workers = (await Promise.all(crewAcpClients.map(async client =>
      await resolveEngine(client).catch(() => undefined) ? { client, label: engineName(client) } : undefined)))
      .filter(worker => worker !== undefined);
    const claude = this.sessions.canHostCrewTerminal && !!await resolveEngine("claude-code").catch(() => undefined);
    check();
    const readable = assignments.filter(row => row.worker_client && !row.resource_release &&
      !transferred.has(row.dispatch_id) && row.turn_id && ["running", "finished"].includes(row.state));
    const ledgers = await Promise.allSettled(readable.map(row => readCrewNotes(crewNoteFile(this.#directory(work), row.dispatch_id))));
    const questions: NonNullable<CrewView["questions"]> = [];
    const question_unavailable: string[] = [];
    for (const [index, result] of ledgers.entries()) {
      const { dispatch_id } = readable[index];
      if (result.status === "rejected") {
        question_unavailable.push(dispatch_id);
        continue;
      }
      for (const note of result.value) {
        if (note.question && sameRecipient(note.sender, coordinator)) {
          questions.push({ dispatch_id, id: note.id, summary: crewQuestionSummary(note.text) });
        }
      }
    }
    check();
    return {assignments:assignments.map(row => projectResource(row, transferred)),workers,...(questions.length?{questions}:{}),
      ...(question_unavailable.length ? { question_unavailable } : {}),
      ...(myLaunches.length ? {launches:myLaunches} : {}), ...(claude ? { claude_available: true } : {}),
      ...(acp_workers.length ? { acp_workers } : {})};
  }
  async launch(work: WorkRef, coordinator: CrewSession, key: string, check: () => void,
    draft?: {title: string; task: string; worker_client?: CrewLaunchInput["worker_client"]}): Promise<CrewAssignment | CrewLaunch> {
    if (!validScope(coordinator) || typeof key !== "string" || !keyPattern.test(key)) throw Error("请打开原 Crew 派发。");
    const fixed = draft && fixedLaunch({ operation_key: key, coordinator, title: draft.title, task: draft.task,
      worker_client: draft.worker_client });
    const lease = this.#lease(work);
    await lease.acquire();
    try {
      const current = await this.#coordinatorCheck(work, coordinator, check);
      const file = this.#file(work, key);
      const prior = await this.#record(file);
      if (prior && (!sameRecipient(prior.coordinator, coordinator) ||
          fixed && (fixed.title !== prior.title || fixed.task !== prior.task ||
            fixed.worker_client !== prior.worker_client))) throw Error("原操作键对应另一项派发。");
      if (prior && prior.state !== "provisioning") {
        if (!prior.worker_created) throw Error("原操作使用了已有执行会话。");
        return await this.#recoverAssignment(work, file, prior, current);
      }
      if (!prior && !fixed) throw Error("原派发已找不到。");
      const claude = fixed?.worker_client === "claude-code";
      if (!prior && claude) {
        if (!this.sessions.canHostCrewTerminal) throw Error("当前宿主无法启动 Claude Crew 终端。");
        await resolveEngine("claude-code");
      }
      if (!prior && isCrewAcpClient(fixed?.worker_client)) await resolveEngine(fixed.worker_client);
      const launch: CrewLaunch = prior ?? {
        ...fixed!, state: "provisioning", created_at: new Date().toISOString(),
        worker_session_id: (fixed?.worker_client ? "terminal-" : "codex-") + randomUUID(),
        ...(claude ? { worker_thread_id: randomUUID() } : {}),
      };
      current();
      if (!prior) await this.#save(file, launch);
      if (launch.worker_client === "claude-code") return await this.#launchClaude(work, file, launch, current);
      if (isCrewAcpClient(launch.worker_client)) {
        const worker = await this.#acpWorker(work, launch.worker_session_id, launch.worker_client, launch.title);
        let value = worker.snapshot();
        if (launch.start_requested && !value.thread_id) return launch;
        if (value.state !== "ready") {
          current();
          if (!launch.start_requested) {
            launch.start_requested = true;
            await this.#save(file, launch);
          }
          current();
          try { await worker.start(); } catch { return launch; }
          value = worker.snapshot();
        }
        if (!usableAcpWorker(value) || !unused(value) || !value.thread_id || !value.crew_runtime || value.generation === undefined) return launch;
        const assignment = fixedInput({ ...launch, coordinator, worker: {
          session_id: launch.worker_session_id, thread_id: value.thread_id, generation: value.generation,
        } });
        return await this.#sendAssignment(work, file, assignment, worker, current,
          { created_at: launch.created_at, draft_version: value.draft_version ?? 0, runtime: value.crew_runtime });
      }
      const worker = await this.sessions.get(work, "gui", launch.worker_session_id, false,
        {client:"codex",surface:"gui",title:launch.title});
      if (!isDesktopCodex(worker)) throw Error("当前宿主没有 Crew 结构化执行能力。");
      let value = worker.snapshot(false);
      if (launch.start_requested && !value.thread_id) return launch;
      if (value.surface !== "gui" || value.bot_context || !unused(value) || value.requests?.length) return launch;
      if (value.state !== "ready") {
        current();
        if (!launch.start_requested) {
          launch.start_requested = true;
          await this.#save(file, launch);
        }
        current();
        try { await worker.start(); } catch { return launch; }
        value = worker.snapshot(false);
      }
      if (!usable(value) || !value.thread_id || value.generation === undefined || !unused(value)) return launch;
      const assignment = fixedInput({ ...launch, coordinator, worker: { session_id: launch.worker_session_id,
        thread_id: value.thread_id, generation: value.generation } });
      return await this.#sendAssignment(work, file, assignment, worker, current,
        { created_at: launch.created_at, draft_version: value.draft_version ?? 0, runtime: value.crew_runtime });
    } finally { await lease.release(); }
  }
  async #launchClaude(work: WorkRef, file: string, launch: CrewLaunch, current: () => void) {
    const hash = digest(launch.operation_key);
    const dispatch_id = "crew-dispatch-" + hash;
    const text = claudeCrewInput(launch.task);
    const spec = { runtime: launch.worker_thread_id!, dispatch_id, input_sha256: claudeCrewDigest(text) };
    const worker = await this.#claudeWorker(work, launch.worker_session_id, launch.title);
    current();
    await worker.prepareCrew(spec);
    current();
    const snapshot = await worker.start().catch(() => worker.snapshot(false));
    if (snapshot.generation !== undefined && snapshot.generation !== launch.worker_generation) {
      launch = { ...launch, worker_generation: snapshot.generation };
      await this.#save(file, launch);
    }
    let submitted: Awaited<ReturnType<ProcessSession["stageCrew"]>> = "waiting";
    if (snapshot.terminal_connected) {
      for (let i = 0; i < 12; i++) {
        submitted = await worker.stageCrew(spec, text, current).catch(async () =>
          await worker.hasCrewPaste() ? "unknown" as const : "waiting" as const);
        if (submitted !== "waiting") break;
        current();
        await delay(150);
      }
    }
    if (submitted === "waiting" && await worker.hasCrewPaste()) submitted = "unknown";
    if (submitted === "waiting" || snapshot.generation === undefined) {
      current();
      const waiting = snapshot.terminal_connected ? true : undefined;
      if (launch.waiting_for_terminal !== waiting) {
        launch = { ...launch, waiting_for_terminal: waiting };
        await this.#save(file, launch);
      }
      return launch;
    }
    const row = this.#claudeAssignment(launch, snapshot.generation);
    const result = await this.#observe(work, row);
    await this.#save(file, result);
    if (result.report) this.#reportArrived(work, result);
    else if (result.turn_id) void this.observeWorkerCompletion({ type: "crew_turn_ended", work_ref: work,
      session_id: result.worker.session_id, thread_id: result.worker.thread_id, turn_id: result.turn_id }).catch(() => {});
    if (this.autoCloseEnabled) {
      this.#autoWorks.set(this.#directory(work), work);
      this.refreshAutoClose();
    }
    current();
    return result;
  }
  #claudeAssignment(launch: CrewLaunch, generation: number): CrewAssignment {
    const hash = digest(launch.operation_key);
    const thread_id = launch.worker_thread_id!;
    return {
      ...fixedInput({ ...launch, worker: { session_id: launch.worker_session_id, thread_id, generation } }),
      worker_client: "claude-code", created_at: launch.created_at, run_id: "crew-run-" + hash, report_expected: true,
      task_id: "crew-task-" + hash, dispatch_id: "crew-dispatch-" + hash,
      state: "dispatching", worker_created: true, worker_runtime: thread_id,
    };
  }
  async #coordinatorCheck(work: WorkRef, coordinator: CrewSession, check: () => void) {
    const session = await this.#fixed(work, coordinator);
    const current = () => {
      check();
      const value = session.snapshot(false);
      if (value.thread_id !== coordinator.thread_id || value.generation !== coordinator.generation || value.surface !== "gui")
        throw Error("原协调会话已变化。");
    };
    current();
    return current;
  }
  async #recoverAssignment(work: WorkRef, file: string, prior: CrewAssignment, current: () => void) {
    const observed = await this.#observe(work, prior);
    if (observed.state !== prior.state || observed.turn_id !== prior.turn_id || observed.report && !prior.report) {
      await this.#save(file, observed);
      if (observed.report && !prior.report) this.#reportArrived(work, observed);
    }
    current();
    return observed.worker_runtime ? projectResource(observed, transferredResources(await this.#records(work))) : observed;
  }
  async dispatch(work:WorkRef,input:CrewAssignmentInput,check:()=>void):Promise<CrewAssignment> {
    const fixed=fixedInput(input);
    const file=this.#file(work,fixed.operation_key);
    const lease=this.#lease(work);
    await lease.acquire();
    try {
      const current=await this.#coordinatorCheck(work,fixed.coordinator,check);
      const prior=await this.#record(file);
      if(prior) {
        if(prior.state==="provisioning"||prior.worker_created||digest(fixedInput(prior))!==digest(fixed))
          throw Error("原派发操作键对应另一项任务。");
        return await this.#recoverAssignment(work,file,prior,current);
      }
      if (!await this.sessions.contains(work, fixed.worker.session_id)) throw Error("会话不在当前作品中。");
      const worker = await this.sessions.get(work, "gui", fixed.worker.session_id, "background");
      const snapshot=worker.snapshot(false);
      if (snapshot.thread_id !== fixed.worker.thread_id || snapshot.generation !== fixed.worker.generation)
        throw Error("会话输入权已变化，请重新选取原会话。");
      if (worker instanceof ProcessSession) {
        fixedLaunch({ ...fixed, worker_client: "claude-code" });
        if (!worker.crewSpec || !snapshot.crew_runtime)
          throw Error("请连接原 Claude Crew 终端。");
      } else if (!(worker instanceof ExternalAgentSession ? usableAcpWorker(worker.snapshot())
        : isDesktopCodex(worker) && usable(snapshot))) {
        throw Error("原执行会话正忙，请等当前轮次结束。");
      }
      const stored=await this.#allRecords(work);
      const transferred=transferredResources(stored.filter(row => row.state !== "provisioning"));
      let predecessor: CrewAssignment | undefined;
      for(const record of stored){
        if(record.state==="provisioning") {
          if(record.worker_session_id===fixed.worker.session_id)throw Error("此执行会话的原派发待核对。");
          continue;
        }
        if(record.worker.session_id!==fixed.worker.session_id)continue;
        if(record.resource_release?.state==="requested")throw Error("原执行会话的关闭回执待核对。");
        const ownsResource = !transferred.has(record.dispatch_id) && !record.resource_release &&
          !!record.worker_runtime && record.worker_runtime === snapshot.crew_runtime && sameRecipient(record.worker, fixed.worker);
        if (!active.has(record.state) && !ownsResource) continue;
        const observed = await this.#observe(work, record);
        if (active.has(observed.state)) throw Error("原执行会话仍有待核对的 Crew 派发。");
        if (observed.state !== record.state || observed.report && !record.report) {
          await this.#save(this.#file(work, record.operation_key), observed);
          if (observed.report && !record.report) this.#reportArrived(work, observed);
        }
        if (ownsResource) {
          if (predecessor) throw Error("发现多个执行资源归属，请核对原派发。");
          predecessor = observed;
        }
      }
      if (worker instanceof ProcessSession && (!predecessor || predecessor.worker_client !== "claude-code" ||
          predecessor.state !== "finished" || !sameRecipient(predecessor.coordinator, fixed.coordinator) ||
          !await worker.canContinueCrew(predecessor.dispatch_id)))
        throw Error("请从原协调会话确认 Claude 终端空闲后继续派发。");
      return await this.#sendAssignment(work,file,fixed,worker,current,undefined,predecessor);
    } finally {await lease.release();}
  }
  async #sendAssignment(work: WorkRef, file: string, fixed: CrewAssignmentInput,
    worker: CodexSession | DesktopCodexSession | ProcessSession | ExternalAgentSession, current: () => void,
    launch?: { created_at: string; draft_version: number; runtime?: string }, predecessor?: CrewAssignment) {
    const hash=digest(fixed.operation_key), dispatch_id="crew-dispatch-"+hash;
    const row:CrewAssignment={...fixed,run_id:"crew-run-"+hash,task_id:"crew-task-"+hash,
      dispatch_id,created_at:launch?.created_at ?? new Date().toISOString(),state:"dispatching",report_expected:true,
      ...(launch ? {worker_created:true,worker_runtime:launch.runtime} : {}),
      ...(predecessor ? { resource_predecessor: predecessor.dispatch_id, worker_runtime: predecessor.worker_runtime,
        resource_kept_open: predecessor.resource_kept_open } : {})};
    if (worker instanceof ProcessSession) row.worker_client = "claude-code";
    if (worker instanceof ExternalAgentSession) {
      const client = worker.snapshot(false).client;
      if (!isCrewAcpClient(client)) throw Error("原聊天引擎不可用于 Crew 派发。");
      row.worker_client = client;
    }
    current();
    // The successor row is the transfer. The predecessor remains readable and owns no second copy.
    await this.#save(file,row);
    try {
      if (worker instanceof ProcessSession) {
        const status = await worker.stageCrew(worker.crewSpec!, claudeCrewInput(row.task), () => {
          current();
          if (worker.snapshot(false).generation !== fixed.worker.generation)
            throw Object.assign(Error("原执行会话输入权已变化。"), { notSent: true });
        }, { dispatch_id, predecessor: predecessor!.dispatch_id });
        if (status === "waiting") throw Object.assign(Error("Claude 原终端尚未就绪。"), { notSent: true });
      } else if (worker instanceof ExternalAgentSession) {
        await worker.sendCrewTask({ worker: row.worker, dispatch_id, task: row.task }, current);
      } else {
        const receipt=await worker.sendCrewTask({worker:row.worker,dispatch_id,task:row.task,
          ...(launch ? { empty_draft_version: launch.draft_version } : {})},current);
        const message=receipt.messages.find(message=>message.id===dispatch_id&&message.delivery==="accepted");
        row.turn_id=message?.turn_id;
      }
      Object.assign(row,await this.#observe(work,row));
    } catch(error) {
      const observed=await this.#observe(work,row);
      Object.assign(row,observed);
      if(observed.state==="unknown"&&(error as Error & {notSent?:boolean}).notSent &&
          (!(worker instanceof ProcessSession) || !await worker.hasCrewPaste(dispatch_id))) {
        row.state="rejected";row.error="原执行会话未接收任务。";
      }
    }
    if (predecessor && row.state === "rejected") {
      delete row.resource_predecessor;
      delete row.worker_runtime;
      delete row.resource_kept_open;
    }
    await this.#save(file,row);
    if (predecessor) this.#resourceChanged(work, predecessor);
    if (row.report) this.#reportArrived(work, row);
    else if (worker instanceof ProcessSession && row.turn_id) void this.observeWorkerCompletion({
      type: "crew_turn_ended", work_ref: work, session_id: row.worker.session_id,
      thread_id: row.worker.thread_id, turn_id: row.turn_id,
    }).catch(() => {});
    if (row.worker_runtime && this.autoCloseEnabled) {
      this.#autoWorks.set(this.#directory(work), work);
      this.refreshAutoClose();
    }
    current();
    return row;
  }
}

export const isCrewRequest = (method: string) => ["crew_view", "crew_dispatch", "crew_operation", "crew_stop",
  "crew_approvals", "crew_approval_answer", "crew_approval_feed", "crew_messages", "crew_launch", "crew_resource",
  "crew_terminal_archive", "crew_reopen", "crew_reopen_status", "crew_note_send", "crew_note_status", "crew_acknowledge"].includes(method);

export function requestCrew(service:CrewService,method:string,work:WorkRef|undefined,input:{
  session_id?:string; generation?:number; coordinator?:CrewSession; assignment?:CrewAssignmentInput; operation_key?:string;
  approval_token?: string; decision?: CrewApprovalDecision; launch?: {title:string;task:string;worker_client?:CrewLaunchInput["worker_client"]};
  resource_action?: "keep" | "allow" | "release" | "observe"; resume_key?: string; dispatch_key?: string; text?: string; interrupt?:boolean;
  question?:true;for_question?:string;
},check:()=>void) {
  const coordinator=method==="crew_dispatch"?input.assignment?.coordinator:input.coordinator;
  if(!work||!coordinator||coordinator.session_id!==input.session_id||coordinator.generation!==input.generation)
    throw Error("请在当前作品的原协调会话打开 Crew。");
  check();
  if(method==="crew_dispatch")return service.dispatch(work,input.assignment!,check);
  if(method==="crew_launch")return service.launch(work,coordinator,input.operation_key!,check,input.launch);
  if(method==="crew_resource")return service.resource(work,coordinator,input.operation_key!,input.resource_action!,check);
  if(method==="crew_terminal_archive")return service.terminalArchive(work,coordinator,input.operation_key!,check);
  if(method==="crew_note_send"||method==="crew_note_status")
    return service.note(work,coordinator,input.dispatch_key!,input.operation_key!,check,
      method==="crew_note_send"?{text:input.text!,interrupt:input.interrupt,question:input.question,for_question:input.for_question}:undefined);
  if(method==="crew_reopen"||method==="crew_reopen_status")
    return service.resumeClaude(work,coordinator,input.operation_key!,check,input.resume_key,method==="crew_reopen");
  if(method==="crew_operation")return service.operation(work,coordinator,input.operation_key!,check);
  if(method==="crew_stop")return service.stop(work,coordinator,input.operation_key!,check);
  if(method==="crew_approval_feed")return service.approvalFeed(work,coordinator,check);
  if(method==="crew_messages")return service.messages(work,coordinator,check);
  if(method==="crew_acknowledge")return service.acknowledgeWorker(work,coordinator,input.operation_key!,check);
  if (method === "crew_approvals" || method === "crew_approval_answer")
    return service.approvals(work, coordinator, input.operation_key!, check,
      method === "crew_approval_answer" ? { token: input.approval_token!, decision: input.decision! } : undefined);
  return service.view(work,coordinator,check);
}
