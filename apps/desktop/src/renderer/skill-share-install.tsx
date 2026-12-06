import React, { useEffect, useState } from "react";
import type { ManagedSkillInstall, SkillInstallPlan, SkillInstallReceipt, SkillInstallTarget, SkillRemovalPlan, SkillShareReview } from "../shared/skill-share.ts";
import { desktop } from "./bridge.ts";

const request = (method: string, data: Record<string, unknown> = {}) => desktop.settings("skill_share", { method, ...data });
const skillState = { new: "将安装", update: "将更新", pending: "待写入", installed: "已写入", updated: "已更新",
  replaced: "已替换", unchanged: "已一致", conflict: "保留本地内容", restored: "已恢复原版本", removed: "已移除" };
const managedState = { unchanged: "已安装", modified: "本地已修改", missing: "文件缺失", unavailable: "位置不可用" };
const placementStatus = { linked: "已关联", existing: "已有链接", copied: "副本已写入", "existing-copy": "副本已一致",
  preserved: "保留本地项", removed: "已移除" };

export function SkillShareInstallStatus({ revision }: { revision: number }) {
  const [receipt, setReceipt] = useState<SkillInstallReceipt | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [showManaged, setShowManaged] = useState(false);
  const [managed, setManaged] = useState<ManagedSkillInstall[]>();
  const [removal, setRemoval] = useState<SkillRemovalPlan>();
  const [managedRevision, setManagedRevision] = useState(0);
  useEffect(() => {
    let mounted = true;
    void request("install_status").then(value => {
      if (mounted) setReceipt(value);
    }, failure => { if (mounted) setError(failure.message); });
    return () => { mounted = false; };
  }, [revision]);
  useEffect(() => {
    if (!showManaged) return;
    let mounted = true;
    void request("install_managed").then(value => { if (mounted) setManaged(value); },
      failure => { if (mounted) setError(failure.message); });
    return () => { mounted = false; };
  }, [showManaged, revision, managedRevision]);

  async function remove(id?: string) {
    setBusy(true);
    setError("");
    try {
      if (id) setRemoval(await request("install_remove_prepare", { id }));
      else if (removal) {
        setReceipt(await request("install_remove_apply", { plan_id: removal.plan_id }));
        setRemoval(undefined);
      }
    } catch (failure) {
      setError((failure as Error).message);
      if (!id) {
        const status = await request("install_status").catch(() => null);
        if (status?.operation_id === removal?.plan_id) { setReceipt(status); setRemoval(undefined); }
      }
    } finally { setBusy(false); setManagedRevision(value => value + 1); }
  }
  async function resume() {
    setBusy(true);
    setError("");
    try { setReceipt(await request("install_resume", { operation_id: receipt?.operation_id })); }
    catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); setManagedRevision(value => value + 1); }
  }

  return <>
    {receipt && <div className="bot-inset-group" aria-label="技能安装结果">
      <p role="status">{receipt.package_name} {receipt.action === "remove"
        ? receipt.state === "pending" ? "移除待继续" : "移除已核对"
        : receipt.state === "pending" ? "安装待继续" : "安装已核对"}</p>
      <p><code>{receipt.directory}</code></p>
      <ul className="bot-share-list">{receipt.skills.map(row => <li key={row.name}>
        {row.name} {skillState[row.state]}
        {row.placements?.map(placement => <p key={placement.directory}>{placement.label} {placementStatus[placement.status]} <code>{placement.directory}</code></p>)}
      </li>)}</ul>
      {receipt.state === "pending" ? <button type="button" disabled={busy} onClick={() => void resume()}>{receipt.action === "remove" ? "继续原移除" : "继续原安装"}</button> :
        receipt.skills.some(row => row.state === "installed" || row.state === "updated" || row.state === "replaced") && <p>可在 Codex、Gemini CLI、OpenCode 和 Pi 的技能目录中查看。</p>}
    </div>}
    <details className="bot-inset-group" onToggle={event => setShowManaged(event.currentTarget.open)}>
      <summary>已安装的共享技能</summary>
      {!managed ? <p role="status">正在核对…</p> : managed.length ? <ul className="bot-share-list">{managed.map(row => <li key={row.id}>
        <p>{row.name} {managedState[row.state]}</p><code>{row.directory}</code>
        {row.placements?.map(placement => <p key={placement.directory}>{placement.label} <code>{placement.directory}</code></p>)}
        {row.state === "unchanged" && <button type="button" disabled={busy || receipt?.state === "pending"} onClick={() => void remove(row.id)}>移除 {row.name}</button>}
      </li>)}</ul> : <p>暂无安装记录。</p>}
      {removal && <section aria-label="核对技能移除">
        <p>移除 {removal.name} <code>{removal.directory}</code></p>
        {removal.placements?.map(placement => <p key={placement.directory}>{placement.label} <code>{placement.directory}</code></p>)}
        <button type="button" disabled={busy} onClick={() => setRemoval(undefined)}>取消</button>
        <button type="button" disabled={busy} onClick={() => void remove()}>确认移除</button>
      </section>}
    </details>
    {error && <p role="alert">{error}</p>}
  </>;
}

