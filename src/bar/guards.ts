/**
 * The doorbell bar app's guards. Both fail closed.
 *
 * - Pictures: only for the camera the bar was (last) launched with, except explicitly blocked
 *   cameras. With no camera set, nothing is allowed.
 * - Never video: a <video> in this overlay takes the TV's one main video scaler (and decoders)
 *   from the app underneath (live-bar spike; the owner saw Prime stop until Play was pressed).
 */
import { snapshotUrl } from '../ring/snapshots';

export interface StillGuard {
  /** The camera the bar now shows (a launch or relaunch); a blocked or malformed id allows nothing. */
  set(cameraId: number | null): void;
  current(): number | null;
  allows(cameraId: unknown): boolean;
  /** Only that camera's two snapshot URLs (newest, and extras=force). */
  allowsUrl(url: string): boolean;
}

export function createStillGuard(blockedCameraIds: readonly number[] = []): StillGuard {
  const usable = (v: unknown): v is number =>
    typeof v === 'number' && isFinite(v) && v > 0 && Math.floor(v) === v && blockedCameraIds.indexOf(v) < 0;
  let id: number | null = null;
  return {
    set(cameraId) {
      id = usable(cameraId) ? cameraId : null;
    },
    current: () => id,
    allows(cameraId) {
      return id !== null && usable(cameraId) && cameraId === id;
    },
    allowsUrl(url) {
      if (id === null || typeof url !== 'string') return false;
      return url === snapshotUrl(id) || url === snapshotUrl(id, true);
    },
  };
}

/** Every fetch of the page goes through the guard: anything else is refused before it is sent. */
export function guardFetch(win: { fetch: typeof fetch }, guard: StillGuard): void {
  const real = win.fetch;
  if (typeof real !== 'function') return;
  win.fetch = function guardedFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const url = typeof input === 'string' ? input : input && (input as Request).url !== undefined ? (input as Request).url : String(input);
    if (!guard.allowsUrl(url)) return Promise.reject(new Error('doorbell bar: request refused'));
    return real.call(win, input, init);
  } as typeof fetch;
}

const isMedia = (tag: unknown) => {
  const t = String(tag).toLowerCase();
  const local = t.indexOf(':') >= 0 ? t.slice(t.indexOf(':') + 1) : t;
  return local === 'video' || local === 'audio';
};
const NO_VIDEO = 'the doorbell bar never plays video';

/**
 * Creating a <video> or <audio> element in this page throws, through createElement and
 * createElementNS alike (Preact 11 makes every element with createElementNS).
 */
export function forbidMedia(doc: Document): void {
  const real = doc.createElement;
  const realNS = doc.createElementNS;
  doc.createElement = function createElement(tag: string, options?: ElementCreationOptions) {
    if (isMedia(tag)) throw new Error(NO_VIDEO);
    return real.call(doc, tag, options);
  } as typeof doc.createElement;
  doc.createElementNS = function createElementNS(ns: string | null, tag: string, options?: ElementCreationOptions) {
    if (isMedia(tag)) throw new Error(NO_VIDEO);
    return realNS.call(doc, ns, tag, options);
  } as typeof doc.createElementNS;
}

/** The only XHR this page may make: a report or the live line to the alerts service's loopback port. */
export const REPORT_URL_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}\/bar\/[0-9a-f]{16,64}\/(live|[a-z]{1,12}\/[a-z-]{1,24})$/;

/**
 * Every XHR of the page goes through this: anything but the bar's own reports to the alerts
 * service is refused before it is opened (the pictures go through guardFetch).
 */
export function guardXhr(win: { XMLHttpRequest?: any }): void {
  const X = win.XMLHttpRequest;
  if (typeof X !== 'function' || !X.prototype) return;
  const realOpen = X.prototype.open;
  X.prototype.open = function guardedOpen(this: XMLHttpRequest, method: string, url: string | URL, ...rest: any[]) {
    if (String(method).toUpperCase() !== 'GET' || !REPORT_URL_RE.test(String(url))) throw new Error('doorbell bar: request refused');
    return realOpen.call(this, method, url, ...rest);
  };
}
