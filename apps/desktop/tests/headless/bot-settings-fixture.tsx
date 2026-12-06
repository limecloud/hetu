import React,{useState} from "react";
import {createRoot} from "react-dom/client";
import {BotSettingsContent} from "../../src/renderer/bot-settings-content.tsx";
import {BotInspector} from "../../src/renderer/bot-configuration.tsx";
import {flushBotNames} from "../../src/renderer/bot-name-inline.tsx";
import type {AgentEngine,AgentModel} from "../../src/agent-session-contract.ts";
import type {AgentPermissionMode} from "../../src/shared/agent-permissions.ts";
import "../../../../assets/styles/radix-workbench.css";
import "../../../../packages/workbench-ui/src/workbench.css";
import "../../src/renderer/codex-session.css";
import "../../src/renderer/execution-workspace.css";
import "../../src/renderer/external-runtime.css";

// 只替换宿主边界，组件、样式、键盘与原位保存均使用实际实现。
const closeHandlers=(window as any).botCloseHandlers as Set<()=>Promise<void>>;

type Attempt={bot:string;name:string};
const state={attempts:[] as Attempt[],permissionAttempts:[] as {bot:string;permission_mode:AgentPermissionMode|null}[],notices:[] as string[],openedRequests:[] as string[],hostCalls:(window as any).botHostCalls as string[],resourceCalls:[] as any[],resourceDelayed:false,resourceError:"",resourceCatalog:undefined as any,delayed:false,refuse:false,editing:false};
let release:(()=>void)|undefined;
const resourceWaiters:(()=>void)[]=[];
const models=async():Promise<AgentModel[]>=>[{id:"gpt-6.1-sol",name:"GPT-6.1 Sol",efforts:["high","xhigh"]}];
const engines:AgentEngine[]=[{id:"codex",name:"Codex",available:true,chat:true,models:true}];

function Fixture(){
  const inspectorMode=new URLSearchParams(location.search).get("surface")==="home";
  const [bot,setBot]=useState("first"),[names,setNames]=useState({first:"资料助手",second:"另一位助手"}),[busy,setBusy]=useState(false),[visible,setVisible]=useState(true),[view,setView]=useState<"home"|"history"|"settings">(inspectorMode?"home":"settings");
  const [activity,setActivity]=useState<{session?:string;pending:boolean;status:string;terminalWaiting?:boolean}>({pending:false,status:"active"});
  const [permissions,setPermissions]=useState<Record<string,AgentPermissionMode|null>>({}),[provider,setProvider]=useState("codex");
  const [revision,setRevision]=useState(1);
  const selected={bot_ref:{bot_id:bot,revision},bot:{status:activity.status,config:{name:names[bot as keyof typeof names],purpose:"核对原始资料，保留作者选择。",permission_mode:permissions[bot],execution:{provider_id:provider,surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}}}};
  Object.assign(window,{botFixture:{
    state,
    delay(value:boolean){state.delayed=value;},
    refuse(value:boolean){state.refuse=value;},
    release(){release?.();release=undefined;},
    switchBot(){setBot("second");},
    async close(){await Promise.all([...closeHandlers].map(handler=>handler()));setVisible(false);},
    async leave(){await flushBotNames();setVisible(false);},
    theme(value:string){document.documentElement.dataset.effectiveAppearance=value;},
    activity(session?:string,pending=false,status="active",terminalWaiting=false){setActivity({session,pending,status,terminalWaiting});},
    provider(value:string){setProvider(value);},
    permission(value:AgentPermissionMode|null){setPermissions(current=>({...current,[bot]:value}));},
    revision(value:number){setRevision(value);},
    resourceDelay(value:boolean){state.resourceDelayed=value;},
    resourceError(value:string){state.resourceError=value;},
    resourceCatalog(value:any){state.resourceCatalog=value;},
    releaseResources(){resourceWaiters.splice(0).forEach(resolve=>resolve());},
    skillSources(input:any){return {bot_ref:{bot_id:input.bot_id,revision},skills_ref:{bot_id:input.bot_id,revision:1,sha256:"0".repeat(64)},sources:[],inventory_sha256:"0".repeat(64),conflicts:[],supported:true,read_only:activity.status==="archived"};},
    async resources(input:any){
      state.resourceCalls.push(input);
      const error=state.resourceError,value=structuredClone({bot_ref:{bot_id:input.bot_id,revision},kind:input.kind,status:"ready",read_only:true,provider_id:"codex",session_id:"original-home",generation:2,tools:[{name:"hetu",environment_id:null,source:"session",status:"connected",tool_count:4},{name:"reference-source",environment_id:"原环境",source:"user",status:"needs-auth",tool_count:null}],skills:[{name:"hetu-revise",path:"/skills/hetu-revise/SKILL.md",description:"按固定原稿整理参考。"}],total:input.kind==="tools"?2:1,next_offset:null,catalog_revision:3,...state.resourceCatalog});
      if(state.resourceDelayed)await new Promise<void>(resolve=>resourceWaiters.push(resolve));
      if(error)throw Error(error);return value;
    },
  }});
  const save=async(patch:Record<string,unknown>)=>{
    const originalBot=bot;
    if(typeof patch.name!=="string"&&!("permission_mode" in patch))return;
    if("permission_mode" in patch)state.permissionAttempts.push({bot:originalBot,permission_mode:patch.permission_mode as AgentPermissionMode|null});
    else state.attempts.push({bot:originalBot,name:patch.name as string});setBusy(true);
    try{
      if(state.delayed)await new Promise<void>(resolve=>{release=resolve;});
      if(state.refuse)throw Error("配置已变化，请核对原操作。");
      if("permission_mode" in patch)setPermissions(current=>({...current,[originalBot]:patch.permission_mode as AgentPermissionMode|null}));
      else setNames(current=>({...current,[originalBot]:patch.name as string}));
    }finally{setBusy(false);}
  };
  return <>
    <main style={{width:"min(100%,480px)"}}>{visible&&(inspectorMode?<BotInspector selected={selected} session={activity.session?{state:activity.session,terminal_waiting:activity.terminalWaiting}:undefined} sessions={[]} engines={engines} view={view} onView={setView} onClose={()=>setVisible(false)} onOpenSession={async()=>{}} onSave={save} onStatus={async method=>setActivity(current=>({...current,status:method==="pause"?"paused":"active"}))} requests={activity.pending?[{id:"approval-original",title:"批准当前原请求"}]:[]} onRequest={item=>state.openedRequests.push(item.id)} busy={busy} notify={message=>state.notices.push(message)}/>:<BotSettingsContent key={bot} selected={selected} engines={engines} busy={busy} onSave={save} onStatus={async()=>{}} onBack={()=>setView("home")} notify={message=>state.notices.push(message)} loadModels={models} onEditing={value=>{state.editing=value;}}/>)}</main>
    <button id="outside">其他操作</button><output>{view}</output>
    <dialog open className="bot-create-dialog" style={{position:"static",marginTop:32}} aria-label="创建表单样式"><div className="bot-create-name"><span className="bot-avatar">新</span><input aria-label="创建名称" defaultValue="新助手"/></div></dialog>
  </>;
}

createRoot(document.getElementById("root")!).render(<Fixture/>);
