import {test, expect} from "@playwright/test";
import {mkdir, mkdtemp, readFile, rename, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {fixtureBinary, machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {AppServer} from "../../desktop/src/main/rpc.ts";
import {navigate} from "../../desktop/tests/navigation.ts";
import {openWorkbenchHost, type WorkbenchSurface} from "./workbench-host.ts";

const pluginNode = process.env.HETU_PACKAGED_APP ? machineBinary("node") : process.execPath;

test("公共保存候选让故事时间线、人物关系图与正文成组生效和撤销", async ({page}) => {
  test.setTimeout(300000);
  const folder = await mkdtemp(path.join(tmpdir(), "hetu-schema-candidate-"));
  const workspace = path.join(folder, "work"), profile = path.join(folder, "profile"), collaboration = path.join(folder, "collaboration");
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(fixture.status, fixture.stderr).toBe(0);
  const {novel: work_ref, grants, drama} = JSON.parse(fixture.stdout);
  let managementRef = grants.novel;
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [
    {path: workspace, workspace_id: work_ref.workspace_id, works: [{work_ref, title: "默认小说"}]},
  ]}));
  const env = {...process.env, HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
    HETU_LOCAL_SETTINGS_DIR: path.join(profile, "LocalSettings"), HETU_COLLABORATION_DIR: collaboration, HETU_PLUGIN_NODE: pluginNode};
  function response(action: string, input: object, scoped = true) {
    const result = spawnSync(machineBinary("hetu"), ["--client", "codex", "--collaboration-dir", collaboration,
      "call", "hetu." + action, "--input", "-", "--json"], {env, encoding: "utf8", timeout: 60000,
      input: JSON.stringify(scoped ? {work_ref, management_ref: managementRef, ...input} : input)});
    expect(result.error).toBeUndefined();
    expect(result.stdout, result.stderr).toBeTruthy();
    return JSON.parse(result.stdout);
  }
  function call(action: string, input: object, scoped = true) {
    const result = response(action, input, scoped);
    expect(result.status, result.error?.message).toBe("succeeded");
    return result.data;
  }
  const originalTimeline = {events: [{id: "e1", title: "灯塔初见", time: "第一天", description: "原事件"},
    ...Array.from({length: 40}, (_, i) => ({id: `history-${i}`, title: `旧事件 ${i}`, time: `第 ${i + 2} 天`,
      description: `历史片段 ${i} `.padEnd(7200, "x")}))]};
  expect(Buffer.byteLength(JSON.stringify(originalTimeline))).toBeGreaterThan(256 * 1024);
  const originalGraph = {nodes: [{id: "a", label: "灯塔守护者", x: 10, y: 20}, {id: "b", label: "访客", x: 100, y: 20}],
    edges: [{source: "a", target: "b", label: "初识"}]};
  function install(name: string, original: object) {
    const package_directory = path.resolve("../../plugins", name, "dist");
    const inspected = call("plugins.inspect_package", {package_directory}, false);
    const plugin_id = inspected.manifest.id, package_sha256 = inspected.package_sha256, kind = inspected.manifest.contributions.data[0].kind;
    call("plugins.apply", {action: "install", plugin_id, package_sha256, package_directory,
      expected_sha256: call("plugins.inspect", {}, false).state_sha256, operation_key: "schema-install-" + name,
      authorization_note: "隔离验收"}, false);
    const scope = {work_ref, plugin_id, package_sha256};
    const caps = call("plugins.capabilities", scope);
    expect(caps.types).toContainEqual(expect.objectContaining({kind, work_change_candidate_mode: "schema"}));
    const binding = {...scope, capabilities_sha256: caps.capabilities_sha256};
    const saveArgs = {kind, title: name === "timeline" ? "故事时间线" : "人物关系图", schema_version: "1", content: original,
      expected_revision: 0, expected_sha256: "", operation_key: "schema-create-" + name};
    const invoke = (action: string, args: object, prepare = false) => call("plugins.invoke", {...binding, action, arguments: args,
      ...(prepare ? {prepare_work_change: true} : {})}).result;
    const created = invoke("hetu.extensions.objects.save", saveArgs);
    expect(created.status, created.error?.message).toBe("succeeded");
    const initial = created.data;
    const object_id = initial.object.object_id;
    const get = () => invoke("hetu.extensions.objects.get", {object_id}).data;
    const saveBase = (current = initial) => ({kind, title: initial.object.title, schema_version: "1",
      object_id, expected_revision: current.object.revision, expected_sha256: current.sha256});
    const args = (content: object, current = initial) => ({...saveBase(current), content});
    expect(caps.data_actions.find((item: {name: string}) => item.name === "hetu.extensions.objects.save").input_schema.properties.content_patches).toBeDefined();
    return {binding, scope, kind, initial, object_id, get, args, saveBase, invoke, saveArgs};
  }
  const timeline = install("timeline", originalTimeline);
  const graph = install("relationships", originalGraph);
  const docs = call("documents.list", {}).documents;
  const selectedObjects = [timeline, graph].map(item => ({owner_plugin_id: item.scope.plugin_id, object_id: item.object_id}));
  const field = { ...selectedObjects[0], path: "/events/0/title" };
  const fullSelection = {plugin_objects: selectedObjects, document_ids: [docs[0].document_id]};
  const full = call("work_changes.baseline", {selection: fullSelection}).baseline;
  expect(response("work_changes.state", {baseline: full}).error.code).toBe("hetu.budget_exceeded");
  expect(response("work_changes.baseline", {selection: {plugin_objects: [selectedObjects[1]], plugin_object_fields: [field]}}).error.code)
    .toBe("invalid_input");
  expect(response("work_changes.baseline", {selection: {...fullSelection, plugin_object_fields: [{...field, path: "/events/0/missing"}]}}).error.code)
    .toBe("not_found");
  const selection = {...fullSelection, plugin_object_fields: [field]};
  const {baseline: fixed, coverage} = call("work_changes.baseline", {selection});
  expect(coverage).toMatchObject({plugin_object_count: 2, partial_plugin_object_count: 1, plugin_field_count: 1});
  const state = call("work_changes.state", {baseline: fixed});
  expect(state.state.plugin_objects[0]).toMatchObject({object_ref: {...selectedObjects[0], sha256: timeline.initial.sha256, revision: 1},
    fields: [{path: field.path, value: "灯塔初见"}]});
  expect(state.state.plugin_objects[0].content).toBeUndefined();
  const calculationInput = {work_ref, baseline: fixed, expected_state_sha256: state.state_sha256,
    parameters: {id: timeline.object_id, title: "航标初见"},
    method: {runtime: "rhai-1.27.0/1", source: `
      let item = state.plugin_objects.filter(|item| item.object_ref.object_id == parameters.id)[0];
      let field = item.fields[0];
      #{object_id:item.object_ref.object_id, kind:item.kind, title:item.title, schema_version:item.schema_version,
        expected_revision:item.object_ref.revision, expected_sha256:item.object_ref.sha256,
        content_patches:[#{path:field.path,before:field.value,after:parameters.title}]}
    `}};
  const computed = call("work_changes.calculate", calculationInput);
  const changedTimeline = {events: [{...originalTimeline.events[0], title: "航标初见"}, ...originalTimeline.events.slice(1)]};
  const patch = {path: field.path, before: "灯塔初见", after: "航标初见"};
  expect(computed.output).toEqual({...timeline.saveBase(), content_patches: [patch]});
  const changedGraph = {...originalGraph, nodes: [{...originalGraph.nodes[0], label: "航标守护者"}, originalGraph.nodes[1]],
    edges: [{...originalGraph.edges[0], label: "约定"}]};
  const graphCalculationInput = {work_ref, baseline: fixed, parameters: {id: graph.object_id, label: "航标守护者", relation: "约定"},
    method: {runtime: "rhai-1.27.0/1", source: `
      let item = state.plugin_objects.filter(|item| item.object_ref.object_id == parameters.id)[0];
      let next = item.content; next.nodes[0].label = parameters.label; next.edges[0].label = parameters.relation;
      #{object_id:item.object_ref.object_id,kind:item.kind,title:item.title,schema_version:item.schema_version,
        expected_revision:item.object_ref.revision,expected_sha256:item.object_ref.sha256,content:next}
    `}};
  const graphComputed = call("work_changes.calculate", graphCalculationInput);
  expect(graphComputed.output).toEqual(graph.args(changedGraph));
  const timelineInput = {...computed.output, operation_key: "schema-timeline-candidate"};
  const graphInput = {...graphComputed.output, operation_key: "schema-graph-candidate"};
  const timelineCandidate = timeline.invoke("hetu.extensions.objects.save", timelineInput, true);
  expect(timelineCandidate.status, timelineCandidate.error?.message).toBe("succeeded");
  const graphCandidate = graph.invoke("hetu.extensions.objects.save", graphInput, true);
  expect(graphCandidate.status, graphCandidate.error?.message).toBe("succeeded");
  expect(timeline.invoke("hetu.extensions.objects.save", timelineInput, true)).toEqual(timelineCandidate);
  expect(timeline.invoke("hetu.extensions.objects.save", timelineInput).error.code).toBe("idempotency_conflict");
  for (const [key, patches, code] of [
    ["old-value", [{...patch, before: "其他事件"}], "revision_conflict"],
    ["missing", [{...patch, path: "/events/0/missing"}], "not_found"],
    ["overlap", [patch, {...patch, path: "/events/0"}], "invalid_input"],
    ["schema", [{...patch, after: 123}], "invalid_input"],
  ] as const) expect(timeline.invoke("hetu.extensions.objects.save", {...timelineInput, operation_key: `schema-invalid-${key}`,
    content_patches: patches}, true).error.code).toBe(code);
  expect(response("plugins.invoke", {...timeline.binding, action: "hetu.extensions.objects.save", prepare_work_change: true,
    arguments: {...timeline.saveArgs, operation_key: "schema-new-object-rejected"}}).data.result.status).not.toBe("succeeded");
  expect(response("plugins.invoke", {...timeline.binding, work_ref: drama, action: "hetu.extensions.objects.save", prepare_work_change: true,
    arguments: timelineInput}).status).not.toBe("succeeded");
  expect(timeline.get()).toMatchObject(timeline.initial);
  expect(graph.get()).toMatchObject(graph.initial);
  const references = [timelineCandidate.data.candidate_ref, graphCandidate.data.candidate_ref];
  const client = new Client({name: "schema-candidate-read", version: "1"});
  const transport = new StdioClientTransport({command: machineBinary("hetu-mcp"),
    args: ["--client", "codex", "--collaboration-dir", collaboration], env, stderr: "pipe"} as any);
  transport.stderr?.on("data", () => {});
  try {
    await client.connect(transport);
    const fixedRead = await client.callTool({name: "hetu_call_action", arguments: {action: "hetu.work_changes.state",
      input: {work_ref, management_ref: managementRef, baseline: fixed}}});
    expect(fixedRead.structuredContent).toMatchObject({status: "succeeded", data: state});
    const result = await client.callTool({name: "hetu_plugins_invoke", arguments: {...graph.binding, management_ref: grants.novel,
      action: "hetu.extensions.objects.save", arguments: graphInput, prepare_work_change: true}});
    expect(result.structuredContent).toMatchObject({status: "succeeded", data: {result: graphCandidate}});
  } finally {await client.close();}
  const baseline = call("work_changes.baseline", {selection: {...selection, plugin_candidates: references}}).baseline;
  const calculated = call("work_changes.transform", {baseline, parameters: {}, method: {runtime: "rhai-1.27.0/1", source: `
    let doc = state.documents[0];
    #{documents:[#{document_ref:doc.document_ref,patches:[#{byte_start:0,byte_end:utf8_len("灯塔"),quote:"灯塔",replacement:"航标"}]}],
      plugin_candidates: state.plugin_candidates.map(|candidate| candidate.candidate_ref)}
  `}});
  const proof = {transform: calculationInput, candidate_ref: references[0], result_sha256: computed.execution.result_sha256};
  const graphProof = {transform: graphCalculationInput, candidate_ref: references[1], result_sha256: graphComputed.execution.result_sha256};
  const changeInput = {...calculated.change_input, professional_calculations: [proof, graphProof]};
  expect(response("work_changes.preview", {...changeInput, professional_calculations: [proof, {...graphProof, candidate_ref: references[0]}]}).error.code)
    .toBe("invalid_input");
  expect(response("work_changes.preview", {...changeInput, professional_calculations: [proof, {...graphProof, result_sha256: "0".repeat(64)}]}).error.code)
    .toBe("hetu.stale_evidence");
  expect(response("work_changes.preview", {...changeInput, professional_calculation: proof}).error.code).toBe("invalid_input");
  const {preview} = call("work_changes.preview", changeInput);
  expect(preview.method_calculations.map((row: any) => row.execution)).toEqual([computed.execution, graphComputed.execution]);
  const proposal = call("agent_operations.prepare", {work_ref: undefined, action: "hetu.work_changes.apply", summary: "正文、事件与人物关系同步调整",
    operation_key: "schema-proposal", input: {...changeInput, preview_sha256: preview.preview_sha256, operation_key: "schema-apply"}});
  expect(calculated.preview.plugin_changes).toHaveLength(2);
  const host = await openWorkbenchHost("stdio", page, env, undefined, "draft");
  try {
    const {view} = host;
    await view.getByRole("button", {name: "打开作品 默认小说", exact: true}).press("Enter");
    await navigate(view, "管理方案");
    async function approve(proposal: any) {
      await view.getByRole("button", {name: "刷新管理方案", exact: true}).press("Enter");
      const picker = view.getByRole("combobox", {name: "当前管理方案"});
      await picker.selectOption(proposal.proposal_id, {timeout: 30000});
      await view.getByRole("button", {name: "批准此方案", exact: true}).press("Enter");
      await view.getByRole("button", {name: "确认此审核决定", exact: true}).press("Enter");
      await expect(view.getByRole("button", {name: "复制方案执行请求"})).toBeEnabled({timeout: 30000});
    }
    await approve(proposal);
    await expect(view.getByRole("region", {name: "固定依据"})).toContainText("1 项专业成果仅读取所选的 1 个字段");
    const {result: applied} = call("agent_operations.execute", {work_ref: undefined, proposal_id: proposal.proposal_id,
      proposal_sha256: proposal.proposal_sha256, operation_key: "schema-execute"});
    expect(applied.change.plugin_changes).toHaveLength(2);
    expect(applied.change.method_calculations.map((row: any) => row.execution)).toEqual([computed.execution, graphComputed.execution]);
    const afterTimeline = timeline.get(), afterGraph = graph.get();
    expect(afterTimeline.object.content).toEqual(changedTimeline);
    expect(afterGraph.object.content).toEqual(changedGraph);
    expect(response("work_changes.state", {baseline: fixed}).error.code).toBe("revision_conflict");
    expect(timeline.invoke("hetu.extensions.objects.save", {...timelineInput, operation_key: "schema-stale"}, true).error.code)
      .toBe("revision_conflict");
    const reverse = [timeline, graph].map((item, index) => {
      const input = index ? graph.args(originalGraph, afterGraph) : {...timeline.saveBase(afterTimeline),
        content_patches: [{...patch, before: patch.after, after: patch.before}]};
      const result = item.invoke("hetu.extensions.objects.save", {...input,
        operation_key: `schema-reverse-${index}`}, true);
      expect(result.status, result.error?.message).toBe("succeeded");
      return result.data.candidate_ref;
    });
    const undo = call("agent_operations.prepare", {work_ref: undefined, action: "hetu.work_changes.restore", summary: "撤销同组创作调整",
      operation_key: "schema-undo-proposal", input: {work_ref, change_ref: applied.change_ref, plugin_candidates: reverse, operation_key: "schema-undo"}});
    await approve(undo);
    const {result: restored} = call("agent_operations.execute", {work_ref: undefined, proposal_id: undo.proposal_id,
      proposal_sha256: undo.proposal_sha256, operation_key: "schema-undo-execute"});
    expect(restored.change.restores).toEqual(applied.change_ref);
    expect(timeline.get().object).toMatchObject({content: originalTimeline, revision: 3});
    expect(graph.get().object).toMatchObject({content: originalGraph, revision: 3});
    expect(restored.change.documents).toHaveLength(1);
    const review = call("work_changes.review", {change_ref: applied.change_ref});
    expect(review.method_calculations).toEqual(preview.method_calculations);
    const baseRetention = {outcome: "applied", work_ref, change_ref: applied.change_ref, retain_method_title: "留存方法", operation_key: "schema-retain"};
    expect(response("work_changes.methods.record_use", baseRetention).error.code).toBe("invalid_input");
    expect(response("work_changes.methods.record_use", {...baseRetention, method_candidate_ref: reverse[0]}).error.code).toBe("not_found");
    await navigate(view, "变更历史");
    await view.getByRole("button", {name: /撤销.*2 项专业工程/}).first().press("Enter");
    await view.getByRole("button", {name: "查看被撤销的记录"}).press("Enter");
    for (const [index, title] of ["故事时间线", "人物关系图"].entries()) {
      await view.getByRole("button", {name: `留存 ${title} 的方法`, exact: true}).press("Enter");
      const draft = () => page.evaluate(() => {
        const message = window.harness.messages.at(-1) as {content?: {text?: string}[]};
        return message?.content?.[0]?.text ?? "";
      });
      await expect.poll(draft).toContain(references[index].sha256);
      const message = await draft();
      const handoff = JSON.parse(message.slice(message.indexOf("\n") + 1));
      expect(handoff.fixed_refs).toContainEqual({kind: "work_change", change_ref: applied.change_ref,
        read_action: "hetu.work_changes.review", method_candidate_ref: references[index]});
      expect(handoff.management_ref).toBeDefined();
      managementRef = handoff.management_ref;
      const input = {...baseRetention, retain_method_title: title + "转换", method_candidate_ref: references[index],
        operation_key: `schema-retain-${index}`};
      const plan = call("agent_operations.prepare", {work_ref: undefined, action: "hetu.work_changes.methods.record_use",
        summary: input.retain_method_title, operation_key: `schema-retain-plan-${index}`, input});
      await navigate(view, "管理方案");
      await approve(plan);
      const {result} = call("agent_operations.execute", {work_ref: undefined, proposal_id: plan.proposal_id,
        proposal_sha256: plan.proposal_sha256, operation_key: `schema-retain-execute-${index}`});
      const execution = index ? graphComputed.execution : computed.execution;
      expect(result.record.evidence).toMatchObject({change_ref: applied.change_ref, execution, professional: {candidate_ref: references[index]}});
      expect(call("work_changes.methods.replay", {method_ref: result.record.evidence.retained_method.method_ref})).toMatchObject({reproduced: true, execution});
      if (!index) {
        await navigate(view, "变更历史");
        await view.getByRole("button", {name: /撤销.*2 项专业工程/}).first().press("Enter");
        await view.getByRole("button", {name: "查看被撤销的记录"}).press("Enter");
      }
    }
  } finally {await host.close();}
});

