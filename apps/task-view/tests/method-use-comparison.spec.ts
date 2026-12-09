import {test, expect} from "@playwright/test";
import {mkdir, mkdtemp, readdir, readFile, stat, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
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
      const retain = {retain_method_title: variant?.title ?? "替换开篇标记"};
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
  function callMachine(action: string, input: object, packageOutput?: string) {
    const result = spawnSync(machineBinary("hetu"), ["--client", "codex", "--collaboration-dir", collaboration,
      "call", action, "--input", "-", ...(packageOutput ? ["--package-output", packageOutput] : []), "--json"],
    {env, encoding: "utf8", input: JSON.stringify(input)});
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
  expect(original.applied_examples.find((example: any) => example.work_ref.kind === "drama").retained_method).toEqual(targetUse.retained);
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
  await page.emulateMedia({colorScheme: surface === "codex" ? "dark" : "light"});
  let substituteReplay: "duplicate" | "wrong-method" | undefined;
  const host = await openWorkbenchHost(surface, page, surface === "codex" ? workbenchEnvironment : env, (method, args, run) => {
    if (substituteReplay && method === "handoff" && args[1]?.method_comparison) {
      const comparison = args[1].method_comparison;
      comparison.replay_refs = substituteReplay === "duplicate"
        ? [comparison.replay_refs[0], comparison.replay_refs[0]]
        : [{method_sha256: sourceUse.method_sha256, source_work_ref: drama, use_ref: alternativeUse.use_ref}];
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
    await application.getByRole("button", {name: "复验原试算", exact: true}).press("Enter");
    await expect(application.getByText("已重现原试算。", {exact: true})).toBeVisible();
    await expect(retainedApplication.getByText("已重现原试算。", {exact: true})).toBeVisible();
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
      return {managementRef: request.management_ref, fixedComparison: request.fixed_refs.find((reference: {kind: string}) =>
        reference.kind === "work_change_method_comparison")};
    }
    await expect(handoff).toBeDisabled();
    await firstMethod.press("Space");
    await otherMethod.press("Space");
    await expect(summary).toContainText("将带入 3 条复验样例。");
    await originalRow.getByRole("button", {name: "查看使用记录"}).press("Enter");
    const novelSample = retainedApplication.getByRole("checkbox", {name: "作为固化样例"});
    const dramaSample = application.getByRole("checkbox", {name: "作为固化样例"});
    await expect(novelSample).toBeChecked();
    await expect(dramaSample).toBeChecked();
    await dramaSample.press("Space");
    await expect(summary).toContainText("将带入 2 条复验样例。");
    await dramaSample.press("Space");
    await expect(summary).toContainText("将带入 3 条复验样例。");
    substituteReplay = "duplicate";
    await handoff.press("Enter");
    await expect(comparison.getByRole("alert")).toContainText("请选择不同的复验记录。");
    substituteReplay = "wrong-method";
    await handoff.press("Enter");
    await expect(comparison.getByRole("alert")).toContainText("复验记录须对应所选方法和创作目标。");
    expect(await page.evaluate(() => window.harness.messages.length)).toBe(0);
    substituteReplay = undefined;
    await handoff.press("Enter");
    const sourceReplay = {
      reproduced: true, execution: replay.data.execution, original_preview_sha256: replay.data.original_preview_sha256,
      method_ref: sourceUse.retained.method_ref, work_ref: novel, use_ref: sourceUse.use_ref, goal: "统一开篇地名",
    };
    const originalDramaReplay = callMachine("hetu.work_changes.methods.replay", {work_ref: drama,
      management_ref: second.grants.drama, method_ref: targetUse.retained.method_ref});
    expect(originalDramaReplay.status, originalDramaReplay.error?.message).toBe("succeeded");
    const {reproduced, execution, original_preview_sha256, method_ref} = originalDramaReplay.data;
    const targetReplay = {
      reproduced, execution, original_preview_sha256, method_ref,
      work_ref: drama, use_ref: targetUse.use_ref, goal: "统一场次地名",
    };
    const alternativeSample = {
      reproduced: true, execution: alternativeReplay.data.execution, original_preview_sha256: alternativeReplay.data.original_preview_sha256,
      method_ref: alternativeUse.retained.method_ref, work_ref: drama, use_ref: alternativeUse.use_ref, goal: "统一场次地名",
    };
    const {managementRef: currentGrant, fixedComparison} = await checkHandoff(1, [original, alternative],
      [sourceReplay, targetReplay, alternativeSample]);
    const packageAction = "hetu.work_changes.methods.plugin_package";
    const applicationEvidence = original.applied_examples.find((item: {work_ref: {object_id: string}}) =>
      item.work_ref.object_id === novel.object_id);
    const usageEvidence = {goals: compareInput.goals, comparison_work_refs: [drama],
      evidence_sha256: original.evidence_sha256, use_ref: applicationEvidence.use_ref,
      replay_refs: (fixedComparison.replays as typeof sourceReplay[])
        .filter(sample => sample.execution.method_sha256 === original.method_sha256)
        .map(({work_ref, use_ref}) => ({work_ref, use_ref}))};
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
      verified_parameter_examples: 2,
      usage_evidence: {...usageEvidence, change_ref: sourceUse.change_ref, replays: [sourceReplay, {
        work_ref: drama, use_ref: targetUse.use_ref, method_ref: targetUse.retained.method_ref, reproduced: true,
        execution: {method_sha256: original.method_sha256},
      }]}});
    const narrowSchema = {...packageInput.parameters_schema, properties: {
      ...packageInput.parameters_schema.properties, quote: {type: "string", maxLength: 2},
    }};
    const novelExampleOnly = callMachine(packageAction, {...packageInput, parameters_schema: narrowSchema,
      usage_evidence: {...usageEvidence, replay_refs: usageEvidence.replay_refs.slice(0, 1)}});
    expect(novelExampleOnly.status, novelExampleOnly.error?.message).toBe("succeeded");
    expect(novelExampleOnly.data.verified_parameter_examples).toBe(1);
    const rejectedPackage = callMachine(packageAction, {...packageInput, parameters_schema: narrowSchema});
    expect(rejectedPackage).toMatchObject({status: "blocked", error: {code: "invalid_input"}});
    expect(rejectedPackage.error.message).toContain(targetUse.use_ref.sha256);
    expect(rejectedPackage.error.message).toContain("/parameters/quote");
    expect(rejectedPackage.error.message).not.toContain("INT.");
    const skillAction = "hetu.work_changes.methods.skill_package";
    const skillInput = {work_ref: novel, management_ref: currentGrant, related_management_refs: [second.grants.drama],
      method_ref: packageInput.method_ref, usage_evidence: usageEvidence,
      name: "replace-location-marker", parameter_guide: "提供开篇原句和替换内容。"};
    const skill = callMachine(skillAction, skillInput);
    expect(skill.status, skill.error?.message).toBe("succeeded");
    expect(skill.data.usage_evidence).toEqual(packaged.data.usage_evidence);
    expect(callMachine(skillAction, {...skillInput, related_management_refs: undefined, usage_evidence: undefined}).data.files)
      .toEqual(skill.data.files);
    const replacement_method = {...method, source: method.source.replace(
      "let document = state.documents[0];",
      'let document = state.documents[0]; if !document.content.starts_with(parameters.quote) {throw "原句不在开篇";}',
    )};
    const replacementInput = {...packageInput, replacement_method, version: "0.2.0"};
    const changedMethod = {...replacement_method, source: replacement_method.source.replace(
      "replacement: parameters.replacement",
      'replacement: (if parameters.quote == "INT." { "INT./EXT." } else { parameters.replacement })',
    )};
    const failedOutput = path.join(directory, "mismatching-method");
    const mismatch = callMachine(packageAction, {...replacementInput, replacement_method: changedMethod}, failedOutput);
    expect(mismatch).toMatchObject({status: "blocked", error: {code: "revision_conflict"}});
    expect(mismatch.error.message).toContain(targetUse.use_ref.sha256);
    expect(mismatch.error.message).not.toContain(sourceUse.use_ref.sha256);
    await expect(stat(failedOutput)).rejects.toMatchObject({code: "ENOENT"});
    expect(callMachine(packageAction, {...replacementInput,
      usage_evidence: {...usageEvidence, replay_refs: undefined}})).toMatchObject({
      status: "blocked", error: {code: "invalid_input", message: expect.stringContaining("原复验记录")},
    });
    const replacementDirectory = path.join(directory, "verified-replacement");
    const replacementPackage = callMachine(packageAction, replacementInput, replacementDirectory);
    expect(replacementPackage.status, replacementPackage.error?.message).toBe("succeeded");
    expect(replacementPackage.data).toMatchObject({source_method_sha256: original.method_sha256,
      method_sha256: alternative.method_sha256, verified_parameter_examples: 2});
    for (const [index, replay] of replacementPackage.data.usage_evidence.replays.entries()) {
      expect(replay).toMatchObject({use_ref: usageEvidence.replay_refs[index].use_ref, matches_retained_result: true,
        original_execution: {method_sha256: original.method_sha256},
        replacement_execution: {method_sha256: alternative.method_sha256},
      });
      expect(replay.replacement_execution.result_sha256).toBe(replay.original_execution.result_sha256);
    }
    const replacementSkillInput = {...skillInput, replacement_method};
    const replacementSkill = callMachine(skillAction, replacementSkillInput);
    expect(replacementSkill.status, replacementSkill.error?.message).toBe("succeeded");
    expect(replacementSkill.data).toMatchObject({source_method_sha256: original.method_sha256,
      method_sha256: alternative.method_sha256, method_file: {method: replacement_method,
        expected_method_sha256: alternative.method_sha256},
      usage_evidence: replacementPackage.data.usage_evidence,
    });
    expect(replacementSkill.data.files).not.toEqual(skill.data.files);
    expect(callMachine(packageAction, {...packageInput, related_management_refs: undefined}).error.code).toBe("forbidden");
    expect(callMachine(packageAction, {...packageInput, related_management_refs: [currentGrant]}).error.code).toBe("forbidden");
    expect(callMachine(packageAction, {...packageInput, usage_evidence: {...usageEvidence, use_ref: sourceUse.trial_ref}}).error.code)
      .toBe("invalid_input");
    expect(callMachine(packageAction, {...packageInput, usage_evidence: {...usageEvidence, use_ref: targetUse.use_ref}}).status)
      .toBe("blocked");
    expect(callMachine(skillAction, {...skillInput, related_management_refs: undefined}).error.code).toBe("forbidden");
    expect(callMachine(skillAction, {...skillInput, usage_evidence: {...usageEvidence,
      replay_refs: [{work_ref: drama, use_ref: alternativeUse.use_ref}]}}).error.code).toBe("invalid_input");
    expect(callMachine(packageAction, {...packageInput, usage_evidence: {...usageEvidence,
      replay_refs: [{work_ref: second.video, use_ref: targetUse.use_ref}]}}).error.code).toBe("forbidden");
    const sourceOnly = callMachine(usageAction, {...compareInput, management_ref: currentGrant,
      related_management_refs: [second.grants.drama], goals: [sourceReplay.goal], method_sha256: original.method_sha256});
    expect(sourceOnly.status, sourceOnly.error?.message).toBe("succeeded");
    expect(callMachine(packageAction, {...packageInput, usage_evidence: {...usageEvidence, goals: [sourceReplay.goal],
      evidence_sha256: sourceOnly.data.methods[0].evidence_sha256}}).error.code).toBe("invalid_input");
    const packageClient = new Client({name: "method-package-evidence", version: "1"});
    const packageTransport = new StdioClientTransport({command: machineBinary("hetu-mcp"),
      args: ["--client", "codex", "--collaboration-dir", collaboration], env, stderr: "pipe"});
    packageTransport.stderr?.on("data", () => {});
    try {
      await packageClient.connect(packageTransport);
      const reply = await packageClient.callTool({name: "hetu_call_action", arguments: {action: packageAction, input: packageInput}});
      expect(reply.structuredContent).toMatchObject({status: "succeeded", data: packaged.data});
      const rejected = await packageClient.callTool({name: "hetu_call_action",
        arguments: {action: packageAction, input: {...packageInput, parameters_schema: narrowSchema}}});
      expect(rejected.structuredContent).toMatchObject(rejectedPackage);
      const replayedSkill = await packageClient.callTool({name: "hetu_call_action", arguments: {action: skillAction, input: skillInput}});
      expect(replayedSkill.structuredContent).toMatchObject({status: "succeeded", data: skill.data});
      const {package_directory: _path, ...fixedReplacement} = replacementPackage.data;
      const packagedReplacement = await packageClient.callTool({name: "hetu_call_action",
        arguments: {action: packageAction, input: replacementInput}});
      expect(packagedReplacement.structuredContent).toMatchObject({status: "succeeded", data: fixedReplacement});
    } finally {await packageClient.close();}

    const packageDirectory = path.join(directory, "tested-method-package");
    const exported = callMachine(packageAction, packageInput, packageDirectory);
    expect(exported.status, exported.error?.message).toBe("succeeded");
    expect(exported.data).toEqual({...packaged.data, package_directory: packageDirectory});
    for (const file of packaged.data.files) {
      expect(["plugin.json", "backend.mjs"]).toContain(file.path);
      const content = await readFile(path.join(packageDirectory, file.path));
      expect(content).toEqual(Buffer.from(file.base64, "base64"));
      expect(createHash("sha256").update(content).digest("hex")).toBe(file.sha256);
      expect(content.toString()).not.toContain(targetUse.use_ref.sha256);
    }
    const inspected = callMachine("hetu.plugins.inspect_package", {package_directory: packageDirectory});
    expect(inspected.status, inspected.error?.message).toBe("succeeded");
    const incompleteDirectory = path.join(directory, "resumed-method-package");
    await mkdir(incompleteDirectory);
    await writeFile(path.join(incompleteDirectory, "backend.mjs"), await readFile(path.join(packageDirectory, "backend.mjs")));
    const resumed = callMachine(packageAction, packageInput, incompleteDirectory);
    expect(resumed.data).toEqual({...packaged.data, package_directory: incompleteDirectory});
    expect(callMachine(packageAction, packageInput, incompleteDirectory)).toEqual(resumed);
    expect(callMachine("hetu.plugins.inspect_package", {package_directory: incompleteDirectory})).toEqual(inspected);
    const conflictingDirectory = path.join(directory, "different-method-package");
    await mkdir(conflictingDirectory);
    await writeFile(path.join(conflictingDirectory, "plugin.json"), "{}");
    expect(callMachine(packageAction, packageInput, conflictingDirectory).error.code).toBe("revision_conflict");
    expect(await readdir(conflictingDirectory)).toEqual(["plugin.json"]);
    expect(await readFile(path.join(conflictingDirectory, "plugin.json"), "utf8")).toBe("{}");
    await writeFile(path.join(conflictingDirectory, "notes.txt"), "已有内容");
    expect(callMachine(packageAction, packageInput, conflictingDirectory).error.code).toBe("revision_conflict");
    expect(await readFile(path.join(conflictingDirectory, "notes.txt"), "utf8")).toBe("已有内容");
    if (process.platform !== "win32") {
      const link = path.join(directory, "linked-method-package");
      await symlink(incompleteDirectory, link, "dir");
      expect(callMachine(packageAction, packageInput, link + "/").error.code).toBe("revision_conflict");
    }
    const identity = {plugin_id: packageInput.plugin_id, package_sha256: inspected.data.package_sha256};
    const installed = callMachine("hetu.plugins.apply", {...identity, action: "install", package_directory: incompleteDirectory,
      expected_sha256: callMachine("hetu.plugins.inspect", {}).data.state_sha256,
      operation_key: "method-contract-install", authorization_note: "隔离验收"});
    expect(installed.status, installed.error?.message).toBe("succeeded");
    const scope = {work_ref: novel, management_ref: currentGrant};
    const capabilities = callMachine("hetu.plugins.capabilities", {...identity, ...scope});
    expect(capabilities.status, capabilities.error?.message).toBe("succeeded");
    expect(capabilities.data.actions).toEqual(packaged.data.manifest.contributions.actions);
    const documents = callMachine("hetu.documents.list", scope).data.documents;
    const select = {...scope, selection: {document_ids: [documents[0].document_id]}};
    const {baseline} = callMachine("hetu.work_changes.baseline", select).data;
    const parameters = {quote: "航标", replacement: "港灯"};
    const invocation = {...identity, ...scope, action: packageInput.action_id,
      capabilities_sha256: capabilities.data.capabilities_sha256, arguments: {baseline, parameters}};
    const currentTrial = callMachine("hetu.plugins.invoke", invocation);
    expect(currentTrial.status, currentTrial.error?.message).toBe("succeeded");
    const directTrial = callMachine("hetu.work_changes.transform", {...scope, baseline, method, parameters});
    expect(directTrial.status, directTrial.error?.message).toBe("succeeded");
    expect(currentTrial.data?.result).toMatchObject({status: "succeeded", data: {
      change_input: directTrial.data.change_input, preview: directTrial.data.preview, execution: directTrial.data.execution,
    }});
    expect(currentTrial.data.result.data).not.toHaveProperty("management_ref");
    const rejectedInvocation = callMachine("hetu.plugins.invoke", {...invocation,
      arguments: {baseline, parameters: {...parameters, replacement: 5}}});
    expect(rejectedInvocation).toMatchObject({status: "blocked", error: {
      code: "hetu.plugin_operation_failed", message: expect.stringContaining("不符合Schema"),
    }});
    expect(callMachine("hetu.work_changes.baseline", select).data.baseline).toEqual(baseline);
    const checkedReplacement = callMachine("hetu.plugins.inspect_package", {package_directory: replacementDirectory});
    expect(checkedReplacement.status, checkedReplacement.error?.message).toBe("succeeded");
    const replacementIdentity = {...identity, package_sha256: checkedReplacement.data.package_sha256};
    expect(replacementIdentity.package_sha256).not.toBe(identity.package_sha256);
    const replacementInstall = callMachine("hetu.plugins.apply", {...replacementIdentity, action: "install",
      package_directory: replacementDirectory, expected_sha256: callMachine("hetu.plugins.inspect", {}).data.state_sha256,
      operation_key: "method-replacement-install", authorization_note: "隔离验收替代方法"});
    expect(replacementInstall.status, replacementInstall.error?.message).toBe("succeeded");
    const replacementCapabilities = callMachine("hetu.plugins.capabilities", {...replacementIdentity, ...scope});
    expect(replacementCapabilities.status, replacementCapabilities.error?.message).toBe("succeeded");
    const replaced = callMachine("hetu.plugins.invoke", {...invocation, ...replacementIdentity,
      capabilities_sha256: replacementCapabilities.data.capabilities_sha256});
    expect(replaced.data?.result).toMatchObject({status: "succeeded", data: {
      preview: directTrial.data.preview, execution: {method_sha256: alternative.method_sha256},
    }});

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
    expect(callMachine(skillAction, skillInput)).toMatchObject({status: "blocked", error: {code: "hetu.stale_evidence"}});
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
