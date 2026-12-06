import React, { useEffect, useRef, useState } from "react";
import type { WorkRef } from "@hetu/plugin-sdk";
import type { AgentSessionEvent } from "../agent-session-contract.ts";
import type { CrewApproval, CrewApprovalDecision, CrewApprovalEntry, CrewSession } from "../shared/crew.ts";
import { desktop } from "./bridge.ts";
import { CodexRequest } from "./codex-request.tsx";
import { useSessionView } from "./session-view.tsx";
import "./agent-crew-approvals.css";

export function CrewApprovalCard({ approval, busy, notify, answer }: {
  approval: CrewApproval;
  busy: boolean;
  notify(message: string): void;
  answer(decision: CrewApprovalDecision): void;
}) {
  if (approval.state === "pending" && approval.request)
    return <CodexRequest request={approval.request} detail={approval.detail} onceOnly busy={busy}
      notify={notify} onAnswer={(_, decision) => { if (decision) answer(decision); }}/>;
  return <><p role="status">{approval.state === "resolved"
    ? approval.decision === "allow" ? "已允许本次" : "已拒绝"
    : approval.state === "unknown" ? "审批结果待核对" : "等待执行端确认"}</p>
    {approval.state === "resolved" && approval.coordinator_reason && <p>协调智能体的理由：{approval.coordinator_reason}</p>}
  </>;
}

export function AgentCrewApprovalStack({ coordinator, work, openSession, notify }: {
  coordinator: CrewSession;
  work: WorkRef;
  openSession(session: CrewSession): Promise<void>;
  notify(message: string): void;
}) {
  const call = useSessionView();
  const [entries, setEntries] = useState<CrewApprovalEntry[]>([]);
  const [announcement, setAnnouncement] = useState("");
  const [submitting, setSubmitting] = useState<ReadonlySet<string>>(new Set());
  const sent = useRef(new Set<string>());
  const refresh = useRef(() => {});
  const { session_id, thread_id, generation } = coordinator;
  const { workspace_id, object_id, kind } = work;

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const seen = new Set<string>();
    let running = false;
    let again = false;
    async function load() {
      running = true;
      try {
        const value: CrewApprovalEntry[] = await call("crew_approval_feed", {
          session_id, generation, coordinator: { session_id, thread_id, generation },
        });
        if (!live) return;
        const arrived = value.flatMap(row => row.approvals).filter(approval =>
          approval.state === "pending" && !seen.has(approval.token));
        for (const approval of arrived) seen.add(approval.token);
        setEntries(value);
        if (arrived.length) setAnnouncement(`有 ${arrived.length} 项新的 Crew 执行审批`);
        else if (!value.length) setAnnouncement("");
      } catch { if (live) setEntries([]); }
      finally {
        running = false;
        if (live && again) { again = false; schedule(); }
      }
    }
    function schedule() {
      if (!live) return;
      if (running) { again = true; return; }
      if (timer) return;
      timer = setTimeout(() => { timer = undefined; void load(); }, 40);
    }
    const unsubscribe = desktop.onAgentSession((event: AgentSessionEvent) => {
      const target = event.type === "crew_approval_changed" ? event
        : event.type === "snapshot" && ["disconnected","stopped"].includes(event.snapshot.state) ? event.snapshot
        : undefined;
      const source = target?.work_ref;
      if (!source) return;
      if (source.workspace_id === workspace_id && source.kind === kind && source.object_id === object_id &&
          target.session_id !== session_id) schedule();
    });
    refresh.current = schedule;
    schedule();
    return () => { live = false; clearTimeout(timer); unsubscribe(); refresh.current = () => {}; };
  }, [call, session_id, thread_id, generation, workspace_id, object_id, kind]);

  async function answer(row: CrewApprovalEntry, token: string, decision: CrewApprovalDecision) {
    if (sent.current.has(token)) return;
    sent.current.add(token);
    setSubmitting(new Set(sent.current));
    try {
      await call("crew_approval_answer", { session_id, generation, coordinator,
        operation_key: row.operation_key, approval_token: token, decision });
    } catch (error) {
      notify((error as Error).message);
    } finally {
      sent.current.delete(token);
      setSubmitting(new Set(sent.current));
      refresh.current();
    }
  }

  return <>
    <span className="agent-crew-approval-announcement" role="status" aria-atomic="true">{announcement}</span>
    {!!entries.length && <section className="agent-worker-dock agent-crew-approval-stack" aria-label="Crew 待审">
      {entries.map(row => <div key={row.operation_key} className="agent-crew-approval-group">
        <header><span>{row.title}</span>
          <button type="button" onClick={() => void openSession(row.worker).catch(error => notify(error.message))}>打开执行会话</button>
        </header>
        {row.approvals.map(approval => <CrewApprovalCard key={approval.token} approval={approval}
          busy={submitting.has(approval.token)} notify={notify}
          answer={decision => void answer(row, approval.token, decision)}/>)}
      </div>)}
    </section>}
  </>;
}
