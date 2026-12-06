import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseCrewReport } from "./codex-crew-report.ts";
import type { CrewPromptReceipt } from "./external-conversation-driver.ts";

/** OpenCode 2 records its prompt and terminal idle event in the original session history. */
export async function readOpenCodeCrewPrompt(
  file: string, cwd: string, sessionId: string, textDigest: string,
): Promise<CrewPromptReceipt | undefined> {
  let db: DatabaseSync | undefined;
  try {
    if (await realpath(file) !== file || !(await stat(file)).isFile()) return;
    const directory = await realpath(cwd);
    db = new DatabaseSync(file, { readOnly: true });
    db.exec("BEGIN");
    const session = db.prepare("SELECT directory FROM session_v2 WHERE id = ?").get(sessionId);
    if (typeof session?.directory !== "string" || !path.isAbsolute(session.directory) ||
        realpathSync(session.directory) !== directory) return;
    const rows = db.prepare(`
      SELECT id, type, seq, CASE WHEN length(CAST(data AS BLOB)) <= 65536 THEN data END AS data
      FROM session_message WHERE session_id = ? ORDER BY seq DESC LIMIT 128
    `).all(sessionId).reverse();
    const matches = rows.flatMap((row, index) => {
      if (row.type !== "user" || typeof row.data !== "string") return [];
      const text = JSON.parse(row.data)?.text;
      return typeof text === "string" && createHash("sha256").update(text).digest("hex") === textDigest ? [index] : [];
    });
    if (matches.length !== 1) return;
    let final: CrewPromptReceipt["report"];
    let assistantEnded = false;
    for (const row of rows.slice(matches[0] + 1)) {
      if (row.type === "user" || typeof row.data !== "string") break;
      const item = JSON.parse(row.data);
      if (row.type === "assistant") {
        assistantEnded = item?.finish === "stop" && Number.isSafeInteger(item?.time?.completed);
        const texts = Array.isArray(item?.content) ? item.content.filter((part: any) => part?.type === "text") : [];
        final = assistantEnded && texts.length === 1 && typeof row.id === "string" && row.id.length <= 255
          ? parseCrewReport(row.id, texts[0].text) : undefined;
      }
      if (row.type === "idle") {
        if (assistantEnded && item?.outcome === "succeeded") return { completed: true, report: final };
        break;
      }
    }
    return {};
  } catch { return; }
  finally { db?.close(); }
}
