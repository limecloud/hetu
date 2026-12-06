import React, {useEffect, useRef, useState} from "react";
import {desktop} from "./bridge.ts";

type Member = {id:string; name:string; guest:boolean};
type Workspace = {
  workspace_id:string; workspace_name:string; user_name:string; installed:boolean;
  enabled:boolean; host_bound:boolean; revision:string|null; default_bot_id:string|null;
  members:Member[]; handle?:string|null;
};
type PolicyAction = "enable" | "disable" | "set_default" | "clear_default" | "set_handle" | "unlink" | "grant" | "revoke";
type PolicyUpdate = {
  workspace_id:string; action:PolicyAction; operation_key:string; expected_revision:string|null; member_id?:string; handle?:string;
};
type MemberPage = {members:Member[]; next_cursor:string|null};
type Authorization = {
  operation_key:string;
  actor:"user"|"app";
  workspace_id:string|null;
  phase:"prepared"|"exchanging"|"completed"|"refused"|"unknown"|"expired";
};
type Directory = {configured:boolean; workspaces:Workspace[]; operations:Authorization[]};

export function BotLinearSettings({botId, active}: {botId:string; active:boolean}) {
  const [directory,setDirectory]=useState<Directory>();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState("");
  const [feedback,setFeedback]=useState("");
  const [confirmRemoval,setConfirmRemoval]=useState<{workspace:Workspace;action:"disable"|"unlink"}>();
  const [policyRecovery,setPolicyRecovery]=useState<PolicyUpdate>();
  const [editingHandle,setEditingHandle]=useState<string>();
  const [memberWorkspace,setMemberWorkspace]=useState<string>();
  const [memberQuery,setMemberQuery]=useState("");
  const [memberPage,setMemberPage]=useState<MemberPage>();
  const searchedQuery=useRef("");
  const removalButton=useRef<HTMLButtonElement|null>(null);
  const mentionButton=useRef<HTMLButtonElement|null>(null);
  const mentionInput=useRef<HTMLInputElement>(null);
  const cancelRemoval=useRef<HTMLButtonElement>(null);
  const heading=useRef<HTMLHeadingElement>(null);
  const attempts=useRef(new Map<string,string>());
  const mounted=useRef(false);
  const pending=useRef(false);
  const request=(method:string,input:Record<string,unknown>={})=>
    desktop.settings("bots",{method,bot_id:botId,...input});

  async function load() {
    const result:Directory=await request("access_linear_list");
    if (mounted.current) setDirectory(result);
  }
  async function perform(action:()=>Promise<void>) {
    if (pending.current) return;
    pending.current=true;
    setBusy(true);
    setFeedback("");
    setError("");
    try { await action(); }
    catch (cause) { if (mounted.current) setError((cause as Error).message); }
    finally { pending.current=false; if (mounted.current) setBusy(false); }
  }
  useEffect(()=>{
    mounted.current=true;
    void perform(load);
    return ()=>{mounted.current=false;};
  },[]);
  useEffect(()=>{if(confirmRemoval) cancelRemoval.current?.focus();},[confirmRemoval]);
  useEffect(()=>{if(editingHandle) mentionInput.current?.focus();},[editingHandle]);

  async function applyPolicy(update:PolicyUpdate) {
    try {
      await request("access_linear_policy",update);
    } catch (cause) {
      if (mounted.current) {
        const code=(cause as {code?:string}).code;
        setPolicyRecovery(code==="revision_conflict" ? undefined : update);
      }
      throw cause;
    }
    if (!mounted.current) return;
    setPolicyRecovery(undefined);
    setConfirmRemoval(undefined);
    await load();
    if (mounted.current && update.action==="set_handle") {
      setEditingHandle(undefined);
      setFeedback("已保存 Linear 提及名称。");
      heading.current?.focus();
    }
    if (mounted.current && (update.action==="disable"||update.action==="unlink")) {
      if (memberWorkspace===update.workspace_id) setMemberWorkspace(undefined);
      heading.current?.focus();
    }
  }
  function changePolicy(workspace:Workspace,action:PolicyAction,fields:{member_id?:string;handle?:string}={}) {
    const update={workspace_id:workspace.workspace_id,action,
      ...fields,
      expected_revision:workspace.revision,operation_key:crypto.randomUUID().replaceAll("-","")};
    return perform(()=>applyPolicy(update));
  }
  function askRemoval(workspace:Workspace,action:"disable"|"unlink",button:HTMLButtonElement) {
    removalButton.current=button;
    setConfirmRemoval({workspace,action});
  }
  async function searchMembers(workspaceId:string, cursor:string|null=null) {
    const query=cursor?searchedQuery.current:memberQuery.trim();
    if (!cursor) setMemberPage(undefined);
    const page:MemberPage=await request("access_linear_members",{workspace_id:workspaceId,query,cursor});
    if (!mounted.current) return;
    searchedQuery.current=query;
    setMemberPage(previous=>cursor&&previous
      ?{...page,members:[...previous.members,...page.members.filter(member=>!previous.members.some(other=>other.id===member.id))]}
      :page);
  }

  // 未收到首次回执时，本次设置页仍沿原键接续。已保存流程由目录回读。
  function operation(workspaceId?:string) {
    return directory?.operations.find(row=>workspaceId
      ?row.actor==="app"&&row.workspace_id===workspaceId:row.actor==="user");
  }
  function isPending(row?:Authorization) {
    return row?.phase==="prepared"||row?.phase==="exchanging";
  }
  async function authorize(workspaceId?:string, copy=false) {
    const scope=workspaceId??"user", prior=operation(workspaceId);
    const key=isPending(prior)?prior?.operation_key:attempts.current.get(scope);
    const operation_key=key??crypto.randomUUID().replaceAll("-","");
    attempts.current.set(scope,operation_key);
    const result=await request(copy?"access_linear_admin_link":"access_linear_connect",{
      operation_key,...(workspaceId?{workspace_id:workspaceId}:{})
    });
    attempts.current.delete(scope);
    if (!mounted.current) return;
    if (copy&&result.phase==="prepared") {
      await navigator.clipboard.writeText(result.authorization_url);
      if (mounted.current) setFeedback("已复制管理员安装链接。");
    } else if (result.phase==="prepared") {
      setFeedback("在浏览器完成授权后，返回刷新。");
    }
    await load();
  }

  function flowStatus(row?:Authorization) {
    if (row?.phase==="exchanging") return "正在核对授权";
    if (row?.phase==="prepared") return "等待浏览器授权";
    if (row?.phase==="refused") return "原授权未完成";
    if (row?.phase==="expired") return "原授权已过期";
    if (row?.phase==="unknown") return "原授权结果待核对";
  }

  return <section aria-label="Linear" aria-busy={busy}>
    <header className="bot-upkeep-header">
      <h4 ref={heading} tabIndex={-1}>Linear</h4>
      <div className="bot-upkeep-actions">
        {directory?.configured&&<button type="button" disabled={!active||busy||operation()?.phase==="exchanging"}
          onClick={()=>void perform(()=>authorize())}>
          {isPending(operation())?"继续授权":directory.workspaces.length?"连接其他工作区":"连接 Linear"}
        </button>}
        <button type="button" disabled={busy} onClick={()=>void perform(load)}>刷新 Linear</button>
      </div>
    </header>
    {directory?.configured===false&&<p>当前河图服务未配置 Linear。</p>}
    {flowStatus(operation())&&<p>{flowStatus(operation())}</p>}
    {directory?.workspaces.map(workspace=>{
      const original=operation(workspace.workspace_id);
      return <React.Fragment key={workspace.workspace_id}><div className="bot-upkeep-field">
        <div className="bot-upkeep-copy">
          <strong>{workspace.workspace_name}</strong>
          <p>{workspace.user_name}，{workspace.installed?"应用已安装":"等待管理员安装"}</p>
          {workspace.enabled&&<p>{workspace.default_bot_id===botId?"此 Bot 接收我的默认请求":"此 Bot 已启用"}</p>}
          {workspace.enabled&&!workspace.host_bound&&<p>此 Bot 等待绑定执行设备。</p>}
          {workspace.host_bound&&workspace.handle&&<>
            <p><code>@Hetu {workspace.handle}</code></p>
            <p><code>bot:{workspace.handle}</code></p>
          </>}
          {flowStatus(original)&&<p>{flowStatus(original)}</p>}
        </div>
        <div className="bot-upkeep-actions">
          {!workspace.installed?<><button type="button" disabled={!active||busy||original?.phase==="exchanging"}
            aria-label={"安装 Linear 应用到 "+workspace.workspace_name}
            onClick={()=>void perform(()=>authorize(workspace.workspace_id))}>安装应用</button>
          <button type="button" disabled={!active||busy||original?.phase==="exchanging"}
            aria-label={"复制 "+workspace.workspace_name+" 的管理员安装链接"}
            onClick={()=>void perform(()=>authorize(workspace.workspace_id,true))}>复制管理员链接</button></>:workspace.enabled?<>
            <button type="button" disabled={!active||busy||!!policyRecovery}
              onClick={()=>void changePolicy(workspace,workspace.default_bot_id===botId?"clear_default":"set_default")}>
              {workspace.default_bot_id===botId?"取消默认 Bot":"设为默认 Bot"}
            </button>
            {!workspace.host_bound&&<button type="button" disabled={!active||busy||!!policyRecovery}
              onClick={()=>void changePolicy(workspace,"enable")}>绑定此设备</button>}
            {workspace.host_bound&&<button type="button" disabled={!active||busy||!!policyRecovery}
              aria-expanded={editingHandle===workspace.workspace_id}
              onClick={event=>{
                mentionButton.current=event.currentTarget;
                setEditingHandle(current=>current===workspace.workspace_id?undefined:workspace.workspace_id);
              }}>
              {workspace.handle?"修改提及名称":"设置提及名称"}
            </button>}
            <button type="button" disabled={busy||!!policyRecovery}
              aria-label={"从 "+workspace.workspace_name+" 移除此 Bot"}
              onClick={event=>askRemoval(workspace,"disable",event.currentTarget)}>移除 Bot</button>
            <button type="button" disabled={busy} aria-expanded={memberWorkspace===workspace.workspace_id}
              onClick={()=>{
                setMemberWorkspace(current=>current===workspace.workspace_id?undefined:workspace.workspace_id);
                setMemberQuery("");
                setMemberPage(undefined);
              }}>谁可以提问</button>
          </>:<button type="button" disabled={!active||busy||!!policyRecovery}
            onClick={()=>void changePolicy(workspace,"enable")}>启用 Bot</button>}
          <button type="button" disabled={busy||!!policyRecovery} aria-label={"解除 "+workspace.workspace_name+" 的关联"}
            onClick={event=>askRemoval(workspace,"unlink",event.currentTarget)}>解除关联</button>
        </div>
      </div>
      {workspace.host_bound&&editingHandle===workspace.workspace_id&&<form className="bot-upkeep-field"
        onKeyDown={event=>{
          if(event.key!=="Escape"||event.nativeEvent.isComposing||busy||policyRecovery)return;
          event.preventDefault();
          event.stopPropagation();
          setEditingHandle(undefined);
          mentionButton.current?.focus();
        }}
        onSubmit={event=>{
          event.preventDefault();
          const handle=String(new FormData(event.currentTarget).get("handle")??"");
          void changePolicy(workspace,"set_handle",{handle});
        }}>
        <label>Linear 提及名称<input ref={mentionInput} name="handle" defaultValue={workspace.handle??""}
          required pattern="[a-z](?:[a-z0-9]|-){1,31}" maxLength={32}
          title="2 至 32 个小写字母、数字或连字符，以字母开头"
          disabled={!active||busy||!!policyRecovery}/></label>
        <button type="submit" disabled={!active||busy||!!policyRecovery}>保存提及名称</button>
      </form>}
      {workspace.enabled&&memberWorkspace===workspace.workspace_id&&<section aria-label={workspace.workspace_name+" 的成员"}>
        {(workspace.members??[]).map(member=><div className="bot-upkeep-field" key={member.id}>
          <span>{member.name}{member.guest?"（访客）":""}</span>
          <button type="button" disabled={busy||!!policyRecovery} aria-label={"撤回 "+member.name+" 的访问权限"}
            onClick={()=>void changePolicy(workspace,"revoke",{member_id:member.id})}>撤回访问</button>
        </div>)}
        <form className="bot-upkeep-field" onSubmit={event=>{event.preventDefault();
          void perform(()=>searchMembers(workspace.workspace_id));}}>
          <label>搜索成员<input type="search" value={memberQuery} maxLength={120}
            disabled={busy||!active} onChange={event=>{setMemberQuery(event.currentTarget.value);setMemberPage(undefined);}}/></label>
          <button type="submit" disabled={!active||busy}>搜索</button>
        </form>
        {memberPage&&memberPage.members.length===0&&<p>没有找到成员。</p>}
        {memberPage?.members.map(member=><div className="bot-upkeep-field" key={member.id}>
          <span>{member.name}{member.guest?"（访客）":""}</span>
          {(workspace.members??[]).some(person=>person.id===member.id)?<span>已获准</span>
            :<button type="button" disabled={!active||busy||!!policyRecovery} aria-label={"允许 "+member.name+" 提问"}
              onClick={()=>void changePolicy(workspace,"grant",{member_id:member.id})}>允许提问</button>}
        </div>)}
        {memberPage?.next_cursor&&<button type="button" disabled={busy}
          onClick={()=>void perform(()=>searchMembers(workspace.workspace_id,memberPage.next_cursor))}>更多成员</button>}
        <button type="button" disabled={!active||busy||original?.phase==="exchanging"}
          onClick={()=>void perform(()=>authorize(workspace.workspace_id,true))}>复制应用重新授权链接</button>
      </section>}
      {confirmRemoval?.workspace.workspace_id===workspace.workspace_id&&<div className="bot-upkeep-field">
        <p>{confirmRemoval.action==="unlink"?("解除 "+workspace.workspace_name+" 的关联会清除该工作区的 Bot 和成员设置。")
          :("从 "+workspace.workspace_name+" 移除此 Bot？")}</p>
        <div className="bot-upkeep-actions">
          <button ref={cancelRemoval} type="button" disabled={busy}
            onClick={()=>{setConfirmRemoval(undefined);removalButton.current?.focus();}}>取消</button>
          <button type="button" disabled={busy||!!policyRecovery}
            onClick={()=>void changePolicy(confirmRemoval.workspace,confirmRemoval.action)}>
            {confirmRemoval.action==="unlink"?"确认解除关联":"确认移除"}</button>
        </div>
      </div>}
      </React.Fragment>;
    })}
    {policyRecovery&&<button type="button" disabled={busy}
      onClick={()=>void perform(()=>applyPolicy(policyRecovery))}>核对原设置</button>}
    {error&&<p role="alert">{error}</p>}
    {feedback&&<p role="status">{feedback}</p>}
  </section>;
}
