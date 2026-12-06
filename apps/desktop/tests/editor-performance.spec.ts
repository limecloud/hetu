import {test, expect, _electron as electron} from "@playwright/test";
import {writeFile} from "node:fs/promises";
import path from "node:path";
import {machineBinary} from "./acceptance-paths.ts";
import {closeApplication} from "./navigation.ts";
import {assertEditorSaved, measureEditorInput, prepareEditorPerformance} from "./editor-performance-workbench.ts";

test("十万汉字章真实输入到绘制p95及保存字节回读", async ({}, info) => {
  test.setTimeout(120_000);
  const {documentId, source, profile, collaboration} = await prepareEditorPerformance();
  const executable = process.env.HETU_PACKAGED_APP;
  const app = await electron.launch({
    ...(executable ? {executablePath: executable} : {args: [path.resolve("..", "desktop")]}),
    env: {...process.env, HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
      HETU_COLLABORATION_DIR: collaboration, HETU_APP_SERVER: executable ? undefined : machineBinary("hetu-app-server")},
  });
  try {
    const page = await app.firstWindow();
    const metrics = await measureEditorInput(page, page, source);
    const result = {
      ...metrics, surface: "desktop", build_mode: executable ? "packaged" : "development",
      samples_ms: metrics.plain.samples_ms, p95_ms: metrics.plain.p95_ms,
      formatted_samples_ms: metrics.bold.samples_ms, formatted_p95_ms: metrics.bold.p95_ms,
      styled_samples_ms: metrics.styled.samples_ms, styled_p95_ms: metrics.styled.p95_ms,
    };
    const json = JSON.stringify(result, null, 2);
    await info.attach("editor-input-performance", {contentType: "application/json", body: json});
    await writeFile(info.outputPath("editor-input-performance.json"), json);
    expect(metrics.plain.p95_ms).toBeLessThanOrEqual(100);
    expect(metrics.bold.p95_ms).toBeLessThanOrEqual(100);
    expect(metrics.styled.p95_ms).toBeLessThanOrEqual(100);
    await assertEditorSaved(page, documentId, source, () => app.evaluate(({clipboard}) => clipboard.readText()));
  } finally {
    await closeApplication(app);
  }
});
