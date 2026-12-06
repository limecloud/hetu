import React, { useEffect, useRef, useState } from "react";
import { Icon, IconButton } from "@hetu/workbench-ui";
import type {
  BotShareDocument, BotShareKind, BotSharePart, BotSharePicks, BotSharePreview, BotShareRef, BotShareSelection
} from "../shared/bot-share.ts";
import { desktop } from "./bridge.ts";
import { BotSharePublishSettings } from "./bot-share-publish-settings.tsx";
import "./bot-share-preview.css";

const sections = {
  identity: ["身份", "user-round"],
  soul: ["灵魂", "smile"],
  skills: ["技能", "book"],
  automations: ["自动化", "play"],
  tools: ["工具", "wrench"],
  memory: ["记忆", "brain"],
  note: ["设置说明", "file-pen-line"],
} as const;
type Page = BotShareKind | "check" | "excluded" | "publish";
const release = (preview: BotSharePreview) => desktop.settings("bots", {
  method: "share_release", bot_id: preview.bot_id, candidate_id: preview.candidate_id
}).catch(() => {});

export function BotSharePreviewPage({ reference }: { reference: BotShareRef }) {
  const [preview, setPreview] = useState<BotSharePreview>();
  const [selection, setSelection] = useState<BotShareSelection>({ memory: [], excluded: [], note: "" });
  const [note, setNote] = useState("");
  const [page, setPage] = useState<Page>();
  const [part, setPart] = useState<BotSharePart>();
  const [documents, setDocuments] = useState<BotShareDocument[]>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const version = useRef(0);
  const current = useRef<BotSharePreview>();
  const selected = useRef(selection);
  const panel = useRef<HTMLElement>(null);
  const backTarget = useRef<string>();

  async function prepare(picks: BotShareSelection) {
    const request = ++version.current;
    setBusy(true);
    setError("");
    try {
      const value: BotSharePreview = await desktop.settings("bots", {
        method: "share_prepare", expected_ref: reference, selection: picks
      });
      if (request !== version.current) {
        void release(value);
        return;
      }
      current.current = value;
      selected.current = picks;
      setPreview(value);
      setSelection(picks);
    } catch (fault) {
      if (request === version.current) setError((fault as Error).message);
    } finally {
      if (request === version.current) setBusy(false);
    }
  }

  useEffect(() => {
    setPart(undefined);
    setDocuments(undefined);
    void prepare(selected.current);
    return () => {
      ++version.current;
      if (current.current) void release(current.current);
      current.current = undefined;
    };
  }, [reference.bot_id, reference.revision, reference.sha256]);

  async function view(row: BotSharePart) {
    if (!preview) return;
    const request = ++version.current;
    setPart(row);
    setDocuments(undefined);
    setBusy(true);
    setError("");
    try {
      const value = await desktop.settings("bots", {
        method: "share_view", bot_id: preview.bot_id, candidate_id: preview.candidate_id, part_id: row.id
      });
      if (request === version.current) setDocuments(value.documents);
    } catch (fault) {
      if (request === version.current) setError((fault as Error).message);
    } finally {
      if (request === version.current) setBusy(false);
    }
  }

  function goBack() {
    setError("");
    setDocuments(undefined);
    if (part && page) {
      backTarget.current = part.id;
      setPart(undefined);
    } else {
      backTarget.current = page ?? part?.kind;
      setPage(undefined);
      setPart(undefined);
    }
  }

  useEffect(() => {
    const target = backTarget.current;
    backTarget.current = undefined;
    if (target) {
      const button = Array.from(panel.current?.querySelectorAll<HTMLElement>("[data-share-focus]") ?? [])
        .find(element => element.dataset.shareFocus === target);
      if (button) {
        button.focus();
        return;
      }
    }
    if (page || part) panel.current?.querySelector<HTMLElement>("h4")?.focus();
  }, [page, part]);

  function toggle(row: BotSharePart, checked: boolean) {
    if (row.outside) {
      const outside = selection.outside ?? [];
      void prepare({ ...selection, outside: checked ? [...outside, row.id] : outside.filter(id => id !== row.id) });
    } else if (row.kind === "memory") {
      void prepare({ ...selection, memory: checked ? [...selection.memory, row.title] :
        selection.memory.filter(path => path !== row.title) });
    } else {
      void prepare({ ...selection, excluded: checked ? selection.excluded.filter(id => id !== row.id) :
        [...selection.excluded, row.id] });
    }
  }

  function restore(picks: BotSharePicks) {
    if (!preview) return;
    const included = new Set(picks.parts.map(part => part.kind + ":" + part.title));
    const wasIncluded = (part: BotSharePart) => included.has(part.kind + ":" + part.title);
    const memory = preview.parts.filter(part => part.kind === "memory" && wasIncluded(part)).map(part => part.title);
    const excluded = preview.parts
      .filter(part => !part.outside && ["skills", "tools", "automations"].includes(part.kind) && !wasIncluded(part))
      .map(part => part.id);
    const outside = preview.parts.filter(part => part.outside && picks.outside?.includes(part.id)).map(part => part.id);
    setNote(picks.note);
    goBack();
    void prepare({ memory, excluded, note: picks.note, outside });
  }

  const rows = preview?.parts.filter(row => row.kind === page) ?? [];
  const heading = part?.title ?? (page === "check" ? "内容检查" : page === "excluded" ? "未纳入的内容" :
    page === "publish" ? "分享链接" : page ? sections[page][0] : "分享预览");
  return (
    <section className="bot-share-preview" ref={panel} aria-label="Bot 分享预览" aria-busy={busy}
      onKeyDown={event => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || (!page && !part)) return;
        event.preventDefault();
        if (!busy) goBack();
      }}>
      <header>
        {(page || part) && <IconButton icon="back" label={part ? "返回内容列表" : "返回分享预览"} disabled={busy} onClick={goBack}/>}
        <h4 tabIndex={-1}>{heading}</h4>
      </header>
      {!preview && busy && <p role="status">正在准备分享预览…</p>}
      {error && <div role="alert"><p>{error}</p><button type="button" disabled={busy} onClick={() => {
        setPart(undefined);
        void prepare(selected.current);
      }}>重新准备预览</button></div>}
      {preview && !page && !part && <>
        <div className="bot-inset-group">
          {Object.entries(sections).map(([key, [title, icon]]) => {
            const kind = key as BotShareKind;
            const items = preview.parts.filter(row => row.kind === kind);
            const count = items.filter(row => row.selected).length;
            const single = kind === "identity" || kind === "soul";
            return <button type="button" key={kind} className="bot-setting-row bot-share-row" data-share-focus={kind}
              disabled={busy || !items.length} onClick={() => single ? void view(items[0]) : setPage(kind)}>
              <span className="bot-setting-icon" aria-hidden><Icon name={icon} size={14}/></span><strong>{title}</strong>
              <span>{kind === "note" ? (selection.note.trim() ? "已填写" : "未填写") : single ? "" :
                !items.length ? "无" : !count && kind === "memory" ? "未选中" : `${count} / ${items.length}`}</span>
              <Icon name="chevron" size={12}/>
            </button>;
          })}
        </div>
        <div className="bot-inset-group">
          <button type="button" className="bot-setting-row bot-share-row" data-share-focus="check" disabled={busy} onClick={() => setPage("check")}>
            <span className="bot-setting-icon" aria-hidden><Icon name="shield" size={14}/></span><strong>内容检查</strong>
            <span>{preview.flags.length ? preview.flags.length + " 项需核对" : "未发现常见凭据或本机路径"}</span><Icon name="chevron" size={12}/>
          </button>
          <button type="button" className="bot-setting-row bot-share-row" data-share-focus="excluded" disabled={busy} onClick={() => setPage("excluded")}>
            <span className="bot-setting-icon" aria-hidden><Icon name="info" size={14}/></span><strong>未纳入的内容</strong><Icon name="chevron" size={12}/>
          </button>
        </div>
        <footer>
          <button type="button" className="primary" disabled={busy} data-share-focus="publish"
            onClick={() => setPage("publish")}>管理分享链接</button>
        </footer>
      </>}
      {!part && page === "publish" && preview && <BotSharePublishSettings preview={preview} onRestore={restore}/>}
      {part && <>
        {busy && <p role="status">正在读取候选内容…</p>}
        {documents?.map(file => <article key={file.path}><strong>{file.path}</strong><pre>{file.content || "无内容"}</pre></article>)}
        {documents?.length === 0 && <p>选中后可查看该文稿。</p>}
      </>}
      {!part && page === "check" && <ul className="bot-share-list">{preview?.flags.length ? preview.flags.map(flag => (
        <li key={flag.part_id + flag.path + flag.line + flag.kind}>
          <button type="button" data-share-focus={flag.part_id} disabled={busy} onClick={() => {
            const row = preview.parts.find(row => row.id === flag.part_id);
            if (row) void view(row);
          }}>{flag.path} 第 {flag.line} 行，{flag.kind === "credential" ? "疑似凭据" : "疑似本机路径"}</button>
        </li>
      )) : <li>未发现常见凭据或本机路径。</li>}</ul>}
      {!part && page === "excluded" && <ul className="bot-share-list">
        <li>聊天、作品文件、访问权限和连接凭据</li>
        {preview?.excluded_reasons.map(reason => <li key={reason}>{reason}</li>)}
      </ul>}
      {!part && page === "note" && <form className="bot-field-editor" onSubmit={event => {
        event.preventDefault();
        void prepare({ ...selection, note });
      }}>
        <label>接收者的设置说明<textarea value={note} onChange={event => setNote(event.target.value)} rows={5} maxLength={4000}/></label>
        <footer><button type="submit" disabled={busy || selection.note === note}>更新预览</button></footer>
      </form>}
      {!part && page && ["skills", "automations", "tools", "memory"].includes(page) && <div className="bot-inset-group">
        {rows.map(row => <div key={row.id} className="bot-setting-row bot-share-choice">
          <button type="button" data-share-focus={row.id} disabled={busy || ((row.kind === "memory" || row.outside) && !row.selected)} onClick={() => void view(row)}>
            {row.title}{row.outside && <small>项目外的关联技能</small>}<Icon name="chevron" size={12}/>
          </button>
          <input type="checkbox" aria-label={`分享 ${row.title}`} checked={row.selected} aria-disabled={busy}
            onChange={event => { if (!busy) toggle(row, event.target.checked); }}/>
        </div>)}
      </div>}
    </section>
  );
}
