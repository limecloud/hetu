import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test, expect } from "@playwright/test";
import { CrewService } from "../../src/main/agent/crew-service.ts";
import { crewDirectory, crewNoteFile } from "../../src/main/agent/crew-mailbox-store.ts";
import { crewReportInstruction, readCrewReport } from "../../src/main/agent/codex-crew-report.ts";
import { isDesktopCodex } from "../../src/main/agent/desktop-codex-session.ts";
import { crewAnswerTool } from "../../src/main/agent/crew-mcp-caller.ts";
import { atomicJson } from "../../src/main/agent/session-storage.ts";
import type { SessionSnapshot } from "../../src/agent-session-contract.ts";
import { crewAutoCloseGrace, type CrewAssignmentInput } from "../../src/shared/crew.ts";
import { connectSessionWorkspacePage, sessionWorkspaceHost } from "./session-workspace-host.ts";
import { acp } from "../fixtures/external-protocol-fixture.ts";

const scope = (snapshot: SessionSnapshot) => ({
  session_id: snapshot.session_id!, thread_id: snapshot.thread_id!, generation: snapshot.generation!,
});

test("Crew 派发给已打开的 Codex 终端，沿原轮次恢复及停止", async ({ page }) => {
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调终端" });
  try {
    const coordinator = scope(host.original);
    const crew = host.sessions.crew;
    await connectSessionWorkspacePage(page, host);
    const worker = await host.sessions.create(host.work, "gui", { client: "codex", surface: "gui", title: "执行终端" });
    await worker.start();
    await worker.updateDraft("切回聊天后继续的草稿");
    const gui = scope(worker.snapshot(false));
    const control = path.join(host.folder, "control.json");
    await atomicJson(control, { crew_prompt_frame: true, record_full_params: true });
    await worker.switchSurface("tui");
    const terminal = scope(worker.snapshot(false));
    await expect.poll(() => worker.snapshot(false).crew_delivery_ready).toBe(true);
    await worker.terminalInput("暂存于原生输入框", terminal.generation);
    await expect.poll(() => worker.snapshot().terminal_replay).toContain("暂存于原生输入框");
    const fixed = { operation_key: randomUUID(), coordinator, worker: terminal, title: "终端任务", task: "核对隔离片段。" };
    await expect(crew.dispatch(host.work, { ...fixed, worker: gui }, () => {})).rejects.toThrow("输入权已变化");
    await expect(crew.dispatch(host.work, fixed, () => {})).rejects.toThrow("原执行会话正忙");
    expect((await crew.view(host.work, coordinator, () => {})).workers).toEqual([]);
    const turns = () => host.wire().then(rows => rows.filter(row => row.method === "turn/start" && row.threadId === terminal.thread_id));
    expect(await turns()).toHaveLength(0);
    await worker.terminalInput("\x15", terminal.generation);
    await expect.poll(() => worker.snapshot(false).crew_delivery_ready).toBe(true);
    await page.getByLabel("Crew", { exact: true }).click();
    const panel = page.getByRole("region", { name: "Crew 任务" });
    await panel.getByLabel("执行会话").selectOption(terminal.session_id);
    await panel.getByRole("textbox", { name: "任务名称", exact: true }).fill(fixed.title);
    await panel.getByRole("textbox", { name: "任务", exact: true }).fill(fixed.task);
    await panel.getByRole("button", { name: "派发任务" }).click();
    await expect(panel.getByRole("listitem").filter({ hasText: fixed.title })).toBeVisible();
    const row = (await crew.view(host.work, coordinator, () => {})).assignments[0];
    expect(row).toMatchObject({ worker: terminal, state: "running" });
    expect(row.turn_id).toBeTruthy();
    const reopened = new CrewService(path.join(host.folder, "profile"), host.sessions);
    await expect(reopened.dispatch(host.work, { ...fixed, operation_key: row.operation_key }, () => {}))
      .resolves.toMatchObject({ dispatch_id: row.dispatch_id, turn_id: row.turn_id });
    expect(await turns()).toHaveLength(1);
    expect((await host.wire()).filter(event => event.kind === "native-input" && event.thread === terminal.thread_id)
      .map(event => event.data)).toEqual(["暂存于原生输入框", "\x15"]);
    await reopened.stop(host.work, coordinator, row.operation_key, () => {});
    await reopened.stop(host.work, coordinator, row.operation_key, () => {});
    expect((await host.wire()).filter(event => event.method === "turn/interrupt").map(event => event.params))
      .toEqual([{ threadId: terminal.thread_id, turnId: row.turn_id }]);
    await atomicJson(control, { crew_prompt_frame: true, action: "interrupt-complete",
      worker_threads: { [terminal.thread_id]: { pages: { latest: { data: [{ id: row.turn_id, status: "interrupted" }], nextCursor: null } } } },
    });
    await expect.poll(async () => (await reopened.operation(host.work, coordinator, row.operation_key, () => {}))?.state).toBe("stopped");
    expect(worker.snapshot(false)).toMatchObject({ surface: "tui", terminal_connected: true, thread_id: terminal.thread_id });
    await worker.switchSurface("gui");
    expect(worker.snapshot(false).draft).toBe("切回聊天后继续的草稿");
  } finally { await host.close(); }
});

test("Crew 关闭终端前保留隐藏草稿，关闭后从原派发读取纯文本", async ({ page }) => {
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调终端" });
  let auto: CrewService | undefined;
  try {
    const coordinator = scope(host.original);
    const crew = host.sessions.crew;
    const key = randomUUID();
    const assignment = await crew.launch(host.work, coordinator, key, () => {}, { title: "核对终端输出", task: "核对隔离片段。" });
    if (assignment.state === "provisioning") throw Error("原执行会话未就绪");
    const worker = await host.sessions.get(host.work, "gui", assignment.worker.session_id);
    if (!isDesktopCodex(worker)) throw Error("原受管执行宿主不可用");
    const control = path.join(host.folder, "control.json");
    const terminalSettings = { crew_prompt_frame: true, crew_prompt_columns: 100, crew_terminal_output: "终端里的核对结果" };
    await atomicJson(control, { ...terminalSettings, action: "complete", action_thread_id: assignment.worker.thread_id,
      answer_phase: "final_answer", answer_text: JSON.stringify({ outcome: "succeeded", summary: "原片段已核对。" }) });
    await expect.poll(async () => (await crew.operation(host.work, coordinator, key, () => {}))?.report?.summary).toBe("原片段已核对。");
    await worker.switchSurface("tui");
    await expect.poll(() => worker.snapshot(false).crew_delivery_ready).toBe(true);
    await worker.terminalInput("\x1b[8;0$y\x1b[?1007;0$y", worker.snapshot(false).generation!);
    expect(worker.snapshot(false).crew_delivery_ready).toBe(true);
    await worker.terminalInput("尚未发送的原生草稿", worker.snapshot(false).generation!);
    await expect.poll(() => worker.snapshot().terminal_replay).toContain("尚未发送的原生草稿");
    await expect(crew.resource(host.work, coordinator, key, "release", () => {})).rejects.toThrow("已保留会话");
    await worker.switchSurface("gui");
    expect(worker.snapshot(false).crew_terminal_blocked).toBe(true);
    await expect(crew.resource(host.work, coordinator, key, "release", () => {})).rejects.toThrow("已保留会话");
    await worker.switchSurface("tui");
    const generation = worker.snapshot(false).generation!;
    await worker.terminalInput("\x1f", generation);
    await expect.poll(() => worker.snapshot(false).crew_terminal_blocked).toBe(true);
    await expect(crew.resource(host.work, coordinator, key, "release", () => {})).rejects.toThrow("已保留会话");
    await worker.terminalInput("\x15", generation);
    await expect.poll(() => worker.snapshot(false).crew_delivery_ready).toBe(true);
    auto = new CrewService(path.join(host.folder, "profile"), host.sessions, undefined, async () => true);
    await auto.restoreAutoClose();
    await auto.sweepAutoClose(worker.snapshot(false).crew_rest!.since + crewAutoCloseGrace);
    expect(worker.snapshot(false)).toMatchObject({ state: "stopped", thread_id: assignment.worker.thread_id });
    const released = await crew.resource(host.work, coordinator, key, "observe", () => {});
    expect(released).toMatchObject({ resource_release: { state: "released", terminal_archived: true }, report: { summary: "原片段已核对。" } });
    const reopened = new CrewService(path.join(host.folder, "profile"), host.sessions);
    const archive = await reopened.terminalArchive(host.work, coordinator, key, () => {});
    expect(archive.text).toContain("终端里的核对结果");
    expect(archive.text).not.toMatch(/\x1b|尚未发送的原生草稿/);
    await expect(reopened.terminalArchive(host.work, coordinator, randomUUID(), () => {})).rejects.toThrow("没有可读取");
    await connectSessionWorkspacePage(page, host);
    await page.getByLabel("Crew", { exact: true }).click();
    const panel = page.getByRole("region", { name: "Crew 任务" });
    await panel.getByText("终端输出", { exact: true }).click();
    await expect(panel.getByLabel("关闭前终端输出")).toContainText("终端里的核对结果");
  } finally { auto?.pauseMessages(); await host.close(); }
});

