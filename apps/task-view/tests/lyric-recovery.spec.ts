import {expect, test} from "@playwright/test";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdir, mkdtemp, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {PluginInstallations} from "../../../packages/plugin-host/src/installations.ts";
import {PluginPackage} from "../../../packages/plugin-host/src/package.ts";
import {fixtureBinary, machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {openWorkbenchHost} from "./workbench-host.ts";

function recordingBytes(frames: number) {
  const audio = Buffer.alloc(44 + frames * 2);
  audio.write("RIFF", 0);
  audio.writeUInt32LE(audio.length - 8, 4);
  audio.write("WAVEfmt ", 8);
  audio.writeUInt32LE(16, 16);
  audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22);
  audio.writeUInt32LE(8000, 24);
  audio.writeUInt32LE(16000, 28);
  audio.writeUInt16LE(2, 32);
  audio.writeUInt16LE(16, 34);
  audio.write("data", 36);
  audio.writeUInt32LE(frames * 2, 40);
  return audio;
}

test("歌词工坊恢复原键并交接所选固定录音", async ({page}) => {
  const packageDirectory = process.env.HETU_TEST_LYRIC_STUDIO;
  test.skip(!packageDirectory, "HETU_TEST_LYRIC_STUDIO 指定待验歌词工坊插件包");
  test.setTimeout(240_000);
  const folder = await mkdtemp(path.join(tmpdir(), "hetu-lyric-recovery-"));
  const workspace = path.join(folder, "work"), profile = path.join(folder, "profile"), collaboration = path.join(folder, "collaboration");
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
  const {video: work_ref, grants} = JSON.parse(fixture.stdout);
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [
    {path: workspace, workspace_id: work_ref.workspace_id, works: [{work_ref, title: "默认视频"}]},
  ]}));
  const pkg = await PluginPackage.inspect(packageDirectory!);
  const installs = new PluginInstallations(profile);
  await installs.apply({client_adapter: "desktop", operation_key: "lyric-recovery-install",
    authorization_note: "隔离验收安装歌词工坊", expected_sha256: (await installs.read()).sha256,
    action: "install", package_directory: pkg.source, package_sha256: pkg.sha256}, async () => {});

  const env = {...process.env,
    HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "local-settings"),
    HETU_PLUGIN_NODE: process.execPath, HETU_COLLABORATION_DIR: collaboration,
    HETU_APP_SERVER: machineBinary("hetu-app-server"), HETU_CLI: machineBinary("hetu"),
    HETU_PLUGIN_MANAGER: path.resolve("../desktop/dist/plugin-manager.mjs"),
  };
  const binding = {work_ref, management_ref: grants.video, plugin_id: pkg.manifest.id, package_sha256: pkg.sha256};
  function cli(action: string, input: object) {
    const reply = spawnSync(machineBinary("hetu"), ["--client", "codex", "--collaboration-dir", collaboration,
      "call", action, "--input", "-", "--json"], {env, encoding: "utf8", input: JSON.stringify(input), timeout: 30000});
    expect(reply.status, reply.stdout + reply.stderr).toBe(0);
    return JSON.parse(reply.stdout).data;
  }
  const {capabilities_sha256, actions} = cli("hetu.plugins.capabilities", binding);
  expect(actions.map((a: {id: string}) => a.id)).toEqual(expect.arrayContaining(["save_project", "get_operation", "audio_handoff"]));
  const args = (action: string, input: object, management_ref = grants.video) =>
    ({...binding, management_ref, capabilities_sha256, action, arguments: input});
  const invoke = (action: string, input: object) => cli("hetu.plugins.invoke", args(action, input)).result;
  let fault: "before" | "after" | undefined = "before";
  let failList = false;
  let failRecording = true;
  const handoffReads: object[] = [];
  const attempts: Array<{operation_key: string; expected_revision: number}> = [];
  let executions = 0;
  const host = await openWorkbenchHost("stdio", page, env, async (method, ports, execute) => {
    if (method === "pluginCall" && ports[1] === "invoke") {
      const [action, input] = ports[2];
      if (action === "list_projects" && failList) throw Error("隔离验收：目录暂时不可用");
      if (action === "audio_handoff") {
        handoffReads.push(input);
        if (failRecording) throw Error("隔离验收：录音暂时无法读取");
      }
      if (action === "save_project") {
        attempts.push(input);
        if (fault === "before") throw Error("隔离验收：保存请求未送达");
        executions++;
        const reply = await execute();
        if (fault === "after") throw Error("隔离验收：保存回执未送达");
        return reply;
      }
    }
    return execute();
  }, "draft");
  const {view} = host;
  const plugin = view.frameLocator('iframe[title="创作插件"]');
  try {
    await view.getByRole("button", {name: "打开作品 默认视频", exact: true}).press("Enter");
    const open = async () => {
      const panel = view.locator(".profile-plugins");
      const entry = panel.getByRole("button", {name: "歌词工坊", exact: true});
      if (!await entry.isVisible()) await panel.locator(":scope > summary").press("Enter");
      await entry.press("Enter");
      await expect(plugin.getByRole("heading", {name: "歌词工坊", exact: true})).toBeVisible();
    };
    const close = async () => {
      await plugin.getByRole("button", {name: "返回作品", exact: true}).press("Enter");
      await expect(view.locator('iframe[title="创作插件"]')).toHaveCount(0);
    };
    const recover = plugin.getByRole("button", {name: "恢复原操作", exact: true});
    await open();
    const create = plugin.getByRole("button", {name: "创建专业方案", exact: true});
    await expect(create).toBeEnabled();
    await create.press("Enter");
    await expect(plugin.getByRole("alert")).toContainText("保存请求未送达");
    expect(invoke("get_operation", {operation_key: attempts[0].operation_key}).error.code).toBe("not_found");
    await close();

    fault = undefined;
    failList = true;
    await open();
    await expect(plugin.getByRole("alert")).toContainText("目录暂时不可用");
    await expect(recover).toBeEnabled();
    await recover.press("Enter");
    await expect(plugin.getByRole("status")).toHaveText("已恢复原操作结果");
    expect(attempts[1]).toEqual(attempts[0]);
    const created = invoke("get_operation", {operation_key: attempts[0].operation_key}).data;
    expect(created.object.revision).toBe(1);
    await close();

    failList = false;
    fault = "after";
    await open();
    await expect(plugin.getByRole("heading", {name: "未命名歌词工坊", exact: true})).toBeVisible();
    await plugin.locator("summary").filter({hasText: "高级"}).press("Enter");
    await plugin.getByRole("button", {name: "编辑专业数据", exact: true}).press("Enter");
    const editor = plugin.getByRole("textbox", {name: "专业数据", exact: true});
    const draft = JSON.stringify({...created.object.content, title: "雨夜的固定编辑"}, null, 2);
    await editor.fill(draft);
    await plugin.getByRole("button", {name: "保存修改", exact: true}).press("Enter");
    await expect(plugin.getByRole("alert")).toContainText("保存回执未送达");
    expect(attempts[2].expected_revision).toBe(1);
    const operation = {operation_key: attempts[2].operation_key};
    const saved = invoke("get_operation", operation).data;
    expect(saved.object.revision).toBe(2);
    await close();

    fault = undefined;
    await open();
    await expect(editor).toHaveValue(draft);
    await expect(recover).toBeEnabled();
    await recover.press("Enter");
    await expect(plugin.getByRole("heading", {name: "雨夜的固定编辑", exact: true})).toBeVisible();
    await expect(recover).toHaveCount(0);
    expect(executions).toBe(2);
    expect(attempts).toHaveLength(3);

    const client = new Client({name: "lyric-recovery-receipt", version: "1"}, {});
    await client.connect(new StdioClientTransport({command: machineBinary("hetu-mcp"),
      args: ["--client", "codex", "--collaboration-dir", collaboration], env: Object.fromEntries(
        Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)), stderr: "pipe"}));
    try {
      const reply = (await client.callTool({name: "hetu_plugins_invoke", arguments: args("get_operation", operation)})).structuredContent as any;
      expect(reply.status).toBe("succeeded");
      expect(reply.data.result.data).toEqual(saved);

      const source_refs = [800, 1600].map((frames, index) => {
        const bytes = recordingBytes(frames), sha256 = createHash("sha256").update(bytes).digest("hex");
        const filename = `测试录音${index + 1}.wav`;
        const proposal = cli("hetu.agent_operations.prepare", {management_ref: grants.video, action: "hetu.assets.import",
          summary: "登记隔离测试录音", operation_key: "prepare-lyric-audio-" + index,
          input: {work_ref, title: filename, inline_source: {filename, base64: bytes.toString("base64"), sha256},
            expected_file: {sha256, size_bytes: bytes.length}, rights_status: "author_owned",
            redistribution_allowed: false, rights_statement: "仅用于隔离验收",
            source: {source_type: "author_supplied", creator_statement: "测试用 PCM 静音"},
            operation_key: "import-lyric-audio-" + index}});
        const reference = {management_ref: grants.video, proposal_id: proposal.proposal_id, proposal_sha256: proposal.proposal_sha256};
        cli("hetu.agent_operations.record_decision", {...reference, expected_state_revision: proposal.state_revision,
          decision: "approve", authorization_note: "仅登记合成测试录音", operation_key: "approve-lyric-audio-" + index});
        const {result} = cli("hetu.agent_operations.execute", {...reference, operation_key: "execute-lyric-audio-" + index});
        expect(result.asset.blob.sha256).toBe(sha256);
        return {kind: "asset", work_ref, asset_id: result.asset.asset_id, revision: result.asset.revision, sha256: result.sha256};
      });
      const published = invoke("save_project", {object_id: saved.object.object_id,
        expected_revision: saved.object.revision, expected_sha256: saved.sha256, operation_key: "lyric-add-recordings",
        source_refs, content: {...saved.object.content, takes: source_refs.map((_source, index) => ({
          id: "take-" + index, title: `测试录音${index + 1}`, asset_source_index: index,
          lyric_sha256: "a".repeat(64), notes: "旧歌词录音测试",
        }))}});
      expect(published.status, JSON.stringify(published)).toBe("succeeded");
      const projectRef = {object_id: published.data.object.object_id, revision: published.data.object.revision, sha256: published.data.sha256};
      await plugin.getByRole("button", {name: "刷新", exact: true}).press("Enter");
      await plugin.getByRole("button", {name: "专业交付", exact: true}).press("Enter");
      const recording = plugin.getByRole("combobox", {name: "实际录音"});
      const direction = plugin.getByRole("combobox", {name: "专业方向"});
      await recording.selectOption("take-1");
      await direction.selectOption("video");
      const handoff = plugin.getByRole("button", {name: "让 AI 接续制作"});
      await handoff.press("Enter");
      await expect(plugin.getByRole("alert")).toContainText("录音暂时无法读取");
      expect(await page.evaluate(() => window.harness.messages)).toHaveLength(0);
      await expect(recording).toHaveValue("take-1");
      await expect(direction).toHaveValue("video");

      failRecording = false;
      await handoff.press("Enter");
      await expect(plugin.getByRole("status")).toContainText("已准备录音交接");
      const messages = await page.evaluate(() => window.harness.messages) as {content: {text: string}[]}[];
      expect(messages).toHaveLength(1);
      expect(await page.evaluate(() => window.harness.wireMessages)).toEqual([
        expect.objectContaining({_meta: {"hetu/message": {target: "active", send: false}}}),
      ]);
      const text = messages[0].content[0].text;
      const prompt = JSON.parse(text.slice(text.indexOf("\n") + 1));
      expect(prompt.fixed_refs[0]).toMatchObject(projectRef);
      expect(prompt.goal).toContain("请先复核");
      const request = JSON.parse(prompt.goal.split("\n").at(-1));
      const selected = {object_id: projectRef.object_id, revision: projectRef.revision, take_id: "take-1", target: "video"};
      expect(request).toEqual({action: "audio_handoff", arguments: selected});
      expect(handoffReads).toEqual([selected, selected]);

      const updateInput = {object_id: projectRef.object_id, expected_revision: projectRef.revision,
        expected_sha256: projectRef.sha256, operation_key: "lyric-newer-project", source_refs,
        content: {...published.data.object.content, title: "已有更新的歌词工程"}};
      const updated = cli("hetu.plugins.invoke", args("save_project", updateInput, prompt.management_ref)).result;
      expect(updated.status, JSON.stringify(updated)).toBe("succeeded");
      expect(updated.data.object.revision).toBe(projectRef.revision + 1);
      const requestArgs = args(request.action, request.arguments, prompt.management_ref);
      const readback = cli("hetu.plugins.invoke", requestArgs).result;
      expect(readback.status).toBe("succeeded");
      expect(readback.data).toMatchObject({project_ref: projectRef, source_ref: source_refs[1],
        target: "video", take: {id: "take-1"}, actual_audio: {duration_ms: 200}, stale_take: true});
      const mcp = (await client.callTool({name: "hetu_plugins_invoke", arguments: requestArgs})).structuredContent as any;
      expect(mcp.data.result).toEqual(readback);
      expect(cli("hetu.plugins.invoke", args("list_projects", {}, prompt.management_ref)).result.data.objects).toHaveLength(1);
    } finally {
      await client.close();
    }
  } finally {
    await host.close();
  }
});