test("专业工程从固定方案和变更历史读完字段对照", async ({page}) => {
  test.setTimeout(240000);
  const folder = await mkdtemp(path.join(tmpdir(), "hetu-professional-comparison-"));
  const workspace = path.join(folder, "work");
  const profile = path.join(folder, "profile");
  const collaboration = path.join(folder, "collaboration");
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
  const {novel, grants} = JSON.parse(fixture.stdout);
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [
    {path: workspace, workspace_id: novel.workspace_id, works: [{work_ref: novel, title: "默认小说"}]},
  ]}));
  const env = {...process.env, HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
    HETU_LOCAL_SETTINGS_DIR: path.join(profile, "LocalSettings"), HETU_COLLABORATION_DIR: collaboration, HETU_PLUGIN_NODE: pluginNode};
  function agent(action: string, input: Record<string, unknown>, management_ref?: unknown) {
    const result = spawnSync(machineBinary("hetu"), ["--client", "codex", "--collaboration-dir", collaboration,
      "call", "hetu." + action, "--input", "-", "--json"], {env, encoding: "utf8",
      input: JSON.stringify({...input, ...(management_ref ? {management_ref} : {})}), timeout: 60000});
    expect(result.error).toBeUndefined();
    return JSON.parse(result.stdout);
  }
  function call(action: string, input: Record<string, unknown>, management_ref?: unknown) {
    const result = agent(action, input, management_ref);
    expect(result.status, result.error?.message).toBe("succeeded");
    return result.data;
  }
  const package_directory = path.join(folder, "package");
  await mkdir(package_directory);
  const plugin_id = "org.hetu.test-review";
  const kind = "scene_review";
  const schema = {type: "object", additionalProperties: false, required: ["description", "segments"],
    properties: {description: {type: "string"}, segments: {type: "array", items: {type: "string"}}}};
  await writeFile(path.join(package_directory, "plugin.json"), JSON.stringify({
    manifest_version: 1, host_api: "1", id: plugin_id, version: "1.0.0", license: "MIT", dependencies: [],
    display: {"zh-CN": "场次核对", en: "Scene review"},
    description: {"zh-CN": "保存场次核对内容", en: "Store a scene review"},
    runtime: {entry: "backend.mjs"},
    contributions: {views: [], data: [{kind, schema_version: "1", schema}],
      actions: [{id: "save_review", title: "保存核对记录", effect: "managed_write", input_schema: {type: "object"}}]},
  }));
  await writeFile(path.join(package_directory, "backend.mjs"), `
    let context;
    export function apply(value) { context = value; }
    export function invoke(action, input) {
      return context.request("hetu.extensions.objects.save",
        {...input, kind: "scene_review", schema_version: "1", title: "雨港场次", source_refs: []});
    }
  `);
  const {package_sha256} = call("plugins.inspect_package", {package_directory});
  const packageState = (action: string) => call("plugins.apply", {action, plugin_id, package_sha256, package_directory,
    expected_sha256: call("plugins.inspect", {}).state_sha256, operation_key: "review-" + action, authorization_note: "隔离验收"});
  packageState("install");
  const binding = {work_ref: novel, plugin_id, package_sha256};
  const {capabilities_sha256} = call("plugins.capabilities", binding, grants.novel);
  expect(agent("plugins.invoke", {...binding, capabilities_sha256, action: "hetu.extensions.objects.save", prepare_work_change: true,
    arguments: {kind, schema_version: "1"}}, grants.novel).error.code).toBe("invalid_input");
  function save(content: unknown, key: string, previous?: any, prepare = false) {
    const result = call("plugins.invoke", {...binding, capabilities_sha256,
      action: "save_review", ...(prepare ? {prepare_work_change: true} : {}),
      arguments: {content, operation_key: key, expected_revision: previous?.object.revision ?? 0,
        expected_sha256: previous?.sha256 ?? "", ...(previous ? {object_id: previous.object.object_id} : {})}}, grants.novel);
    expect(result.result.status, result.result.error?.message).toBe("succeeded");
    return result.result.data;
  }
  const initial = save({description: "原场次说明", segments: Array.from({length: 10}, (_, i) => "原片段 " + i)}, "review-original");
  const marker = "确认换位后保留的结尾";
  const description = "夜班船灯照到站台🌿".repeat(340) + marker;
  const content = {description, segments: Array.from({length: 10}, (_, i) => "新片段 " + i)};
  const {candidate_ref} = save(content, "review-candidate", initial, true);
  const {baseline} = call("work_changes.baseline", {
    work_ref: novel, selection: {plugin_candidates: [candidate_ref]},
  }, grants.novel);
  const {preview, change_input} = call("work_changes.transform", {
    work_ref: novel, baseline, parameters: {},
    method: {runtime: "rhai-1.27.0/1",
      source: "#{documents: [], plugin_candidates: [state.plugin_candidates[0].candidate_ref]}"},
  }, grants.novel);
  expect(preview.plugin_changes[0].content_review.abbreviated).toBe(true);
  const proposal = call("agent_operations.prepare", {action: "hetu.work_changes.apply", summary: "审阅雨港场次调整",
    operation_key: "prepare-review", input: {...change_input, preview_sha256: preview.preview_sha256, operation_key: "apply-review"}}, grants.novel);
  const proposalRef = {proposal_id: proposal.proposal_id, proposal_sha256: proposal.proposal_sha256};
  const select = {candidate_sha256: candidate_ref.sha256};
  const readPlan = (plugin_change: Record<string, unknown>) => call("agent_operations.get", {
    ...proposalRef, source: {plugin_change}}, grants.novel).comparison;
  const first = readPlan(select);
  expect(first.next_offset).toBe(8);
  expect(readPlan({...select, offset: first.next_offset}).next_offset).toBeNull();
  const readDescription = (offset: number) => readPlan({...select, field: {index: 0, side: "after", offset}}).page;
  const descriptionStart = readDescription(0);
  expect(descriptionStart.content + readDescription(descriptionStart.next_range.byte_start).content).toBe(description);
  const readSnapshot = (side: string, offset = 0) => readPlan({...select, snapshot: {side, offset}}).page;
  const originalSnapshot = readSnapshot("before");
  expect(JSON.parse(originalSnapshot.content).content.description).toBe("原场次说明");
  const candidateSnapshot = readSnapshot("after");
  expect(candidateSnapshot.next_range).toBeTruthy();
  const candidateTail = readSnapshot("after", candidateSnapshot.next_range.byte_start);
  expect(candidateTail.sha256).toBe(candidateSnapshot.sha256);
  expect(JSON.parse(candidateSnapshot.content + candidateTail.content)).toEqual({content, schema_version: "1", source_refs: []});
  expect(agent("agent_operations.get", {...proposalRef, source: {plugin_change: {...select, offset: 0, snapshot: {side: "before"}}}},
    grants.novel).error?.code).toBe("invalid_input");
  expect(agent("agent_operations.get", {...proposalRef, source: {plugin_change: {candidate_sha256: "0".repeat(64)}}},
    grants.novel).error?.code).toBe("not_found");

  await page.setViewportSize({width: 520, height: 900});
  await page.emulateMedia({colorScheme: "dark"});
  const host = await openWorkbenchHost("stdio", page, env);
  try {
    const {view} = host;
    await view.getByRole("button", {name: "打开作品 默认小说", exact: true}).press("Enter");
    async function show(label: string) {
      const navigation = view.getByRole("button", {name: "项目导航", exact: true});
      await expect(navigation).toBeVisible({timeout: 15000});
      if (await navigation.getAttribute("aria-expanded") !== "true") await navigation.press("Enter");
      await navigate(view, label);
    }
    await show("管理方案");
    await view.getByRole("combobox", {name: "当前管理方案"}).selectOption(proposal.proposal_id);
    const expand = view.getByRole("button", {name: "查看完整对照", exact: true});
    await expand.press("Enter");
    const details = view.getByRole("region", {name: "完整对照 雨港场次", exact: true});
    await expect(details).toContainText("原场次说明");
    await expect(details).not.toContainText(marker);
    await details.getByRole("button", {name: "查看完整字段", exact: true}).press("Enter");
    const moreField = details.getByRole("button", {name: "继续读取字段", exact: true});
    await expect(moreField).toBeEnabled();
    await moreField.press("Enter");
    await expect(details).toContainText(marker);
    await details.getByRole("button", {name: "继续查看改动", exact: true}).press("Enter");
    await expect(details).toContainText("新片段 9");
    expect(await details.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await details.getByRole("button", {name: "返回专业工程", exact: true}).press("Enter");
    await expect(expand).toBeFocused();
    await view.getByRole("button", {name: "批准此方案", exact: true}).press("Enter");
    await view.getByRole("button", {name: "确认此审核决定", exact: true}).press("Enter");
    await expect(view.getByRole("button", {name: "复制方案执行请求"})).toBeEnabled({timeout: 20000});
    const {result: applied} = call("agent_operations.execute", {...proposalRef, operation_key: "execute-review"}, grants.novel);
    const {change_ref, change} = applied;
    save({description: "之后的新说明", segments: ["后续工程版本"]}, "review-later",
      {object: {revision: change.plugin_changes[0].after.revision, object_id: initial.object.object_id},
        sha256: change.plugin_changes[0].after.sha256});
    packageState("disable");
    const historyRead = call("work_changes.review", {work_ref: novel, change_ref, plugin_change: select}, grants.novel);
    expect(historyRead.comparison).toEqual(first);
    expect(call("work_changes.review", {work_ref: novel, change_ref,
      plugin_change: {...select, snapshot: {side: "after", offset: 0}}}, grants.novel).comparison.page).toEqual(candidateSnapshot);
    expect(readPlan(select)).toEqual(first);
    await show("变更历史");
    await view.getByRole("button", {name: /变更 1 项专业工程/}).press("Enter");
    await view.getByRole("button", {name: "查看完整对照", exact: true}).press("Enter");
    await expect(details).toContainText("原场次说明");
    await details.getByRole("button", {name: "继续查看改动", exact: true}).press("Enter");
    await expect(details).toContainText("新片段 9");
    await expect(details).not.toContainText("后续工程版本");
  } finally {await host.close();}
});

