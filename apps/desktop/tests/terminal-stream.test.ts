import test from "node:test";
import assert from "node:assert/strict";
import xterm from "@xterm/headless";
import {readTerminalContext} from "../src/renderer/terminal-renderer.ts";
import {TerminalStream} from "../src/renderer/terminal-stream.ts";
import type {SessionSnapshot} from "../src/agent-session-contract.ts";
import {replayTerminal,terminalReplayTail,ptyReplayLimit} from "../src/shared/terminal-replay.ts";
const initial:SessionSnapshot={session_id:"session-one",generation:1,state:"ready",client:"codex",messages:[],updated_at:"",terminal_connected:true,terminal_sequence:1,terminal_replay:"A"};
test("回放左端舍弃半个字符，按原始位置续接一次",async()=>{
  const tail="文".repeat(ptyReplayLimit-1),raw="𠮷"+tail;
  assert.equal(terminalReplayTail(raw),tail);
  assert.equal(terminalReplayTail("旧"+raw.slice(0,-1)),raw.slice(0,-1));
  const snapshot={...initial,terminal_output_end:raw.length,terminal_replay:terminalReplayTail(raw)};
  let resets=0,output="";
  const stream=new TerminalStream({read:async()=>snapshot,reset:async()=>{resets++;},write:data=>{output+=data;},error:error=>{throw error;}});
  await stream.sync();
  const next={...snapshot,terminal_sequence:2,terminal_output_end:raw.length+1,terminal_replay:terminalReplayTail(raw+"续")};
  stream.receive({type:"terminal_snapshot",snapshot:next});
  stream.receive({type:"terminal_snapshot",snapshot:next});
  assert.equal(output,"续");assert.equal(resets,1);assert(stream.acceptsInput);
});
test("终端复制上下文限制长度并保留最近的完整字符", async () => {
  const terminal = new xterm.Terminal({cols: 90, rows: 10, scrollback: 1000, allowProposedApi: true});
  try {
    assert.equal(readTerminalContext(terminal), "");
    await new Promise<void>(resolve => terminal.write("旧行\r\n" + "🌊".repeat(18_050) + "\r\n最新输出", resolve));
    const context = readTerminalContext(terminal);
    assert.match(context, /^［已省略较早的终端输出］\n\n🌊/u);
    assert.ok(context.length <= 36_000);
    assert.ok(context.endsWith("\n最新输出"));
    assert.doesNotMatch(context, /[\ud800-\udfff]/u);
  } finally {
    terminal.dispose();
  }
});
test("回放期间实时输出仅呈现一次，缺段回读原宿主，旧代次不能污染新屏幕",async()=>{
  let output="",reads=0,release=()=>{};const gate=new Promise<void>(resolve=>{release=resolve;});let snapshot={...initial};
  const stream=new TerminalStream({read:async()=>{reads++;return {...snapshot};},reset:async replay=>{output=replay;if(reads===1)await gate;},write:data=>{output+=data;},error:error=>{throw error;}});
  const syncing=stream.sync();await Promise.resolve();await Promise.resolve();
  stream.receive({type:"terminal",session_id:"session-one",generation:1,sequence:2,data:"B"});assert(!stream.acceptsInput);release();await syncing;assert.equal(output,"AB");assert(stream.acceptsInput);
  stream.receive({type:"terminal",session_id:"session-one",generation:1,sequence:2,data:"B"});assert.equal(output,"AB");
  snapshot={...initial,terminal_sequence:4,terminal_replay:"ABCD"};stream.receive({type:"terminal",session_id:"session-one",generation:1,sequence:4,data:"D"});await stream.sync();assert.equal(output,"ABCD");
  snapshot={...initial,generation:2,terminal_sequence:1,terminal_replay:"NEW"};await stream.sync();stream.receive({type:"terminal",session_id:"session-one",generation:1,sequence:100,data:"OLD"});assert.equal(output,"NEW");assert.equal(reads,3);
});
test("回读失败或元数据不完整时关闭输入，核对成功才恢复",async()=>{
  let snapshot={...initial};const inputStates:boolean[]=[];const stream=new TerminalStream({read:async()=>snapshot,reset:async()=>{},write:()=>{},error:()=>{},inputStatus:value=>inputStates.push(value)});
  await stream.sync();assert(stream.acceptsInput);assert.deepEqual(inputStates,[false,true]);snapshot={...initial,terminal_sequence:undefined};await assert.rejects(stream.sync(),/不完整/);assert(!stream.acceptsInput);assert.deepEqual(inputStates.slice(-2),[false,false]);snapshot={...initial};await stream.sync();assert(stream.acceptsInput);assert.deepEqual(inputStates.slice(-2),[false,true]);stream.dispose();assert.equal(inputStates.at(-1),false);
});
test("重连跳过旧代次和旧序号，保留读取期间的实时输出",async()=>{
  const snapshots=[initial,{...initial,generation:0,terminal_sequence:99},initial,{...initial,terminal_sequence:2,terminal_replay:"AB"}];
  const resets:string[]=[];let output="";
  const stream=new TerminalStream({read:async()=>snapshots.shift()!,reset:async text=>{resets.push(text);output=text;},write:text=>{output+=text;},error:error=>{throw error;}});
  await stream.sync();
  stream.receive({type:"terminal",session_id:"session-one",generation:1,sequence:2,data:"B"});
  const reconnect=stream.sync();
  stream.receive({type:"terminal",session_id:"session-one",generation:1,sequence:3,data:"C"});
  await reconnect;
  assert.deepEqual(resets,["A","AB"]);assert.equal(output,"ABC");assert(stream.acceptsInput);
  snapshots.push({...initial,session_id:"other",terminal_sequence:8});
  await assert.rejects(stream.sync(),/原会话/);assert(!stream.acceptsInput);assert.equal(output,"ABC");
  snapshots.push({...initial,terminal_sequence:3,terminal_replay:"ABC"});
  stream.receive({type:"terminal",session_id:"session-one",generation:1,sequence:4,data:"D"});
  assert(!stream.acceptsInput);await stream.sync();assert.equal(output,"ABCD");assert(stream.acceptsInput);
  stream.dispose();
});

