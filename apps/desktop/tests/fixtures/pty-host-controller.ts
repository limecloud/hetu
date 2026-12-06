import { AgentSessions } from "../../src/main/agent/session-manager.ts";

const [profile, worker] = process.argv.slice(2);
const sessions = new AgentSessions({ profile, machineNodeBinary: process.execPath, ptyHostScript: worker, emit: () => {} });
const terminal = await sessions.create(undefined, "tui", { client: "shell", surface: "tui" });
const initial = await terminal.start();
process.send?.({ id: initial.session_id, generation: initial.generation });

process.on("message", async input => {
  try {
    if (input === "detach") {
      await sessions.detachAll();
      process.disconnect();
      return;
    }
    if (input === "snapshot" && "terminalRecovery" in terminal) {
      const view = await terminal.terminalRecovery();
      process.send?.({ sequence: view.terminal_sequence, end: view.terminal_output_end, checkpoint: !!view.terminal_checkpoint });
      return;
    }
    const { data, cols, rows } = input as { data?: string; cols?: number; rows?: number };
    if (data !== undefined) await terminal.terminalInput(data, initial.generation!);
    if (cols !== undefined && rows !== undefined) await terminal.terminalResize(cols, rows, initial.generation!);
    process.send?.({ acknowledged: true });
  } catch (error) {
    process.send?.({ error: (error as Error).message });
  }
});
