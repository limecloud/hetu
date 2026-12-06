import path from "node:path";
import {lstat, realpath, rm, writeFile} from "node:fs/promises";
import {AppServer} from "../rpc.ts";
import {machineEnvironment} from "./machine-environment.ts";
import {fixedRuntimeName, stagingRuntimePid} from "./pty-host-protocol.ts";

const binarySuffix = process.platform === "win32" ? ".exe" : "";

export function ptyMachineRuntimePath(profile: string, name: unknown) {
  if (typeof name !== "string" || !fixedRuntimeName.test(name))
    throw Error("桌面终端运行时标识无效。");
  return path.join(profile, "agent-sessions", "pty-hosts", name);
}

export async function preparePtyMachineRuntime(resources: string, profile: string, owner: "codex" | "pty") {
  const core = await AppServer.open(path.join(resources, "bin", "hetu-app-server" + binarySuffix));
  try {
    const result = await core.request("desktop/stage_terminal_runtime", {profile, owner, pid: process.pid});
    const directory = ptyMachineRuntimePath(profile, result?.name);
    return {
      name: path.basename(directory),
      directory,
      machine: {
        mcp: path.join(directory, "bin", "hetu-mcp" + binarySuffix),
        cli: path.join(directory, "bin", "hetu" + binarySuffix),
        node: path.join(directory, "bin", "node" + binarySuffix),
        relay: path.join(directory, "app", "dist", "agent-mcp-relay.mjs"),
      },
    };
  } finally { await core.close(); }
}

export function ptyMachineEnvironment(source: NodeJS.ProcessEnv, resources: string, runtime: string) {
  const env = {...source};
  for (const [name, value] of Object.entries(machineEnvironment(source))) {
    const relative = path.relative(resources, value);
    if (path.isAbsolute(value) && relative && relative !== ".." &&
        !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative))
      env[name] = path.join(runtime, relative);
  }
  return env;
}

export async function releasePtyMachineRuntime(profile: string, name: string) {
  const directory = stagingRuntimePid(name)
    ? path.join(profile, "agent-sessions", "pty-hosts", name)
    : ptyMachineRuntimePath(profile, name);
  const info = await lstat(directory).catch(error => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!info) return;
  const root = path.join(await realpath(profile), "agent-sessions", "pty-hosts");
  if (!info.isDirectory() || info.isSymbolicLink() || await realpath(directory) !== path.join(root, name))
    throw Error("桌面终端运行时位置无法核对。");
  await rm(directory, {recursive: true, maxRetries: 3, retryDelay: 100}).catch(async error => {
    if (process.platform !== "win32" || !["EBUSY", "EPERM", "ENOTEMPTY"].includes(error.code)) throw error;
    await writeFile(path.join(directory, "stopped"), "", {mode: 0o600, flag: "wx"});
  });
}
