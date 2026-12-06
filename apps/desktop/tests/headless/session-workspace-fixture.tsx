import React,{useEffect,useState} from "react";
import {createRoot} from "react-dom/client";
import {ContextMenuProvider,usePopoverMenus} from "@hetu/workbench-ui";
import {AgentSession} from "../../src/renderer/agent-session.tsx";
import {ActivityInboxButton,ActivityInboxProvider} from "../../src/renderer/activity-inbox.tsx";
import type {ActivityItemRequest} from "../../src/shared/activity-inbox.ts";
import type {BotSessionReveal} from "../../src/shared/bot-notifications.ts";
import type {SessionReveal} from "../../src/renderer/execution-pane-workspace.tsx";
import {Preferences,applyPreferences} from "../../src/renderer/preferences.tsx";
import {AgentPromptOwner} from "../../src/renderer/agent-prompt-owner.tsx";
import {DesktopSettings} from "../../src/renderer/desktop-settings.tsx";
import {ShortcutRuntime} from "../../src/renderer/shortcut-runtime.tsx";
import {Workbench,useWorkbench} from "../../src/renderer/workbench.tsx";
import "../../../../assets/styles/radix-workbench.css";
import "../../../../packages/workbench-ui/src/workbench.css";
import "../../src/renderer/execution-workspace.css";

const host=window as any;
function Fixture(){
  usePopoverMenus();
  const workbench=useWorkbench();
  const [botFile,setBotFile]=useState<any>(),[settings,setSettings]=useState(new URLSearchParams(location.search).get("view")==="settings");
  const [request,setRequest]=useState<any>(),[visible,setVisible]=useState(true),[notices,setNotices]=useState<string[]>([]);
  const [reveal,setReveal]=useState<SessionReveal>();
  const [botReveal,setBotReveal]=useState<BotSessionReveal>();
  const [activityItem,setActivityItem]=useState<ActivityItemRequest>();
  const [activityOpen,setActivityOpen]=useState(false);
  const [navigation,setNavigation]=useState(true),[width,setWidth]=useState(280);
  const work=host.sessionFixture.work,[preferences,setPreferences]=useState(host.sessionFixture.preferences);
  useEffect(()=>{applyPreferences(preferences);},[preferences]);
  useEffect(()=>host.hetuDesktop.onAgentSession((event:any)=>{
    if(event.type==="bots/open-file"){setBotFile(event);setSettings(false);}
    if(event.type==="bot_run_notice_open"){
      const pending={bot_id:event.run.bot_id,run:event.run,work_ref:event.work_ref,
        handled:()=>setBotReveal(current=>current===pending?undefined:current)};
      setBotReveal(pending);
      setSettings(false);
    }
    if(event.type!=="agent_attention_open")return;
    if(event.target.bot_id){
      const pending={...event.target,handled:()=>setBotReveal(current=>current===pending?undefined:current)};
      setBotReveal(pending);
      setSettings(false);
    }else setReveal({session_id:event.target.session_id,handled:()=>setReveal(undefined)});
  }),[]);
  useEffect(()=>host.hetuDesktop.onPreferences((value:any)=>{setPreferences(value);}),[]);
  Object.assign(host.sessionFixture,{openDocument:(id:string)=>setRequest({request_id:crypto.randomUUID(),work_ref:work,document_id:id}),visible:setVisible,theme:(appearance:string)=>applyPreferences({...preferences,appearance}),fault:(kind:string,id:string,failed:boolean)=>{const key=kind+":"+id;host.sessionFixture.faults=[...(host.sessionFixture.faults??[]).filter((value:string)=>value!==key),...(failed?[key]:[])];window.dispatchEvent(new Event("hetu:qa-render-fault"));}});
  return <Preferences.Provider value={preferences}><Workbench.Provider value={{...workbench,navigationVisible:navigation,setNavigationVisible:setNavigation}}><AgentPromptOwner><ContextMenuProvider><ShortcutRuntime/>
    <ActivityInboxProvider open={activityOpen} setOpen={setActivityOpen} onAccess={async target=>{
      const pending={bot_id:target.bot_id,work_ref:target.work_ref,access:{request_id:target.request_id},
        handled:()=>setBotReveal(current=>current===pending?undefined:current)};
      setBotReveal(pending);
      return true;
    }} onItem={async(target,id)=>{
      setActivityItem({id,item_ref:target.item_ref,opened:()=>{setActivityItem(undefined);void host.hetuDesktop.agentSession("activity_item_seen",{id});}});
      return true;
    }} onOpen={target=>new Promise(resolve=>setReveal({session_id:target.session_id,handled:opened=>{setReveal(undefined);resolve(opened);}}))}>
    <main style={{height:"100vh"}} hidden={!visible}>{settings?<DesktopSettings changed={()=>{}} notify={message=>setNotices(current=>[...current,message])}/>:<AgentSession activityItem={activityItem} activity={!navigation&&!activityOpen&&<ActivityInboxButton/>} revealSession={reveal} botSessionReveal={botReveal} botFileRequest={botFile} work={work} visible={visible} documentRequest={request} layout={{full:true,navigationVisible:navigation,onNavigation:setNavigation,navigationWidth:width,onNavigationWidth:setWidth,onLibrary:()=>{},works:[{work_ref:work,title:"隔离小说"}],work}} notify={message=>setNotices(current=>[...current,message])} ai={()=>{}}/>}
    </main></ActivityInboxProvider><output aria-label="操作反馈">{notices.join("\n")}</output>
  </ContextMenuProvider></AgentPromptOwner></Workbench.Provider></Preferences.Provider>;
}
createRoot(document.getElementById("root")!).render(<Fixture/>);
