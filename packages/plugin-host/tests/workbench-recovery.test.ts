import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import {mkdir, mkdtemp, readFile, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {test} from "node:test";
import {promisify} from "node:util";
import {pluginBuffer} from "../../../apps/desktop/src/main/plugin-buffers.ts";
import {RecoveryStore} from "../../../apps/desktop/src/main/recovery.ts";

const exec = promisify(execFile);
const work = {workspace_id: "ws_example", kind: "novel", object_id: "book_example"} as const;
const binding = {work, owner: "org.hetu.timeline", view: "main", package_sha256: "1".repeat(64)};
const oldPackage = {...binding, package_sha256: "2".repeat(64)};
const first = {package_sha256: binding.package_sha256, input: {work_ref: work, operation_key: "first"}};
const second = {package_sha256: oldPackage.package_sha256, input: {work_ref: work, operation_key: "second"}};
const noop = () => {};

test("两种旧宿主路径保留各自的原键和包身份，清空后不会恢复已处理的历史记录", async () => {
  const profile = await mkdtemp(path.join(tmpdir(), "hetu-old-plugin-recovery-"));
  const root = path.join(profile, "plugin-buffers");
  const appFile = path.join(root, work.workspace_id, work.object_id, binding.owner, binding.view + ".json");
  const reordered = {object_id: work.object_id, workspace_id: work.workspace_id, kind: work.kind};
  const desktopDigest = createHash("sha256").update(JSON.stringify([reordered, binding.owner, binding.view])).digest("hex");
  const desktopFile = path.join(root, desktopDigest + ".json");
  await mkdir(path.dirname(appFile), {recursive: true});
  await writeFile(appFile, JSON.stringify(second));
  await writeFile(desktopFile, JSON.stringify(first));

  const desktop = new RecoveryStore();
  const app = new RecoveryStore();
  assert.deepEqual(await pluginBuffer(profile, binding, "mcp", [], noop, app), first);
  assert.deepEqual(await pluginBuffer(profile, oldPackage, "desktop", [], noop, desktop), second);
  assert.equal(await pluginBuffer(profile, binding, "mcp", [null, first], noop, app), true);
  assert.deepEqual(await pluginBuffer(profile, binding, "mcp", [], noop, app), second);
  assert.equal(await pluginBuffer(profile, oldPackage, "desktop", [null, second], noop, desktop), true);
  assert.equal(await pluginBuffer(profile, binding, "mcp", [], noop, new RecoveryStore()), null);
  assert.equal(await readFile(desktopFile, "utf8"), JSON.stringify(first));
  assert.equal(await readFile(appFile, "utf8"), JSON.stringify(second));
});

test("独立进程争用同一恢复记录时保留胜出者的固定输入和后继操作", async () => {
  const profile = await mkdtemp(path.join(tmpdir(), "hetu-concurrent-plugin-recovery-"));
  const moduleUrl = new URL("../../../apps/desktop/src/main/plugin-buffers.ts", import.meta.url).href;
  const storeUrl = new URL("../../../apps/desktop/src/main/recovery.ts", import.meta.url).href;
  const script = `
    import {pluginBuffer} from ${JSON.stringify(moduleUrl)};
    import {RecoveryStore} from ${JSON.stringify(storeUrl)};
    const [profile, surface, payload, expected] = process.argv.slice(1);
    console.log(JSON.stringify(await pluginBuffer(profile, ${JSON.stringify(binding)}, surface,
      [JSON.parse(payload), JSON.parse(expected)], () => {}, new RecoveryStore())));
  `;
  const external = async (surface: "desktop" | "mcp", value: unknown, expected: unknown) =>
    JSON.parse((await exec(process.execPath, ["--disable-warning=ExperimentalWarning", "--input-type=module", "--eval",
      script, profile, surface, JSON.stringify(value), JSON.stringify(expected)])).stdout);
  const another = {...first, input: {...first.input, operation_key: "another"}};
  const claims = await Promise.all([external("desktop", first, null), external("mcp", another, null)]);
  assert.equal(claims.filter(Boolean).length, 1);
  const won = claims[0] ? first : another;
  const lost = claims[0] ? another : first;
  const store = new RecoveryStore();
  assert.deepEqual(await pluginBuffer(profile, binding, "desktop", [], noop, store), won);
  assert.equal(await external("mcp", null, lost), false);
  assert.equal(await external("mcp", null, won), true);
  assert.equal(await external("desktop", lost, null), true);
  assert.equal(await external("mcp", null, won), false);
  assert.deepEqual(await pluginBuffer(profile, binding, "mcp", [], noop, store), lost);

  const foreignWork = {...binding, work: {...work, object_id: "book_other"}};
  assert.equal(await pluginBuffer(profile, foreignWork, "desktop", [], noop, store), null);
  assert.equal(await pluginBuffer(profile, {...binding, view: "other"}, "mcp", [], noop, store), null);
  assert.equal(await pluginBuffer(profile, {...binding, owner: "org.hetu.other"}, "mcp", [], noop, store), null);
});
