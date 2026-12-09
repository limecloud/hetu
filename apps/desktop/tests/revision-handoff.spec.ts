import {expect, test, _electron as electron, type ElectronApplication, type Page} from "@playwright/test";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {spawnSync} from "node:child_process";
import {mkdir, writeFile} from "node:fs/promises";
import path from "node:path";
import {AppServer} from "../src/main/rpc.ts";
import {fixtureBinary, machineBinary} from "./acceptance-paths.ts";
import {closeApplication, documentAction, openDirectory, selectReaderText} from "./navigation.ts";

for (const transport of ["MCP", "CLI"] as const) {
  test(`独立桌面从小说选区接续 ${transport} 返稿，保留编辑和重开后的固定批次`, async ({}, info) => {
    test.setTimeout(120_000);
    const root = info.outputPath("fixture");
    const workspace = path.join(root, "work");
    const profile = path.join(root, "profile");
    const collaboration = path.join(root, "collaboration");
    await mkdir(profile, {recursive: true});
    const seed = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
    expect(seed.status, seed.error?.message ?? seed.stderr).toBe(0);
    const {novel, document: seedDocument} = JSON.parse(seed.stdout);
    const {document_id, title} = seedDocument.document;
    await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [{
      path: workspace, workspace_id: novel.workspace_id, works: [{work_ref: novel, title: "默认小说"}],
    }]}));

    const env = {...process.env, HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
      HETU_COLLABORATION_DIR: collaboration, HETU_LOCAL_SETTINGS_DIR: path.join(root, "settings")};
    const packaged = process.env.HETU_PACKAGED_APP;
    const start = () => electron.launch(packaged ? {executablePath: packaged, args: [], env} : {
      args: [path.resolve(import.meta.dirname, "..")], env: {...env, HETU_APP_SERVER: machineBinary("hetu-app-server"),
        HETU_CLI: machineBinary("hetu"), HETU_MCP: machineBinary("hetu-mcp"), HETU_PLUGIN_NODE: process.execPath},
    });
    const openChapter = async (page: Page) => {
      await page.setViewportSize({width: transport === "MCP" ? 1360 : 760, height: 900});
      await page.emulateMedia({colorScheme: transport === "MCP" ? "light" : "dark"});
      await page.getByRole("button", {name: "打开作品 默认小说", exact: true}).click();
      await openDirectory(page);
      await page.getByRole("button", {name: title, exact: true}).click();
      const backdrop = page.getByRole("button", {name: "关闭会话导航", exact: true});
      if (await backdrop.isVisible()) await backdrop.click();
    };

    const author = await AppServer.open(machineBinary("hetu-app-server"), workspace);
    const call = async (action: string, input: unknown) => {
      const result = await author.request("workspace/request", {action, input, contract_revision: "1"});
      expect(result.status, JSON.stringify(result)).toBe("succeeded");
      return result.data;
    };
    const readChapter = () => call("hetu.documents.get", {document_id});
    let app: ElectronApplication | undefined;
    let client: Client | undefined;
    try {
      const original = await readChapter();
      const {revision_id, sha256} = original.revision;
      const quote = "江岚合上旧日记。🌿";
      const offset = original.content.indexOf(quote);
      expect(offset).toBeGreaterThanOrEqual(0);
      const byte_start = Buffer.byteLength(original.content.slice(0, offset));
      const range = {byte_start, byte_end: byte_start + Buffer.byteLength(quote), quote};
      const preview = await call("hetu.creative_tasks.preview_prompt", {
        scope_ref: {kind: "workspace", id: novel.workspace_id}, work_ref: novel, task_kind: "revision",
        brief: "调整江岚手中的日记，保留灯塔和时间。", candidate_limit: 2,
        input_refs: [{kind: "document", document_id, revision_id}], target_ref: {document_id, revision_id, sha256},
        edit_scope: {document_id, revision_id, ranges: [range]}, client_adapter: "codex", language_tag: "zh-CN",
      });
      const {task_ref, request_sha256} = await call("hetu.creative_tasks.prepare", {
        ...preview.prepare_input, operation_key: "desktop-chapter-revision",
      });
      if (transport === "MCP") {
        client = new Client({name: "desktop-revision-handoff", version: "1"});
        await client.connect(new StdioClientTransport({command: machineBinary("hetu-mcp"),
          args: ["--workspace", workspace, "--task", task_ref.task_id], env: env as Record<string, string>, stderr: "ignore"}));
      }
      const submit = async (replacement: string, operation_key: string, feedback_refs?: unknown[]) => {
        const complete = feedback_refs ? transport === "MCP" : transport === "CLI";
        const missing_items = complete ? [] : ["第二种措辞"];
        const input = {task_ref, request_sha256, operation_key, complete, missing_items,
          provenance: {client: "desktop-acceptance", skill_version: "1"}, ...(feedback_refs ? {feedback_refs} : {}),
          candidates: [{kind: "text", title: replacement, source_format: "markdown", source_ref_indices: [0],
            patches: [{...range, replacement}]}]};
        const result = client ? (await client.callTool({name: "hetu_submit_creative_result", arguments: input})).structuredContent
          : JSON.parse(spawnSync(machineBinary("hetu"), ["--workspace", workspace, "--task", task_ref.task_id,
            "call", "hetu.creative_tasks.submit_result", "--input", "-"], {input: JSON.stringify(input), encoding: "utf8", env}).stdout);
        expect(result.status, JSON.stringify(result)).toBe("succeeded");
        return result.data.submission_ref;
      };
      const firstBatch = await submit("江岚捧着日记。", "desktop-first");
      app = await start();
      const page = await app.firstWindow();
      await openChapter(page);
      await page.evaluate(async () => {
        const settings = await window.hetuDesktop.settings("preferences");
        await window.hetuDesktop.settings("update", {expected_revision: settings.revision, patch: {autosave: false}});
      });
      // 截取隔离工作台的复制请求，避免覆盖作者的系统剪贴板。
      await app.evaluate(({ipcMain}) => {
        (ipcMain as any)._invokeHandlers.set("desktop:copy", (_event: unknown, text: string) => {
          (globalThis as any).__revisionHandoffPrompt = text;
        });
      });

      await documentAction(page, "阅读");
      const reader = page.locator(".manuscript-scroll .reader:visible");
      const workbench = page.getByRole("region", {name: "正文工作区", exact: true});
      const status = workbench.locator(".revision-review-link:visible");
      const announcement = status.getByRole("status");
      await expect(reader).toContainText(quote);
      await expect(announcement).toHaveText(transport === "MCP" ? "部分参考稿可查看" : "新参考稿");
      await announcement.evaluate(node => {node.dataset.liveRegion = "original";});
      await reader.evaluate(selectReaderText, quote);
      await page.getByRole("button", {name: "提意见", exact: true}).click();
      const handoff = page.getByRole("dialog", {name: "返工交接", exact: true});
      const comment = "保持动作，补上日记铜扣的触感。";
      await handoff.getByRole("textbox").fill(comment);
      await handoff.getByRole("button", {name: "按此修改", exact: true}).click();
      await expect(handoff).toContainText(quote);
      await handoff.getByRole("button", {name: "复制继续提示词", exact: true}).click();
      await expect(handoff.getByRole("status")).toHaveText("已复制继续提示词");
      await handoff.getByRole("button", {name: "返回选区", exact: true}).click();
      const journal = await call("hetu.task_feedback.list", {task_ref});
      expect(journal.feedback).toHaveLength(1);
      const [feedback] = journal.feedback;
      expect(feedback.feedback.public_comment).toBe(comment);
      expect(feedback.feedback.target_refs[0].range).toEqual(range);
      const copied = await app.evaluate(() => (globalThis as any).__revisionHandoffPrompt);
      expect(copied).toContain(JSON.stringify(feedback.feedback_ref));
      expect(copied).toContain(request_sha256);

      await documentAction(page, "编辑");
      const editor = page.getByRole("textbox", {name: "文稿编辑", exact: true});
      await editor.focus();
      const draft = "当前编辑，尚未保存。";
      await page.keyboard.insertText(draft);
      const replacement = "江岚扣住日记封面的铜扣，指尖碰到一点凉。";
      const batch = await submit(replacement, "desktop-revision", [feedback.feedback_ref]);
      expect(batch.submission_id).not.toBe(firstBatch.submission_id);
      const openReview = status.getByRole("button", {name: "查看改动", exact: true});
      await expect(announcement).toHaveText(transport === "MCP" ? "新参考稿" : "部分参考稿可查看", {timeout: 20_000});
      await expect(announcement).toHaveAttribute("data-live-region", "original");
      await expect(announcement.getByRole("button")).toHaveCount(0);
      await expect(editor).toBeFocused();
      await expect(editor).toContainText(draft);
      if (transport === "CLI") await page.setViewportSize({width: 620, height: 900});
      await openReview.click();
      const dialog = page.getByRole("dialog", {name: "查看固定参考稿", exact: true});
      const review = dialog.frameLocator('iframe[title="任务候选审阅"]');
      const changes = review.getByRole("region", {name: `候选 ${replacement}`}).getByRole("region", {name: "改动", exact: true});
      await expect(changes).toContainText(comment);
      if (transport === "CLI") {
        await expect(review.getByText("第二种措辞", {exact: false})).toBeVisible();
        await changes.getByRole("button", {name: "参考稿", exact: true}).click();
        await expect(changes.locator("del")).toBeHidden();
      } else {
        await expect(changes.locator("del")).toBeVisible();
      }
      await expect(changes.locator("ins")).toContainText(replacement);
      expect(await review.locator("body").evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await page.screenshot({path: info.outputPath("revision-comparison.png")});
      await dialog.getByRole("button", {name: "返回正文", exact: true}).click();
      await expect(openReview).toBeFocused();
      await expect(editor).toContainText(draft);
      expect((await readChapter()).revision.sha256).toBe(sha256);
      await closeApplication(app);

      app = await start();
      const reopened = await app.firstWindow();
      await openChapter(reopened);
      await reopened.getByRole("region", {name: "正文工作区", exact: true}).getByRole("button", {name: "查看改动", exact: true}).click();
      await expect(reopened.frameLocator('iframe[title="任务候选审阅"]').getByRole("region", {name: `候选 ${replacement}`})).toBeVisible();
      await info.attach("固定选区与两次提交", {body: JSON.stringify({transport, range, task_ref, request_sha256,
        feedback_ref: feedback.feedback_ref, before: firstBatch, after: batch}), contentType: "application/json"});
    } finally {
      try {if (app) await closeApplication(app);} finally {
        try {await client?.close();} finally {await author.close();}
      }
    }
  });
}
