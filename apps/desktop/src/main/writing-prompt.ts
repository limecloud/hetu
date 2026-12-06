import { sameWork, type WorkRef } from "@hetu/plugin-sdk";
import { impactClipKey, maxAdditionalImpactSources, toolsForWork, type WritingPromptRequest, type WritingPromptResult } from "../writing-prompts.ts";
import { workHandoff, type WorkHandoffContext } from "./workbench-handoff.ts";

export function validateWritingPrompt(input: WritingPromptRequest, work: WorkRef) {
  if (!input || Object.keys(input).some(key => !["work_ref", "tool_id", "object_ref", "change_goal", "impact_clip", "impact_clips", "impact_episodes", "impact_task_id"].includes(key)) || !input.work_ref || !sameWork(input.work_ref, work))
    throw new Error("作品已变化，请重新生成提示词。");
  const tool = toolsForWork(work.kind).find(tool => tool.id === input.tool_id);
  if (!tool) throw new Error("当前作品不支持此写作工具。");
  if (tool.id === "change-impact") {
    if (typeof input.change_goal !== "string" || !input.change_goal.trim() || input.change_goal.length > 4000)
      throw new Error("请输入要比较的情节改动。");
    const clips = input.impact_clips === undefined
      ? (input.impact_clip === undefined ? [] : [input.impact_clip]) : input.impact_clips;
    const episodes = input.impact_episodes ?? [];
    if ((input.impact_clip !== undefined && input.impact_clips !== undefined) ||
        !Array.isArray(clips) || clips.length > maxAdditionalImpactSources ||
        clips.some(clip => !clip || clip.kind !== "video_clip" || clip.work_ref?.kind !== "video" ||
          clip.work_ref.workspace_id !== work.workspace_id || !clip.work_ref.object_id ||
          typeof clip.media_ref?.media_id !== "string" || !clip.media_ref.media_id ||
          !Number.isSafeInteger(clip.media_ref.revision) || clip.media_ref.revision < 1 ||
          typeof clip.media_ref.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(clip.media_ref.sha256) ||
          !Number.isSafeInteger(clip.start_tick) || !Number.isSafeInteger(clip.end_tick) ||
          clip.start_tick < 0 || clip.end_tick <= clip.start_tick) ||
        new Set(clips.map(impactClipKey)).size !== clips.length)
      throw new Error("请选择同一工作区内视频的有效区间。");
    if (!Array.isArray(episodes) || episodes.length + clips.length > maxAdditionalImpactSources ||
        episodes.some(ref => !ref || Object.keys(ref).length !== 2 ||
          typeof ref.document_id !== "string" || !ref.document_id || ref.document_id === input.object_ref?.document_id ||
          typeof ref.revision_id !== "string" || !ref.revision_id) ||
        new Set(episodes.map(ref => ref.document_id)).size !== episodes.length)
      throw new Error("请重新选择要比较的分集。");
    if (clips.length || episodes.length || input.impact_task_id !== undefined) {
      if (typeof input.impact_task_id !== "string" ||
          !/^task_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(input.impact_task_id))
        throw new Error("比较请求缺少有效的任务标识。");
    }
  } else if (input.change_goal !== undefined || input.impact_clip !== undefined || input.impact_clips !== undefined || input.impact_episodes !== undefined || input.impact_task_id !== undefined) {
    throw new Error("此写作工具不接收情节改动。");
  }
  const ref = input.object_ref;
  if (!ref || Object.keys(ref).some(key => !["document_id", "revision_id", "byte_start", "byte_end", "quote"].includes(key)) || typeof ref.document_id !== "string" || !ref.document_id || typeof ref.revision_id !== "string" || !ref.revision_id)
    throw new Error("请选择已保存的文稿及修订。");
  if (["byte_start", "byte_end", "quote"].some(key => key in ref) &&
    (!Number.isSafeInteger(ref.byte_start) || !Number.isSafeInteger(ref.byte_end) || ref.byte_start! < 0 || ref.byte_end! <= ref.byte_start! || typeof ref.quote !== "string" || !ref.quote))
    throw new Error("请选择完整的原文范围。");
  return tool;
}

/** 任务意图只进入提示词，固定对象仍交给共享 Core 核验。 */
export async function writingPrompt(input: WritingPromptRequest, context: WorkHandoffContext): Promise<WritingPromptResult> {
  const tool = validateWritingPrompt(input, context.work);
  const fixed = await workHandoff(context.work.kind, input.object_ref, context);
  if (tool.id === "change-impact") {
    const locator = input.impact_task_id
      ? await context.authoring.prepareImpactComparison({...input, impact_task_id:input.impact_task_id},
        context.environment.client, context.environment.collaborationDirectory)
      : undefined;
    context.check();
    if (locator === null) return {status: "revision_conflict"};
    return {prompt: [
      tool.goal,
      "本次想比较的改动如下。",
      input.change_goal!.trim(),
      "以固定分集或选区为起点。按权限读取相关剧本修订和已登记制作映射，注明读取范围、缺项及每个判断的出处。已登记引用与语义建议分开。镜头建议附可核对的版本和区间，费用附依据或标为待核对。",
      locator
        ? `作者已准备固定比较任务。先使用 hetu_open_collaboration_task 打开 task_locator ${JSON.stringify(locator)}，回读固定来源、已有成果及公开意见。需要补充的分集或片段请标明。`
        : "请发现 creative_tasks.preview_prompt、prepare 和 submit_result 的实际 Schema。恢复已有固定任务，或准备 drama_change_impact 任务，固定当前分集为 target_ref 并将它和相关获权文稿列入 input_refs。已有选段时，一并固定 focus_range。",
      "同一批次交回「维持现有安排」和「采用拟议改动」两份 Markdown 大纲候选。按实际状态报告部分结果。返回固定任务和提交引用，供我比较选择。",
      "先交回比较。等我明确选择方向及范围，再核对相关版本，按实际能力准备局部返工或低成本预演。",
      fixed,
    ].join("\n\n")};
  }
  return { prompt: `请协助我完成${tool.label}任务。${tool.goal}\n${input.object_ref.quote ? "仅处理下方固定选区，其他内容只作上下文。" : "处理下方固定文稿，先读取完整内容。"}按当前目标发现必要的 Skills 和 CLI/MCP 能力，沿已有任务接续；只提供解释或建议时可以直接回答，不建立空任务。需要持久返工时按实际 Schema 保存参考稿，保留原文、明确约束及未改范围。现实考据、已确定设定和探索方向分别表达，有意差异不能擅自修正。采纳和定稿按我的确切决定执行，已在对话作出的选择不重复要求桌面确认。保存后回读真实结果并给出引用。\n\n${fixed}` };
}
