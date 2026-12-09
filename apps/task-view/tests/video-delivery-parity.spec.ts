import {expect, test} from "@playwright/test";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {spawnSync} from "node:child_process";
import {mkdir, mkdtemp, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {PluginInstallations} from "../../../packages/plugin-host/src/installations.ts";
import {PluginPackage} from "../../../packages/plugin-host/src/package.ts";
import {fixtureBinary, machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {openWorkbenchHost} from "./workbench-host.ts";

test("视听交付工作面、CLI 和独立 MCP 核对同一批固定文件", async ({page}, info) => {
  const directory = process.env.HETU_TEST_VIDEO_STUDIO;
  test.skip(!directory, "HETU_TEST_VIDEO_STUDIO 指定待验视听制作插件包");
  test.setTimeout(180_000);
  const folder = await mkdtemp(path.join(tmpdir(), "hetu-video-delivery-"));
  const workspace = path.join(folder, "work");
  const profile = path.join(folder, "profile");
  const collaboration = path.join(folder, "collaboration");
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration, "--captions"], {encoding: "utf8"});
  expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
  const {video: work_ref, grants, second: media_ref} = JSON.parse(fixture.stdout);
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [
    {path: workspace, workspace_id: work_ref.workspace_id, works: [{work_ref, title: "默认视频"}]},
  ]}));
  const pkg = await PluginPackage.inspect(directory!);
  const installs = new PluginInstallations(profile);
  await installs.apply({client_adapter: "desktop", operation_key: "install-delivery",
    authorization_note: "隔离验收安装视听制作", expected_sha256: (await installs.read()).sha256,
    action: "install", package_directory: pkg.source, package_sha256: pkg.sha256}, async () => {});
  const packaged = !!process.env.HETU_PACKAGED_APP;
  const env = {...process.env,
    HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "local-settings"),
    HETU_PLUGIN_NODE: packaged ? machineBinary("node") : process.execPath, HETU_COLLABORATION_DIR: collaboration,
    HETU_APP_SERVER: machineBinary("hetu-app-server"), HETU_CLI: machineBinary("hetu"),
    HETU_PLUGIN_MANAGER: packaged ? undefined : path.resolve("../desktop/dist/plugin-manager.mjs"),
  };
  function cli(action: string, input: object) {
    const reply = spawnSync(machineBinary("hetu"), ["--client", "codex", "--collaboration-dir", collaboration,
      "call", action, "--input", "-", "--json"], {env, encoding: "utf8", input: JSON.stringify(input), timeout: 30000});
    expect(reply.status, reply.stdout + reply.stderr).toBe(0);
    return JSON.parse(reply.stdout).data;
  }
  const binding = {work_ref, management_ref: grants.video, plugin_id: pkg.manifest.id, package_sha256: pkg.sha256};
  const {capabilities_sha256, actions} = cli("hetu.plugins.capabilities", binding);
  const capability = actions.find((item: {id: string}) => item.id === "delivery_manifest");
  expect(capability.input_schema.properties.projection.enum).toContain("summary");
  expect(capability.input_schema.dependencies.edit_id).toEqual(["revision", "sha256"]);
  const args = (action: string, input: object, management_ref = grants.video) =>
    ({...binding, management_ref, capabilities_sha256, action, arguments: input});
  function invoke(action: string, input: object, management_ref = grants.video) {
    const reply = cli("hetu.plugins.invoke", args(action, input, management_ref)).result;
    expect(reply.status, JSON.stringify(reply)).toBe("succeeded");
    return reply.data;
  }
  async function mcpDelivery(request: {action: string; arguments: object}, management_ref: object) {
    const client = new Client({name: "video-delivery-parity", version: "1"}, {});
    const transport = new StdioClientTransport({command: machineBinary("hetu-mcp"),
      args: ["--client", "codex", "--collaboration-dir", collaboration],
      env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
      stderr: "pipe"});
    transport.stderr?.on("data", () => {});
    try {
      await client.connect(transport);
      const reply = (await client.callTool({name: "hetu_plugins_invoke",
        arguments: args(request.action, request.arguments, management_ref)})).structuredContent as any;
      expect(reply.status).toBe("succeeded");
      expect(reply.data.result.status).toBe("succeeded");
      return reply.data.result.data;
    } finally {await client.close();}
  }
  const {media} = cli("hetu.video.media.get", {work_ref, management_ref: grants.video, media_ref});
  const assetRefs = [media.asset_ref, media.caption_tracks[0].asset_ref];
  const source_refs = assetRefs.map(ref => ({kind: "asset", work_ref, ...ref}));
  const artifacts = assetRefs.map((ref, index) => {
    const {asset} = cli("hetu.assets.get", {management_ref: grants.video, asset_id: ref.asset_id,
      revision: ref.revision});
    return {
      id: index === 0 ? "picture" : "captions", source_index: index, purpose: index === 0 ? "video" : "subtitle",
      relative_path: index === 0 ? "media/预演.mp4" : "caption/简体中文.vtt",
      sha256: asset.blob.sha256, size_bytes: asset.blob.size_bytes,
    };
  });
  const requests: object[] = [];
  await page.setViewportSize({width: 660, height: 800});
  const host = await openWorkbenchHost("stdio", page, env, async (method, ports, run) => {
    if (method === "pluginCall" && ports[1] === "invoke" && ports[2][0] === "delivery_manifest")
      requests.push(ports[2][1]);
    return run();
  }, "draft");
  const {view} = host;
  const plugin = view.frameLocator('iframe[title="创作插件"]');
  const choose = plugin.getByRole("combobox", {name: "选择方案"});
  const theme = async (appearance: "dark" | "light") => {
    await view.locator("#root").evaluate(async (_root, appearance) => {
      const current = await window.hetuDesktop.settings("preferences");
      await window.hetuDesktop.settings("update", {expected_revision: current.revision, patch: {appearance}});
    }, appearance);
  };
  try {
    await theme("dark");
    await view.getByRole("button", {name: "打开作品 默认视频", exact: true}).press("Enter");
    const panel = view.locator(".profile-plugins");
    const entry = panel.getByRole("button", {name: "视听制作", exact: true});
    const open = async () => {
      if (!await entry.isVisible()) await panel.locator(":scope > summary").press("Enter");
      await entry.press("Enter");
      await expect(plugin.getByRole("heading", {name: "视听制作", exact: true})).toBeVisible();
    };
    const close = async () => {
      await plugin.getByRole("button", {name: "返回工作台", exact: true}).click();
      await expect(view.locator('iframe[title="创作插件"]')).toHaveCount(0);
    };
    await open();
    await plugin.getByRole("button", {name: "新建方案", exact: true}).press("Enter");
    const title = plugin.getByRole("dialog").getByRole("textbox", {name: "标题", exact: true});
    await title.fill("渡口交付");
    await title.press("Enter");
    await expect(choose).toHaveValue(/^ext_/);
    const empty = invoke("get_project", {object_id: await choose.inputValue()});
    const emptyCopy = invoke("fork_project", {object_id: empty.object.object_id, revision: empty.object.revision,
      title: "未登记文件的备选", operation_key: "empty-delivery"});
    const timeBase = {num: 1, den: 25};
    const clip = {id: "camera", take_id: "take", track: "video", source_start: 0, source_end: 100,
      source_time_base: timeBase, output_start: 0, output_end: 100, output_time_base: timeBase, speed_num: 1, speed_den: 1};
    const edit = {id: "review", title: "渡口复剪", duration: 100, time_base: timeBase,
      render_source_index: null, archived: false, notes: "", clips: [clip],
      caption_tracks: [{id: "zh", language: "zh-CN", mlt_language: "zho", burn_in: true, source_index: 1}]};
    const take = {id: "take", node_ids: ["work"], purpose: "imported", status: "succeeded", provider: "local", model: "fixture",
      provider_task_id: null, request_key: "take", request: {prompt: "隔离样本", aspect_ratio: "16:9", duration_ms: 4000,
        sound: "", asset_ids: [], budget_micros: 0, currency: "CNY"}, media_source_index: 0,
      technical_report: {sha256: artifacts[0].sha256, size_bytes: artifacts[0].size_bytes,
        duration_ms: 4000, width: 320, height: 180, has_audio: true, full_decode: true, tool: "隔离样本"},
      notes: "", archived: false};
    const project = invoke("save_project", {object_id: empty.object.object_id, expected_revision: empty.object.revision,
      expected_sha256: empty.sha256, content: {...empty.object.content, delivery: artifacts, takes: [take],
        edits: [edit, {...edit, id: "archived", title: "已归档的剪辑", archived: true}]}, source_refs,
      operation_key: "register-delivery"});
    await close();
    await open();
    await plugin.getByRole("tab", {name: "交付", exact: true}).press("Enter");
    const files = plugin.getByRole("region", {name: "交付文件"});
    const check = files.getByRole("button", {name: "核对工程清单", exact: true});
    const handoff = files.getByRole("button", {name: "让 AI 准备交付", exact: true});
    const all = files.getByRole("checkbox", {name: "选择全部交付文件"});
    const picture = files.getByRole("checkbox", {name: "选择 media/预演.mp4"});
    const caption = files.getByRole("checkbox", {name: "选择 caption/简体中文.vtt"});
    await expect(plugin.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect(plugin.getByRole("tree", {name: "结构目录"})).toHaveCount(0);
    await picture.click({trial: true});
    await expect(all).toBeChecked();
    await all.press("Space");
    await expect(check).toBeDisabled();
    expect(requests).toHaveLength(0);
    await picture.press("Space");
    await check.press("Enter");
    const {object_id, revision} = project.object;
    const projectRef = {object_id, revision, sha256: project.sha256};
    const selection = {object_id, revision, artifact_ids: ["picture"]};
    await expect(files.getByRole("status")).toHaveText(`已核对修订 ${revision} 的 1 个文件。`);
    expect(requests.at(-1)).toEqual({...selection, projection: "summary"});
    await files.getByText("查看文件摘要", {exact: true}).press("Enter");
    await expect(files.getByText(artifacts[0].sha256, {exact: true})).toBeVisible();
    await expect(files.getByText(artifacts[1].sha256, {exact: true})).toHaveCount(0);
    expect(await files.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.screenshot({path: info.outputPath("delivery-dark-660.png")});
    await page.setViewportSize({width: 1160, height: 820});
    await theme("light");
    await expect(plugin.locator("html")).toHaveAttribute("data-theme", "light");
    await expect(picture).toBeChecked();
    expect(await files.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await page.screenshot({path: info.outputPath("delivery-light-1160.png")});
    await caption.press("Space");
    await expect(handoff).toHaveCount(0);
    await check.press("Enter");
    await expect(files.getByRole("status")).toHaveText(`已核对修订 ${revision} 的 2 个文件。`);
    expect(requests.at(-1)).toEqual({object_id, revision, projection: "summary"});
    const chooseEdit = files.getByRole("combobox", {name: "可编辑剪辑"});
    await expect(chooseEdit.getByRole("option", {name: "已归档的剪辑"})).toHaveCount(0);
    await chooseEdit.selectOption("review");
    await expect(handoff).toHaveCount(0);
    await caption.press("Space");
    await check.press("Enter");
    await expect(plugin.getByRole("alert")).toContainText("缺少字幕轨 zh 的固定 WebVTT 文件");
    await expect(handoff).toHaveCount(0);
    await caption.press("Space");
    await check.press("Enter");
    await expect(files.getByRole("status")).toHaveText(`已核对「渡口复剪」及修订 ${revision} 的 2 个文件。`);
    const chosenEdit = {...projectRef, edit_id: edit.id};
    expect(requests.at(-1)).toEqual({...chosenEdit, projection: "summary"});
    await handoff.press("Enter");
    await expect(plugin.getByRole("status").filter({hasText: "已准备交付交接"})).toBeVisible();
    const editMessage = await page.evaluate(() => (window.harness.messages[0] as {content: {text: string}[]}).content[0].text);
    const editPrompt = JSON.parse(editMessage.slice(editMessage.indexOf("\n") + 1));
    const editRequest = JSON.parse(editPrompt.goal.split("\n").at(-1));
    expect(editRequest).toEqual({action: "delivery_manifest", arguments: chosenEdit});
    expect(editPrompt.goal).toContain("--timeline");
    const editManifest = invoke(editRequest.action, editRequest.arguments, editPrompt.management_ref);
    expect(editManifest.timeline).toMatchObject({edit: {id: edit.id}, required_artifact_ids: ["picture", "captions"]});
    expect(await mcpDelivery(editRequest, editPrompt.management_ref)).toEqual(editManifest);

    const ref = assetRefs[1];
    const proposal = cli("hetu.agent_operations.prepare", {
      management_ref: editPrompt.management_ref, action: "hetu.assets.update",
      input: {work_ref, asset_id: ref.asset_id, expected: {revision: ref.revision, sha256: ref.sha256},
        title: "测试字幕", source: {source_type: "author_supplied", creator_statement: "隔离样本"},
        rights_status: "reference_only", redistribution_allowed: false, rights_statement: "撤回再分发许可",
        operation_key: "revoke-caption-rights"},
      summary: "隔离测试撤回字幕许可", operation_key: "prepare-caption-rights",
    });
    const proposalRef = {management_ref: editPrompt.management_ref, proposal_id: proposal.proposal_id,
      proposal_sha256: proposal.proposal_sha256};
    cli("hetu.agent_operations.record_decision", {...proposalRef, expected_state_revision: proposal.state_revision,
      decision: "approve", authorization_note: "仅修改隔离测试素材", operation_key: "approve-caption-rights"});
    cli("hetu.agent_operations.execute", {...proposalRef, operation_key: "execute-caption-rights"});
    await handoff.press("Enter");
    await expect(plugin.getByRole("alert")).toContainText("权利状态不允许交付");
    await expect(handoff).toHaveCount(0);
    expect(await page.evaluate(() => window.harness.messages)).toHaveLength(1);

    await chooseEdit.selectOption("");
    await caption.press("Space");
    await check.press("Enter");
    await expect(handoff).toBeEnabled();
    await handoff.press("Enter");
    await expect(plugin.getByRole("status").filter({hasText: "已准备交付交接，请在 Agent 对话中继续。"}))
      .toBeVisible();
    const messages = await page.evaluate(() => window.harness.messages) as {content: {text: string}[]}[];
    expect(messages).toHaveLength(2);
    expect(await page.evaluate(() => window.harness.wireMessages)).toEqual([
      expect.objectContaining({_meta: {"hetu/message": {target: "active", send: false}}}),
      expect.objectContaining({_meta: {"hetu/message": {target: "active", send: false}}}),
    ]);
    const text = messages[1].content[0].text;
    const prompt = JSON.parse(text.slice(text.indexOf("\n") + 1));
    expect(prompt.fixed_refs[0]).toMatchObject(projectRef);
    expect(prompt.management_ref).toBeTruthy();
    const request = JSON.parse(prompt.goal.split("\n").at(-1));
    expect(request).toEqual({action: "delivery_manifest", arguments: selection});
    const full = invoke(request.action, request.arguments, prompt.management_ref);
    expect(full.project_ref).toEqual(projectRef);
    expect(full.artifacts).toEqual([{...artifacts[0], source_ref: source_refs[0]}]);
    const {project: _project, edits: _edits, ...summary} = full;
    expect(invoke(request.action, {...request.arguments, projection: "summary"}, prompt.management_ref)).toEqual(summary);
    expect(await mcpDelivery(request, prompt.management_ref)).toEqual(full);
    expect(invoke("get_project", {object_id}, prompt.management_ref).sha256).toBe(project.sha256);
    await choose.selectOption(emptyCopy.object.object_id);
    await expect(plugin.getByText("尚无交付文件。请先登记本次需要的素材或工程。")).toBeVisible();
    await expect(handoff).toHaveCount(0);
    await choose.selectOption(object_id);
    await expect(all).toBeChecked();
    await expect(handoff).toHaveCount(0);
  } finally {
    await host.close();
  }
});
