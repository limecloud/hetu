import { expect, test } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fixtureBinary, machineBinary } from "../../desktop/tests/acceptance-paths.ts";
import { codexWorkbench } from "./codex-workbench.ts";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const runComparison = path.resolve(import.meta.dirname, "../../../tools/run-machine-comparison.py");
const pluginNode = process.env.HETU_PACKAGED_APP ? machineBinary("node") : process.env.HETU_PLUGIN_NODE ?? process.execPath;

function reviewCommands(directory: string, fixed: {management_ref: object}) {
  const cli = machineBinary("hetu");
  const collaboration = path.join(directory, "connection");
  const env = {...process.env, HETU_PLUGIN_NODE: pluginNode,
    HETU_PLUGIN_STATE_DIR: path.join(directory, "profile"), HETU_LOCAL_SETTINGS_DIR: path.join(directory, "settings")};
  function run(command: string, evaluation: string, event: number, reference?: any, calculationEvent?: number) {
    const extra = reference ? ["--proposal-id", reference.proposal_id, "--proposal-sha256", reference.proposal_sha256] : [];
    const calculation = calculationEvent === undefined ? [] : ["--calculation-event", String(calculationEvent)];
    return spawnSync("python3", [runComparison, command, "--cli", cli,
      "--case-file", path.join(directory, "case.json"), "--collaboration-dir", collaboration,
      "--evaluation", evaluation, "--event", String(event), ...extra, ...calculation], {env, encoding: "utf8", timeout: 90_000});
  }
  function output(reply: ReturnType<typeof run>) {
    expect(reply.status, reply.error?.message ?? reply.stderr).toBe(0);
    const result = JSON.parse(reply.stdout);
    expect(reply.stdout).not.toContain("grant_id");
    return result;
  }
  function rawCall(action: string, input: object) {
    return spawnSync(cli, ["--client", "codex", "--collaboration-dir", collaboration,
      "call", action, "--input", "-", "--json"], {env, encoding: "utf8", timeout: 30_000,
      input: JSON.stringify({...input, management_ref: fixed.management_ref})});
  }
  function call(action: string, input: object) {
    const reply = rawCall(action, input);
    expect(reply.status, reply.stderr + reply.stdout).toBe(0);
    return JSON.parse(reply.stdout).data;
  }
  function decide(proposal: any, decision: string) {
    const {proposal_id, proposal_sha256} = proposal;
    const ref = {proposal_id, proposal_sha256};
    const state = call("hetu.agent_operations.get", ref);
    call("hetu.agent_operations.record_decision", {...ref, expected_state_revision: state.state_revision,
      decision, authorization_note: "仅隔离测试中的审阅决定", operation_key: `fixture-${decision}-${proposal_id}`});
    return ref;
  }
  return {run, output, call, rawCall, decide};
}

