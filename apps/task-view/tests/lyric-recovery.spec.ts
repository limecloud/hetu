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

test("歌词工坊按原键接续未送达的新建和已保存的编辑", async ({page}) => {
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
      "call", action, "--input", "-", "--json"], {env, encoding: "utf8", input: JSON.stringify({...binding, ...input})});
    expect(reply.status, reply.stdout + reply.stderr).toBe(0);
    return JSON.parse(reply.stdout).data;
  }
  const {capabilities_sha256, actions} = cli("hetu.plugins.capabilities", {});
  expect(actions.map((a: {id: string}) => a.id)).toEqual(expect.arrayContaining(["save_project", "get_operation"]));
  const args = (action: string, input: object) => ({...binding, capabilities_sha256, action, arguments: input});
  const invoke = (action: string, input: object) => cli("hetu.plugins.invoke", args(action, input)).result;
  let fault: "before" | "after" | undefined = "before";
  let failList = false;
  const attempts: Array<{operation_key: string; expected_revision: number}> = [];
  let executions = 0;
  const host = await openWorkbenchHost("stdio", page, env, async (method, ports, execute) => {
    if (method === "pluginCall" && ports[1] === "invoke") {
      const [action, input] = ports[2];
      if (action === "list_projects" && failList) throw Error("隔离验收：目录暂时不可用");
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
  });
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
    } finally {
      await client.close();
    }
    expect(invoke("list_projects", {}).data.objects).toHaveLength(1);
  } finally {
    await host.close();
  }
});
