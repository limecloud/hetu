import { execFile } from "node:child_process";
import path from "node:path";

export function validProcessId(pid: unknown): pid is number {
  return typeof pid === "number" && Number.isInteger(pid) && pid > 1 && pid <= 0x7fffffff;
}

export function pidAlive(pid: number) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

// FILETIME 超过 JS 安全整数范围，全程保留十进制字符串。
function validTime(value: unknown): value is string {
  return typeof value === "string" && /^[1-9]\d{17}$/.test(value);
}

export async function windowsStartTime(pid: number): Promise<string | undefined> {
  const root = process.env.SystemRoot;
  if (process.platform !== "win32" || !validProcessId(pid) || !root || !path.isAbsolute(root)) return;
  const exe = path.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise(resolve => {
    execFile(exe, ["-NoProfile", "-NonInteractive", "-Command",
      `[System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToFileTimeUtc()`],
    { windowsHide: true, timeout: 2000, maxBuffer: 4096 }, (error, stdout) => {
      const time = stdout.trim();
      resolve(!error && validTime(time) ? time : undefined);
    });
  });
}

export async function originalProcessAlive(pid: number, start?: string, query = windowsStartTime) {
  if (!validProcessId(pid)) return true;
  if (!pidAlive(pid)) return false;
  if (!validTime(start)) return true;
  const current = await query(pid).catch(() => undefined);
  return !validTime(current) || current === start;
}
