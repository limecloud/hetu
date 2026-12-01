import React,{useEffect,useState} from "react";
import {createRoot} from "react-dom/client";
import {ContextMenuProvider,usePopoverMenus} from "@hetu/workbench-ui";
import {AgentSession} from "../../src/renderer/agent-session.tsx";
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
  const [navigation,setNavigation]=useState(true),[width,setWidth]=useState(280);
  const work=host.sessionFixture.work,[preferences,setPreferences]=useState(host.sessionFixture.preferences);
  useEffect(()=>{applyPreferences(preferences);},[preferences]);
  useEffect(()=>host.hetuDesktop.onAgentSession((event:any)=>{if(event.type==="bots/open-file"){setBotFile(event);setSettings(false);}}),[]);
  useEffect(()=>host.hetuDesktop.onPreferences((value:any)=>{setPreferences(value);}),[]);
  Object.assign(host.sessionFixture,{openDocument:(id:string)=>setRequest({request_id:crypto.randomUUID(),work_ref:work,document_id:id}),visible:setVisible,theme:(appearance:string)=>applyPreferences({...preferences,appearance}),fault:(kind:string,id:string,failed:boolean)=>{const key=kind+":"+id;host.sessionFixture.faults=[...(host.sessionFixture.faults??[]).filter((value:string)=>value!==key),...(failed?[key]:[])];window.dispatchEvent(new Event("hetu:qa-render-fault"));}});
  return <Preferences.Provider value={preferences}><Workbench.Provider value={{...workbench,navigationVisible:navigation,setNavigationVisible:setNavigation}}><AgentPromptOwner><ContextMenuProvider><ShortcutRuntime/>
    <main style={{height:"100vh"}} hidden={!visible}>{settings?<DesktopSettings changed={()=>{}} notify={message=>setNotices(current=>[...current,message])}/>:<AgentSession botFileRequest={botFile} work={work} visible={visible} documentRequest={request} layout={{full:true,navigationVisible:navigation,navigationWidth:width,onNavigation:setNavigation,onNavigationWidth:setWidth,onLibrary:()=>{},works:[{work_ref:work,title:"隔离小说"}],work}} notify={message=>setNotices(current=>[...current,message])} ai={()=>{}}/>}
    </main><output aria-label="操作反馈">{notices.join("\n")}</output>
  </ContextMenuProvider></AgentPromptOwner></Workbench.Provider></Preferences.Provider>;
}
createRoot(document.getElementById("root")!).render(<Fixture/>);
