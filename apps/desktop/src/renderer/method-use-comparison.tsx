import React, {useEffect, useRef, useState} from "react";
import {sameWork, type WorkRef} from "@hetu/plugin-sdk";
import {data, desktop, requestAgent} from "./bridge.ts";

type LibraryWork = {work_ref: WorkRef; title: string; author_name?: string; archived?: boolean; unavailable?: boolean};
type Counts = {trial: number; failed: number; declined: number; applied: number};
type Goal = Counts & {goal: string};
type Method = Counts & {method_sha256: string; evidence_sha256: string; applied_work_count?: number;
  applied_examples: {retained_method?: {title: string}}[]};
type Use = {use_ref: {sha256: string}; work_ref: WorkRef; goal?: string; outcome: keyof Counts; note?: string;
  evidence: {change_ref?: {change_id: string; sha256: string}; error_code?: string;
    retained_method?: {title: string; method_ref: {sha256: string}}}};
type Page<T> = {items: T[]; next?: string};
type Query = {comparison_work_refs: WorkRef[]; goals?: string[]};
type Replay = {
  work_ref: WorkRef;
  use_ref: Use["use_ref"];
  reproduced: boolean;
  original_preview_sha256: string;
  execution: {method_sha256: string};
};
type CheckedReplay = {result: Replay; included: boolean};

const labels = {trial: "试算", failed: "失败", declined: "未采用", applied: "应用"};
const workKinds = {novel: "小说", drama: "剧本", video: "视频"};
const maxMethods = 8;
const maxReplaySamples = 8;
const key = (work: WorkRef) => JSON.stringify([work.workspace_id, work.kind, work.object_id]);
const countLabel = (record: Counts) => (Object.keys(labels) as (keyof Counts)[])
  .map(kind => labels[kind] + " " + record[kind] + " 次").join("，");

async function read<T>(view: "goals" | "methods" | "uses", query: Query, cursor?: string, method_sha256?: string): Promise<Page<T>> {
  const result = data(await desktop.workChanges("methodUses", {...query, view, cursor, method_sha256}));
  return {items: result[view], next: result.next_cursor ?? undefined};
}

