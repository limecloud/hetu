import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
const service = "org.freedesktop.Notifications";
const objectPath = "/org/freedesktop/Notifications";
const method = service + ".GetCapabilities";
const timeoutMs = 2_000;

/** 查询会启动支持自动激活的通知服务，并限制主进程等待的时间。 */
export function createLinuxNotificationServiceProbe(run: (
  command: string, args: string[], options: { timeout: number; maxBuffer: number },
) => Promise<unknown> = execute) {
  let pending: Promise<boolean> | undefined;
  async function probe() {
    const deadline = performance.now() + timeoutMs;
    let bothCommandsMissing = true;
    const commands = [
      { command: "dbus-send", args: ["--session", "--print-reply", `--reply-timeout=${timeoutMs}`, `--dest=${service}`, objectPath, method] },
      { command: "gdbus", args: ["call", "--session", "--timeout", "2", "--dest", service, "--object-path", objectPath, "--method", method] },
    ];
    for (const { command, args } of commands) {
      const timeout = Math.ceil(deadline - performance.now());
      if (timeout <= 0) return false;
      try {
        await run(command, args, { timeout, maxBuffer: 4_096 });
        return performance.now() < deadline;
      } catch (error) {
        const failure = error as NodeJS.ErrnoException | undefined;
        if (failure?.code === "ENOENT") continue;
        if (failure?.syscall !== `spawn ${command}`) return false;
        bothCommandsMissing = false;
      }
    }
    // 精简桌面可以仅提供 libnotify，缺少探测程序时由 Electron 尝试投递。
    return bothCommandsMissing && performance.now() < deadline;
  }
  return () => pending ??= probe().finally(() => { pending = undefined; });
}

export const linuxNotificationServiceReady = createLinuxNotificationServiceProbe();
