import {createHash} from "node:crypto";
import {mkdtemp, readFile, writeFile} from "node:fs/promises";
import {cpus, release, totalmem} from "node:os";
import path from "node:path";
import {expect, test} from "@playwright/test";
import {machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {documentAction, openDirectory} from "../../desktop/tests/navigation.ts";
import {openWorkbenchHost} from "./workbench-host.ts";

test("MCP 工作台千章首屏、末章与查询取消", async ({page}, info) => {
  const fixturePath = process.env.HETU_SCALE_FIXTURE;
  test.skip(!fixturePath, "需要通过 Core 生成的固定千章样本");
  test.setTimeout(180_000);
  const fixture = JSON.parse(await readFile(fixturePath!, "utf8"));
  expect(fixture.chapters).toBe(1000);
  expect(fixture.documents).toHaveLength(fixture.chapters);
  expect((fixture.content.match(/\p{Script=Han}/gu) ?? []).length * fixture.chapters).toBe(10_000_000);
  const profile = await mkdtemp(path.join(path.dirname(fixture.profile), "mcp-cold-profile-"));
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [{
    path: fixture.workspace, workspace_id: fixture.work_ref.workspace_id,
    works: [{work_ref: fixture.work_ref, title: "默认小说"}],
  }]}));
  const viewport = {width: 1440, height: 960};
  await page.setViewportSize(viewport);
  const started = performance.now();
  const timings: {method: string; action?: string; offset_ms: number; elapsed_ms: number}[] = [];
  let countSearchReads = false;
  let searchReadCount = 0;
  let releaseSearch: (() => void) | undefined;
  let searchReplyReleased = false;
  const host = await openWorkbenchHost("stdio", page, {
    ...process.env, HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
    HETU_LOCAL_SETTINGS_DIR: path.join(profile, "settings"), HETU_COLLABORATION_DIR: fixture.collaboration,
  }, async (method, args, run) => {
    const start = performance.now();
    const action = typeof args[0] === "string" ? args[0] : undefined;
    const hold = countSearchReads && method === "read" && action === "hetu.documents.get" && ++searchReadCount === 1;
    try {
      const result = await run();
      if (hold) {
        await new Promise<void>(resolve => {releaseSearch = resolve;});
        searchReplyReleased = true;
      }
      return result;
    } finally {
      timings.push({method, action, offset_ms: start - started, elapsed_ms: performance.now() - start});
    }
  });
  const view = host.view;
  try {
    const open = view.getByRole("button", {name: "打开作品 默认小说", exact: true});
    await expect(open).toBeEnabled({timeout: 30_000});
    const paragraph = fixture.content.slice(0, 200);
    await view.locator("#root").evaluate((root, expected) => {
      const owner = root.ownerDocument;
      const observer = new MutationObserver(() => {
        const title = root.querySelector(".manuscript-title h1");
        const body = root.querySelector(".manuscript-paper");
        if (performance.getEntriesByName("scale-open").length && !performance.getEntriesByName("scale-ready").length &&
            title?.textContent === "第一章 雾港" && body?.checkVisibility() && body.textContent?.includes(expected)) {
          performance.mark("scale-ready");
          performance.measure("scale-open-to-content", "scale-open", "scale-ready");
        }
        const status = root.querySelector(".work-search-results [role=status]");
        if (performance.getEntriesByName("scale-cancel").length && status?.textContent?.includes("查询已取消")) {
          performance.measure("scale-cancel-to-status", "scale-cancel");
          observer.disconnect();
        }
      });
      observer.observe(root, {childList: true, subtree: true, characterData: true});
      owner.addEventListener("click", event => {
        const button = (event.target as Element).closest("button");
        if (button?.getAttribute("aria-label") === "打开作品 默认小说") performance.mark("scale-open");
        if (button?.textContent?.trim() === "取消查询") performance.mark("scale-cancel");
      }, {capture: true});
    }, paragraph);
    const libraryReady = performance.now();
    await open.click();
    await view.getByRole("button", {name: "打开章节目录", exact: true}).click({timeout: 30_000});
    const firstParagraph = view.getByText(paragraph, {exact: true}).first();
    await expect(view.locator(".manuscript-title h1")).toHaveText("第一章 雾港", {timeout: 30_000});
    await expect(firstParagraph).toBeVisible({timeout: 30_000});
    const firstReady = performance.now();
    await openDirectory(view);
    const directory = view.getByRole("navigation", {name: "文稿目录", exact: true});
    await expect(directory).toHaveAttribute("aria-busy", "false", {timeout: 30_000});
    await expect(directory.locator(".chapter-group button")).toHaveCount(1000);
    const lastChapter = "第1000章 海港来信";
    const last = directory.getByRole("button", {name: lastChapter, exact: true});
    const directoryReady = performance.now();
    await last.click();
    await expect(view.locator(".manuscript-title h1")).toHaveText(lastChapter);
    await expect(firstParagraph).toBeVisible();
    const lastReady = performance.now();
    const documentId = fixture.documents.at(-1);
    const readDocument = () => view.locator("#root").evaluate(async (_, id) => {
      const result = await window.hetuDesktop.read("hetu.documents.get", {document_id: id});
      if (result.status !== "succeeded") throw Error(JSON.stringify(result));
      return result.data;
    }, documentId);
    const original = await readDocument();
    expect(original.content).toBe(fixture.content);
    await view.locator("#root").evaluate(async () => {
      const preferences = await window.hetuDesktop.settings("preferences");
      await window.hetuDesktop.settings("update", {expected_revision: preferences.revision, patch: {autosave: false}});
    });
    await view.getByRole("button", {name: "搜索正文", exact: true}).click();
    const search = view.getByRole("region", {name: "正文查找", exact: true});
    await search.getByRole("textbox", {name: "搜索正文内容", exact: true}).fill("没有出现的航标标记");
    await search.locator("details.search-filter > summary").click();
    countSearchReads = true;
    await search.getByRole("menuitemradio", {name: "本作品已保存正文", exact: true}).click();
    await expect.poll(() => typeof releaseSearch).toBe("function");
    await documentAction(view, "编辑");
    const editor = view.getByRole("textbox", {name: "文稿编辑", exact: true});
    await editor.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
    await page.keyboard.insertText("规模验收输入");
    await expect(editor).toContainText("规模验收输入");
    const cancelStart = performance.now();
    await view.getByRole("button", {name: "取消查询", exact: true}).click();
    const results = view.getByRole("region", {name: "作品正文查询结果", exact: true});
    await expect(results).toContainText("查询已取消");
    const cancelledMs = performance.now() - cancelStart;
    releaseSearch?.();
    await expect.poll(() => searchReplyReleased).toBe(true);
    await editor.press("ControlOrMeta+z");
    await expect(editor).not.toContainText("规模验收输入");
    await expect(results).toContainText("查询已取消");
    await view.getByRole("button", {name: "关闭正文搜索", exact: true}).click();
    expect(searchReadCount).toBe(1);
    countSearchReads = false;
    const unchanged = await readDocument();
    expect(unchanged.revision.revision_id).toBe(original.revision.revision_id);
    expect(unchanged.content).toBe(fixture.content);
    const browserTimings = await view.locator("#root").evaluate(() => {
      const duration = (name: string) => performance.getEntriesByName(name).at(-1)?.duration;
      return {open: duration("scale-open-to-content"), cancel: duration("scale-cancel-to-status")};
    });
    const result = {
      platform: process.platform, os_release: release(), architecture: process.arch,
      cpu: cpus()[0]?.model, memory_bytes: totalmem(), viewport, chapters: fixture.chapters,
      han_characters: fixture.han_characters, browser: page.context().browser()?.version(),
      entry: "创作库打开作品 → 作品资料打开章节",
      mcp_binary_sha256: createHash("sha256").update(await readFile(machineBinary("hetu-mcp"))).digest("hex"),
      launch_to_library_ms: libraryReady - started, work_to_content_ms: browserTimings.open,
      driver_work_to_content_ms: firstReady - libraryReady,
      work_to_directory_ms: directoryReady - libraryReady, last_chapter_ms: lastReady - directoryReady,
      query_cancel_ms: browserTimings.cancel, driver_query_cancel_ms: cancelledMs,
      file_cache: "新 MCP 进程和工作台配置，沿用系统文件缓存",
    };
    const json = JSON.stringify(result, null, 2);
    await writeFile(info.outputPath("project-scale.json"), json);
    await info.attach("project-scale", {body: json, contentType: "application/json"});
    expect(result.work_to_content_ms).toBeLessThanOrEqual(5000);
    expect(result.query_cancel_ms).toBeLessThanOrEqual(1000);
  } finally {
    releaseSearch?.();
    await writeFile(info.outputPath("workbench-timings.json"), JSON.stringify(timings, null, 2));
    await host.close();
  }
});