test("stdio 工作台跨三个工作区审阅整组方案并离线回读原句", async ({page}) => {
  test.setTimeout(180000);
  const folder = await mkdtemp(path.join(tmpdir(), "hetu-link-snapshot-"));
  const source = path.join(folder, "source");
  const target = path.join(folder, "target");
  const videoPath = path.join(folder, "video");
  const collaboration = path.join(folder, "collaboration");
  const profile = path.join(folder, "profile");
  const fixture = (workspace: string) => {
    const result = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  };
  const origin = fixture(source);
  const destination = fixture(target);
  const production = fixture(videoPath);
  const env = {
    ...process.env, HETU_DESKTOP_PROFILE: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "LocalSettings"),
    HETU_PLUGIN_STATE_DIR: profile, HETU_COLLABORATION_DIR: collaboration, HETU_PLUGIN_NODE: pluginNode,
  };
  await mkdir(profile);
  const roots = [
    {path: source, workspace_id: origin.novel.workspace_id, works: [{work_ref: origin.novel, title: "默认小说"}]},
    {path: target, workspace_id: destination.drama.workspace_id, works: [{work_ref: destination.drama, title: "默认剧本"}]},
    {path: videoPath, workspace_id: production.video.workspace_id, works: [{work_ref: production.video, title: "默认视频"}]},
  ];
  const library = path.join(profile, "creative-library.json");
  const removed = [origin.drama, origin.video, destination.novel, destination.video, production.novel, production.drama]
    .map(work => JSON.stringify([work.workspace_id, work.kind, work.object_id]));
  const register = (entries: typeof roots) => writeFile(library, JSON.stringify({schema_version: 1, roots: entries, removed}));
  await register(roots);
  const agent = (action: string, input: unknown) => {
    const result = spawnSync(machineBinary("hetu"), ["--client", "codex", "--collaboration-dir", collaboration,
      "call", "hetu." + action, "--input", "-", "--json"], {env, encoding: "utf8", input: JSON.stringify(input)});
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return JSON.parse(result.stdout).data;
  };
  const sourceRef = agent("works.get", {work_ref: origin.novel, management_ref: origin.grants.novel}).summary.fixed_ref;
  const targetRef = agent("works.get", {work_ref: destination.drama, management_ref: destination.grants.drama}).summary.fixed_ref;
  const episode = agent("drama.projects.get", {project_id: destination.drama.object_id, management_ref: destination.grants.drama}).episodes[0].episode;
  const dramaServer = await AppServer.open(machineBinary("hetu-app-server"), target);
  try {
    const request = (action: string, input: unknown) =>
      dramaServer.request("workspace/request", {action, contract_revision: "1", input});
    const script = await request("hetu.documents.get", {document_id: episode.document_id});
    expect(script.status, JSON.stringify(script)).toBe("succeeded");
    const save = await request("hetu.documents.save", {document_id: episode.document_id,
      base_revision_id: script.data.revision.revision_id, source_format: "fountain", operation_key: "add-unmapped-scene",
      content: script.data.content + "\n\nINT. 船舱 - 黎明\n\n江岚将未寄出的信压在船灯下。🌿"});
    expect(save.status, JSON.stringify(save)).toBe("succeeded");
  } finally {await dramaServer.close();}
  const {scenes: [scene, candidateScene]} = agent("documents.scene_index", {work_ref: destination.drama,
    document_id: episode.document_id, management_ref: destination.grants.drama});
  const package_directory = path.resolve("../../plugins/timeline/dist");
  const plugin = agent("plugins.inspect_package", {package_directory});
  const {package_sha256} = plugin;
  const plugin_id = plugin.manifest.id;
  agent("plugins.apply", {action: "install", plugin_id, package_sha256, package_directory,
    expected_sha256: agent("plugins.inspect", {}).state_sha256, operation_key: "install-scene-timeline",
    authorization_note: "隔离验收"});
  const scriptScope = {work_ref: destination.drama, management_ref: destination.grants.drama, plugin_id, package_sha256};
  const capabilities = agent("plugins.capabilities", scriptScope);
  const saved = agent("plugins.invoke", {...scriptScope, capabilities_sha256: capabilities.capabilities_sha256,
    action: "hetu.extensions.objects.save",
    arguments: {kind: capabilities.types[0].kind, title: "渡口场次时间线", schema_version: "1",
      content: {events: [{id: "e1", title: "灯光亮起", time: "入夜", description: ""}]},
      source_refs: [{kind: "document", work_ref: destination.drama, ...scene.document_ref}],
      expected_revision: 0, expected_sha256: "", operation_key: "fixed-scene-timeline"}}).result;
  expect(saved.status, JSON.stringify(saved.error)).toBe("succeeded");
  const professionalField = {work_ref: destination.drama, owner_plugin_id: plugin_id,
    object_id: saved.data.object.object_id, path: "/events/0/title"};
  const search = {work_ref: origin.novel, management_ref: origin.grants.novel,
    phrases: ["灯塔在黎明前亮起。"]};
  const cliHits = agent("documents.find_passages", search);
  const searchMcp = new Client({name: "work-change-passage-search", version: "1"});
  const transport = new StdioClientTransport({command: machineBinary("hetu-mcp"),
    args: ["--client", "codex", "--collaboration-dir", collaboration], env, stderr: "pipe"} as any);
  transport.stderr?.on("data", () => {});
  try {
    await searchMcp.connect(transport);
    const mcpHits = await searchMcp.callTool({name: "hetu_call_action",
      arguments: {action: "hetu.documents.find_passages", input: search}});
    expect(mcpHits.structuredContent).toMatchObject({status: "succeeded", data: cliHits});
  } finally {await searchMcp.close();}
  expect(cliHits.passages).toHaveLength(1);
  const selectedPassage = cliHits.passages[0].range;
  const {document_id, document_ref, byte_start, byte_end} = selectedPassage;
  expect(document_id).toBe(origin.document.revision.document_id);
  const passage_mappings = [{
    source: {document_ref, range: {byte_start, byte_end}},
    scene: {document_ref: scene.document_ref, range: scene.range},
  }];
  const proposal = agent("agent_operations.prepare", {
    management_ref: destination.grants.drama, related_management_ref: origin.grants.novel,
    action: "hetu.work_links.create", operation_key: "prepare-link", summary: "固定改编依据",
    input: {relation: "adaptation", source_ref: sourceRef, target_ref: targetRef, passage_mappings, operation_key: "create-link"},
  });
  const approve = async (workspace: string, management_ref: unknown, plan: typeof proposal, key: string) => {
    const core = await AppServer.open(machineBinary("hetu-app-server"), workspace);
    try {
      const result = await core.request("workspace/request", {action: "hetu.agent_operations.decide", contract_revision: "1",
        input: {proposal_id: plan.proposal_id, proposal_sha256: plan.proposal_sha256,
          expected_state_revision: plan.state_revision, decision: "approve", operation_key: "approve-" + key}});
      expect(result.status, JSON.stringify(result)).toBe("succeeded");
    } finally {await core.close();}
    return agent("agent_operations.execute", {management_ref, proposal_id: plan.proposal_id,
      proposal_sha256: plan.proposal_sha256, operation_key: "execute-" + key}).result;
  };
  const committed = await approve(target, destination.grants.drama, proposal, "adaptation");
  const videoTarget = agent("works.get", {work_ref: production.video, management_ref: production.grants.video}).summary.fixed_ref;
  const videoPlan = (action: string, input: unknown, key: string) => agent("agent_operations.prepare", {
    management_ref: production.grants.video, related_management_ref: destination.grants.drama,
    action: "hetu." + action, input, operation_key:"prepare-" + key, summary:"固定制作依据",
  });
  const link = await approve(videoPath, production.grants.video,
    videoPlan("work_links.create", {relation:"production",source_ref:targetRef,target_ref:videoTarget,operation_key:"production"}, "production"), "production");
  const existing = agent("video.media.get", {management_ref:production.grants.video,work_ref:production.video,media_ref:production.first}).media;
  const registeredMedia = await approve(videoPath, production.grants.video,
    videoPlan("video.media.save", {
      work_ref:production.video,video_episode_id:production.episode_id,asset_ref:existing.asset_ref,
      title:"跨工作区固定镜头",purpose:"clip",stream_index:existing.stream_index,time_base:existing.time_base,
      duration_ticks:existing.duration_ticks,script_scene:{work_ref:destination.drama,...passage_mappings[0].scene},
      operation_key:"media",
    }, "media"), "media");
  const videoScope = {management_ref: production.grants.video, related_management_refs: [destination.grants.drama]};
  const videoBasis = agent("work_changes.baseline", {...videoScope, work_ref: production.video, selection: {
    include_episode_directory: true,
    impact: [{
      media_origin: {media_ref: registeredMedia.media_ref, range: {start_tick: 100, end_tick: 500}},
      scene_candidates: [{work_ref: destination.drama, document_ref: candidateScene.document_ref, range: candidateScene.range,
        reason: "所选片段内的船灯可能对应此场次。"}],
    }],
  }});
  const videoTrial = agent("work_changes.transform", {...videoScope, work_ref: production.video, baseline: videoBasis.baseline,
    parameters: {}, method: {runtime: "rhai-1.27.0/1", source: `
      let positions = [];
      for episode in state.episode_directory {
        positions.push(#{episode_id: episode.episode_id, revision: episode.revision,
          sha256: episode.sha256, archived: episode.archived});
      }
      positions.push(#{new_episode: #{title: "船灯试剪", brief: "从固定视频区间核对场次"}});
      #{documents: [], structure: #{expected: state.structure.expected, episodes: positions}}
    `},
  });
  const videoReview = agent("agent_operations.prepare", {...videoScope, action: "hetu.work_changes.apply",
    operation_key: "prepare-video-review", summary: "从固定视频区间核对候选场次",
    input: {...videoTrial.change_input, preview_sha256: videoTrial.preview.preview_sha256, operation_key: "apply-video-review"},
  });
  const {works} = agent("collaboration.library", {});
  const authorized = (kind: string, title: string) => {
    const row = works.find((entry: any) => entry.work_ref.kind === kind && entry.title === title && entry.authorized);
    expect(row, title).toBeTruthy();
    return row;
  };
  const novelEntry = authorized("novel", "默认小说");
  const dramaEntry = authorized("drama", "默认剧本");
  const videoEntry = authorized("video", "默认视频");
  const machineScope = {management_ref: novelEntry.management_ref,
    related_management_refs: [dramaEntry.management_ref, videoEntry.management_ref]};
  const adaptations = agent("work_links.list", {...machineScope, work_ref: novelEntry.work_ref});
  const productions = agent("work_links.list", {work_ref: dramaEntry.work_ref, management_ref: dramaEntry.management_ref,
    related_management_refs: [videoEntry.management_ref]});
  expect(adaptations.checked_target_work_refs).toEqual(expect.arrayContaining([dramaEntry.work_ref, videoEntry.work_ref]));
  expect(adaptations.links).toHaveLength(1);
  expect(productions.links).toHaveLength(1);
  const adaptationLink = adaptations.links[0].link;
  const productionLink = productions.links[0].link;
  expect(adaptationLink.target_ref.work_ref).toEqual(dramaEntry.work_ref);
  expect(productionLink.target_ref.work_ref).toEqual(videoEntry.work_ref);
  const unmappedPassage = "\n江岚合上旧日记。🌿";
  const located = agent("documents.find_passages", {work_ref: novelEntry.work_ref, management_ref: novelEntry.management_ref,
    phrases: ["灯塔在黎明前亮起。" + unmappedPassage]});
  expect(located.passages).toHaveLength(1);
  const {document_ref: impactSource, byte_start: passageStart, byte_end: passageEnd} = located.passages[0].range;
  const basis = agent("work_changes.baseline", {...machineScope, work_ref: origin.novel, selection: {
      document_ids: [document_id],
      document_ranges: [selectedPassage],
      impact_plugin_fields: [professionalField],
      impact: [{document_ref: impactSource, byte_start: passageStart, byte_end: passageEnd, include_passage_coverage: true,
        adaptation_link_id: adaptationLink.link_id, production: {link_id: productionLink.link_id},
        script_plugins: [{owner_plugin_id: plugin_id, object_id: professionalField.object_id}],
        scene_candidates: [{work_ref: destination.drama, document_ref: candidateScene.document_ref, range: candidateScene.range,
          reason: "船灯可能呼应原著开头的灯塔。"}]}],
    }});
  const [effect] = basis.impact;
  expect(effect.adaptation.link_ref.link_id).toBe(committed.link.link_id);
  expect(effect.production.link_ref.link_id).toBe(link.link.link_id);
  expect(effect.media.find((item: any) => item.media_ref.media_id === registeredMedia.media_ref.media_id)?.status).toBe("registered");
  expect(effect.scripts[0].scenes[0].document_ref).toEqual(scene.document_ref);
  expect(effect.passage_coverage).toEqual({status: "partial", gaps: [{
    byte_start: byte_end, byte_end: passageEnd, quote: unmappedPassage,
  }]});
  expect(effect.scene_candidates[0].scene.range).toEqual(candidateScene.range);
  expect(effect.scripts[0].scenes).toHaveLength(1);
  const fixedState = agent("work_changes.state", {...machineScope, work_ref:origin.novel, baseline:basis.baseline});
  expect(fixedState.state.impact_plugin_details).toMatchObject([{
    object_ref: {object_id: professionalField.object_id, sha256: saved.data.sha256},
    fields: [{path: professionalField.path, value: "灯光亮起"}],
  }]);
  const transform = {...machineScope, work_ref:origin.novel, baseline:basis.baseline,
    expected_state_sha256: fixedState.state_sha256,
    parameters:{start: byte_start, end: byte_end}, method:{runtime:"rhai-1.27.0/1",source:`
      if state.impact_plugin_details[0].fields[0].value != "灯光亮起" { throw "场次时间线已变化"; }
      #{documents:[#{document_ref:state.documents[0].document_ref,patches:[#{
        byte_start:parameters.start,byte_end:parameters.end,quote:"灯塔在黎明前亮起。",replacement:"灯塔在雨中亮起。"
      }]}]}
    `}};
  const comparison = new Client({name: "work-change-transform-feedback", version: "1"});
  const comparisonTransport = new StdioClientTransport({command: machineBinary("hetu-mcp"),
    args: ["--client", "codex", "--collaboration-dir", collaboration], env, stderr: "pipe"} as any);
  comparisonTransport.stderr?.on("data", () => {});
  const trial = agent("work_changes.transform", transform);
  try {
    await comparison.connect(comparisonTransport);
    const trialTool = (input: unknown) => comparison.callTool({name: "hetu_call_action",
      arguments: {action: "hetu.work_changes.transform", input}});
    const wrongField = {...transform, method: {...transform.method,
      source: transform.method.source.replace(".fields[0]", ".fields[1]")}};
    const failed = await trialTool(wrongField);
    expect(failed.structuredContent).toMatchObject({error: {transform_diagnostic: {
      phase: "execute", line: expect.any(Number), column: expect.any(Number),
    }}});
    const corrected = await trialTool(transform);
    expect(corrected.structuredContent).toMatchObject({status: "succeeded", data: {
      execution: trial.execution, change_input: trial.change_input,
      preview: {preview_sha256: trial.preview.preview_sha256},
    }});
  } finally {await comparison.close();}
  expect(agent("documents.get", {management_ref: machineScope.management_ref, document_id}).content)
    .toContain("灯塔在黎明前亮起。");
  const review = agent("agent_operations.prepare", {...machineScope, action:"hetu.work_changes.apply",
    operation_key:"prepare-review",summary:"复核三部作品后修改原句",
    input:{...trial.change_input,preview_sha256:trial.preview.preview_sha256,operation_key:"apply-review"},
  });
  const reference = {proposal_id:review.proposal_id,proposal_sha256:review.proposal_sha256};
  const authorReview = await AppServer.open(machineBinary("hetu-app-server"), source);
  try {
    const registrations = roots.slice(1).map(entry => ({
      work_ref: entry.works[0].work_ref,
      workspace_path: entry.path,
    }));
    const params = {work_ref: origin.novel, proposal: reference, registrations,
      request: {action: "hetu.agent_operations.get", contract_revision: "1", input: reference}};
    await expect(authorReview.request("workspace/review_targets", {work_ref: origin.novel,
      proposal: {...reference, proposal_sha256: "0".repeat(64)}})).rejects.toThrow();
    await expect(authorReview.request("workspace/review", {...params, registrations: [
      registrations[0], {...registrations[1], workspace_path: source},
    ]})).rejects.toThrow();
    await expect(authorReview.request("workspace/review", {...params, registrations: [
      ...registrations, {work_ref: origin.novel, workspace_path: source},
    ]})).rejects.toThrow();
    await expect(authorReview.request("workspace/review", {...params,
      request: {...params.request, action: "hetu.documents.get"},
    })).rejects.toThrow("不属于所选方案的作者审阅");
  } finally {await authorReview.close();}
  for (const ready of [false, true]) {
    await register(ready ? roots : roots.slice(0, 2));
    let decisionCalls = 0;
    const host = await openWorkbenchHost("stdio", page, env, async (method, args, run) => {
      if (method === "management" && args[0] === "commit") {
        decisionCalls++;
        const committed = await run();
        if (decisionCalls === 1) throw Error("隔离验收：作者决定已提交，回执丢失。");
        return committed;
      }
      return run();
    });
    try {
      const {view} = host;
      await view.getByRole("button", {name:"打开作品 默认小说",exact:true}).press("Enter");
      const navigation = view.getByRole("button", {name:"项目导航",exact:true});
      await expect(navigation).toBeVisible({timeout:15000});
      if (await navigation.getAttribute("aria-expanded") !== "true") await navigation.press("Enter");
      await navigate(view,"管理方案");
      await view.getByRole("combobox",{name:"当前管理方案"}).selectOption(review.proposal_id);
      const impact = view.getByRole("region",{name:"跨作品影响",exact:true});
      const approveButton = view.getByRole("button",{name:"批准此方案",exact:true});
      if (!ready) {
        await expect(impact).toContainText("创作对象尚未登记");
        await expect(approveButton).toBeDisabled();
        continue;
      }
      await expect(impact).toContainText("跨工作区固定镜头");
      const gaps = impact.getByRole("region", {name: "原文缺少场次映射"});
      await expect(gaps).toContainText("核对范围为分集目录。");
      await expect(gaps.locator("blockquote")).toHaveText(unmappedPassage.trim());
      await expect(view.getByRole("region", {name: "固定依据"})).toContainText("已选取 1 项关联专业成果中的 1 个字段。");
      const professionalButton = impact.getByRole("button", {name: "查看成果", exact: true});
      await professionalButton.press("Enter");
      const professional = impact.getByRole("region", {name: "固定成果 渡口场次时间线"});
      await expect(professional.getByRole("list", {name: "已匹配的来源"})).toContainText("雾港初见");
      await professional.locator("summary").press("Enter");
      await expect(professional.locator("pre")).toContainText("灯光亮起");
      await professional.getByRole("button", {name: "返回影响结果", exact: true}).press("Enter");
      await expect(professionalButton).toBeFocused();
      await impact.locator("summary").filter({hasText: scene.heading}).press("Enter");
      await expect(impact.getByLabel("固定场次原文")).toContainText("江岚合上日记");
      await impact.getByRole("button",{name:"返回场次列表"}).press("Enter");
      const candidates = impact.getByRole("region", {name: "待核对场次"});
      await expect(candidates.getByText("Agent 判断 船灯可能呼应原著开头的灯塔。")).toBeVisible();
      const candidate = candidates.locator("summary").filter({hasText: candidateScene.heading});
      await candidate.press("Enter");
      await expect(candidates.getByLabel("固定场次原文")).toContainText("江岚将未寄出的信压在船灯下。");
      await candidates.getByRole("button", {name: "返回场次列表"}).press("Enter");
      await expect(candidate).toBeFocused();
      const mediaButton = impact.getByRole("button",{name:"查看整段",exact:true});
      await mediaButton.press("Enter");
      const player = impact.getByLabel("跨工作区固定镜头",{exact:true});
      await expect.poll(() => player.evaluate(element => (element as HTMLVideoElement).videoWidth)).toBeGreaterThan(0);
      await impact.getByRole("button",{name:"返回影响结果",exact:true}).press("Enter");
      await expect(mediaButton).toBeFocused();
      await approveButton.press("Enter");
      await view.getByRole("button",{name:"确认此审核决定",exact:true}).press("Enter");
      await expect(view.getByRole("alert")).toContainText("作者决定已提交，回执丢失。");
      await view.getByRole("button", {name: "刷新管理方案", exact: true}).press("Enter");
      await view.getByRole("button", {name: "恢复原审核决定", exact: true}).press("Enter");
      await expect(view.getByRole("button",{name:"复制方案执行请求"})).toBeEnabled({timeout:20000});
      expect(decisionCalls).toBe(1);
      const executed = agent("agent_operations.execute", {...machineScope,...reference,operation_key:"execute-review"});
      expect(executed.state).toBe("executed");
      expect(agent("documents.get",{management_ref:origin.grants.novel,document_id}).content).toContain("灯塔在雨中亮起。");
    } finally {await host.close();}
  }
  const videoHost = await openWorkbenchHost("stdio", page, env);
  try {
    const {view} = videoHost;
    await view.getByRole("button", {name: "打开作品 默认视频", exact: true}).press("Enter");
    const navigation = view.getByRole("button", {name: "项目导航", exact: true});
    await expect(navigation).toBeVisible({timeout: 15000});
    if (await navigation.getAttribute("aria-expanded") !== "true") await navigation.press("Enter");
    await navigate(view, "管理方案");
    await view.getByRole("combobox", {name: "当前管理方案"}).selectOption(videoReview.proposal_id);
    const impact = view.getByRole("region", {name: "跨作品影响", exact: true});
    await expect(impact).toContainText("缺少来源映射");
    const candidates = impact.getByRole("region", {name: "待核对场次"});
    await candidates.locator("summary").filter({hasText: candidateScene.heading}).press("Enter");
    await expect(candidates.getByLabel("固定场次原文")).toContainText("江岚将未寄出的信压在船灯下。");
    const mediaButton = impact.getByRole("button", {name: "查看所选区间", exact: true});
    await mediaButton.press("Enter");
    const player = impact.locator("video").and(impact.getByLabel("跨工作区固定镜头", {exact: true}));
    await expect.poll(() => player.evaluate(element => (element as HTMLVideoElement).videoWidth)).toBeGreaterThan(0);
    await impact.getByRole("button", {name: "返回影响结果", exact: true}).press("Enter");
    await expect(mediaButton).toBeFocused();
  } finally {await videoHost.close();}
  await rename(source, path.join(folder, "offline"));
  for (const [width, colorScheme] of [[1280, "light"], [520, "dark"]] as const) {
    await page.setViewportSize({width, height: 900});
    await page.emulateMedia({colorScheme});
    const host = await openWorkbenchHost("stdio", page, env);
    try {
      const {view} = host;
      await view.getByRole("button", {name: "打开作品 默认剧本", exact: true}).press("Enter");
      const navigation = view.getByRole("button", {name: "项目导航", exact: true});
      await expect(navigation).toBeVisible({timeout: 15000});
      if (await navigation.getAttribute("aria-expanded") !== "true") await navigation.press("Enter");
      await navigate(view, "关联作品");
      await view.getByRole("button", {name: "查看固定依据", exact: true}).press("Enter");
      await expect(view.getByText("正在查看已保存的来源资料。来源是否有新版尚未核对。", {exact: true})).toBeVisible();
      await expect(view.getByRole("article", {name: "固定关联作品资料"})).toContainText("默认小说");
      await view.getByText("改编依据原句", {exact: true}).click();
      await expect(view.locator("blockquote")).toContainText("灯塔在黎明前亮起。");
      await view.getByRole("button", {name: "返回关联列表", exact: true}).press("Enter");
      await expect(view.getByRole("button", {name: "查看固定依据", exact: true})).toBeVisible();
    } finally {await host.close();}
  }
});

