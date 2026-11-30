import {mkdtemp} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {launchExecutionWorkspace} from "./execution-workspace.ts";
import {prepareCodexModelEngine} from "./codex-model-engine.ts";

/** 原生协议、真实PTY与独立线程夹具；模型目录只报告固定选项，零网络模型调用。 */
export async function launchBotModel(evidence:string){
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-bot-model-")),node=process.env.HETU_TEST_NODE??process.execPath;
 const {wire,binary}=await prepareCodexModelEngine(folder,node);
 const old=process.env.HETU_CODEX_BIN;process.env.HETU_CODEX_BIN=binary;
 try{return {...await launchExecutionWorkspace({seedWork:true,evidence,node}),modelWire:wire,modelFolder:folder};}
 finally{if(old===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=old;}
}