test("没有新输出的断开和接续也重新核对输入权",async()=>{
  let snapshot=initial;
  const stream=new TerminalStream({read:async()=>snapshot,reset:async()=>{},write:()=>assert.fail(),error:error=>{throw error;}});
  await stream.sync();
  for(const connected of [false,true]){
    snapshot={...initial,terminal_connected:connected};
    stream.receive({type:"terminal_snapshot",snapshot});
    assert(!stream.acceptsInput);await stream.sync();assert.equal(stream.acceptsInput,connected);
  }
  stream.dispose();
});

test("同步期间同序号连接变更以变更后的宿主重读为准",async()=>{
  for(const connected of [true,false]){
    let reads=0;
    const snapshot={...initial,terminal_connected:connected};
    const stream=new TerminalStream({read:async()=>{
      reads++;
      if(reads===2){
        stream.receive({type:"terminal_snapshot",snapshot:{...snapshot,terminal_connected:!connected}});
        stream.receive({type:"terminal_snapshot",snapshot});
      }
      return snapshot;
    },reset:async()=>{},write:()=>assert.fail(),error:error=>{throw error;}});
    await stream.sync();await stream.sync();
    assert.equal(reads,3);assert.equal(stream.acceptsInput,connected);
    stream.dispose();
  }
});

test("旧页面关闭后迟到回放不再写入已释放终端",async()=>{
  let release:(value:SessionSnapshot)=>void=()=>{},resets=0;
  const pending=new Promise<SessionSnapshot>(resolve=>{release=resolve;}),stream=new TerminalStream({read:()=>pending,reset:async()=>{resets++;},write:()=>{throw Error("旧页面不应收到输出");},error:()=>{}});
  const syncing=stream.sync();stream.dispose();release(initial);await syncing;
  stream.receive({type:"terminal",session_id:"session-one",generation:1,sequence:2,data:"late"});assert.equal(resets,0);assert(!stream.acceptsInput);
});

