import React, { useEffect, useRef, useState } from "react";
import { data, desktop, requestAgent } from "./bridge.ts";
import { IconButton } from "./workbench.tsx";
import "./plugin-results.css";
import type {PluginResultReference} from "../session-results.ts";

type Summary = { object_id: string; title: string; revision: number; sha256: string };
export function PluginResults({ owner, title, enabled, back, selection }: { owner: string; title: string; enabled: boolean; back(): void; selection?:PluginResultReference }) {
  const [query, setQuery] = useState(""), [items, setItems] = useState<Summary[]>(),
    [cursor, setCursor] = useState<string>(), [busy, setBusy] = useState(false),
    [error, setError] = useState<{message: string; version?: Summary}>(), [notice, setNotice] = useState(""),
    [preview, setPreview] = useState<{ object: Summary; content: string }>();
  const generation = useRef(0);
  const previewHeading = useRef<HTMLHeadingElement>(null);
  function invalidate() {
    generation.current++; setItems(undefined); setCursor(undefined); setPreview(undefined);
    setBusy(false); setError(undefined); setNotice("");
  }
  async function load(more = false, term = query, fixed?:PluginResultReference) {
    const request = ++generation.current;
    setBusy(true); setError(undefined); setNotice("");
    if (!more) { setItems(undefined); setCursor(undefined); setPreview(undefined); }
    try {
      if(fixed){
        if(fixed.owner_plugin_id!==owner)throw Error("专业成果归属不一致，请核对原版本。");
        const original=await readExport(fixed);
        if(request!==generation.current)return;
        setPreview(original);
      }
      const result = data(await desktop.fallback(owner, "hetu.extensions.objects.search", {
        query: term, limit: 20, ...(more && cursor ? { cursor } : {}),
      }));
      if (request !== generation.current) return;
      setItems(current => more ? [...(current ?? []), ...result.objects] : result.objects);
      setCursor(result.next_cursor ?? undefined);
    } catch (e) {
      if (request !== generation.current) return;
      setCursor(undefined); setError({message: (e as Error).message});
    } finally { if (request === generation.current) setBusy(false); }
  }
  useEffect(() => { void load(false,"",selection); return () => { generation.current++; }; }, [owner,selection?.object_id,selection?.revision,selection?.sha256]);
  useEffect(() => { if (preview) previewHeading.current?.focus(); }, [preview]);
  async function act(action: () => Promise<void>, version?: Summary) {
    const request = ++generation.current;
    setBusy(true); setError(undefined); setNotice("");
    try { await action(); }
    catch (e) { if (request === generation.current) setError({message: (e as Error).message, version}); }
    finally { if (request === generation.current) setBusy(false); }
  }
  async function readExport(object: Pick<Summary,"object_id"|"revision"|"sha256">) {
    const result = data(await desktop.fallback(owner, "hetu.extensions.objects.export", {
      object_id: object.object_id, revision: object.revision, format: "markdown",
    }));
    if (result.sha256 !== object.sha256||result.object?.object_id!==object.object_id||result.object?.revision!==object.revision||result.object?.owner_plugin_id!==owner) throw new Error("成果归属或版本不一致，请重新读取原成果。");
    return {object:{...object,title:result.object.title},content:result.content};
  }
  function openVersion(object: Summary) {
    void act(async () => {
      setPreview(undefined);
      const request = generation.current;
      const original = await readExport(object);
      if (request === generation.current) setPreview(original);
    }, object);
  }
  async function handoff() {
    const request = generation.current;
    await requestAgent("fallback:" + owner, preview ? {
      object_id: preview.object.object_id, revision: preview.object.revision, sha256: preview.object.sha256,
    } : {});
    if (request === generation.current) setNotice(desktop.agentSessionHost ? "已放入当前会话草稿，请核对后发送。" : "已复制插件成果的协作请求。");
  }
  const failedVersion = error?.version;
  return <section className="plugin-results" aria-label="插件成果">
    <div className="surface-heading"><h1>{title}成果</h1><div className="actions">
      <button onClick={back}>返回创作插件</button>
      <IconButton icon="refresh" label="刷新插件成果" disabled={busy} onClick={() => void load()}/>
      <button disabled={busy || !enabled || !!failedVersion} onClick={() => void act(handoff)}>让 AI 处理</button>
    </div></div>
    {!enabled && <p className="muted">插件未启用，仍可读取和导出成果。启用兼容插件后可交给 AI 接续。</p>}
    <div className="plugin-results-search" role="search" aria-label="插件成果搜索">
      <input aria-label="搜索插件成果" placeholder="搜索成果标题" maxLength={120} value={query}
        onChange={event => { invalidate(); setQuery(event.target.value); }}
        onKeyDown={event => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing || event.repeat) return;
          event.preventDefault();
          if (!busy) void load();
        }}/>
      <button disabled={busy} type="button" onClick={() => void load()}>搜索</button>
      {query && <button type="button" onClick={() => { invalidate(); setQuery(""); void load(false, ""); }}>清除搜索</button>}
    </div>
    {busy && <p role="status">正在读取插件成果…</p>}
    {error && <div role="alert"><p>{error.message}</p>{failedVersion
      ? <button onClick={() => openVersion(failedVersion)}>重试打开此版本</button>
      : <button onClick={() => void load(false,query,preview?{owner_plugin_id:owner,...preview.object}:selection)}>重新读取成果</button>}
    </div>}
    {!busy && !error && items === undefined && <p className="muted">输入标题后搜索，或刷新读取全部成果。</p>}
    {items?.length === 0 && <p className="muted">{query ? "没有匹配的成果。" : "还没有保存的插件成果。"}</p>}
    {!!items?.length && <div aria-label="插件成果列表">{items.map(object => <div className="row" key={object.object_id}>
      <div><strong>{object.title}</strong><p className="muted">第{object.revision}版</p></div>
      <button disabled={busy} onClick={() => openVersion(object)}>查看导出</button>
    </div>)}</div>}
    {cursor && <button disabled={busy} onClick={() => void load(true)}>继续读取成果</button>}
    {preview && <section aria-label="固定插件成果导出">
      <div className="row"><h2 ref={previewHeading} tabIndex={-1}>{preview.object.title} 第{preview.object.revision}版</h2>
        <button disabled={busy} onClick={() => void act(async () => {
          const request = generation.current;
          await desktop.copy(preview.content);
          if (request === generation.current) setNotice("已复制此版本的导出内容。");
        })}>复制导出内容</button></div>
      <pre className="plugin-result-content">{preview.content}</pre>
    </section>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
