import {restoreReadingState, useReadingPersistence} from "./reading-state.ts";
import { documentSelectionKey, viewStorage } from "./view-storage.ts";
import { ManuscriptComparison, ManuscriptText, ScreenplayText, ScreenplayMetadata, parseFountain, selectedScreenplaySource, readingProfile, readingStyle, documentZooms, readingText,SurfaceErrorBoundary } from "@hetu/workbench-ui";
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {flushSync} from "react-dom";
import {createPortal} from "react-dom";
import type { SurfaceContext } from "./contributions.tsx";
import { desktop, data, requestAgent } from "./bridge.ts";
import { AuthorEditor, selectedSource, type AuthorEditorHandle, type EditorContext } from "./editor.tsx";
import { AuthorLifecycle, type AdoptedDocument } from "./author-review.tsx";
import { ArtworkLibrary } from "./artwork.tsx";
import { usePreferences } from "./preferences.tsx";
import { readWorkContent, type DocumentGroup } from "./work-content.ts";
import { Icon, IconButton, useWorkbench } from "./workbench.tsx";
import { manuscriptKey, readEpisodeReference } from "./episode-manuscript.ts";
import {ManuscriptAnnotations} from "./manuscript-annotations.tsx";
import {readerRange, sourceOffsets, type AnnotationSurface, type DocumentNote, type SourceQuote} from "./annotation-anchors.ts";

import { ReadingOptions } from "./reading-options.tsx";
import type {WorkTextMatch} from "./work-text-search.tsx";
import {ManuscriptSearch} from "./manuscript-search.tsx";
import {readerAnchor} from "./reading-position.ts";
import {EditorControls, EditorInlineControls} from "./editor-controls.tsx";
import { useManuscriptStatistics } from "./manuscript-statistics.ts";
import { useReadingPosition } from "./reading-position.ts";
import {useEditorContextMenu} from "./editor-context-menu.tsx";
import {contextText, useContextMenu} from "@hetu/workbench-ui";
import {contextKey} from "./text-context-menus.tsx";
import {DocumentRename} from "./document-rename.tsx";
import {DocumentMove, type DocumentMoveSource} from "./document-move.tsx";
import type {EditorContextTarget} from "./editor-context-target.ts";
import {NovelEditor} from "./novel-editors.tsx";
import {manuscriptVisibleText} from "@hetu/workbench-ui/manuscript-format";
import {documentTitleInSource} from "./document-title.ts";
import {WritingTools, impactEpisodeOptions, type ImpactReselectionDraft} from "./writing-tools.tsx";
import {SavedDocument} from "./saved-document.tsx";
import {RevisionReviewLink, useRevisionReview} from "./revision-review.tsx";
import {DocumentDraftTrial} from "./document-draft-trial.tsx";

export type DocumentsHost={active:boolean;initialRevisionId?:string;searchMatch?:WorkTextMatch;dirty(value:boolean):Promise<void>;loaded?(value:any):void;saved(value:any):void;openDocument?(id:string,match?:WorkTextMatch):void|Promise<void>};
export function Documents(props:SurfaceContext&{host?:DocumentsHost}) {
  return <SurfaceErrorBoundary resetKey={JSON.stringify([props.work.workspace_id,props.work.kind,props.work.object_id,props.documentId,props.documentResult])} active={props.host?.active!==false} title="文稿暂时无法显示" description="重新显示后，请核对原文稿和本机恢复稿。">{props.documentResult ? <SavedDocument {...props} embedded={!!props.host} reference={props.documentResult}/> : <CurrentDocuments {...props}/>}</SurfaceErrorBoundary>;
}

