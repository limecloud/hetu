import {expect, type FrameLocator, type Page} from "@playwright/test";
import {mkdir, mkdtemp, writeFile} from "node:fs/promises";
import {cpus, release, tmpdir, totalmem} from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {AppServer} from "../src/main/rpc.ts";
import {fixtureBinary, machineBinary} from "./acceptance-paths.ts";
import {documentAction, navigate} from "./navigation.ts";
import {manuscriptFormat, manuscriptVisibleText} from "../../../packages/workbench-ui/src/manuscript-format.ts";

export async function prepareEditorPerformance() {
  const directory = await mkdtemp(path.join(tmpdir(), "hetu-editor-performance-"));
  const workspace = path.join(directory, "work");
  const profile = path.join(directory, "profile");
  const collaboration = path.join(directory, "collaboration");
  await mkdir(profile);
  const made = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(made.status, made.error?.message ?? made.stderr).toBe(0);
  const refs = JSON.parse(made.stdout);
  const documentId = refs.document.document.document_id;
  const paragraph = "江岚把旧日记放回书袋沿着海岸寻找灯塔每一封信都有自己的来处".repeat(4).slice(0, 100);
  const source = Array.from({length: 1000}, () => paragraph).join("\n\n");
  expect((source.match(/\p{Script=Han}/gu) ?? []).length).toBe(100000);
  const core = await AppServer.open(machineBinary("hetu-app-server"), workspace);
  try {
    const saved = await core.request("workspace/request", {action: "hetu.documents.save", input: {
      document_id: documentId, base_revision_id: refs.document.revision.revision_id,
      source_format: "markdown", content: source, operation_key: "performance-source",
    }, contract_revision: "1"});
    expect(saved.status).toBe("succeeded");
  } finally {
    await core.close();
  }
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [{
    path: workspace, workspace_id: refs.novel.workspace_id,
    works: [{work_ref: refs.novel, title: "默认小说"}],
  }]}));
  return {documentId, source, workspace, profile, collaboration};
}

export async function measureEditorInput(page: Page, view: Page | FrameLocator, source: string) {
  const viewport = {width: 1440, height: 940};
  await page.setViewportSize(viewport);
  const start = performance.now();
  await view.getByRole("button", {name: "打开作品 默认小说", exact: true}).click();
  await navigate(view, "小说");
  const editor = view.getByRole("textbox", {name: "文稿编辑", exact: true});
  await expect(editor).toBeVisible({timeout: 30_000});
  const openedMs = performance.now() - start;
  await view.locator("#root").evaluate(async () => {
    const preferences = await window.hetuDesktop.settings("preferences");
    await window.hetuDesktop.settings("update", {expected_revision: preferences.revision, patch: {autosave: false}});
  });
  await documentAction(view, "编辑");
  await editor.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
  const samplesPerGroup = 35;
  const notifySample = "hetuEditorInputSample";
  const resolveSamples: ((elapsed: number) => void)[] = [];
  const timings = Array.from({length: 3 * samplesPerGroup}, () => new Promise<number>(resolve => {
    resolveSamples.push(resolve);
  }));
  await page.exposeFunction(notifySample, (index: number, elapsed: number) => resolveSamples[index]?.(elapsed));
  // 由浏览器在两帧结束后报告样本，测量期间无需发出额外调试请求。
  await editor.evaluate((node, callback) => {
    let next = 0;
    node.addEventListener("beforeinput", () => {
      const index = next++;
      const started = performance.now();
      const report = (window as unknown as Record<string, (index: number, elapsed: number) => void>)[callback];
      requestAnimationFrame(() => requestAnimationFrame(() => report(index, performance.now() - started)));
    });
  }, notifySample);
  const warmup = 5;
  const sampleInput = async (group: number) => {
    const samples: number[] = [];
    for (let index = 0; index < samplesPerGroup; index++) {
      await page.keyboard.insertText("续");
      samples.push(await timings[group * samplesPerGroup + index]);
    }
    const sorted = samples.slice(warmup).sort((left, right) => left - right);
    const percentile = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1];
    return {samples_ms: samples, p50_ms: percentile(0.5), p95_ms: percentile(0.95)};
  };
  const plain = await sampleInput(0);
  await editor.press("ControlOrMeta+b");
  const bold = await sampleInput(1);
  await view.locator('summary[aria-label="文字操作"]').click();
  const panel = view.locator(".editor-command-menu");
  await panel.getByRole("button", {name: "红色", exact: true}).click();
  await panel.getByRole("button", {name: "等宽字体", exact: true}).click();
  await editor.press("Escape");
  await editor.focus();
  const styled = await sampleInput(2);
  return {
    platform: process.platform, os_release: release(), arch: process.arch, cpu: cpus()[0]?.model,
    logical_cpus: cpus().length, memory_bytes: totalmem(), viewport, han_characters: 100000,
    source_utf8_bytes: Buffer.byteLength(source), paragraphs: 1000, opened_ms: openedMs,
    warmup_samples: warmup, plain, bold, styled, rendered_lines: await view.locator(".cm-line").count(),
    method: "Chromium 文本输入，计时起点为 beforeinput，终点为第二次 requestAnimationFrame",
  };
}

export function assertEditorLatency(metrics: Awaited<ReturnType<typeof measureEditorInput>>) {
  // 验收矩阵的基准要求至少 16 GiB 内存。更小的 Runner 仍采样并验证保存回读。
  if (metrics.memory_bytes < 16 * 1024 ** 3) {
    console.log(JSON.stringify({
      memory_bytes: metrics.memory_bytes,
      baseline_memory_bytes: 16 * 1024 ** 3,
      p95_ms: {plain: metrics.plain.p95_ms, bold: metrics.bold.p95_ms, styled: metrics.styled.p95_ms},
    }));
    return;
  }
  for (const group of ["plain", "bold", "styled"] as const) {
    expect(metrics[group].p95_ms, group).toBeLessThanOrEqual(100);
  }
}

export async function assertEditorSaved(
  view: Page | FrameLocator, documentId: string, source: string, readCopied: () => string | Promise<string>,
) {
  await documentAction(view, "复制原稿");
  await expect(view.locator(".notice")).toContainText("已复制完整原稿", {timeout: 15_000});
  const draft = await readCopied();
  expect(draft.startsWith(source + "续".repeat(35))).toBe(true);
  expect(manuscriptVisibleText(draft)).toBe(source + "续".repeat(105));
  const colored = manuscriptFormat(draft).lines.flatMap(line => line.runs)
    .filter(run => run.attributes?.color === "red" && run.attributes.font === "mono");
  expect(colored.map(run => draft.slice(run.from, run.to)).join("")).toBe("续".repeat(35));
  await view.getByRole("button", {name: "保存修订", exact: true}).click();
  await expect(view.locator(".notice")).toContainText("已保存新修订");
  const saved = await view.locator("#root").evaluate(async (_, id) =>
    (await window.hetuDesktop.read("hetu.documents.get", {document_id: id})).data.content, documentId);
  expect(saved).toBe(draft);
}
