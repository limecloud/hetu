import {test,expect} from "@playwright/test";
import {mkdtemp,mkdir,readFile,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";
import {tmpdir} from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {AppServer} from "../../desktop/src/main/rpc.ts";
import {navigate} from "../../desktop/tests/navigation.ts";
import {openWorkbenchHost,type WorkbenchSurface} from "./workbench-host.ts";
import {writeNativeDialogFixture} from "./native-dialog-fixture.ts";
import {fixtureBinary,machineBinary} from "../../desktop/tests/acceptance-paths.ts";

type Fault={action:string;mode:"fail"|"hold-error"|"lost";media_id?:string};

test("视频原意见交接后，从原片定位独立 MCP 交回的试剪", async ({page}, info) => {
  test.setTimeout(120000);
  page.setDefaultTimeout(15000);
  const folder = await mkdtemp(path.join(tmpdir(), "hetu-video-revision-"));
  const workspace = path.join(folder, "work"), profile = path.join(folder, "profile"), collaboration = path.join(folder, "collaboration");
  const env = {...process.env, HETU_DESKTOP_PROFILE: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "local-settings"),
    HETU_PLUGIN_STATE_DIR: profile, HETU_COLLABORATION_DIR: collaboration};
  const seeded = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(seeded.status, seeded.stderr).toBe(0);
  const {video: work, second: previous, first, episode_id} = JSON.parse(seeded.stdout);
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1,
    roots: [{path: workspace, workspace_id: work.workspace_id, works: [{work_ref: work, title: "默认视频"}]}]}));
  const host = await openWorkbenchHost("stdio", page, env, undefined, "send");
  const agent = new Client({name: "video-revision-acceptance", version: "1"});
  try {
    const channel = new StdioClientTransport({command: machineBinary("hetu-mcp"),
      args: ["--client", "codex", "--collaboration-dir", collaboration], env, stderr: "pipe"});
    channel.stderr?.on("data", () => {});
    await agent.connect(channel);
    const call = async (action: string, input: unknown) => {
      const {structuredContent} = await agent.callTool({name: "hetu_call_action", arguments: {
        action: "hetu.execution.invoke", input: {workspace_path: workspace, command: {action, input, contract_revision: "1"}},
      }});
      const result = structuredContent as any;
      return result.status === "succeeded" ? result.data.result : result;
    };
    const {view} = host;
    await view.getByRole("button", {name: "打开作品 默认视频", exact: true}).click();
    await navigate(view, "视频");
    const review = view.getByRole("region", {name: "视频作品", exact: true});
    const player = review.locator("article.video-review-content > .media-preview video");
    await expect(review.getByRole("heading", {name: "雨夜第二版 片段"})).toBeVisible();
    const comment = "只交回标记内的反应镜头。🌿";
    await review.getByRole("checkbox", {name: "指定片段"}).check();
    await review.getByRole("spinbutton", {name: "意见开始秒数"}).fill("0.75");
    await review.getByRole("spinbutton", {name: "意见结束秒数"}).fill("1.25");
    await review.getByRole("textbox", {name: "视频修改意见"}).fill(comment);
    await review.getByRole("button", {name: "保存意见", exact: true}).click();
    await review.getByRole("button", {name: "定位意见", exact: true}).click();
    await expect.poll(() => player.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeCloseTo(0.75, 2);
    await review.getByRole("button", {name: "按此返工", exact: true}).click();
    await expect(review.getByRole("alert")).toHaveCount(0);
    await review.getByRole("button", {name: "交给 Agent", exact: true}).click();
    await expect(review.getByRole("status").filter({hasText: "已交给 Agent"})).toBeVisible();
    const messages = await page.evaluate(() => window.harness.wireMessages);
    expect(messages).toHaveLength(1);
    const prompt = JSON.stringify(messages);
    expect(prompt).toContain(comment);
    expect(prompt).toContain(previous.sha256);
    const notes = await call("hetu.video.feedback.list", {work_ref: work, media_ref: previous});
    expect(notes.status, JSON.stringify(notes)).toBe("succeeded");
    expect(notes.data.total).toBe(1);
    const note = notes.data.items[0];
    const feedback_ref = {feedback_id: note.feedback.feedback_id, revision: note.feedback.revision, sha256: note.sha256};
    expect(prompt).toContain(feedback_ref.sha256);
    const fixed = await call("hetu.video.feedback.list", {work_ref: work, media_ref: previous, feedback_ref});
    expect(fixed.data.items).toEqual([note]);
    expect((await call("hetu.video.feedback.list", {work_ref: work, media_ref: first, feedback_ref})).error?.code).toBe("forbidden");
    expect((await call("hetu.video.feedback.list", {work_ref: work, media_ref: previous,
      feedback_ref: {...feedback_ref, sha256: "0".repeat(64)}})).error?.code).toBe("hetu.stale_evidence");
    const lookup = review.getByRole("button", {name: "查看返工成果", exact: true});
    await lookup.click();
    await expect(review.getByText("暂无对应的返工成果")).toBeVisible();

    const bytes = await readFile(new URL("../../desktop/tests/fixtures/reuse-0.75-1.25.mp4", import.meta.url));
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const imported = await call("hetu.assets.import", {work_ref: work,
      inline_source: {filename: "返工试剪.mp4", sha256, base64: bytes.toString("base64")},
      expected_file: {sha256, size_bytes: bytes.length}, title: "返工试剪",
      source: {source_type: "author_supplied", creator_statement: "隔离样本"}, rights_status: "author_owned",
      redistribution_allowed: true, rights_statement: "允许交付隔离样本", operation_key: "import-clip-revision",
    });
    expect(imported.status, JSON.stringify(imported)).toBe("succeeded");
    const asset_ref = {asset_id: imported.data.asset.asset_id, revision: imported.data.asset.revision, sha256: imported.data.sha256};
    const input = {work_ref: work, video_episode_id: episode_id, asset_ref, title: "区间返工试剪", purpose: "clip",
      stream_index: 0, time_base: {numerator: 1, denominator: 1000}, duration_ticks: 500,
      previous_media_ref: previous, revision_source: {feedback_ref, output_range: {start_tick: 100, end_tick: 450}},
      operation_key: "save-clip-revision",
    };
    expect((await call("hetu.video.media.save", {...input, previous_media_ref: first, operation_key: "wrong-origin"})).error?.code).toBe("forbidden");
    expect((await call("hetu.video.media.save", {...input, operation_key: "outside-output",
      revision_source: {feedback_ref, output_range: {start_tick: 100, end_tick: 501}}})).error?.code).toBe("invalid_range");
    const saved = await call("hetu.video.media.save", input);
    expect(saved.status, JSON.stringify(saved)).toBe("succeeded");
    expect((await call("hetu.video.media.save", input)).data).toEqual(saved.data);
    const delivery = await call("hetu.video.delivery.preview", {work_ref: work, media_refs: [saved.data.media_ref]});
    expect(delivery.data.items[0]).toMatchObject({blob: {sha256}, revision_source: {feedback_ref, source_media_ref: previous,
      source_range: {start_tick: 750, end_tick: 1250}, output_range: {start_tick: 100, end_tick: 450}}});
    await lookup.click();
    await review.getByRole("button", {name: "区间返工试剪", exact: true}).click();
    await review.getByText("返工依据", {exact: true}).click();
    await expect(review.getByText(comment, {exact: true})).toBeVisible();
    await page.setViewportSize({width: 520, height: 900});
    await page.evaluate(() => window.harness.context({theme: "dark"}));
    await expect(view.locator("html")).toHaveAttribute("data-effective-appearance", "dark");
    expect(await review.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await review.getByRole("button", {name: "定位本版 0.1–0.45 秒", exact: true}).click();
    await expect.poll(() => player.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeCloseTo(0.1, 2);
    await expect(player).toBeFocused();
    await review.getByRole("button", {name: "定位前版 0.75–1.25 秒", exact: true}).click();
    const originalPlayer = review.getByRole("region", {name: "前版视频", exact: true}).locator("video");
    await expect.poll(() => originalPlayer.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeCloseTo(0.75, 2);
    await expect(originalPlayer).toBeInViewport();
    await expect(review.getByRole("combobox", {name: "视频成果版本"})).toHaveValue(saved.data.media_ref.media_id);
    await info.attach("返工与交付回执", {body: JSON.stringify({feedback_ref, result: saved.data.media_ref,
      sha256, source_range: note.feedback.range, output_range: input.revision_source.output_range}), contentType: "application/json"});
    await page.screenshot({path: info.outputPath("video-revision-result.png")});
  } finally {
    await agent.close();
    await host.close();
  }
});

test("stdio 试剪换版时释放仍在读取的旧视频", async ({page}) => {
  test.setTimeout(90000);
  const folder = await mkdtemp(path.join(tmpdir(), "hetu-video-cancel-"));
  const workspace = path.join(folder, "work"), profile = path.join(folder, "profile"), collaboration = path.join(folder, "collaboration");
  const seeded = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
  expect(seeded.status, seeded.error?.message ?? seeded.stderr).toBe(0);
  const refs = JSON.parse(seeded.stdout), work = refs.video;
  const source = await readFile(new URL("../../desktop/tests/fixtures/preview.mp4", import.meta.url));
  // 用尾部空闲段跨过流式播放阈值，保留可解码的原始四秒画面。
  const padding = Buffer.alloc(9 * 1024 * 1024);
  padding.writeUInt32BE(padding.length);
  padding.write("free", 4, "ascii");
  const bytes = Buffer.concat([source, padding]);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const file = path.join(folder, "preview-padded.mp4");
  await writeFile(file, bytes);
  const core = await AppServer.open(machineBinary("hetu-app-server"), workspace);
  let largeMediaId: string, assetSha256: string;
  try {
    const call = async (action: string, input: object) => {
      const result = await core.request("workspace/request", {action, contract_revision: "1", input});
      expect(result.status, JSON.stringify(result)).toBe("succeeded");
      return result.data;
    };
    const imported = await call("hetu.assets.import", {work_ref: work,
      file_path: file,
      expected_file: {sha256, size_bytes: bytes.length}, title: "待切换的试剪",
      source: {source_type: "author_supplied", creator_statement: "隔离测试夹具"},
      rights_status: "author_owned", redistribution_allowed: true, rights_statement: "隔离测试",
      operation_key: "padded-preview-asset"});
    assetSha256 = imported.sha256;
    const saved = await call("hetu.video.media.save", {work_ref: work,
      video_episode_id: refs.episode_id, asset_ref: {asset_id: imported.asset.asset_id, revision: imported.asset.revision, sha256: assetSha256},
      title: "待切换的试剪", purpose: "clip", stream_index: 0, time_base: {numerator: 1, denominator: 1000},
      duration_ticks: 4000, operation_key: "padded-preview"});
    largeMediaId = saved.media_ref.media_id;
  } finally {
    await core.close();
  }
  await mkdir(profile);
  await writeFile(path.join(profile, "creative-library.json"),
    JSON.stringify({schema_version: 1, roots: [{path: workspace, workspace_id: work.workspace_id,
      works: [{work_ref: work, title: "默认视频"}]}]}));
  const env = {...process.env, HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
    HETU_LOCAL_SETTINGS_DIR: path.join(folder, "settings"), HETU_COLLABORATION_DIR: collaboration};
  let oldUrl: string | undefined, oldReleased = false, releaseChunk: (() => void) | undefined;
  let largeOpens = 0;
  const oldOffsets: number[] = [];
  const host = await openWorkbenchHost("stdio", page, env, async (method, args, run) => {
    const result = await run();
    if (method === "media" && args[0] === "open" && args[1].sha256 === assetSha256) {
      largeOpens++;
      oldUrl ??= result.structuredContent.value.url;
    }
    if (oldUrl && method === "mediaChunk" && args[0] === oldUrl) {
      oldOffsets.push(args[1]);
      if (args[1] === 0) await new Promise<void>(resolve => { releaseChunk = resolve; });
    }
    if (oldUrl && method === "media" && args[0] === "release" && args[1].url === oldUrl) oldReleased = true;
    return result;
  });
  try {
    const {view} = host;
    await view.getByRole("button", {name: "打开作品 默认视频", exact: true}).click();
    await navigate(view, "视频");
    const versions = view.getByRole("combobox", {name: "视频成果版本", exact: true});
    const preview = view.locator("article.video-review-content > .media-preview");
    const video = preview.locator("video");
    await expect(versions).toHaveValue(largeMediaId);
    await expect.poll(() => !!releaseChunk, {timeout: 15000}).toBe(true);
    await expect(preview).toHaveAttribute("aria-busy", "true");
    await versions.selectOption(refs.first.media_id);
    await expect(versions).toHaveValue(refs.first.media_id);
    await expect.poll(() => oldReleased, {timeout: 10000}).toBe(true);
    await expect(video).toHaveAttribute("aria-label", "雨夜片段");
    await video.evaluate((element: HTMLVideoElement) => { element.muted = true; return element.play(); });
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(.1);
    expect(largeOpens).toBe(1);
    releaseChunk?.();
    await versions.selectOption(largeMediaId);
    await expect(preview).toHaveAttribute("aria-busy", "false");
    await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.duration)).toBeCloseTo(4, 1);
    await expect(preview.getByRole("alert")).toHaveCount(0);
    expect(largeOpens).toBe(2);
    expect(oldOffsets).toEqual([0]);
  } finally {
    releaseChunk?.();
    await host.close();
  }
});

