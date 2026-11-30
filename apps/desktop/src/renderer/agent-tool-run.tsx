import React,{useId,useLayoutEffect,useRef,useState} from "react";
import {Icon} from "@hetu/workbench-ui";
import type {AgentTool} from "../agent-session-contract.ts";
import {toolDuration} from "../session-transcript.ts";

type ToolView={open:boolean;count:number;end?:string};
const views=new Map<string,ToolView>(),PAGE=60,MAX_WINDOW=240;
function ToolItem({tool,onCopy}:{tool:AgentTool;onCopy(text:string):void}){
 const duration=toolDuration(tool),labels={running:"进行中",completed:"已完成",failed:"失败",unknown:"待核对"};
 let failure=tool.output||"执行失败，请展开查看具体过程。";
 try{const value=JSON.parse(failure);failure=value.error?.message??value.message??value.structuredContent?.error?.message??failure;}catch{/* 普通命令输出保留可读摘要。 */}
 return <div className="agent-chat-tool" data-state={tool.state} data-tool={tool.id}>
  <details><summary><span className="agent-chat-tool-state">{labels[tool.state]}</span><span className="agent-chat-tool-title">{tool.title}</span>{duration&&<span className="agent-chat-duration">{duration}</span>}</summary>
   <div>{tool.input&&<><strong>输入</strong><pre>{tool.input}</pre></>}{tool.output&&<><strong>输出</strong><pre>{tool.output}</pre></>}<button onClick={()=>onCopy([tool.title,tool.input,tool.output].filter(Boolean).join("\n\n"))}>复制过程</button></div>
  </details>
  {tool.state==="failed"&&<p role="alert">{String(failure).slice(0,600)}</p>}
  {tool.state==="unknown"&&<p>执行结果待核对，请通过“核对原线程”恢复。</p>}
 </div>;
}

/** 与Orca一样收拢连续过程，折叠不改变调用、回执或真实失败。 */
export function AgentToolRun({id,tools,active,live,onCopy,onInspect}:{id:string;tools:AgentTool[];active:boolean;live:boolean;onCopy(text:string):void;onInspect():void}){
 const [view,setView]=useState<ToolView>(()=>views.get(id)??{open:false,count:PAGE}),panelId=useId(),root=useRef<HTMLDivElement>(null),anchor=useRef<{id:string;offset:number}>();
 const savedEnd=view.end?tools.findIndex(tool=>tool.id===view.end):-1,end=savedEnd<0?tools.length:savedEnd+1,start=Math.max(0,end-view.count);
 const failed=tools.filter(tool=>tool.state==="failed").length,unknown=tools.filter(tool=>tool.state==="unknown"||!active&&tool.state==="running").length,settled=tools.every(tool=>tool.state==="completed");
 const command=tools.every(tool=>tool.kind==="commandExecution"),integration=tools.every(tool=>tool.kind==="mcpToolCall"),label=command?`${live?"正在运行":"已运行"} ${tools.length} 条命令`:`${live?"正在使用":"已使用"} ${tools.length} 个${integration?"集成":"工具"}`;
 const update=(patch:Partial<ToolView>)=>setView(current=>{const next={...current,...patch};views.delete(id);views.set(id,next);while(views.size>500)views.delete(views.keys().next().value!);return next;});
 useLayoutEffect(()=>{
  const fixed=anchor.current,scroll=root.current?.closest<HTMLElement>(".agent-chat-scroll");if(!fixed||!scroll)return;
  const item=[...root.current!.querySelectorAll<HTMLElement>("[data-tool]")].find(item=>item.dataset.tool===fixed.id);
  if(item)scroll.scrollTop+=item.getBoundingClientRect().top-scroll.getBoundingClientRect().top-fixed.offset;
  anchor.current=undefined;
 },[start,end]);
 const earlier=()=>{
  onInspect();const scroll=root.current?.closest<HTMLElement>(".agent-chat-scroll"),top=scroll?.getBoundingClientRect().top;
  if(top!==undefined){const item=[...root.current!.querySelectorAll<HTMLElement>("[data-tool]")].find(item=>item.getBoundingClientRect().bottom>top);if(item)anchor.current={id:item.dataset.tool!,offset:item.getBoundingClientRect().top-top};}
  update(view.count<MAX_WINDOW?{count:Math.min(MAX_WINDOW,view.count+PAGE)}:{end:tools[Math.max(MAX_WINDOW,end-PAGE)-1]?.id});
 };
 return <div ref={root} className="agent-chat-tool-run" data-state={live?"live":"settled"}>
  <button type="button" className="agent-chat-tool-run-toggle" aria-expanded={view.open} aria-controls={panelId} aria-live="polite" onClick={()=>{if(!view.open&&!live)onInspect();update({open:!view.open});}}>
   <span className="agent-chat-tool-run-icon"><Icon name={command?"terminal":"plugin"} size={14}/></span>
   <span className="agent-chat-tool-run-label">{label}</span>
   {failed>0&&<span className="agent-chat-tool-run-count" data-state="failed" aria-label={`失败的工具调用：${failed}`}>{failed} 次失败</span>}
   {unknown>0&&<span className="agent-chat-tool-run-count" aria-label={`结果待核对的工具调用：${unknown}`}>{unknown} 次待核对</span>}
   {!live&&settled&&<span className="agent-chat-tool-run-icon"><Icon name="checkmark" size={12}/></span>}
   {live&&<span className="agent-chat-tool-run-latest">{tools.at(-1)?.title}</span>}
  </button>
  {view.open&&<div id={panelId} className="agent-chat-tool-run-members">
   {start>0&&<button type="button" onClick={earlier}>加载更早调用（{start}）</button>}
   {tools.slice(start,end).map(tool=><ToolItem key={tool.id} tool={!active&&tool.state==="running"?{...tool,state:"unknown"}:tool} onCopy={onCopy}/>)}
   {end<tools.length&&<button type="button" onClick={()=>update({end:undefined,count:PAGE})}>回到最新调用</button>}
  </div>}
 </div>;
}
