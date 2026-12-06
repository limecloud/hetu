import {test, expect} from "@playwright/test";
import {mkdtemp, mkdir, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {AppServer} from "../../desktop/src/main/rpc.ts";
import {fixtureBinary, machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {navigate} from "../../desktop/tests/navigation.ts";
import {openWorkbenchHost} from "./workbench-host.ts";

for (const {transport, width} of [
  {transport: "stdio", width: 320},
  {transport: "codex", width: 480},
] as const) {
  test(`${transport} ${width}px 附件按固定修订重试并返回文稿焦点`, async ({page}) => {
    test.skip(transport === "codex" && !process.env.HETU_ACCEPT_CODEX_BINARY, "需指定 Codex CLI");
    test.setTimeout(90000);
    const folder = await mkdtemp(path.join(tmpdir(), "hetu-attachment-focus-"));
    const workspace = path.join(folder, "work"), profile = path.join(folder, "profile"), collaboration = path.join(folder, "collaboration");
    const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
    expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
    const refs = JSON.parse(fixture.stdout);
    const title = "渡口参考资料", body = "本次验收的固定资料正文。";
    const core = await AppServer.open(machineBinary("hetu-app-server"), workspace);
    try {
      const result = await core.request("workspace/request", {action: "hetu.resources.create", contract_revision: "1", input: {
        work_ref: refs.novel, project_id: null, title, category: "research", body, tags: [], entity_refs: [], source_notes: "", operation_key: "attachment-focus",
      }});
      expect(result.status, JSON.stringify(result)).toBe("succeeded");
    } finally {
      await core.close();
    }
    await mkdir(profile);
    await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [
      {path: workspace, workspace_id: refs.novel.workspace_id, works: [{work_ref: refs.novel, title: "默认小说"}]},
    ]}));

    const reads: Array<{resource_id: string; revision: number}> = [];
    await page.setViewportSize({width, height: 820});
    const host = await openWorkbenchHost(transport, page, {
      HETU_DESKTOP_PROFILE: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "LocalSettings"),
      HETU_PLUGIN_STATE_DIR: profile, HETU_COLLABORATION_DIR: collaboration, HETU_PLUGIN_NODE: process.execPath,
      HETU_APP_SERVER: machineBinary("hetu-app-server"), HETU_CLI: machineBinary("hetu"),
    }, async (method, args, run) => {
      if (method === "resources" && args[0] === "get") {
        reads.push(args[1]);
        if (reads.length === 1) return {isError: true, content: [{type: "text", text: "附件读取中断"}]};
      }
      return run();
    });
    try {
      const view = host.view;
      await view.locator("#root").evaluate(async () => {
        const preferences = await window.hetuDesktop.settings("preferences");
        await window.hetuDesktop.settings("update", {expected_revision: preferences.revision, patch: {autosave: false}});
      });
      await view.getByRole("button", {name: "打开作品 默认小说", exact: true}).click();
      const navigationToggle = view.getByRole("button", {name: "项目导航", exact: true});
      await navigationToggle.press("Enter");
      await navigate(view, "小说");
      const editor = view.getByRole("textbox", {name: "文稿编辑", exact: true});
      const draftLine = "这是附带未保存稿的附件验收。";
      await editor.fill(Array.from({length: 80}, (_, index) => `${index + 1} ${draftLine}`).join("\n"));
      const saveState = view.locator(".mcp-document-bar .save-state");
      await expect(saveState).toHaveText("有未保存修改");
      const reader = view.locator(".manuscript-stage");
      await reader.evaluate(node => {node.scrollTop = 500;});
      const scroll = await reader.evaluate(node => node.scrollTop);
      expect(scroll).toBeGreaterThan(0);
      const sidebar = view.getByRole("complementary", {name: "项目导航", exact: true});
      await navigationToggle.press("Enter");
      await sidebar.getByRole("tab", {name: "附件", exact: true}).press("Enter");
      await sidebar.getByRole("button", {name: title, exact: true}).press("Enter");
      const detail = view.getByRole("region", {name: "附件资料详情", exact: true});
      const back = detail.getByRole("button", {name: "返回文稿", exact: true});
      await expect(back).toBeFocused();
      await expect(sidebar).toBeHidden();
      await expect(editor).toBeHidden();
      await expect(detail.getByRole("alert")).toContainText("附件读取中断");
      await detail.getByRole("button", {name: "重新读取资料", exact: true}).press("Enter");
      await expect(detail).toContainText(body);
      expect(reads).toHaveLength(2);
      expect(reads[0]).toMatchObject({resource_id: expect.any(String), revision: 1});
      expect(reads[1]).toEqual(reads[0]);
      await back.focus();
      await expect(back).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(detail).toHaveCount(0);
      await expect(reader).toBeFocused();
      await expect(editor).toBeVisible();
      await expect(editor).toContainText(draftLine);
      expect(await reader.evaluate(node => node.scrollTop)).toBe(scroll);
      await expect(saveState).toHaveText("有未保存修改");
    } finally {
      await host.close();
    }
  });
}
