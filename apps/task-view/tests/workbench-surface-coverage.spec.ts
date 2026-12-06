import {expect, test} from "@playwright/test";
import {spawnSync} from "node:child_process";
import {mkdir, mkdtemp, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {baseline} from "../../../packages/plugin-sdk/src/baseline.ts";
import {PluginInstallations} from "../../../packages/plugin-host/src/installations.ts";
import {PluginPackage} from "../../../packages/plugin-host/src/package.ts";
import {fixtureBinary, machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {AppServer} from "../../desktop/src/main/rpc.ts";
import {documentAction, openDirectory} from "../../desktop/tests/navigation.ts";
import {openWorkbenchHost} from "./workbench-host.ts";

const titles: Record<string, string> = {novel: "默认小说", drama: "默认剧本", video: "默认视频"};

for (const [width, appearance] of [[320, "light"], [1280, "dark"]] as const) {
test(`MCP ${width}px ${appearance} 按基础合同和实际插件贡献走通工作面`, async ({page}, info) => {
  test.setTimeout(300_000);
  const folder = await mkdtemp(path.join(tmpdir(), "hetu-surface-coverage-"));
  const workspace = path.join(folder, "work"), profile = path.join(folder, "profile"), collaboration = path.join(folder, "collaboration");
  const seed = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(seed.status, seed.error?.message ?? seed.stderr).toBe(0);
  const refs = JSON.parse(seed.stdout);
  const resourceTitle = "渡口考据资料";
  const core = await AppServer.open(machineBinary("hetu-app-server"), workspace);
  try {
    const saved = await core.request("workspace/request", {action: "hetu.resources.create", contract_revision: "1", input: {
      work_ref: refs.novel, project_id: null, title: resourceTitle, category: "research",
      body: "渡口在雨夜依靠灯塔为船只指路。", tags: [], entity_refs: [], source_notes: "", operation_key: "surface-coverage-resource",
    }});
    expect(saved.status, JSON.stringify(saved)).toBe("succeeded");
  } finally {
    await core.close();
  }
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [{
    path: workspace, workspace_id: refs.novel.workspace_id,
    works: baseline.modules.map(({work_kind}) => ({work_ref: refs[work_kind], title: titles[work_kind]})),
  }]}));
  const installs = new PluginInstallations(profile);
  const plugins = await Promise.all(["relationships", "timeline"].map(name => PluginPackage.inspect(path.resolve("../../plugins", name, "dist"))));
  for (const plugin of plugins) {
    await installs.apply({client_adapter: "desktop", operation_key: `fixture-install-${plugin.manifest.id}`,
      authorization_note: "隔离验收安装随仓插件", expected_sha256: (await installs.read()).sha256,
      action: "install", package_directory: plugin.source, package_sha256: plugin.sha256}, async () => {});
  }

  await page.setViewportSize({width, height: 900});
  const {view, close} = await openWorkbenchHost("stdio", page, {
    HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "local-settings"),
    HETU_PLUGIN_NODE: process.execPath, HETU_COLLABORATION_DIR: collaboration,
    HETU_APP_SERVER: machineBinary("hetu-app-server"), HETU_CLI: machineBinary("hetu"),
  });
  const main = view.locator(".mcp-content-layout > main:visible");
  const navigation = view.getByRole("complementary", {name: "项目导航", exact: true});
  const toggle = view.getByRole("button", {name: "项目导航", exact: true});
  const visited: {kind: string; id: string; label: string}[] = [];
  try {
    await page.evaluate(theme => window.harness.context({theme}), appearance);
    await expect(view.locator("html")).toHaveAttribute("data-effective-appearance", appearance);
    for (const {work_kind: kind, surfaces} of baseline.modules) {
      await view.getByRole("button", {name: "打开作品 " + titles[kind], exact: true}).press("Enter");
      await expect(view.getByRole("region", {name: "当前作品资料", exact: true})).toContainText(titles[kind]);
      const expected = surfaces.filter(surface => !surface.hosts || surface.hosts.includes("mcp-app")).map(surface => surface.id);
      const registered = view.locator('aside[aria-label="项目导航"] [data-work-surface]');
      await expect(registered).toHaveCount(expected.length);
      const ids = await registered.evaluateAll(elements => elements.map(element => (element as HTMLElement).dataset.workSurface!));
      expect(ids.slice().sort(), kind).toEqual(expected.slice().sort());

      for (const id of ids) await test.step(`${kind}/${id}`, async () => {
        await expect(main).not.toHaveAttribute("aria-busy", "true");
        if (!(await navigation.isVisible())) await toggle.press("Enter");
        const projectToggle = navigation.getByRole("button", {name: "显示项目导航", exact: true});
        if (await projectToggle.getAttribute("aria-pressed") !== "true") await projectToggle.press("Enter");
        await expect(navigation.locator(".sidebar-project")).toBeVisible();
        const selector = `[data-work-surface="${id}"]`;
        const entry = navigation.locator(selector);
        const group = navigation.locator("details.navigation-group").filter({has: view.locator(selector)});
        if (await group.count() && !await group.evaluate(node => (node as HTMLDetailsElement).open))
          await group.locator(":scope > summary").press("Enter");
        await expect(entry).toBeVisible();
        await expect(entry).toBeEnabled();
        const label = (await entry.innerText()).trim();
        await entry.press("Enter");
        const content = main.locator(`[data-surface="${id}"]`);
        await expect(content).toBeVisible();
        if (width === 320) await expect(navigation).toBeHidden();
        await expect(content.getByRole("heading").filter({visible: true}).first()).toBeVisible();
        const layout = await content.evaluate(element => ({
          viewport: innerWidth, root: document.documentElement.scrollWidth,
          content: element.clientWidth, scroll: element.scrollWidth,
        }));
        expect.soft(layout.root, `${kind}/${id} 页面横向溢出`).toBeLessThanOrEqual(layout.viewport + 1);
        expect.soft(layout.scroll, `${kind}/${id} 主工作面横向溢出`).toBeLessThanOrEqual(layout.content + 1);
        if (width === 320 && (id === "novel.reader" || id === "drama.reader")) {
          await openDirectory(view);
          const chapter = view.getByRole("navigation", {name: "文稿目录", exact: true});
          await chapter.getByRole("button", {name: kind === "novel" ? /第一章 雾港/ : /雾港初见/}).press("Enter");
          if (kind === "novel") await documentAction(view, "阅读");
          const reader = content.locator(".manuscript-paper article.reader, .manuscript-paper article.screenplay-reader");
          await expect(reader).toBeVisible();
          const size = () => reader.evaluate(node => parseFloat(getComputedStyle(node).fontSize));
          const before = await size();
          const text = await reader.innerText();
          const typography = content.locator('summary[aria-label="阅读排版"]');
          await typography.press("Enter");
          const zoom = content.getByRole("combobox", {name: "文稿缩放", exact: true});
          await expect(zoom).toHaveValue("100");
          await zoom.selectOption("200");
          await expect.poll(size).toBe(before * 2);
          await zoom.press("Escape");
          await expect(typography).toBeFocused();
          const widths = await reader.evaluate(node => ({text: node.clientWidth, scroll: node.scrollWidth, viewport: innerWidth}));
          expect(widths.scroll).toBeLessThanOrEqual(widths.text + 1);
          expect(widths.text).toBeLessThanOrEqual(widths.viewport);
          expect(await reader.innerText()).toBe(text);
          await page.screenshot({path: info.outputPath(`${kind}-reader-200-percent.png`)});
          await typography.press("Enter");
          await content.getByRole("button", {name: "恢复100%", exact: true}).press("Enter");
          await expect.poll(size).toBe(before);
          await zoom.press("Escape");
        }
        const fixtureTitle = kind === "novel" && id === "work.resources" ? resourceTitle
          : kind === "video" && id === "work.media" ? "雨夜片段" : undefined;
        if (fixtureTitle) {
          const list = content.getByRole("navigation", {name: /^(资料目录|素材列表)$/});
          const detail = content.locator('[aria-label="固定资料详情"], [aria-label="素材详情"]');
          const item = list.getByRole("button", {name: new RegExp(fixtureTitle)});
          await expect(item).toBeVisible();
          if (width === 320) await expect.soft(detail, `${kind}/${id} 未选择时的窄窗详情`).toBeHidden();
          await item.press("Enter");
          await expect(detail.getByRole("heading", {name: fixtureTitle, exact: true})).toBeVisible();
          const boxes = await Promise.all([list.boundingBox(), detail.boundingBox()]);
          const [listBox, detailBox] = boxes;
          if (width === 320) {
            expect.soft(detailBox!.width, `${kind}/${id} 窄窗详情宽度`).toBeGreaterThanOrEqual(listBox!.width - 1);
            expect.soft(detailBox!.y, `${kind}/${id} 窄窗详情位置`).toBeGreaterThanOrEqual(listBox!.y + listBox!.height - 1);
          } else {
            expect.soft(detailBox!.x, `${kind}/${id} 宽窗详情位置`).toBeGreaterThanOrEqual(listBox!.x + listBox!.width - 1);
          }
        }
        await page.screenshot({path: info.outputPath(`${kind}-${id}.png`)});
        visited.push({kind, id, label});
      });

      if (kind === "novel") {
        if (!(await navigation.isVisible())) await toggle.press("Enter");
        await navigation.getByRole("button", {name: "作品资料", exact: true}).filter({visible: true}).first().press("Enter");
        const panel = main.locator(".profile-plugins");
        const pluginViews = plugins.flatMap(pkg => pkg.manifest.contributions.views.map(item => ({owner: pkg.manifest.id, id: item.id, title: item.title})));
        const state: {views: typeof pluginViews} = await view.locator("#root").evaluate(() => window.hetuDesktop.state());
        expect(state.views.map(({owner, id, title}) => ({owner, id, title}))).toEqual(expect.arrayContaining(pluginViews));
        for (const {title} of pluginViews) await test.step(title, async () => {
          const entry = panel.getByRole("button", {name: title, exact: true});
          const plugin = view.frameLocator('iframe[title="创作插件"]');
          async function openPlugin() {
            if (!await entry.isVisible()) await panel.locator(":scope > summary").press("Enter");
            await entry.press("Enter");
            await expect(plugin.getByRole("heading", {name: title, exact: true})).toBeVisible();
          }
          async function closePlugin() {
            await view.getByRole("button", {name: "返回工作台", exact: true}).press("Enter");
            await expect(main.getByRole("region", {name: "当前作品资料", exact: true})).toBeVisible();
          }
          await openPlugin();
          const text = "灯塔验收条目";
          await plugin.getByRole("textbox", {name: "新增条目", exact: true}).fill(text);
          await plugin.getByRole("button", {name: "添加并保存", exact: true}).press("Enter");
          await expect(plugin.getByRole("status")).toContainText("已保存修订 1");
          await closePlugin();
          await openPlugin();
          await expect(plugin.getByText(text, {exact: true}).filter({visible: true}).first()).toBeVisible();
          await expect(plugin.getByText("修订 1", {exact: true})).toBeVisible();
          const root = plugin.locator("html");
          await expect(root).toHaveCSS("color-scheme", appearance);
          const switched = appearance === "light" ? "dark" : "light";
          await page.evaluate(theme => window.harness.context({theme}), switched);
          await expect(root).toHaveCSS("color-scheme", switched);
          await page.evaluate(theme => window.harness.context({theme}), appearance);
          await expect(root).toHaveCSS("color-scheme", appearance);
          await page.screenshot({path: info.outputPath(`${title}.png`)});
          await closePlugin();
        });
      }

      await view.locator(".mcp-work-switcher summary").press("Enter");
      await view.getByRole("button", {name: "返回创作库", exact: true}).filter({visible: true}).first().press("Enter");
      await expect(view.getByRole("button", {name: "打开作品 " + titles[kind], exact: true})).toBeVisible();
    }
  } finally {
    await writeFile(info.outputPath("visited.json"), JSON.stringify(visited, null, 2));
    await close();
  }
});
}
