import {constants} from "node:fs";
import {open,lstat} from "node:fs/promises";
import path from "node:path";
import {isDeepStrictEqual} from "node:util";
import type {AgentBotContext} from "../../agent-session-contract.ts";
import type {WorkRef} from "@hetu/plugin-sdk";
import {validBotContext} from "./bot-context.ts";
import type {BotToolsRef} from "../../shared/bot-tools.ts";

import {botRecordDigest} from "./bot-record-digest.ts";
export {botRecordDigest} from "./bot-record-digest.ts";
const record=(v:any)=>v&&typeof v==="object"&&!Array.isArray(v);
const name=(v:any)=>typeof v==="string"&&/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(v)&&v.toLowerCase()!=="hetu";

export async function readBotRecord(root:string,relative:string,missing=false):Promise<any>{
 const parts=relative.split("/");let directory=root;
 for(const part of parts.slice(0,-1)){directory=path.join(directory,part);try{const info=await lstat(directory);if(!info.isDirectory()||info.isSymbolicLink())throw Error("Bot工具受管目录无效。");}catch(error){if(missing&&(error as NodeJS.ErrnoException).code==="ENOENT")return null;throw error;}}
 let file;try{file=await open(path.join(root,relative),constants.O_RDONLY|constants.O_NOFOLLOW);}catch(error){if(missing&&(error as NodeJS.ErrnoException).code==="ENOENT")return null;throw error;}
 try{const info=await file.stat();if(!info.isFile()||info.nlink!==1||info.size>1024*1024)throw Error("Bot工具记录无效或超过预算。");return JSON.parse(await file.readFile("utf8"));}finally{await file.close();}
}

export async function readBotIdentity(directory:string|undefined,context:AgentBotContext,work:WorkRef|undefined,allowInactive=false){
 if(!context)throw Error("缺少固定Bot身份。");if(!directory||!path.isAbsolute(directory)||!validBotContext(context))throw Error("缺少原Bot工具目录。");
 const root=path.join(directory,"bots"),rootInfo=await lstat(root);if(!rootInfo.isDirectory()||rootInfo.isSymbolicLink())throw Error("Bot工具目录无法核对。");
 const botId=context.bot_ref.bot_id as string,current=await readBotRecord(root,`profiles/${botId}.json`);
 if(current.bot_id!==botId||current.revision<Number(context.bot_ref.revision)||!isDeepStrictEqual(current.work_ref??null,work??null)||!allowInactive&&current.status!=="active")throw Error("Bot已停用或原作品范围已变化，未加载工具。");
 return {root,current};
}

export type BotToolConfiguration={reference:BotToolsRef;servers:Record<string,any>[]};
/** Core拥有写入。原生宿主只读取原Bot的当前受管目录，私密值留在主进程。 */
export async function readBotToolConfiguration(directory:string|undefined,context:AgentBotContext|undefined,work:WorkRef|undefined):Promise<BotToolConfiguration|undefined>{
 if(!context)return;const {root,current}=await readBotIdentity(directory,context,work);const botId=context.bot_ref.bot_id as string;
 const profile=await readBotRecord(root,`tool-profiles/${botId}.json`,true)??{bot_id:botId,revision:1,servers:[]};
 if(profile.bot_id!==botId||!Number.isSafeInteger(profile.revision)||profile.revision<1||!Array.isArray(profile.servers)||profile.servers.length>64)throw Error("Bot工具目录无法核对。");
 const seen=new Set<string>(),servers:Record<string,any>[]=[];
 for(const row of profile.servers){
  if(!record(row)||!name(row.name)||seen.has(row.name)||typeof row.credential_ref!=="string"||!/^credential_[a-f0-9-]{36}$/.test(row.credential_ref))throw Error("Bot工具身份无法核对。");seen.add(row.name);
  const privateValues=await readBotRecord(root,`credentials/${row.credential_ref}.json`);
  if(!record(privateValues)||Object.keys(privateValues).some(key=>!["headers","env"].includes(key)))throw Error("Bot工具凭据无法核对。");
  for(const field of ["headers","env"])if(!record(privateValues[field])||Object.keys(privateValues[field]).length>64||Object.entries(privateValues[field]).some(([key,v])=>typeof v!=="string"||v.length>8192||/[\u0000-\u001f\u007f]/.test(v)||!(field==="env"?/^[A-Za-z_][A-Za-z0-9_]{0,127}$/:/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/).test(key)))throw Error("Bot工具私密值无法核对。");
  if(typeof row.url==="string"){
   let url:URL;try{url=new URL(row.url);}catch{throw Error("Bot工具URL无法核对。");}
   if(row.url.length>8192||!["http:","https:"].includes(url.protocol)||url.username||url.password||url.hash||row.command!==undefined||row.args!==undefined||Object.keys(privateValues.env).length)throw Error("Bot工具URL无法核对。");
   servers.push({name:row.name,url:row.url,headers:privateValues.headers});
  }else{
   if(typeof row.command!=="string"||!row.command||row.command.length>4096||/[\u0000-\u001f\u007f]/.test(row.command)||!Array.isArray(row.args)||row.args.length>128||row.args.some((v:any)=>typeof v!=="string"||v.length>8192||/[\u0000-\u001f\u007f]/.test(v))||Object.keys(privateValues.headers).length)throw Error("Bot工具启动配置无法核对。");
   servers.push({name:row.name,command:row.command,args:row.args,env:privateValues.env});
  }
 }
 return {reference:{bot_id:botId,revision:profile.revision,sha256:botRecordDigest(profile)},servers};
}

export function codexBotToolConfig(value:BotToolConfiguration,inherited:Record<string,unknown>){
 const config:Record<string,unknown>={},conflicts:string[]=[];
 for(const row of value.servers){if(Object.hasOwn(inherited,row.name)){conflicts.push(row.name);continue;}const key="mcp_servers."+row.name;
  if(row.url){config[key+".url"]=row.url;if(Object.keys(row.headers).length)config[key+".http_headers"]=row.headers;}
  else{config[key+".command"]=row.command;config[key+".args"]=row.args;if(Object.keys(row.env).length)config[key+".env"]=row.env;}
 }
 return {config,conflicts};
}
