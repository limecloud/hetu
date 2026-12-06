import {navigate, openDirectory, openCreativePlugin, closeApplication, workspaceAction} from "./navigation.ts";
import {
  test,
  expect,
  _electron as electron,
  type ElectronApplication,
} from "@playwright/test";
import { cp, lstat, mkdir, mkdtemp, readFile, readlink, realpath, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { PluginPackage } from "../../../packages/plugin-host/src/package.ts";
import { AppServer } from "../src/main/rpc.ts";
import { pidAlive } from "../src/main/agent/pty-host-protocol.ts";
import { sampleImage, sampleAudio } from "./fixtures/media.ts";
import {fixtureBinary} from "./acceptance-paths.ts";

const root = path.resolve(import.meta.dirname, "../../..");
test("随包原生PTY执行命令、响应尺寸变化并在隐藏后保留同一执行端", async ({}, info) => {
  test.skip(!process.env.HETU_PACKAGED_APP, "需要实际打包应用。");
  test.setTimeout(120000);
  const profile = await mkdtemp(path.join(os.tmpdir(), "hetu-packaged-pty-"));
  const directory = path.join(await realpath(profile), "目录 100%");
  const protocolFixture = path.join(profile, "terminal-protocol.cjs");
  const finishFixture = path.join(profile, "finish-terminal-protocol");
  await mkdir(directory);
  await writeFile(protocolFixture, `
    const { existsSync } = require("node:fs");
    const { pathToFileURL } = require("node:url");
    const marker = process.argv[2];
    if (marker) {
      console.log(marker + "=" + process.stdout.columns + "x" + process.stdout.rows + "@" + process.ppid);
      return;
    }
    process.chdir(${JSON.stringify(directory)});
    const osc = body => process.stdout.write("\\x1b]" + body + "\\x07");
    osc("133;C");
    osc("7501;state=blocked:kind=permission:app=codex:progress=42");
    osc("7;" + pathToFileURL(process.cwd()).href);
    const deadline = Date.now() + 30000;
    const timer = setInterval(() => {
      if (!existsSync(${JSON.stringify(finishFixture)})) {
        if (Date.now() >= deadline) process.exit(1);
        return;
      }
      clearInterval(timer);
      osc("133;D;37");
      osc("133;A");
      process.stdout.write("\\nPACKAGED-OSC-FINISHED@" + process.pid + "\\n");
      // Keep the helper running so the original Shell cannot replace the observed exit code.
      setTimeout(() => {}, 30000);
    }, 25);
  `);
  const app = await electron.launch({
    executablePath: process.env.HETU_PACKAGED_APP!, args: process.platform === "linux" && process.env.CI ? ["--no-sandbox"] : [],
    env: { ...process.env, HETU_DESKTOP_PROFILE: profile,
      HETU_COLLABORATION_DIR: path.join(profile, "collaboration"),
      HETU_LOCAL_SETTINGS_DIR: path.join(profile, "local-settings"),
      HETU_PLUGIN_STATE_DIR: profile, HETU_CODEX_BIN: path.join(profile, "no-model-engine"), HETU_TEST_PACKAGED_OSC: protocolFixture },
  });
  try {
    const page = await app.firstWindow(); await page.setViewportSize({ width: 1440, height: 900 });
    await app.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as any)._invokeHandlers, original = handlers.get("desktop:agent-session");
      handlers.set("desktop:agent-session", async (...args: any[]) => {
        const result = await original(...args);
        if (args[1] === "terminal_resize") (globalThis as any).__packagedPtySize = args[2];
        return result;
      });
    });
    await expect(page.getByRole("button", { name: "刷新创作库", exact: true })).toBeEnabled();
    const open = async () => {
      await page.getByLabel("更多操作", { exact: true }).click();
      await page.getByRole("button", { name: "打开终端工作区", exact: true }).click();
    };
    await open();
    const dialog = page.getByRole("dialog", { name: "创建会话", exact: true });
    await dialog.getByRole("button", { name: /^引擎(?: |$)/ }).click();
    await dialog.getByRole("tab", { name: "终端", exact: true }).click();
    await dialog.getByRole("button", { name: "打开终端", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    const get = () => page.evaluate(() => window.hetuDesktop.agentSession("get", { scope: "library" }));
    await expect.poll(async () => (await get()).terminal_connected).toBe(true);
    const original = await get(); expect(original.client).toBe("shell");
    const identity = (value: typeof original) => ({ session_id: value.session_id, generation: value.generation });
    const resources = await app.evaluate(() => process.resourcesPath);
    const node = path.join(resources, "bin", process.platform === "win32" ? "node.exe" : "node");
    const probeCommand = process.platform === "win32"
      ? "& '" + node.replaceAll("'", "''") + "' $env:HETU_TEST_PACKAGED_OSC"
      : "'" + node.replaceAll("'", "'\\''") + "' \"$HETU_TEST_PACKAGED_OSC\"";
    const sizes: { cols: number; rows: number; shell_pid: number }[] = [];
    const runSize = async (marker: string) => {
      await expect(page.locator(".codex-terminal")).toHaveAttribute("data-terminal-generation", String(original.generation));
      await expect(page.locator(".codex-terminal")).toHaveAttribute("data-terminal-input-ready", "true");
      await page.locator(".xterm-helper-textarea").focus();await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
      // 结果由随包Node在原Shell PTY内输出，不能用命令行回显证明执行成功。
      await page.keyboard.type(probeCommand + " " + marker);
      await page.keyboard.press("Enter");
      const pattern = new RegExp(marker + "=([0-9]+)x([0-9]+)@([0-9]+)");
      const output = async () => (await get()).terminal_replay?.match(pattern);
      await expect.poll(async () => (await output())?.slice(1),{timeout:30000}).toBeTruthy();
      const match = (await output())!;
      const value = { cols: Number(match[1]), rows: Number(match[2]), shell_pid: Number(match[3]) };
      expect(value.cols).toBeGreaterThan(10); expect(value.rows).toBeGreaterThan(5); sizes.push(value);
      expect(value.shell_pid).toBeGreaterThan(0);
      await expect(page.locator(".xterm-accessibility-tree")).toContainText(marker + "=" + value.cols + "x" + value.rows + "@" + value.shell_pid);
      return value;
    };
    const before = await runSize("HETU_PACKAGE_PTY_FIRST");
    await page.setViewportSize({ width: 980, height: 720 });
    await expect.poll(() => app.evaluate(() => (globalThis as any).__packagedPtySize?.cols)).toBeLessThan(before.cols);
    await expect.poll(() => app.evaluate(() => (globalThis as any).__packagedPtySize?.rows)).toBeLessThan(before.rows);
    const after = await runSize("HETU_PACKAGE_PTY_RESIZED");
    expect(after.cols).toBeLessThan(before.cols); expect(after.rows).toBeLessThan(before.rows);
    expect(after.shell_pid).toBe(before.shell_pid);
    await workspaceAction(page,"关闭终端面板");
    await open(); await expect(dialog).toHaveCount(0);
    expect(identity(await get())).toEqual(identity(original));
    await expect(page.locator(".xterm-accessibility-tree")).toContainText("HETU_PACKAGE_PTY_FIRST=");
    expect((await runSize("HETU_PACKAGE_PTY_RESTORED")).shell_pid).toBe(before.shell_pid);
    await page.keyboard.type(probeCommand);
    await page.keyboard.press("Enter");
    const footer = page.locator(".agent-session-location");
    const status = footer.getByRole("status");
    await expect(status.locator(".terminal-status-label")).toHaveText("等待审批");
    await expect(status.getByText("42%", { exact: true })).toBeVisible();
    await expect(footer.locator(".terminal-location-path")).toHaveText(directory);
    expect((await get()).terminal_observation?.cwd_local).toBe(true);
    await writeFile(finishFixture, "");
    await expect(status).toHaveText("命令退出码 37");
    await expect.poll(async () => (await get()).terminal_observation?.program).toBeUndefined();
    const finishedProbe = async () => (await get()).terminal_replay?.match(/PACKAGED-OSC-FINISHED@(\d+)/)?.[1];
    await expect.poll(finishedProbe).toBeTruthy();
    const probePid = Number(await finishedProbe());
    expect(pidAlive(probePid)).toBe(true);
    expect(identity(await get())).toEqual(identity(original));
    await page.screenshot({ path: info.outputPath("packaged-pty.png") });
    await page.evaluate(input => window.hetuDesktop.agentSession("stop", input), { scope: "library", session_id: original.session_id });
    expect((await get()).terminal_connected).toBe(false);
    await expect.poll(() => [pidAlive(before.shell_pid), pidAlive(probePid)]).toEqual([false, false]);
    const rejected = await page.evaluate(async input => {
      try { await window.hetuDesktop.agentSession("terminal_input", input); return false; } catch { return true; }
    }, { scope: "library", session_id: original.session_id, generation: original.generation, data: "echo HETU_STALE_INPUT\r" });
    expect(rejected).toBe(true); expect((await get()).terminal_replay).not.toContain("HETU_STALE_INPUT");
    await info.attach("packaged-pty", { contentType: "application/json", body: JSON.stringify({
      platform: process.platform, arch: process.arch, executable: process.env.HETU_PACKAGED_APP,
      real_pty: true, bundled_node: true, sizes, hidden_keeps_original_session: true,
      stop_rejects_old_input: true, model_turns: 0, osc_7501: true, osc_133: true, osc_7: true,
    }) });
  } catch (error) {
    const snapshot = await app.windows()[0]?.evaluate(() => window.hetuDesktop.agentSession("get", { scope: "library" })).catch(() => undefined);
    await info.attach("isolated-terminal-diagnostic", { contentType: "application/json", body: JSON.stringify({
      state: snapshot?.state, generation: snapshot?.generation, terminal_connected: snapshot?.terminal_connected,
      replay_tail: snapshot?.terminal_replay?.slice(-4000),
    }) });
    throw error;
  } finally { await closeApplication(app); }
});
test(
  "独立开发应用使用随包Rust、Node及CLI/MCP完成作者与插件旅程", async () => {
    test.setTimeout(300000);
    test.skip(
      !process.env.HETU_PACKAGED_APP || !process.env.HETU_PACKAGE_MANIFEST,
      "需要实际打包应用与装配清单。",
    );
    const executable = process.env.HETU_PACKAGED_APP!;
    const manifestPath = process.env.HETU_PACKAGE_MANIFEST!;
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    const bundle =
      process.platform === "darwin"
        ? path.resolve(executable, "../../..")
        : path.dirname(executable);
    const packageDirectory =
      process.platform === "darwin" ? path.dirname(bundle) : bundle;
    const artifactErrors: string[] = [];
    // macOS实际安装仅复制.app；运行时解压目录的AppleDouble和同级文件不属于安装制品。
    const artifacts=Object.entries(manifest.artifacts).filter(([relative])=>process.platform!=="darwin"||relative.startsWith(path.basename(bundle)+"/"));
    expect(artifacts.length).toBeGreaterThan(0);
    for (const [relative, expected] of artifacts as [
      string,
      any,
    ][]) {
      const file = path.join(packageDirectory, relative),
        stat = await lstat(file);
      if (expected.symlink) {
        if (await readlink(file) !== expected.symlink)
          artifactErrors.push(relative + ": symbolic link mismatch");
      }
      else {
        if (stat.size !== expected.size_bytes)
          artifactErrors.push(relative + ": size mismatch");
        if (createHash("sha256").update(await readFile(file)).digest("hex") !== expected.sha256)
          artifactErrors.push(relative + ": SHA-256 mismatch");
      }
    }
    // 完整核验每个制品后统一断言，避免数千条追踪步骤拖慢实际应用旅程。
    expect(artifactErrors).toEqual([]);
    if (process.platform === "darwin") {
      const signature = spawnSync(
        "/usr/bin/codesign",
        ["--verify", "--deep", "--strict", bundle],
        { encoding: "utf8" },
      );
      expect(signature.status, signature.stderr).toBe(0);
    }
    const folder = await mkdtemp(path.join(os.tmpdir(), "hetu-packaged-"));
    const workspace = path.join(folder, "独立 中文作品"),
      profile = path.join(folder, "profile"),
      access = path.join(folder, "plugin-access"),
      collaboration = path.join(folder, "collaboration");
    const pluginDir = path.join(folder, "独立插件");
    await cp(path.join(root, "plugins/relationships/dist"), pluginDir, {
      recursive: true,
    });
    const pkg = await PluginPackage.inspect(pluginDir);
    const fixture = spawnSync(
      fixtureBinary("plugin_fixture"),
      [workspace, access, path.join(pluginDir, "plugin.json"), pkg.sha256],
      { encoding: "utf8", timeout: 30000 },
    );
    expect(fixture.status, fixture.stderr).toBe(0);
    const context = JSON.parse(fixture.stdout);
    const env: Record<string, string> = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key, value]) =>
          value !== undefined &&
          ![
            "HETU_APP_SERVER",
            "HETU_PLUGIN_NODE",
            "HETU_PLUGIN_CLI",
            "HETU_CLI",
            "ELECTRON_RUN_AS_NODE",
          ].includes(key),
      ),
    ) as Record<string, string>;
    Object.assign(env, {
      HETU_DESKTOP_PROFILE: profile,
      HETU_COLLABORATION_DIR: collaboration,
      HETU_PLUGIN_ACCESS_DIR: access,
    });
    let application: ElectronApplication | undefined;
    async function launch() {
      application = await electron.launch({
        executablePath: executable,
        ...(process.platform === "linux" && process.env.CI ? { args: ["--no-sandbox"] } : {}),
        cwd: folder,
        env,
      });
      const page = await application.firstWindow();
      await page.setViewportSize({ width: 1024, height: 768 });
      await application.evaluate(({ dialog, clipboard }, directory) => {
        dialog.showOpenDialog = async () => ({
          canceled: false,
          filePaths: [directory],
        });
        dialog.showMessageBox = async () => ({
          response: 1,
          checkboxChecked: false,
        });
        dialog.showMessageBoxSync = () => 1;
        let copied = "";
        clipboard.writeText = value => { copied = value; };
        clipboard.readText = () => copied;
      }, workspace);
      await page
        .getByRole("button", { name: "打开作品", exact: true })
        .first()
        .click();
      await page.getByRole("button", { name: /插件集成测试/ }).click();
      return page;
    }
    const json = (command: string, args: string[], input?: unknown) => {
      const result = spawnSync(command, args, {
        cwd: folder,
        env,
        input: input === undefined ? undefined : JSON.stringify(input),
        encoding: "utf8",
        timeout: 30000,
      });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    try {
      let page = await launch();
      const info = await application!.evaluate(({ app }) => ({
        packaged: app.isPackaged,
        resources: process.resourcesPath,
      }));
      expect(info.packaged).toBe(true);
      const bin = (name: string) =>
        path.join(
          info.resources,
          "bin",
          name + (process.platform === "win32" ? ".exe" : ""),
        );
      await openDirectory(page);
      await page
        .getByRole("button", { name: "第一章 雾港", exact: true })
        .click();
      await expect(
        page.getByText("灯塔在黎明前亮起。", { exact: false }),
      ).toBeVisible();
      await navigate(page, "参考稿审核");
      await page
        .getByRole("combobox", { name: "当前审阅任务" })
        .selectOption(context.task_ref.task_id);
      await expect(
        page
          .frameLocator('iframe[title="任务候选审阅"]')
          .getByText("旧日记里夹着一张通往雾港的船票。", { exact: true }),
      ).toBeVisible();
      // 随包验证使用现行交接服务；Agent工作面现在直接进入内嵌会话。
      // 交接自动建立精确作品连接，不再依赖已移除的逐作品连接页面。
      const prepared = await page.evaluate(() => window.hetuDesktop.handoff("work.profile"));
      expect(prepared.copied).toBe(true);
      const connectionState = await page.evaluate(() => window.hetuDesktop.connection("status", "codex"));
      expect(connectionState.authorized).toBe(true);
      const handoff = await application!.evaluate(({ clipboard }) =>
        JSON.parse(clipboard.readText().split("\n").slice(1).join("\n")),
      );
      expect(handoff.core_cli).toBe(bin("hetu"));
      const docs = json(
        bin("hetu"),
        [
          "--client",
          "codex",
          "--collaboration-dir",
          collaboration,
          "call",
          "hetu.documents.list",
          "--input",
          "-",
        ],
        { management_ref: handoff.management_ref, work_ref: context.work_ref },
      );
      expect(docs.data.documents[0].document_id).toBe(
        context.document.document_id,
      );
      const mcp = new Client(
        { name: "hetu-packaged-check", version: "1" },
        { versionNegotiation: { mode: { pin: "2026-07-28" } } },
      );
      try {
        await mcp.connect(
          new StdioClientTransport({
            command: bin("hetu-mcp"),
            args: ["--client", "codex", "--collaboration-dir", collaboration],
            cwd: folder,
            env,
            stderr: "pipe",
          }),
        );
        expect(
          (await mcp.listTools()).tools.some(
            (t) => t.name === "hetu_call_action",
          ),
        ).toBe(true);
        const read = await mcp.callTool({
          name: "hetu_call_action",
          arguments: {
            action: "hetu.documents.list",
            input: {
              management_ref: handoff.management_ref,
              work_ref: context.work_ref,
            },
          },
        });
        expect(
          (read.structuredContent as any).data.documents[0].document_id,
        ).toBe(context.document.document_id);
        const assets = await mcp.callTool({
          name: "hetu_managed_assets_list",
          arguments: {
            management_ref: handoff.management_ref,
            work_ref: context.work_ref,
          },
        });
        expect((assets.structuredContent as any).status).toBe("succeeded");
        expect((assets.structuredContent as any).data.assets).toEqual([]);
      } finally {
        await mcp.close();
      }
      await navigate(page, "素材与线索");
      await expect(
        page.getByText(
          "还没有这类素材。",
        ),
      ).toBeVisible();
      // 媒体样本由随包可信作者进程准备；Agent的固定方案另由media.spec.ts验证。
      const setup = await AppServer.open(bin("hetu-app-server"), workspace);
      try {
        for (const [name, filename, bytes] of [
          ["随包图片", "sample.png", sampleImage()],
          ["随包声音", "sample.wav", sampleAudio()],
          [
            "随包视频",
            "sample.mp4",
            await readFile(
              path.join(import.meta.dirname, "fixtures/preview.mp4"),
            ),
          ],
        ] as const) {
          const inline_source = {
            filename,
            base64: bytes.toString("base64"),
            sha256: createHash("sha256").update(bytes).digest("hex"),
          };
          const inspect = await setup.request("workspace/request", {
            action: "hetu.assets.inspect",
            contract_revision: "1",
            input: { work_ref: context.work_ref, inline_source },
          });
          expect(inspect.status, JSON.stringify(inspect)).toBe("succeeded");
          const imported = await setup.request("workspace/request", {
            action: "hetu.assets.import",
            contract_revision: "1",
            input: {
              work_ref: context.work_ref,
              inline_source,
              expected_file: {
                sha256: inspect.data.sha256,
                size_bytes: inspect.data.size_bytes,
              },
              title: name,
              source: {
                source_type: "author_supplied",
                creator_statement: "随包播放器测试样本",
              },
              rights_status: "author_owned",
              redistribution_allowed: false,
              rights_statement: "",
              operation_key: name,
            },
          });
          expect(imported.status, JSON.stringify(imported)).toBe("succeeded");
        }
      } finally {
        await setup.close();
      }
      await page.getByRole("button", { name: "刷新素材列表" }).click();
      await page.getByRole("button", { name: "随包图片 作者所有" }).click();
      await expect
        .poll(() =>
          page
            .getByRole("img", { name: "随包图片", exact: true })
            .evaluate((image: HTMLImageElement) => image.naturalWidth),
        )
        .toBe(120);
      for (const [name, tag] of [
        ["随包声音", "audio"],
        ["随包视频", "video"],
      ] as const) {
        await page.getByRole("button", { name: name + " 作者所有" }).click();
        const player = page.locator(tag);
        await expect
          .poll(() =>
            player.evaluate((el: HTMLMediaElement) =>
              Number.isFinite(el.duration) ? el.duration : 0,
            ),
          )
          .toBeCloseTo(4, 1);
        await player.evaluate((el: HTMLMediaElement) => el.play());
        await expect
          .poll(() => player.evaluate((el: HTMLMediaElement) => el.currentTime))
          .toBeGreaterThan(0.1);
        await player.evaluate((el: HTMLMediaElement) => el.pause());
      }
      await navigate(page, "创作插件");
      await application!.evaluate(({ dialog }, directory) => {
        dialog.showOpenDialog = async () => ({
          canceled: false,
          filePaths: [directory],
        });
      }, pluginDir);
      await page
        .getByRole("button", { name: "安装插件包", exact: true })
        .click();
      await openCreativePlugin(page, "人物关系图");
      await expect
        .poll(() =>
          application!
            .windows()
            .some((p) => p.url().startsWith("hetu-plugin://")),
          { timeout: 30000 },
        )
        .toBe(true);
      let plugin = application!
        .windows()
        .find((p) => p.url().startsWith("hetu-plugin://"))!;
      // 派生媒体在同一插件渲染器播放；固定素材仍走独立受管媒体入口。
      await plugin.evaluate((base64) => {
        const bytes=Uint8Array.from(atob(base64),v=>v.charCodeAt(0));
        const audio=document.createElement("audio");audio.id="derived-audio";audio.controls=true;
        audio.src=URL.createObjectURL(new Blob([bytes],{type:"audio/wav"}));document.body.append(audio);
      },sampleAudio().toString("base64"));
      const derived=plugin.locator("#derived-audio");
      await expect.poll(()=>derived.evaluate((el:HTMLAudioElement)=>el.readyState)).toBeGreaterThanOrEqual(2);
      expect(await derived.evaluate((el:HTMLAudioElement)=>el.duration)).toBe(4);
      await derived.evaluate((el:HTMLAudioElement)=>el.play());
      await expect.poll(()=>derived.evaluate((el:HTMLAudioElement)=>el.currentTime)).toBeGreaterThan(.1);
      await derived.evaluate((el:HTMLAudioElement)=>{el.pause();URL.revokeObjectURL(el.src);el.remove();});
      await expect(plugin.evaluate(()=>fetch("https://invalid.example/").then(()=>true))).rejects.toThrow();
      await plugin
        .getByRole("textbox", { name: "新增条目" })
        .fill("独立应用人物");
      await plugin
        .getByRole("button", { name: "添加并保存", exact: true })
        .click();
      await expect(plugin.getByRole("status")).toContainText("已保存修订 1");
      await plugin
        .getByRole("button", { name: "自动排列", exact: true })
        .click();
      await expect(plugin.getByRole("status")).toContainText("已重新排列");
      const runtime = path.join(info.resources, "app/dist/plugin-runtime.mjs");
      await page.evaluate(() => (window as any).hetuDesktop.handoff("plugin"));
      const pluginHandoff = await application!.evaluate(({ clipboard }) =>
        JSON.parse(clipboard.readText().split("\n").slice(1).join("\n")),
      );
      const connection = pluginHandoff.plugin_connection;
      expect(connection.access_mode).toBe("open");
      expect(connection.grant_id).toBeUndefined();
      expect(connection.node_executable).toBe(bin("node"));
      expect(connection.runtime).toBe(runtime);
      const runtimeArgs = [runtime, "--package", pluginDir,
        "--workspace", workspace, "--work-ref", JSON.stringify(context.work_ref),
        "--state-dir", connection.state_directory,
        "--package-sha256", pkg.sha256, "--core-cli", bin("hetu-plugin")];
      const listed = json(
        bin("node"),
        [...runtimeArgs, "call", "hetu.extensions.objects.list", "--input", "-"],
        { work_ref: context.work_ref },
      );
      expect(listed.data.objects).toHaveLength(1);
      const objectId = listed.data.objects[0].object_id;
      expect(
        json(bin("node"), [...runtimeArgs, "capabilities"]).actions.some(
          (a: any) => a.id === "arrange",
        ),
      ).toBe(true);
      expect(
        json(
          bin("node"),
          [...runtimeArgs, "invoke", "arrange", "--input", "-"],
          { object_id: objectId, operation_key: "packaged-headless" },
        ).status,
      ).toBe("succeeded");
      await closeApplication(application!);
      application = undefined;
      // 没有桌面窗口时，随包 CLI 仍可回读同一作品与插件成果。
      const readback = json(
        bin("node"),
        [...runtimeArgs, "call", "hetu.extensions.objects.get", "--input", "-"],
        { work_ref: context.work_ref, object_id: objectId },
      );
      expect(readback.data.object.revision).toBe(3);
      const cited = json(
        bin("node"),
        [...runtimeArgs, "call", "hetu.extensions.objects.save", "--input", "-"],
        {
          work_ref: context.work_ref,
          object_id: objectId,
          kind: readback.data.object.kind,
          title: readback.data.object.title,
          schema_version: readback.data.object.schema_version,
          content: readback.data.object.content,
          source_refs: context.source_refs,
          expected_revision: readback.data.object.revision,
          expected_sha256: readback.data.sha256,
          operation_key: "packaged-fixed-source",
        },
      );
      expect(cited.data.object.source_refs).toEqual(context.source_refs);
      page = await launch();
      await navigate(page, "创作插件");
      await openCreativePlugin(page, "人物关系图");
      await expect
        .poll(() =>
          application!
            .windows()
            .some((p) => p.url().startsWith("hetu-plugin://")),
          { timeout: 30000 },
        )
        .toBe(true);
      plugin = application!
        .windows()
        .find((p) => p.url().startsWith("hetu-plugin://"))!;
      await expect(
        plugin.locator("svg [data-relationship-node] text tspan").getByText("独立应用人物", { exact: true }),
      ).toBeVisible();
      await plugin.screenshot({
        path: path.join(
          root,
          "output/plugin-doc-qa/packaged-relationships.png",
        ),
      });
    } catch (error) {
      await application?.windows()[0]?.screenshot({path:test.info().outputPath("failure.png")}).catch(()=>{});
      throw error;
    } finally {
      if(application)await closeApplication(application);
    }
  },
);
