import {expect, test} from "@playwright/test";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {spawnSync} from "node:child_process";
import {mkdir, mkdtemp, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {AppServer} from "../../desktop/src/main/rpc.ts";
import {fixtureBinary, machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {selectReaderText} from "../../desktop/tests/navigation.ts";
import {openWorkbenchHost} from "./workbench-host.ts";

for (const reselect of [false, true]) {
test(`从视频选定多个区间，由独立 MCP 接续${reselect ? "重新选段" : "改为整集"}的跨集比较`, async ({page}, info) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(13_000);
  const root = await mkdtemp(path.join(tmpdir(), "hetu-impact-clip-handoff-"));
  const workspace = path.join(root, "work"), profile = path.join(root, "profile"), collaboration = path.join(root, "collaboration");
  const env = {...process.env, HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
    HETU_LOCAL_SETTINGS_DIR: path.join(root, "settings"), HETU_COLLABORATION_DIR: collaboration};
  await mkdir(profile);
  const seed = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(seed.status, seed.stderr).toBe(0);
  const {drama, video, first: mediaRef} = JSON.parse(seed.stdout);
  const clip = (start_tick: number, end_tick: number) =>
    ({kind:"video_clip", work_ref:video, media_ref:mediaRef, start_tick, end_tick});
  const chosen = [clip(750, 1250), clip(1250, 1500)];
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1,
    roots: [{path: workspace, workspace_id: drama.workspace_id, works: [
      {work_ref: drama, title: "默认剧本"}, {work_ref: video, title: "默认视频"},
    ]}]}));
  const author = await AppServer.open(machineBinary("hetu-app-server"), workspace);
  let host: Awaited<ReturnType<typeof openWorkbenchHost>> | undefined;
  let agent: Client | undefined;
  try {
    const authorCall = async (action: string, input: object) => {
      const result = await author.request("workspace/request", {action, input, contract_revision: "1"});
      expect(result.status, JSON.stringify(result.error)).toBe("succeeded");
      return result.data;
    };
    const project = await authorCall("hetu.drama.projects.get", {project_id: drama.object_id});
    const documentId = project.episodes[0].episode.document_id;
    const extra = await authorCall("hetu.drama.episodes.create", {
      project_ref: {project_id: drama.object_id, revision: project.project.revision, sha256: project.sha256},
      title: "门口对峙", language_tag: "zh-CN", operation_key: "add-comparison-episode",
    });
    let taskId: string | undefined;
    let rejectedTaskId: string | undefined;
    let newRevision: string | undefined;
    let newComparisonRevision: string | undefined;
    let attempts = 0;
    const clipIds: string[] = [];
    const clipReads = new Map<string, Record<string, unknown>[]>();
    let taskAccessChecks = 0;
    let reviewWrites = 0;
    let verifyTaskAccess = false;
    host = await openWorkbenchHost("stdio", page, env, async (method, args, run) => {
      if (method === "tasks" && args[0] === "call") {
        const {name, arguments: input} = args[2];
        if (name === "hetu_read_task_context" && clipIds.includes(input.context_ref?.context_id)) {
          const id = input.context_ref.context_id;
          const requests = clipReads.get(id) ?? [];
          requests.push(input);
          clipReads.set(id, requests);
          const response = await run();
          if (requests.length === 1) {
            const denied = id === clipIds[1];
            verifyTaskAccess = denied;
            const inner = response.structuredContent.value;
            inner.isError = true;
            inner.structuredContent = {status: "blocked", error: {code: denied ? "forbidden" : "workspace_busy",
              message: denied ? "无法访问固定片段。" : "固定片段暂时不可读。"}};
          }
          return response;
        }
        if (verifyTaskAccess && name === "hetu_open_task_view") taskAccessChecks++;
        if (name === "hetu_save_task_feedback" || name === "hetu_save_task_selection") reviewWrites++;
      }
      if (method !== "writingPrompt" || !args[0]?.impact_clips) return run();
      const request = args[0];
      expect(request.impact_clips).toEqual(chosen);
      if (attempts === 1) {
        const original = request.object_ref;
        request.object_ref = {document_id: documentId, revision_id: newRevision,
          ...(reselect ? {} : revisedRange)};
        try {
          const rejected = await run().catch(error => String(error));
          expect(JSON.stringify(rejected)).toContain("本次请求与已经保存的比较任务不一致");
        } finally {
          request.object_ref = original;
        }
      }
      const response = await run();
      if (response.structuredContent?.value?.status === "revision_conflict") {
        expect(request.object_ref.quote).toBe("船还没来");
        rejectedTaskId = request.impact_task_id;
        return response;
      }
      taskId ??= request.impact_task_id;
      expect(request.impact_task_id).toBe(taskId);
      expect(taskId).not.toBe(rejectedTaskId);
      expect(request.object_ref).toEqual({document_id: documentId, revision_id: newRevision,
        ...(reselect ? revisedRange : {})});
      expect(request.impact_episodes).toEqual([{document_id: extra.document.document_id, revision_id: newComparisonRevision}]);
      if (++attempts === 1 && response.structuredContent?.value?.prompt) throw Error("隔离验收：请求保存成功，回执中断。");
      return response;
    }, "send");
    const {view} = host;
    await view.getByRole("button", {name: "打开作品 默认视频", exact: true}).click();
    await view.getByRole("button", {name: "显示项目导航", exact: true}).click();
    await view.locator('[data-work-surface="video.review"]').click();
    await view.getByRole("combobox", {name: "视频成果版本", exact: true}).selectOption(mediaRef.media_id);
    await view.getByText("用于剧本改动比较", {exact: true}).click();
    const stage = view.getByRole("button", {name: "选定片段", exact: true});
    const start = view.getByRole("spinbutton", {name: "比较片段开始秒数"});
    const end = view.getByRole("spinbutton", {name: "比较片段结束秒数"});
    await start.fill("0.75");
    await end.fill("0.5");
    await expect(stage).toBeDisabled();
    await end.fill("1.25");
    await stage.click();
    await stage.click();
    await start.fill("1.25");
    await end.fill("1.5");
    await stage.click();
    await start.fill("0.25");
    await end.fill("0.5");
    await stage.click();
    await view.locator(".mcp-work-switcher summary").click();
    await view.locator(".mcp-work-switcher").getByRole("button", {name: "返回创作库", exact: true}).click();
    await view.getByRole("button", {name: "打开作品 默认剧本", exact: true}).click();
    await view.getByRole("region", {name: "分集目录"}).getByRole("button", {name: /雾港初见/}).click();
    const reader = view.getByRole("article", {name: "分集剧本", exact: true});
    await expect(reader).toContainText("船还没来");
    await reader.evaluate((element, quote) => {
      const span = [...element.querySelectorAll("[data-source-from]")].find(node => node.textContent?.includes(quote))!;
      const text = span.firstChild!;
      const start = text.textContent!.indexOf(quote);
      const range = document.createRange();
      range.setStart(text, start);
      range.setEnd(text, start + quote.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      element.dispatchEvent(new MouseEvent("mouseup", {bubbles: true}));
    }, "船还没来");
    await view.locator('summary[aria-label="外部 Agent 写作工具"]').click();
    await view.getByRole("menuitem", {name: /^比较改动影响/}).click();
    const dialog = view.getByRole("dialog", {name: "比较改动影响提示词"});
    const sceneSlug = "EXT. 雾港 - NIGHT DockGate_Episode06_FinalReveal_AfterMidnight";
    const goal = reselect ? `把真相从第 4 集推迟到第 6 集。\n${sceneSlug}` : "把真相从第 4 集推迟到第 6 集。";
    const clips = dialog.getByRole("list", {name:"所选片段"});
    await expect(clips.getByRole("listitem")).toHaveCount(3);
    await clips.getByRole("button", {name:"移除片段 雨夜第一版，0.25–0.5 秒", exact:true}).click();
    await expect(clips.getByRole("listitem")).toHaveText(["雨夜第一版，0.75–1.25 秒移除", "雨夜第一版，1.25–1.5 秒移除"]);
    const intention = dialog.getByRole("textbox", {name: "想调整的情节"});
    await intention.fill(goal);
    await dialog.getByText("补充对照分集", {exact: true}).click();
    const otherEpisode = dialog.getByRole("checkbox", {name: /门口对峙/});
    await otherEpisode.check();
    const original = await authorCall("hetu.documents.get", {document_id: documentId});
    const revisedQuote = "雾散了再开船";
    const revisedContent = original.content.replace("船还没来", revisedQuote);
    const saved = await authorCall("hetu.documents.save", {document_id: documentId,
      base_revision_id: original.revision.revision_id, source_format: "fountain",
      content: revisedContent, operation_key: "revise-during-comparison"});
    newRevision = saved.revision.revision_id;
    const offset = Buffer.byteLength(revisedContent.slice(0, revisedContent.indexOf(revisedQuote)));
    const revisedRange = {byte_start: offset, byte_end: offset + Buffer.byteLength(revisedQuote), quote: revisedQuote};
    await page.setViewportSize({width: 520, height: 820});
    await page.emulateMedia({colorScheme: "dark"});
    const comparison = await authorCall("hetu.documents.save", {document_id: extra.document.document_id,
      base_revision_id: extra.document.current_revision_id, source_format: "fountain",
      content: "INT. 门口 - NIGHT\n\n门外响起两次脚步。", operation_key: "revise-comparison-episode"});
    newComparisonRevision = comparison.revision.revision_id;
    const prepare = dialog.getByRole("button", {name: "准备请求", exact: true});
    await prepare.click();
    const refreshEpisode = dialog.getByRole("button", {name: "刷新分集", exact: true});
    await expect(dialog.getByRole("alert")).toContainText("所选分集已有新修订", {timeout: 20_000});
    await expect(refreshEpisode).toBeFocused();
    expect(rejectedTaskId).toBeTruthy();
    expect((await authorCall("hetu.creative_tasks.list", {work_ref: drama})).tasks).toHaveLength(0);
    await refreshEpisode.press("Enter");
    const wholeEpisode = dialog.getByRole("button", {name: "改为比较整集", exact: true});
    await expect(dialog.getByRole("alert")).toContainText("回到正文刷新后重新选段", {timeout: 20_000});
    await expect(dialog.getByRole("status").filter({hasText: "已有新修订"})).toContainText("门口对峙");
    await expect(wholeEpisode).toBeFocused();
    await expect(intention).toHaveValue(goal);
    await expect(otherEpisode).toBeChecked();
    await expect(clips.getByRole("listitem")).toHaveCount(2);
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await page.screenshot({path: info.outputPath("comparison-revision-recovery.png")});
    expect((await authorCall("hetu.creative_tasks.list", {work_ref: drama})).tasks).toHaveLength(0);
    if (reselect) {
      await dialog.getByRole("button", {name: "返回正文重新选段", exact: true}).click();
      await expect(dialog).toHaveCount(0);
      await expect(reader).toContainText(revisedQuote);
      await expect(reader).toBeFocused();
      const tools = view.locator('summary[aria-label="外部 Agent 写作工具"]');
      const resume = view.getByRole("menuitem", {name: /^继续比较改动影响/});
      await tools.click();
      await expect(resume).toBeDisabled();
      await tools.click();
      await reader.evaluate(selectReaderText, revisedQuote);
      await tools.click();
      await expect(resume).toBeEnabled();
      await resume.click();
      await expect(intention).toHaveValue(goal);
      await expect(otherEpisode).toBeChecked();
      await expect(clips.getByRole("listitem")).toHaveCount(2);
      expect((await authorCall("hetu.creative_tasks.list", {work_ref: drama})).tasks).toHaveLength(0);
    } else {
      await wholeEpisode.press("Enter");
      await expect(prepare).toBeFocused();
    }
    await page.setViewportSize({width: 1280, height: 900});
    await page.emulateMedia({colorScheme: "light"});
    await prepare.click();
    await expect(dialog.getByRole("alert")).toContainText("回执中断", {timeout: 15_000});
    await prepare.click();
    const prompt = dialog.getByRole("textbox", {name: "外部 Agent 提示词"});
    await expect(prompt).toHaveValue(/hetu_open_collaboration_task/);
    const locator = {scope_ref: {kind: "workspace", id: drama.workspace_id}, task_id: taskId};
    const locatorText = (await prompt.inputValue()).match(/task_locator (\{[^\r\n]+?\})，/)?.[1];
    expect(locatorText).toBeTruthy();
    expect(JSON.parse(locatorText!)).toEqual(locator);
    const directory = await author.request("workspace/request", {action: "hetu.creative_tasks.list",
      input: {work_ref: drama}, contract_revision: "1"});
    expect(directory.data.tasks).toHaveLength(1);
    expect(directory.data.tasks[0].task_ref.task_id).toBe(taskId);
    expect(attempts).toBe(2);
    await dialog.getByRole("button", {name: "发送给当前 Agent", exact: true}).click();
    await expect(dialog.getByRole("status")).toContainText("宿主已接收请求");
    expect(await page.evaluate(() => window.harness.wireMessages)).toHaveLength(1);
    await page.screenshot({path: info.outputPath("clip-task-handoff.png")});

    agent = new Client({name: "clip-handoff-agent", version: "1"});
    const channel = new StdioClientTransport({command: machineBinary("hetu-mcp"),
      args: ["--client", "codex", "--collaboration-dir", collaboration], env, stderr: "pipe"});
    channel.stderr?.on("data", () => {});
    await agent.connect(channel);
    const call = async (name: string, args: Record<string, unknown>) => {
      const value = (await agent!.callTool({name, arguments: args})).structuredContent as any;
      expect(value?.status, JSON.stringify(value)).toBe("succeeded");
      return value.data;
    };
    const opened = await call("hetu_open_collaboration_task", {task_locator: locator});
    const initial = await call("hetu_read_creative_task", {task_ref: opened.task_ref, detail: "review"});
    expect(initial.request.target_ref.revision_id).toBe(newRevision);
    expect(initial.request.focus_range).toEqual(reselect ? revisedRange : undefined);
    expect(initial.request.edit_scope).toBeNull();
    const scripts = await call("hetu_list_task_context", {task_ref: opened.task_ref, kind: "document"});
    expect(scripts.entries.map((entry: {fixed_ref: unknown}) => entry.fixed_ref)).toEqual([
      expect.objectContaining({document_id: documentId, revision_id: newRevision}),
      expect.objectContaining({document_id: extra.document.document_id, revision_id: newComparisonRevision}),
    ]);
    const listing = await call("hetu_list_task_context", {task_ref: opened.task_ref, kind: "video_clip"});
    expect(listing.entries).toHaveLength(chosen.length);
    for (const [index, entry] of listing.entries.entries()) {
      clipIds.push(entry.context_ref.context_id);
      const read = await call("hetu_read_task_context", {task_ref: opened.task_ref, context_ref: entry.context_ref});
      const {start_tick, end_tick} = chosen[index];
      expect(read.video_clip).toMatchObject({title:"雨夜第一版", media_ref:mediaRef, start_tick, end_tick});
      expect(read.scene_dependency).toEqual({status:"unregistered"});
    }

    const candidateTitle = reselect ? `先核对雨夜片段 ${sceneSlug}` : "先核对雨夜片段";
    const firstBatch = await call("hetu_submit_creative_result", {
      task_ref: opened.task_ref,
      request_sha256: directory.data.tasks[0].request_sha256,
      complete: false,
      missing_items: ["雨夜片段还需核对对应场次。"],
      candidates: [{kind: "outline", title: candidateTitle,
        content: "原片 0.75–1.25 秒可播放。请先核对它与第 5 集场次的关系。",
        source_format: "markdown", source_ref_indices: [0, 2, 3]}],
      provenance: {client: "acceptance", skill_version: "1"},
      operation_key: "clip-handoff-partial",
    });
    await dialog.getByRole("button", {name: "关闭提示词", exact: true}).click();
    await view.getByRole("button", {name: "刷新当前稿件", exact: true}).click();
    await view.getByRole("button", {name: "查看改动影响", exact: true}).click();
    const review = view.frameLocator('iframe[title="任务候选审阅"]');
    const candidate = review.getByRole("region", {name: `候选 ${candidateTitle}`, exact: true});
    await expect(candidate).toBeVisible();
    const startPassage = review.getByText("起始选段", {exact: true});
    if (reselect) {
      await page.setViewportSize({width: 520, height: 820});
      await page.evaluate(() => window.harness.context({theme: "dark"}));
      await expect(review.locator("html")).toHaveAttribute("data-theme", "dark");
      await startPassage.press("Enter");
      const quote = review.locator("details.feedback-quote blockquote");
      await expect(quote).toBeVisible();
      await expect(quote).toHaveText(revisedQuote);
      expect(await quote.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
      await page.screenshot({path: info.outputPath("comparison-starting-passage.png")});
      await page.setViewportSize({width: 320, height: 900});
      await expect(review.getByText(sceneSlug, {exact: false}).first()).toBeVisible();
      await page.screenshot({path: info.outputPath("comparison-320.png")});
    } else {
      await expect(startPassage).toHaveCount(0);
    }
    const opinion = review.getByRole("textbox", {name: "选择理由或返工范围"});
    const choose = candidate.getByRole("radio", {name: candidateTitle, exact: true});
    const assertReviewReflow = async () => {
      const geometry = await review.locator("html").evaluate(root => ({
        width: root.clientWidth,
        scrollWidth: root.scrollWidth,
        clippedControls: [...root.querySelectorAll<HTMLElement>("button, summary, input, textarea")].filter(element => {
          const rect = element.getBoundingClientRect();
          return element.checkVisibility() && (rect.left < -1 || rect.right > root.clientWidth + 1);
        }).map(element => element.getAttribute("aria-label") ?? element.textContent?.trim()),
      }));
      expect.soft(geometry.width).toBeLessThanOrEqual(320);
      expect.soft(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width + 1);
      expect.soft(geometry.clippedControls).toEqual([]);
    };
    if (reselect) await assertReviewReflow();
    await choose.check();
    await opinion.fill("先核对两个区间的出处。");
    for (const [index, interval] of ["0.75–1.25 秒", "1.25–1.5 秒"].entries()) {
      const clipName = `雨夜第一版 ${interval}`;
      const open = candidate.getByRole("button", {name: `查看片段依据 ${clipName}`, exact: true});
      await open.press("Enter");
      const source = review.getByRole("region", {name: clipName, exact: true});
      if (reselect) await assertReviewReflow();
      const heading = source.getByRole("heading", {name: "雨夜第一版", exact: true});
      await expect(heading).toBeFocused();
      await page.keyboard.press("Tab");
      const back = source.getByRole("button", {name: "返回方案", exact: true});
      await expect(back).toBeFocused();
      await page.keyboard.press("Tab");
      const readClip = source.getByRole("button", {name: "读取片段信息", exact: true});
      await expect(readClip).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(source.getByRole("alert")).toHaveText(index === 0 ? "暂时无法读取片段信息。" : "此片段的依据目前不可访问。");
      await expect(source.getByText("此片段尚未登记对应场次。", {exact: true})).toHaveCount(0);
      await expect(candidate).toBeVisible();
      await expect(choose).toBeChecked();
      await expect(opinion).toHaveValue("先核对两个区间的出处。");
      const retry = source.getByRole("button", {name: "重试读取片段信息", exact: true});
      await expect(retry).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(source.getByText("此片段尚未登记对应场次。", {exact: true})).toBeVisible();
      await expect(retry).toHaveCount(0);
      await expect(heading).toBeFocused();
      await expect(source.getByRole("button", {name: /^读取已登记场次/})).toHaveCount(0);
      await page.keyboard.press("Tab");
      await expect(back).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(open).toBeFocused();
      await expect(opinion).toHaveValue("先核对两个区间的出处。");
    }
    expect(clipReads.size).toBe(2);
    for (const requests of clipReads.values()) expect(requests).toEqual([requests[0], requests[0]]);
    expect(taskAccessChecks).toBe(1);
    expect(reviewWrites).toBe(0);
    if (reselect) {
      const clip = review.getByRole("checkbox", {name: "雨夜第一版 0.75–1.25 秒", exact: true});
      await clip.check();
      await review.getByText("用于后续创作", {exact: true}).press("Enter");
      const scopeDraft = review.getByRole("textbox", {name: "适用范围", exact: true});
      const ruleDraft = review.getByRole("textbox", {name: "创作约束", exact: true});
      await scopeDraft.fill("第 4 至第 6 集");
      await ruleDraft.fill("揭晓前保留人物称呼。");

      const launch = view.getByRole("button", {name: "查看改动影响", exact: true});
      await view.getByRole("button", {name: "返回正文", exact: true}).click();
      await expect(launch).toBeFocused();
      await launch.press("Enter");
      await expect(opinion).toHaveValue("先核对两个区间的出处。", {timeout: 15_000});
      await expect(choose).toBeChecked();
      await expect(clip).toBeChecked();
      await expect(scopeDraft).toHaveValue("第 4 至第 6 集");
      await expect(ruleDraft).toHaveValue("揭晓前保留人物称呼。");
      expect(reviewWrites).toBe(0);

      await view.getByRole("button", {name: "返回正文", exact: true}).press("Escape");
      await expect(launch).toBeFocused();
      const ref = {...locator, request_revision: 1};
      const current = await authorCall("hetu.creative_tasks.get", {task_ref: ref});
      const originalPlan = {kind: "candidate", candidate_ref: current.candidate_refs[0]};
      expect(originalPlan.candidate_ref.submission_id).toBe(firstBatch.submission_ref.submission_id);
      await authorCall("hetu.interactions.save_selection", {task_ref: ref, expected: current.expected,
        candidate_refs: [originalPlan.candidate_ref], comment: "继续核对第一批的两个区间。",
        operation_key: "first-comparison-choice"});
      await launch.press("Enter");
      await expect(opinion).toHaveValue("先核对两个区间的出处。");
      await expect(review.getByRole("button", {name: "保存所选方案", exact: true})).toBeDisabled();
      await expect(clip).not.toBeChecked();
      const firstOpinion = await authorCall("hetu.task_feedback.save", {task_ref: ref, intent: "request_changes",
        target_refs: [originalPlan, {kind: "context", context_ref: scripts.entries[0].context_ref, range: revisedRange}],
        selected_refs: [originalPlan], reuse_clips: [chosen[0]], public_comment: "先保留雾散后开船的原句。",
        expected_feedback_head: null, operation_key: "first-comparison-opinion"});
      const laterTitle = "另一批比较";
      await call("hetu_submit_creative_result", {
        task_ref: opened.task_ref, request_sha256: directory.data.tasks[0].request_sha256,
        complete: false, missing_items: ["另一方向待核对。"],
        candidates: [{kind: "outline", title: laterTitle, content: "从开船后的线索重新比较。",
          source_format: "markdown", source_ref_indices: [0]}],
        provenance: {client: "acceptance", skill_version: "1"}, operation_key: "later-comparison-batch",
      });
      await view.getByRole("button", {name: "返回正文", exact: true}).click();
      await view.getByRole("button", {name: "刷新当前稿件", exact: true}).click();
      await view.getByRole("button", {name: "查看改动影响", exact: true}).click();
      await expect(review.getByRole("heading", {name: laterTitle, exact: true})).toBeVisible();
      const continuation = review.getByRole("region", {name: "返工交接", exact: true});
      await expect(continuation).toHaveCount(0);
      await expect(opinion).toHaveValue("");
      await expect(scopeDraft).toHaveCount(0);
      await review.getByText("全部意见", {exact: true}).press("Enter");
      await review.getByRole("button", {name: "继续处理此意见", exact: true}).press("Enter");
      await expect(continuation).toContainText(revisedQuote);
      await expect(continuation).toContainText("雨夜第一版 0.75–1.25 秒");
      await expect(continuation.getByRole("textbox")).toHaveValue(new RegExp(firstOpinion.feedback_ref.feedback_id));
      expect(reviewWrites).toBe(0);
    }
  } finally {
    await host?.close();
    await agent?.close();
    await author.close();
  }
});
}
