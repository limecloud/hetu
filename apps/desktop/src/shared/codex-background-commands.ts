export type CodexCommandScope = {
  parent_thread_id: string;
  generation: number;
  child_thread_id?: string;
};

export type CodexBackgroundCommand = {
  process_id: string;
  item_id: string;
  command: string;
  cwd: string;
  cpu_percent?: number;
  rss_kb?: number;
};

export type CodexBackgroundCommandList =
  | { state: "available"; commands: CodexBackgroundCommand[] }
  | { state: "unsupported" | "offline" | "unloaded" };

export type CodexCommandStopInput = CodexCommandScope & { process_id: string; item_id: string };
export type CodexCommandStopResult = "stopped" | "ended" | "pending" | "running" | "rejected";
