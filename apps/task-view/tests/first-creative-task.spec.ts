import { expect, test } from "@playwright/test";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { machineBinary } from "../../desktop/tests/acceptance-paths.ts";
import { navigate } from "../../desktop/tests/navigation.ts";
import { codexWorkbench } from "./codex-workbench.ts";
import { openWorkbenchHost } from "./workbench-host.ts";

for (const transport of ["stdio", "codex"] as const) {
  test(`${transport} 首次创作保存两个开篇候选，审阅后在新会话接续原任务`, async ({ page }, info) => {
    const codex = process.env.HETU_ACCEPT_CODEX_BINARY;
    test.skip(transport === "codex" && !codex, "需指定官方 Codex CLI");
    test.setTimeout(120_000);
    const directory = await mkdtemp(path.join(tmpdir(), "hetu-first-creative-task-"));
    const collaboration = path.join(directory, "collaboration");
    const env = {
      HETU_COLLABORATION_DIR: collaboration,
      HETU_LOCAL_SETTINGS_DIR: path.join(directory, "settings"),
      HETU_DESKTOP_PROFILE: path.join(directory, "profile"),
      HETU_PLUGIN_STATE_DIR: path.join(directory, "plugins"),
      HETU_PLUGIN_ACCESS_DIR: path.join(directory, "access"),
      HETU_PLUGIN_NODE: process.execPath,
    };
    const mcp = machineBinary("hetu-mcp");
    async function connect() {
      if (transport === "codex") return codexWorkbench(codex!, mcp, env);
      const client = new Client({ name: "hetu-first-creative-task", version: "1" }, {
        capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
      });
      await client.connect(new StdioClientTransport({
        command: mcp, args: ["--client", "codex", "--collaboration-dir", collaboration],
        env: { ...process.env, ...env }, stderr: "pipe",
      }));
      return client;
    }

    let client = await connect();
    const call = (action: string, input: Record<string, unknown> = {}) =>
      client.callTool({ name: "hetu_call_action", arguments: { action, input } });
    const action = async (name: string, input?: Record<string, unknown>) => {
      const receipt = (await call(name, input)).structuredContent as any;
      expect(receipt?.status, JSON.stringify(receipt)).toBe("succeeded");
      return receipt.data;
    };
    let host: Awaited<ReturnType<typeof openWorkbenchHost>> | undefined;

    try {
      const tools = await client.listTools();
      expect(tools.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: "hetu_call_action" })]));
      const diagnosis = await action("hetu.runtime.inspect");
      expect(diagnosis.runtime_version).toBeTruthy();
      expect(diagnosis.repairs_performed).toBe(false);
      const discovery = await action("hetu.collaboration.inspect", {
        action: "hetu.creation_projects.create", include_schema: true, limit: 1,
      });
      expect(discovery.actions[0].input_schema.properties.brief).toBeTruthy();

      const title = "停电后的第一夜";
      const brief = "社区药师在停电后分配最后一箱药，比较争执开场和清点开场。";
      const project = await action("hetu.creation_projects.create", { brief, locale: "zh-CN", operation_key: "demo-project" });
      const novel = await action("hetu.creation_projects.create_novel", {
        management_ref: project.management_ref, project_id: project.project.project_id, target_path: project.target_path,
        expected: { revision: project.revision, sha256: project.sha256 },
        metadata: { title, author_name: "演示作者", synopsis: brief, genre: "小说", language_tag: "zh-CN", status: "planning" },
        operation_key: "demo-novel",
      });
      const management_ref = novel.workspace_management_ref;
      const preview = await action("hetu.creative_tasks.preview_prompt", {
        management_ref, scope_ref: management_ref.scope_ref, task_kind: "chapter_draft", brief,
        input_refs: [], client_adapter: "codex", language_tag: "zh-CN", candidate_limit: 2,
      });
      const prepared = await action("hetu.creative_tasks.prepare", {
        ...preview.prepare_input, management_ref, operation_key: "demo-opening",
      });
      const task_locator = prepared.task_locator;
      const original = await action("hetu.collaboration.open", { task_locator });
      const task_ref = original.task_ref;
      const provenance = { client: "codex", skill_version: "test-fixture" };
      const candidate = (title: string, content: string) => ({
        kind: "text", title, content, source_format: "markdown", source_ref_indices: [],
      });
      const firstOptions = [
        candidate("楼道里的争执", "灯刚灭，居民就在楼道里争起了最后一箱药。"),
        candidate("安静的清点", "药师把最后一箱药搬到窗边，借应急灯逐盒清点。"),
      ];
      const first = await action("hetu.creative_tasks.submit_result", {
        task_ref, request_sha256: prepared.request_sha256, candidates: firstOptions, complete: true,
        missing_items: [], provenance, operation_key: "demo-first-options",
      });
      expect(first.candidate_refs).toHaveLength(2);

      host = await openWorkbenchHost(transport, page, env);
      await host.view.getByRole("button", { name: `打开作品 ${title}`, exact: true }).click();
      await navigate(host.view, "参考稿审核");
      await host.view.getByRole("combobox", { name: "当前审阅任务", exact: true }).selectOption(task_ref.task_id);
      const view = host.view.frameLocator('iframe[title="任务候选审阅"]');
      for (const option of firstOptions) {
        await expect(view.getByRole("region", { name: `候选 ${option.title}` })).toContainText(option.content);
      }
      const secondOption = view.getByRole("region", { name: "候选 安静的清点" });
      await secondOption.getByRole("checkbox").check();
      const comment = "让药师先作出合理却不讨喜的决定，把争执留到结尾。";
      await view.getByLabel("补充要求或意见").fill(comment);
      await view.getByRole("button", { name: "按此修改", exact: true }).click();
      await expect(view.getByRole("status")).toContainText("修改意见已保存");
      const continuation = await view.getByLabel("继续提示词", { exact: true }).inputValue();
      expect(continuation).toContain(task_ref.task_id);

      await client.close();
      client = await connect();
      const reopened = await action("hetu.collaboration.open", { task_locator });
      expect(reopened.task_ref).toEqual(task_ref);
      const journal = await action("hetu.task_feedback.list", { task_ref });
      expect(journal.feedback).toHaveLength(1);
      const [feedback] = journal.feedback;
      expect(continuation).toContain(feedback.feedback_ref.sha256);
      expect(feedback.feedback.public_comment).toBe(comment);
      expect(feedback.feedback.request_sha256).toBe(prepared.request_sha256);
      expect(feedback.feedback.selected_refs).toEqual([{
        kind: "candidate",
        candidate_ref: { ...first.candidate_refs[1], task_ref: feedback.feedback.task_ref },
      }]);

      const revision = candidate("清点之后", "药师先封起半箱药留给危重病人。门外的人看见封条，才争吵起来。");
      const revised = await action("hetu.creative_tasks.submit_result", {
        task_ref, request_sha256: prepared.request_sha256, candidates: [revision], complete: true, missing_items: [],
        feedback_refs: [feedback.feedback_ref], provenance, operation_key: "demo-follow-up",
      });
      const laterComment = view.getByLabel("补充要求或意见");
      await laterComment.fill("暂存的另一条意见");
      await view.locator("body").evaluate(() => window.dispatchEvent(new Event("focus")));
      const resultLink = view.getByRole("button", { name: "查看改动", exact: true });
      await expect(resultLink).toHaveCount(1);
      await expect(laterComment).toHaveValue("暂存的另一条意见");
      await expect(laterComment).toBeFocused();
      await view.locator("body").evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(resultLink).toHaveCount(1);
      await expect(view.getByRole("region", { name: "候选 安静的清点" })).toBeVisible();
      await view.getByRole("button", { name: "放弃未保存选择并读取最新结果", exact: true }).click();
      await expect(view.getByRole("region", { name: `候选 ${revision.title}` })).toContainText(revision.content);
      await expect(view.getByText("已收到针对这条意见的新方案，请核对修改。", { exact: true })).toBeVisible();
      for (const [index, candidate_ref] of first.candidate_refs.entries()) {
        const old = await action("hetu.creative_tasks.read_candidate", { task_ref, candidate_ref });
        expect(JSON.stringify(old)).toContain(firstOptions[index].content);
      }
      const currentNovel = await action("hetu.novels.get", { management_ref });
      expect(currentNovel.novel.metadata.title).toBe(title);
      expect(currentNovel.novel.chapters).toEqual([]);

      await host.close();
      let failFirstRefresh = true;
      host = await openWorkbenchHost(transport, page, env, async (method, args, run) => {
        if (method === "library" && args[0] === "refresh" && failFirstRefresh) {
          failFirstRefresh = false;
          throw new Error("创作库暂时无法读取");
        }
        return run();
      }, undefined, {task_locator});
      const retry = host.view.getByRole("alert").getByRole("button", {name: "重新读取创作库"});
      await expect(retry).toBeVisible();
      const laterOption = candidate("窗边的交接", "药师请邻居在窗边登记每一份药。🌿");
      const later = await action("hetu.creative_tasks.submit_result", {
        task_ref, request_sha256: prepared.request_sha256, candidates: [laterOption], complete: true,
        missing_items: [], feedback_refs: [feedback.feedback_ref], provenance, operation_key: "demo-later-option",
      });
      const beforeRetry = await action("hetu.task_feedback.list", {task_ref});
      expect(beforeRetry.feedback.map((item: any) => item.feedback_ref)).toEqual([feedback.feedback_ref]);
      await retry.press("Enter");
      await expect(host.view.getByRole("combobox", {name: "当前审阅任务", exact: true})).toHaveValue(task_ref.task_id);
      const resumed = host.view.frameLocator('iframe[title="任务候选审阅"]');
      await expect(resumed.getByRole("region", {name: `候选 ${revision.title}`})).toContainText(revision.content);
      await expect(resumed.getByRole("region", {name: `候选 ${laterOption.title}`})).toHaveCount(0);
      await host.view.getByRole("button", {name: "查看最新成果", exact: true}).press("Enter");
      await expect(resumed.getByRole("region", {name: `候选 ${laterOption.title}`})).toContainText(laterOption.content);
      const current = await action("hetu.creative_tasks.get", {task_ref});
      expect(current.submission_ref.submission_id).toBe(later.candidate_refs[0].submission_id);
      const afterRetry = await action("hetu.collaboration.open", {task_locator});
      expect(afterRetry.task_ref).toEqual(task_ref);
      expect((await action("hetu.task_feedback.list", {task_ref})).feedback).toEqual(beforeRetry.feedback);
      await info.attach("first-creative-task-receipt", {
        body: JSON.stringify({ transport, runtime_version: diagnosis.runtime_version, task_locator,
          first_candidates: first.candidate_refs, feedback_ref: feedback.feedback_ref, revised_candidates: revised.candidate_refs,
          resumed_submission_id: revised.candidate_refs[0].submission_id, latest_submission_ref: current.submission_ref,
          manuscript_chapters: currentNovel.novel.chapters.length, model_turns: 0 }, null, 2),
        contentType: "application/json",
      });
    } finally {
      try { await host?.close(); } finally { await client.close(); }
    }
  });
}
