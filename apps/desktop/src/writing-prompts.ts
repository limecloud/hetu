import type { WorkRef } from "@hetu/plugin-sdk";

export const writingTools = [
  { id: "write", label: "写作", description: "围绕当前章节继续创作", goal: "围绕当前章节继续写作，先读取当前正文、卷章结构和固定设定，再准备可继续编辑的参考稿。" },
  { id: "polish", label: "扩写润色", description: "扩展细节并保持原有语气", goal: "对当前选区或章节进行扩写润色，保留人物、视角、时态和原有语气；先展示差异，不覆盖作者稿。" },
  { id: "continue", label: "续写", description: "接续当前段落或场次", goal: "接续当前章节或分集，先核对上一段的固定上下文、设定和未解决线索，再准备续写参考稿。" },
  { id: "outline", label: "章纲", description: "梳理本章目标和节拍", goal: "整理当前章节的章纲、目标、冲突、节拍和收束，引用当前卷纲与设定，不直接改写正文。" },
  { id: "review", label: "审稿纠错", description: "检查逻辑、表达和一致性", goal: "审阅当前章节的逻辑、表达、人物和设定一致性，返回带固定依据的检查结果和可选修改建议。" },
  { id: "adapt", label: "剧本改编", description: "从当前内容准备分集场次", goal: "将当前内容准备为剧本改编方案，先确认原文版本、人物、场景和时序，再生成分集与场次参考稿。" },
  { id: "change-impact", label: "比较改动影响", description: "核对其他分集与可复用镜头", goal: "围绕作者提出的情节调整，对照现行方向和拟改方向。列出具体场次、需核对的线索、可试剪的镜头、证据缺口和费用估计。" },
] as const;

export type WritingTool = typeof writingTools[number];
export type ImpactClip = {
  kind: "video_clip";
  work_ref: WorkRef;
  media_ref: {media_id: string; revision: number; sha256: string};
  start_tick: number;
  end_tick: number;
};
export type ImpactEpisode = {document_id: string; revision_id: string};
// 当前分集已经占用任务来源清单中的一项。
export const maxAdditionalImpactSources = 99;

export function impactClipKey(clip: ImpactClip) {
  const {work_ref, media_ref, start_tick, end_tick} = clip;
  return JSON.stringify([work_ref.workspace_id, work_ref.object_id, media_ref.media_id,
    media_ref.revision, media_ref.sha256, start_tick, end_tick]);
}

export type WritingPromptRequest = {
  work_ref: WorkRef;
  tool_id: WritingTool["id"];
  object_ref: { document_id: string; revision_id: string; byte_start?: number; byte_end?: number; quote?: string };
  change_goal?: string;
  impact_task_id?: string;
  impact_clip?: ImpactClip;
  impact_clips?: ImpactClip[];
  impact_episodes?: ImpactEpisode[];
};
export type WritingPromptResult = {prompt: string} | {status: "revision_conflict"};
export const toolsForWork = (kind: WorkRef["kind"]) => writingTools.filter(tool => {
  if (tool.id === "change-impact") return kind === "drama";
  return kind === "novel" || (kind === "drama" && tool.id !== "adapt");
});
