import {createHash} from "node:crypto";
import {readFile, writeFile} from "node:fs/promises";
import {cpus, release, totalmem} from "node:os";
import path from "node:path";
import {expect, test, type Locator} from "@playwright/test";
import {AppServer} from "../../desktop/src/main/rpc.ts";
import {machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {prepareEditorPerformance} from "../../desktop/tests/editor-performance-workbench.ts";
import {documentAction, navigate} from "../../desktop/tests/navigation.ts";
import {openWorkbenchHost} from "./workbench-host.ts";

// 快照会序列化两版全文的 DOM，性能采样期间关闭 Playwright 跟踪。
test.use({trace: "off", launchOptions: {executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH, args: ["--enable-precise-memory-info"]}});

type InteractionSample = {
  action: string;
  elapsed_ms: number;
  long_tasks_ms: number[] | null;
  heap_before_bytes: number | null;
  heap_after_bytes: number | null;
};

function readBrowserSample(root: Locator, start?: number, end?: number) {
  return root.evaluate(async (_node, {start, end}) => {
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const now = performance.now();
    const memory = (performance as Performance & {memory?: {usedJSHeapSize: number}}).memory;
    if (start === undefined || !PerformanceObserver.supportedEntryTypes.includes("longtask"))
      return {now, heap_bytes: memory?.usedJSHeapSize ?? null, long_tasks_ms: null};
    const longTasks: number[] = [];
    const collect = (entries: PerformanceEntry[]) => {
      for (const entry of entries) {
        if (entry.startTime < (end ?? now) && entry.startTime + entry.duration > start) longTasks.push(entry.duration);
      }
    };
    const observer = new PerformanceObserver(list => collect(list.getEntries()));
    observer.observe({type: "longtask", buffered: true});
    collect(observer.takeRecords());
    observer.disconnect();
    return {now, heap_bytes: memory?.usedJSHeapSize ?? null, long_tasks_ms: longTasks};
  }, {start, end});
}

test("长文排版、意见、滚动、查找和比较的性能基线", async ({page}, info) => {
  test.setTimeout(120_000);
  const {documentId, source, workspace, profile, collaboration} = await prepareEditorPerformance();
  const core = await AppServer.open(machineBinary("hetu-app-server"), workspace);
  const request = (action: string, input: unknown) => core.request("workspace/request", {action, input, contract_revision: "1"});
  let host: Awaited<ReturnType<typeof openWorkbenchHost>> | undefined;
  try {
    const original = await request("hetu.documents.get", {document_id: documentId});
    expect(original.status).toBe("succeeded");
    const passage = "末页归航线";
    const revised = source.slice(0, -passage.length) + passage;
    const current = await request("hetu.documents.save", {
      document_id: documentId, base_revision_id: original.data.revision.revision_id,
      source_format: "markdown", content: revised, operation_key: "reading-performance-revision",
    });
    expect(current.status).toBe("succeeded");
    const viewport = {width: 1440, height: 940};
    await page.setViewportSize(viewport);
    host = await openWorkbenchHost("stdio", page, {...process.env, HETU_DESKTOP_PROFILE: profile,
      HETU_PLUGIN_STATE_DIR: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "settings"),
      HETU_COLLABORATION_DIR: collaboration});
    const view = host.view;
    const root = view.locator("#root");
    const samples: InteractionSample[] = [];
    async function measure(action: string, run: () => Promise<void>) {
      const before = await readBrowserSample(root);
      await run();
      const after = await readBrowserSample(root, before.now);
      samples.push({action, elapsed_ms: after.now - before.now, long_tasks_ms: after.long_tasks_ms,
        heap_before_bytes: before.heap_bytes, heap_after_bytes: after.heap_bytes});
    }
    await view.getByRole("button", {name: "打开作品 默认小说", exact: true}).click();
    await navigate(view, "小说");
    await documentAction(view, "阅读");
    const body = view.locator(".manuscript-paper .novel-reader");
    await expect(body).toBeVisible();
    const fontSize = () => body.evaluate(node => parseFloat(getComputedStyle(node).fontSize));
    const previousSize = await fontSize();
    const typography = view.locator('summary[aria-label="阅读排版"]');
    await typography.click();
    const larger = view.getByRole("button", {name: "增大文字大小", exact: true});
    await measure("排版切换", async () => {
      await larger.press("Enter");
      await expect.poll(fontSize).toBe(previousSize + 1);
      await expect(larger).toBeEnabled();
    });
    await typography.click();

    const scroll = view.getByLabel("正文滚动区", {exact: true});
    await scroll.hover();
    await measure("连续滚动", async () => {
      for (let step = 0; step < 12; step++) await page.mouse.wheel(0, 600);
      await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBeGreaterThanOrEqual(7200);
    });
    await view.getByRole("button", {name: "搜索正文", exact: true}).click();
    await measure("查找篇末", async () => {
      await view.getByRole("textbox", {name: "搜索正文内容", exact: true}).fill(passage);
      await expect(view.getByRole("region", {name: "正文查找", exact: true})).toContainText("1 / 1 处");
    });
    await view.getByRole("button", {name: "关闭正文搜索", exact: true}).click();

    await documentAction(view, "编辑");
    const editor = view.getByRole("textbox", {name: "文稿编辑", exact: true});
    await editor.press(process.platform === "darwin" ? "Meta+ArrowUp" : "Control+Home");
    await editor.press("Shift+ArrowRight");
    await editor.press("Shift+ArrowRight");
    await view.getByRole("button", {name: "添加批注", exact: true}).click();
    const opinion = "复核首段的出场顺序。";
    await view.getByRole("textbox", {name: "原文批注意见", exact: true}).fill(opinion);
    await view.getByRole("button", {name: "保存批注", exact: true}).click();
    const marker = view.getByRole("button", {name: "查看原文批注 1", exact: true});
    await expect(marker).toBeVisible();
    await measure("打开意见浮标", async () => {
      await marker.click();
      await expect(view.getByRole("dialog", {name: "原文批注", exact: true})).toContainText(opinion);
    });
    await view.getByRole("button", {name: "关闭批注", exact: true}).click();

    await documentAction(view, "比较修订与定稿");
    const comparison = view.locator("dialog.revision-comparison").getByRole("region", {name: "正文比较", exact: true});
    await measure("打开修订比较", async () => {
      await view.getByRole("combobox", {name: "比较修订", exact: true}).selectOption(original.data.revision.revision_id);
      await expect(comparison.getByRole("status")).toContainText("1 组改动");
    });
    const fullText = comparison.getByRole("button", {name: "全部正文", exact: true});
    await fullText.evaluate(button => {
      const comparison = button.closest(".manuscript-comparison")!;
      button.addEventListener("click", () => {
        performance.mark("comparison-click");
        const observer = new MutationObserver(() => {
          if (comparison.querySelectorAll(".comparison-full article").length !== 2) return;
          observer.disconnect();
          requestAnimationFrame(() => requestAnimationFrame(() => performance.mark("comparison-rendered")));
        });
        observer.observe(comparison, {childList: true, subtree: true});
      }, {once: true, capture: true});
    });
    const profiler = process.env.HETU_PROFILE_READING ? await page.context().newCDPSession(page) : undefined;
    try {
      await profiler?.send("Profiler.enable");
      await profiler?.send("Profiler.start");
      await measure("展开两版全文", async () => {
        await fullText.click();
        await expect(comparison.locator(".comparison-full article")).toHaveCount(2);
        await expect(comparison.locator('[data-side="after"] .manuscript-line').last()).toContainText(passage);
      });
    } finally {
      if (profiler) {
        try {
          const {profile} = await profiler.send("Profiler.stop");
          await writeFile(info.outputPath("full-comparison.cpuprofile"), JSON.stringify(profile));
        } finally {
          await profiler.detach();
        }
      }
    }
    const fullTextTimings = await root.evaluate(() => {
      const start = performance.getEntriesByName("comparison-click")[0];
      const end = performance.getEntriesByName("comparison-rendered")[0];
      return {start: start.startTime, end: end.startTime};
    });
    const fullTextRender = await readBrowserSample(root, fullTextTimings.start, fullTextTimings.end);
    const saved = await request("hetu.documents.get", {document_id: documentId});
    expect(saved.data.revision).toEqual(current.data.revision);
    expect(saved.data.content).toBe(revised);
    const result = JSON.stringify({platform: process.platform, arch: process.arch, os_release: release(),
      cpu: cpus()[0]?.model, memory_bytes: totalmem(), viewport, browser: page.context().browser()?.version(),
      han_characters: 100_000, surface: "MCP App over stdio",
      elapsed_method: "浏览器帧内时钟，从操作前到断言满足后第二帧，含测试驱动等待",
      memory_method: "Chromium JavaScript 堆估计值，记录操作前后",
      comparison_render: {elapsed_ms: fullTextTimings.end - fullTextTimings.start, long_tasks_ms: fullTextRender.long_tasks_ms},
      mcp_binary_sha256: createHash("sha256").update(await readFile(machineBinary("hetu-mcp"))).digest("hex"), samples,
    }, null, 2);
    await writeFile(info.outputPath("reading-performance.json"), result);
    await info.attach("reading-performance", {contentType: "application/json", body: result});
  } finally {
    try {await host?.close();} finally {await core.close();}
  }
});
