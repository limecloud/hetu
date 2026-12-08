import {randomUUID} from "node:crypto";
import {isDeepStrictEqual} from "node:util";
import type {WorkRef} from "@hetu/plugin-sdk";
import type {PluginChangeSelection} from "./management.ts";

type ChangeRef = {change_id: string; sha256: string};
type Call = (action: string, input: Record<string, unknown>) => Promise<any>;
type RestoreInput = {work_ref: WorkRef; change_ref: ChangeRef; operation_key: string};

function result(response: any) {
  if (response.status !== "succeeded") throw new Error(response.error?.message ?? "未能读取作品变更。");
  return response.data;
}

export class WorkChangeHistory {
  #prepared?: {token: string; input: RestoreInput};

  constructor(
    private work: WorkRef,
    private core: Call,
    private active: () => boolean,
    private documentBuffer: (id: string) => Promise<any>,
    private requireSavedResource: (id: string) => Promise<void>,
  ) {}

  async #call(action: string, input: Record<string, unknown>) {
    if (!this.active()) throw new Error("作品已切换，请重新打开变更历史。");
    const response = await this.core(action, input);
    if (!this.active()) throw new Error("作品已切换，请重新打开变更历史。");
    return response;
  }

  async list(input: {cursor?: string}) {
    return result(await this.#call("hetu.work_changes.list", {
      work_ref: this.work, limit: 20, ...(input.cursor ? {cursor: input.cursor} : {}),
    }));
  }

  async review(input: {change_ref: ChangeRef; document_id?: string; side?: string; offset?: number;
    plugin_change?: PluginChangeSelection}) {
    return result(await this.#call("hetu.work_changes.review", {...input, work_ref: this.work}));
  }

  async #receipt(input: RestoreInput) {
    const response = await this.#call("hetu.operations.get", {
      action: "hetu.work_changes.restore", key: input.operation_key,
    });
    if (response.error?.code === "not_found") return undefined;
    const restored = result(result(response).original_result);
    if (!isDeepStrictEqual(restored.change?.work_ref, this.work) ||
        !isDeepStrictEqual(restored.change?.restores, input.change_ref))
      throw new Error("原撤销回执与当前作品或变更不符。");
    return restored;
  }

  async #preview(input: RestoreInput) {
    const {work_ref, change_ref} = input;
    const preview = result(await this.#call("hetu.work_changes.restore_preview", {work_ref, change_ref}));
    for (const document of preview.documents) {
      const buffer = await this.documentBuffer(document.document_id);
      if (!buffer) continue;
      const saved = result(await this.#call("hetu.documents.get", {document_id: document.document_id}));
      if (buffer.pending || buffer.content !== saved.content)
        throw new Error(`「${document.title}」有未保存的改动。请先处理草稿。`);
    }
    for (const resource of preview.resources ?? [])
      await this.requireSavedResource(resource.resource_id);
    return preview;
  }

  async prepare(reference: ChangeRef) {
    this.#prepared = undefined;
    if (!reference || !/^workchange_[0-9a-f-]{36}$/.test(reference.change_id) ||
        !/^[0-9a-f]{64}$/.test(reference.sha256))
      throw new Error("请选择固定变更记录。");
    const input = {
      work_ref: this.work, change_ref: reference, operation_key: "restore-" + reference.change_id,
    };
    const existing = await this.#receipt(input);
    if (existing) return {restored: existing.change_ref};
    const preview = await this.#preview(input);
    const token = randomUUID();
    this.#prepared = {token, input};
    return {token, preview};
  }

  async restore(token: string) {
    const prepared = this.#prepared;
    if (!prepared || prepared.token !== token) throw new Error("撤销核对已失效，请重新检查。");
    const {input} = prepared;
    const existing = await this.#receipt(input);
    if (existing) return existing;
    await this.#preview(input);
    const response = await this.#call("hetu.work_changes.restore", input);
    return result(response);
  }
}
