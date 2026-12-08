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

test("视听制作从固定修订恢复未送达和丢回执的备选", async ({page}) => {
  const directory = process.env.HETU_TEST_VIDEO_STUDIO;
  test.skip(!directory, "HETU_TEST_VIDEO_STUDIO 指定待验视听制作插件包");
  test.setTimeout(240_000);
  const folder = await mkdtemp(path.join(tmpdir(), "hetu-video-fork-"));
  const workspace = path.join(folder, "work");
  const profile = path.join(folder, "profile");
  const collaboration = path.join(folder, "collaboration");
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
  const {video: work_ref, grants} = JSON.parse(fixture.stdout);
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [
    {path: workspace, workspace_id: work_ref.workspace_id, works: [{work_ref, title: "默认视频"}]},
  ]}));
  const pkg = await PluginPackage.inspect(directory!);
  const installs = new PluginInstallations(profile);
  await installs.apply({client_adapter: "desktop", operation_key: "install-video-fork",
    authorization_note: "隔离验收安装视听制作", expected_sha256: (await installs.read()).sha256,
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
      "call", action, "--input", "-", "--json"], {
      env, encoding: "utf8", input: JSON.stringify(input), timeout: 30000,
    });
    expect(reply.status, reply.stdout + reply.stderr).toBe(0);
    return JSON.parse(reply.stdout).data;
  }
  const {capabilities_sha256, actions} = cli("hetu.plugins.capabilities", binding);
  expect(actions.map((action: {id: string}) => action.id)).toEqual(expect.arrayContaining(["fork_project", "get_operation"]));
  const args = (action: string, input: object) => ({...binding, capabilities_sha256, action, arguments: input});
  const invoke = (action: string, input: object) => cli("hetu.plugins.invoke", args(action, input)).result;
  const result = (action: string, input: object) => {
    const reply = invoke(action, input);
    expect(reply.status, JSON.stringify(reply)).toBe("succeeded");
    return reply.data;
  };
  let fault: "before" | "after" | undefined = "before";
  let failList = false;
  let holdList = false;
  let heldListRequests = 0;
  let completedLists = 0;
  let releaseList: () => void = () => {};
  const delayedDirectory = new Promise<void>((resolve) => { releaseList = resolve; });
  const attempts: {object_id: string; revision: number; title: string; operation_key: string}[] = [];
  let executions = 0;
  const host = await openWorkbenchHost("stdio", page, env, async (method, ports, run) => {
    if (method === "pluginCall" && ports[1] === "invoke") {
      const [action, input] = ports[2];
      if (action === "list_projects") {
        if (holdList) {
          holdList = false;
          heldListRequests++;
          await delayedDirectory;
          throw Error("隔离验收：旧目录回包迟到");
        }
        if (failList) throw Error("隔离验收：目录不可用");
        const reply = await run();
        completedLists++;
        return reply;
      }
      if (action === "fork_project") {
        attempts.push(input);
        if (fault === "before") throw Error("隔离验收：备选请求未送达");
        executions++;
        const reply = await run();
        if (fault === "after") throw Error("隔离验收：备选回执未送达");
        return reply;
      }
    }
    return run();
  });
  const {view} = host;
  const plugin = view.frameLocator('iframe[title="创作插件"]');
  try {
    await view.getByRole("button", {name: "打开作品 默认视频", exact: true}).press("Enter");
    const open = async () => {
      const panel = view.locator(".profile-plugins");
      const entry = panel.getByRole("button", {name: "视听制作", exact: true});
      if (!await entry.isVisible()) await panel.locator(":scope > summary").press("Enter");
      await entry.press("Enter");
      await expect(plugin.getByRole("heading", {name: "视听制作", exact: true})).toBeVisible();
    };
    const close = async () => {
      await plugin.getByRole("button", {name: "返回工作台", exact: true}).click();
      await expect(view.locator('iframe[title="创作插件"]')).toHaveCount(0);
    };
    const choose = plugin.getByRole("combobox", {name: "选择方案"});
    const recover = plugin.getByRole("region", {name: "原操作恢复"});
    const confirmTitle = async (name: string) => {
      const dialog = plugin.getByRole("dialog");
      await dialog.getByRole("textbox", {name: "标题", exact: true}).fill(name);
      await dialog.getByRole("button", {name: "确认", exact: true}).click();
    };
    const fork = async (name: string) => {
      await plugin.getByRole("button", {name: "备选", exact: true}).click();
      await confirmTitle(name);
    };
    await open();
    await plugin.getByRole("button", {name: "新建方案", exact: true}).click();
    const newTitle = plugin.getByRole("dialog").getByRole("textbox", {name: "标题", exact: true});
    await newTitle.fill("原制作方案");
    await newTitle.press("Enter");
    await expect(choose).toHaveValue(/^ext_/);
    const id = await choose.inputValue();
    const original = result("get_project", {object_id: id});
    await plugin.getByRole("button", {name: "编辑", exact: true}).click();
    const draftGoal = plugin.getByRole("textbox", {name: "目标", exact: true});
    await draftGoal.fill("未保存的制作目标");
    await draftGoal.press("Enter");
    await expect(draftGoal).toHaveValue("未保存的制作目标\n");
    await expect(plugin.getByRole("button", {name: "备选", exact: true})).toBeDisabled();
    await close();
    await open();
    await expect(draftGoal).toHaveValue("未保存的制作目标\n");
    await expect(plugin.getByText("修订 1", {exact: true})).toBeVisible();
    await plugin.getByRole("button", {name: "取消编辑", exact: true}).click();
    await fork("固定旧版备选");
    await expect(plugin.getByRole("alert")).toContainText("备选请求未送达");
    expect(invoke("get_operation", {operation_key: attempts[0].operation_key}).error.code).toBe("not_found");
    await close();
    const advanced = result("upsert_node", {
      object_id: id, expected_revision: 1, expected_sha256: original.sha256, operation_key: "advance-video-fork-source",
      node: {...original.object.content.nodes[0], goal: "只属于新版的制作目标"},
    });
    expect(advanced.object.revision).toBe(2);

    fault = undefined;
    failList = true;
    await open();
    await expect(plugin.getByText(/无法读取方案目录/)).toBeVisible();
    await recover.getByRole("button", {name: "沿原输入重试"}).click();
    await expect(plugin.getByRole("status")).toContainText("已沿原输入保存");
    await expect(choose.locator("option:checked")).toHaveText("固定旧版备选");
    expect(attempts[1]).toEqual(attempts[0]);
    const saved = result("get_operation", {operation_key: attempts[0].operation_key});
    expect(saved.object.content.nodes).toEqual(original.object.content.nodes);
    expect(saved.object.content.title).toBe("固定旧版备选");
    await close();

    failList = false;
    fault = "after";
    await open();
    await expect(choose).toHaveValue(saved.object.object_id);
    await choose.selectOption(id);
    await expect(plugin.getByText("修订 2", {exact: true})).toBeVisible();
    await fork("固定新版备选");
    await expect(plugin.getByRole("alert")).toContainText("备选回执未送达");
    const operation = {operation_key: attempts[2].operation_key};
    expect(attempts[2].revision).toBe(2);
    const second = result("get_operation", operation);
    expect(second.object.content.nodes).toEqual(advanced.object.content.nodes);
    await close();

    fault = undefined;
    holdList = true;
    const previousLists = completedLists;
    await open();
    await expect.poll(() => heldListRequests).toBe(1);
    await recover.getByRole("button", {name: "回读原操作"}).click();
    await expect(plugin.getByRole("status")).toContainText("已回读原操作成果");
    await expect(choose.locator("option:checked")).toHaveText("固定新版备选");
    await expect(recover).toHaveCount(0);
    expect(executions).toBe(2);
    expect(attempts).toHaveLength(3);
    await expect.poll(() => completedLists).toBeGreaterThan(previousLists);
    await expect(choose.locator("option").filter({hasText: "固定旧版备选"})).toHaveCount(1);
    const oldDirectory = page.waitForResponse((response) => response.url().endsWith("/rpc") && response.status() === 500);
    releaseList();
    expect(await (await oldDirectory).text()).toContain("旧目录回包迟到");
    await expect(choose).toHaveValue(second.object.object_id);
    await expect(plugin.getByText(/无法读取方案目录/)).toHaveCount(0);
    const transport = new StdioClientTransport({command: machineBinary("hetu-mcp"),
      args: ["--client", "codex", "--collaboration-dir", collaboration],
      env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)), stderr: "pipe"});
    transport.stderr?.on("data", () => {});
    const client = new Client({name: "video-fork-receipt", version: "1"}, {});
    try {
      await client.connect(transport);
      const reply = (await client.callTool({name: "hetu_plugins_invoke", arguments: args("get_operation", operation)})).structuredContent as any;
      expect(reply.status).toBe("succeeded");
      expect(reply.data.result.data).toEqual(second);
    } finally {
      await client.close();
    }
    expect(result("list_projects", {}).objects).toHaveLength(3);
    await close();
    await open();
    await expect(choose).toHaveValue(second.object.object_id);
    await expect(recover).toHaveCount(0);
  } finally {
    releaseList();
    await host.close();
  }
});
