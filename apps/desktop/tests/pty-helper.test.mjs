import test from "node:test";
import assert from "node:assert/strict";
import {execFile, fork} from "node:child_process";
import {once} from "node:events";
import {mkdtemp,mkdir,writeFile,stat,rm} from "node:fs/promises";
import {createRequire} from "node:module";
import path from "node:path";
import os from "node:os";
import {setTimeout as delay} from "node:timers/promises";
import {promisify} from "node:util";
import {buildPtyHelpers, preparePtyHelpers} from "../scripts/pty-helper.mjs";

const require = createRequire(import.meta.url);
const run = promisify(execFile);

test("macOS源码编译布局无需不存在的prebuild，实际helper变为可执行",async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-pty-helper-")),directory=path.join(folder,"build/Release"),file=path.join(directory,"spawn-helper");
 await mkdir(directory,{recursive:true});await writeFile(file,"fixture",{mode:0o644});
 assert.deepEqual(await preparePtyHelpers(folder,"darwin","arm64"),[file]);assert.equal((await stat(file)).mode&0o111,0o111);
});
test("macOS预构建匹配实际架构，Linux与Windows不要求专用helper",async()=>{
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-pty-prebuild-")),directory=path.join(folder,"prebuilds/darwin-arm64"),file=path.join(directory,"spawn-helper");
 await mkdir(directory,{recursive:true});await writeFile(file,"fixture",{mode:0o644});
 assert.deepEqual(await preparePtyHelpers(folder,"darwin","arm64"),[file]);
 await assert.rejects(preparePtyHelpers(folder,"darwin","x64"),/缺少当前平台/);assert.deepEqual(await preparePtyHelpers(folder,"linux","x64"),[]);assert.deepEqual(await preparePtyHelpers(folder,"win32","x64"),[]);
});

test("macOS PTY 在设置控制终端前失去宿主时退出且不执行命令", {
  skip: process.platform !== "darwin", timeout: 20_000,
}, async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "hetu-pty-attach-"));
  const destination = path.join(folder, "build/Release");
  const packagedHelper = process.env.HETU_TEST_PTY_HELPER;
  const helper = packagedHelper ?? path.join(destination, "spawn-helper");
  const barrier = path.join(folder, "barrier");
  const fixture = path.join(folder, "host.cjs");
  const marker = path.join(folder, "command-started");
  let host;
  let pid;
  try {
    if (!packagedHelper) {
      await mkdir(destination, { recursive: true });
      await writeFile(helper, "");
      await buildPtyHelpers(folder);
    }
    await writeFile(barrier + ".c", `#include <signal.h>
#include <stdlib.h>
#include <unistd.h>
int main(int argc, char *argv[]) {
  if (argc < 3) return 1;
  raise(SIGSTOP);
  execv(getenv("HETU_TEST_PTY_HELPER"), argv);
  return 1;
}
`);
    await run("/usr/bin/xcrun", ["clang", barrier + ".c", "-o", barrier]);
    await writeFile(fixture, `
const [bindingPath, ptyPath, barrier, helper, marker] = process.argv.slice(2);
const {module: binding} = require(bindingPath).loadNativeModule("pty");
const nativeFork = binding.fork;
binding.fork = (...args) => { args[9] = barrier; return nativeFork(...args); };
const terminal = require(ptyPath).spawn("/bin/sh", ["-c", 'printf started > "$HETU_TEST_PTY_MARKER"'], {
  env: { PATH: "/usr/bin:/bin", HETU_TEST_PTY_HELPER: helper, HETU_TEST_PTY_MARKER: marker },
});
process.send(terminal.pid);
setInterval(() => {}, 1000);
`);
    host = fork(fixture, [require.resolve("node-pty/lib/utils"), require.resolve("node-pty"), barrier, helper, marker],
      { cwd: folder, execArgv: [], silent: true });
    const exited = once(host, "exit");
    [pid] = await Promise.race([once(host, "message"), exited.then(() => { throw Error("测试宿主提前退出"); })]);
    assert(Number.isInteger(pid) && pid > 1);
    const deadline = Date.now() + 3000;
    while (true) {
      const { stdout } = await run("/bin/ps", ["-o", "state=", "-p", String(pid)]);
      if (stdout.trim().startsWith("T")) break;
      assert(Date.now() < deadline, "启动助手未在设置控制终端前暂停");
      await delay(20);
    }
    host.kill("SIGKILL");
    await exited;
    process.kill(pid, "SIGCONT");
    const deadlineAfterCrash = Date.now() + 3000;
    while (pid !== undefined) {
      try { process.kill(-pid, 0); }
      catch (error) {
        if (error.code !== "ESRCH") throw error;
        pid = undefined;
        break;
      }
      assert(Date.now() < deadlineAfterCrash, "失去主端后启动助手仍在运行");
      await delay(20);
    }
    await assert.rejects(stat(marker), { code: "ENOENT" });
  } finally {
    if (host?.exitCode === null && host.signalCode === null) host.kill("SIGKILL");
    if (pid !== undefined) {
      try { process.kill(pid, "SIGKILL"); }
      catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    await rm(folder, { recursive: true, force: true });
  }
});