test("stdio 从真实编辑器选择多份草稿并试算", async ({page}) => {
  test.setTimeout(150000);
  const folder = await mkdtemp(path.join(tmpdir(), "hetu-selected-draft-trial-"));
  const workspace = path.join(folder, "work");
  const collaboration = path.join(folder, "collaboration");
  const profile = path.join(folder, "profile");
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
  const {novel} = JSON.parse(fixture.stdout);
  const env = {
    ...process.env, HETU_DESKTOP_PROFILE: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "LocalSettings"),
    HETU_PLUGIN_STATE_DIR: profile, HETU_COLLABORATION_DIR: collaboration, HETU_PLUGIN_NODE: pluginNode,
  };
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [
    {path: workspace, workspace_id: novel.workspace_id, works: [{work_ref: novel, title: "默认小说"}]},
  ]}));
  const core = await AppServer.open(machineBinary("hetu-app-server"), workspace);
  const author = async (action: string, input: unknown) => {
    const result = await core.request("workspace/request", {action: "hetu." + action, input, contract_revision: "1"});
    expect(result.status, JSON.stringify(result)).toBe("succeeded");
    return result.data;
  };
  const agent = (action: string, input: unknown) => {
    const result = spawnSync(machineBinary("hetu"), ["--workspace", workspace, "call", "hetu." + action, "--input", "-", "--json"],
      {env, encoding: "utf8", input: JSON.stringify(input)});
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return JSON.parse(result.stdout).data;
  };
  try {
    const titles = ["第一章 灯塔", "第二章 海岸", "第三章 旧仓库"];
    const originals = ["原著甲", "原著乙", "原著丙"];
    const drafts = ["甲稿🌿", "乙稿🍀", "丙稿🌊"];
    const references: {document_id: string; revision_id: string}[] = [];
    for (const [index, title] of titles.entries()) {
      const {revision} = await author("documents.create", {kind: "novel_chapter", title, source_format: "markdown",
        content: originals[index], operation_key: "draft-chapter-" + index});
      references.push(revision);
    }
    const bufferPath = (index: number) =>
      path.join(profile, "buffers", novel.workspace_id, novel.object_id, references[index].document_id + ".json");
    let changing = false;
    const host = await openWorkbenchHost("stdio", page, env, async (method, args, execute) => {
      if (changing && method === "workChanges" && args[0] === "captureDrafts") {
        changing = false;
        const file = bufferPath(0);
        const previous = JSON.parse(await readFile(file, "utf8"));
        await writeFile(file, JSON.stringify({...previous, content: "甲稿🌿后来编辑"}));
      }
      return execute();
    }, "draft");
    try {
      const {view} = host;
      await page.setViewportSize({width: 520, height: 900});
      await view.getByRole("button", {name: "打开作品 默认小说", exact: true}).press("Enter");
      await view.locator("#root").evaluate(async () => {
        const settings = await window.hetuDesktop.settings("preferences");
        await window.hetuDesktop.settings("update", {expected_revision: settings.revision, patch: {autosave: false}});
      });
      await view.getByRole("button", {name: "打开章节目录"}).click();
      const menu = view.locator('summary[aria-label="文稿操作"]');
      await expect(menu).toBeVisible();
      const menuAction = async (name: string) => {
        const button = view.getByRole("button", {name, exact: true});
        if (!(await button.isVisible())) await menu.click();
        await button.click();
      };
      for (const [index, title] of titles.entries()) {
        const chapter = view.getByRole("navigation", {name: "文稿目录"}).getByRole("button", {name: title, exact: true});
        const directory = view.getByRole("button", {name: "卷章目录", exact: true});
        if (!(await chapter.isVisible())) await directory.click();
        await chapter.click();
        const editing = view.getByRole("textbox", {name: "文稿编辑", exact: true});
        await expect(editing).toContainText(originals[index]);
        await editing.press("ControlOrMeta+a");
        await page.keyboard.insertText(drafts[index]);
        await menuAction("保留草稿并继续阅读");
        await expect(view.getByRole("button", {name: "恢复编辑"})).toBeVisible();
        expect((await author("documents.get", {document_id: references[index].document_id})).content).toBe(originals[index]);
      }
      const lastBuffer = JSON.parse(await readFile(bufferPath(2), "utf8"));
      await writeFile(bufferPath(2), JSON.stringify({...lastBuffer, pending: {operation_key: "pending-third"}}));
      await menuAction("选择未保存稿试算");
      const chooser = view.getByRole("dialog", {name: "选择未保存稿试算"});
      const submit = chooser.getByRole("button", {name: "交给 AI 试算"});
      await expect(chooser.getByRole("checkbox", {name: /第三章 旧仓库.*保存结果待确认/})).toBeDisabled();
      const selectFirstTwo = async () => {
        await chooser.getByRole("checkbox", {name: titles[0]}).check();
        await chooser.getByRole("checkbox", {name: titles[1]}).check();
        await expect(chooser.getByRole("checkbox", {name: titles[2]})).not.toBeChecked();
      };
      await selectFirstTwo();
      changing = true;
      await submit.click();
      await expect(chooser.getByRole("alert")).toContainText("草稿已变化");
      expect(await page.evaluate(() => window.harness.messages.length)).toBe(0);
      await chooser.getByRole("button", {name: "重新读取草稿"}).click();
      await selectFirstTwo();
      await submit.click();
      const message = () => page.evaluate(() => (window.harness.messages.at(-1) as {content?: {text: string}[]} | undefined)?.content?.[0]?.text);
      await expect.poll(message).toContain("draft_refs");
      await expect(chooser).toBeHidden();
      const handoffText = (await message())!;
      expect(handoffText).toContain("hetu.work_changes.state");
      for (const draft of drafts) expect(handoffText).not.toContain(draft);
      const handoff = JSON.parse(handoffText.slice(handoffText.indexOf("\n{") + 1));
      const selectedDrafts = handoff.fixed_refs.filter((row: any) => row.kind === "work_change_draft");
      expect(selectedDrafts.map((row: any) => row.document_ref.document_id)).toEqual(
        [references[0].document_id, references[1].document_id]);
      const read = handoff.fixed_refs.find((row: any) => row.kind === "work_change_baseline").read_request;
      expect(read.action).toBe("hetu.work_changes.state");
      const {baseline} = read.input;
      expect(baseline.selection.document_ids).toEqual([references[0].document_id, references[1].document_id]);
      const readDraft = (draft_ref: unknown) => agent("work_changes.drafts.read", {work_ref: novel, draft_ref});
      expect(readDraft(baseline.selection.draft_refs[0]).page.content).toBe("甲稿🌿后来编辑");
      expect(readDraft(baseline.selection.draft_refs[1]).page.content).toBe("乙稿🍀");
      const projection = agent(read.action.replace(/^hetu\./, ""), read.input);
      expect(projection.state.documents.map((row: any) => row.content)).toEqual(["甲稿🌿后来编辑", "乙稿🍀"]);
      const readThroughMcp = async () => {
        const client = new Client({name: "hetu-fixed-draft-reader", version: "1"});
        const transport = new StdioClientTransport({
          command: machineBinary("hetu-mcp"),
          args: ["--client", "codex", "--collaboration-dir", collaboration, "--work-ref", JSON.stringify(novel)],
          stderr: "pipe",
        });
        transport.stderr?.on("data", () => {});
        try {
          await client.connect(transport);
          const result = await client.callTool({name: "hetu_call_action", arguments: read});
          return result.structuredContent;
        } finally {
          await client.close();
        }
      };
      expect(await readThroughMcp()).toMatchObject({
        status: "succeeded", data: {state: projection.state, state_sha256: projection.state_sha256},
      });
      const trial = agent("work_changes.transform", {work_ref: novel, baseline, parameters: {},
        expected_state_sha256: projection.state_sha256,
        method: {runtime: projection.runtime, source: `let documents = [];
          for doc in state.documents {
            documents.push(#{document_ref:doc.document_ref,patches:[#{
              byte_start:0,byte_end:utf8_len(doc.content),quote:doc.content,replacement:"试算结果"
            }]});
          }
          #{documents:documents}`},
      });
      expect(trial.draft_only).toBe(true);
      expect(trial.change_input).toBeUndefined();
      expect(trial.preview.documents.map((row: any) => row.patches[0].quote)).toEqual(["甲稿🌿后来编辑", "乙稿🍀"]);
      for (const [index, reference] of references.entries())
        expect((await author("documents.get", {document_id: reference.document_id})).content).toBe(originals[index]);
      await expect(menu).toBeFocused();
      await menuAction("选择未保存稿试算");
      await selectFirstTwo();
      const {document_id, revision_id} = references[1];
      await author("documents.save", {document_id, base_revision_id: revision_id,
        content: "第二章的外部新修订", source_format: "markdown", operation_key: "change-selected-base"});
      expect(await readThroughMcp()).toMatchObject({status: "blocked", error: {code: "revision_conflict"}});
      await submit.click();
      await expect(chooser.getByRole("alert")).toContainText("「第二章 海岸」的正式基线已更新");
      expect(await page.evaluate(() => window.harness.messages.length)).toBe(1);
      expect(JSON.parse(await readFile(bufferPath(1), "utf8")).content).toBe("乙稿🍀");
      await chooser.getByRole("button", {name: "取消"}).click();
      await expect(chooser).toBeHidden();
      const chapter = view.getByRole("navigation", {name: "文稿目录"}).getByRole("button", {name: titles[0], exact: true});
      if (!(await chapter.isVisible())) await view.getByRole("button", {name: "卷章目录", exact: true}).click();
      await chapter.click();
      await expect(view.getByRole("button", {name: "恢复编辑"})).toBeVisible();
      await menuAction("阅读");
      const trialSelection = async (source: string, quote: string, select: () => Promise<void>) => {
        const before = await page.evaluate(() => window.harness.messages.length);
        await select();
        await page.keyboard.press("Shift+F10");
        const item = view.getByRole("menuitem", {name: "让 AI 试算选区", exact: true});
        await expect(item).toBeEnabled();
        await item.press("Enter");
        await expect.poll(() => page.evaluate(() => window.harness.messages.length)).toBe(before + 1);
        const prompt = (await message())!;
        expect(prompt).toContain("work_change_baseline");
        expect(prompt).not.toContain(quote);
        const input = JSON.parse(prompt.slice(prompt.indexOf("\n{") + 1));
        const bound = input.fixed_refs.find((row: any) => row.kind === "work_change_baseline");
        expect(bound.read_request).toEqual({
          action: "hetu.work_changes.state", input: {work_ref: bound.work_ref, baseline: bound.baseline},
        });
        const projected = agent("work_changes.state", bound.read_request.input);
        const start = Buffer.byteLength(source.slice(0, source.indexOf(quote)));
        expect(projected.state.documents[0].ranges).toEqual([
          {byte_start: start, byte_end: start + Buffer.byteLength(quote), content: quote},
        ]);
        const result = agent("work_changes.transform", {work_ref: bound.work_ref, baseline: bound.baseline,
          expected_state_sha256: projected.state_sha256, parameters: {}, method: {runtime: projected.runtime,
            source: `let item = state.documents[0]; let range = item.ranges[0];
              #{documents:[#{document_ref:item.document_ref,patches:[#{byte_start:range.byte_start,
                byte_end:range.byte_end,quote:range.content,replacement:"替换"}]}]}`},
        });
        expect(result.preview.documents[0].patches[0].quote).toBe(quote);
        return result;
      };
      const reader = view.locator(".manuscript-scroll").getByText(originals[0], {exact: true});
      await expect(reader).toBeVisible();
      const readingSurface = view.locator(".manuscript-stage");
      expect((await trialSelection(originals[0], "著甲", async () => {
        await readingSurface.focus();
        await reader.evaluate(element => {
          const text = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()!;
          const range = element.ownerDocument.createRange();
          range.setStart(text, 1);
          range.setEnd(text, 3);
          const selection = element.ownerDocument.getSelection()!;
          selection.removeAllRanges();
          selection.addRange(range);
        });
      })).change_input).toBeDefined();
      await view.getByRole("button", {name: "恢复编辑"}).click();
      const activeEditor = view.getByRole("textbox", {name: "文稿编辑", exact: true});
      await expect(activeEditor).toContainText("甲稿🌿后来编辑");
      const draftResult = await trialSelection("甲稿🌿后来编辑", "🌿", async () => {
        for (const key of ["ControlOrMeta+a", "ArrowLeft", "ArrowRight", "ArrowRight", "Shift+ArrowRight"])
          await activeEditor.press(key);
      });
      expect(draftResult.draft_only).toBe(true);
      expect(draftResult.change_input).toBeUndefined();
      expect((await author("documents.get", {document_id: references[0].document_id})).content).toBe(originals[0]);
    } finally {await host.close();}
  } finally {await core.close();}
});

