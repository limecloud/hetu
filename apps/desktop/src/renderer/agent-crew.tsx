import React, { useEffect, useRef, useState } from "react";
import { Icon } from "@hetu/workbench-ui";
import { isCrewAcpClient, type CrewApprovalDecision, type CrewAssignment, type CrewAssignmentApprovals, type CrewAssignmentInput, type CrewLaunch, type CrewLaunchInput, type CrewSession, type CrewTerminalArchive, type CrewView } from "../shared/crew.ts";
import { CrewApprovalCard } from "./agent-crew-approvals.tsx";
import { useSessionView } from "./session-view.tsx";
import { desktop } from "./bridge.ts";
import type { AgentSessionEvent } from "../agent-session-contract.ts";

const labels = {
  dispatching: "正在派发", running: "执行中", finished: "轮次已结束", stopped: "已停止",
  failed: "未完成", unknown: "结果待核对", rejected: "未接收",
};
const reportLabels = { succeeded: "执行方报告完成", failed: "执行方报告未完成", blocked: "执行方报告受阻" };

export function AgentCrew({ coordinator, openSession, openPending }: {
  coordinator: CrewSession;
  openSession(session: CrewSession, connect?: boolean): Promise<void>;
  openPending(session: string): Promise<void>;
}) {
  const sessionCall = useSessionView();
  const details = useRef<HTMLDetailsElement>(null);
  const inFlight = useRef(false);
  const [view, setView] = useState<CrewView>();
  const [approvals, setApprovals] = useState<Record<string, CrewAssignmentApprovals["approvals"]>>({});
  const [terminalOutput, setTerminalOutput] = useState<Record<string, CrewTerminalArchive>>({});
  const [workerId, setWorkerId] = useState("");
  const [title, setTitle] = useState("");
  const [task, setTask] = useState("");
  const [pending, setPending] = useState<CrewAssignmentInput | CrewLaunchInput>();
  const [noteDraft, setNoteDraft] = useState<{ dispatch: string; text: string; pending?: string; interrupt?:boolean; topic?:string }>();
  const [sentNote, setSentNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const scope = { session_id: coordinator.session_id, generation: coordinator.generation };
  const worker = view?.workers.find(row => row.session_id === workerId);
  const newClient: CrewLaunchInput["worker_client"] = workerId === "new-claude"
    ? "claude-code" : view?.acp_workers?.find(row => workerId === "new-" + row.client)?.client;
  const newWorker = workerId === "new" || !!newClient;
  const noteTopic = noteDraft?.topic;
  const noteDispatch = view?.assignments.find(row => row.operation_key === noteDraft?.dispatch);
  const missingNoteQuestion = !!noteTopic && noteTopic !== "question" &&
    !view?.questions?.some(question => question.dispatch_id === noteDispatch?.dispatch_id && question.id === noteTopic);

  useEffect(() => {
    let sequence = 0;
    const unsubscribe = desktop.onAgentSession((event: AgentSessionEvent) => {
      if (event.type !== "crew_resource_changed" || event.session_id !== coordinator.session_id ||
          event.thread_id !== coordinator.thread_id || !details.current?.open || inFlight.current) return;
      const ticket = ++sequence;
      void sessionCall("crew_view", { session_id: coordinator.session_id, generation: coordinator.generation, coordinator })
        .then(value => { if (ticket === sequence && details.current?.open && !inFlight.current) setView(value); })
        .catch(() => {});
    });
    return () => { ++sequence; unsubscribe(); };
  }, [sessionCall, coordinator.session_id, coordinator.thread_id, coordinator.generation]);

  function close(focus = false) {
    if (!details.current) return;
    details.current.open = false;
    if (focus) details.current.querySelector("summary")?.focus();
  }

  async function run(action: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (error) { setError((error as Error).message); }
    finally { inFlight.current = false; setBusy(false); }
  }
  async function refresh() {
    setView(await sessionCall("crew_view", { ...scope, coordinator }));
  }
  async function refreshApprovals(operation_key: string) {
    const value: CrewAssignmentApprovals = await sessionCall("crew_approvals", { ...scope, coordinator, operation_key });
    setApprovals(current => ({ ...current, [value.operation_key]: value.approvals }));
  }
  async function answerApproval(operation_key: string, approval_token: string, decision: CrewApprovalDecision) {
    try {
      const value: CrewAssignmentApprovals = await sessionCall("crew_approval_answer", {
        ...scope, coordinator, operation_key, approval_token, decision,
      });
      setApprovals(current => ({ ...current, [value.operation_key]: value.approvals }));
    } catch (error) {
      await refreshApprovals(operation_key);
      throw error;
    }
    await refreshApprovals(operation_key);
  }
  function showResult(result: CrewAssignment, clearForm = true) {
    setView(current => ({
      ...current,
      workers: current?.workers.filter(row => row.session_id !== result.worker.session_id) ?? [],
      assignments: [result, ...(current?.assignments.filter(row => row.dispatch_id !== result.dispatch_id) ?? [])],
      launches: current?.launches?.filter(row => row.operation_key !== result.operation_key),
    }));
    if (clearForm) resetForm();
  }
  function resetForm() {
    setPending(undefined);
    setWorkerId("");
    setTitle("");
    setTask("");
  }
  async function launch(operation_key: string, draft?: CrewLaunchInput) {
    const result: CrewAssignment | CrewLaunch = await sessionCall("crew_launch", {
      ...scope, coordinator, operation_key, ...(draft ? {launch:{
        title:draft.title, task:draft.task, worker_client:draft.worker_client,
      }} : {}),
    });
    const clearForm = !!draft || pending?.operation_key === operation_key;
    if (result.state === "provisioning") {
      if (clearForm) resetForm();
    } else showResult(result, clearForm);
    await refresh();
  }
  async function dispatch() {
    if ((!worker && !newWorker) || !title.trim() || !task.trim() || pending) return;
    const draft = { operation_key: crypto.randomUUID(), coordinator, title, task };
    if (!worker) {
      const request: CrewLaunchInput = { ...draft, ...(newClient ? { worker_client: newClient } : {}) };
      setPending(request);
      await launch(request.operation_key, request);
      return;
    }
    const assignment = { ...draft, worker };
    setPending(assignment);
    try { showResult(await sessionCall("crew_dispatch", { ...scope, assignment })); }
    catch (error) {
      const result = await sessionCall("crew_operation", {
        ...scope, coordinator, operation_key: assignment.operation_key,
      });
      if (result) showResult(result);
      else { setPending(undefined); throw error; }
    }
    await refresh();
  }
  async function recover(operation_key: string) {
    const result = await sessionCall("crew_operation", { ...scope, coordinator, operation_key });
    if (pending?.operation_key === operation_key) {
      if (result) showResult(result);
      else { setPending(undefined); setError("未找到原派发，任务草稿已保留。"); }
    }
    await refresh();
  }
  async function resource(operation_key: string, resource_action: "keep" | "allow" | "release" | "observe") {
    const result: CrewAssignment = await sessionCall("crew_resource", { ...scope, coordinator, operation_key, resource_action });
    showResult(result, false);
    await refresh();
  }
  async function sendNote() {
    if (!noteDraft?.text.trim() || missingNoteQuestion && !noteDraft.pending) return;
    const { dispatch, text, pending, topic } = noteDraft;
    const operation_key = pending ?? crypto.randomUUID();
    const input = { ...scope, coordinator, dispatch_key: dispatch, operation_key };
    setNoteDraft({ ...noteDraft, pending: operation_key });
    if (pending) {
      const result = await sessionCall("crew_note_status", input);
      if (!result.message) {
        setNoteDraft({ ...noteDraft, pending:undefined });
        throw Error("未找到原消息，草稿已保留。");
      }
    } else await sessionCall("crew_note_send", { ...input, text,...(noteDraft.interrupt?{interrupt:true}:{}),
      ...(topic==="question"?{question:true}:topic?{for_question:topic}:{}) });
    setNoteDraft(undefined);
    setSentNote(dispatch);
    if(topic==="question")await refresh();
  }

  return <details className="popover-menu agent-crew" data-keep-open-on-action ref={details} onToggle={event => {
    if (event.currentTarget.open) void run(refresh);
  }} onKeyDown={event => {
    if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229 || !event.currentTarget.open) return;
    event.preventDefault();
    event.stopPropagation();
    close(true);
  }}>
    <summary aria-label="Crew" title="Crew"><Icon name="branch" size={14}/></summary>
    <section className="menu-panel agent-crew-panel" aria-label="Crew 任务" aria-busy={busy}>
      <header><strong>Crew</strong><button type="button" className="icon-button" disabled={busy} aria-label="刷新 Crew" title="刷新 Crew" onClick={() => void run(refresh)}><Icon name="refresh" size={14}/></button></header>
      {error && <p role="alert">{error}</p>}
      {!!(view?.assignments.length || view?.launches?.length) && <ul>
        {view?.launches?.map(row => <li key={row.operation_key}>
          <div><strong>{row.title}</strong><span>{row.worker_client === "claude-code" ? "等待终端就绪" : "启动待核对"}</span></div>
          {row.worker_client === "claude-code" && row.worker_generation !== undefined &&
            <button type="button" disabled={busy} onClick={() => void run(async () => {
              await openPending(row.worker_session_id);
              close();
            })}>打开执行终端</button>}
          <button type="button" disabled={busy} onClick={() => void run(() => launch(row.operation_key))}>核对原派发</button>
        </li>)}
        {view?.assignments.map(row => <li key={row.dispatch_id}>
          <div><strong>{row.title}</strong><span>{row.stop_requested&&["running","unknown"].includes(row.state)?"停止待核对":labels[row.state]}</span></div>
          {row.report ? <details className="agent-crew-report">
            <summary>{reportLabels[row.report.outcome]}</summary>
            <p>{row.report.summary}</p>
          </details> : row.report_pending && <span>回报待核对</span>}
          {row.turn_id && !row.worker_client && <details className="agent-crew-report" onToggle={event => {
            if (event.currentTarget.open) void run(() => refreshApprovals(row.operation_key));
          }}>
            <summary>执行审批</summary>
            {approvals[row.operation_key]?.map(approval => <CrewApprovalCard key={approval.token} approval={approval}
              busy={busy} notify={setError} answer={decision =>
                void run(() => answerApproval(row.operation_key, approval.token, decision))}/>)}
            {approvals[row.operation_key]?.length === 0 && <p>当前派发没有待处理的执行审批。</p>}
            <button type="button" disabled={busy}
              onClick={() => void run(() => refreshApprovals(row.operation_key))}>核对审批</button>
          </details>}
          <div>
            <button type="button" disabled={busy} onClick={() => void run(async () => {
              if (row.worker_client === "claude-code" && row.resource_release?.state === "released") {
                const input = { ...scope, coordinator, operation_key: row.operation_key };
                const status = await sessionCall("crew_reopen_status", input);
                const resume_key = ["unknown", "ready"].includes(status.state) ? status.resume_key : crypto.randomUUID();
                const reopened = await sessionCall("crew_reopen", { ...input, resume_key });
                if (reopened.state !== "ready") {
                  throw Error(reopened.state === "unknown" ? "Claude 会话仍在恢复，请再次打开以核对。" : "Claude 未能恢复原会话。");
                }
              }
              const reconnectAcp = isCrewAcpClient(row.worker_client) && row.resource_release?.state === "released";
              await openSession(row.worker, reconnectAcp ? true : undefined);
              close();
            })}>打开执行会话</button>
            {row.state==="running"&&!row.stop_requested&&<button type="button" disabled={busy} onClick={() => void run(async () => {
              await sessionCall("crew_stop", { ...scope, coordinator, operation_key: row.operation_key });
              await refresh();
            })}>停止任务</button>}
            {(["running", "dispatching", "unknown"].includes(row.state)||row.report_pending) &&
              <button type="button" disabled={busy} onClick={() => void run(() => recover(row.operation_key))}>核对原派发</button>}
            {(row.worker_client === "claude-code" || isCrewAcpClient(row.worker_client)) && row.turn_id && !row.resource_release &&
              !row.resource_transferred && ["running", "finished"].includes(row.state) && noteDraft?.dispatch !== row.operation_key &&
              <button type="button" disabled={busy || !!noteDraft} onClick={() => {
                setNoteDraft({ dispatch: row.operation_key, text: "" });
                setSentNote("");
              }}>写消息</button>}
          </div>
          {noteDraft?.dispatch === row.operation_key && <fieldset disabled={busy}>
            <label>消息类型<select value={noteDraft.topic??""} disabled={!!noteDraft.pending}
              onChange={event=>setNoteDraft({...noteDraft,topic:event.currentTarget.value})}>
              <option value="">普通留言</option><option value="question">提出问题</option>
              {missingNoteQuestion && <option value={noteTopic} disabled>原问题待核对</option>}
              {view?.questions?.filter(question=>question.dispatch_id===row.dispatch_id).map((question,index)=>
                <option key={question.id} value={question.id}>跟进问题 {index+1}：{question.summary}</option>)}
            </select></label>
            <label>给执行会话的消息<textarea rows={2} value={noteDraft.text} readOnly={!!noteDraft.pending}
              onChange={event => setNoteDraft({ ...noteDraft, text: event.currentTarget.value })}/></label>
            {row.worker_client==="claude-code"&&row.state==="running"&&<label><input type="checkbox" checked={!!noteDraft.interrupt} disabled={!!noteDraft.pending} onChange={event=>setNoteDraft({...noteDraft,interrupt:event.currentTarget.checked})}/>尝试中断当前轮次</label>}
            <div>
              {!noteDraft.pending && <button type="button" onClick={() => setNoteDraft(undefined)}>取消</button>}
              <button type="button" disabled={!noteDraft.text.trim() || missingNoteQuestion && !noteDraft.pending}
                onClick={() => void run(sendNote)}>
                {noteDraft.pending ? "核对原消息" : "发送消息"}
              </button>
            </div>
          </fieldset>}
          {view?.question_unavailable?.includes(row.dispatch_id) &&
            <span role="status">原派发的消息记录待核对</span>}
          {sentNote === row.operation_key && <span role="status">已加入执行会话收件</span>}
          {row.resource_release?.state === "released" && <span>执行端已关闭</span>}
          {row.resource_release?.terminal_archived && <details className="agent-crew-report" onToggle={event => {
            if (!event.currentTarget.open || terminalOutput[row.operation_key]) return;
            void run(async () => {
              const value: CrewTerminalArchive = await sessionCall("crew_terminal_archive", { ...scope, coordinator, operation_key: row.operation_key });
              setTerminalOutput(current => ({ ...current, [row.operation_key]: value }));
            });
          }}>
            <summary>终端输出</summary>
            {terminalOutput[row.operation_key] && <>
              {terminalOutput[row.operation_key].truncated && <p>仅保留末尾输出。</p>}
              <pre tabIndex={0} aria-label="关闭前终端输出">{terminalOutput[row.operation_key].text || "终端没有输出。"}</pre>
            </>}
          </details>}
          {row.resource_release?.state === "requested" && <button type="button" disabled={busy}
            onClick={() => void run(() => resource(row.operation_key, "observe"))}>核对关闭回执</button>}
          {row.resource_transferred && <span>执行会话已交给后续任务</span>}
          {row.worker_runtime && !row.resource_transferred && !row.resource_release && <div>
            <button type="button" disabled={busy} onClick={() => void run(() =>
              resource(row.operation_key, row.resource_kept_open ? "allow" : "keep"))}>
              {row.resource_kept_open ? "取消保留" : "保留会话"}
            </button>
            {!row.resource_kept_open && !row.report_pending && ["finished", "failed", "stopped"].includes(row.state) && !!row.turn_id &&
              <button type="button" disabled={busy} onClick={() => void run(() => resource(row.operation_key, "release"))}>
                关闭执行端
              </button>}
          </div>}
        </li>)}
      </ul>}
      {pending && <p role="status">派发结果待核对 <button type="button" disabled={busy} onClick={() => void run(() =>
        "worker" in pending ? recover(pending.operation_key) : launch(pending.operation_key, pending))}>核对原派发</button></p>}
      {view && <form onSubmit={event => { event.preventDefault(); void run(dispatch); }}>
        <fieldset disabled={!!pending}>
          <label>执行会话<select value={worker?.session_id ?? (newWorker ? workerId : "")} onChange={event => setWorkerId(event.currentTarget.value)} required>
            <option value="">选择会话</option>
            <option value="new">新建 Codex 会话</option>
            {view.claude_available && <option value="new-claude">新建 Claude 终端</option>}
            {view.acp_workers?.map(row =>
              <option key={row.client} value={"new-" + row.client}>新建 {row.label} 会话</option>)}
            {view?.workers.map(row => <option key={row.session_id} value={row.session_id}>{row.title}</option>)}
          </select></label>
          <label>任务名称<input value={title} onChange={event => setTitle(event.currentTarget.value)} maxLength={120} required/></label>
          <label>任务<textarea value={task} onChange={event => setTask(event.currentTarget.value)} rows={3} required/></label>
          <button type="submit" className="primary" disabled={busy || (!worker && !newWorker) || !title.trim() || !task.trim()}>派发任务</button>
        </fieldset>
      </form>}
    </section>
  </details>;
}
