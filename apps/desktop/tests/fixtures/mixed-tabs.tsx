import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {IconButton,type DocumentTab} from "@hetu/workbench-ui";
import {ExecutionTabs} from "../../src/renderer/execution-tabs.tsx";
import {AgentPreviewTabs} from "../../src/renderer/agent-preview-tabs.tsx";
import "../../src/renderer/codex-session.css";
import "../../src/renderer/execution-workspace.css";
const w=window as any;
function App(){
 const [active,setActive]=useState<string|undefined>("chapter"),[tabs,setTabs]=useState<DocumentTab[]>([{id:"chapter",title:"第5章 清河村，开杀",preview:true}]);
 const items=[{session_id:"original-session",title:"你好",client:"codex",surface:"gui" as const}];
 w.mixedTabs={setTabs};
 const select=(id?:string)=>{w.lastSelected=id??"original-session";setActive(id);};
 const close=(ids:string[])=>{
  const next=tabs.filter(tab=>!ids.includes(tab.id)),selected=next.at(-1)?.id;
  setTabs(next);setActive(selected);return selected;
 };
 return <section className="execution-pane" data-active="true"><header className="codex-session-header">
  <ExecutionTabs items={items} activeId={active?undefined:"original-session"} onSelect={()=>select()} onClose={()=>{w.sessionClosed=true;}} onNew={()=>{w.created=true;}}
   preview={{items:tabs.map(tab=>({id:tab.id,title:tab.title,type:"document" as const})),activeId:active,select,closedAt:0,onSession:()=>select(),reopen:async()=>undefined,
    renderTab:(id,dropEdge)=><AgentPreviewTabs onlyId={id} dropEdge={dropEdge} includeSession={false} sessionTitle="Codex" tabs={tabs} activeId={active} onSelect={select} onClose={close} onKeep={id=>setTabs(tabs.map(tab=>tab.id===id?{...tab,preview:false}:tab))} onReveal={()=>{}} notify={message=>w.error=message}/>}}/>
  <div className="codex-session-actions"><IconButton icon="more" label="会话操作" onClick={()=>{}}/></div>
 </header><main>原会话与文稿保持</main></section>;
}
createRoot(document.getElementById("root")!).render(<App/>);
