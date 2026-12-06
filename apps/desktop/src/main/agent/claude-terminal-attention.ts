import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";

type HookName = typeof hookNames[number];
const hookNames = ["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PermissionRequest",
  "PostToolUse", "PostToolUseFailure", "PostToolBatch", "Elicitation", "ElicitationResult", "Stop", "StopFailure",
  "SubagentStart", "SubagentStop", "TeammateIdle"] as const;
const childEvents = new Set<HookName>(["SubagentStart", "SubagentStop", "TeammateIdle", "PreToolUse", "PermissionRequest", "PostToolUse",
  "PostToolUseFailure", "PostToolBatch", "Elicitation", "ElicitationResult", "StopFailure"]);
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const toolId = /^[a-zA-Z0-9_-]{1,128}$/;
const teammateName = (agent: string) => /^a([a-zA-Z0-9_-]+)-[a-f0-9]+$/i.exec(agent)?.[1];
const hexDigest = /^[a-f0-9]{64}$/;
const journalBudget = 128 * 1024;
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export type ClaudeTerminalLaunch = { nonce: string; thread: string; source: "startup" | "resume" };
type Signal = { type: HookName; session: string; at: number; prompt?: string; tool?: string; tools?: string[]; digest?: string;
  source?: string; request?: string; interrupted?: true; dialog?: string; unidentifiedDialog?: true; agent?: string;
  teammateLaunch?: { id: string; description: string }; teammates?: { id: string; description: string }[];
  stoppedTeammateTask?: string };
type TeammateTask = NonNullable<Signal["teammateLaunch"]>;
const descriptionDigest = (description: string) => createHash("sha256").update(description.trim()).digest("hex");
const validTeammateTask = (task: TeammateTask | undefined) => !!task && typeof task.id === "string" && toolId.test(task.id) &&
  typeof task.description === "string" && hexDigest.test(task.description);

export function validClaudeTerminalLaunch(value: unknown): value is ClaudeTerminalLaunch {
  const launch = value as ClaudeTerminalLaunch | undefined;
  return !!launch && typeof launch.nonce === "string" && uuid.test(launch.nonce) &&
    typeof launch.thread === "string" && uuid.test(launch.thread) && ["startup", "resume"].includes(launch.source);
}

const journalPath = (cwd: string, nonce: string) => path.join(cwd, ".claude", ".hetu-terminal-" + nonce + ".jsonl");

export async function claudeTerminalAttentionArgs(cwd: string, node: string, worker: string, launch: ClaudeTerminalLaunch) {
  const command = [node, worker, "--claude-terminal-hook", await realpath(cwd), JSON.stringify(launch)].map(quote).join(" ");
  const hooks = Object.fromEntries(hookNames.map(event => [event, [{ hooks: [{ type: "command", command }] }]]));
  return [launch.source === "resume" ? "--resume" : "--session-id", launch.thread, "--settings", JSON.stringify({ hooks })];
}

function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (!value || typeof value !== "object") return value;
  const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right, "en"));
  return entries.map(([key, child]) => [key, sorted(child)]);
}

