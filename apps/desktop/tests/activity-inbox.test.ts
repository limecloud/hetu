import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { AgentSessionEvent, SessionSnapshot } from "../src/agent-session-contract.ts";
import { ActivityInbox } from "../src/main/activity-inbox.ts";

const target = { session_id: "codex-test-original-activity", thread_id: "original-thread", generation: 1 };
const snapshot: SessionSnapshot = {
  ...target, client: "codex", surface: "gui", state: "running",
  messages: [], updated_at: "", title: "原会话",
};
const complete = (id: string): Extract<AgentSessionEvent, { type: "agent_attention" }> =>
  ({ ...target, type: "agent_attention", kind: "complete", id });

test("原轮次消重，标记同一结果，重开后只保留真实未读", async () => {
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), "hetu-inbox-")), "activity.json");
  const inbox = new ActivityInbox(file, () => {});
  await Promise.all([inbox.settle(complete("turn-1"), "原会话"), inbox.settle(complete("turn-1"), "原会话")]);
  const [first] = await inbox.list();
  await inbox.mark([first.id], false);
  const reopened = new ActivityInbox(file, () => {});
  await reopened.settle(complete("turn-1"), "重放同一轮");
  assert.deepEqual(await reopened.list(), []);
  assert.deepEqual(await reopened.list([],true),[{...first,target,unread:false}]);
  await reopened.settle(complete("turn-2"), "当前轮");
  await reopened.mark([first.id], false);
  assert.deepEqual((await reopened.list()).map(row => row.title), ["当前轮"]);
  assert.deepEqual(await reopened.list([],true),await reopened.list());
});

test("当前待答保持可见，全部已读与失去原线程分别处理", async () => {
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), "hetu-inbox-")), "activity.json");
  const inbox = new ActivityInbox(file, () => {});
  await inbox.settle(complete("turn-1"), "原会话");
  const [outcome] = await inbox.list();
  inbox.observe({ ...snapshot, requests: [{ id: 1, method: "item/tool/requestUserInput", params: {} }] });
  const [pending] = await inbox.list();
  assert.equal(pending.kind, "input");
  await inbox.mark([pending.id, outcome.id], false);
  assert.deepEqual(await inbox.list(), [pending]);
  inbox.observe({ ...snapshot, state: "disconnected" });
  assert.deepEqual(await inbox.list(), []);
  inbox.observe({ ...snapshot, requests: [{ id: 2, method: "unknown", params: {} }] });
  assert.deepEqual(await inbox.list(), []);
});

test("损坏收件箱保持原字节并允许修复后重新读取", async () => {
  const file = path.join(await mkdtemp(path.join(os.tmpdir(), "hetu-inbox-")), "activity.json");
  await writeFile(file, "{原记录");
  const inbox = new ActivityInbox(file, () => {});
  await assert.rejects(inbox.settle(complete("turn-1"), "原会话"), /活动收件箱无法读取/);
  assert.equal(await readFile(file, "utf8"), "{原记录");
  await writeFile(file, JSON.stringify({ version: 1, rows: [] }));
  await inbox.settle(complete("turn-1"), "原会话");
  assert.equal((await inbox.list()).length, 1);
});
