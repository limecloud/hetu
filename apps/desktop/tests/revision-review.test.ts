import test from "node:test";
import assert from "node:assert/strict";
import {pendingRevisionTask, verifiedReviewBatch, type RevisionTask} from "../src/shared/revision-review.ts";

const work = {workspace_id:"workspace_one", kind:"novel" as const, object_id:"novel_one"};
const task: RevisionTask = {
  task_ref:{scope_ref:{kind:"workspace", id:work.workspace_id}, task_id:"task_one", request_revision:1},
  work_ref:work, request_sha256:"a".repeat(64), brief:"修改第九章",
  state:"result_received", task_kind:"revision", target_document_id:"doc_one", submission_count:1,
};

test("待审任务读取后续目录页，忽略同工作区其他作品并在切换后停止", async () => {
  const calls: (string | undefined)[] = [];
  const read = async (cursor?: string) => {
    calls.push(cursor);
    return cursor ? {tasks:[task]} : {
      tasks:[{...task, work_ref:{...work, object_id:"novel_two"}}, {...task, state:"ready"}],
      next_cursor:"next",
    };
  };
  assert.equal(await pendingRevisionTask(read, work, "doc_one"), task);
  assert.deepEqual(calls, [undefined, "next"]);
  assert.equal(await pendingRevisionTask(read, work, "doc_one", () => false), undefined);
  assert.deepEqual(calls, [undefined, "next", undefined]);
  await assert.rejects(pendingRevisionTask(async () => ({tasks:[], next_cursor:"next"}), work), /分页重复/);
  const otherTask = {...task, task_ref: {...task.task_ref, task_id: "task_other"}};
  const readSameDocument = async (cursor?: string) => cursor ? {tasks: [task]} : {tasks: [otherTask], next_cursor: "next"};
  assert.equal(await pendingRevisionTask(readSameDocument, work, "doc_one", undefined, task.task_ref), task);
});

test("批次必须来自同作品、请求与标题对应的确切文稿", () => {
  const ref = {submission_id:"submission_one", sha256:"b".repeat(64)};
  const sources = [
    {reference:{kind:"document", document_id:"doc_one", revision_id:"rev_context"}, title:"另一修订"},
    {reference:{kind:"document", document_id:"doc_one", revision_id:"rev_one"}, title:"第九章"},
  ];
  const view = {
    request: {...task.task_ref, task_kind:task.task_kind, edit_scope:{document_id:"doc_one", revision_id:"rev_one"},
      input_snapshot:{scope_context:{work_ref:work}, sources}},
    request_sha256:task.request_sha256, submission_ref:ref,
    submission:{task_ref:task.task_ref, request_sha256:task.request_sha256, submission_id:ref.submission_id, complete:true},
    observation:{state:"result_received", submission_refs:[ref]},
  };
  assert.equal(verifiedReviewBatch(view, task, work)?.chapterName, "第九章");
  assert.equal(verifiedReviewBatch(view, task, work)?.submissionSha256, ref.sha256);
  for (const changed of [
    {...view, request:{...view.request, edit_scope:{document_id:"doc_other", revision_id:"rev_two"}}},
    {...view, submission:{...view.submission, request_sha256:"c".repeat(64)}},
    {...view, submission_ref:{...ref, sha256:"c".repeat(64)}},
    {...view, request:{...view.request, request_revision:2}},
  ]) assert.throws(() => verifiedReviewBatch(changed, task, work), /原任务不一致/);
  assert.equal(verifiedReviewBatch({...view, observation:{...view.observation, state:"closed"}}, task, work), undefined);
});
