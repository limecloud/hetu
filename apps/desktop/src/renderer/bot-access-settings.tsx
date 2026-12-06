import React, {useEffect, useRef, useState} from "react";
import {desktop} from "./bridge.ts";
import {BotLinearSettings} from "./bot-linear-settings.tsx";
import {BotGitHubSettings} from "./bot-github-settings.tsx";
import "./bot-upkeep-settings.css";

type Connector = {id:string; connection_key?:string; workspace_name:string};
type InstallOption = {workspace_id:string; workspace_name:string; installed:boolean};
type Setup = {operation_key:string; workspace_id:string|null; state:string};
type Request = {
  id:string; requester_id:string; workspace_name:string;
  decision:null|"granted"|"declined";
  expires_at:number; applied_at:number|null; revoked_at:number|null; disconnected_at?:number|null;
};

export function BotAccessSettings({botId, active, focusedRequest}: {botId:string; active:boolean; focusedRequest?:string}) {
  const [connectors,setConnectors]=useState<Connector[]>([]);
  const [installOptions,setInstallOptions]=useState<InstallOption[]>([]);
  const [setup,setSetup]=useState<Setup>();
  const [showSetup,setShowSetup]=useState(false);
  const [refreshToken,setRefreshToken]=useState("");
  const [requests,setRequests]=useState<Request[]>([]);
  const [members,setMembers]=useState<Request[]>([]);
  const [nextMember,setNextMember]=useState<string>();
  const [membersLoaded,setMembersLoaded]=useState(false);
  const [loaded,setLoaded]=useState(false);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [feedback,setFeedback]=useState("");
  const mounted=useRef(false);
  const pending=useRef(false);
  const focusTarget=useRef<HTMLHeadingElement>(null);
  const membersHeading=useRef<HTMLHeadingElement>(null);
  const slackHeading=useRef<HTMLHeadingElement>(null);
  const disconnectCancel=useRef<HTMLButtonElement>(null);
  const disconnectEntry=useRef<HTMLButtonElement|null>(null);
  const [recovery,setRecovery]=useState<string>();
  const [revokeRecovery,setRevokeRecovery]=useState<string>();
  const [disconnectTarget,setDisconnectTarget]=useState<Connector>();
  const [disconnectRecovery,setDisconnectRecovery]=useState<Connector>();
  const request=(method:string, input:Record<string,unknown>={})=>desktop.settings("bots",{method,bot_id:botId,...input});
  const loadMembers=async(after?:string)=>{
    const result=await request("access_members",after?{after}:{});
    if(mounted.current){
      setMembers(current=>after?[...current,...result.members]:result.members);
      setNextMember(result.next_after??undefined);
      setMembersLoaded(true);
    }
  };
  const load=async()=>{
    if(focusedRequest) {
      const result=await request("access_get",{request_id:focusedRequest});
      const row=result.request;
      const pending=row.decision==="granted"||row.decision===null&&row.expires_at*1000>Date.now();
      if(mounted.current){setRequests(pending&&row.applied_at===null&&!row.revoked_at&&!row.disconnected_at?[row]:[]);setLoaded(true);}
      return;
    }
    const [base,membership]=await Promise.allSettled([
      Promise.all([request("access_slack_list"),request("access_list")]),
      loadMembers()
    ]);
    if(base.status==="rejected")throw base.reason;
    const [connections,access]=base.value;
    if(mounted.current){
      setConnectors(connections.connectors);
      setInstallOptions(connections.install_options??[]);
      if(connections.setup_operations?.length)setSetup(connections.setup_operations[0]);
      setRequests(access.requests);
      setLoaded(true);
    }
    if(connections.connectors.length&&membership.status==="rejected")throw membership.reason;
  };
  const perform=async(action:()=>Promise<void>)=>{
    if(pending.current)return;
    pending.current=true;
    setBusy(true);
    setError("");
    setFeedback("");
    try{await action();}
    catch(cause){if(mounted.current)setError((cause as Error).message);}
    finally{pending.current=false;if(mounted.current)setBusy(false);}
  };
  useEffect(()=>{
    mounted.current=true;
    void perform(load);
    return ()=>{mounted.current=false;};
  },[botId]);
  useEffect(()=>{if(loaded&&focusedRequest)focusTarget.current?.focus();},[loaded,focusedRequest]);
  useEffect(()=>{if(disconnectTarget)disconnectCancel.current?.focus();},[disconnectTarget]);
  const decide=(row:Request, decision?:"granted"|"declined")=>perform(async()=>{
    const input = {request_id:row.id,...(decision ? {decision} : {})};
    try { await request(decision ? "access_decide" : "access_resume", input); }
    catch(error){if(mounted.current)setRecovery(row.id);throw error;}
    if(mounted.current)setRecovery(undefined);
    await load();
  });
  const revoke=(row:Request)=>perform(async()=>{
    const input={request_id:row.id};
    try {
      const alreadyRevoked=revokeRecovery===row.id&&(await request("access_get",input)).request.revoked_at;
      if(!alreadyRevoked)await request("access_revoke",input);
    } catch(error) {
      if(mounted.current)setRevokeRecovery(row.id);
      throw error;
    }
    if(mounted.current){
      setRevokeRecovery(undefined);
      setMembers(current=>current.filter(member=>member.id!==row.id));
      setRequests(current=>current.filter(application=>application.id!==row.id));
      setFeedback("已撤回访问。");
      membersHeading.current?.focus();
    }
  });
  const connect=(workspaceId?:string)=>perform(async()=>{
    await request("access_slack_connect",workspaceId ? {workspace_id:workspaceId} : {});
    if(mounted.current)setFeedback("在浏览器完成授权后，返回刷新。");
  });
  const disconnect=(connector:Connector)=>perform(async()=>{
    if(mounted.current)setDisconnectTarget(undefined);
    try {
      await request("access_slack_disconnect",{connector_id:connector.id,connection_key:connector.connection_key??connector.id});
    } catch(error) {
      if(mounted.current)setDisconnectRecovery(connector);
      throw error;
    }
    if(mounted.current)setDisconnectRecovery(undefined);
    await load();
    if(mounted.current){
      setFeedback("已断开 Slack 工作区。");
      slackHeading.current?.focus();
    }
  });
  const configure=(recover=false)=>perform(async()=>{
    const operation_key=recover ? setup?.operation_key : crypto.randomUUID().replaceAll("-","");
    if(!operation_key)return;
    const token=refreshToken.trim();
    if(!recover){
      if(!/^xoxe-[A-Za-z0-9_-]{12,2043}$/.test(token))throw Error("请输入 Slack 的配置刷新令牌。");
      setSetup({operation_key,workspace_id:null,state:"rotating"});
      setRefreshToken("");
    }
    const result=await request("access_slack_setup",{operation_key,...(!recover?{refresh_token:token}:{})});
    if(!mounted.current)return;
    setSetup(result);
    if(result.state==="ready"&&result.workspace_id){
      setShowSetup(false);
      await request("access_slack_connect",{workspace_id:result.workspace_id});
      await load();
      if(mounted.current)setFeedback("在浏览器确认安装后，返回刷新。");
    }
  });

  return <section aria-label="连接器与访问" className="bot-upkeep-settings" aria-busy={busy}>
    {!focusedRequest&&<><header className="bot-upkeep-header">
      <div><h4 ref={slackHeading} tabIndex={-1}>Slack</h4><p>连接工作区后，成员可从 Slack 申请向此 Bot 提问。</p></div>
      {!installOptions.length&&<button type="button" disabled={!active||busy||!loaded}
        onClick={()=>void connect()}>连接 Slack</button>}
      <button type="button" disabled={!active||busy||!loaded} aria-expanded={showSetup}
        onClick={()=>{setRefreshToken("");setShowSetup(open=>!open);}}>创建专用 App</button>
    </header>
    {showSetup&&<form className="bot-upkeep-field" onSubmit={event=>{event.preventDefault();void configure();}}>
      <label className="bot-upkeep-copy">
        <strong>Slack 配置刷新令牌</strong>
        <input type="password" value={refreshToken} autoComplete="off" maxLength={2048}
          onChange={event=>setRefreshToken(event.currentTarget.value)} disabled={busy}/>
      </label>
      <div className="bot-upkeep-actions">
        <button type="button" disabled={busy} onClick={()=>void perform(async()=>{await request("access_slack_token_page");})}>获取令牌</button>
        <button type="submit" disabled={busy||!refreshToken.trim()}>创建并授权</button>
      </div>
    </form>}
    {setup&&setup.state!=="ready"&&<div className="bot-upkeep-field">
      <p>{setup.state==="refused"?"Slack 拒绝了原配置。":
        setup.state==="configuring"?"专用 App 已创建，可继续配置。":"原配置结果待核对。"}</p>
      {setup.state!=="refused"&&<button type="button" disabled={!active||busy}
        onClick={()=>void configure(true)}>核对原配置</button>}
    </div>}
    {installOptions.map(option=><div className="bot-upkeep-field" key={option.workspace_id}>
      <div className="bot-upkeep-copy"><strong>{option.workspace_name}</strong></div>
      <button type="button" disabled={!active||busy}
        aria-label={(option.installed?"重新授权 ":"连接 ")+option.workspace_name}
        onClick={()=>void connect(option.workspace_id)}>{option.installed?"重新授权":"连接"}</button>
    </div>)}
    {connectors.map(connector=><div className="bot-upkeep-field" key={connector.id}>
      <div className="bot-upkeep-copy"><strong>{connector.workspace_name}</strong></div>
      <div className="bot-upkeep-actions">
        <button type="button" disabled={busy} onClick={()=>void perform(async()=>{
          await navigator.clipboard.writeText("/hetu-access "+(connector.connection_key??connector.id));
          if(mounted.current)setFeedback("已复制申请命令。");
        })}>复制申请命令</button>
        <button type="button" disabled={busy} aria-label={"断开 "+connector.workspace_name}
          onClick={event=>{disconnectEntry.current=event.currentTarget;setDisconnectTarget(connector);}}>断开</button>
      </div>
    </div>)}
    {disconnectTarget&&<div className="bot-upkeep-field" aria-label="断开 Slack 工作区">
      <div className="bot-upkeep-copy"><strong>{disconnectTarget.workspace_name}</strong><p>此工作区成员的访问权限会失效。</p></div>
      <div className="bot-upkeep-actions">
        <button ref={disconnectCancel} type="button" disabled={busy}
          onClick={()=>{setDisconnectTarget(undefined);disconnectEntry.current?.focus();}}>取消</button>
        <button type="button" disabled={busy} onClick={()=>void disconnect(disconnectTarget)}>确认断开</button>
      </div>
    </div>}
    {disconnectRecovery&&<div className="bot-upkeep-field">
      <p>{disconnectRecovery.workspace_name}的断开结果待核对。</p>
      <button type="button" disabled={busy} onClick={()=>void disconnect(disconnectRecovery)}>核对原断开</button>
    </div>}</>}
    {!focusedRequest&&<BotLinearSettings botId={botId} active={active}/>}
    {!focusedRequest&&<BotGitHubSettings key={botId} botId={botId} active={active}/>}
    {!focusedRequest&&connectors.length>0&&<>
      <header className="bot-upkeep-header">
        <h4 ref={membersHeading} tabIndex={-1}>谁可以提问</h4>
      </header>
      {membersLoaded&&!members.length&&<p>暂无已获准的成员。</p>}
      {members.map(row=><div className="bot-upkeep-field" key={row.id}>
        <div className="bot-upkeep-copy">
          <strong>{row.requester_id}</strong>
          <p>{row.workspace_name}{row.applied_at===null?"，等待应用":""}</p>
        </div>
        <button type="button" disabled={busy} onClick={()=>void revoke(row)}>
          {revokeRecovery===row.id?"核对撤回":"撤回访问"}
        </button>
      </div>)}
      {nextMember&&<button type="button" disabled={busy} onClick={()=>void perform(()=>loadMembers(nextMember))}>加载更多</button>}
    </>}
    <header className="bot-upkeep-header">
      <h4 ref={focusTarget} tabIndex={-1}>访问申请</h4>
      <button type="button" disabled={busy} onClick={()=>void perform(load)}>刷新</button>
    </header>
    {loaded&&!requests.length&&<p>没有待处理的访问申请。</p>}
    {requests.map(row=><div className="bot-upkeep-field" key={row.id}>
      <div className="bot-upkeep-copy"><strong>{row.requester_id}</strong><p>{row.workspace_name}</p></div>
      <div className="bot-upkeep-actions">
        {row.decision==="granted"||recovery===row.id?<button type="button" disabled={busy||!active} onClick={()=>void decide(row)}>{recovery===row.id?"核对原申请":"恢复授予"}</button>:<>
          <button type="button" disabled={busy||!active} onClick={()=>void decide(row,"declined")}>拒绝</button>
          <button type="button" disabled={busy||!active} onClick={()=>void decide(row,"granted")}>允许</button>
        </>}
      </div>
    </div>)}
    {error&&<p role="alert">{error}</p>}
    {feedback&&<p role="status">{feedback}</p>}
  </section>;
}