for (const index of ["tail", "front"] as const) {
  test(`stdio 大 MP4 按范围播放与跳转 ${index}`, async ({page}, info) => {
    const file = process.env[`HETU_TEST_STREAM_MP4_${index.toUpperCase()}`];
    test.skip(!file, "需要 10 秒以上的实际大 MP4 样本");
    test.setTimeout(120000);
    const folder = await mkdtemp(path.join(tmpdir(), "hetu-video-stream-"));
    const workspace = path.join(folder, "work"), collaboration = path.join(folder, "collaboration");
    const profile = path.join(folder, "profile");
    const seeded = spawnSync(fixtureBinary("baseline_fixture"), [workspace, collaboration], {encoding: "utf8"});
    expect(seeded.status, seeded.stderr).toBe(0);
    const refs = JSON.parse(seeded.stdout), work = refs.video;
    const core = await AppServer.open(machineBinary("hetu-app-server"), workspace);
    let assetSha: string;
    let size: number;
    try {
      const call = async (action: string, input: object) => {
        const result = await core.request("workspace/request", {action, contract_revision: "1", input});
        expect(result.status, JSON.stringify(result)).toBe("succeeded");
        return result.data;
      };
      const inspected = await call("hetu.assets.inspect", {work_ref: work, file_path: file});
      size = inspected.size_bytes;
      expect(size).toBeGreaterThan(32 * 1024 * 1024);
      const imported = await call("hetu.assets.import", {work_ref: work, file_path: file,
        expected_file: {sha256: inspected.sha256, size_bytes: size}, title: "大视频范围读取",
        source: {source_type: "author_supplied", creator_statement: "隔离的媒体回归样本"},
        rights_status: "author_owned", redistribution_allowed: false, rights_statement: "用于隔离测试",
        operation_key: "stream-asset"});
      assetSha = imported.sha256;
      await call("hetu.video.media.save", {work_ref: work, video_episode_id: refs.episode_id,
        asset_ref: {asset_id: imported.asset.asset_id, revision: imported.asset.revision, sha256: assetSha},
        title: "大视频范围读取", purpose: "clip", stream_index: 0, time_base: {numerator: 1, denominator: 1000},
        duration_ticks: 10000, operation_key: "stream-preview"});
    } finally {
      await core.close();
    }
    await mkdir(profile);
    await writeFile(path.join(profile, "creative-library.json"),
      JSON.stringify({schema_version: 1, roots: [{path: workspace, workspace_id: work.workspace_id,
        works: [{work_ref: work, title: "默认视频"}]}]}));
    const env = {...process.env, HETU_DESKTOP_PROFILE: profile, HETU_PLUGIN_STATE_DIR: profile,
      HETU_LOCAL_SETTINGS_DIR: path.join(folder, "settings"), HETU_COLLABORATION_DIR: collaboration};
    let handle: string | undefined;
    let released = false;
    const ranges: {offset: number; length: number}[] = [];
    const host = await openWorkbenchHost("stdio", page, env, async (method, args, run) => {
      if (handle && method === "mediaChunk" && args[0] === handle)
        ranges.push({offset: args[1], length: args[2]});
      const result = await run();
      if (method === "media" && args[0] === "open" && args[1].sha256 === assetSha)
        handle = result.structuredContent.value.url;
      if (handle && method === "media" && args[0] === "release" && args[1].url === handle && !result.isError)
        released = true;
      return result;
    });
    try {
      const {view} = host;
      await view.getByRole("button", {name: "打开作品 默认视频", exact: true}).click();
      await navigate(view, "视频");
      const player = view.getByLabel("大视频范围读取", {exact: true});
      const snapshot = () => player.evaluate((element: HTMLVideoElement) => ({
        ready: element.readyState, currentTime: element.currentTime, seeking: element.seeking,
        width: element.videoWidth, error: element.error?.message, duration: element.duration,
        buffered: Array.from({length: element.buffered.length}, (_, i) => element.buffered.end(i)),
      }));
      await expect.poll(async () => (await snapshot()).ready, {timeout: 30000}).toBeGreaterThanOrEqual(2);
      expect((await snapshot()).width).toBeGreaterThan(0);
      expect((await snapshot()).duration).toBeGreaterThanOrEqual(9.98);
      const firstFrameBytes = ranges.reduce((total, range) => total + range.length, 0);
      expect(firstFrameBytes).toBeLessThan(size / 2);
      if (index === "tail") expect(ranges[1].offset).toBeGreaterThan(size * 0.9);
      else expect(ranges[1].offset).toBeLessThan(512 * 1024);
      const beforeSeek = ranges.length;
      expect(Math.max(...(await snapshot()).buffered)).toBeLessThan(8.5);
      await player.evaluate((element: HTMLVideoElement) => { element.currentTime = 8.5; });
      await expect.poll(snapshot, {timeout: 20000}).toMatchObject({currentTime: 8.5, seeking: false});
      expect(ranges.slice(beforeSeek).some(range => range.offset > size * 0.65)).toBe(true);
      await player.evaluate((element: HTMLVideoElement) => {
        element.currentTime = 1.5;
        element.muted = true;
        return element.play();
      });
      await expect.poll(async () => (await snapshot()).currentTime, {timeout: 20000}).toBeGreaterThan(2.6);
      if (index === "front") {
        const audio = await player.evaluate(element =>
          (element as HTMLVideoElement & {webkitAudioDecodedByteCount: number}).webkitAudioDecodedByteCount);
        expect(audio).toBeGreaterThan(0);
      }
      const versions = view.getByRole("combobox", {name: "视频成果版本", exact: true});
      await versions.selectOption(refs.first.media_id);
      await expect.poll(() => released).toBe(true);
      expect(ranges.every(range => range.offset >= 0 && range.length > 0 && range.length <= 512 * 1024)).toBe(true);
      await info.attach("实际范围读取", {body: JSON.stringify({size, firstFrameBytes, ranges}), contentType: "application/json"});
    } finally {
      await host.close();
    }
  });
}

