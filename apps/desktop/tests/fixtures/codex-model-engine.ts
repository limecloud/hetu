import {readFile,writeFile,symlink} from "node:fs/promises";
import path from "node:path";

/** GUI与真实PTY共享同一公开协议夹具；不访问网络或调用模型。 */
export async function prepareCodexModelEngine(folder:string,node=process.execPath){
 const wire=path.join(folder,"wire.jsonl"),control=path.join(folder,"control.json"),engine=path.join(folder,"codex-engine.mjs"),binary=path.join(folder,"codex");
 await writeFile(wire,"");await writeFile(control,"{}\n");
 await symlink(path.resolve(import.meta.dirname,"../../../../node_modules"),path.join(folder,"node_modules"));
 let source=await readFile(path.join(import.meta.dirname,"codex-service-engine.mjs"),"utf8");
 source=source.replace('import {WebSocketServer} from "ws";','import WebSocket,{WebSocketServer} from "ws";')
  .replace('let thread="thread-service-fixture";', 'let thread="thread-model-"+process.pid;');
 const client=String.raw`if(args[0]==="resume"){
  const endpoint=args[args.indexOf("--remote")+1],original=args[args.indexOf("--remote")+2],peer=new WebSocket("ws+unix://"+endpoint.slice(7)+":/");
  const drawCrewPrompt=(draft="",complete=true,columns=read().crew_prompt_columns)=>{
    const divider=columns?"─".repeat(columns):"";
    const footer = read().crew_prompt_warning ? "? for shortcuts     ⚠ 2 warnings · f2 to view" : "? for shortcuts";
    process.stdout.write("\x1b[?1049h\x1b[?2026h\x1b[?25l\x1b[H\x1b[2J"+(read().crew_terminal_output?"\x1b[32m"+read().crew_terminal_output+"\x1b[0m":"")+"\x1b[7;1H"+divider+"\x1b[8;1H\x1b[1m›\x1b[0m "+
      (draft||"\x1b[2mAsk Codex to do anything\x1b[0m")+"\x1b[9;1H"+divider+"\x1b[10;3H"+footer+"\x1b[8;"+(draft?draft.length+3:3)+"H\x1b[?25h"+
      (complete?"\x1b[?2026l\x1b]7501;state=idle:app=codex\x07":""));
  };
  peer.on("open",()=>peer.send(JSON.stringify({id:1,method:"initialize",params:{clientInfo:{name:"model-terminal-fixture",version:"1"}}})));
  peer.on("message",raw=>{const message=JSON.parse(raw.toString());if(message.id===1)peer.send(JSON.stringify({id:2,method:"thread/resume",params:{threadId:original}}));else if(message.id===2){
    if(read().crew_prompt_frame)drawCrewPrompt();
    else process.stdout.write("FIXED-CODEX-PTY\r\n\u001b]7501;state=idle:app=codex\u0007");
  }});
  process.stdin.setRawMode?.(true);process.stdin.on("data",data=>{
    const input=data.toString();
    appendFileSync(wire,JSON.stringify({kind:"native-input",thread:original,data:input})+"\n");
    if (/^(?:\x1b\[\??\d+;[0-4]\$y)+$/.test(input)) return;
    if(input==="\x1e"&&read().crew_terminal_submit)peer.send(JSON.stringify({id:3,method:"turn/start",params:{threadId:original,input:[{type:"text",text:"原终端作者输入"}]}}));
    else if(read().crew_prompt_frame) {
      if(input==="\x15"&&read().crew_finish_prompt_frame)process.stdout.write("\x1b[?2026l\x1b]7501;state=idle:app=codex\x07");
      else if(input==="\x15")drawCrewPrompt();
      else if(input==="\x1b"&&read().crew_prompt_warning)drawCrewPrompt();
      else if(input==="\x1f")drawCrewPrompt("",false);
      else drawCrewPrompt(input);
    }
    else if(input==="\x1c")process.stdout.write("\x1b]7501;app=codex:kind=question:state=blocked:progress=12:msg=V2FpdGluZw==\x07\x1b]7;file:///tmp/bot%20context\x07");
    else if(input==="\x1d")process.stdout.write("\x1b[?7l"+"x".repeat(1_010_000)+"\x1b[?7h\x1b[2J\x1b[H旧普通屏\x1b[?1049h\x1b[H原备用屏\x1b[2;");
    else process.stdout.write(data);
  });
  peer.on("close",()=>process.exit(0));peer.on("error",()=>process.exit(1));
 }else `;
 source=source.replace('if(args.includes("--listen")){',client+'if(args.includes("--listen")){');
 await writeFile(engine,source);const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
 await writeFile(binary,"#!/bin/sh\nexec "+[node,engine,folder].map(quote).join(" ")+" \"$@\"\n",{mode:0o700});
 return {wire,binary};
}
