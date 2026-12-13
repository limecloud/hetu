import path from "node:path";
import {CodexSession} from "../../src/main/agent/codex-session.ts";

const profile=process.argv[2];
if(!profile||process.env.HETU_CODEX_BIN!==path.join(profile,"codex")||!process.send)throw Error("需要隔离测试宿主。");
const session=new CodexSession({client:"codex",profile,cwd:path.join(profile,"sandbox"),defaultSurface:"gui",transport:"stdio",emit:()=>{}});
await session.start();
await session.updateDraft("待核对输入");
await session.send("待核对输入","待核对输入",{attempt_id:"silent-original"});
