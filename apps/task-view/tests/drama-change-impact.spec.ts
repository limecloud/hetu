import { expect, test, type Locator } from "@playwright/test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AppServer } from "../../desktop/src/main/rpc.ts";
import { fixtureBinary, machineBinary } from "../../desktop/tests/acceptance-paths.ts";
import { openWorkbenchHost } from "./workbench-host.ts";
import { writeNativeDialogFixture } from "./native-dialog-fixture.ts";

test("从跨集改动比较到试剪交付，经独立 MCP 回读原方案和复用区间", async ({page}, info) => {
  test.setTimeout(280_000);
  page.setDefaultTimeout(12_000);
  const root = await mkdtemp(path.join(tmpdir(), "hetu-drama-impact-"));
  const source = path.join(root, "work"), profile = path.join(root, "profile");
  const collaboration = path.join(root, "collaboration");
  // POSIX 启动器只代替系统文件选择，登记与后续任务仍走真实工作台。
  const directoryPicker = process.platform === "win32" ? undefined : path.join(root, "open-work.cjs");
  const workspace = directoryPicker ? path.join(root, "解压副本", "雾港") : source;
  const env = {...process.env, HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
    HETU_LOCAL_SETTINGS_DIR: path.join(root, "settings"), HETU_COLLABORATION_DIR: collaboration,
    ...(directoryPicker ? {HETU_DESKTOP_EXECUTABLE:directoryPicker} : {})};
  await mkdir(profile);
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [source, path.join(root, "fixture-collaboration")], {encoding: "utf8"});
  expect(fixture.status, fixture.stderr).toBe(0);
  const {drama, video, first: originalMediaRef} = JSON.parse(fixture.stdout);
  const library = path.join(profile, "creative-library.json");
  if (directoryPicker) {
    await mkdir(path.dirname(workspace));
    await cp(source, workspace, {recursive:true});
    await writeNativeDialogFixture(directoryPicker, `
let input = "";
process.stdin.on("data", bytes => input += bytes);
process.stdin.on("end", () => {
  const {kind, options} = JSON.parse(input);
  if (kind !== "choose_file" || options.title !== "打开河图作品目录" ||
      !options.properties.includes("openDirectory")) process.exit(1);
  process.stdout.write(JSON.stringify({ok:true, value:${JSON.stringify(workspace)}}));
});
`);
  } else {
    await writeFile(library, JSON.stringify({schema_version: 1,
      roots: [{path: workspace, workspace_id: drama.workspace_id, works: [
        {work_ref: drama, title: "默认剧本"}, {work_ref: video, title: "默认视频"},
      ]}]}));
  }
  const author = await AppServer.open(machineBinary("hetu-app-server"), workspace);
  const call = async (action: string, input: unknown) => {
    const result = await author.request("workspace/request", {action, input, contract_revision: "1"});
    expect(result.status, JSON.stringify(result)).toBe("succeeded");
    return result.data;
  };
  let host: Awaited<ReturnType<typeof openWorkbenchHost>> | undefined;
  let agent: Client | undefined;
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.stack ?? error.message));
  try {
    await page.setViewportSize({width: 1280, height: 900});
    const outline = await call("hetu.drama.projects.get", {project_id: drama.object_id});
    const documentId = outline.episodes[0].episode.document_id;
    const baseline = await call("hetu.documents.get", {document_id: documentId});
    const original = await call("hetu.documents.save", {document_id: documentId,
      base_revision_id: baseline.revision.revision_id, source_format: "fountain", operation_key: "episode-4-text",
      content: "INT. 灯塔 - NIGHT\n\n江岚合上日记，看向门口的男人。\n\n@江岚\n船还没来。\n\n@男人\n我是你父亲。"});
    const {revision_id, sha256} = original.revision;
    const extra: {kind: "document"; document_id: string; revision_id: string}[] = [];
    for (const [title, content] of [
      ["第 5 集 门口对峙", "INT. 门口 - NIGHT\n\n门外响起脚步。\n\n@江岚\n爸，你还敢回来？"],
      ["第 6 集 门外人", "INT. 灯塔 - DAWN\n\n江岚把半张合照放在桌上。男人掏出另外半张。\n\n[[隔离验收报价 45.00 CNY，预演费用凭证 12.50 CNY。]]"],
    ]) {
      const project = await call("hetu.drama.projects.get", {project_id: drama.object_id});
      const created = await call("hetu.drama.episodes.create", {project_ref: {
        project_id: drama.object_id, revision: project.project.revision, sha256: project.sha256,
      }, title, language_tag: "zh-CN", operation_key: title});
      const draft = await call("hetu.documents.get", {document_id: created.episode.document_id});
      const saved = await call("hetu.documents.save", {document_id: created.episode.document_id,
        base_revision_id: draft.revision.revision_id, source_format: "fountain",
        content, operation_key: title + "-text"});
      extra.push({kind: "document", document_id: created.episode.document_id, revision_id: saved.revision.revision_id});
    }
    const episodeFive = await call("hetu.documents.scene_index", {
      work_ref: drama, document_id: extra[0].document_id, revision_id: extra[0].revision_id,
    });
    const scene = episodeFive.scenes[0];
    const sourceMedia = (await call("hetu.video.media.get", {work_ref: video, media_ref: originalMediaRef})).media;
    const script_scene = {work_ref: drama, document_ref: scene.document_ref, range: scene.range};
    const registration = {
      work_ref: video, video_episode_id: sourceMedia.video_episode_id, asset_ref: sourceMedia.asset_ref,
      title: sourceMedia.title, purpose: sourceMedia.purpose, stream_index: sourceMedia.stream_index,
      time_base: sourceMedia.time_base, duration_ticks: sourceMedia.duration_ticks, script_scene,
    };
    const invalidScene = await author.request("workspace/request", {action: "hetu.video.media.save", contract_revision: "1",
      input: {...registration, operation_key:"invalid-scene",
        script_scene: {...script_scene, range: {...scene.range, byte_end: scene.range.byte_end - 1}}}});
    expect(invalidScene.error?.code).toBe("hetu.invalid_source_ref");
    const {media_ref: mediaRef} = await call("hetu.video.media.save", {...registration, operation_key:"mapped-media"});
    const goal = "把真相从第 4 集推迟到第 6 集。";
    const episodeFiveDocumentId = extra[0].document_id;
    let constraintInput: Record<string, any> | undefined;
    let selectionWrites = 0;
    let loseSelectionReceipt = false;
    let episodeDirectoryReads = 0;
    const playbackRequests: unknown[] = [];
    const scriptSceneReads: unknown[] = [];
    let rejectFirstPlayback: (() => void) | undefined;
    host = await openWorkbenchHost("stdio", page, env, async (method, args, run) => {
      if (method === "video" && args[0] === "script_scene") {
        scriptSceneReads.push(args[1]);
        if (scriptSceneReads.length === 1) throw Error("隔离验收：剧本出处暂时无法读取。");
      }
      if (method === "tasks" && args[0] === "clip") {
        playbackRequests.push(args[2]);
        if (playbackRequests.length === 1) {
          await new Promise<void>(resolve => { rejectFirstPlayback = resolve; });
          throw Error("隔离验收：固定片段暂时无法打开。");
        }
      }
      if (method === "tasks" && args[0] === "list" && args[2]?.target_document_id === episodeFiveDocumentId) {
        const result = await run();
        episodeDirectoryReads++;
        return result;
      }
      const input = method === "tasks" && args[0] === "call" ? args[2]?.arguments : undefined;
      if (input && args[2].name === "hetu_save_task_selection") {
        selectionWrites++;
        if (loseSelectionReceipt) {
          loseSelectionReceipt = false;
          await run();
          throw Error("隔离验收：方案已保存，回执中断。");
        }
      }
      if (!input?.future_constraint || constraintInput) return run();
      await run();
      constraintInput = input;
      throw Error("隔离验收：创作约束已保存，回执中断。");
    });
    const {view} = host;
    await expect(view.getByRole("banner")).toBeVisible({timeout: 15_000}).catch(error => {
      if (pageErrors.length) throw new Error(pageErrors.join("\n"), {cause: error});
      throw error;
    });
    if (directoryPicker) {
      await expect(view.getByRole("button", {name:"打开作品 默认剧本", exact:true})).toHaveCount(0);
      const more = view.locator(".topbar-more");
      await more.locator('summary[aria-label="更多操作"]').click();
      await more.getByRole("button", {name:"打开作品", exact:true}).click();
      await expect(view.getByRole("button", {name:"打开作品 默认视频", exact:true})).toBeVisible();
      const registration = JSON.parse(await readFile(library, "utf8"));
      expect(registration.roots).toHaveLength(1);
      expect(registration.roots[0].path).toBe(await realpath(workspace));
    }
    await view.getByRole("button", {name: "打开作品 默认剧本", exact: true}).click();
    await view.getByRole("region", {name: "分集目录"}).getByRole("button", {name: /雾港初见/}).click();
    await view.locator('summary[aria-label="外部 Agent 写作工具"]').click();
    await view.getByRole("menuitem", {name: /^比较改动影响/}).click();
    const request = view.getByRole("dialog", {name: "比较改动影响提示词"});
    await request.getByRole("textbox", {name: "想调整的情节"}).fill(goal);
    await request.getByRole("button", {name: "准备请求"}).click();
    const prompt = request.getByRole("textbox", {name: "外部 Agent 提示词"});
    await expect(prompt).toHaveValue(/hetu_open_collaboration_task/, {timeout: 15000});
    const firstPrompt = await prompt.inputValue();
    expect(firstPrompt).toContain(revision_id);
    expect(firstPrompt).toContain(goal);
    const firstLocator = JSON.parse(firstPrompt.match(/task_locator (\{[^\n]+?\})，/)![1]);
    const singleEpisodeTask = await call("hetu.creative_tasks.get", {
      task_ref: {...firstLocator, request_revision: 1},
    });
    expect(singleEpisodeTask.request.input_refs).toEqual([{kind: "document", document_id: documentId, revision_id}]);
    expect(singleEpisodeTask.request.target_ref).toEqual({document_id: documentId, revision_id, sha256});
    await request.getByRole("button", {name: "关闭提示词"}).click();

    const clip = {kind: "video_clip", work_ref: video, media_ref: mediaRef, start_tick: 750, end_tick: 1250};
    const otherClip = {...clip, start_tick: 1500, end_tick: 1750};
    const openVideo = async () => {
      await view.locator(".mcp-work-switcher summary").click();
      await view.locator(".mcp-work-switcher").getByRole("button", {name: "返回创作库", exact: true}).click();
      await view.getByRole("button", {name: "打开作品 默认视频", exact: true}).click();
      await view.getByRole("button", {name: "显示项目导航", exact: true}).click();
      await view.locator('[data-work-surface="video.review"]').click();
      await view.getByRole("combobox", {name: "视频成果版本", exact: true}).selectOption(mediaRef.media_id);
    };
    await openVideo();
    const videoOpinion = view.getByRole("textbox", {name: "视频修改意见", exact: true});
    await videoOpinion.fill("保留这条尚未保存的声音意见。");
    await view.getByText("用于剧本改动比较", {exact: true}).click();
    const pick = view.getByRole("button", {name: "选定片段", exact: true});
    await expect(pick).toBeDisabled();
    await view.getByRole("spinbutton", {name: "比较片段开始秒数"}).fill("0.75");
    await view.getByRole("spinbutton", {name: "比较片段结束秒数"}).fill("1.25");
    await pick.click();
    await view.getByRole("spinbutton", {name: "比较片段开始秒数"}).fill("1.5");
    await view.getByRole("spinbutton", {name: "比较片段结束秒数"}).fill("1.75");
    await pick.click();
    await expect(videoOpinion).toHaveValue("保留这条尚未保存的声音意见。");
    await view.getByRole("button", {name: "保存意见", exact: true}).click();
    await expect(view.locator("blockquote")).toContainText("保留这条尚未保存的声音意见。");
    await view.locator(".mcp-work-switcher summary").click();
    await view.locator(".mcp-work-switcher").getByRole("button", {name: "返回创作库", exact: true}).click();
    await view.getByRole("button", {name: "打开作品 默认剧本", exact: true}).click();
    await view.getByRole("region", {name: "分集目录"}).getByRole("button", {name: /雾港初见/}).click();
    await view.locator('summary[aria-label="外部 Agent 写作工具"]').click();
    await view.getByRole("menuitem", {name: /^比较改动影响/}).click();
    await expect(request).toContainText("雨夜第一版，0.75–1.25 秒");
    await request.getByRole("textbox", {name: "想调整的情节"}).fill(goal);
    await request.getByText("补充对照分集", {exact: true}).click();
    await request.getByRole("checkbox", {name: "第 5 集 门口对峙"}).check();
    await request.getByRole("checkbox", {name: "第 6 集 门外人"}).check();
    await request.getByRole("button", {name: "准备请求"}).click();
    await expect(prompt).toHaveValue(/task_locator \{/, {timeout:20_000});
    const locatorLine = (await prompt.inputValue()).match(/task_locator (\{[^\n]+?\})，/);
    expect(locatorLine).toBeTruthy();
    const taskLocator = JSON.parse(locatorLine![1]);
    const taskRef = {...taskLocator, request_revision: 1};
    const comparisonInput = {
      scope_ref: {kind: "workspace", id: drama.workspace_id}, work_ref: drama, task_kind: "drama_change_impact",
      target_ref: {document_id: documentId, revision_id, sha256},
      input_refs: [{kind: "document", document_id: documentId, revision_id}, ...extra, clip, otherClip],
      client_adapter: "codex",
      language_tag: "zh-CN", brief: goal,
    };
    const task = {...await call("hetu.creative_tasks.get", {task_ref: taskRef}), task_ref: taskRef};
    expect(task.request.target_ref).toEqual(comparisonInput.target_ref);
    expect(task.request.input_refs).toEqual(comparisonInput.input_refs);
    await request.getByRole("button", {name: "关闭提示词"}).click();
    const media = await call("hetu.video.media.get", {work_ref: video, media_ref: mediaRef});
    expect(media.sha256).toBe(mediaRef.sha256);
    const duration = media.media.duration_ticks;
    expect(duration).toBeGreaterThan(1250);
    for (const [invalid, code] of [
      [{...clip, end_tick: duration + 1}, "invalid_range"],
      [{...clip, work_ref: drama}, "forbidden"],
      [{...clip, media_ref: {...mediaRef, sha256: "0".repeat(64)}}, "hetu.stale_evidence"],
    ] as const) {
      const response = await author.request("workspace/request", {action: "hetu.creative_tasks.preview_prompt",
        input: {...comparisonInput, input_refs: [...comparisonInput.input_refs.slice(0, -1), invalid]}, contract_revision: "1"});
      expect(response.error?.code).toBe(code);
    }
    agent = new Client({name: "change-impact-test", version: "1"});
    const channel = new StdioClientTransport({command: machineBinary("hetu-mcp"),
      args: ["--client", "codex", "--collaboration-dir", collaboration], env, stderr: "pipe"});
    channel.stderr?.on("data", () => {});
    await agent.connect(channel);
    const opened = (await agent.callTool({name: "hetu_open_collaboration_task",
      arguments: {task_locator: taskLocator}})).structuredContent as any;
    expect(opened.status, JSON.stringify(opened)).toBe("succeeded");
    const accessRef = opened.data.task_ref;
    const listed = await agent.callTool({name: "hetu_list_task_context", arguments: {task_ref: accessRef, kind: "video_clip"}});
    const listing = listed.structuredContent as any;
    expect(listing.status, JSON.stringify(listing)).toBe("succeeded");
    expect(listing.data.entries).toHaveLength(2);
    const fixedContext = listing.data.entries[0].context_ref;
    const readClip = async (context_ref: typeof fixedContext) => (await agent!.callTool({name: "hetu_read_task_context",
      arguments: {task_ref: accessRef, context_ref}})).structuredContent as any;
    const clipData = (await readClip(fixedContext)).data;
    expect(clipData.video_clip).toMatchObject({media_ref: mediaRef, start_tick: 750, end_tick: 1250});
    expect(clipData.scene_dependency).toEqual({status:"registered", source_index:1, heading:scene.heading,
      range:scene.range, document_ref:scene.document_ref});
    expect((await readClip({...fixedContext, sha256: "0".repeat(64)})).error?.code).toBe("forbidden");
    const candidate = (title: string, content: string, sources: number[]) =>
      ({kind: "outline", title, content, source_format: "markdown", source_ref_indices: sources});
    const impact_costs = {
      estimated: {amount: "45.00", currency: "CNY", basis: "按测试报价补一段门外的声音。", source_ref_index: 2},
      incurred: {amount: "12.50", currency: "CNY", basis: "预演费用凭证。", source_ref_index: 2},
    };
    const comparison = [
      {...candidate("维持第 4 集", "第 4 集由男人亲口说明身份。第 6 集的合照用于印证关系。", [0, 2]), impact_costs},
      candidate("推迟到第 6 集", "## 第 4 集 灯塔\n\n移走「我是你父亲」，保留到港悬念。\n\n## 第 5 集 门口对峙\n\nAgent 建议移除「爸」这个称呼，避免提前揭露身份。试剪《雨夜第一版》0.75–1.25 秒，核对镜头前后的声音。\n\n## 第 6 集 门外人\n\n合照拼合后再揭晓。", [0, 1, 2, 3, 4]),
    ];
    const missingItem = "第 6 集尚无可核对的合照特写。";
    const submit = await agent.callTool({name: "hetu_submit_creative_result", arguments: {
      task_ref: accessRef, request_sha256: task.request_sha256, complete: false, missing_items: [missingItem],
      candidates: comparison,
      provenance: {client: "acceptance", skill_version: "1"}, operation_key: "comparison",
    }});
    expect((submit.structuredContent as {status: string}).status).toBe("succeeded");
    const fixedComparison = await call("hetu.creative_tasks.get", {task_ref: task.task_ref});
    expect(fixedComparison.submission).toMatchObject({complete: false, missing_items: [missingItem]});
    expect(fixedComparison.submission.candidates[0].impact_costs).toEqual(impact_costs);
    expect(fixedComparison.submission.candidates[1].source_refs).toContainEqual(clip);
    const taskForEpisode = async (target_document_id: string) =>
      (await call("hetu.creative_tasks.list", {work_ref:drama, target_document_id})).tasks
        .find((entry: any) => entry.task_ref.task_id === task.task_ref.task_id);
    expect(await taskForEpisode(extra[0].document_id)).toBeUndefined();

    await view.getByRole("button", {name: "刷新当前稿件", exact: true}).click();
    await view.getByRole("button", {name: "查看改动影响", exact: true}).click();
    const panel = view.frameLocator('iframe[title="任务候选审阅"]');
    await expect(panel.getByRole("radio")).toHaveCount(2);
    await expect(panel.getByText("部分结果", {exact: true})).toBeVisible();
    await expect(panel.getByText(missingItem)).toBeVisible();
    const proposed = panel.getByRole("region", {name: "候选 推迟到第 6 集"});
    await expect(proposed).toContainText("0.75–1.25 秒");
    await expect(proposed.getByText("Agent 建议移除「爸」这个称呼", {exact: false})).toBeVisible();
    await expect(proposed.getByText("费用待核对", {exact: true})).toBeVisible();
    const currentCosts = panel.getByRole("region", {name: "候选 维持第 4 集"}).getByRole("region", {name: "制作费用"});
    await expect(currentCosts).toContainText("预计新增支出45.00 CNY");
    await expect(currentCosts).toContainText("已发生费用（据提交凭证）12.50 CNY");
    await currentCosts.getByText("费用依据", {exact: true}).press("Enter");
    await expect(currentCosts.getByText(impact_costs.estimated.basis, {exact: true})).toBeVisible();
    await currentCosts.screenshot({path: info.outputPath("impact-costs.png")});
    const incurredSource = currentCosts.getByRole("button", {name: "查看已发生费用依据 第 6 集 门外人", exact: true});
    await incurredSource.press("Enter");
    const costSource = panel.getByRole("region", {name: "第 6 集 门外人", exact: true});
    await expect(costSource.getByRole("heading", {name: "第 6 集 门外人", exact: true})).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(costSource.getByRole("button", {name: "返回方案", exact: true})).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(incurredSource).toBeFocused();
    await proposed.getByRole("button", {name: "雾港初见", exact: true}).click();
    await expect(panel.getByRole("region", {name: "雾港初见", exact: true})).toBeVisible();
    await proposed.getByRole("button", {name: "第 5 集 门口对峙", exact: true}).click();
    const source = panel.getByRole("region", {name: "第 5 集 门口对峙", exact: true});
    await expect(source).toBeVisible();
    const clipSourceButton = proposed.getByRole("button", {name: "查看片段依据 雨夜第一版 0.75–1.25 秒", exact: true});
    await clipSourceButton.click();
    const mediaSource = panel.getByRole("region", {name: "雨夜第一版 0.75–1.25 秒", exact: true});
    await mediaSource.getByRole("button", {name: "读取片段信息", exact: true}).click();
    await mediaSource.getByRole("button", {name: /^读取已登记场次/}).click();
    await expect(source.getByRole("heading", {name: "第 5 集 门口对峙"})).toBeFocused();
    await expect(source).toContainText("门外响起脚步。");
    await page.keyboard.press("Tab");
    await expect(source.getByRole("button", {name: "返回方案", exact: true})).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(clipSourceButton).toBeFocused();
    await panel.getByRole("radio", {name: "推迟到第 6 集"}).check();
    async function addPassage(region: Locator, quote: string) {
      const reader = region.locator(".screenplay-reader");
      await expect(reader).toContainText(quote);
      await reader.evaluate((element, needle) => {
        const span = [...element.querySelectorAll("[data-source-from]")].find(node => node.textContent?.includes(needle))!;
        const text = span.firstChild!;
        const start = text.textContent!.indexOf(needle);
        const range = document.createRange();
        range.setStart(text, start);
        range.setEnd(text, start + needle.length);
        window.getSelection()!.removeAllRanges();
        window.getSelection()!.addRange(range);
        element.dispatchEvent(new MouseEvent("mouseup", {bubbles:true}));
      }, quote);
      await region.getByRole("button", {name: "加入本次返工", exact: true}).click();
    }
    const episodeFourSource = panel.getByRole("region", {name: "雾港初见", exact: true});
    await episodeFourSource.getByRole("button", {name: "读取原文", exact: true}).click();
    await addPassage(episodeFourSource, "我是你父亲。");
    await addPassage(source, "门外响起脚步。");
    const revisionScope = panel.getByRole("region", {name: "本次返工原文", exact: true});
    await revisionScope.getByRole("listitem").filter({hasText:"门外响起脚步。"})
      .getByRole("button", {name: "移除原句", exact: true}).click();
    await addPassage(source, "爸，你还敢回来？");
    await expect(revisionScope.locator("blockquote")).toHaveText(["我是你父亲。", "爸，你还敢回来？"]);
    const reuseOptions = proposed.getByRole("group", {name: "本次试剪片段"});
    const selectedClip = reuseOptions.getByRole("checkbox", {name:"雨夜第一版 0.75–1.25 秒"});
    await expect(reuseOptions.getByRole("checkbox")).toHaveCount(2);
    await selectedClip.check();
    const opinion = panel.getByRole("textbox", {name: "选择理由或返工范围"});
    await opinion.fill("先读第 5 集对白，只试剪反应镜头。");
    const playTrigger = proposed.getByRole("button", {name: "播放片段 雨夜第一版 0.75–1.25 秒", exact: true});
    await playTrigger.focus();
    await playTrigger.press("Enter");
    const playback = view.getByRole("dialog", {name: "固定视频片段", exact: true});
    const opening = proposed.getByText("正在打开片段…", {exact: true});
    try {
      await expect(opening).toBeVisible();
      await expect(playTrigger).toHaveAttribute("aria-disabled", "true");
      await expect.poll(() => !!rejectFirstPlayback).toBe(true);
      await page.keyboard.press("Enter");
    } finally { rejectFirstPlayback?.(); }
    const failed = proposed.getByText("片段打开失败，可再次播放。", {exact: true});
    await expect(failed).toBeVisible();
    await expect(playTrigger).toBeFocused();
    await expect(playTrigger).toBeEnabled();
    await expect(playback).toHaveCount(0);
    await expect(selectedClip).toBeChecked();
    await expect(opinion).toHaveValue("先读第 5 集对白，只试剪反应镜头。");
    expect(playbackRequests).toEqual([fixedContext]);
    await playTrigger.press("Enter");
    await expect(playback).toContainText("0.75–1.25 秒");
    await expect(failed).toHaveCount(0);
    expect(playbackRequests).toEqual([fixedContext, fixedContext]);
    const clipPlayer = playback.locator("video");
    await expect.poll(() => clipPlayer.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThan(1);
    await expect.poll(() => clipPlayer.evaluate((element: HTMLVideoElement) => ({time: element.currentTime, paused: element.paused})))
      .toEqual({time: 1.25, paused: true});
    const firstPlayed = await clipPlayer.evaluate((element: HTMLVideoElement) => element.played.start(0));
    expect(firstPlayed).toBeGreaterThanOrEqual(0.749);
    expect(firstPlayed).toBeLessThan(0.8);
    await page.screenshot({path: info.outputPath("impact-clip.png")});
    await playback.getByRole("button", {name: "返回方案", exact: true}).click();
    await expect(playTrigger).toBeFocused();
    const otherPlayTrigger = proposed.getByRole("button", {name: "播放片段 雨夜第一版 1.5–1.75 秒", exact: true});
    await otherPlayTrigger.focus();
    await otherPlayTrigger.press("Enter");
    await expect(playback).toContainText("1.5–1.75 秒");
    await playback.getByRole("button", {name: "返回方案", exact: true}).press("Escape");
    await expect(playback).toHaveCount(0);
    await expect(otherPlayTrigger).toBeFocused();
    await expect(selectedClip).toBeChecked();
    await expect(opinion).toHaveValue("先读第 5 集对白，只试剪反应镜头。");
    await expect.poll(() => page.evaluate(() => window.harness.calls.some(call =>
      call.name === "hetu_app_request" && call.arguments?.method === "media" &&
      Array.isArray(call.arguments.args) && call.arguments.args[0] === "release"))).toBe(true);
    const scope = "雾港第 4 至第 6 集，渡船人身份这条线";
    const rule = "第 4、5 集保留悬念，第 6 集拼合旧信后揭晓。";
    await panel.getByText("用于后续创作", {exact:true}).click();
    await panel.getByRole("textbox", {name:"适用范围", exact:true}).fill(scope);
    await panel.getByRole("textbox", {name:"创作约束", exact:true}).fill(rule);
    const showComparison = view.getByRole("button", {name: "查看改动影响", exact: true});
    async function reopenComparisonWithDraft() {
      await view.getByRole("button", {name: "返回正文", exact: true}).click();
      await expect(showComparison).toBeFocused();
      await showComparison.press("Enter");
      await expect(opinion).toHaveValue("先读第 5 集对白，只试剪反应镜头。");
      await expect(panel.getByRole("radio", {name: "推迟到第 6 集"})).toBeChecked();
      await expect(revisionScope.getByRole("blockquote")).toHaveText(["我是你父亲。", "爸，你还敢回来？"]);
      await expect(selectedClip).toBeChecked();
      await expect(panel.getByRole("textbox", {name:"适用范围", exact:true})).toHaveValue(scope);
      await expect(panel.getByRole("textbox", {name:"创作约束", exact:true})).toHaveValue(rule);
    }
    await panel.getByRole("button", {name: "保存所选方案"}).click();
    await expect.poll(async () => (await call("hetu.creative_tasks.get", {task_ref: task.task_ref})).decision?.comment)
      .toBe("先读第 5 集对白，只试剪反应镜头。");
    await expect(panel.locator("#status")).toContainText("已记录偏好");
    await reopenComparisonWithDraft();
    loseSelectionReceipt = true;
    await panel.getByRole("button", {name: "保存所选方案"}).click();
    await expect(panel.locator("#status")).toContainText("保存结果尚未确认");
    await panel.getByRole("button", {name:"查询原保存结果", exact:true}).click();
    await expect(panel.locator("#status")).toContainText("已记录偏好");
    await reopenComparisonWithDraft();
    expect(selectionWrites).toBe(2);
    expect((await call("hetu.task_feedback.list", {task_ref: task.task_ref, limit: 1})).feedback).toEqual([]);
    await page.screenshot({path: info.outputPath("impact-comparison.png")});
    await page.setViewportSize({width: 520, height: 900});
    await page.evaluate(() => window.harness.context({theme: "dark"}));
    await expect(panel.getByRole("radio", {name: "推迟到第 6 集"})).toBeChecked();
    await expect.poll(() => panel.locator("#app").evaluate(element =>
      element.scrollWidth <= element.clientWidth && document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await panel.getByRole("button", {name: "按所选方案继续"}).click();
    await expect.poll(async () => (await call("hetu.task_feedback.list", {task_ref: task.task_ref, limit: 1})).feedback.length)
      .toBe(1);
    const feedback = await call("hetu.task_feedback.list", {task_ref: task.task_ref, limit: 1});
    expect(feedback.feedback[0].feedback.public_comment).toBe("先读第 5 集对白，只试剪反应镜头。");
    expect(feedback.feedback[0].feedback.selected_refs).toHaveLength(1);
    expect(feedback.feedback[0].feedback.reuse_clips).toEqual([clip]);
    const targets = feedback.feedback[0].feedback.target_refs;
    expect(targets.filter((target: any) => target.kind === "context").map((target: any) => target.range.quote))
      .toEqual(["我是你父亲。", "爸，你还敢回来？"]);
    const invalidFeedback = await author.request("workspace/request", {
      action:"hetu.task_feedback.save", contract_revision:"1", input:{
        task_ref: task.task_ref, target_refs: [targets[0], {...targets[1], range:{...targets[1].range, quote:"我是你叔叔。"}}],
        selected_refs:[targets[0]], reuse_clips:[clip], intent:"request_changes", public_comment:"隔离错误原句验收",
        expected_feedback_head:feedback.feedback_head, operation_key:"reject-wrong-passage",
      },
    });
    expect(invalidFeedback.error?.code).toBe("hetu.invalid_source_ref");
    const otherPlan = {...targets[0], candidate_ref: fixedComparison.candidate_refs[0]};
    const unrelatedPassage = await author.request("workspace/request", {
      action:"hetu.task_feedback.save", contract_revision:"1", input:{
        task_ref: task.task_ref, target_refs: [otherPlan, targets[2]],
        selected_refs:[otherPlan], reuse_clips:[], intent:"request_changes", public_comment:"隔离错分集验收",
        expected_feedback_head:feedback.feedback_head, operation_key:"reject-passage-outside-plan",
      },
    });
    expect(unrelatedPassage.error?.code).toBe("hetu.invalid_source_ref");
    await expect(panel.getByRole("region", {name:"返工交接"})).toContainText("雨夜第一版 0.75–1.25 秒");
    await expect(panel.getByRole("button", {name: "复制继续提示词", exact: true})).toBeVisible();
    await page.screenshot({path: info.outputPath("impact-handoff-dark.png")});

    const saveConstraint = panel.getByRole("button", {name:"保存为作品资料草稿", exact:true});
    await expect(saveConstraint).toBeVisible();
    await expect(saveConstraint).toBeEnabled();
    await saveConstraint.click();
    await expect(panel.locator("#status")).toContainText("保存结果尚未确认");
    await panel.getByRole("button", {name:"查询原保存结果", exact:true}).click();
    await expect(panel.locator("#status")).toContainText("创作约束已保存为作品资料草稿");
    expect(constraintInput).toBeDefined();
    const replayed = await call("hetu.task_feedback.save", constraintInput);
    const resource_ref = replayed.feedback.future_resource_ref;
    const resource = await call("hetu.resources.get", {resource_id:resource_ref.resource_id, revision:resource_ref.revision});
    expect(resource).toMatchObject({sha256:resource_ref.sha256, resource:{state:"draft", work_ref:drama}});
    expect(resource.resource.body).toContain(scope);
    expect(resource.resource.body).toContain(rule);
    expect(JSON.parse(resource.resource.source_notes)).toMatchObject({
      candidate_ref:feedback.feedback[0].feedback.selected_refs[0].candidate_ref,
      feedback_id:replayed.feedback_ref.feedback_id,
    });
    const resources = await call("hetu.resources.list", {work_ref:drama, tag:"创作约束"});
    expect(resources.items ?? resources.resources).toHaveLength(1);
    const deniedSave = (await agent!.callTool({name:"hetu_call_action", arguments:{
      action:"hetu.task_feedback.save",
      input:{...constraintInput, task_ref:accessRef, operation_key:"task-agent-cannot-save-project-constraint"},
    }})).structuredContent as any;
    expect(deniedSave.status).not.toBe("succeeded");

    await view.getByRole("button", {name: "返回正文", exact: true}).click();
    await view.getByRole("button", {name: "查看改动影响", exact: true}).click();
    await panel.getByText("全部意见", {exact: true}).click();
    const oldOpinion = panel.getByRole("article", {name: "意见 1", exact: true});
    const oldClips = oldOpinion.getByRole("list", {name: "选定的试剪片段", exact: true});
    await expect(oldClips.getByRole("listitem")).toHaveText(["雨夜第一版 0.75–1.25 秒"]);
    await expect(panel.getByRole("article", {name: "意见 2", exact: true})).toBeVisible();
    await oldOpinion.getByRole("button", {name: "继续处理此意见", exact: true}).click();
    const oldHandoff = panel.getByRole("region", {name: "返工交接", exact: true});
    await expect(oldHandoff.getByRole("listitem")).toHaveText(["雨夜第一版 0.75–1.25 秒"]);
    await expect(oldHandoff.locator("blockquote")).toHaveText(["我是你父亲。", "爸，你还敢回来？"]);
    const continuedPrompt = oldHandoff.getByRole("textbox");
    await expect(continuedPrompt).toHaveValue(new RegExp(feedback.feedback[0].feedback_ref.feedback_id));
    await expect(continuedPrompt).not.toHaveValue(new RegExp(replayed.feedback_ref.feedback_id));

    await agent.close();
    agent = new Client({name: "change-impact-follow-up", version: "1"});
    await agent.connect(new StdioClientTransport({command: machineBinary("hetu-mcp"),
      args: ["--client", "codex", "--collaboration-dir", collaboration], env, stderr: "pipe"}));
    const resumed = (await agent.callTool({name: "hetu_open_collaboration_task",
      arguments: {task_locator: taskLocator}})).structuredContent as any;
    expect(resumed.data.task_ref).toEqual(accessRef);
    const resumedFeedback = (await agent.callTool({name: "hetu_call_action",
      arguments: {action: "hetu.task_feedback.list", input: {task_ref: accessRef}}})).structuredContent as any;
    expect(resumedFeedback.data.feedback).toEqual(expect.arrayContaining([
      expect.objectContaining({feedback_ref:feedback.feedback[0].feedback_ref,
        feedback:expect.objectContaining({reuse_clips:[clip], target_refs:targets})}),
      expect.objectContaining({feedback_ref:replayed.feedback_ref,
        feedback:expect.objectContaining({future_resource_ref:resource_ref, future_constraint:{scope, rule},
          public_comment:feedback.feedback[0].feedback.public_comment})}),
    ]));
    const constraintAdoption = await call("hetu.resources.adopt", {
      resource_id: resource_ref.resource_id,
      expected: {revision: resource_ref.revision, sha256: resource_ref.sha256},
      operation_key: "author-adopt-impact-constraint",
    });
    expect(constraintAdoption.resource).toMatchObject({
      resource_id: resource_ref.resource_id, state: "adopted",
      revision: resource_ref.revision + 1, body: resource.resource.body,
    });
    const fixedDraft = await call("hetu.resources.get", {
      resource_id: resource_ref.resource_id, revision: resource_ref.revision,
    });
    expect(fixedDraft).toMatchObject({sha256: resource_ref.sha256, resource: {state: "draft"}});
    expect((await readClip(fixedContext)).data.video_clip).toMatchObject({media_ref: mediaRef, start_tick: 750, end_tick: 1250});
    const revisionCandidate = (title: string, sourceIndex: number, range: object, replacement: string) => ({
      kind:"text", title, source_format:"fountain", source_ref_indices:[sourceIndex],
      patches:[{...range, replacement}],
    });
    const ep4 = revisionCandidate("第 4 集返工参考", 0, targets[1].range, "雾散了再开船。");
    const ep5 = revisionCandidate("第 5 集返工参考", 1, targets[2].range, "你还敢回来？");
    const revisionInput = {
      task_ref: accessRef, request_sha256: task.request_sha256, complete: true, missing_items: [],
      feedback_refs: [feedback.feedback[0].feedback_ref],
      provenance: {client: "acceptance", skill_version: "1"},
    };
    const submitRevision = async (operation_key: string, candidates: object[]) =>
      (await agent!.callTool({name:"hetu_submit_creative_result",
        arguments:{...revisionInput, operation_key, candidates}})).structuredContent as any;
    const episodeFourOriginal = (await call("hetu.documents.get", {document_id:documentId})).content;
    const episodeFiveOriginal = (await call("hetu.documents.get", {document_id:extra[0].document_id})).content;
    const outside = "门外响起脚步。";
    const outsideStart = Buffer.byteLength(episodeFiveOriginal.split(outside)[0], "utf8");
    expect((await submitRevision("outside-revision", [ep4, revisionCandidate(
      "第 5 集返工参考", 1, {byte_start:outsideStart, byte_end:outsideStart + Buffer.byteLength(outside), quote:outside},
      "门外传来笑声。",
    )])).error?.code).toBe("forbidden");
    expect((await submitRevision("missing-revision", [ep4])).error?.code).toBe("invalid_input");
    expect((await submitRevision("duplicate-revision", [ep4, ep4])).error?.code).toBe("invalid_input");
    expect((await submitRevision("whole-script-revision", [ep4, {
      kind:"text", title:"第 5 集整稿替换", source_format:"fountain", source_ref_indices:[1], content:"替换整集",
    }])).error?.code).toBe("forbidden");
    const revised = await submitRevision("comparison-follow-up", [ep4, ep5]);
    expect(revised.status, JSON.stringify(revised)).toBe("succeeded");
    const {submission_id} = revised.data.submission_ref;
    const returned = (await agent.callTool({name:"hetu_read_creative_task",
      arguments:{task_ref:accessRef, submission_id}})).structuredContent as any;
    expect(returned.status, JSON.stringify(returned)).toBe("succeeded");
    const expectedDrafts = [
      {document_id:documentId, revision_id, original:episodeFourOriginal,
        revised:episodeFourOriginal.replace("我是你父亲。", "雾散了再开船。")},
      {...extra[0], original:episodeFiveOriginal,
        revised:episodeFiveOriginal.replace("爸，你还敢回来？", "你还敢回来？")},
    ];
    for (const [index, draft] of expectedDrafts.entries()) {
      const result = returned.data.submission.candidates[index];
      expect(result.content).toBe(draft.revised);
      expect(result.source_refs).toEqual([{kind:"document", document_id:draft.document_id, revision_id:draft.revision_id}]);
      expect(await call("hetu.drafts.get", {draft_id:result.draft_ref.draft_id})).toMatchObject({
        draft:{target_document_id:draft.document_id, base_revision_id:draft.revision_id},
        content:draft.revised,
      });
      expect((await call("hetu.documents.get", {document_id:draft.document_id})).content).toBe(draft.original);
    }
    const earlier = await call("hetu.creative_tasks.get",
      {task_ref:task.task_ref, submission_id:fixedComparison.submission.submission_id});
    expect(earlier.submission).toEqual(fixedComparison.submission);
    const fixedEpisodeFive = {
      document_id:extra[0].document_id, revision_id:extra[0].revision_id,
      submission_ref:revised.data.submission_ref,
    };
    expect((await taskForEpisode(extra[0].document_id)).episode_revision).toEqual(fixedEpisodeFive);
    expect(await taskForEpisode(extra[1].document_id)).toBeUndefined();
    await page.setViewportSize({width: 1280, height: 900});
    await view.getByRole("button", {name:"返回正文", exact:true}).click();
    await view.getByRole("button", {name:"查看改动影响", exact:true}).click();
    await expect(panel.getByRole("heading", {name:ep4.title, exact:true})).toBeVisible();
    await expect(panel.getByRole("heading", {name:ep5.title, exact:true})).toBeVisible();
    await view.getByRole("button", {name:"返回正文", exact:true}).click();
    const directoryControl = view.getByRole("button", {name:"分集目录", exact:true});
    if (await directoryControl.getAttribute("aria-pressed") === "false") await directoryControl.click();
    const episodes = view.getByRole("navigation", {name:"文稿目录"});
    await episodes.getByRole("button", {name:/门口对峙/}).click();
    const manuscript = view.getByRole("region", {name:"正文工作区", exact:true});
    const openEpisodeRevision = manuscript.getByRole("button", {name:"查看本集改动", exact:true});
    await openEpisodeRevision.click();
    await expect(panel.getByRole("heading", {name:ep5.title, exact:true})).toBeFocused({timeout:15000});
    await expect(panel.getByRole("heading", {name:ep4.title, exact:true})).toHaveCount(0);
    const partial = (await agent.callTool({name:"hetu_submit_creative_result",
      arguments:{...revisionInput, operation_key:"episode-four-partial", candidates:[ep4],
        complete:false, missing_items:["第 5 集仍使用上一批参考稿。"]}})).structuredContent as any;
    expect(partial.status, JSON.stringify(partial)).toBe("succeeded");
    expect((await taskForEpisode(extra[0].document_id)).episode_revision).toEqual(fixedEpisodeFive);
    const refreshPanel = async () => {
      const previous = episodeDirectoryReads;
      await panel.locator("body").evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect.poll(() => episodeDirectoryReads).toBeGreaterThan(previous);
    };
    await refreshPanel();
    const newEpisodeResult = panel.getByRole("button", {name:"查看改动", exact:true});
    await expect(newEpisodeResult).toHaveCount(0);
    const episodeFiveUpdate = {...ep5, title:"第 5 集返工参考第二版"};
    const updatedFive = (await agent.callTool({name:"hetu_submit_creative_result",
      arguments:{...revisionInput, operation_key:"episode-five-revision-two", candidates:[episodeFiveUpdate],
        complete:false, missing_items:["第 4 集仍使用上一批参考稿。"]}})).structuredContent as any;
    expect(updatedFive.status, JSON.stringify(updatedFive)).toBe("succeeded");
    const confirmedFive = (await agent.callTool({name:"hetu_read_creative_task", arguments:{task_ref:accessRef,
      submission_id:updatedFive.data.submission_ref.submission_id}})).structuredContent as any;
    expect(confirmedFive.status, JSON.stringify(confirmedFive)).toBe("succeeded");
    const fifthCandidate = confirmedFive.data.submission.candidates[0];
    expect(fifthCandidate.content).toBe(expectedDrafts[1].revised);
    const updatedFour = (await agent.callTool({name:"hetu_submit_creative_result",
      arguments:{...revisionInput, operation_key:"episode-four-revision-two", candidates:[ep4],
        complete:false, missing_items:["第 5 集仍使用上一批参考稿。"]}})).structuredContent as any;
    expect(updatedFour.status, JSON.stringify(updatedFour)).toBe("succeeded");
    await refreshPanel();
    await newEpisodeResult.click();
    await expect(panel.getByRole("heading", {name:episodeFiveUpdate.title, exact:true})).toBeFocused({timeout:15000});
    await expect(panel.getByRole("heading", {name:ep4.title, exact:true})).toHaveCount(0);
    const adoption = view.locator("details.author-adoption");
    await panel.getByRole("button", {name:"查看原方案", exact:true}).click();
    await expect(panel.getByRole("radio", {name:"推迟到第 6 集"})).toBeChecked();


    const bytes = await readFile(new URL("../../desktop/tests/fixtures/reuse-0.75-1.25.mp4", import.meta.url));
    const trialSha = createHash("sha256").update(bytes).digest("hex");
    const inline_source = {filename: "雨夜试剪.mp4", sha256: trialSha, base64: bytes.toString("base64")};
    const execution = async (action: string, input: Record<string, unknown>) => {
      const response = (await agent!.callTool({name: "hetu_call_action", arguments: {
        action: "hetu.execution.invoke", input: {workspace_path: workspace,
          command: {action, contract_revision: "1", input}},
      }})).structuredContent as any;
      return response.status === "succeeded" ? response.data.result : response;
    };
    const imported = await execution("hetu.assets.import", {
      work_ref: video, inline_source, expected_file: {sha256: trialSha, size_bytes: bytes.length},
      title: "雨夜试剪", source: {source_type: "author_supplied", creator_statement: "隔离验收样本"},
      rights_status: "author_owned", redistribution_allowed: true,
      rights_statement: "允许交付隔离验收样本", operation_key: "import-verified-trial",
    });
    expect(imported.status, JSON.stringify(imported)).toBe("succeeded");
    const asset = imported.data.asset;
    const asset_ref = {asset_id: asset.asset_id, revision: asset.revision, sha256: imported.data.sha256};
    const feedbackRecord = feedback.feedback[0];
    const clipMapping = {source_media_ref: mediaRef, source_range: {start_tick: 750, end_tick: 1250},
      output_range: {start_tick: 0, end_tick: 45000}};
    const mediaInput = {
      work_ref: video, video_episode_id: media.media.video_episode_id, asset_ref, title: "雨夜试剪",
      purpose: "clip", stream_index: 0, time_base: {numerator: 1, denominator: 90000}, duration_ticks: 45000,
      clip_mappings: [clipMapping], impact_handoff: {
        candidate_ref: feedbackRecord.feedback.selected_refs[0].candidate_ref,
        feedback_ref: feedbackRecord.feedback_ref,
      }, operation_key: "save-verified-trial",
    };
    const unsupported = await execution("hetu.video.media.save", {...mediaInput, operation_key: "bad-trial-range",
      clip_mappings: [{...clipMapping, source_range: {start_tick: 700, end_tick: 1250}}]});
    expect(unsupported.error?.code).toBe("invalid_range");
    const unselected = await execution("hetu.video.media.save", {...mediaInput, operation_key: "unselected-trial-range",
      clip_mappings: [{...clipMapping, source_range: {start_tick: otherClip.start_tick, end_tick: otherClip.end_tick}}]});
    expect(unselected.error?.code).toBe("invalid_range");
    const wrongChoice = await execution("hetu.video.media.save", {...mediaInput, operation_key: "wrong-candidate",
      impact_handoff: {...mediaInput.impact_handoff,
        candidate_ref: {...mediaInput.impact_handoff.candidate_ref, candidate_id: "candidate_00000000-0000-4000-8000-000000000001"}},
    });
    expect(wrongChoice.error?.code).toBe("invalid_input");
    const saved = await execution("hetu.video.media.save", mediaInput);
    expect(saved.status, JSON.stringify(saved)).toBe("succeeded");
    expect((await execution("hetu.video.media.save", mediaInput)).data).toEqual(saved.data);
    const trialRef = saved.data.media_ref;
    const deliveryInput = {work_ref: video, media_refs: [trialRef]};
    const manifest = await execution("hetu.video.delivery.preview", deliveryInput);
    expect(manifest.status, JSON.stringify(manifest)).toBe("succeeded");
    expect(manifest.data.items[0]).toMatchObject({
      media_ref: trialRef, blob: {sha256: trialSha}, impact_handoff: mediaInput.impact_handoff,
      clip_mappings: [{...clipMapping, source_title: "雨夜第一版",
        source_time_base: {numerator: 1, denominator: 1000}, output_time_base: mediaInput.time_base}],
    });
    expect(manifest.data.author_approval).toBe("not_recorded");
    const episodeFourScene = (await call("hetu.documents.scene_index", {
      work_ref: drama, document_id: documentId, revision_id,
    })).scenes[0];
    const episodeSixScene = (await call("hetu.documents.scene_index", {
      work_ref: drama, document_id: extra[1].document_id, revision_id: extra[1].revision_id,
    })).scenes[0];
    const sceneBasis = (value: typeof episodeFourScene) => ({
      work_ref: drama, document_ref: value.document_ref, range: value.range,
    });
    const {clip_mappings: _clipMappings, ...withoutClips} = mediaInput;
    const sceneInput = {...withoutClips, title: "剧本返工分集预演", purpose: "previsualization",
      script_scene: sceneBasis(episodeFourScene), operation_key: "save-scene-preview"};
    const sceneOnly = await execution("hetu.video.media.save", sceneInput);
    expect(sceneOnly.status, JSON.stringify(sceneOnly)).toBe("succeeded");
    expect((await execution("hetu.video.media.save", sceneInput)).data).toEqual(sceneOnly.data);
    const sceneDelivery = await execution("hetu.video.delivery.preview", {work_ref: video, media_refs: [sceneOnly.data.media_ref]});
    expect(sceneDelivery.status, JSON.stringify(sceneDelivery)).toBe("succeeded");
    expect(sceneDelivery.data.items[0]).toMatchObject({impact_handoff: mediaInput.impact_handoff, script_scene: sceneInput.script_scene});
    expect(sceneDelivery.data.items[0].clip_mappings).toBeUndefined();
    expect((await execution("hetu.video.media.save", {...sceneInput, operation_key: "scene-not-in-feedback",
      script_scene: sceneBasis(episodeSixScene)})).error?.code).toBe("hetu.invalid_source_ref");
    expect((await execution("hetu.video.media.save", {...sceneInput, operation_key: "not-a-whole-scene",
      script_scene: {...sceneInput.script_scene, range: {...episodeFourScene.range, byte_end: episodeFourScene.range.byte_end - 1}},
    })).error?.code).toBe("hetu.invalid_source_ref");
    const noEvidence = await execution("hetu.video.media.save", {...withoutClips, operation_key: "missing-both-sources"});
    expect(noEvidence.status).not.toBe("succeeded");
    expect((await execution("hetu.video.media.save", {...mediaInput, operation_key: "wrong-scene-with-valid-clip",
      script_scene: sceneBasis(episodeSixScene)})).error?.code).toBe("hetu.invalid_source_ref");
    const bothSources = await execution("hetu.video.media.save", {...mediaInput, operation_key: "valid-scene-and-clip",
      script_scene: sceneInput.script_scene, title: "带场次依据的试剪", purpose: "previsualization"});
    expect(bothSources.status, JSON.stringify(bothSources)).toBe("succeeded");
    const trialBytes = await execution("hetu.assets.read_blob", {work_ref: video, asset_ref, offset: 0, length: bytes.length});
    expect(trialBytes.status, JSON.stringify(trialBytes)).toBe("succeeded");
    expect(Buffer.from(trialBytes.data.base64, "base64").equals(bytes)).toBe(true);

    const oldBaseline = await call("hetu.documents.get", {document_id: extra[0].document_id});
    const wholeText = (quote: string) => ({byte_start:0, byte_end:Buffer.byteLength(quote, "utf8"), quote});
    const fixedAdoption = await call("hetu.drafts.preview_adoption", {
      draft_ref:fifthCandidate.draft_ref,
      target_ref:{document_id:extra[0].document_id, revision_id:oldBaseline.revision.revision_id, sha256:oldBaseline.revision.sha256},
      new_document:null,
      selected_ranges:[{source:wholeText(fifthCandidate.content), target:wholeText(oldBaseline.content)}],
    });
    expect(fixedAdoption.content).toBe(expectedDrafts[1].revised);
    await view.getByRole("button", {name:"返回正文", exact:true}).click();
    await openEpisodeRevision.click();
    await expect(panel.getByRole("heading", {name:episodeFiveUpdate.title, exact:true})).toBeFocused({timeout:15000});
    await adoption.getByText("采纳到作者正文", {exact:true}).click();
    await adoption.getByRole("button", {name:"预览采纳变化", exact:true}).click();
    const decision = adoption.getByRole("region", {name:"作者决定预览"});
    await expect(decision).toContainText("你还敢回来？");
    expect((await call("hetu.documents.get", {document_id:extra[0].document_id})).content).toBe(episodeFiveOriginal);
    await decision.getByRole("button", {name:"确认此预览", exact:true}).click();
    await expect.poll(async () => (await call("hetu.documents.get", {document_id:extra[0].document_id})).content).toBe(expectedDrafts[1].revised);
    const adoptedEpisode = await call("hetu.documents.lifecycle", {document_id:extra[0].document_id});
    expect(adoptedEpisode.adoptions).toHaveLength(1);
    expect(adoptedEpisode.finalizations).toHaveLength(0);
    expect((await call("hetu.documents.get", {document_id:documentId})).content).toBe(episodeFourOriginal);
    await panel.getByRole("button", {name:"查看原方案", exact:true}).click();
    await expect(panel.getByRole("radio", {name:"推迟到第 6 集"})).toBeChecked();
    const adoptedEpisodeFive = await call("hetu.documents.get", {document_id:extra[0].document_id});
    const newEpisodeFive = adoptedEpisodeFive.content + "\n\n门外的灯灭了。";
    await call("hetu.documents.save", {document_id: extra[0].document_id,
      base_revision_id: adoptedEpisodeFive.revision.revision_id, source_format: "fountain",
      content: newEpisodeFive, operation_key: "advance-episode-five"});
    const staleAdoption = await author.request("workspace/request", {action:"hetu.drafts.adopt", contract_revision:"1",
      input:{preview:fixedAdoption.preview, operation_key:"stale-episode-adoption"}});
    expect(staleAdoption.error?.code).toBe("revision_conflict");
    expect((await submitRevision("stale-revision", [ep4, ep5])).error?.code).toBe("revision_conflict");
    const staleConstraint = await author.request("workspace/request", {action:"hetu.task_feedback.save", contract_revision:"1",
      input:{...constraintInput, expected_feedback_head:replayed.feedback_ref, operation_key:"stale-constraint"}});
    expect(staleConstraint.error?.code).toBe("revision_conflict");
    await opinion.fill("保留这条草稿，先核对第 5 集的新修订。");
    await panel.getByRole("button", {name: "重新核对依据", exact: true}).click();
    await expect(panel.getByRole("alert")).toContainText("部分剧本依据已变化");
    await expect(source.getByRole("heading", {name: "第 5 集 门口对峙"})).toBeFocused();
    await expect(source.getByText("剧本已有新修订", {exact: true})).toBeVisible();
    await source.getByRole("button", {name: "读取原文", exact: true}).click();
    await expect(source).toContainText("爸，你还敢回来？");
    await expect(source).not.toContainText("门外的灯灭了。");
    await expect(opinion).toHaveValue("保留这条草稿，先核对第 5 集的新修订。");
    await expect(panel.getByRole("radio", {name: "推迟到第 6 集"})).toBeChecked();
    await expect(panel.getByRole("button", {name: "保存所选方案", exact: true})).toBeDisabled();
    await expect(panel.getByRole("button", {name: "按所选方案继续", exact: true})).toBeDisabled();
    await expect(panel.getByRole("button", {name: "复制继续提示词", exact: true})).toHaveCount(0);
    const historic = await call("hetu.creative_tasks.get", {task_ref: task.task_ref});
    expect(historic.decision.comment).toBe("先读第 5 集对白，只试剪反应镜头。");
    expect((await execution("hetu.video.media.save", {...mediaInput, operation_key: "stale-comparison"})).error?.code)
      .toBe("revision_conflict");
    expect((await execution("hetu.video.media.save", {...sceneInput, operation_key: "stale-scene-comparison"})).error?.code)
      .toBe("revision_conflict");
    expect((await execution("hetu.video.delivery.preview",
      {work_ref: video, media_refs: [sceneOnly.data.media_ref]})).data).toEqual(sceneDelivery.data);
    expect((await execution("hetu.video.delivery.preview", deliveryInput)).data).toEqual(manifest.data);
    const approval = await call("hetu.video.decisions.preview", {work_ref: video, media_ref: trialRef,
      purpose: "clip", decision: "confirmed", expected_decision_ref: null, author_statement: "选用隔离样本试剪片段。"});
    await call("hetu.video.decisions.save", {work_ref: video, preview: approval.preview, operation_key: "author-pick-trial"});
    const confirmed = await execution("hetu.video.delivery.preview", deliveryInput);
    expect(confirmed.data.author_approval).toBe("confirmed");
    expect(confirmed.data.manifest_sha256).not.toBe(manifest.data.manifest_sha256);
    expect(confirmed.data.items[0].clip_mappings).toEqual(manifest.data.items[0].clip_mappings);

    await page.setViewportSize({width: 1280, height: 900});
    await view.getByRole("button", {name: "返回正文", exact: true}).click();
    if (await directoryControl.getAttribute("aria-pressed") === "false") await directoryControl.click();
    await episodes.getByRole("button", {name:/门外人/}).click();
    await expect(view.getByRole("article", {name:"分集剧本"})).toContainText("江岚把半张合照放在桌上。");
    await expect(openEpisodeRevision).toHaveCount(0);
    await episodes.getByRole("button", {name:/门口对峙/}).click();
    await openEpisodeRevision.click();
    await expect(panel.getByRole("heading", {name:episodeFiveUpdate.title, exact:true})).toBeFocused({timeout:15000});
    const patch = panel.getByRole("region", {name:"候选 " + episodeFiveUpdate.title, exact:true}).getByRole("region", {name:"改动", exact:true});
    await expect(patch.locator("del")).toHaveText("爸，你还敢回来？");
    await expect(patch.locator("ins")).toHaveText("你还敢回来？");
    await adoption.getByText("采纳到作者正文", {exact:true}).click();
    const fifthOptions = adoption.getByRole("combobox", {name:"采纳参考方案"});
    await expect(fifthOptions.getByRole("option")).toHaveText(["选择参考方案", episodeFiveUpdate.title]);
    await expect(fifthOptions).toHaveValue(fifthCandidate.candidate_id);
    await adoption.getByRole("button", {name:"预览采纳变化", exact:true}).click();
    await expect(adoption.getByRole("alert")).toContainText("本集正文已有新修订");
    await expect(adoption.getByRole("region", {name:"作者决定预览"})).toHaveCount(0);
    expect((await call("hetu.documents.get", {document_id:extra[0].document_id})).content).toBe(newEpisodeFive);
    await panel.getByRole("button", {name:"查看原方案", exact:true}).click();
    await expect(panel.getByRole("region", {name:"候选 推迟到第 6 集", exact:true})).toContainText("合照拼合后再揭晓");
    await expect(panel.getByRole("radio", {name:"推迟到第 6 集", exact:true})).toBeChecked();
    await view.getByRole("button", {name: "返回正文", exact: true}).click();
    await expect(openEpisodeRevision).toBeFocused();
    await openVideo();
    const player = view.locator("article.video-review-content video").first();
    await expect.poll(() => player.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThan(1);
    await player.evaluate((element: HTMLVideoElement) => {
      element.currentTime = 0.75;
      element.muted = true;
      return element.play();
    });
    await expect.poll(() => player.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThanOrEqual(1.25);
    await player.evaluate((element: HTMLVideoElement) => element.pause());
    const videoVersion = view.getByRole("combobox", {name: "视频成果版本", exact: true});
    await videoVersion.selectOption(sceneOnly.data.media_ref.media_id);
    const scriptSource = view.getByText("剧本出处", {exact:true});
    const preview = view.locator("article.video-review-content");
    await expect(scriptSource).toBeVisible();
    expect(scriptSceneReads).toHaveLength(0);
    await scriptSource.press("Enter");
    await expect(preview.getByRole("alert")).toContainText("剧本出处暂时无法读取");
    await preview.getByRole("button", {name:"重试读取场次",exact:true}).press("Enter");
    const fixedScene = preview.getByRole("article", {name:"固定场次原文",exact:true});
    await expect(fixedScene.getByRole("heading", {name:"INT. 灯塔 - NIGHT",exact:true})).toBeVisible();
    await expect(fixedScene).toContainText("我是你父亲。");
    await expect(scriptSource).toBeFocused();
    expect(scriptSceneReads).toEqual(Array.from({length:2}, () => ({media_ref:sceneOnly.data.media_ref,offset:0})));
    await page.screenshot({path: info.outputPath("impact-preview-script-scene.png")});
    await videoVersion.selectOption(trialRef.media_id);
    await expect(scriptSource).toHaveCount(0);
    await view.getByText("复用来源", {exact: true}).click();
    await expect(view.getByText("《雨夜第一版》0.75–1.25 秒 → 本版 0–0.5 秒", {exact: true})).toBeVisible();
    const trialOpinion = view.getByRole("textbox", {name: "视频修改意见", exact: true});
    await trialOpinion.fill("看片时保留这条未保存的意见。");
    const openSource = view.getByRole("button", {name: "定位原片", exact: true});
    await openSource.click();
    const sourcePreview = view.getByRole("region", {name: "复用原片", exact: true});
    await expect(sourcePreview).toContainText("复用区间 0.75–1.25 秒");
    await expect.poll(() => sourcePreview.locator("video").evaluate(
      (element: HTMLVideoElement) => element.currentTime)).toBeCloseTo(0.75, 3);
    await sourcePreview.getByRole("button", {name: "收起原片", exact: true}).click();
    await expect(sourcePreview).toHaveCount(0);
    await expect(openSource).toBeFocused();
    const trialPlayer = view.locator("article.video-review-content video").first();
    // 试剪夹具使用 60 fps，0.5 秒恰好包含 30 帧。
    await expect.poll(() => trialPlayer.evaluate((element: HTMLVideoElement) => element.duration)).toBeCloseTo(0.5, 2);
    await trialPlayer.evaluate((element: HTMLVideoElement) => { element.currentTime = 0.4; });
    await view.getByRole("button", {name: "定位本版", exact: true}).click();
    await expect.poll(() => trialPlayer.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeCloseTo(0, 3);
    await expect(view.getByRole("combobox", {name: "视频成果版本", exact: true})).toHaveValue(trialRef.media_id);
    await expect(trialOpinion).toHaveValue("看片时保留这条未保存的意见。");
    await trialPlayer.evaluate((element: HTMLVideoElement) => {
      element.muted = true;
      return element.play();
    });
    await expect.poll(() => trialPlayer.evaluate((element: HTMLVideoElement) => element.ended)).toBe(true);
    await page.screenshot({path: info.outputPath("impact-trial-delivery.png")});
    await view.getByRole("button", {name: "清除草稿", exact: true}).click();
    const limited = await call("hetu.creative_tasks.preview_prompt", {
      ...comparisonInput, input_refs: [comparisonInput.input_refs[0], clip],
    });
    const limitedTask = await call("hetu.creative_tasks.prepare", {
      ...limited.prepare_input, operation_key:"comparison-without-linked-scene",
    });
    const limitedContext = await call("hetu.task_context.list", {task_ref:limitedTask.task_ref, kind:"video_clip"});
    const limitedClip = await call("hetu.task_context.read", {
      task_ref:limitedTask.task_ref, context_ref:limitedContext.entries[0].context_ref,
    });
    expect(limitedClip.scene_dependency).toEqual({status:"outside_scope"});
  } finally {
    await host?.close();
    await agent?.close();
    await author.close();
  }
});
