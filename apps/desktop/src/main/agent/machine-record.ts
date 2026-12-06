import type {FileHandle} from "node:fs/promises";

/** 已打开的快照允许在原子替换后失去目录链接；校验与有界读取始终使用同一文件。 */
export async function readMachineRecord(file:FileHandle,budget:number):Promise<any>{
 const metadata=await file.stat();
 if(!metadata.isFile()||metadata.nlink>1||metadata.size>budget)throw Error("机器恢复记录不是有界普通文件。");
 const bytes=Buffer.alloc(metadata.size+1);let length=0;
 while(length<bytes.length){
  const {bytesRead}=await file.read(bytes,length,bytes.length-length,length);
  if(!bytesRead)break;
  length+=bytesRead;
 }
 if(length>metadata.size)throw Error("机器恢复记录读取期间发生变化，请重新读取原记录。");
 return JSON.parse(bytes.subarray(0,length).toString("utf8"));
}
