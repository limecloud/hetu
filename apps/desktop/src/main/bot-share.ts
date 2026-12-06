import { createHash, randomUUID } from "node:crypto";
import { isMap, isScalar, parseDocument, stringify } from "yaml";
import { validSkillName } from "../shared/agent-skills.ts";
import { validBotHomePath } from "../shared/bot-home.ts";
import { readBotShareProject, type ShareProjectSkill } from "./agent/bot-skills.ts";
import type {
  BotShareDocument, BotShareFlag, BotShareKind, BotSharePart, BotSharePreview, BotShareRef, BotShareSelection
} from "../shared/bot-share.ts";

type Source = {
  bot_ref: BotShareRef;
  name: string;
  purpose: string;
  agent: string;
  look_around: { every: string; weekdays_only: boolean; focus: string } | null;
  memory_upkeep: { every: string } | null;
  home: { available_memory: string[]; documents: BotShareDocument[] };
  skills: {
    projects: { source_id: string; root: string; label: string }[];
    sources: { source_id: string; documents: BotShareDocument[]; skipped: number }[];
  };
  tools: { name: string; url: string | null }[];
};
type DocumentGroup = { part: BotSharePart; documents: BotShareDocument[] };
type Candidate = { preview: BotSharePreview; groups: DocumentGroup[]; content: string; expiresAt: number };

