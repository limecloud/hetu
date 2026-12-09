import path from "node:path";
import { sameWork, type WorkRef } from "@hetu/plugin-sdk";
import type { AppServer } from "./rpc.ts";
import { RecoveryStore } from "./recovery.ts";
import { CoverReview } from "./covers.ts";
import { NovelDetails } from "./novel-details.ts";
import { CanonReview } from "./canon.ts";
import { TaskReview, type TaskRef } from "./task-review.ts";
import { Authoring } from "./authoring.ts";
import { ManagementReview } from "./management.ts";
import { WorkChangeHistory } from "./work-changes.ts";
import { WorkChangeDrafts } from "./work-change-drafts.ts";
import { VersionReview } from "./versions.ts";
import { ResourceReview } from "./resources.ts";
import { MediaAccess } from "./media.ts";
import { VideoReview } from "./video-review.ts";
import { OutlineReview } from "./outlines.ts";
import {ProfessionalTools} from "./professional-tools.ts";
import type {ProfessionalPlugin} from "../professional-contract.ts";

export type WorkSessionPorts = {
  profile: string; recovery: RecoveryStore;
  active(): boolean;
  scopedReview(action: string, input: Record<string, unknown>): Promise<any>;
  confirm(message: string, detail: string, accept?: string): Promise<boolean>;
  chooseFile(options: any): Promise<string | undefined>;
  saveFile(options: any): Promise<string | undefined>;
  agentClient(): string;
  workspacePath: string;
  resolveWorkspace(work: WorkRef): string;
  collaborationContext(client: string): any;
  coreCliBinary(): string;
  copy(text: string): void;
  executionPolicy(): Promise<{preferences: {execution_mode: "auto" | "confirm"}}>;
  professionalPlugins():Promise<{plugins:ProfessionalPlugin[];plugin_state_error?:string}>;
};