test("Crew 后续派发接过原进程和保留决定，旧任务只可查询历史", async ({ page }) => {
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调转交" });
  let auto: CrewService | undefined;
  try {
    const coordinator = scope(host.original);
    const service = host.sessions.crew;
    const control = path.join(host.folder, "control.json");
    const original = await service.launch(host.work, coordinator, randomUUID(), () => {}, {
      title: "首项核对", task: "核对第一场。",
    });
    if (original.state === "provisioning") throw Error("原执行会话未就绪");
    const worker = await host.sessions.get(host.work, "gui", original.worker.session_id);
    const finish = (summary: string) => atomicJson(control, { action: "complete", action_thread_id: original.worker.thread_id,
      answer_phase: "final_answer", answer_text: JSON.stringify({ outcome: "succeeded", summary }) });
    await finish("第一场已核对。");
    await expect.poll(async () => (await service.operation(host.work, coordinator, original.operation_key, () => {}))?.report?.summary)
      .toBe("第一场已核对。");
    const firstRest = worker.snapshot(false).crew_rest!;
    await service.resource(host.work, coordinator, original.operation_key, "keep", () => {});
    await atomicJson(control, { crew_reject_task: true });
    const rejected = await service.dispatch(host.work, { operation_key: randomUUID(), coordinator, worker: original.worker,
      title: "拒绝样本", task: "核对隔离样本。" }, () => {});
    expect(rejected.state).toBe("rejected");
    expect(rejected.resource_predecessor).toBeUndefined();
    expect(await service.resource(host.work, coordinator, original.operation_key, "observe", () => {}))
      .toMatchObject({ resource_kept_open: true });
    await atomicJson(control, {});
    await connectSessionWorkspacePage(page, host);
    await page.getByLabel("Crew", { exact: true }).click();
    const panel = page.getByRole("region", { name: "Crew 任务" });
    await panel.getByLabel("执行会话").selectOption(original.worker.session_id);
    await panel.getByRole("textbox", { name: "任务名称", exact: true }).fill("第二项核对");
    await panel.getByRole("textbox", { name: "任务", exact: true }).fill("核对第二场。");
    await panel.getByRole("button", { name: "派发任务" }).click();
    const previousRow = panel.getByRole("listitem").filter({ hasText: "首项核对" });
    const nextRow = panel.getByRole("listitem").filter({ hasText: "第二项核对" });
    await expect(previousRow.getByText("执行会话已交给后续任务")).toBeVisible();
    await expect(previousRow.getByRole("button", { name: "取消保留" })).toHaveCount(0);
    await expect(nextRow.getByRole("button", { name: "取消保留" })).toBeVisible();
    const view = await service.view(host.work, coordinator, () => {});
    const successor = view.assignments.find(row => row.title === "第二项核对")!;
    expect(successor).toMatchObject({ worker: original.worker, worker_runtime: original.worker_runtime,
      resource_predecessor: original.dispatch_id, resource_kept_open: true, state: "running" });
    expect(successor.turn_id).not.toBe(original.turn_id);
    const reopened = new CrewService(path.join(host.folder, "profile"), host.sessions);
    const { worker: workerScope, title, task, operation_key } = successor;
    await expect(reopened.dispatch(host.work, { coordinator, worker: workerScope, title, task, operation_key }, () => {}))
      .resolves.toMatchObject({ turn_id: successor.turn_id, resource_predecessor: original.dispatch_id });
    await expect(reopened.resource(host.work, coordinator, original.operation_key, "release", () => {})).rejects.toThrow("已交给后续任务");
    await expect(reopened.resource(host.work, coordinator, successor.operation_key, "release", () => {})).rejects.toThrow("已选择保留");
    expect((await host.wire()).filter(row => row.method === "thread/start")).toHaveLength(2);
    expect((await host.wire()).filter(row => row.method === "turn/start" && row.threadId === original.worker.thread_id))
      .toHaveLength(3);
    await nextRow.getByRole("button", { name: "取消保留" }).click();
    await expect(nextRow.getByRole("button", { name: "保留会话" })).toBeVisible();
    await finish("第二场已核对。");
    await expect.poll(async () => (await reopened.operation(host.work, coordinator, successor.operation_key, () => {}))?.report?.summary)
      .toBe("第二场已核对。");
    const nextRest = worker.snapshot(false).crew_rest!;
    expect(nextRest.turn_id).toBe(successor.turn_id);
    auto = new CrewService(path.join(host.folder, "profile"), host.sessions, undefined, async () => true);
    await auto.restoreAutoClose();
    await auto.sweepAutoClose(firstRest.since + crewAutoCloseGrace);
    expect(worker.snapshot(false).state).toBe("ready");
    await auto.sweepAutoClose(nextRest.since + crewAutoCloseGrace);
    expect(worker.snapshot(false).state).toBe("stopped");
    await expect(reopened.operation(host.work, coordinator, original.operation_key, () => {})).resolves.toMatchObject({
      resource_transferred: true, report: { summary: "第一场已核对。" },
    });
    await expect(reopened.resource(host.work, coordinator, successor.operation_key, "observe", () => {})).resolves.toMatchObject({
      resource_release: { state: "released" }, report: { summary: "第二场已核对。" },
    });
  } finally { auto?.pauseMessages(); await host.close(); }
});

test("Crew 后续派发回执未知时，重开沿同一派发核对资源归属", async () => {
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调转交" });
  try {
    const coordinator = scope(host.original);
    const service = host.sessions.crew;
    const control = path.join(host.folder, "control.json");
    const original = await service.launch(host.work, coordinator, randomUUID(), () => {},
      { title: "首项核对", task: "核对隔离场景。" });
    if (original.state === "provisioning") throw Error("原执行会话未就绪");
    await atomicJson(control, { action: "complete", action_thread_id: original.worker.thread_id,
      answer_phase: "final_answer", answer_text: JSON.stringify({ outcome: "succeeded", summary: "首项已核对。" }) });
    const worker = await host.sessions.get(host.work, "gui", original.worker.session_id);
    await expect.poll(() => worker.snapshot(false).state).toBe("ready");
    await expect.poll(async () => (await service.operation(host.work, coordinator, original.operation_key, () => {}))?.report?.summary)
      .toBe("首项已核对。");
    await atomicJson(control, { crew_task_receipt_lost: true });
    const input = { coordinator, worker: original.worker, operation_key: randomUUID(), title: "后续核对", task: "核对不同的隔离场景。" };
    const successor = await service.dispatch(host.work, input, () => {});
    expect(successor).toMatchObject({ state: "unknown", resource_predecessor: original.dispatch_id });
    const reopened = new CrewService(path.join(host.folder, "profile"), host.sessions);
    await expect(reopened.resource(host.work, coordinator, original.operation_key, "release", () => {}))
      .rejects.toThrow("已交给后续任务");
    await expect(reopened.dispatch(host.work, input, () => {})).resolves.toMatchObject({ state: "unknown", dispatch_id: successor.dispatch_id });
    if (!isDesktopCodex(worker)) throw Error("原受管执行宿主不可用");
    await worker.recover();
    await expect(reopened.dispatch(host.work, input, () => {})).resolves.toMatchObject({
      state: "running", turn_id: worker.snapshot(false).turn_id, resource_predecessor: original.dispatch_id,
    });
    expect((await host.wire()).filter(row => row.method === "turn/start" && row.threadId === original.worker.thread_id)).toHaveLength(2);
  } finally { await host.close(); }
});

test("Crew 自动关闭从当前轮次结束计时，采用本机设置并保留原报告", async () => {
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调资源" });
  let auto: CrewService | undefined;
  try {
    const coordinator = scope(host.original);
    const service = host.sessions.crew;
    const key = randomUUID();
    const row = await service.launch(host.work, coordinator, key, () => {}, { title: "核对分场资源", task: "核对隔离场景。" });
    if (row.state === "provisioning") throw Error("原执行会话未就绪");
    const worker = await host.sessions.get(host.work, "gui", row.worker.session_id);
    const control = path.join(host.folder, "control.json");
    await atomicJson(control, { action: "complete", action_thread_id: row.worker.thread_id,
      answer_phase: "final_answer", answer_text: JSON.stringify({ outcome: "succeeded", summary: "场景已核对。" }) });
    await expect.poll(() => worker.snapshot(false).crew_rest?.turn_id).toBe(row.turn_id);
    await expect.poll(async () => (await service.operation(host.work, coordinator, key, () => {}))?.report?.summary).toBe("场景已核对。");
    const originalRest = worker.snapshot(false).crew_rest!;
    let enabled = false;
    auto = new CrewService(path.join(host.folder, "profile"), host.sessions, undefined, async () => enabled);
    await auto.restoreAutoClose();
    await auto.sweepAutoClose(originalRest.since + crewAutoCloseGrace);
    expect(worker.snapshot(false).state).toBe("ready");
    enabled = true;
    await auto.sweepAutoClose(originalRest.since + crewAutoCloseGrace - 1);
    expect(worker.snapshot(false).state).toBe("ready");
    await service.resource(host.work, coordinator, key, "keep", () => {});
    await auto.sweepAutoClose(originalRest.since + crewAutoCloseGrace);
    expect(worker.snapshot(false).state).toBe("ready");
    await service.resource(host.work, coordinator, key, "allow", () => {});
    await atomicJson(control, {});
    const continued = await worker.send("作者复核第二个场景");
    expect(continued.state).toBe("running");
    await auto.sweepAutoClose(originalRest.since + crewAutoCloseGrace);
    expect(worker.snapshot(false).state).toBe("running");
    await atomicJson(control, { action: "complete", action_thread_id: row.worker.thread_id,
      answer_phase: "final_answer", answer_text: "第二个场景已核对。" });
    await expect.poll(() => worker.snapshot(false).crew_rest?.turn_id).toBe(continued.turn_id);
    const resumedRest = worker.snapshot(false).crew_rest!;
    expect(resumedRest.since).toBeGreaterThan(originalRest.since);
    await auto.sweepAutoClose(resumedRest.since + crewAutoCloseGrace - 1);
    expect(worker.snapshot(false).state).toBe("ready");
    await auto.sweepAutoClose(resumedRest.since + crewAutoCloseGrace);
    expect(worker.snapshot(false)).toMatchObject({ state: "stopped", thread_id: row.worker.thread_id });
    await expect(service.resource(host.work, coordinator, key, "observe", () => {})).resolves.toMatchObject({
      state: "finished", report: { summary: "场景已核对。" }, resource_release: { state: "released" },
    });
  } finally { auto?.pauseMessages(); await host.close(); }
});