/** 原生钩子只保存定位信息，权限输入摘要用于配对同一工具。 */
export async function runClaudeTerminalAttentionHook() {
  const [cwd, serialized] = process.argv.slice(3);
  const launch: unknown = JSON.parse(serialized ?? "null");
  if (!cwd || !path.isAbsolute(cwd) || !validClaudeTerminalLaunch(launch)) return;
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of process.stdin) {
    length += chunk.length;
    if (length > 256 * 1024) return;
    chunks.push(chunk);
  }
  const event = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const { hook_event_name: type, session_id: session, prompt_id: prompt, tool_use_id: tool, agent_id: agent } = event ?? {};
  if (!hookNames.includes(type) || typeof session !== "string" || !uuid.test(session) ||
      typeof event.cwd !== "string" || await realpath(event.cwd) !== cwd) return;
  if (agent !== undefined && (typeof agent !== "string" || !toolId.test(agent) || !childEvents.has(type))) return;
  if ((type === "SubagentStart" || type === "SubagentStop" || type === "TeammateIdle") && agent === undefined) return;
  if (type === "TeammateIdle" && (typeof event.teammate_name !== "string" || teammateName(agent) !== event.teammate_name)) return;
  const dialog = type === "Elicitation" || type === "ElicitationResult";
  if (type !== "SessionStart" && type !== "SessionEnd" && !dialog && (typeof prompt !== "string" || !uuid.test(prompt))) return;
  if (type === "SessionStart" && !(event.source === "clear" || event.source === launch.source && launch.thread === session)) return;
  const value: Signal = {
    type, session, at: Date.now(),
    ...(typeof prompt === "string" && uuid.test(prompt) ? { prompt } : {}),
    ...(typeof tool === "string" && toolId.test(tool) ? { tool } : {}),
    ...(agent === undefined ? {} : { agent }),
    ...(type === "SessionStart" ? { source: event.source } : {}),
    ...(type === "PermissionRequest" || type === "Elicitation" ? { request: randomUUID() } : {}),
    ...(type === "Stop" && event.is_interrupt === true ? { interrupted: true } : {}),
  };
  if (dialog) {
    const { mcp_server_name: server, elicitation_id: id, mode, action } = event;
    if (typeof server !== "string" || !server || server.length > 256 ||
        !["form", "url"].includes(mode) || type === "ElicitationResult" && !["accept", "decline", "cancel"].includes(action)) return;
    if (id !== undefined && (typeof id !== "string" || !id || id.length > 256)) return;
    const scope = id === undefined ? [server, mode, value.prompt] : [server, id];
    if (agent !== undefined) scope.unshift(agent);
    value.dialog = createHash("sha256").update(JSON.stringify(scope)).digest("hex");
    if (id === undefined) value.unidentifiedDialog = true;
  }
  if (["PreToolUse", "PermissionRequest", "PostToolUse", "PostToolUseFailure"].includes(type) &&
      typeof event.tool_name === "string" && event.tool_input && typeof event.tool_input === "object")
    value.digest = createHash("sha256").update(JSON.stringify([event.tool_name, sorted(event.tool_input)])).digest("hex");
  if (["PreToolUse", "PermissionRequest", "PostToolUse", "PostToolUseFailure"].includes(type) && !value.digest) return;
  if (type === "UserPromptSubmit" && typeof event.prompt === "string")
    value.digest = createHash("sha256").update(event.prompt).digest("hex");
  if (type === "PostToolBatch" && Array.isArray(event.tool_calls)) {
    value.tools = event.tool_calls.flatMap((call: {tool_use_id?: unknown}) =>
      typeof call?.tool_use_id === "string" && toolId.test(call.tool_use_id) ? [call.tool_use_id] : []).slice(0, 64);
  }
  if (type === "PostToolUse" && agent === undefined && event.tool_name === "Agent") {
    const result = event.tool_response;
    const description = event.tool_input?.description;
    if (result?.status === "teammate_spawned" && typeof result.agentId === "string" && toolId.test(result.agentId) &&
        teammateName(result.agentId) && typeof description === "string" && description.trim())
      value.teammateLaunch = { id: result.agentId, description: descriptionDigest(description) };
  }
  if (type === "PostToolUse" && agent === undefined && event.tool_name === "TaskStop") {
    const result = event.tool_response;
    if (result?.task_type === "in_process_teammate" && typeof result.task_id === "string" && toolId.test(result.task_id))
      value.stoppedTeammateTask = result.task_id;
  }
  if (type === "Stop" && Array.isArray(event.background_tasks) && event.background_tasks.length <= 64 &&
      event.background_tasks.every((task: any) => typeof task?.type === "string")) {
    const tasks = event.background_tasks.filter((task: any) => task.type === "teammate");
    if (tasks.every((task: any) => typeof task.id === "string" && toolId.test(task.id) &&
        typeof task.description === "string" && task.description.trim()))
      value.teammates = tasks.map((task: any) => ({ id: task.id, description: descriptionDigest(task.description) }));
  }
  const file = journalPath(cwd, launch.nonce);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const journal = await open(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const metadata = await journal.stat();
    if (!metadata.isFile() || metadata.nlink !== 1) return;
    await journal.write(JSON.stringify(value) + "\n");
  } finally { await journal.close(); }
}

