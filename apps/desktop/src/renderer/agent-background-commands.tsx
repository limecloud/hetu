import React, { useEffect, useRef, useState } from "react";
import { Icon } from "@hetu/workbench-ui";
import type { CodexBackgroundCommand, CodexBackgroundCommandList, CodexCommandStopInput, CodexCommandStopResult } from "../shared/codex-background-commands.ts";

export type CommandRow = CodexBackgroundCommand & { child_thread_id?: string; owner?: string };
export type BackgroundCommands = {
  rows: CommandRow[];
  errors: string[];
  refresh(): void;
};
const empty = { rows: [], errors: [] };
export const commandKey = (row: CommandRow) => JSON.stringify([row.child_thread_id, row.process_id, row.item_id]);

export function useBackgroundCommands({ scope, children, read, enabled }: {
  scope: string;
  children: { thread_id: string; label?: string }[];
  read?: (child?: string) => Promise<CodexBackgroundCommandList>;
  enabled: boolean;
}): BackgroundCommands {
  const source = useRef({read,children});
  source.current = {read,children};
  const [current,setCurrent] = useState<{scope:string;rows:CommandRow[];errors:string[]}>();
  const refreshNow = useRef(() => {});
  // 名单变化后重读，显示顺序变化不会中断已发出的同范围读取。
  const roster = JSON.stringify(children.map(child=>child.thread_id).sort());
  useEffect(() => {
    if (!enabled || !source.current.read) return;
    let active = true, pending = false, again = false, unsupported = false;
    const refresh = async () => {
      if (!active || unsupported) return;
      if (pending) { again = true; return; }
      pending = true;
      try {
        const client = source.current.read!;
        const root = await client().catch((error: Error) => error);
        if (!active) return;
        if (!(root instanceof Error) && root.state === "unsupported") {
          unsupported = true;
          setCurrent({scope,...empty});
          return;
        }
        const rows: CommandRow[] = root instanceof Error || root.state !== "available" ? [] : root.commands;
        const errors = root instanceof Error ? [root.message] : [];
        // 当前页读取各已登记子线程，始终由原宿主核验归属。
        const owned = source.current.children;
        for (let offset = 0; offset < owned.length && active; offset += 4) {
          await Promise.all(owned.slice(offset,offset+4).map(async child => {
            try {
              const listed = await client(child.thread_id);
              if (listed.state === "available") rows.push(...listed.commands.map(row=>({...row,child_thread_id:child.thread_id,owner:child.label??"子代理"})));
            } catch { /* 少数子线程可能未加载或已结束。父线程结果保持可见。 */ }
          }));
        }
        if (active) setCurrent({scope,rows,errors});
      } finally {
        pending = false;
        if (active && again) { again = false; void refresh(); }
      }
    };
    const request = () => { void refresh(); };
    refreshNow.current = request;
    request();
    const timer = setInterval(request,4000);
    return () => { active = false; refreshNow.current = () => {}; clearInterval(timer); };
  },[scope,roster,enabled,!!read]);
  const result = enabled && current?.scope === scope ? current : empty;
  return {...result,refresh:()=>refreshNow.current()};
}

const stopLabels: Record<CodexCommandStopResult,string> = {
  stopped:"后台命令已停止。", ended:"原后台命令已退出。", pending:"停止结果待核对。",
  running:"原命令仍在运行，等待退出。", rejected:"Codex 未接受停止请求。",
};

export function BackgroundCommandDetail({ row, stop, copy, refresh }: {
  row: CommandRow;
  stop?(row: CommandRow): Promise<CodexCommandStopResult>;
  copy(text:string): Promise<void>;
  refresh(): void;
}) {
  const [busy,setBusy] = useState(false);
  const [outcome,setOutcome] = useState<CodexCommandStopResult>();
  const [error,setError] = useState("");
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; },[]);
  async function terminate() {
    if (busy || !stop) return;
    setBusy(true); setError("");
    try {
      const result = await stop(row);
      if (alive.current) { setOutcome(result); refresh(); }
    } catch (error) { if (alive.current) setError((error as Error).message); }
    finally { if (alive.current) setBusy(false); }
  }
  return <div className="agent-worker-details agent-background-command-detail">
    <pre tabIndex={0}>{row.command}</pre>
    <span className="agent-background-directory" title={row.cwd}>{row.cwd}</span>
    {(row.cpu_percent !== undefined || row.rss_kb !== undefined) && <small>
      {row.cpu_percent !== undefined && <span>CPU {row.cpu_percent.toFixed(1)}%</span>}
      {row.rss_kb !== undefined && <span>内存 {(row.rss_kb/1024).toFixed(1)} MB</span>}
    </small>}
    <div className="agent-background-command-actions">
      <button type="button" onClick={()=>void copy(row.command)}><Icon name="copy" size={13}/>复制命令</button>
      {stop && outcome !== "ended" && outcome !== "stopped" && <button type="button" disabled={busy} onClick={()=>void terminate()}>
        {busy ? "正在核对…" : outcome === "running" || outcome === "pending" ? "核对停止结果" : "停止命令"}
      </button>}
    </div>
    {outcome && <p role="status">{stopLabels[outcome]}</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}