for(const surface of ["desktop","stdio","codex"] as WorkbenchSurface[])test(`${surface} 视频读取有终态，迟到旧版本不覆盖，丢回执沿原意见恢复`,async({page},info)=>{
  test.skip(surface==="codex"&&!process.env.HETU_ACCEPT_CODEX_BINARY,"需指定官方Codex CLI");test.setTimeout(180000);
  const folder=await mkdtemp(path.join(tmpdir(),"hetu-video-review-")),workspace=path.join(folder,"work"),profile=path.join(folder,"profile"),collaboration=path.join(folder,"collaboration");
  const seeded=spawnSync(fixtureBinary("baseline_fixture"),[workspace,collaboration],{encoding:"utf8"});expect(seeded.status,seeded.error?.message??seeded.stderr).toBe(0);const refs=JSON.parse(seeded.stdout);
  const core=await AppServer.open(machineBinary("hetu-app-server"),workspace);
  let emptyEpisode:string;
  try {
    const read=await core.request("workspace/request",{action:"hetu.video.projects.get",contract_revision:"1",input:{video_project_id:refs.video.object_id}});expect(read.status).toBe("succeeded");
    const value=read.data;
    const added=await core.request("workspace/request",{action:"hetu.video.episodes.create",contract_revision:"1",input:{project_ref:{video_project_id:refs.video.object_id,revision:value.project.revision,sha256:value.sha256},title:"第 6 集 拼合旧信",brief:"尚无媒体",operation_key:"empty-episode"}});expect(added.status,JSON.stringify(added)).toBe("succeeded");emptyEpisode=added.data.episode.video_episode_id;
  }finally{await core.close();}
  await mkdir(profile);await writeFile(path.join(profile,"creative-library.json"),JSON.stringify({schema_version:1,roots:[{path:workspace,workspace_id:refs.video.workspace_id,works:[{work_ref:refs.video,title:"默认视频"}]}]}));
  const dialogFixture=path.join(folder,"keep-recovery-draft.cjs");
  // 与桌面隔离夹具的对话框选择相同；只接受保留恢复稿离开，不代理业务决定。
  await writeNativeDialogFixture(dialogFixture,`let text="";process.stdin.on("data",bytes=>text+=bytes);process.stdin.on("end",()=>{const value=JSON.parse(text);if(value.kind!=="confirm"||value.options?.message!=="修改尚未保存到作品。"||value.options?.detail!=="保留恢复稿并离开？")process.stdout.write(JSON.stringify({ok:false,message:"非预期测试对话框"}));else process.stdout.write(JSON.stringify({ok:true,value:true}));});\n`);
  const reopen=surface==="desktop"||process.platform!=="win32";
  const env={...process.env,HETU_DESKTOP_PROFILE:profile,HETU_LOCAL_SETTINGS_DIR:path.join(profile,"local-settings"),HETU_PLUGIN_STATE_DIR:profile,HETU_PLUGIN_NODE:process.execPath,HETU_COLLABORATION_DIR:collaboration,HETU_CODEX_BIN:path.join(folder,"no-agent"),...(process.platform!=="win32"?{HETU_DESKTOP_EXECUTABLE:dialogFixture}:{})};
  let fault:Fault|undefined,release:(()=>void)|undefined,completed=0;
  const host=await openWorkbenchHost(surface,page,env,async(method,args,run)=>{
    const current=fault;
    if(method!=="video"||!current||args[0]!==current.action||(current.media_id&&args[1]?.media_ref?.media_id!==current.media_id))return run();
    fault=undefined;
    if(current.mode==="fail"){completed++;throw Error("隔离验收：本版视频暂不可读。");}
    await run();
    if(current.mode==="hold-error")await new Promise<void>(resolve=>{release=resolve;});
    completed++;throw Error(current.mode==="lost"?"隔离验收：意见回执中断。":"隔离验收：旧版本迟到失败。");
  });
  const {app,view}=host;page=host.page;
  const arm=async(value:Fault)=>{if(app)await app.evaluate((_electron,value)=>{(globalThis as any).__videoFault=value;},value);else fault=value;};
  const held=async()=>app?app.evaluate(()=>typeof(globalThis as any).__releaseVideo==="function"):!!release;
  const resume=async()=>{if(app)await app.evaluate(()=>{const state=globalThis as any;state.__releaseVideo?.();state.__releaseVideo=undefined;});else{release?.();release=undefined;}};
  const finished=async()=>app?app.evaluate(()=>(globalThis as any).__videoFaultCompleted??0):completed;
  try {
    if(app)await app.evaluate(({ipcMain,dialog})=>{
      dialog.showMessageBox=async(...args:any[])=>{
        const options=args.find(value=>value&&typeof value==="object"&&typeof value.message==="string");
        if(options?.message!=="修改尚未保存到作品。"||!options.buttons?.includes("保留恢复稿并离开"))throw Error("非预期测试对话框");
        return {response:1,checkboxChecked:false};
      };
      const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:video"),state=globalThis as any;
      handlers.set("desktop:video",async(event:unknown,method:string,input:any)=>{
        const fault=state.__videoFault;
        if(!fault||method!==fault.action||(fault.media_id&&input?.media_ref?.media_id!==fault.media_id))return original(event,method,input);
        state.__videoFault=undefined;
        if(fault.mode==="fail"){state.__videoFaultCompleted=(state.__videoFaultCompleted??0)+1;throw Error("隔离验收：本版视频暂不可读。");}
        await original(event,method,input);
        if(fault.mode==="hold-error")await new Promise<void>(resolve=>{state.__releaseVideo=resolve;});
        state.__videoFaultCompleted=(state.__videoFaultCompleted??0)+1;throw Error(fault.mode==="lost"?"隔离验收：意见回执中断。":"隔离验收：旧版本迟到失败。");
      });
    });
    await page.setViewportSize({width:1200,height:900});await view.getByRole("button",{name:"打开作品 默认视频",exact:true}).click();
    await arm({action:"media",mode:"hold-error",media_id:refs.second.media_id});await navigate(view,"视频");
    const surfaceView=view.getByRole("region",{name:"视频作品",exact:true}),versions=view.getByRole("combobox",{name:"视频成果版本",exact:true});
    const episodeLabels = surfaceView.getByRole("combobox", {name:"视频分集",exact:true});
    await expect(episodeLabels.getByRole("option")).toHaveText(["雨夜","第 6 集 拼合旧信"]);
    await expect.poll(held).toBe(true);await expect(surfaceView).toHaveAttribute("aria-busy","true");
    await versions.selectOption(refs.first.media_id);await expect(surfaceView.getByRole("heading",{name:"雨夜第一版 片段",exact:true})).toBeVisible();await expect(surfaceView).toHaveAttribute("aria-busy","false");
    await resume();await expect.poll(finished).toBe(1);await expect(surfaceView.getByRole("alert")).toHaveCount(0);
    await arm({action:"media",mode:"fail",media_id:refs.second.media_id});await versions.selectOption(refs.second.media_id);
    await expect(surfaceView.getByRole("alert")).toContainText("本版视频暂不可读");await expect(surfaceView).toHaveAttribute("aria-busy","false");
    await surfaceView.getByRole("button",{name:"重新读取本版视频",exact:true}).click();await expect(surfaceView.getByRole("heading",{name:"雨夜第二版 片段",exact:true})).toBeVisible();
    const video=surfaceView.locator("article.video-review-content > .media-preview video");
    await expect.poll(()=>video.evaluate((element:HTMLVideoElement)=>element.readyState)).toBeGreaterThan(0);
    await video.evaluate((element:HTMLVideoElement)=>{element.muted=true;return element.play();});await expect.poll(()=>video.evaluate((element:HTMLVideoElement)=>element.currentTime)).toBeGreaterThan(.1);await video.evaluate((element:HTMLVideoElement)=>element.pause());
    await video.evaluate((element:HTMLVideoElement)=>new Promise<void>(resolve=>{element.addEventListener("seeked",()=>resolve(),{once:true});element.currentTime=.75;}));
    await surfaceView.getByRole("checkbox",{name:"指定片段",exact:true}).check();await surfaceView.getByRole("button",{name:"以当前位置为开始",exact:true}).click();await expect(surfaceView.getByRole("spinbutton",{name:"意见开始秒数",exact:true})).toHaveValue("0.750");
    await surfaceView.getByRole("spinbutton",{name:"意见结束秒数",exact:true}).fill("1.25");const comment="仅调整这段转场，保留前版。🌿";const field=surfaceView.getByRole("textbox",{name:"视频修改意见",exact:true});await field.fill(comment);
    await surfaceView.getByRole("spinbutton",{name:"意见结束秒数",exact:true}).fill("0.5");await surfaceView.getByRole("button",{name:"保存意见",exact:true}).click();
    await expect(surfaceView.getByRole("alert")).toContainText("意见区间超出固定媒体时长");await expect(field).toBeEnabled();await expect(field).toHaveValue(comment);await expect(surfaceView.getByRole("button",{name:"恢复原操作",exact:true})).toHaveCount(0);
    await surfaceView.getByRole("spinbutton",{name:"意见结束秒数",exact:true}).fill("1.25");
    await arm({action:"save_feedback",mode:"lost"});await surfaceView.getByRole("button",{name:"保存意见",exact:true}).click();
    await expect(surfaceView.getByRole("button",{name:"恢复原操作",exact:true})).toBeVisible();await expect(surfaceView.getByRole("button",{name:"保存意见",exact:true})).toBeDisabled();await expect(field).toHaveValue(comment);
    if(reopen){
      // Windows的独立MCP原生确认另行实机验收，不执行POSIX启动器。
      await navigate(view,"作品资料");await navigate(view,"视频");
      await expect(field).toHaveValue(comment);await expect(surfaceView.getByRole("button",{name:"恢复原操作",exact:true})).toBeVisible();await expect(surfaceView.getByRole("button",{name:"保存意见",exact:true})).toBeDisabled();
    }
    await surfaceView.getByRole("button",{name:"恢复原操作",exact:true}).click();await expect(field).toHaveValue("");await expect(surfaceView.getByText(comment,{exact:true})).toBeVisible();
    await surfaceView.getByRole("button",{name:"查看前版",exact:true}).click();await expect(surfaceView.getByRole("region",{name:"前版视频",exact:true}).locator("video")).toHaveCount(1);
    await arm({action:"list",mode:"fail"});await view.getByRole("combobox",{name:"视频分集",exact:true}).selectOption(emptyEpisode!);
    await expect(surfaceView.getByRole("alert")).toContainText("本版视频暂不可读");await expect(surfaceView).not.toContainText("本集还没有视频成果");await expect(surfaceView).toHaveAttribute("aria-busy","false");
    await view.getByRole("button",{name:"刷新视频作品",exact:true}).click();await expect(surfaceView).toContainText("本集还没有视频成果");await expect(surfaceView.locator("video")).toHaveCount(0);await expect(surfaceView).toHaveAttribute("aria-busy","false");
    await view.getByRole("combobox",{name:"视频分集",exact:true}).selectOption(refs.episode_id);await expect(surfaceView.getByText(comment,{exact:true})).toBeVisible();await expect(field).toHaveValue("");
    const notes=await view.locator("#root").evaluate((_element,media_ref)=>window.hetuDesktop.video("feedback",{media_ref}),refs.second);expect(notes.items).toHaveLength(1);expect(notes.items[0].feedback.range).toEqual({start_tick:750,end_tick:1250});
    const before=await view.locator("#root").evaluate((_element,media_ref)=>window.hetuDesktop.video("feedback",{media_ref}),refs.first);expect(before.total).toBe(0);
    for(const [width,theme] of [[1200,"light"],[800,"dark"]] as const){
      await page.setViewportSize({width,height:900});
      await view.locator("#root").evaluate(async(_element,appearance)=>{const api=window.hetuDesktop,current=await api.settings("preferences");await api.settings("update",{expected_revision:current.revision,patch:{appearance}});},theme);
      await expect(view.locator("html")).toHaveAttribute("data-appearance",theme);expect(await surfaceView.evaluate(element=>element.scrollWidth<=element.clientWidth)).toBe(true);
      await expect.poll(()=>video.evaluate((element:HTMLVideoElement)=>element.readyState)).toBeGreaterThan(1);await surfaceView.getByRole("heading",{name:"雨夜第二版 片段",exact:true}).scrollIntoViewIfNeeded();await page.screenshot({path:info.outputPath(`video-${theme}-${width}.png`)});
      await surfaceView.getByText(comment,{exact:true}).scrollIntoViewIfNeeded();await page.screenshot({path:info.outputPath(`feedback-${theme}-${width}.png`)});
    }
    await writeFile(info.outputPath("video-review.json"),JSON.stringify({surface,actual_media_played:true,media_loading_terminal:true,late_error_ignored:true,read_retry:true,list_error_not_empty:true,invalid_range_is_definitive:true,feedback_range:{start_tick:750,end_tick:1250},feedback_count:notes.items.length,lost_receipt_recovered:true,reopened_unknown_feedback:reopen,previous_feedback_count:before.total,empty_episode_clears_media:true,native_dialog_fixture:"only preserve recovery draft and leave; no business approval",model_turns:0},null,2));
  }finally{await resume().catch(()=>{});await host.close();}
});