test("独立 Codex 客户端共用固定输入并记录两种预览", async () => {
  const codex = process.env.HETU_ACCEPT_CODEX_BINARY;
  test.skip(!codex, "需指定官方 Codex CLI");
  test.setTimeout(180_000);
  const directory = await mkdtemp(path.join(tmpdir(), "hetu-transform-comparison-"));
  const collaboration = path.join(directory, "connection");
  const example = spawnSync(fixtureBinary("baseline_fixture"), [
    path.join(directory, "work"), collaboration, "--transform-comparison",
  ], { encoding: "utf8" });
  expect(example.status, example.error?.message ?? example.stderr).toBe(0);
  const fixed = JSON.parse(example.stdout);
  const casePath = path.join(directory, "case.json");
  await writeFile(casePath, example.stdout, { mode: 0o600 });
  const entry = path.resolve(import.meta.dirname, "../../../tools/evaluate-machine-task.py");
  const input = { work_ref: fixed.work_ref, baseline: fixed.baseline };
  const reports = [];
  for (const [arm, preview] of [
    ["actions", "hetu.work_changes.preview"],
    ["transform", "hetu.work_changes.transform"],
  ] as const) {
    const root = path.join(directory, arm);
    const client = await codexWorkbench(codex!, "python3", {
      HETU_LOCAL_SETTINGS_DIR: path.join(directory, "settings"),
    }, [
      entry, "--cli", machineBinary("hetu"), "--mcp", machineBinary("hetu-mcp"),
      "--root", root, "--case", "novel", "--goal", fixed.goal, "--collaboration-dir", collaboration,
      "--comparison-input", casePath, "--comparison-path", arm, "--comparison-stdio",
    ]);
    try {
      const tools = await client.listTools();
      expect(tools.tools).toHaveLength(1);
      const tool = tools.tools[0] as { name: string; inputSchema: { properties: { action: { enum: string[] } } } };
      expect(tool.inputSchema.properties.action.enum).toEqual([
        "hetu.collaboration.inspect", "hetu.methods.read", "hetu.work_changes.state", preview,
      ].sort());
      let calls = 0;
      const call = async (action: string, parameters: object, view?: object) => {
        calls++;
        const reply = await client.callTool({
          name: tool.name, arguments: { action, input: parameters, ...(view && { view }) },
        });
        expect(JSON.stringify(reply)).not.toContain(fixed.management_ref.grant_id);
        return reply.structuredContent as any;
      };
      expect((await call("hetu.work_changes.apply", input)).error.code).toBe("comparison_tool_unavailable");
      expect((await call("hetu.work_changes.state", {
        ...input, baseline: { ...input.baseline, sha256: "0".repeat(64) },
      })).error.code).toBe("comparison_baseline_mismatch");
      const contract = await call("hetu.collaboration.inspect", { action: preview });
      expect(contract.status).toBe("succeeded");
      const method = contract.data.actions[0].method_resource;
      expect(method.action).toBe("hetu.methods.read");
      const rule = await call(method.action, method.input);
      expect(rule.status).toBe("succeeded");
      expect(rule.data.sha256).toBe(method.input.expected_sha256);
      expect(rule.data.page.content).toMatch(/^## 同组修改正文、目录和设定/);
      const inspect = { action: preview, include_schema: true };
      const describe = await call("hetu.collaboration.inspect", inspect);
      expect(describe.status).toBe("succeeded");
      if (describe.data.response?.complete === false) {
        const page = await call("hetu.collaboration.inspect", inspect, {
          ...describe.data.response.read.input.view, result_path: "/actions/0/input_schema",
        });
        expect(page.status).toBe("succeeded");
        expect(page.data.view.fields?.some((field: { name: string }) => field.name === "properties")
          ?? Boolean(page.data.view.value?.properties)).toBe(true);
      } else {
        expect(describe.data.actions[0].name).toBe(preview);
        expect(describe.data.actions[0].input_schema.properties).toHaveProperty("baseline");
      }
      const state = await call("hetu.work_changes.state", input);
      expect(state.status).toBe("succeeded");
      const quote = "青铜钥匙";
      const anchor = "回港信物是";
      const proposedChanges = (replacement: string, repetitions: number) => arm === "actions" ? {
        ...input,
        documents: state.data.state.documents.flatMap((document: { content: string; document_ref: object }) => {
          const at = document.content.indexOf(anchor + quote);
          if (at === -1) return [];
          const start = Buffer.byteLength(document.content.slice(0, at) + anchor);
          return [{ document_ref: document.document_ref, patches: [{
            byte_start: start, byte_end: start + Buffer.byteLength(quote), quote,
            replacement: replacement.repeat(repetitions),
          }] }];
        }),
      } : {
        ...input, expected_state_sha256: state.data.state_sha256,
        parameters: { anchor, quote, replacement, repetitions },
        method: { runtime: state.data.runtime, source: `
          let replacement = "";
          for index in 0..parameters.repetitions {
            replacement += parameters.replacement;
          }
          let documents = [];
          for document in state.documents {
            let parts = document.content.split(parameters.anchor + parameters.quote);
            if parts.len() == 2 {
              let start = utf8_len(parts[0] + parameters.anchor);
              documents.push(#{document_ref: document.document_ref, patches: [#{
                byte_start: start, byte_end: start + utf8_len(parameters.quote),
                quote: parameters.quote, replacement: replacement
              }]});
            }
          }
          #{documents: documents}
        ` },
      };
      const wrongText = '"银色船铃"';
      const repetitions = 900;
      const wrongInput = proposedChanges(wrongText, repetitions);
      const firstLegalEvent = calls;
      const wrong = await call(preview, wrongInput);
      expect(wrong.status, JSON.stringify(wrong.error)).toBe("succeeded");
      expect(wrong.data.response.complete).toBe(false);
      expect(wrong.data.preview.preview_sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(wrong.data.preview.preview_sha256).not.toBe(fixed.expected_preview_sha256);
      expect(wrong.data.response.read.base_input.source).toBe("original_request");
      const page = await call(preview, wrongInput, {
        ...wrong.data.response.read.input_patch.view,
        result_path: "/preview/documents/0/patches/0/replacement",
      });
      expect(page.status, JSON.stringify(page.error)).toBe("succeeded");
      expect(page.data.view.source_result_sha256).toBe(wrong.data.response.source_result_sha256);
      expect(page.data.view.page.content).toBe(wrongText.repeat(repetitions));
      const firstMatchingEvent = calls;
      const expected = await call(preview, proposedChanges("银色船铃", 1));
      expect(expected.status, JSON.stringify(expected.error)).toBe("succeeded");
      expect(expected.data.preview.preview_sha256).toBe(fixed.expected_preview_sha256);
      while (calls < fixed.call_limit) {
        const after = await call("hetu.work_changes.state", input);
        expect(after.status).toBe("succeeded");
        expect(after.data.state_sha256).toBe(state.data.state_sha256);
      }
      expect((await call("hetu.work_changes.state", input)).error.code).toBe("comparison_call_limit");
      const report = JSON.parse(await readFile(path.join(root, "evaluation.json"), "utf8"));
      expect(report.comparison.first_legal_preview.event).toBe(firstLegalEvent);
      expect(report.comparison.first_matching_preview.event).toBe(firstMatchingEvent);
      expect(report.comparison.first_matching_preview.preview_sha256).toBe(fixed.expected_preview_sha256);
      expect(report.events.filter((event: { forwarded: boolean }) => event.forwarded)).toHaveLength(fixed.call_limit - 2);
      expect(JSON.stringify(report)).not.toContain(fixed.management_ref.grant_id);
      reports.push(report.comparison);
    } finally {
      await client.close();
    }
  }
  expect(reports[0].input_sha256).toBe(reports[1].input_sha256);
  expect(reports[0].goal_sha256).toBe(reports[1].goal_sha256);
  const reviews = reviewCommands(directory, fixed);
  const files = ["actions", "transform"].map(arm => path.join(directory, arm, "evaluation.json"));
  const events = reports.map(report => report.first_matching_preview.event);
  const proposals = files.map((file, index) => reviews.output(reviews.run("prepare-review", file, events[index])));
  expect(proposals[0].preview_sha256).toBe(proposals[1].preview_sha256);
  expect(proposals[0].proposal_id).not.toBe(proposals[1].proposal_id);
  const mismatched = reviews.run("read-decision", files[0], events[0], proposals[1]);
  expect(mismatched.status).toBe(2);
  expect(mismatched.stderr).toContain("未绑定这份对照报告及所选事件");
  reviews.decide(proposals[0], "reject");
  const rejected = reviews.output(reviews.run("read-decision", files[0], events[0], proposals[0]));
  expect(rejected).toMatchObject({proposal_state: "rejected", author_decision: {decision: "reject"}, change_ref: null});
  const ref = reviews.decide(proposals[1], "approve");
  const approved = reviews.output(reviews.run("read-decision", files[1], events[1], ref));
  expect(approved).toMatchObject({proposal_state: "approved",
    author_decision: {channel: "agent_conversation", decision: "approve"}, change_ref: null});
  const applied = reviews.call("hetu.agent_operations.execute", {...ref, operation_key: "comparison-acceptance"});
  const adopted = reviews.output(reviews.run("read-decision", files[1], events[1], ref));
  expect(adopted).toMatchObject({proposal_state: "executed", author_decision: approved.author_decision,
    change_ref: applied.result.change_ref});
  const reviewClient = new Client({name: "fixed-comparison-review", version: "1"});
  try {
    await reviewClient.connect(new StdioClientTransport({command: machineBinary("hetu-mcp"),
      args: ["--client", "codex", "--collaboration-dir", collaboration]}));
    const reply = await reviewClient.callTool({name: "hetu_get_management_operation",
      arguments: {...ref, management_ref: fixed.management_ref}});
    expect(reply.structuredContent).toMatchObject({status: "succeeded", data: {
      review_decision: approved.author_decision, result: {change_ref: adopted.change_ref},
    }});
  } finally {
    await reviewClient.close();
  }
  expect(reviews.output(reviews.run("prepare-review", files[1], events[1]))).toMatchObject({...ref, proposal_state: "executed"});
  const wrongDigest = reviews.run("read-decision", files[1], events[1], {...ref, proposal_sha256: "0".repeat(64)});
  expect(wrongDigest.status).toBe(2);
  expect(wrongDigest.stderr).toContain("hetu.stale_evidence");
  const changed = JSON.parse(await readFile(files[1], "utf8"));
  changed.events[events[1]].result.data.preview.preview_sha256 = "a".repeat(64);
  const changedFile = path.join(directory, "changed-evaluation.json");
  await writeFile(changedFile, JSON.stringify(changed));
  expect(reviews.run("read-decision", changedFile, events[1], ref).stderr).toContain("没有可核对的成功回执");
});

test("真实视听插件区分两条路径的合法候选和目标命中", async () => {
  const pluginDirectory = process.env.HETU_TEST_VIDEO_STUDIO;
  test.skip(!pluginDirectory, "需指定视听制作开发包");
  test.setTimeout(240_000);
  const directory = await mkdtemp(path.join(tmpdir(), "hetu-video-comparison-"));
  const cli = machineBinary("hetu");
  const collaboration = path.join(directory, "connection");
  const casePath = path.join(directory, "case.json");
  const entry = (name: string) => path.resolve(import.meta.dirname, "../../../tools", name);
  const pluginManager = process.env.HETU_PLUGIN_MANAGER;
  const fixture = spawnSync("python3", [
    entry("prepare-video-comparison.py"), "--fixture", fixtureBinary("baseline_fixture"),
    "--cli", cli, "--plugin-directory", pluginDirectory!, "--root", directory,
  ], { encoding: "utf8", env: { ...process.env, HETU_PLUGIN_NODE: pluginNode }, timeout: 60_000 });
  expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
  const fixed = JSON.parse(await readFile(casePath, "utf8"));
  const publicTask = await readFile(path.join(directory, "task.json"), "utf8");
  expect(publicTask).not.toContain(fixed.management_ref.grant_id);
  expect(publicTask).not.toContain("expected_timeline");
  const stateInput = { work_ref: fixed.work_ref, baseline: fixed.baseline };
  const binding = { ...fixed.plugin, capabilities_sha256: fixed.capabilities_sha256 };
  const reviews = reviewCommands(directory, fixed);
  const reports = [];
  let failedCalculationEvent: number | undefined;
  let revisedCandidateEvent: number | undefined;

  for (const arm of ["actions", "transform"]) {
    const root = path.join(directory, arm);
    const client = new Client({ name: "video-comparison-test", version: "1" });
    const transport = new StdioClientTransport({
      command: "python3",
      args: [entry("evaluate-machine-task.py"), "--cli", cli, "--mcp", machineBinary("hetu-mcp"),
        "--root", root, "--case", "video", "--goal", fixed.goal, "--collaboration-dir", collaboration,
        "--comparison-input", casePath, "--comparison-path", arm, "--comparison-stdio"],
      env: {HETU_PLUGIN_NODE: pluginNode, ...(pluginManager ? {HETU_PLUGIN_MANAGER: pluginManager} : {})},
    });
    try {
      await client.connect(transport);
      const [tool] = (await client.listTools()).tools;
      const actions = (tool.inputSchema.properties?.action as { enum: string[] }).enum;
      expect(actions.includes("hetu.work_changes.calculate")).toBe(arm === "transform");
      expect(actions.includes("comparison.calculate")).toBe(arm === "transform");
      expect(Boolean(tool.inputSchema.properties?.source)).toBe(arm === "transform");
      expect(actions).toEqual(expect.arrayContaining([
        "comparison.read_state", "comparison.read_put_edit", "comparison.prepare_candidate",
      ]));
      expect(tool.description).toContain("plugin_read_request");
      if (arm === "transform") {
        expect(tool.description).toContain("把自行编写的 Rhai 源码填入 input.method.source");
        expect(tool.description).toContain("试算成功后，原样调用计算回包中的 candidate_request");
        expect(tool.description).not.toContain("调用插件能力回包中的 candidate_request");
      } else {
        expect(tool.description).toContain("调用插件能力回包中的 candidate_request");
        expect(tool.description).not.toContain("trial_request");
      }
      let attemptedCalls = 0;
      const call = async (action: string, input: object, view?: object, source?: string) => {
        const event = attemptedCalls++;
        const response = await client.callTool({ name: tool.name, arguments: {
          action, input, ...(view && {view}), ...(source !== undefined && {source}),
        } });
        expect(JSON.stringify(response)).not.toContain(fixed.management_ref.grant_id);
        return { ...response.structuredContent as any, isError: response.isError, event };
      };
      if (arm === "transform") {
        const early = await call("comparison.prepare_candidate", {});
        expect(early.error.code).toBe("comparison_template_unavailable");
        expect(early.error.message).toContain("comparison.read_put_edit");
      }
      const capabilities = arm === "actions" ? await call("hetu.plugins.capabilities", fixed.plugin) :
        await call("comparison.read_put_edit", {});
      expect(capabilities.status, JSON.stringify(capabilities.error)).toBe("succeeded");
      const candidateInput = {...binding, action: "put_edit", prepare_work_change: true, arguments: fixed.object};
      if (arm === "actions") {
        expect(capabilities.data.candidate_request).toEqual({action: "hetu.plugins.invoke", input: candidateInput});
      } else {
        expect(capabilities.data.candidate_request).toBeUndefined();
      }
      type EditContract = {id: string; input_schema: {properties: Record<string, unknown>}};
      const discovered: EditContract[] = capabilities.data.actions ?? [];
      let putEditContract: EditContract | undefined = capabilities.data.action ?? discovered.find(action => action.id === "put_edit");
      if (capabilities.data.response) {
        const index = capabilities.data.action_index?.put_edit;
        expect(index).toEqual(expect.any(Number));
        const view = capabilities.data.response.read.input.view;
        const read = capabilities.data.put_edit_read_request;
        expect(read).toEqual({
          action: "hetu.plugins.capabilities", input: fixed.plugin, view: {...view, result_path: `/actions/${index}`},
        });
        const stale = await call(read.action, read.input, {...read.view, expected_result_sha256: "0".repeat(64)});
        expect(stale.isError).toBe(true);
        const page = await call(read.action, read.input, read.view);
        expect(page.status, JSON.stringify(page.error)).toBe("succeeded");
        putEditContract = page.data.view.value;
      }
      expect(putEditContract).toMatchObject({
        id: "put_edit", effect: "managed_write", input_schema: expect.objectContaining({
          required: expect.arrayContaining(["object_id", "expected_revision", "expected_sha256", "edit"]),
        }),
      });
      const editSchema = putEditContract?.input_schema.properties.edit;
      expect(editSchema).toMatchObject({properties: {clips: {items: {
        additionalProperties: false, properties: {
          brightness_percent: {type: "integer"}, saturation_percent: {type: "integer"},
        },
      }}}});
      let candidateTemplate = {action: "hetu.plugins.invoke",
        input: {...binding, action: "put_edit", prepare_work_change: true, arguments: {}}};
      if (arm === "actions") {
        const exactInput = {...fixed.plugin, action_id: "put_edit"};
        const exact = await call("comparison.read_put_edit", {});
        expect(exact.status, JSON.stringify(exact.error)).toBe("succeeded");
        const exactData = {...binding, action: putEditContract};
        expect(exact.data).toMatchObject(exactData);
        expect(exact.data.actions).toBeUndefined();
        expect(exact.data.candidate_request).toEqual(capabilities.data.candidate_request);
        const discovered = reviews.call("hetu.plugins.capabilities", exactInput);
        expect(discovered).toEqual({...exactData, candidate_request: candidateTemplate, management_ref: fixed.management_ref});
        candidateTemplate = discovered.candidate_request;
        const directClient = new Client({name: "direct-video-capability-test", version: "1"});
        try {
          await directClient.connect(new StdioClientTransport({
            command: machineBinary("hetu-mcp"), args: ["--client", "codex", "--collaboration-dir", collaboration],
            env: {HETU_PLUGIN_NODE: pluginNode, HETU_PLUGIN_STATE_DIR: path.join(directory, "profile"),
              HETU_LOCAL_SETTINGS_DIR: path.join(directory, "settings"),
              ...(pluginManager ? {HETU_PLUGIN_MANAGER: pluginManager} : {})},
          }));
          const direct = await directClient.callTool({name: "hetu_call_action", arguments: {
            action: "hetu.plugins.capabilities", input: {...exactInput, management_ref: fixed.management_ref},
          }});
          expect(direct.isError).toBeFalsy();
          expect(direct.structuredContent).toMatchObject({data: {...exactData, candidate_request: candidateTemplate}});
        } finally {
          await directClient.close();
        }
        const readAction = reviews.call("hetu.plugins.capabilities", {...exactInput, action_id: "get_project"});
        expect(readAction.action.effect).toBe("read");
        expect(readAction.candidate_request).toBeUndefined();
        const missing = await call("hetu.plugins.capabilities", {...exactInput, action_id: "nonexistent_action"});
        expect(missing.error.code).toBe("hetu.capability_unavailable");
        const stalePackage = reviews.rawCall("hetu.plugins.capabilities", {...exactInput, package_sha256: "0".repeat(64)});
        expect(JSON.parse(stalePackage.stdout).error.code).toBe("hetu.plugin_operation_failed");
        const otherWork = {...fixed.work_ref, object_id: "video_00000000-0000-4000-8000-000000000000"};
        const forbidden = reviews.rawCall("hetu.plugins.capabilities", {...exactInput, work_ref: otherWork});
        expect(JSON.parse(forbidden.stdout).error.code).toBe("forbidden");
      }
      const state = await call("comparison.read_state", {});
      expect(state.status, JSON.stringify(state.error)).toBe("succeeded");
      const project = state.data.state.plugin_objects[0];
      expect(project.object_ref.sha256).toBe(fixed.object.expected_sha256);
      const original = project.content.edits[0];
      expect(original.clips.map((clip: {id: string}) => clip.id)).toEqual(["A", "B", "C"]);
      const putEdit = (edit: object, parameters: object = fixed.object) => call(candidateTemplate.action, {
        ...candidateTemplate.input, arguments: {...parameters, edit},
      });
      if (arm === "actions") {
        const invalidType = await putEdit([original]);
        expect(invalidType.error).toMatchObject({code: "hetu.plugin_operation_failed",
          message: expect.stringContaining("输入位置 /edit 应为 object")});
        const {id: _id, ...editWithoutId} = original;
        const missingId = reviews.rawCall(candidateTemplate.action, {...candidateTemplate.input,
          arguments: {...fixed.object, edit: editWithoutId, operation_key: "comparison-missing-edit-id"}});
        expect(JSON.parse(missingId.stdout).error).toMatchObject({code: "hetu.plugin_operation_failed",
          message: expect.stringContaining("缺少必填字段 /edit/id")});
      }
      const confused = await call("hetu.plugins.invoke", {
        ...(arm === "actions" ? fixed.plugin : {}), action_id: "put_edit", arguments: {edit: original},
      });
      expect(confused.error.code).toBe(arm === "actions" ? "comparison_tool_unavailable" : "comparison_baseline_mismatch");
      expect(confused.error.candidate_request).toEqual(arm === "actions" ? capabilities.data.candidate_request : undefined);
      if (arm === "transform") {
        expect(confused.error.trial_request).toEqual(state.data.trial_request);
        expect(confused.error.resolution).toEqual({action: "hetu.work_changes.state", input: stateInput});
      }
      const staleObject = await putEdit(original, {...fixed.object, expected_revision: 0});
      expect(staleObject.error.code).toBe("comparison_baseline_mismatch");
      expect(staleObject.error.candidate_request).toEqual(arm === "actions" ? capabilities.data.candidate_request : undefined);
      const invalid = await putEdit({...original, id: "bad-duration", duration: 2499});
      expect(invalid.isError).toBe(true);
      expect(invalid.data.result.error.code).toBe("invalid_input");
      const legal = await putEdit({...original, id: "original-order"});
      expect(legal.data.result.data.candidate_ref.sha256).toMatch(/^[a-f0-9]{64}$/);

      const fixedCalculation = {...stateInput, expected_state_sha256: state.data.state_sha256,
        parameters: {}, method: {runtime: state.data.runtime}};
      if (arm === "transform") {
        expect(state.data.trial_request).toEqual({action: "hetu.work_changes.calculate", input: fixedCalculation});
        expect(state.data.trial_fill).toEqual(["/method/source"]);
      } else {
        expect(state.data.trial_request).toBeUndefined();
      }
      const calculateInput = {...(confused.error.trial_request?.input ?? fixedCalculation),
        parameters: {a_cut_ms: 400, c_cut_ms: 200}, method: {runtime: state.data.runtime, source: `
          fn part(clip, id, start, end) {
            clip.id = id;
            clip.source_start = start;
            clip.source_end = end;
            clip
          }
          let project = state.plugin_objects[0];
          let edit = project.content.edits[0];
          let a = edit.clips[0];
          let b = edit.clips[1];
          let c = edit.clips[2];
          let a_cut = a.source_start + parameters.a_cut_ms;
          let c_cut = c.source_start + parameters.c_cut_ms;
          let position = 0;
          let clips = [];
          for clip in [part(c, "C1", c.source_start, c_cut), part(a, "A1", a.source_start, a_cut), b,
                       part(c, "C2", c_cut, c.source_end), part(a, "A2", a_cut, a.source_end)] {
            clip.output_start = position;
            position += clip.source_end - clip.source_start;
            clip.output_end = position;
            clips.push(clip);
          }
          edit.id = "transform-edit";
          edit.clips = clips;
          edit.duration = position;
          #{object_id: project.object_ref.object_id, expected_revision: project.object_ref.revision,
            expected_sha256: project.object_ref.sha256, edit: edit}
        `}};
      let next;
      if (arm === "transform") {
        const wrongBasis = await call("hetu.work_changes.calculate", {
          ...calculateInput, expected_state_sha256: "0".repeat(64),
        });
        expect(wrongBasis.error).toMatchObject({transform_diagnostic: {phase: "baseline"}});
        expect(wrongBasis.data?.candidate_request).toBeUndefined();
        failedCalculationEvent = wrongBasis.event;
        const trialInput = {source: calculateInput.method.source, parameters: calculateInput.parameters};
        const override = await call("comparison.calculate", {...trialInput, expected_state_sha256: "0".repeat(64)});
        expect(override.error.code).toBe("comparison_template_input_invalid");
        const duplicate = await call("comparison.calculate", trialInput, undefined, trialInput.source);
        expect(duplicate.error.code).toBe("comparison_template_input_invalid");
        const calculated = await call("comparison.calculate", {parameters: trialInput.parameters}, undefined, trialInput.source);
        expect(calculated.status, JSON.stringify(calculated.error)).toBe("succeeded");
        expect(calculated.data.output).toMatchObject(fixed.object);
        expect(calculated.data.candidate_request).toEqual({action: "hetu.plugins.invoke",
          input: {...candidateInput, arguments: calculated.data.output}});
        next = calculated.data.output.edit;
      } else {
        expect((await call("hetu.work_changes.calculate", calculateInput)).error.code)
          .toBe("comparison_tool_unavailable");
        const [a, b, c] = original.clips;
        const part = (clip: object, id: string, start: number, end: number) =>
          ({...clip, id, source_start: start, source_end: end});
        let position = 0;
        const clips = [
          part(c, "C1", c.source_start, c.source_start + 200),
          part(a, "A1", a.source_start, a.source_start + 400), b,
          part(c, "C2", c.source_start + 200, c.source_end),
          part(a, "A2", a.source_start + 400, a.source_end),
        ].map(clip => {
          const output_start = position;
          position += clip.source_end - clip.source_start;
          return {...clip, output_start, output_end: position};
        });
        next = {...original, id: "action-edit", clips, duration: position};
      }
      const changedLook = await putEdit({...next, id: "wrong-brightness",
        clips: [{...next.clips[0], brightness_percent: 124}, ...next.clips.slice(1)]});
      if (arm === "transform") revisedCandidateEvent = changedLook.event;
      const changedSaturation = await putEdit({...next, id: "wrong-saturation",
        clips: [{...next.clips[0], saturation_percent: 0}, ...next.clips.slice(1)]});
      expect(changedSaturation.data.result.data.candidate_ref.sha256).toMatch(/^[a-f0-9]{64}$/);
      const candidateFields = arm === "actions" ? {edit: next} : {};
      const matched = await call("comparison.prepare_candidate", candidateFields);
      expect(matched.data.result.data.candidate_ref.sha256).toMatch(/^[a-f0-9]{64}$/);
      const unchanged = await call("hetu.work_changes.state", stateInput);
      expect(unchanged.status, JSON.stringify(unchanged.error)).toBe("succeeded");
      expect(unchanged.data.state_sha256).toBe(state.data.state_sha256);
      while (attemptedCalls < fixed.call_limit) {
        expect((await call("hetu.work_changes.state", stateInput)).status).toBe("succeeded");
      }
      expect((await call("hetu.work_changes.state", stateInput)).error.code).toBe("comparison_call_limit");
      const report = JSON.parse(await readFile(path.join(root, "evaluation.json"), "utf8"));
      expect(report.comparison).toMatchObject({
        first_legal_candidate: {event: legal.event, meets_goal: false},
        first_matching_candidate: {event: matched.event, meets_goal: true},
        attempted_calls: fixed.call_limit + 1,
        diagnostics: expect.arrayContaining([
          expect.objectContaining({event: invalid.event, phase: "plugin", code: "invalid_input"}),
          expect.objectContaining({phase: "dispatch", code: "comparison_call_limit"}),
        ]),
      });
      expect(report.events[changedLook.event].result.data.result.status).toBe("succeeded");
      expect(report.events[confused.event]).toMatchObject({forwarded: false});
      expect(report.events[confused.event].operation_key).toBeUndefined();
      if (arm === "transform") {
        expect(report.events[0]).toMatchObject({action: "comparison.prepare_candidate", forwarded: false});
        expect(report.events[0].operation_key).toBeUndefined();
        const [calculated] = report.comparison.first_matching_candidate.calculation_events;
        expect(report.events[calculated]).toMatchObject({action: "hetu.work_changes.calculate", input: calculateInput,
          template_request: {action: "comparison.calculate", input: {parameters: calculateInput.parameters},
            source: calculateInput.method.source}});
      }
      expect(report.events[state.event]).toMatchObject({action: "hetu.work_changes.state", input: stateInput,
        template_request: {action: "comparison.read_state", input: {}}});
      expect(report.events[matched.event]).toMatchObject({action: "hetu.plugins.invoke",
        input: {...candidateInput, arguments: {...fixed.object, edit: next}},
        template_request: {action: "comparison.prepare_candidate", input: candidateFields}});
      expect(report.events[matched.event].operation_key).not.toBe(report.events[legal.event].operation_key);
      expect(report.pending_operation).toBeUndefined();
      expect(JSON.stringify(report)).not.toContain(fixed.management_ref.grant_id);
      reports.push(report.comparison);
    } finally {
      await client.close();
    }
  }
  expect(reports[0].input_sha256).toBe(reports[1].input_sha256);
  expect(reports[0].goal_sha256).toBe(reports[1].goal_sha256);
  const actionsFile = path.join(directory, "actions", "evaluation.json");
  const transformFile = path.join(directory, "transform", "evaluation.json");
  const event = reports[1].first_matching_candidate.event;
  expect(reports[0].first_matching_candidate.calculation_events).toEqual([]);
  expect(reports[1].first_matching_candidate.calculation_events).toHaveLength(1);
  const [calculationEvent] = reports[1].first_matching_candidate.calculation_events;
  const ordinary = reviews.output(reviews.run("prepare-review", actionsFile, reports[0].first_matching_candidate.event));
  expect(ordinary.calculation).toBeUndefined();
  expect(reviews.output(reviews.run("read-decision", actionsFile, reports[0].first_matching_candidate.event, ordinary)))
    .toMatchObject({proposal_state: "pending", author_decision: null, change_ref: null});
  expect(failedCalculationEvent).toBeDefined();
  expect(revisedCandidateEvent).toBeDefined();
  expect(reviews.run("prepare-review", transformFile, event, undefined, failedCalculationEvent).stderr)
    .toContain("没有当前固定工程的成功回执");
  expect(reviews.run("prepare-review", transformFile, revisedCandidateEvent!, undefined, calculationEvent).stderr)
    .toContain("计算输出与本次候选的完整插件参数不一致");
  const report = JSON.parse(await readFile(transformFile, "utf8"));
  const original = {...report.events[calculationEvent].result.data.execution};
  report.events[calculationEvent].result.data.execution.result_sha256 = "0".repeat(64);
  const changedReport = path.join(directory, "changed-calculation.json");
  await writeFile(changedReport, JSON.stringify(report));
  expect(reviews.run("prepare-review", changedReport, event, undefined, calculationEvent).stderr)
    .toContain("没有当前固定工程的成功回执");
  report.events[calculationEvent].result.data.execution = original;
  report.events[calculationEvent].input.parameters.a_cut_ms = 300;
  await writeFile(changedReport, JSON.stringify(report));
  expect(reviews.run("prepare-review", changedReport, event, undefined, calculationEvent).stderr).toContain("hetu.stale_evidence");
  const prepared = reviews.output(reviews.run("prepare-review", transformFile, event, undefined, calculationEvent));
  expect(prepared.candidate_ref).toEqual(reports[1].first_matching_candidate.candidate_ref);
  expect(prepared.calculation).toMatchObject({event: calculationEvent, result_sha256: original.result_sha256});
  expect(reviews.run("read-decision", actionsFile, reports[0].first_matching_candidate.event, prepared).status).toBe(2);
  const ref = reviews.decide(prepared, "approve");
  const applied = reviews.call("hetu.agent_operations.execute", {...ref, operation_key: "comparison-video-acceptance"});
  expect(applied.result.change.method_calculation).toMatchObject({execution: original,
    professional: {action: "put_edit", candidate_ref: prepared.candidate_ref}});
  const adopted = reviews.output(reviews.run("read-decision", transformFile, event, ref, calculationEvent));
  expect(adopted).toMatchObject({proposal_state: "executed", candidate_ref: prepared.candidate_ref,
    calculation: prepared.calculation, author_decision: {channel: "agent_conversation", decision: "approve"},
    change_ref: applied.result.change_ref});
  expect(reviews.output(reviews.run("prepare-review", transformFile, event, undefined, calculationEvent)))
    .toMatchObject({...ref, calculation: prepared.calculation, proposal_state: "executed"});

  const retain = reviews.call("hetu.agent_operations.prepare", {
    action: "hetu.work_changes.methods.record_use", summary: "留存实际应用的交错剪法", operation_key: "comparison-retain-review",
    input: {work_ref: fixed.work_ref, outcome: "applied", change_ref: adopted.change_ref, goal: "三段素材交错成五段",
      retain_method_title: "五段交错剪法", operation_key: "comparison-retain-method"},
  });
  const retained = reviews.call("hetu.agent_operations.execute", {
    ...reviews.decide(retain, "approve"), operation_key: "comparison-retain-execute",
  });
  const method_ref = retained.result.record.evidence.retained_method.method_ref;
  expect(reviews.call("hetu.work_changes.methods.replay", {work_ref: fixed.work_ref, method_ref})).toMatchObject({
    reproduced: true, execution: original, original_preview_sha256: adopted.preview_sha256,
  });
  const method = reviews.call("hetu.work_changes.methods.get", {work_ref: fixed.work_ref, method_ref}).record.method;
  const replacementMethod = {...method, source: `// 保留原剪法\n${method.source}`};
  const replacement = reviews.call("hetu.work_changes.methods.replay", {work_ref: fixed.work_ref, method_ref,
    replacement_method: replacementMethod,
  });
  expect(replacement).toMatchObject({matches_retained_result: true, original_execution: original,
    original_preview_sha256: adopted.preview_sha256,
    replacement_execution: {result_sha256: original.result_sha256, state_sha256: original.state_sha256},
  });
  expect(replacement.replacement_execution.method_sha256).not.toBe(original.method_sha256);

  const secondFixture = spawnSync(fixtureBinary("baseline_fixture"), [path.join(directory, "reuse-work"), collaboration],
    {encoding: "utf8", timeout: 30_000});
  expect(secondFixture.status, secondFixture.error?.message ?? secondFixture.stderr).toBe(0);
  const target = JSON.parse(secondFixture.stdout);
  const targetReviews = reviewCommands(directory, {management_ref: target.grants.video});
  const targetBinding = {...fixed.plugin, work_ref: target.video};
  const {capabilities_sha256} = targetReviews.call("hetu.plugins.capabilities", targetBinding);
  function invokeTarget(action: string, args: object, prepare = false) {
    const {result} = targetReviews.call("hetu.plugins.invoke", {...targetBinding, capabilities_sha256,
      action, arguments: args, ...(prepare && {prepare_work_change: true})});
    expect(result.status, JSON.stringify(result.error)).toBe("succeeded");
    return result.data;
  }
  const {result: sourceProject} = reviews.call("hetu.plugins.invoke", {...binding, action: "get_project",
    arguments: {object_id: fixed.object.object_id, revision: fixed.object.expected_revision}});
  expect(sourceProject.status).toBe("succeeded");
  const {media} = targetReviews.call("hetu.video.media.get", {work_ref: target.video, media_ref: target.second});
  const newProject = invokeTarget("save_project", {expected_revision: 0, expected_sha256: "",
    operation_key: "comparison-reuse-original", content: sourceProject.data.object.content,
    source_refs: [{kind: "asset", work_ref: target.video, ...media.asset_ref}]});
  const {baseline} = targetReviews.call("hetu.work_changes.baseline", {work_ref: target.video,
    selection: {plugin_objects: [{owner_plugin_id: fixed.plugin.plugin_id, object_id: newProject.object.object_id}]}});
  const reuse = targetReviews.call("hetu.work_changes.methods.preview", {work_ref: target.video,
    source: {work_ref: fixed.work_ref, method_ref}, method_management_ref: fixed.management_ref, baseline,
    parameters: {a_cut_ms: 300, c_cut_ms: 300}});
  expect(reuse.execution.method_sha256).toBe(original.method_sha256);
  expect(reuse.output.object_id).toBe(newProject.object.object_id);
  expect(reuse.output.edit.clips.map((clip: {source_end: number}) => clip.source_end)).toEqual([2300, 300, 2000, 2500, 800]);
  const newTransform = {work_ref: target.video, baseline, method: replacementMethod,
    parameters: {a_cut_ms: 300, c_cut_ms: 300}};
  const migrated = targetReviews.call("hetu.work_changes.calculate", newTransform);
  expect(migrated.execution.method_sha256).toBe(replacement.replacement_execution.method_sha256);
  expect(migrated.output).toEqual(reuse.output);
  const {candidate_ref} = invokeTarget(reuse.professional.action, {...migrated.output, operation_key: "comparison-reuse-candidate"}, true);
  const finalInput = {work_ref: target.video, baseline, documents: [], plugin_candidates: [candidate_ref],
    professional_calculation: {candidate_ref, transform: newTransform, result_sha256: migrated.execution.result_sha256}};
  const {preview} = targetReviews.call("hetu.work_changes.preview", finalInput);
  const targetProposal = targetReviews.call("hetu.agent_operations.prepare", {action: "hetu.work_changes.apply",
    summary: "在第二个工程采用新切点", operation_key: "comparison-reuse-review",
    input: {...finalInput, preview_sha256: preview.preview_sha256, operation_key: "comparison-reuse-apply"}});
  const committed = targetReviews.call("hetu.agent_operations.execute", {
    ...targetReviews.decide(targetProposal, "approve"), operation_key: "comparison-reuse-execute",
  });
  expect(committed.result.change.plugin_changes[0].candidate_ref).toEqual(candidate_ref);
  expect(committed.result.change.method_calculation.execution).toEqual(migrated.execution);
  expect(invokeTarget("get_project", {object_id: newProject.object.object_id}).object.content.edits.at(-1)).toEqual(migrated.output.edit);
  const retainReplacement = targetReviews.call("hetu.agent_operations.prepare", {
    action: "hetu.work_changes.methods.record_use", summary: "留存采用的替代剪法", operation_key: "comparison-replacement-review",
    input: {work_ref: target.video, outcome: "applied", change_ref: committed.result.change_ref, goal: "三段素材交错成五段",
      retain_method_title: "复验后的交错剪法", operation_key: "comparison-replacement-method"},
  });
  const migrationRecord = targetReviews.call("hetu.agent_operations.execute", {
    ...targetReviews.decide(retainReplacement, "approve"), operation_key: "comparison-replacement-execute",
  });
  const newMethodRef = migrationRecord.result.record.evidence.retained_method.method_ref;
  expect(targetReviews.call("hetu.work_changes.methods.replay", {work_ref: target.video, method_ref: newMethodRef}))
    .toMatchObject({reproduced: true, execution: migrated.execution});
});
