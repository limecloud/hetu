import type { CrewReport } from "../../shared/crew.ts";

export const crewReportInstruction = "\n\n请执行上面的 Crew 任务。最终回报中，outcome 填写 succeeded、failed 或 blocked，summary 写明实际结果和仍需处理的问题。";

export const crewReportSchema = {
  type: "object",
  properties: {
    outcome: { type: "string", enum: ["succeeded", "failed", "blocked"] },
    summary: { type: "string" },
  },
  required: ["outcome", "summary"],
  additionalProperties: false,
};

export async function readCrewReport(
  request: (method: string, params: unknown) => Promise<any>,
  check: () => void,
  threadId: string,
  turnId: string,
  matchesInput: (content: unknown) => boolean,
): Promise<CrewReport | undefined> {
  let cursor: string | undefined;
  const seen = new Set<string>();
  let foundInput = false;
  let finalMessage: { id: string; text: unknown; phase?: unknown } | undefined;
  for (let page = 0; page < 16; page++) {
    const receipt = await request("thread/items/list", {
      threadId, turnId, sortDirection: "asc", limit: 32, ...(cursor ? { cursor } : {}),
    });
    check();
    if (!Array.isArray(receipt?.data) || receipt.data.length > 32) throw Error("原 Crew 回报无法完整读取。");
    for (const entry of receipt.data) {
      const item = entry?.item;
      if (entry?.turnId !== turnId || typeof item?.id !== "string" || !item.id || seen.has(item.id))
        throw Error("原 Crew 回报轮次或消息不一致。");
      seen.add(item.id);
      if (item.type === "userMessage") {
        if (!foundInput) {
          if (!matchesInput(item.content)) return;
          foundInput = true;
        } else {
          // 当前轮次接受了后续用户输入，回报可能已针对不同任务。
          return;
        }
      }
      if (foundInput && item.type === "agentMessage") finalMessage = item;
    }
    if (receipt.nextCursor == null) break;
    if (typeof receipt.nextCursor !== "string" || !receipt.nextCursor || receipt.nextCursor.length > 8192 ||
        receipt.nextCursor === cursor || page === 15) throw Error("原 Crew 回报分页无法核对。");
    cursor = receipt.nextCursor;
  }
  if (!finalMessage || (finalMessage.phase != null && finalMessage.phase !== "final_answer")) return;
  return parseCrewReport(finalMessage.id, finalMessage.text);
}

export function parseCrewReport(item_id: string, text: unknown): CrewReport | undefined {
  if (typeof text !== "string" || Buffer.byteLength(text) > 12000) return;
  let response: unknown;
  try { response = JSON.parse(text); } catch { return; }
  if (!response || typeof response !== "object" || Object.keys(response).length !== 2 ||
      !("outcome" in response) || !("summary" in response)) return;
  const { outcome, summary } = response;
  if ((outcome !== "succeeded" && outcome !== "failed" && outcome !== "blocked") ||
      typeof summary !== "string" || !summary.trim() || Buffer.byteLength(summary) > 8000) return;
  return { item_id, outcome, summary: summary.trim() };
}
