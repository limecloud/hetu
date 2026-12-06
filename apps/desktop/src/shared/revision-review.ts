import {sameWork, type WorkRef} from "@hetu/plugin-sdk";
import type {TaskRef} from "../main/task-review.ts";
import {sameTask} from "../../../../packages/workbench-ui/src/task-reference.ts";

type SubmissionRef = {submission_id: string; sha256: string};

export type RevisionTask = {
  task_ref: TaskRef;
  work_ref: WorkRef;
  request_sha256: string;
  brief: string;
  state: string;
  task_kind: string;
  target_document_id: string;
  submission_count: number;
  episode_revision?: {document_id: string; revision_id: string; submission_ref: SubmissionRef};
};

type TaskPage = {tasks: RevisionTask[]; next_cursor?: string | null};

function manuscriptTaskKinds(kind: WorkRef["kind"]): readonly string[] {
  if (kind === "drama") return ["revision", "drama_change_impact"];
  if (kind === "novel") return ["revision", "chapter_draft"];
  return [];
}

export async function pendingRevisionTask(
  read: (cursor?: string) => Promise<TaskPage>, work: WorkRef, documentId?: string, active = () => true,
  requiredTask?: TaskRef,
) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await read(cursor);
    if (!active()) return;
    const task = page.tasks.find(item => sameWork(item.work_ref, work) && item.target_document_id &&
      (!documentId || item.target_document_id === documentId ||
        (item.task_kind === "drama_change_impact" && item.episode_revision?.document_id === documentId)) &&
      manuscriptTaskKinds(work.kind).includes(item.task_kind) &&
      (!requiredTask || sameTask(item.task_ref, requiredTask)) &&
      ["result_received", "partial_result"].includes(item.state) && item.submission_count > 0);
    if (task) return task;
    cursor = page.next_cursor ?? undefined;
    if (cursor) {
      if (seen.has(cursor)) throw Error("任务目录分页重复，请重新读取。");
      seen.add(cursor);
    }
  } while (cursor);
}

export function verifiedReviewBatch(value: any, task: RevisionTask, work: WorkRef) {
  const fixed = value.submission_ref, request = value.request;
  const target = request?.task_kind === "revision" ? request.edit_scope : request?.target_ref;
  const episode = task.episode_revision;
  const documentId = episode?.document_id ?? task.target_document_id;
  const revisionId = episode?.revision_id ?? target?.revision_id;
  const matchesEpisode = (source: any) => source?.kind === "document" &&
    source.document_id === documentId && source.revision_id === revisionId;
  if (!sameWork(request?.input_snapshot?.scope_context?.work_ref, work) ||
    !sameWork(task.work_ref, work) ||
    request.task_id !== task.task_ref.task_id || request.request_revision !== task.task_ref.request_revision ||
    request.scope_ref?.kind !== task.task_ref.scope_ref.kind || request.scope_ref?.id !== task.task_ref.scope_ref.id ||
    value.request_sha256 !== task.request_sha256 || !/^[a-f0-9]{64}$/.test(task.request_sha256) || request.task_kind !== task.task_kind ||
    (target || task.task_kind === "revision"
      ? target?.document_id !== task.target_document_id
      : !request.input_snapshot.sources?.some((source: any) => source.reference?.kind === "document" && source.reference.document_id === task.target_document_id)) ||
    !fixed || !/^[a-f0-9]{64}$/.test(fixed.sha256) || fixed.submission_id !== value.submission?.submission_id ||
    (episode && (task.task_kind !== "drama_change_impact" ||
      episode.submission_ref?.submission_id !== fixed.submission_id || episode.submission_ref?.sha256 !== fixed.sha256 ||
      !request.input_snapshot.sources?.some((source: any) => matchesEpisode(source.reference)) ||
      !value.submission.candidates?.some((candidate: any) =>
        candidate.kind === "text" && candidate.source_format === "fountain" && candidate.source_refs?.some(matchesEpisode)))) ||
    !value.submission.task_ref?.scope_ref || !sameTask(value.submission.task_ref, task.task_ref) ||
    value.submission.request_sha256 !== task.request_sha256 ||
    typeof value.submission.complete !== "boolean" ||
    !value.observation?.submission_refs?.some((item: typeof fixed) => item.submission_id === fixed.submission_id && item.sha256 === fixed.sha256)) {
    throw Error("参考稿与当前作品或原任务不一致。");
  }
  if (!["result_received", "partial_result"].includes(value.observation.state)) return;
  const chapter = request.input_snapshot.sources?.find((source: any) =>
    source.reference?.document_id === documentId && (!revisionId || source.reference?.revision_id === revisionId));
  return {task, submissionId: fixed.submission_id as string, submissionSha256: fixed.sha256 as string, complete: value.submission.complete as boolean,
    chapterName: chapter?.title as string | undefined, changes: task.task_kind === "revision" || !!episode,
    episodeDocumentId: episode?.document_id};
}

export type ReviewBatch = NonNullable<ReturnType<typeof verifiedReviewBatch>>;