type Request = { id: string; firstSeen: number; tool?: string; digest: string; agent?: string };
export type ClaudeTerminalJournal = {
  thread: string;
  firstPrompt?: { id: string; digest?: string };
  active?: { id: string };
  childPrompt?: string;
  childFinishes: Map<string, number>;
  idleTeammates: Map<string, Map<string, number>>;
  stopped: string[];
  ended: boolean;
  endedWithoutPrompt: boolean;
  results: { id: string; outcome: "failed"; finished: number }[];
  requests: Request[];
  dialogs: { id: string; firstSeen: number; prompt?: string; agent?: string }[];
};

function readSignal(line: string): Signal | undefined {
  const row = JSON.parse(line) as Signal;
  if (!row || !hookNames.includes(row.type) || typeof row.session !== "string" || !uuid.test(row.session) ||
      !Number.isSafeInteger(row.at) || row.at <= 0 ||
      row.prompt !== undefined && (typeof row.prompt !== "string" || !uuid.test(row.prompt)) ||
      row.agent !== undefined && (typeof row.agent !== "string" || !toolId.test(row.agent) || !childEvents.has(row.type)) ||
      (row.type === "SubagentStart" || row.type === "SubagentStop" || row.type === "TeammateIdle") && !row.agent ||
      row.tool !== undefined && (typeof row.tool !== "string" || !toolId.test(row.tool)) ||
      row.tools !== undefined && (!Array.isArray(row.tools) || row.tools.length > 64 ||
        !row.tools.every(id => typeof id === "string" && toolId.test(id))) ||
      row.digest !== undefined && (typeof row.digest !== "string" || !hexDigest.test(row.digest)) ||
      row.dialog !== undefined && (typeof row.dialog !== "string" || !hexDigest.test(row.dialog)) ||
      row.teammateLaunch !== undefined && (row.type !== "PostToolUse" || row.agent !== undefined || !validTeammateTask(row.teammateLaunch)) ||
      row.stoppedTeammateTask !== undefined && (row.type !== "PostToolUse" || row.agent !== undefined ||
        typeof row.stoppedTeammateTask !== "string" || !toolId.test(row.stoppedTeammateTask)) ||
      row.teammates !== undefined && (row.type !== "Stop" || !Array.isArray(row.teammates) ||
        row.teammates.length > 64 || !row.teammates.every(validTeammateTask)) ||
      row.unidentifiedDialog !== undefined && row.unidentifiedDialog !== true ||
      row.request !== undefined && (typeof row.request !== "string" || !uuid.test(row.request))) return;
  return row;
}