const botIdPattern = /^bot_[a-f0-9-]{36}$/;
const uuidPattern = /^[a-f0-9-]{36}$/;
const ttl = 30 * 60 * 1000;
const maxCandidates = 8;
const formatCharacters = /[\p{Cc}\p{Cf}]/gu;
const credential = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|xox[baprs]-|sk-(?:proj-|ant-)?|AKIA)[a-z0-9_-]{8,}|(?:api[_ -]?key|access[_ -]?token|client[_ -]?secret|password|authorization)\s*["']?\s*[:=]\s*["']?[^\s"'<>]{6,}|https?:\/\/[^\s/@]+:[^\s/@]+@/i;
const localReference = /(?:^|[\s("'=`])(?:file:\/\/|~\/|\/(?:Users|home|private|var|tmp|Volumes)\/|[A-Z]:[\\/])|\b(?:localhost|127\.0\.0\.1)\b|https?:\/\/[^/\s]+\.(?:local|internal)(?:[/:\s]|$)/i;
const cleanText = (text: string) => text.replace(/\r\n?/g, "\n")
  .replace(formatCharacters, character => character === "\n" || character === "\t" ? character : " ");

function projectSkill(file: BotShareDocument): { name: string; document: BotShareDocument } | undefined {
  const normalized = cleanText(file.content.replace(/^\uFEFF/, ""));
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!match) return;
  const yaml = parseDocument(match[1], { uniqueKeys: true, merge: false, customTags: [] });
  if (yaml.errors.length || yaml.warnings.length || !isMap(yaml.contents)) return;
  const read = (key: string) => {
    const node = yaml.get(key, true);
    return isScalar(node) && typeof node.value === "string" ? node.value : undefined;
  };
  const name = read("name"), description = read("description");
  if (!name || !validSkillName(name) || !description?.trim()) return;
  const manifest = stringify({ name, description: description.replace(/\s+/g, " ").trim() }, { lineWidth: 0 });
  return { name, document: { path: file.path, content: "---\n" + manifest + "---\n" + normalized.slice(match[0].length) } };
}

function toolAddress(raw: string | null): string | undefined {
  if (!raw) return;
  const url = URL.parse(raw);
  if (!url || url.protocol !== "https:" || url.search || url.hash || url.username || url.password ||
      !/\.[a-z]{2,}$/i.test(url.hostname) || /\.(?:local|internal|test|invalid|localhost|example)$/i.test(url.hostname) ||
      credential.test(raw)) return;
  return url.href;
}

function buildCandidate(source: Source, selection: BotShareSelection, unreadProjects: number, outside: ShareProjectSkill[]): Candidate {
  const groups: DocumentGroup[] = [];
  const excluded_reasons: string[] = [];
  const add = (kind: BotShareKind, id: string, title: string, documents: BotShareDocument[], selected = true, outside = false) => {
    groups.push({ part: { id, kind, title, selected: selected && !selection.excluded.includes(id), ...(outside ? { outside: true } : {}) },
      documents: documents.map(file => ({ ...file, content: cleanText(file.content) })) });
  };
  const identity = [source.name, source.purpose, source.agent].map(cleanText);
  add("identity", "identity", "身份", [{ path: "身份", content: identity.join("\n\n") }]);
  add("soul", "soul", "灵魂", source.home.documents.filter(file => file.path === "SOUL.md"));
  let skipped = 0;
  const skills = [];
  for (const skillSource of source.skills.sources) {
    skipped += skillSource.skipped;
    for (const file of skillSource.documents) {
      if (!/^skills\/[^/]+\/SKILL\.md$/.test(file.path)) continue;
      const projected = projectSkill(file);
      if (!projected) {
        skipped++;
        continue;
      }
      const directory = file.path.slice(0, -"SKILL.md".length);
      const references = skillSource.documents.filter(other => other !== file && other.path.startsWith(directory));
      skills.push({ id: "skill:" + skillSource.source_id + ":" + directory, name: projected.name,
        directory: directory.toLowerCase(), documents: [projected.document, ...references] });
    }
  }
  const seenNames = new Set<string>(), seenDirectories = new Set<string>();
  let conflicts = 0;
  for (const skill of skills) {
    const name = skill.name.toLowerCase();
    if (seenNames.has(name) || seenDirectories.has(skill.directory)) {
      conflicts++;
      continue;
    }
    seenNames.add(name);
    seenDirectories.add(skill.directory);
    add("skills", skill.id, skill.name, skill.documents);
  }
  for (const skill of outside) {
    const name = skill.name.toLowerCase();
    const folder = "skills/" + name + "/";
    if (seenNames.has(name) || seenDirectories.has(folder)) {
      conflicts++;
      continue;
    }
    seenNames.add(name);
    seenDirectories.add(folder);
    const entry = skill.documents.find(file => file.path === "skills/" + skill.name + "/SKILL.md");
    const projected = entry && projectSkill(entry);
    const documents = projected ? [projected.document, ...skill.documents.filter(file => file !== entry)] : [];
    add("skills", skill.id, skill.name, documents, documents.length > 0, true);
  }
  if (skipped) excluded_reasons.push(skipped + " 项技能文件无法作为分享文稿");
  if (conflicts) excluded_reasons.push(conflicts + " 项技能名称或文稿目录重复");
  if (unreadProjects) excluded_reasons.push(unreadProjects + " 个关联项目的技能暂不可读取");
  if (source.look_around) {
    const look = source.look_around;
    add("automations", "look", "巡视", [
      { path: "巡视", content: [look.every, look.weekdays_only ? "仅工作日" : "每天可运行", look.focus].join("\n") }
    ]);
  }
  if (source.memory_upkeep) add("automations", "upkeep", "记忆整理", [{ path: "记忆整理", content: source.memory_upkeep.every }]);
  let unavailableTools = 0;
  for (const tool of source.tools) {
    const url = toolAddress(tool.url);
    if (url) add("tools", "tool:" + tool.name, tool.name, [{ path: tool.name, content: url }]);
    else unavailableTools++;
  }
  if (unavailableTools) excluded_reasons.push(unavailableTools + " 个本机命令或含私密地址的工具");
  for (const path of source.home.available_memory) {
    add("memory", "memory:" + path, path, source.home.documents.filter(file => file.path === path), selection.memory.includes(path));
  }
  add("note", "note", "设置说明", [{ path: "设置说明", content: selection.note.trim() }]);
  const selected = groups.filter(group => group.part.selected);
  const flags = selected.flatMap(({ part, documents }) => documents.flatMap(file =>
    file.content.split("\n").flatMap((line, offset) => {
      const findings: BotShareFlag[] = [];
      if (credential.test(line)) findings.push({ part_id: part.id, path: file.path, line: offset + 1, kind: "credential" });
      if (localReference.test(line)) findings.push({ part_id: part.id, path: file.path, line: offset + 1, kind: "local_reference" });
      return findings;
    })
  ));
  const content = JSON.stringify({ version: 1, identity, parts: selected.map(({ part, documents }) => ({
    kind: part.kind, title: part.title, documents
  })) });
  const preview = {
    bot_id: source.bot_ref.bot_id,
    candidate_id: randomUUID(),
    sha256: createHash("sha256").update(content).digest("hex"),
    parts: groups.map(group => group.part),
    excluded_reasons,
    flags
  };
  return { preview, groups, content, expiresAt: Date.now() + ttl };
}

export class BotShares {
  #candidates = new Map<string, Candidate>();

  constructor(private readonly read: (input: Record<string, unknown>) => Promise<Source>,
    private readonly projects: () => { root: string }[] = () => []) {}

  reviewed(botId: string, candidateId: string, digest: string) {
    const candidate = this.#candidates.get(botId);
    if (!candidate || candidate.preview.candidate_id !== candidateId ||
        candidate.preview.sha256 !== digest || candidate.expiresAt <= Date.now()) {
      throw Error("分享内容已变化，请重新准备预览。");
    }
    if (candidate.preview.flags.some(flag => flag.kind === "credential")) {
      throw Error("请先从分享内容中移除疑似凭据。");
    }
    if (Buffer.byteLength(candidate.content) > 240 * 1024) {
      throw Error("分享内容超过发布预算，请缩小选择范围。");
    }
    return { content: candidate.content,
      outside: candidate.preview.parts.filter(part => part.selected && part.outside).map(part => part.id) };
  }

  async request(input: Record<string, unknown>): Promise<unknown> {
    if (input.method === "share_prepare") {
      const reference = input.expected_ref as BotShareRef | undefined;
      const selection = input.selection as BotShareSelection | undefined;
      if (Object.keys(input).length !== 3 || !reference || !botIdPattern.test(reference.bot_id) ||
          !selection || Object.keys(selection).some(key => !["memory", "excluded", "note", "outside"].includes(key)) || !Array.isArray(selection.memory) ||
          !selection.memory.every(path => typeof path === "string" && path !== "SOUL.md" && validBotHomePath(path)) ||
          !Array.isArray(selection.excluded) || selection.excluded.length > 4096 ||
          !selection.excluded.every(id => typeof id === "string" && id.length <= 360 && /^(?:skill:|tool:|look$|upkeep$)/.test(id)) ||
          typeof selection.note !== "string" || selection.note.length > 4000 ||
          (selection.outside !== undefined && (!Array.isArray(selection.outside) || selection.outside.length > 256 ||
            !selection.outside.every(id => typeof id === "string" && /^outside:[a-f0-9]{64}$/.test(id))))) throw Error("分享预览需要确切 Bot 与内容选择。");
      if (selection.memory.length > 33 || new Set(selection.memory).size !== selection.memory.length) {
        throw Error("分享预览需要唯一的记忆文稿。");
      }
      const source = await this.read({ method: "share_source", expected_ref: reference, memory: selection.memory });
      const registered = new Set(this.projects().map(project => project.root));
      const outside: ShareProjectSkill[] = [], optIn = new Set(selection.outside ?? []);
      let remaining = 768 * 1024, unreadProjects = 0;
      for (const project of source.skills.projects ?? []) {
        if (!registered.has(project.root)) { unreadProjects++; continue; }
        try {
          const result = await readBotShareProject(project.root, remaining, optIn);
          remaining -= result.total;
          source.skills.sources.push({ source_id: project.source_id, documents: result.documents, skipped: result.skipped });
          outside.push(...result.outside);
        } catch {
          unreadProjects++;
        }
      }
      const candidate = buildCandidate(source, selection, unreadProjects, outside);
      for (const [botId, prior] of this.#candidates) {
        if (prior.expiresAt <= Date.now()) this.#candidates.delete(botId);
      }
      if (!this.#candidates.has(reference.bot_id) && this.#candidates.size >= maxCandidates) throw Error("请先关闭其他分享预览。");
      this.#candidates.set(reference.bot_id, candidate);
      return candidate.preview;
    }
    const { bot_id, candidate_id, part_id } = input;
    if (typeof bot_id !== "string" || !botIdPattern.test(bot_id) || typeof candidate_id !== "string" ||
        !uuidPattern.test(candidate_id)) throw Error("请提供原 Bot 分享候选。");
    const candidate = this.#candidates.get(bot_id);
    const matches = candidate?.preview.candidate_id === candidate_id;
    if (input.method === "share_release" && Object.keys(input).length === 3) {
      if (matches) this.#candidates.delete(bot_id);
      return { released: !!matches };
    }
    if (input.method !== "share_view" || Object.keys(input).length !== 4 || typeof part_id !== "string") {
      throw Error("请选择分享候选中的确切内容。");
    }
    if (!matches || !candidate || candidate.expiresAt <= Date.now()) throw Error("分享预览已失效，请重新准备。");
    const group = candidate.groups.find(group => group.part.id === part_id);
    if (!group) throw Error("此候选没有该分享内容。");
    return { part: group.part, documents: group.documents };
  }
}
