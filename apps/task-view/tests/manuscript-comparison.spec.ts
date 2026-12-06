import {spawnSync} from "node:child_process";
import {mkdir, mkdtemp, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {expect, test, type Locator} from "@playwright/test";
import {AppServer} from "../../desktop/src/main/rpc.ts";
import {fixtureBinary, machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {documentAction, navigate} from "../../desktop/tests/navigation.ts";
import {openWorkbenchHost, requireDesktopWorkbench} from "./workbench-host.ts";

function paragraphOffset(scroll: Locator, paragraph: string) {
  return scroll.evaluate((element, text) => {
    const passage = [...element.querySelectorAll("article .manuscript-line")].find(node => node.textContent === text);
    if (!passage) throw new Error("正文段落未找到");
    return passage.getBoundingClientRect().top - element.getBoundingClientRect().top;
  }, paragraph);
}

async function scrollToParagraph(scroll: Locator, paragraph: string) {
  const offset = await paragraphOffset(scroll, paragraph);
  await scroll.evaluate((element, offset) => {element.scrollTop += offset - 12;}, offset);
  await expect.poll(() => paragraphOffset(scroll, paragraph)).toBeCloseTo(12, 0);
}

for (const surface of ["stdio", "codex", "desktop"] as const) {
  test(`${surface} 窄窗全文比较切换前后稿时保留对应段落`, async ({page}, info) => {
    requireDesktopWorkbench(surface);
    test.skip(surface === "codex" && !process.env.HETU_ACCEPT_CODEX_BINARY, "需指定官方 Codex CLI。");
    test.setTimeout(90_000);
    const directory = await mkdtemp(path.join(tmpdir(), "hetu-comparison-anchor-"));
    const workspace = path.join(directory, "work");
    const profile = path.join(directory, "profile");
    const collaboration = path.join(directory, "collaboration");
    await mkdir(profile);
    const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
    expect(fixture.status, fixture.stderr).toBe(0);
    const refs = JSON.parse(fixture.stdout);
    const documentId = refs.document.document.document_id;
    const paragraphs = Array.from({length: 48}, (_, index) => `第 ${index + 1} 段。江岚在海岸等待归来的船。`.repeat(3));
    const before = paragraphs.join("\r\n\r\n");
    const insertion = Array.from({length: 6}, (_, index) => `港口来信 ${index + 1}。船员卸下潮湿的木箱。`.repeat(5));
    const after = [...paragraphs.slice(0, 24), ...insertion, ...paragraphs.slice(24)].join("\r\n\r\n");
    const author = await AppServer.open(machineBinary("hetu-app-server"), workspace);
    const request = (action: string, input: unknown) => author.request("workspace/request", {action, input, contract_revision: "1"});
    let host: Awaited<ReturnType<typeof openWorkbenchHost>> | undefined;
    try {
      const original = await request("hetu.documents.save", {document_id: documentId, base_revision_id: refs.document.revision.revision_id, source_format: "markdown", content: before, operation_key: "anchor-before"});
      expect(original.status, original.error?.message).toBe("succeeded");
      const current = await request("hetu.documents.save", {document_id: documentId, base_revision_id: original.data.revision.revision_id, source_format: "markdown", content: after, operation_key: "anchor-after"});
      expect(current.status, current.error?.message).toBe("succeeded");
      await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [{path: workspace, workspace_id: refs.novel.workspace_id, works: [{work_ref: refs.novel, title: "默认小说"}]}]}));
      host = await openWorkbenchHost(surface, page, {...process.env, HETU_DESKTOP_PROFILE: profile,
        HETU_PLUGIN_STATE_DIR: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "settings"),
        HETU_COLLABORATION_DIR: collaboration});
      await host.page.setViewportSize({width: 1280, height: 900});
      const view = host.view;
      await view.getByRole("button", {name: "打开作品 默认小说", exact: true}).click();
      await navigate(view, "小说");
      await documentAction(view, "比较修订与定稿");
      await view.getByRole("combobox", {name: "比较修订", exact: true}).selectOption(original.data.revision.revision_id);
      const dialog = view.locator("dialog.revision-comparison");
      const comparison = dialog.getByRole("region", {name: "正文比较", exact: true});
      await comparison.getByRole("button", {name: "全部正文", exact: true}).click();
      const left = comparison.locator('[data-side="before"] .manuscript-reading-scroll');
      const right = comparison.locator('[data-side="after"] .manuscript-reading-scroll');
      const side = comparison.getByRole("group", {name: "全文显示", exact: true});
      const currentText = side.getByRole("button", {name: "当前内容", exact: true});
      const historicalText = side.getByRole("button", {name: "历史修订", exact: true});
      const sync = comparison.getByRole("checkbox", {name: "同步滚动", exact: true});
      await expect(sync).toBeChecked();
      await expect(dialog).toHaveCSS("width", "1216px");
      await scrollToParagraph(left, paragraphs[31]);
      await expect.poll(() => paragraphOffset(right, paragraphs[31])).toBeCloseTo(12, 0);
      const narrowWidth = surface === "desktop" ? 700 : 320;
      await host.page.setViewportSize({width: narrowWidth, height: 900});
      if (surface !== "desktop") {
        await host.page.evaluate(() => window.harness.context({theme: "dark"}));
        await expect(view.locator("html")).toHaveAttribute("data-effective-appearance", "dark");
      }
      const bounds = await dialog.evaluate(node => {
        const rect = node.getBoundingClientRect();
        return {left: rect.left, right: window.innerWidth - rect.right, height: rect.height};
      });
      expect(bounds).toEqual({left: 8, right: 8, height: 876});
      await expect(right).toBeHidden();
      await scrollToParagraph(left, paragraphs[31]);
      await currentText.press("Enter");
      await expect(left).toBeHidden();
      await expect(currentText).toBeFocused();
      await expect.poll(() => paragraphOffset(right, paragraphs[31])).toBeCloseTo(12, 0);
      await scrollToParagraph(right, paragraphs[35]);
      await historicalText.click();
      await expect(right).toBeHidden();
      await expect.poll(() => paragraphOffset(left, paragraphs[35])).toBeCloseTo(12, 0);
      expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
      expect(await left.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
      await host.page.screenshot({path: info.outputPath("comparison-narrow.png")});

      await host.page.setViewportSize({width: 1280, height: 900});
      await sync.uncheck();
      const historicalReading = comparison.getByRole("region", {name: "历史修订", exact: true});
      const currentReading = comparison.getByRole("region", {name: "当前内容", exact: true});
      await historicalReading.getByRole("button", {name: "正文查找", exact: true}).click();
      await historicalReading.getByRole("textbox", {name: "搜索正文内容", exact: true}).fill("第 8 段");
      await currentReading.getByRole("button", {name: "正文查找", exact: true}).click();
      await currentReading.getByRole("textbox", {name: "搜索正文内容", exact: true}).fill("港口来信 6");
      await expect(historicalReading).toContainText("1 / 3 处");
      await expect(currentReading).toContainText("1 / 5 处");
      await historicalReading.getByRole("button", {name: "关闭正文搜索", exact: true}).click();
      await expect(currentReading).toContainText("1 / 5 处");
      await currentReading.getByRole("button", {name: "关闭正文搜索", exact: true}).click();
      await host.page.setViewportSize({width: narrowWidth, height: 900});
      await scrollToParagraph(left, paragraphs[20]);
      await currentText.click();
      await scrollToParagraph(right, paragraphs[29]);
      await historicalText.click();
      await expect.poll(() => paragraphOffset(left, paragraphs[20])).toBeCloseTo(12, 0);
      await currentText.click();
      await expect.poll(() => paragraphOffset(right, paragraphs[29])).toBeCloseTo(12, 0);
      const saved = await request("hetu.documents.get", {document_id: documentId});
      expect(saved.data.revision).toEqual(current.data.revision);
      expect(saved.data.content).toBe(after);
    } finally {
      try {await host?.close();} finally {await author.close();}
    }
  });
}

