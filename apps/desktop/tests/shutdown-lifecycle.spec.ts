import {test, expect} from "@playwright/test";
import {readFile} from "node:fs/promises";
import path from "node:path";
import {launchComposer} from "./fixtures/composer.ts";
import {closeApplication, observeApplicationShutdown} from "./navigation.ts";
import {recordPath} from "../src/main/agent/session-storage.ts";

for (const via of ["app", "window"] as const) {
  test(`${via === "app" ? "应用退出" : "关闭末窗"}等待所有后台回收并保留原草稿`, async ({}, info) => {
    const fixture = await launchComposer(info.outputDir);
    const {application, page, profile, wire, work} = fixture;
    let closed = false;
    try {
      const draft = "退出后继续的原草稿🌿";
      await page.getByRole("textbox", {name: "发送给 Agent", exact: true}).fill(draft);
      const session = await page.evaluate(() => window.hetuDesktop.agentSession("get"));
      const log = info.outputPath("shutdown.jsonl");
      await observeApplicationShutdown(application, log);
      await closeApplication(application, via);
      closed = true;

      const events = (await readFile(log, "utf8")).trim().split("\n").map(line => JSON.parse(line));
      const quit = events.filter(event => event.event === "quit");
      expect(quit).toHaveLength(1);
      expect(quit[0].windows).toBe(0);
      expect(quit[0].active_handles.filter((handle: any) => handle.type === "ChildProcess" && handle.exit_code === null && handle.signal === null)).toEqual([]);
      expect(events.filter(event => event.event === "will-quit")).toHaveLength(2);
      const saved = JSON.parse(await readFile(recordPath(profile, work, session.session_id), "utf8"));
      expect(saved.draft).toBe(draft);
      expect(saved.session_id).toBe(session.session_id);
      const requests = (await readFile(wire, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
      expect(requests.filter(request => request.method === "session/prompt")).toEqual([]);
    } finally {
      if (!closed) await closeApplication(application, via);
    }
  });
}

test("草稿回执失败保留窗口和执行端，重试退出仍保存原稿", async ({}, info) => {
  const {application, page, profile, work} = await launchComposer(info.outputDir);
  let closed = false;
  try {
    const draft = "保存失败后继续核对的原稿🌿";
    await page.getByRole("textbox", {name: "发送给 Agent", exact: true}).fill(draft);
    const session = await page.evaluate(() => window.hetuDesktop.agentSession("get"));
    await page.evaluate(() => {
      (window as any).__releaseCloseFault = window.hetuDesktop.onBeforeClose!(async () => { throw new Error("隔离测试：草稿保存回执失败"); });
    });
    await application.evaluate(({app, dialog}) => {
      dialog.showErrorBox = (title, content) => { (globalThis as any).__closeFault = {title, content}; };
      setImmediate(() => app.quit());
    });
    await expect.poll(() => application.evaluate(() => (globalThis as any).__closeFault?.title)).toBe("恢复稿未完成");
    expect(page.isClosed()).toBe(false);
    await expect(page.getByRole("textbox", {name: "发送给 Agent", exact: true})).toHaveText(draft);
    expect((await page.evaluate(() => window.hetuDesktop.agentSession("get"))).state).toBe("ready");
    await page.evaluate(() => (window as any).__releaseCloseFault());
    await closeApplication(application);
    closed = true;
    const saved = JSON.parse(await readFile(recordPath(profile, work, session.session_id), "utf8"));
    expect(saved.draft).toBe(draft);
  } finally {
    if (!closed) {
      await page.evaluate(() => (window as any).__releaseCloseFault?.()).catch(() => {});
      await closeApplication(application);
    }
  }
});