test("Crew 在原协调窗格新建执行会话，原键回读同一线程和轮次", async ({ page }) => {
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调会话" });
  try {
    const coordinator = scope(host.original);
    await connectSessionWorkspacePage(page, host);
    await page.getByRole("textbox", { name: "发送给 Agent" }).fill("协调者保留独立草稿");
    await page.getByLabel("Crew", { exact: true }).click();
    const panel = page.getByRole("region", { name: "Crew 任务" });
    await panel.getByLabel("执行会话").selectOption("new");
    await panel.getByRole("textbox", { name: "任务名称", exact: true }).fill("核对分场");
    await panel.getByRole("textbox", { name: "任务", exact: true }).fill("核对这个隔离剧本的角色入场。");
    await panel.getByRole("button", { name: "派发任务" }).click();
    await expect(panel.getByText("执行中", { exact: true })).toBeVisible();
    const [original] = (await host.sessions.crew.view(host.work, coordinator, () => {})).assignments;
    expect(original).toMatchObject({ worker_created: true, coordinator, state: "running" });
    expect(original.worker.thread_id).not.toBe(coordinator.thread_id);
    expect(original.worker.session_id).not.toBe(coordinator.session_id);
    const reopened = new CrewService(path.join(host.folder, "profile"), host.sessions);
    await expect(reopened.launch(host.work, coordinator, original.operation_key, () => {})).resolves.toEqual(original);
    await expect(reopened.launch(host.work, original.worker, original.operation_key, () => {})).rejects.toThrow("另一项派发");
    expect((await host.wire()).filter(row => row.method === "turn/start").map(row => row.threadId)).toEqual([original.worker.thread_id]);
    expect((await host.wire()).filter(row => row.method === "thread/start")).toHaveLength(2);
    await expect(page.getByRole("textbox", { name: "发送给 Agent" })).toHaveText("协调者保留独立草稿");
    await panel.getByRole("button", { name: "打开执行会话" }).click();
    await expect(page.getByRole("tab", { name: "核对分场" })).toHaveAttribute("aria-selected", "true");
  } finally { await host.close(); }
});

test("Crew 窗格创建 OpenCode 执行聊天、自动关闭并重开原线程", async ({ page }) => {
  const report = JSON.stringify({ outcome: "succeeded", summary: "原生回报已核对" });
  const source = acp.replace("FIXTURE_VERSION", "2.0.18").replace(/ if\(v\.method==='session\/prompt'\).*\n/,
    " if(v.method==='session/prompt'){send({method:'session/update',params:{sessionId:'session-fixed',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:" +
    JSON.stringify(report) + "}}}});return send({id:v.id,result:{stopReason:'end_turn'}});}\n");
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调会话" },
    false, false, "novel", { client: "opencode", source });
  let auto: CrewService | undefined;
  try {
    await connectSessionWorkspacePage(page, host);
    await page.getByLabel("Crew", { exact: true }).click();
    const panel = page.getByRole("region", { name: "Crew 任务" });
    await panel.getByLabel("执行会话").selectOption({ label: "新建 OpenCode 会话" });
    await panel.getByRole("textbox", { name: "任务名称", exact: true }).fill("隔离章节核对");
    await panel.getByRole("textbox", { name: "任务", exact: true }).fill("核对隔离章节。");
    await panel.getByRole("button", { name: "派发任务" }).click();
    await panel.getByText("执行方报告完成", { exact: true }).click();
    await expect(panel.getByText("原生回报已核对", { exact: true })).toBeVisible();
    const [assignment] = (await host.sessions.crew.view(host.work, scope(host.original), () => {})).assignments;
    expect(assignment).toMatchObject({ worker_client: "opencode", state: "finished" });
    const worker = await host.sessions.get(host.work, "gui", assignment.worker.session_id);
    const firstRest = worker.snapshot(false).crew_rest!;
    expect(assignment.worker_runtime).toBe(worker.snapshot(false).crew_runtime);
    await panel.getByRole("button", { name: "写消息" }).click();
    await panel.getByLabel("消息类型").selectOption({label:"提出问题"});
    await panel.getByRole("textbox", { name: "给执行会话的消息" }).fill("请按原任务核对第二段。");
    await panel.getByRole("button", { name: "发送消息" }).click();
    await expect(panel.getByRole("status").filter({ hasText: "已加入执行会话收件" })).toBeVisible();
    await panel.getByRole("button", { name: "写消息" }).click();
    await panel.getByLabel("消息类型").selectOption({label:"跟进问题 1：请按原任务核对第二段。"});
    await panel.getByRole("textbox", { name: "给执行会话的消息" }).fill("请补上第二段的引用位置。");
    const ledgerFile = crewNoteFile(crewDirectory(path.join(host.folder, "profile"), host.work), assignment.dispatch_id);
    const originalLedger = JSON.parse(await readFile(ledgerFile, "utf8"));
    await atomicJson(ledgerFile, { ...originalLedger, sha256: "invalid" }, true);
    try {
      await panel.getByRole("button", { name: "刷新 Crew" }).click();
      await expect(panel.getByText("原派发的消息记录待核对")).toBeVisible();
      await expect(panel.getByLabel("消息类型").locator("option:checked")).toHaveText("原问题待核对");
      await expect(panel.getByRole("button", { name: "发送消息" })).toBeDisabled();
    } finally { await atomicJson(ledgerFile, originalLedger, true); }
    await panel.getByRole("button", { name: "刷新 Crew" }).click();
    await expect(panel.getByRole("textbox", { name: "给执行会话的消息" })).toHaveValue("请补上第二段的引用位置。");
    await expect(panel.getByRole("button", { name: "发送消息" })).toBeEnabled();
    await panel.getByRole("button", { name: "发送消息" }).click();
    await expect(panel.getByRole("status").filter({ hasText: "已加入执行会话收件" })).toBeVisible();
    await panel.getByRole("button", { name: "打开执行会话" }).click();
    await expect(page.getByRole("tab", { name: "隔离章节核对" })).toHaveAttribute("aria-selected", "true");
    const messages = page.getByRole("article", { name: "Crew 协调会话消息" });
    const note = messages.filter({ has: page.getByText("协调会话提问", { exact: true }) });
    const follow = messages.filter({ has: page.getByText("跟进问题", { exact: true }) });
    await expect(note.getByText("请按原任务核对第二段。", { exact: true })).toBeVisible();
    await expect(note.getByText("协调会话提问",{exact:true})).toBeVisible();
    await expect(note.getByText("已送达会话", { exact: true })).toBeVisible();
    await expect(follow.getByText("原问题：请按原任务核对第二段。", { exact: true })).toBeVisible();
    await expect(follow.getByText("请补上第二段的引用位置。", { exact: true })).toBeVisible();
    await expect(follow.getByText("已送达会话", { exact: true })).toBeVisible();
    await note.getByRole("button", { name: "确认收件" }).click();
    await expect(note.getByText("已确认收件", { exact: true })).toBeVisible();
    const nextRest = worker.snapshot(false).crew_rest!;
    expect(nextRest.turn_id).not.toBe(firstRest.turn_id);
    const coordinator = scope(host.original);
    auto = new CrewService(path.join(host.folder, "profile"), host.sessions, undefined, async () => true);
    await auto.restoreAutoClose();
    await auto.sweepAutoClose(nextRest.since + crewAutoCloseGrace - 1);
    expect(worker.snapshot(false).state).toBe("ready");
    await auto.sweepAutoClose(nextRest.since + crewAutoCloseGrace);
    expect(worker.snapshot(false).state).toBe("stopped");
    const closed = await host.sessions.crew.resource(host.work, coordinator, assignment.operation_key, "observe", () => {});
    expect(closed).toMatchObject({ resource_release: { state: "released" }, report: { summary: "原生回报已核对" } });
    await page.getByRole("tab", { name: "协调会话" }).click();
    await page.getByLabel("Crew", { exact: true }).click();
    await expect(panel.getByText("执行端已关闭", { exact: true })).toBeVisible();
    await panel.getByRole("button", { name: "打开执行会话" }).click();
    await expect.poll(() => worker.snapshot(false).state).toBe("ready");
    expect(worker.snapshot(false).thread_id).toBe(assignment.worker.thread_id);
    expect(worker.snapshot(false).crew_runtime).not.toBe(assignment.worker_runtime);
    await expect(note.getByText("已确认收件", { exact: true })).toBeVisible();
  } finally { auto?.pauseMessages(); await host.close(); }
});

