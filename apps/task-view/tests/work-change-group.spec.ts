import {test, expect} from "@playwright/test";
import {mkdir, mkdtemp, rename, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import type {WorkRef} from "@hetu/plugin-sdk";
import {fixtureBinary, machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {AppServer} from "../../desktop/src/main/rpc.ts";
import {navigate} from "../../desktop/tests/navigation.ts";
import {openWorkbenchHost} from "./workbench-host.ts";

for (const surface of ["stdio", "codex"] as const) test(`${surface} 作者跨作品核对固定方案并返回同组`, async ({page}) => {
  test.skip(surface === "codex" && !process.env.HETU_ACCEPT_CODEX_BINARY, "需指定官方 Codex CLI");
  test.setTimeout(120000);
  const directory = await mkdtemp(path.join(tmpdir(), "hetu-review-group-"));
  const profile = path.join(directory, "profile");
  const collaboration = path.join(directory, "session");
  const sourceConnection = path.join(directory, "fixture-authorizations");
  const entries = ["novel", "drama", "video"].map((kind, index) => {
    const workspace = path.join(directory, kind);
    const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, sourceConnection], {encoding: "utf8"});
    expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
    const work_ref: WorkRef = JSON.parse(fixture.stdout)[kind];
    return {workspace, work_ref, title: ["同组小说", "同组剧本", "同组视频"][index]};
  });
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({
    schema_version: 1,
    roots: entries.map(({workspace, work_ref, title}) =>
      ({path: workspace, workspace_id: work_ref.workspace_id, works: [{work_ref, title}]})),
  }));
  async function withWork<T>(index: number, run: (request: (action: string, input: object) => Promise<any>) => Promise<T>) {
    const server = await AppServer.open(machineBinary("hetu-app-server"), entries[index].workspace);
    try {
      return await run(async (action, input) => {
        const result = await server.request("workspace/request", {action: "hetu." + action, contract_revision: "1", input});
        expect(result.status, JSON.stringify(result.error)).toBe("succeeded");
        return result.data;
      });
    } finally { await server.close(); }
  }
  const plans = await Promise.all(entries.map(({work_ref, title}, index) => withWork(index, async call => {
    let change;
    if (work_ref.kind === "video") {
      const {project, sha256} = await call("video.projects.get", {video_project_id: work_ref.object_id});
      await call("video.projects.update", {
        project_ref: {video_project_id: work_ref.object_id, revision: project.revision, sha256},
        title, brief: project.brief, archived: project.archived, operation_key: "group-title",
      });
      const basis = await call("work_changes.baseline", {work_ref, selection: {include_episode_directory: true}});
      const work = basis.references.work;
      const episodes = basis.references.episode_directory.map((row: object) => {
        const {episode_id, revision, sha256, archived} = row as Record<string, unknown>;
        return {episode_id, revision, sha256, archived};
      });
      episodes.push({new_episode: {title: "补拍渡口", brief: ""}});
      change = {work_ref, baseline: basis.baseline, documents: [],
        structure: {expected: {revision: work.revision_ref.revision, sha256: work.sha256}, episodes}};
    } else {
      if (work_ref.kind === "novel") {
        const {revision, sha256, novel} = await call("novels.get", {});
        await call("novels.update", {expected: {revision, sha256}, metadata: {...novel.metadata, title}, operation_key: "group-title"});
      } else {
        const {project, sha256} = await call("drama.projects.get", {project_id: work_ref.object_id});
        await call("drama.projects.update", {project_ref: {project_id: work_ref.object_id, revision: project.revision, sha256},
          title, description: project.description, archived: project.archived, operation_key: "group-title"});
      }
      const {documents} = await call("documents.list", {work_ref});
      const saved = await call("documents.get", {document_id: documents[0].document_id});
      const {document_id, revision_id, sha256} = saved.revision;
      const basis = await call("work_changes.baseline", {work_ref, selection: {document_ids: [document_id]}});
      const quote = saved.content.slice(0, 1);
      change = {work_ref, baseline: basis.baseline, documents: [{document_ref: {document_id, revision_id, sha256},
        patches: [{byte_start: 0, byte_end: Buffer.byteLength(quote), quote, replacement: index === 0 ? "新" : "E"}]}]};
    }
    const preview = await call("work_changes.preview", change);
    const plan = await call("agent_operations.prepare", {
      action: "hetu.work_changes.apply", input: {...change, preview_sha256: preview.preview.preview_sha256, operation_key: "group-change"},
      summary: title + "的固定返工", operation_key: "group-prepare",
    });
    if (index < 2) await call("agent_operations.decide", {proposal_id: plan.proposal_id,
      proposal_sha256: plan.proposal_sha256, expected_state_revision: plan.state_revision, decision: "approve", operation_key: "group-approve"});
    if (index === 1) {
      for (let number = 1; number <= 20; number++) {
        await call("agent_operations.prepare", {
          action: "hetu.work_changes.apply",
          input: {...change, preview_sha256: preview.preview.preview_sha256, operation_key: "page-change-" + number},
          summary: "本轮之外的剧本方案 " + number, operation_key: "page-prepare-" + number,
        });
      }
    }
    return {proposal_id: plan.proposal_id, proposal_sha256: plan.proposal_sha256};
  })));

  await page.setViewportSize({width: 520, height: 900});
  await page.emulateMedia({colorScheme: "dark"});
  const optionsRequests: WorkRef[] = [];
  const host = await openWorkbenchHost(surface, page, {...process.env,
    HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
    HETU_LOCAL_SETTINGS_DIR: path.join(profile, "settings"), HETU_COLLABORATION_DIR: collaboration},
  async (method, args, run) => {
    if (method === "workChanges" && args[0] === "groupOptions") optionsRequests.push(args[1].work_ref);
    return run();
  });
  try {
    const {view} = host;
    await view.getByRole("button", {name: "打开作品 同组小说", exact: true}).press("Enter", {timeout: 15000});
    const navigation = view.getByRole("button", {name: "项目导航", exact: true});
    if (await navigation.getAttribute("aria-expanded") !== "true") await navigation.press("Enter");
    await navigate(view, "管理方案");
    const open = view.getByRole("button", {name: "跨作品返工", exact: true});
    await open.press("Enter");
    const group = view.getByRole("region", {name: "跨作品返工", exact: true});
    const heading = group.getByRole("heading", {name: "跨作品返工"});
    await expect(heading).toBeFocused();
    await expect(group.getByLabel("固定方案", {exact: true})).toBeEnabled();
    expect(optionsRequests).toEqual([entries[0].work_ref]);
    await heading.press("Escape");
    await expect(open).toBeFocused();
    await open.press("Enter");
    for (const [index, {title}] of entries.entries()) {
      if (index > 0) await group.getByLabel("作品", {exact: true})
        .selectOption({label: title}, {timeout: 12000});
      await expect(group.getByLabel("固定方案", {exact: true})).toBeEnabled();
      if (index === 1) {
        await expect(group.locator("select").last().locator("option")).toHaveCount(21);
        await group.getByRole("button", {name: "更多固定方案", exact: true}).press("Enter");
      }
      await group.getByLabel("固定方案", {exact: true}).selectOption({label: title + "的固定返工"});
      await group.getByRole("button", {name: "加入对照", exact: true}).press("Enter");
    }
    await group.getByRole("button", {name: "查看所选方案", exact: true}).press("Enter");
    await expect(group).toContainText("0 项已执行，共 3 项方案。");
    expect(optionsRequests).toEqual([entries[0].work_ref, entries[0].work_ref, entries[1].work_ref, entries[1].work_ref, entries[2].work_ref]);
    await withWork(0, call => call("agent_operations.execute", {...plans[0], operation_key: "group-execute"}));
    await withWork(1, async call => {
      const {documents} = await call("documents.list", {work_ref: entries[1].work_ref});
      const saved = await call("documents.get", {document_id: documents[0].document_id});
      await call("documents.save", {document_id: documents[0].document_id,
        base_revision_id: saved.revision.revision_id, source_format: "fountain",
        content: saved.content + "\n\n灯灭了。", operation_key: "group-stale"});
    });
    await group.getByRole("button", {name: "刷新原方案状态", exact: true}).press("Enter");
    const [novel, drama, video] = await group.getByRole("listitem").all();
    await expect(novel).toContainText("已执行");
    await expect(drama).toContainText("作品已有更新");
    await expect(video).toContainText("待审阅");
    expect(await group.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await drama.getByRole("button", {name: "打开原方案", exact: true}).press("Enter");
    const original = view.getByRole("region", {name: "固定管理方案", exact: true});
    await expect(original).toContainText("作品基线已有变化");
    await expect(original.getByRole("button", {name: "批准此方案", exact: true})).toBeDisabled();
    await view.getByRole("button", {name: "返回跨作品返工", exact: true}).press("Enter");
    await expect(group).toContainText("1 项已执行，共 3 项方案。");
    await rename(entries[2].workspace, path.join(directory, "video-offline"));
    await group.getByRole("button", {name: "刷新原方案状态", exact: true}).press("Enter");
    await expect(group.getByRole("listitem").nth(2)).toContainText("暂时无法读取");
    await expect(group.getByRole("listitem").nth(0)).toContainText("已执行");
    await page.setViewportSize({width: 1280, height: 900});
    await page.emulateMedia({colorScheme: "light"});
    await expect(group).toBeVisible();
    expect(await group.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  } finally { await host.close(); }
});
