import assert from "node:assert/strict";
import test from "node:test";
import { createLinuxNotificationServiceProbe } from "../src/main/linux-notification-service.ts";

const missing = Object.assign(new Error("missing"), { code: "ENOENT" });

test("并发通知共用服务查询，结束后重新查询", async () => {
  let calls = 0;
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const ready = createLinuxNotificationServiceProbe(async (command, args, options) => {
    assert.equal(command, "dbus-send");
    assert.equal(args.at(-1), "org.freedesktop.Notifications.GetCapabilities");
    assert.ok(options.timeout > 0 && options.timeout <= 2_000);
    calls++;
    await blocked;
  });
  const first = ready();
  assert.equal(ready(), first);
  release();
  assert.equal(await first, true);
  assert.equal(await ready(), true);
  assert.equal(calls, 2);
});

test("首选命令缺失时尝试后备命令，两个命令都缺失时交给 Electron", async () => {
  for (const outcome of ["success", "missing", "rejected"] as const) {
    const calls: string[] = [];
    const ready = createLinuxNotificationServiceProbe(async command => {
      calls.push(command);
      if (command === "dbus-send" || outcome === "missing") throw missing;
      if (outcome === "rejected") throw new Error("notification service rejected");
    });
    assert.equal(await ready(), outcome !== "rejected");
    assert.deepEqual(calls, ["dbus-send", "gdbus"]);
  }
});

test("首选命令启动失败时查询后备服务，无法启动两个命令时报告不可用", async () => {
  for (const available of [true, false]) {
    const calls: string[] = [];
    const ready = createLinuxNotificationServiceProbe(async command => {
      calls.push(command);
      if (command === "dbus-send")
        throw Object.assign(new Error("permission denied"), { code: "EACCES", syscall: "spawn dbus-send" });
      if (!available) throw missing;
    });
    assert.equal(await ready(), available);
    assert.deepEqual(calls, ["dbus-send", "gdbus"]);
  }
});

test("服务超时或拒绝后直接结束本次查询", async () => {
  for (const error of [Object.assign(new Error("timeout"), { killed: true }), new Error("no owner")]) {
    const calls: string[] = [];
    const ready = createLinuxNotificationServiceProbe(async command => { calls.push(command); throw error; });
    assert.equal(await ready(), false);
    assert.deepEqual(calls, ["dbus-send"]);
  }
});
