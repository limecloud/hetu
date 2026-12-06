import React, { useEffect, useRef, useState } from "react";
import {
  AppBridge,
  PostMessageTransport,
  McpUiMessageRequestSchema,
  McpUiMessageResultSchema,
  McpUiResourceTeardownResultSchema,
} from "@modelcontextprotocol/ext-apps/app-bridge";
import { desktop, data } from "./bridge.ts";
import type { SurfaceContext } from "./contributions.tsx";
import { AuthorAdoption, type AdoptedDocument } from "./author-review.tsx";
import { Icon, IconButton, PageActions, Workbench } from "./workbench.tsx";
import "./surface-pages.css";
import { usePreferences } from "./preferences.tsx";
import { readingProfile } from "@hetu/workbench-ui";
import type {WorkRef} from "@hetu/plugin-sdk";
import {TaskAssessment} from "./task-assessment.tsx";
import {pendingRevisionTask} from "../shared/revision-review.ts";

export function TaskReview({ work, notify, ai }: SurfaceContext) {
  const { agentStatus, setAgentStatus } = React.useContext(Workbench);
  const generation = useRef(0);
  const [tasks, setTasks] = useState<any[]>([]),
    [selected, setSelected] = useState<any>(),
    [cursor, setCursor] = useState<string>(),
    [loading, setLoading] = useState(true),
    [failed, setFailed] = useState(false);
  async function load(next?: string) {
    const epoch = generation.current;
    setLoading(true);
    setFailed(false);
    try {
      let result = data(
        await desktop.tasks("list", undefined, { cursor: next }),
      );
      const requested = agentStatus.taskId;
      const items = [...result.tasks];
      while (!next && requested && !items.some((task: any) => task.task_ref.task_id === requested) && result.next_cursor) {
        if (epoch !== generation.current) return;
        result = data(await desktop.tasks("list", undefined, { cursor: result.next_cursor }));
        items.push(...result.tasks);
      }
      if (epoch !== generation.current) return;
      setTasks((old) => (next ? [...old, ...items] : items));
      setCursor(result.next_cursor ?? undefined);
      const reviewable = requested
        ? items.find((task: any) => task.task_ref.task_id === requested)
        : items.find((task: any) => (task.submission_count > 0 || task.working_copy_count > 0) && task.state !== "closed");
      if (!next && requested && agentStatus.submissionId && !reviewable) {
        setFailed(true);
        notify("固定成果所属任务暂不可读。");
        return;
      }
      if (!next) setAgentStatus(previous => reviewable
        ? {state:"waiting_for_audit", taskId:reviewable.task_ref.task_id, message:reviewable.brief,
          ...(previous.taskId === reviewable.task_ref.task_id
            ? {submissionId:previous.submissionId, submissionSha256:previous.submissionSha256} : {})}
        : {state:"idle"});
    } catch (error) {
      if (epoch !== generation.current) return;
      setFailed(true);
      notify((error as Error).message);
    } finally {
      if (epoch === generation.current) setLoading(false);
    }
  }
  useEffect(() => {
    void load();
    return () => { generation.current++; setAgentStatus({ state: "idle" }); };
  }, [work]);
  useEffect(() => {
    if (agentStatus.taskId) setSelected(tasks.find(task => task.task_ref.task_id === agentStatus.taskId));
  }, [tasks, agentStatus.taskId]);
  return (
    <div className="task-review surface-page">
      <PageActions>
        <IconButton icon="refresh" label="刷新任务目录" disabled={loading} onClick={() => void load()}/>
        <button onClick={() => ai()}><Icon name="sparkles"/>让 AI 准备方案</button>
      </PageActions>
      {loading && !tasks.length ? (
        <p role="status">正在读取当前作品的任务…</p>
      ) : !tasks.length ? (
        <div className="surface-empty">
          <Icon name="shield" size={20}/>
          <p>
            {failed
              ? "任务目录未能读取，请重试。"
              : "还没有参考方案"}
          </p>
        </div>
      ) : (
        <>
          <label className="surface-task-selector">
            当前任务{" "}
            <select
              aria-label="当前审阅任务"
              value={selected?.task_ref.task_id ?? ""}
              onChange={(e) =>{setAgentStatus(previous=>({...previous,taskId:e.target.value,submissionId:undefined,submissionSha256:undefined}));setSelected(tasks.find((t)=>t.task_ref.task_id===e.target.value));}}
            >
              <option value="">选择需要审阅的任务</option>
              {tasks.map((task) => (
                <option
                  key={task.task_ref.task_id}
                  value={task.task_ref.task_id}
                >
                  {task.brief} {task.submission_count} 批成果{task.working_copy_count ? ` ${task.working_copy_count} 份工作稿` : ""}
                </option>
              ))}
            </select>
          </label>
          {cursor && (
            <button disabled={loading} onClick={() => void load(cursor)}>
              更多任务
            </button>
          )}
          {selected && (
            <>
            {agentStatus.submissionId&&<div className="actions"><span>正在查看固定成果批次</span><button onClick={()=>setAgentStatus(previous=>({...previous,submissionId:undefined,submissionSha256:undefined}))}>查看最新成果</button></div>}
            <TaskPanel
              key={selected.task_ref.task_id+(agentStatus.submissionId??"")}
              task={selected}
              workKind={work.kind}
              work={work}
              notify={notify}
              submissionId={agentStatus.submissionId}
              submissionSha256={agentStatus.submissionSha256}
            />
            </>
          )}
        </>
      )}
    </div>
  );
}

