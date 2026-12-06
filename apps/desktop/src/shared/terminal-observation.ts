/** Current observation from the original live PTY. */
export type TerminalObservation = {
  cwd: string;
  cwd_local?: boolean;
  prompt_ready?: true;
  command?: { state: "running" } | { state: "finished"; exit_code: number | null };
  program?: {
    app?: string;
    state: "idle" | "working" | "blocked" | "done" | "error";
    kind?: "permission" | "question" | "auth";
    progress?: number;
    message?: string;
    children: number;
  };
};
