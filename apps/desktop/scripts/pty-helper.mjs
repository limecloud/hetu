import {execFile} from "node:child_process";
import {randomUUID} from "node:crypto";
import {stat, chmod, copyFile, rename, unlink} from "node:fs/promises";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";

const run = promisify(execFile);
const helperSource = fileURLToPath(new URL("../native/pty-spawn-helper.c", import.meta.url));

/** node-pty仅在macOS使用spawn-helper，路径跟随本机编译或预构建布局。 */
export async function preparePtyHelpers(directory,platform=process.platform,arch=process.arch){
 if(platform!=="darwin")return [];
 const candidates=["build/Release","build/Debug",`prebuilds/${platform}-${arch}`].map(folder=>path.join(directory,folder,"spawn-helper"));
 const found=[];
 for(const candidate of candidates){
  try{if(!(await stat(candidate)).isFile())throw Error("PTY helper不是普通文件："+candidate);await chmod(candidate,0o755);found.push(candidate);}
  catch(error){if(error.code!=="ENOENT")throw error;}
 }
 if(!found.length)throw Error("node-pty缺少当前平台的spawn-helper，请先完成原生模块安装或编译。");
 return found;
}

export async function buildPtyHelpers(directory) {
  const destinations = await preparePtyHelpers(directory);
  if (!destinations.length) return;

  const arch = process.arch === "x64" ? "x86_64" : process.arch;
  const compiled = destinations[0] + "." + randomUUID();
  try {
    await run("/usr/bin/xcrun", ["clang", "-arch", arch, "-mmacosx-version-min=14.0", "-O2",
      "-Wall", "-Wextra", "-Werror", helperSource, "-o", compiled]);
    for (const destination of destinations.slice(1)) {
      const staged = destination + "." + randomUUID();
      try {
        await copyFile(compiled, staged);
        await rename(staged, destination);
      } finally {
        await unlink(staged).catch(error => { if (error.code !== "ENOENT") throw error; });
      }
    }
    await rename(compiled, destinations[0]);
  } finally {
    await unlink(compiled).catch(error => { if (error.code !== "ENOENT") throw error; });
  }
}