export function TaskPanel({
  task,
  notify,
  submissionId,
  submissionSha256,
  episodeDocumentId,
  workKind,
  work,
  quiet = false,
  reviewSession,
  reviewDocumentId,
  onAdopted,
}: {
  task: any;
  notify: (message: string) => void;
  submissionId?: string;
  submissionSha256?: string;
  episodeDocumentId?: string;
  workKind?: string;
  work: WorkRef;
  quiet?: boolean;
  reviewSession?: {drafts: Map<string, unknown>; capture?: () => Promise<void>};
  reviewDocumentId?: string;
  onAdopted?: (reference: AdoptedDocument) => Promise<void>;
}) {
  const preferences = usePreferences(), preferenceRef = useRef(preferences);
  preferenceRef.current = preferences;
  const [openedBatch, setOpenedBatch] = useState<{taskId: string; original?: string; id: string; sha: string; episodeDocumentId?: string}>();
  const opened = openedBatch?.taskId === task.task_ref.task_id && openedBatch?.original === submissionId ? openedBatch : undefined;
  const displayedId = opened?.id ?? submissionId;
  const displayedSha = opened?.sha ?? submissionSha256;
  const displayedEpisode = opened ? opened.episodeDocumentId : episodeDocumentId;
  const reviewKey = JSON.stringify([work, task.task_ref, displayedId, displayedSha]);
  const draftKey = reviewSession && displayedId && displayedSha
    ? JSON.stringify([work, task.task_ref, task.request_sha256, displayedId, displayedSha, reviewDocumentId, displayedEpisode])
    : undefined;
  const clipDialog = useRef<HTMLDialogElement>(null);
  const closeClipRef = useRef<() => void>(() => {});
  const [clip, setClip] = useState<{url: string; title: string; start: number; end: number}>();
  const [clipError, setClipError] = useState("");
  useEffect(() => {
    if (clip && !clipDialog.current?.open) clipDialog.current?.showModal();
  }, [clip]);
  const closeClip = () => {
    clipDialog.current?.close();
    setClip(undefined);
    closeClipRef.current();
  };
  const frame = useRef<HTMLIFrameElement>(null),
    [journal, setJournal] = useState<any>(),
    [refresh, setRefresh] = useState(0),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [loadingView, setLoadingView] = useState(true),
    [ready, setReady] = useState<{reviewKey: string; submissionId: string}>();
  useEffect(() => {
    let active = true,
      timer: ReturnType<typeof setTimeout>;
    const iframe = frame.current!;
    let playingUrl: string | undefined;
    let openingClip = false;
    let initialized = false;
    let reviewCheck = 0;
    let offeredEpisodeBatch: {submission_id: string; sha256: string} | undefined;
    const releaseClip = () => {
      if (playingUrl) {
        const url = playingUrl;
        playingUrl = undefined;
        void desktop.media("release", {url}).catch(() => {});
      }
    };
    const root = document.documentElement;
    const systemTheme = matchMedia("(prefers-color-scheme: dark)");
    const theme = (): "dark" | "light" => root.dataset.appearance === "dark" || root.dataset.effectiveAppearance === "dark" ? "dark" : "light";
    const readingContext = () => ({ kind: workKind === "drama" ? "screenplay" : "novel", preferences: {
      settings_revision: preferenceRef.current.settings_revision ?? 0,
      document_theme: preferenceRef.current.document_theme ?? "system",
      reading_profiles: {novel: readingProfile(preferenceRef.current, "novel"), screenplay: readingProfile(preferenceRef.current, "screenplay")},
    } });
    const bridge = new AppBridge(
      null,
      { name: "Hetu Luoshu author review", version: "0.9.0" },
      { serverTools: {}, serverResources: {},...(desktop.agentSessionHost&&desktop.promptDelivery?.drafts?{message:{text:{}},experimental:{"hetu/message":{drafts:true,directSend:false}}}:{}) },
      {
        hostContext: {
          theme: theme(),
          locale: preferenceRef.current.language ?? "zh-CN",
          "hetu/reading": readingContext(),
          "hetu/compactReview": quiet,
          "hetu/taskClipPlayback": work.kind === "drama",
          "hetu/impactConstraintDraft": work.kind === "drama",
          "hetu/impactPlanSwitcher": desktop.agentSessionHost === true && work.kind === "drama",
          "hetu/reviewBatchNavigation": true,
          ...(displayedSha ? {"hetu/reviewSubmissionSha256": displayedSha} : {}),
          ...(draftKey ? {"hetu/reviewDraft": true} : {}),
          "hetu/focusReviewBatch": !!opened || !!displayedEpisode,
          ...(displayedEpisode ? {"hetu/reviewEpisodeDocumentId": displayedEpisode} : {}),
        },
      },
    );
    const capture = async () => {
      if (!initialized || !draftKey) return;
      const wasInert = iframe.inert;
      iframe.inert = true;
      try {
        const result = await bridge.request({method: "ui/hetu/read-review-draft", params: {}},
          McpUiResourceTeardownResultSchema, {timeout: 2000}).catch(() => {
          throw Error("意见草稿未能保留，请再次选择「返回正文」。");
        });
        if (!active) throw Error("参考稿已更新，请重新打开。");
        if (result.pending) throw Error("请先在当前面板确认原保存结果。");
        if (result.draft === null) reviewSession?.drafts.delete(draftKey);
        else if (result.draft !== undefined) reviewSession?.drafts.set(draftKey, result.draft);
      } finally {
        iframe.inert = wasInert;
      }
    };
    if (reviewSession) reviewSession.capture = capture;
    let clipReturnRevision = 0;
    closeClipRef.current = () => {
      releaseClip();
      if (active) bridge.setHostContext({ "hetu/clipPlaybackReturn": ++clipReturnRevision });
    };
    // 保留本机草稿扩展；标准onmessage参数Schema会丢弃_meta。
    bridge.setRequestHandler("ui/message",{params:McpUiMessageRequestSchema.shape.params.passthrough(),result:McpUiMessageResultSchema},async params => {
      if(!active||!desktop.agentSessionHost||!desktop.promptDelivery)throw new Error("当前审阅面板不可交接会话。");
      const metadata=(params as typeof params&{_meta?:Record<string,unknown>})._meta?.["hetu/message"] as {target?:string;send?:boolean}|undefined;
      if(params.role!=="user"||metadata?.send!==false||!["active","new"].includes(metadata.target??"")||params.content.some(part=>part.type!=="text"))throw new Error("此面板仅接受固定任务的文字草稿。");
      const text=params.content.map(part=>part.type==="text"?part.text:"").join("\n");
      if(metadata.target==="new")await desktop.agentSession("new",{work_ref:work});
      if(!active)throw new Error("审阅面板已关闭，草稿未投递。");
      const result=await desktop.promptDelivery.send(text,"draft",work);
      if(active&&!result.isError)window.dispatchEvent(new CustomEvent("hetu:agent-open",{detail:{work_ref:work}}));
      return {isError:result.isError??false};
    });
    const syncTheme = () =>
      bridge.setHostContext({ theme: theme(), locale: preferenceRef.current.language ?? "zh-CN", "hetu/reading": readingContext() });
    const appearanceObserver = new MutationObserver(syncTheme);
    appearanceObserver.observe(root, {
      attributes: true,
      attributeFilter: ["data-appearance", "data-effective-appearance", "data-document-theme", "style"],
    });
    systemTheme.addEventListener("change", syncTheme);
    const updateJournal = async () => {
      const record = await desktop.tasks("journal", task.task_ref);
      if (active) setJournal(record);
    };
    bridge.oncalltool = async (params) => {
      if (!active) throw new Error("任务面板已关闭。");
      if (params.name === "hetu_review_episode_batch" && displayedEpisode) {
        const entry = await pendingRevisionTask(async cursor => data(await desktop.tasks("list", undefined, {
          target_document_id: displayedEpisode, ...(cursor ? {cursor} : {}),
        })), work, displayedEpisode, () => active, task.task_ref);
        offeredEpisodeBatch = entry?.episode_revision?.submission_ref;
        return {content: [], structuredContent: {status: "succeeded", data: {submission_ref: offeredEpisodeBatch ?? null}}};
      }
      if (params.name === "hetu_show_review_batch" || params.name === "hetu_review_batch_ready") {
        const switching = params.name === "hetu_show_review_batch";
        const {submission_id, sha256, keep_episode} = params.arguments ?? {};
        if (typeof submission_id !== "string" || !/^submission_[a-f0-9-]{36}$/.test(submission_id) ||
            typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) ||
            (!switching && ((displayedId && submission_id !== displayedId) || (displayedSha && sha256 !== displayedSha))))
          throw Error("显示的参考稿与固定成果批次不一致。");
        if (keep_episode === true && (!switching || !displayedEpisode ||
            offeredEpisodeBatch?.submission_id !== submission_id || offeredEpisodeBatch?.sha256 !== sha256))
          throw Error("本集参考稿已有更新，请重新读取。");
        const check = ++reviewCheck;
        if (!switching) setReady(undefined);
        const verified = await desktop.tasks("call", task.task_ref, {
          name: "hetu_open_task_view",
          arguments: {task_ref: task.task_ref, submission_id, detail: "review", result_path: "/submission_ref", max_bytes: 1024},
        });
        if (!active || check !== reviewCheck) return {content: []};
        const fixed = data(verified.structuredContent).task_page?.value;
        if (fixed?.submission_id !== submission_id || fixed?.sha256 !== sha256)
          throw Error("固定成果摘要变化，请重新读取。");
        if (switching) {
          if (draftKey) reviewSession?.drafts.delete(draftKey);
          setOpenedBatch({taskId: task.task_ref.task_id, original: submissionId, id: submission_id, sha: sha256,
            episodeDocumentId: keep_episode === true ? displayedEpisode : undefined});
        }
        else setReady({reviewKey, submissionId: submission_id});
        return {content: []};
      }
      if (params.name === "hetu_preview_task_clip" && work.kind === "drama") {
        if (openingClip) throw Error("正在读取固定片段。");
        openingClip = true;
        try {
          const opened = await desktop.tasks("clip", task.task_ref, params.arguments?.context_ref);
          if (!active) {
            await desktop.media("release", {url: opened.url});
            throw Error("任务面板已关闭。");
          }
          releaseClip();
          playingUrl = opened.url;
          setClipError("");
          setClip(opened);
          return {content: []};
        } finally { openingClip = false; }
      }
      try {
        const result = await desktop.tasks("call", task.task_ref, params);
        if (active && params.name === "hetu_open_task_view" &&
            ["forbidden", "hetu.stale_request", "task_closed"].includes(result.structuredContent?.error?.code)) {
          reviewCheck++;
          setReady(undefined);
        }
        return result;
      } finally {
        if (active) await updateJournal();
      }
    };
    bridge.onreadresource = (params) => {
      if (!active) throw new Error("任务面板已关闭。");
      return desktop.tasks("resource", task.task_ref, params);
    };
    void (async () => {
      try {
        setError("");
        setLoadingView(true);
        setReady(undefined);
        // 静态资源和固定任务独立读取，候选仍在任务核验通过后交给面板。
        const readResource = (window as Window & {hetuTaskViewResource?: () => Promise<string>}).hetuTaskViewResource;
        const resource = readResource?.().then(html => ({html}), error => ({error}));
        const args = {task_ref:task.task_ref, ...(displayedId ? {submission_id:displayedId} : {})};
        if (displayedId && displayedSha) {
          const result = await desktop.tasks("call", task.task_ref, {
            name: "hetu_open_task_view",
            arguments: {...args, detail:"review", result_path:"/submission_ref", max_bytes:1024},
          });
          if (!active) return;
          const fixed = data(result.structuredContent).task_page?.value;
          if (fixed?.submission_id !== displayedId || fixed?.sha256 !== displayedSha)
            throw Error("固定成果摘要变化，请返回作品重新读取。");
        }
        const result = await desktop.tasks("call", task.task_ref, {
          name: "hetu_open_task_view",
          arguments: args,
        });
        if (!active) return;
        if (result.isError)
          throw new Error(
            result.structuredContent?.error?.message ?? "当前任务不可用。",
          );
        const projection = result.structuredContent?.data;
        if (displayedId && displayedSha && projection?.response?.complete !== false &&
            (projection?.submission_ref?.submission_id !== displayedId || projection?.submission_ref?.sha256 !== displayedSha ||
              projection?.submission?.submission_id !== displayedId))
          throw Error("固定成果摘要变化，请返回作品重新读取。");
        await updateJournal();
        if (!active) return;
        bridge.oninitialized = () => {
          if (!active) return;
          initialized = true;
          clearTimeout(timer);
          setLoadingView(false);
          const draft = draftKey ? reviewSession?.drafts.get(draftKey) : undefined;
          bridge.sendToolInput({ arguments: {...args, ...(draft ? {review_draft: draft} : {})} });
          bridge.sendToolResult(result);
        };
        bridge.onsizechange = (size) => {
          if (active)
            iframe.style.height = `${Math.max(650, Math.min(size.height ?? 900, 20000))}px`;
        };
        await bridge.connect(
          new PostMessageTransport(
            iframe.contentWindow!,
            iframe.contentWindow!,
          ),
        );
        if (!active) {
          await bridge.close();
          return;
        }
        const view = await resource;
        if (!active) return;
        if (view && "error" in view) throw view.error;
        timer = setTimeout(() => {
          if (active) setError("审阅面板未能连接，请重试。");
        }, 10000);
        if (view) iframe.srcdoc = view.html;
        else iframe.src = "hetu-app://shell/task-view.html";
      } catch (error) {
        if (active) setError(typeof (error as Error)?.message === "string" ? (error as Error).message : String(error));
      }
    })();
    return () => {
      active = false;
      if (reviewSession?.capture === capture) reviewSession.capture = undefined;
      releaseClip();
      setClip(undefined);
      clearTimeout(timer);
      appearanceObserver.disconnect();
      systemTheme.removeEventListener("change", syncTheme);
      iframe.removeAttribute("srcdoc");
      iframe.src = "about:blank";
      void bridge.close().catch(() => {});
    };
  }, [task, refresh, displayedId, displayedSha, reviewKey, displayedEpisode, workKind,work,quiet,reviewSession,draftKey]);
  const adoptionBatch = !error && ready?.reviewKey === reviewKey ? ready.submissionId : undefined;
  return (
    <>
      {clip && <dialog ref={clipDialog} className="revision-review-dialog" aria-label="固定视频片段"
        onCancel={event => {event.preventDefault(); event.stopPropagation(); closeClip();}}>
        <header><h2>{clip.title}</h2><button type="button" autoFocus onClick={closeClip}>返回方案</button></header>
        <div className="task-clip-preview">
          <p>{clip.start.toLocaleString()}–{clip.end.toLocaleString()} 秒</p>
          {clipError && <p role="alert">{clipError}</p>}
          <video key={clip.url} src={clip.url} controls muted playsInline aria-label={clip.title}
            onLoadedMetadata={({currentTarget: player}) => {
              if (!Number.isFinite(player.duration) || clip.end > player.duration) {
                setClipError("媒体时长与固定区间不一致。");
                return;
              }
              player.currentTime = clip.start;
              void player.play().catch(() => {});
            }}
            onSeeking={({currentTarget: player}) => {
              const bound = Math.max(clip.start, Math.min(clip.end, player.currentTime));
              if (player.currentTime !== bound) player.currentTime = bound;
            }}
            onPlay={({currentTarget: player}) => {
              if (clip.end > player.duration || !Number.isFinite(player.duration)) { player.pause(); return; }
              if (player.currentTime < clip.start || player.currentTime >= clip.end) player.currentTime = clip.start;
            }}
            onTimeUpdate={({currentTarget: player}) => {
              if (player.currentTime < clip.end) return;
              player.pause();
              if (player.currentTime > clip.end) player.currentTime = clip.end;
            }}
            onError={() => setClipError("固定媒体无法播放，请关闭后重试。")}/>
        </div>
      </dialog>}
      {!quiet && adoptionBatch && (!displayedId || task.task_kind === "revision") && (
        <AuthorAdoption key={adoptionBatch} task_ref={task.task_ref} submissionId={adoptionBatch} notify={notify} />
      )}
      {journal && journal.status !== "succeeded" && (
        <div className="recover">
          <span>
            {journal.status === "pending"
              ? "发现未确认的保存操作"
              : "上次保存未完成"}
          </span>
          <button
            disabled={busy}
            onClick={() =>
              void (async () => {
                setBusy(true);
                try {
                  data(await desktop.tasks("recover", task.task_ref));
                  if (draftKey) reviewSession?.drafts.delete(draftKey);
                  setJournal(null);
                  setRefresh((v) => v + 1);
                  notify("原保存操作已确认，可继续比较。采纳与定稿保持独立。");
                } catch (error) {
                  notify((error as Error).message);
                } finally {
                  setBusy(false);
                }
              })()
            }
          >
            查询并恢复原保存
          </button>
        </div>
      )}
      {error && (
        <div className="notice" role="alert">
          {error}{" "}
          <button onClick={() => setRefresh((v) => v + 1)}>重新打开面板</button>
        </div>
      )}
      {loadingView && !error && <p role="status">正在读取参考稿…</p>}
      {!quiet && <TaskAssessment key={task.task_ref.task_id+(displayedId??"")} work={work} taskRef={task.task_ref} submissionId={displayedId} language={preferences.language}/>}
      <iframe
        ref={frame}
        title="任务候选审阅"
        sandbox="allow-scripts"
        className="task-frame"
      />
      {quiet && adoptionBatch && <AuthorAdoption key={adoptionBatch} task_ref={task.task_ref} submissionId={adoptionBatch}
        episodeDocumentId={episodeDocumentId} reviewDocumentId={reviewDocumentId} notify={notify} onAdopted={onAdopted} />}
    </>
  );
}
