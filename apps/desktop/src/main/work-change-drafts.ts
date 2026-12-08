import {createHash} from "node:crypto";
import {readdir} from "node:fs/promises";
import {sameWork, type WorkRef} from "@hetu/plugin-sdk";

const documentIdPattern = /^doc_[0-9a-f-]{36}$/;
const shaPattern = /^[0-9a-f]{64}$/;
const revisionIdPattern = /^rev_[0-9a-f-]{36}$/;
const draftByteLimit = 128 * 1024;

type DocumentRef = {document_id: string; revision_id: string; sha256: string};
type DraftSelection = {document_ref: DocumentRef; content_sha256: string};
type DraftBuffer = {
  content: string;
  base: {document: {title: string}; revision: DocumentRef; content: string};
  pending?: unknown;
  work_ref: WorkRef;
};
const digest = (content: string) => createHash("sha256").update(content).digest("hex");

export class WorkChangeDrafts {
  constructor(
    private work: WorkRef,
    private directory: string,
    private read: (documentId: string) => Promise<unknown>,
  ) {}

  async #draft(documentId: string) {
    const buffer = await this.read(documentId) as DraftBuffer | null;
    if (!buffer) return;
    const {content, base, pending, work_ref} = buffer;
    if (!work_ref || !sameWork(this.work, work_ref) || base?.revision?.document_id !== documentId ||
        !revisionIdPattern.test(base.revision.revision_id) || !shaPattern.test(base.revision.sha256) ||
        typeof content !== "string" || typeof base.content !== "string" || typeof base.document?.title !== "string")
      throw new Error("本机草稿与原文稿不符，请打开该文稿核对恢复记录。");
    if (!pending && content === base.content) return;
    const {revision_id, sha256} = base.revision;
    return {
      document_ref: {document_id: documentId, revision_id, sha256},
      title: base.document.title,
      content,
      content_sha256: digest(content),
      blocking_reason: pending ? "保存结果待确认" :
        Buffer.byteLength(content) > draftByteLimit ? "草稿超过 128 KiB" : undefined,
    };
  }

  async list(documentIds: unknown) {
    if (!Array.isArray(documentIds) || !documentIds.every(id => typeof id === "string" && documentIdPattern.test(id)))
      throw new Error("请从当前作品目录选择文稿。");
    const available = new Set(await readdir(this.directory).catch(error => {
      if (error.code === "ENOENT") return [];
      throw error;
    }));
    const rows = [];
    for (const id of new Set(documentIds as string[])) {
      if (!available.has(id + ".json")) continue;
      const draft = await this.#draft(id);
      if (draft) {
        const {content, ...summary} = draft;
        rows.push(summary);
      }
    }
    return rows;
  }

  async select(selected: unknown) {
    if (!Array.isArray(selected) || selected.length < 1 || selected.length > 24)
      throw new Error("请选择同一作品的 1 至 24 篇草稿。");
    const documents = [];
    const unique = new Set<string>();
    for (const item of selected as DraftSelection[]) {
      const reference = item?.document_ref;
      const id = reference?.document_id;
      if (typeof id !== "string" || !documentIdPattern.test(id) || unique.has(id))
        throw new Error("每篇文稿只能选入一份草稿。");
      unique.add(id);
      const draft = await this.#draft(id);
      if (!draft) throw new Error("所选草稿已保存或移除，请重新选择。");
      if (draft.blocking_reason) throw new Error(`「${draft.title}」${draft.blocking_reason}，请先处理该文稿。`);
      if (draft.content_sha256 !== item.content_sha256 || draft.document_ref.revision_id !== reference.revision_id ||
          draft.document_ref.sha256 !== reference.sha256)
        throw new Error(`「${draft.title}」的草稿已变化，请重新选择。`);
      documents.push({document_ref: draft.document_ref, content: draft.content});
    }
    if (Buffer.byteLength(JSON.stringify(documents)) > 256 * 1024)
      throw new Error("所选草稿超过本次试算预算，请减少所选文稿。");
    return documents;
  }
}
