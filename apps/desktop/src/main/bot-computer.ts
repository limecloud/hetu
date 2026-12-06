import {constants} from "node:fs";
import {open,lstat} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {isDeepStrictEqual} from "node:util";
import {agentSessionSandbox} from "./agent/context.ts";
import {recordPath} from "./agent/session-storage.ts";
import {readMachineRecord} from "./agent/machine-record.ts";
import {validBotContext} from "./agent/bot-context.ts";
import type {BotComputerInfo} from "../shared/bot-computer.ts";

/** 只读Core登记的原聊天记录；不连接执行端，不推导缺失记录的工作目录。 */
export async function readBotComputer(directory:string,original:any):Promise<BotComputerInfo>{
 const id=original?.bot_ref?.bot_id;
 if(!path.isAbsolute(directory)||!/^bot_[a-f0-9-]{36}$/.test(id??""))throw Error("Bot电脑资料缺少固定身份。");
 const value:BotComputerInfo={bot_ref:original.bot_ref,host:{name:os.hostname(),platform:process.platform,account:os.userInfo().username},home_path:path.join(directory,"bots","homes",id),chat:{status:"no-chat"},read_only:true};
 if(!original.chat)return value;
 const chat=original.chat,sessionId=chat.session_id;
 if(chat.client!=="generic"||!/^terminal-[a-zA-Z0-9-]{16,64}$/.test(sessionId??"")||!validBotContext(chat.bot_context)||chat.bot_context.bot_ref.bot_id!==id)throw Error("原主聊天的电脑资料身份无法核对。");
 const profile=path.join(directory,"sessions",chat.client,"profile"),file=recordPath(profile,original.work_ref??undefined,sessionId);
 value.chat={status:"missing-record",session_id:sessionId,provider_id:chat.execution.provider_id,surface:chat.execution.surface};
 let handle;
 try{
  const parent=await lstat(path.dirname(file));if(!parent.isDirectory()||parent.isSymbolicLink())throw Error("原主聊天记录目录无效。");
  handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
 }catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return value;throw error;}
 try{
  const record=await readMachineRecord(handle,8*1024*1024),client=record.client??"codex";
  const base=original.work_ref?agentSessionSandbox(profile,original.work_ref):path.join(profile,"agent-sessions","sandbox","library"),expected=client==="codex"?base:path.join(base,sessionId);
  if(record.session_id!==sessionId||!isDeepStrictEqual(record.work_ref??null,original.work_ref??null)||!isDeepStrictEqual(record.bot_context,chat.bot_context)||client!==chat.execution.provider_id||record.surface!==chat.execution.surface||typeof record.cwd!=="string"||record.cwd.length>4096||/[\u0000-\u001f\u007f]/.test(record.cwd)||!path.isAbsolute(record.cwd)||path.resolve(record.cwd)!==path.resolve(expected))throw Error("原主聊天的身份或工作目录无法核对，没有显示替代路径。");
  return {...value,chat:{...value.chat,status:"ready",cwd:record.cwd}};
 }finally{await handle.close();}
}
