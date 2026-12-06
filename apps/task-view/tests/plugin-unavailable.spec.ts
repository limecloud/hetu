import {expect, test} from "@playwright/test";
import {spawnSync} from "node:child_process";
import {mkdir, mkdtemp, readFile, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {PluginInstallations} from "../../../packages/plugin-host/src/installations.ts";
import {PluginPackage} from "../../../packages/plugin-host/src/package.ts";
import {fixtureBinary} from "../../desktop/tests/acceptance-paths.ts";
import {documentAction, navigate, openDirectory} from "../../desktop/tests/navigation.ts";
import {writeNativeDialogFixture} from "./native-dialog-fixture.ts";
import {openWorkbenchHost} from "./workbench-host.ts";

for (const [transport, appearance] of [["stdio", "light"], ["codex", "dark"]] as const) {
  test(`${transport} 从创作插件卸载损坏包并读取固定成果`, async ({page}) => {
    test.skip(process.platform === "win32", "本用例使用 POSIX 原生确认夹具。");
    test.skip(transport === "codex" && !process.env.HETU_ACCEPT_CODEX_BINARY, "需指定官方 Codex CLI。");
    test.setTimeout(180_000);
    const folder = await mkdtemp(path.join(tmpdir(), "hetu-plugin-unavailable-"));
    const workspace = path.join(folder, "work"), profile = path.join(folder, "profile");
    const access = path.join(folder, "access");
    const [broken, healthy] = await Promise.all(["relationships", "timeline"].map(name =>
      PluginPackage.inspect(path.resolve("../../plugins", name, "dist"))));
    const seeded = spawnSync(fixtureBinary("plugin_fixture"), [workspace, access,
      path.join(broken.source, "plugin.json"), broken.sha256, "0", "--plugin-results"], {encoding: "utf8"});
    expect(seeded.status, seeded.error?.message ?? seeded.stderr).toBe(0);
    const fixture = JSON.parse(seeded.stdout), original = fixture.plugin_objects[21];
    await mkdir(profile);
    await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [{
      path: workspace, workspace_id: fixture.work_ref.workspace_id,
      works: [{work_ref: fixture.work_ref, title: "插件集成测试"}],
    }]}));
    const installs = new PluginInstallations(profile);
    for (const pkg of [broken, healthy]) {
      await installs.apply({client_adapter: "desktop", operation_key: `install-${pkg.manifest.id}`,
        authorization_note: "隔离验收安装插件", expected_sha256: (await installs.read()).sha256,
        action: "install", package_directory: pkg.source, package_sha256: pkg.sha256}, async () => {});
    }
    const before = await installs.read();
    const brokenEntry = before.state.packages.find(entry => entry.sha256 === broken.sha256)!;
    await writeFile(path.join(brokenEntry.path, "index.html"), "被改写的隔离验收快照");

    const dialog = path.join(folder, "dialog"), decision = path.join(folder, "decision");
    const decisions = path.join(folder, "decisions.jsonl");
    await writeFile(decision, "false");
    await writeNativeDialogFixture(dialog, `
const fs = require("node:fs");
const request = JSON.parse(fs.readFileSync(0, "utf8"));
const correct = request.kind === "confirm" && request.options?.message === "卸载人物关系图？"
  && request.options?.detail?.includes("作品成果、历史修订和通用导出将继续保留");
if (correct) {
  const value = fs.readFileSync(${JSON.stringify(decision)}, "utf8");
  fs.appendFileSync(${JSON.stringify(decisions)}, value + "\\n");
  process.stdout.write(JSON.stringify({ok: true, value: JSON.parse(value)}));
} else {
  process.stdout.write(JSON.stringify({ok: false, message: "非预期原生确认"}));
}
`);
    await page.setViewportSize({width: 320, height: 900});
    await page.emulateMedia({colorScheme: appearance});
    const {view, close} = await openWorkbenchHost(transport, page, {
      HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile, HETU_PLUGIN_NODE: process.execPath,
      HETU_PLUGIN_ACCESS_DIR: access, HETU_COLLABORATION_DIR: path.join(folder, "collaboration"),
      HETU_LOCAL_SETTINGS_DIR: path.join(profile, "settings"), HETU_DESKTOP_EXECUTABLE: dialog,
    });
    const management = view.locator(".plugin-content .row").filter({has: view.getByText("人物关系图", {exact: true})});
    const projectNav = view.getByRole("complementary", {name: "项目导航", exact: true});
    const navToggle = view.getByRole("button", {name: "项目导航", exact: true});
    try {
      await view.getByRole("button", {name: "打开作品 插件集成测试", exact: true}).click();
      const profilePanel = view.getByRole("region", {name: "当前作品资料", exact: true});
      await expect(profilePanel).toBeVisible();
      const views = profilePanel.locator(".profile-plugins");
      await views.locator(":scope > summary").press("Enter");
      await expect(views.getByRole("button", {name: "人物关系图", exact: true})).toHaveCount(0);
      const healthyView = healthy.manifest.contributions.views[0].title;
      await views.getByRole("button", {name: healthyView, exact: true}).press("Enter");
      const plugin = view.frameLocator('iframe[title="创作插件"]');
      await plugin.getByRole("textbox", {name: "新增条目", exact: true}).fill("隔离验证的时间线条目");
      await plugin.getByRole("button", {name: "添加并保存", exact: true}).press("Enter");
      await expect(plugin.getByRole("status")).toContainText("已保存修订 1");
      await view.getByRole("button", {name: "返回工作台", exact: true}).press("Enter");
      await expect(profilePanel).toBeVisible();
      if (!await projectNav.isVisible()) await navToggle.press("Enter");
      await navigate(view, "创作插件");
      await expect(management).toContainText("摘要不一致");
      await expect(management.getByRole("button", {name: /^(启用|停用)$/})).toHaveCount(0);
      const uninstall = management.getByRole("button", {name: "卸载", exact: true});
      await uninstall.press("Enter");
      await expect.poll(() => readFile(decisions, "utf8").catch(() => "")).toBe("false\n");
      await expect(uninstall).toBeEnabled();
      expect((await installs.read()).sha256).toBe(before.sha256);
      await writeFile(decision, "true");
      await uninstall.press("Enter");
      await expect(management).toContainText("已卸载");
      expect(await readFile(decisions, "utf8")).toBe("false\ntrue\n");
      await expect(uninstall).toHaveCount(0);
      const after = await installs.read();
      expect(after.state.packages.find(entry => entry.sha256 === broken.sha256)?.removed).toBe(true);
      expect(after.state.packages.find(entry => entry.sha256 === healthy.sha256)?.enabled).toBe(true);
      expect(await readFile(path.join(brokenEntry.path, "index.html"), "utf8")).toBe("被改写的隔离验收快照");

      await management.getByRole("button", {name: "读取成果", exact: true}).press("Enter");
      const results = view.getByRole("region", {name: "插件成果", exact: true});
      const search = results.getByRole("textbox", {name: "搜索插件成果"});
      await search.fill(original.object.title);
      await search.press("Enter");
      await results.getByRole("button", {name: "查看导出", exact: true}).press("Enter");
      await expect(results.getByRole("heading", {name: `${original.object.title} 第1版`, exact: true})).toBeFocused();
      const exported = await view.locator("#root").evaluate((_, request) =>
        window.hetuDesktop.fallback(request.owner, "hetu.extensions.objects.export", {
          object_id: request.objectId, revision: 1, format: "markdown",
        }), {owner: broken.manifest.id, objectId: original.object.object_id});
      expect(exported.status).toBe("succeeded");
      expect(exported.data.sha256).toBe(original.sha256);
      await expect(results.locator("pre")).toHaveText(exported.data.content);
      if (!await projectNav.isVisible()) await navToggle.press("Enter");
      await navigate(view, "小说");
      await openDirectory(view);
      await view.getByRole("navigation", {name: "文稿目录", exact: true}).getByRole("button").first().press("Enter");
      await documentAction(view, "阅读");
      await expect(view.locator(".manuscript-paper article.reader")).toBeVisible();
    } finally {
      await close();
    }
  });
}
