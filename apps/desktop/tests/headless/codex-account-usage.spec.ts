import path from "node:path";
import { expect, test } from "@playwright/test";
import { atomicJson } from "../../src/main/agent/session-storage.ts";
import { connectSessionWorkspacePage, sessionWorkspaceHost } from "./session-workspace-host.ts";

const native_account = { account: { type: "chatgpt", email: "private@example.test" }, requiresOpenaiAuth: true };
const native_usage = {
  rateLimits: {
    planType: "plus",
    primary: { usedPercent: 23, windowDurationMins: 300, resetsAt: 1800000000 },
    secondary: { usedPercent: 0, windowDurationMins: 10080 },
  },
  rateLimitResetCredits: { availableCount: 2, credits: [
    { id: "private-credit-1", status: "available", resetType: "codexRateLimits", expiresAt: 4102500000 },
    { id: "private-credit-2", status: "available", resetType: "codexRateLimits", expiresAt: 4102400000 },
    { id: "private-credit-3", status: "redeemed", resetType: "codexRateLimits", expiresAt: 1799999999 },
  ] },
};

for (const bot of [false, true]) {
  test(`/usage 从${bot ? "Bot" : "普通"}聊天读取原账号用量，重试与关闭不发送模型输入`, async ({ page }) => {
    test.setTimeout(120000);
    const host = await sessionWorkspaceHost({ client: "codex", surface: "gui", title: "原聊天" },
      false, bot, "novel", undefined, { native_account, usage_error: -32000 });
    try {
      let original = host.original;
      if (bot) {
        const request = async (input: Record<string, unknown>) => {
          const result = await host.botRequest(input);
          expect(result.status, result.error?.message).toBe("succeeded");
          return result.data;
        };
        const owner = await request({ method: "create", config: { name: "用量助手", purpose: "读回当前用量",
          execution: { provider_id: "codex", surface: "gui", model_id: "gpt-6.1-sol" } }, operation_key: "usage-bot" });
        const created = (await request({ method: "session_create", expected_ref: owner.bot_ref, chat_kind: "home",
          expected_home_session_id: null, operation_key: "usage-chat" })).result;
        original = (await request({ method: "session_start", session_id: created.session_id,
          generation: created.generation, operation_key: "usage-start" })).result;
      }
      await connectSessionWorkspacePage(page, host);
      if (bot) await page.locator(".external-bot-row").filter({ hasText: "用量助手" }).click();
      const input = page.getByRole("textbox", { name: bot ? "发送给助手" : "发送给 Agent", exact: true });
      await input.fill("/usage");
      await input.press("Escape");
      await input.press("Enter");
      const dialog = page.getByRole("dialog", { name: "Codex 用量" });
      await expect(dialog.getByRole("alert")).toHaveText("暂时无法读取 Codex 用量。");
      await atomicJson(path.join(host.folder, "control.json"), { native_account, native_usage, usage_delay: 250 });
      await dialog.getByRole("button", { name: "重试" }).click();
      await expect(dialog.getByRole("status")).toContainText("正在读取");
      await expect(dialog.getByRole("progressbar", { name: "5 小时用量" })).toHaveAttribute("value", "23");
      await expect(dialog.getByRole("progressbar", { name: "7 天用量" })).toHaveAttribute("value", "0");
      const reset = dialog.getByRole("group", { name: "额度重置" });
      await expect(reset.getByText("可用重置次数 2", { exact: true })).toBeVisible();
      await expect(reset.locator("time")).toHaveAttribute("datetime", new Date(4102400000 * 1000).toISOString());
      await expect(reset).not.toContainText("private-credit");
      await expect(dialog).not.toContainText("private@example.test");
      expect((await dialog.boundingBox())!.width).toBe(560);
      await page.setViewportSize({ width: 360, height: 720 });
      expect((await dialog.boundingBox())!.width).toBe(328);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(input).toBeFocused();
      const reads = host.calls.flatMap(row => {
        if (row.method !== "agentSession") return [];
        const [method, args] = row.args;
        if (method === "account_usage") return [args];
        return method === "runtime" && args.input?.method === "session_account_usage" ? [args.input] : [];
      });
      expect(reads).toHaveLength(2);
      expect(reads.map(row => row.session_id)).toEqual([original.session_id, original.session_id]);
      const wire = await host.wire();
      expect(wire.filter(row => row.method === "account/rateLimits/read")).toHaveLength(2);
      expect(wire.filter(row => row.method === "turn/start")).toHaveLength(0);

      if (bot) {
        await page.setViewportSize({ width: 1280, height: 720 });
        await page.locator('summary[aria-label="聊天操作"]').click({ timeout: 5000 });
        await page.getByRole("button", { name: "停止", exact: true }).click({ timeout: 5000 });
        await expect(page.getByRole("button", { name: "连接原会话", exact: true })).toBeVisible();
      } else {
        const current = await host.sessions.get(host.work, "gui", original.session_id, false);
        expect((await current.stop()).thread_id).toBe(original.thread_id);
      }
      const beforeCold = (await host.wire()).length;
      await atomicJson(path.join(host.folder, "control.json"), {
        native_account, native_usage: { ...native_usage, rateLimitResetCredits: { availableCount: 0, credits: null } },
      });
      await input.fill("/usage");
      await input.press("Escape");
      await input.press("Enter");
      await expect(dialog.getByRole("progressbar", { name: "5 小时用量" })).toHaveAttribute("value", "23");
      await expect(reset.getByText("可用重置次数 0", { exact: true })).toBeVisible();
      await expect(reset.locator("time")).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(input).toBeFocused();
      const cold = (await host.wire()).slice(beforeCold);
      expect(cold.filter(row => row.method === "account/rateLimits/read")).toHaveLength(1);
      expect(cold.filter(row => /^(thread|turn)\//.test(row.method))).toEqual([]);
      const read = host.calls.filter(row => row.method === "agentSession" && (row.args[0] === "account_usage" ||
        row.args[1]?.input?.method === "session_account_usage")).at(-1)!;
      const request = bot ? read.args[1].input : read.args[1];
      expect(request.thread_id).toBe(original.thread_id);
      expect(request.generation).toBeGreaterThan(original.generation!);

      const readUsage = async () => {
        await input.fill("/usage");
        await input.press("Escape");
        await input.press("Enter");
      };
      const consumeCalls = async () => (await host.wire()).filter(row => row.method === "account/rateLimitResetCredit/consume");
      await atomicJson(path.join(host.folder, "control.json"), { native_account, native_usage, reset_error: -32000, record_full_params: true });
      await readUsage();
      await reset.getByRole("button", { name: "重置用量" }).click();
      await expect(reset.getByRole("button", { name: "取消重置" })).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(reset.getByRole("button", { name: "重置用量" })).toBeFocused();
      expect(await consumeCalls()).toHaveLength(0);
      await reset.getByRole("button", { name: "重置用量" }).click();
      await reset.getByRole("button", { name: "确认重置" }).click();
      await expect(dialog.getByText("原额度重置结果待核对。")).toBeVisible({ timeout: 45_000 });
      const [attempt] = await consumeCalls();
      expect(attempt.params.creditId).toBe("private-credit-2");
      await page.keyboard.press("Escape");
      await atomicJson(path.join(host.folder, "control.json"), { native_account, record_full_params: true,
        native_usage: { ...native_usage, rateLimitResetCredits: { availableCount: 0, credits: [] } }, reset_outcome: "alreadyRedeemed" });
      await readUsage();
      await expect(reset.getByText("可用重置次数 0")).toBeVisible();
      await reset.getByRole("button", { name: "重试原重置" }).click();
      await expect(dialog.getByText("原重置次数已兑换。")).toBeVisible({ timeout: 45_000 });
      await expect(reset.getByText("可用重置次数 0")).toBeVisible();
      expect((await consumeCalls()).map(row=>row.params)).toEqual([attempt.params, attempt.params]);
      await expect(reset.getByRole("button", { name: "重试原重置" })).toHaveCount(0);
      expect((await host.wire()).filter(row => row.method === "turn/start")).toHaveLength(0);
    } finally {
      await page.close();
      await host.close();
    }
  });
}
