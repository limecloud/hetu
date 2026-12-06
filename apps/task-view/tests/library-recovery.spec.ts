import {expect, test} from "@playwright/test";
import {spawnSync} from "node:child_process";
import {mkdir, mkdtemp, readFile, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {fixtureBinary} from "../../desktop/tests/acceptance-paths.ts";
import {openWorkbenchHost} from "./workbench-host.ts";

test("MCP 创作库登记读取失败后可以原位重读", async ({page}) => {
  test.setTimeout(90_000);
  const root = await mkdtemp(path.join(tmpdir(), "hetu-library-recovery-"));
  const profile = path.join(root, "profile");
  const workspace = path.join(root, "work");
  const collaboration = path.join(root, "collaboration");
  const index = path.join(profile, "creative-library.json");
  const malformed = JSON.stringify({schema_version: 1, roots: [null]});
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(fixture.status, fixture.stderr).toBe(0);
  const {novel} = JSON.parse(fixture.stdout);
  await mkdir(profile);
  await writeFile(index, malformed);
  await page.setViewportSize({width: 320, height: 900});
  const {view, close} = await openWorkbenchHost("stdio", page, {...process.env,
    HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
    HETU_LOCAL_SETTINGS_DIR: path.join(profile, "local-settings"), HETU_COLLABORATION_DIR: collaboration,
  });
  try {
    const library = view.getByRole("main", {name: "工作台内容"});
    const warning = library.getByRole("alert");
    const retry = warning.getByRole("button", {name: "重新读取创作库"});
    await expect(warning).toContainText("创作库位置登记无效", {timeout: 15_000});
    await page.evaluate(() => window.harness.context({theme: "dark"}));
    await expect(view.locator("html")).toHaveAttribute("data-effective-appearance", "dark");
    await retry.press("Enter");
    await expect(retry).toBeEnabled();
    expect(await readFile(index, "utf8")).toBe(malformed);
    expect(await warning.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);

    await writeFile(index, JSON.stringify({schema_version: 1, roots: [{path: workspace,
      workspace_id: novel.workspace_id, works: [{work_ref: novel, title: "默认小说"}],
    }]}));
    await retry.press("Enter");
    const work = library.getByRole("button", {name: "打开作品 默认小说", exact: true});
    await expect(work).toBeVisible({timeout: 15_000});
    await expect(warning).toHaveCount(0);
    await work.click();
    await expect(library.getByRole("heading", {name: "作品资料", exact: true})).toBeVisible();
  } finally {
    await close();
  }
});

const routeFailures = [
  {call: "refresh", message: "创作库暂时无法读取", loseReply: false},
  {call: "open", message: "作品暂时无法打开", loseReply: false},
  {call: "open", message: "未收到作品打开结果", loseReply: true},
];
for (const failure of routeFailures) test(`MCP 遇到「${failure.message}」后继续原入口`, async ({page}) => {
  test.setTimeout(90_000);
  const root = await mkdtemp(path.join(tmpdir(), "hetu-library-entry-"));
  const profile = path.join(root, "profile");
  const workspace = path.join(root, "work");
  const collaboration = path.join(root, "collaboration");
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(fixture.status, fixture.stderr).toBe(0);
  const {novel, drama, grants} = JSON.parse(fixture.stdout);
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [{
    path: workspace, workspace_id: novel.workspace_id,
    works: [{work_ref: novel, title: "默认小说"}, {work_ref: drama, title: "默认剧本"}],
  }]}));
  let interrupt = true;
  const opened: unknown[] = [];
  await page.setViewportSize({width: 1280, height: 900});
  const {view, close} = await openWorkbenchHost("stdio", page, {...process.env,
    HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
    HETU_LOCAL_SETTINGS_DIR: path.join(profile, "local-settings"), HETU_COLLABORATION_DIR: collaboration,
  }, async (method, args, run) => {
    if (method === "library" && args[0] === "open") opened.push(args[1].work_ref);
    if (method === "library" && args[0] === failure.call && interrupt) {
      interrupt = false;
      if (failure.loseReply) await run();
      throw new Error(failure.message);
    }
    return run();
  }, undefined, {management_ref: grants.drama});
  try {
    const warning = view.getByRole("alert");
    await expect(warning).toContainText(failure.message);
    expect(opened).toEqual(failure.call === "refresh" ? [] : [drama]);
    await warning.getByRole("button", {name: "重新读取创作库"}).press("Enter");
    await expect(view.getByRole("heading", {name: "作品资料", exact: true})).toBeVisible();
    await expect(view.getByRole("tab", {name: "目录", exact: true})).toHaveAttribute("aria-selected", "true");
    await expect(view.getByRole("region", {name: "分集目录", exact: true})).toBeVisible();
    expect(opened).toEqual(failure.call === "open" && !failure.loseReply ? [drama, drama] : [drama]);
  } finally {
    await close();
  }
});

test("MCP 窄窗可从剧本和视频的作品资料直接打开内容", async ({page}) => {
  test.setTimeout(90_000);
  const root = await mkdtemp(path.join(tmpdir(), "hetu-profile-content-"));
  const profile = path.join(root, "profile");
  const workspace = path.join(root, "work");
  const collaboration = path.join(root, "collaboration");
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
  const {drama, video} = JSON.parse(fixture.stdout);
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [{
    path: workspace, workspace_id: drama.workspace_id,
    works: [{work_ref: drama, title: "默认剧本"}, {work_ref: video, title: "默认视频"}],
  }]}));
  await page.setViewportSize({width: 320, height: 900});
  const {view, close} = await openWorkbenchHost("stdio", page, {...process.env,
    HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
    HETU_LOCAL_SETTINGS_DIR: path.join(profile, "local-settings"), HETU_COLLABORATION_DIR: collaboration,
  });
  try {
    const profile = view.getByRole("region", {name: "当前作品资料", exact: true});
    await view.getByRole("button", {name: "打开作品 默认剧本", exact: true}).press("Enter", {timeout: 20_000});
    await profile.getByRole("button", {name: "打开分集目录", exact: true}).press("Enter", {timeout: 15_000});
    await expect(view.getByRole("main", {name: "文稿工作区", exact: true})).toBeVisible();
    await view.locator(".mcp-work-switcher summary").press("Enter");
    await view.getByRole("button", {name: "返回创作库", exact: true}).press("Enter");
    await view.getByRole("button", {name: "打开作品 默认视频", exact: true}).press("Enter");
    await profile.getByRole("button", {name: "打开视频成果", exact: true}).press("Enter", {timeout: 15_000});
    await expect(view.getByRole("region", {name: "视频作品", exact: true})).toBeVisible();
    await expect(view.getByRole("combobox", {name: "视频分集", exact: true})).toBeVisible();
  } finally {
    await close();
  }
});
