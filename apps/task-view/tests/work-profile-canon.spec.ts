import {test, expect} from "@playwright/test";
import {mkdir, mkdtemp, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {fixtureBinary, machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {AppServer} from "../../desktop/src/main/rpc.ts";
import {navigate} from "../../desktop/tests/navigation.ts";
import {openWorkbenchHost} from "./workbench-host.ts";

test("stdio 320px 作品资料和设定读取恢复，保存后回读同一作品", async ({page}, info) => {
  test.setTimeout(120000);
  const folder = await mkdtemp(path.join(tmpdir(), "hetu-profile-canon-"));
  const workspace = path.join(folder, "work"), profile = path.join(folder, "profile"), collaboration = path.join(folder, "collaboration");
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
  const {novel} = JSON.parse(fixture.stdout);
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [
    {path: workspace, workspace_id: novel.workspace_id, works: [{work_ref: novel, title: "默认小说"}]},
  ]}));
  await page.setViewportSize({width: 320, height: 900});
  const profileReads: unknown[] = [];
  let failCanon = true;
  const host = await openWorkbenchHost("stdio", page, {
    HETU_DESKTOP_PROFILE: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "LocalSettings"),
    HETU_PLUGIN_STATE_DIR: profile, HETU_COLLABORATION_DIR: collaboration, HETU_PLUGIN_NODE: process.execPath,
    HETU_APP_SERVER: machineBinary("hetu-app-server"), HETU_CLI: machineBinary("hetu"),
  }, async (method, args, run) => {
    if (method === "read" && args[0] === "hetu.works.get") {
      profileReads.push(args[1].work_ref);
      if (profileReads.length === 1) throw new Error("作品资料读取中断");
    }
    if (method === "canon" && args[0] === "get" && failCanon) {
      failCanon = false;
      throw new Error("作品设定读取中断");
    }
    return run();
  });
  const {view} = host;
  const authorName = "隔离验收作者", characterName = "江岚", description = "从旧灯塔借来的日记，是她唯一的线索。";
  try {
    await page.evaluate(() => window.harness.context({theme: "dark"}));
    await expect(view.locator("html")).toHaveAttribute("data-effective-appearance", "dark");
    await view.getByRole("button", {name: "打开作品 默认小说", exact: true}).press("Enter");
    const profileRegion = view.getByRole("region", {name: "当前作品资料", exact: true});
    await expect(profileRegion.getByRole("alert")).toContainText("作品资料读取中断");
    await view.getByRole("button", {name: "刷新作品资料", exact: true}).press("Enter");
    const editProfile = view.getByRole("button", {name: "编辑资料", exact: true});
    await expect(editProfile).toBeEnabled();
    expect(profileReads.slice(0, 2)).toEqual([novel, novel]);
    await editProfile.press("Enter");
    const profileDialog = view.getByRole("dialog", {name: "编辑作品资料", exact: true});
    await profileDialog.getByRole("textbox", {name: "作者", exact: true}).fill(authorName);
    await profileDialog.getByRole("button", {name: "保存资料", exact: true}).press("Enter");
    await expect(profileDialog).toHaveCount(0);
    await expect(profileRegion).toContainText(authorName);
    await page.screenshot({path: info.outputPath("profile-dark-320.png")});

    await view.getByRole("button", {name: "项目导航", exact: true}).press("Enter");
    await navigate(view, "作品设定");
    const canon = view.getByRole("region", {name: "作品设定", exact: true});
    await expect(canon.getByRole("alert")).toContainText("作品设定读取中断");
    await view.getByRole("button", {name: "刷新作品设定", exact: true}).press("Enter");
    await expect(canon.getByRole("heading", {name: "还没有人物设定", exact: true})).toBeVisible();
    await expect(view.locator(".workbench-notice").filter({hasText: "作品设定读取中断"})).toHaveCount(0);
    await view.locator('summary[aria-label="更多设定操作"]').press("Enter");
    await view.getByRole("button", {name: "新增人物", exact: true}).press("Enter");
    const editor = view.getByRole("dialog", {name: "新增人物设定", exact: true});
    await editor.getByRole("textbox", {name: "名称", exact: true}).fill(characterName);
    await editor.getByRole("textbox", {name: "描述", exact: true}).fill(description);
    await editor.getByRole("button", {name: "保存设定", exact: true}).press("Enter");
    await expect(editor).toHaveCount(0);

    const card = canon.getByRole("button", {name: "查看" + characterName, exact: true});
    await card.press("Enter");
    const detail = view.getByRole("dialog", {name: "设定详情", exact: true});
    await expect(detail).toContainText(description);
    await page.screenshot({path: info.outputPath("canon-detail-dark-320.png")});
    const title = await detail.getByRole("heading", {name: characterName, exact: true}).boundingBox();
    const action = await detail.getByRole("button", {name: "让 AI 处理", exact: true}).boundingBox();
    const close = detail.getByRole("button", {name: "关闭设定详情", exact: true});
    expect(title!.y + title!.height).toBeLessThan(action!.y);
    expect((await close.boundingBox())!.y).toBeCloseTo(title!.y, 0);
    const overflow = await detail.evaluate(el => el.scrollWidth > el.clientWidth + 1);
    expect(overflow).toBe(false);
    await close.press("Enter");
    await expect(card).toBeFocused();

    const core = await AppServer.open(machineBinary("hetu-app-server"), workspace);
    try {
      const call = (action: string) => core.request("workspace/request", {action, contract_revision: "1", input: {work_ref: novel}});
      const [savedProfile, savedCanon] = await Promise.all([call("hetu.works.get"), call("hetu.blueprints.get")]);
      expect(savedProfile.status, JSON.stringify(savedProfile)).toBe("succeeded");
      expect(savedProfile.data.record.metadata.author_name).toBe(authorName);
      expect(savedCanon.status, JSON.stringify(savedCanon)).toBe("succeeded");
      expect(savedCanon.data.blueprint.characters).toEqual([expect.objectContaining({name: characterName, description})]);
    } finally {
      await core.close();
    }
  } finally {
    await host.close();
  }
});
