import {defineConfig} from "@playwright/test";
import {assertDesktopTestSession} from "./scripts/desktop-test-policy.mjs";

assertDesktopTestSession();

export default defineConfig({testDir:"tests",testMatch:"**/*.spec.ts",testIgnore:"**/headless/**",workers:1,timeout:90000,reporter:process.env.CI?[["list"],["github"]]:"list",use:{trace:"retain-on-failure"},outputDir:"test-results"});
