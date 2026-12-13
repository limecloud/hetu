import test from "node:test";
import assert from "node:assert/strict";
import {sessionTranscript,transcriptToolRuns,toolDuration,toolRowTitle,shouldSendKey,withCrewMessages} from "../src/session-transcript.ts";
import type {SessionSnapshot,AgentTool} from "../src/agent-session-contract.ts";
import {crewMessageAttempt,type CrewMessage} from "../src/shared/crew.ts";
import {terminalContinuationOptions} from "../src/renderer/terminal-renderer.ts";
import {toolDiff,changedWords} from "../src/renderer/tool-diff.ts";
import {AcpSessionProjection} from "../src/main/agent/acp-session-projection.ts";
import {clipSessionText} from "../src/shared/external-message.ts";
import {toolOutput} from "../src/main/agent/tool-output.ts";

test("任务与计划摘要识别序列化步骤、当前项和真实执行状态",()=>{
 const row=(title:string,input:unknown,state:AgentTool["state"]="completed")=>toolRowTitle({id:"a",turn_id:"t",kind:"dynamic",title,input:JSON.stringify(input),state});
 const steps=[{title:"构思",status:"done"},{title:"校对",status:"pending"},{title:"分场",status:"in_progress"}];
 assert.equal(row("update_steps",{steps}),"已更新计划 分场");
 assert.equal(row("update_steps",{steps:JSON.stringify(steps)},"running"),"正在更新计划 分场");
 assert.equal(row("update_steps",{steps:steps.slice(0,2)},"failed"),"更新计划 校对");
 assert.equal(row("update_steps",{steps:steps.slice(0,1)}),"已更新计划");
 assert.equal(row("update_steps",{steps:"["}),"update_steps");
 assert.equal(row("manage_task",{TaskId:"a\\b/task-1/"}),"任务 task-1");
 assert.equal(row("manage_task",{Action:"list"}),"任务 list");
 assert.equal(row("schedule",{Prompt:"校对\n全稿"},"unknown"),"预约 校对 全稿");
 assert.equal(row("schedule",{Prompt:"甲".repeat(98)+"𠮷乙"}),"已预约 "+"甲".repeat(98)+"…");
 assert.equal(row("schedule_other",{Prompt:"原样"}),"schedule_other");
});

test("文件工具保留原参数，按顺序预览拟议修改并限制总行数",()=>{
 const tool=(title:string,input:unknown):AgentTool=>({id:"a",turn_id:"t",kind:"file_change",title,input:JSON.stringify(input),state:"failed"});
 assert.equal(toolRowTitle(tool("view_file",{AbsolutePath:"章节.md"})),"读取 章节.md");
 const edit=tool("edit_file",{path:"稿.md",Path:"旧.md",Edits:[{Target:"甲",Replacement:"乙"},{old_string:"丙",Target:"错",Replacement:"丁"}]});
 assert.deepEqual(toolDiff(edit),[{path:"稿.md",proposed:true,lines:["@@ 片段 1 @@","-甲","+乙","@@ 片段 2 @@","-丙","+丁"]}]);
 assert.equal(toolDiff({...edit,diffLengths:[1,2,3]}),undefined);
 assert.equal(toolDiff(tool("replace_file_content",{TargetFile:"稿",ReplacementContent:"乙"})),undefined);
 assert.equal(toolDiff(tool("write_to_file",{TargetFile:"稿",CodeContent:"正文"}))?.[0].lines[1],"+正文");
 assert.equal(toolDiff(tool("write_file",{Path:"稿",Content:"行\n".repeat(600)})),undefined);
 assert.equal(toolDiff(tool("ask_permission",{Path:"稿",Replacement:"正文"})),undefined);
});

