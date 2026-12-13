import React, { useEffect, useRef, useState } from "react";
import { Icon } from "@hetu/workbench-ui";
import type { WorkRef } from "@hetu/plugin-sdk";
import type { AgentSessionEvent, SessionSnapshot } from "../agent-session-contract.ts";
import { crewMessageAttempt, withCrewDelivery, type CrewMessage, type CrewSession } from "../shared/crew.ts";
import { desktop } from "./bridge.ts";
import { useSessionView } from "./session-view.tsx";
import "./agent-crew-messages.css";

export type CrewConversation = { work: WorkRef; coordinator: CrewSession; openSession(session: CrewSession): Promise<void> };
const empty: CrewMessage[] = [];

export function useCrewMessages(conversation: CrewConversation | undefined) {
  const call = useSessionView();
  const scope = conversation?.coordinator;
  const work = conversation?.work;
  const key = scope && work ? JSON.stringify([work.workspace_id, work.kind, work.object_id, scope.session_id, scope.thread_id, scope.generation]) : "";
  const [view, setView] = useState<{ key: string; messages: CrewMessage[]; notice: string }>();
  const workspaceId = work?.workspace_id;
  const kind = work?.kind;
  const objectId = work?.object_id;
  const sessionId = scope?.session_id;
  const threadId = scope?.thread_id;
  const generation = scope?.generation;
  useEffect(() => {
    if (!key || !sessionId || !threadId || generation === undefined) return;
    let active = true;
    let awaiting = false;
    let pending = false;
    let initialized = false;
    const seen = new Set<string>();
    async function refresh() {
      if (awaiting) { pending = true; return; }
      awaiting = true;
      try {
        const messages: CrewMessage[] = await call("crew_messages", {
          session_id: sessionId, generation, coordinator: { session_id: sessionId, thread_id: threadId, generation },
        });
        if (!active) return;
        const arrived = messages.filter(message => !seen.has(message.id));
        for (const message of arrived) seen.add(message.id);
        const notice = initialized && arrived.length ? `收到 ${arrived.length} 条 Crew 消息` : "";
        initialized = true;
        setView(previous => ({ key, messages, notice: notice || (previous?.key === key ? previous.notice : "") }));
      } catch {
        // 保留该会话已经展示的消息，等待原连接重新核对。
      } finally {
        awaiting = false;
        if (active && pending) { pending = false; void refresh(); }
      }
    }
    const unsubscribe = desktop.onAgentSession((event: AgentSessionEvent) => {
      if (event.type === "crew_messages_changed" && event.session_id === sessionId &&
          event.thread_id === threadId && event.work_ref.workspace_id === workspaceId &&
          event.work_ref.kind === kind && event.work_ref.object_id === objectId) void refresh();
    });
    void refresh();
    return () => { active = false; unsubscribe(); };
  }, [call, key, workspaceId, kind, objectId, sessionId, threadId, generation]);
  return view?.key === key ? view : { messages: empty, notice: "" };
}

const outcomes = { succeeded: "执行方报告完成", failed: "执行方报告未完成", blocked: "执行方报告受阻" };
const deliveryLabels = { queued: "等待会话空闲", checking: "送达待核对", accepted: "已送达会话", rejected: "原会话拒绝接收" };

export function CrewMessageCard({ message, openSession, notify, acknowledge, waitingLabel = deliveryLabels.queued }: {
  message: CrewMessage;
  openSession?: CrewConversation["openSession"];
  notify(message: string): void;
  acknowledge?: (id: string) => Promise<void>;
  waitingLabel?: string;
}) {
  const report = message.kind === "report";
  const label = report ? outcomes[message.outcome] : message.kind === "note" ?
    (message.question?"协调会话提问":message.for_question?"跟进问题":"协调会话消息") :
    message.decision === "allow" ? "协调智能体已允许本次" : "协调智能体已拒绝";
  return <article className="agent-crew-message" aria-label={report ? "Crew 执行回报" :
    message.kind === "note" ? "Crew 协调会话消息" : "Crew 审批理由"}>
    <header>
      <strong>{message.title}</strong><span>{label}</span>
      {openSession && <button type="button" onClick={() => void openSession(message.sender).catch(error => notify(error.message))}>
        {report ? "打开执行会话" : "打开协调会话"}
      </button>}
      {acknowledge && !message.acknowledged_at && <button type="button" disabled={message.delivery === "checking"}
        onClick={() => void acknowledge(message.id).catch(error => notify(error.message))}>确认收件</button>}
    </header>
    {message.kind === "note" && message.question_summary && <p>原问题：{message.question_summary}</p>}
    <p>{message.text}</p>
    {message.acknowledged_at
      ? <span role="status">已确认收件</span>
      : message.delivery && <span role="status">{message.delivery === "queued" ? waitingLabel : deliveryLabels[message.delivery]}</span>}
  </article>;
}

export function TerminalCrewMessages({ conversation, attempts, notify }: {
  conversation: CrewConversation;
  attempts: SessionSnapshot["messages"];
  notify(message: string): void;
}) {
  const { messages, notice } = useCrewMessages(conversation);
  const call = useSessionView();
  const { coordinator } = conversation;
  const details = useRef<HTMLDetailsElement>(null);
  const trigger = useRef<HTMLElement>(null);
  const receipts = new Map(attempts.map(message => [message.id, message.delivery]));
  const inbox = messages.map(message => withCrewDelivery(message, receipts.get(crewMessageAttempt(message.id))));
  const pending = inbox.some(message => message.delivery === "queued" && !message.acknowledged_at);
  return <>
    <span className="agent-crew-approval-announcement" role="status" aria-atomic="true">{notice}</span>
    {!!messages.length && <details className="popover-menu agent-crew-mailbox" data-keep-open-on-action ref={details} onKeyDown={event => {
      if (event.key !== "Escape" || event.nativeEvent.isComposing || !details.current?.open) return;
      event.preventDefault();
      event.stopPropagation();
      details.current.open = false;
      trigger.current?.focus();
    }}>
      <summary ref={trigger} aria-label="Crew 消息" title={pending ? "Crew 有待送达消息" : "Crew 消息"} data-pending={pending}>
        <Icon name="comment" size={14}/>
      </summary>
      <section className="menu-panel agent-crew-mailbox-panel" aria-label="终端 Crew 收件">
        {inbox.map(message => <CrewMessageCard key={message.id} message={message} notify={notify}
          acknowledge={message.kind === "note" ? async operation_key => {
            await call("crew_acknowledge", { session_id: coordinator.session_id, generation: coordinator.generation, coordinator, operation_key });
          } : undefined}
          waitingLabel="等待终端接收" openSession={async sender => {
            await conversation.openSession(sender);
            if (details.current) details.current.open = false;
          }}/>)}
      </section>
    </details>}
  </>;
}
