import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {createRequire} from "node:module";
import {fileURLToPath} from "node:url";
import {assertDesktopTestSession,assertHeadlessTestSession} from "../scripts/desktop-test-policy.mjs";

test("本机与普通CI默认拒绝桌面占用，历史专项开关不代替显式启用", () => {
  for (const env of [{}, {CI: "true"}, {HETU_TEST_DESKTOP: "0"}, {HETU_TEST_DESKTOP: "true"},
    {HETU_LIVE_IME: "1", HETU_LIVE_VOICEOVER: "1"}, {GITHUB_ACTIONS: "true"},
    {GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted"}, {RUNNER_ENVIRONMENT: "github-hosted"}]) {
    assert.throws(() => assertDesktopTestSession({env, args: []}), /桌面E2E默认关闭/);
  }
  assert.doesNotThrow(() => assertDesktopTestSession({env: {HETU_TEST_DESKTOP: "1"}, args: []}));
  assert.doesNotThrow(() => assertDesktopTestSession({env: {GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted"}, args: []}));
});

test("只读列表可收集，UI及调试参数不能借列表绕过桌面门禁", () => {
  assert.doesNotThrow(() => assertDesktopTestSession({env: {}, args: ["--list"]}));
  assert.doesNotThrow(() => assertDesktopTestSession({env: {PWDEBUG: "0"}, args: ["--list"]}));
  for (const argument of ["--ui", "--ui-port", "--ui-host=localhost", "--ui=false", "--debug", "--headed"]) {
    assert.throws(() => assertDesktopTestSession({env: {}, args: ["--list", argument]}), /桌面E2E默认关闭/);
  }
  assert.throws(() => assertDesktopTestSession({env: {PWDEBUG: "1"}, args: ["--list"]}), /桌面E2E默认关闭/);
});

test("无头入口允许后台回归，桌面开关不能把它改成真实窗口",()=>{
  for(const env of [{},{CI:"true"},{PWDEBUG:"0"},{HETU_TEST_DESKTOP:"1"}]){
    assert.doesNotThrow(()=>assertHeadlessTestSession({env,args:[]}));
    for(const argument of ["--ui","--ui-port=2000","--debug","--headed"]){
      assert.throws(()=>assertHeadlessTestSession({env,args:["--list",argument]}),/无头回归入口/);
    }
  }
  assert.throws(()=>assertHeadlessTestSession({env:{PWDEBUG:"1"},args:[]}),/无头回归入口/);
});

test("真实Playwright配置在用例执行前拒绝，显式入口只执行无窗口探针", {timeout: 30000}, async t => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "hetu-desktop-test-policy-"));
  t.after(() => rm(folder, {recursive: true, force: true}));
  const marker = path.join(folder, "executed"), config = path.join(folder, "playwright.config.mjs");
  const desktopConfig = new URL("../playwright.config.ts", import.meta.url).href;
  const require = createRequire(import.meta.url), playwright = require.resolve("@playwright/test/cli");
  await writeFile(config, `import config from ${JSON.stringify(desktopConfig)}; export default {...config, testDir: ${JSON.stringify(folder)}, testMatch: "policy.spec.mjs", reporter: "line", outputDir: ${JSON.stringify(path.join(folder, "results"))}};`);
  await writeFile(path.join(folder, "policy.spec.mjs"), `import {test} from ${JSON.stringify(import.meta.resolve("@playwright/test"))}; import {writeFileSync} from "node:fs"; test("no-window probe", () => writeFileSync(${JSON.stringify(marker)}, "executed"));`);
  const env = {...process.env};
  for (const key of ["HETU_TEST_DESKTOP", "GITHUB_ACTIONS", "RUNNER_ENVIRONMENT", "PWDEBUG"]) delete env[key];
  const run = (script, args = []) => spawnSync(process.execPath, [script, "test", "--config", config, ...args], {
    cwd: folder, env, encoding: "utf8", timeout: 12000,
  });

  const refused = run(playwright);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.match(refused.stderr, /桌面E2E默认关闭/);
  await assert.rejects(readFile(marker), {code: "ENOENT"});

  const listed = run(playwright, ["--list"]);
  assert.equal(listed.status, 0, listed.stdout + listed.stderr);
  assert.match(listed.stdout, /no-window probe/);
  await assert.rejects(readFile(marker), {code: "ENOENT"});

  const explicit = run(fileURLToPath(new URL("../scripts/desktop-tests.mjs", import.meta.url)));
  assert.equal(explicit.status, 0, explicit.stdout + explicit.stderr);
  assert.equal(await readFile(marker, "utf8"), "executed");
  assert.equal(env.HETU_TEST_DESKTOP, undefined);
});
