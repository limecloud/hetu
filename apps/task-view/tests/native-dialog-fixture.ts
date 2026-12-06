import {writeFile} from "node:fs/promises";

const quoteShell = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";

/** POSIX 测试启动器也支持从含空格的应用包路径运行 Playwright。 */
export async function writeNativeDialogFixture(executable: string, source: string) {
  const script = executable + ".cjs";
  await writeFile(script, source);
  await writeFile(executable, "#!/bin/sh\nexec " + quoteShell(process.execPath) + " " + quoteShell(script) + ' "$@"\n', {mode: 0o700});
}