test("Crew 新建线程回执丢失时保留原派发与会话，重开只核对原键", async () => {
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调会话" });
  try {
    const coordinator = scope(host.original);
    const service = host.sessions.crew;
    const key = randomUUID();
    const draft = { title: "核对角色", task: "核对隔离剧本里的角色。" };
    const control = path.join(host.folder, "control.json");
    await atomicJson(control, { crew_lose_start_reply: true });
    const result = await service.launch(host.work, coordinator, key, () => {}, draft);
    expect(result).toMatchObject({ ...draft, operation_key: key, state: "provisioning", start_requested: true });
    await atomicJson(control, {});
    const reopened = new CrewService(path.join(host.folder, "profile"), host.sessions);
    expect((await reopened.view(host.work, coordinator, () => {})).launches).toEqual([result]);
    await expect(reopened.launch(host.work, coordinator, key, () => {}, { ...draft, task: "已更改任务" })).rejects.toThrow("另一项派发");
    await expect(reopened.launch(host.work, coordinator, key, () => {})).resolves.toEqual(result);
    expect((await host.wire()).filter(row => row.method === "thread/start")).toHaveLength(2);
    expect((await host.wire()).filter(row => row.method === "turn/start")).toEqual([]);
  } finally { await host.close(); }
});

test("Crew 保留与关闭只作用于派发创建的原进程，聊天历史继续可读", async ({ page }) => {
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调资源" });
  try {
    const coordinator = scope(host.original);
    const service = host.sessions.crew;
    const key = randomUUID();
    const row = await service.launch(host.work, coordinator, key, () => {}, { title: "核对分场资源", task: "核对隔离场景。" });
    if (row.state === "provisioning") throw Error("原执行会话未就绪");
    expect(row.worker_runtime).toBeTruthy();
    await expect(service.resource(host.work, coordinator, key, "release", () => {})).rejects.toThrow("原执行轮次结束");
    await atomicJson(path.join(host.folder, "control.json"), { action: "complete", action_thread_id: row.worker.thread_id,
      answer_phase: "final_answer", answer_text: JSON.stringify({ outcome: "succeeded", summary: "场景已核对。" }) });
    await expect.poll(async () => (await service.operation(host.work, coordinator, key, () => {}))?.report?.summary).toBe("场景已核对。");
    const worker = await host.sessions.get(host.work, "gui", row.worker.session_id);
    await connectSessionWorkspacePage(page, host);
    await page.getByLabel("Crew", { exact: true }).click();
    const panel = page.getByRole("region", { name: "Crew 任务" });
    await panel.getByRole("button", { name: "保留会话", exact: true }).click();
    await expect(panel.getByRole("button", { name: "取消保留", exact: true })).toBeVisible();
    await expect(panel.getByRole("button", { name: "关闭执行端", exact: true })).toHaveCount(0);
    await expect(service.resource(host.work, coordinator, key, "release", () => {})).rejects.toThrow("已选择保留");
    await panel.getByRole("button", { name: "取消保留", exact: true }).click();
    const close = panel.getByRole("button", { name: "关闭执行端", exact: true });
    await worker.updateDraft("作者继续核对的草稿");
    await close.click();
    await expect(panel.getByRole("alert")).toContainText("已保留会话");
    expect(worker.snapshot(false).gui_draft).toBe("作者继续核对的草稿");
    await worker.updateDraft("");
    if (!isDesktopCodex(worker)) throw Error("原受管执行宿主不可用");
    const release = worker.releaseCrewResource.bind(worker);
    let closeRequests = 0;
    worker.releaseCrewResource = async (...input) => {
      ++closeRequests;
      await release(...input);
      throw Error("隔离回归丢弃桌面关闭回执");
    };
    await close.click();
    const observe = panel.getByRole("button", { name: "核对关闭回执", exact: true });
    await expect(observe).toBeVisible();
    await observe.click();
    await expect(panel.getByText("执行端已关闭", { exact: true })).toBeVisible();
    const released = await service.resource(host.work, coordinator, key, "observe", () => {});
    expect(released).toMatchObject({ state: "finished", worker: row.worker, resource_release: { state: "released" } });
    expect(closeRequests).toBe(1);
    expect(worker.snapshot(false)).toMatchObject({ state: "stopped", thread_id: row.worker.thread_id });
    expect(worker.snapshot(false).messages.some(message => message.turn_id === row.turn_id)).toBe(true);
    expect(host.original.thread_id).toBe(coordinator.thread_id);
    await panel.getByRole("button", { name: "打开执行会话" }).click();
    await expect(page.getByRole("tab", { name: "核对分场资源" })).toHaveAttribute("aria-selected", "true");
  } finally { await host.close(); }
});

test("Crew 回报主动到达协调聊天，重开原线程后保持单份消息", async ({ page, context }) => {
  test.setTimeout(90_000);
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调会话" });
  try {
    const worker = await host.sessions.create(host.work, "gui", { client: "codex", surface: "gui", title: "执行会话" });
    await worker.start();
    const coordinator = scope(host.original);
    const key = randomUUID();
    await host.sessions.get(host.work, "gui", coordinator.session_id, true);
    await connectSessionWorkspacePage(page, host);
    await page.setViewportSize({ width: 520, height: 760 });
    const input = page.getByRole("textbox", { name: "发送给 Agent" });
    await input.fill("保持协调草稿");
    const assignment = await host.sessions.crew.dispatch(host.work, { operation_key: key, coordinator,
      worker: scope(worker.snapshot(false)), title: "核对情节", task: "核对原章节的最后一个场景。" }, () => {});
    expect(assignment.state).toBe("running");
    await expect.poll(() => host.calls.some(row => row.method === "agentSession" && row.args?.[0] === "crew_messages")).toBe(true);
    const file = path.join(host.folder, "control.json");
    await atomicJson(file,{action:"mcp-elicitation",action_thread_id:assignment.worker.thread_id});
    await expect.poll(async()=>(await host.activity.list()).find(row=>row.target.session_id===assignment.worker.session_id)?.kind).toBe("input");
    await atomicJson(file, { action: "complete", answer_phase: "final_answer",
      answer_text: JSON.stringify({ outcome: "succeeded", summary: "最后一个场景已核对。" }) });
    const report = page.getByRole("article", { name: "Crew 执行回报" });
    await expect(report).toContainText("最后一个场景已核对。");
    await expect(report).toHaveCount(1);
    await expect(input).toBeFocused();
    await expect(input).toHaveText("保持协调草稿");
    const rows = await host.sessions.crew.messages(host.work, coordinator, () => {});
    expect(rows).toEqual([expect.objectContaining({ operation_key: key, sender: assignment.worker, kind: "report" })]);
    expect((await host.activity.list()).filter(row=>row.target?.session_id===assignment.worker.session_id)).toHaveLength(0);
    await input.blur();
    const original = await host.sessions.get(host.work, "gui", coordinator.session_id);
    await expect.poll(() => original.snapshot(false).gui_draft).toBe("保持协调草稿");
    await atomicJson(file, { crew_items_unavailable: true });
    await page.close();
    const reopened = await context.newPage();
    await connectSessionWorkspacePage(reopened, host);
    await expect(reopened.getByRole("article", { name: "Crew 执行回报" })).toHaveCount(1);
    await expect(reopened.getByRole("textbox", { name: "发送给 Agent" })).toHaveText("保持协调草稿");
    await reopened.getByRole("article", { name: "Crew 执行回报" }).getByRole("button", { name: "打开执行会话" }).click();
    await expect(reopened.getByRole("tab", { name: "执行会话" })).toHaveAttribute("aria-selected", "true");
    await expect(reopened.getByRole("article", { name: "Crew 执行回报" })).toHaveCount(0);
    const turns = (await host.wire()).filter(row => row.method === "turn/start");
    expect(turns).toHaveLength(2);
    expect(turns[1]).toMatchObject({ threadId: coordinator.thread_id });
    expect(turns[1].input[0].text).toContain("最后一个场景已核对。");
    const ownTurn=await worker.send("作者在同一会话继续核对。");
    expect(ownTurn.turn_id).not.toBe(assignment.turn_id);
    await atomicJson(file,{action:"complete",action_thread_id:assignment.worker.thread_id,answer_text:"已完成作者的核对。"});
    await expect.poll(async()=>(await host.activity.list()).find(row=>row.target.session_id===assignment.worker.session_id)?.kind).toBe("complete");
  } finally { await host.close(); }
});

