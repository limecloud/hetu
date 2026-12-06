import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { externalProvider } from "../shared/external-ai.ts";
import { externalDirectoryPath } from "./agent/external-storage-paths.ts";

const roots: readonly { id: string; personal: string; project?: string; homeEnv?: string; overrideRelative?: string;
  projectEnv?: string }[] = [
  { id: "claude-code", personal: ".claude", project: ".claude", homeEnv: "CLAUDE_CONFIG_DIR" },
  { id: "cursor", personal: ".cursor" },
  { id: "droid", personal: ".factory", project: ".factory", homeEnv: "FACTORY_HOME_OVERRIDE", overrideRelative: ".factory" },
  { id: "continue", personal: ".continue", project: ".continue" },
  { id: "trae", personal: ".trae-cn", project: ".trae" },
  { id: "grok", personal: ".grok", project: ".grok", homeEnv: "GROK_HOME" },
  { id: "aug", personal: ".augment", project: ".augment" },
  { id: "zcode", personal: ".zcode" },
  { id: "codebuddy", personal: ".codebuddy", project: ".codebuddy", homeEnv: "CODEBUDDY_CONFIG_DIR",
    projectEnv: "CODEBUDDY_PROJECT_CONFIG_DIR" },
  { id: "kiro", personal: ".kiro", project: ".kiro", homeEnv: "KIRO_HOME" },
  { id: "antigravity", personal: ".gemini/config" },
  { id: "openclaude", personal: ".openclaude", project: ".openclaude", homeEnv: "OPENCLAUDE_CONFIG_DIR" },
];

export type SkillProviderEnvironment = { available: ReadonlySet<string>; env: NodeJS.ProcessEnv };

export function skillProviderChoices(personal: boolean, available: ReadonlySet<string>) {
  return roots.filter(row => (personal || row.project) && available.has(row.id))
    .map(row => ({ id: row.id, label: externalProvider(row.id).label }));
}

export async function skillProviderRoot(id: string, base: string, personal: boolean, environment: SkillProviderEnvironment) {
  const rule = roots.find(row => row.id === id);
  const relative = personal ? rule?.personal : rule?.project;
  if (!relative || !environment.available.has(id)) throw Error("所选引擎的技能目录不可用。");
  const label = externalProvider(id).label;
  const homeOverride = personal && rule?.homeEnv ? environment.env[rule.homeEnv]?.trim() : undefined;
  const projectOverride = !personal && rule?.projectEnv ? environment.env[rule.projectEnv]?.trim() : undefined;
  const requested = homeOverride ? externalDirectoryPath(homeOverride) :
    projectOverride ? externalDirectoryPath(path.resolve(base, projectOverride)) : path.join(base, relative);
  const withinProject = path.relative(base, requested);
  if (projectOverride && (path.isAbsolute(withinProject) ||
      withinProject === ".." || withinProject.startsWith(".." + path.sep))) {
    throw Error(label + " 技能配置位置须在所选项目内。");
  }
  const parent = homeOverride ? path.dirname(requested) : base;
  let current = homeOverride ? await realpath(parent) : parent;
  for (const segment of path.relative(parent, requested).split(path.sep)) {
    current = path.join(current, segment);
    const stat = await lstat(current).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!stat) continue;
    if (homeOverride) current = await realpath(current);
    if (!(homeOverride ? await lstat(current) : stat).isDirectory()) throw Error(label + " 技能配置位置含有链接或不是目录。");
  }
  if (homeOverride) {
    const toHome = path.relative(current, base);
    const containsHome = toHome && !path.isAbsolute(toHome) && toHome !== ".." && !toHome.startsWith(".." + path.sep);
    if (containsHome || (!toHome && !rule?.overrideRelative)) {
      throw Error(label + " 技能配置位置不能使用用户主目录或其父目录。");
    }
    if (rule?.overrideRelative) {
      current = path.join(current, rule.overrideRelative);
      const stat = await lstat(current).catch(error => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (stat && !stat.isDirectory()) throw Error(label + " 技能配置位置含有链接或不是目录。");
    }
  }
  return { id, label, directory: path.join(current, "skills") };
}
