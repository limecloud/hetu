import { runClaudeCrewHook } from "./claude-crew-receipts.ts";
import { serveClaudeCrewInbox } from "./claude-crew-inbox.ts";
import { runClaudeTerminalAttentionHook } from "./claude-terminal-attention.ts";
import { runGeminiTerminalHook } from "./gemini-terminal-session.ts";

export function runPtyHook() {
  switch (process.argv[2]) {
    case "--claude-crew-hook": return runClaudeCrewHook();
    case "--claude-terminal-hook": return runClaudeTerminalAttentionHook();
    case "--gemini-session-hook": return runGeminiTerminalHook();
    case "--claude-crew-inbox": return serveClaudeCrewInbox(process.argv[3]);
  }
}