test("Crew 已确认的审批理由主动显示在原执行聊天", async ({ page }) => {
  test.setTimeout(90_000);
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调会话" });
  try {
    const worker = await host.sessions.create(host.work, "gui", { client: "codex", surface: "gui", title: "执行会话" });
    await worker.start();
    const coordinator = scope(host.original);
    const workerScope = scope(worker.snapshot(false));
    const service = host.sessions.crew;
    const key = randomUUID();
    const assignment = await service.dispatch(host.work, { operation_key: key, coordinator, worker: workerScope,
      title: "核对原场景", task: "核对已登记的场景。" }, () => {});
    await connectSessionWorkspacePage(page, host);
    await expect.poll(() => host.calls.some(row => row.method === "agentSession" && row.args?.[0] === "crew_messages")).toBe(true);
    await atomicJson(path.join(host.folder, "control.json"), { action: "worker-events", record_answers: true, requests: [
      { id: 808, method: "item/commandExecution/requestApproval", params: {
        threadId: workerScope.thread_id, turnId: assignment.turn_id, itemId: "command",
        command: "printf fixture", availableDecisions: ["accept", "decline"],
      } },
    ] });
    const pending = () => service.approvals(host.work, coordinator, key, () => {});
    await expect.poll(async () => (await pending()).approvals[0]?.state).toBe("pending");
    const token = (await pending()).approvals[0].token;
    await service.agentOperation(host.work, coordinator, { tool: crewAnswerTool, operation_key: key,
      approval_token: token, decision: "deny", reason: "请使用已登记的原场景。" }, async () => {});
    const card = page.getByRole("article", { name: "Crew 审批理由" });
    await expect(card).toContainText("请使用已登记的原场景。");
    await expect(card).toHaveCount(1);
    await expect(card.getByRole("status")).toHaveText("等待会话空闲");
    await atomicJson(path.join(host.folder, "control.json"), { action: "interrupt-complete", action_thread_id: workerScope.thread_id });
    await expect(card.getByRole("status")).toHaveText("已送达会话");
    const turns = (await host.wire()).filter(row => row.method === "turn/start");
    expect(turns).toHaveLength(2);
    expect(turns[1]).toMatchObject({ threadId: workerScope.thread_id });
    expect(turns[1].input[0].text).toContain("请使用已登记的原场景。");
    expect(await service.messages(host.work, coordinator, () => {})).toEqual([]);
    expect((await host.wire()).filter(row => row.kind === "native-answer")).toHaveLength(1);
  } finally { await host.close(); }
});

test("Crew 唤醒只写入原收件线程，丢回执后从原生历史恢复", async ({ page, context }) => {
  test.setTimeout(90_000);
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调会话" });
  try {
    const coordinator = scope(host.original);
    const recipient = await host.sessions.get(host.work, "gui", coordinator.session_id);
    const worker = await host.sessions.create(host.work, "gui", { client: "codex", surface: "gui", title: "执行会话" });
    await worker.start();
    const workerScope = scope(worker.snapshot(false));
    const other = await host.sessions.create(host.work, "gui", { client: "codex", surface: "gui", title: "另一会话" });
    await other.start();
    await host.sessions.get(host.work, "gui", coordinator.session_id, true);
    if (!isDesktopCodex(recipient)) throw Error("缺少 Codex 收件会话");
    await recipient.send("尚未结束的普通轮次");
    await recipient.updateDraft("暂未发送的作者草稿");
    const operation_key = randomUUID();
    await host.sessions.crew.dispatch(host.work, { operation_key, coordinator, worker: workerScope,
      title: "核对原场景", task: "检查已经登记的场景。" }, () => {});
    const control = path.join(host.folder, "control.json");
    await connectSessionWorkspacePage(page, host);
    await atomicJson(control, { action: "complete", action_thread_id: workerScope.thread_id,
      answer_phase: "final_answer", answer_text: JSON.stringify({ outcome: "succeeded", summary: "原场景已检查。" }) });
    const card = page.getByRole("article", { name: "Crew 执行回报" });
    await expect(card.getByRole("status")).toHaveText("等待会话空闲");
    const mail = async () => (await host.wire()).filter(row => row.method === "turn/start" &&
      row.input?.[0]?.text?.startsWith("河图 Crew 消息。"));
    expect(await mail()).toHaveLength(0);
    await atomicJson(control, { action: "complete", action_thread_id: coordinator.thread_id, crew_mail_receipt_lost: true });
    await expect.poll(() => recipient.snapshot(false).state).toBe("uncertain");
    await expect(card.getByRole("status")).toHaveText("送达待核对");
    expect(await mail()).toEqual([expect.objectContaining({ threadId: coordinator.thread_id })]);
    expect(await host.sessions.crew.messages(host.work, scope(other.snapshot(false)), () => {})).toEqual([]);
    expect((await host.sessions.crew.messages(host.work, coordinator, () => {}))[0].delivery).toBe("checking");
    await page.close();
    await recipient.recover();
    const [restored] = await host.sessions.crew.messages(host.work, scope(recipient.snapshot(false)), () => {});
    expect(restored).toMatchObject({ operation_key, text: "原场景已检查。", delivery: "accepted" });
    const reopened = await context.newPage();
    await connectSessionWorkspacePage(reopened, host);
    await expect(reopened.getByRole("article", { name: "Crew 执行回报" })).toHaveCount(1);
    await expect(reopened.getByRole("article", { name: "Crew 执行回报" }).getByRole("status")).toHaveText("已送达会话");
    await expect(reopened.getByRole("textbox", { name: "发送给 Agent" })).toHaveText("暂未发送的作者草稿");
    expect(await mail()).toHaveLength(1);
  } finally { await host.close(); }
});

test("Crew 运行中送达只写入确切原轮次，重读原消息不会另起轮次", async ({ page }) => {
  test.setTimeout(90_000);
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调会话" });
  try {
    const coordinator = scope(host.original);
    const recipient = await host.sessions.get(host.work, "gui", coordinator.session_id);
    const worker = await host.sessions.create(host.work, "gui", { client: "codex", surface: "gui", title: "执行会话" });
    await worker.start();
    if (!isDesktopCodex(recipient)) throw Error("缺少 Codex 收件会话");
    const workerScope = scope(worker.snapshot(false));
    await host.sessions.get(host.work, "gui", coordinator.session_id, true);
    const input = await recipient.send("当前轮次继续处理原任务");
    const turn = input.turn_id!;
    await recipient.updateDraft("之后才发送的作者草稿");
    await host.sessions.crew.dispatch(host.work, { operation_key: randomUUID(), coordinator, worker: workerScope,
      title: "核对人物", task: "检查已登记的人物。" }, () => {});
    await connectSessionWorkspacePage(page, host);
    await atomicJson(path.join(host.folder, "control.json"), { action: "complete", action_thread_id: workerScope.thread_id,
      crew_steer: true, crew_mail_receipt_lost: true, record_full_params: true,
      answer_phase: "final_answer", answer_text: JSON.stringify({ outcome: "succeeded", summary: "人物已核对。" }) });
    const card = page.getByRole("article", { name: "Crew 执行回报" });
    await expect(card.getByRole("status")).toHaveText("送达待核对");
    const [message] = await host.sessions.crew.messages(host.work, coordinator, () => {});
    expect(message.delivery).toBe("checking");
    await recipient.recover();
    await expect(card.getByRole("status")).toHaveText("已送达会话");
    expect(recipient.snapshot(false)).toMatchObject({ state: "running", turn_id: turn, gui_draft: "之后才发送的作者草稿" });
    expect(await host.sessions.crew.messages(host.work, coordinator, () => {})).toEqual([
      expect.objectContaining({ id: message.id, delivery: "accepted" }),
    ]);
    const calls = (await host.wire()).filter(row => row.threadId === coordinator.thread_id &&
      (row.method === "turn/start" || row.method === "turn/steer"));
    expect(calls.map(row => row.method)).toEqual(["turn/start", "turn/steer"]);
    expect(calls[1].params).toMatchObject({ expectedTurnId: turn, clientUserMessageId: "crew-mail-" + message.id });
  } finally { await host.close(); }
});

