import type { NotificationAudio } from "../shared/notification-sound.ts";

let stopPrevious: (() => void) | undefined;

export async function playNotificationAudio({ bytes, mime, volume }: NotificationAudio) {
  stopPrevious?.();
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const audio = new Audio(url);
  const stop = () => {
    audio.pause();
    URL.revokeObjectURL(url);
    if (stopPrevious === stop) stopPrevious = undefined;
  };
  stopPrevious = stop;
  audio.volume = volume / 100;
  audio.addEventListener("ended", stop, { once: true });
  audio.addEventListener("error", stop, { once: true });
  try {
    await audio.play();
  } catch (error) {
    stop();
    throw error;
  }
}