test("Bot合并轮询的完整快照不把连续输入当成缺段，原字节只追加一次",async()=>{
  let output="",reads=0,accepted="";const states:boolean[]=[];
  const stream=new TerminalStream({read:async()=>{reads++;return {...initial};},reset:async replay=>{output=replay;},write:data=>{output+=data;},error:error=>{throw error;},inputStatus:ready=>states.push(ready)});
  await stream.sync();let snapshot={...initial};
  for(const character of "LEFT-FIXED"){
    assert(stream.acceptsInput);accepted+=character;
    snapshot={...snapshot,terminal_sequence:snapshot.terminal_sequence!+2,terminal_replay:snapshot.terminal_replay+character};
    stream.receive({type:"terminal_snapshot",snapshot});
  }
  assert.equal(accepted,"LEFT-FIXED");assert.equal(output,"ALEFT-FIXED");assert.equal(reads,1);assert.deepEqual(states,[false,true]);
  stream.receive({type:"terminal_snapshot",snapshot});stream.receive({type:"terminal_snapshot",snapshot:initial});
  stream.receive({type:"terminal_snapshot",snapshot:{...snapshot,generation:0,terminal_sequence:100,terminal_replay:"OLD"}});
  stream.receive({type:"terminal_snapshot",snapshot:{...snapshot,session_id:"other",terminal_replay:"OTHER"}});
  assert.equal(output,"ALEFT-FIXED");assert(stream.acceptsInput);stream.dispose();
});

test("轮询快照与推送共用原字节游标，内容改写仍关闭输入并回读原宿主",async()=>{
  let output="",reads=0,release=()=>{};const gate=new Promise<void>(resolve=>{release=resolve;});
  const stream=new TerminalStream({read:async()=>{reads++;if(reads>1)await gate;return reads>1?{...initial,terminal_sequence:8,terminal_replay:"VERIFIED"}:initial;},reset:async replay=>{output=replay;},write:data=>{output+=data;},error:error=>{throw error;}});
  await stream.sync();stream.receive({type:"terminal",session_id:initial.session_id!,generation:1,sequence:2,data:"B"});
  stream.receive({type:"terminal_snapshot",snapshot:{...initial,terminal_sequence:4,terminal_replay:"ABCD"}});assert.equal(output,"ABCD");assert(stream.acceptsInput);
  stream.receive({type:"terminal_snapshot",snapshot:{...initial,terminal_sequence:5,terminal_replay:"CHANGED"}});assert(!stream.acceptsInput);
  release();await stream.sync();assert.equal(reads,2);assert.equal(output,"VERIFIED");assert(stream.acceptsInput);stream.dispose();
});

test("尺寸边界按原输出偏移恢复，等待每段解析后才调整尺寸",async()=>{
  const actions:string[]=[];
  let finish=()=>{};
  const parsed=new Promise<void>(resolve=>{finish=resolve;});
  const terminal={resize:(cols:number,rows:number)=>{actions.push(`${cols}x${rows}`);},write:async(text:string)=>{actions.push(text);if(text==="甲🙂")await parsed;}};
  const replay=replayTerminal("甲🙂乙",[{offset:0,cols:100,rows:30},{offset:3,cols:80,rows:24},{offset:4,cols:90,rows:24}],terminal);
  assert.deepEqual(actions,["100x30","甲🙂"]);
  finish();
  await replay;
  assert.deepEqual(actions,["100x30","甲🙂","80x24","乙","90x24"]);
  actions.length=0;
  await assert.rejects(replayTerminal("甲🙂乙",[{offset:0,cols:100,rows:30},{offset:5,cols:80,rows:24}],terminal),/尺寸记录/);
  assert.deepEqual(actions,[]);
});

test("确认等待中的输出已经解析后才恢复输入",async()=>{
  const callbacks:Array<()=>void>=[];
  const written:string[]=[];
  const stream=new TerminalStream({read:async()=>initial,reset:async()=>{},write:data=>{written.push(data);},flush:()=>new Promise<void>(resolve=>callbacks.push(resolve)),error:error=>{throw error;}});
  const syncing=stream.sync();
  stream.receive({type:"terminal",session_id:initial.session_id!,generation:1,sequence:2,data:"B"});
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(written,["B"]);assert(!stream.acceptsInput);
  stream.receive({type:"terminal",session_id:initial.session_id!,generation:1,sequence:3,data:"C"});
  callbacks.shift()!();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(written,["B","C"]);assert(!stream.acceptsInput);
  callbacks.shift()!();
  await syncing;assert(stream.acceptsInput);
});