test("Crew 终端提醒保留输入和焦点，回报进入原活动轮次", async ({ page }) => {
  test.setTimeout(90_000);
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调终端" });
  try {
    const coordinator = scope(host.original);
    const recipient = await host.sessions.get(host.work, "gui", coordinator.session_id);
    const worker = await host.sessions.create(host.work, "gui", { client: "codex", surface: "gui", title: "执行会话" });
    await worker.start();
    const execution = scope(worker.snapshot(false));
    await host.sessions.crew.dispatch(host.work, { operation_key: randomUUID(), coordinator, worker: execution,
      title: "核对台词", task: "核对隔离场景的原台词。" }, () => {});
    await recipient.updateDraft("GUI 的未发送草稿");
    await recipient.switchSurface("tui");
    const terminal = scope(recipient.snapshot(false));
    expect(terminal.thread_id).toBe(coordinator.thread_id);
    await host.sessions.get(host.work, "tui", coordinator.session_id, true);
    await connectSessionWorkspacePage(page, host);
    await page.setViewportSize({ width: 460, height: 720 });
    const input = page.getByLabel("会话终端").locator(".xterm-helper-textarea");
    await expect(input).toBeFocused();
    await input.press("a");
    await expect.poll(async () => (await host.wire()).some(row =>
      row.kind === "native-input" && row.thread === terminal.thread_id && row.data === "a")).toBe(true);
    await expect.poll(() => host.calls.some(row => row.method === "agentSession" && row.args?.[0] === "crew_messages")).toBe(true);
    await atomicJson(path.join(host.folder, "control.json"), { action: "complete", action_thread_id: execution.thread_id,
      crew_terminal_submit: true, crew_steer: true, record_full_params: true,
      answer_phase: "final_answer", answer_text: JSON.stringify({ outcome: "succeeded", summary: "原台词已核对。" }) });
    const trigger = page.getByLabel("Crew 消息", { exact: true });
    await expect(trigger).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "收到 1 条 Crew 消息" })).toHaveCount(1);
    await expect(input).toBeFocused();
    const wires = () => host.wire().then(rows => rows.filter(row => row.threadId === terminal.thread_id && row.method.startsWith("turn/")));
    expect(await wires()).toEqual([]);
    await trigger.focus();
    await trigger.press("Enter");
    const panel = page.getByRole("region", { name: "终端 Crew 收件" });
    const report = panel.getByRole("article", { name: "Crew 执行回报" });
    await expect(report).toContainText("原台词已核对。");
    await expect(report.getByRole("status")).toHaveText("等待终端接收");
    await report.getByRole("button").press("Escape");
    await expect(panel).toBeHidden();
    await expect(trigger).toBeFocused();
    await recipient.terminalInput!("", terminal.generation);
    await expect.poll(async () => (await wires()).map(row => row.method)).toEqual(["turn/start", "turn/steer"]);
    await trigger.press("Enter");
    await expect(report.getByRole("status")).toHaveText("已送达会话");
    const [, steer] = await wires();
    expect(steer.params.expectedTurnId).toBe(recipient.snapshot(false).turn_id);
    expect(steer.input[0].text).toContain("原台词已核对。");
    expect((await host.wire()).filter(row => row.kind === "native-input" && row.thread === terminal.thread_id)
      .map(row => row.data)).toEqual(["a", ""]);
    expect(recipient.snapshot(false).gui_draft).toBe("GUI 的未发送草稿");
    await report.getByRole("button", { name: "打开执行会话" }).click();
    await expect(page.getByRole("tab", { name: "执行会话" })).toHaveAttribute("aria-selected", "true");
    await expect(trigger).toHaveCount(0);
  } finally { await host.close(); }
});

test("Crew 空闲终端保留未发送输入，完整空画面才唤醒原线程", async () => {
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调终端" });
  try {
    const coordinator = scope(host.original);
    const recipient = await host.sessions.get(host.work, "gui", coordinator.session_id);
    const worker = await host.sessions.create(host.work, "gui", { client: "codex", surface: "gui", title: "执行会话" });
    await worker.start();
    const execution = scope(worker.snapshot(false));
    const operation_key = randomUUID();
    await host.sessions.crew.dispatch(host.work, { operation_key, coordinator, worker: execution,
      title: "核对台词", task: "核对隔离场景的原台词。" }, () => {});
    const control = path.join(host.folder, "control.json");
    await atomicJson(control, { crew_prompt_frame: true });
    await recipient.switchSurface("tui");
    const terminal = scope(recipient.snapshot(false));
    await expect.poll(() => recipient.snapshot(false).crew_delivery_ready).toBe(true);
    await atomicJson(control, { crew_prompt_frame: true, crew_prompt_columns: 100, crew_prompt_warning: true });
    await recipient.terminalInput!("\x1b", terminal.generation);
    await expect.poll(() => recipient.snapshot().terminal_replay).toContain("2 warnings · f2 to view");
    await expect.poll(() => recipient.snapshot(false).crew_delivery_ready).toBe(true);
    await recipient.terminalInput!("未发送的终端文字", terminal.generation);
    await expect.poll(() => recipient.snapshot().terminal_replay).toContain("未发送的终端文字");
    await expect.poll(() => recipient.snapshot(false).crew_delivery_ready).toBeUndefined();
    await atomicJson(control, { action: "complete", action_thread_id: execution.thread_id, crew_prompt_frame: true,
      answer_phase: "final_answer", answer_text: JSON.stringify({ outcome: "succeeded", summary: "原台词已核对。" }) });
    const inbox = () => host.sessions.crew.messages(host.work, terminal, () => {});
    await expect.poll(async () => (await inbox())[0]?.delivery).toBe("queued");
    const turns = () => host.wire().then(rows => rows.filter(row => row.threadId === terminal.thread_id && row.method === "turn/start"));
    expect(await turns()).toEqual([]);
    const beforeIncomplete = recipient.snapshot(false).terminal_output_end!;
    await recipient.terminalInput!("\x1f", terminal.generation);
    await expect.poll(() => recipient.snapshot(false).terminal_output_end!).toBeGreaterThan(beforeIncomplete);
    expect(recipient.snapshot(false).crew_delivery_ready).toBeUndefined();
    expect(await turns()).toEqual([]);
    await atomicJson(control, { crew_prompt_frame: true, crew_finish_prompt_frame: true });
    const beforeTail = recipient.snapshot(false).terminal_output_end!;
    await recipient.terminalInput!("\x15", terminal.generation);
    await expect.poll(() => recipient.snapshot(false).terminal_output_end!).toBeGreaterThan(beforeTail);
    expect(recipient.snapshot(false).crew_delivery_ready).toBeUndefined();
    expect(await turns()).toEqual([]);
    await atomicJson(control, { crew_prompt_frame: true });
    await recipient.terminalInput!("\x15", terminal.generation);
    await expect.poll(async () => (await inbox())[0]?.delivery).toBe("accepted");
    const [turn] = await turns();
    expect(await turns()).toHaveLength(1);
    expect(turn.input[0].text).toContain("原台词已核对。");
    expect(turn.input[0].text).not.toContain("未发送的终端文字");
    expect((await host.wire()).filter(row => row.kind === "native-input" && row.thread === terminal.thread_id)
      .map(row => row.data)).toEqual(["\x1b", "未发送的终端文字", "\x1f", "\x15", "\x15"]);
    expect((await inbox())[0]).toMatchObject({ operation_key, delivery_turn_id: recipient.snapshot(false).turn_id });
  } finally { await host.close(); }
});

