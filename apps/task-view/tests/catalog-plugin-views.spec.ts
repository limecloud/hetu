import {expect, test} from "@playwright/test";
import {spawnSync} from "node:child_process";
import {mkdir, mkdtemp, readFile, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import listings from "../../website/src/data/plugin-listings.json" with {type: "json"};
import {PluginInstallations} from "../../../packages/plugin-host/src/installations.ts";
import {PluginPackage} from "../../../packages/plugin-host/src/package.ts";
import {supportsWork} from "../../../packages/plugin-sdk/src/index.ts";
import {fixtureBinary, machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {openWorkbenchHost} from "./workbench-host.ts";

const kinds = ["novel", "drama", "video"] as const;
const titles = {novel: "默认小说", drama: "默认剧本", video: "默认视频"};

test("MCP 读取实际发行的插件视图及其作品上下文", async ({page}, info) => {
  const index = process.env.HETU_TEST_PLUGIN_PACKAGE_INDEX;
  test.skip(!index, "提供预先验证的发行插件目录索引后运行专项验收");
  test.setTimeout(600_000);
  const available: Record<string, string> = JSON.parse(await readFile(index!, "utf8"));
  expect(Object.keys(available).length).toBeGreaterThan(0);
  const folder = await mkdtemp(path.join(tmpdir(), "hetu-catalog-plugin-views-"));
  const workspace = path.join(folder, "work"), profile = path.join(folder, "profile"), collaboration = path.join(folder, "collaboration");
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
  const refs = JSON.parse(fixture.stdout);
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [{
    path: workspace, workspace_id: refs.novel.workspace_id,
    works: kinds.map(kind => ({work_ref: refs[kind], title: titles[kind]})),
  }]}));
  const installs = new PluginInstallations(profile);
  const packages: PluginPackage[] = [];
  for (const listing of listings) {
    if (!available[listing.slug]) continue;
    const pkg = await PluginPackage.inspect(available[listing.slug], listing.release.package_sha256);
    expect({id: pkg.manifest.id, version: pkg.manifest.version}).toEqual({id: listing.manifest.id, version: listing.manifest.version});
    await installs.apply({client_adapter: "desktop", operation_key: `catalog-install-${listing.slug}`,
      authorization_note: "隔离验收安装固定发行插件", expected_sha256: (await installs.read()).sha256,
      action: "install", package_directory: pkg.source, package_sha256: pkg.sha256}, async () => {});
    packages.push(pkg);
  }

  await page.setViewportSize({width: 320, height: 900});
  let holdProfileRead: {started: boolean; release: Promise<void>} | undefined;
  let failProfileRead = false;
  const {view, close} = await openWorkbenchHost("stdio", page, {
    HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "local-settings"),
    HETU_PLUGIN_NODE: process.execPath, HETU_COLLABORATION_DIR: collaboration,
    HETU_APP_SERVER: machineBinary("hetu-app-server"), HETU_CLI: machineBinary("hetu"),
  }, async (method, args, run) => {
    const held = holdProfileRead;
    if (method === "read" && args[0] === "hetu.works.get") {
      if (failProfileRead) {
        failProfileRead = false;
        throw new Error("隔离验收：资料暂时无法读取");
      }
      if (held) {
        held.started = true;
        await held.release;
      }
    }
    return run();
  });
  const visited: {owner: string; id: string; work: string; status: string; detail?: string}[] = [];
  const covered = new Set<string>();
  try {
    await page.evaluate(() => window.harness.context({theme: "dark"}));
    await expect(view.locator("html")).toHaveAttribute("data-effective-appearance", "dark");
    for (const kind of ["drama", "video", "novel"] as const) {
      await view.getByRole("button", {name: "打开作品 " + titles[kind], exact: true}).press("Enter");
      const panel = view.locator(".profile-plugins");
      await expect(view.getByRole("region", {name: "当前作品资料", exact: true})).toContainText(titles[kind]);
      const expected = packages.filter(pkg => supportsWork(pkg.manifest, refs[kind])).flatMap(pkg => pkg.manifest.contributions.views.map(view => ({owner: pkg.manifest.id, id: view.id, title: view.title, sha256: pkg.sha256})));
      const state: {views: typeof expected} = await view.locator("#root").evaluate(() => window.hetuDesktop.state());
      expect.soft(state.views.map(({owner, id, title}) => ({owner, id, title})), kind).toEqual(expect.arrayContaining(expected.map(({owner, id, title}) => ({owner, id, title}))));
      for (const {owner, id, title, sha256} of expected) {
        const key = `${owner}/${id}`;
        if (covered.has(key)) continue;
        covered.add(key);
        await test.step(`${kind}/${key}`, async () => {
          const entry = panel.getByRole("button", {name: title, exact: true});
          const back = view.getByRole("button", {name: "返回工作台", exact: true});
          try {
            if (!await entry.isVisible()) await panel.locator(":scope > summary").press("Enter", {timeout: 5000});
            await entry.press("Enter", {timeout: 5000});
            const frame = view.frameLocator('iframe[title="创作插件"]');
            const body = frame.locator("body");
            await expect(body).toHaveText(/\S/, {timeout: 8000});
            const value = await body.evaluate(async () => {
              const plugin = (window as unknown as {hetu: {context(): Promise<unknown>}}).hetu;
              const context = await plugin.context();
              return {context, textLength: document.body.innerText.trim().length};
            });
            expect(value.context).toMatchObject({work_ref: refs[kind], package_sha256: sha256, view_id: id});
            expect(value.textLength).toBeGreaterThan(0);
            const root = frame.locator("html");
            const result = {owner, id, work: kind, status: "mounted", detail: ""};
            visited.push(result);
            await expect.soft(root, `${key} 暗色外观`).toHaveCSS("color-scheme", "dark", {timeout: 8000});
            result.detail = await root.evaluate(element => getComputedStyle(element).colorScheme);
            if (key === "org.wordflowlab.novel-planner/main") {
              try {
                await page.evaluate(() => window.harness.context({theme: "light"}));
                await expect.soft(root, `${key} 实时切换浅色`).toHaveCSS("color-scheme", "light");
              } finally {
                await page.evaluate(() => window.harness.context({theme: "dark"}));
              }
              await expect.soft(root, `${key} 实时恢复暗色`).toHaveCSS("color-scheme", "dark");
            }
          } catch (error) {
            visited.push({owner, id, work: kind, status: "failed", detail: String(error)});
            expect.soft(false, `${key} ${String(error)}`).toBe(true);
          } finally {
            if (await back.isVisible()) {
              await back.press("Enter");
              await expect(view.getByRole("region", {name: "当前作品资料", exact: true})).toBeVisible();
              await expect.soft(entry, `${key} 返回原入口焦点`).toBeFocused({timeout: 3000});
            }
          }
          if (key === "org.wordflowlab.novel-planner/main" && await entry.isVisible()) {
            const settings = view.getByRole("button", {name: "本机设置", exact: true}).filter({visible: true});
            await page.evaluate(() => {
              const input = document.createElement("textarea");
              input.setAttribute("aria-label", "宿主对话输入");
              document.body.prepend(input);
            });
            const hostInput = page.getByRole("textbox", {name: "宿主对话输入", exact: true});
            for (const target of [settings, hostInput]) {
              const summary = panel.locator(":scope > summary");
              if (!await entry.isVisible()) await summary.press("Enter");
              await entry.press("Enter");
              await expect(view.frameLocator('iframe[title="创作插件"]').locator("body")).toHaveText(/\S/);
              let release!: () => void;
              const gate = new Promise<void>(resolve => {release = resolve;});
              holdProfileRead = {started: false, release: gate};
              try {
                await back.press("Enter");
                await expect.poll(() => holdProfileRead?.started, {timeout: 5000}).toBe(true);
                await target.focus();
                await expect(target).toBeFocused();
              } finally {
                holdProfileRead = undefined;
                release();
              }
              await expect(summary).toBeVisible();
              await expect(target).toBeFocused();
            }

            if (!await entry.isVisible()) await panel.locator(":scope > summary").press("Enter");
            await entry.press("Enter");
            await expect(view.frameLocator('iframe[title="创作插件"]').locator("body")).toHaveText(/\S/);
            failProfileRead = true;
            await back.press("Enter");
            const profileRegion = view.getByRole("region", {name: "当前作品资料", exact: true});
            await expect(profileRegion.getByRole("alert")).toBeVisible();
            await expect(profileRegion).toBeFocused();
            await view.getByRole("button", {name: "刷新作品资料", exact: true}).press("Enter");
            await expect(panel.locator(":scope > summary")).toBeVisible();
          }
        });
      }
      await view.locator(".mcp-work-switcher summary").press("Enter");
      await view.getByRole("button", {name: "返回创作库", exact: true}).filter({visible: true}).first().press("Enter");
      await expect(view.getByRole("button", {name: "打开作品 " + titles[kind], exact: true})).toBeVisible();
    }
    expect(covered.size).toBe(packages.reduce((total, pkg) => total + pkg.manifest.contributions.views.length, 0));
  } finally {
    await writeFile(info.outputPath("catalog-views.json"), JSON.stringify({missing: listings.filter(listing => !available[listing.slug]).map(listing => listing.slug), views: visited}, null, 2));
    await close();
  }
});
