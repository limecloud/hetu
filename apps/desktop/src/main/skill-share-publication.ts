import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import path from "node:path";
import type { SkillShareReceipt } from "../shared/skill-share.ts";
import type { RecoveryStore } from "./recovery.ts";
import type { SkillShareCandidates } from "./skill-share.ts";

type Account = { origin: string; account_ref: string; environment: string };
type PublishPayload = Omit<SkillShareReceipt, "share_id" | "version_id"> & { expected_version_id: string | null };
type Pending =
  | { action: "publish"; account: Account; id: string; payload: PublishPayload }
  | { action: "revoke"; account: Account; id: string; name: string; version_id: string };
type Upload =
  | { phase: "uploading"; chunk_size: number; received: number[] }
  | { phase: "published"; receipt: SkillShareReceipt };

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const hex = /^[a-f0-9]{64}$/;
const namePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const code = (error: unknown) => (error as { code?: string }).code;
const terminal = ["revision_conflict", "conflict", "operation_conflict", "expired", "invalid_input"];
const accountKey = (account: Account) => digest(Buffer.from(JSON.stringify([account.origin, account.account_ref, account.environment])));

export class SkillSharePublication {
  #queue: Promise<unknown> = Promise.resolve();
  #journal: string;
  #archive: string;

  constructor(private root: string, private recovery: RecoveryStore, private candidates: SkillShareCandidates,
    private host: (input: Record<string, unknown>) => Promise<any>) {
    this.#journal = path.join(root, "operation.json");
    this.#archive = path.join(root, "archive.tar.gz");
  }

  request(input: Record<string, unknown>) {
    const queued = this.#queue.catch(() => {}).then(() => this.#request(input));
    this.#queue = queued;
    return queued;
  }