test("Crew 作者审批绑定原派发，同一个原生请求只答复一次", async ({ page }) => {
  test.setTimeout(90_000);
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调会话" });
  try {
    const worker = await host.sessions.create(host.work, "gui", { client: "codex", surface: "gui", title: "执行会话" });
    await worker.start();
    if (!isDesktopCodex(worker)) throw Error("缺少 Codex 执行会话");
    const assignment: CrewAssignmentInput = { operation_key: randomUUID(), coordinator: scope(host.original),
      worker: scope(worker.snapshot(false)), title: "审核命令和写入", task: "核对验收稿" };
    const profile = path.join(host.folder, "profile");
    const service = new CrewService(profile, host.sessions);
    const check = () => {};
    const file = path.join(host.folder, "control.json");
    const retired = await host.sessions.create(host.work, "gui", { client: "codex", surface: "gui", title: "旧执行会话" });
    await retired.start();
    const retiredScope = scope(retired.snapshot(false));
    await service.dispatch(host.work, { ...assignment, operation_key: randomUUID(), worker: retiredScope,
      title: "已移除会话的派发" }, check);
    await atomicJson(file, { action: "interrupt-complete" });
    await expect.poll(() => retired.snapshot(false).state).toBe("ready");
    await host.sessions.remove(host.work, retiredScope.session_id, "gui");
    await host.sessions.get(host.work, "gui", assignment.coordinator.session_id, true);
    await connectSessionWorkspacePage(page, host);
    const coordinatorDraft = page.getByRole("textbox", { name: "发送给 Agent" });
    await coordinatorDraft.fill("审批到达时保留协调草稿");
    await coordinatorDraft.focus();
    await expect(coordinatorDraft).toBeFocused();
    const active = await service.dispatch(host.work, assignment, check);
    expect(active).toMatchObject({ state: "running" });
    const threadId = assignment.worker.thread_id;
    const reason = "核对原审批的固定命令".padEnd(499, "甲");
    const command = "printf approval-fixture # ".padEnd(1999, "乙");
    const params = { threadId, turnId: active.turn_id, itemId: "command-approval", reason: reason + "𠮷尾",
      command: command + "𠮷尾", availableDecisions: ["accept", { acceptWithExecpolicyAmendment: {} }, "cancel"] };
    await atomicJson(file, { action: "worker-events", record_answers: true, requests: [
      { id: 700, method: "item/commandExecution/requestApproval", params },
      { id: 701, method: "item/commandExecution/requestApproval", params: { ...params, turnId: "other-turn" } },
      { id: 702, method: "item/tool/requestUserInput", params: { ...params, questions: [] } },
    ] });
    const read = () => service.approvals(host.work, assignment.coordinator, assignment.operation_key, check);
    await expect.poll(async () => (await read()).approvals.map(approval => approval.request?.id)).toEqual([700]);
    const summary = await service.pendingForCoordinator(host.work, assignment.coordinator, check);
    expect(summary.approvals).toMatchObject([{ reason, command }]);
    expect((await read()).approvals[0].request?.params).toEqual(params);
    const stack = page.getByRole("region", { name: "Crew 待审", exact: true });
    await expect(stack.getByRole("region", { name: "Codex工具确认" })).toContainText("printf approval-fixture");
    await expect(coordinatorDraft).toBeFocused();
    await expect(coordinatorDraft).toHaveText("审批到达时保留协调草稿");
    const initial = (await read()).approvals[0];
    await expect(service.approvals(host.work, assignment.worker, assignment.operation_key, check))
      .rejects.toThrow("派发不属于当前协调会话");
    await expect(service.approvals(host.work, assignment.coordinator, assignment.operation_key,
      () => { throw Error("原窗格失效"); }, { token: initial.token, decision: "allow" })).rejects.toThrow("原窗格失效");
    const button = page.getByLabel("Crew", { exact: true });
    await button.focus();
    await button.press("Enter");
    const panel = page.getByRole("region", { name: "Crew 任务" });
    const task = panel.getByRole("listitem").filter({ hasText: assignment.title });
    await task.getByText("执行审批", { exact: true }).click();
    const approval = task.getByRole("region", { name: "Codex工具确认" });
    await expect(approval).toContainText("printf approval-fixture");
    await expect(approval.getByRole("button", { name: "本会话允许" })).toHaveCount(0);
    const answer = { token: initial.token, decision: "deny" } as const;
    let duplicateChecked = false;
    await page.route("**/rpc", async route => {
      if (route.request().postDataJSON().args?.[0] !== "crew_approval_answer") return route.continue();
      const response = await route.fetch();
      expect((await response.json()).value.approvals[0].state).toMatch(/checking|resolved/);
      await expect(worker.respond(700, { decision: "accept" }, initial.request?.generation)).rejects.toThrow();
      expect((await service.approvals(host.work, assignment.coordinator, assignment.operation_key, check, answer))
        .approvals[0].state).toMatch(/checking|resolved/);
      duplicateChecked = true;
      await route.fulfill({ json: { error: "模拟审批答复回执中断" } });
    });
    await approval.getByRole("button", { name: "拒绝", exact: true }).click();
    await expect.poll(async () => (await read()).approvals[0]?.state).toBe("resolved");
    await expect(stack).toBeHidden();
    await task.getByRole("button", { name: "核对审批" }).click();
    await expect(task.getByText("已拒绝", { exact: true })).toBeVisible();
    expect(duplicateChecked).toBe(true);

    await atomicJson(file, { action: "worker-events", record_answers: true, hold_worker_answer: true, requests: [
      { id: "permissions-703", method: "item/permissions/requestApproval",
        params: { threadId, turnId: active.turn_id, itemId: "permissions-approval", permissions: { network: { enabled: true } } } },
      { id: 704, method: "item/fileChange/requestApproval",
        params: { threadId, turnId: active.turn_id, itemId: "file-approval", grantRoot: "/fixture/workspace" } },
    ] });
    await expect.poll(async () => (await read()).approvals.filter(row => row.state === "pending").length).toBe(2);
    const rows = (await read()).approvals;
    const fileToken = rows.find(row => row.request?.id === 704)!.token;
    await expect(service.approvals(host.work, assignment.coordinator, assignment.operation_key, check, { token:fileToken, decision:"allow" }))
      .rejects.toThrow("请从执行会话处理");
    const deny = { token: rows.find(row => row.request?.id === "permissions-703")!.token, decision: "deny" } as const;
    expect((await service.approvals(host.work, assignment.coordinator, assignment.operation_key, check, deny)).approvals)
      .toContainEqual(expect.objectContaining({ token: deny.token, state: "checking" }));
    const outstanding = await service.pendingForCoordinator(host.work, assignment.coordinator, check);
    expect(outstanding.approvals).toMatchObject([{ operation_key: assignment.operation_key, approval_token: fileToken }]);
    expect((await read()).approvals).toContainEqual(expect.objectContaining({ token: fileToken, state: "pending" }));
    await atomicJson(file, { action: "complete", record_answers: true });
    await expect.poll(() => worker.snapshot(false).state).toBe("ready");
    await worker.stop();
    const retained = (await read()).approvals;
    expect(retained).toEqual([
      expect.objectContaining({ token: initial.token, state: "resolved", decision: "deny" }),
      expect.objectContaining({ token: deny.token, state: "unknown", decision: "deny" }),
    ]);
    expect((await host.wire()).filter(row => row.kind === "native-answer").map(row => [row.id, row.result])).toEqual([
      [700, { decision: "cancel" }], ["permissions-703", { permissions: {}, scope: "turn" }],
    ]);
  } finally { await host.close(); }
});

test("Crew 回报只承认含固定输入的原轮次最终助手消息", async () => {
  const turn = "original";
  const input = { turnId: turn, item: { id: "input", type: "userMessage", content: "fixed" } };
  const answer = { turnId: turn, item: { id: "answer", type: "agentMessage", phase: "final_answer",
    text: JSON.stringify({ outcome: "succeeded", summary: "原任务说明" }) } };
  const read = (data: unknown[]) => readCrewReport(async () => ({ data, nextCursor: null }), () => {}, "worker", turn, content => content === "fixed");
  await expect(read([input, answer])).resolves.toEqual({item_id:"answer",outcome:"succeeded",summary:"原任务说明"});
  await expect(read([{...input,item:{...input.item,content:"other"}},answer])).resolves.toBeUndefined();
  await expect(read([input,{...answer,item:{...answer.item,phase:"commentary"}}])).resolves.toBeUndefined();
  await expect(read([input,{...answer,item:{...answer.item,text:"普通答复，轮次结束。"}}])).resolves.toBeUndefined();
  await expect(read([input,{...input,item:{...input.item,id:"follow-up"}},answer])).resolves.toBeUndefined();
  await expect(read([input,{...answer,turnId:"other"}])).rejects.toThrow("轮次或消息不一致");
});

test("Crew 停止专属执行端，丢失回执后按原派发核对退出", async ({ page }) => {
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调停止" });
  try {
    const coordinator = scope(host.original);
    const service = host.sessions.crew;
    const key = randomUUID();
    const row = await service.launch(host.work, coordinator, key, () => {},
      { title: "监督执行", task: "在隔离样本中核对原章节。" });
    if (row.state === "provisioning") throw Error("原执行端未就绪");
    const worker = await host.sessions.get(host.work, "gui", row.worker.session_id, "background");
    if (!isDesktopCodex(worker)) throw Error("原会话不支持结构化执行");
    await service.resource(host.work, coordinator, key, "keep", () => {});
    await expect(service.stop(host.work, coordinator, key, () => {})).rejects.toThrow("取消保留");
    await service.resource(host.work, coordinator, key, "allow", () => {});
    await worker.updateDraft("作者还有未发送输入");
    await expect(service.stop(host.work, coordinator, key, () => {})).rejects.toThrow("已保留会话");
    expect(worker.snapshot(false).draft).toBe("作者还有未发送输入");
    await worker.updateDraft("");
    const close = worker.releaseCrewResource.bind(worker);
    let calls = 0;
    worker.releaseCrewResource = async (...input) => {
      calls++;
      await close(...input);
      throw Error("原退出回执未送达协调端");
    };
    await connectSessionWorkspacePage(page, host);
    await page.getByLabel("Crew", { exact: true }).click();
    const panel = page.getByRole("region", { name: "Crew 任务" });
    await panel.getByRole("button", { name: "停止任务", exact: true }).click();
    await expect(panel.getByText("执行端已关闭")).toBeVisible();
    await expect(panel.getByText("已停止", { exact: true })).toBeVisible();
    const reopened = new CrewService(path.join(host.folder, "profile"), host.sessions);
    const recovered = await reopened.stop(host.work, coordinator, key, () => {});
    expect(recovered).toMatchObject({ state: "stopped", dispatch_id: row.dispatch_id,
      resource_release: { state: "released", purpose: "stop" } });
    expect(worker.snapshot(false)).toMatchObject({ state: "stopped", thread_id: row.worker.thread_id });
    expect(calls).toBe(1);
    expect((await host.wire()).filter(row => row.method === "turn/interrupt")).toHaveLength(0);
  } finally { await host.close(); }
});

test("Crew 停止借用会话只中断原派发轮次，待核对时重复请求只读原执行端", async ({ page }) => {
  test.setTimeout(90000);
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调会话" });
  try {
    const coordinator = scope(host.original);
    const worker = await host.sessions.create(host.work, "gui", { client: "codex", surface: "gui", title: "审阅会话" });
    await worker.start();
    const workerScope = scope(worker.snapshot(false));
    const service = new CrewService(path.join(host.folder, "profile"), host.sessions);
    const assignment: CrewAssignmentInput = {
      operation_key: randomUUID(), coordinator, worker: workerScope, title: "待停止", task: "查找作者已登记的章节",
    };
    const active = await service.dispatch(host.work, assignment, () => {});
    expect(active).toMatchObject({ state: "running" });
    await expect(service.stop(host.work, coordinator, assignment.operation_key, () => { throw Error("原窗格失效"); })).rejects.toThrow("原窗格失效");
    const interrupts = () => host.wire().then(rows => rows.filter(row => row.method === "turn/interrupt"));
    expect(await interrupts()).toHaveLength(0);
    await host.sessions.get(host.work, "gui", coordinator.session_id, true);
    await connectSessionWorkspacePage(page, host);
    await page.getByLabel("Crew", { exact: true }).click();
    const panel = page.getByRole("region", { name: "Crew 任务" });
    await panel.getByRole("button", { name: "停止任务", exact: true }).click();
    await expect(panel.getByText("停止待核对", { exact: true })).toBeVisible();
    const currentCoordinator = scope((await host.sessions.get(host.work, "gui", coordinator.session_id)).snapshot(false));
    const replay = await service.stop(host.work, currentCoordinator, assignment.operation_key, () => {});
    expect(replay).toMatchObject({ state: "running", stop_requested: true });
    expect((await interrupts()).map(row=>row.params)).toEqual([{threadId:workerScope.thread_id,turnId:active.turn_id}]);
    await atomicJson(path.join(host.folder, "control.json"), { action: "interrupt-complete",
      worker_threads: { [workerScope.thread_id]: { pages: { latest: { data:[{ id:active.turn_id,status:"interrupted" }],nextCursor:null } } } },
    });
    await expect.poll(() => worker.snapshot(false).state).toBe("ready");
    await panel.getByRole("button", { name: "核对原派发", exact: true }).click();
    await expect(panel.getByText("已停止", { exact: true })).toBeVisible();
    expect(worker.snapshot(false)).toMatchObject({ state: "ready", thread_id: workerScope.thread_id });
    expect(await interrupts()).toHaveLength(1);
  } finally { await host.close(); }
});

