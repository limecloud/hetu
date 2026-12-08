import React, { useEffect, useRef, useState } from "react";
import { desktop, type OpenMediaPreview } from "./bridge.ts";
import type { ImpactMediaRequest } from "../main/management.ts";
import { useMediaCaptions, type CaptionTrack, type CaptionExport } from "./media-captions.tsx";

/** 只接收固定素材身份，原文件路径与Rust句柄不进入renderer。 */
export function MediaPreview({
  asset,
  sha256,
  impact,
  onPosition,
  seekTo,
  interval,
  captionTracks = [],
  exportCaption,
}: {
  onPosition?: (seconds: number) => void;
  seekTo?: {seconds: number};
  interval?: {start: number; end: number};
  captionTracks?: CaptionTrack[];
  exportCaption?: CaptionExport;
} & ({asset: any; sha256: string; impact?: never} | {asset?: never; sha256?: never; impact: ImpactMediaRequest})) {
  const [opened, setOpened] = useState<OpenMediaPreview>(),
    [error, setError] = useState(""),
    [ready, setReady] = useState(false),
    [reload, setReload] = useState(0);
  const element = useRef<HTMLMediaElement | null>(null);
  const captions = useMediaCaptions(asset?.work_ref, captionTracks, element, exportCaption);
  const impactKey = impact && JSON.stringify(impact);
  useEffect(() => {
    const reading = new AbortController();
    let address = "";
    setOpened(undefined);
    setError("");
    setReady(false);
    const assetRef = {asset_id: asset?.asset_id, revision: asset?.revision, sha256: sha256!};
    const input = impact ?? assetRef;
    const opening = desktop.openMediaPreview?.(input, reading.signal) ??
      desktop.media(impact ? "proposal" : "open", input);
    opening
      .then((value) => {
        address = value.url;
        if (!reading.signal.aborted) setOpened(value);
        else void desktop.media("release", { url: address }).catch(() => {});
      })
      .catch((e) => {
        if (!reading.signal.aborted)
          setError(
            "无法预览此素材。" +
              String(e.message).replace(
                /^Error invoking remote method '[^']+': Error:\s*/,
                "",
              ),
          );
      });
    return () => {
      reading.abort();
      const player = element.current;
      if (player) {
        player.pause();
        player.removeAttribute("src");
        player.load();
      }
      if (address)
        void desktop.media("release", { url: address }).catch(() => {});
    };
  }, [asset?.asset_id, asset?.revision, sha256, impactKey, reload]);
  const image = !!asset?.blob.media_type.startsWith("image/"),
    audio = asset?.kind === "music";
  const displayedTitle = asset?.title ?? opened?.title;
  const {range, time_base} = opened ?? {};
  const secondsPerTick = time_base ? time_base.numerator / time_base.denominator : 0;
  const start = range ? range.start_tick * secondsPerTick : interval?.start;
  const end = range ? range.end_tick * secondsPerTick : interval?.end;
  const url = opened?.url;
  useEffect(() => {
    const player = element.current;
    if (player && !error) return opened?.attachPlayer?.(player, failed);
  }, [opened, error]);
  useEffect(() => {
    const player = element.current;
    if (!ready || !seekTo || !player || player.readyState < 1 || !Number.isFinite(player.duration) ||
        seekTo.seconds < 0 || seekTo.seconds >= player.duration) return;
    player.currentTime = seekTo.seconds;
    player.scrollIntoView({block: "nearest"});
    player.focus({preventScroll: true});
  }, [ready, seekTo]);
  function failed() {
    setError("无法预览此素材。文件可能不完整，或当前系统不支持其编码。");
  }
  function loaded(player: HTMLMediaElement) {
    if (start !== undefined && end !== undefined) {
      if (!Number.isFinite(player.duration) || start < 0 || start >= end ||
          start >= player.duration || end > player.duration) {
        setError("媒体时长与登记的播放区间不一致。");
        return;
      }
      player.currentTime = start;
      player.focus();
    }
    setReady(true);
  }
  const playbackEvents = {
    onSeeking: ({currentTarget: player}: React.SyntheticEvent<HTMLMediaElement>) => {
      if (start === undefined || end === undefined) return;
      const bound = Math.max(start, Math.min(end, player.currentTime));
      if (player.currentTime !== bound) player.currentTime = bound;
    },
    onPlay: ({currentTarget: player}: React.SyntheticEvent<HTMLMediaElement>) => {
      if (start !== undefined && end !== undefined && player.currentTime >= end) player.currentTime = start;
    },
    onTimeUpdate: ({currentTarget: player}: React.SyntheticEvent<HTMLMediaElement>) => {
      if (end !== undefined && player.currentTime >= end) {
        player.pause();
        if (player.currentTime > end) player.currentTime = end;
      }
      onPosition?.(player.currentTime);
    },
    onLoadedMetadata: ({currentTarget: player}: React.SyntheticEvent<HTMLMediaElement>) => loaded(player),
  };
  return (
    <section
      className="media-preview"
      aria-label="固定素材预览"
      aria-busy={!ready && !error}
    >
      {!ready && !error && <p role="status">正在载入素材预览……</p>}
      {error ? (
        <div>
          <p role="alert">{error}</p>
          <button onClick={() => setReload((n) => n + 1)}>重新加载预览</button>
        </div>
      ) : (
        url &&
        (image ? (
          <img
            src={url}
            alt={displayedTitle}
            onLoad={() => setReady(true)}
            onError={failed}
          />
        ) : audio ? (
          <audio
            ref={(value) => {
              element.current = value;
            }}
            src={url}
            aria-label={displayedTitle}
            controls
            {...playbackEvents}
            preload="metadata"
            onError={failed}
          />
        ) : (
          <video
            ref={(value) => {
              element.current = value;
            }}
            src={url}
            aria-label={displayedTitle}
            controls
            {...playbackEvents}
            playsInline
            preload="metadata"
            onError={failed}
          >{captions.caption}</video>
        ))
      )}
      {captions.controls}
    </section>
  );
}
