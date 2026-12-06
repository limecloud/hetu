import test from "node:test";
import assert from "node:assert/strict";
import {sessionTranscript,transcriptToolRuns,toolDuration,shouldSendKey,withCrewMessages} from "../src/session-transcript.ts";
import type {SessionSnapshot,AgentTool} from "../src/agent-session-contract.ts";
import {crewMessageAttempt,type CrewMessage} from "../src/shared/crew.ts";
import {terminalContinuationOptions} from "../src/renderer/terminal-renderer.ts";

test("终端接续优先使用已同步的原生消息并保留有界输出选项", () => {
 const snapshot:SessionSnapshot={client:"codex",state:"ready",updated_at:"",thread_id:"native-1",messages:[
  {role:"assistant",text:"已完成核对",turn_id:"turn-1",sequence:2,at:""},
  {role:"user",text:"核对目录",turn_id:"turn-1",delivery:"accepted",sequence:1,at:""},
  {role:"user",text:"未送达草稿",turn_id:"turn-2",delivery:"unknown",at:""},
  {role:"system",text:"内部信息",turn_id:"turn-2",at:""},
 ]};
 const options=terminalContinuationOptions(snapshot,"早期输出"+"🙂".repeat(6000)+"\n结果\x1b");
 assert.deepEqual(options.map(option=>option.label),["已同步的会话消息","最近的终端输出"]);
 assert.match(options[0].draft,/核对目录[\s\S]*已完成核对/);
 assert.doesNotMatch(options[0].draft,/未送达草稿|内部信息/);
 assert.match(options[1].draft,/已省略较早的内容[\s\S]*结果$/);
 assert.doesNotMatch(options[1].draft,/早期输出|\x1b|[\uD800-\uDFFF]/u);
 assert.deepEqual(terminalContinuationOptions({...snapshot,thread_id:undefined},""),[]);
});

test("Crew 原回执不会被缺少尝试或落后的会话快照降级", () => {
 const report: CrewMessage = {
  id: "crew-report-" + "a".repeat(64), at: "2026-12-03T00:00:00.000Z",
  operation_key: "crew-original", title: "审阅", sender: {session_id: "worker", thread_id: "thread", generation: 1},
  text: "已核对", kind: "report", outcome: "succeeded", delivery: "checking",
 };
 const view = (receipt: CrewMessage, attempt?: "unknown" | "accepted") => withCrewMessages(
  transcriptToolRuns(sessionTranscript({messages: attempt ? [{
   id: crewMessageAttempt(report.id), at: report.at, role: "user", text: report.text, delivery: attempt,
  }] : []})), [receipt],
 );
 assert.deepEqual(view(report), [{kind: "crew", key: report.id, crew: report}]);
 const accepted = {...report, delivery: "accepted" as const};
 assert.deepEqual(view(report, "accepted"), [{kind: "crew", key: report.id, crew: accepted}]);
 assert.deepEqual(view(accepted, "unknown"), [{kind: "crew", key: report.id, crew: accepted}]);
});

test("消息和工具按实际事件顺序混排，流式追加保持原键",()=>{
 const snapshot:SessionSnapshot={client:"codex",state:"running",updated_at:"",messages:[{id:"user",role:"user",text:"读稿",at:"",sequence:1},{item_id:"reply",role:"assistant",text:"正文",at:"",sequence:3}],tools:[{id:"read",turn_id:"turn",kind:"mcpToolCall",title:"读取",state:"running",sequence:2}]};
 const before=sessionTranscript(snapshot);assert.deepEqual(before.map(item=>item.key),["message:user","tool:read","message:reply"]);
 snapshot.messages[1].text+="增量";snapshot.tools![0].state="completed";
 assert.deepEqual(sessionTranscript(snapshot).map(item=>item.key),before.map(item=>item.key));
 assert.equal(sessionTranscript(snapshot)[1].kind,"tool");
});
test("旧会话无序号的消息仍有独立稳定键，同文消息不会合并",()=>{
 const snapshot={messages:[{role:"user" as const,text:"同文",at:"old"},{role:"user" as const,text:"同文",at:"old"}]};
 const entries=sessionTranscript(snapshot);assert.equal(new Set(entries.map(entry=>entry.key)).size,2);
 assert.deepEqual(entries.map(entry=>entry.kind),["message","message"]);
});
test("连续工具只在同轮次分组，正文、系统消息与未知轮次保留边界",()=>{
 const tools:AgentTool[]=Array.from({length:8},(_,index)=>({id:"tool-"+index,turn_id:index<4?"one":"two",kind:"mcpToolCall",title:"实际调用",state:index===3?"failed":"completed",sequence:index+1}));
 const rows=transcriptToolRuns(sessionTranscript({messages:[{id:"prose",role:"assistant",text:"检查依据。",at:"",sequence:2.5,turn_id:"one"},{id:"system",role:"system",text:"原状态",at:"",sequence:7.5,turn_id:"two"}],tools}));
 assert.deepEqual(rows.map(row=>row.kind==="tool_run"?row.tools.map(tool=>tool.id):row.message.id),[["tool-0","tool-1"],"prose",["tool-2","tool-3"],["tool-4","tool-5","tool-6"],"system",["tool-7"]]);
 assert.equal(rows.flatMap(row=>row.kind==="tool_run"?row.tools:[]).length,8);assert.equal(tools[3].state,"failed");
 const before=transcriptToolRuns(sessionTranscript({messages:[],tools:tools.slice(0,2)}));
 const after=transcriptToolRuns(sessionTranscript({messages:[],tools:tools.slice(0,3)}));assert.equal(before[0].key,after[0].key);
 const legacy=transcriptToolRuns(sessionTranscript({messages:[],tools:tools.slice(0,2).map(tool=>({...tool,turn_id:undefined as unknown as string}))}));assert.equal(legacy.length,2);
});
test("耗时只消费有效原生时长或真实起止，不为历史缺项编造",()=>{
 const tool:AgentTool={id:"tool",turn_id:"turn",kind:"commandExecution",title:"检查",state:"completed"};
 assert.equal(toolDuration(tool),undefined);assert.equal(toolDuration({...tool,duration_ms:1234}),"1.2 s");assert.equal(toolDuration({...tool,duration_ms:-1}),undefined);
 assert.equal(toolDuration({...tool,started_at:"2026-11-24T00:00:00.000Z",completed_at:"2026-11-24T00:00:00.450Z"}),"450 ms");
});
test("Enter偏好与换行、组合输入、长按互不混淆",()=>{
 const event={key:"Enter",shiftKey:false,metaKey:false,ctrlKey:false,altKey:false,repeat:false,isComposing:false};
 assert.equal(shouldSendKey(event,true),true);assert.equal(shouldSendKey(event,false),false);assert.equal(shouldSendKey({...event,metaKey:true},false),true);
 for(const patch of [{shiftKey:true},{isComposing:true},{repeat:true},{altKey:true},{key:"Escape"}])assert.equal(shouldSendKey({...event,...patch},true),false);
});