test("Crew 保留双方草稿，回执丢失时沿原键读回原轮次", async ({ page, context }, info) => {
  test.setTimeout(90000);
  const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "协调会话" });
  try {
    const coordinator = scope(host.original);
    const worker = await host.sessions.create(host.work, "gui", { client: "codex", surface: "gui", title: "审阅会话" });
    await worker.start();
    await worker.updateDraft("执行会话的未发送草稿");
    const workerScope = scope(worker.snapshot(false));
    const service = new CrewService(path.join(host.folder, "profile"), host.sessions);
    const check = () => {};
    const original: CrewAssignmentInput = {
      operation_key: randomUUID(), coordinator, worker: workerScope, title: "检查章节", task: "核对章节中固定的称谓",
    };
    const initialTurns = () => host.wire().then(rows => rows.filter(row => row.method === "turn/start"));
    await expect(service.dispatch(host.work, { ...original, worker: { ...workerScope, generation: workerScope.generation + 1 } }, check)).rejects.toThrow("输入权已变化");
    const outside = await host.sessions.create(undefined, "gui", { client: "codex", surface: "gui", title: "库会话" });
    await outside.start();
    await expect(service.dispatch(host.work, { ...original, worker: scope(outside.snapshot(false)) }, check)).rejects.toThrow("会话不在当前作品中");
    await expect(service.dispatch(host.work, original, () => { throw Error("原窗格失效"); })).rejects.toThrow("原窗格失效");
    expect(await initialTurns()).toHaveLength(0);
    await host.sessions.get(host.work, "gui", coordinator.session_id, true);

    await connectSessionWorkspacePage(page, host);
    await page.setViewportSize({ width: 440, height: 720 });
    const collapse = page.getByRole("button", { name: "折叠左侧栏", exact: true });
    if (await collapse.isVisible()) await collapse.click();
    await page.getByRole("textbox", { name: "发送给 Agent" }).fill("协调会话的未发送草稿");
    const button = page.getByLabel("Crew", { exact: true });
    const panel = page.getByRole("region", { name: "Crew 任务" });
    await button.focus();
    await button.press("Enter");
    await expect(panel.getByLabel("执行会话")).toBeEnabled();
    await panel.getByLabel("执行会话").press("Escape");
    await expect(button).toBeFocused();
    await expect(panel).toBeHidden();
    await button.press("Enter");
    await panel.getByLabel("执行会话").selectOption(workerScope.session_id);
    await panel.getByLabel("任务名称").fill(original.title);
    await panel.getByLabel("任务", { exact: true }).fill(original.task);
    let dispatched: CrewAssignmentInput | undefined;
    await page.route("**/rpc", async route => {
      const request = route.request().postDataJSON();
      if (request.args?.[0] !== "crew_dispatch" || dispatched) return route.continue();
      dispatched = request.args[1].assignment;
      const response = await route.fetch();
      expect((await response.json()).value.state).toBe("running");
      await route.fulfill({ json: { error: "模拟桌面回执中断" } });
    });
    const dispatch = panel.getByRole("button", { name: "派发任务", exact: true });
    await expect(dispatch).toBeEnabled();
    await dispatch.click();
    await expect(panel.getByText("执行中", { exact: true })).toBeVisible();
    expect(await service.dispatch(host.work, dispatched!, check)).toMatchObject({ state: "running" });
    await expect(service.dispatch(host.work, { ...dispatched!, title: "另一项任务" }, check)).rejects.toThrow("另一项任务");
    await expect(service.dispatch(host.work, { ...original, coordinator: dispatched!.coordinator }, check)).rejects.toThrow("执行会话正忙");
    const turns = await initialTurns();
    expect(turns).toHaveLength(1);
    expect(turns[0]).toMatchObject({ threadId: workerScope.thread_id, input: [{ type: "text", text: original.task+crewReportInstruction }] });
    expect(worker.snapshot(false).gui_draft).toBe("执行会话的未发送草稿");

    const active = await service.operation(host.work, dispatched!.coordinator, dispatched!.operation_key, check);
    const turnId = active!.turn_id!;
    await atomicJson(path.join(host.folder, "control.json"), { action: "complete", crew_items_unavailable: true, answer_phase:"final_answer",
      answer_text: JSON.stringify({outcome:"blocked",summary:"原任务结果，缺少对应修订"}) });
    await expect.poll(() => worker.snapshot(false).state).toBe("ready");
    const hidden = await service.operation(host.work, dispatched!.coordinator, dispatched!.operation_key, check);
    expect(hidden?.state).toBe("unknown");
    await expect(service.dispatch(host.work, { ...original, coordinator: dispatched!.coordinator }, check)).rejects.toThrow("待核对的 Crew 派发");
    await atomicJson(path.join(host.folder, "control.json"), {
      crew_items_unavailable:true,
      worker_threads: { [workerScope.thread_id]: { pages: {
        latest: { data: [], nextCursor: "earlier-turns" },
        "earlier-turns": { data: [{ id: turnId, status: "completed" }], nextCursor: null },
      } } },
    });
    await panel.getByRole("button", { name: "核对原派发", exact: true }).click();
    await expect(panel.getByText("轮次已结束", { exact: true })).toBeVisible();
    await expect(panel.getByText("回报待核对", { exact: true })).toBeVisible();
    await atomicJson(path.join(host.folder, "control.json"), {
      crew_items_page_size:1,
      worker_threads: { [workerScope.thread_id]: { pages: {
        latest: { data: [{ id: turnId, status: "completed" }], nextCursor: null },
      } } },
    });
    await panel.getByRole("button", { name: "核对原派发", exact: true }).click();
    await panel.getByText("执行方报告受阻", {exact:true}).click();
    await expect(panel.getByText("原任务结果，缺少对应修订", {exact:true})).toBeVisible();
    const observed=await service.operation(host.work,dispatched!.coordinator,dispatched!.operation_key,check);
    expect(observed?.report).toMatchObject({outcome:"blocked",summary:"原任务结果，缺少对应修订",item_id:"answer-"+turnId});
    expect((await host.wire()).some(row => row.method === "thread/turns/list" && row.params.cursor === "earlier-turns")).toBe(true);
    await page.screenshot({ path: info.outputPath("crew-narrow.png") });
    await panel.getByRole("button", { name: "打开执行会话", exact: true }).click();
    await expect(page.getByRole("region", { name: "会话记录" })).toContainText("原任务结果");
    await expect(page.getByRole("textbox", { name: "发送给 Agent" })).toHaveText("执行会话的未发送草稿");

    await page.close();
    await atomicJson(path.join(host.folder,"control.json"),{crew_items_unavailable:true});
    const reopened = await context.newPage();
    await connectSessionWorkspacePage(reopened, host);
    await reopened.getByRole("tab", { name: "协调会话", exact: true }).click();
    const restoredDraft=reopened.getByRole("textbox", { name: "发送给 Agent" });
    await expect(restoredDraft).toHaveText("协调会话的未发送草稿");
    await expect(restoredDraft).toBeFocused();
    await reopened.getByLabel("Crew", { exact: true }).click();
    await expect(reopened.getByRole("region", { name: "Crew 任务" })).toContainText("执行方报告受阻");
    await expect.poll(async () => (await initialTurns()).filter(row => row.threadId === coordinator.thread_id).length).toBe(1);
    expect((await initialTurns()).filter(row => row.threadId === workerScope.thread_id)).toHaveLength(1);
    await writeFile(info.outputPath("result.json"), JSON.stringify({
      private_host: !!process.env.HETU_CODEX_TEST_WORKER, turn_count: 1, same_target_thread: true, stale_generation_refused: true,
      wrong_work_refused: true, stale_view_refused: true, busy_refused: true, same_key_payload_bound: true, lost_receipt_recovered: true,
      unknown_fences_worker: true, prior_page_recovered: true, drafts_preserved: true, reopened: true,
      original_report_item: true, report_pages: true, report_pending_recovered: true, report_persisted_when_native_items_unavailable: true,
    }, null, 2));
    await reopened.close();
  } finally { await host.close(); }
});
