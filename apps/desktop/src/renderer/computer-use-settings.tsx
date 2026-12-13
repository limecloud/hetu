import React,{useEffect,useRef,useState} from "react";
import {Icon,type IconName} from "@hetu/workbench-ui";
import {desktop} from "./bridge.ts";
import "./execution-settings.css";

export type ComputerPermissionState={capabilities:any;permissions?:any;reset_supported?:boolean};

export function ExecutionSettingsHeading({title,description,children}:{title:string;description:string;children?:React.ReactNode}){
  return <header className="execution-settings-heading"><div><h2>{title}</h2>{description && <p>{description}</p>}</div>{children}</header>;
}

export function ComputerPermissionGroup({status,loading,busy,error,onRefresh,onOpen,onReset}:{status?:ComputerPermissionState;loading:boolean;busy?:boolean;error?:string;onRefresh():void;onOpen(permission:string):void;onReset?():void}){
  const available=status?.capabilities.available,permissions=status?.permissions;
  const supported=status?.capabilities.platform==="macos";
  const count=[permissions?.accessibility,permissions?.screen_capture].filter(value=>value===true).length;
  const locked=permissions?.session_locked===true;
  const title=loading?"正在检查计算机控制访问权限":error||!status?"无法检查计算机控制访问权限":!available?"计算机控制不可用":locked?"解锁 Mac 以继续":count===2?"计算机控制已就绪":"完成设置以使用本地应用";
  const description=loading?"正在检查本机隐私权限":error||!status?"请重新检查原权限状态。":!available?supported?"当前安装缺少本机电脑适配器。":"当前平台没有可用的电脑适配器。":locked?"Mac 已锁屏或休眠。唤醒并解锁后，刷新以重新检查窗口访问。":count===2?"代理可在你的要求下观察和操作应用窗口。":`在代理可操作应用窗口前需要 ${2-count} 项权限`;
  const rows:{key:string;title:string;description:string;icon:IconName}[]=[
    {key:"accessibility",title:"无障碍",description:"读取应用程序界面树并执行请求的操作",icon:"accessibility"},
    {key:"screen_capture",title:"截图",description:"捕获应用程序窗口，以便代理检查视觉状态",icon:"camera"},
  ];
  return <section className="computer-access-group" aria-label="计算机控制权限" aria-busy={loading||busy}>
    <header><div><strong><Icon name="shield" size={14}/>{title}</strong><p>{description}</p></div><button type="button" disabled={busy||loading} onClick={onRefresh}><Icon name="refresh" size={14}/>刷新</button></header>
    {rows.map(row=><div className="computer-access-row" key={row.key}><Icon name={row.icon} size={14}/><div><div className="computer-access-label"><strong>{row.title}</strong><span className="execution-settings-badge" data-status={!loading&&!error&&permissions?.[row.key]===true?"granted":"neutral"}>{loading?"检查中":error?"待核对":permissions?.[row.key]===true?"已授予":permissions?.[row.key]===false?"未启用":status&&!supported?"仅 macOS":"未核验"}</span></div><p>{row.description}</p></div><button type="button" aria-label={"打开"+row.title+"设置"} disabled={busy||loading||!!error||!available||!supported||locked} onClick={()=>onOpen(row.key)}><Icon name="external-link" size={14}/>打开</button></div>)}
    {onReset&&<button type="button" className="computer-reset-access" disabled={busy||loading||!!error||!status?.reset_supported||locked} title={locked?"请先解锁 Mac，再核对权限。":!status?.reset_supported?"需要核对随包电脑适配器的应用身份":undefined} onClick={onReset}>重置访问权限</button>}
    {error&&<p className="execution-settings-error" role="alert">{error}</p>}
  </section>;
}

