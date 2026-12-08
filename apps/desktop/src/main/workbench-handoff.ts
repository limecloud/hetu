import { sameWork, type WorkRef } from "@hetu/plugin-sdk";
import type { Authoring } from "./authoring.ts";
import type { SettingsReview } from "./settings.ts";
import {creativeParticipation} from "../creative-request.ts";

export type HandoffEnvironment = {
  client: string;
  coreCli: string;
  collaborationDirectory?: string;
  localSettingsDirectory?: string;
};
const machine = (environment: HandoffEnvironment) => ({
  client_adapter: environment.client, core_cli: environment.coreCli,
  ...(environment.collaborationDirectory ? { collaboration_directory: environment.collaborationDirectory } : {}),
});
const text = (prompt: string, context: unknown) => prompt + "\n" + JSON.stringify(context, null, 2);

/** 两个作者工作台交接相同的固定事实，宿主仅负责递送文字。 */
export function creationHandoff(kind: string, environment: HandoffEnvironment, managedSession = false) {
  const name = ({novel:"小说",drama:"原创剧本",video:"独立视频"} as Record<string,string>)[kind];
  if (!name) throw new Error("请选择要创建的作品类型。");
  return text("请和我筹备" + name + "。先讨论当前创作目标；临时构思可直接回答，不自动建立作品、章节或首任务。我明确要保留或进入持续创作时，再发现河图实际能力并创建必要内容。不要强制完整设定、大纲或无关上游作品，不直接写 .hetu，不要求我转填表单；参考稿、采纳及定稿沿 Core 合同分别处理。", {
    work_type:kind,...(managedSession ? {client_adapter:environment.client,machine_entrypoint:"hetu CLI/MCP"} : machine(environment)),first_action:"hetu.collaboration.inspect",creation_action:"hetu.creation_projects.create",
  });
}
export type WorkHandoffContext = {
  work: WorkRef; environment: HandoffEnvironment; authoring: Authoring;
  workspacePath: string; managedSession?: boolean; executionPolicy(): Promise<any>; summary(): Promise<any>; check(): void; managementRef?: unknown; pluginConnection?: unknown;
  methodComparisonHandoff?(input: unknown): Promise<unknown>;
};
export const handoffViewKind=(page:string,work:WorkRef)=>({"work.versions":"git","work.changes":"work_changes","work.import":"import","work.delivery":"delivery","work.links":"related_works","work.resources":"resources","novel.outlines":"structure","work.media":"media","work.images":"artwork","work.canon":"bible","work.tasks":"reviews","plugin.results":"plugin.results"} as Record<string,string>)[page]??work.kind;
export async function workHandoff(page: string, object: Record<string,unknown>, context: WorkHandoffContext) {
  let methodComparison: unknown;
  if ("method_comparison" in object) {
    if (page !== "work.changes" || Object.keys(object).length !== 1 || !context.methodComparisonHandoff)
      throw new Error("请从方法对照结果准备固化方案。");
    methodComparison = await context.methodComparisonHandoff(object.method_comparison);
    context.check();
  }
  const policy=await context.executionPolicy();context.check();
  const summary=await context.summary();context.check();
  const pageKind=page === "work.management" && object.revises
    ? "work_change_review" : page === "work.changes.trial" ? "work_change_trial" : handoffViewKind(page,context.work);
  const {restore_requested, retain_method_requested, ...references} = object;
  const restore = page === "work.changes" && restore_requested === true && !!references.change_ref;
  const retainMethod = page === "work.changes" && retain_method_requested === true && !!references.change_ref;
  const result=await context.authoring.handoff(pageKind,methodComparison ? {} : references);context.check();
  if(result.status!=="succeeded")throw new Error(result.error?.message??"无法准备固定页面交接。");
  const handoff=result.data;
  const goal = methodComparison
    ? "请为我选中的方法准备固化方案。以附带的作品、目标和 methods 为范围，用 hetu.work_changes.methods.list_uses 传入 method_sha256s，并设置 group_by_method 和 include_evidence。逐一核对每种方法的 evidence_sha256。跨作品读取使用各自当前的精确授权。replays 是工作台刚核对的原试算结果；需要复验其他记录时使用代表应用的 work_ref 和 retained_method.method_ref。较早的记录可按方法摘要查 methods.list。比较适用条件、参数、复验结果及缺少的证据，由我选择是否保留某种方法、生成或安装技能或插件。"
    : object.video_feedback_ref
    ? "请按附带的固定视频意见返工。先按前版和意见引用读回原始区间，再使用有权的制作工具。交回时以原视频为 previous_media_ref，带 revision_source.feedback_ref，有可验证落点时附本版 output_range。保留原版与意见，交回视频供我看片确认。"
    : pageKind === "work_change_trial"
      ? handoff.fixed_refs.some((reference: {kind: string}) => reference.kind === "work_change_baseline")
        ? "请围绕所选正文和我接下来提供的目标试算。先发现实际动作与同版工作法，用 fixed_refs 中 work_change_baseline 的 work_ref 和 baseline 调用 hetu.work_changes.state。读取 state.documents 的 ranges，用本次 state_sha256 和绝对字节坐标试算并交回差异。基线过期时请我重新选择正文。"
        : "请围绕所选文稿和我接下来提供的目标准备作品转换试算。先读取下面的固定引用并核对文稿当前性。发现 hetu.work_changes.baseline、hetu.work_changes.state 和 hetu.work_changes.transform。有草稿时，将对应文稿身份放入 selection.document_ids，并在 selection.draft_refs 选入同一批固定草稿。用 state 核对脚本实际读取的内容，按所读状态试算并交回差异。仅附正式修订时，以保存后的修订固定基线并交回差异。"
    : pageKind === "work_change_review"
      ? "请按附带意见调整这份整组改动。先用 hetu.agent_operations.get 和原方案摘要读取确切内容。有 revises.video_clip 时，将它传给 source.plugin_change，核对剪辑版本、固定素材和输出区间。以当前作品基线重新试算，用 hetu.agent_operations.prepare 准备新版，原样传入 revises。保留原方案及决定，交回新版供我审阅。"
    : restore
      ? "请为选中的成组变更准备撤销方案。先用固定 change_ref 读取原记录，发现原插件能力和数据类型，并从原变更的后置修订准备逆向候选。类型声明 restore_archive_collections 时，按插件工作法保留本组新增条目并归档。携带所有 plugin_candidates 调用 hetu.work_changes.restore_preview，再用 hetu.agent_operations.prepare 为 hetu.work_changes.restore 准备同一范围的方案。交回固定方案供我审阅并决定。"
    : retainMethod
      ? references.method_candidate_ref
        ? "请留存选中专业成果的转换方法。先用固定 change_ref 读取历史，核对原 method_candidate_ref。发现 hetu.work_changes.methods.record_use 的实际 Schema，以 applied、原变更引用、该候选引用和明确的方法名登记，沿当前执行模式处理。回读留存引用并用 methods.replay 核对原计算。"
        : "请留存选中变更所用的剪法。先用固定 change_ref 读取历史，发现 hetu.work_changes.methods.record_use 的实际 Schema，以 applied、原变更引用和明确的方法名登记，沿当前执行模式处理。回读留存引用并用 methods.replay 核对原计算。"
    : page === "work.changes"
      ? "请核对当前作品的成组变更。若已选中记录，按固定引用读取前后版本。"
      : "请围绕当前目标接续作品。";
  const execution = restore
    ? "保留逆向候选、固定方案与原操作键。待我作出决定后接续执行。"
    : "需要调用河图时先读取实际执行模式和领域Schema，再读取固定修订与现有成果。auto直接处理，不要求逐库或逐任务授权；confirm先读取，将本次写入集中准备为固定计划，获得本次确认后连续执行。保留真实Agent身份、CAS与原操作键，未知结果先回读原计划。";
  return text(goal + creativeParticipation + execution, {
    work_ref:context.work,fixed_ref:summary.fixed_ref,page,
    ...(context.managedSession ? {client_adapter:context.environment.client,machine_entrypoint:"hetu CLI/MCP"} : {workspace_path:context.workspacePath,...machine(context.environment)}),
    execution_mode:policy.preferences.execution_mode,policy_revision:policy.execution_policy_revision,first_action:"hetu.execution.get_mode",execution_action:"hetu.execution.invoke",
    ...(Object.keys(object).length && !methodComparison ? {handoff_object: object} : {}),
    ...(!context.managedSession && context.managementRef ? {management_ref: context.managementRef} : {}),
    fixed_refs:methodComparison ? [...handoff.fixed_refs, methodComparison] : handoff.fixed_refs,
    direct_actions:handoff.direct_actions.map((a:any)=>a.name),proposal_actions:handoff.proposal_actions.map((a:any)=>a.name),
    ...(!context.managedSession && context.pluginConnection?{plugin_connection:context.pluginConnection}:{}),
  });
}
export function pluginResultText(fixed: unknown, connection: unknown, client: string) {
  return text("请通过河图的精确插件连接接续当前成果。先inspect或capabilities发现实际能力，再读取固定修订；按我的目标处理。范围仅此作品的插件对象，不含正文采纳、定稿或外部副作用。保留原操作键，未知结果先回读。", {
    ...(fixed as object),page:"plugin.results",client_adapter:client,plugin_connection:connection,limitations:["plugin_objects_only"],
  });
}
export function pluginWorkText(input: any, work: WorkRef, owner: string, managementRef: unknown, connection: unknown, client: string) {
  const fixed=input.object_ref?[{kind:"plugin_object",work_ref:work,owner_plugin_id:owner,...input.object_ref}]:[];
  return text("请通过河图的机器入口接续当前创作工程。先发现实际能力、读取固定成果，再按目标处理；保留原键，未知先回读。正文采纳、定稿、成片认可与外部副作用另行决定。", {
    goal:input.goal,work_ref:work,fixed_refs:fixed,node_id:input.node_id,run_ref:input.run_ref,client_adapter:client,management_ref:managementRef,plugin_connection:connection,
  });
}
export function migrationText(fixed: any, connection: object, client: string) {
  return text("请接续河图的固定插件数据升级。先使用精确插件连接发现实际能力，读取 migrations.get 和原键 operations.get；固定差异与 CAS 核验通过后执行 migrations.execute。保留迁移ID、方案摘要与原操作键，未知结果先回读。范围仅当前作品的插件对象，不包含正文采纳、定稿或其他副作用。", {
    page:"plugin.migration",client_adapter:client,plugin_connection:{...connection,...fixed},
  });
}
export async function settingsHandoff(method: string, input: any, context: {work?:WorkRef; settings:SettingsReview; environment:HandoffEnvironment; check():void}) {
  if(input.work_ref&&(!context.work||!sameWork(context.work,input.work_ref)))throw new Error("作品已切换，请重新交接。");
  const operation=method==="continue"?await context.settings.operation(input.operation_id):undefined;context.check();
  if(operation&&(operation.state!=="approved"||operation.is_expired||!operation.is_current))throw new Error("请选择当前仍有效的已批准方案。");
  const storage = input.section === "storage" || operation?.fixed.kind === "storage_cleanup";
  const computer = input.section === "computer" && !operation;
  const bots = input.section === "bots" && !operation;
  if(computer)return text("请核对河图当前计算机控制的实际能力、系统权限和独立电脑技能。先发现hetu.computer.request的Schema并读取capabilities和permissions；观察不申请系统授权。技能接入使用agent_connection固定安装方案，不更换题材套件，不把文件安装当作当前会话已加载。系统设置和重置由我在计算机控制设置页处理，不能用作品权限代替。",{...machine(context.environment),action:"hetu.computer.request",input:{method:"capabilities"},section:"computer",local_settings_directory:context.environment.localSettingsDirectory});
  if(bots)return text("请核对河图当前共享agent_session中的bots_enabled和confirm_new_bot_chat，再按我的目标准备本机偏好固定方案。Bot配置和聊天沿当前已获权WorkRef读取，不申请整库权限；停用保留原聊天、草稿、停止与原键查询。固定角色、模型和配置CAS继续核验，新聊天询问只影响桌面，不替代机器的范围核验。",{...machine(context.environment),action:"hetu.local_settings.get",input:{},section:"bots",local_settings_directory:context.environment.localSettingsDirectory});
  return text(storage ? "请核对河图当前本机资料的分类占用和可清理项目，使用inspect_storage快照与selected_ids准备storage_cleanup固定方案。只清理已核验缓存及已移除且无待恢复内容的会话。展示确切清单、大小和不可恢复影响；即使auto也按我的真实决定登记后执行。变化项保留，未知结果沿原方案及原执行键恢复；文件大小不冒充实际磁盘回收量。" : "请通过河图的独立机器入口处理本机设置。先读取实际偏好与套件目录，再按我的目标准备完整固定方案；我审阅后由你执行原方案。不要读密钥、改账号或声称安装代表本会话已加载。结果未知保留原操作及原键回读。", {
    ...machine({...context.environment,client:operation?.fixed.client_adapter??context.environment.client}),local_settings_directory:context.environment.localSettingsDirectory,
    ...(operation?{action:"hetu.local_settings.execute",input:{operation_id:operation.operation_id,sha256:operation.sha256,operation_key:"execute-"+operation.operation_id}}:{action:storage?"hetu.local_settings.inspect_storage":"hetu.local_settings.get",input:!storage&&input.work_ref?{work_ref:input.work_ref}:{},section:input.section??"preferences"}),
  });
}
