import React, {useEffect, useRef, useState} from "react";
import {sameWork, type WorkRef} from "@hetu/plugin-sdk";
import type {GroupOption, GroupProposal, GroupReview, ManagementRoute, ProposalGroup} from "../work-change-group.ts";
import {desktop} from "./bridge.ts";

type Work = {work_ref: WorkRef; title: string; archived?: boolean; unavailable?: boolean};
type Options = {options: GroupOption[]; next_cursor?: string};
const workKey = (work: WorkRef) => JSON.stringify([work.workspace_id, work.kind, work.object_id]);
const kindNames = {novel: "小说", drama: "剧本", video: "视频"};
const states: Record<string, string> = {
  pending: "待审阅", approved: "已批准，待执行", rejected: "已拒绝",
  executing: "执行结果待确认", executed: "已执行", unavailable: "暂时无法读取",
};

export function WorkChangeGroup({group, navigate, close}: {
  group: ProposalGroup; navigate: (route: ManagementRoute) => void; close: () => void;
}) {
  const [library, setLibrary] = useState<Work[]>([]);
  const [owner, setOwner] = useState(workKey(group.work_ref));
  const [page, setPage] = useState<Options>();
  const [choice, setChoice] = useState("");
  const [items, setItems] = useState(group.items);
  const [review, setReview] = useState<GroupReview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef(false);
  const pending = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const selected = library.find(row => workKey(row.work_ref) === owner);
  const option = page?.options.find(row => row.proposal_id === choice);
  const canReview = items.length > 1 && items.some(item => !sameWork(item.work_ref, items[0].work_ref));

  function workLabel(reference: WorkRef) {
    const item = library.find(row => sameWork(row.work_ref, reference));
    if (!item) return "作品登记不可用";
    const sameName = library.filter(other => other.title === item.title);
    const ordinal = sameName.findIndex(other => sameWork(other.work_ref, reference)) + 1;
    return sameName.length > 1 ? `${item.title}（${kindNames[reference.kind]} ${ordinal}）` : item.title;
  }

  async function run(task: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try { await task(); }
    catch (error) {
      if (active.current) setError(error instanceof Error ? error.message : "暂时无法读取方案。");
    } finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  }

  async function loadOptions(reference: WorkRef, cursor?: string) {
    const next: Options = await desktop.workChanges("groupOptions", {
      work_ref: reference, ...(cursor ? {cursor} : {}),
    });
    if (active.current) setPage(previous => ({
      ...next, options: cursor ? [...previous?.options ?? [], ...next.options] : next.options,
    }));
  }

  async function refreshReview() {
    setReview(undefined);
    const value: GroupReview = await desktop.workChanges("reviewGroup", {items});
    if (active.current) setReview(value);
  }

  useEffect(() => {
    active.current = true;
    heading.current?.focus();
    void run(async () => {
      const value = await desktop.state();
      if (!active.current) return;
      const works: Work[] = value.works ?? [];
      setLibrary(works);
      if (canReview) await refreshReview();
      if (works.some(row => sameWork(row.work_ref, group.work_ref) && !row.unavailable && !row.archived))
        await loadOptions(group.work_ref);
    });
    return () => { active.current = false; };
  }, []);

  function edit(next: GroupProposal[]) {
    setItems(next);
    setReview(undefined);
    setError("");
  }

  return <section className="work-change-group" aria-label="跨作品返工" aria-busy={busy}
    onKeyDown={event => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    }}>
    <h2 tabIndex={-1} ref={heading}>跨作品返工</h2>
    {error && <p role="alert">{error}</p>}
    {busy && <p role="status">正在读取固定方案…</p>}
    <div className="work-change-group-controls">
      <label>作品
        <select aria-label="作品" value={owner} disabled={busy} onChange={event => {
          const work = library.find(row => workKey(row.work_ref) === event.target.value);
          if (!work) return;
          setOwner(event.target.value);
          setChoice("");
          setPage(undefined);
          void run(() => loadOptions(work.work_ref));
        }}>
          {library.filter(row => !row.archived && !row.unavailable)
            .map(row => <option key={workKey(row.work_ref)} value={workKey(row.work_ref)}>{workLabel(row.work_ref)}</option>)}
        </select>
      </label>
      <label>固定方案
        <select aria-label="固定方案" value={choice} onChange={event => setChoice(event.target.value)} disabled={busy || !page?.options.length}>
          <option value="">选择方案</option>
          {page?.options.map(row => <option key={row.proposal_id} value={row.proposal_id}
            disabled={items.some(item => item.proposal_id === row.proposal_id)}>{row.summary}</option>)}
        </select>
      </label>
      <button disabled={busy || !selected || !option || items.length >= 8} onClick={() => {
        if (!selected || !option) return;
        edit([...items, {work_ref: selected.work_ref, proposal_id: option.proposal_id,
          proposal_sha256: option.proposal_sha256}]);
        setChoice("");
      }}>加入对照</button>
      {page?.next_cursor && selected && <button disabled={busy}
        onClick={() => void run(() => loadOptions(selected.work_ref, page.next_cursor))}>更多固定方案</button>}
      {!page && selected && !busy && <button
        onClick={() => void run(() => loadOptions(selected.work_ref))}>读取固定方案</button>}
    </div>
    {page && !page.options.length && !page.next_cursor && <p>此作品还没有成组变更方案。</p>}
    {items.length > 0 && <ol className="work-change-group-items">
      {items.map((proposal, index) => {
        const row = review?.items[index];
        const original = row?.restores && review?.items.find(other =>
          sameWork(other.work_ref, row.work_ref) && other.change_ref?.sha256 === row.restores?.sha256);
        return <li key={proposal.proposal_id}>
          <div>
            <strong>{workLabel(proposal.work_ref)}</strong>
            {row?.summary && <p>{row.summary}</p>}
            {row && <p>{states[row.state] ?? "状态待核对"}
              {row.state !== "executed" && (row.is_expired ? "，方案已过期"
                : row.is_current === false ? "，" + (row.plugin_blocker?.message ?? "作品已有更新") : "")}
            </p>}
            {original?.summary && <p>撤销「{original.summary}」</p>}
          </div>
          <div className="actions">
            {row && row.state !== "unavailable" && <button disabled={busy} onClick={() =>
              navigate({kind: "proposal", proposal, group: {...group, items}})}>打开原方案</button>}
            <button disabled={busy} onClick={() => edit(items.filter(item => item !== proposal))}>移出对照</button>
          </div>
        </li>;
      })}
    </ol>}
    <div className="actions">
      <button className="primary" disabled={!canReview || busy}
        onClick={() => void run(refreshReview)}>{review ? "刷新原方案状态" : "查看所选方案"}</button>
      <button onClick={close}>返回管理方案</button>
    </div>
    {review && <p role="status">{review.completed_count} 项已执行，共 {review.items.length} 项方案。</p>}
  </section>;
}
