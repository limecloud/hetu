import { expect, test, _electron as electron } from "@playwright/test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { spawnSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { AppServer } from "../src/main/rpc.ts";
import { fixtureBinary, machineBinary } from "./acceptance-paths.ts";
import { closeApplication, navigate } from "./navigation.ts";

test("独立桌面从视频带入镜头，打开跨集对照并从播放返回", async ({}, info) => {
  test.setTimeout(120_000);
  const root = info.outputPath("workspace");
  const workspace = path.join(root, "work");
  const profile = path.join(root, "profile");
  const collaboration = path.join(root, "collaboration");
  await mkdir(profile, { recursive: true });
  const seed = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], { encoding: "utf8" });
  expect(seed.status, seed.error?.message ?? seed.stderr).toBe(0);
  const { drama, video, first: mediaRef } = JSON.parse(seed.stdout);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({
    schema_version: 1,
    roots: [{ path: workspace, workspace_id: drama.workspace_id, works: [
      { work_ref: drama, title: "默认剧本" },
      { work_ref: video, title: "默认视频" },
    ] }],
  }));

  const author = await AppServer.open(machineBinary("hetu-app-server"), workspace);
  const client = new Client({ name: "desktop-change-impact", version: "1" });
  const checked = (result: any) => {
    expect(result?.status, JSON.stringify(result)).toBe("succeeded");
    return result.data;
  };
  const call = async (action: string, input: unknown) => checked(
    await author.request("workspace/request", { action, input, contract_revision: "1" }),
  );
  const tool = async (name: string, args: Record<string, unknown>) => checked(
    (await client.callTool({ name, arguments: args })).structuredContent,
  );
  try {
    const scriptInputs = [];
    const initial = await call("hetu.drama.projects.get", { project_id: drama.object_id });
    const first = await call("hetu.documents.get", { document_id: initial.episodes[0].episode.document_id });
    scriptInputs.push({
      kind: "document", document_id: first.document.document_id, revision_id: first.revision.revision_id,
    });
    for (const [title, content] of [
      ["门口对峙", "EXT. 渡口 - NIGHT\n\n江岚侧耳听。\n\n@江岚\n爸，你还敢回来？"],
      ["两半旧信", "EXT. 渡口 - NIGHT\n\n江岚把两半旧信拼到一起。"],
    ]) {
      const project = await call("hetu.drama.projects.get", { project_id: drama.object_id });
      const { document } = await call("hetu.drama.episodes.create", {
        project_ref: { project_id: drama.object_id, revision: project.project.revision, sha256: project.sha256 },
        title, language_tag: "zh-CN", operation_key: title,
      });
      const document_id = document.document_id;
      const { revision } = await call("hetu.documents.save", {
        document_id, base_revision_id: document.current_revision_id, source_format: "fountain",
        content, operation_key: title + "原稿",
      });
      scriptInputs.push({ kind: "document", document_id, revision_id: revision.revision_id });
    }
    const reveal = scriptInputs[2];
    const { scenes: [revealScene] } = await call("hetu.documents.scene_index", {
      work_ref: drama, document_id: reveal.document_id, revision_id: reveal.revision_id,
    });
    const { media: originalMedia } = await call("hetu.video.media.get", {
      work_ref: video, media_ref: mediaRef,
    });
    const { media_ref: scenePreview } = await call("hetu.video.media.save", {
      work_ref: video,
      video_episode_id: originalMedia.video_episode_id,
      asset_ref: originalMedia.asset_ref,
      title: "两半旧信分集预演",
      purpose: "previsualization",
      stream_index: originalMedia.stream_index,
      time_base: originalMedia.time_base,
      duration_ticks: originalMedia.duration_ticks,
      script_scene: { work_ref: drama, document_ref: revealScene.document_ref, range: revealScene.range },
      operation_key: "desktop-scene-preview",
    });
    const env = { ...process.env, HETU_DESKTOP_PROFILE: profile, HETU_COLLABORATION_DIR: collaboration,
      HETU_LOCAL_SETTINGS_DIR: path.join(profile, "settings"), HETU_PLUGIN_STATE_DIR: profile };
    const packaged = process.env.HETU_PACKAGED_APP;
    const app = await electron.launch({
      ...(packaged ? { executablePath: packaged, args: [] } : { args: [path.resolve(import.meta.dirname, "..")] }),
      env: { ...env, ...(!packaged ? { HETU_APP_SERVER: machineBinary("hetu-app-server"),
        HETU_CLI: machineBinary("hetu"), HETU_MCP: machineBinary("hetu-mcp"), HETU_PLUGIN_NODE: process.execPath } : {}) },
    });
    try {
      const page = await app.firstWindow();
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.emulateMedia({ colorScheme: "light" });
      await page.getByRole("button", { name: "打开作品 默认视频", exact: true }).click();
      await navigate(page, "视频");
      const versions = page.getByRole("combobox", { name: "视频成果版本" });
      await versions.selectOption(scenePreview.media_id);
      const scriptSource = page.locator("summary").filter({ hasText: /^剧本出处$/ });
      await scriptSource.press("Enter");
      const fixedScene = page.getByRole("article", { name: "固定场次原文", exact: true });
      await expect(fixedScene.getByRole("heading", { name: "EXT. 渡口 - NIGHT", exact: true })).toBeVisible();
      await expect(fixedScene).toContainText("江岚把两半旧信拼到一起。");
      await page.screenshot({ path: info.outputPath("scene-preview-light.png") });
      await versions.selectOption(mediaRef.media_id);
      await expect(scriptSource).toHaveCount(0);
      await page.getByText("用于剧本改动比较", { exact: true }).click();
      await page.getByRole("spinbutton", { name: "比较片段开始秒数" }).fill("0.75");
      await page.getByRole("spinbutton", { name: "比较片段结束秒数" }).fill("1.25");
      await page.getByRole("button", { name: "选定片段", exact: true }).click();
      await page.getByRole("button", { name: "返回创作库", exact: true }).filter({ visible: true }).click();
      await page.getByRole("button", { name: "打开作品 默认剧本", exact: true }).click();
      await navigate(page, "剧本");
      await expect(page.getByRole("article", { name: "分集剧本", exact: true })).toBeVisible();
      await page.locator('summary[aria-label="外部 Agent 写作工具"]').click();
      await page.getByRole("menuitem", { name: /^比较改动影响/ }).click();
      const request = page.getByRole("dialog", { name: "比较改动影响提示词" });
      await expect(request.getByRole("list", { name: "所选片段" })).toContainText("雨夜第一版，0.75–1.25 秒");
      await request.getByRole("textbox", { name: "想调整的情节" }).fill("第 6 集揭晓，先保留悬念。");
      await request.getByText("补充对照分集", { exact: true }).click();
      await request.getByRole("checkbox", { name: /门口对峙/ }).check();
      await request.getByRole("checkbox", { name: /两半旧信/ }).check();
      await request.getByRole("button", { name: "准备请求" }).click();
      const prompt = request.getByRole("textbox", { name: "外部 Agent 提示词" });
      await expect(prompt).toHaveValue(/task_locator \{/);
      const locatorText = (await prompt.inputValue()).match(/task_locator (\{[^\n]+?\})，/)?.[1];
      expect(locatorText).toBeDefined();
      const taskLocator = JSON.parse(locatorText!);
      await request.getByRole("button", { name: "关闭提示词" }).click();

      await client.connect(new StdioClientTransport({
        command: machineBinary("hetu-mcp"), args: ["--client", "codex", "--collaboration-dir", collaboration],
        env: env as Record<string, string>, stderr: "pipe",
      }));
      const { task_ref: accessRef } = await tool("hetu_open_collaboration_task", { task_locator: taskLocator });
      const taskRef = { ...taskLocator, request_revision: accessRef.request_revision };
      const task = await call("hetu.creative_tasks.get", { task_ref: taskRef });
      expect(task.request.input_refs).toEqual([...scriptInputs,
        { kind: "video_clip", work_ref: video, media_ref: mediaRef, start_tick: 750, end_tick: 1250 },
      ]);
      await tool("hetu_submit_creative_result", {
        task_ref: accessRef, request_sha256: task.request_sha256, complete: true, missing_items: [],
        operation_key: "desktop-options", provenance: { client: "desktop-acceptance", skill_version: "1" },
        candidates: [
          { kind: "outline", source_format: "markdown", title: "维持第 4 集", content: "第 5 集保留称呼。",
            source_ref_indices: [0, 1] },
          { kind: "outline", source_format: "markdown", title: "推迟到第 6 集", content: "第 5 集去掉「爸」，保留停顿。",
            source_ref_indices: [0, 1, 2, 3] },
        ],
      });

      await page.getByRole("button", { name: "刷新当前稿件", exact: true }).click();
      const openReview = page.getByRole("button", { name: "查看改动影响", exact: true });
      await openReview.click();
      const review = page.getByRole("dialog", { name: "比较改动影响", exact: true });
      const panel = review.frameLocator('iframe[title="任务候选审阅"]');
      const lateReveal = panel.getByRole("radio", { name: "推迟到第 6 集" });
      await lateReveal.check();
      const selectedClip = panel.getByRole("group", { name: "本次试剪片段" })
        .getByRole("checkbox", { name: "雨夜第一版 0.75–1.25 秒" });
      await selectedClip.check();
      const opinion = panel.getByRole("textbox", { name: "选择理由或返工范围" });
      await opinion.fill("只试剪第 5 集的反应。");
      const play = panel.getByRole("button", { name: "播放片段 雨夜第一版 0.75–1.25 秒", exact: true });
      await play.focus();
      await play.press("Enter");
      const playback = page.getByRole("dialog", { name: "固定视频片段" });
      const player = playback.locator("video");
      await expect.poll(() => player.evaluate((clip: HTMLVideoElement) => ({
        end: clip.currentTime, paused: clip.paused,
      }))).toEqual({ end: 1.25, paused: true });
      await playback.getByRole("button", { name: "返回方案", exact: true }).click();
      await expect(play).toBeFocused();
      await play.press("Enter");
      await expect(playback).toBeVisible();
      await playback.getByRole("button", { name: "返回方案", exact: true }).press("Escape");
      await expect(playback).toHaveCount(0);
      await expect(review).toBeVisible();
      await expect(play).toBeFocused();
      await expect(opinion).toHaveValue("只试剪第 5 集的反应。");
      await expect(lateReveal).toBeChecked();
      await expect(selectedClip).toBeChecked();
      await page.screenshot({ path: info.outputPath("comparison-light.png") });
      await page.setViewportSize({ width: 520, height: 900 });
      await page.emulateMedia({ colorScheme: "dark" });
      const browse = panel.getByRole("group", { name: "浏览方案" });
      const earlier = browse.getByRole("button", { name: "维持第 4 集", exact: true });
      const later = browse.getByRole("button", { name: "推迟到第 6 集", exact: true });
      const clipSource = panel.getByRole("button", { name: "查看片段依据 雨夜第一版 0.75–1.25 秒", exact: true });
      await expect(later).toHaveAttribute("aria-pressed", "true");
      await clipSource.press("Enter");
      const reference = panel.getByRole("region", { name: "雨夜第一版 0.75–1.25 秒", exact: true });
      await expect(reference.getByRole("heading")).toBeFocused();
      await earlier.press("Enter");
      await expect(clipSource).toBeHidden();
      await reference.getByRole("button", { name: "返回方案", exact: true }).press("Enter");
      await expect(clipSource).toBeFocused();
      await expect(later).toHaveAttribute("aria-pressed", "true");
      await expect(lateReveal).toBeChecked();
      await expect(selectedClip).toBeChecked();
      await expect(opinion).toHaveValue("只试剪第 5 集的反应。");
      expect((await call("hetu.creative_tasks.get", { task_ref: taskRef })).decision).toBeNull();
      expect(await panel.locator("#app").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath("comparison-dark.png") });
      await panel.getByRole("button", { name: "保存所选方案", exact: true }).press("Enter");
      await expect(panel.locator("#status")).toContainText("已记录偏好");
      await review.getByRole("button", { name: "返回正文", exact: true }).click();
      await expect(openReview).toBeFocused();
      await openReview.press("Enter");
      await expect(lateReveal).toBeChecked();
      await expect(selectedClip).toBeChecked();
      await expect(opinion).toHaveValue("只试剪第 5 集的反应。");
      expect((await call("hetu.task_feedback.list", { task_ref: taskRef, limit: 1 })).feedback).toEqual([]);
    } finally {
      await closeApplication(app);
    }
  } finally {
    await client.close();
    await author.close();
  }
});