export function SkillShareInstallForm({ review, onSettled }: { review: SkillShareReview; onSettled(): void }) {
  const [targets, setTargets] = useState<SkillInstallTarget[]>([]);
  const [selected, setSelected] = useState(() => review.skills.map(skill => skill.name));
  const [target, setTarget] = useState("");
  const [providers, setProviders] = useState<string[]>([]);
  const choices = targets.find(row => row.id === target)?.providers ?? [];
  const [plan, setPlan] = useState<SkillInstallPlan>();
  const [replace, setReplace] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let mounted = true;
    void request("install_targets").then(value => { if (mounted) setTargets(value); },
      failure => { if (mounted) setError(failure.message); });
    return () => { mounted = false; };
  }, []);

  async function prepare(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setPlan(undefined);
    setReplace([]);
    setError("");
    try { setPlan(await request("install_prepare", { review_id: review.review_id, target_id: target, selected, providers })); }
    catch (failure) { setError((failure as Error).message); }
    finally { setBusy(false); }
  }

  async function install() {
    if (!plan) return;
    setBusy(true);
    setError("");
    try {
      await request("install_apply", { plan_id: plan.plan_id, ...(replace.length ? { replace } : {}) });
      setPlan(undefined);
    } catch (failure) { setError((failure as Error).message); }
    finally {
      setBusy(false);
      onSettled();
    }
  }

  return <>
    {!!targets.length && <form className="bot-field-editor" aria-label="安装共享技能" onSubmit={event => void prepare(event)}>
      <label>安装到<select required value={target} disabled={busy} onChange={event => {
        setTarget(event.target.value);
        setProviders([]);
        setPlan(undefined);
      }}>
        <option value="">选择范围</option>
        {targets.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
      </select></label>
      {!!choices.length && <fieldset disabled={busy}>
        <legend>同时供这些引擎使用</legend>
        {choices.map(({ id, label }) => <label className="bot-share-choice" key={id}>
          <input type="checkbox" checked={providers.includes(id)} onChange={event => {
            setProviders(event.target.checked ? [...providers, id] : providers.filter(item => item !== id));
            setPlan(undefined);
          }}/>{label}
        </label>)}
      </fieldset>}
      <fieldset disabled={busy}>
        <legend>选择技能</legend>
        {review.skills.map(skill => <label className="bot-share-choice" key={skill.name}>
          <input type="checkbox" checked={selected.includes(skill.name)} onChange={event => {
            setSelected(event.target.checked ? [...selected, skill.name] : selected.filter(name => name !== skill.name));
            setPlan(undefined);
          }}/>{skill.name}
        </label>)}
      </fieldset>
      {plan && <section className="bot-inset-group" aria-label="安装预览">
        <p><code>{plan.directory}</code></p>
        {plan.placements?.map(placement => <p key={placement.directory}>{placement.label} <code>{placement.directory}</code></p>)}
        {plan.copy_updates?.map(placement => <p key={placement.directory}>更新 {placement.label} 副本 <code>{placement.directory}</code></p>)}
        <ul className="bot-share-list">{plan.skills.map(row => <li key={row.name}>
          {row.name} {replace.includes(row.name) ? "将替换" : skillState[row.state]}
        </li>)}</ul>
        {plan.skills.some(row => row.local_copy) && <fieldset disabled={busy}>
          <legend>处理本地副本</legend>
          <p>默认保留本地副本。勾选后会用分享版本替换该副本。</p>
          {plan.skills.map(({ name, local_copy }) => local_copy && <label className="bot-share-choice" key={name}>
            <input type="checkbox" checked={replace.includes(name)} onChange={event => {
              setReplace(event.target.checked ? [...replace, name] : replace.filter(item => item !== name));
            }}/>
            替换 {name} ({local_copy.kind === "modified" ? "已有本地修改" : "本地同名副本"}，{local_copy.files} 个文件)
          </label>)}
        </fieldset>}
      </section>}
      <footer>{plan ? <button type="button" disabled={busy || (!replace.length && !plan.skills.some(row =>
        row.state === "new" || row.state === "update" || (row.state === "unchanged" && plan.placements?.length)))} onClick={() => void install()}>
        确认安装
      </button> : <button type="submit" disabled={busy || !target || !selected.length}>核对安装</button>}</footer>
    </form>}
    {busy && <p role="status">正在核对或写入技能…</p>}
    {error && <p role="alert">{error}</p>}
  </>;
}
