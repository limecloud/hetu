import { ScreenplayText } from "@hetu/workbench-ui";
import React, { useRef, useState } from "react";
import { desktop } from "./bridge.ts";

type MediaRef = { media_id: string; revision: number; sha256: string };
type ScriptSource = { content: string; next_offset: number | null };

export function VideoScriptSource({ mediaRef }: { mediaRef: MediaRef }) {
  const [source, setSource] = useState<ScriptSource>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef(false);
  const summary = useRef<HTMLElement>(null);

  async function read(offset: number, trigger?: HTMLButtonElement) {
    if (pending.current) return;
    pending.current = true;
    setLoading(true);
    try {
      const page: ScriptSource = await desktop.video("script_scene", { media_ref: mediaRef, offset });
      if (trigger && document.activeElement === trigger && page.next_offset === null) {
        summary.current?.focus({ preventScroll: true });
      }
      setError("");
      setSource(previous => ({
        content: (previous?.content ?? "") + page.content,
        next_offset: page.next_offset,
      }));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "无法读取本版的剧本出处。");
    } finally {
      pending.current = false;
      setLoading(false);
    }
  }

  return <details className="task-clip-range" onToggle={event => {
    if (event.currentTarget.open && !source && !error) void read(0);
  }}>
    <summary ref={summary}>剧本出处</summary>
    {source && <ScreenplayText text={source.content} title="" aria-label="固定场次原文"/>}
    {loading && <p role="status">正在读取场次…</p>}
    {error && !loading && <p role="alert">{error}</p>}
    {(error || source?.next_offset != null) && <button type="button" aria-disabled={loading}
      onClick={event => void read(source?.next_offset ?? 0, event.currentTarget)}>
      {error ? "重试读取场次" : "继续阅读场次"}
    </button>}
  </details>;
}