  async #call(account: Account, method: string, parameters: Record<string, unknown> = {}) {
    return (await this.host({ method, account, ...parameters })).response;
  }

  #link(account: Account, receipt: SkillShareReceipt) {
    if (!hex.test(receipt.share_id) || !hex.test(receipt.version_id)) throw Error("技能分享回执无法核对。");
    const url = new URL("/share/skill/#" + receipt.share_id, account.origin);
    return { ...receipt, link: url.href };
  }

  async #request(input: Record<string, unknown>) {
    const pending = await this.recovery.read(this.#journal) as Pending | null;
    if (input.method === "publication_pending") return pending ? { action: pending.action } : null;
    if (input.method === "publication_resume" || input.method === "publication_status") {
      return pending ? this.#settle(pending, input.method === "publication_resume") : null;
    }
    const account: Account = await this.host({ method: "identity" });
    if (input.method === "publication_list") {
      const data = await this.#call(account, "list", { after: input.after ?? "" });
      return { shares: data.shares.map((row: SkillShareReceipt) => this.#link(account, row)), next_after: data.next_after };
    }
    if (typeof input.name !== "string" || !namePattern.test(input.name)) throw Error("技能包名称无效。");
    if (input.method === "publication_package") {
      const { share } = await this.#call(account, "package", { name: input.name });
      return { share: share ? this.#link(account, share) : null, account_key: accountKey(account) };
    }
    if (pending) throw Error("请先核对上一次技能分享操作。");
    const id = randomUUID();
    if (input.method === "publication_revoke" && typeof input.version_id === "string" && hex.test(input.version_id)) {
      const attempt: Pending = { action: "revoke", account, id, name: input.name, version_id: input.version_id };
      await this.recovery.write(this.#journal, attempt, 64 * 1024);
      return this.#settle(attempt, true);
    }
    if (input.method !== "publication_publish" || typeof input.candidate_id !== "string" || typeof input.digest !== "string" ||
        typeof input.release_notes !== "string" || input.release_notes.length > 4000 || input.account_key !== accountKey(account) ||
        !(input.expected_version_id === null || typeof input.expected_version_id === "string" && hex.test(input.expected_version_id))) {
      throw Error("请先核对本次发布的技能包和目标版本。");
    }
    const { preview, archive } = this.candidates.publication(input.candidate_id, input.digest);
    if (preview.name !== input.name) throw Error("原技能包名称已变化。");
    const payload: PublishPayload = { name: preview.name, description: preview.description, digest: preview.digest,
      release_notes: input.release_notes, archive_sha256: preview.archive_sha256, archive_size: preview.compressed_bytes,
      expected_version_id: input.expected_version_id };
    const attempt: Pending = { action: "publish", account, id, payload };
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const staging = this.#archive + "." + id;
    const file = await open(staging, "wx", 0o600);
    try {
      await file.writeFile(archive);
      await file.sync();
    } finally { await file.close(); }
    await rename(staging, this.#archive);
    await this.recovery.write(this.#journal, attempt, 64 * 1024);
    return this.#settle(attempt, true);
  }

  async #clear() {
    await this.recovery.write(this.#journal, null, 64 * 1024);
    await unlink(this.#archive).catch(() => {});
  }

  async #settle(pending: Pending, resume: boolean) {
    try {
      const { account, id } = pending;
      if (pending.action === "revoke") {
        let result = await this.#call(account, "revoke_status", { name: pending.name, upload_id: id, version_id: pending.version_id });
        if (!result.revoked && !resume) return { pending: true };
        if (!result.revoked) result = await this.#call(account, "revoke", { name: pending.name,
          payload: { operation_id: id, version_id: pending.version_id } });
        if (result.revoked !== true || result.version_id !== pending.version_id) throw Error("停止分享回执无法核对。");
        await this.#clear();
        return result;
      }
      const parameters = { upload_id: id };
      let state: Upload | undefined;
      try { state = await this.#call(account, "status", parameters); }
      catch (error) { if (code(error) !== "not_found") throw error; }
      if (state?.phase === "published") return this.#published(pending, state.receipt);
      if (!resume) return { pending: true };
      const archive = await readFile(this.#archive);
      if (archive.length !== pending.payload.archive_size || digest(archive) !== pending.payload.archive_sha256) {
        throw Error("本机固定归档无法核对。");
      }
      if (!state) state = await this.#call(account, "begin", { ...parameters, payload: pending.payload });
      if (state?.phase === "published") return this.#published(pending, state.receipt);
      if (state?.phase !== "uploading" || state.chunk_size !== 128 * 1024 ||
          !Array.isArray(state.received) || state.received.some(part =>
            !Number.isSafeInteger(part) || part < 0 || part >= Math.ceil(archive.length / state.chunk_size))) {
        throw Error("技能上传进度无法核对。");
      }
      const received = new Set(state.received);
      for (let part = 0, offset = 0; offset < archive.length; part++, offset += state.chunk_size) {
        if (received.has(part)) continue;
        const bytes = archive.subarray(offset, offset + state.chunk_size), sha256 = digest(bytes);
        const saved = await this.#call(account, "part", { ...parameters, part, payload: { sha256, data: bytes.toString("base64") } });
        if (saved.part !== part || saved.sha256 !== sha256) throw Error("技能上传分段回执无法核对。");
      }
      const result: Upload = await this.#call(account, "finalize", parameters);
      if (result.phase !== "published") throw Error("技能发布回执无法核对。");
      return this.#published(pending, result.receipt);
    } catch (error) {
      if (terminal.includes(code(error) ?? "")) await this.#clear();
      throw error;
    }
  }

  async #published(pending: Extract<Pending, { action: "publish" }>, receipt: SkillShareReceipt) {
    for (const field of ["name", "description", "release_notes", "digest", "archive_sha256", "archive_size"] as const) {
      if (receipt[field] !== pending.payload[field]) throw Error("技能发布回执与固定归档不一致。");
    }
    const share = this.#link(pending.account, receipt);
    await this.#clear();
    return { share };
  }
}
