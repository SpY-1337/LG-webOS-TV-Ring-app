import { getJSON, setJSON } from '../platform/storage';

/** Whether this TV can play several live <video> elements at once (webOS 23: yes; webOS 5: no). */
export const MULTI_VIDEO_KEY = 'ring.caps.multiVideo';

const POLL_MS = 100;
const EVENTS = ['loadeddata', 'canplay', 'playing'];

/** The remembered answer, or null when this TV was never probed. */
export function canPlayManyVideos(): boolean | null {
  const v = getJSON<unknown>(MULTI_VIDEO_KEY);
  return typeof v === 'boolean' ? v : null;
}

/**
 * Watches a second live <video> (already given its stream and play()ed): true when it has a
 * picture (readyState >= 2) within `timeoutMs`. The answer is remembered, unless `cancelled()`
 * says the probe was abandoned (the screen closed), in which case it resolves false and stores
 * nothing.
 */
export function recordProbe(videoEl: HTMLVideoElement, timeoutMs = 3000, cancelled: () => boolean = () => false): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let done = false;
    let poll: ReturnType<typeof setInterval> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      if (poll !== null) clearInterval(poll);
      if (timer !== null) clearTimeout(timer);
      EVENTS.forEach((t) => videoEl.removeEventListener(t, check));
      if (cancelled()) return resolve(false);
      setJSON(MULTI_VIDEO_KEY, ok);
      resolve(ok);
    };
    function check() {
      if (cancelled()) finish(false);
      else if (videoEl.readyState >= 2) finish(true);
    }
    EVENTS.forEach((t) => videoEl.addEventListener(t, check));
    poll = setInterval(check, POLL_MS);
    timer = setTimeout(() => finish(false), timeoutMs);
    check();
  });
}