test("stdio 工作台审阅设定到镜头及媒体到原著的固定影响", async ({page}) => {
  test.setTimeout(150000);
  await page.setViewportSize({width: 520, height: 900});
  const folder = await mkdtemp(path.join(tmpdir(), "hetu-work-impact-"));
  const workspace = path.join(folder, "work");
  const collaboration = path.join(folder, "collaboration");
  const profile = path.join(folder, "profile");
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
  const {novel, drama, video, episode_id, first, grants} = JSON.parse(fixture.stdout);
  const env = {
    ...process.env, HETU_DESKTOP_PROFILE: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "LocalSettings"),
    HETU_PLUGIN_STATE_DIR: profile, HETU_COLLABORATION_DIR: collaboration, HETU_PLUGIN_NODE: pluginNode,
  };
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [
    {path: workspace, workspace_id: novel.workspace_id, works: [
      {work_ref: novel, title: "默认小说"}, {work_ref: video, title: "默认视频"},
    ]},
  ]}));
  const core = await AppServer.open(machineBinary("hetu-app-server"), workspace);
  const author = async (action: string, input: unknown) => {
    const result = await core.request("workspace/request", {action: "hetu." + action, input, contract_revision: "1"});
    expect(["succeeded", "partial"], JSON.stringify(result)).toContain(result.status);
    return result.data;
  };
  const agent = (action: string, input: unknown) => {
    const result = spawnSync(machineBinary("hetu"), ["--workspace", workspace, "call", "hetu." + action, "--input", "-", "--json"],
      {env, encoding: "utf8", input: JSON.stringify(input)});
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return JSON.parse(result.stdout).data;
  };
  try {
    const character = "character_11111111-1111-4111-8111-111111111111";
    const location = "location_22222222-2222-4222-8222-222222222222";
    const homonym = "location_44444444-4444-4444-8444-444444444444";
    const document = await author("documents.create", {kind: "novel_chapter", title: "灯塔原文",
      source_format: "markdown", content: "# 灯塔 — 夜\n\n林舟推开门。\n\n林舟走出灯塔。\n", operation_key: "impact-chapter"});
    const {document_id, revision_id, sha256} = document.revision;
    const original = {document_id, revision_id, sha256};
    const blueprint = await author("blueprints.get", {work_ref: novel});
    const canon = await author("blueprints.save", {work_ref: novel, expected: blueprint.binding.blueprint_ref,
      typed_changes: [
        {type: "upsert_character", entity: {character_id: character, name: "林舟", aliases: [], description: "", traits: [], facts: [], archived: false}},
        {type: "upsert_location", entity: {location_id: location, name: "灯塔", aliases: [], interior_exterior: "exterior", description: "", archived: false}},
        {type: "upsert_location", entity: {location_id: homonym, name: "灯塔", aliases: [], interior_exterior: "exterior", description: "同名的另一处地点", archived: false}},
      ], operation_key: "impact-canon"});
    const plot = await author("plot.extract", {document_revisions: [original], blueprint_revision: canon.revision,
      options: {}, save_result: true, operation_key: "impact-plot"});
    const confirmed = await author("plot.correct", {plot_revision_id: plot.plot.plot_revision_id,
      corrections: plot.plot.nodes.map((node: {node_id: string, kind: string}) => ({
        type: "update_node", node_id: node.node_id, kind: node.kind, entity_refs: [character], location_ref: location,
        time_ref: null, speaker_ref: null, time_of_day: "night", verification: "confirmed",
      })), operation_key: "impact-plot-confirm"});
    const skeleton = await author("drama.build_skeleton", {plot_revision_id: confirmed.plot.plot_revision_id,
      blueprint_revision: confirmed.plot.blueprint_revision, episode_options: {}, operation_key: "impact-skeleton"});
    const source = skeleton.skeleton.episodes[0].scenes[0].source_refs[0];
    const script = await author("drama.create_script", {
      skeleton_ref: {skeleton_id: skeleton.skeleton.skeleton_id, revision: skeleton.skeleton.revision, sha256: skeleton.sha256},
      title: "对应场次", language_tag: "zh-CN", operation_key: "impact-script",
    });
    const project = await author("drama.projects.get", {project_id: drama.object_id});
    await author("drama.projects.attach", {
      project_ref: {project_id: drama.object_id, revision: project.project.revision, sha256: project.sha256},
      document_id: script.document.document_id, title: "改编集", operation_key: "impact-attach",
    });
    const fixed = async (work_ref: unknown) => (await author("works.get", {work_ref})).summary.fixed_ref;
    const adaptation = await author("work_links.create", {source_ref: await fixed(novel), target_ref: await fixed(drama),
      relation: "adaptation", operation_key: "impact-adaptation"});
    const production = await author("work_links.create", {source_ref: await fixed(drama), target_ref: await fixed(video),
      relation: "production", operation_key: "impact-production"});
    const scenes = await author("documents.scene_index", {work_ref: drama, document_id: script.document.document_id});
    const scene = scenes.scenes[0];
    const saveProfessional = async (work_ref: typeof novel, title: string, source_refs: unknown[], notes: string) => {
      const result = await core.request("plugins/request", {context: {
        plugin_id: "org.hetu.impact-test", package_sha256: "a".repeat(64), work_ref,
        types: [{kind: "notes", schema_version: "1", schema: {type: "object"}}],
      }, request: {action: "hetu.extensions.objects.save", contract_revision: "1", input: {
        work_ref, kind: "notes", title, schema_version: "1", content: {notes},
        expected_revision: 0, expected_sha256: "", operation_key: "impact-professional-" + title,
        source_refs,
      }}});
      expect(result.status, JSON.stringify(result)).toBe("succeeded");
    };
    await saveProfessional(drama, "对白核对", [{kind: "document", work_ref: drama, ...scene.document_ref}], "确认角色对白。");
    const previous = await author("video.media.get", {work_ref: video, media_ref: first});
    const media = await author("video.media.save", {work_ref: video, video_episode_id: episode_id,
      asset_ref: previous.media.asset_ref, title: "固定场次镜头", purpose: "clip",
      stream_index: 0, time_base: previous.media.time_base, duration_ticks: previous.media.duration_ticks,
      script_scene: {work_ref: drama, document_ref: scene.document_ref, range: scene.range}, operation_key: "impact-media"});
    const partial = await author("video.media.save", {work_ref: video, video_episode_id: episode_id,
      asset_ref: previous.media.asset_ref, title: "部分复用的伸缩试剪", purpose: "clip",
      stream_index: 0, time_base: previous.media.time_base, duration_ticks: previous.media.duration_ticks,
      clip_mappings: [{source_media_ref: media.media_ref, source_range: {start_tick: 500, end_tick: 1500},
        output_range: {start_tick: 250, end_tick: 750}}], operation_key: "impact-partial-media"});
    await saveProfessional(video, "续剪说明", [{kind: "asset", work_ref: video, ...previous.media.asset_ref}],
      "固定范围内复用镜头🍀。".repeat(340) + "续剪说明末尾");
    await saveProfessional(video, "无匹配说明", [], "无登记来源。");
    const canonEntity = {work_ref: novel, blueprint_id: blueprint.binding.blueprint_ref.blueprint_id,
      blueprint_revision: canon.revision, blueprint_sha256: canon.sha256, kind: "location", entity_id: location};
    const impactPath = {
      canon_entity_ref: canonEntity, discover_plugin_objects: true,
      adaptation_link_id: adaptation.link.link_id, script_document_ids: [script.document.document_id],
      production: {link_id: production.link.link_id, media_ids: [partial.media_ref.media_id]},
    };
    const directPath = {...impactPath, canon_source: "registered_scene", include_media_coverage: true};
    const directInput = {work_ref: novel, selection: {impact: [directPath]}};
    const direct = agent("work_changes.baseline", directInput);
    expect(direct.impact[0].scripts[0].scenes).toEqual(expect.arrayContaining([
      expect.objectContaining({document_ref: scene.document_ref, range: scene.range, canon_registration: "location"}),
    ]));
    expect(direct.impact[0].media[0].status).toBe("partially_registered");
    expect(direct.impact[0].media[0].untraced_ranges).toEqual([
      {start_tick: 0, end_tick: 250}, {start_tick: 750, end_tick: 4000},
    ]);
    const sameName = agent("work_changes.baseline", {...directInput, selection: {impact: [{
      ...directPath, canon_entity_ref: {...canonEntity, entity_id: homonym},
    }]}});
    expect(sameName.impact[0].scripts[0]).toMatchObject({status: "no_match", scenes: []});
    const projectedScene = direct.impact[0].scripts[0].scenes.find((item: {range: unknown}) =>
      JSON.stringify(item.range) === JSON.stringify(scene.range));
    const resource = await author("resources.create", {work_ref: novel, title: "灯塔考据", category: "research",
      body: "海边灯塔的原始位置。", tags: [], source_notes: "", project_id: null, entity_refs: [canonEntity],
      operation_key: "impact-resource"});
    const resourceId = resource.resource.resource_id;
    const {usage} = await author("resource_usages.save", {
      resource_ref: {resource_id: resourceId, revision: resource.resource.revision, sha256: resource.sha256},
      target_ref: {document_id, revision_id, byte_start: source.byte_start, byte_end: source.byte_end, quote: source.quote},
      role: "核对灯塔位置", archived: false, operation_key: "impact-usage",
    });
    const impactInput = {work_ref: novel, selection: {impact: [impactPath]}};
    const discovered = agent("work_changes.baseline", impactInput);
    expect(discovered.impact[0].source.resource_usage.usage_ref.usage_id).toBe(usage.usage_id);
    expect(discovered.references.documents).toEqual([]);
    const reverseInput = {work_ref: video, selection: {media_ids: [partial.media_ref.media_id], impact: [{
      media_origin: {media_ref: partial.media_ref, range: {start_tick: 350, end_tick: 850},
        production_link_id: production.link.link_id}, adaptation_link_id: adaptation.link.link_id,
    }]}};
    const reverse = agent("work_changes.baseline", reverseInput);
    expect(reverse.impact[0].media[0].clips[0]).toMatchObject({
      query_overlap: {start_tick: 350, end_tick: 750}, source_range: {start_tick: 500, end_tick: 1500},
    });
    expect(reverse.impact[0].scripts[0].scenes[0].novel_sources[0]).toMatchObject({quote: source.quote});
    const external = new Client({name: "hetu-canon-impact", version: "1"});
    try {
      const channel = new StdioClientTransport({command: machineBinary("hetu-mcp"),
        args: ["--client", "codex", "--collaboration-dir", collaboration], env, stderr: "pipe"});
      channel.stderr?.on("data", () => {});
      await external.connect(channel);
      const baseline = (related_management_refs: unknown[], request: typeof impactInput = impactInput) => external.callTool({name: "hetu_call_action", arguments: {
        action: "hetu.work_changes.baseline", input: {...request, management_ref: grants.novel, related_management_refs},
      }});
      expect((await baseline([grants.drama])).structuredContent).toMatchObject({error: {code: "forbidden"}});
      expect((await baseline([grants.drama, grants.video])).structuredContent).toMatchObject({data: discovered});
      expect((await baseline([grants.drama], directInput)).structuredContent).toMatchObject({error: {code: "forbidden"}});
      expect((await baseline([grants.drama, grants.video], directInput)).structuredContent).toMatchObject({data: direct});
      const upstream = (related_management_refs: unknown[]) => external.callTool({name: "hetu_call_action", arguments: {
        action: "hetu.work_changes.baseline", input: {...reverseInput, management_ref: grants.video, related_management_refs},
      }});
      expect((await upstream([grants.drama])).structuredContent).toMatchObject({error: {code: "forbidden"}});
      expect((await upstream([grants.drama, grants.novel])).structuredContent).toMatchObject({data: reverse});
      expect((await external.callTool({name: "hetu_call_action", arguments: {
        action: "hetu.work_changes.transform", input: {work_ref: novel, baseline: discovered.baseline,
          management_ref: grants.novel, related_management_refs: [grants.drama, grants.video],
          parameters: {}, method: {runtime: "rhai-1.27.0/1", source: `let original = state.impact[0].source;
            #{documents: [#{document_ref: original.document_ref, patches: [#{
              byte_start: original.byte_start, byte_end: original.byte_end,
              quote: original.quote, replacement: "未经选入的变更。"
            }]}]}`}},
      }})).structuredContent).toMatchObject({error: {code: "forbidden"}});
    } finally {
      await external.close();
    }
    const basis = agent("work_changes.baseline", {...directInput, selection: {...directInput.selection, document_ids: [document_id]}});
    expect(basis.impact[0].media[0].status).toBe("partially_registered");
    const trial = agent("work_changes.transform", {work_ref: novel, baseline: basis.baseline,
      parameters: {start: source.byte_start, end: source.byte_end, quote: source.quote},
      method: {runtime: "rhai-1.27.0/1", source: `
        #{documents: [#{document_ref: state.documents[0].document_ref, patches: [#{
          byte_start: parameters.start, byte_end: parameters.end,
          quote: parameters.quote, replacement: "新的固定原文。"
        }]}]}`},
    });
    const proposal = agent("agent_operations.prepare", {action: "hetu.work_changes.apply", summary: "变更雾港原文",
      operation_key: "prepare-work-impact", input: {...trial.change_input,
        preview_sha256: trial.preview.preview_sha256, operation_key: "apply-work-impact"}});
    const released: string[] = [];
    const host = await openWorkbenchHost("stdio", page, env, async (method, args, run) => {
      const result = await run();
      if (method === "media" && args[0] === "release" && !result.isError) released.push(args[1].url);
      return result;
    });
    try {
      const {view} = host;
      await view.getByRole("button", {name: "打开作品 默认小说", exact: true}).press("Enter");
      const navigation = view.getByRole("button", {name: "项目导航", exact: true});
      await expect(navigation).toBeVisible({timeout: 15000});
      if (await navigation.getAttribute("aria-expanded") !== "true") await navigation.press("Enter");
      await navigate(view, "管理方案");
      await view.getByRole("combobox", {name: "当前管理方案"}).selectOption(proposal.proposal_id);
      const impact = view.getByRole("region", {name: "跨作品影响", exact: true});
      await expect(impact.getByRole("heading", {name: "灯塔", exact: true})).toBeVisible();
      await expect(impact).toContainText(`核对已登记场次（设定第 ${canon.revision} 版）`);
      await expect(impact).toContainText(scene.heading);
      await expect(impact).toContainText("改编已登记成果目录");
      await expect(impact).toContainText("对白核对（已核对登记来源）");
      await expect(impact).toContainText("续剪说明（部分区间可追溯）");
      await expect(impact).toContainText("部分复用的伸缩试剪（部分区间可追溯）");
      await expect(impact).toContainText("尚未完整追到场次的区间 0 至 0.25 秒、0.75 至 4 秒");
      await expect(impact).toContainText("固定场次镜头（0.5 至 1.5 秒）");
      const results = impact.getByRole("list", {name: "专业成果", exact: true});
      const noteRow = results.getByRole("listitem").filter({hasText: "续剪说明（部分区间可追溯）"});
      const noteButton = noteRow.getByRole("button", {name: "查看成果", exact: true});
      await noteButton.press("Enter");
      const note = results.getByRole("region", {name: "固定成果 续剪说明", exact: true});
      await expect(note.getByRole("list", {name: "已匹配的来源"})).toContainText("第 1 版", {timeout: 15000});
      await note.locator("summary").press("Enter");
      await expect(note.locator("pre")).toContainText("固定范围内复用镜头");
      await expect(note.locator("pre")).not.toContainText("续剪说明末尾");
      await note.getByRole("button", {name: "继续读取成果"}).press("Enter");
      await expect(note.locator("pre")).toContainText("续剪说明末尾", {timeout: 15000});
      await note.getByRole("button", {name: "返回影响结果"}).press("Enter");
      await expect(note).toHaveCount(0);
      await expect(noteButton).toBeFocused();
      await expect(results.getByRole("listitem").filter({hasText: "无匹配说明"}).getByRole("button")).toHaveCount(0);
      const reviewInput = {proposal_id: proposal.proposal_id, proposal_sha256: proposal.proposal_sha256};
      const attemptStream = (method: "open" | "proposal", input: Record<string, unknown>) =>
        view.locator("#root").evaluate(async (_element, [action, params]) => {
          try {
            await window.hetuDesktop.media(action, params);
            return "unexpected success";
          } catch (error) {return String(error);}
        }, [method, input] as const);
      expect(await attemptStream("open", previous.media.asset_ref)).toContain("素材不属于当前作品");
      expect(await attemptStream("proposal", {...reviewInput, source: {impact_media: {
        path_index: 0, media_index: 0, clip_path: [1], side: "source",
      }}})).toContain("本次方案未包含该复用片段");
      for (const [index, {label, title, start, end}] of [
        {label: "查看源片区间", title: "固定场次镜头", start: 0.5, end: 1.5},
        {label: "查看本版区间", title: "部分复用的伸缩试剪", start: 0.25, end: 0.75},
      ].entries()) {
        const button = impact.getByRole("button", {name: label, exact: true});
        await button.press("Enter");
        const region = impact.getByRole("region", {name: label, exact: true});
        const player = region.getByLabel(title, {exact: true});
        await expect(player).toBeVisible({timeout: 15000});
        const playback = () => player.evaluate(element => {
          const media = element as HTMLVideoElement;
          return {seconds: media.currentTime, paused: media.paused, width: media.videoWidth};
        });
        await expect.poll(playback).toMatchObject({seconds: start, paused: true, width: expect.any(Number)});
        expect((await playback()).width).toBeGreaterThan(0);
        await expect(player).toBeFocused();
        await player.evaluate(element => {
          const media = element as HTMLVideoElement;
          media.muted = true;
          return media.play();
        });
        await expect.poll(playback).toMatchObject({seconds: end, paused: true});
        await region.getByRole("button", {name: "返回影响结果", exact: true}).press("Enter");
        await expect(region).toHaveCount(0);
        await expect(button).toBeFocused();
        await expect.poll(() => released.length).toBe(index + 1);
      }
      expect(new Set(released).size).toBe(2);
      const sceneToggle = impact.locator("summary").filter({hasText: new RegExp(`^第 ${projectedScene.episode_number} 集第 ${projectedScene.scene_number} 场`)});
      await expect(sceneToggle).toBeVisible();
      await expect(sceneToggle).toContainText("登记地点");
      await sceneToggle.press("Enter");
      const sceneText = impact.getByLabel("固定场次原文");
      await expect(sceneText).toBeVisible();
      await expect(sceneText.getByRole("heading")).toContainText("灯塔");
      await impact.getByRole("button", {name: "返回场次列表", exact: true}).press("Enter");
      await expect(sceneText).toBeHidden();
      await expect(sceneToggle).toBeFocused();
      const approve = view.getByRole("button", {name: "批准此方案", exact: true});
      await expect(approve).toBeEnabled();
      await approve.press("Enter");
      const confirm = view.getByRole("button", {name: "确认此审核决定", exact: true});
      await expect(confirm).toBeEnabled();
      await confirm.press("Enter");
      await expect(view.getByRole("button", {name: "复制方案执行请求"})).toBeEnabled({timeout: 20000});
      agent("agent_operations.execute", {proposal_id: proposal.proposal_id, proposal_sha256: proposal.proposal_sha256,
        operation_key: "execute-work-impact"});
      expect((await author("documents.get", {document_id})).content).toContain("新的固定原文。");
    } finally {
      await host.close();
    }
    const updated = agent("work_changes.baseline", reverseInput);
    expect(updated.impact[0].scripts[0].scenes[0].novel_sources[0]).toMatchObject({quote: source.quote, stale: true});
    const reverseTrial = agent("work_changes.transform", {work_ref: video, baseline: updated.baseline, parameters: {},
      method: {runtime: "rhai-1.27.0/1", source: `#{documents:[],media_changes:[
        #{media_ref:state.media[0],title:"复核来源后改名"}
      ]}`},
    });
    const reverseProposal = agent("agent_operations.prepare", {action: "hetu.work_changes.apply", summary: "核对试剪原著来源",
      operation_key: "prepare-video-origin", input: {...reverseTrial.change_input,
        preview_sha256: reverseTrial.preview.preview_sha256, operation_key: "apply-video-origin"}});
    const reviewPage = await page.context().newPage();
    const reviewHost = await openWorkbenchHost("stdio", reviewPage, env);
    try {
      const {view} = reviewHost;
      await view.getByRole("button", {name: "打开作品 默认视频", exact: true}).press("Enter");
      const navigation = view.getByRole("button", {name: "项目导航", exact: true});
      await expect(navigation).toBeVisible();
      if (await navigation.getAttribute("aria-expanded") !== "true") await navigation.press("Enter");
      await navigate(view, "管理方案");
      await view.getByRole("combobox", {name: "当前管理方案"}).selectOption(reverseProposal.proposal_id);
      const impact = view.getByRole("region", {name: "跨作品影响", exact: true});
      await expect(impact).toContainText("尚未完整追到场次的区间 0.75 至 0.85 秒");
      const passage = impact.getByRole("list", {name: "原著依据"});
      await expect(passage).toContainText(source.quote.trim());
      await expect(passage).toContainText("原著已有新修订");
      await impact.locator("summary").filter({hasText: scene.heading}).press("Enter");
      await expect(impact.getByLabel("固定场次原文")).toBeVisible();
      const expectPosition = async (label: string, title: string, seconds: number) => {
        await impact.getByRole("button", {name: label, exact: true}).press("Enter");
        const clip = impact.getByRole("region", {name: label, exact: true});
        const player = clip.getByLabel(title, {exact: true});
        await expect.poll(() => player.evaluate((value: HTMLVideoElement) => value.currentTime)).toBeCloseTo(seconds, 2);
        await clip.getByRole("button", {name: "返回影响结果", exact: true}).press("Enter");
      };
      await expectPosition("查看所选区间", "部分复用的伸缩试剪", .35);
      await expectPosition("查看源片区间", "固定场次镜头", .5);
    } finally {
      await reviewHost.close();
      await reviewPage.close();
    }
  } finally {
    await core.close();
  }
});