export function ComputerUseSettings({notify}:{notify(message:string):void}){
  const [status,setStatus]=useState<ComputerPermissionState>(),[loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[error,setError]=useState("");
  const [skill,setSkill]=useState<any>(),[skillLoading,setSkillLoading]=useState(true),[installing,setInstalling]=useState(false),[skillError,setSkillError]=useState("");
  const sequence=useRef(0),skillSequence=useRef(0),changing=useRef(false);
  const mounted=useRef(true);
  const refresh=async(clearError=true)=>{if(changing.current||!mounted.current)return;const ticket=++sequence.current;setLoading(true);try{const value=await desktop.settings("computer",{method:"status"});if(ticket===sequence.current){setStatus(value);if(clearError)setError("");}}catch(error){if(ticket===sequence.current)setError((error as Error).message);}finally{if(ticket===sequence.current)setLoading(false);}};
  const inspect=async()=>{
    const ticket=++skillSequence.current;setSkillLoading(true);
    try{
      const value=await desktop.settings("computer_skill");
      if(ticket!==skillSequence.current)return false;
      setSkill(value);setSkillError("");
      return value.computer_use_skill?.installed===true&&!value.version_differs;
    }catch(error){if(ticket===skillSequence.current)setSkillError((error as Error).message);return false;}
    finally{if(ticket===skillSequence.current)setSkillLoading(false);}
  };
  useEffect(()=>{mounted.current=true;void refresh();void inspect();const focus=()=>{void refresh();};window.addEventListener("focus",focus);return()=>{mounted.current=false;++sequence.current;++skillSequence.current;window.removeEventListener("focus",focus);};},[]);
  const change=async(method:string,permission?:string)=>{
    if(changing.current)return;changing.current=true;++sequence.current;setBusy(true);setLoading(false);setError("");
    try{const value=await desktop.settings("computer",{method,...(permission?{permission}:{})});if(value.capabilities)setStatus(value);if(value.opened)notify("已打开系统隐私设置，返回后会重新检查。");if(value.reset)notify("已重置电脑适配器访问权限。");}
    catch(error){if(mounted.current)setError((error as Error).message);}finally{changing.current=false;if(mounted.current){setBusy(false);await refresh(false);}}
  };
  const install=async()=>{
    if(installing||!skill?.installable||skill.client!=="codex")return;
    setInstalling(true);setSkillError("");
    try{
      await desktop.installConnection(skill.client);
      if(mounted.current&&await inspect())notify("电脑技能已安装，请在 Codex 中刷新技能。");
    }catch(error){if(mounted.current)setSkillError((error as Error).message);}
    finally{if(mounted.current)setInstalling(false);}
  };
  const associated=({claudeCode:"Claude Code",workbuddy:"WorkBuddy",other:"其他外部 Agent"} as Record<string,string>)[skill?.associated_client];
  const installed=!skillError&&!skillLoading&&skill?.computer_use_skill?.installed===true,update=!skillError&&skill?.version_differs===true;
  return <div className="computer-use-settings">
    <ExecutionSettingsHeading title="计算机控制" description="让代理控制本机应用"/>
    <ComputerPermissionGroup status={status} loading={loading} busy={busy} error={error} onRefresh={()=>void refresh()} onOpen={permission=>void change("open_permission",permission)} onReset={()=>void change("reset_permissions")}/>
    <section className="computer-skill-group" aria-label="Computer Use 技能" aria-busy={skillLoading||installing}>
      <header><span className="computer-skill-icon"><Icon name="monitor-cog" size={20}/></span><h3>河图 Computer Use 技能</h3><span className="execution-settings-badge" data-status={installed&&!update?"granted":skillError?"neutral":"attention"}>{skillLoading?"检查中":skillError?"未核验":update?"需要更新":installed?"已安装":"未安装"}</span></header>
      <p>{associated?`当前关联 ${associated}，电脑技能仅随 Codex 连接包安装。`:"在 Codex 中检查和操作本机应用"}</p>
      {!skillError&&!skillLoading&&skill?.installable===false&&<p>未找到可安装连接包的 Codex CLI。</p>}
      <div className="computer-skill-actions">
        <button type="button" disabled={installing||skillLoading||!!skillError||!skill?.installable||skill.client!=="codex"} onClick={()=>void install()}><Icon name="download" size={14}/>{installing?"正在安装…":update?"更新":installed?"重新安装":"安装"}{associated?" Codex 连接包":""}</button>
        <button type="button" disabled={installing||skillLoading} onClick={()=>void inspect()}><Icon name="refresh" size={14}/>重新检查</button>
      </div>
      {skillError&&<p className="execution-settings-error" role="alert">{skillError}</p>}
      {installed&&!update&&!installing&&<p role="status">文件已核验，请在 Codex 中确认当前会话已加载。</p>}
    </section>
  </div>;
}
