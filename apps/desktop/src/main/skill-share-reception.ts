import { createHash, randomUUID } from "node:crypto";
import type { SkillShareFile, SkillShareReceipt, SkillShareReview, SkillShareView } from "../shared/skill-share.ts";
import { readSkillShareArchive } from "./skill-share-archive.ts";

const hex = /^[a-f0-9]{64}$/;
const namePattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const manifestName = "hetu-skill-bundle.json";
const validPath = (value: string) => value === value.normalize("NFC") && Buffer.byteLength(value) <= 1024 &&
  value.split("/").length <= 16 && value.split("/").every(part => part &&
    part !== "." && part !== ".." && Buffer.byteLength(part) <= 255 &&
    !/[:*?"<>|\\\u0000-\u001f]|[ .]$/.test(part) && !reserved.test(part));

type Review = { link: string; preview: SkillShareReview; files: Map<string, { file: SkillShareFile; bytes: Buffer }> };
type Published = SkillShareReceipt & { chunk_size: number };

function fileText(bytes: Buffer) {
  if (bytes.includes(0)) return null;
  try { return decoder.decode(bytes); } catch { return null; }
}

export class SkillShareReception {
  #reviews = new Map<string, Review>();
  #working = false;
  readonly #host: (input: Record<string, unknown>) => Promise<any>;

  constructor(host: (input: Record<string, unknown>) => Promise<any>) {
    this.#host = host;
  }

  async #receive(link: string) {
    const info: Published = (await this.#host({ method: "receive_info", link })).response;
    if (!hex.test(info.version_id) || !hex.test(info.share_id) || new URL(link).hash !== "#" + info.share_id ||
        !hex.test(info.digest) || !hex.test(info.archive_sha256) || !namePattern.test(info.name) ||
        info.chunk_size !== 128 * 1024 || !Number.isSafeInteger(info.archive_size) ||
        info.archive_size <= 0 || info.archive_size > 40 * 1024 * 1024) throw Error("技能分享版本无法核对。");
    const archive = Buffer.alloc(info.archive_size);
    for (let part = 0, offset = 0; offset < archive.length; part++, offset += info.chunk_size) {
      const { response } = await this.#host({ method: "receive_part", link, part, version_id: info.version_id });
      const size = Math.min(info.chunk_size, archive.length - offset);
      if (response.part !== part || typeof response.data !== "string" || response.data.length !== Math.ceil(size / 3) * 4) {
        throw Error("技能包分段无法核对。");
      }
      const bytes = Buffer.from(response.data, "base64");
      if (bytes.length !== size || hash(bytes) !== response.sha256) throw Error("技能包分段摘要不一致。");
      bytes.copy(archive, offset);
    }
    if (hash(archive) !== info.archive_sha256) throw Error("技能包摘要不一致。");
    const entries = await readSkillShareArchive(archive);
    const manifest = entries.shift();
    if (!manifest || manifest.path !== manifestName || manifest.executable || manifest.bytes.length > 1024 * 1024) {
      throw Error("技能包缺少文件清单。");
    }
    const data = JSON.parse(decoder.decode(manifest.bytes));
    const { name, description, skills } = data;
    if (data.schema_version !== 1 || name !== info.name || description !== info.description || data.digest !== info.digest ||
        !Array.isArray(skills) || skills.length === 0 || skills.length > 512 ||
        hash(JSON.stringify({ name, description, skills })) !== info.digest) throw Error("技能包清单摘要不一致。");
    const remaining = new Map(entries.map(entry => [entry.path, entry]));
    const files: Review["files"] = new Map(), names = new Set<string>();
    let total = 0;
    for (const skill of skills) {
      if (!skill || typeof skill.name !== "string" || !namePattern.test(skill.name) || reserved.test(skill.name) ||
          names.has(skill.name) || typeof skill.description !== "string" || !Array.isArray(skill.files) ||
          typeof skill.sha256 !== "string" || !hex.test(skill.sha256) || !skill.files.length || skill.files.length > 512 ||
          !skill.files.some((file: SkillShareFile) => file?.path === "SKILL.md") ||
          hash(JSON.stringify(skill.files.map(({ path, executable, classification, identity_sha256 }: SkillShareFile) =>
            ({ path, executable, classification, identity_sha256 })))) !== skill.sha256) throw Error("技能文件清单无效。");
      names.add(skill.name);
      for (const file of skill.files as SkillShareFile[]) {
        if (!file || typeof file.path !== "string" || !validPath(file.path)) throw Error("技能文件路径无效。");
        const key = "skills/" + skill.name + "/" + file.path;
        const entry = remaining.get(key);
        if (!entry || entry.executable !== file.executable || entry.bytes.length !== file.size ||
            hash(entry.bytes) !== file.sha256) throw Error("技能文件与分享清单不一致。");
        const text = fileText(entry.bytes), binary = text === null;
        if (file.classification !== (binary ? "binary" : "text") ||
            (binary || file.executable ? file.sha256 : hash(text.replace(/\r\n?/g, "\n"))) !== file.identity_sha256 ||
            (file.path === "SKILL.md" && binary)) throw Error("技能文件身份无法核对。");
        total += entry.bytes.length;
        remaining.delete(key);
        files.set(key, { file, bytes: entry.bytes });
      }
    }
    if (remaining.size || total > 32 * 1024 * 1024) throw Error("技能包含有清单之外的文件或超出容量。");
    for (const name of files.keys()) {
      for (let offset = name.indexOf("/"); offset !== -1; offset = name.indexOf("/", offset + 1)) {
        if (files.has(name.slice(0, offset))) throw Error("技能文件与目录重复。");
      }
    }
    return { link, preview: { ...info, review_id: randomUUID(), skills, total_bytes: total }, files };
  }

  fixed(id: string) {
    const review = this.#reviews.get(id);
    if (!review) throw Error("请重新查看本次收到的技能包。");
    return review;
  }

  async checkCurrent(id: string) {
    const { link, preview } = this.fixed(id);
    const { response } = await this.#host({ method: "receive_info", link });
    if (response.share_id !== preview.share_id || response.version_id !== preview.version_id ||
        response.digest !== preview.digest || response.archive_sha256 !== preview.archive_sha256) {
      throw Error("技能包已有新版本，请重新查看后安装。");
    }
    return this.fixed(id);
  }

  async request(input: Record<string, unknown>) {
    if (input.method === "receive_review") {
      if (typeof input.link !== "string") throw Error("请提供技能分享链接。");
      if (this.#working) throw Error("正在接收技能包。");
      this.#working = true;
      try {
        const reviewed = await this.#receive(input.link);
        this.#reviews.clear();
        this.#reviews.set(reviewed.preview.review_id, reviewed);
        return structuredClone(reviewed.preview);
      } finally { this.#working = false; }
    }
    if (typeof input.review_id !== "string") throw Error("请先查看技能分享。");
    if (input.method === "receive_release") return { released: this.#reviews.delete(input.review_id) };
    const item = this.#reviews.get(input.review_id)?.files.get("skills/" + input.skill + "/" + input.path);
    if (input.method !== "receive_view" || !item) throw Error("技能文件不在当前接收预览。");
    const contents = fileText(item.bytes), offset = input.offset ?? 0;
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || (contents !== null && offset > contents.length) ||
        (contents !== null && /[\uDC00-\uDFFF]/.test(contents[offset] ?? ""))) throw Error("技能文件预览位置无效。");
    let end = Math.min(offset + 32 * 1024, contents?.length ?? 0);
    if (contents !== null && /[\uDC00-\uDFFF]/.test(contents[end] ?? "")) end--;
    return { file: { ...item.file }, text: contents?.slice(offset, end) ?? null, offset,
      next_offset: contents !== null && end < contents.length ? end : null } satisfies SkillShareView;
  }
}
