/** 隔离profile不能隔离系统焦点、键鼠与剪贴板，桌面验收须显式启用。 */
const interactiveArguments = args => args.some(argument => /^--(?:ui(?:-|=|$)|debug(?:=|$)|headed(?:=|$))/.test(argument));

export function desktopTestSessionEnabled(env = process.env) {
  return env.HETU_TEST_DESKTOP === "1"
    || (env.GITHUB_ACTIONS === "true" && env.RUNNER_ENVIRONMENT === "github-hosted");
}

export function assertDesktopTestSession({env = process.env, args = process.argv.slice(2)} = {}) {
  if (desktopTestSessionEnabled(env)) return;

  const interactive = interactiveArguments(args);
  if (args.includes("--list") && !interactive && (!env.PWDEBUG || env.PWDEBUG === "0")) return;

  throw new Error(
    "桌面E2E默认关闭：真实窗口会占用当前电脑的焦点、系统输入或剪贴板。\n" +
    "日常验证请使用类型检查、单元测试、CLI/MCP或无头浏览器；--list可只读收集桌面用例。\n" +
    "仅在作者明确安排本次桌面占用后，运行 npm run test:e2e:desktop --workspace @hetu/desktop -- <用例>。"
  );
}

export function assertHeadlessTestSession({env = process.env, args = process.argv.slice(2)} = {}) {
  if (interactiveArguments(args) || (env.PWDEBUG && env.PWDEBUG !== "0")) {
    throw new Error("无头回归入口只运行后台浏览器；需要真实窗口或调试器时，请安排桌面占用并使用桌面E2E入口。");
  }
}
