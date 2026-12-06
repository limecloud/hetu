import { CodexDesktopClient } from "../../src/main/agent/codex-desktop-client.ts";
import type { CodexDesktopLaunch } from "../../src/main/agent/codex-desktop-worker.ts";

const [config, script] = process.argv.slice(2);
const client = new CodexDesktopClient(JSON.parse(config) as CodexDesktopLaunch,
  { node: process.execPath, script, ...(script.endsWith(".ts") ? { nodeArgs: ["--experimental-strip-types"] } : {}) },
  () => {}, () => {});
await client.connect(true);
const snapshot = await client.call("start");
process.send?.(snapshot);
process.on("message", async message => {
  if (message === "detach") {
    await client.detach();
    process.disconnect();
  }
});