/** 共享作品应用用例；Electron与MCP工作台只替换宿主IO，不复制审核和编辑规则。 */
export function createWorkSession(ref: WorkRef, selectedServer: AppServer, ports: WorkSessionPorts) {
  const { recovery, active, scopedReview, agentClient, collaborationContext, coreCliBinary } = ports;
  const work = ref;
  const clipboard = { writeText: (text: string) => ports.copy(text) };
  const confirm = async (options: any) => {
    const policy = await ports.executionPolicy();
    return policy.preferences.execution_mode === "auto" || ports.confirm(options.message,options.detail,options.buttons?.[1]);
  };
  const handlers = new Map<string, (...args:any[])=>any>();
  const shellHandler = (name: string, handler: (...args:any[])=>any) => handlers.set(name.slice(8), handler);
  const documentBufferDirectory = path.join(ports.profile, "buffers", work.workspace_id, work.object_id);
  const documentBuffer = (id: string) => recovery.read(path.join(documentBufferDirectory, id + ".json"));
  const draftTrials = new WorkChangeDrafts(work, documentBufferDirectory, documentBuffer);
  const workChanges = new WorkChangeHistory(ref,
    (action, input) => selectedServer.request("workspace/request", {action,input,contract_revision:"1"}),
    active,
    documentBuffer,
    id => resources.requireSaved(id),
  );
  function comparisonRegistrations(comparison: unknown) {
    if (!active()) throw new Error("作品已切换，请重新对照。");
    if (!Array.isArray(comparison) || comparison.length > 7 ||
        !comparison.every(item => item && typeof item.workspace_id === "string" &&
          typeof item.object_id === "string" && ["novel", "drama", "video"].includes(item.kind) && !sameWork(item, work)))
      throw new Error("请选择确切的对照作品。");
    return comparison.map((reference: WorkRef) => ({
      work_ref: reference, workspace_path: ports.resolveWorkspace(reference),
    })).filter(({work_ref}) => work_ref.workspace_id !== work.workspace_id);
  }
  async function methodUses(input: Record<string, unknown>) {
    const {comparison_work_refs = [], goals, method_sha256, method_sha256s, cursor, view} = input;
    if (!["goals", "methods", "uses"].includes(String(view))) throw new Error("请选择确切的读取范围。");
    const registrations = comparisonRegistrations(comparison_work_refs);
    const result = await selectedServer.request("workspace/method_uses", {registrations, input: {
      work_ref: work,
      ...(Array.isArray(comparison_work_refs) && comparison_work_refs.length ? {comparison_work_refs} : {}),
      ...(goals ? {goals} : {}),
      ...(method_sha256 ? {method_sha256} : {}),
      ...(method_sha256s ? {method_sha256s} : {}),
      ...(cursor ? {cursor} : {}),
      ...(view === "goals" ? {group_by_goal: true} : view === "methods" ? {group_by_method: true, include_evidence: true} : {}),
      limit: 20,
    }});
    if (!active()) throw new Error("作品已切换，请重新对照。");
    return result;
  }
  async function replayMethodUse(input: Record<string, unknown>) {
    const {comparison_work_refs = [], source_work_ref, use_ref} = input;
    const registrations = comparisonRegistrations(comparison_work_refs);
    const result = await selectedServer.request("workspace/replay_method_use", {
      work_ref: work, comparison_work_refs, source_work_ref, use_ref, registrations,
    });
    if (!active()) throw new Error("作品已切换，请重新对照。");
    return result;
  }
  async function reviewWorkGroup(method: "groupOptions" | "reviewGroup", input: Record<string, unknown>) {
    const registration = (reference: WorkRef) => ({
      work_ref: reference, workspace_path: ports.resolveWorkspace(reference),
    });
    if (!active()) throw new Error("作品已切换，请重新打开管理方案。");
    if (method === "groupOptions") {
      const {work_ref, cursor} = input;
      const page = await selectedServer.request("workspace/work_group_options", {
        input: {work_ref, ...(cursor ? {cursor} : {})},
        registrations: [registration(work_ref as WorkRef)],
      });
      if (!active()) throw new Error("作品已切换，请重新选择方案。");
      return page;
    }
    const {items} = input;
    if (!Array.isArray(items) || items.length < 2 || items.length > 8)
      throw new Error("请选择两部作品以上的固定方案。");
    const registrations: ReturnType<typeof registration>[] = [];
    function include(reference: WorkRef) {
      if (registrations.some(row => sameWork(row.work_ref, reference))) return;
      try { registrations.push(registration(reference)); }
      catch { /* Core 将不可用的登记显示为单项读取失败。 */ }
    }
    items.forEach(item => include(item?.work_ref));
    const targets: WorkRef[] = await selectedServer.request("workspace/work_group_targets", {
      input: {items}, registrations,
    });
    if (!active()) throw new Error("作品已切换，请重新打开管理方案。");
    targets.forEach(include);
    const group = await selectedServer.request("workspace/review_group", {input: {items}, registrations});
    if (!active()) throw new Error("作品已切换，请重新打开管理方案。");
    return group;
  }
  async function methodComparisonHandoff(input: unknown) {
    if (!input || typeof input !== "object") throw new Error("请先选择要固化的方法。");
    const {comparison_work_refs, goals, methods, replay_refs = []} = input as Record<string, unknown>;
    const digest = /^[0-9a-f]{64}$/;
    if (!Array.isArray(methods) || !methods.length || methods.length > 8 ||
        !methods.every(item => item && typeof item.method_sha256 === "string" && digest.test(item.method_sha256) &&
          typeof item.evidence_sha256 === "string" && digest.test(item.evidence_sha256)) ||
        !Array.isArray(goals) || !goals.length)
      throw new Error("请先取得所选目标和方法的固定依据。");
    const expected = new Map<string, string>(methods.map(item => [item.method_sha256, item.evidence_sha256]));
    if (expected.size !== methods.length) throw new Error("请选择不同的方法进行对照。");
    if (!Array.isArray(replay_refs) || replay_refs.length > 8)
      throw new Error("一次最多可带入八条复验样例。");
    const replays = [];
    const replayedUses = new Set<string>();
    for (const reference of replay_refs) {
      if (!reference || !expected.has(reference.method_sha256))
        throw new Error("复验记录须对应所选方法。");
      const {source_work_ref, use_ref, method_sha256} = reference;
      if (replayedUses.has(use_ref?.sha256)) throw new Error("请选择不同的复验记录。");
      const replay = await replayMethodUse({comparison_work_refs, source_work_ref, use_ref});
      if (replay.execution.method_sha256 !== method_sha256 || !goals.includes(replay.goal))
        throw new Error("复验记录须对应所选方法和创作目标。");
      replayedUses.add(replay.use_ref.sha256);
      replays.push(replay);
    }
    const result = await methodUses({comparison_work_refs, goals, method_sha256s: [...expected.keys()], view: "methods"});
    if (result.status !== "succeeded") throw new Error(result.error?.message ?? "无法核对方法使用记录。");
    const records: {method_sha256: string; evidence_sha256: string}[] = result.data.methods;
    if (records.length !== expected.size || records.some(record =>
      expected.get(record.method_sha256) !== record.evidence_sha256))
      throw new Error("方法使用记录已有变化，请重新对照后再交接。");
    return {kind: "work_change_method_comparison", work_ref: work,
      comparison_work_refs: result.data.work_refs?.slice(1) ?? [], goals,
      read_action: "hetu.work_changes.methods.list_uses", methods: records,
      ...(replays.length ? {replays} : {})};
  }
  shellHandler("desktop:workChanges", async (method: string, input: any = {}) => {
    if (method === "list") return workChanges.list(input);
    if (method === "review") return workChanges.review(input);
    if (method === "prepare") return workChanges.prepare(input.change_ref);
    if (method === "restore") return workChanges.restore(input.token);
    if (method === "methodUses") return methodUses(input);
    if (method === "replayMethodUse") return replayMethodUse(input);
    if (method === "groupOptions" || method === "reviewGroup") return reviewWorkGroup(method, input);
    if (method === "listDrafts") {
      const drafts = await draftTrials.list(input.document_ids);
      if (!active()) throw new Error("作品已切换，请重新选择草稿。");
      return drafts;
    }
    if (method === "captureDraft" || method === "captureDrafts") {
      const {document_ref, content, operation_key} = input;
      const payload = method === "captureDraft"
        ? {document_ref, content}
        : {documents: await draftTrials.select(input.selected)};
      if (!active()) throw new Error("作品已切换，请重新选择草稿。");
      const result = await selectedServer.request("workspace/request", {
        action: "hetu.work_changes.drafts.capture", contract_revision: "1",
        input: {work_ref: work, ...payload, operation_key},
      });
      if (!active()) throw new Error("作品已切换，请重新打开文稿。");
      return result;
    }
    throw new Error("未知变更历史操作。");
  });
  let taskReview: TaskReview, authoring: Authoring, management: ManagementReview, versions: VersionReview, resources: ResourceReview, media: MediaAccess;
  let videoReview: VideoReview | undefined, outlineReview: OutlineReview | undefined, covers: CoverReview | undefined, novelDetails: NovelDetails | undefined, canon: CanonReview;
      media = new MediaAccess(ref, selectedServer,
        () => active());
      taskReview = new TaskReview(
        ref,
        path.join(ports.profile, "task-buffers"),
        recovery,
        (action, input) =>
          selectedServer.request("workspace/request", {
            action,
            input,
            contract_revision: "1",
          }),
        () =>
          active(),
      );
      authoring = new Authoring(
        ref,
        path.join(ports.profile, "author-buffers"),
        recovery,
        (action, input) =>
          selectedServer.request("workspace/request", {
            action,
            input,
            contract_revision: "1",
          }),
        () =>
          active(),
        documentBuffer,
      );
      outlineReview = ref.kind === "novel" ? new OutlineReview(ref, path.join(ports.profile, "outline-review"), recovery,
        (action, input) => selectedServer.request("workspace/request", { action, input, contract_revision: "1" }),
        () => active()) : undefined;
      videoReview = ref.kind === "video" ? new VideoReview(ref, path.join(ports.profile, "video-review"), recovery,
        (action, input) => selectedServer.request("workspace/request", { action, input, contract_revision: "1" }),
        () => active(),
        (method, input) => selectedServer.request(method, input)) : undefined;
      resources = new ResourceReview(
        ref,
        path.join(ports.profile, "resource-buffers"),
        recovery,
        (action, input) => selectedServer.request("workspace/request", { action, input, contract_revision: "1" }),
        () => active(),
      );
      canon = new CanonReview(
        ref, path.join(ports.profile, "canon-decisions"), recovery,
        (action, input) => selectedServer.request("workspace/request", { action, input, contract_revision: "1" }),
        () => active(),
      );
      novelDetails = ref.kind === "novel" ? new NovelDetails(
        ref, path.join(ports.profile, "novel-decisions"), recovery,
        (action, input) => selectedServer.request("workspace/request", { action, input, contract_revision: "1" }),
        () => active(),
      ) : undefined;
      covers = ref.kind === "novel" ? new CoverReview(
        ref, path.join(ports.profile, "cover-decisions"), recovery,
        (action, input) => selectedServer.request("workspace/request", { action, input, contract_revision: "1" }),
        () => active(),
      ) : undefined;
      versions = new VersionReview(
        ref, path.join(ports.profile, "version-decisions"), recovery,
        (action, input) => selectedServer.request("workspace/request", { action, input, contract_revision: "1" }),
        () => active(),
      );
      management = new ManagementReview(
        ref,
        path.join(ports.profile, "management-buffers"),
        recovery,
        scopedReview,
        (action, input) =>
          selectedServer.request("workspace/request", {
            action,
            input,
            contract_revision: "1",
          }),
        () =>
          active(),
        documentBuffer,
        id => resources.requireSaved(id),
        {
          registrations: async proposal => {
            const works: WorkRef[] = await selectedServer.request("workspace/review_targets", {
              work_ref: work, proposal,
            });
            return works.map(work_ref => ({work_ref, workspace_path: ports.resolveWorkspace(work_ref)}));
          },
          call: (proposal, action, input, registrations) =>
            selectedServer.request("workspace/review", {
              work_ref: work, proposal, registrations, request: {action, input, contract_revision: "1"},
            }),
        },
      );
    shellHandler(
      "desktop:tasks",
      (method: string, ref?: TaskRef, params?: any) => {
        if (!taskReview) throw new Error("请先选择当前作品。");
        if (method === "list") return taskReview.list(params?.cursor, params?.target_document_id);
        if (method === "revision_target") return taskReview.revisionTarget(params);
        if (!ref) throw new Error("缺少确切任务引用。");
        if (method === "assessment") return taskReview.assess(ref,params);
        if (method === "continuation") return taskReview.continuation(ref,params);
        if (method === "clip") return taskReview.clip(ref, params).then(async clip => ({
          ...await media.open(clip.assetRef, clip.workRef), title: clip.title, start: clip.start, end: clip.end,
        }));
        if (method === "journal") return taskReview.journal(ref);
        if (method === "recover") return taskReview.recover(ref);
        if (method === "call")
          return taskReview.call(ref, params.name, params.arguments);
        if (method === "resource") return taskReview.resource(ref, params.uri);
        throw new Error("未知任务审阅能力。");
      },
    );
    shellHandler(
      "desktop:read",
      async (action: string, input: Record<string, unknown>) => {
        if (!authoring) throw new Error("请选择当前作品。");
        return authoring.read(action, input);
      },
    );
    shellHandler("desktop:execution", async (request: any) => {
      if (!active()) throw new Error("作品已切换，请重新打开执行计划。");
      const fixed = structuredClone(request);
      if (["hetu.execution.invoke", "hetu.execution.prepare"].includes(fixed?.action)) {
        if (fixed.input?.workspace_path && fixed.input.workspace_path !== ports.workspacePath) throw new Error("执行请求不属于当前工作区。");
        fixed.input = {...fixed.input, workspace_path: ports.workspacePath};
      }
      return selectedServer.request("execution/request", {client_adapter: agentClient(), request: fixed});
    });
    const professional=new ProfessionalTools(work,{
      check:()=>{if(!active())throw Error("作品已切换，请重新打开专业工具。");},
      plugins:ports.professionalPlugins,client:agentClient,workspacePath:ports.workspacePath,
      handoff:(kind,object)=>authoring.handoff(kind,object),
      read:async(action,input)=>{
        const envelope=await selectedServer.request("execution/request",{client_adapter:agentClient(),request:{action:"hetu.execution.invoke",contract_revision:"1",input:{workspace_path:ports.workspacePath,command:{action,contract_revision:"1",input}}}});
        if(envelope.status!=="succeeded")throw Error(envelope.error?.message??"专业能力读取失败。");
        const result=envelope.data.result;if(result.status!=="succeeded")throw Error(result.error?.message??"专业能力读取失败。");return result.data;
      },
    });
    shellHandler("desktop:professional",(method:string,input:any)=>professional.call(method,input));
    shellHandler("desktop:canon", async (method: string, input: any = {}) => {
      const current = canon;
      if (!current) throw new Error("请选择当前作品。");
      if (method === "get") return current.get(input.revision);
      if (method === "preview") return current.preview(input);
      if (method === "save") {return current.save(input);}
      if (method === "lock") {return current.lock(input);}
      if (method === "recover") return current.recover();
      if (method === "acknowledge") return current.acknowledge();
      throw new Error("未知设定用例。");
    });
    shellHandler("desktop:novel", async (method: string, input: any = {}) => {
      const current = novelDetails;
      if (!current) throw new Error("请选择当前小说。");
      if (method === "get") return current.get();
      if (method === "save") {return current.save(input);}
      if (method === "recover") return current.recover();
      if (method === "acknowledge") return current.acknowledge();
      throw new Error("未知小说编辑用例。");
    });
    shellHandler("desktop:covers", async (method: string, input: any = {}) => {
      const current = covers;
      if (!current) throw new Error("请选择当前小说。");
      if (method === "get") return current.get(input.revision);
      if (method === "requests") return current.requests(input.cursor);
      if (method === "candidates") return current.candidates(input.request_id);
      if (method === "prepare") {return current.prepare(input);}
      if (method === "commit") return current.commit(input.token);
      if (method === "recover") return current.recover();
      if (method === "acknowledge") return current.acknowledge();
      if (method === "choose_file") {
        const selected = await ports.chooseFile({ title: "选择封面图片", properties: ["openFile"], filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp"] }] });
        return selected ? current.chooseFile(selected) : null;
      }
      throw new Error("未知封面用例。");
    });
    shellHandler("desktop:outlines", async (method: string, input: any = {}) => {
      const current = outlineReview;
      if (!current) throw new Error("请选择当前小说。");
      if (method === "get") return current.get();
      if (method === "save") {return current.save(input);}
      if (method === "draft") {return current.draft(input.value);}
      if (method === "recover") return current.recover();
      throw new Error("未知大纲用例。");
    });
    shellHandler("desktop:video", async (method: string, input: any = {}) => {
      const current = videoReview;
      if (!current) throw new Error("请选择当前视频作品。");
      if (["list", "media", "feedback", "delivery", "decision_history"].includes(method)) return current.read(method, input);
      if (method === "script_scene") return current.scriptScene(input);
      if (method === "save_feedback") {return current.saveFeedback(input);}
      if (method === "journal") return current.journal();
      if (method === "recover") return current.recover();
      if (method === "decision_journal") return current.decisionJournal();
      if (method === "prepare_decision") return current.prepareDecision(input);
      if (method === "save_decision") return current.saveDecision(input.token);
      if (method === "recover_decision") return current.recoverDecision();
      if (method === "acknowledge_decision") return current.acknowledgeDecision(input);
      if (method === "draft") {return current.draft(input.media_ref, input.value);}
      if (method === "export") return current.exportFile(input.media_ref, async name => {
        return ports.saveFile({ title: "导出本版视频", defaultPath: name });
      });
      if (method === "export_caption") return current.exportCaption(input.media_ref, input.caption_ref, async name => {
        return ports.saveFile({ title: "导出本版字幕", defaultPath: name, filters: [{ name: "WebVTT字幕", extensions: ["vtt"] }] });
      });
      throw new Error("未知视频审阅用例。");
    });
    shellHandler("desktop:media", async (method: string, input: any = {}) => {
      const current = media;
      if (!current) throw new Error("请选择当前作品。");
      if (method === "open") return current.open(input);
      if (method === "release") return current.release(input.url);
      if (method === "proposal" && management) {
        const {proposal_id, proposal_sha256} = input;
        const registrations = await management.registrations({proposal_id, proposal_sha256});
        if (registrations.length) return current.openReview(input, registrations);
        const fixed = await management.source(input);
        if (!fixed.evidence?.asset_ref || !fixed.evidence?.media_ref)
          throw new Error("请选择方案中登记的媒体区间。");
        const {work_ref, asset_ref, range, time_base, title} = fixed.evidence;
        const opened = await current.open(asset_ref, work_ref);
        return {...opened, title, range, time_base};
      }
      throw new Error("未知媒体预览用例。");
    });
    shellHandler("desktop:resources", async (method: string, input: any = {}) => {
      const current = resources;
      if (!current) throw new Error("请选择当前作品。");
      if (method === "list") return current.list(input);
      if (method === "get") return current.get(input.resource_id, input.revision);
      if (method === "draft") {return current.draft(input.resource_id, input.value);}
      if (method === "usages") return current.usages(input.resource_id, input.cursor);
      if (method === "prepare") {return current.prepare(input.resource_id, input.revision, input.sha256, input.kind, input.edits);}
      if (method === "recover") return current.recover(input.resource_id);
      if (method === "acknowledge") return current.acknowledge(input.resource_id, input.operation_key);
      if (method === "commit") {
        const prepared = current.prepared(input.token);
        const answer = await confirm({
          type: "question", buttons: ["取消", "确认资料决定"], defaultId: 0, cancelId: 0,
          message: prepared.decision.title + "？",
          detail: "仅提交已审阅的资料版本。历史与使用位置保留，后来的修改将阻止覆盖。",
        });
        if (!answer) throw new Error("已取消资料决定。");
        return current.commit(input.token);
      }
      throw new Error("未知资料用例。");
    });
    shellHandler("desktop:versions", async (method: string, input: any = {}) => {
      const current = versions;
      if (!current) throw new Error("请选择当前作品。");
      if (method === "journal") return current.journal();
      if (method === "prepare") return current.prepare(input.snapshot_id, input.snapshot_sha256);
      if (method === "recover") return current.recover();
      if (method === "acknowledge") return current.acknowledge(input.operation_key);
      if (method === "commit") {
        const preview = current.prepared(input.token);
        const answer = await confirm({
          type: "question", buttons: ["取消", "批准此版本"], defaultId: 0, cancelId: 0,
          message: "批准「" + preview.view.snapshot.message + "」？",
          detail: "仅批准已审阅的固定文稿差异。由 Agent 执行提交；当前正文、未保存稿和工作区分支保持。",
        });
        if (!answer) throw new Error("已取消版本批准。");
        return current.commit(input.token);
      }
      if (method === "continue") {
        const view = await current.read("snapshot", { snapshot_id: input.snapshot_id });
        if (view.snapshot_sha256 !== input.snapshot_sha256) throw new Error("快照摘要已变化。");
        const context = collaborationContext(agentClient()), access = await context.status();
        if (!access.authorized) throw new Error("请先授权当前作品的 Agent 连接。");
        context.check();
        clipboard.writeText("请接续当前作品的固定文稿版本。先回读快照与执行状态；批准不等于执行。若已有执行键，必须沿原键恢复，不重复提交。\n" + JSON.stringify({
          core_cli: coreCliBinary(), client_adapter: context.client,
          ...(process.env.HETU_COLLABORATION_DIR ? { collaboration_directory: process.env.HETU_COLLABORATION_DIR } : {}),
          management_ref: access.management_ref, work_ref: view.snapshot.work_ref,
          snapshot_id: view.snapshot.snapshot_id, snapshot_sha256: view.snapshot_sha256,
          execute_action: "hetu.git.snapshot", phase: "execute",
          suggested_first_execution_key: "execute-" + view.snapshot.snapshot_id,
        }, null, 2));
        return { copied: true };
      }
      return current.read(method, input);
    });
    shellHandler("desktop:author", async (method: string, input: any) => {
      const current = authoring,
        tasks = taskReview;
      if (!current || !tasks) throw new Error("请选择当前作品。");
      if (method === "rename") {return current.rename(input.document_id, input.base_revision_id, input.title);}
      if (method === "duplicate") return current.duplicate(input.document_id, input.base_revision_id);
      if (method === "move_range") return current.moveRange(input.document_id, input.base_revision_id, input.range, input.target_ref);
      if (method === "move_to_new") return current.moveToNew(input.document_id, input.base_revision_id, input.range, input.target);
      if (method === "restore_move") return current.restoreMove(input.document_id, input.move_ref);
      if (method === "adoption_options")
        return current.adoptionOptions(
          await tasks.candidate(input.task_ref, input.candidate_id, input.submission_id),
          input.task_ref,
        );
      if (method === "adoption") {
        return current.adoption(
          await tasks.candidate(input.task_ref, input.candidate_id, input.submission_id),
          input.task_ref,
          input.new_target,
        );}
      if (method === "adoption_context")
        return current.adoptionContext(
          await tasks.candidate(input.task_ref, input.candidate_id, input.submission_id),
          input.task_ref,
        );
      if (method === "adoption_partial") {
        return current.adoptionPartial(input.token, input.source, input.target);
      }
      if (method === "check") return current.check(input.document_id);
      if (method === "finalization") {
        return current.finalization(
          input.document_id,
          input.report_ref,
          input.comments,
          input.coverage,
        );}
      if (method === "withdrawal") {return current.withdrawal(input.document_id, input.reason);}
      if (method === "journal") return current.journal(input.document_id);
      if (method === "acknowledge")
        return current.acknowledge(input.document_id, input.operation_key);
      if (method === "recover") return current.recover(input.document_id, input.operation_key);
      if (method === "new_adoption_journal")
        return current.journal(input.task_ref);
      if (method === "new_adoption_recover")
        return current.recover(input.task_ref);
      if (method === "new_adoption_acknowledge")
        return current.acknowledge(input.task_ref, input.operation_key);
      if (method === "commit") {
        const prepared = current.prepared(input.token);
        const decision = await confirm({
          type: "question",
          buttons: ["取消", "确认"],
          defaultId: 0,
          cancelId: 0,
          message: prepared.title + "？",
          detail:
            "仅提交刚才审阅的固定预览。并发变化将阻止提交，历史修订与来源继续保留。",
        });
        if (!decision)
          throw new Error("已取消，作品保持原状态。");
        return current.commit(input.token);
      }
      throw new Error("未知作者用例。");
    });
    shellHandler(
      "desktop:management",
      async (method: string, input: any = {}) => {
        const current = management;
        if (!current) throw new Error("请选择当前作品。");
        if (method === "list") return current.list(input.cursor);
        if (method === "get")
          return current.get(input.proposal_id, input.proposal_sha256);
        if (method === "source") return current.source({
          proposal_id: input.proposal_id,
          proposal_sha256: input.proposal_sha256,
          source: input.source,
        });
        if (method === "verify")
          return current.verify(input.proposal_id, input.proposal_sha256);
        if (method === "prepare")
          return current.prepare(
            input.proposal_id,
            input.proposal_sha256,
            input.state_revision,
            input.decision,
          );
        if (method === "recover") return current.recover(input.proposal_id);
        if (method === "acknowledge")
          return current.acknowledge(input.proposal_id, input.operation_key);
        if (method === "restore-request") {
          const view = await current.get(input.proposal_id, input.proposal_sha256);
          if (view.action !== "hetu.work_changes.apply" || view.state !== "executed" || !view.result?.change_ref)
            throw new Error("请选择已执行的整组改动。");
          const request = {
            work_ref: work, change_ref: view.result.change_ref,
            operation_key: "restore-" + view.result.change_ref.change_id,
          };
          const instructions = view.result.change?.plugin_changes?.length
            ? "先读取原组变更和原专业对象的前后修订。发现原插件的数据类型与 restore_archive_collections，按专业规则准备逆向候选，将候选引用加入 plugin_candidates。预查影响后，用 hetu.agent_operations.prepare 固定撤销方案供我审阅并决定。\n"
            : "先预查影响，再按当前执行模式撤销。\n";
          if (!active()) throw new Error("作品已变化，请重新打开管理方案。");
          clipboard.writeText(
            "请核对这组作品改动的撤销范围。发现 hetu.work_changes.restore，沿以下固定引用继续。保留原方案及操作键，未知结果先回读。\n" +
              instructions +
              JSON.stringify(request, null, 2),
          );
          return {copied: true};
        }
        if (method === "commit") {
          const prepared = current.prepared(input.token);
          const answer = await confirm({
            type: "question",
            buttons: ["取消", "确认决定"],
            defaultId: 0,
            cancelId: 0,
            message: prepared.decision.title + "？",
            detail:
              "仅确认刚才审阅的固定方案。批准后由外部 Agent 执行；作品或审核状态变化将阻止提交。",
          });
          if (!answer) throw new Error("已取消审核决定。");
          return current.commit(input.token);
        }
        if (method === "continue") {
          const view = await current.get(
            input.proposal_id,
            input.proposal_sha256,
          );
          if (view.state !== "approved" || !view.is_current || view.is_expired)
            throw new Error(
              "当前方案尚未获批、已过期或基线已变化，请刷新核对。",
            );
          const context = collaborationContext(agentClient()),
            status = await context.status();
          if (!status.authorized) throw new Error("当前作品授权已撤销。");
          const request = {
            client_adapter: context.client,
            management_ref: status.management_ref,
            work_ref: context.work,
            core_cli: coreCliBinary(),
            ...(process.env.HETU_COLLABORATION_DIR
              ? { collaboration_directory: process.env.HETU_COLLABORATION_DIR }
              : {}),
            action: "hetu.agent_operations.execute",
            input: {
              proposal_id: view.proposal_id,
              proposal_sha256: view.proposal_sha256,
              operation_key:
                "execute-" + view.proposal_id + "-" + view.proposal_sha256,
            },
          };
          context.check();
          clipboard.writeText(
            "请以当前客户端的精确管理授权执行已批准的固定方案；保留此原键，未知结果先回读，不重新准备或更换输入。执行后回读作品并告诉我结果。\n" +
              JSON.stringify(request, null, 2),
          );
          return { copied: true };
        }
        throw new Error("未知管理方案用例。");
      },
    );
    shellHandler(
      "desktop:buffer",
      async (document_id: string, value: unknown, kind = "document") => {
        if (!work || !/^doc_[a-f0-9-]{36}$/.test(document_id))
          throw new Error("编辑对象无效。");
        if (!["document", "annotations"].includes(kind))
          throw new Error("恢复稿类型无效。");
        const name = path.join(
          documentBufferDirectory,
          document_id +
            (kind === "annotations" ? ".annotations" : "") +
            ".json",
        );
        if (value === undefined) return recovery.read(name);
        // 正文恢复同时含编辑稿、原基线和固定待提交输入，覆盖三份合法长文。
        await recovery.write(
          name,
          value,
          (kind === "document" ? 16 : 4) * 1024 * 1024,
        );
        return true;
      },
    );

  return { taskReview, authoring, management, versions, resources, media, videoReview, outlineReview, covers, novelDetails, canon, methodComparisonHandoff,
    async call(method: string, args: any[]) {
      if (!active()) throw new Error("作品上下文已变化，请重新打开对应作品。");
      const handler = handlers.get(method);
      if (!handler) throw new Error("未知工作台用例。");
      return handler(...args);
    },
    async dispose() { await media.dispose(); await recovery.flush(); },
  };
}
export type WorkSession = ReturnType<typeof createWorkSession>;