export function MethodUseComparison({work}: {work: WorkRef}) {
  const [library, setLibrary] = useState<LibraryWork[]>([]);
  const [works, setWorks] = useState<WorkRef[]>([]);
  const [goals, setGoals] = useState<Page<Goal>>();
  const [chosen, setChosen] = useState<string[]>([]);
  const [methods, setMethods] = useState<Page<Method>>();
  const [chosenMethods, setChosenMethods] = useState<string[]>([]);
  const [selected, setSelected] = useState<string>();
  const [uses, setUses] = useState<Page<Use>>();
  const [replays, setReplays] = useState<Record<string, CheckedReplay>>({});
  const [error, setError] = useState("");
  const [delivered, setDelivered] = useState(false);
  const [busy, setBusy] = useState(false);
  const active = useRef(true);
  const pending = useRef(false);
  const query = {comparison_work_refs: works};
  const filtered = {...query, goals: chosen};
  const chosenEvidence = methods?.items.filter(row => chosenMethods.includes(row.method_sha256)) ?? [];
  const includedReplays = Object.values(replays).filter(sample => sample.included);
  const selectedSamples = includedReplays.map(sample => sample.result)
    .filter(sample => chosenMethods.includes(sample.execution.method_sha256));
  const methodTitle = (row: Method) => row.applied_examples.find(example => example.retained_method)
    ?.retained_method?.title ?? `方法 ${row.method_sha256.slice(0, 12)}`;
  function workLabel(reference: WorkRef) {
    const item = library.find(row => sameWork(row.work_ref, reference));
    if (!item) return "作品";
    const sameName = library.filter(other => other.title === item.title);
    if (sameName.length < 2) return item.title;
    const details = [workKinds[item.work_ref.kind], item.author_name].filter(Boolean).join(" ");
    const ordinal = sameName.findIndex(other => sameWork(other.work_ref, item.work_ref)) + 1;
    return `${item.title}（${details} ${ordinal}）`;
  }

  async function run(task: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try {await task();}
    catch (cause) {if (active.current) setError(cause instanceof Error ? cause.message : "无法核对方法使用。");}
    finally {
      pending.current = false;
      if (active.current) setBusy(false);
    }
  }
  async function loadGoals(cursor?: string) {
    const page = await read<Goal>("goals", query, cursor);
    if (active.current) setGoals(previous => ({...page, items: cursor ? [...previous?.items ?? [], ...page.items] : page.items}));
  }
  async function loadMethods(cursor?: string) {
    const page = await read<Method>("methods", filtered, cursor);
    if (!active.current) return;
    if (!cursor) {
      setChosenMethods([]);
      setSelected(undefined);
      setUses(undefined);
      setReplays({});
      setDelivered(false);
    }
    setMethods(previous => ({...page, items: cursor ? [...previous?.items ?? [], ...page.items] : page.items}));
  }
  async function loadUses(method: string, cursor?: string) {
    const page = await read<Use>("uses", filtered, cursor, method);
    if (!active.current) return;
    if (!cursor) setDelivered(false);
    setSelected(method);
    setUses(previous => ({...page, items: cursor ? [...previous?.items ?? [], ...page.items] : page.items}));
  }
  function clearComparison() {
    setMethods(undefined);
    setChosenMethods([]);
    setSelected(undefined);
    setUses(undefined);
    setReplays({});
    setError("");
    setDelivered(false);
  }
  async function initialize() {
    const state = await desktop.state();
    if (!active.current) return;
    setLibrary((state.works ?? []).filter((item: LibraryWork) => !item.archived && !item.unavailable));
    await loadGoals();
  }
  async function replay(row: Use) {
    const result: Replay = await desktop.workChanges("replayMethodUse", {
      ...query, source_work_ref: row.work_ref, use_ref: row.use_ref,
    });
    if (!active.current) return;
    setReplays(previous => {
      const sampleId = result.use_ref.sha256;
      const remaining = Object.values(previous).filter(sample => sample.included).length < maxReplaySamples;
      const included = result.reproduced && (previous[sampleId]?.included ?? remaining);
      return {...previous, [sampleId]: {result, included}};
    });
    setDelivered(false);
  }
  useEffect(() => {
    active.current = true;
    void run(initialize);
    return () => {active.current = false;};
  }, []);

  return <section className="method-use-comparison" aria-label="对照方法使用" aria-busy={busy}>
    {error && <p role="alert">{error}</p>}
    {busy && <p role="status">正在读取方法使用记录…</p>}
    {library.some(item => !sameWork(item.work_ref, work)) && <fieldset disabled={busy}>
      <legend>一起对照的作品</legend>
      {library.filter(item => !sameWork(item.work_ref, work)).map(item => {
        const checked = works.some(value => sameWork(value, item.work_ref));
        return <label key={key(item.work_ref)}><input type="checkbox" checked={checked}
          disabled={!checked && works.length >= 7} onChange={() => {
            setWorks(checked ? works.filter(value => !sameWork(value, item.work_ref)) : [...works, item.work_ref]);
            setGoals(undefined);
            setChosen([]);
            clearComparison();
          }}/>{workLabel(item.work_ref)}</label>;
      })}
    </fieldset>}
    <button type="button" disabled={busy} onClick={() => void run(async () => {
      setChosen([]);
      clearComparison();
      await initialize();
    })}>读取创作目标</button>
    {goals?.items.length === 0 && <p>所选作品还没有登记创作目标。</p>}
    {!!goals?.items.length && <fieldset disabled={busy}>
      <legend>一起对照的目标</legend>
      {goals.items.map(row => {
        const checked = chosen.includes(row.goal);
        return <label key={row.goal}><input type="checkbox" checked={checked} disabled={!checked && chosen.length >= 16}
          onChange={() => {
            setChosen(checked ? chosen.filter(goal => goal !== row.goal) : [...chosen, row.goal]);
            clearComparison();
          }}/>{row.goal}</label>;
      })}
      {goals.next && <button type="button" onClick={() => void run(() => loadGoals(goals.next))}>更多目标</button>}
      <button type="button" disabled={!chosen.length} onClick={() => void run(() => loadMethods())}>按方法对照</button>
    </fieldset>}
    {methods && <section aria-label="方法对照结果">
      {methods.items.length === 0 && <p>所选目标还没有使用记录。</p>}
      {!!methods.items.length && <fieldset disabled={busy}>
        <legend>选择要比较的方法</legend>
        <ul>{methods.items.map(row => {
          const sha = row.method_sha256;
          const checked = chosenMethods.includes(sha);
          const title = methodTitle(row);
          const duplicateTitle = methods.items.some(other => other !== row && methodTitle(other) === title);
          return <li key={sha}>
            <label><input type="checkbox" checked={checked} disabled={!checked && chosenMethods.length >= maxMethods}
              onChange={() => {
                setChosenMethods(checked ? chosenMethods.filter(value => value !== sha) : [...chosenMethods, sha]);
                setDelivered(false);
              }}/>{duplicateTitle ? `${title}（${sha.slice(0, 12)}）` : title}</label>
            <p>{countLabel(row)}{row.applied_work_count !== undefined && `，在 ${row.applied_work_count} 部作品应用`}</p>
            <details><summary>方法摘要</summary><code>{sha}</code></details>
            <button type="button" aria-pressed={selected === sha}
              onClick={() => void run(() => loadUses(sha))}>查看使用记录</button>
          </li>;
        })}</ul>
        {methods.next && <button type="button" onClick={() => void run(() => loadMethods(methods.next))}>更多方法</button>}
        {chosenMethods.length === maxMethods && <p>一次最多比较 {maxMethods} 种方法。</p>}
        {!!selectedSamples.length && <p>将带入 {selectedSamples.length} 条复验样例。</p>}
        <button type="button" disabled={!chosenEvidence.length} onClick={() => void run(async () => {
          setDelivered(false);
          await requestAgent("work.changes", {method_comparison: {
            ...filtered, methods: chosenEvidence.map(({method_sha256, evidence_sha256}) => ({method_sha256, evidence_sha256})),
            replay_refs: selectedSamples.map(({execution, work_ref, use_ref}) =>
              ({method_sha256: execution.method_sha256, source_work_ref: work_ref, use_ref})),
          }});
          if (active.current) setDelivered(true);
        })}>让 AI 准备固化方案</button>
        {delivered && <p role="status">已准备固化请求。</p>}
      </fieldset>}
    </section>}
    {uses && selected && <section aria-label="方法使用记录">
      {includedReplays.length === maxReplaySamples && <p>一次可带入 {maxReplaySamples} 条复验样例。</p>}
      <ul>{uses.items.map(row => {
        const sampleId = row.use_ref.sha256;
        const sample = replays[sampleId];
        return <li key={sampleId}>
          <p>{[workLabel(row.work_ref), row.goal, labels[row.outcome]].filter(Boolean).join("，")}</p>
          {row.evidence.retained_method && <p>留存方法 {row.evidence.retained_method.title}</p>}
          {row.note && <p>{row.note}</p>}
          <details><summary>固定凭据</summary><code>{row.use_ref.sha256}</code>
            {row.evidence.change_ref && <p>正式变更 <code>{row.evidence.change_ref.change_id}</code></p>}
            {row.evidence.retained_method && <p>留存引用 <code>{row.evidence.retained_method.method_ref.sha256}</code></p>}
            {row.evidence.error_code && <p>失败原因 <code>{row.evidence.error_code}</code></p>}
          </details>
          {row.evidence.retained_method && <button type="button" disabled={busy}
            onClick={() => void run(() => replay(row))}>复验原试算</button>}
          {sample?.result.reproduced && <>
            <p role="status">已重现原试算。</p>
            <details><summary>复验凭据</summary><code>{sample.result.original_preview_sha256}</code></details>
            <label><input type="checkbox" checked={sample.included}
              disabled={busy || (!sample.included && includedReplays.length >= maxReplaySamples)}
              onChange={event => {
                const included = event.currentTarget.checked;
                setReplays(previous => ({...previous, [sampleId]: {...previous[sampleId], included}}));
                setDelivered(false);
              }}/>作为固化样例</label>
          </>}
        </li>;
      })}</ul>
      {uses.next && <button type="button" disabled={busy} onClick={() => void run(() => loadUses(selected, uses.next))}>更多记录</button>}
    </section>}
  </section>;
}