test("轮询保留窗口前移后按绝对位置续接，重叠不符时查原宿主",async()=>{
  let snapshot={...initial,terminal_replay:"AAB",terminal_output_end:100};
  let resets=0,output="";
  const stream=new TerminalStream({read:async()=>snapshot,reset:async text=>{resets++;output=text;},write:data=>{output+=data;},error:error=>{throw error;}});
  await stream.sync();
  snapshot={...snapshot,terminal_replay:"ABC",terminal_output_end:101,terminal_sequence:3};
  stream.receive({type:"terminal_snapshot",snapshot});
  assert.equal(output,"AABC");assert.equal(resets,1);assert(stream.acceptsInput);
  snapshot={...snapshot,terminal_replay:"AXD",terminal_output_end:102,terminal_sequence:4};
  stream.receive({type:"terminal_snapshot",snapshot});
  assert(!stream.acceptsInput);
  await stream.sync();
  assert.equal(output,"AXD");assert.equal(resets,2);
  snapshot={...snapshot,terminal_replay:"Z",terminal_output_end:107,terminal_sequence:7};
  stream.receive({type:"terminal_snapshot",snapshot});
  await stream.sync();
  assert.equal(output,"Z");assert.equal(resets,3);
});

test("检查点读取期间到达同序号短尾部时保留恢复结果",async()=>{
  const full={...initial,terminal_replay:"ABCDEF",terminal_output_end:10};
  let reads=0;
  let release=()=>{};
  const stream=new TerminalStream({
    read:async()=>{reads++;return full;},
    reset:()=>new Promise<void>(resolve=>{release=resolve;}),
    write:()=>assert.fail("同一序号没有新增输出"),
    error:error=>{throw error;},
  });
  const settled=stream.sync();
  await new Promise(resolve=>setImmediate(resolve));
  stream.receive({type:"terminal_snapshot",snapshot:{...full,terminal_replay:"EF"}});
  release();
  await settled;
  assert.equal(reads,1);
  assert(stream.acceptsInput);
});

for (const transport of ["push", "poll"]) {
  test("清屏后从原检查点恢复：" + transport, async () => {
    let snapshot = {...initial, terminal_output_end: 1};
    let output = "";
    const stream = new TerminalStream({
      read: async () => snapshot,
      reset: async text => { output = text; },
      write: data => { output += data; },
      error: error => { throw error; },
    });
    await stream.sync();
    snapshot = {...snapshot, terminal_sequence: 3, terminal_clear_sequence: 2, terminal_output_end: 2, terminal_replay: "B"};
    stream.receive(transport === "push"
      ? {type: "terminal", session_id: "session-one", generation: 1, sequence: 2, data: "", cleared: true}
      : {type: "terminal_snapshot", snapshot});
    stream.receive({type: "terminal", session_id: "session-one", generation: 1, sequence: 4, data: "C"});
    assert(!stream.acceptsInput);
    await stream.sync();
    assert.equal(output, "BC");
    assert(stream.acceptsInput);
    stream.dispose();
  });
}
test("首读失败后新输出触发一次同步，销毁后停止",async()=>{
  let reads=0,output="";
  const stream=new TerminalStream({read:async()=>{if(++reads===1)throw Error("断开");return initial;},reset:async text=>{output=text;},write:data=>{output+=data;},error:error=>{throw error;}});
  await assert.rejects(stream.sync(),/断开/);assert(!stream.acceptsInput);
  const event={type:"terminal" as const,session_id:initial.session_id,generation:1,sequence:2,data:"B"};
  stream.receive(event);stream.receive(event);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(output,"AB");assert(stream.acceptsInput);
  stream.dispose();stream.receive({...event,sequence:4});assert.equal(reads,2);
});
