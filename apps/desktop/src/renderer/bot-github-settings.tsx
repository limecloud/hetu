import React, {useEffect, useRef, useState} from "react";
import {desktop} from "./bridge.ts";
import {BotGitHubMembers} from "./bot-github-members.tsx";

type Operation = {
  operation_key:string;
  phase:"prepared"|"exchanging"|"ready"|"confirmed"|"refused"|"unknown"|"expired";
  user_id:string|null;
  login:string|null;
  expected_user_id:string|null;
};
type Account = {
  user_id:string;
  login:string;
  checked_at:number;
  revision:number;
  installations:Installation[];
  default_bot_id?:string|null;
  default_revision?:string|null;
  default_choices?:{id:string;name:string}[];
};
type Installation = {id:string;account:string;selection:"all"|"selected";repository_count:number|null};
type RepositoryPage = {repositories:string[];next_offset:number|null};
type Policy = {revision:string|null;enabled:boolean;excluded_installations:string[];handle?:string|null;public_handle?:string};
type PolicyChange = {
  action:"enable"|"disable"|"remove_installation"|"restore_installation"|"set_handle";
  installation_id:string|null;
  expected_revision:string|null;
  operation_key:string;
  handle?:string;
};
type Directory = {configured:boolean;accounts:Account[];operations:Operation[];policy?:Policy;mention?:string};
type DefaultChange = {target_bot_id:string|null;user_id:string;link_revision:number;
  expected_revision:string|null;operation_key:string};

function GitHubRepositoryGroup({installation,read,action}:{
  installation:Installation;read:(offset:number)=>Promise<RepositoryPage>;action?:React.ReactNode;
}) {
  const [expanded,setExpanded] = useState(false);
  const [page,setPage] = useState<RepositoryPage>();
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const count = installation.repository_count;
  async function load(offset:number) {
    setBusy(true);
    setError("");
    try {
      const next = await read(offset);
      setPage(previous => ({...next,repositories:[...(offset ? previous?.repositories ?? [] : []),...next.repositories]}));
    } catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }
  if (installation.selection === "all") return <li>{installation.account}（所有仓库）{action}</li>;
  if (count == null) return <li>{installation.account}（选定仓库，名单待核对）{action}</li>;
  return <li>
    <button type="button" aria-expanded={expanded} onClick={() => {
      setExpanded(!expanded);
      if (!expanded && !page && !busy) void load(0);
    }}>{installation.account}（{count} 个仓库）</button>
    {action}
    {expanded && <div aria-busy={busy}>
      {page?.repositories.length ? <ul>{page.repositories.map(name => <li key={name}>{name}</li>)}</ul> : null}
      {page && !page.repositories.length && <p>此账号在该安装下没有可访问的仓库。</p>}
      {busy && <p role="status">正在读取仓库…</p>}
      {error && <p role="alert">{error}</p>}
      {(error || page?.next_offset != null) && <button type="button" disabled={busy}
        onClick={() => void load(page?.next_offset ?? 0)}>{error ? "重试读取仓库" : "加载更多仓库"}</button>}
    </div>}
  </li>;
}

