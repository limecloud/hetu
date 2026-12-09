import {expect, test} from "@playwright/test";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {spawnSync} from "node:child_process";
import {mkdir, mkdtemp, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {AppServer} from "../../desktop/src/main/rpc.ts";
import {Authoring} from "../../desktop/src/main/authoring.ts";
import {RecoveryStore} from "../../desktop/src/main/recovery.ts";
import {fixtureBinary, machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {documentAction, openDirectory, selectReaderText} from "../../desktop/tests/navigation.ts";
import {openWorkbenchHost} from "./workbench-host.ts";
import {renderedContrast} from "../../desktop/tests/fixtures/rendered-contrast.ts";

test("局部采纳发送前中断，重开后保护未保存正文并以原预览补执行", async () => {
  test.setTimeout(60_000);
  const root = await mkdtemp(path.join(tmpdir(), "hetu-unsent-partial-adoption-"));
  const workspace = path.join(root, "work");
  const collaboration = path.join(root, "collaboration");
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(fixture.status, fixture.stderr).toBe(0);
  const {novel, document: original} = JSON.parse(fixture.stdout);
  const {document_id} = original.document;
  const {revision_id, sha256} = original.revision;
  const server = await AppServer.open(machineBinary("hetu-app-server"), workspace);
  const call = (action: string, input: unknown) =>
    server.request("workspace/request", {action, input, contract_revision: "1"});
  const read = async (action: string, input: unknown) => {
    const result = await call(action, input);
    expect(result.status, JSON.stringify(result)).toBe("succeeded");
    return result.data;
  };
  const mcp = new Client({name: "unsent-partial-adoption", version: "1"});
  try {
    const before = await read("hetu.documents.get", {document_id});
    const textRange = (text: string, quote: string) => {
      const index = text.indexOf(quote);
      expect(index).toBeGreaterThanOrEqual(0);
      const byte_start = Buffer.byteLength(text.slice(0, index));
      return {byte_start, byte_end: byte_start + Buffer.byteLength(quote), quote};
    };
    const target = textRange(before.content, "江岚合上旧日记");
    const prompt = await read("hetu.creative_tasks.preview_prompt", {
      scope_ref: {kind: "workspace", id: novel.workspace_id},
      work_ref: novel,
      task_kind: "revision",
      brief: "只调整江岚手中的日记。",
      input_refs: [{kind: "document", document_id, revision_id}],
      target_ref: {document_id, revision_id, sha256},
      edit_scope: {document_id, revision_id, ranges: [target]},
      client_adapter: "codex", language_tag: "zh-CN", candidate_limit: 2,
    });
    const task = await read("hetu.creative_tasks.prepare", {...prompt.prepare_input, operation_key: "prepare"});
    const channel = new StdioClientTransport({command: machineBinary("hetu-mcp"),
      args: ["--workspace", workspace, "--task", task.task_ref.task_id],
      env: {...process.env, HETU_COLLABORATION_DIR: collaboration}, stderr: "pipe"});
    channel.stderr?.on("data", () => {});
    await mcp.connect(channel);
    const submission = (await mcp.callTool({name: "hetu_submit_creative_result", arguments: {
      task_ref: task.task_ref, request_sha256: task.request_sha256,
      candidates: [{kind: "text", title: "日记藏进衣襟", source_format: "markdown",
        source_ref_indices: [0], patches: [{...target, replacement: "江岚把日记藏进衣襟，抬头望向渡口"}]}],
      complete: true, missing_items: [], provenance: {client: "acceptance", skill_version: "1"},
      operation_key: "submit",
    }})).structuredContent as any;
    expect(submission.status, JSON.stringify(submission)).toBe("succeeded");
    const candidate = submission.data.submission.candidates[0];
    const journalDirectory = path.join(root, "author-buffers");
    const adopt = "hetu.drafts.adopt";
    const first = new Authoring(novel, journalDirectory, new RecoveryStore(), (action, input) => {
      if (action === adopt) throw new Error("隔离验收：发送采纳前断开");
      return call(action, input);
    }, () => true);
    const context = await first.adoptionContext(candidate, task.task_ref);
    const selected = textRange(context.source, "江岚把日记藏进衣襟");
    const preview = await first.adoptionPartial(context.token, selected, target);
    await expect(first.commit(preview.token)).rejects.toThrow("发送采纳前断开");
    const pending = await first.journal(document_id);
    expect(pending.status).toBe("pending");
    const key = pending.input.operation_key;
    expect((await call("hetu.operations.get", {action: adopt, key})).error.code).toBe("not_found");
    expect((await read("hetu.documents.get", {document_id})).revision).toEqual(before.revision);
    expect((await read("hetu.documents.lifecycle", {document_id})).adoptions).toHaveLength(0);

    const bufferStore = new RecoveryStore();
    const bufferFile = path.join(root, "buffers", document_id + ".json");
    const unsaved = {content: before.content + "\n作者还在写。"};
    await bufferStore.write(bufferFile, unsaved, 1024 * 1024);
    const adoptInputs: unknown[] = [];
    const reopened = new Authoring(novel, journalDirectory, new RecoveryStore(), (action, input) => {
      if (action === adopt) adoptInputs.push(input);
      return call(action, input);
    }, () => true, () => bufferStore.read(bufferFile));
    await expect(reopened.recover(document_id, key)).rejects.toThrow("目标正文有未保存的修改");
    expect(await reopened.journal(document_id)).toEqual(pending);
    expect(await bufferStore.read(bufferFile)).toEqual(unsaved);
    expect(adoptInputs).toHaveLength(0);
    expect((await read("hetu.documents.lifecycle", {document_id})).adoptions).toHaveLength(0);

    await bufferStore.write(bufferFile, null, 1024 * 1024);
    const restored = await reopened.recover(document_id, key);
    expect(restored.status, JSON.stringify(restored)).toBe("succeeded");
    expect(restored.operation.key).toBe(key);
    expect(await reopened.recover(document_id, key)).toEqual(restored);
    expect(adoptInputs).toEqual([pending.input]);
    const after = await read("hetu.documents.get", {document_id});
    expect(after.content).toBe(before.content.replace(target.quote, selected.quote));
    expect(after.revision.sha256).toBe(restored.data.revision.sha256);
    expect((await read("hetu.documents.lifecycle", {document_id})).adoptions).toHaveLength(1);
  } finally {
    try { await mcp.close(); } finally { await server.close(); }
  }
});

for (const variant of ["send", "draft", "copy", "unknown", "drama"] as const) {
  const drama = variant === "drama";
  const handoff = drama ? "send" : variant;
  const transport = handoff === "draft" ? "cli" : "stdio";
  test(`${transport} ${drama ? "剧本场次" : "小说原选区"}提交返工，回到作品读取确切批次（${handoff}）`, async ({page}, info) => {
    test.setTimeout(variant === "send" ? 300_000 : 180_000);
    await page.setViewportSize({width: transport === "stdio" ? 1280 : 520, height: 900});
    const root = await mkdtemp(path.join(tmpdir(), "hetu-revision-handoff-"));
    const workspace = path.join(root, "work"), profile = path.join(root, "profile"), collaboration = path.join(root, "collaboration");
    const env = {...process.env, HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
      HETU_LOCAL_SETTINGS_DIR: path.join(root, "settings"), HETU_COLLABORATION_DIR: collaboration};
    await mkdir(profile);
    const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
    expect(fixture.status, fixture.stderr).toBe(0);
    const seeded = JSON.parse(fixture.stdout);
    const work = drama ? seeded.drama : seeded.novel;
    const workTitle = drama ? "默认剧本" : "默认小说";
    await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1,
      roots: [{path: workspace, workspace_id: work.workspace_id, works: [{work_ref: work, title: workTitle}]}]}));
    const author = await AppServer.open(machineBinary("hetu-app-server"), workspace);
    const call = async (action: string, input: unknown) => {
      const result = await author.request("workspace/request", {action, input, contract_revision: "1"});
      expect(result.status, JSON.stringify(result)).toBe("succeeded");
      return result.data;
    };
    let originalDocument = seeded.document;
    if (drama) {
      const project = await call("hetu.drama.projects.get", {project_id: work.object_id});
      const document_id = project.episodes[0].episode.document_id;
      const original = await call("hetu.documents.get", {document_id});
      originalDocument = await call("hetu.documents.save", {document_id, source_format: "fountain",
        base_revision_id: original.revision.revision_id, operation_key: "two-scenes",
        content: "INT. 渡口 - NIGHT\n\n灯塔尚未亮起。\n\nINT. 灯塔 - NIGHT\n\n江岚合上旧日记。🌿\n\n@江岚\n船还没来。"});
    }
    const {document_id, title} = originalDocument.document, {revision_id, sha256} = originalDocument.revision;
    const sourceFormat = drama ? "fountain" : "markdown";
    const original = (await call("hetu.documents.get", {document_id})).content as string;
    const quote = "江岚合上旧日记。🌿";
    const byte_start = Buffer.byteLength(original.slice(0, original.indexOf(quote)));
    const range = {byte_start, byte_end: byte_start + Buffer.byteLength(quote), quote};
    const compareTwoChanges = handoff === "send" && !drama;
    const earlierQuote = "灯塔在黎明前亮起。";
    const earlierStart = Buffer.byteLength(original.slice(0, original.indexOf(earlierQuote)));
    const earlierRange = {byte_start: earlierStart, byte_end: earlierStart + Buffer.byteLength(earlierQuote), quote: earlierQuote};
    const preview = await call("hetu.creative_tasks.preview_prompt", {
      scope_ref: {kind: "workspace", id: work.workspace_id}, work_ref: work, task_kind: "revision",
      brief: "调整江岚手中的日记，保留灯塔和时间。",
      input_refs: [{kind: "document", document_id, revision_id}],
      target_ref: {document_id, revision_id, sha256}, edit_scope: {document_id, revision_id, ranges: compareTwoChanges ? [earlierRange, range] : [range]},
      client_adapter: "codex", language_tag: "zh-CN", candidate_limit: 2,
    });
    const prepared = await call("hetu.creative_tasks.prepare", {...preview.prepare_input, operation_key: "chapter-revision"});
    const {task_ref} = prepared;
    let mcp: Client | undefined;
    let host: Awaited<ReturnType<typeof openWorkbenchHost>> | undefined;
    try {
      if (transport === "stdio") {
        mcp = new Client({name: "revision-handoff", version: "1"});
        const channel = new StdioClientTransport({command: machineBinary("hetu-mcp"),
          args: ["--workspace", workspace, "--task", task_ref.task_id], env, stderr: "pipe"});
        channel.stderr?.on("data", () => {});
        await mcp.connect(channel);
      }
      const submit = async (input: Record<string, unknown>) => {
        const payload = {task_ref, request_sha256: prepared.request_sha256, provenance: {client: "acceptance", skill_version: "1"}, ...input};
        if (mcp) return (await mcp.callTool({name: "hetu_submit_creative_result", arguments: payload})).structuredContent as any;
        const result = spawnSync(machineBinary("hetu"), ["--workspace", workspace, "--task", task_ref.task_id,
          "call", "hetu.creative_tasks.submit_result", "--input", "-"], {input: JSON.stringify(payload), env, encoding: "utf8"});
        return JSON.parse(result.stdout);
      };
      const candidate = (replacement: string, patch = range) => ({kind: "text", title: replacement, source_format: sourceFormat,
        source_ref_indices: [0], patches: [{...patch, replacement}]});
      const first = await submit({candidates: [candidate("江岚捧着日记。")], operation_key: "first", complete: true, missing_items: []});
      expect(first.status, JSON.stringify(first)).toBe("succeeded");

      let loseReceipt = transport === "cli";
      let feedbackWrites = 0;
      let incorrectDigest = handoff === "send" && !drama;
      let unavailableProjection = incorrectDigest;
      let incorrectFullDigest = incorrectDigest;
      let readPagedProjection = incorrectDigest;
      let incorrectPagedDigest = false;
      let holdVerification = false;
      let denyReview = false;
      let releaseVerification: (() => void) | undefined;
      let unavailableOpinion: {feedback_id: string; sha256: string} | undefined;
      const opinionReads = new Map<string, number>();
      const copied: string[] = [];
      host = await openWorkbenchHost("stdio", page, env, async (method, args, run) => {
        if (method === "copy") {
          // 在宿主边界记录复制请求，避免使用本机系统剪贴板。
          copied.push(args[0]);
          return {structuredContent: {value: null}};
        }
        if (incorrectDigest && method === "tasks" && args[0] === "call" &&
            args[2]?.arguments?.result_path === "/submission_ref") {
          incorrectDigest = false;
          const result = await run();
          const fixed = result.structuredContent.value.structuredContent.data.task_page.value;
          fixed.sha256 = "0".repeat(64);
          return result;
        }
        if (unavailableProjection && method === "tasks" && args[0] === "call" && args[2]?.name === "hetu_open_task_view" &&
            args[2].arguments?.submission_id === first.data.submission_ref.submission_id && !args[2].arguments.result_path) {
          unavailableProjection = false;
          const result = await run();
          const inner = result.structuredContent.value;
          inner.isError = true;
          inner.structuredContent = {status: "blocked", error: {code: "workspace_busy", message: "固定参考稿暂时不可读。"}};
          return result;
        }
        if (incorrectFullDigest && method === "tasks" && args[0] === "call" && args[2]?.name === "hetu_open_task_view" &&
            args[2].arguments?.submission_id === first.data.submission_ref.submission_id && !args[2].arguments.result_path) {
          incorrectFullDigest = false;
          const result = await run();
          // 初次摘要查询正常，实际用于展示的投影返回了不同摘要。
          const projection = result.structuredContent.value.structuredContent.data;
          projection.submission_ref.sha256 = "f".repeat(64);
          return result;
        }
        if (method === "tasks" && args[0] === "call" && args[2]?.name === "hetu_open_task_view" &&
            args[2].arguments?.submission_id === first.data.submission_ref.submission_id) {
          const request = args[2].arguments;
          if (readPagedProjection && request.result_path === undefined && request.detail === undefined) {
            readPagedProjection = false;
            incorrectPagedDigest = true;
            const result = await run();
            result.structuredContent.value.structuredContent.data.response = {complete: false};
            return result;
          }
          if (incorrectPagedDigest && request.detail === "review" && ["", "/submission_ref"].includes(request.result_path)) {
            const result = await run();
            const value = result.structuredContent.value.structuredContent.data.task_page.value;
            const fixed = request.result_path === "" ? value?.submission_ref : value;
            if (fixed) {
              fixed.sha256 = "f".repeat(64);
              incorrectPagedDigest = false;
            }
            return result;
          }
        }
        if (method === "tasks" && args[0] === "call" && args[2]?.name === "hetu_open_task_view" &&
            args[2].arguments?.submission_id === first.data.submission_ref.submission_id) {
          const request = args[2].arguments;
          if (holdVerification && request.result_path === "/submission_ref" && request.max_bytes === 1024) {
            holdVerification = false;
            const result = await run();
            await new Promise<void>(resolve => { releaseVerification = resolve; });
            return result;
          }
        }
        if (denyReview && method === "tasks" && args[0] === "call" && args[2]?.name === "hetu_open_task_view" &&
            args[2].arguments?.result_path === "/observation/submission_refs") {
          denyReview = false;
          const result = await run();
          const inner = result.structuredContent.value;
          inner.isError = true;
          inner.structuredContent = {status: "blocked", error: {code: "forbidden", message: "当前任务已不可读。"}};
          return result;
        }
        if (method === "tasks" && args[0] === "call" && args[2]?.name === "hetu_list_task_feedback") {
          const opinion = args[2].arguments?.feedback_ref;
          if (opinion) {
            opinionReads.set(opinion.feedback_id, (opinionReads.get(opinion.feedback_id) ?? 0) + 1);
            if (unavailableOpinion?.feedback_id === opinion.feedback_id && unavailableOpinion?.sha256 === opinion.sha256) {
              unavailableOpinion = undefined;
              const result = await run();
              const inner = result.structuredContent.value;
              inner.isError = true;
              inner.structuredContent = {status: "blocked", error: {code: "workspace_busy", message: "固定意见暂时不可读。"}};
              return result;
            }
          }
        }
        if (method === "tasks" && args[0] === "call" && args[2]?.name === "hetu_save_task_feedback") {
          feedbackWrites++;
          if (loseReceipt) {
            loseReceipt = false;
            await run();
            throw Error("隔离验收：保存已完成，原回执丢失。");
          }
        }
        return run();
      }, handoff === "copy" ? undefined : handoff === "draft" ? "draft" : "send");
      if (transport === "cli") {
        await page.evaluate(() => window.harness.context({theme: "dark"}));
        await expect(host.view.locator("html")).toHaveAttribute("data-effective-appearance", "dark");
      }
      await host.view.getByRole("button", {name: "查看改动", exact: true}).click();
      const historical = host.view.frameLocator('iframe[title="任务候选审阅"]');
      if (handoff === "send" && !drama) {
        await expect(host.view.getByRole("alert")).toContainText("固定成果摘要变化");
        await expect(host.view.getByText("采纳到作者正文", {exact: true})).toHaveCount(0);
        await host.view.getByRole("button", {name: "重新打开面板", exact: true}).click();
        await expect(host.view.getByRole("alert")).toContainText("固定参考稿暂时不可读");
        await expect(host.view.getByText("采纳到作者正文", {exact: true})).toHaveCount(0);
        await host.view.getByRole("button", {name: "重新打开面板", exact: true}).click();
        await expect(host.view.getByRole("alert")).toContainText("固定成果摘要变化", {timeout: 15_000});
        await expect(historical.getByRole("region", {name: "候选 江岚捧着日记。"})).toHaveCount(0);
        await expect(host.view.getByText("采纳到作者正文", {exact: true})).toHaveCount(0);
        await host.view.getByRole("button", {name: "重新打开面板", exact: true}).click();
        await expect(historical.getByRole("status")).toContainText("固定成果摘要变化", {timeout: 15_000});
        await expect(historical.getByRole("region", {name: "候选 江岚捧着日记。"})).toHaveCount(0);
        await expect(host.view.getByText("采纳到作者正文", {exact: true})).toHaveCount(0);
        await host.view.locator("body").evaluate(() => {
          window.addEventListener("message", event => {
            if (event.data?.method === "tools/call" && event.data.params?.name === "hetu_review_batch_ready") {
              document.body.dataset.reviewRequestId = String(event.data.id);
            }
          });
        });
        holdVerification = true;
        await historical.getByRole("button", {name: "重新读取本版", exact: true}).click();
        try {
          await expect.poll(() => Boolean(releaseVerification)).toBe(true);
          await expect(historical.getByRole("region", {name: "候选 江岚捧着日记。"})).toBeVisible();
          const requestId = await host.view.locator("body").getAttribute("data-review-request-id");
          expect(requestId).toBeTruthy();
          const reviewBody = historical.locator("body");
          await reviewBody.evaluate((body, id) => {
            window.addEventListener("message", event => {
              if (String(event.data?.id) !== id || !(event.data?.result || event.data?.error)) return;
              requestAnimationFrame(() => requestAnimationFrame(() => {body.dataset.reviewReply = "received";}));
            });
          }, requestId);
          const feedbackDraft = historical.getByRole("textbox", {name: "补充要求或意见"});
          await feedbackDraft.fill("这条意见还没保存。");
          denyReview = true;
          await reviewBody.evaluate(() => window.dispatchEvent(new Event("focus")));
          await expect(historical.getByRole("status").filter({hasText: "当前任务已不可读"})).toBeVisible();
          await expect(historical.getByRole("region", {name: "候选 江岚捧着日记。"})).toHaveCount(0);
          releaseVerification?.();
          await expect(reviewBody).toHaveAttribute("data-review-reply", "received");
          await expect(host.view.getByText("采纳到作者正文", {exact: true})).toHaveCount(0);
          await historical.getByRole("button", {name: "重新读取本版", exact: true}).click();
          await expect(historical.getByRole("region", {name: "候选 江岚捧着日记。"})).toBeVisible();
          await expect(historical.getByRole("status").filter({hasText: "当前任务已不可读"})).toHaveCount(0);
          await expect(feedbackDraft).toHaveValue("这条意见还没保存。");
          expect(feedbackWrites).toBe(0);
          await expect(host.view.getByText("采纳到作者正文", {exact: true})).toBeVisible();
        } finally {
          releaseVerification?.();
        }
      } else {
        await expect(historical.getByRole("region", {name: "候选 江岚捧着日记。"})).toBeVisible({timeout: 15_000});
      }
      await host.view.locator(".mcp-work-switcher summary").click();
      await host.view.locator(".mcp-work-switcher").getByRole("button", {name: "返回创作库", exact: true}).click();
      await host.view.getByRole("button", {name: `打开作品 ${workTitle}`, exact: true}).click();
      if (drama) {
        await host.view.getByRole("region", {name: "分集目录"}).getByRole("button", {name: /雾港初见/}).click();
        await host.view.getByRole("button", {name: "定位场次 2 INT. 灯塔 - NIGHT", exact: true}).click();
      } else {
        await expect(host.view.getByRole("button", {name: "查看改动", exact: true})).toBeVisible();
        await host.view.getByRole("button", {name: "打开章节目录", exact: true}).click();
        await openDirectory(host.view);
        await host.view.getByRole("button", {name: title, exact: true}).click();
        await documentAction(host.view, "阅读");
      }
      const reader = drama ? host.view.getByRole("article", {name: "分集剧本"}) : host.view.locator(".manuscript-scroll .reader");
      await expect(reader).toContainText(quote);
      await reader.evaluate(selectReaderText, quote);
      await host.view.getByRole("button", {name: "提意见", exact: true}).click();
      const feedbackPanel = host.view.getByRole("dialog", {name: "返工交接"});
      const comment = "保持动作，补上日记铜扣的触感。";
      await feedbackPanel.getByRole("textbox").fill(comment);
      await feedbackPanel.getByRole("button", {name: "按此修改", exact: true}).click();
      await expect(feedbackPanel).toContainText(quote);
      await expect(feedbackPanel).toContainText(comment);
      await expect(feedbackPanel).toContainText("交回这段的修改参考稿。");
      const send = feedbackPanel.getByRole("button", {name: "交给 Agent", exact: true});
      const draft = feedbackPanel.getByRole("button", {name: "放入对话草稿", exact: true});
      const copy = feedbackPanel.getByRole("button", {name: "复制继续提示词", exact: true});
      if (handoff === "draft") {
        await expect(send).toHaveCount(0);
        await draft.click();
        await expect(feedbackPanel.getByRole("alert")).toContainText("原回执丢失");
        await feedbackPanel.getByRole("button", {name: "核对原保存", exact: true}).click();
        await draft.click();
        await expect(feedbackPanel.getByRole("status")).toHaveText("已放入对话草稿");
      } else if (handoff === "copy") {
        await expect(send).toHaveCount(0);
        await expect(draft).toHaveCount(0);
        await copy.click();
        await expect(feedbackPanel.getByRole("status")).toHaveText("已复制继续提示词");
      } else {
        if (handoff === "unknown") await page.evaluate(() => {window.harness.messageMode = "lost";});
        await send.click();
        if (handoff === "unknown") {
          await expect(feedbackPanel.getByRole("status")).toHaveText("投递结果待核对，请先查看原对话。");
          await expect(send).toBeDisabled();
          await copy.click();
          await expect(feedbackPanel.getByText("已复制继续提示词", {exact: true})).toBeVisible();
          await expect(feedbackPanel.getByText("投递结果待核对，请先查看原对话。", {exact: true})).toBeVisible();
        } else {
          await expect(feedbackPanel.getByRole("status")).toHaveText("已交给 Agent");
        }
      }
      expect(feedbackWrites).toBe(1);
      await feedbackPanel.getByRole("button", {name: "返回选区", exact: true}).click();
      const journal = await call("hetu.task_feedback.list", {task_ref});
      const [feedback] = journal.feedback;
      expect(journal.feedback).toHaveLength(1);
      expect(feedback.feedback.public_comment).toBe(comment);
      expect(feedback.feedback.target_refs[0].range).toEqual(range);
      const messages = await page.evaluate(() => window.harness.wireMessages);
      expect(messages).toHaveLength(handoff === "copy" ? 0 : 1);
      const message = messages[0] as {content: {text: string}[]} | undefined;
      if (handoff === "draft") expect(message).toMatchObject({_meta: {"hetu/message": {target: "active", send: false}}});
      expect(copied).toHaveLength(handoff === "copy" || handoff === "unknown" ? 1 : 0);
      const delivered = copied[0] ?? message?.content[0]?.text;
      expect(delivered).toContain(JSON.stringify(feedback.feedback_ref));
      expect(delivered).toContain(prepared.request_sha256);
      if (handoff === "unknown") expect(copied[0]).toBe(message?.content[0]?.text);
      expect((await call("hetu.documents.get", {document_id})).revision.sha256).toBe(sha256);
      if (handoff === "copy" || handoff === "unknown") return;

      const outsideQuote = drama ? "INT." : "灯塔";
      const outsideRange = compareTwoChanges ? {byte_start: earlierRange.byte_end, byte_end: earlierRange.byte_end + 1, quote: "\n"}
        : {byte_start: 0, byte_end: Buffer.byteLength(outsideQuote), quote: outsideQuote};
      const outside = await submit({candidates: [candidate("界外", outsideRange)],
        operation_key: "outside", complete: true, missing_items: [], feedback_refs: [feedback.feedback_ref]});
      expect(outside.error.code).toBe("forbidden");
      const replacement = "江岚扣住日记封面的铜扣，指尖碰到一点凉。";
      const secondCandidate = candidate(replacement);
      const feedbackRefs = [feedback.feedback_ref];
      const earlierComment = "把灯塔亮起的时间提前。";
      let earlierOpinionId: string | undefined;
      if (compareTwoChanges) {
        const earlierFeedback = await call("hetu.task_feedback.save", {
          task_ref, intent: "request_changes", public_comment: earlierComment,
          target_refs: [{...feedback.feedback.target_refs[0], range: earlierRange}], selected_refs: [],
          expected_feedback_head: feedback.feedback_ref, operation_key: "earlier-change-feedback",
        });
        secondCandidate.patches.unshift({...earlierRange, replacement: "灯塔在半夜亮起。"});
        feedbackRefs.unshift(earlierFeedback.feedback_ref);
        unavailableOpinion = feedback.feedback_ref;
        earlierOpinionId = earlierFeedback.feedback_ref.feedback_id;
      }
      const editor = host.view.getByRole("textbox", {name: "文稿编辑", exact: true});
      const localEdit = "作者正在编辑，尚未保存。";
      const readBuffer = () => host!.view.locator("#root").evaluate(
        (_, id) => window.hetuDesktop.buffer(id), document_id);
      const workbench = host.view.getByRole("region", {name: "正文工作区", exact: true});
      const notice = workbench.locator(".revision-review-link");
      const liveStatus = workbench.locator('.revision-review-link[role="status"], .revision-review-link [role="status"]');
      if (compareTwoChanges) {
        await host.view.locator("#root").evaluate(async () => {
          const state = await window.hetuDesktop.settings("preferences");
          await window.hetuDesktop.settings("update", {expected_revision: state.revision, patch: {autosave: false}});
        });
        await documentAction(host.view, "编辑");
        await editor.press("ControlOrMeta+End");
        await page.keyboard.insertText(localEdit);
        await expect.poll(async () => (await readBuffer())?.content).toBe(original + localEdit);
        await expect(notice).toContainText("新参考稿");
        // 两个批次都显示“新参考稿”，观察实际播报节点更新与复用。
        await liveStatus.evaluate(node => {
          node.dataset.liveRegion = "original";
          const observer = new MutationObserver(() => {
            node.dataset.announcements = String(Number(node.dataset.announcements) + 1);
          });
          node.dataset.announcements = "0";
          observer.observe(node, {childList: true, characterData: true, subtree: true});
        });
      }
      const second = await submit({candidates: [secondCandidate], operation_key: "revision", complete: transport === "stdio",
        missing_items: transport === "stdio" ? [] : ["第二种措辞"], feedback_refs: feedbackRefs});
      expect(second.status, JSON.stringify(second)).toBe("succeeded");
      await host.view.locator("body").evaluate(() => window.dispatchEvent(new Event("focus")));
      if (compareTwoChanges) {
        await expect(liveStatus).toHaveAttribute("data-announcements", "1", {timeout: 15_000});
        await expect(liveStatus).toHaveAttribute("data-live-region", "original");
        await expect(liveStatus).toHaveAttribute("aria-live", "polite");
        await expect(liveStatus).toHaveText("新参考稿");
        await expect(notice.getByRole("button", {name: "查看改动", exact: true})).toBeVisible();
        await expect(liveStatus.getByRole("button")).toHaveCount(0);
        await expect(editor).toBeFocused();
        await expect(editor).toContainText(localEdit);
        // 等同一批次实际再次读取，再核对没有重复播报。
        const repeatedLookup = page.waitForResponse(response => {
          const request = response.request();
          if (!response.ok() || !new URL(response.url()).pathname.endsWith("/rpc") || request.method() !== "POST") return false;
          const args = request.postDataJSON()?.params?.arguments;
          return args?.method === "tasks" && args.args?.[0] === "list" && args.args?.[2]?.target_document_id === document_id;
        });
        await host.view.locator("body").evaluate(() => window.dispatchEvent(new Event("focus")));
        await (await repeatedLookup).finished();
      }
      await host.view.getByRole("button", {name: "查看改动", exact: true}).click();
      const review = host.view.frameLocator('dialog[aria-label="查看固定参考稿"] iframe[title="任务候选审阅"]');
      const revised = review.getByRole("region", {name: `候选 ${replacement}`});
      await expect(revised).toBeVisible();
      if (compareTwoChanges) {
        await expect(liveStatus).toHaveAttribute("data-announcements", "1");
        await host.view.getByText("采纳到作者正文", {exact:true}).click();
        await host.view.getByRole("combobox", {name:"采纳参考方案"}).selectOption({label:replacement});
        await host.view.getByRole("button", {name:"预览采纳变化"}).click();
        await expect(host.view.getByRole("alert").filter({hasText:"目标正文有未保存的修改"})).toBeVisible();
        await expect(host.view.getByRole("region", {name:"作者决定预览"})).toHaveCount(0);
        expect((await readBuffer()).content).toBe(original + localEdit);
        await host.view.getByText("采纳到作者正文", {exact:true}).click();
      }
      const diff = revised.getByRole("region", {name: "改动", exact: true});
      if (transport === "cli") {
        await expect(review.getByText("第二种措辞", {exact: false})).toBeVisible();
        await diff.getByRole("button", {name: "参考稿", exact: true}).click();
        await expect(diff.locator("del")).toBeHidden();
      } else {
        await expect(diff.locator("del")).toBeVisible();
      }
      if (earlierOpinionId) {
        const retryStatus = diff.getByText("部分意见读取失败。", {exact: true});
        await expect(retryStatus).toBeVisible();
        await expect(retryStatus).toHaveAttribute("aria-live", "polite");
        await expect(diff.locator("ins")).toHaveText("灯塔在半夜亮起。");
        await expect(diff).toContainText(earlierComment);
        await expect(diff).not.toContainText(comment);
        const retry = diff.getByRole("button", {name: "重试读取意见", exact: true});
        const completedReads = opinionReads.get(earlierOpinionId);
        const failedOpinionId = feedback.feedback_ref.feedback_id;
        const failedReads = opinionReads.get(failedOpinionId) ?? 0;
        expect(failedReads).toBeGreaterThan(0);
        const writesBeforeRetry = feedbackWrites;
        const draft = review.getByLabel("补充要求或意见", {exact: true});
        await draft.fill("先保留这条未提交的意见。");
        await page.setViewportSize({width: 320, height: 900});
        await page.evaluate(() => window.harness.context({theme: "dark"}));
        await expect(review.locator("html")).toHaveAttribute("data-theme", "dark");
        const after = diff.getByRole("button", {name: "参考稿", exact: true});
        await after.click();
        const geometry = await review.locator("html").evaluate(root => {
          const clipped = [...root.querySelectorAll<HTMLElement>("button, summary, input, select, textarea")].filter(control => {
            const rect = control.getBoundingClientRect();
            return control.checkVisibility() && (rect.left < -1 || rect.right > root.clientWidth + 1);
          });
          return {width: root.clientWidth, scrollWidth: root.scrollWidth, clipped: clipped.map(control =>
            control.getAttribute("aria-label") || control.textContent?.trim() || control.tagName)};
        });
        expect.soft(geometry.width).toBeLessThanOrEqual(320);
        expect.soft(geometry.scrollWidth).toBeLessThanOrEqual(geometry.width + 1);
        expect.soft(geometry.clipped).toEqual([]);
        const contrast = [];
        for (const control of [retry, after]) {
          const color = await control.evaluate(renderedContrast);
          expect.soft(color.unresolved).toEqual([]);
          expect.soft(color.background[3]).toBe(255);
          expect.soft(color.contrast).toBeGreaterThanOrEqual(4.5);
          contrast.push({label: await control.textContent(), ...color});
        }
        await info.attach("320px 暗色审阅", {body: JSON.stringify({geometry, contrast}), contentType: "application/json"});
        await page.screenshot({path: info.outputPath("revision-retry-dark-320.png")});
        await retry.focus();
        await retry.press("Enter");
        await expect(retry).toBeHidden();
        await expect(diff.getByText("1 / 2 改动", {exact: true})).toBeFocused();
        await expect(after).toHaveAttribute("aria-pressed", "true");
        await expect(diff.locator("ins")).toHaveText("灯塔在半夜亮起。");
        await expect(draft).toHaveValue("先保留这条未提交的意见。");
        expect(opinionReads.get(failedOpinionId)).toBe(failedReads + 1);
        expect(opinionReads.get(earlierOpinionId)).toBe(completedReads);
        expect(feedbackWrites).toBe(writesBeforeRetry);
        await diff.getByRole("button", {name: "下处", exact: true}).click();
        await expect(diff).toContainText(comment);
        await expect(diff).not.toContainText(earlierComment);
        await diff.getByRole("button", {name: "上处", exact: true}).click();
        await expect(diff.locator("ins")).toHaveText("灯塔在半夜亮起。");
        await expect(diff).toContainText(earlierComment);
        await expect(diff).not.toContainText(comment);
        await diff.getByRole("button", {name: "下处", exact: true}).click();
        await expect(diff).toContainText(comment);
        await page.setViewportSize({width: 1280, height: 900});
        await page.evaluate(() => window.harness.context({theme: "light"}));
      }
      await expect(diff.locator("ins")).toContainText(replacement);
      await expect(diff).toContainText(comment);
      expect(await review.locator("body").evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await info.attach("固定选区与提交回执", {body: JSON.stringify({transport, task_ref, request_sha256: prepared.request_sha256,
        feedback_ref: feedback.feedback_ref, range, before: first.data.submission_ref, after: second.data.submission_ref}), contentType: "application/json"});
      await page.screenshot({path: info.outputPath("revision-comparison.png")});
      await host.view.getByRole("button", {name: "返回正文", exact: true}).click();
      await expect(host.view.getByRole("button", {name: "查看改动", exact: true})).toBeFocused();
      if (compareTwoChanges) {
        await expect(editor).toContainText(localEdit);
        await editor.press("ControlOrMeta+z");
        await expect.poll(async () => (await readBuffer())?.content).toBe(original);
        await documentAction(host.view, "阅读");
      }
      await expect(reader).toContainText(quote);
      expect((await call("hetu.documents.get", {document_id})).revision.sha256).toBe(sha256);
      await host.close();
      let rejectNewBatchId: string | undefined;
      let loseAdoptionReply = drama;
      let adoptionCommitCount = 0;
      let adoptionRecovery: Record<string, unknown> | undefined;
      const reopenedPage = await page.context().newPage();
      host = await openWorkbenchHost("stdio", reopenedPage, env, async (method, args, run) => {
        const result = await run();
        if (method === "author" && args[0] === "commit") {
          adoptionCommitCount++;
          if (loseAdoptionReply && result.structuredContent?.value?.status === "succeeded") {
            loseAdoptionReply = false;
            throw Error("隔离验收：采纳已写入，回执中断。");
          }
        }
        if (method === "author" && args[0] === "recover") adoptionRecovery = args[1];
        const request = args[2]?.arguments;
        if (rejectNewBatchId && method === "tasks" && args[0] === "call" && request?.result_path === "/submission_ref" &&
            request.submission_id === rejectNewBatchId) {
          rejectNewBatchId = undefined;
          result.structuredContent.value.structuredContent.data.task_page.value.sha256 = "0".repeat(64);
        }
        return result;
      });
      if (transport === "stdio") {
        await host.view.getByRole("button", {name: `打开作品 ${workTitle}`, exact:true}).click();
        if (drama) {
          await host.view.getByRole("region", {name: "分集目录"}).getByRole("button", {name: /雾港初见/}).click();
        } else {
          await host.view.getByRole("button", {name: "打开章节目录", exact: true}).click();
          await openDirectory(host.view);
          await host.view.getByRole("button", {name: title, exact: true}).click();
        }
      }
      await host.view.getByRole("button", {name: "查看改动", exact: true}).click();
      const reopened = host.view.frameLocator('iframe[title="任务候选审阅"]');
      await expect(reopened.getByRole("region", {name: `候选 ${replacement}`})).toBeVisible({timeout: 15_000});
      if (transport === "stdio") {
        let adoptionTitle = replacement;
        if (!drama) {
          const announcement = reopened.locator('.new-task-result [aria-live="polite"]');
          await expect(announcement).toBeEmpty();
          await announcement.evaluate(node => { node.dataset.testLiveRegion = "original"; });
          adoptionTitle = "江岚扣住日记封面的铜扣，触到冷硬的边缘。";
          const third = await submit({candidates: [candidate(adoptionTitle)], operation_key: "revision-third", complete: true,
            missing_items: [], feedback_refs: [feedback.feedback_ref]});
          expect(third.status, JSON.stringify(third)).toBe("succeeded");
          const draft = reopened.getByLabel("补充要求或意见", {exact: true});
          await draft.fill("留在这版再核对一个细节。");
          await draft.evaluate((field: HTMLTextAreaElement) => field.setSelectionRange(2, 4));
          await reopened.locator("body").evaluate(() => window.dispatchEvent(new Event("focus")));
          const latest = reopened.getByRole("button", {name: "查看改动", exact: true});
          await expect(latest).toHaveCount(1);
          await expect(announcement).toHaveAttribute("data-test-live-region", "original");
          await expect(announcement).toHaveText("新参考稿");
          await expect(draft).toBeFocused();
          expect(await draft.evaluate((field: HTMLTextAreaElement) => [field.selectionStart, field.selectionEnd])).toEqual([2, 4]);
          await expect(reopened.getByRole("region", {name: `候选 ${replacement}`}).getByRole("checkbox")).toBeDisabled();
          await expect(reopened.getByRole("button", {name: "保存选择与意见", exact: true})).toBeDisabled();
          await expect(reopened.getByRole("button", {name: "按此修改", exact: true})).toBeDisabled();
          await latest.click();
          await expect(draft).toHaveValue("留在这版再核对一个细节。");
          await expect(reopened.getByRole("region", {name: `候选 ${replacement}`})).toBeVisible();
          const discard = reopened.getByRole("button", {name: "放弃未保存选择并读取最新结果", exact: true});
          rejectNewBatchId = third.data.submission_ref.submission_id;
          await discard.click();
          await expect(reopened.getByRole("status").filter({hasText: "固定成果摘要变化"})).toBeVisible();
          await expect(draft).toHaveValue("留在这版再核对一个细节。");
          await expect(reopened.getByRole("region", {name: `候选 ${replacement}`})).toBeVisible();
          await discard.click();
          const heading = reopened.getByRole("heading", {name: adoptionTitle, exact: true});
          await expect(heading).toBeFocused({timeout: 15_000});
          await expect(reopened.getByRole("region", {name: `候选 ${replacement}`})).toHaveCount(0);
          await expect(draft).toHaveValue("");
        }
        await host.view.getByText("采纳到作者正文", {exact: true}).click();
        const adoption = host.view.getByRole("combobox", {name: "采纳参考方案"});
        await expect(adoption.getByRole("option", {name: adoptionTitle, exact: true})).toHaveCount(1);
        await adoption.selectOption({label: adoptionTitle});
        await host.view.getByText("只采纳部分内容", {exact: true}).click();
        await host.view.getByRole("button", {name: "读取局部采纳对照"}).click();
        const portion = "江岚扣住日记封面的铜扣";
        await host.view.getByRole("region", {name: "局部采纳参考稿", exact: true}).evaluate(selectReaderText, portion);
        await host.view.getByRole("region", {name: "局部采纳目标正文", exact: true}).evaluate(selectReaderText, "江岚合上旧日记");
        await host.view.getByRole("button", {name: "预览选中片段"}).click();
        if (compareTwoChanges) {
          const base = await call("hetu.documents.get", {document_id});
          // 模拟预览打开后，另一编辑面持久化同章的恢复稿。
          await host.view.locator("#root").evaluate((_, record) => window.hetuDesktop.buffer(record.id, {
            content: record.base.content + record.edit, base: record.base, work_ref: record.work,
          }), {id: document_id, base, work, edit:localEdit});
          await host.view.getByRole("button", {name: "确认此预览"}).click();
          await expect(host.view.getByRole("alert").filter({hasText:"目标正文有未保存的修改"})).toBeVisible();
          expect((await call("hetu.documents.get", {document_id})).revision.sha256).toBe(sha256);
          expect((await call("hetu.documents.lifecycle", {document_id})).adoptions).toHaveLength(0);
          expect((await readBuffer()).content).toBe(original + localEdit);
          await host.view.locator("#root").evaluate((_, id) => window.hetuDesktop.buffer(id, null), document_id);
        }
        await host.view.getByRole("button", {name: "确认此预览"}).click();
        const adoptedContent = original.replace("江岚合上旧日记", portion);
        await expect.poll(async () => (await call("hetu.documents.get", {document_id})).content).toBe(
          adoptedContent,
        );
        const lifecycle = await call("hetu.documents.lifecycle", {document_id});
        expect(lifecycle.adoptions).toHaveLength(1);
        expect(lifecycle.finalizations).toHaveLength(0);
        const adopted = await call("hetu.documents.get", {document_id});
        if (drama) {
          const recover = host.view.getByRole("button", {name: "恢复原采纳", exact: true});
          await expect(recover).toBeVisible({timeout: 15_000});
          expect(loseAdoptionReply).toBe(false);
          await expect(host.view.getByRole("button", {name: "确认此预览", exact: true})).toHaveCount(0);
          await host.view.getByRole("button", {name:"返回正文", exact:true}).click();
          await host.view.getByRole("button", {name:"查看改动", exact:true}).press("Enter");
          await host.view.getByText("采纳到作者正文", {exact:true}).click();
          await expect(recover).toBeVisible();
          const original = await host.view.locator("#root").evaluate((_, id) =>
            window.hetuDesktop.author("journal", {document_id:id}), document_id);
          await recover.press("Enter");
          await expect(recover).toHaveCount(0);
          expect(adoptionCommitCount).toBe(1);
          expect(adoptionRecovery).toEqual({document_id, operation_key: original.input.operation_key});
          expect((await call("hetu.documents.lifecycle", {document_id})).adoptions).toEqual(lifecycle.adoptions);
        }
        await host.view.getByRole("button", {name: "返回正文", exact: true}).click();
        await expect(host.view.getByRole("button", {name: "查看改动", exact: true})).toBeFocused();
        if (drama) {
          expect(adopted.revision.source_format).toBe("fountain");
          await expect(host.view.getByRole("tab", {name: "阅读", exact: true})).toHaveAttribute("aria-selected", "true");
          await expect(host.view.getByRole("article", {name: "分集剧本"})).toContainText(portion);
          await documentAction(host.view, "比较修订与定稿");
          const inspector = host.view.getByRole("dialog", {name: "文稿详情", exact: true});
          await inspector.getByText("检查与定稿 尚未定稿", {exact: true}).click();
          await inspector.getByRole("button", {name: "检查当前修订", exact: true}).click();
          const comments = "已通读该版分集，保留调整后的动作和原对白。";
          const coverage = "已核对两场的行动、对白和连续性。";
          await inspector.getByRole("textbox", {name: "定稿理由", exact: true}).fill(comments);
          await inspector.getByRole("textbox", {name: "人工核对说明", exact: true}).fill(coverage);
          await inspector.getByRole("button", {name: "预览定稿", exact: true}).click();
          const decision = inspector.getByRole("region", {name: "作者决定预览", exact: true});
          await expect(decision).toContainText(portion);
          expect((await call("hetu.documents.lifecycle", {document_id})).finalizations).toHaveLength(0);
          await decision.getByRole("button", {name: "确认此预览", exact: true}).click();
          await expect(inspector.getByText("检查与定稿 当前修订已定稿", {exact: true})).toBeVisible();
          const finalized = await call("hetu.documents.get", {document_id});
          expect(finalized.document.approved_revision_id).toBe(adopted.revision.revision_id);
          expect(finalized.revision.sha256).toBe(adopted.revision.sha256);
          expect(finalized.content).toBe(adoptedContent);
          const history = await call("hetu.documents.lifecycle", {document_id});
          expect(history.adoptions).toEqual(lifecycle.adoptions);
          expect(history.finalizations).toMatchObject([{
            decision: "confirmed",
            document_ref: {document_id, revision_id: adopted.revision.revision_id, sha256: adopted.revision.sha256},
            comments,
            coverage_acknowledgement: coverage,
          }]);
        } else {
          await host.view.locator("#root").evaluate(async () => {
            const preferences = await window.hetuDesktop.settings("preferences");
            await window.hetuDesktop.settings("update", {expected_revision: preferences.revision, patch: {autosave: false}});
          });
          const continuedEditor = host.view.getByRole("textbox", {name: "文稿编辑", exact: true});
          await expect(continuedEditor).toContainText(portion);
          await continuedEditor.press("ControlOrMeta+End");
          const afterAdoption = "采纳后继续写。";
          await reopenedPage.keyboard.insertText(afterAdoption);
          await host.view.getByRole("button", {name: "保存修订", exact: true}).click();
          await expect.poll(async () => (await call("hetu.documents.get", {document_id})).content).toBe(adoptedContent + afterAdoption);
        }
      }
    } finally {
      await host?.close();
      await mcp?.close();
      await author.close();
    }
  });
}
