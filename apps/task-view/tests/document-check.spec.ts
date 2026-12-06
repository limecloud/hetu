import {cpus, release, totalmem} from "node:os";
import {writeFile} from "node:fs/promises";
import path from "node:path";
import {expect, test} from "@playwright/test";
import {AppServer} from "../../desktop/src/main/rpc.ts";
import {machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {prepareEditorPerformance} from "../../desktop/tests/editor-performance-workbench.ts";
import {documentAction} from "../../desktop/tests/navigation.ts";
import {openWorkbenchHost} from "./workbench-host.ts";

test("十万汉字规则检查显示已扫描范围和实际停止原因", async ({page}, info) => {
  test.setTimeout(120_000);
  const {documentId, source, workspace, profile, collaboration} = await prepareEditorPerformance();
  const core = await AppServer.open(machineBinary("hetu-app-server"), workspace);
  const call = async (action: string, input: unknown, expectedStatus = "succeeded") => {
    const response = await core.request("workspace/request", {action, input, contract_revision: "1"});
    expect(response.status, response.error?.message).toBe(expectedStatus);
    return response.data;
  };
  const installRule = async (index: number, term: string) => {
    const blueprint = await call("hetu.blueprints.get", {});
    await call("hetu.blueprints.save", {
      expected: {revision: blueprint.revision, sha256: blueprint.sha256},
      typed_changes: [{type: "upsert_rule", entity: {
        rule_id: `rule_0000000${index}-1111-4111-8111-111111111111`, revision: 1,
        type: "forbidden_term", severity: "warning", exception_policy: "author_review",
        scope: {packages: ["novel"], document_ids: [documentId], entity_refs: []},
        parameters: {terms: [term], exceptions: [], case_sensitive: true}, rationale: "隔离样本词条核对。",
      }}],
      operation_key: `check-rule-${index}`,
    });
  };
  let host: Awaited<ReturnType<typeof openWorkbenchHost>> | undefined;
  const samples: {status: string; elapsed_ms: number; visible_ms?: number; scanned_bytes: number; enabled_rules: number; executed_rules: number; budget_stop: string | null}[] = [];
  const reports: any[] = [];
  try {
    const baseline = await call("hetu.documents.get", {document_id: documentId});
    const term = "终潮信";
    const content = source.slice(0, -term.length) + term;
    expect(content.match(/\p{Script=Han}/gu)).toHaveLength(100_000);
    const fixed = await call("hetu.documents.save", {
      document_id: documentId, base_revision_id: baseline.revision.revision_id,
      source_format: "markdown", content, operation_key: "fixed-check-source",
    });
    await installRule(1, term);
    await page.setViewportSize({width: 1280, height: 900});
    host = await openWorkbenchHost("stdio", page, {
      ...process.env, HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
      HETU_LOCAL_SETTINGS_DIR: path.join(profile, "settings"), HETU_COLLABORATION_DIR: collaboration,
    }, async (method, args, run) => {
      if (method !== "author" || args[0] !== "check") return run();
      const started = performance.now();
      const response = await run();
      const elapsed_ms = performance.now() - started;
      const report = response.structuredContent?.value?.data?.report;
      if (report) {
        reports.push(report);
        samples.push({
          status: report.status, elapsed_ms, scanned_bytes: report.coverage.scanned_bytes,
          enabled_rules: report.coverage.enabled_rules.length, executed_rules: report.coverage.executed_rules.length,
          budget_stop: report.coverage.budget_stop,
        });
      }
      return response;
    });
    const view = host.view;
    await view.getByRole("button", {name: "打开作品 默认小说", exact: true}).click();
    await view.getByRole("button", {name: "打开章节目录", exact: true}).click({timeout: 30_000});
    await expect(view.locator(".manuscript-title h1")).toBeVisible({timeout: 30_000});
    await documentAction(view, "比较修订与定稿");
    const inspector = view.getByRole("dialog", {name: "文稿详情"});
    await inspector.getByText("检查与定稿 尚未定稿", {exact: true}).click();
    const check = inspector.getByRole("button", {name: "检查当前修订", exact: true});
    const coverage = inspector.getByRole("status", {name: "检查覆盖"});
    await check.evaluate(button => {
      button.addEventListener("click", () => {
        const panel = button.closest(".lifecycle")!;
        const resultText = () => panel.querySelector('[aria-label="检查覆盖"]')?.textContent;
        const previous = resultText();
        const start = performance.now();
        const observer = new MutationObserver(() => {
          if (resultText() && resultText() !== previous) {
            performance.measure("visible-check", {start});
            observer.disconnect();
          }
        });
        observer.observe(panel, {childList: true, subtree: true, characterData: true});
      });
    });
    await check.press("Enter");
    await expect(coverage).toContainText("本次检查已完成。", {timeout: 15_000});
    const total = Buffer.byteLength(content);
    const budget = total.toLocaleString("zh-CN");
    await expect(coverage).toContainText(`正文扫描 ${budget} / ${budget} 字节`);
    await expect(coverage).toContainText("执行规则 2 / 2 条");
    const complete = reports[0];
    expect(complete.coverage.budget_stop).toBeNull();
    const termFindings = complete.findings.filter((finding: {message_key: string}) => finding.message_key === "validation.forbidden_term");
    expect(termFindings).toHaveLength(1);
    expect(termFindings[0].source_refs[0]).toMatchObject({
      document_id: documentId, revision_id: fixed.revision.revision_id,
      byte_start: total - Buffer.byteLength(term), byte_end: total, quote: term,
    });

    await installRule(2, "江岚");
    await check.press("Enter");
    await expect(coverage).toContainText("已完成部分检查。", {timeout: 15_000});
    await expect(coverage).toContainText("已达到问题记录数量上限。");
    await expect(coverage).toContainText(`正文扫描 ${budget} / ${budget} 字节`);
    expect(reports).toHaveLength(2);
    expect(reports[1].coverage.budget_stop).toBe("max_findings");
    for (const report of reports) {
      expect(report.input_snapshot.source_revisions).toMatchObject([{
        document_id: documentId, revision_id: fixed.revision.revision_id, sha256: fixed.revision.sha256, size_bytes: total,
      }]);
      const status = report.status === "partial" ? "partial" : "succeeded";
      expect((await call("hetu.reports.get", {report_id: report.report_id}, status)).report).toEqual(report);
    }
    const after = await call("hetu.documents.get", {document_id: documentId});
    expect(after.content).toBe(content);
    expect(after.revision.sha256).toBe(fixed.revision.sha256);
    expect(await inspector.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
    const visible = await check.evaluate(() => performance.getEntriesByName("visible-check").map(entry => entry.duration));
    expect(visible).toHaveLength(2);
    for (const [index, sample] of samples.entries()) {
      sample.visible_ms = visible[index];
      expect.soft(sample.elapsed_ms).toBeLessThanOrEqual(5_000);
      expect.soft(sample.visible_ms).toBeLessThanOrEqual(5_000);
    }
  } finally {
    const evidence = JSON.stringify({
      platform: process.platform, arch: process.arch, os_release: release(), cpu: cpus()[0]?.model,
      memory_bytes: totalmem(), surface: "MCP App over stdio", han_characters: 100000,
      method: "宿主收到检查请求至真实 MCP 回执，以及浏览器点击至覆盖摘要变化", samples,
    }, null, 2);
    await writeFile(info.outputPath("document-check-performance.json"), evidence);
    await info.attach("document-check-performance", {contentType: "application/json", body: evidence});
    try { await host?.close(); } finally { await core.close(); }
  }
});
