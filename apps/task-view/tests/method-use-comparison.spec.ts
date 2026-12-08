import {test, expect} from "@playwright/test";
import {mkdir, mkdtemp, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {fixtureBinary, machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {AppServer} from "../../desktop/src/main/rpc.ts";
import {navigate} from "../../desktop/tests/navigation.ts";
import {openWorkbenchHost} from "./workbench-host.ts";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";

for (const surface of ["stdio", "codex"] as const) test(`${surface} 作者对照独立作品的方法应用并按固定凭据交接固化`, async ({page}) => {
  test.skip(surface === "codex" && !process.env.HETU_ACCEPT_CODEX_BINARY, "需指定官方 Codex CLI");
  test.setTimeout(240000);
  const directory = await mkdtemp(path.join(tmpdir(), "hetu-method-comparison-"));
  const profile = path.join(directory, "profile");
  const collaboration = path.join(directory, "collaboration");
  const source = path.join(directory, "source");
  const target = path.join(directory, "target");
  function fixture(workspace: string) {
    const result = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  }
  const first = fixture(source);
  const second = fixture(target);
  const novel = first.novel;
  const drama = second.drama;
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [
    {path: source, workspace_id: novel.workspace_id, works: [{work_ref: novel, title: "航标小说"}]},
    {path: target, workspace_id: drama.workspace_id, works: [{work_ref: drama, title: "航标剧本"}]},
  ]}));
  const workbenchEnvironment = {HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
    HETU_LOCAL_SETTINGS_DIR: path.join(profile, "LocalSettings"), HETU_COLLABORATION_DIR: collaboration,
    HETU_PLUGIN_NODE: process.env.HETU_PACKAGED_APP ? machineBinary("node") : process.execPath};
  const env = {...process.env, ...workbenchEnvironment};
  const method = {runtime: "rhai-1.27.0/1", source: `
    let document = state.documents[0];
    #{documents: [#{document_ref: document.document_ref, patches: [#{
      byte_start: 0, byte_end: utf8_len(parameters.quote), quote: parameters.quote, replacement: parameters.replacement
    }]}]}
  `};
  async function record(workspace: string, work_ref: object, goal: string, quote: string, replacement: string,
    variant?: {method: typeof method; title: string}) {
    const server = await AppServer.open(machineBinary("hetu-app-server"), workspace);
    try {
      async function call(action: string, input: object) {
        const reply = await server.request("workspace/request", {action: "hetu." + action, contract_revision: "1", input});
        expect(reply.status, reply.error?.message).toBe("succeeded");
        return reply.data;
      }
      const {documents} = await call("documents.list", {work_ref});
      const {baseline} = await call("work_changes.baseline", {work_ref, selection: {document_ids: [documents[0].document_id]}});
      const transform = {work_ref, baseline, method: variant?.method ?? method, parameters: {quote, replacement}};
      const trial = await call("work_changes.transform", transform);
      const preview_sha256 = trial.preview.preview_sha256;
      const retain = variant ? {retain_method_title: variant.title}
        : workspace === source ? {retain_method_title: "替换开篇标记"} : {};
      const run = variant ? "method-review-variant" : "method-review";
      const trialInput = {work_ref, transform, outcome: "trial", goal, preview_sha256,
        operation_key: run + "-trial", ...retain};
      const savedTrial = await call("work_changes.methods.record_use", trialInput);
      const {change_ref} = await call("work_changes.apply", {...trial.change_input, preview_sha256, operation_key: run + "-apply"});
      expect(await call("work_changes.methods.record_use", trialInput)).toEqual(savedTrial);
      const application = {work_ref, outcome: "applied", trial_ref: savedTrial.use_ref, change_ref};
      const receipt = await call("work_changes.methods.record_use", {...application, operation_key: run + "-applied"});
      await call("work_changes.methods.record_use", {...application, note: "同一次应用的复核记录", operation_key: run + "-duplicate"});
      if (!variant && workspace === source) {
        const {revision, sha256, novel: current} = await call("novels.get", {});
        await call("novels.update", {expected: {revision, sha256}, metadata: {...current.metadata, title: "航标小说"},
          operation_key: "method-comparison-name"});
      } else if (!variant) {
        const {project, sha256} = await call("drama.projects.get", {project_id: drama.object_id});
        await call("drama.projects.update", {project_ref: {project_id: project.project_id, revision: project.revision, sha256},
          title: "航标剧本", description: project.description, archived: project.archived, operation_key: "method-comparison-name"});
      }
      return {method_sha256: trial.execution.method_sha256, use_ref: receipt.use_ref, change_ref,
        trial_ref: savedTrial.use_ref, retained: receipt.record.evidence.retained_method};
    } finally {await server.close();}
  }
  const sourceUse = await record(source, novel, "统一开篇地名", "灯塔", "航标");
  const targetUse = await record(target, drama, "统一场次地名", "INT.", "EXT.");
  const alternativeUse = await record(target, drama, "统一场次地名", "EXT.", "INT.", {
    title: "校验前缀后替换",
    method: {...method, source: method.source.replace(
      "let document = state.documents[0];",
      'let document = state.documents[0]; if !document.content.starts_with(parameters.quote) {throw "原句不在开篇";}',
    )},
  });
  expect(sourceUse.method_sha256).toBe(targetUse.method_sha256);
  expect(alternativeUse.method_sha256).not.toBe(targetUse.method_sha256);
  const compareInput = {work_ref: novel, comparison_work_refs: [drama],
    goals: ["统一开篇地名", "统一场次地名"], group_by_method: true, include_evidence: true};
  function callMachine(action: string, input: object) {
    const result = spawnSync(machineBinary("hetu"), ["--client", "codex", "--collaboration-dir", collaboration,
      "call", action, "--input", "-", "--json"], {env, encoding: "utf8", input: JSON.stringify(input)});
    return JSON.parse(result.stdout);
  }
  function machine(related: object[], management_ref = first.grants.novel) {
    return callMachine("hetu.work_changes.methods.list_uses", {...compareInput, management_ref, related_management_refs: related});
  }
  const filtered = (methods: string[]) => callMachine("hetu.work_changes.methods.list_uses", {
    ...compareInput, management_ref: first.grants.novel, related_management_refs: [second.grants.drama], method_sha256s: methods,
  });
  expect(machine([]).error?.code).toBeTruthy();
  const expected = machine([second.grants.drama]);
  expect(expected.status, expected.error?.message).toBe("succeeded");
  expect(expected.data.methods).toMatchObject([
    {method_sha256: sourceUse.method_sha256, applied_work_count: 2, applied: 2, trial: 2},
    {method_sha256: alternativeUse.method_sha256, applied_work_count: 1, applied: 1, trial: 1},
  ]);
  const [original, alternative] = expected.data.methods;
  const usageAction = "hetu.work_changes.methods.list_uses";
  const discoveryScope = {work_ref: novel, comparison_work_refs: [drama], outcome: "applied",
    management_ref: first.grants.novel, related_management_refs: [second.grants.drama]};
  const ranked = callMachine(usageAction, {...discoveryScope, group_by_method: true});
  expect(ranked.status, ranked.error?.message).toBe("succeeded");
  expect(ranked.data.methods[0]).toMatchObject({method_sha256: sourceUse.method_sha256, applied: 2, goal_count: 2});
  const discover = {...discoveryScope, method_sha256: ranked.data.methods[0].method_sha256,
    group_by_goal: true, include_evidence: true};
  expect(callMachine(usageAction, {...discover, related_management_refs: undefined}).error.code).toBe("forbidden");
  const goalPage = callMachine(usageAction, {...discover, limit: 1});
  expect(goalPage.status, goalPage.error?.message).toBe("succeeded");
  expect(goalPage.data.goals).toHaveLength(1);
  expect(goalPage.data.next_cursor).toBeTruthy();
  const goalTail = callMachine(usageAction, {...discover, limit: 1, cursor: goalPage.data.next_cursor});
  expect(goalTail.status, goalTail.error?.message).toBe("succeeded");
  expect(goalTail.data.next_cursor).toBeNull();
  const goalEvidence = [...goalPage.data.goals, ...goalTail.data.goals];
  for (const [goal, work_ref, used] of [["统一开篇地名", novel, sourceUse], ["统一场次地名", drama, targetUse]]) {
    const row = goalEvidence.find(item => item.goal === goal);
    expect(row).toMatchObject({trial: 0, applied: 1, method_count: 1, work_count: 1, applied_work_count: 1,
      evidence_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      applied_examples: [{work_ref, goal, change_ref: used.change_ref, use_ref: {sha256: expect.stringMatching(/^[a-f0-9]{64}$/)}}],
    });
    if (used.retained) expect(row.applied_examples[0].retained_method).toEqual(used.retained);
  }
  const independent = new Client({name: "method-goal-evidence", version: "1"});
  const transport = new StdioClientTransport({command: machineBinary("hetu-mcp"),
    args: ["--client", "codex", "--collaboration-dir", collaboration], env: Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string")), stderr: "pipe"});
  transport.stderr?.on("data", () => {});
  try {
    await independent.connect(transport);
    const reply = await independent.callTool({name: "hetu_call_action", arguments: {action: usageAction, input: discover}});
    expect(reply.structuredContent).toMatchObject({status: "succeeded", data: {goals: goalEvidence}});
  } finally {await independent.close();}
  expect(filtered([alternativeUse.method_sha256]).data.methods).toEqual([alternative]);
  expect(filtered([alternativeUse.method_sha256, sourceUse.method_sha256]).data.methods).toEqual([original, alternative]);
  expect(original.evidence_sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(original.applied_examples).toHaveLength(2);
  expect(original.applied_examples).toEqual(expect.arrayContaining([
    expect.objectContaining({work_ref: novel, change_ref: sourceUse.change_ref,
      retained_method: {title: "替换开篇标记", method_ref: {sha256: expect.stringMatching(/^[a-f0-9]{64}$/)}}}),
    expect.objectContaining({work_ref: drama, change_ref: targetUse.change_ref}),
  ]));
  expect(original.applied_examples.find((example: any) => example.work_ref.kind === "drama").retained_method).toBeUndefined();
  const replay = callMachine("hetu.work_changes.methods.replay", {work_ref: novel,
    management_ref: first.grants.novel, method_ref: sourceUse.retained.method_ref});
  expect(replay.status, replay.error?.message).toBe("succeeded");
  expect(replay.data).toMatchObject({reproduced: true, execution: {method_sha256: sourceUse.method_sha256}});
  const alternativeReplay = callMachine("hetu.work_changes.methods.replay", {work_ref: drama,
    management_ref: second.grants.drama, method_ref: alternativeUse.retained.method_ref});
  expect(alternativeReplay.status, alternativeReplay.error?.message).toBe("succeeded");
  const authorServer = await AppServer.open(machineBinary("hetu-app-server"), source);
  try {
    const request = {work_ref: novel, comparison_work_refs: [drama],
      source_work_ref: drama, use_ref: alternativeUse.use_ref,
      registrations: [{work_ref: drama, workspace_path: target}]};
    await expect(authorServer.request("workspace/replay_method_use", {
      ...request, comparison_work_refs: [], registrations: [],
    })).rejects.toThrow("记录所属作品须在本次对照范围内");
    await expect(authorServer.request("workspace/replay_method_use", {
      ...request, use_ref: sourceUse.use_ref,
    })).rejects.toThrow();
    const fixedReplay = await authorServer.request("workspace/replay_method_use", request);
    expect(fixedReplay).toEqual({
      reproduced: true, execution: alternativeReplay.data.execution,
      original_preview_sha256: alternativeReplay.data.original_preview_sha256,
      method_ref: alternativeReplay.data.method_ref, work_ref: drama, use_ref: alternativeUse.use_ref, goal: "统一场次地名",
    });
  } finally {await authorServer.close();}

  await page.setViewportSize({width: 520, height: 900});
  let substituteReplay = false;
  const host = await openWorkbenchHost(surface, page, surface === "codex" ? workbenchEnvironment : env, (method, args, run) => {
    if (substituteReplay && method === "handoff" && args[1]?.method_comparison) {
      args[1].method_comparison.replay_refs = [{
        method_sha256: sourceUse.method_sha256, source_work_ref: drama, use_ref: alternativeUse.use_ref,
      }];
    }
    return run();
  }, "draft");
  try {
    const {view} = host;
    await view.getByRole("button", {name: "打开作品 航标小说", exact: true}).press("Enter");
    const navigation = view.getByRole("button", {name: "项目导航", exact: true});
    await expect(navigation).toBeVisible({timeout: 15000});
    if (await navigation.getAttribute("aria-expanded") !== "true") await navigation.press("Enter");
    await navigate(view, "变更历史");
    const opener = view.getByRole("button", {name: "对照方法使用", exact: true});
    await opener.press("Enter");
    const comparison = view.getByRole("region", {name: "对照方法使用", exact: true});
    const sourceGoal = comparison.getByRole("checkbox", {name: "统一开篇地名", exact: true});
    const targetGoal = comparison.getByRole("checkbox", {name: "统一场次地名", exact: true});
    await expect(sourceGoal).toBeVisible();
    await expect(targetGoal).toHaveCount(0);
    const targetWork = comparison.getByRole("checkbox", {name: "航标剧本", exact: true});
    await targetWork.check();
    await comparison.getByRole("button", {name: "读取创作目标"}).press("Enter");
    await sourceGoal.check();
    await targetGoal.check();
    await comparison.getByRole("button", {name: "按方法对照"}).press("Enter");
    const summary = comparison.getByRole("region", {name: "方法对照结果"});
    await expect(summary).toContainText("试算 2 次，失败 0 次，未采用 0 次，应用 2 次，在 2 部作品应用");
    const firstMethod = summary.getByRole("checkbox", {name: "替换开篇标记", exact: true});
    const otherMethod = summary.getByRole("checkbox", {name: "校验前缀后替换", exact: true});
    const originalRow = summary.getByRole("listitem").filter({hasText: "替换开篇标记"});
    await originalRow.getByText("方法摘要", {exact: true}).press("Enter");
    await expect(originalRow.getByText(sourceUse.method_sha256, {exact: true})).toBeVisible();
    await originalRow.getByRole("button", {name: "查看使用记录"}).press("Enter");
    const records = comparison.getByRole("region", {name: "方法使用记录"});
    await expect(records).toContainText("航标剧本，统一场次地名，应用");
    await expect(records).toContainText("航标小说，统一开篇地名，应用");
    const retainedApplication = records.getByRole("listitem").filter({hasText: "航标小说，统一开篇地名，应用"})
      .filter({hasNotText: "同一次应用的复核记录"});
    await expect(retainedApplication).toContainText("留存方法 替换开篇标记");
    await retainedApplication.getByText("固定凭据", {exact: true}).press("Enter");
    await expect(retainedApplication.getByText(sourceUse.retained.method_ref.sha256, {exact: true})).toBeVisible();
    await retainedApplication.getByRole("button", {name: "复验原试算", exact: true}).press("Enter");
    await expect(retainedApplication.getByText("已重现原试算。", {exact: true})).toBeVisible();
    await retainedApplication.getByText("复验凭据", {exact: true}).press("Enter");
    await expect(retainedApplication.getByText(replay.data.original_preview_sha256, {exact: true})).toBeVisible();
    const application = records.getByRole("listitem").filter({hasText: "航标剧本，统一场次地名，应用"}).filter({
      hasNotText: "同一次应用的复核记录",
    });
    await application.getByText("固定凭据", {exact: true}).press("Enter");
    await expect(application.getByText(targetUse.use_ref.sha256, {exact: true})).toBeVisible();
    await expect(application.getByText(targetUse.change_ref.change_id, {exact: true})).toBeVisible();
    await expect(application.getByRole("button", {name: "复验原试算", exact: true})).toHaveCount(0);
    expect(await comparison.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);

    const secondRow = summary.getByRole("listitem").filter({hasText: "校验前缀后替换"});
    await secondRow.getByRole("button", {name: "查看使用记录"}).press("Enter");
    const secondApplication = records.getByRole("listitem").filter({hasText: "航标剧本，统一场次地名，应用"})
      .filter({hasNotText: "同一次应用的复核记录"});
    await secondApplication.getByRole("button", {name: "复验原试算", exact: true}).press("Enter");
    await expect(secondApplication.getByText("已重现原试算。", {exact: true})).toBeVisible();
    await secondApplication.getByText("复验凭据", {exact: true}).press("Enter");
    await expect(secondApplication.getByText(alternativeReplay.data.original_preview_sha256, {exact: true})).toBeVisible();

    const handoff = summary.getByRole("button", {name: "让 AI 准备固化方案", exact: true});
    async function checkHandoff(count: number, methods: object[], replays?: object[]) {
      await expect.poll(() => page.evaluate(() => window.harness.messages.length)).toBe(count);
      const prompt = await page.evaluate(() => (window.harness.messages.at(-1) as {content: {text: string}[]}).content[0].text);
      const request = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
      expect(request.fixed_refs).toContainEqual({
        kind: "work_change_method_comparison", work_ref: novel, comparison_work_refs: [drama],
        goals: compareInput.goals, read_action: "hetu.work_changes.methods.list_uses", methods, ...(replays ? {replays} : {}),
      });
      expect(prompt).not.toContain(second.grants.drama.grant_id);
      expect(request.management_ref).toBeDefined();
      return request.management_ref;
    }
    await expect(handoff).toBeDisabled();
    await firstMethod.press("Space");
    await otherMethod.press("Space");
    substituteReplay = true;
    await handoff.press("Enter");
    await expect(comparison.getByRole("alert")).toContainText("复验记录须对应所选方法和创作目标。");
    expect(await page.evaluate(() => window.harness.messages.length)).toBe(0);
    substituteReplay = false;
    await handoff.press("Enter");
    const sourceReplay = {
      reproduced: true, execution: replay.data.execution, original_preview_sha256: replay.data.original_preview_sha256,
      method_ref: sourceUse.retained.method_ref, work_ref: novel, use_ref: sourceUse.use_ref, goal: "统一开篇地名",
    };
    const targetReplay = {
      reproduced: true, execution: alternativeReplay.data.execution, original_preview_sha256: alternativeReplay.data.original_preview_sha256,
      method_ref: alternativeUse.retained.method_ref, work_ref: drama, use_ref: alternativeUse.use_ref, goal: "统一场次地名",
    };
    const currentGrant = await checkHandoff(1, [original, alternative], [sourceReplay, targetReplay]);
    const packageAction = "hetu.work_changes.methods.plugin_package";
    const applicationEvidence = original.applied_examples.find((item: {work_ref: {object_id: string}}) =>
      item.work_ref.object_id === novel.object_id);
    const usageEvidence = {goals: compareInput.goals, comparison_work_refs: [drama],
      evidence_sha256: original.evidence_sha256, use_ref: applicationEvidence.use_ref};
    const packageInput = {work_ref: novel, management_ref: currentGrant, related_management_refs: [second.grants.drama],
      method_ref: applicationEvidence.retained_method.method_ref, usage_evidence: usageEvidence,
      plugin_id: "org.hetu.location-marker-fixture", version: "0.1.0", action_id: "replace-location-marker",
      license: "MIT", work_kinds: ["novel", "drama"],
      description: {"zh-CN": "替换开篇地名", en: "Replace the opening location"},
      parameters_schema: {type: "object", additionalProperties: false, required: ["quote", "replacement"],
        properties: {quote: {type: "string"}, replacement: {type: "string"}}}};
    const packaged = callMachine(packageAction, packageInput);
    expect(packaged.status, packaged.error?.message).toBe("succeeded");
    expect(packaged.data).toMatchObject({method_sha256: original.method_sha256,
      usage_evidence: {...usageEvidence, change_ref: sourceUse.change_ref}});
    expect(callMachine(packageAction, {...packageInput, related_management_refs: undefined}).error.code).toBe("forbidden");
    expect(callMachine(packageAction, {...packageInput, related_management_refs: [currentGrant]}).error.code).toBe("forbidden");
    expect(callMachine(packageAction, {...packageInput, usage_evidence: {...usageEvidence, use_ref: sourceUse.trial_ref}}).error.code)
      .toBe("invalid_input");
    expect(callMachine(packageAction, {...packageInput, usage_evidence: {...usageEvidence, use_ref: targetUse.use_ref}}).status)
      .toBe("blocked");
    const packageClient = new Client({name: "method-package-evidence", version: "1"});
    const packageTransport = new StdioClientTransport({command: machineBinary("hetu-mcp"),
      args: ["--client", "codex", "--collaboration-dir", collaboration], env, stderr: "pipe"});
    packageTransport.stderr?.on("data", () => {});
    try {
      await packageClient.connect(packageTransport);
      const reply = await packageClient.callTool({name: "hetu_call_action", arguments: {action: packageAction, input: packageInput}});
      expect(reply.structuredContent).toMatchObject({status: "succeeded", data: packaged.data});
    } finally {await packageClient.close();}

    const currentDiscovery = {...discover, management_ref: currentGrant};
    const cursorBeforeChange = callMachine(usageAction, {...currentDiscovery, limit: 1});
    expect(cursorBeforeChange.status, cursorBeforeChange.error?.message).toBe("succeeded");
    expect(cursorBeforeChange.data.next_cursor).toBeTruthy();

    const writer = await AppServer.open(machineBinary("hetu-app-server"), target);
    try {
      const receipt = await writer.request("workspace/request", {action: "hetu.work_changes.methods.record_use",
        contract_revision: "1", input: {work_ref: drama, outcome: "applied", trial_ref: targetUse.trial_ref,
          change_ref: targetUse.change_ref, note: "新增第二条复核记录", operation_key: "method-comparison-evidence-changed"}});
      expect(receipt.status, receipt.error?.message).toBe("succeeded");
    } finally {await writer.close();}
    expect(callMachine(usageAction, {...currentDiscovery, limit: 1, cursor: cursorBeforeChange.data.next_cursor}).error.code)
      .toBe("cursor_invalid");
    const refreshedGoals = callMachine(usageAction, currentDiscovery);
    expect(refreshedGoals.status, refreshedGoals.error?.message).toBe("succeeded");
    const revised = refreshedGoals.data.goals.find((item: {goal: string}) => item.goal === "统一场次地名");
    expect(revised.applied).toBe(1);
    expect(revised.evidence_sha256).not.toBe(goalEvidence.find(item => item.goal === revised.goal).evidence_sha256);
    const updatedComparison = machine([second.grants.drama], currentGrant);
    expect(updatedComparison.status, updatedComparison.error?.message).toBe("succeeded");
    const [updated, unchanged] = updatedComparison.data.methods;
    expect(updated).toMatchObject({applied_work_count: 2, applied: 2, trial: 2});
    expect(updated.evidence_sha256).not.toBe(original.evidence_sha256);
    expect(unchanged).toEqual(alternative);
    expect(callMachine(packageAction, packageInput)).toMatchObject({status: "blocked", error: {code: "hetu.stale_evidence"}});
    const refreshedPackage = callMachine(packageAction, {...packageInput,
      usage_evidence: {...usageEvidence, evidence_sha256: updated.evidence_sha256}});
    expect(refreshedPackage.status, refreshedPackage.error?.message).toBe("succeeded");
    expect(refreshedPackage.data.files).toEqual(packaged.data.files);
    expect(refreshedPackage.data.usage_evidence.evidence_sha256).toBe(updated.evidence_sha256);
    await handoff.press("Enter");
    await expect(comparison.getByRole("alert")).toContainText("方法使用记录已有变化，请重新对照后再交接。");
    expect(await page.evaluate(() => window.harness.messages.length)).toBe(1);
    await comparison.getByRole("button", {name: "按方法对照"}).press("Enter");
    await expect(records).toHaveCount(0);
    await originalRow.getByRole("button", {name: "查看使用记录"}).press("Enter");
    await expect(records).toContainText("新增第二条复核记录");
    await expect(handoff).toBeDisabled();
    await otherMethod.check();
    await handoff.press("Enter");
    await checkHandoff(2, [alternative]);
    await firstMethod.check();
    await handoff.press("Enter");
    await checkHandoff(3, [updated, alternative]);

    await targetGoal.uncheck();
    await expect(summary).toHaveCount(0);
    await expect(records).toHaveCount(0);
    await comparison.getByRole("button", {name: "按方法对照"}).press("Enter");
    await expect(summary).toContainText("应用 1 次，在 1 部作品应用");
    await targetWork.uncheck();
    await expect(summary).toHaveCount(0);
    await opener.press("Enter");
    await expect(comparison).toHaveCount(0);
    await expect(opener).toBeFocused();
  } finally {await host.close();}
});