export async function readClaudeTerminalJournal(cwd: string, launch: ClaudeTerminalLaunch, checkedThread?: string): Promise<ClaudeTerminalJournal | undefined> {
  const journal = await open(journalPath(cwd, launch.nonce), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    .catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!journal) return;
  let lines: string[];
  let originalStart: Signal | undefined;
  let entireJournal = false;
  try {
    const metadata = await journal.stat();
    if (!metadata.isFile() || metadata.nlink !== 1) return;
    const begin = Math.max(0, metadata.size - journalBudget);
    entireJournal = begin === 0;
    const buffer = Buffer.alloc(metadata.size - begin);
    const { bytesRead } = await journal.read(buffer, 0, buffer.length, begin);
    lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
    lines.pop();
    if (begin) {
      lines.shift();
      const first = Buffer.alloc(1024);
      const { bytesRead } = await journal.read(first, 0, first.length, 0);
      const firstLine = first.subarray(0, bytesRead).toString("utf8").split("\n", 1)[0];
      if (firstLine) {
        try { originalStart = readSignal(firstLine); } catch { return; }
      }
    }
  } finally { await journal.close(); }
  let thread = checkedThread ?? launch.thread;
  let active: ClaudeTerminalJournal["active"];
  let confirmed = originalStart?.type === "SessionStart" && originalStart.session === launch.thread &&
    originalStart.source === launch.source;
  const results: ClaudeTerminalJournal["results"] = [];
  const stopped = new Set<string>();
  const submitted = new Set<string>();
  let ended = false;
  let hadPrompt = false;
  let firstPrompt: ClaudeTerminalJournal["firstPrompt"];
  const prepared = new Map<string | undefined, Map<string, Set<string>>>();
  const requests = new Map<string, Request>();
  const dialogs = new Map<string, ClaudeTerminalJournal["dialogs"][number] & { count: number }>();
  const children = new Map<string, { prompt: string; running: boolean }>();
  const childFinishes = new Map<string, number>();
  const idleTeammates = new Map<string, Map<string, number>>();
  const teammateLaunches = new Map<string, { prompt: string; description: string }>();
  const teammateTasks = new Map<string, string>();
  const cancelled = new Set<string>();
  const releaseRequests = (agent?: string) => {
    prepared.delete(agent);
    for (const [id, request] of requests) if (request.agent === agent) requests.delete(id);
  };
  const releaseChild = (agent: string) => {
    releaseRequests(agent);
    for (const [id, dialog] of dialogs) if (dialog.agent === agent) dialogs.delete(id);
  };
  const retireTeammate = (agent: string) => {
    const child = children.get(agent);
    if (child?.running) {
      cancelled.add(child.prompt);
      stopped.delete(child.prompt);
      if (active?.id === child.prompt) active = undefined;
    }
    releaseChild(agent);
    children.delete(agent);
    teammateTasks.delete(agent);
    teammateLaunches.delete(agent);
  };
  const clearSession = () => {
    active = undefined;
    prepared.clear();
    requests.clear();
    dialogs.clear();
    children.clear();
    teammateLaunches.clear();
    teammateTasks.clear();
    cancelled.clear();
  };
  for (const line of lines) {
    let signal: Signal | undefined;
    try { signal = readSignal(line); } catch { continue; }
    if (!signal) continue;
    if (signal.type === "SessionStart" && (confirmed && signal.source === "clear" ||
        signal.source === launch.source && signal.session === launch.thread)) {
      thread = signal.session;
      confirmed = true;
      results.length = 0;
      stopped.clear();
      submitted.clear();
      childFinishes.clear();
      idleTeammates.clear();
      ended = false;
      hadPrompt = false;
      firstPrompt = undefined;
      clearSession();
      continue;
    }
    if (!confirmed || signal.session !== thread) continue;
    if (signal.type === "SessionEnd") {
      ended = true;
      // 关闭时未取得子代理终态的轮次不能被提升为完成。
      for (const child of children.values()) if (child.running) stopped.delete(child.prompt);
      clearSession();
      continue;
    }
    if (ended) continue;
    if (signal.agent) {
      const child = children.get(signal.agent);
      const name = teammateName(signal.agent);
      // 命名队友的 Stop hook 可以继续本轮，空闲由队友自己的 TeammateIdle 提出。
      if (signal.type === "SubagentStop" && name) continue;
      if (signal.type === "SubagentStop" || signal.type === "StopFailure" || signal.type === "TeammateIdle") {
        if (!child || signal.prompt !== child.prompt) continue;
        if (signal.type === "TeammateIdle" && name) {
          const idle = idleTeammates.get(child.prompt) ?? new Map<string, number>();
          idle.set(name, signal.at);
          idleTeammates.set(child.prompt, idle);
        }
        child.running = false;
        childFinishes.set(child.prompt, Math.max(childFinishes.get(child.prompt) ?? 0, signal.at));
        releaseChild(signal.agent);
        continue;
      }
      if (signal.type === "SubagentStart") {
        if (signal.prompt && submitted.has(signal.prompt)) {
          children.set(signal.agent, { prompt: signal.prompt, running: true });
          if (name) idleTeammates.get(signal.prompt)?.delete(name);
        }
        continue;
      }
      if (!child || signal.prompt !== child.prompt) continue;
      if (["PreToolUse", "PermissionRequest", "Elicitation"].includes(signal.type)) {
        child.running = true;
        if (name) idleTeammates.get(child.prompt)?.delete(name);
      }
    }
    if (signal.dialog) {
      const current = dialogs.get(signal.dialog);
      if (signal.type === "Elicitation" && signal.request) {
        if (!current) dialogs.set(signal.dialog, { id: signal.request, firstSeen: signal.at, prompt: signal.prompt, agent: signal.agent, count: 1 });
        else if (signal.unidentifiedDialog) current.count++;
      } else if (signal.type === "ElicitationResult" && current && --current.count === 0) {
        dialogs.delete(signal.dialog);
      }
      continue;
    }
    if (!signal.prompt) continue;
    if (signal.type === "UserPromptSubmit") {
      if (!hadPrompt) firstPrompt = { id: signal.prompt, digest: signal.digest };
      hadPrompt = true;
      submitted.add(signal.prompt);
      if (submitted.size > 32) submitted.delete(submitted.values().next().value!);
      if (active?.id !== signal.prompt) {
        releaseRequests();
        active = { id: signal.prompt };
      }
      continue;
    }
    if (!signal.agent && !submitted.has(signal.prompt)) continue;
    if (signal.teammateLaunch)
      teammateLaunches.set(signal.teammateLaunch.id, { prompt: signal.prompt, description: signal.teammateLaunch.description });
    if (signal.stoppedTeammateTask) {
      const agent = [...teammateTasks].find(([, id]) => id === signal.stoppedTeammateTask)?.[0];
      if (agent) retireTeammate(agent);
    }
    if (signal.type === "StopFailure" || signal.interrupted === true) {
      for (const [key, dialog] of dialogs) if (!dialog.agent && dialog.prompt === signal.prompt) dialogs.delete(key);
      if (signal.type === "StopFailure") results.push({ id: signal.prompt, outcome: "failed", finished: signal.at });
      stopped.delete(signal.prompt);
      if (active?.id === signal.prompt) {
        releaseRequests();
        active = undefined;
      }
      continue;
    }
    if (signal.type === "Stop") {
      if (signal.teammates) {
        const present = new Set(signal.teammates.map(task => task.id));
        const claimed = new Set(teammateTasks.values());
        for (const [agent, spawn] of teammateLaunches) {
          if (spawn.prompt !== signal.prompt || teammateTasks.has(agent)) continue;
          const matches = signal.teammates.filter(task => task.description === spawn.description && !claimed.has(task.id));
          const owners = [...teammateLaunches.values()].filter(row => row.description === spawn.description);
          if (matches.length !== 1 || owners.length !== 1) continue;
          teammateTasks.set(agent, matches[0].id);
          claimed.add(matches[0].id);
        }
        for (const [agent, id] of teammateTasks) if (!present.has(id)) retireTeammate(agent);
      }
      if (!cancelled.has(signal.prompt)) stopped.add(signal.prompt);
      if (stopped.size > 16) stopped.delete(stopped.values().next().value!);
      if (active?.id === signal.prompt) releaseRequests();
      continue;
    }
    if (!signal.agent && active?.id !== signal.prompt) {
      if (signal.type !== "PermissionRequest") continue;
      releaseRequests();
      active = {id: signal.prompt};
    }
    if (signal.type === "PostToolBatch") {
      const tools = new Set(signal.tools);
      for (const [id, request] of requests)
        if (request.agent === signal.agent && request.tool && tools.has(request.tool)) requests.delete(id);
      for (const matches of prepared.get(signal.agent)?.values() ?? [])
        for (const tool of tools) matches.delete(tool);
      continue;
    }
    if (!signal.digest) continue;
    const ownerTools = prepared.get(signal.agent) ?? new Map<string, Set<string>>();
    if (signal.type === "PreToolUse" && signal.tool) {
      const tools = ownerTools.get(signal.digest) ?? new Set<string>();
      tools.add(signal.tool);
      ownerTools.set(signal.digest, tools);
      prepared.set(signal.agent, ownerTools);
    } else if (signal.type === "PermissionRequest" && signal.request) {
      const matching = ownerTools.get(signal.digest);
      const tool = matching?.size === 1 ? matching.values().next().value : undefined;
      requests.set(signal.request, { id: signal.request, firstSeen: signal.at, digest: signal.digest, tool, agent: signal.agent });
    } else if (signal.type === "PostToolUse" || signal.type === "PostToolUseFailure") {
      for (const [id, request] of requests)
        if (request.agent === signal.agent && (request.tool ? request.tool === signal.tool : request.digest === signal.digest))
          requests.delete(id);
      if (signal.tool) ownerTools.get(signal.digest)?.delete(signal.tool);
    }
  }
  const childPrompts = new Set([...children.values()].filter(child => child.running).map(child => child.prompt));
  if (confirmed) return { thread, firstPrompt: entireJournal ? firstPrompt : undefined,
    active, childPrompt: childPrompts.values().next().value, childFinishes, idleTeammates, ended,
    stopped: [...stopped].filter(prompt => !childPrompts.has(prompt)), endedWithoutPrompt: entireJournal && ended && !hadPrompt,
    results: results.slice(-16), requests: [...requests.values()].slice(0, 16),
    dialogs: [...dialogs.values()].slice(0, 16) };
}