test("stdio 同组试算、审阅并撤销分集目录和媒体登记", async ({page}) => {
  test.setTimeout(120000);
  const folder = await mkdtemp(path.join(tmpdir(), "hetu-episode-change-"));
  const workspace = path.join(folder, "work");
  const profile = path.join(folder, "profile");
  const collaboration = path.join(folder, "collaboration");
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration, "--captions"], {encoding: "utf8"});
  expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
  const {video: work, episode_id: retainedId, first: source, second: media} = JSON.parse(fixture.stdout);
  const env = {
    ...process.env, HETU_DESKTOP_PROFILE: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "LocalSettings"),
    HETU_PLUGIN_STATE_DIR: profile, HETU_COLLABORATION_DIR: collaboration, HETU_PLUGIN_NODE: pluginNode,
  };
  const core = await AppServer.open(machineBinary("hetu-app-server"), workspace);
  const request = (action: string, input: unknown) => core.request("workspace/request", {action, input, contract_revision: "1"});
  const call = async (action: string, input: unknown) => {
    const response = await request(action, input);
    expect(response.status, JSON.stringify(response)).toBe("succeeded");
    return response.data;
  };
  try {
    const readMedia = (media_ref: unknown) => call("hetu.video.media.get", {work_ref: work, media_ref});
    const original = (await readMedia(media)).media.asset_ref;
    const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
    const chunks: Buffer[] = [];
    let offset: number | null = 0;
    let expectedSha = "";
    while (offset !== null) {
      const part = await call("hetu.assets.read_blob", {work_ref: work, asset_ref: original, offset, length: 12000});
      expect(part.asset_ref).toEqual(original);
      expect(part.offset).toBe(offset);
      expectedSha ||= part.blob_sha256;
      expect(part.blob_sha256).toBe(expectedSha);
      chunks.push(Buffer.from(part.base64, "base64"));
      offset = part.next_offset;
    }
    const input = Buffer.concat(chunks);
    expect(hash(input)).toBe(expectedSha);
    const ffmpeg = process.env.HETU_TEST_FFMPEG;
    const retime = process.env.HETU_TEST_RETIME === "1";
    if (retime) expect(ffmpeg, "重排验收需要 FFmpeg").toBeTruthy();
    const filter = "hue=s=0:enable='gte(t,1)*lt(t,3)'";
    const timeline = "[0:v]trim=start=2:end=3,setpts=PTS-STARTPTS[b];[0:v]trim=start=0:end=2,setpts=0.5*(PTS-STARTPTS)[a];[b][a]concat=n=2:v=1:a=0,fps=15[v]";
    const timing = {stream_index: 0, time_base: {numerator: 1, denominator: 15000}, duration_ticks: 30000};
    const sourcePath = path.join(folder, "source.mp4");
    const filters = retime
      ? ["-filter_complex", timeline, "-map", "[v]", "-qp", "0", "-video_track_timescale", "15000"]
      : ["-map", "0:v:0", "-vf", filter, "-qp", "0", "-fps_mode", "passthrough"];
    const options = [...filters, "-c:v", "libx264", "-pix_fmt", "yuv420p"];
    const runFilter = (binary: string, args: string[], output: string) => {
      const result = spawnSync(binary, ["-hide_banner", "-loglevel", "error", "-i", sourcePath, ...args, output],
        {encoding: "utf8", timeout: 20000});
      expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    };
    const toolVersion = ffmpeg ? spawnSync(ffmpeg, ["-version"], {encoding: "utf8", timeout: 5000})
      .stdout.match(/^ffmpeg version (\S+)/)?.[1] : undefined;
    let output = Buffer.concat([input, Buffer.from([0, 0, 0, 8, 102, 114, 101, 101])]);
    if (ffmpeg) {
      expect(toolVersion).toBeTruthy();
      const outputPath = path.join(folder, "derived.mp4");
      await writeFile(sourcePath, input);
      runFilter(ffmpeg, options, outputPath);
      const decode = (file: string, plane?: string) => {
        const decoded = spawnSync(ffmpeg, [
          "-hide_banner", "-i", file, "-map", "0:v:0",
          ...(plane ? ["-vf", "extractplanes=" + plane] : []),
          ...(!retime ? ["-fps_mode", "passthrough"] : []), "-f", "framemd5", "-",
        ], {encoding: "utf8", timeout: 20000});
        expect(decoded.status, decoded.stderr).toBe(0);
        const frames = decoded.stdout.split("\n").filter(line => /^\d/.test(line)).map(line => line.split(",").map(field => field.trim()));
        return {frames, output: decoded.stdout, stream: decoded.stderr};
      };
      const before = decode(sourcePath);
      const after = decode(outputPath);
      expect(after.frames.length).toBeGreaterThan(0);
      if (retime) {
        expect(after.stream).toMatch(/Stream #0:0[^\n]*15k tbn/);
        expect(after.output).toContain("#tb 0: 1/15");
        expect(after.frames.map(row => [Number(row[2]), Number(row[3])])).toEqual(
          Array.from({length: 30}, (_, index) => [index, 1]),
        );
        expect(after.frames.slice(0, 15).map(row => row[5])).toEqual(before.frames.slice(30, 45).map(row => row[5]));
        expect(before.frames.slice(0, 30).map(row => row[5])).toContain(after.frames[15][5]);
      } else {
        expect(after.output).toContain("#tb 0: 1/15");
        expect(after.frames).toHaveLength(60);
        expect(after.frames.map(row => row.slice(0, 5))).toEqual(before.frames.map(row => row.slice(0, 5)));
        const inside = (row: string[]) => Number(row[2]) >= 15 && Number(row[2]) < 45;
        expect(after.frames.filter(inside)).toHaveLength(30);
        expect(after.frames.filter(row => !inside(row))).toEqual(before.frames.filter(row => !inside(row)));
        expect(decode(outputPath, "y").frames).toEqual(decode(sourcePath, "y").frames);
        for (const plane of ["u", "v"]) {
          const chroma = decode(outputPath, plane).frames.filter(inside);
          const neutral = createHash("md5").update(Buffer.alloc(Number(chroma[0][4]), 128)).digest("hex");
          expect(chroma.map(row => row[5])).toEqual(Array.from({length: 30}, () => neutral));
          expect(decode(sourcePath, plane).frames.filter(inside).some(row => row[5] !== neutral)).toBe(true);
        }
      }
      output = await readFile(outputPath);
    }
    const outputSha = hash(output);
    expect(outputSha).not.toBe(expectedSha);
    const methodSource = JSON.stringify(options);
    const derivation = {
      tool: ffmpeg ? "FFmpeg" : "MP4 测试夹具",
      method_sha256: hash(ffmpeg ? methodSource : "append-empty-mp4-free-box"),
      asset_refs: [original],
      ...(toolVersion && {method: {tool_version: toolVersion, source: methodSource}}),
    };
    const imported = {
      work_ref: work, title: "雨夜派生候选",
      inline_source: {filename: "derived.mp4", base64: output.toString("base64"), sha256: outputSha},
      expected_file: {sha256: outputSha, size_bytes: output.length},
      source: {source_type: "external_agent", creator_statement: "由测试工具处理固定素材"},
      rights_status: "author_owned", redistribution_allowed: true, rights_statement: "隔离样本",
      derivation, operation_key: "import-derived-episode",
    };
    const wrongDigest = await request("hetu.assets.import", {
      ...imported, derivation: {...derivation, asset_refs: [{...original, sha256: "0".repeat(64)}]},
    });
    expect(wrongDigest.error?.code).toBe("hetu.stale_evidence");
    const another = await call("hetu.video.projects.create", {
      title: "另一部短剧", brief: "", language_tag: "zh-CN", operation_key: "other-video",
    });
    const foreign = await request("hetu.assets.import", {...imported, work_ref: another.work_ref});
    expect(foreign.error?.code).toBe("forbidden");
    const importedResult = await call("hetu.assets.import", imported);
    expect(await call("hetu.assets.import", imported)).toEqual(importedResult);
    expect(importedResult.asset.derivation).toEqual(derivation);
    const replacement = {asset_id: importedResult.asset.asset_id, revision: importedResult.asset.revision, sha256: importedResult.sha256};

    const project = await call("hetu.video.projects.get", {video_project_id: work.object_id});
    const episode = await call("hetu.video.episodes.create", {
      project_ref: {video_project_id: work.object_id, revision: project.project.revision, sha256: project.sha256},
      title: "渡口", brief: "", operation_key: "create-archive-review-episode",
    });
    const episodeId = episode.episode.video_episode_id;
    await mkdir(profile);
    await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [
      {path: workspace, workspace_id: work.workspace_id, works: [{work_ref: work, title: "默认视频"}]},
    ]}));
    const {baseline} = await call("hetu.work_changes.baseline", {
      work_ref: work, selection: {include_episode_directory: true, media_ids: [media.media_id], derived_asset_refs: [replacement]},
    });
    const trial = await call("hetu.work_changes.transform", {
      work_ref: work, baseline, parameters: {source, timing}, method: {
        runtime: "rhai-1.27.0/1",
        source: `let retained = state.episode_directory[0];
          let episode = state.episode_directory[1];
          #{documents: [], structure: #{expected: state.structure.expected, episodes: [
            #{new_episode: #{title: "引子", brief: "江岸晨雾"}},
            #{episode_id: retained.episode_id, revision: retained.revision, sha256: retained.sha256, archived: false},
            #{episode_id: episode.episode_id, revision: episode.revision, sha256: episode.sha256, archived: true}
          ]}, media_changes: [
            #{media_ref:state.media[0],title:"雨夜审阅稿",caption_tracks:[],
              replacement_asset_ref:state.derived_assets[0].asset_ref,
              ${retime ? `replacement_timing:parameters.timing,
              clip_mappings:[
                #{source_media_ref:state.media[0],source_range:#{start_tick:2000,end_tick:3000},output_range:#{start_tick:0,end_tick:15000}},
                #{source_media_ref:state.media[0],source_range:#{start_tick:0,end_tick:2000},output_range:#{start_tick:15000,end_tick:30000}}]`
              : `clip_mappings:[#{source_media_ref:parameters.source,source_range:#{start_tick:500,end_tick:1500},
                output_range:#{start_tick:0,end_tick:1000}}]`}}
          ]}`,
      },
    });
    expect(trial.preview.media_changes[0].before.asset_ref).toEqual(original);
    expect(trial.preview.media_changes[0].after.asset_ref).toEqual(replacement);
    expect(trial.preview.media_changes[0].after.derivation).toEqual(derivation);
    const outsideBaseline = await call("hetu.work_changes.baseline", {
      work_ref: work, selection: {include_episode_directory: true, media_ids: [media.media_id]},
    });
    const unselected = await request("hetu.work_changes.preview", {...trial.change_input, baseline: outsideBaseline.baseline});
    expect(unselected.error?.code).toBe("forbidden");
    const wrongSource = await call("hetu.assets.import", {
      ...imported, derivation: {...derivation, asset_refs: [replacement]}, operation_key: "import-unrelated-output",
    });
    const unrelated = {asset_id: wrongSource.asset.asset_id, revision: wrongSource.asset.revision, sha256: wrongSource.sha256};
    const wrongBaseline = await call("hetu.work_changes.baseline", {
      work_ref: work, selection: {...baseline.selection, derived_asset_refs: [unrelated]},
    });
    const wrongReplacement = await request("hetu.work_changes.preview", {
      ...trial.change_input, baseline: wrongBaseline.baseline,
      media_changes: [{...trial.change_input.media_changes[0], replacement_asset_ref: unrelated}],
    });
    expect(wrongReplacement.error?.code).toBe("invalid_input");
    const prepared = spawnSync(machineBinary("hetu"), ["--workspace", workspace, "call", "hetu.agent_operations.prepare", "--input", "-", "--json"], {
      env, encoding: "utf8", input: JSON.stringify({
          action: "hetu.work_changes.apply", summary: "调整分集与雨夜成果", operation_key: "prepare-episode",
        input: {...trial.change_input, preview_sha256: trial.preview.preview_sha256, operation_key: "apply-episode"},
      }),
    });
    expect(prepared.status, prepared.stdout + prepared.stderr).toBe(0);
    const proposal = JSON.parse(prepared.stdout).data;
    const host = await openWorkbenchHost("stdio", page, env);
    try {
      const {view} = host;
      await view.getByRole("button", {name: "打开作品 默认视频", exact: true}).press("Enter");
      await navigate(view, "管理方案");
      await view.getByRole("combobox", {name: "当前管理方案"}).selectOption(proposal.proposal_id);
      const layout = view.getByRole("region", {name: "分集目录变化"});
      await expect(layout.getByRole("list").nth(0).getByRole("listitem").nth(1)).toHaveText("渡口");
      await expect(layout.getByRole("list").nth(1).getByRole("listitem").nth(0)).toContainText("引子（将新增）");
      await expect(layout.getByRole("list").nth(1).getByRole("listitem").nth(0)).toContainText("江岸晨雾");
      await expect(layout.getByRole("list").nth(1).getByRole("listitem").nth(2)).toHaveText("渡口（已归档）");
      const mediaReview = view.getByRole("region", {name: "视频成果变化"});
      await expect(mediaReview).toContainText("简体中文");
      await expect(mediaReview).toContainText("无字幕轨");
      await expect(mediaReview).toContainText("雨夜审阅稿");
      const sourceTitle = retime ? "雨夜第二版" : "雨夜第一版";
      const sourceStart = retime ? 2 : 0.5;
      if (retime) {
        await expect(mediaReview).toContainText("时长 4 秒");
        await expect(mediaReview).toContainText("时长 2 秒");
        await expect(mediaReview).toContainText("雨夜第二版（2 至 3 秒）");
        await expect(mediaReview).toContainText("雨夜第二版（0 至 2 秒）");
      } else {
        await expect(mediaReview).toContainText("雨夜第一版（0.5 至 1.5 秒）");
      }
      await mediaReview.getByText("派生来源与处理方法", {exact: true}).press("Enter");
      await expect(mediaReview.getByText(toolVersion ? `FFmpeg ${toolVersion}` : derivation.tool, {exact: true})).toBeVisible();
      if (toolVersion) {
        const recipe = mediaReview.locator("pre");
        await expect(recipe).toHaveText(methodSource);
        const originalViewport = page.viewportSize()!;
        await page.setViewportSize({width: 520, height: 900});
        await page.emulateMedia({colorScheme: "dark"});
        await expect(recipe).toBeVisible();
        await expect.poll(() => recipe.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
        await page.setViewportSize(originalViewport);
        await page.emulateMedia({colorScheme: null});
      }
      const replacementPlayers = mediaReview.getByRole("button", {name: "预览视频", exact: true});
      for (let count = 0; count < 2; count++) {
        await replacementPlayers.first().press("Enter");
      }
      await expect(mediaReview.locator("video")).toHaveCount(2);
      for (const player of await mediaReview.locator("video").all()) {
        await expect.poll(() => player.evaluate(element => (element as HTMLVideoElement).videoWidth)).toBeGreaterThan(0);
      }
      if (retime) {
        const players = mediaReview.locator("video");
        await expect.poll(() => players.first().evaluate(video => (video as HTMLVideoElement).duration)).toBeCloseTo(4);
        await expect.poll(() => players.last().evaluate(video => (video as HTMLVideoElement).duration)).toBeCloseTo(2);
      }
      const videos = mediaReview.getByRole("button", {name: "收起视频", exact: true});
      while (await videos.count()) await videos.first().press("Enter");
      const sourceButton = mediaReview.getByRole("button", {name: "查看原片", exact: true}).first();
      await sourceButton.press("Enter");
      const sourcePreview = mediaReview.getByRole("region", {name: `原片 ${sourceTitle}`, exact: true});
      const player = sourcePreview.locator("video");
      await expect(player).toBeVisible();
      await expect.poll(() => player.evaluate(element => (element as HTMLVideoElement).currentTime)).toBeCloseTo(sourceStart, 2);
      await expect.poll(() => player.evaluate(element => (element as HTMLVideoElement).videoWidth)).toBeGreaterThan(0);
      await expect(player).toBeFocused();
      await sourcePreview.getByRole("button", {name: "返回差异", exact: true}).press("Enter");
      await expect(sourcePreview).toHaveCount(0);
      await expect(sourceButton).toBeFocused();
      const approve = view.getByRole("button", {name: "批准此方案", exact: true});
      await expect(approve).toBeEnabled();
      await approve.press("Enter");
      const confirm = view.getByRole("button", {name: "确认此审核决定", exact: true});
      await expect(confirm).toBeEnabled();
      await confirm.press("Enter");
      await expect(view.getByRole("button", {name: "复制方案执行请求"})).toBeEnabled({timeout: 20000});
      const execution = spawnSync(machineBinary("hetu"), ["--workspace", workspace, "call", "hetu.agent_operations.execute", "--input", "-", "--json"], {
        env, encoding: "utf8", input: JSON.stringify({
          proposal_id: proposal.proposal_id, proposal_sha256: proposal.proposal_sha256, operation_key: "execute-episode",
        }),
      });
      expect(execution.status, execution.stdout + execution.stderr).toBe(0);
      const appliedMedia = JSON.parse(execution.stdout).data.result.change.media_changes[0].after;
      expect((await readMedia(appliedMedia)).media.title).toBe("雨夜审阅稿");
      expect((await readMedia(appliedMedia)).media.asset_ref).toEqual(replacement);
      const saved = await call("hetu.assets.get", {asset_id: replacement.asset_id, revision: replacement.revision});
      expect(saved.sha256).toBe(replacement.sha256);
      expect(saved.asset.derivation).toEqual(derivation);
      if (ffmpeg) {
        const method = saved.asset.derivation.method;
        const replayPath = path.join(folder, "replayed.mp4");
        expect(method.tool_version).toBe(toolVersion);
        expect(hash(method.source)).toBe(saved.asset.derivation.method_sha256);
        expect(hash(await readFile(sourcePath))).toBe(expectedSha);
        runFilter(ffmpeg, JSON.parse(method.source), replayPath);
        expect(hash(await readFile(replayPath))).toBe(outputSha);
      }
      if (retime) expect((await readMedia(appliedMedia)).media).toMatchObject(timing);
      expect((await readMedia(media)).media.caption_tracks).toHaveLength(2);
      const current = () => call("hetu.video.episodes.get", {video_episode_id: episodeId});
      expect((await current()).episode.archived).toBe(true);
      const currentProject = await call("hetu.video.projects.get", {video_project_id: work.object_id});
      const added = currentProject.project.episode_refs[0];
      expect(added).not.toBe(episodeId);
      const addedEpisode = () => call("hetu.video.episodes.get", {video_episode_id: added});
      expect((await addedEpisode()).episode.brief).toBe("江岸晨雾");
      const projectNavigation = view.getByRole("button", {name: "项目导航", exact: true});
      if (await projectNavigation.getAttribute("aria-expanded") !== "true") await projectNavigation.press("Enter");
      await navigate(view, "变更历史");
      const history = view.getByRole("region", {name: "作品变更历史"});
      const change = history.getByRole("button", {name: /变更\s+目录、1 项视频成果/});
      await expect(change).toBeVisible();
      await change.press("Enter");
      const detail = history.getByRole("region", {name: "固定变更详情"});
      await expect(detail.getByRole("region", {name: "分集目录变化"})).toContainText("渡口（已归档）");
      await expect(detail.getByRole("region", {name: "分集目录变化"})).toContainText("引子（已新增）");
      await expect(detail.getByRole("region", {name: "视频成果变化"})).toContainText("雨夜审阅稿");
      if (toolVersion) {
        await detail.getByText("派生来源与处理方法", {exact: true}).press("Enter");
        await expect(detail.getByRole("region", {name: "视频成果变化"}).locator("pre")).toHaveText(methodSource);
      }
      const historySourceButton = detail.getByRole("button", {name: "查看原片", exact: true}).first();
      await historySourceButton.press("Enter");
      const historySource = detail.getByRole("region", {name: `原片 ${sourceTitle}`, exact: true});
      await expect.poll(() => historySource.locator("video").evaluate(element => (element as HTMLVideoElement).currentTime)).toBeCloseTo(sourceStart, 2);
      await historySource.getByRole("button", {name: "返回差异", exact: true}).press("Enter");
      await expect(historySourceButton).toBeFocused();
      await detail.getByRole("button", {name: "检查能否撤销"}).press("Enter");
      await expect(detail.getByRole("region", {name: "确认整组撤销"})).toContainText("1 项视频成果");
      await detail.getByRole("button", {name: "确认整组撤销", exact: true}).press("Enter");
      await expect.poll(async () => (await current()).episode.archived).toBe(false);
      expect((await addedEpisode()).episode.archived).toBe(true);
      const mediaList = await call("hetu.video.media.list", {work_ref: work, video_episode_id: retainedId});
      const reversed = mediaList.items.find((item: any) => item.media_ref.media_id === media.media_id);
      expect(reversed.media_ref.revision).toBe(3);
      expect(reversed.media.caption_tracks).toHaveLength(2);
      expect(reversed.media.title).toBe("雨夜第二版");
      expect(reversed.media.asset_ref).toEqual(original);
      expect(reversed.media).toMatchObject({stream_index: 0, time_base: {numerator: 1, denominator: 1000}, duration_ticks: 4000});
      expect((await readMedia(appliedMedia)).media.asset_ref).toEqual(replacement);
      const old = await call("hetu.assets.get", {asset_id: original.asset_id});
      const metadata = old.asset;
      await call("hetu.assets.update", {
        work_ref: work, asset_id: original.asset_id, expected: {revision: metadata.revision, sha256: old.sha256},
        title: metadata.title, source: metadata.source, rights_status: "reference_only", redistribution_allowed: false,
        rights_statement: "源素材改为仅供参考", operation_key: "restrict-derived-source",
      });
      const fixed = await call("hetu.assets.get", {asset_id: replacement.asset_id, revision: replacement.revision});
      expect(fixed.delivery_eligible).toBe(false);
      const transitive = await call("hetu.assets.get", {asset_id: unrelated.asset_id, revision: unrelated.revision});
      expect(transitive.delivery_eligible).toBe(false);
      const delivery = await request("hetu.video.delivery.preview", {work_ref: work, media_refs: [appliedMedia]});
      expect(delivery.error?.code).toBe("forbidden");
    } finally {
      await host.close();
    }
  } finally {
    await core.close();
  }
});

test("stdio 审阅原试算后留存方法和使用记录", async ({page}) => {
  test.setTimeout(180000);
  const folder = await mkdtemp(path.join(tmpdir(), "hetu-method-review-"));
  const workspace = path.join(folder, "work");
  const collaboration = path.join(folder, "collaboration");
  const profile = path.join(folder, "profile");
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
  const {novel, drama, document, grants} = JSON.parse(fixture.stdout);
  const env = {
    ...process.env, HETU_DESKTOP_PROFILE: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "LocalSettings"),
    HETU_PLUGIN_STATE_DIR: profile, HETU_COLLABORATION_DIR: collaboration, HETU_PLUGIN_NODE: pluginNode,
  };
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [
    {path: workspace, workspace_id: novel.workspace_id, works: [
      {work_ref: novel, title: "默认小说"}, {work_ref: drama, title: "默认剧本"},
    ]},
  ]}));
  const call = (action: string, input: object, grant = grants.novel) => {
    const result = spawnSync(machineBinary("hetu"), ["--client", "codex", "--collaboration-dir", collaboration,
      "call", action, "--input", "-", "--json"], {env, encoding: "utf8",
      input: JSON.stringify({management_ref: grant, ...input})});
    expect(result.status, result.stdout + result.stderr).toBe(0);
    return JSON.parse(result.stdout).data;
  };
  const {document_id, revision_id} = document.revision;
  const {baseline} = call("hetu.work_changes.baseline", {work_ref: novel, selection: {document_ids: [document_id]}});
  const transform = {
    work_ref: novel, baseline,
    method: {runtime: "rhai-1.27.0/1", source: `
      let document = state.documents[0];
      #{documents: [#{document_ref: document.document_ref, patches: [#{
        byte_start: 0, byte_end: utf8_len(parameters.quote),
        quote: parameters.quote, replacement: parameters.replacement
      }]}]}
    `},
    parameters: {quote: "灯塔", replacement: "航标"},
  };
  const {preview} = call("hetu.work_changes.transform", transform);
  const proposal = call("hetu.agent_operations.prepare", {
    action: "hetu.work_changes.methods.save", summary: "复用分集地名调整方法", operation_key: "prepare-method",
    input: {transform, title: "替换开篇地名", preview_sha256: preview.preview_sha256, operation_key: "save-method"},
  });
  const reference = {proposal_id: proposal.proposal_id, proposal_sha256: proposal.proposal_sha256};
  expect(call("hetu.work_changes.methods.list", {work_ref: novel}).methods).toHaveLength(0);
  await page.setViewportSize({width: 520, height: 900});
  const host = await openWorkbenchHost("stdio", page, env);
  const {view} = host;
  try {
    await view.getByRole("button", {name: "打开作品 默认小说", exact: true}).press("Enter");
    const navigation = view.getByRole("button", {name: "项目导航", exact: true});
    await expect(navigation).toBeVisible({timeout: 15000});
    if (await navigation.getAttribute("aria-expanded") !== "true") await navigation.press("Enter");
    await navigate(view, "管理方案");
    await view.getByRole("combobox", {name: "当前管理方案"}).selectOption(proposal.proposal_id);
    await expect(view.getByRole("heading", {name: "留存方法「替换开篇地名」", exact: true})).toBeVisible();
    const review = view.getByRole("region", {name: "留存方法", exact: true});
    await expect(review).toContainText("本方案保存方法和试算依据");
    await expect(review).toContainText("灯塔");
    await expect(review).toContainText("航标");
    expect(await review.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await view.getByRole("button", {name: "批准此方案", exact: true}).press("Enter");
    await view.getByRole("button", {name: "确认此审核决定", exact: true}).press("Enter");
    await expect(view.getByRole("button", {name: "复制方案执行请求", exact: true})).toBeEnabled({timeout: 15000});
    const author = await AppServer.open(machineBinary("hetu-app-server"), workspace);
    let activeGrant: typeof grants.novel;
    try {
      const access = await author.request("workspace/request", {action: "hetu.collaboration.workspace_access",
        contract_revision: "1", input: {work_ref: novel, client_adapter: "codex", collaboration_path: collaboration}});
      expect(access.data.authorized).toBe(true);
      activeGrant = access.data.management_ref;
    } finally {
      await author.close();
    }
    const executed = call("hetu.agent_operations.execute", {...reference, operation_key: "execute-method"}, activeGrant);
    expect(executed.state).toBe("executed");
    const {record} = call("hetu.work_changes.methods.get", {work_ref: novel, method_ref: executed.result.method_ref}, activeGrant);
    expect(record.preview_sha256).toBe(preview.preview_sha256);
    expect(call("hetu.documents.get", {document_id}, activeGrant).revision.revision_id).toBe(revision_id);
    const scripts = call("hetu.documents.list", {work_ref: drama}, grants.drama);
    const scriptId = scripts.documents[0].document_id;
    const script = call("hetu.documents.get", {document_id: scriptId}, grants.drama);
    const scriptBasis = call("hetu.work_changes.baseline", {work_ref: drama, selection: {document_ids: [scriptId]}}, grants.drama);
    const reused = call("hetu.work_changes.transform", {
      work_ref: drama, baseline: scriptBasis.baseline, method: record.method,
      expected_method_sha256: record.execution.method_sha256,
      parameters: {quote: "INT.", replacement: "EXT."},
    }, grants.drama);
    expect(reused.preview.documents[0].patches[0].replacement).toBe("EXT.");
    expect(call("hetu.documents.get", {document_id: scriptId}, grants.drama).revision.revision_id).toBe(script.revision.revision_id);
    const usage = call("hetu.agent_operations.prepare", {
      action: "hetu.work_changes.methods.record_use", summary: "留存开篇地名试算", operation_key: "prepare-usage",
      input: {work_ref: novel, transform, outcome: "trial", goal: "统一开篇地名",
        note: "核对航标称呼", retain_method_title: "统一开篇地名规则",
        preview_sha256: preview.preview_sha256, operation_key: "record-usage"},
    }, activeGrant);
    const listUses = () => call("hetu.work_changes.methods.list_uses", {work_ref: novel, goal: "统一开篇地名"}, activeGrant);
    expect(listUses().uses).toHaveLength(0);
    await view.getByRole("button", {name: "刷新管理方案", exact: true}).press("Enter");
    await view.getByRole("combobox", {name: "当前管理方案"}).selectOption(usage.proposal_id);
    const usageReview = view.getByRole("region", {name: "方法使用记录", exact: true});
    await expect(usageReview).toContainText("试算成功");
    await expect(usageReview).toContainText("统一开篇地名");
    await expect(usageReview).toContainText("核对航标称呼");
    await expect(usageReview).toContainText("留存方法 统一开篇地名规则");
    await expect(usageReview).toContainText("灯塔");
    await expect(usageReview).toContainText("航标");
    await usageReview.getByText("查看凭据", {exact: true}).press("Enter");
    await expect(usageReview.getByText(preview.preview_sha256, {exact: true})).toBeVisible();
    expect(await usageReview.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await view.getByRole("button", {name: "批准此方案", exact: true}).press("Enter");
    await view.getByRole("button", {name: "确认此审核决定", exact: true}).press("Enter");
    await expect(view.getByRole("button", {name: "复制方案执行请求", exact: true})).toBeEnabled({timeout: 15000});
    const used = call("hetu.agent_operations.execute", {
      proposal_id: usage.proposal_id, proposal_sha256: usage.proposal_sha256, operation_key: "execute-usage",
    }, activeGrant);
    expect(used.state).toBe("executed");
    const retainedUse = used.result.record.evidence.retained_method;
    expect(retainedUse).toEqual(usage.preview.record.evidence.retained_method);
    expect(call("hetu.work_changes.methods.replay", {
      work_ref: novel, method_ref: retainedUse.method_ref,
    }, activeGrant)).toMatchObject({reproduced: true, original_preview_sha256: preview.preview_sha256});
    expect(listUses().uses.map((item: {use_ref: unknown}) => item.use_ref)).toEqual([used.result.use_ref]);
    const failedPlan = call("hetu.agent_operations.prepare", {
      action: "hetu.work_changes.methods.record_use",
      summary: "留存地名转换的失败试算",
      operation_key: "prepare-failed-usage",
      input: {work_ref: novel, outcome: "failed", goal: "统一开篇地名",
        transform: {...transform, method: {...transform.method, source: "let selected = state.documents;\n    missing_value + 1"}},
        error_code: "hetu.work_transform_failed", operation_key: "save-failed-usage"},
    }, activeGrant);
    await view.getByRole("button", {name: "刷新管理方案", exact: true}).press("Enter");
    await view.getByRole("combobox", {name: "当前管理方案"}).selectOption(failedPlan.proposal_id);
    const failedReview = view.getByRole("region", {name: "方法使用记录", exact: true});
    await expect(failedReview).toContainText("试算失败");
    await expect(failedReview).toContainText("发生在 运行脚本，第 2 行第 5 列");
    await expect(failedReview).not.toContainText("missing_value");
    expect(listUses().uses).toHaveLength(1);

    const pluginId = "org.hetu.test-retained-method";
    const actionId = "replace-opening";
    const packed = call("hetu.work_changes.methods.plugin_package", {
      work_ref: novel, method_ref: retainedUse.method_ref, plugin_id: pluginId, version: "0.1.0", license: "Apache-2.0",
      action_id: actionId, work_kinds: ["novel", "drama"],
      description: {"zh-CN": "试算替换固定文稿的开篇", en: "Preview an opening replacement"},
      parameters_schema: {type: "object", additionalProperties: false, required: ["quote", "replacement"],
        properties: {quote: {type: "string", minLength: 1}, replacement: {type: "string"}}},
    }, activeGrant);
    expect(packed.method_sha256).toBe(record.execution.method_sha256);
    const packageDirectory = path.join(folder, "retained-method-plugin");
    await mkdir(packageDirectory);
    for (const file of packed.files) {
      expect(["plugin.json", "backend.mjs"]).toContain(file.path);
      const content = Buffer.from(file.base64, "base64");
      expect(createHash("sha256").update(content).digest("hex")).toBe(file.sha256);
      expect(content.toString()).not.toContain(novel.object_id);
      expect(content.toString()).not.toContain(preview.preview_sha256);
      await writeFile(path.join(packageDirectory, file.path), content);
    }
    const agent = new Client({name: "hetu-retained-method-action", version: "1"});
    const channel = new StdioClientTransport({command: machineBinary("hetu-mcp"),
      args: ["--client", "codex", "--collaboration-dir", collaboration], env, stderr: "pipe"});
    channel.stderr?.on("data", () => {});
    await agent.connect(channel);
    try {
      const tool = async (name: string, args: Record<string, unknown>) =>
        (await agent.callTool({name, arguments: args})).structuredContent as any;
      const result = async (name: string, args: Record<string, unknown>) => {
        const reply = await tool(name, args);
        expect(reply.status, JSON.stringify(reply)).toBe("succeeded");
        return reply.data;
      };
      const snapshot = () => result("hetu_plugins_inspect", {});
      const checked = await result("hetu_plugins_inspect_package", {package_directory: packageDirectory});
      expect(checked.manifest).toEqual(packed.manifest);
      const identity = {plugin_id: pluginId, package_sha256: checked.package_sha256};
      const install = await result("hetu_plugins_apply", {
        action: "install", package_directory: packageDirectory, package_sha256: checked.package_sha256,
        expected_sha256: (await snapshot()).state_sha256, authorization_note: "隔离验收确认安装此包",
        operation_key: "install-retained-method",
      });
      expect(install.package_sha256).toBe(checked.package_sha256);
      const scope = {...identity, work_ref: drama};
      const mcpScope = {...scope, management_ref: grants.drama};
      const capabilities = call("hetu.plugins.capabilities", scope, grants.drama);
      expect(capabilities.actions).toEqual(packed.manifest.contributions.actions);
      const mcpCapabilities = await result("hetu_plugins_capabilities", mcpScope);
      expect(mcpCapabilities.capabilities_sha256).toBe(capabilities.capabilities_sha256);
      const invocation = {...scope, capabilities_sha256: capabilities.capabilities_sha256,
        action: actionId, arguments: {baseline: scriptBasis.baseline, parameters: {quote: "INT.", replacement: "EXT."}}};
      const cli = call("hetu.plugins.invoke", invocation, grants.drama);
      expect(cli.invocation.effect).toBe("read");
      const mcp = await result("hetu_plugins_invoke", {...invocation, management_ref: grants.drama});
      const {management_ref: _grant, ...expectedTrial} = reused;
      expect(cli.result.data).toEqual(expectedTrial);
      expect(mcp.result.data).toEqual(expectedTrial);
      const bad = await tool("hetu_plugins_invoke", {...invocation, management_ref: grants.drama,
        arguments: {...invocation.arguments, parameters: {quote: "INT."}}});
      expect(bad.status).not.toBe("succeeded");
      expect(call("hetu.documents.get", {document_id: scriptId}, grants.drama).revision.revision_id)
        .toBe(script.revision.revision_id);

      const change = call("hetu.agent_operations.prepare", {
        action: "hetu.work_changes.apply", summary: "审阅插件试算的场景改动", operation_key: "prepare-plugin-trial",
        input: {...mcp.result.data.change_input, preview_sha256: reused.preview.preview_sha256,
          operation_key: "apply-plugin-trial"},
      }, grants.drama);
      const targetPage = await page.context().newPage();
      const target = await openWorkbenchHost("stdio", targetPage, env);
      try {
        const {view: targetView} = target;
        await targetView.getByRole("button", {name: "打开作品 默认剧本", exact: true}).press("Enter");
        const nav = targetView.getByRole("button", {name: "项目导航", exact: true});
        await expect(nav).toBeVisible({timeout: 15000});
        if (await nav.getAttribute("aria-expanded") !== "true") await nav.press("Enter");
        await navigate(targetView, "管理方案");
        await targetView.getByRole("combobox", {name: "当前管理方案"}).selectOption(change.proposal_id);
        const compared = targetView.getByRole("region", {name: "整组改动"});
        await expect(compared).toContainText("INT.");
        await expect(compared).toContainText("EXT.");
        await targetView.getByRole("button", {name: "批准此方案", exact: true}).press("Enter");
        await targetView.getByRole("button", {name: "确认此审核决定", exact: true}).press("Enter");
        await expect(targetView.getByRole("button", {name: "复制方案执行请求", exact: true})).toBeVisible();
      } finally {
        await target.close();
        await targetPage.close();
      }
      const applied = call("hetu.agent_operations.execute", {
        proposal_id: change.proposal_id, proposal_sha256: change.proposal_sha256, operation_key: "execute-plugin-trial",
      }, grants.drama);
      expect(applied.state).toBe("executed");
      expect(call("hetu.documents.get", {document_id: scriptId}, grants.drama).content).toMatch(/^EXT\./);
      const stale = await tool("hetu_plugins_invoke", {...invocation, management_ref: grants.drama});
      expect(stale.data?.result).toMatchObject({error: {code: "revision_conflict"}});
      await result("hetu_plugins_apply", {action: "disable", ...identity,
        expected_sha256: (await snapshot()).state_sha256, operation_key: "disable-retained-method",
        authorization_note: "隔离验收确认停用此包"});
      const disabled = await tool("hetu_plugins_invoke", {...invocation, management_ref: grants.drama});
      expect(disabled.status).not.toBe("succeeded");
    } finally {
      await agent.close();
    }
  } finally {
    await host.close();
  }
});

for (const surface of ["stdio", "desktop"] as WorkbenchSurface[]) {
  test(`${surface} 固定整组比较、草稿保护、批准和撤销交接`, async ({page}) => {
    test.setTimeout(120000);
    const folder = await mkdtemp(path.join(tmpdir(), "hetu-work-change-review-"));
    const workspace = path.join(folder, "work");
    const profile = path.join(folder, "profile");
    const collaboration = path.join(folder, "collaboration");
    const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
    expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
    const {novel} = JSON.parse(fixture.stdout);
    await mkdir(profile);
    await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [
      {path: workspace, workspace_id: novel.workspace_id, works: [{work_ref: novel, title: "默认小说"}]},
    ]}));
    const env = {
      ...process.env, HETU_DESKTOP_PROFILE: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "LocalSettings"),
      HETU_PLUGIN_STATE_DIR: profile, HETU_COLLABORATION_DIR: collaboration, HETU_PLUGIN_NODE: pluginNode,
    };
    const core = await AppServer.open(machineBinary("hetu-app-server"), workspace);
    const request = (action: string, input: unknown) => core.request("workspace/request", {action, input, contract_revision: "1"});
    const call = async (action: string, input: unknown) => {
      const response = await request(action, input);
      expect(response.status, JSON.stringify(response)).toBe("succeeded");
      return response.data;
    };
    await page.setViewportSize({width: 520, height: 900});
    try {
      const saved = await call("hetu.documents.create", {
        title: "改动目标", kind: "novel_chapter", source_format: "markdown", content: "旧动机", operation_key: "new-document",
      });
      const {document_id, revision_id, sha256} = saved.revision;
      const retiring = await call("hetu.documents.create", {
        title: "待归档章", kind: "novel_chapter", source_format: "markdown", content: "需要保留的原稿", operation_key: "retiring-document",
      });
      const archive = {
        document_id: retiring.revision.document_id,
        revision_id: retiring.revision.revision_id,
        sha256: retiring.revision.sha256,
      };
      const directory = await call("hetu.novels.get", {});
      const parentId = "location_22222222-2222-4222-8222-222222222222";
      const parent = {location_id: parentId, name: "旧站区", aliases: [], description: "",
        interior_exterior: "exterior", archived: false};
      const initialCanon = await call("hetu.blueprints.get", {work_ref: novel});
      await call("hetu.blueprints.save", {work_ref: novel, expected: initialCanon.binding.blueprint_ref,
        typed_changes: [{type: "upsert_location", entity: parent}], operation_key: "seed-canon"});
      const canon = await call("hetu.blueprints.get", {work_ref: novel});
      const source = await call("hetu.resources.create", {
        work_ref: novel, title: "车站参考", category: "research", body: "车票保存在旧站台。", tags: [],
        project_id: null, entity_refs: [], source_notes: "", operation_key: "reference",
      });
      const {baseline} = await call("hetu.work_changes.baseline", {
        work_ref: novel,
        selection: {document_ids: [document_id], resource_ids: [source.resource.resource_id],
          document_ranges: [{document_id, byte_start: 0, byte_end: Buffer.byteLength("旧动机")}],
          canon_fields: {expected: canon.binding.blueprint_ref, paths: ["/locations/0/name"]}},
      });
      const resourceId = source.resource.resource_id;
      const resourceRef = {resource_id: resourceId, revision: source.resource.revision, sha256: source.sha256};
      const saveResourceDraft = (value: unknown) => view.locator("#root").evaluate(
        (_, {resource_id, value}) => window.hetuDesktop.resources("draft", {resource_id, value}),
        {resource_id: resourceId, value},
      );
      const target = (quote: string) => ({
        document_id, result_sha256: createHash("sha256").update(quote).digest("hex"),
        byte_start: 0, byte_end: Buffer.byteLength(quote), quote,
      });
      const usage = {
        resource_ref: {result_key: "station"},
        target_ref: target("新动机"), role: "核对车站原址", archived: false,
      };
      const volume = "volume_11111111-1111-4111-8111-111111111111";
      const grouped = {work_ref: novel, baseline, documents: [{
        document_ref: {document_id, revision_id, sha256},
        patches: [{byte_start: 0, byte_end: Buffer.byteLength("旧动机"), quote: "旧动机", replacement: "新动机"}],
      }],
        structure: {
          expected: {revision: directory.revision, sha256: directory.sha256},
          novel: {
            volumes: [{volume_id: volume, title: "车站卷"}],
            chapters: directory.novel.chapters
              .filter((chapter: {document_id: string}) => chapter.document_id !== archive.document_id)
              .map((chapter: {chapter_id: string; document_id: string}) => ({
                chapter_id: chapter.chapter_id, volume_id: chapter.document_id === document_id ? volume : null,
              }))
              .concat([{title: "卷末新章", volume_id: volume}]),
            archive: [archive],
          },
        },
        canon: {
          expected: canon.binding.blueprint_ref,
          typed_changes: [
            {type: "upsert_character", entity: {
              character_id: "character_11111111-1111-4111-8111-111111111111",
              name: "守站人", aliases: [], description: "追查旧车票", traits: [], facts: [], archived: false,
            }},
            {type: "upsert_location", entity: {
              location_id: "location_33333333-3333-4333-8333-333333333333",
              name: "站长室", aliases: [], description: "", parent_ref: parentId,
              interior_exterior: "interior", archived: false,
            }},
            {type: "upsert_rule", entity: {
              rule_id: "rule_44444444-4444-4444-8444-444444444444", revision: 1,
              type: "forbidden_term", severity: "warning", exception_policy: "author_review",
              rationale: "保留司乘称谓", scope: {packages: ["novel"], document_ids: [], entity_refs: [parentId]},
              parameters: {terms: ["总站管家"], case_sensitive: false, exceptions: ["旧车票题字"]},
            }},
          ],
        },
        resource_changes: [{key: "station", resource_ref: resourceRef, content: {
          title: "车站参考", category: "research", body: "车票由站长保管。", tags: ["站长"],
          project_id: null, entity_refs: [], source_notes: "返工记录",
        }}],
        resource_usages: [usage],
      };
      const preview = await call("hetu.work_changes.preview", grouped);
      const prepared = spawnSync(machineBinary("hetu"), ["--workspace", workspace, "call", "hetu.agent_operations.prepare", "--input", "-", "--json"], {
        env, encoding: "utf8", input: JSON.stringify({
          action: "hetu.work_changes.apply", summary: "核对整组动机", operation_key: "prepare",
          input: {...grouped, preview_sha256: preview.preview.preview_sha256, operation_key: "apply"},
        }),
      });
      expect(prepared.status, prepared.stdout + prepared.stderr).toBe(0);
      const proposal = JSON.parse(prepared.stdout).data;
      const key = {proposal_id: proposal.proposal_id, proposal_sha256: proposal.proposal_sha256};
      let loseRestoreReceipt = surface === "stdio";
      const host = await openWorkbenchHost(surface, page, env, async (method, args, execute) => {
        const response = await execute();
        if (loseRestoreReceipt && method === "workChanges" && args[0] === "restore") {
          loseRestoreReceipt = false;
          throw new Error("测试中断返回回执");
        }
        return response;
      }, "draft");
      const {view} = host;
      try {
        await view.getByRole("button", {name: "打开作品 默认小说", exact: true}).press("Enter");
        const navigation = view.getByRole("button", {name: "项目导航", exact: true});
        if (surface === "stdio") {
          await expect(navigation).toBeVisible({timeout: 15000});
          if (await navigation.getAttribute("aria-expanded") !== "true") await navigation.press("Enter");
        } else if (!(await view.getByRole("button", {name: "管理方案", exact: true}).isVisible()) && await navigation.isVisible()) {
          await navigation.press("Enter");
        }
        await navigate(view, "管理方案");
        await view.getByRole("combobox", {name: "当前管理方案"}).selectOption(proposal.proposal_id);
        const comparison = view.getByRole("region", {name: "整组改动"});
        const sources = comparison.getByRole("region", {name: "固定依据"});
        await expect(sources).toContainText("文稿 1 篇，资料 1 份，媒体 0 项。");
        await expect(sources).toContainText("其中 1 篇文稿仅读取所选的 1 处正文。");
        await expect(sources).toContainText("试算读取所选的 1 个设定字段。");
        await expect(sources).toContainText("覆盖范围限于所选对象及已登记的关系。");
        await expect(comparison.getByRole("heading", {name: "改动目标"})).toBeVisible();
        await expect(comparison).toContainText("旧动机");
        await expect(comparison).toContainText("新动机");
        const layout = comparison.getByRole("region", {name: "卷章目录变化"});
        await expect(layout.getByRole("heading", {name: "车站卷", exact: true})).toBeVisible();
        await expect(layout).toContainText("卷末新章");
        await expect(layout.getByRole("heading", {name: "将归档章节"})).toBeVisible();
        const canonReview = comparison.getByRole("region", {name: "设定改动", exact: true});
        const character = canonReview.getByRole("region", {name: "守站人", exact: true});
        await expect(character.getByRole("group", {name: "当前设定"})).toContainText("尚无此条目");
        await expect(character.getByRole("group", {name: "新设定"})).toContainText("追查旧车票");
        const place = canonReview.getByRole("region", {name: "站长室", exact: true});
        await expect(place.getByRole("group", {name: "新设定"})).toContainText("旧站区");
        const fieldDetails = place.locator("details").filter({hasText: "查看字段差异"});
        await expect(fieldDetails.locator("dl")).toBeHidden();
        await fieldDetails.locator("summary").press("Enter");
        await expect(fieldDetails.locator("dl")).toContainText(parentId);
        await fieldDetails.locator("summary").press("Enter");
        const rule = canonReview.getByRole("region", {name: "保留司乘称谓", exact: true})
          .getByRole("group", {name: "新设定"});
        await expect(rule).toContainText("总站管家");
        await expect(rule).toContainText("旧车票题字");
        await expect(rule.getByText("区分大小写", {exact: true})).toBeVisible();
        await expect(rule.getByText("否", {exact: true})).toBeVisible();
        const resourceReview = comparison.getByRole("region", {name: "资料条目变化"});
        await expect(resourceReview).toContainText("车票保存在旧站台。");
        await expect(resourceReview).toContainText("车票由站长保管。");
        await expect(resourceReview).toContainText("返工记录");
        const usageReview = comparison.getByRole("region", {name: "资料用法变化"});
        await expect(usageReview).toContainText("尚无此用法");
        await expect(usageReview).toContainText("车站参考");
        await expect(usageReview).toContainText("核对车站原址");
        await expect(usageReview).toContainText("新动机");
        expect(await comparison.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
        const sourceToggle = comparison.getByText("查看原文位置", {exact: true});
        await sourceToggle.press("Enter");
        const sourceContext = comparison.locator('pre[aria-label="固定原文上下文"]');
        await expect(sourceContext.locator("mark")).toHaveText("旧动机");
        await sourceToggle.press("Enter");
        await expect(sourceContext).toBeHidden();
        await expect(view.getByRole("combobox", {name: "当前管理方案"})).toHaveValue(proposal.proposal_id);

        if (surface === "stdio") {
          const note = "把动机改成寻找失踪的站长。";
          const revises = {...key, note};
          await view.getByText("让 AI 调整此方案", {exact: true}).press("Enter");
          await view.getByRole("textbox", {name: "调整意见"}).fill(note);
          await view.getByRole("button", {name: "准备调整请求"}).press("Enter");
          await expect.poll(() => page.evaluate(() => JSON.stringify(window.harness.messages.at(-1)))).toContain(proposal.proposal_sha256);
          await expect.poll(() => page.evaluate(() => JSON.stringify(window.harness.messages.at(-1)))).toContain(note);
          const revised = {
            ...grouped,
            documents: [{...grouped.documents[0], patches: [{...grouped.documents[0].patches[0], replacement: "寻找站长"}]}],
            resource_usages: [{...usage, target_ref: target("寻找站长")}],
          };
          const revisedPreview = await call("hetu.work_changes.preview", revised);
          const newProposal = spawnSync(machineBinary("hetu"), ["--workspace", workspace, "call", "hetu.agent_operations.prepare", "--input", "-", "--json"], {
            env, encoding: "utf8", input: JSON.stringify({
              action: "hetu.work_changes.apply", summary: "寻找站长", operation_key: "prepare-revision", revises,
              input: {...revised, preview_sha256: revisedPreview.preview.preview_sha256, operation_key: "apply-revision"},
            }),
          });
          expect(newProposal.status, newProposal.stdout + newProposal.stderr).toBe(0);
          const response = JSON.parse(newProposal.stdout).data;
          expect(response.revises).toEqual(revises);
          await view.getByRole("button", {name: "刷新管理方案"}).press("Enter");
          await view.getByRole("combobox", {name: "当前管理方案"}).selectOption(response.proposal_id);
          await expect(comparison).toContainText("寻找站长");
          await view.getByText("原方案与调整意见", {exact: true}).press("Enter");
          await expect(view.getByText(note, {exact: true})).toBeVisible();
          await view.getByRole("button", {name: "查看原方案", exact: true}).press("Enter");
          await expect(comparison).toContainText("新动机");
          expect((await call("hetu.agent_operations.get", key)).state).toBe("pending");
          expect((await call("hetu.agent_operations.get", {proposal_id: response.proposal_id})).state).toBe("pending");
        }

        const buffer = path.join(profile, "buffers", novel.workspace_id, novel.object_id);
        const confirmDecision = view.getByRole("button", {name: "确认此审核决定", exact: true});
        await mkdir(buffer, {recursive: true});
        await writeFile(path.join(buffer, document_id + ".json"), JSON.stringify({content: "未保存草稿"}));
        await view.getByRole("button", {name: "批准此方案", exact: true}).press("Enter");
        await expect(confirmDecision).toBeEnabled();
        await confirmDecision.press("Enter");
        await expect(view.getByRole("alert")).toContainText("「改动目标」有未保存的改动");
        expect((await call("hetu.agent_operations.get", key)).state).toBe("pending");
        await writeFile(path.join(buffer, document_id + ".json"), JSON.stringify({content: "旧动机"}));
        await writeFile(path.join(buffer, archive.document_id + ".json"), JSON.stringify({content: "待归档的本机草稿"}));
        await confirmDecision.press("Enter");
        await expect(view.getByRole("alert")).toContainText("「待归档章」有未保存的改动");
        expect((await call("hetu.agent_operations.get", key)).state).toBe("pending");
        await writeFile(path.join(buffer, archive.document_id + ".json"), JSON.stringify({content: "需要保留的原稿"}));
        await saveResourceDraft({base: {revision: resourceRef.revision, sha256: resourceRef.sha256},
          edits: {body: "作者的本机资料草稿"}});
        await confirmDecision.press("Enter");
        await expect(view.getByRole("alert")).toContainText("「车站参考」有未保存的改动");
        expect((await call("hetu.agent_operations.get", key)).state).toBe("pending");
        await saveResourceDraft(null);
        await expect(confirmDecision).toBeEnabled();
        await confirmDecision.press("Enter");
        await expect(view.getByRole("button", {name: "复制方案执行请求"})).toBeEnabled({timeout: 20000});
        const execution = spawnSync(machineBinary("hetu"), ["--workspace", workspace, "call", "hetu.agent_operations.execute", "--input", "-", "--json"], {
          env, encoding: "utf8", input: JSON.stringify({...key, operation_key: "execute"}),
        });
        expect(execution.status, execution.stdout + execution.stderr).toBe(0);
        const {change_ref} = JSON.parse(execution.stdout).data.result;
        const updated = await call("hetu.documents.get", {document_id});
        expect(updated.content).toBe("新动机");
        const usages = () => call("hetu.resource_usages.list", {resource_id: resourceId});
        const readResource = () => call("hetu.resources.get", {resource_id: resourceId});
        const updatedResource = await readResource();
        expect(updatedResource.resource.body).toBe("车票由站长保管。");
        expect((await usages()).usages).toHaveLength(1);
        expect((await usages()).usages[0].usage.resource_ref).toEqual({
          resource_id: resourceId, revision: updatedResource.resource.revision, sha256: updatedResource.sha256,
        });
        expect((await usages()).usages[0].usage.target_ref.revision_id).toBe(updated.revision.revision_id);
        expect((await call("hetu.documents.get", {document_id: archive.document_id})).document.archived).toBe(true);
        await view.getByRole("button", {name: "刷新管理方案"}).press("Enter");
        const restore = view.getByRole("button", {name: "复制撤销请求"});
        await expect(restore).toBeVisible();
        await sourceToggle.press("Enter");
        await expect(sourceContext.locator("mark")).toHaveText("旧动机");
        if (surface === "stdio") {
          await restore.press("Enter");
          await expect.poll(() => page.evaluate(() => JSON.stringify(window.harness.messages.at(-1))))
            .toContain(change_ref.change_id);
        }
        const navigateFromHistory = async (label: string) => {
          if (await navigation.isVisible()) {
            const projectNavigation = view.getByRole("complementary", {name: "项目导航", exact: true});
            if (!(await projectNavigation.isVisible())) await navigation.press("Enter");
          }
          await navigate(view, label);
        };
        await navigateFromHistory("变更历史");
        const history = view.getByRole("region", {name: "作品变更历史"});
        const change = history.getByRole("button", {name: /变更 1 篇文稿、目录、设定、1 份资料、1 条资料用法/});
        await change.press("Enter");
        const detail = history.getByRole("region", {name: "固定变更详情"});
        await detail.getByRole("button", {name: "改动目标", exact: true}).press("Enter");
        await expect(detail).toContainText("旧动机");
        await expect(detail).toContainText("新动机");
        await expect(detail.getByRole("heading", {name: "变更前目录"})).toBeVisible();
        await expect(detail.getByRole("heading", {name: "变更后目录"})).toBeVisible();
        await expect(detail.getByRole("heading", {name: "已归档章节"})).toBeVisible();
        const historicalCanon = detail.getByRole("region", {name: "设定改动", exact: true});
        await expect(historicalCanon.getByRole("region", {name: "站长室", exact: true})
          .getByRole("group", {name: "变更后设定"})).toContainText("旧站区");
        await expect(detail.getByRole("region", {name: "资料条目变化"})).toContainText("车票由站长保管。");
        await expect(detail.getByRole("region", {name: "资料用法变化"})).toContainText("新动机");
        expect(await history.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
        const prepareRestore = detail.getByRole("button", {name: "检查能否撤销"});
        const confirmRestore = detail.getByRole("button", {name: "确认整组撤销", exact: true});
        await writeFile(path.join(buffer, document_id + ".json"), JSON.stringify({content: "未保存草稿"}));
        await prepareRestore.press("Enter");
        await expect(history.getByRole("alert")).toContainText("「改动目标」有未保存的改动");
        await writeFile(path.join(buffer, document_id + ".json"), JSON.stringify({content: "新动机"}));
        await saveResourceDraft({base: {revision: updatedResource.resource.revision, sha256: updatedResource.sha256},
          edits: {body: "撤销前尚未保存的资料草稿"}});
        await prepareRestore.press("Enter");
        await expect(history.getByRole("alert")).toContainText("「车站参考」有未保存的改动");
        await saveResourceDraft(null);
        await prepareRestore.press("Enter");
        await expect(confirmRestore).toBeVisible();
        await expect(detail.getByRole("region", {name: "确认整组撤销"})).toContainText("1 份资料、1 条资料用法");
        await confirmRestore.press("Enter");
        if (surface === "stdio") {
          await expect(history.getByRole("alert")).toBeVisible();
          expect((await call("hetu.documents.get", {document_id})).content).toBe("旧动机");
          await navigateFromHistory("管理方案");
          await navigateFromHistory("变更历史");
          await change.press("Enter");
          await prepareRestore.press("Enter");
        }
        await expect(detail.getByRole("heading", {name: "撤销详情"})).toBeVisible();
        await expect(history.getByRole("button", {name: /撤销 1 篇文稿、目录、设定、1 份资料、1 条资料用法/})).toBeVisible();
        await expect(change).toBeVisible();
        expect((await call("hetu.documents.get", {document_id})).content).toBe("旧动机");
        expect((await usages()).usages[0].usage.archived).toBe(true);
        expect((await readResource()).resource.body).toBe("车票保存在旧站台。");
        await expect(detail.getByRole("region", {name: "资料用法变化"})).toContainText("已归档");
        expect((await call("hetu.novels.get", {})).novel.chapters).toEqual(directory.novel.chapters);
        expect((await call("hetu.documents.get", {document_id: archive.document_id})).document.archived).toBeUndefined();
        expect((await call("hetu.blueprints.get", {work_ref: novel})).blueprint.characters).toEqual(canon.blueprint.characters);
        const revertedPlace = historicalCanon.getByRole("region", {name: "站长室", exact: true});
        await expect(revertedPlace.getByRole("group", {name: "变更前设定"})).toContainText("旧站区");
        await expect(revertedPlace.getByRole("group", {name: "变更后设定"})).toContainText("已移除");
        const restoredCanon = await call("hetu.blueprints.get", {work_ref: novel});
        await call("hetu.blueprints.save", {work_ref: novel, expected: restoredCanon.binding.blueprint_ref,
          typed_changes: [{type: "upsert_location", entity: {...parent, name: "新区"}}], operation_key: "rename-parent"});
        await page.emulateMedia({colorScheme: "dark"});
        await change.press("Enter");
        const fixedPlace = historicalCanon.getByRole("region", {name: "站长室", exact: true});
        await expect(fixedPlace.getByRole("group", {name: "变更后设定"})).toContainText("旧站区");

        const current = (await call("hetu.documents.get", {document_id})).revision;
        const direct = {work_ref: novel, documents: [{
          document_ref: {document_id, revision_id: current.revision_id, sha256: current.sha256},
          patches: [{byte_start: 0, byte_end: Buffer.byteLength("旧动机"), quote: "旧动机", replacement: "三次改动"}],
        }]};
        const directPreview = await call("hetu.work_changes.preview", direct);
        const applied = spawnSync(machineBinary("hetu"), ["--workspace", workspace, "call", "hetu.work_changes.apply", "--input", "-", "--json"], {
          env, encoding: "utf8", input: JSON.stringify({
            ...direct, preview_sha256: directPreview.preview.preview_sha256, operation_key: "apply-direct",
          }),
        });
        expect(applied.status, applied.stdout + applied.stderr).toBe(0);
        await writeFile(path.join(buffer, document_id + ".json"), JSON.stringify({content: "三次改动"}));
        const refreshHistory = view.getByRole("button", {name: "刷新变更历史", exact: true});
        await expect(refreshHistory).toBeEnabled();
        await refreshHistory.press("Enter");
        const directChange = history.getByRole("button", {name: /^变更 1 篇文稿 \d/});
        await expect(directChange).toBeEnabled();
        await directChange.press("Enter");
        await expect(directChange).toHaveAttribute("aria-current", "true");
        await expect(prepareRestore).toBeEnabled();
        await prepareRestore.press("Enter");
        await expect(confirmRestore).toBeVisible();
        const latest = (await call("hetu.documents.get", {document_id})).revision;
        await call("hetu.documents.save", {
          document_id, base_revision_id: latest.revision_id, source_format: "markdown", content: "并发修订", operation_key: "concurrent-edit",
        });
        await confirmRestore.press("Enter");
        await expect(history.getByRole("alert")).toContainText(/后续|修订/);
        expect((await call("hetu.documents.get", {document_id})).content).toBe("并发修订");

        if (surface === "stdio") {
          await view.locator("#root").evaluate(async () => {
            const status = await window.hetuDesktop.settings("preferences");
            await window.hetuDesktop.settings("update", {expected_revision: status.revision, patch: {autosave: false}});
          });
          await navigateFromHistory("小说");
          const menu = view.locator('summary[aria-label="文稿操作"]');
          await expect(menu).toBeVisible();
          if (!(await view.getByRole("textbox", {name: "文稿编辑", exact: true}).count())) {
            await menu.click();
            await view.getByRole("button", {name: "编辑", exact: true}).click();
          }
          const editing = view.getByRole("textbox", {name: "文稿编辑", exact: true});
          await editing.press("ControlOrMeta+a");
          await page.keyboard.insertText("本机草稿🌿");
          await expect(view.getByRole("button", {name: "保存修订", exact: true})).toBeEnabled();
          if (!(await view.getByRole("button", {name: "用未保存稿试算", exact: true}).isVisible())) await menu.click();
          await view.getByRole("button", {name: "用未保存稿试算", exact: true}).click();
          const lastMessage = () => page.evaluate(() => JSON.stringify(window.harness.messages.at(-1)));
          await expect.poll(lastMessage).toContain("draft_ref");
          const message = await lastMessage();
          expect(message).not.toContain("本机草稿🌿");
          const draftSha = /"draft_ref":\s*\{\s*"sha256":\s*"([0-9a-f]{64})"/.exec(JSON.parse(message).content[0].text)?.[1];
          expect(draftSha).toBeTruthy();
          const draft = await call("hetu.work_changes.drafts.read", {work_ref: novel, draft_ref: {sha256: draftSha}});
          expect(draft.page.content).toContain("本机草稿🌿");
          const draftedId = draft.document_ref.document_id;
          expect((await call("hetu.documents.get", {document_id: draftedId})).content).not.toContain("本机草稿🌿");
          if (!(await view.getByRole("button", {name: "保存后交给 AI 试算", exact: true}).isVisible())) await menu.click();
          await view.getByRole("button", {name: "保存后交给 AI 试算", exact: true}).click();
          await expect.poll(async () => (await call("hetu.documents.get", {document_id: draftedId})).content)
            .toContain("本机草稿🌿");
          const official = await call("hetu.documents.get", {document_id: draftedId});
          await expect.poll(lastMessage).toContain(official.revision.revision_id);
          expect(await lastMessage()).not.toContain(draftSha);
          expect((await call("hetu.work_changes.drafts.read", {work_ref: novel, draft_ref: {sha256: draftSha}})).base_current).toBe(false);
        }
      } finally {
        await host.close();
      }
    } finally {
      await core.close();
    }
  });
}
