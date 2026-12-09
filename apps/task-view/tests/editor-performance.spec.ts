import {createHash} from "node:crypto";
import {readFile, writeFile} from "node:fs/promises";
import path from "node:path";
import {expect, test} from "@playwright/test";
import {machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {assertEditorSaved, measureEditorInput, prepareEditorPerformance} from "../../desktop/tests/editor-performance-workbench.ts";
import {openWorkbenchHost} from "./workbench-host.ts";

// 失败时保留操作轨迹及原始延迟样本，测量期间关闭自动快照。
test.use({trace: {mode: "retain-on-failure", snapshots: false, screenshots: false}});

test("MCP 工作台十万汉字输入与保存回读", async ({page}, info) => {
  test.setTimeout(120_000);
  const {documentId, source, profile, collaboration} = await prepareEditorPerformance();
  const copied: string[] = [];
  const host = await openWorkbenchHost("stdio", page, {
    ...process.env, HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
    HETU_LOCAL_SETTINGS_DIR: path.join(profile, "settings"), HETU_COLLABORATION_DIR: collaboration,
  }, async (method, args, run) => {
    if (method !== "copy") return run();
    copied.push(args[0]);
    return {structuredContent: {value: null}};
  });
  try {
    const metrics = await measureEditorInput(page, host.view, source);
    const result = {
      ...metrics, surface: "MCP App over stdio", browser: page.context().browser()?.version(),
      file_cache: "操作系统文件缓存沿用当前状态",
      mcp_binary_sha256: createHash("sha256").update(await readFile(machineBinary("hetu-mcp"))).digest("hex"),
    };
    const json = JSON.stringify(result, null, 2);
    await info.attach("editor-input-performance", {contentType: "application/json", body: json});
    await writeFile(info.outputPath("editor-input-performance.json"), json);
    expect(metrics.plain.p95_ms).toBeLessThanOrEqual(100);
    expect(metrics.bold.p95_ms).toBeLessThanOrEqual(100);
    expect(metrics.styled.p95_ms).toBeLessThanOrEqual(100);
    await assertEditorSaved(host.view, documentId, source, () => {
      expect(copied).toHaveLength(1);
      return copied[0];
    });
  } finally {
    await host.close();
  }
});
