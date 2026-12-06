import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdir, rename, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { botRecordDigest } from "../../src/main/agent/bot-tools.ts";
import { connectSessionWorkspacePage, sessionWorkspaceHost } from "./session-workspace-host.ts";

test("两处设置读取固定的 Bot 分享内容，选择、替换和关闭保留原候选归属", async ({ page }) => {
  const host = await sessionWorkspaceHost(undefined, false, true);
  try {
    const create = async (name: string) => {
      const result = await host.botRequest({
        method: "create", config: { name, purpose: "整理测试用资料", execution: {
          provider_id: "codex", surface: "gui", model_id: "gpt-6.1-sol"
        } }, operation_key: name
      });
      expect(result.status).toBe("succeeded");
      return result.data.bot_ref;
    };
    const bot = await create("分享测试");
    const other = await create("另一测试 Bot");
    await connectSessionWorkspacePage(page, host, { view: "settings" });
    const send = (input: Record<string, unknown>) =>
      page.evaluate(input => window.hetuDesktop.settings("bots", input), input);
    const home = await send({ method: "home_list", bot_id: bot.bot_id });
    const write = async (file: string, content: string, operation: string, expected?: unknown) => {
      const result = await send({ method: "home_write", expected_ref: bot,
        expected_file_ref: expected ?? home.files.find((row: any) => row.file_ref.path === file).file_ref,
        content, operation_key: operation });
      expect(result.state).toBe("succeeded");
      await send({ method: "home_acknowledge", operation_key: operation });
      return result.file_ref;
    };
    const original = await write("SOUL.md", "固定灵魂\n本机依据 /Users/fixture/private.md", "share-soul");
    await write("MEMORY.md", "本机记忆示例", "share-memory");
    const tools = await send({ method: "tools_list", bot_id: bot.bot_id });
    const tool = await send({ method: "tools_put", expected_ref: bot, expected_tools_ref: tools.tools_ref,
      name: "public_docs", server: { url: "https://tools.example.org/mcp",
        headers: [{ name: "Authorization", value: "fixture-header-value" }] }, operation_key: "share-tool" });
    expect(tool.state, JSON.stringify(tool.error)).toBe("succeeded");
    await send({ method: "tools_acknowledge", operation_key: "share-tool" });
    const skills = await send({ method: "skills_list", bot_id: bot.bot_id });
    const entries = Object.entries({
      "skills/reference/SKILL.md": "---\nname: reference\ndescription: Test references\nallowed-tools: Bash\n---\n分享文稿\n",
      "skills/reference/guide.md": "# 说明",
      "skills/reference/tool.sh": "LOCAL_SCRIPT_MARKER",
    }).map(([path, text]) => ({ path, base64: Buffer.from(text).toString("base64"), sha256: createHash("sha256").update(text).digest("hex") }));
    const skill = await send({ method: "skills_put", expected_ref: bot, expected_skills_ref: skills.skills_ref,
      source_id: "reference", label: "参考技能", files: entries,
      package_sha256: botRecordDigest(Object.fromEntries(entries.map(file => [file.path, file.sha256]))), operation_key: "share-skill" });
    expect(skill.state, JSON.stringify(skill.error)).toBe("succeeded");
    await send({ method: "skills_acknowledge", operation_key: "share-skill" });
    const project = path.join(host.folder, "作品", ".agents", "skills");
    const contained = path.join(project, "project-notes");
    const outside = path.join(host.folder, "outside-skill");
    await mkdir(contained, { recursive: true });
    await mkdir(outside);
    await writeFile(path.join(contained, "SKILL.md"), "---\nname: project-notes\ndescription: A registered project\n---\n已登记项目的固定技能");
    await writeFile(path.join(contained, "reference.md"), "项目文稿");
    await writeFile(path.join(outside, "SKILL.md"), "---\nname: outside\ndescription: Never included\n---\n项目外正文");
    await symlink(outside, path.join(project, "outside"), "dir");
    const currentSkills = await send({ method: "skills_list", bot_id: bot.bot_id });
    const associated = await send({ method: "skills_project_put", expected_ref: bot, expected_skills_ref: currentSkills.skills_ref,
      project_id: host.work.workspace_id, operation_key: "share-project" });
    expect(associated.state, JSON.stringify(associated.error)).toBe("succeeded");
    await send({ method: "skills_acknowledge", operation_key: "share-project" });
    await expect(send({ method: "share_source", expected_ref: bot, memory: [] })).rejects.toThrow("Bot 设置");

    const prepare = (memory: string[] = []) => send({ method: "share_prepare", expected_ref: bot,
      selection: { memory, excluded: [], note: "核对设置" } });
    const first = await prepare();
    const view = (candidate: any, partId: string, botId = bot.bot_id) =>
      send({ method: "share_view", bot_id: botId, candidate_id: candidate.candidate_id, part_id: partId });
    expect(first.flags).toContainEqual({ part_id: "soul", path: "SOUL.md", line: 2, kind: "local_reference" });
    expect(first.parts.find((row: any) => row.kind === "memory").selected).toBe(false);
    expect((await view(first, "memory:MEMORY.md")).documents).toEqual([]);
    await expect(view(first, "soul", other.bot_id)).rejects.toThrow("已失效");
    const skillId = first.parts.find((row: any) => row.kind === "skills" && row.title === "reference").id;
    const skillDocument = await view(first, skillId);
    expect(skillDocument.documents.map((file: any) => file.path)).toEqual(["skills/reference/SKILL.md", "skills/reference/guide.md"]);
    expect(JSON.stringify(skillDocument)).not.toMatch(/Bash|allowed-tools|LOCAL_SCRIPT_MARKER/);
    const projectSkill = first.parts.find((row: any) => row.title === "project-notes");
    expect(projectSkill.selected).toBe(true);
    const outsideSkill = first.parts.find((row: any) => row.title === "outside");
    expect(outsideSkill).toMatchObject({ outside: true, selected: false });
    expect((await view(first, outsideSkill.id)).documents).toEqual([]);
    const projectDocument = await view(first, projectSkill.id);
    expect(projectDocument.documents.map((file: any) => file.path)).toEqual([
      "skills/project-notes/SKILL.md", "skills/project-notes/reference.md"
    ]);
    expect(JSON.stringify(projectDocument)).not.toContain(host.folder);
    expect((await view(first, "tool:public_docs")).documents).toEqual([{ path: "public_docs", content: "https://tools.example.org/mcp" }]);
    await write("SOUL.md", "后来保存的灵魂", "share-soul-revised", original);
    expect((await view(first, "soul")).documents[0].content).toContain("固定灵魂");
    const next = await prepare(["MEMORY.md"]);
    expect(next.sha256).not.toBe(first.sha256);
    await expect(view(first, "soul")).rejects.toThrow("已失效");
    expect((await view(next, "memory:MEMORY.md")).documents[0].content).toBe("本机记忆示例");
    const optIn = (id: string) => send({ method: "share_prepare", expected_ref: bot,
      selection: { memory: [], excluded: [], note: "", outside: [id] } });
    const explicitlyIncluded = await optIn(outsideSkill.id);
    expect(explicitlyIncluded.parts.find((row: any) => row.id === outsideSkill.id).selected).toBe(true);
    expect((await view(explicitlyIncluded, outsideSkill.id)).documents[0].content).toContain("项目外正文");
    const newFolder = path.join(host.folder, "replacement-skill");
    await mkdir(newFolder);
    await writeFile(path.join(newFolder, "SKILL.md"), "---\nname: outside\ndescription: Replacement\n---\n新目标正文");
    const replacementLink = path.join(host.folder, "new-link");
    await symlink(newFolder, replacementLink, "dir");
    await rename(replacementLink, path.join(project, "outside"));
    const retargeted = await optIn(outsideSkill.id);
    const replacementPart = retargeted.parts.find((row: any) => row.title === "outside");
    expect(replacementPart).toMatchObject({ outside: true, selected: false });
    expect(replacementPart.id).not.toBe(outsideSkill.id);
    expect((await view(retargeted, replacementPart.id)).documents).toEqual([]);

    await page.getByRole("tab", { name: "Bots", exact: true }).click();
    await page.locator(".bots-settings-row").filter({ hasText: "分享测试" }).click();
    await page.getByRole("button", { name: "分享预览", exact: true }).click();
    const preview = page.getByRole("region", { name: "Bot 分享预览" });
    await expect(preview.getByRole("button", { name: "记忆 未选中" })).toBeEnabled();
    await preview.getByRole("button", { name: "灵魂", exact: true }).click();
    await expect(preview.locator("pre")).toHaveText("后来保存的灵魂");
    await page.keyboard.press("Escape");
    await expect(preview.getByRole("button", { name: "灵魂", exact: true })).toBeFocused();
    await preview.getByRole("button", { name: "记忆 未选中" }).click();
    const memory = preview.getByRole("checkbox", { name: "分享 MEMORY.md" });
    await memory.click();
    await expect(memory).toBeChecked();
    await preview.getByRole("button", { name: "MEMORY.md", exact: true }).click();
    await expect(preview.locator("pre")).toHaveText("本机记忆示例");
    await page.setViewportSize({ width: 480, height: 640 });
    expect(await preview.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    await page.getByRole("button", { name: "返回 Bot 设置", exact: true }).click();
    await expect(preview).toBeHidden();
    await expect.poll(() => host.calls.filter(row => row.method === "settings" && row.args[1]?.method === "share_release").length).toBeGreaterThan(0);

    await page.setViewportSize({ width: 1280, height: 850 });
    await page.goto(host.url);
    await page.locator(".external-bot-row").filter({ hasText: "分享测试" }).click();
    const bots = page.getByRole("region", { name: "Bots", exact: true });
    await bots.getByRole("button", { name: "Bot 设置", exact: true }).click();
    await bots.getByRole("button", { name: "分享预览", exact: true }).click();
    await expect(preview.getByRole("button", { name: "记忆 未选中" })).toBeEnabled();
    await expect(preview.getByRole("button", { name: "内容检查 未发现常见凭据或本机路径" })).toBeVisible();
    await page.evaluate(() => {
      const original = window.hetuDesktop.settings;
      window.hetuDesktop.settings = (method, input) => method === "bots" && input?.method === "share_status" ?
        Promise.resolve({
          share: { content_sha256: "a".repeat(64) }, link: "https://hetu.test/share/bot/#fixture", pending: false,
          picks: { note: "上次的接收说明", parts: [{ kind: "memory", title: "MEMORY.md" }] }
        }) : original(method, input);
    });
    await preview.getByRole("button", { name: "管理分享链接" }).click();
    await preview.getByRole("button", { name: "恢复上次分享选择" }).click();
    await expect(preview.getByRole("button", { name: "记忆 1 / 1" })).toBeEnabled();
    await expect(preview.getByRole("button", { name: "工具 0 / 1" })).toBeVisible();
    await preview.getByRole("button", { name: "设置说明 已填写" }).click();
    await expect(preview.getByLabel("接收者的设置说明")).toHaveValue("上次的接收说明");
  } finally {
    await page.close();
    await host.close();
  }
});
