import { expect, test } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PluginInstallations } from "../../../packages/plugin-host/src/installations.ts";
import { PluginPackage } from "../../../packages/plugin-host/src/package.ts";
import { fixtureBinary, machineBinary } from "../../desktop/tests/acceptance-paths.ts";
import { navigate } from "../../desktop/tests/navigation.ts";
import { openWorkbenchHost } from "./workbench-host.ts";
import { writeNativeDialogFixture } from "./native-dialog-fixture.ts";

for (const [transport, appearance] of [["stdio", "light"], ["codex", "dark"]] as const) {
  test(`${transport} 插件成果读取失败后沿原版本重试并恢复键盘焦点`, async ({page}, info) => {
    test.skip(transport === "codex" && !process.env.HETU_ACCEPT_CODEX_BINARY, "需指定官方 Codex CLI。");
    test.setTimeout(180000);
    await page.setViewportSize({width: 320, height: 900});
    await page.emulateMedia({colorScheme: appearance});
    const folder = await mkdtemp(path.join(tmpdir(), "hetu-plugin-result-recovery-"));
    const workspace = path.join(folder, "work"), profile = path.join(folder, "profile");
    const access = path.join(folder, "access"), collaboration = path.join(folder, "collaboration");
    const plugin = await PluginPackage.inspect(path.resolve("../../plugins/relationships/dist"));
    const seeded = spawnSync(fixtureBinary("plugin_fixture"), [workspace, access,
      path.join(plugin.source, "plugin.json"), plugin.sha256, "0", "--plugin-results"], {encoding: "utf8"});
    expect(seeded.status, seeded.error?.message ?? seeded.stderr).toBe(0);
    const fixture = JSON.parse(seeded.stdout);
    const original = fixture.plugin_objects[21];
    await mkdir(profile);
    await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [{
      path: workspace, workspace_id: fixture.work_ref.workspace_id,
      works: [{work_ref: fixture.work_ref, title: "插件集成测试"}],
    }]}));
    const installs = new PluginInstallations(profile);
    await installs.apply({client_adapter: "desktop", operation_key: "fixture-install-plugin", authorization_note: "隔离验收安装人物关系插件",
      expected_sha256: (await installs.read()).sha256, action: "install", package_directory: plugin.source, package_sha256: plugin.sha256}, async () => {});

    const copyRequests = path.join(folder, "copied-results.jsonl");
    const clipboard = path.join(folder, "clipboard");
    if (process.platform !== "win32") {
      await writeNativeDialogFixture(clipboard, `
const fs = require("node:fs");
const request = JSON.parse(fs.readFileSync(0, "utf8"));
if (request.kind !== "copy" || typeof request.options?.text !== "string") {
  process.stdout.write(JSON.stringify({ok: false, message: "非预期原生交互"}));
} else {
  fs.appendFileSync(${JSON.stringify(copyRequests)}, JSON.stringify(request.options.text) + "\\n");
  process.stdout.write(JSON.stringify({ok: true}));
}
`);
    }
    const environment = {HETU_DESKTOP_PROFILE: profile,
      HETU_PLUGIN_STATE_DIR: profile, HETU_PLUGIN_ACCESS_DIR: access, HETU_COLLABORATION_DIR: collaboration,
      HETU_LOCAL_SETTINGS_DIR: path.join(profile, "settings"), HETU_PLUGIN_NODE: process.execPath,
      HETU_DESKTOP_EXECUTABLE: clipboard};
    const exports: unknown[] = [];
    const host = await openWorkbenchHost(transport, page, environment, async (method, args, run) => {
      if (method === "fallback" && args[1] === "hetu.extensions.objects.export") {
        exports.push({owner: args[0], ...args[2]});
        if (exports.length === 1) throw Error("隔离验收：读取此版本时连接中断。");
      }
      return run();
    });
    const view = host.view;
    try {
      await view.locator("#root").evaluate(async (_element, theme) => {
        const state = await window.hetuDesktop.settings("preferences");
        await window.hetuDesktop.settings("update", {expected_revision: state.revision, patch: {appearance: theme}});
      }, appearance);
      await expect(view.locator("html")).toHaveAttribute("data-effective-appearance", appearance);
      await view.getByRole("button", {name: "打开作品 插件集成测试", exact: true}).click();
      const navigation = view.getByRole("complementary", {name: "项目导航", exact: true});
      if (!await navigation.isVisible()) await view.getByRole("button", {name: "项目导航", exact: true}).click();
      await navigate(view, "创作插件");
      await expect.soft(navigation).toBeHidden({timeout: 3000});
      if (await navigation.isVisible()) await view.getByRole("button", {name: "项目导航", exact: true}).press("Enter");
      const pluginRow = view.locator(".plugin-content .row").filter({has: view.getByText("人物关系图", {exact: true})});
      await pluginRow.getByRole("button", {name: "读取成果", exact: true}).click();
      const panel = view.getByRole("region", {name: "插件成果", exact: true});
      const search = panel.getByRole("textbox", {name: "搜索插件成果"});
      const searchAction = panel.getByRole("button", {name: "搜索", exact: true});
      await search.fill("不存在的插件成果");
      await searchAction.click();
      await expect(panel).toContainText("没有匹配的成果。");
      await search.fill(original.object.title);
      await search.press("Enter");
      const open = panel.getByRole("button", {name: "查看导出", exact: true});
      await expect(open).toBeEnabled({timeout: 10000});
      await open.press("Enter");
      const alert = panel.getByRole("alert");
      await expect(alert).toContainText("读取此版本时连接中断");
      const retry = alert.getByRole("button", {name: "重试打开此版本", exact: true});
      await expect(retry).toBeVisible({timeout: 3000});
      await expect(panel.getByRole("button", {name: "让 AI 处理", exact: true})).toBeDisabled();
      await page.screenshot({path: info.outputPath("plugin-retry-320.png")});

      const updated = spawnSync(machineBinary("hetu-plugin"), ["--workspace", workspace, "--access-dir", access, "--grant", fixture.grant_id,
        "--package-sha256", plugin.sha256, "call", "hetu.extensions.objects.save", "--input", "-"], {encoding: "utf8", input: JSON.stringify({
        work_ref: fixture.work_ref, object_id: original.object.object_id, kind: "relationships", title: "新版本成果", schema_version: "1",
        content: original.object.content, expected_revision: 1, expected_sha256: original.sha256, operation_key: "advance-plugin-result",
      })});
      expect(updated.status, updated.error?.message ?? updated.stderr).toBe(0);
      expect(JSON.parse(updated.stdout).data.object.revision).toBe(2);

      await retry.press("Enter");
      const preview = panel.getByRole("region", {name: "固定插件成果导出", exact: true});
      const title = preview.getByRole("heading", {name: `${original.object.title} 第1版`, exact: true});
      await expect(title).toBeFocused();
      await expect(alert).toHaveCount(0);
      await expect(preview.locator("pre")).toContainText(original.object.title);
      await expect(panel.getByRole("button", {name: "让 AI 处理", exact: true})).toBeEnabled();
      const exportRequest = {owner: plugin.manifest.id, object_id: original.object.object_id, revision: 1, format: "markdown"};
      expect(exports).toEqual([exportRequest, exportRequest]);
      await expect(panel.getByText("新版本成果", {exact: true})).toHaveCount(0);
      expect(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
      await page.screenshot({path: info.outputPath("plugin-result-320.png")});

      const originalContent = await preview.locator("pre").textContent();
      await panel.getByRole("button", {name: "返回创作插件", exact: true}).press("Enter");
      await pluginRow.getByRole("button", {name: "停用", exact: true}).press("Enter");
      await expect(pluginRow.getByText(`已停用 ${plugin.manifest.version}`, {exact: true})).toBeVisible();
      const state = await view.locator("#root").evaluate(() => window.hetuDesktop.state());
      expect(state.views.some((view: {owner: string}) => view.owner === plugin.manifest.id)).toBe(false);
      await pluginRow.getByRole("button", {name: "读取成果", exact: true}).press("Enter");
      await expect(panel.getByRole("button", {name: "让 AI 处理", exact: true})).toBeDisabled();
      await search.fill("新版本成果");
      await search.press("Enter");
      await open.press("Enter");
      await expect(preview.getByRole("heading", {name: "新版本成果 第2版", exact: true})).toBeFocused();
      const currentContent = await preview.locator("pre").textContent();
      expect(currentContent).toContain('"title": "新版本成果"');
      if (process.platform !== "win32") {
        await preview.getByRole("button", {name: "复制导出内容", exact: true}).press("Enter");
        await expect(panel.getByRole("status")).toHaveText("已复制此版本的导出内容。");
        expect(JSON.parse((await readFile(copyRequests, "utf8")).trim())).toBe(currentContent);
      }

      await host.close();
      const reopenedPage = await page.context().newPage();
      await reopenedPage.setViewportSize({width: 320, height: 900});
      const reopened = await openWorkbenchHost(transport, reopenedPage, environment);
      try {
        await reopened.view.getByRole("button", {name: "打开作品 插件集成测试", exact: true}).press("Enter");
        await expect(reopened.view.getByRole("region", {name: "当前作品资料", exact: true})).toBeVisible();
        await expect(reopened.view.getByRole("button", {name: "人物关系图", exact: true})).toHaveCount(0);
        const originalExport = await reopened.view.locator("#root").evaluate((_, request) => {
          const {owner, ...input} = request;
          return window.hetuDesktop.fallback(owner, "hetu.extensions.objects.export", input);
        }, exportRequest);
        expect(originalExport.status).toBe("succeeded");
        expect(originalExport.data.sha256).toBe(original.sha256);
        expect(originalExport.data.content).toBe(originalContent);
        await reopened.view.getByRole("button", {name: "项目导航", exact: true}).press("Enter");
        await navigate(reopened.view, "创作插件");
        const reopenedRow = reopened.view.locator(".plugin-content .row").filter({has: reopened.view.getByText("人物关系图", {exact: true})});
        await expect(reopenedRow.getByText(`已停用 ${plugin.manifest.version}`, {exact: true})).toBeVisible();
        await reopenedRow.getByRole("button", {name: "读取成果", exact: true}).press("Enter");
        const reopenedResults = reopened.view.getByRole("region", {name: "插件成果", exact: true});
        const reopenedSearch = reopenedResults.getByRole("textbox", {name: "搜索插件成果"});
        await reopenedSearch.fill("新版本成果");
        await reopenedSearch.press("Enter");
        await reopenedResults.getByRole("button", {name: "查看导出", exact: true}).press("Enter");
        await expect.poll(() => reopenedResults.locator("pre").textContent()).toBe(currentContent);
        await expect(reopenedResults.getByRole("button", {name: "让 AI 处理", exact: true})).toBeDisabled();
      } finally {
        try { await reopened.close(); } finally { await reopenedPage.close(); }
      }
    } finally { await host.close(); }
  });
}