test("文件修改保留中文词级差异，正文分隔文字不改变 ACP 范围",()=>{
 const tool:AgentTool={id:"edit",kind:"fileChange",title:"修改",turn_id:"turn",state:"completed"};
 const diff="@@ -1 +1 @@\n-清晨出发\n+傍晚出发\n";
 const input=JSON.stringify([{path:"章节.md",diff}]);
 assert.deepEqual(toolDiff({...tool,input})?.[0].lines,diff.split("\n"));
 assert.equal(toolDiff({...tool,input:input.slice(0,-1)}),undefined);
 assert.deepEqual(changedWords("清晨出发","傍晚出发")?.filter(part=>part.added||part.removed).map(part=>part.value.join("")),["清晨","傍晚"]);
 const projection=new AcpSessionProjection();projection.begin("turn");
 const frame={sessionUpdate:"tool_call",toolCallId:"changed",kind:"edit"};
 const message=projection.update({...frame,content:[{type:"diff",path:"章节.md",oldText:"新内容：\n清晨出发",newText:"新内容：\n傍晚出发"}]})!;
 const change={...tool,kind:"file_change",diffLengths:message.tool?.diffLengths,output:message.text};
 assert.deepEqual(toolDiff(change)?.[0].lines.slice(1),[" 新内容：","-清晨出发","\\ No newline at end of file","+傍晚出发","\\ No newline at end of file"]);
 assert.equal(toolDiff({...change,output:message.text.slice(1)}),undefined);
 assert.equal(projection.update({...frame,rawOutput:"新的输出"})?.tool?.diffLengths,undefined);
});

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
 const entries=sessionTranscript({client:"codex",messages:[
  {id:crewMessageAttempt(report.id),role:"user",at:report.at,text:report.text,delivery:"accepted",sequence:1},
  {id:report.id,role:"assistant",at:report.at,text:report.text,sequence:3},
 ],tools:[{id:report.id,turn_id:"turn",kind:"commandExecution",title:"检查",state:"completed",sequence:2}]});
 const rows=transcriptToolRuns(entries);
 const expected=[report.id,rows[1].key,rows[2].key];
 assert.equal(new Set(expected).size,3);
 for(const receipt of [report,accepted]){
  const timeline=withCrewMessages(rows,[receipt]);
  assert.deepEqual(timeline.map(row=>row.key),expected);
  assert.deepEqual(timeline.map(row=>row.kind),["crew","tool_run","message"]);
 }
});

test("自动标题与长工具输出不截断补充平面字符",()=>{
 const char="\u{20000}",long="文".repeat(127999);
 for(const limit of [40,94]){
  const prefix="章".repeat(limit-1);
  assert.equal(clipSessionText(prefix+char,limit),prefix);
  assert.equal(clipSessionText(prefix+char,limit+1),prefix+char);
 }
 assert.equal(toolOutput(long+char),long);
 assert.equal(clipSessionText(char+long,128000,true),long);
});

test("消息和工具按实际事件顺序混排，流式追加保持原键",()=>{
 const snapshot:SessionSnapshot={client:"codex",state:"running",updated_at:"",messages:[{id:"user",role:"user",text:"读稿",at:"",sequence:1},{item_id:"reply",role:"assistant",text:"正文",at:"",sequence:3}],tools:[{id:"read",turn_id:"turn",kind:"mcpToolCall",title:"读取",state:"running",sequence:2}]};
 const before=sessionTranscript(snapshot);assert.deepEqual(before.map(item=>item.sequence),[1,2,3]);
 Object.assign(snapshot.messages[0],{turn_id:"turn",item_id:"reply"});
 snapshot.messages[1].text+="增量";snapshot.tools![0].state="completed";
 assert.deepEqual(sessionTranscript(snapshot).map(item=>item.key),before.map(item=>item.key));
 assert.equal(sessionTranscript(snapshot)[1].kind,"tool");
});
test("同轮不同角色、跨轮同号消息和工具拥有独立定位键",()=>{
 const messages=["one","two"].flatMap(turn_id=>(["user","assistant"] as const).map(role=>({role,turn_id,item_id:"same",text:"",at:""})));
 const tools:AgentTool[]=["one","two"].map(turn_id=>({turn_id,id:"same",kind:"commandExecution",title:"",state:"running"}));
 assert.equal(new Set(sessionTranscript({messages,tools}).map(entry=>entry.key)).size,6);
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
