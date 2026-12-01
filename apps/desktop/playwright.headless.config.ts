import {defineConfig} from "@playwright/test";
import {assertHeadlessTestSession} from "./scripts/desktop-test-policy.mjs";

assertHeadlessTestSession();

export default defineConfig({
  testDir:"tests/headless",
  workers:1,
  timeout:30000,
  maxFailures:process.env.CI?5:0,
  reporter:"list",
  outputDir:"test-results/headless",
  use:{
    headless:true,
    launchOptions:process.env.PLAYWRIGHT_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH}:{},
    trace:"retain-on-failure",
  },
});
