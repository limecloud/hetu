import React, {useState} from "react";

type Person = {user_id:string;login:string;revision?:string|null};
type Member = Person & {revision:string};
type Directory = {policy_revision:string;members:Member[];match:Person|null};
type Change = {user_id:string;login:string|null;policy_revision:string;expected_revision:string|null;operation_key:string};

export function BotGitHubMembers({installation,active,request}:{
  installation:{id:string;account:string};
  active:boolean;
  request:(method:string,input:Record<string,unknown>)=>Promise<any>;
}) {
  const [open,setOpen] = useState(false);
  const [query,setQuery] = useState("");
  const [searched,setSearched] = useState(false);
  const [directory,setDirectory] = useState<Directory>();
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const [pending,setPending] = useState<Change>();

  async function read(exact:string|null) {
    const next:Directory = await request("members",{installation_id:installation.id,query:exact});
    setDirectory(next);
    setSearched(exact !== null);
  }

  async function perform(action:()=>Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (cause) { setError((cause as Error).message); }
    finally { setBusy(false); }
  }

  async function apply(change:Change) {
    try { await request("member",{installation_id:installation.id,...change}); }
    catch (cause) {
      if ((cause as {code?:string}).code === "revision_conflict") {
        setPending(undefined);
        await read(null);
      } else setPending(change);
      throw cause;
    }
    setPending(undefined);
    setQuery("");
    await read(null);
  }

  function change(person:Person, revoke?:Member) {
    if (!directory) return;
    void perform(() => apply({
      user_id:person.user_id,login:revoke ? null : person.login,policy_revision:directory.policy_revision,
      expected_revision:person.revision ?? null,operation_key:crypto.randomUUID().replaceAll("-",""),
    }));
  }

  return <>
    <button type="button" aria-label={installation.account+" 的提问权限"} aria-expanded={open} onClick={() => {
      setOpen(!open);
      if (!open && !pending) void perform(() => read(null));
    }}>谁可以提问</button>
    {open && <div aria-label={installation.account+" 的 GitHub 成员"} aria-busy={busy}>
      {active && <form onSubmit={event => {
        event.preventDefault();
        if (event.currentTarget.reportValidity()) void perform(() => read(query.trim()));
      }}>
        <label>GitHub 用户名
          <input required pattern={"[A-Za-z0-9][A-Za-z0-9_\\-]{0,38}"} value={query} disabled={busy||!!pending}
            onChange={event => {
              setQuery(event.currentTarget.value);
              setSearched(false);
              setDirectory(current => current && {...current,match:null});
            }}/>
        </label>
        <button type="submit" disabled={busy||!!pending}>查找用户</button>
      </form>}
      {searched && !directory?.match && <p>没有找到这个 GitHub 用户。</p>}
      {directory?.match && <div>
        <span>@{directory.match.login}</span>
        <button type="button" disabled={busy||!!pending||!active
          ||directory.members.some(member => member.user_id===directory.match?.user_id)}
          onClick={() => change(directory.match!)}>允许提问</button>
      </div>}
      {directory?.members.length ? <ul>{directory.members.map(member => <li key={member.user_id}>
        <span>@{member.login}</span>
        <button type="button" aria-label={"撤回 @"+member.login+" 的提问权限"} disabled={busy||!!pending}
          onClick={() => change(member,member)}>撤回</button>
      </li>)}</ul> : directory && <p>暂无已获准的成员。</p>}
      {pending && <button type="button" disabled={busy} onClick={() => void perform(() => apply(pending))}>核对原授权</button>}
      {error && <p role="alert">{error}</p>}
    </div>}
  </>;
}