function CurrentDocuments({ work, documentId, notify, ai, reviewTask,host }: SurfaceContext&{host?:DocumentsHost}) {
  const showMenu = useContextMenu();
  const [renaming, setRenaming] = useState<any>(), [structureOpen, setStructureOpen] = useState(false);
  const [moving, setMoving] = useState<DocumentMoveSource>(), [moveRevision, setMoveRevision] = useState(0);
  const [lastMove, setLastMove] = useState<{document_id: string; move_ref: any}>();
  const preferences = usePreferences();
  const shell = useWorkbench();
  const [showSearch, setShowSearch] = useState(false);
  const searchVisible = shell.sidebarLayer === "document" && shell.sidebarPanel === "search";
  useEffect(() => {if (searchVisible) setShowSearch(true);}, [searchVisible]);
  const [searchMatches, setSearchMatches] = useState<SourceQuote[]>([]), [activeSearchMatch, setActiveSearchMatch] = useState(0), [textSelection, setTextSelection] = useState<SourceQuote | null>(null);
  const searchReturn = useRef<{source: string; quote?: SourceQuote; top: number; inset: number}>();
  const searchNavigation = useRef<{visible: boolean; focus: boolean}>();
  const searchHighlights = (matches: SourceQuote[], current: number) => {setSearchMatches(matches); setActiveSearchMatch(current);};
  const scroll = useRef<HTMLDivElement>(null);
  const workspace = useRef<HTMLElement>(null), editorSurface = useRef<AuthorEditorHandle>(null);
  const saving = useRef(false);
  const initialLoad=useRef(true);
  const [annotationList, setAnnotationList] = useState(0);
  const [annotationError, setAnnotationError] = useState("");
  const [commentRequest, setCommentRequest] = useState<{documentId: string; revision: string; quote: SourceQuote; nonce: number}>();
  const [searchRequest, setSearchRequest] = useState<{query: string; nonce: number}>();
  const [workJump, setWorkJump] = useState<WorkTextMatch>();
  const [editorContext, setEditorContext] = useState<EditorContext>({canUndo: false, canRedo: false});
  const updateEditorContext = (value: EditorContext) => setEditorContext(current => JSON.stringify(current) === JSON.stringify(value) ? current : value);
  const layout = useRef<HTMLDivElement>(null);
  const selectionKey = documentSelectionKey(work);
  const positionKey = selectionKey + ":positions";
  const remember = useReadingPersistence(work, notify);
  const [readingPreview, setReadingPreview] = useState<Record<string, any>>();
  const [composing, setComposing] = useState(false);
  const [zoom, setZoom] = useState(() => { const saved = Number(viewStorage.getItem(selectionKey + ":zoom")); return documentZooms.includes(saved as any) ? saved : 100; });
  const readingPreferences = readingPreview ?? preferences;
  const stableReading = useRef(readingPreferences);
  if (!composing) stableReading.current = readingPreferences;
  const profile = readingProfile(stableReading.current, work.kind === "drama" ? "screenplay" : "novel");
  const [documents, setDocuments] = useState<any[]>([]),
    [groups, setGroups] = useState<DocumentGroup[]>([]),
    [loading, setLoading] = useState(true),
    [loadError, setLoadError] = useState(""),
    [readError, setReadError] = useState(""),
    [reload, setReload] = useState(0),
    [selected, setSelected] = useState<any>(),
    [manuscript, setManuscript] = useState<any>(),
    [reference, setReference] = useState<any>(),
    [referenceContent, setReferenceContent] = useState(""),
    [content, setContent] = useState(""),
    [editing, setEditing] = useState(false),
    [sourceMode,setSourceMode]=useState(false),
    [sceneJump,setSceneJump]=useState<{offset:number;request:number}>(),
    [showImages, setShowImages] = useState(false),
    [busyState, setBusy] = useState<false | "loading" | "saving">(false),
    [history, setHistory] = useState<any[]>([]),
    [compare, setCompare] = useState<string>(),
    [recovery, setRecovery] = useState<any>(),
    [notes, setNotes] = useState<any>({ revision: 0, sha256: null, items: [] }),
    [quote, setQuote] = useState<ReturnType<typeof selectedSource>>(null),
    [noteRecovery, setNoteRecovery] = useState<any>();
  const typography = readingStyle(profile, zoom, sourceMode);
  const comparisonEpisodes = impactEpisodeOptions(groups).filter(doc => doc.document_id !== selected?.document.document_id);
  const revisionReview = useRevisionReview(work, selected?.document.document_id, !!selected && !reference && host?.active !== false);
  const [revisionDelivery, setRevisionDelivery] = useState<{documentId: string; label: string}>();
  const restoreReady = useRef(false);
  const busy = busyState !== false, editorLocked = busyState === "loading" && !restoreReady.current;
  const reader = useRef<HTMLElement>(null);
  const draftTrial = useRef<{revisionId: string; content: string; operationKey: string}>();
  const [trialPending, setTrialPending] = useState(false);
  const [choosingDrafts, setChoosingDrafts] = useState(false);
  const [impactReselection, setImpactReselection] = useState<{
    workKey: string; documentId: string; draft: ImpactReselectionDraft;
  }>();
  const focusImpactReselection = useRef(false);
  const impactDraft = impactReselection?.workKey === selectionKey &&
    impactReselection.documentId === selected?.document.document_id ? impactReselection.draft : undefined;
  useEffect(() => {
    if (!focusImpactReselection.current || !impactDraft || busy || selected.revision.revision_id === impactDraft.previousRevision ||
        host?.active === false || !reader.current) return;
    focusImpactReselection.current = false;
    reader.current.tabIndex = -1;
    reader.current.focus({preventScroll: true});
  }, [impactDraft, busy, selected, host?.active]);
  const comparison = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (compare !== undefined) comparison.current?.showModal(); }, [compare]);
  const current = useRef<any>(),
    requested = useRef<any>(),
    text = useRef(""),
    pending = useRef<any>(),
    generation = useRef(0),
    composition = useRef(false);
  useEffect(()=>()=>{generation.current++;},[work.workspace_id,work.kind,work.object_id]);
  useEffect(() => {
    let active = true;
    const selectionGeneration = generation.current;
    setLoading(true);
    setLoadError("");
    const restored=restoreReadingState(work, selectionKey, positionKey).catch(error=>{if(active)notify("阅读位置未能恢复："+error.message);});
    Promise.all([readWorkContent(work,{
      active: () => active,
      async onSnapshot(snapshot) {
        if (work.kind !== "novel") return;
        await restored;
        if (!active || generation.current !== selectionGeneration || current.current || requested.current) return;
        const chapters = snapshot.record.chapters;
        const previous = documentId ?? viewStorage.getItem(selectionKey);
        const chapter = chapters.find((item: any) => item.document_id === previous) ?? (!documentId ? chapters[0] : undefined);
        if (!chapter) return;
        const opening = load({document_id: chapter.document_id});
        // 首章读完后再分页，避免目录请求占用正文读取的宿主队列。
        if (chapter === chapters[0]) await opening;
      },
    }), restored])
      .then(([result]) => {
        if (active) {
          setDocuments(result.documents);
          setGroups(result.groups);
          const previous = documentId??viewStorage.getItem(selectionKey);
          const document = result.documents.find((item) => item.document_id === previous) ?? (!documentId?(result.groups[0]?.documents[0] ?? result.documents[0]):undefined);
          // 当前文稿仍在目录中时只更新目录，避免刷新回包重新加载正文并短暂锁住编辑器。
          const currentId = current.current?.document.document_id;
          if (document && currentId !== document.document_id && requested.current?.document_id!==document.document_id && generation.current === selectionGeneration) void load(document);
        }
      })
      .catch((error) => {
        if (active) {
          setLoadError(error.message);
          notify(error.message);
        }
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [work, reload]);
  async function load(document: any, selectedByAuthor = false, expectedRevision?: string | AdoptedDocument) {
    if(host?.openDocument&&documentId&&document.document_id!==documentId){await host.openDocument(document.document_id);return;}
    const adoption = typeof expectedRevision === "object" ? expectedRevision : undefined;
    const previous = current.current;
    if (previous && (text.current !== previous.content || adoption && (pending.current || composition.current || saving.current))) {
      notify("请先保存当前修改。");
      return;
    }
    const epoch = ++generation.current;
    requested.current = document;
    setReadError("");
    if (selectedByAuthor && shell.directoryTarget && window.matchMedia("(max-width: 760px)").matches) shell.setNavigationVisible(false);
    restoreReady.current = false; setBusy("loading");
    try {
      const result = data(
        await desktop.read("hetu.documents.get", {
          document_id: document.document_id,
        }),
      );
      const requestedRevision = typeof expectedRevision === "string" ? expectedRevision : adoption?.revision_id;
      const requiredRevision = requestedRevision ?? (initialLoad.current ? host?.initialRevisionId : undefined);
      initialLoad.current = false;
      if (requiredRevision && result.revision.revision_id !== requiredRevision) throw new Error("所选修订已有变化，请核对当前修订；原编辑内容已保留。");
      if (adoption && (result.revision.document_id !== adoption.document_id || result.revision.sha256 !== adoption.sha256))
        throw new Error("采纳回执与读到的正文修订不一致，请重新读取正文。");
      const [annotations, saved, historyResult, noteBuffer, authorOperation, episode] = await Promise.all(
        [
          desktop.read("hetu.annotations.list", {
            document_id: document.document_id,
          }),
          desktop.buffer(document.document_id),
          desktop.read("hetu.documents.history", {
            document_id: document.document_id,
          }),
          desktop.buffer(document.document_id, undefined, "annotations"),
          desktop.author("journal", { document_id: document.document_id }),
          document.episode_id ? desktop.read("hetu.drama.episodes.get", { episode_id: document.episode_id }).then(data) : undefined,
        ],
      );
      const hasRecovery = saved && (saved.pending || saved.content !== result.content);
      const preferred = !hasRecovery && !result.content.trim() && episode?.manuscript.references.length
        ? episode.manuscript.references.find((item: any) => item.kind === "submitted") ?? episode.manuscript.references[0] : undefined;
      const preferredContent = preferred ? await readEpisodeReference(document.episode_id, preferred) : "";
      if (epoch !== generation.current) return;
      if (adoption) {
        if (current.current !== previous || text.current !== previous?.content || pending.current || composition.current || saving.current)
          throw new Error("正文已有新的编辑内容，请保存后核对采纳修订。");
        capturePosition(JSON.stringify([document.document_id, adoption.revision_id]));
      }
      current.current = result;
      text.current = result.content;
      setSelected({ ...result, episode_id: document.episode_id });
      try {
        const move_ref = JSON.parse(viewStorage.getItem(selectionKey + ":move:" + document.document_id) ?? "null");
        setLastMove(move_ref ? {document_id: document.document_id, move_ref} : undefined);
      } catch {setLastMove(undefined);}
      setManuscript(episode?.manuscript);
      setReference(preferred);
      setReferenceContent(preferredContent);
      viewStorage.setItem(selectionKey, document.document_id);
      remember.document(document.document_id);
      setContent(result.content);
      if (!adoption) {
        setEditing(work.kind !== "drama");
        setSourceMode(false);
      }
      setSceneJump(undefined);
      setShowImages(false);
      setCompare(undefined);
      setQuote(null);
      setCommentRequest(undefined); setAnnotationError("");
      setTextSelection(null);
      if (!adoption) setShowSearch(false);
      setAnnotationList(0);
      setNotes(data(annotations));
      setNoteRecovery(noteBuffer);
      pending.current = undefined;
      setRecovery(saved);
      setHistory(data(historyResult).revisions ?? []);
      if (adoption) {
        const refreshDocument = (item: any) => item.document_id === document.document_id
          ? {...item, current_revision_id: adoption.revision_id} : item;
        setDocuments(items => items.map(refreshDocument));
        setGroups(items => items.map(group => ({...group, documents: group.documents.map(refreshDocument)})));
        host?.saved(result);
      } else host?.loaded?.(result);
      if (authorOperation?.status === "pending" || authorOperation?.status === "blocked") shell.setInspector(true);
      return result;
    } catch (error) {
      if (epoch === generation.current) {
        setReadError((error as Error).message);
        notify((error as Error).message);
      }
    } finally {
      if (epoch === generation.current) setBusy(false);
    }
  }
  function reselectImpact(draft: ImpactReselectionDraft) {
    setImpactReselection({workKey: selectionKey, documentId: selected.document.document_id, draft});
    focusImpactReselection.current = true;
    void load({...selected.document, episode_id: selected.episode_id});
  }
  useEffect(() => {
    if (!documentId || documentId === current.current?.document.document_id || documentId === requested.current?.document_id || !documents.length) return;
    const target = documents.find(item => item.document_id === documentId);
    if (target) void load(target, true);
  }, [documentId, documents]);
  async function selectManuscript(key: string) {
    if (current.current && text.current !== current.current.content) {
      notify("请先保存当前修改。");
      return;
    }
    setCommentRequest(undefined);
    if (key === "author") { setReference(undefined); setQuote(null); setSourceMode(false); setEditing(true); return; }
    const next = manuscript?.references.find((item: any) => manuscriptKey(item) === key);
    if (!next) return;
    const epoch = ++generation.current;
    restoreReady.current = false; setBusy("loading");
    try {
      const value = await readEpisodeReference(selected.episode_id, next);
      if (epoch !== generation.current) return;
      setReference(next); setReferenceContent(value); setQuote(null); setSourceMode(false); setEditing(false);
    } catch (error) { notify((error as Error).message); }
    finally { if (epoch === generation.current) setBusy(false); }
  }
  async function change(value: string) {
    setQuote(null);
    text.current = value;
    setContent(value);
    const buffer = current.current && desktop.buffer(current.current.document.document_id, {
        content: value,
        base: current.current,
        pending: pending.current,
        work_ref: work,
      });
    await Promise.all([buffer, (host?.dirty??desktop.dirty)(value !== current.current?.content)]);
  }
  async function keepDraft() {
    const base = current.current;
    if (!base || busy || saving.current || composition.current || reference || pending.current || text.current === base.content) return;
    const value = {content: text.current, base, work_ref: work};
    saving.current = true;
    setBusy("saving");
    try {
      await desktop.buffer(base.document.document_id, value);
      if (current.current !== base || text.current !== value.content || composition.current)
        throw new Error("草稿已有新的编辑，请重新保留。");
      capturePosition();
      await (host?.dirty??desktop.dirty)(false);
      if (current.current !== base || text.current !== value.content || composition.current) {
        await (host?.dirty??desktop.dirty)(true);
        throw new Error("草稿已有新的编辑，请重新保留。");
      }
      text.current = base.content;
      setContent(base.content);
      setRecovery(value);
      setEditing(false);
      setQuote(null);
      setTextSelection(null);
      notify("草稿已保留，可继续打开其他文稿。");
    } catch (error) {
      notify((error as Error).message);
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }
  async function chooseDrafts() {
    if (saving.current || composition.current || reference || busy || trialPending) return;
    const base = current.current;
    const content = text.current;
    try {
      if (base && (content !== base.content || pending.current)) {
        await desktop.buffer(base.document.document_id, {content, base, pending: pending.current, work_ref: work});
        if (current.current !== base || text.current !== content || composition.current || saving.current)
          throw new Error("当前草稿已变化，请重新打开选择。");
      }
      setChoosingDrafts(true);
    } catch (error) {
      notify((error as Error).message);
    }
  }
  async function save() {
    if (!current.current || composition.current || reference || saving.current) return;
    saving.current = true;
    restoreReady.current = false; setBusy("saving");
    const base = current.current;
    if (!pending.current)
      pending.current = {
        document_id: base.document.document_id,
        base_revision_id: base.revision.revision_id,
        source_format: base.revision.source_format,
        content: text.current,
        operation_key: crypto.randomUUID(),
      };
    const fixed = pending.current;
    try {
      await desktop.buffer(fixed.document_id, {
        content: text.current,
        base: current.current,
        pending: fixed,
        work_ref: work,
      });
      const result = data(await desktop.read("hetu.documents.save", fixed));
      capturePosition(JSON.stringify([fixed.document_id, result.revision.revision_id]), text.current !== fixed.content);
      current.current = { ...result, content: fixed.content };
      setSelected({ ...current.current, episode_id: selected.episode_id });
      setQuote(null);
      pending.current = undefined;
      await (host?.dirty??desktop.dirty)(text.current !== fixed.content);
      await desktop.buffer(
        fixed.document_id,
        text.current === fixed.content
          ? null
          : { content: text.current, base: current.current, work_ref: work },
      );
      host?.saved(result);
      notify("已保存新修订。");
      void desktop.read("hetu.documents.history", { document_id: fixed.document_id })
        .then((result) => setHistory(data(result).revisions ?? []))
        .catch((error) => notify("修订已保存，历史列表读取失败：" + error.message));
      return result.revision;
    } catch (error) {
      notify(
        (error as Error).message + " 原操作已保留，可用相同输入再次保存。",
      );
    } finally {
      saving.current = false;
      setBusy(false);
    }
  }
  async function handoffTrial(saveFirst: boolean, range?: SourceQuote) {
    if (!current.current || reference || composition.current || saving.current || busy || trialPending) return;
    setTrialPending(true);
    const base = current.current.revision;
    const selectedContent = text.current;
    try {
      const position = range ? {byte_start: range.byte_start, byte_end: range.byte_end} : {};
      if (range) {
        const bytes = new TextEncoder().encode(selectedContent);
        const quote = new TextDecoder("utf-8", {fatal: true}).decode(bytes.subarray(range.byte_start, range.byte_end));
        if (!quote || quote !== range.quote) throw new Error("文稿选区已变化，请重新选择正文。");
      }
      if (pending.current && !saveFirst) throw new Error("请先核对原保存结果。");
      if (range && selectedContent === current.current.content) {
        await requestAgent("work.changes.trial", {
          document_id: base.document_id, revision_id: base.revision_id, ...position,
        });
      } else if (saveFirst) {
        const saved = await save();
        if (!saved) return;
        if (current.current?.revision.revision_id !== saved.revision_id ||
            text.current !== current.current.content) throw new Error("保存后还有新的编辑，请先核对当前稿件。");
        await requestAgent("work.changes.trial", {
          document_id: saved.document_id, revision_id: saved.revision_id,
        });
      } else {
        const previous = draftTrial.current;
        const fixed = previous && previous.revisionId === base.revision_id && previous.content === selectedContent
          ? previous : {revisionId: base.revision_id, content: selectedContent, operationKey: crypto.randomUUID()};
        draftTrial.current = fixed;
        const captured = data(await desktop.workChanges("captureDraft", {
          document_ref: {document_id: base.document_id, revision_id: base.revision_id, sha256: base.sha256},
          content: selectedContent, operation_key: fixed.operationKey,
        }));
        if (text.current !== selectedContent || current.current?.revision.revision_id !== base.revision_id)
          throw new Error("文稿已变化，请重新选用当前编辑稿。");
        await requestAgent("work.changes.trial", {
          document_id: base.document_id, revision_id: base.revision_id, draft_ref: captured.draft_ref, ...position,
        });
      }
      notify(desktop.agentSessionHost ? "试算请求已放入当前会话草稿。" : "试算请求已就绪，请在当前对话继续。");
    } catch (error) {
      notify((error as Error).message);
    } finally {
      setTrialPending(false);
    }
  }
  async function saveNote(fixed: any) {
    setAnnotationError("");
    restoreReady.current = false; setBusy("loading");
    setNoteRecovery({ pending: fixed });
    try {
      await desktop.buffer(
        fixed.document_id,
        { pending: fixed },
        "annotations",
      );
      setNotes(data(await desktop.read("hetu.annotations.save", fixed)));
      await desktop.buffer(fixed.document_id, null, "annotations");
      setNoteRecovery(null);
      setQuote(null);
      notify("已记录固定原文批注。");
      return true;
    } catch (e) {
      setAnnotationError((e as Error).message);
      notify((e as Error).message + " 原批注输入已保留，可恢复。");
      return false;
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    if (reference || !preferences.autosave || !editing || busy || composing || choosingDrafts || !current.current ||
        pending.current || text.current === current.current.content) return;
    const timer = setTimeout(() => { void save(); }, 1800);
    return () => clearTimeout(timer);
  }, [preferences.autosave, editing, busy, composing, choosingDrafts, content, reference]);
  function display(edit: boolean, source = false) {
    if (busyState === "loading") return;
    if (edit === editing && source === sourceMode) return;
    capturePosition();
    setQuote(null);
    setTextSelection(null);
    if (edit && selected) shell.pinDocumentTab(selected.document.document_id);
    setEditing(edit); setSourceMode(source);
  }
  useEffect(() => {
    shell.setDocumentTab(selected ? { id: selected.document.document_id, title: selected.document.title, preview: true } : undefined);
  }, [selected?.document.document_id, selected?.document.title]);
  useEffect(() => () => shell.setDocumentTools(undefined), []);
  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (host?.active===false || !workspace.current?.checkVisibility({visibilityProperty:true}) || event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.keyCode === 229 || document.querySelector("dialog[open]")) return;
      if (shell.directoryTarget && shell.navigationVisible && window.matchMedia("(max-width: 760px)").matches) shell.setNavigationVisible(false);
      else if (shell.inspector) shell.setInspector(false);
      else if (searchVisible) closeSearch();
      else if (shell.focus) shell.setFocus(false);
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [shell.inspector, searchVisible, shell.focus, shell.directoryTarget, shell.navigationVisible,host?.active]);
  const displayedContent = reference ? referenceContent : content;
  const positionIdentity = selected ? JSON.stringify([selected.document.document_id, reference ? manuscriptKey(reference) : selected.revision.revision_id]) : "";
  const capturePosition = useReadingPosition({ storageKey: positionKey, identity: positionIdentity, source: displayedContent,
    editing, readOnly: !!reference, reader, editor: editorSurface, scroll, composing,
    persist: reference || content === selected?.content ? remember.position : undefined,
    layoutKey: JSON.stringify([typography, readingPreferences.document_theme, shell.directoryVisible, shell.focus, shell.inspector]) });
  useEffect(() => {
    const capture = () => capturePosition(); window.addEventListener("hetu:before-interface-scale", capture);
    return () => window.removeEventListener("hetu:before-interface-scale", capture);
  }, [capturePosition]);
  const isScreenplay=work.kind==="drama"&&(reference?.source_format??selected?.revision.source_format)==="fountain";
  const sourceFormat = reference?.source_format ?? selected?.revision.source_format ?? "plain";
  const titleSource = selected?.document.title ? documentTitleInSource(displayedContent, selected.document.title, sourceFormat, isScreenplay) : {heading: false, plain: false};
  const titleFromSource = !sourceMode && titleSource.heading;
  const titleInBody = !sourceMode && !titleSource.heading && titleSource.plain;
  const screenplay=useMemo(()=>isScreenplay?parseFountain(displayedContent):undefined,[isScreenplay,displayedContent]);
  const scenes=screenplay?.lines.filter(line=>line.kind==="scene")??[];
  const currentNotes: DocumentNote[] = !reference && content === selected?.content ? notes.items.filter((note: DocumentNote) => !note.resolved && note.source_ref.revision_id === selected?.revision.revision_id) : [];
  function annotationSurface(): AnnotationSurface | null {
    if (reference) return null;
    if (editing) return editorSurface.current;
    if (content !== selected?.content) return null;
    const element = reader.current;
    if (!element) return null;
    return {
      rect: quote => readerRange(element, content, quote)?.[0]?.getBoundingClientRect() ?? null,
      reveal: quote => { const range = readerRange(element, content, quote, true)?.[0]; if (range) {const top = range.getBoundingClientRect().top; if (scroll.current) scroll.current.scrollTop += top - scroll.current.getBoundingClientRect().top - 16;} },
      contains: (quote, x, y) => (readerRange(element, content, quote) ?? []).some(range => [...range.getClientRects()].some(rect => x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom)),
    };
  }
  useLayoutEffect(() => {
    if(host?.active===false)return;
    const ranges = !editing && reader.current ? currentNotes.flatMap(note => readerRange(reader.current!, content, note.source_ref) ?? []) : [];
    CSS.highlights.set("hetu-annotations", new Highlight(...ranges));
    return () => { CSS.highlights.delete("hetu-annotations"); };
  }, [notes, selected, content, editing, reference, sourceMode,host?.active]);
  function jumpScene(offset:number){
    setSceneJump({offset,request:Date.now()});
    if(editing&&!reference)return;
    const target=layout.current?.querySelector<HTMLElement>("#screenplay-line-"+offset);
    if(target&&scroll.current)scroll.current.scrollTop+=target.getBoundingClientRect().top-scroll.current.getBoundingClientRect().top-16;
    if(window.matchMedia("(max-width: 760px)").matches)shell.setNavigationVisible(false);
  }
  useEffect(() => {
    shell.setDocumentTools(selected ? {
      title: selected.document.title,
      ...(!reference?{rename:()=>setRenaming({...selected.document,current_revision_id:selected.revision.revision_id}),duplicate:()=>duplicate({...selected.document,current_revision_id:selected.revision.revision_id})}:{}),
      scenes: scenes.map((scene,index)=>({number:String(scene.number??index+1),title:displayedContent.slice(scene.textFrom,scene.textTo).trim(),open:()=>jumpScene(scene.from)})),
      readOnly: !!reference,
      dirty: !reference && (content !== selected.content || !!pending.current),
      hasUnsavedChanges: () => !!current.current &&
        (saving.current || !!pending.current || text.current !== current.current.content),
      busy, composing,
      save,
      preserve:async()=>{if(current.current && (pending.current || text.current !== current.current.content))
        await desktop.buffer(current.current.document.document_id,{content:text.current,base:current.current,pending:pending.current,work_ref:work});},
      reload:()=>selected&&load({...selected.document,episode_id:selected.episode_id}),
      ai: () => reference && reviewTask ? reviewTask(reference.task_ref.task_id) : ai({ document_id: selected.document.document_id, revision_id: selected.revision.revision_id, ...(quote ?? {}) }),
    } : undefined);
  }, [selected, content, busy, composing, quote, recovery, reference, displayedContent, editing]);
  function selectQuote(){if(!reader.current)return;const value = isScreenplay&&!sourceMode?selectedScreenplaySource(reader.current,displayedContent):selectedSource(reader.current,displayedContent);setTextSelection(value);if(!reference&&content===selected.content)setQuote(value);}
  async function openWorkMatch(match: WorkTextMatch) {
    if (content !== selected?.content) throw new Error("请先保存当前修改，再打开其他稿件中的命中。");
    const document = documents.find(item => item.document_id === match.document_id);
    if (!document) throw new Error("命中文档已不在当前目录，请刷新后重新查询。");
    const current=data(await desktop.read("hetu.documents.get",{document_id:match.document_id}));
    if(current.revision.revision_id!==match.revision_id)throw Error("搜索命中的修订已有变化，请重新查询。");
    if(!sourceOffsets(current.content,match.quote))throw Error("无法核对命中的原文，请重新查询。");
    if(host?.openDocument&&match.document_id!==documentId){await host.openDocument(match.document_id,match);return;}
    const result = await load(document, true, match.revision_id);
    if (!result || !sourceOffsets(result.content, match.quote)) throw new Error("无法核对命中的原文，请重新查询。");
    setEditing(false); setReference(undefined); setSourceMode(false); setWorkJump(match);
  }
  useEffect(()=>{
    const match=host?.searchMatch;if(!match||match.document_id!==selected?.document.document_id||match.revision_id!==selected?.revision.revision_id)return;
    setEditing(false);setReference(undefined);setSourceMode(false);setWorkJump(match);
  },[host?.searchMatch,selected?.revision.revision_id]);
  useLayoutEffect(() => {
    if (host?.active===false || !workJump || workJump.document_id !== selected?.document.document_id || workJump.revision_id !== selected?.revision.revision_id || editing) return;
    const frame = requestAnimationFrame(() => { const element = reader.current, stage = scroll.current; if (!element || !stage) return;
      const ranges = readerRange(element, displayedContent, workJump.quote, true) ?? [];
      if (ranges[0]) {stage.scrollTop += ranges[0].getBoundingClientRect().top - stage.getBoundingClientRect().top - 24; CSS.highlights.set("hetu-work-search", new Highlight(...ranges));} });
    return () => {cancelAnimationFrame(frame); CSS.highlights.delete("hetu-work-search");};
  }, [workJump, selected, editing, displayedContent,host?.active]);
  function openSearch() {
    shell.setSidebarLayer("document"); shell.setSidebarPanel("search");
    if (shell.searchTarget) {
      searchNavigation.current = {visible: shell.navigationVisible, focus: shell.focus};
      if(!host)shell.setNavigationVisible(true); shell.setFocus(false);
    }
    const stage = scroll.current;
    if (stage) { const top = stage.getBoundingClientRect().top, quote = editing && !reference ? editorSurface.current?.anchorAt?.(top + 24) : reader.current ? readerAnchor(reader.current, displayedContent, top + 24) : undefined;
      const rect = quote && (editing && !reference ? editorSurface.current?.rect(quote) : reader.current && readerRange(reader.current, displayedContent, quote)?.[0]?.getBoundingClientRect());
      searchReturn.current = {source: displayedContent, quote, top: stage.scrollTop, inset: rect ? rect.top - top : 24}; }
    setShowSearch(true);
    requestAnimationFrame(() => (shell.searchTarget ?? workspace.current)?.querySelector<HTMLInputElement>(".search-main input")?.focus({preventScroll: true}));
  }
  function closeSearch() {
    shell.setSidebarPanel("directory"); setSearchMatches([]);
    if (editing && !reference) editorSurface.current?.focus(); else scroll.current?.focus({preventScroll: true});
    if (searchNavigation.current) {
      if(!host)shell.setNavigationVisible(searchNavigation.current.visible); shell.setFocus(searchNavigation.current.focus);
      searchNavigation.current = undefined;
    }
    const position = searchReturn.current;
    if (!position || position.source !== displayedContent) return;
    const expectedTop = scroll.current?.scrollTop;
    requestAnimationFrame(() => { const stage = scroll.current; if (!stage || expectedTop === undefined || Math.abs(stage.scrollTop - expectedTop) > 1) return; const rect = position.quote && (editing && !reference ? editorSurface.current?.rect(position.quote) : reader.current && readerRange(reader.current, displayedContent, position.quote)?.[0]?.getBoundingClientRect());
      if (rect) stage.scrollTop += rect.top - stage.getBoundingClientRect().top - position.inset; else stage.scrollTop = position.top; });
  }
  useEffect(() => {
    const find = (event: KeyboardEvent) => { if (host?.active!==false && workspace.current?.clientHeight && !event.defaultPrevented && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f" && !event.isComposing && !document.querySelector("dialog[open]")) {event.preventDefault(); if (!searchVisible) openSearch(); else {if(!host)shell.setNavigationVisible(true); shell.setFocus(false); (shell.searchTarget ?? workspace.current)?.querySelector<HTMLInputElement>(".search-main input")?.focus();}} };
    window.addEventListener("keydown", find); return () => window.removeEventListener("keydown", find);
  }, [displayedContent, editing, reference, searchVisible, shell.searchTarget, shell.navigationVisible, shell.focus,host?.active]);
  const statistics = useManuscriptStatistics(displayedContent);
  async function duplicate(doc: any) {
    restoreReady.current = false; setBusy("loading");
    try {
      const prepared = await desktop.author("duplicate", {document_id: doc.document_id, base_revision_id: doc.current_revision_id});
      const result = data(await desktop.author("commit", {token: prepared.token}));
      const record = await desktop.author("journal", {document_id: doc.document_id});
      if (record) await desktop.author("acknowledge", {document_id: doc.document_id, operation_key: record.input.operation_key});
      viewStorage.setItem(selectionKey, result.document.document_id);
      // 标签固定了原documentId，更新目录缓存不能代替打开刚创建的副本。
      if (!host?.openDocument) shell.setDocumentTab({id:result.document.document_id,title:result.document.title,preview:true});
      await load(result.document, true);
      setReload(value => value + 1); window.dispatchEvent(new CustomEvent("hetu:work-changed", {detail: {work_ref: work}}));
      notify("文稿副本已创建。");
    } catch (error) {
      viewStorage.setItem(selectionKey, doc.document_id); setReload(value => value + 1);
      throw error;
    } finally {setBusy(false);}
  }
  async function openMove(target: EditorContextTarget) {
    target.requireCurrent();
    const fixed = target.blockQuote, id = current.current?.document.document_id, source = text.current;
    if (!id || !fixed.quote) return;
    if (current.current.content !== source) await save();
    if (current.current?.document.document_id !== id || current.current.content !== source || text.current !== source)
      throw new Error("请先完成当前保存，再重新选择移动内容。");
    setMoving({document_id: id, revision_id: current.current.revision.revision_id, range: fixed});
  }
  async function receiveMove(result: any) {
    const source = {...result.source, content: data(await desktop.read("hetu.documents.get", {document_id: result.source.document.document_id, revision_id: result.source.revision.revision_id})).content};
    if (current.current?.document.document_id !== source.document.document_id || text.current !== current.current.content)
      throw new Error("移动已提交，当前文稿上下文发生变化，请刷新两端核对。");
    await desktop.buffer(source.document.document_id, null); await (host?.dirty??desktop.dirty)(false);
    current.current = source; text.current = source.content; pending.current = undefined;
    setContent(source.content); setSelected({...source, episode_id: selected?.episode_id}); setMoveRevision(value => value + 1);
    setQuote(null); setCommentRequest(undefined); setTextSelection(null);
    viewStorage.setItem(selectionKey + ":move:" + source.document.document_id, JSON.stringify(result.move_ref ?? null));
    if (result.move_ref) setLastMove({document_id: source.document.document_id, move_ref: result.move_ref});
    else setLastMove(undefined);
    setDocuments(items => items.map(item => item.document_id === source.document.document_id
      ? {...item, ...source.document} : item.document_id === result.target.document.document_id ? {...item, ...result.target.document} : item));
    if (result.target_created) setReload(value => value + 1);
    setHistory(items => [source.revision, ...items]);
    window.dispatchEvent(new CustomEvent("hetu:work-changed", {detail: {work_ref: work}}));
    notify(result.move_ref ? "所选内容已移至目标文稿。" : "已撤销跨文稿移动。");
  }
  async function restoreMove() {
    if (!lastMove || content !== selected?.content) return;
    restoreReady.current = false; setBusy("loading");
    try {
      const prepared = await desktop.author("restore_move", {document_id: lastMove.document_id, move_ref: lastMove.move_ref});
      await receiveMove(data(await desktop.author("commit", {token: prepared.token})));
      // 正文与目录已按提交回执回读完成；journal/ack 只确认原操作，不能继续锁住编辑器。
      restoreReady.current = true;
      flushSync(() => setBusy(false));
      const record = await desktop.author("journal", {document_id: lastMove.document_id});
      if (record) await desktop.author("acknowledge", {document_id: lastMove.document_id, operation_key: record.input.operation_key});
    } finally {setBusy(false);}
  }
  function documentMenu(event: React.MouseEvent | React.KeyboardEvent, doc: any) {
    if (doc.document_id === selected?.document.document_id) doc = {...doc, ...selected.document};
    const dirty = !!selected && content !== selected.content;
    const read = async () => data(await desktop.read("hetu.documents.get", {document_id: doc.document_id, revision_id: doc.current_revision_id}));
    showMenu(event, doc.title, [
      {id: "open", label: "打开", disabled: busy, action: async () => {await load(doc, true);}},
      {id: "rename", label: "重命名", disabled: busy || dirty, action: () => setRenaming({...doc})},
      {id: "structure", label: "整理卷章", disabled: busy || dirty || work.kind !== "novel", action: () => setStructureOpen(true)},
      {id: "duplicate", label: "复制文稿", disabled: busy || dirty || !!reference, action: () => duplicate(doc)},
      {id: "clipboard", separator: true},
      {id: "copy-title", label: "复制名称", action: () => desktop.copy(doc.title)},
      {id: "copy-as", label: "复制为", children: [
        {id: "plain", label: "纯文本", action: async () => {const value = await read(); await desktop.copy(value.revision.source_format === "markdown" ? manuscriptVisibleText(value.content) : value.content);}},
        {id: "source", label: "完整原稿", action: async () => {await desktop.copy((await read()).content);}},
      ]},
      {id: "review", separator: true},
      {id: "history", label: "版本历史与来源", disabled: busy || dirty, action: async () => {if (await load(doc, true)) shell.setInspector(true);}},
      {id: "ai", label: "让 AI 处理本稿", disabled: busy, action: () => ai({document_id: doc.document_id, revision_id: doc.current_revision_id})},
    ], {onError: error => notify(error.message)});
  }
  const documentContext = (doc: any) => ({onContextMenu: (event: React.MouseEvent) => documentMenu(event, doc), onKeyDown: (event: React.KeyboardEvent) => {if (contextKey(event)) documentMenu(event, doc);}});
  function readingMenu(event: React.MouseEvent | React.KeyboardEvent) {
    const element = reader.current; if (!element || !selected) return;
    const selection = getSelection();
    let fixed = selectedSource(element, displayedContent);
    const hit = event.target instanceof Element ? event.target.closest("p, li, h1, h2, h3, h4, h5, h6, blockquote, .screenplay-line, .manuscript-paragraph") : null;
    if (!fixed && hit && element.contains(hit)) {
      const range = document.createRange(); range.selectNodeContents(hit); selection?.removeAllRanges(); selection?.addRange(range);
      fixed = selectedSource(element, displayedContent);
    }
    const range = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : undefined;
    const plain = selection?.toString() ?? "", saved = !reference && content === selected.content;
    const restore = () => {if (range?.startContainer.isConnected && range.endContainer.isConnected) {selection?.removeAllRanges(); selection?.addRange(range);}};
    const requireCurrent = () => {
      if (!element.isConnected || reader.current !== element || current.current?.document.document_id !== selected.document.document_id || current.current?.revision.revision_id !== selected.revision.revision_id || text.current !== displayedContent)
        throw new Error("正文或修订已变化，请重新打开右键菜单。");
    };
    const comment = () => {requireCurrent(); if (fixed) {setQuote(fixed); setTextSelection(fixed); setCommentRequest({documentId: selected.document.document_id, revision: selected.revision.revision_id, quote: fixed, nonce: Date.now()});}};
    showMenu(event, "阅读右键菜单", [
      {id: "copy", label: "复制", disabled: !plain, action: () => desktop.copy(plain)},
      {id: "copy-as", label: "复制为", children: [
        {id: "plain", label: "纯文本", disabled: !plain, action: () => desktop.copy(plain)},
        {id: "raw", label: "完整原稿", action: () => desktop.copy(fixed?.quote ?? displayedContent)},
      ]},
      {id: "select-all", label: "全选", action: () => {const range = document.createRange(); range.selectNodeContents(element); selection?.removeAllRanges(); selection?.addRange(range); selectQuote();}},
      {id: "review", separator: true},
      {id: "comment", label: "添加批注", disabled: busy || !saved || !fixed, action: comment},
      {id: "ai", label: "让 AI 处理选区", disabled: busy || !saved || !fixed, action: () => {requireCurrent(); if (fixed) ai({document_id: selected.document.document_id, revision_id: selected.revision.revision_id, ...fixed});}},
      {id: "trial", label: contextText("context.ai_trial", readingPreferences.language),
        disabled: busy || !!reference || !fixed || trialPending || !!pending.current,
        action: () => {requireCurrent(); if (fixed) return handoffTrial(false, fixed);}},
      {id: "search", label: "查找所选文字", disabled: !plain, action: () => {setSearchRequest({query: plain, nonce: Date.now()}); openSearch();}},
      {id: "edit", label: "编辑", disabled: !!reference || busy, action: () => display(true)},
      {id: "info", label: "文稿信息与来源", action: () => shell.setInspector(true)},
    ], {onDismiss: restore, onError: error => notify(error.message)});
  }
  const contextMenu = useEditorContextMenu({surface: editorSurface, format: selected?.revision.source_format === "fountain" ? "fountain" : selected?.revision.source_format === "markdown" ? "markdown" : "plain", raw: sourceMode,
    disabled: editorLocked || composing || !!reference, saved: !!selected && !busy && content === selected.content, language: readingPreferences.language, notify,
    comment: quote => {setTextSelection(quote); setQuote(quote); setCommentRequest({documentId: selected.document.document_id, revision: selected.revision.revision_id, quote, nonce: Date.now()});},
    ai: quote => ai({document_id: selected.document.document_id, revision_id: selected.revision.revision_id, ...quote}),
    trial: busy || trialPending || pending.current ? undefined : quote => handoffTrial(false, quote),
    search: query => {setSearchRequest({query, nonce: Date.now()}); openSearch();}, info: () => shell.setInspector(true),
    move: openMove, restoreMove: lastMove?.document_id === selected?.document.document_id ? restoreMove : undefined});
  const final = selected?.document.finalization_ref;
  const readFailure = readError && <div className="manuscript-load-error" role="alert"><p>无法打开稿件：{readError}</p><button disabled={busy} onClick={() => void load(requested.current)}>重新读取稿件</button></div>;
  const searchPanel = showSearch && selected && <ManuscriptSearch source={displayedContent} title={titleFromSource ? "" : selected.document.title} format={reference?.source_format ?? selected.revision.source_format}
    queryRequest={searchRequest}
    visible={searchVisible}
    presentation={shell.searchTarget ? "sidebar" : "inline"} raw={sourceMode} editing={editing && !reference} disabled={busy || composing} selection={textSelection} reader={reader} editor={editorSurface} scroll={scroll} language={readingPreferences.language} highlights={searchHighlights} close={closeSearch} documents={documents} openWorkMatch={openWorkMatch}
    onReveal={() => {if (shell.searchTarget && window.matchMedia("(max-width: 760px)").matches) shell.setNavigationVisible(false);}}/>;
  const directory = (
      <nav className="documents manuscript-directory" aria-label="文稿目录" aria-busy={loading}>
        <div className="directory-heading"><strong>目录</strong><details className="popover-menu"><summary aria-label="目录操作"><Icon name="more"/></summary><div className="menu-panel"><button onClick={() => ai()}>让 AI 整理目录</button><button onClick={() => setReload((value) => value + 1)}>刷新目录</button></div></details><IconButton icon="close" label="收起目录" onClick={() => shell.setNavigationVisible(false)}/></div>
        <div className="directory-scroll">
          {loading && <p className="muted directory-message">正在读取完整目录…</p>}
          {loadError && <div className="directory-message" role="alert"><p>{loadError}</p><button onClick={() => setReload((value) => value + 1)}>重新读取文稿目录</button><button onClick={() => ai()}>让 AI 检查目录</button></div>}
          {groups.map((group, index) => group.episode_id&&group.documents.length===1?<div className="chapter-group episode-entry" key={group.episode_id}>
            {group.documents.map(doc=><React.Fragment key={doc.document_id}><button {...documentContext(doc)} aria-label={doc.title} className={selected?.document.document_id===doc.document_id?"selected":""} aria-current={selected?.document.document_id===doc.document_id?"page":undefined} onClick={()=>void load(doc,true)} onDoubleClick={()=>shell.pinDocumentTab(doc.document_id)}><Icon name="file" size={13}/><span>{group.title}</span></button>
            {selected?.document.document_id===doc.document_id&&!!scenes.length&&<div className="screenplay-scenes" aria-label="当前分集场次">{scenes.map((scene,sceneIndex)=><button key={scene.from} aria-label={"定位场次 "+(scene.number??sceneIndex+1)+" "+displayedContent.slice(scene.textFrom,scene.textTo).trim()} onClick={()=>jumpScene(scene.from)}><span className="scene-index">{scene.number??sceneIndex+1}</span><span>{displayedContent.slice(scene.textFrom,scene.textTo).trim()}</span></button>)}</div>}</React.Fragment>)}
          </div>:<details key={index} open className="chapter-group"><summary>{group.title}</summary>{group.documents.map((doc) => <button {...documentContext(doc)} key={doc.document_id} className={selected?.document.document_id === doc.document_id ? "selected" : ""} aria-current={selected?.document.document_id === doc.document_id ? "page" : undefined} onClick={() => void load(doc, true)} onDoubleClick={() => shell.pinDocumentTab(doc.document_id)}><Icon name="file" size={13}/><span>{doc.title}</span></button>)}</details>)}
        </div>
        {!loading && !loadError && <div className="directory-footer">{documents.length} {work.kind === "drama" ? "集" : "章"}</div>}
      </nav>
  );
  useLayoutEffect(() => {
    if (shell.sidebarLayer !== "document" || shell.sidebarPanel !== "directory") return;
    const frame = requestAnimationFrame(() => {
      const current = shell.directoryTarget?.querySelector<HTMLButtonElement>('button[aria-current="page"]');
      if (!current?.checkVisibility()) return;
      current.scrollIntoView({block: "nearest"});
    });
    return () => cancelAnimationFrame(frame);
  }, [selected?.document.document_id, shell.directoryTarget, shell.sidebarLayer, shell.sidebarPanel]);
  return (
    <div ref={layout} className="document-layout">
      {contextMenu.dialogs}
      {choosingDrafts && <DocumentDraftTrial documents={documents} onClose={() => {
        setChoosingDrafts(false);
        workspace.current?.querySelector<HTMLElement>('summary[aria-label="文稿操作"]')?.focus();
      }} onHandoff={() => notify("试算请求已就绪，请在当前对话继续。")}/>}
      {renaming && <DocumentRename document={renaming} onClose={() => setRenaming(undefined)} onSaved={result => {
        const loaded = current.current;
        if (loaded?.document.document_id === result.document.document_id && loaded.revision.revision_id === renaming.current_revision_id) {
          // 改名也会创建修订；按实际回执更新当前稿，保留正文、输入和阅读位置。
          if (!reference && loaded.revision.sha256 === result.revision.sha256)
            capturePosition(JSON.stringify([result.document.document_id, result.revision.revision_id]));
          current.current = {...loaded, document: result.document, revision: result.revision};
          setSelected({...current.current, episode_id: selected?.episode_id});
          host?.saved({...current.current,document:result.document,revision:result.revision});
        }
        window.dispatchEvent(new CustomEvent("hetu:work-changed",{detail:{work_ref:work}}));
        setRenaming(undefined); setReload(value => value + 1); notify("文稿已更新。");
      }}/>}
      {moving && <DocumentMove source={moving} documents={documents} workKind={work.kind as "novel" | "drama"} workId={work.object_id} onClose={() => {setMoving(undefined); editorSurface.current?.focus();}} onMoved={receiveMove}/>}
      {structureOpen && <NovelEditor work={work} kind="structure" documents={documents} onClose={() => setStructureOpen(false)} onSaved={() => setReload(value => value + 1)}/>}
      {shell.directoryTarget && createPortal(directory, shell.directoryTarget)}
      {shell.searchTarget && searchPanel && createPortal(searchPanel, shell.searchTarget)}
      <section ref={workspace} style={typography as React.CSSProperties} data-document-theme={readingPreferences.document_theme ?? "system"} className={"manuscript-workspace reading-surface"+(isScreenplay?" screenplay-workspace":"")} aria-label="正文工作区" aria-busy={loading || busyState === "loading"}>
        {selected ? <>
              <header className="manuscript-header" aria-label="稿件页头">
                {titleFromSource && <span className="manuscript-source-state">{final ? "已定稿" : "未定稿"}</span>}
                {manuscript && <div className="episode-manuscript-selector"><select aria-label="分集稿件版本" title={reference?.title ?? "作者稿"} value={reference ? manuscriptKey(reference) : "author"} disabled={busy} onChange={(event) => void selectManuscript(event.target.value)}><option value="author">作者稿{manuscript.author_has_content ? "" : "（空）"}</option>{manuscript.references.map((item: any) => <option key={manuscriptKey(item)} value={manuscriptKey(item)} title={item.title}>{item.kind === "submitted" ? "参考稿" : "未提交工作稿"} {item.title}</option>)}</select>{reference && reviewTask && <button onClick={() => reviewTask(reference.task_ref.task_id)}>审阅与提意见</button>}</div>}
                {isScreenplay && <div className="screenplay-controls"><div role="tablist" aria-label="稿件显示"><button role="tab" disabled={busyState === "loading"} aria-selected={!sourceMode && !editing} onClick={() => display(false)}>阅读</button>{!reference && <button role="tab" disabled={busyState === "loading"} aria-selected={!sourceMode && editing} onClick={() => display(true)}>编辑</button>}</div>{screenplay && <ScreenplayMetadata script={screenplay}/>}</div>}
                <div className="paper-toolbar"><div className="paper-actions">{editing && !reference && <EditorControls surface={editorSurface} context={editorContext} format={selected.revision.source_format === "markdown" ? "markdown" : selected.revision.source_format === "fountain" ? "fountain" : "plain"} disabled={editorLocked || composing} language={readingPreferences.language} notify={notify}/>}<WritingTools key={selected.document.document_id + ":" + selected.revision.revision_id} work={work} documentId={selected.document.document_id} revisionId={selected.revision.revision_id} selection={quote} episodes={comparisonEpisodes} impactDraft={impactDraft} onReselect={reselectImpact} onResume={() => setImpactReselection(undefined)} disabled={busy || !!reference} blocked={composing ? "请完成输入后生成提示词" : content !== selected.content || pending.current ? "请先保存正文，再生成提示词" : undefined}/><ReadingOptions kind={work.kind === "drama" ? "screenplay" : "novel"} composing={composing} zoom={zoom} beforeChange={() => capturePosition()} onPreview={setReadingPreview} onZoom={value => { setZoom(value); viewStorage.setItem(selectionKey + ":zoom", String(value)); }}/><IconButton icon="refresh" label="刷新当前稿件" disabled={busy} onClick={() => {revisionReview.refresh(); void load({ ...selected.document, episode_id: selected.episode_id });}}/><IconButton icon="search" label="搜索正文" onClick={() => searchVisible ? closeSearch() : openSearch()}/><IconButton icon="comment" label="原文批注" disabled={!!reference} onClick={() => setAnnotationList(value => value + 1)}/><details className="popover-menu"><summary aria-label="文稿操作" title="文稿操作"><Icon name="more"/></summary><div className="menu-panel">
                  <button disabled={!!reference || busyState === "loading"} onClick={() => display(true)}>编辑</button><button disabled={busyState === "loading"} onClick={() => display(false)}>阅读</button>
                  <button disabled={busyState === "loading"} onClick={() => display(!reference, true)}>查看原稿</button>
                  <button disabled={busy || !!reference || content !== selected.content} onClick={() => setRenaming({...selected.document,current_revision_id:selected.revision.revision_id})}>重命名</button>
                  <button disabled={busy || !!reference || content !== selected.content} onClick={() => void duplicate({...selected.document,current_revision_id:selected.revision.revision_id}).catch(error=>notify(error.message))}>复制文稿</button>
                  <button onClick={() => void desktop.copy(displayedContent).then(() => notify("已复制完整原稿。"), error => notify(error.message))}>复制原稿</button>
                  <button onClick={() => reference && reviewTask ? reviewTask(reference.task_ref.task_id) : ai({document_id: selected.document.document_id, revision_id: selected.revision.revision_id, ...(quote ?? {})})}>让 AI 处理本稿</button>
                  {!reference && (content !== selected.content || pending.current) && <>
                    <button disabled={busy || composing || trialPending || !!pending.current}
                      onClick={() => void handoffTrial(false)}>用未保存稿试算</button>
                    <button disabled={busy || composing || trialPending}
                      onClick={() => void handoffTrial(true)}>保存后交给 AI 试算</button>
                    <button disabled={busy || composing || trialPending || !!pending.current}
                      onClick={() => void keepDraft()}>保留草稿并继续阅读</button>
                  </>}
                  {!reference && <button disabled={busy || composing || trialPending || loading}
                    onClick={() => void chooseDrafts()}>选择未保存稿试算</button>}
                  <button disabled={!!reference} onClick={() => {setShowImages(!showImages); shell.setInspector(true);}}>{showImages ? "收起本稿图片" : "本稿图片"}</button>
                  <button disabled={!!reference} onClick={() => shell.setInspector(true)}>比较修订与定稿</button>
                  <button disabled={!!reference} onClick={() => shell.setInspector(true)}>文稿信息</button>
                </div></details></div></div>
              </header>
              <RevisionReviewLink documentId={selected.document.document_id} review={revisionReview} work={work} notify={notify}
                waiting={revisionDelivery?.documentId === selected.document.document_id ? revisionDelivery?.label : undefined}
                onAdopted={async revision => {
                  if (workspace.current && current.current?.document.document_id === revision.document_id)
                    await load({...selected.document, episode_id: selected.episode_id}, false, revision);
                }}/>
          <div className="manuscript-stage" ref={scroll} tabIndex={0} aria-label="正文滚动区" onScroll={() => capturePosition()}
            onKeyDown={event => {
              if (!editing && event.target === event.currentTarget && contextKey(event)) readingMenu(event);
            }}>
            <section className={"manuscript-paper"+(isScreenplay?" screenplay-paper":"")}>
              {readFailure}
              {!shell.searchTarget && searchPanel}

                {!reference && recovery &&
                  (recovery.pending ||
                    recovery.content !== selected.content) && (
                    <div className="recover">
                      <span>发现本机未保存稿</span>
                      <button
                        onClick={() => {
                          current.current = recovery.base;
                          pending.current = recovery.pending;
                          setEditing(true);
                          void change(recovery.content);
                          setRecovery(null);
                        }}
                      >
                        恢复编辑
                      </button>
                      <button onClick={() => setRecovery(null)}>
                        继续阅读
                      </button>
                    </div>
                  )}
              <div className="manuscript-scroll" data-source-title={titleInBody || undefined} onContextMenu={event => {if (editing && !reference && (event.target as Element).closest(".author-editor")) contextMenu.open(event); else if (reader.current?.contains(event.target as Node)) readingMenu(event);}}
                onKeyDown={event => {if (contextKey(event)) {if (editing && !reference) contextMenu.open(event); else readingMenu(event);}}}>
                {!titleInBody && <div className="manuscript-title"><h1>{selected.document.title}</h1><span>{reference ? "只读" : final ? "已定稿" : "未定稿"}</span></div>}
                {reference ? isScreenplay&&!sourceMode?<ScreenplayText ref={reader} className="reference-reader" aria-label="剧本参考稿" text={referenceContent} title={selected.document.title} script={screenplay} onMouseUp={selectQuote} onKeyUp={selectQuote}/>:<ManuscriptText format={(reference?.source_format ?? selected.revision.source_format) === "markdown" && !sourceMode ? "markdown" : "plain"} title={selected.document.title} ref={reader} novel={work.kind === "novel"} className="reference-reader" aria-label="剧本参考稿" text={referenceContent} onMouseUp={selectQuote} onKeyUp={selectQuote}/> : editing ? <AuthorEditor ref={editorSurface} raw={sourceMode} annotations={currentNotes.map(note => note.source_ref)} externalScroll key={selected.document.document_id + ":" + moveRevision} content={content} disabled={editorLocked} format={selected.revision.source_format === "markdown" ? "markdown" : selected.revision.source_format === "fountain" ? "fountain" : "plain"} onContext={updateEditorContext} behavior={{focusParagraph: stableReading.current.focus_paragraph, typewriter: stableReading.current.typewriter_scroll, smartPairs: stableReading.current.smart_pairs}} searchMatches={searchMatches} activeSearchMatch={activeSearchMatch} indent={work.kind === "novel"} screenplay={isScreenplay&&!sourceMode} screenplayTitle={selected.document.title} jumpTo={sceneJump}
                  onChange={(value) => void change(value).catch((error) => notify(error.message))} onSave={() => void save()}
                  onCompositionChange={(active) => { composition.current = active; setComposing(active); }}
                  onSelectionChange={(selection) => { setTextSelection(selection); if (content === selected.content) setQuote(selection); }}/>
                  : isScreenplay&&!sourceMode?<ScreenplayText ref={reader} aria-label="分集剧本" text={content} title={selected.document.title} script={screenplay}
                    onDoubleClick={()=>display(true)} onMouseUp={selectQuote} onKeyUp={selectQuote}/>:<ManuscriptText format={selected.revision.source_format === "markdown" && !sourceMode ? "markdown" : "plain"} title={selected.document.title} novel={work.kind === "novel"} ref={reader} text={content}
                    onDoubleClick={() => display(true)} onMouseUp={selectQuote} onKeyUp={selectQuote}/>}
              </div>
              <footer className="manuscript-footer"><span>{isScreenplay?`${scenes.length} 场`:(reference?.source_format ?? selected.revision.source_format) === "fountain" ? "Fountain" : "Markdown"}</span><span title={statistics ? readingText("reading.statistics", readingPreferences.language, {...statistics}) : readingText("reading.counting_title", readingPreferences.language)}>{statistics ? readingText("reading.count", readingPreferences.language, {count: statistics.count}) : readingText("reading.counting", readingPreferences.language)}</span></footer>
            </section>
          </div>
          {!reference && <ManuscriptAnnotations key={selected.document.document_id} container={workspace} surface={annotationSurface} quote={editing ? textSelection : quote} notes={notes.items} revision={selected.revision.revision_id} documentId={selected.document.document_id} current={content === selected.content} busy={busy} recovery={!!noteRecovery?.pending} listRequest={annotationList}
            saveError={annotationError}
            composeRequest={commentRequest}
            revisionFeedback={work.kind === "novel" || work.kind === "drama" ? {work, title: selected.document.title,
              onDelivery: label => setRevisionDelivery({documentId: selected.document.document_id, label})} : undefined}
            formatting={editing && selected.revision.source_format !== "plain" ? <EditorInlineControls surface={editorSurface} context={editorContext} format={selected.revision.source_format === "fountain" ? "fountain" : "markdown"} disabled={editorLocked || composing} language={readingPreferences.language} notify={notify}/> : undefined}
            save={items => saveNote({document_id: selected.document.document_id, expected: {revision: notes.revision, sha256: notes.sha256}, items, operation_key: crypto.randomUUID()})}
            recover={() => void saveNote(noteRecovery.pending)} ai={source => ai({document_id: selected.document.document_id, revision_id: selected.revision.revision_id, ...source})}/>}
          {shell.inspector && !reference && <div className="manuscript-details" role="dialog" aria-label="文稿详情">
            <div className="inspector-heading"><strong>文稿详情</strong><IconButton icon="close" label="关闭文稿详情" onClick={() => shell.setInspector(false)}/></div>
            <h3>文稿信息</h3><dl className="inspector-metadata"><dt>名称</dt><dd>{selected.document.title}</dd><dt>格式</dt><dd>{selected.revision.source_format}</dd><dt>保存时间</dt><dd>{selected.revision.created_at ? new Date(selected.revision.created_at).toLocaleString() : "未记录"}</dd><dt>状态</dt><dd>{content !== selected.content ? "有未保存修改" : "修订已保存"}</dd></dl>
                <div className="row">
                  <label>
                    比较修订{" "}
                    <select
                      aria-label="比较修订"
                      value=""
                      onChange={(event) => {
                        if (!event.target.value) {
                          setCompare(undefined);
                          return;
                        }
                        void desktop
                          .read("hetu.documents.get", {
                            document_id: selected.document.document_id,
                            revision_id: event.target.value,
                          })
                          .then((r) => setCompare(data(r).content))
                          .catch((e) => notify(e.message));
                      }}
                    >
                      <option value="">选择历史修订</option>
                      {history.map((revision) => (
                        <option
                          key={revision.revision_id}
                          value={revision.revision_id}
                        >
                          {revision.created_at ??
                            revision.revision_id.slice(-8)}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {compare !== undefined && (
                  <dialog ref={comparison} className="revision-comparison" style={typography as React.CSSProperties} onClose={() => setCompare(undefined)}>
                    <div className="dialog-heading"><h2>比较修订 {selected.document.title}</h2><IconButton icon="close" label="关闭修订比较" onClick={() => setCompare(undefined)}/></div>
                    <ManuscriptComparison before={compare} after={content} beforeLabel="历史修订" afterLabel="当前内容" title={selected.document.title} format={selected.revision.source_format} kind={work.kind === "drama" ? "screenplay" : "novel"} preferences={preferences}/>
                  </dialog>
                )}
                {content === selected.content && (
                  <AuthorLifecycle
                    key={
                      selected.document.document_id +
                      selected.revision.revision_id +
                      (selected.document.finalization_ref?.finalization_id ??
                        "")
                    }
                    value={selected}
                    notify={notify}
                    ai={() =>
                      ai({
                        document_id: selected.document.document_id,
                        revision_id: selected.revision.revision_id,
                      })
                    }
                    refresh={() => load(selected.document)}
                  />
                )}
                {showImages && (
                  <ArtworkLibrary
                    work={work}
                    notify={notify}
                    ai={ai}
                    subject={{
                      kind: "document",
                      document_id: selected.document.document_id,
                      revision_id: selected.revision.revision_id,
                    }}
                  />
                )}
          </div>}
        </> : loading ? <div className="empty" role="status">正在读取文稿目录…</div> : loadError ? <div className="empty" role="alert"><p>无法读取文稿目录：{loadError}</p><button onClick={() => setReload(value => value + 1)}>重新读取目录</button></div> : busy ? <div className="empty" role="status">正在读取稿件…</div> : readError ? <div className="empty">{readFailure}</div> : <div className="empty"><Icon name="book" size={42}/><h2>{documents.length ? "选择一章或一集" : "从成果开始创作"}</h2><p>让外部 Agent 围绕当前作品准备章节或分集，回来阅读、比较并提出意见。</p><button onClick={() => ai()}>让 AI 处理</button></div>}
      </section>
    </div>
  );
}
