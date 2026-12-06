import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Icon } from "@hetu/workbench-ui";
import type { AgentTool } from "../agent-session-contract.ts";
import { codexWorkerRoster, type CodexWorker, type CodexWorkerState } from "../shared/codex-workers.ts";
import { BackgroundCommandDetail, commandKey, type BackgroundCommands, type CommandRow } from "./agent-background-commands.tsx";
import type { CodexCommandStopResult } from "../shared/codex-background-commands.ts";

const labels: Record<CodexWorkerState, string> = {
  pendingInit: "等待启动", running: "运行中", interrupted: "已中断", completed: "已完成",
  errored: "失败", shutdown: "已停止", notFound: "原执行端待核对",
};
const emptyTools: AgentTool[] = [];
const overlay = 'dialog[open],[role="dialog"],[role="alertdialog"],[role="menu"],[data-context-menu],.popover-menu[open],.agent-composer-menu';
const latestButton = ".agent-chat-latest";
const openDelay = 150;
const closeDelay = 240;

export function AgentWorkerDock({ tools = emptyTools, roster, offline, onOpen, background, stopCommand, copyCommand }: {
  tools?: AgentTool[];
  roster?: CodexWorker[];
  offline: boolean;
  onOpen?(worker: CodexWorker, returnFocus: () => void): void;
  background: BackgroundCommands;
  stopCommand?(row: CommandRow): Promise<CodexCommandStopResult>;
  copyCommand(text: string): Promise<void>;
}) {
  const workers = useMemo(() => roster ?? codexWorkerRoster(tools), [roster, tools]);
  const listId = useId();
  const [mode, setMode] = useState<"closed" | "hover" | "pointer" | "keyboard">("closed");
  const [picked, setPicked] = useState<string>();
  const [pickedCommand, setPickedCommand] = useState<CommandRow>();
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const dock = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const focusList = useRef(false);
  const pointerInside = useRef(false);
  const close = useCallback(() => {
    clearTimeout(timer.current);
    setMode("closed");
    setPicked(undefined);
    setPickedCommand(undefined);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (mode === "keyboard" && focusList.current) {
      panel.current?.querySelector("button")?.focus();
      focusList.current = false;
    }
  }, [mode]);
  const listed = background.rows;
  const shown = pickedCommand && !listed.some(row=>commandKey(row)===commandKey(pickedCommand)) ? [...listed,pickedCommand] : listed;
  const available = !!(workers.length || shown.length || background.errors.length);
  const opened = mode !== "closed";
  const scheduleClose = useCallback(() => {
    clearTimeout(timer.current);
    if (mode === "closed" || mode === "pointer") return;
    timer.current = setTimeout(() => {
      const root = dock.current;
      if (pointerInside.current || root?.closest(".agent-chat")?.querySelector(latestButton + ":hover") ||
          mode === "keyboard" && root?.contains(document.activeElement)) return;
      close();
    }, closeDelay);
  }, [mode, close]);
  useEffect(() => {
    if (!available) {
      pointerInside.current = false;
      close();
    }
  }, [available, close]);
  useEffect(() => {
    if (!opened || !dock.current) return;
    const root = dock.current;
    const chat = root.closest<HTMLElement>(".agent-chat");
    const inOwnOverlay = (element: Element) => {
      const owner = element.closest(".agent-chat");
      return element.matches(overlay) && (!owner || owner === chat) &&
        element.checkVisibility() && !element.closest("[hidden],[inert]");
    };
    const outside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || root.contains(target)) return;
      const popup = target.closest(overlay);
      if (popup && inOwnOverlay(popup)) return;
      if (target.closest(".agent-chat") === chat && target.closest(latestButton)) {
        scheduleClose();
        return;
      }
      close();
    };
    const leaveLatest = (event: PointerEvent) => {
      if (event.pointerType !== "mouse" && event.pointerType !== "pen") return;
      const target = event.target;
      const latest = target instanceof Element && target.closest(".agent-chat") === chat && target.closest(latestButton);
      if (latest && !(event.relatedTarget instanceof Node && latest.contains(event.relatedTarget))) scheduleClose();
    };
    const escape = (event: KeyboardEvent) => {
      const target = event.target;
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229 ||
          !(target instanceof Node) || !chat?.contains(target) ||
          Array.from(document.querySelectorAll(overlay)).some(inOwnOverlay)) return;
      event.preventDefault();
      event.stopPropagation();
      close();
      if (root.contains(target)) button.current?.focus({preventScroll: true});
    };
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("keydown", escape, true);
    chat?.addEventListener("pointerout", leaveLatest);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("keydown", escape, true);
      chat?.removeEventListener("pointerout", leaveLatest);
    };
  }, [opened, close, scheduleClose]);
  if (!available) return null;
  const failures = workers.filter(worker => worker.state === "errored").length;
  const running = offline ? 0 : workers.filter(worker => worker.state === "running").length;
  const waiting = offline ? 0 : workers.filter(worker => worker.waiting).length;
  const count = [workers.length ? `${workers.length} 个子代理` : "", shown.length ? `${listed.length} 条后台命令` : ""].filter(Boolean).join("，") || "后台命令";
  const title = failures ? `${failures} 个失败` : waiting ? `${waiting} 个待答复` : running ? `${running} 个正在运行` : count;

  return <div ref={dock} className="agent-worker-dock"
    onPointerEnter={event => {
      if (event.pointerType !== "mouse" && event.pointerType !== "pen") return;
      pointerInside.current = true;
      clearTimeout(timer.current);
      if (!opened) timer.current = setTimeout(() => setMode("hover"), openDelay);
    }}
    onPointerLeave={event => {
      if (event.pointerType !== "mouse" && event.pointerType !== "pen") return;
      pointerInside.current = false;
      scheduleClose();
    }}
    onBlur={event => {
      if (mode === "keyboard" && !event.currentTarget.contains(event.relatedTarget)) scheduleClose();
    }}>
    <button ref={button} type="button" className="agent-worker-summary" aria-controls={opened ? listId : undefined}
      aria-expanded={opened} aria-label={title === count ? count : title + "，" + count}
      data-status={failures ? "failed" : waiting ? "waiting" : running ? "running" : undefined}
      onClick={event => {
        clearTimeout(timer.current);
        if (mode === "hover" && event.detail > 0) setMode("pointer");
        else if (opened) close();
        else if (event.detail === 0) { focusList.current = true; setMode("keyboard"); }
        else setMode("pointer");
      }}
      onKeyDown={event => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        clearTimeout(timer.current);
        if (mode === "keyboard") panel.current?.querySelector("button")?.focus();
        else { focusList.current = true; setMode("keyboard"); }
      }}>
      <Icon name="grid" size={14}/><span>{title}</span><Icon name="chevron" size={12}/>
    </button>
    {opened && <section ref={panel} id={listId} className="agent-worker-roster" aria-label={workers.length ? "子代理" : "后台命令"}>
      <ul>{workers.map(worker => {
        const expanded = picked === worker.thread_id;
        const uncertain = offline && (!worker.state || ["pendingInit", "running"].includes(worker.state));
        const status = !offline && worker.waiting ? "待答复" : uncertain ? "原状态待核对" : worker.state ? labels[worker.state] : "已登记";
        return <li key={worker.thread_id}>
          <button type="button" aria-expanded={expanded}
            onClick={() => setPicked(expanded ? undefined : worker.thread_id)}>
            <Icon name="bot" size={14}/><span>{worker.label ?? "子代理"}</span><small>{status}</small>
          </button>
          {expanded && <div className="agent-worker-details">
            <span>{[worker.model, worker.effort].filter(Boolean).join(" ")}</span>
            {worker.result && <p>{worker.result}</p>}
            <code title="原生线程">{worker.thread_id}</code>
            {onOpen && <button type="button" onClick={() => {
              close();
              onOpen(worker, () => button.current?.focus({ preventScroll: true }));
            }}>打开记录</button>}
          </div>}
        </li>;
      })}</ul>
      {(shown.length > 0 || background.errors.length > 0) && <div className="agent-background-group" role="group" aria-label="后台命令">
        {!!workers.length && <h3>后台命令</h3>}
        {background.errors.map(error=><p key={error} role="alert">{error} <button type="button" onClick={background.refresh}>重新读取</button></p>)}
        <ul>{shown.map(row=>{
          const key=commandKey(row), expanded=pickedCommand ? commandKey(pickedCommand)===key : false;
          const present=listed.some(item=>commandKey(item)===key);
          return <li key={key}>
            <button type="button" aria-expanded={expanded} title={row.command}
              onClick={()=>setPickedCommand(expanded?undefined:row)}>
              <Icon name="terminal" size={14}/><span>{row.command}</span><small>{present?row.owner??"运行中":"已退出"}</small>
            </button>
            {expanded && <BackgroundCommandDetail row={row} stop={!offline?stopCommand:undefined} copy={copyCommand} refresh={background.refresh}/>}
          </li>;
        })}</ul>
      </div>}
    </section>}
  </div>;
}