for (const surface of ["stdio", "codex", "desktop"] as const) {
  test(`${surface} 超长全文保留两稿排版、查找和段落对齐`, async ({page}, info) => {
    requireDesktopWorkbench(surface);
    test.skip(surface === "codex" && !process.env.HETU_ACCEPT_CODEX_BINARY, "需指定官方 Codex CLI。");
    test.setTimeout(180_000);
    const directory = await mkdtemp(path.join(tmpdir(), "hetu-comparison-long-"));
    const workspace = path.join(directory, "work");
    const profile = path.join(directory, "profile");
    const collaboration = path.join(directory, "collaboration");
    await mkdir(profile);
    const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
    expect(fixture.status, fixture.stderr).toBe(0);
    const refs = JSON.parse(fixture.stdout);
    const documentId = refs.document.document.document_id;
    const paragraphs = Array.from({length: 2400}, (_, index) =>
      `段落第 ${index + 1} 页。${"江岚在海岸等待归来的船。".repeat(10)}`);
    paragraphs[2349] += " **宴会手稿**";
    const before = paragraphs.join("\r\n\r\n");
    const after = [...paragraphs.slice(0, 900), "**一封岸边来信** 🌿", ...paragraphs.slice(900), "港口密信到此结束。"].join("\r\n\r\n");
    expect(before.length + after.length).toBeGreaterThan(512 * 1024);
    const author = await AppServer.open(machineBinary("hetu-app-server"), workspace);
    const request = (action: string, input: unknown) => author.request("workspace/request", {action, input, contract_revision: "1"});
    const save = async (revision: string, content: string, key: string) => {
      const result = await request("hetu.documents.save", {document_id: documentId, base_revision_id: revision,
        source_format: "markdown", content, operation_key: key});
      expect(result.status, result.error?.message).toBe("succeeded");
      return result.data.revision;
    };
    let host: Awaited<ReturnType<typeof openWorkbenchHost>> | undefined;
    try {
      const previous = await save(refs.document.revision.revision_id, before, "long-comparison-before");
      const current = await save(previous.revision_id, after, "long-comparison-after");
      await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [{path: workspace,
        workspace_id: refs.novel.workspace_id, works: [{work_ref: refs.novel, title: "默认小说"}]}]}));
      host = await openWorkbenchHost(surface, page, {...process.env, HETU_DESKTOP_PROFILE: profile,
        HETU_PLUGIN_STATE_DIR: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "settings"), HETU_COLLABORATION_DIR: collaboration});
      await host.page.setViewportSize({width: 1280, height: 900});
      const view = host.view;
      await view.getByRole("button", {name: "打开作品 默认小说", exact: true}).click();
      await navigate(view, "小说");
      await documentAction(view, "比较修订与定稿");
      await view.getByRole("combobox", {name: "比较修订", exact: true}).selectOption(previous.revision_id);
      const comparison = view.getByRole("region", {name: "正文比较", exact: true});
      await expect(comparison.locator('.comparison-pair[data-change="insert"] .manuscript-strong').first()).toHaveText("一封岸边来信");
      await comparison.getByRole("button", {name: "全部正文", exact: true}).click();
      const history = comparison.getByRole("region", {name: "历史修订", exact: true});
      const present = comparison.getByRole("region", {name: "当前内容", exact: true});
      const left = history.locator(".manuscript-reading-scroll");
      const right = present.locator(".manuscript-reading-scroll");
      const anchor = paragraphs[2149];
      const sync = comparison.getByRole("checkbox", {name: "同步滚动", exact: true});
      await expect(sync).toBeChecked();
      await expect(history.locator(".manuscript-strong").last()).toHaveText("宴会手稿");
      await expect(present.locator(".manuscript-strong").last()).toHaveText("宴会手稿");
      await scrollToParagraph(left, anchor);
      await expect.poll(() => paragraphOffset(right, anchor)).toBeCloseTo(12, 0);

      await sync.uncheck();
      for (const [pane, query] of [[history, "宴会手稿"], [present, "港口密信到此结束"]] as const) {
        await pane.getByRole("button", {name: "正文查找", exact: true}).click();
        await pane.getByRole("textbox", {name: "搜索正文内容", exact: true}).fill(query);
        await expect(pane.locator(".manuscript-search")).toContainText("1 / 1 处");
      }
      await history.getByRole("button", {name: "关闭正文搜索", exact: true}).click();
      await expect(present.locator(".manuscript-search")).toContainText("1 / 1 处");
      await present.getByRole("button", {name: "关闭正文搜索", exact: true}).click();
      await sync.check();

      await host.page.setViewportSize({width: surface === "desktop" ? 700 : 320, height: 900});
      await expect(right).toBeHidden();
      await expect(sync).toBeVisible();
      await scrollToParagraph(left, anchor);
      await comparison.getByRole("button", {name: "当前内容", exact: true}).press("Enter");
      await expect(left).toBeHidden();
      await expect.poll(() => paragraphOffset(right, anchor)).toBeCloseTo(12, 0);
      expect(await comparison.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
      await host.page.screenshot({path: info.outputPath("long-comparison-narrow.png")});
      await sync.uncheck();
      await scrollToParagraph(right, paragraphs[2199]);
      await comparison.getByRole("button", {name: "历史修订", exact: true}).press("Enter");
      await expect.poll(() => paragraphOffset(left, anchor)).toBeCloseTo(12, 0);

      const original = await request("hetu.documents.get", {document_id: documentId, revision_id: previous.revision_id});
      expect(original.data.content).toBe(before);
      const saved = await request("hetu.documents.get", {document_id: documentId});
      expect(saved.data.revision).toEqual(current);
      expect(saved.data.content).toBe(after);
    } finally {
      try {await host?.close();} finally {await author.close();}
    }
  });
}
