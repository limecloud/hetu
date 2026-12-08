import {createFile, MP4BoxBuffer, type Movie} from "mp4box";

export const MEDIA_CHUNK = 512 * 1024;
const INDEX_BUDGET = 16 * MEDIA_CHUNK;
const PLAY_AHEAD_SECONDS = 2;
const KEEP_BEHIND_SECONDS = 15;

type ReadRange = (offset: number, length: number) => Promise<ArrayBuffer>;
type Fragment = {id: number; bytes: ArrayBuffer};

function update(buffer: SourceBuffer, write: () => void, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const listeners = new AbortController();
    const finish = (error?: unknown) => {
      listeners.abort();
      signal.removeEventListener("abort", cancelled);
      if (error) reject(error);
      else resolve();
    };
    const cancelled = () => finish(signal.reason);
    signal.addEventListener("abort", cancelled, {once: true});
    buffer.addEventListener("updateend", () => finish(), {signal: listeners.signal});
    buffer.addEventListener("error", () => finish(new Error("无法解码视频分块。")), {signal: listeners.signal});
    buffer.addEventListener("abort", () => finish(new Error("视频分块已中止。")), {signal: listeners.signal});
    try {
      write();
    } catch (error) {
      finish(error);
    }
  });
}

function bufferedUntil(player: HTMLMediaElement, position: number) {
  for (let index = 0; index < player.buffered.length; index++) {
    if (player.buffered.start(index) <= position + 0.015 && player.buffered.end(index) > position)
      return player.buffered.end(index);
  }
  return position;
}

/** 只重封装待播放的原片样本，读取仍走受管素材句柄。 */
export async function openMp4Preview(size: number, read: ReadRange, signal: AbortSignal) {
  const file = createFile();
  let movie: Movie | undefined;
  let offset = 0;
  let parseError = false;
  file.onError = () => { parseError = true; };
  file.onReady = (value) => { movie = value; };
  const append = (bytes: ArrayBuffer, start: number) => file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(bytes, start));
  for (let budget = INDEX_BUDGET; !movie && !parseError && budget > 0 && offset < size;) {
    const length = Math.min(MEDIA_CHUNK, size - offset, budget);
    const bytes = await read(offset, length);
    signal.throwIfAborted();
    try {
      const next = append(bytes, offset);
      if (next <= offset) return undefined;
      offset = next;
    } catch {
      return undefined;
    }
    budget -= length;
  }
  // 多轨选择、已有分片等文件由浏览器的原生文件预览处理。
  if (!movie || movie.isFragmented || movie.videoTracks.length !== 1 ||
      movie.audioTracks.length > 1 || movie.tracks.length !== 1 + movie.audioTracks.length)
    return undefined;
  const duration = movie.duration / movie.timescale;
  if (!Number.isFinite(duration) || duration <= 0) return undefined;
  const tracks = movie.tracks.map(track => ({id: track.id,
    mime: `${track.type}/mp4; codecs="${track.codec}"`}));
  if (tracks.some(track => !MediaSource.isTypeSupported(track.mime))) return undefined;

  const source = new MediaSource();
  const url = URL.createObjectURL(source);
  let detach: (() => void) | undefined;
  const dispose = () => {
    detach?.();
    URL.revokeObjectURL(url);
  };
  const attachPlayer = (player: HTMLMediaElement, onError: () => void) => {
    const controller = new AbortController();
    const {signal: attached} = controller;
    const buffers = new Map<number, SourceBuffer>();
    const fragments: Fragment[] = [];
    const ended = new Set<number>();
    let pendingSeek: number | undefined = 0;
    let reading = false;
    let exhausted = false;
    let initialized = false;

    const fail = () => {
      if (!attached.aborted && !signal.aborted) onError();
      controller.abort();
    };
    const writeFragments = async () => {
      for (const {id, bytes} of fragments.splice(0)) {
        const buffer = buffers.get(id)!;
        await update(buffer, () => buffer.appendBuffer(bytes), attached);
      }
    };
    const trim = async (position: number) => {
      for (const buffer of buffers.values()) {
        const start = buffer.buffered.length ? buffer.buffered.start(0) : position;
        const cutoff = position - KEEP_BEHIND_SECONDS;
        if (start < cutoff - PLAY_AHEAD_SECONDS)
          await update(buffer, () => buffer.remove(0, cutoff), attached);
      }
    };
    const fill = async () => {
      if (reading || !initialized || attached.aborted || signal.aborted || source.readyState === "closed") return;
      reading = true;
      try {
        await trim(player.currentTime);
        while (!attached.aborted && !signal.aborted) {
          if (pendingSeek !== undefined) {
            fragments.length = 0;
            ended.clear();
            offset = file.seek(pendingSeek, true).offset;
            pendingSeek = undefined;
            exhausted = false;
            file.start();
            await writeFragments();
          }
          const position = player.currentTime;
          if (exhausted || bufferedUntil(player, position) >= position + PLAY_AHEAD_SECONDS) break;
          const length = Math.min(MEDIA_CHUNK, size - offset);
          if (!Number.isSafeInteger(offset) || offset < 0 || length <= 0) throw new Error("视频分块范围无效。");
          const start = offset;
          const bytes = await read(start, length);
          attached.throwIfAborted();
          signal.throwIfAborted();
          if (pendingSeek !== undefined) continue;
          offset = append(bytes, start);
          if (parseError || offset === start) throw new Error("无法读取视频分块索引。");
          await writeFragments();
          exhausted = ended.size === tracks.length;
          if (exhausted && source.readyState === "open") source.endOfStream();
        }
      } catch {
        fail();
      } finally {
        reading = false;
      }
    };
    const seek = () => {
      pendingSeek = player.currentTime;
      void fill();
    };
    const initialize = async () => {
      try {
        file.onSegment = (id, _track, bytes, nextSample, last) => {
          fragments.push({id, bytes});
          file.releaseUsedSamples(id, nextSample);
          if (last) ended.add(id);
        };
        for (const track of tracks) {
          buffers.set(track.id, source.addSourceBuffer(track.mime));
          file.setSegmentOptions(track.id, track.id, {nbSamples: 24, nbSamplesPerFragment: 24, rapAlignement: false});
        }
        for (const segment of file.initializeSegmentation("per-track"))
          fragments.push({id: segment.id, bytes: segment.buffer});
        await writeFragments();
        source.duration = duration;
        initialized = true;
        void fill();
      } catch {
        fail();
      }
    };
    if (source.readyState === "open") void initialize();
    else source.addEventListener("sourceopen", initialize, {once: true, signal: attached});
    for (const event of ["timeupdate", "play", "waiting"]) player.addEventListener(event, fill, {signal: attached});
    player.addEventListener("seeking", seek, {signal: attached});
    detach = () => {
      controller.abort();
      file.stop();
    };
    return detach;
  };
  return {url, attachPlayer, dispose};
}
