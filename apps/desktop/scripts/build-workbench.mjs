import {build} from "esbuild";
import {fileURLToPath} from "node:url";
import path from "node:path";
export async function buildWorkbench(){
 const result=await build({absWorkingDir:fileURLToPath(new URL("../",import.meta.url)),entryPoints:["src/main/mcp-workbench.ts"],outfile:"dist/mcp-workbench.mjs",bundle:true,platform:"node",target:"node24",format:"esm",metafile:true,banner:{js:'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);'}});
 // 固定来源解析可共享；会话进程、引擎发现与电脑helper由独立桌面持有。
 const privateInputs=Object.keys(result.metafile.inputs).filter(source=>/src\/main\/(?:agent\/(?!source-context\.ts$)|(?:bot-computer|bot-upkeep-service|execution-settings|computer-settings|external-execution)\.ts$)/.test(source));
 if(privateInputs.length)throw Error("MCP App后端不得装配桌面执行服务：\n"+privateInputs.join("\n"));
}
if(process.argv[1]&&fileURLToPath(import.meta.url)===path.resolve(process.argv[1]))await buildWorkbench();
