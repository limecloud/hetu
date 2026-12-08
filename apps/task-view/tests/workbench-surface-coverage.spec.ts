import {expect, test} from "@playwright/test";
import {spawnSync} from "node:child_process";
import {mkdir, mkdtemp, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {baseline} from "../../../packages/plugin-sdk/src/baseline.ts";
import {PluginInstallations} from "../../../packages/plugin-host/src/installations.ts";
import {PluginPackage} from "../../../packages/plugin-host/src/package.ts";
import {fixtureBinary, machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {AppServer} from "../../desktop/src/main/rpc.ts";
import {pluginBuffer} from "../../desktop/src/main/plugin-buffers.ts";
import {RecoveryStore} from "../../desktop/src/main/recovery.ts";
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
  const env = {
    HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "local-settings"),
    HETU_PLUGIN_NODE: process.execPath, HETU_COLLABORATION_DIR: collaboration,
    HETU_APP_SERVER: machineBinary("hetu-app-server"), HETU_CLI: machineBinary("hetu"),
    HETU_PLUGIN_MANAGER: path.resolve("../desktop/dist/plugin-manager.mjs"),
  };
  let loseSaveReply = false, failCatalog = false, failRecoveryRead = false;
  let saveCalls = 0, failedCatalogReads = 0;
  let arrangeFault: "before" | "after" | undefined;
  let arrangeExecutions = 0;
  const {view, close} = await openWorkbenchHost("stdio", page, env, async (method, args, run) => {
    if (method === "pluginCall") {
      const [, call, input] = args;
      if (call === "buffer" && input.length === 0 && failRecoveryRead) throw Error("恢复记录暂时不可读");
      if (call === "request" && input[0] === "hetu.extensions.objects.list" && failCatalog) {
        failedCatalogReads++;
        throw Error("隔离验收：成果目录暂时不可读");
      }
      if (call === "request" && input[0] === "hetu.extensions.objects.save") {
        saveCalls++;
        const reply = await run();
        if (loseSaveReply) throw Error("隔离验收：保存回执未送达");
        return reply;
      }
      if (call === "invoke" && input[0] === "arrange") {
        if (arrangeFault === "before") throw Error("隔离验收：排列请求未送达");
        arrangeExecutions++;
        const reply = await run();
        if (arrangeFault === "after") throw Error("隔离验收：排列回执未送达");
        return reply;
      }
    }
    return run();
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
        for (const {owner, id, title} of pluginViews) await test.step(title, async () => {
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

          const input = plugin.getByRole("textbox", {name: "新增条目", exact: true});
          const save = plugin.getByRole("button", {name: "添加并保存", exact: true});
          const recover = plugin.getByRole("button", {name: "查询并恢复原操作", exact: true});
          const pkg = plugins.find(candidate => candidate.manifest.id === owner)!;
          const bindingForDesktop = {work: refs.novel, owner, view: id, package_sha256: pkg.sha256};
          const desktopRecovery = new RecoveryStore();
          const desktopBuffer = (...args: unknown[]) =>
            pluginBuffer(profile, bindingForDesktop, "desktop", args, () => {}, desktopRecovery);
          const count = saveCalls;
          loseSaveReply = true;
          await input.fill("回执延迟的条目");
          await save.press("Enter");
          await expect(plugin.getByRole("status")).toContainText("保存回执未送达");
          loseSaveReply = false;
          const pending = await desktopBuffer() as {package_sha256: string; input: {operation_key: string}};
          expect(pending.package_sha256).toBe(pkg.sha256);
          await closePlugin();

          // 目录正常也须等待缓冲读成功，避免以新保存覆盖原操作。
          failRecoveryRead = true;
          await openPlugin();
          await expect(plugin.getByRole("status")).toContainText("恢复记录暂时不可读");
          await expect(plugin.getByText("修订 2", {exact: true})).toBeVisible();
          await input.fill("等待原操作核验");
          await expect(save).toBeDisabled();
          expect(await desktopBuffer()).toEqual(pending);
          failRecoveryRead = false;
          await plugin.getByRole("button", {name: "重试读取原操作", exact: true}).press("Enter");
          await expect(recover).toBeEnabled();
          await closePlugin();

          const olderPackage = {...pending, package_sha256: "0".repeat(64)};
          expect(await desktopBuffer(olderPackage, pending)).toBe(true);
          await openPlugin();
          await expect(plugin.getByRole("status")).toContainText("请用对应的作品和插件版本恢复");
          await expect(plugin.getByText("修订 2", {exact: true})).toBeVisible();
          await input.fill("等待原包版本");
          await expect(save).toBeDisabled();
          await expect(recover).toHaveCount(0);
          await closePlugin();
          expect(await desktopBuffer()).toEqual(olderPackage);
          expect(await desktopBuffer(pending, olderPackage)).toBe(true);

          const binding = {work_ref: refs.novel, management_ref: refs.grants.novel,
            plugin_id: owner, package_sha256: pending.package_sha256};
          function cli(action: string, args: object) {
            const reply = spawnSync(machineBinary("hetu"), ["--client", "codex", "--collaboration-dir",
              collaboration, "call", action, "--input", "-", "--json"], {
              env: {...process.env, ...env}, encoding: "utf8", input: JSON.stringify(args),
            });
            expect(reply.status, reply.stdout + reply.stderr).toBe(0);
            return JSON.parse(reply.stdout).data;
          }
          const capabilities = cli("hetu.plugins.capabilities", binding);
          expect(capabilities.data_actions.map((action: {name: string}) => action.name))
            .toEqual(expect.arrayContaining(["hetu.extensions.objects.save", "hetu.extensions.operations.get"]));
          const invoke = (action: string, args: object) => {
            const response = cli("hetu.plugins.invoke", {...binding, capabilities_sha256: capabilities.capabilities_sha256,
              action, arguments: args});
            expect(response.result.status, JSON.stringify(response)).toBe("succeeded");
            return response.result.data;
          };
          const operationArgs = {operation_key: pending.input.operation_key};
          const receipt = invoke("hetu.extensions.operations.get", operationArgs);
          expect(receipt.object.revision).toBe(2);
          const later = invoke("hetu.extensions.objects.save", {object_id: receipt.object.object_id,
            kind: receipt.object.kind, schema_version: receipt.object.schema_version, content: receipt.object.content,
            title: "机器写入的后续修订", expected_revision: 2, expected_sha256: receipt.sha256,
            operation_key: "surface-coverage-followup-" + owner});
          expect(later.object.revision).toBe(3);

          const client = new Client({name: "plugin-recovery-parity", version: "1"}, {});
          const transport = new StdioClientTransport({command: machineBinary("hetu-mcp"),
            args: ["--client", "codex", "--collaboration-dir", collaboration], env, stderr: "pipe"});
          transport.stderr?.on("data", () => {});
          await client.connect(transport);
          try {
            const discovered = (await client.callTool({name: "hetu_plugins_capabilities", arguments: binding})).structuredContent as any;
            expect(discovered.status).toBe("succeeded");
            expect(discovered.data.capabilities_sha256).toBe(capabilities.capabilities_sha256);
            const returned = (await client.callTool({name: "hetu_plugins_invoke", arguments: {
              ...binding, capabilities_sha256: capabilities.capabilities_sha256,
              action: "hetu.extensions.operations.get", arguments: operationArgs,
            }})).structuredContent as any;
            expect(returned.status).toBe("succeeded");
            expect(returned.data.result.data).toEqual(receipt);
          } finally {
            await client.close();
          }

          failCatalog = true;
          await openPlugin();
          const alert = plugin.getByRole("alert");
          await expect(alert).toContainText("成果目录暂时无法读取");
          await expect(recover).toBeEnabled();
          const reads = failedCatalogReads;
          await recover.press("Enter");
          await expect(plugin.getByRole("status")).toHaveText("已保存修订 2");
          await expect(plugin.getByText("回执延迟的条目", {exact: true}).filter({visible: true}).first()).toBeVisible();
          await expect(plugin.getByText("修订 2", {exact: true})).toBeVisible();
          await expect(recover).toHaveCount(0);
          await expect.poll(() => failedCatalogReads).toBeGreaterThan(reads);
          await expect(alert).toContainText("成果目录暂时无法读取");
          expect(await desktopBuffer()).toBeNull();
          expect(saveCalls).toBe(count + 1);

          failCatalog = false;
          await plugin.getByRole("button", {name: "重新读取", exact: true}).press("Enter");
          await expect(plugin.getByText("修订 3", {exact: true})).toBeVisible();
          await expect(alert).toHaveCount(0);

          // 工作面已读到空记录时，另一入口随后登记的操作仍有优先权。
          await input.fill("待继续保存的输入");
          await expect(save).toBeEnabled();
          expect(await desktopBuffer(pending, null)).toBe(true);
          await save.press("Enter");
          await expect(plugin.getByRole("status")).toContainText("另一入口先登记了操作，当前输入已保留。");
          await expect(input).toHaveValue("待继续保存的输入");
          await expect(recover).toBeEnabled();
          expect(await desktopBuffer()).toEqual(pending);
          expect(saveCalls).toBe(count + 1);
          await recover.press("Enter");
          await expect(plugin.getByRole("status")).toHaveText("已保存修订 2");
          await expect(input).toHaveValue("待继续保存的输入");
          expect(await desktopBuffer()).toBeNull();

          if (owner === "org.hetu.relationships") {
            const arrange = plugin.getByRole("button", {name: "自动排列", exact: true});
            const revision = (value: number) => plugin.getByText("修订 " + value, {exact: true});
            await plugin.getByRole("button", {name: "重新读取", exact: true}).press("Enter");
            await expect(revision(3)).toBeVisible();
            await expect(arrange).toBeEnabled();
            arrangeFault = "before";
            await arrange.press("Enter");
            await expect(plugin.getByRole("status")).toContainText("排列请求未送达");
            const firstAttempt = await desktopBuffer() as {input: {operation_key: string; baseline: unknown}};
            expect(firstAttempt.input.baseline).toEqual({revision: 3, sha256: later.sha256});
            await closePlugin();

            const newer = invoke("hetu.extensions.objects.save", {
              object_id: later.object.object_id, kind: later.object.kind, schema_version: later.object.schema_version,
              content: {...later.object.content, nodes: [...later.object.content.nodes, {id: "concurrent", label: "新人物", x: 19, y: 29}]},
              title: later.object.title, expected_revision: 3, expected_sha256: later.sha256, operation_key: "concurrent-arrange-update",
            });
            expect(newer.object.revision).toBe(4);
            arrangeFault = undefined;
            await openPlugin();
            await expect(recover).toBeEnabled();
            await recover.press("Enter");
            await expect(plugin.getByRole("status")).toContainText("关系图已更新");
            await expect(revision(4)).toBeVisible();
            await expect(recover).toHaveCount(0);
            expect(await desktopBuffer()).toBeNull();
            expect(invoke("hetu.extensions.objects.get", {object_id: newer.object.object_id})).toEqual(newer);

            arrangeFault = "after";
            await arrange.press("Enter");
            await expect(plugin.getByRole("status")).toContainText("排列回执未送达");
            const secondAttempt = await desktopBuffer() as typeof firstAttempt;
            expect(secondAttempt.input.baseline).toEqual({revision: 4, sha256: newer.sha256});
            expect(secondAttempt.input.operation_key).not.toBe(firstAttempt.input.operation_key);
            const arranged = invoke("hetu.extensions.operations.get", {operation_key: secondAttempt.input.operation_key});
            expect(arranged.object.revision).toBe(5);
            expect(arranged.object.content.nodes.at(-1)).toMatchObject({id: "concurrent", x: 630, y: 110});
            await closePlugin();

            arrangeFault = undefined;
            await openPlugin();
            await expect(recover).toBeEnabled();
            await recover.press("Enter");
            await expect(plugin.getByRole("status")).toHaveText("已重新排列并保存。");
            await expect(revision(5)).toBeVisible();
            expect(await desktopBuffer()).toBeNull();
            expect(arrangeExecutions).toBe(2);
          }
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
