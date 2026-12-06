import React from "react";
import { Icon } from "@hetu/workbench-ui";
import type { TerminalObservation } from "../shared/terminal-observation.ts";

const programLabels = { idle: undefined, working: "运行中", blocked: "等待处理", done: "程序已结束", error: "程序报错" };
const blockedLabels = { permission: "等待审批", question: "等待答复", auth: "等待认证" };

function terminalStatusLabel(observation?: TerminalObservation) {
  const { program, command } = observation ?? {};
  if (program && program.state !== "idle") return (program.kind && blockedLabels[program.kind]) || programLabels[program.state];
  if (command?.state === "running") return "命令运行中";
  if (command?.state === "finished" && command.exit_code !== null) return "命令退出码 " + command.exit_code;
}

export function TerminalStatus({ observation, fallback, className }: {
  observation?: TerminalObservation;
  fallback: string;
  className?: string;
}) {
  const { program } = observation ?? {};
  const detail = program?.state !== "idle" ? program : undefined;
  const label = terminalStatusLabel(observation) ?? fallback;
  return <span role="status" className={className}>
    <span className="terminal-status-label">{label}</span>
    {detail?.progress !== undefined && <span>{detail.progress}%</span>}
    {detail?.message && <span className="terminal-status-message" title={detail.message}>{detail.message}</span>}
  </span>;
}

export function TerminalLocation({ cwd, fallback }: { cwd?: string; fallback: string }) {
  return <span title={cwd}><Icon name="folder" size={12}/><span className="terminal-location-path" style={{overflow:"hidden",textOverflow:"ellipsis"}}>{cwd ?? fallback}</span></span>;
}
