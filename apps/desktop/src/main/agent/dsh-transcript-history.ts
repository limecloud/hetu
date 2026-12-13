import {createHash} from "node:crypto";
import {constants} from "node:fs";
import {lstat,open,readdir,realpath} from "node:fs/promises";
import path from "node:path";
import {promisify} from "node:util";
import * as zlib from "node:zlib";
import {snapshotHistory} from "./external-history.ts";
import type {ExternalHistoryPage,ExternalMessage} from "../../shared/external-session.ts";

const maxBytes=16*1024*1024;
const changed=()=>Error("DSH 历史已变化，请重新读取。");

export function dshBucket(cwd:string){
  // DSH 按 UTF-16 码元编码，非 BMP 字符占两个转义段。
  const slug=cwd.replace(/[\\/:]+/g,"-").replace(/^-+/,"").replace(/[^A-Za-z0-9._-]/g,
    c=>"~"+c.charCodeAt(0).toString(16).toUpperCase().padStart(4,"0"));
  return `--${slug.slice(0,251)||"root"}--`;
}

async function selectLog(directory:string){
  if(await realpath(directory)!==directory)throw Error("DSH 历史目录存在链接，请核对原目录。");
  const files=[];
  for(const name of await readdir(directory)){
    const match=/^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/i.exec(name);
    if(!match)continue;
    const version=Number(match[1]??0),file=path.join(directory,name);
    if(version>4)throw Error("暂不支持此代 DSH 历史格式。");
    const stat=await lstat(file);
    if(!stat.isFile())throw Error("DSH 历史必须是普通文件，不能使用链接。");
    files.push({file,version,compressed:!!match[2],stat});
  }
  return files.sort((a,b)=>b.version-a.version||b.stat.mtimeMs-a.stat.mtimeMs||Number(b.compressed)-Number(a.compressed))[0];
}

async function decompress(bytes:Buffer){
  if(!zlib.zstdDecompress)throw Error("当前运行时无法读取 DSH 压缩历史。");
  // DSH v4 追加独立帧，部分 Node 版本每次只消费第一帧。
  const decode=promisify(zlib.zstdDecompress),parts:Buffer[]=[];
  let size=0;
  for(let offset=0;offset<bytes.length;){
    if(parts.length>=100000||size>=maxBytes)throw Error("DSH 压缩历史超过读取预算。");
    const result=await decode(bytes.subarray(offset),{info:true,maxOutputLength:maxBytes-size}) as unknown as {buffer:Buffer;engine:{bytesWritten:number}};
    const consumed=result.engine.bytesWritten;
    if(!Number.isSafeInteger(consumed)||consumed<=0||consumed>bytes.length-offset)throw Error("DSH 历史压缩帧无效。");
    parts.push(result.buffer);size+=result.buffer.length;offset+=consumed;
  }
  return Buffer.concat(parts,size);
}

async function snapshot(directory:string){
  const selected=await selectLog(directory).catch(error=>{
    if(error.code!=="ENOENT")throw error;
  });
  if(!selected)return;
  const {file,stat,compressed}=selected;
  if(stat.size>maxBytes)throw Error("DSH 历史超过读取预算。");
  const handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
  try{
    const same=(s:typeof stat)=>s.dev===stat.dev&&s.ino===stat.ino&&s.size===stat.size&&s.mtimeMs===stat.mtimeMs&&s.ctimeMs===stat.ctimeMs;
    if(!same(await handle.stat())||await realpath(file)!==file)throw changed();
    const bytes=Buffer.alloc(stat.size);
    for(let offset=0;offset<bytes.length;){
      const {bytesRead}=await handle.read(bytes,offset,bytes.length-offset,offset);
      if(!bytesRead)throw changed();
      offset+=bytesRead;
    }
    const latest=await selectLog(directory);
    if(latest?.file!==file||!same(latest.stat)||!same(await handle.stat()))throw changed();
    const digest=createHash("sha256").update(JSON.stringify([file,stat.dev,stat.ino,stat.mtimeMs,stat.ctimeMs])).update(bytes).digest("hex");
    const content=compressed?await decompress(bytes):bytes;
    return {digest,content:new TextDecoder("utf-8",{fatal:true}).decode(content)};
  }finally{await handle.close();}
}

function text(content:unknown,input:boolean):string{
  if(typeof content==="string")return content;
  if(!Array.isArray(content))return "";
  return content.flatMap(block=>{
    if(input&&typeof block==="string")return [block];
    return typeof block?.text==="string"&&(["text","output_text"].includes(block.type)||input&&block.type==="input_text")?[block.text]:[];
  }).join("\n");
}

function project(row:any,line:number,calls:Map<string,string>):ExternalMessage|undefined{
  const data=row?.data,msg=data?.message;
  if(!data)return;
  const id="dsh-"+line+"-"+createHash("sha256").update(JSON.stringify(data.id??msg?.id??row.seq??line)).digest("hex");
  switch(row.type){
    case "user/message":
      if(data.source?.kind!==undefined&&data.source.kind!=="user")return;
      return {id,role:"user",text:text(data.content,true)};
    case "assistant/message":return {id,role:"assistant",text:text(msg?.content,false)};
    case "tool/call":{
      if(typeof data.callId!=="string"||!data.callId||typeof data.name!=="string"||!data.name)return;
      calls.set(data.callId,data.name);
      return {id,role:"tool",text:"",tool:{kind:"dynamic",name:data.name,status:"unknown",input:JSON.stringify(data.arguments)}};
    }
    case "tool/result":{
      if(typeof msg?.toolCallId!=="string"||!msg.toolCallId)return;
      const name=calls.get(msg.toolCallId)??msg.toolCallId;
      calls.delete(msg.toolCallId);
      return {id,role:"tool",text:text(msg.content,true),tool:{kind:"dynamic",name,status:msg.isError?"failed":"completed"}};
    }
  }
}

export async function readDshHistory(home:string,cwd:string,id:string,cursor?:string,recent=false):Promise<ExternalHistoryPage>{
  if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id))throw Error("DSH 会话标识无效。");
  const source=await snapshot(path.join(home,"sessions",dshBucket(cwd),id));
  if(!source){if(cursor)throw changed();return {messages:[],truncated:false};}
  return snapshotHistory(records(source.content,cwd,id),source.digest,cursor,recent);
}

function* records(content:string,cwd:string,id:string){
  const calls=new Map<string,string>();
  let header=false,line=0;
  for(const match of content.matchAll(/[^\r\n]+/g)){
    if(!match[0].trim())continue;
    if(++line>100000)throw Error("DSH 历史记录过多。");
    let row;
    try{row=JSON.parse(match[0]);}catch{throw Error(`DSH 历史第 ${line} 条记录损坏。`);}
    if(!header||row?.type==="session"){
      const version=row?.version??0;
      if(header||row?.type!=="session"||row.id!==id||row.cwd!==cwd||row.origin==="subagent"||row.delegationDepth>0||
          !Number.isSafeInteger(version)||version<0||version>4)throw Error("DSH 历史文件头与原会话、目录或支持的版本不符。");
      header=true;continue;
    }
    const item=project(row,line,calls);
    if(item)yield item;
  }
  if(!header)throw Error("DSH 历史缺少会话文件头。");
}