export function BotGitHubSettings({botId,active}:{botId:string;active:boolean}) {
  const [directory,setDirectory] = useState<Directory>();
  const [status,setStatus] = useState("");
  const [error,setError] = useState("");
  const [busy,setBusy] = useState(false);
  const [removing,setRemoving] = useState<{account:Account;key:string;uncertain:boolean}>();
  const [pendingPolicy,setPendingPolicy] = useState<{change:PolicyChange;label:string;uncertain:boolean}>();
  const [pendingDefault,setPendingDefault] = useState<DefaultChange>();
  const [handleDraft,setHandleDraft] = useState<string>();
  const mounted = useRef(false);
  const pending = useRef(false);
  const attempts = useRef(new Map<string|null,string>());
  const heading = useRef<HTMLHeadingElement>(null);
  const cancelRemove = useRef<HTMLButtonElement>(null);
  const removeButton = useRef<HTMLButtonElement|null>(null);
  const cancelPolicy = useRef<HTMLButtonElement>(null);
  const policyButton = useRef<HTMLButtonElement|null>(null);
  const request = (method:string,input:Record<string,unknown> = {}) =>
    desktop.settings("bots",{method:"access_github_"+method,bot_id:botId,...input});

  async function load() {
    const data:Directory = await request("list");
    if (mounted.current) setDirectory(data);
  }

  async function perform(action:()=>Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setStatus("");
    setError("");
    try { await action(); }
    catch (cause) { if (mounted.current) setError((cause as Error).message); }
    finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  useEffect(() => {
    mounted.current = true;
    void perform(load);
    return () => { mounted.current = false; };
  },[]);
  useEffect(() => { if (removing && !removing.uncertain) cancelRemove.current?.focus(); },[removing]);
  useEffect(() => { if (pendingPolicy && !pendingPolicy.uncertain) cancelPolicy.current?.focus(); },[pendingPolicy]);

  function latest(userId:string|null = null) {
    return directory?.operations.find(row => row.expected_user_id === userId);
  }

  async function connect(userId:string|null = null) {
    const previous = latest(userId);
    if (previous?.phase === "exchanging" || previous?.phase === "ready") return;
    const key = previous?.phase === "prepared" ? previous.operation_key
      : attempts.current.get(userId) ?? crypto.randomUUID().replaceAll("-","");
    attempts.current.set(userId,key);
    const receipt:Operation = await request("connect",{operation_key:key,...(userId ? {user_id:userId} : {})});
    attempts.current.delete(userId);
    if (mounted.current && receipt.phase === "prepared") setStatus("在浏览器完成授权后，返回河图刷新。");
    await load();
  }

  async function confirm(row:Operation) {
    await request("confirm",{operation_key:row.operation_key,user_id:row.user_id});
    await load();
    if (mounted.current) {
      setStatus("已核对 GitHub 账号和安装。");
      heading.current?.focus();
    }
  }

  async function unlink(target:NonNullable<typeof removing>) {
    try {
      await request("unlink",{operation_key:target.key,user_id:target.account.user_id,revision:target.account.revision});
    } catch (cause) {
      if (mounted.current) setRemoving({...target,uncertain:true});
      throw cause;
    }
    if (!mounted.current) return;
    setRemoving(undefined);
    await load();
    if (mounted.current) {
      setStatus("已解除 GitHub 关联。");
      heading.current?.focus();
    }
  }

  async function applyPolicy(target:NonNullable<typeof pendingPolicy>) {
    try {
      await request("policy",target.change);
    } catch (cause) {
      if (mounted.current) {
        if (["revision_conflict","invalid_input"].includes((cause as {code?:string}).code ?? "")) setPendingPolicy(undefined);
        else setPendingPolicy({...target,uncertain:true});
      }
      throw cause;
    }
    if (!mounted.current) return;
    setPendingPolicy(undefined);
    await load();
    if (target.change.action === "set_handle") setHandleDraft(undefined);
    heading.current?.focus();
  }

  function makePolicyChange(action:PolicyChange["action"],installation:Installation|null,label:string,button:HTMLButtonElement) {
    const target = {label,uncertain:false,change:{
      action,installation_id:installation?.id ?? null,expected_revision:directory?.policy?.revision ?? null,
      operation_key:crypto.randomUUID().replaceAll("-",""),
    }};
    policyButton.current = button;
    if (action === "enable" || action === "restore_installation") void perform(() => applyPolicy(target));
    else setPendingPolicy(target);
  }

  async function setDefault(change:DefaultChange) {
    try {
      await request("default",{...change,bot_id:change.target_bot_id ?? botId});
    } catch (cause) {
      if (mounted.current && (cause as {code?:string}).code !== "revision_conflict") setPendingDefault(change);
      else if (mounted.current) {
        setPendingDefault(undefined);
        await load();
      }
      throw cause;
    }
    if (!mounted.current) return;
    setPendingDefault(undefined);
    await load();
  }

  function renderOperation(row?:Operation) {
    if (!row || row.phase === "confirmed") return null;
    if (row.phase === "ready") return <div className="bot-upkeep-field">
      <p>确认关联 @{row.login}</p>
      <button type="button" disabled={!active||busy} onClick={() => void perform(() => confirm(row))}>
        {row.expected_user_id ? "确认安装范围" : "关联此账号"}
      </button>
    </div>;
    const messages = {prepared:"等待浏览器授权",exchanging:"正在核对授权",refused:"原授权未完成",
      unknown:"原授权结果待核对",expired:"原授权已过期"};
    return <p>{messages[row.phase]}</p>;
  }

  const original = latest();
  const policy = directory?.policy;
  const hasInstallations = directory?.accounts.some(account => account.installations.length);
  const policyStatus = policy?.enabled
    ? hasInstallations ? "已为此 Bot 启用 GitHub" : "等待可用的 GitHub App 安装"
    : "此 Bot 的 GitHub 未启用";
  return <section aria-label="GitHub" aria-busy={busy}>
    <header className="bot-upkeep-header">
      <h4 ref={heading} tabIndex={-1}>GitHub</h4>
      <div className="bot-upkeep-actions">
        {directory?.configured && <button type="button"
          disabled={!active||busy||original?.phase==="ready"||original?.phase==="exchanging"}
          onClick={() => void perform(() => connect())}>
          {original?.phase==="prepared" ? "继续授权" : directory.accounts.length ? "关联其他账号" : "关联 GitHub"}
        </button>}
        <button type="button" disabled={busy} onClick={() => void perform(load)}>刷新 GitHub</button>
      </div>
    </header>
    {directory?.configured===false && <p>当前河图服务未配置 GitHub。</p>}
    {renderOperation(original)}
    {policy && (hasInstallations || policy.enabled) && <div className="bot-upkeep-field">
      <p>{policyStatus}</p>
      <button type="button" disabled={busy||!!pendingPolicy||(!policy.enabled&&!active)} onClick={event =>
        makePolicyChange(policy.enabled ? "disable" : "enable",null,"此 Bot 的 GitHub",event.currentTarget)}>
        {policy.enabled ? "停用 GitHub" : "为此 Bot 启用 GitHub"}
      </button>
    </div>}
    {policy?.enabled && directory?.mention && <form className="bot-upkeep-field" onSubmit={event => {
      event.preventDefault();
      const handle=handleDraft?.trim();
      if (!handle || !event.currentTarget.reportValidity()) return;
      void perform(() => applyPolicy({label:"GitHub 提及名称",uncertain:false,change:{
        action:"set_handle",installation_id:null,expected_revision:policy.revision,handle,
        operation_key:crypto.randomUUID().replaceAll("-",""),
      }}));
    }}>
      <label>GitHub 提及名称
        <input required pattern={"[a-z][a-z0-9\\-]{1,31}"} value={handleDraft ?? policy.handle ?? ""}
          disabled={busy||!active||!!pendingPolicy} onChange={event => setHandleDraft(event.currentTarget.value)}/>
      </label>
      <button type="submit" disabled={busy||!active||!!pendingPolicy||handleDraft===undefined||handleDraft===policy.handle}>保存提及名称</button>
      {(policy.handle || policy.public_handle) && <code>{directory.mention} {policy.handle ?? policy.public_handle}</code>}
      {policy.handle && policy.public_handle && <details>
        <summary>区分重名 Bot</summary>
        <code>{directory.mention} {policy.public_handle}</code>
      </details>}
    </form>}
    {directory?.accounts.map(account => {
      const operation = latest(account.user_id);
      return <React.Fragment key={account.user_id}>
        <div className="bot-upkeep-field">
          <div className="bot-upkeep-copy">
            <strong>@{account.login}</strong>
            {account.default_choices && (account.default_bot_id || account.default_choices.length > 0) &&
              <label>默认 Bot
                <select aria-label={"@"+account.login+" 的默认 Bot"} value={account.default_bot_id ?? ""}
                  disabled={busy||!!pendingDefault} onChange={event => {
                    const target = event.currentTarget.value || null;
                    void perform(() => setDefault({target_bot_id:target,user_id:account.user_id,link_revision:account.revision,
                      expected_revision:account.default_revision ?? null,operation_key:crypto.randomUUID().replaceAll("-","")}));
                  }}>
                  <option value="">每次选择</option>
                  {account.default_choices.map(choice => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
                  {account.default_bot_id && !account.default_choices.some(choice => choice.id === account.default_bot_id) &&
                    <option value={account.default_bot_id} disabled>其他设备上的 Bot</option>}
                </select>
              </label>}
            {pendingDefault?.user_id === account.user_id && <button type="button" disabled={busy}
              onClick={() => void perform(() => setDefault(pendingDefault))}>核对原默认设置</button>}
            <p>安装核对于 {new Date(account.checked_at*1000).toLocaleString()}</p>
            {account.installations.length ? <ul>{account.installations.map(installation =>
              <GitHubRepositoryGroup key={installation.id+":"+account.revision} installation={installation}
                read={offset => request("repositories",{installation_id:installation.id,user_id:account.user_id,
                  revision:account.revision,offset})}
                action={policy?.enabled && <><button type="button" disabled={busy||!!pendingPolicy||
                  (!active&&policy.excluded_installations.includes(installation.id))}
                  aria-label={(policy.excluded_installations.includes(installation.id) ? "加回 " : "从此 Bot 移除 ")+installation.account}
                  onClick={event => makePolicyChange(
                    policy.excluded_installations.includes(installation.id) ? "restore_installation" : "remove_installation",
                    installation,installation.account,event.currentTarget)}>
                  {policy.excluded_installations.includes(installation.id) ? "加回" : "移除"}
                </button>
                {!policy.excluded_installations.includes(installation.id) &&
                  <BotGitHubMembers installation={installation} active={active} request={request}/>}
                </>}/>
            )}</ul> : <p>上次核对时没有可见的 App 安装。</p>}
          </div>
          <div className="bot-upkeep-actions">
            <button type="button" disabled={!active||busy} onClick={() => void perform(async () => {
              await request("install");
              if (mounted.current) setStatus("安装完成后，选择“核对安装”。");
            })}>安装 GitHub App</button>
            <button type="button" disabled={!active||busy||operation?.phase==="ready"||operation?.phase==="exchanging"}
              aria-label={"核对 "+account.login+" 的安装"} onClick={() => void perform(() => connect(account.user_id))}>
              {operation?.phase==="prepared" ? "继续核对安装" : "核对安装"}
            </button>
            <button type="button" disabled={busy||!!removing} aria-label={"解除 "+account.login+" 的关联"}
              onClick={event => {
                removeButton.current = event.currentTarget;
                setRemoving({account,key:crypto.randomUUID().replaceAll("-",""),uncertain:false});
              }}>解除关联</button>
          </div>
        </div>
        {renderOperation(operation)}
      </React.Fragment>;
    })}
    {removing && <div className="bot-upkeep-field" aria-label="解除 GitHub 关联">
      <p>{removing.uncertain ? "解除结果待核对" : "解除关联"} @{removing.account.login}</p>
      {!removing.uncertain && <button type="button" ref={cancelRemove} disabled={busy} onClick={() => {
        setRemoving(undefined);
        requestAnimationFrame(() => removeButton.current?.focus());
      }}>取消</button>}
      <button type="button" disabled={busy} onClick={() => void perform(() => unlink(removing))}>
        {removing.uncertain ? "核对原解除" : "确认解除"}
      </button>
    </div>}
    {pendingPolicy && <div className="bot-upkeep-field" aria-label="确认 GitHub 设置">
      <p>{pendingPolicy.uncertain ? "原设置待核对" : "停用 "+pendingPolicy.label}</p>
      {!pendingPolicy.uncertain && <button type="button" ref={cancelPolicy} disabled={busy} onClick={() => {
        setPendingPolicy(undefined);
        requestAnimationFrame(() => policyButton.current?.focus());
      }}>取消</button>}
      <button type="button" disabled={busy} onClick={() => void perform(() => applyPolicy(pendingPolicy))}>
        {pendingPolicy.uncertain ? "核对原设置" : "确认停用"}
      </button>
    </div>}
    {status && <p role="status">{status}</p>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
