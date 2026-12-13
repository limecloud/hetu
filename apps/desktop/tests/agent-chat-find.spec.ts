import {expect} from "./fixtures/prompt.ts";
import {test} from "@playwright/test";
import {readFile, writeFile} from "node:fs/promises";
import {launchExecutionWorkspace, createExecutionChat} from "./fixtures/execution-workspace.ts";
import {closeApplication} from "./navigation.ts";
import type {SessionSnapshot} from "../src/agent-session-contract.ts";

test("Orca聊天查找匹配可见内容，流式与历史更新、输入法和焦点保持原会话", async ({}, info) => {
  test.setTimeout(180000);
  const r = await launchExecutionWorkspace({evidence: info.outputPath("fixture")});
  const errors: string[] = []; r.page.on("pageerror", error => errors.push(error.message));
  try {
    await createExecutionChat(r.page, "kilo");
    const original = await r.page.evaluate(() => window.hetuDesktop.agentSession("get"));
    let snapshot: SessionSnapshot = {...original, state: "ready", draft: "草稿关键词🌿 保持原样", gui_draft: "草稿关键词🌿 保持原样", messages: Array.from({length: 80}, (_, index) => ({id: "find-" + index, role: "assistant", text: `编号${index} 雾**港**🌿\n\n海风吹过旧港口。`, at: "", sequence: index + 1}))};
    const publish = () => r.application.evaluate(({BrowserWindow}, value) => {for (const window of BrowserWindow.getAllWindows()) window.webContents.send("desktop:agent-session", {type: "snapshot", snapshot: value});}, snapshot);
    const chat = r.page.locator(".agent-chat"), input = chat.getByRole("textbox", {name: "发送给 Agent", exact: true});
    const shortcut = process.platform === "darwin" ? "Meta+f" : "Control+f";
    await input.fill("草稿关键词🌿 保持原样"); await input.blur();
    await expect.poll(async () => (await r.page.evaluate(() => window.hetuDesktop.agentSession("get"))).gui_draft).toBe("草稿关键词🌿 保持原样");
    await publish(); await input.press(shortcut);
    const find = chat.getByRole("search", {name: "会话查找", exact: true}), query = find.getByRole("textbox", {name: "查找会话内容", exact: true}), status = find.getByRole("status");
    await expect(query).toBeFocused(); await query.fill("雾港🌿"); await expect(status).toHaveText(/\d+\/60$/);
    expect(await chat.evaluate(() => CSS.highlights.get("hetu-search")?.size)).toBe(60);
    const initial = await status.innerText(); await query.press("Enter"); await expect(status).not.toHaveText(initial); await query.press("Shift+Enter"); await expect(status).toHaveText(initial);
    await query.press(shortcut); expect(await query.evaluate(element => ({from: element.selectionStart, to: element.selectionEnd}))).toEqual({from: 0, to: 4});
    await query.fill("复制消息"); await expect(status).toHaveText("当前窗口 无结果"); await expect(find.getByRole("button", {name: "下一处匹配", exact: true})).toBeDisabled();
    await query.fill("草稿关键词🌿"); await expect(status).toHaveText("当前窗口 无结果");
    await query.dispatchEvent("keydown", {key: "Escape", code: "Escape", isComposing: true, bubbles: true, cancelable: true}); await expect(find).toBeVisible();
    await query.press("Escape"); await expect(find).toHaveCount(0); await expect(input).toBeFocused(); await expect(input).toHavePromptText("草稿关键词🌿 保持原样");
    await input.press(shortcut); await expect(query).toHaveValue("草稿关键词🌿");
    await query.fill("雾港🌿");
    await chat.getByRole("button", {name: /加载更早记录/}).click(); await expect(status).toHaveText(/\d+\/80$/);
    snapshot = {...snapshot, messages: [...snapshot.messages, {id: "find-stream", role: "assistant", text: "新增流式答复🌿 .+?", at: "", sequence: 81}]};
    await publish(); await chat.getByRole("button", {name: /回到最新/}).click(); await query.fill(".+?"); await expect(status).toHaveText("1/1");
    snapshot = {...snapshot, messages: [...snapshot.messages.slice(0, -1), {...snapshot.messages.at(-1)!, text: "新增流式答复🌿 .+? 再次.+?"}]};
    await publish(); await expect(status).toHaveText(/\d+\/2$/);
    snapshot = {...snapshot, messages: [...snapshot.messages, {id: "find-long-request", role: "user", text: "请求说明\n\n" + "完整细节唯一词 ".repeat(200), at: "", sequence: 82}]};
    await publish();
    const expand = chat.getByText("展开完整请求", {exact: true}), latest = chat.getByRole("button", {name: /回到最新/});
    await expect.poll(async () => await expand.count() || await latest.count()).toBeTruthy();
    if (!await expand.count()) await latest.click();
    await query.fill("完整细节唯一词"); await expect(status).toHaveText(/无结果$/);
    await chat.getByText("展开完整请求", {exact: true}).click(); await expect(status).toHaveText(/\d+\/200$/);
    await chat.getByText("展开完整请求", {exact: true}).click(); await expect(status).toHaveText(/无结果$/);
    for (const appearance of ["light", "dark"] as const) {
      await r.page.evaluate(async appearance => {const state = await window.hetuDesktop.settings("preferences"); await window.hetuDesktop.settings("update", {expected_revision: state.revision, patch: {appearance}});}, appearance);
      await r.page.setViewportSize({width: 320, height: 800}); await expect(query).toBeVisible(); await expect(find.getByRole("button", {name: "关闭会话查找", exact: true})).toBeVisible();
      const rect = await find.boundingBox(); expect(rect!.x).toBeGreaterThanOrEqual(0); expect(rect!.x + rect!.width).toBeLessThanOrEqual(320);
      await r.page.screenshot({path: info.outputPath("find-" + appearance + "-320.png")});
    }
    await r.page.setViewportSize({width: 1200, height: 850}); await query.fill("雾港🌿");
    await createExecutionChat(r.page, "kilo"); await expect(find).toHaveCount(0);
    await chat.getByRole("button", {name: "查找会话", exact: true}).click(); await expect(query).toHaveValue(""); await query.press("Escape");
    await r.page.getByRole("tablist", {name: "会话标签", exact: true}).getByRole("tab").first().click();
    await expect.poll(async () => (await r.page.evaluate(() => window.hetuDesktop.agentSession("get"))).session_id).toBe(original.session_id);
    await expect(input).toHavePromptText("草稿关键词🌿 保持原样");
    await expect(query).toHaveValue("雾港🌿"); await expect(query).toBeFocused();
    await query.press(shortcut); await expect(query).toHaveValue("雾港🌿"); await query.press("Escape");
    const current = await r.page.evaluate(() => window.hetuDesktop.agentSession("get"));
    expect(current.session_id).toBe(original.session_id); expect(current.thread_id).toBe(original.thread_id); await expect(input).toHavePromptText("草稿关键词🌿 保持原样");
    expect((await readFile(r.wire, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line)).some(row => ["session/prompt", "turn/start"].includes(row.method))).toBe(false);
    expect(errors).toEqual([]);
    await writeFile(info.outputPath("result.json"), JSON.stringify({protocol_fixture: true, model_turns: 0, cross_format_and_unicode: true, ignores_chrome_draft_and_hidden_text: true, history_and_stream_updates: true, literal_query: true, ime_and_focus: true, per_session_query: true, original_thread_and_draft: true, light_dark_320: true, errors}, null, 2) + "\n");
  } catch (error) {
    await r.page.screenshot({path: info.outputPath("failure-before-close.png")});
    await writeFile(info.outputPath("failure-before-close.yaml"), await r.page.locator("#root").ariaSnapshot());
    await writeFile(info.outputPath("page-errors.json"), JSON.stringify(errors, null, 2));
    throw error;
  } finally {await closeApplication(r.application);}
});
