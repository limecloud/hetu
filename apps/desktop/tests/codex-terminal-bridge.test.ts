import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import WebSocket, { WebSocketServer } from "ws";
import { CodexTerminalBridge,passiveTerminalMessage } from "../src/main/agent/codex-terminal-bridge.ts";

test("原turn在同一TUI连接内更新工具订阅，内部响应不回传或死锁，也不重复发送",async()=>{
 const server=http.createServer(),upstream=new WebSocketServer({server}),received:string[]=[],downstream:any[]=[];
 await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
 upstream.on("connection",peer=>peer.on("message",raw=>{const value=JSON.parse(raw.toString());received.push(value.method);peer.send(JSON.stringify({id:value.id,result:value.method==="thread/unsubscribe"?{status:"unsubscribed"}:value.method==="thread/resume"?{thread:{id:"original"}}:{turn:{id:"once"}}}));}));
 const bridge=new CodexTerminalBridge();let changed=false;
 await bridge.open({endpoint:"ws://127.0.0.1:"+(server.address() as {port:number}).port,check:async message=>{if(message.method==="turn/start"){await bridge.reconfigure("original",async()=>{received.push("apply-fixed-tools");changed=true;return {threadId:"original",config:{"mcp_servers.fixed.url":"http://127.0.0.1:1"}};});}},thread:async()=>{},list:value=>value});
 const peer=new WebSocket(bridge.endpoint.startsWith("unix://")?"ws+unix://"+bridge.endpoint.slice(7)+":/":bridge.endpoint,{...(bridge.token?{headers:{Authorization:"Bearer "+bridge.token}}:{})});
 let next=0;const pending=new Map<number,(value:any)=>void>();peer.on("message",raw=>{const value=JSON.parse(raw.toString());downstream.push(value);pending.get(value.id)?.(value);pending.delete(value.id);});
 const request=(method:string)=>new Promise<any>((resolve,reject)=>{const id=++next,timer=setTimeout(()=>reject(Error("工具订阅更新没有完成")),2000);pending.set(id,value=>{clearTimeout(timer);resolve(value);});peer.send(JSON.stringify({id,method,params:{threadId:"original"}}));});
 try{await new Promise<void>((resolve,reject)=>{peer.once("open",resolve);peer.once("error",reject);});await request("thread/resume");const turn=await request("turn/start");assert.equal(turn.result.turn.id,"once");assert.equal(changed,true);assert.deepEqual(received,["thread/resume","thread/unsubscribe","apply-fixed-tools","thread/resume","turn/start"]);assert.equal(downstream.length,2);assert.equal(peer.readyState,WebSocket.OPEN);}
 finally{peer.terminate();await bridge.close();for(const client of upstream.clients)client.terminate();upstream.close();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

test("终端退订拒绝时不应用新工具、不转发原turn，并保持原客户端连接",async()=>{
 const server=http.createServer(),upstream=new WebSocketServer({server}),received:string[]=[];await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
 upstream.on("connection",peer=>peer.on("message",raw=>{const message=JSON.parse(raw.toString());received.push(message.method);peer.send(JSON.stringify({id:message.id,...(message.method==="thread/unsubscribe"?{error:{code:-32000,message:"拒绝更新"}}:{result:{thread:{id:"original"}}})}));}));
 const bridge=new CodexTerminalBridge();let applied=false;await bridge.open({endpoint:"ws://127.0.0.1:"+(server.address() as {port:number}).port,check:async message=>{if(message.method==="turn/start")await bridge.reconfigure("original",async()=>{applied=true;return {threadId:"original"};});},thread:async()=>{},list:value=>value});
 const peer=new WebSocket(bridge.endpoint.startsWith("unix://")?"ws+unix://"+bridge.endpoint.slice(7)+":/":bridge.endpoint,{...(bridge.token?{headers:{Authorization:"Bearer "+bridge.token}}:{})});let id=0;
 const request=(method:string)=>new Promise<any>(resolve=>{const current=++id;const read=(raw:WebSocket.RawData)=>{const value=JSON.parse(raw.toString());if(value.id===current){peer.off("message",read);resolve(value);}};peer.on("message",read);peer.send(JSON.stringify({id:current,method,params:{threadId:"original"}}));});
 try{await new Promise<void>((resolve,reject)=>{peer.once("open",resolve);peer.once("error",reject);});await request("thread/resume");assert.match((await request("turn/start")).error.message,/更新未完成/);assert.equal(applied,false);assert.equal(peer.readyState,WebSocket.OPEN);assert.deepEqual(received,["thread/resume","thread/unsubscribe"]);}
 finally{peer.terminate();await bridge.close();for(const client of upstream.clients)client.terminate();upstream.close();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

test("原生TUI透传精确线程，归属持久化后才答复，外部线程在请求前拒绝",async()=>{
 const server=http.createServer(),upstream=new WebSocketServer({server}),received:string[]=[];
 await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
 upstream.on("connection",peer=>peer.on("message",raw=>{
  const message=JSON.parse(raw.toString());received.push(message.method);
  const result=message.method==="thread/list"?{data:[{id:"owned"},{id:"foreign"}],nextCursor:"next"}:message.method==="thread/start"?{thread:{id:"new-owned"}}:message.method==="thread/resume"?{thread:{id:message.params.threadId}}:{turn:{id:"turn"}};
  peer.send(JSON.stringify({id:message.id,result}));
 }));
 const bridge=new CodexTerminalBridge();let thread="owned";let persisted=false;let owns=true;
 await bridge.open({endpoint:"ws://127.0.0.1:"+(server.address() as {port:number}).port,
  check:message=>{if(!owns&&!passiveTerminalMessage(message))throw new Error("终端仅可观察");if(message.method==="thread/resume"&&message.params.threadId!=="owned")throw new Error("线程不属于当前作品");},
  thread:async value=>{await new Promise(resolve=>setTimeout(resolve,25));thread=value.id;persisted=true;},
  list:result=>({...result,data:result.data.filter((value:any)=>value.id==="owned")}),
 });
 const peer=new WebSocket(bridge.endpoint.startsWith("unix://")?"ws+unix://"+bridge.endpoint.slice(7)+":/":bridge.endpoint,{...(bridge.token?{headers:{Authorization:"Bearer "+bridge.token}}:{})});
 let id=0;const replies=new Map<number,(value:any)=>void>();
 peer.on("message",raw=>{const value=JSON.parse(raw.toString());replies.get(value.id)?.(value);replies.delete(value.id);});
 const request=(method:string,params={})=>new Promise<any>(resolve=>{const key=++id;replies.set(key,resolve);peer.send(JSON.stringify({id:key,method,params}));});
 try {
  await new Promise<void>((resolve,reject)=>{peer.once("open",resolve);peer.once("error",reject);});
  const blocked=await request("thread/resume",{threadId:"foreign"});assert.match(blocked.error.message,/不属于/);assert.equal(received.length,0);
  const list=await request("thread/list");assert.deepEqual(list.result,{data:[{id:"owned"}],nextCursor:"next"});
  const started=await request("thread/start");await bridge.ready();assert.equal(started.result.thread.id,"new-owned");assert.equal(thread,"new-owned");assert.equal(persisted,true);
  const turn=await request("turn/start",{threadId:"new-owned"});assert.equal(turn.result.turn.id,"turn");
  owns=false;const count=received.length;
  assert.match((await request("turn/start",{threadId:"new-owned"})).error.message,/仅可观察/);
  assert.match((await request("thread/start")).error.message,/仅可观察/);
  peer.send(JSON.stringify({id:900,result:{decision:"accept"}}));
  await request("thread/read",{threadId:"owned"});
  assert.deepEqual(received.slice(count),["thread/read"]);
 }finally{peer.terminate();await bridge.close();for(const client of upstream.clients)client.terminate();upstream.close();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});

for(const failure of ["rejected","disconnected","ownership"] as const){
 test("原生TUI恢复失败立即结束就绪等待："+failure,async()=>{
  const server=http.createServer(),upstream=new WebSocketServer({server});
  await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
  upstream.on("connection",peer=>peer.on("message",raw=>{
   const message=JSON.parse(raw.toString());
   if(failure==="disconnected"){peer.close();return;}
   peer.send(JSON.stringify({id:message.id,...(failure==="rejected"?{error:{code:-32000,message:"原线程暂不可恢复"}}:{result:{thread:{id:"foreign"}}})}));
  }));
  const bridge=new CodexTerminalBridge();
  await bridge.open({endpoint:"ws://127.0.0.1:"+(server.address() as {port:number}).port,check:()=>{},thread:async()=>{throw Error("恢复线程不属于当前作品");},list:result=>result});
  const peer=new WebSocket(bridge.endpoint.startsWith("unix://")?"ws+unix://"+bridge.endpoint.slice(7)+":/":bridge.endpoint,{...(bridge.token?{headers:{Authorization:"Bearer "+bridge.token}}:{})});
  try{
   await new Promise<void>((resolve,reject)=>{peer.once("open",resolve);peer.once("error",reject);});
   const waiting=bridge.ready();
   const rejected=assert.rejects(waiting,failure==="rejected"?/原线程暂不可恢复/:failure==="ownership"?/恢复线程不属于当前作品/:/终端连接已断开/);
   peer.send(JSON.stringify({id:1,method:"thread/resume",params:{threadId:"owned"}}));
   await rejected;
  }finally{peer.terminate();await bridge.close();for(const client of upstream.clients)client.terminate();upstream.close();await new Promise<void>(resolve=>server.close(()=>resolve()));}
 });
}

test("终端尚未接入时关闭协议桥会结束原就绪等待",async()=>{
 const bridge=new CodexTerminalBridge();
 await bridge.open({endpoint:"ws://127.0.0.1:1",check:()=>{},thread:async()=>{},list:result=>result});
 const waiting=assert.rejects(bridge.ready(),/终端连接已关闭/);
 await bridge.close();await waiting;
});
