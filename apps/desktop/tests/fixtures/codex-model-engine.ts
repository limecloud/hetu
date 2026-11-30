import {readFile,writeFile,symlink} from "node:fs/promises";
import path from "node:path";

/** GUI与真实PTY共享同一公开协议夹具；不访问网络或调用模型。 */
export async function prepareCodexModelEngine(folder:string,node=process.execPath){
 const wire=path.join(folder,"wire.jsonl"),control=path.join(folder,"control.json"),engine=path.join(folder,"codex-engine.mjs"),binary=path.join(folder,"codex");
 await writeFile(wire,"");await writeFile(control,"{}\n");
 await symlink(path.resolve(import.meta.dirname,"../../../../node_modules"),path.join(folder,"node_modules"));
 let source=await readFile(path.join(import.meta.dirname,"codex-service-engine.mjs"),"utf8");
 source=source.replace('import {WebSocketServer} from "ws";','import WebSocket,{WebSocketServer} from "ws";')
  .replace(',thread="thread-service-fixture";', ';let thread="thread-model-"+process.pid;')
  .replace('const id=message.params.threadId??thread;', 'if(message.params.threadId)thread=message.params.threadId;const id=message.params.threadId??thread;');
 const client=String.raw`if(args[0]==="resume"){
  const endpoint=args[args.indexOf("--remote")+1],original=args[args.indexOf("--remote")+2],peer=new WebSocket("ws+unix://"+endpoint.slice(7)+":/");
  peer.on("open",()=>peer.send(JSON.stringify({id:1,method:"initialize",params:{clientInfo:{name:"model-terminal-fixture",version:"1"}}})));
  peer.on("message",raw=>{const message=JSON.parse(raw.toString());if(message.id===1)peer.send(JSON.stringify({id:2,method:"thread/resume",params:{threadId:original}}));else if(message.id===2){process.stdout.write("FIXED-CODEX-PTY\r\n\u001b]7501;state=idle:app=codex\u0007");}});
  process.stdin.setRawMode?.(true);process.stdin.on("data",data=>{appendFileSync(wire,JSON.stringify({kind:"native-input",thread:original,data:data.toString()})+"\n");process.stdout.write(data);});
  peer.on("close",()=>process.exit(0));peer.on("error",()=>process.exit(1));
 }else `;
 source=source.replace('if(args.includes("--listen")){',client+'if(args.includes("--listen")){');
 await writeFile(engine,source);const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
 await writeFile(binary,"#!/bin/sh\nexec "+[node,engine,folder].map(quote).join(" ")+" \"$@\"\n",{mode:0o700});
 return {wire,binary};
}
