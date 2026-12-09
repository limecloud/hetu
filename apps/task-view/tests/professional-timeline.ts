import {test, expect, type Page} from "@playwright/test";
import {mkdir, mkdtemp, readFile, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {fixtureBinary, machineBinary} from "../../desktop/tests/acceptance-paths.ts";
import {captureAgentDraft, navigate} from "../../desktop/tests/navigation.ts";
import {openWorkbenchHost, requireDesktopWorkbench, type WorkbenchObserver} from "./workbench-host.ts";

const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

type Projection = {timeline?: unknown; snapshot?: unknown};

export const professionalTimeline = (surface: "stdio" | "desktop") => async ({page: browserPage}: {page: Page}) => {
  requireDesktopWorkbench(surface);
  const package_directory = process.env.HETU_TEST_VIDEO_STUDIO;
  test.skip(!package_directory, "需要通过 HETU_TEST_VIDEO_STUDIO 指定视听制作插件目录");
  const ffmpeg = process.env.HETU_TEST_FFMPEG;
  test.skip(surface === "desktop" && !ffmpeg, "需要通过 HETU_TEST_FFMPEG 指定成片渲染工具");
  test.setTimeout(540000);
  const root = await mkdtemp(path.join(tmpdir(), "hetu-professional-timeline-"));
  const workspace = path.join(root, "work");
  const profile = path.join(root, "profile");
  const collaboration = path.join(root, "collaboration");
  const fixture = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration, "--captions"], {encoding: "utf8"});
  expect(fixture.status, fixture.error?.message ?? fixture.stderr).toBe(0);
  const {video: work_ref, grants, second} = JSON.parse(fixture.stdout);
  let managementRef = grants.video;
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [
    {path: workspace, workspace_id: work_ref.workspace_id, works: [{work_ref, title: "默认视频"}]},
  ]}));
  const env = {...process.env, HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
    HETU_LOCAL_SETTINGS_DIR: path.join(profile, "LocalSettings"), HETU_COLLABORATION_DIR: collaboration,
    HETU_PLUGIN_NODE: process.env.HETU_PACKAGED_APP ? machineBinary("node") : process.execPath};
  function response(action: string, input: Record<string, unknown>, scoped = true, packageOutput?: string) {
    const process = spawnSync(machineBinary("hetu"), ["--client", "codex", "--collaboration-dir", collaboration,
      "call", "hetu." + action, "--input", "-", ...(packageOutput ? ["--package-output", packageOutput] : []), "--json"],
    {env, encoding: "utf8", timeout: 60000,
      input: JSON.stringify(scoped ? {...input, management_ref: managementRef} : input)});
    expect(process.error).toBeUndefined();
    expect(process.stdout, process.stderr).toBeTruthy();
    return JSON.parse(process.stdout);
  }
  function call(action: string, input: Record<string, unknown>, scoped = true) {
    const result = response(action, input, scoped);
    expect(result.status, result.error?.message).toBe("succeeded");
    return result.data;
  }
  const plugin_id = "org.wordflowlab.video-studio";
  const {package_sha256} = call("plugins.inspect_package", {package_directory}, false);
  const pluginState = (action: string, suffix = "") => call("plugins.apply", {action, plugin_id, package_sha256, package_directory,
    expected_sha256: call("plugins.inspect", {}, false).state_sha256,
    operation_key: "timeline-" + action + suffix, authorization_note: "隔离验收"}, false);
  pluginState("install");
  const binding = {work_ref, plugin_id, package_sha256};
  const {capabilities_sha256, actions} = call("plugins.capabilities", binding);
  expect(actions).toContainEqual(expect.objectContaining({id: "put_edit", effect: "managed_write",
    input_schema: expect.objectContaining({required: expect.arrayContaining(["edit", "expected_revision", "expected_sha256"])})}));
  const supportsRangeEditing = actions.some((action: {id: string}) => action.id === "patch_edit_range");
  if (surface === "desktop") expect(supportsRangeEditing, "独立桌面验收需要含区间续剪动作的视听包").toBe(true);
  function invokeResult(action: string, args: Record<string, unknown>, prepare: boolean) {
    return call("plugins.invoke", {...binding, capabilities_sha256,
      action, arguments: args, ...(prepare ? {prepare_work_change: true} : {})});
  }
  function invoke(action: string, args: Record<string, unknown>, prepare = false) {
    const {result} = invokeResult(action, args, prepare);
    expect(result.status, result.error?.message).toBe("succeeded");
    return result.data;
  }
  const {media} = call("video.media.get", {work_ref, media_ref: second});
  const source_refs = [media.asset_ref, media.caption_tracks[0].asset_ref].map(asset =>
    ({kind: "asset", work_ref, ...asset}));
  const sourcePath = path.join(root, "source.mp4");
  function runFfmpeg(binary: string, args: string[]) {
    const result = spawnSync(binary, ["-nostdin", "-v", "error", "-xerror", ...args], {timeout: 20000});
    expect(result.status, result.error?.message ?? result.stderr.toString()).toBe(0);
    return result.stdout;
  }
  const frames = (binary: string, file: string) => runFfmpeg(binary, ["-i", file, "-map", "0:v", "-vf", "fps=30",
    "-f", "framemd5", "-"]).toString().split("\n").filter(line => /^\d/.test(line))
    .map(line => line.split(",").at(-1)?.trim());
  async function renderCandidates(ffmpeg: string, approve: (proposalId: string) => Promise<void>) {
    const renderRefs = [];
    let offset: number | null = 0;
    let originalDigest = "";
    const parts: Buffer[] = [];
    while (offset !== null) {
      const part = call("assets.read_blob", {work_ref, asset_ref: media.asset_ref, offset, length: 12000});
      expect(part.asset_ref).toEqual(media.asset_ref);
      originalDigest ||= part.blob_sha256;
      expect(part.blob_sha256).toBe(originalDigest);
      parts.push(Buffer.from(part.base64, "base64"));
      offset = part.next_offset;
    }
    const original = Buffer.concat(parts);
    expect(hash(original)).toBe(originalDigest);
    await writeFile(sourcePath, original);
    const run = (args: string[]) => runFfmpeg(ffmpeg, args);
    const luma = (file: string, seconds: string) => run(["-ss", seconds, "-i", file, "-map", "0:v",
      "-vf", "scale=1:1,format=gray", "-frames:v", "1", "-f", "rawvideo", "-"])[0];
    const sourceFrames = frames(ffmpeg, sourcePath);
    const methods = [{
      title: "原剪辑成片", duration: 2.5,
      filter: "[0:v]fps=30,trim=end=2.5[v];[0:a]atrim=end=2.5[s]",
    }, {
      title: "调色复剪成片", duration: 1.5,
      filter: [
        "[0:v]fps=30,split[first][last]",
        "[first]trim=start=0:end=2,settb=AVTB,setpts=(PTS-STARTPTS)/2[a]",
        "[last]trim=start=2:end=2.5,settb=AVTB,setpts=PTS-STARTPTS,lutyuv=y=val*1.24:u=128:v=128[b]",
        "[b][a]concat=n=2:v=1:a=0,fps=30[v]",
        "[0:a]atrim=start=0:end=2,asetpts=PTS-STARTPTS,atempo=2,apad=whole_dur=1.5[s]",
      ].join(";"),
    }];
    for (const [index, {title, duration, filter}] of methods.entries()) {
      const filename = "render-" + index + ".mp4";
      const output = path.join(root, filename);
      run(["-i", sourcePath, "-filter_complex", filter, "-map", "[v]", "-map", "[s]", "-t", String(duration),
        "-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", output]);
      const actual = frames(ffmpeg, output);
      expect(actual).toHaveLength(duration * 30);
      expect(run(["-i", output, "-map", "0:a", "-f", "framemd5", "-"]).toString()).toMatch(/^0,/m);
      if (index === 0) expect(actual).toEqual(sourceFrames.slice(0, 75));
      else {
        expect(luma(output, "0.267")).toBeGreaterThan(luma(sourcePath, "2.267") + 5);
        const reordered = actual.slice(15).map(frame => sourceFrames.slice(0, 60).indexOf(frame));
        expect(reordered.every((frame, position) => frame >= 0 && (position === 0 || frame >= reordered[position - 1]))).toBeTruthy();
        expect(reordered.at(-1)).toBeGreaterThan(50);
      }
      const bytes = await readFile(output);
      const sha256 = hash(bytes);
      const input = {work_ref, title,
        inline_source: {filename, base64: bytes.toString("base64"), sha256},
        expected_file: {sha256, size_bytes: bytes.length},
        source: {source_type: "external_agent", creator_statement: "从固定夹具素材渲染"},
        derivation: {tool: "FFmpeg", method_sha256: hash(filter), asset_refs: [media.asset_ref]},
        rights_status: "author_owned", redistribution_allowed: true, rights_statement: "隔离样本",
        operation_key: "timeline-render-" + index};
      const plan = call("agent_operations.prepare", {action: "hetu.assets.import", input,
        summary: "登记" + title, operation_key: "timeline-prepare-render-" + index});
      expect(plan.preview.inspection.sha256).toBe(sha256);
      const reference = {proposal_id: plan.proposal_id, proposal_sha256: plan.proposal_sha256};
      await approve(plan.proposal_id);
      const {result: imported} = call("agent_operations.execute", {...reference, operation_key: "timeline-execute-render-" + index});
      expect(imported.asset.blob.sha256).toBe(sha256);
      renderRefs.push({kind: "asset", work_ref, asset_id: imported.asset.asset_id,
        revision: imported.asset.revision, sha256: imported.sha256});
    }
    return renderRefs;
  }
  const professionalReads: Projection[] = [];
  const observe: WorkbenchObserver = (method, args, run) => {
    const selection = method === "management" ? args[1]?.source?.plugin_change : args[1]?.plugin_change;
    if (selection) professionalReads.push(selection);
    return run();
  };
  const host = await openWorkbenchHost(surface, browserPage, env, observe, "draft");
  try {
    const {app, page, view} = host;
    const capture = app ? await captureAgentDraft(app, page) : undefined;
    const latestDraft = async () => capture ? (await capture() ?? "") : page.evaluate(() => {
      const message = window.harness.messages.at(-1) as {content?: {text: string}[]} | undefined;
      return message?.content?.[0]?.text ?? "";
    });
    if (app) await app.evaluate(({ipcMain}) => {
      const handlers = (ipcMain as typeof ipcMain & {_invokeHandlers: Map<string, (...args: any[]) => any>})._invokeHandlers;
      const reads: {timeline?: unknown; snapshot?: unknown}[] = [];
      (globalThis as typeof globalThis & {hetuTimelineReads: typeof reads}).hetuTimelineReads = reads;
      for (const channel of ["desktop:management", "desktop:workChanges"]) {
        const handle = handlers.get(channel)!;
        handlers.set(channel, (event, method, input, ...args) => {
          const selection = channel === "desktop:management" ? input?.source?.plugin_change : input?.plugin_change;
          if (selection) reads.push(selection);
          return handle(event, method, input, ...args);
        });
      }
    });
    const reads = () => app ? app.evaluate(() =>
      (globalThis as typeof globalThis & {hetuTimelineReads: Projection[]}).hetuTimelineReads) : professionalReads;
    await view.getByRole("button", {name: "打开作品 默认视频", exact: true}).press("Enter");
    const navigation = view.getByRole("button", {name: "项目导航", exact: true});
    const sidebar = view.getByRole("complementary", {name: "项目导航", exact: true});
    if (await navigation.isVisible() && !(await sidebar.isVisible())) await navigation.press("Enter");
    await navigate(view, "管理方案");
    async function selectProposal(proposalId: string) {
      await view.getByRole("button", {name: "刷新管理方案", exact: true}).click();
      await view.getByRole("combobox", {name: "当前管理方案"}).selectOption(proposalId, {timeout: 30000});
    }
    async function approve() {
      await view.getByRole("button", {name: "批准此方案", exact: true}).press("Enter");
      await view.getByRole("button", {name: "确认此审核决定", exact: true}).press("Enter");
      await expect(view.getByRole("button", {name: "复制方案执行请求"})).toBeEnabled({timeout: 45000});
    }
    const renderRefs = ffmpeg ? await renderCandidates(ffmpeg, async proposalId => {
      await selectProposal(proposalId);
      await approve();
    }) : [];
    const scene = (id: string, parent_id: string | null, kind: string, title: string) => ({
      id, parent_id, kind, title, summary: "", detail: "", goal: "", conflict: "", turn: "", start_state: "",
      end_state: "", archived: false, formal_episode_id: null, source_indices: [], camera: "", action: "",
      sound: "", estimated_duration_ms: 0, asset_ids: [],
    });
    const take = (id: string, node: string) => ({
      id, node_ids: [node], purpose: "imported", status: "succeeded", provider: "local", model: "fixture",
      provider_task_id: null, request_key: id, request: {prompt: "隔离片段", aspect_ratio: "16:9", duration_ms: 4000,
        sound: "", asset_ids: [], budget_micros: 0, currency: "CNY"},
      media_source_index: 0, technical_report: null, notes: "", archived: false,
    });
    const time_base = {num: 1, den: 1000};
    const first = {
      id: "opening", take_id: "opening-take", track: "video", source_start: 0, source_end: 2000,
      source_time_base: time_base, output_start: 0, output_end: 2000, output_time_base: time_base,
      speed_num: 1, speed_den: 1,
    };
    const last = {...first, id: "ending", take_id: "ending-take", source_start: 2000, source_end: 2500,
      output_start: 2000, output_end: 2500};
    const edit = {id: "original", title: "原剪辑", duration: 2500, time_base, clips: [
      {...first, id: "A", source_end: 800, output_end: 800},
      {...first, id: "B", source_start: 800, output_start: 800},
      {...last, id: "C"},
    ],
      render_source_index: ffmpeg ? 2 : null, notes: "", archived: false};
    const initial = invoke("save_project", {expected_revision: 0, expected_sha256: "", operation_key: "timeline-original",
      source_refs: [...source_refs, ...renderRefs.slice(0, 1)], content: {format_version: 1, title: "雨夜剪辑", form: "short", constraints: "",
        nodes: [scene("work", null, "work", "雨夜剪辑"), scene("opening", "work", "scene", "开场"), scene("ending", "work", "scene", "结尾")],
        takes: [take("opening-take", "opening"), take("ending-take", "ending")], edits: [edit],
        coverage: [], activity: [], assets: [], feedback: [], reworks: [], delivery: []}});
    const proposedEdit = {...edit, id: "reordered", title: "调色复剪", duration: 1500, render_source_index: ffmpeg ? 3 : null,
      clips: [
        {...first, output_start: 500, output_end: 1500, speed_num: 2},
        {...last, output_start: 0, output_end: 500, brightness_percent: 124},
        {...first, id: "sound", track: "audio", output_end: 1000, speed_num: 2},
      ], caption_tracks: [{id: "普通话", language: "zh-CN", mlt_language: "zho", burn_in: false, source_index: 1}]};
    const expected = {object_id: initial.object.object_id, expected_revision: initial.object.revision,
      expected_sha256: initial.sha256, operation_key: "timeline-candidate"};
    const colorBasis = call("work_changes.baseline", {work_ref, selection: {
      plugin_objects: [{owner_plugin_id: plugin_id, object_id: initial.object.object_id}],
    }}).baseline;
    const colorRequest = {work_ref, baseline: colorBasis};
    const colorComputation = call("work_changes.calculate", {...colorRequest,
      expected_state_sha256: call("work_changes.state", colorRequest).state_sha256,
      parameters: {edit: proposedEdit, selected: "ending"},
      method: {runtime: "rhai-1.27.0/1", source: `
        let project = state.plugin_objects[0];
        let edit = parameters.edit;
        let valid = false;
        for source_clip in project.content.edits[0].clips {
          if source_clip.take_id == edit.clips[1].take_id { valid = true; }
        }
        if !valid { throw "找不到所选原片"; }
        let clips = [];
        for clip in edit.clips {
          if clip.id == parameters.selected && clip.track == "video" {
            clip.brightness_range = #{start_tick: clip.source_start, end_tick: clip.source_end};
            clip.saturation_range = #{start_tick: clip.source_start, end_tick: clip.source_end};
            clip.saturation_keyframes = [
              #{retimed_source_tick: clip.source_start, percent: 0, interpolation: "hold"},
              #{retimed_source_tick: clip.source_end - 40, percent: 0, interpolation: "linear"}
            ];
          }
          clips.push(clip);
        }
        edit.clips = clips;
        #{edit: edit, object_id: project.object_ref.object_id, expected_revision: project.object_ref.revision,
          expected_sha256: project.object_ref.sha256}
      `}});
    expect(colorComputation.output.edit.clips[1].saturation_keyframes).toEqual([
      {retimed_source_tick: 2000, percent: 0, interpolation: "hold"},
      {retimed_source_tick: 2460, percent: 0, interpolation: "linear"},
    ]);
    expect(colorComputation.output.edit.clips[0]).toEqual(proposedEdit.clips[0]);
    const next: typeof proposedEdit = colorComputation.output.edit;
    const {candidate_ref} = ffmpeg
      ? invoke("save_project", {...expected, source_refs: [...source_refs, ...renderRefs],
        content: {...initial.object.content, edits: [edit, next]}}, true)
      : invoke("put_edit", {...colorComputation.output, operation_key: expected.operation_key}, true);
    expect(invoke("get_project", {object_id: initial.object.object_id}).sha256).toBe(initial.sha256);
    const {baseline} = call("work_changes.baseline", {work_ref,
      selection: {plugin_candidates: [candidate_ref], include_episode_directory: true}});
    const {preview, change_input} = call("work_changes.transform", {work_ref, baseline, parameters: {},
      method: {runtime: "rhai-1.27.0/1", source: `
        let episodes = state.episode_directory.map(|row| #{
          episode_id: row.episode_id, revision: row.revision, sha256: row.sha256, archived: row.archived
        });
        episodes.push(#{new_episode: #{title: "复剪试集", brief: ""}});
        #{documents: [], plugin_candidates: [state.plugin_candidates[0].candidate_ref],
          structure: #{expected: state.structure.expected, episodes: episodes}}
      `}});
    const proposal = call("agent_operations.prepare", {action: "hetu.work_changes.apply", summary: "审阅雨夜复剪",
      operation_key: "timeline-proposal", input: {...change_input, preview_sha256: preview.preview_sha256, operation_key: "timeline-apply"}});

    await selectProposal(proposal.proposal_id);
    const expand = view.getByRole("button", {name: "比较剪辑时间线", exact: true});
    const comparison = view.getByRole("region", {name: "剪辑时间线对照"});
    const before = comparison.getByRole("region", {name: "变更前时间线"});
    const after = comparison.getByRole("region", {name: "变更后时间线"});
    const picture = after.getByRole("region", {name: "画面"});
    await expand.press("Enter");
    await expect(before.getByRole("region", {name: "画面"}).getByRole("listitem").first()).toContainText("开场");
    await expect(before.getByRole("region", {name: "画面"}).getByRole("listitem").first()).toContainText("饱和度 100%");
    await expect(picture.getByRole("listitem").first()).toContainText("结尾");
    await expect(picture.getByRole("listitem").first()).toContainText("来源 2–2.5 秒");
    await expect(picture.getByRole("listitem").first()).toContainText("亮度 124%");
    const colorCurve = picture.getByText("饱和度关键帧 2 个", {exact: true});
    await expect(picture.getByText("亮度生效于素材 2–2.5 秒", {exact: true})).toBeVisible();
    await expect(picture.getByText("饱和度生效于素材 2–2.5 秒", {exact: true})).toBeVisible();
    await colorCurve.press("Enter");
    await expect(picture.getByText("素材 2 秒，0%，保持", {exact: true})).toBeVisible();
    await expect(picture.getByText("素材 2.46 秒，0%，线性", {exact: true})).toBeVisible();
    await colorCurve.press("Enter");
    await expect(picture.getByRole("listitem").last()).toContainText("速度 2 倍");
    await expect(after.getByRole("region", {name: "声音"})).toContainText("输出 0–1 秒");
    await expect(after.getByRole("region", {name: "文字字幕"})).toContainText("普通话（zh-CN），独立轨");
    expect(await picture.locator(".professional-timeline-track span").first().evaluate(element =>
      Number.parseFloat((element as HTMLElement).style.width))).toBeCloseTo(20);

    const playSource = picture.getByRole("button", {name: "播放结尾原区间", exact: true});
    await playSource.press("Enter");
    const player = comparison.getByRole("region", {name: "剪辑素材播放"});
    const video = player.locator("video");
    async function checkRender(side: typeof before, title: string, duration: number) {
      const opener = side.getByRole("button", {name: "播放固定成片", exact: true});
      await opener.press("Enter");
      await expect(video).toHaveAccessibleName(title);
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.videoWidth)).toBeGreaterThan(0);
      await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.duration)).toBeCloseTo(duration, 2);
      if (side === after) {
        const selector = player.getByRole("combobox", {name: "字幕语言"});
        const caption = () => video.evaluate((element: HTMLVideoElement) =>
          Array.from(element.textTracks).flatMap(track => Array.from(track.cues ?? []).map(cue => (cue as VTTCue).text)));
        await expect(selector).toHaveValue("普通话");
        await expect.poll(caption).toContain("渡口的灯亮了。🌿");
        await selector.selectOption("");
        await expect.poll(caption).toEqual([]);
        await selector.selectOption("普通话");
        await expect.poll(caption).toContain("渡口的灯亮了。🌿");
        await video.evaluate((element: HTMLVideoElement) => element.play());
        await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.ended)).toBe(true);
      }
      await player.getByRole("button", {name: "返回成片"}).press("Enter");
      await expect(video).toHaveCount(0);
      await expect(opener).toBeFocused();
    }
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.videoWidth)).toBeGreaterThan(0);
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeCloseTo(2);
    await video.evaluate((element: HTMLVideoElement) => element.play());
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => ({paused: element.paused, time: element.currentTime})))
      .toEqual({paused: true, time: 2.5});
    await player.getByRole("button", {name: "返回片段"}).press("Enter");
    await expect(video).toHaveCount(0);
    await expect(playSource).toBeFocused();
    if (ffmpeg) {
      await checkRender(before, "原剪辑成片", 2.5);
      await checkRender(after, "调色复剪成片", 1.5);
    } else await expect(after).toContainText("暂无固定成片。");
    const proposalRef = {proposal_id: proposal.proposal_id, proposal_sha256: proposal.proposal_sha256};
    const video_clip = {candidate_sha256: candidate_ref.sha256,
      clip: {side: "after", edit_id: "reordered", clip_id: "ending"}};
    const clipInput = {plugin_change: video_clip};
    const originalClip = call("agent_operations.get", {...proposalRef, source: clipInput}).comparison.clip;
    expect(originalClip.clip).toMatchObject({source_start: 2000, source_end: 2500, output_start: 0, output_end: 500});
    expect(originalClip.source_asset).toEqual(source_refs[0]);
    expect(originalClip.render_asset).toEqual(renderRefs[1] ?? null);
    const note = "把开头这段的亮度降低，保留片段顺序。";
    await picture.getByRole("button", {name: "就结尾片段提意见", exact: true}).press("Enter");
    const noteInput = view.getByRole("textbox", {name: "调整意见"});
    await expect(noteInput).toBeFocused();
    await expect(view.getByText("变更后，调色复剪，结尾，0–0.5 秒", {exact: true})).toBeVisible();
    await noteInput.fill(note);
    await view.getByRole("button", {name: "清除片段定位", exact: true}).press("Enter");
    await expect(noteInput).toHaveValue(note);
    await picture.getByRole("button", {name: "就结尾片段提意见", exact: true}).press("Enter");
    await view.getByRole("button", {name: "准备调整请求", exact: true}).press("Enter");
    await expect.poll(latestDraft).toContain(note);
    const delivered = await latestDraft();
    const handoff = JSON.parse(delivered.slice(delivered.indexOf("\n") + 1));
    expect(handoff.handoff_object.revises).toEqual({...proposalRef, note, video_clip});
    expect(handoff.fixed_refs.find((reference: any) => reference.kind === "work_change_proposal").video_clip)
      .toEqual(originalClip);
    if (surface === "stdio") {
      expect(handoff.management_ref?.grant_id).toBeTruthy();
      managementRef = handoff.management_ref;
    } else {
      expect(handoff.work_ref).toEqual(work_ref);
      expect(handoff.machine_entrypoint).toBe("hetu CLI/MCP");
      expect(handoff).not.toHaveProperty("management_ref");
    }

    const revisedEdit = {...next, title: "降低亮度复剪", render_source_index: null,
      clips: next.clips.map(clip => clip.id === "ending" ? {...clip, brightness_percent: 108} : clip)};
    const revised = invoke("put_edit", {...expected, operation_key: "timeline-revised-candidate", edit: revisedEdit}, true);
    const revisedBaseline = call("work_changes.baseline", {work_ref, selection: {plugin_candidates: [revised.candidate_ref]}}).baseline;
    const retry = call("work_changes.transform", {work_ref, baseline: revisedBaseline, parameters: {},
      method: {runtime: "rhai-1.27.0/1", source: "#{documents: [], plugin_candidates: [state.plugin_candidates[0].candidate_ref]}"}});
    const revisedInput = {action: "hetu.work_changes.apply", summary: "降低选定片段的亮度",
      operation_key: "timeline-revised-proposal", input: {...retry.change_input, preview_sha256: retry.preview.preview_sha256,
        operation_key: "timeline-revised-apply"}};
    const revises = {...proposalRef, note, video_clip};
    expect(response("agent_operations.prepare", {...revisedInput,
      revises: {...revises, video_clip: {...video_clip, clip: {...video_clip.clip, side: "before", clip_id: "sound"}}}}).error?.code).toBe("not_found");
    expect(response("agent_operations.prepare", {...revisedInput,
      revises: {...revises, video_clip: {...video_clip, candidate_sha256: revised.candidate_ref.sha256}}}).error?.code).toBe("not_found");
    expect(response("agent_operations.prepare", {...revisedInput,
      revises: {...revises, proposal_sha256: "0".repeat(64)}}).error?.code).toBe("hetu.stale_evidence");
    const revisedProposal = call("agent_operations.prepare", {...revisedInput, revises});
    expect(revisedProposal.revises).toEqual(revises);
    expect(call("agent_operations.get", proposalRef).state).toBe("pending");
    expect(invoke("get_project", {object_id: initial.object.object_id}).sha256).toBe(initial.sha256);
    await selectProposal(revisedProposal.proposal_id);
    await view.getByText("原方案与调整意见", {exact: true}).press("Enter");
    await expect(view.getByText(note, {exact: true})).toBeVisible();
    await expect(view.getByText("变更后，调色复剪，0–0.5 秒", {exact: true})).toBeVisible();
    await view.getByRole("button", {name: "查看原方案", exact: true}).press("Enter");
    await expect(view.getByRole("combobox", {name: "当前管理方案"})).toHaveValue(proposal.proposal_id);
    await view.getByText("让 AI 调整此方案", {exact: true}).press("Enter");
    await expect(noteInput).toHaveValue("");
    await expect(view.getByRole("button", {name: "清除片段定位"})).toHaveCount(0);
    await expand.press("Enter");
    await comparison.getByRole("button", {name: "返回专业工程"}).press("Enter");
    await expect(expand).toBeFocused();
    await approve();
    const {result: applied} = call("agent_operations.execute", {...proposalRef,
      operation_key: "timeline-execute"});
    pluginState("disable");
    expect(call("work_changes.review", {work_ref, change_ref: applied.change_ref, ...clipInput}).comparison.clip).toEqual(originalClip);
    await navigate(view, "变更历史");
    await view.getByRole("button", {name: /变更.*1 项专业工程/}).press("Enter");
    await expand.press("Enter");
    await expect(picture.getByRole("listitem").first()).toContainText("亮度 124%");
    await expect(colorCurve).toBeVisible();
    await expect(picture.getByText("饱和度生效于素材 2–2.5 秒", {exact: true})).toBeVisible();
    await expect(before).toContainText("原剪辑");
    if (ffmpeg) await checkRender(after, "调色复剪成片", 1.5);
    await comparison.getByRole("combobox", {name: "变更后剪辑"}).selectOption("original");
    await expect(picture.getByRole("listitem").first()).toContainText("开场");
    await view.getByRole("button", {name: "让 AI 准备撤销方案", exact: true}).press("Enter");
    await expect.poll(latestDraft).toContain("hetu.work_changes.restore_preview");
    const restoreDraft = await latestDraft();
    const outgoing = JSON.parse(restoreDraft.slice(restoreDraft.indexOf("\n") + 1));
    expect(outgoing.fixed_refs).toContainEqual({kind: "work_change", change_ref: applied.change_ref,
      read_action: "hetu.work_changes.review"});
    expect(outgoing.proposal_actions).toContain("hetu.work_changes.restore");
    pluginState("enable");
    const current = invoke("get_project", {object_id: initial.object.object_id});
    const inverseBase = {object_id: initial.object.object_id,
      expected_revision: current.object.revision, expected_sha256: current.sha256,
      source_refs: current.object.source_refs};
    const archived = {...current.object.content.edits.find((item: any) => item.id === next.id), archived: true};
    expect(archived).toEqual({...next, archived: true});
    const compensated = {...initial.object.content, edits: [...initial.object.content.edits, archived]};
    for (const [label, content] of [
      ["change-content", {...compensated, constraints: "越过固定前版的改动"}],
      ["extra-edit", {...compensated, edits: [...compensated.edits, {...archived, id: "extra"}]}],
      ["keep-active", current.object.content],
    ] as const) {
      const rejected = invoke("save_project", {...inverseBase, content,
        operation_key: "timeline-rejected-inverse-" + label}, true);
      expect(response("work_changes.restore_preview", {work_ref, change_ref: applied.change_ref,
        plugin_candidates: [rejected.candidate_ref]}).error.code).toBe("invalid_input");
    }
    const inverse = invoke("save_project", {...inverseBase, content: compensated,
      operation_key: "timeline-inverse-candidate"}, true);
    const restoreInput = {work_ref, change_ref: applied.change_ref,
      plugin_candidates: [inverse.candidate_ref], operation_key: "timeline-restore"};
    expect(call("work_changes.restore_preview", {work_ref, change_ref: applied.change_ref,
      plugin_candidates: [inverse.candidate_ref]})).toMatchObject({structure_changed: true, plugin_count: 1});
    const restoreProposal = call("agent_operations.prepare", {action: "hetu.work_changes.restore",
      summary: "恢复雨夜原剪辑和分集目录", input: restoreInput, operation_key: "timeline-restore-proposal"});
    const restoreReference = {proposal_id: restoreProposal.proposal_id, proposal_sha256: restoreProposal.proposal_sha256};
    const executeRestore = {...restoreReference, operation_key: "timeline-restore-execute"};
    expect(response("agent_operations.execute", executeRestore).error.code).toBe("hetu.author_confirmation_required");
    await navigate(view, "管理方案");
    await selectProposal(restoreProposal.proposal_id);
    await expect(view.getByRole("region", {name: "撤销范围"})).toBeVisible();
    await expect(view.getByRole("region", {name: "分集目录变化"})).toContainText("复剪试集");
    await expand.press("Enter");
    await expect(comparison.getByRole("combobox", {name: "变更前剪辑"})).toHaveValue("reordered");
    await expect(before.getByRole("region", {name: "画面"}).getByRole("listitem").first()).toContainText("结尾");
    await expect(after).toContainText("（已归档）");
    await expect(picture.getByRole("listitem").first()).toContainText("结尾");
    await approve();
    pluginState("disable", "-before-restore");
    const pluginError = response("agent_operations.execute", executeRestore).error;
    expect(pluginError).toMatchObject({code: "hetu.plugin_operation_failed", message: expect.stringContaining("原插件包未启用")});
    await view.getByRole("button", {name: "刷新管理方案", exact: true}).press("Enter");
    const review = view.getByRole("region", {name: "固定管理方案"});
    await expect(review).toContainText(pluginError.message, {timeout: 30000});
    await expect(review.getByRole("button", {name: "复制方案执行请求"})).toBeDisabled();
    expect(call("work_changes.list", {work_ref}).changes.map((row: any) => row.change_ref)).toEqual([applied.change_ref]);
    pluginState("enable", "-before-restore");
    await view.getByRole("button", {name: "刷新管理方案", exact: true}).press("Enter");
    await expect(review.getByRole("button", {name: "复制方案执行请求"})).toBeEnabled({timeout: 30000});
    await expect(review).not.toContainText(pluginError.message);
    expect(invoke("get_project", {object_id: initial.object.object_id}).sha256).toBe(current.sha256);
    const {result: restored} = call("agent_operations.execute", executeRestore);
    expect(restored.change.restores).toEqual(applied.change_ref);
    expect(call("agent_operations.execute", executeRestore).result).toEqual(restored);
    const restoredProject = invoke("get_project", {object_id: initial.object.object_id});
    expect(restoredProject.object.content).toEqual(compensated);
    expect(restoredProject.object.source_refs).toEqual(current.object.source_refs);
    expect(invoke("get_project", {object_id: initial.object.object_id, revision: current.object.revision}))
      .toMatchObject({sha256: current.sha256});
    await navigate(view, "变更历史");
    await view.getByRole("button", {name: /撤销.*1 项专业工程/}).press("Enter");
    await expect(view.getByRole("button", {name: "查看被撤销的记录"})).toBeVisible();
    const forward = invoke("save_project", {...inverseBase, expected_revision: restoredProject.object.revision,
      expected_sha256: restoredProject.sha256, content: current.object.content,
      operation_key: "timeline-reapply-candidate"}, true);
    expect(call("work_changes.restore_preview", {work_ref, change_ref: restored.change_ref,
      plugin_candidates: [forward.candidate_ref]})).toMatchObject({structure_changed: true, plugin_count: 1});
    const redoProposal = call("agent_operations.prepare", {action: "hetu.work_changes.restore", summary: "恢复复剪结果",
      operation_key: "timeline-reapply-proposal", input: {work_ref, change_ref: restored.change_ref,
        plugin_candidates: [forward.candidate_ref], operation_key: "timeline-reapply"}});
    await navigate(view, "管理方案");
    await selectProposal(redoProposal.proposal_id);
    await approve();
    const {result: redo} = call("agent_operations.execute", {proposal_id: redoProposal.proposal_id,
      proposal_sha256: redoProposal.proposal_sha256, operation_key: "timeline-reapply-execute"});
    expect(redo.change.restores).toEqual(restored.change_ref);
    const recutProject = invoke("get_project", {object_id: initial.object.object_id});
    expect(recutProject.object.content).toEqual(current.object.content);

    const object_id = initial.object.object_id;
    const {baseline: editBasis} = call("work_changes.baseline", {work_ref,
      selection: {plugin_objects: [{owner_plugin_id: plugin_id, object_id}]}});
    const stateRequest = {work_ref, baseline: editBasis};
    const {state_sha256, state} = call("work_changes.state", stateRequest);
    expect(state.plugin_objects[0].object_ref.sha256).toBe(recutProject.sha256);
    const calculate = {...stateRequest, expected_state_sha256: state_sha256,
      parameters: {edit_id: "original", pivot_id: "B", a_cut: 400, c_cut: 200},
      method: {runtime: "rhai-1.27.0/1", source: `
        fn part(clip, name, from, to) {
          clip.id = name;
          clip.source_start = from;
          clip.source_end = to;
          clip
        }
        let project = state.plugin_objects[0];
        let edit = project.content.edits.find(|item| item.id == parameters.edit_id);
        let pivot = edit.clips.index_of(|clip| clip.id == parameters.pivot_id);
        let a = edit.clips[pivot - 1];
        let b = edit.clips[pivot];
        let c = edit.clips[pivot + 1];
        let a_cut = a.source_start + parameters.a_cut;
        let c_cut = c.source_start + parameters.c_cut;
        let source_parts = [
          part(c, c.id + "1", c.source_start, c_cut), part(a, a.id + "1", a.source_start, a_cut), b,
          part(c, c.id + "2", c_cut, c.source_end), part(a, a.id + "2", a_cut, a.source_end)
        ];
        let clips = [];
        let position = 0;
        for clip in source_parts {
          if clip.source_time_base != edit.time_base || clip.speed_num != clip.speed_den {
            throw "剪法仅适用于相同时基的常速素材";
          }
          clip.output_start = position;
          position += clip.source_end - clip.source_start;
          clip.output_end = position;
          clips.push(clip);
        }
        edit.id = "interleaved";
        edit.title = "五段交错剪辑";
        edit.clips = clips;
        edit.duration = position;
        edit.render_source_index = ();
        #{object_id: project.object_ref.object_id, expected_revision: project.object_ref.revision,
          expected_sha256: project.object_ref.sha256, edit: edit}
      `}};
    expect(response("work_changes.calculate", {...calculate, expected_state_sha256: "0".repeat(64)}).error)
      .toMatchObject({code: "hetu.stale_evidence", transform_diagnostic: {phase: "baseline"}});
    const computation = call("work_changes.calculate", calculate);
    expect(computation.execution.state_sha256).toBe(state_sha256);
    const interleaved = computation.output.edit;
    const clips = interleaved.clips as (typeof first)[];
    expect(interleaved.duration).toBe(2500);
    expect(clips.map(clip => [clip.id, clip.source_start, clip.source_end, clip.output_start, clip.output_end])).toEqual([
      ["C1", 2000, 2200, 0, 200], ["A1", 0, 400, 200, 600], ["B", 800, 2000, 600, 1800],
      ["C2", 2200, 2500, 1800, 2100], ["A2", 400, 800, 2100, 2500],
    ]);
    expect(clips.every(clip => clip.output_time_base.num === time_base.num &&
      clip.output_time_base.den === time_base.den)).toBe(true);
    if (ffmpeg) {
      const frame = (tick: number) => tick * 30 * time_base.num / time_base.den;
      const branches = clips.map((_, index) => `[input${index}]`).join("");
      const segments = clips.map((clip, index) => `[input${index}]trim=start_frame=${frame(clip.source_start)}` +
        `:end_frame=${frame(clip.source_end)},setpts=PTS-STARTPTS[part${index}]`);
      const parts = clips.map((_, index) => `[part${index}]`).join("");
      const filter = [`[0:v]fps=30,split=${clips.length}${branches}`, ...segments,
        `${parts}concat=n=${clips.length}:v=1:a=0,fps=30[v]`].join(";");
      const output = path.join(root, "interleaved.mp4");
      runFfmpeg(ffmpeg, ["-i", sourcePath, "-filter_complex", filter, "-map", "[v]",
        "-c:v", "libx264", "-crf", "0", "-pix_fmt", "yuv420p", output]);
      const sourceFrames = frames(ffmpeg, sourcePath);
      expect(frames(ffmpeg, output)).toEqual(clips.flatMap(clip =>
        sourceFrames.slice(frame(clip.source_start), frame(clip.source_end))));
    }
    const rejectedEdit = {...interleaved, duration: 2499};
    const rejectedArgs = {...computation.output, edit: rejectedEdit, operation_key: "timeline-interleaved-invalid"};
    expect(invokeResult("put_edit", rejectedArgs, true).result.error.code).toBe("invalid_input");
    const interleaveArgs = {...computation.output, operation_key: "timeline-interleaved-candidate"};
    const interleaveCandidate = invoke("put_edit", interleaveArgs, true).candidate_ref;
    expect(invoke("get_project", {object_id}).sha256).toBe(recutProject.sha256);
    const {baseline: interleaveBasis} = call("work_changes.baseline", {work_ref,
      selection: {include_episode_directory: true, plugin_candidates: [interleaveCandidate]}});
    const interleaveTrial = call("work_changes.transform", {work_ref, baseline: interleaveBasis, parameters: {},
      method: {runtime: "rhai-1.27.0/1", source: `
        let episodes = state.episode_directory.map(|row| #{
          episode_id: row.episode_id, revision: row.revision, sha256: row.sha256, archived: row.archived
        });
        episodes.push(#{new_episode: #{title: "交错剪辑试集", brief: ""}});
        #{documents: [], plugin_candidates: [state.plugin_candidates[0].candidate_ref],
          structure: #{expected: state.structure.expected, episodes: episodes}}
      `}});
    const calculationProof = {transform: calculate, candidate_ref: interleaveCandidate,
      result_sha256: computation.execution.result_sha256};
    const interleaveChangeInput = {...interleaveTrial.change_input, professional_calculation: calculationProof};
    const interleavePreview = call("work_changes.preview", interleaveChangeInput).preview;
    expect(interleavePreview.method_calculation.execution).toEqual(computation.execution);
    expect(response("work_changes.preview", {...interleaveChangeInput,
      professional_calculation: {...calculationProof, result_sha256: "0".repeat(64)}}).error.code).toBe("hetu.stale_evidence");
    const recordedTrial = {work_ref, outcome: "trial", goal: "三段素材交错成五段", transform: calculate,
      retain_method_title: "五段交错剪法", preview_sha256: interleavePreview.preview_sha256,
      operation_key: "timeline-interleave-record-trial",
      professional: {candidate_ref: interleaveCandidate, change_input: interleaveChangeInput,
        result_sha256: computation.execution.result_sha256}};
    const alternative = invoke("put_edit", {...rejectedArgs, edit: {...interleaved, title: "其他五段"},
      operation_key: "timeline-interleaved-alternative"}, true).candidate_ref;
    expect(response("work_changes.methods.record_use", {...recordedTrial, professional: {
      ...recordedTrial.professional, candidate_ref: alternative,
      change_input: {...interleaveTrial.change_input, plugin_candidates: [alternative]},
    }}).error.code).toBe("hetu.stale_evidence");
    const otherCalculate = {...calculate, parameters: {...calculate.parameters, a_cut: 300}};
    const otherComputation = call("work_changes.calculate", otherCalculate);
    expect(response("work_changes.methods.record_use", {...recordedTrial, transform: otherCalculate, professional: {
      ...recordedTrial.professional, result_sha256: otherComputation.execution.result_sha256,
    }}).error.code).toBe("hetu.stale_evidence");
    expect(response("work_changes.methods.record_use", {...recordedTrial, preview_sha256: "0".repeat(64)})
      .error.code).toBe("revision_conflict");
    const retention = call("agent_operations.prepare", {action: "hetu.work_changes.methods.record_use",
      summary: "留存五段交错剪法", operation_key: "timeline-interleave-retention-proposal", input: recordedTrial});
    await selectProposal(retention.proposal_id);
    await expect(view.getByRole("heading", {name: "留存五段交错剪法", exact: true})).toBeVisible();
    await expect(expand).toBeVisible();
    await expand.click();
    await expect(picture.getByRole("listitem")).toHaveCount(5);
    await approve();
    const {result: retained} = call("agent_operations.execute", {proposal_id: retention.proposal_id,
      proposal_sha256: retention.proposal_sha256, operation_key: "timeline-interleave-retention-execute"});
    expect(retained.record.evidence.professional).toEqual({action: "put_edit", candidate_ref: interleaveCandidate, package_sha256});
    const interleaveProposal = call("agent_operations.prepare", {action: "hetu.work_changes.apply", summary: "审阅五段交错剪辑",
      operation_key: "timeline-interleave-proposal", input: {...interleaveChangeInput,
        preview_sha256: interleavePreview.preview_sha256, operation_key: "timeline-interleave-apply"}});
    await selectProposal(interleaveProposal.proposal_id);
    await expect(view.getByRole("heading", {name: "审阅五段交错剪辑", exact: true})).toBeVisible();
    await expand.click();
    await expect(comparison).toBeVisible();
    await comparison.getByRole("combobox", {name: "变更前剪辑"}).selectOption("original", {timeout: 20000});
    await expect(before.getByRole("region", {name: "画面"}).getByRole("listitem")).toHaveCount(3);
    await expect(picture.getByRole("listitem")).toHaveCount(5);
    await expect(picture.getByRole("listitem").first()).toContainText("来源 2–2.2 秒");
    await expect(picture.getByRole("listitem").last()).toContainText("来源 0.4–0.8 秒");
    await approve();
    const interleaveExecution = {proposal_id: interleaveProposal.proposal_id, proposal_sha256: interleaveProposal.proposal_sha256,
      operation_key: "timeline-interleave-execute"};
    const {result: interleaveApplied} = call("agent_operations.execute", interleaveExecution);
    expect(call("agent_operations.execute", interleaveExecution).result).toEqual(interleaveApplied);
    expect(interleaveApplied.change.method_calculation.execution).toEqual(computation.execution);
    const adoption = {work_ref, outcome: "applied", trial_ref: retained.use_ref,
      change_ref: interleaveApplied.change_ref, operation_key: "timeline-interleave-record-adoption"};
    const appliedReceipt = call("work_changes.methods.record_use", adoption);
    expect(appliedReceipt.record.evidence.change_ref).toEqual(interleaveApplied.change_ref);
    expect(call("work_changes.methods.record_use", adoption)).toEqual(appliedReceipt);
    expect(response("work_changes.calculate", calculate).error.code).toBe("revision_conflict");
    const afterInterleave = invoke("get_project", {object_id});
    expect(afterInterleave.object.content.edits.at(-1)).toEqual(interleaved);
    const undoCandidate = invoke("put_edit", {object_id, expected_revision: afterInterleave.object.revision,
      expected_sha256: afterInterleave.sha256, operation_key: "timeline-interleave-inverse",
      edit: {...interleaved, archived: true}}, true).candidate_ref;
    const undo = call("agent_operations.prepare", {action: "hetu.work_changes.restore", summary: "撤销五段交错剪辑",
      operation_key: "timeline-interleave-undo-proposal", input: {work_ref, change_ref: interleaveApplied.change_ref,
        plugin_candidates: [undoCandidate], operation_key: "timeline-interleave-undo"}});
    await selectProposal(undo.proposal_id);
    await expect(view.getByRole("heading", {name: "撤销五段交错剪辑", exact: true})).toBeVisible();
    await expect(view.getByRole("region", {name: "撤销范围"})).toBeVisible();
    await approve();
    const {result: undone} = call("agent_operations.execute", {proposal_id: undo.proposal_id,
      proposal_sha256: undo.proposal_sha256, operation_key: "timeline-interleave-undo-execute"});
    expect(undone.change.restores).toEqual(interleaveApplied.change_ref);
    expect(invoke("get_project", {object_id}).object.content.edits).toEqual([
      ...recutProject.object.content.edits, {...interleaved, archived: true},
    ]);
    expect(invoke("get_project", {object_id, revision: afterInterleave.object.revision}).sha256).toBe(afterInterleave.sha256);
    await navigate(view, "变更历史");
    await view.getByRole("button", {name: /撤销.*1 项专业工程/}).first().press("Enter");
    const retainHistorical = view.getByRole("button", {name: "让 AI 留存此次剪法", exact: true});
    await expect(retainHistorical).toHaveCount(0);
    await view.getByRole("button", {name: "查看被撤销的记录"}).press("Enter");
    await retainHistorical.press("Enter");
    await expect.poll(latestDraft).toContain("请留存选中变更所用的剪法");
    const historicalDraft = await latestDraft();
    const historicalHandoff = JSON.parse(historicalDraft.slice(historicalDraft.indexOf("\n") + 1));
    expect(historicalHandoff.fixed_refs).toContainEqual({kind: "work_change", change_ref: interleaveApplied.change_ref,
      read_action: "hetu.work_changes.review"});
    expect(historicalHandoff.proposal_actions).toContain("hetu.work_changes.methods.record_use");
    const historicalUse = {work_ref, outcome: "applied", change_ref: interleaveApplied.change_ref,
      goal: recordedTrial.goal, retain_method_title: "从历史留存五段交错剪法", operation_key: "timeline-retain-historical"};
    for (const unsupported of [undone.change_ref, applied.change_ref]) {
      expect(response("work_changes.methods.record_use", {...historicalUse, change_ref: unsupported}).error.code)
        .toBe("hetu.replay_unavailable");
    }
    const historyPlan = call("agent_operations.prepare", {action: "hetu.work_changes.methods.record_use",
      summary: historicalUse.retain_method_title, operation_key: "timeline-retain-historical-plan", input: historicalUse});
    await navigate(view, "管理方案");
    await selectProposal(historyPlan.proposal_id);
    await expect(view.getByRole("heading", {name: historicalUse.retain_method_title, exact: true})).toBeVisible();
    await expect(expand).toBeVisible();
    await expand.click();
    await expect(picture.getByRole("listitem")).toHaveCount(5);
    await expect(picture).toContainText("来源 2–2.2 秒");
    await approve();
    const historyExecution = {proposal_id: historyPlan.proposal_id, proposal_sha256: historyPlan.proposal_sha256,
      operation_key: "timeline-retain-historical-execute"};
    const {result: historical} = call("agent_operations.execute", historyExecution);
    expect(call("agent_operations.execute", historyExecution).result).toEqual(historical);
    expect(historical.record.evidence).toMatchObject({change_ref: interleaveApplied.change_ref,
      execution: computation.execution, professional: {candidate_ref: interleaveCandidate}});
    const source = {work_ref, method_ref: historical.record.evidence.retained_method.method_ref};
    expect(call("work_changes.methods.replay", source)).toMatchObject({reproduced: true,
      execution: computation.execution, original_preview_sha256: recordedTrial.preview_sha256});
    expect(call("work_changes.methods.skill_package", {...source, name: "interleave-video",
      parameter_guide: "指定原剪辑、居中片段和前后片段的切点。"}).method_file.professional.action).toBe("put_edit");
    const methodPluginId = "org.hetu.interleave-fixture";
    const methodAction = "interleave-timeline";
    const goals = [historicalUse.goal];
    const {methods: [applicationEvidence]} = call("work_changes.methods.list_uses", {
      work_ref, goals, method_sha256: computation.execution.method_sha256, group_by_method: true, include_evidence: true,
    });
    const usageEvidence = {goals, evidence_sha256: applicationEvidence.evidence_sha256, use_ref: historical.use_ref};
    const packageInput = {...source,
      plugin_id: methodPluginId, version: "0.1.0", action_id: methodAction, license: "MIT",
      work_kinds: ["video"], description: {"zh-CN": "五段交错剪辑", en: "Interleave five clips"},
      parameters_schema: {type: "object", additionalProperties: false,
        required: ["edit_id", "pivot_id", "a_cut", "c_cut"],
        properties: {edit_id: {type: "string", minLength: 1}, pivot_id: {type: "string", minLength: 1},
          a_cut: {type: "integer", minimum: 1}, c_cut: {type: "integer", minimum: 1}}}};
    expect(source.method_ref).not.toEqual(retained.record.evidence.retained_method.method_ref);
    expect(response("work_changes.methods.plugin_package", {...packageInput, usage_evidence: usageEvidence,
      method_ref: retained.record.evidence.retained_method.method_ref}).error.code).toBe("invalid_input");
    const methodPackage = call("work_changes.methods.plugin_package", {...packageInput, usage_evidence: usageEvidence});
    expect(methodPackage.usage_evidence).toEqual({...usageEvidence, change_ref: interleaveApplied.change_ref});
    expect(call("work_changes.methods.plugin_package", packageInput).files).toEqual(methodPackage.files);
    expect(methodPackage.professional).toMatchObject({owner_plugin_id: plugin_id, action: "put_edit", package_sha256});
    const replacementMethod = {...calculate.method, source: "// 保留原交错剪法\n" + calculate.method.source};
    const replacementInput = {...packageInput, version: "0.2.0", replacement_method: replacementMethod,
      usage_evidence: {...usageEvidence, replay_refs: [{work_ref, use_ref: historical.use_ref}]}};
    const replacementPackage = call("work_changes.methods.plugin_package", replacementInput);
    expect(replacementPackage).toMatchObject({source_method_sha256: computation.execution.method_sha256,
      verified_parameter_examples: 1, professional: methodPackage.professional,
      usage_evidence: {replays: [{work_ref, use_ref: historical.use_ref, matches_retained_result: true,
        original_execution: computation.execution, replacement_execution: {
          method_sha256: replacementPackage.method_sha256, result_sha256: computation.execution.result_sha256,
        }}]}});
    expect(replacementPackage.method_sha256).not.toBe(computation.execution.method_sha256);
    const replacementSkill = call("work_changes.methods.skill_package", {...source, name: "interleave-video",
      parameter_guide: "指定原剪辑、居中片段和前后片段的切点。",
      replacement_method: replacementMethod, usage_evidence: replacementInput.usage_evidence});
    expect(replacementSkill).toMatchObject({method_sha256: replacementPackage.method_sha256,
      method_file: {method: replacementMethod, professional: replacementPackage.professional},
      usage_evidence: replacementPackage.usage_evidence});
    expect(replacementSkill.skill_markdown).toContain("\n# interleave-video\n");
    expect(replacementSkill.skill_markdown).toContain("\n2. 凭方法、摘要、本次参数和基线");
    if (supportsRangeEditing) {
      const shared = invoke("get_project", {object_id});
      const clipCount = 1160;
      const clips = Array.from({length: clipCount}, (_, index) => ({
        ...first, id: `long-${index}`, output_start: index * 2000, output_end: (index + 1) * 2000,
      }));
      const longEdit = {...edit, id: "extended", title: "长时间线", render_source_index: null, notes: "",
        duration: clipCount * 2000, clips};
      const large = invoke("save_project", {expected_revision: 0, expected_sha256: "",
        operation_key: "timeline-long-project", source_refs: shared.object.source_refs,
        content: {...shared.object.content, title: "长工程", edits: [longEdit]}});
      expect(Buffer.byteLength(JSON.stringify(large.object.content))).toBeGreaterThan(256 * 1024);
      const changed = clips[1037];
      const split = changed.output_start + 1000;
      const lateCandidate = invoke("patch_edit_range", {object_id: large.object.object_id,
        expected_revision: large.object.revision, expected_sha256: large.sha256,
        operation_key: "timeline-long-split", edit_id: longEdit.id, track: "video", start: changed.output_start, end: changed.output_end,
        replacements: [{clip_id: changed.id, clips: [
          {...changed, source_end: 1000, output_end: split},
          {...changed, id: "long-split", source_start: 1000, output_start: split},
        ]}]}, true).candidate_ref;
      const input = {work_ref, documents: [], plugin_candidates: [lateCandidate]};
      const preflight = call("work_changes.preview", input).preview;
      const longProposal = call("agent_operations.prepare", {action: "hetu.work_changes.apply", summary: "审阅长时间线的拆分",
        operation_key: "timeline-long-proposal", input: {...input, preview_sha256: preflight.preview_sha256,
          operation_key: "timeline-long-apply"}});
      const reference = {proposal_id: longProposal.proposal_id, proposal_sha256: longProposal.proposal_sha256};
      const selection = {candidate_sha256: lateCandidate.sha256, timeline: {side: "after", edit_id: longEdit.id, changed_only: true}};
      const read = call("agent_operations.get", {...reference, source: {plugin_change: selection}}).comparison;
      expect(read.total).toBe(2);
      expect(read.clips.map((row: any) => row.clip.id)).toEqual([changed.id, "long-split"]);
      expect(response("agent_operations.get", {...reference, source: {plugin_change: {...selection, snapshot: {side: "after"}}}}).error.code)
        .toBe("invalid_input");
      await navigate(view, "管理方案");
      await page.setViewportSize({width: 660, height: 900});
      await page.emulateMedia({colorScheme: "dark"});
      await selectProposal(longProposal.proposal_id);
      const startingReads = (await reads()).length;
      await expand.press("Enter");
      const filter = comparison.getByRole("combobox", {name: "片段范围"});
      await expect(filter).toHaveValue("changed");
      await expect(before.getByRole("listitem")).toHaveCount(1);
      await expect(picture.getByRole("listitem")).toHaveCount(2);
      await expect(picture.getByRole("listitem").last()).toContainText("输出 2075–2076 秒");
      const focused = (await reads()).slice(startingReads);
      expect(focused).toHaveLength(4);
      expect(focused.every(selection => selection.timeline && !selection.snapshot)).toBe(true);
      await filter.selectOption("all");
      await expect(picture.getByRole("listitem")).toHaveCount(24);
      await expect(picture.getByRole("listitem").first()).toContainText("输出 0–2 秒");
      await after.getByRole("button", {name: "下一页", exact: true}).press("Enter");
      await expect(picture.getByRole("listitem").first()).toContainText("输出 48–50 秒");
      await after.getByRole("button", {name: "上一页", exact: true}).press("Enter");
      await expect(picture.getByRole("listitem").first()).toContainText("输出 0–2 秒");
      await filter.selectOption("changed");
      await expect(picture.getByRole("listitem").last()).toContainText("输出 2075–2076 秒");
      await comparison.getByRole("button", {name: "返回专业工程", exact: true}).press("Enter");
      await expect(expand).toBeFocused();
      await approve();
      const {result: appliedLong} = call("agent_operations.execute", {...reference, operation_key: "timeline-long-execute"});
      const history = call("work_changes.review", {work_ref, change_ref: appliedLong.change_ref, plugin_change: selection}).comparison;
      expect(history).toEqual(read);
      await page.setViewportSize({width: 1280, height: 900});
      await page.emulateMedia({colorScheme: "light"});
    }
    const methodDirectory = path.join(root, "retained-interleave");
    const exported = response("work_changes.methods.plugin_package", replacementInput, true, methodDirectory);
    expect(exported.status, exported.error?.message).toBe("succeeded");
    expect(exported.data).toEqual({...replacementPackage, package_directory: methodDirectory});
    for (const file of replacementPackage.files) {
      expect(["plugin.json", "backend.mjs"]).toContain(file.path);
      const content = await readFile(path.join(methodDirectory, file.path));
      expect(content).toEqual(Buffer.from(file.base64, "base64"));
      expect(hash(content)).toBe(file.sha256);
      expect(content.toString()).not.toContain(work_ref.object_id);
      expect(content.toString()).not.toContain(recordedTrial.preview_sha256);
      expect(content.toString()).not.toContain(usageEvidence.evidence_sha256);
    }
    const verifiedPackage = call("plugins.inspect_package", {package_directory: methodDirectory}, false);
    expect(verifiedPackage.manifest).toEqual(replacementPackage.manifest);
    const methodIdentity = {plugin_id: methodPluginId, package_sha256: verifiedPackage.package_sha256};
    const pluginChange = (action: "install" | "disable") => call("plugins.apply", {action, ...methodIdentity,
      ...(action === "install" ? {package_directory: methodDirectory} : {}),
      expected_sha256: call("plugins.inspect", {}, false).state_sha256,
      operation_key: "timeline-method-" + action, authorization_note: "隔离验收"}, false);
    expect(pluginChange("install").package_sha256).toBe(verifiedPackage.package_sha256);
    const sourceGrant = managementRef;
    const secondFixture = spawnSync(fixtureBinary("baseline_fixture"),
      [path.join(root, "reuse-work"), collaboration, "--captions"], {encoding: "utf8"});
    expect(secondFixture.status, secondFixture.error?.message ?? secondFixture.stderr).toBe(0);
    const reuse = JSON.parse(secondFixture.stdout);
    const targetWork = reuse.video;
    managementRef = reuse.grants.video;
    const targetBinding = {...binding, work_ref: targetWork};
    const targetCaps = call("plugins.capabilities", targetBinding).capabilities_sha256;
    function targetPlugin(action: string, args: Record<string, unknown>, prepare = false) {
      const {result} = call("plugins.invoke", {...targetBinding, capabilities_sha256: targetCaps,
        action, arguments: args, ...(prepare ? {prepare_work_change: true} : {})});
      expect(result.status, result.error?.message).toBe("succeeded");
      return result.data;
    }
    const targetMedia = call("video.media.get", {work_ref: targetWork, media_ref: reuse.second}).media;
    const targetProject = targetPlugin("save_project", {expected_revision: 0, expected_sha256: "",
      operation_key: "timeline-new-work-original", source_refs: [{kind: "asset", work_ref: targetWork, ...targetMedia.asset_ref}],
      content: {...initial.object.content, edits: [{...edit, render_source_index: null}]}});
    const targetId = targetProject.object.object_id;
    const {baseline: targetBase} = call("work_changes.baseline", {work_ref: targetWork,
      selection: {plugin_objects: [{owner_plugin_id: plugin_id, object_id: targetId}]}});
    const reuseRequest = {source, work_ref: targetWork, baseline: targetBase,
      parameters: {...calculate.parameters, a_cut: 300, c_cut: 300}};
    expect(response("work_changes.methods.preview", reuseRequest).error.code).toBe("forbidden");
    const recalculated = call("work_changes.methods.preview", {...reuseRequest, method_management_ref: sourceGrant});
    expect(recalculated).toMatchObject({method_source: source,
      professional: {action: "put_edit", owner_plugin_id: plugin_id, package_sha256},
      output: {object_id: targetId, expected_sha256: targetProject.sha256}});
    expect(recalculated.execution.method_sha256).toBe(computation.execution.method_sha256);
    expect(recalculated.output.edit.clips.map((clip: typeof first) => clip.source_end)).toEqual([2300, 300, 2000, 2500, 800]);
    const methodScope = {...methodIdentity, work_ref: targetWork};
    const methodCapabilities = call("plugins.capabilities", methodScope);
    expect(methodCapabilities.actions).toEqual(replacementPackage.manifest.contributions.actions);
    const invocation = {...methodScope, action: methodAction,
      capabilities_sha256: methodCapabilities.capabilities_sha256,
      arguments: {baseline: targetBase, parameters: reuseRequest.parameters}};
    const packaged = call("plugins.invoke", invocation);
    expect(packaged.invocation.effect).toBe("read");
    expect(packaged.result.data).toMatchObject({
      output: recalculated.output, execution: {...recalculated.execution, method_sha256: replacementPackage.method_sha256},
      professional: recalculated.professional,
      transform: {work_ref: targetWork, baseline: targetBase, parameters: reuseRequest.parameters,
        expected_method_sha256: replacementPackage.method_sha256},
    });
    const agent = new Client({name: "hetu-professional-method-test", version: "1"});
    const transport = new StdioClientTransport({command: machineBinary("hetu-mcp"),
      args: ["--client", "codex", "--collaboration-dir", collaboration], env, stderr: "pipe"});
    transport.stderr?.on("data", () => {});
    await agent.connect(transport);
    try {
      const mcp = async (name: string, input: Record<string, unknown>) => (await agent.callTool({
        name, arguments: {...input, management_ref: managementRef},
      })).structuredContent as any;
      const discovered = await mcp("hetu_plugins_capabilities", methodScope);
      expect(discovered.data.capabilities_sha256).toBe(methodCapabilities.capabilities_sha256);
      const invoked = await mcp("hetu_plugins_invoke", invocation);
      expect(invoked.data.result).toEqual(packaged.result);
      const unsupported = await mcp("hetu_plugins_invoke", {...invocation,
        arguments: {...invocation.arguments, parameters: {...reuseRequest.parameters, a_cut: 0}}});
      expect(unsupported).toMatchObject({status: "blocked", error: {
        code: "hetu.plugin_operation_failed", message: expect.stringContaining("不符合Schema"),
      }});
      const rejectedPrepare = await mcp("hetu_plugins_invoke", {...invocation, prepare_work_change: true});
      expect(rejectedPrepare).toMatchObject({status: "blocked", error: {code: "invalid_input"}});
    } finally {await agent.close();}
    const {output: targetOutput, execution: targetExecution, transform: targetTransform, professional} = packaged.result.data;
    const targetCandidate = targetPlugin(professional.action,
      {...targetOutput, operation_key: "timeline-new-work-candidate"}, true).candidate_ref;
    const targetChangeInput = {work_ref: targetWork, documents: [], plugin_candidates: [targetCandidate],
      professional_calculation: {transform: targetTransform, candidate_ref: targetCandidate,
        result_sha256: targetExecution.result_sha256}};
    const targetPreview = call("work_changes.preview", targetChangeInput).preview;
    const targetPlan = call("agent_operations.prepare", {action: "hetu.work_changes.apply", summary: "在另一作品采用交错剪法",
      operation_key: "timeline-new-work-plan", input: {...targetChangeInput,
        preview_sha256: targetPreview.preview_sha256, operation_key: "timeline-new-work-apply"}});
    const targetRef = {proposal_id: targetPlan.proposal_id, proposal_sha256: targetPlan.proposal_sha256};
    const targetStatus = call("agent_operations.get", targetRef);
    call("agent_operations.record_decision", {...targetRef, decision: "approve",
      expected_state_revision: targetStatus.state_revision, operation_key: "timeline-new-work-decision",
      authorization_note: "隔离验收确认此固定剪辑方案"});
    const {result: targetApplied} = call("agent_operations.execute", {...targetRef, operation_key: "timeline-new-work-execute"});
    expect(targetApplied.change.plugin_changes[0].candidate_ref).toEqual(targetCandidate);
    expect(targetApplied.change.method_calculation.execution).toEqual(targetExecution);
    expect(targetPlugin("get_project", {object_id: targetId}).object.content.edits.at(-1)).toEqual(recalculated.output.edit);
    const stale = call("plugins.invoke", invocation);
    expect(stale.result.error.code).toBe("revision_conflict");
    pluginChange("disable");
    expect(response("plugins.invoke", invocation).status).not.toBe("succeeded");
    const targetRetained = call("work_changes.methods.record_use", {work_ref: targetWork, outcome: "applied",
      change_ref: targetApplied.change_ref, retain_method_title: "第二部作品的五段交错剪法",
      goal: recordedTrial.goal, operation_key: "timeline-new-work-retained"});
    expect(call("work_changes.methods.replay", {work_ref: targetWork,
      method_ref: targetRetained.record.evidence.retained_method.method_ref})).toMatchObject({
      reproduced: true, execution: targetExecution, original_preview_sha256: targetPreview.preview_sha256,
    });
  } finally {await host.close();}
};
