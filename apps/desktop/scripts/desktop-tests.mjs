// 此显式入口只为本次验收进程开启桌面占用，不修改本机设置。
process.env.HETU_TEST_DESKTOP = "1";
await import("@playwright/test/cli");
