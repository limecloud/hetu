import {expect, test, type Locator} from "@playwright/test";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {spawnSync} from "node:child_process";
import {mkdir, mkdtemp, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {PluginInstallations} from "../../../packages/plugin-host/src/installations.ts";
import {PluginPackage} from "../../../packages/plugin-host/src/package.ts";
import {fixtureBinary, machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {navigate} from "../../desktop/tests/navigation.ts";
import {openWorkbenchHost} from "./workbench-host.ts";

test("视听制作在同一方案恢复备选、固定成片意见和节点操作", async ({page}) => {
  const directory = process.env.HETU_TEST_VIDEO_STUDIO;
  test.skip(!directory, "HETU_TEST_VIDEO_STUDIO 指定待验视听制作插件包");
  test.setTimeout(420_000);
  const folder = await mkdtemp(path.join(tmpdir(), "hetu-video-fork-"));
  const workspace = path.join(folder, "work");
  const profile = path.join(folder, "profile");
  const collaboration = path.join(folder, "collaboration");
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
  const {video: work_ref, grants, second: secondVideoRef} = JSON.parse(fixture.stdout);
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [
    {path: workspace, workspace_id: work_ref.workspace_id, works: [{work_ref, title: "默认视频"}]},
  ]}));
  const pkg = await PluginPackage.inspect(directory!);
  const installs = new PluginInstallations(profile);
  await installs.apply({client_adapter: "desktop", operation_key: "install-video-fork",
    authorization_note: "隔离验收安装视听制作", expected_sha256: (await installs.read()).sha256,
    action: "install", package_directory: pkg.source, package_sha256: pkg.sha256}, async () => {});
  const packaged = !!process.env.HETU_PACKAGED_APP;
  const env = {...process.env,
    HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "local-settings"),
    HETU_PLUGIN_NODE: packaged ? machineBinary("node") : process.execPath, HETU_COLLABORATION_DIR: collaboration,
    HETU_APP_SERVER: machineBinary("hetu-app-server"), HETU_CLI: machineBinary("hetu"),
    HETU_PLUGIN_MANAGER: packaged ? undefined : path.resolve("../desktop/dist/plugin-manager.mjs"),
  };
  const binding = {work_ref, management_ref: grants.video, plugin_id: pkg.manifest.id, package_sha256: pkg.sha256};
  function cli(action: string, input: object) {
    const reply = spawnSync(machineBinary("hetu"), ["--client", "codex", "--collaboration-dir", collaboration,
      "call", action, "--input", "-", "--json"], {
      env, encoding: "utf8", input: JSON.stringify(input), timeout: 30000,
    });
    expect(reply.status, reply.stdout + reply.stderr).toBe(0);
    return JSON.parse(reply.stdout).data;
  }
  const {capabilities_sha256, actions} = cli("hetu.plugins.capabilities", binding);
  expect(actions.map((action: {id: string}) => action.id)).toEqual(expect.arrayContaining([
    "fork_project", "get_operation", "move_node", "reorder_nodes",
  ]));
  const args = (action: string, input: object) => ({...binding, capabilities_sha256, action, arguments: input});
  const invoke = (action: string, input: object) => cli("hetu.plugins.invoke", args(action, input)).result;
  const result = (action: string, input: object) => {
    const reply = invoke(action, input);
    expect(reply.status, JSON.stringify(reply)).toBe("succeeded");
    return reply.data;
  };
  let fault: "before" | "after" | undefined = "before";
  let failList = false;
  let holdList = false;
  let heldListRequests = 0;
  let completedLists = 0;
  let releaseList: () => void = () => {};
  const delayedDirectory = new Promise<void>((resolve) => { releaseList = resolve; });
  const attempts: {object_id: string; revision: number; title: string; operation_key: string}[] = [];
  let feedbackFault: "before" | "after" | undefined;
  const feedbackAttempts: any[] = [];
  let nodeFault: "before" | "after" | undefined;
  const nodeAttempts: any[] = [];
  const mediaOpened: {reference: unknown; url: string}[] = [];
  const mediaReleased: string[] = [];
  let executions = 0;
  const host = await openWorkbenchHost("stdio", page, env, async (method, ports, run) => {
    if (method === "media") {
      const reply = await run();
      if (ports[0] === "open" && reply.structuredContent?.value?.url)
        mediaOpened.push({reference: ports[1], url: reply.structuredContent.value.url});
      if (ports[0] === "release" && !reply.isError) mediaReleased.push(ports[1].url);
      return reply;
    }
    if (method === "pluginCall" && ports[1] === "invoke") {
      const [action, input] = ports[2];
      if (action === "list_projects") {
        if (holdList) {
          holdList = false;
          heldListRequests++;
          await delayedDirectory;
          throw Error("隔离验收：旧目录回包迟到");
        }
        if (failList) throw Error("隔离验收：目录不可用");
        const reply = await run();
        completedLists++;
        return reply;
      }
      if (action === "fork_project") {
        attempts.push(input);
        if (fault === "before") throw Error("隔离验收：备选请求未送达");
        executions++;
        const reply = await run();
        if (fault === "after") throw Error("隔离验收：备选回执未送达");
        return reply;
      }
      if (action === "put_feedback") {
        feedbackAttempts.push(input);
        if (feedbackFault === "before") throw Error("隔离验收：意见请求未送达");
        const reply = await run();
        if (feedbackFault === "after") throw Error("隔离验收：意见回执未送达");
        return reply;
      }
      if (["upsert_node", "add_note", "archive_node", "move_node", "reorder_nodes"].includes(action)) {
        nodeAttempts.push(input);
        if (nodeFault === "before") throw Error("隔离验收：节点请求未送达");
        const reply = await run();
        if (nodeFault === "after") throw Error("隔离验收：节点回执未送达");
        return reply;
      }
    }
    return run();
  }, "draft");
  const {view} = host;
  const plugin = view.frameLocator('iframe[title="创作插件"]');
  try {
    await view.getByRole("button", {name: "打开作品 默认视频", exact: true}).press("Enter");
    const open = async () => {
      const panel = view.locator(".profile-plugins");
      const entry = panel.getByRole("button", {name: "视听制作", exact: true});
      if (!await entry.isVisible()) await panel.locator(":scope > summary").press("Enter");
      await entry.press("Enter");
      await expect(plugin.getByRole("heading", {name: "视听制作", exact: true})).toBeVisible();
    };
    const close = async () => {
      await plugin.getByRole("button", {name: "返回工作台", exact: true}).click();
      await expect(view.locator('iframe[title="创作插件"]')).toHaveCount(0);
    };
    const choose = plugin.getByRole("combobox", {name: "选择方案"});
    const recover = plugin.getByRole("region", {name: "原操作恢复"});
    const confirmTitle = async (name: string) => {
      const dialog = plugin.getByRole("dialog");
      await dialog.getByRole("textbox", {name: "标题", exact: true}).fill(name);
      await dialog.getByRole("button", {name: "确认", exact: true}).click();
    };
    const fork = async (name: string) => {
      await plugin.getByRole("button", {name: "备选", exact: true}).click();
      await confirmTitle(name);
    };
    await open();
    await plugin.getByRole("button", {name: "新建方案", exact: true}).click();
    const newTitle = plugin.getByRole("dialog").getByRole("textbox", {name: "标题", exact: true});
    await newTitle.fill("原制作方案");
    await newTitle.press("Enter");
    await expect(choose).toHaveValue(/^ext_/);
    const id = await choose.inputValue();
    const original = result("get_project", {object_id: id});
    await plugin.getByRole("button", {name: "编辑", exact: true}).click();
    const draftGoal = plugin.getByRole("textbox", {name: "目标", exact: true});
    await draftGoal.fill("未保存的制作目标");
    await draftGoal.press("Enter");
    await expect(draftGoal).toHaveValue("未保存的制作目标\n");
    await expect(plugin.getByRole("button", {name: "备选", exact: true})).toBeDisabled();
    await close();
    await open();
    await expect(draftGoal).toHaveValue("未保存的制作目标\n");
    await expect(plugin.getByText("修订 1", {exact: true})).toBeVisible();
    await plugin.getByRole("button", {name: "取消编辑", exact: true}).click();
    await fork("固定旧版备选");
    await expect(plugin.getByRole("alert")).toContainText("备选请求未送达");
    expect(invoke("get_operation", {operation_key: attempts[0].operation_key}).error.code).toBe("not_found");
    await close();
    const advanced = result("upsert_node", {
      object_id: id, expected_revision: 1, expected_sha256: original.sha256, operation_key: "advance-video-fork-source",
      node: {...original.object.content.nodes[0], goal: "只属于新版的制作目标"},
    });
    expect(advanced.object.revision).toBe(2);

    fault = undefined;
    failList = true;
    await open();
    await expect(plugin.getByText(/无法读取方案目录/)).toBeVisible();
    await recover.getByRole("button", {name: "沿原输入重试"}).click();
    await expect(plugin.getByRole("status")).toContainText("已沿原输入保存");
    await expect(choose.locator("option:checked")).toHaveText("固定旧版备选");
    expect(attempts[1]).toEqual(attempts[0]);
    const saved = result("get_operation", {operation_key: attempts[0].operation_key});
    expect(saved.object.content.nodes).toEqual(original.object.content.nodes);
    expect(saved.object.content.title).toBe("固定旧版备选");
    await close();

    failList = false;
    fault = "after";
    await open();
    await expect(choose).toHaveValue(saved.object.object_id);
    await choose.selectOption(id);
    await expect(plugin.getByText("修订 2", {exact: true})).toBeVisible();
    await fork("固定新版备选");
    await expect(plugin.getByRole("alert")).toContainText("备选回执未送达");
    const operation = {operation_key: attempts[2].operation_key};
    expect(attempts[2].revision).toBe(2);
    const second = result("get_operation", operation);
    expect(second.object.content.nodes).toEqual(advanced.object.content.nodes);
    await close();

    fault = undefined;
    holdList = true;
    const previousLists = completedLists;
    await open();
    await expect.poll(() => heldListRequests).toBe(1);
    await recover.getByRole("button", {name: "回读原操作"}).click();
    await expect(plugin.getByRole("status")).toContainText("已回读原操作成果");
    await expect(choose.locator("option:checked")).toHaveText("固定新版备选");
    await expect(recover).toHaveCount(0);
    expect(executions).toBe(2);
    expect(attempts).toHaveLength(3);
    await expect.poll(() => completedLists).toBeGreaterThan(previousLists);
    await expect(choose.locator("option").filter({hasText: "固定旧版备选"})).toHaveCount(1);
    const oldDirectory = page.waitForResponse((response) => response.url().endsWith("/rpc") && response.status() === 500);
    releaseList();
    expect(await (await oldDirectory).text()).toContain("旧目录回包迟到");
    await expect(choose).toHaveValue(second.object.object_id);
    await expect(plugin.getByText(/无法读取方案目录/)).toHaveCount(0);
    const transport = new StdioClientTransport({command: machineBinary("hetu-mcp"),
      args: ["--client", "codex", "--collaboration-dir", collaboration],
      env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)), stderr: "pipe"});
    transport.stderr?.on("data", () => {});
    const client = new Client({name: "video-fork-receipt", version: "1"}, {});
    try {
      await client.connect(transport);
      const reply = (await client.callTool({name: "hetu_plugins_invoke", arguments: args("get_operation", operation)})).structuredContent as any;
      expect(reply.status).toBe("succeeded");
      expect(reply.data.result.data).toEqual(second);
    } finally {
      await client.close();
    }
    expect(result("list_projects", {}).objects).toHaveLength(3);
    await close();
    await open();
    await expect(choose).toHaveValue(second.object.object_id);
    await expect(recover).toHaveCount(0);

    await test.step("沿固定成片保存意见并由独立机器接续", async () => {
      await close();
      const base = (record: any, operation_key: string) => ({object_id: record.object.object_id,
        expected_revision: record.object.revision, expected_sha256: record.sha256, operation_key});
      const {media} = cli("hetu.video.media.get", {work_ref, management_ref: grants.video, media_ref: secondVideoRef});
      const time_base = {num: 1, den: 25};
      const edit = {id: "review-cut", title: "固定成片", duration: 50, time_base, clips: [],
        render_source_index: 0, notes: "", archived: false};
      const seeded = result("save_project", {...base(second, "seed-fixed-review"),
        content: {...second.object.content, edits: [edit]},
        source_refs: [{kind: "asset", work_ref, ...media.asset_ref}],
      });
      await page.setViewportSize({width: 660, height: 800});
      await page.emulateMedia({colorScheme: "dark"});
      await open();
      const cut = plugin.getByRole("heading", {name: "固定成片", exact: true});
      await plugin.getByRole("tab", {name: "剪辑", exact: true}).press("Enter");
      await expect(cut).toBeVisible();
      await plugin.getByRole("button", {name: "添加区间意见", exact: true}).press("Enter");
      const player = plugin.getByRole("group", {name: "成片区间意见"});
      const video = plugin.locator("video");
      const start = player.getByRole("spinbutton", {name: "意见开始秒数"});
      const end = player.getByRole("spinbutton", {name: "意见结束秒数"});
      const comment = player.getByRole("textbox", {name: "成片修改意见"});
      const save = player.getByRole("button", {name: "保存意见", exact: true});
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState)).toBeGreaterThan(0);
      await video.evaluate((element: HTMLVideoElement) => {element.currentTime = 0.4;});
      await player.getByRole("button", {name: "以当前位置为开始"}).press("Enter");
      await expect(start).toHaveValue("0.4");
      await end.fill("0.2");
      await comment.fill("保留动作");
      await comment.press("Enter");
      await expect(comment).toHaveValue("保留动作\n");
      await comment.fill("保留动作\n稍晚切到人物。");
      await save.press("Enter");
      await expect(plugin.getByRole("alert")).toContainText("非空区间");
      expect(feedbackAttempts).toHaveLength(0);
      await end.fill("1.2");
      await close();
      await open();
      await expect(cut).toBeVisible();
      await expect(start).toHaveValue("0.4");
      await expect(end).toHaveValue("1.2");
      await expect(comment).toHaveValue("保留动作\n稍晚切到人物。");
      expect(await player.evaluate(node => node.scrollWidth <= node.clientWidth)).toBeTruthy();

      feedbackFault = "before";
      await save.press("Enter");
      await expect(plugin.getByRole("alert")).toContainText("意见请求未送达");
      const [attempt] = feedbackAttempts;
      expect(attempt.expected_sha256).toBe(seeded.sha256);
      expect(attempt.feedback).toMatchObject({start: 10, end: 30, time_base, edit_id: edit.id,
        render_source_index: 0, origin: "author_quote", text: "保留动作\n稍晚切到人物。"});
      expect(invoke("get_operation", {operation_key: attempt.operation_key}).error.code).toBe("not_found");
      const advanced = result("upsert_node", {...base(seeded, "advance-feedback-base"),
        node: {...seeded.object.content.nodes[0], goal: "更新同一方案的目标"},
      });
      await recover.getByRole("button", {name: "核对当前成片"}).press("Enter");
      await expect(plugin.getByRole("status")).toContainText("已核对同一成片");
      await expect(comment).toHaveValue(attempt.feedback.text);
      expect(feedbackAttempts).toHaveLength(1);

      feedbackFault = "after";
      await save.press("Enter");
      await expect(plugin.getByRole("alert")).toContainText("意见回执未送达");
      const retried = feedbackAttempts[1];
      expect(retried.expected_sha256).toBe(advanced.sha256);
      expect(retried.operation_key).not.toBe(attempt.operation_key);
      const operation = {operation_key: retried.operation_key};
      const accepted = result("get_operation", operation);
      expect(accepted.object.content.feedback).toEqual([retried.feedback]);
      await close();
      await open();
      const readReceipt = recover.getByRole("button", {name: "回读原操作"});
      await expect(readReceipt).toBeEnabled();
      await readReceipt.press("Enter");
      await expect(plugin.getByRole("status")).toContainText("已回读原操作成果");
      await expect(plugin.getByText("稍晚切到人物。", {exact: false})).toBeVisible();
      await expect(plugin.getByText(/0\.400.*1\.200 秒/)).toBeVisible();
      await expect(recover).toHaveCount(0);
      await plugin.getByRole("button", {name: "让 AI 处理此意见", exact: true}).press("Enter");
      await expect(plugin.getByRole("status")).toContainText("已准备此意见的返工交接");
      const messages = await page.evaluate(() => window.harness.messages) as {content: {text: string}[]}[];
      expect(messages).toHaveLength(1);
      expect(await page.evaluate(() => window.harness.wireMessages)).toEqual([
        expect.objectContaining({_meta: {"hetu/message": {target: "active", send: false}}}),
      ]);
      const draftText = messages[0].content[0].text;
      const prompt = JSON.parse(draftText.slice(draftText.indexOf("\n") + 1));
      expect(prompt.fixed_refs[0]).toMatchObject({object_id: accepted.object.object_id,
        revision: accepted.object.revision, sha256: accepted.sha256});
      expect(prompt.management_ref).toBeTruthy();
      binding.management_ref = prompt.management_ref;
      expect(prompt.goal).not.toContain(retried.feedback.text);
      const handoff = JSON.parse(prompt.goal.split("\n").at(-1));
      expect(handoff).toMatchObject({action: "prepare_handoff", arguments: {object_id: accepted.object.object_id,
        revision: accepted.object.revision, sha256: accepted.sha256, feedback_id: retried.feedback.id}});
      const originalHandoff = result(handoff.action, handoff.arguments);
      expect(originalHandoff).toMatchObject({feedback: retried.feedback, edit: {id: edit.id, time_base},
        source_ref: {kind: "asset", ...media.asset_ref}});
      const reviewClient = new Client({name: "video-feedback-receipt", version: "1"}, {});
      const reviewTransport = new StdioClientTransport({command: machineBinary("hetu-mcp"),
        args: ["--client", "codex", "--collaboration-dir", collaboration],
        env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)), stderr: "pipe"});
      reviewTransport.stderr?.on("data", () => {});
      try {
        await reviewClient.connect(reviewTransport);
        const read = (await reviewClient.callTool({name: "hetu_plugins_invoke", arguments: args("get_operation", operation)})).structuredContent as any;
        expect(read.data.result.data).toEqual(accepted);
        const fixed = (await reviewClient.callTool({name: "hetu_plugins_invoke",
          arguments: args(handoff.action, handoff.arguments)})).structuredContent as any;
        expect(fixed.data.result.data).toEqual(originalHandoff);
        const legacyRework = {id: "previous-rework", feedback_ids: [originalHandoff.feedback.id],
          node_ids: ["work"], state: "planned", notes: "历史返工计划", result_edit_id: null};
        const legacy = result("put_rework", {...base(accepted, "seed-legacy-rework"), rework: legacyRework});
        const newEdit = {...edit, id: "feedback-new-cut", title: "局部返工候选", render_source_index: null};
        const rework = {id: "local-rework", feedback_ids: [fixed.data.result.data.feedback.id],
          node_ids: ["work"], state: "complete",
          notes: "已留存本次返工候选\n" + "保留人物表演。".repeat(240) + "\n已核对最后一段",
          result_edit_id: newEdit.id};
        const answered = {...retried.feedback, status: "addressed", response: "已核对原成片", result_edit_id: newEdit.id};
        const content = {...legacy.object.content, edits: [edit, newEdit],
          reworks: [legacyRework, rework], feedback: [answered]};
        async function prepare(record: any, content: object, operationKey: string) {
          const reply = (await reviewClient.callTool({name: "hetu_plugins_invoke", arguments: {
            ...args("save_project", {...base(record, operationKey), content, source_refs: record.object.source_refs}),
            prepare_work_change: true,
          }})).structuredContent as any;
          expect(reply.status, JSON.stringify(reply.error)).toBe("succeeded");
          return reply.data.result.data.candidate_ref;
        }
        const core = (action: string, input: object) => cli("hetu." + action, {...input, management_ref: binding.management_ref});
        async function playOriginalOpinion(comparison: Locator) {
          const previous = mediaOpened.length;
          const opener = comparison.getByRole("button", {name: "播放原意见区间", exact: true});
          await expect(opener).toBeEnabled();
          await opener.press("Enter");
          const playback = comparison.getByRole("region", {name: "原意见区间播放"});
          const player = playback.locator("video");
          await expect.poll(() => player.evaluate((element: HTMLVideoElement) => element.videoWidth)).toBeGreaterThan(0);
          await expect.poll(() => player.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeCloseTo(0.4, 3);
          expect(mediaOpened).toHaveLength(previous + 1);
          expect(mediaOpened[previous].reference).toMatchObject(media.asset_ref);
          await player.evaluate((element: HTMLVideoElement) => element.play());
          await expect.poll(() => player.evaluate((element: HTMLVideoElement) =>
            ({paused: element.paused, time: element.currentTime}))).toEqual({paused: true, time: 1.2});
          return {player, opener, playback, url: mediaOpened[previous].url};
        }
        async function approve(proposalId: string, undo = false) {
          await view.getByRole("button", {name: "刷新管理方案", exact: true}).click();
          await view.getByRole("combobox", {name: "当前管理方案"}).selectOption(proposalId, {timeout: 30_000});
          await expect(view.getByRole("region", {name: "专业工程变化"})).toBeVisible();
          await view.getByText("比较审片意见与返工", {exact: true}).press("Enter");
          const comparison = view.getByRole("region", {name: "审片意见与返工对照"});
          await expect(comparison.getByText("固定成片", {exact: true})).toBeVisible();
          await expect(comparison.getByText("0.4–1.2 秒", {exact: true})).toBeVisible();
          await expect(comparison.getByText(/稍晚切到人物/)).toBeVisible();
          const before = comparison.getByRole("group", {name: "变更前", exact: true});
          const after = comparison.getByRole("group", {name: "变更后", exact: true});
          await expect((undo ? before : after).getByText("已核对原成片", {exact: true})).toBeVisible();
          await expect((undo ? after : before).getByText("待处理", {exact: true})).toBeVisible();
          if (undo) {
            await expect(after.getByText(/^已归档/)).toBeVisible();
          } else {
            const {player, opener, playback, url} = await playOriginalOpinion(comparison);
            await playback.getByRole("button", {name: "返回意见", exact: true}).press("Enter");
            await expect(player).toHaveCount(0);
            await expect(opener).toBeFocused();
            await expect.poll(() => mediaReleased.includes(url)).toBe(true);
            await expect(after.getByText("对应剪辑 局部返工候选", {exact: true}).first()).toBeVisible();
            await after.getByRole("button", {name: "查看完整字段"}).press("Enter");
            await after.getByRole("button", {name: "继续读取字段"}).press("Enter");
            await expect(after.getByText(/已核对最后一段/)).toBeVisible();
          }
          await view.getByRole("button", {name: "批准此方案", exact: true}).press("Enter");
          await view.getByRole("button", {name: "确认此审核决定", exact: true}).press("Enter");
          await expect(view.getByRole("button", {name: "复制方案执行请求", exact: true})).toBeEnabled({timeout: 45_000});
        }
        const candidate = await prepare(legacy, content, "prepare-return-edit");
        const changeInput = {work_ref, documents: [], plugin_candidates: [candidate]};
        const preview = core("work_changes.preview", changeInput).preview;
        const proposal = core("agent_operations.prepare", {action: "hetu.work_changes.apply",
          summary: "审阅局部返工和原意见回应", operation_key: "feedback-apply-proposal",
          input: {...changeInput, preview_sha256: preview.preview_sha256, operation_key: "feedback-apply"}});
        expect(result("get_project", {object_id: legacy.object.object_id})).toEqual(legacy);
        await close();
        await page.setViewportSize({width: 1100, height: 800});
        const projectNav = view.getByRole("complementary", {name: "项目导航", exact: true});
        if (!await projectNav.isVisible())
          await view.getByRole("button", {name: "项目导航", exact: true}).press("Enter");
        await navigate(view, "管理方案");
        await approve(proposal.proposal_id);
        expect(result("get_project", {object_id: legacy.object.object_id})).toEqual(legacy);
        const reference = (proposal: any, operation_key: string) => ({proposal_id: proposal.proposal_id,
          proposal_sha256: proposal.proposal_sha256, operation_key});
        const execution = reference(proposal, "feedback-apply-execution");
        const applied = core("agent_operations.execute", execution).result;
        expect(core("agent_operations.execute", execution).result).toEqual(applied);
        const current = result("get_project", {object_id: legacy.object.object_id});
        expect(current.object.revision).toBe(legacy.object.revision + 1);
        expect(current.object.content).toEqual(content);
        expect(result(handoff.action, handoff.arguments)).toEqual(originalHandoff);
        const historical = core("work_changes.review", {work_ref, change_ref: applied.change_ref,
          plugin_change: {candidate_sha256: candidate.sha256, rework_review: {offset: 0}}}).comparison;
        expect(historical.rows[0]).toMatchObject({id: retried.feedback.id,
          before: {status: "open", original_title: edit.title,
            original_asset: {kind: "asset", work_ref, ...media.asset_ref}, start: 10, end: 30, time_base},
          after: {status: "addressed", result_title: newEdit.title}});

        await navigate(view, "作品资料");
        await open();
        await plugin.getByRole("tab", {name: "审片与返工", exact: true}).press("Enter");
        await expect(plugin.getByText("回应：已核对原成片", {exact: true})).toBeVisible();
        await expect(plugin.getByText("对应新剪辑：局部返工候选", {exact: true})).toBeVisible();
        await close();

        const compensated = {...legacy.object.content, edits: [edit, {...newEdit, archived: true}],
          reworks: [legacyRework, {...rework, archived: true}]};
        const inverse = await prepare(current, compensated, "prepare-undo-rework");
        const restoreInput = {work_ref, change_ref: applied.change_ref, plugin_candidates: [inverse]};
        expect(core("work_changes.restore_preview", restoreInput)).toMatchObject({plugin_count: 1});
        const restore = core("agent_operations.prepare", {action: "hetu.work_changes.restore",
          summary: "撤销剪辑返工并恢复原意见", operation_key: "feedback-restore-proposal",
          input: {...restoreInput, operation_key: "feedback-restore"}});
        await navigate(view, "管理方案");
        await approve(restore.proposal_id, true);
        const restoreExecution = reference(restore, "feedback-restore-execution");
        const restored = core("agent_operations.execute", restoreExecution).result;
        expect(restored.change.restores).toEqual(applied.change_ref);
        expect(core("agent_operations.execute", restoreExecution).result).toEqual(restored);
        expect(result("get_project", {object_id: legacy.object.object_id}).object.content).toEqual(compensated);
        expect(result("get_project", {object_id: legacy.object.object_id, revision: current.object.revision})).toEqual(current);

        await navigate(view, "变更历史");
        const history = view.getByRole("region", {name: "作品变更历史"});
        const detail = history.getByRole("region", {name: "固定变更详情"});
        await history.getByRole("button", {name: /^变更\s+1 项专业工程/}).press("Enter");
        await detail.getByText("比较审片意见与返工", {exact: true}).press("Enter");
        const {player, url} = await playOriginalOpinion(detail.getByRole("region", {name: "审片意见与返工对照"}));
        const undoHistory = history.getByRole("button", {name: /^撤销\s+1 项专业工程/});
        await expect(undoHistory).toBeEnabled();
        await undoHistory.press("Enter");
        await expect(detail.getByRole("heading", {name: "撤销详情"})).toBeVisible();
        await expect(player).toHaveCount(0);
        await expect.poll(() => mediaReleased.includes(url)).toBe(true);
      } finally {
        await reviewClient.close();
      }
      await navigate(view, "作品资料");
      await open();
      await plugin.getByRole("tab", {name: "审片与返工", exact: true}).press("Enter");
      await expect(plugin.getByText("回应：已核对原成片", {exact: true})).toHaveCount(0);
      await expect(plugin.getByText("已归档 / 1 项意见", {exact: true})).toBeVisible();
      await plugin.getByRole("tab", {name: "剪辑", exact: true}).press("Enter");
      await plugin.getByRole("button", {name: "添加区间意见", exact: true}).press("Enter");
      await comment.fill("归档之前留下的未写入意见");
      feedbackFault = "before";
      await save.press("Enter");
      await expect(plugin.getByRole("alert")).toContainText("意见请求未送达");
      const abandoned = feedbackAttempts.at(-1);
      const current = result("get_project", {object_id: accepted.object.object_id});
      const archived = result("put_edit", {...base(current, "archive-fixed-cut"), edit: {...edit, archived: true}});
      await recover.getByRole("button", {name: "核对当前成片"}).press("Enter");
      await expect(plugin.getByRole("alert")).toContainText("成片已改变或归档");
      await expect(comment).toHaveValue(abandoned.feedback.text);
      await expect(comment).toHaveAttribute("readonly", "");
      await recover.getByRole("button", {name: "取消未写入意见"}).press("Enter");
      await expect(recover).toHaveCount(0);
      await expect(plugin.getByRole("status")).toContainText("已取消未写入的意见");
      await plugin.getByRole("tab", {name: "剪辑", exact: true}).press("Enter");
      await expect(cut).toBeVisible();
      await expect(plugin.getByRole("button", {name: "添加区间意见", exact: true})).toHaveCount(0);
      expect(invoke("get_operation", {operation_key: abandoned.operation_key}).error.code).toBe("not_found");
      expect(result("get_project", {object_id: archived.object.object_id}).sha256).toBe(archived.sha256);
    });
    await test.step("过期的节点请求先核对原键再继续或放弃", async () => {
      await plugin.getByRole("tab", {name: "分镜", exact: true}).press("Enter");
      const tree = plugin.getByRole("tree", {name: "结构目录"});
      if (!await tree.isVisible()) await plugin.getByRole("button", {name: "展开目录", exact: true}).press("Enter");
      const base = (record: any, operation_key: string) => ({object_id: record.object.object_id,
        expected_revision: record.object.revision, expected_sha256: record.sha256, operation_key});
      const comparison = plugin.getByRole("region", {name: "节点操作对照"});
      const readCurrent = recover.getByRole("button", {name: "比较当前版本", exact: true});
      const resume = comparison.getByRole("button", {name: "按当前版本继续", exact: true});
      const missing = (input: any) => expect(invoke("get_operation", {
        operation_key: input.operation_key,
      }).error.code).toBe("not_found");
      async function review() {
        await expect(readCurrent).toBeEnabled();
        await readCurrent.press("Enter");
        await expect(comparison).toBeFocused();
      }
      const projectId = second.object.object_id;
      const before = result("get_project", {object_id: projectId});
      nodeFault = "before";
      await plugin.getByRole("button", {name: "添加下级", exact: true}).press("Enter");
      await confirmTitle("并发后继续的新分集");
      await expect(plugin.getByRole("alert")).toContainText("节点请求未送达");
      const initial = nodeAttempts.at(-1);
      const advanced = result("upsert_node", {...base(before, "advance-node-creation"),
        node: {...before.object.content.nodes[0], goal: "机器更新全作目标"}});
      await close();
      await open();
      await review();
      await expect(comparison).toContainText(initial.node.title);
      await expect(comparison).toContainText(`当前第 ${advanced.object.revision} 版`);
      missing(initial);
      expect(invoke("upsert_node", initial).error.code).toBe("revision_conflict");
      nodeFault = "after";
      await expect(resume).toBeEnabled();
      await resume.press("Enter");
      await expect(plugin.getByRole("alert")).toContainText("节点回执未送达");
      const replacement = nodeAttempts.at(-1);
      expect(replacement).toEqual({...initial, ...base(advanced, replacement.operation_key)});
      expect(replacement.operation_key).not.toBe(initial.operation_key);
      const created = result("get_operation", {operation_key: replacement.operation_key});
      expect(created.object.content.nodes.filter((node: any) => node.id === initial.node.id)).toEqual([initial.node]);
      await close();
      await open();
      await expect(readCurrent).toBeEnabled();
      await readCurrent.press("Enter");
      await expect(recover).toHaveCount(0);
      await expect(plugin.getByRole("heading", {name: initial.node.title, exact: true})).toBeVisible();
      missing(initial);

      nodeFault = "before";
      await plugin.getByRole("button", {name: "提意见", exact: true}).press("Enter");
      const note = plugin.getByRole("dialog", {name: "记录意见", exact: true});
      await note.getByRole("textbox", {name: "意见内容"}).fill("补出码头位置\n保留人物动作");
      await note.getByRole("button", {name: "确认", exact: true}).press("Enter");
      await expect(plugin.getByRole("alert")).toContainText("节点请求未送达");
      const initialNote = nodeAttempts.at(-1);
      const renamed = result("upsert_node", {...base(created, "rename-note-target"),
        node: {...initial.node, title: "码头分集"}});
      await review();
      await expect(comparison).toContainText("码头分集");
      await expect(comparison.locator(".operation-input")).toHaveText(initialNote.note.text, {useInnerText: true});
      nodeFault = undefined;
      await expect(resume).toBeEnabled();
      await resume.press("Enter");
      await expect(recover).toHaveCount(0);
      const savedNote = nodeAttempts.at(-1);
      expect(savedNote).toEqual({...initialNote, ...base(renamed, savedNote.operation_key)});
      expect(savedNote.operation_key).not.toBe(initialNote.operation_key);
      const posted = result("get_operation", {operation_key: savedNote.operation_key});
      expect(posted.object.content.activity.filter((row: any) => row.id === initialNote.note.id)).toEqual([initialNote.note]);
      missing(initialNote);

      nodeFault = "before";
      await plugin.getByRole("button", {name: "归档", exact: true}).press("Enter");
      await expect(plugin.getByRole("alert")).toContainText("节点请求未送达");
      const initialArchive = nodeAttempts.at(-1);
      const acceptedArchive = result("archive_node", {...initialArchive, ...base(posted, "archive-from-machine")});
      await review();
      await expect(comparison).toContainText("码头分集（已归档），含 0 个下级");
      await expect(comparison.getByRole("status")).toHaveText("当前版本已是所选状态。");
      await expect(resume).toHaveCount(0);
      await comparison.getByRole("button", {name: "放弃未写入的操作", exact: true}).press("Enter");
      await expect(recover).toHaveCount(0);
      await expect(plugin.getByRole("button", {name: "恢复", exact: true})).toBeEnabled();
      missing(initialArchive);
      expect(result("get_project", {object_id: projectId})).toEqual(acceptedArchive);

      const client = new Client({name: "video-node-receipts", version: "1"}, {});
      const transport = new StdioClientTransport({command: machineBinary("hetu-mcp"),
        args: ["--client", "codex", "--collaboration-dir", collaboration],
        env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)), stderr: "pipe"});
      transport.stderr?.on("data", () => {});
      try {
        await client.connect(transport);
        for (const [operation_key, expected] of [[replacement.operation_key, created],
          [savedNote.operation_key, posted], ["archive-from-machine", acceptedArchive]]) {
          const reply = (await client.callTool({name: "hetu_plugins_invoke",
            arguments: args("get_operation", {operation_key})})).structuredContent as any;
          expect(reply.data.result.data).toEqual(expected);
        }
      } finally {
        await client.close();
      }
    });
    await test.step("跨组移动和组内重排复用机器动作及原回执", async () => {
      await page.setViewportSize({width: 1160, height: 820});
      const object_id = second.object.object_id;
      const before = result("get_project", {object_id});
      const base = (record: typeof before, operation_key: string) => ({
        object_id, expected_revision: record.object.revision, expected_sha256: record.sha256, operation_key,
      });
      const root = before.object.content.nodes[0];
      const node = (id: string, kind: string, parent_id: string, title: string, archived = false) => ({
        ...root, id, kind, parent_id, title, archived, formal_episode_id: null,
      });
      const added = [
        node("quay", "episode", root.id, "渡口分集"),
        node("arrival", "scene", "quay", "抵达渡口"),
        node("arrival-shot", "shot", "arrival", "渡口全景"),
        node("station", "episode", root.id, "车站分集"),
        node("ticket", "scene", "station", "买票"),
        node("unused", "scene", "station", "废弃场次", true),
      ];
      const seeded = result("save_project", {...base(before, "position-seed"), source_refs: before.object.source_refs, content: {
        ...before.object.content, nodes: [...before.object.content.nodes, ...added],
      }});
      await close();
      await open();
      const tree = plugin.getByRole("tree", {name: "结构目录"});
      if (!await tree.isVisible()) await plugin.getByRole("button", {name: "展开目录", exact: true}).press("Enter");
      const scene = tree.getByRole("treeitem", {name: "场次 抵达渡口", exact: true});
      const adjust = plugin.getByRole("button", {name: "调整位置", exact: true});
      const dialog = plugin.getByRole("dialog", {name: "调整位置", exact: true});
      const save = dialog.getByRole("button", {name: "保存位置", exact: true});
      const position = dialog.getByRole("combobox", {name: "位置", exact: true});
      await scene.press("Enter");
      await adjust.press("Enter");
      await expect(save).toBeDisabled();
      const parent = dialog.getByRole("combobox", {name: "上级", exact: true});
      await expect(parent.locator('option[value="arrival-shot"]')).toHaveCount(0);
      await parent.selectOption("station");
      await position.selectOption({label: "放在「买票」之前"});
      nodeFault = "after";
      await save.press("Enter");
      await expect(plugin.getByRole("alert")).toContainText("节点回执未送达");
      const move = nodeAttempts.at(-1);
      expect(move).toEqual({...base(seeded, move.operation_key), node_id: "arrival", parent_id: "station", position: 0});
      const moved = result("get_operation", {operation_key: move.operation_key});
      expect(moved.object.revision).toBe(seeded.object.revision + 1);
      expect(result("move_node", move)).toEqual(moved);
      await close();
      await open();
      const read = recover.getByRole("button", {name: "回读原操作", exact: true});
      await read.press("Enter");
      await expect(recover).toHaveCount(0);
      await expect(scene).toHaveAttribute("aria-selected", "true");
      const titles = await tree.getByRole("treeitem").allTextContents();
      expect(titles.slice(-4)).toEqual(["分集车站分集", "场次抵达渡口", "镜头渡口全景", "场次买票"]);
      await expect(plugin.getByText(/\/ 车站分集$/, {exact: false})).toBeVisible();
      expect(moved.object.content.nodes.find((item: typeof root) => item.id === "arrival-shot")).toEqual(added[2]);

      async function requestReorder(label: string) {
        await adjust.press("Enter");
        await position.selectOption({label});
        nodeFault = "before";
        await save.press("Enter");
        await expect(plugin.getByRole("alert")).toContainText("节点请求未送达");
        return nodeAttempts.at(-1);
      }
      async function compare() {
        await recover.getByRole("button", {name: "比较当前版本", exact: true}).press("Enter");
        await expect(comparison).toBeFocused();
      }
      const comparison = plugin.getByRole("region", {name: "节点操作对照"});
      const resume = comparison.getByRole("button", {name: "按当前版本继续", exact: true});
      const initial = await requestReorder("放到末尾");
      expect(initial).toEqual({...base(moved, initial.operation_key), parent_id: "station",
        node_ids: ["ticket", "unused", "arrival"]});
      const advanced = result("upsert_node", {...base(moved, "position-unrelated"),
        node: {...root, goal: "仅更新全作目标"}});
      await compare();
      await expect(comparison).toContainText("拟定顺序 买票 → 废弃场次 → 抵达渡口");
      await expect(resume).toBeEnabled();
      nodeFault = undefined;
      await resume.press("Enter");
      await expect(recover).toHaveCount(0);
      const replacement = nodeAttempts.at(-1);
      expect(replacement).toEqual({...initial, ...base(advanced, replacement.operation_key)});
      expect(replacement.operation_key).not.toBe(initial.operation_key);
      expect(invoke("get_operation", {operation_key: initial.operation_key}).error.code).toBe("not_found");
      const reordered = result("get_operation", {operation_key: replacement.operation_key});
      const order = (record: typeof before) => record.object.content.nodes.filter((item: typeof root) => item.parent_id === "station")
        .map((item: typeof root) => item.id);
      expect(order(reordered)).toEqual(["ticket", "unused", "arrival"]);

      const superseded = await requestReorder("放在「买票」之前");
      const changed = result("reorder_nodes", {...base(reordered, "position-concurrent"), parent_id: "station",
        node_ids: ["unused", "arrival", "ticket"]});
      await compare();
      await expect(comparison).toContainText("当前组序 废弃场次 → 抵达渡口 → 买票");
      await expect(comparison.getByRole("status")).toContainText("相关组的节点或顺序已变化");
      await expect(resume).toHaveCount(0);
      await comparison.getByRole("button", {name: "放弃未写入的操作", exact: true}).press("Enter");
      await expect(recover).toHaveCount(0);
      expect(invoke("get_operation", {operation_key: superseded.operation_key}).error.code).toBe("not_found");
      expect(result("get_project", {object_id})).toEqual(changed);
      await adjust.press("Enter");
      await expect(position).toHaveValue("1");
      await dialog.getByRole("button", {name: "取消", exact: true}).press("Enter");

      const client = new Client({name: "video-position-receipts", version: "1"}, {});
      const transport = new StdioClientTransport({command: machineBinary("hetu-mcp"),
        args: ["--client", "codex", "--collaboration-dir", collaboration],
        env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined)), stderr: "pipe"});
      transport.stderr?.on("data", () => {});
      try {
        await client.connect(transport);
        for (const [operation_key, expected] of [[move.operation_key, moved], [replacement.operation_key, reordered]]) {
          const reply = (await client.callTool({name: "hetu_plugins_invoke",
            arguments: args("get_operation", {operation_key})})).structuredContent as any;
          expect(reply.status).toBe("succeeded");
          expect(reply.data.result.data).toEqual(expected);
        }
      } finally {
        await client.close();
      }
    });
  } finally {
    releaseList();
    await host.close();
  }
});
