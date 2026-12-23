import { isLegacy } from '../platform/flavor';
import type { RingClient } from './client';

/** Latest stored snapshot (no `extras=force`, so the camera is not woken). The older clients_api image endpoint 404s for most cameras. */
export const SNAPSHOT_URL = 'https://app-snaps.ring.com/snapshots/next/';
const SNAPSHOT_QUERY = '?after-ms=0';

/**
 * A camera's snapshot URL: its latest stored picture, or with `force` (`extras=force`) a fresh one
 * the camera is asked to make (about every 10 s on Kitchen; the doorbell bar app only).
 */
export function snapshotUrl(cameraId: number, force = false): string {
  return SNAPSHOT_URL + cameraId + SNAPSHOT_QUERY + (force ? '&extras=force' : '');
}
/**
 * A snapshot request not answered by then is aborted and counts as failed, so it cannot hold up
 * the cameras after it (or leave a hung connection behind). It is asked again at the next tick.
 */
export const SNAPSHOT_TIMEOUT_MS = 15_000;

/** Rejects after `ms` (calling `onTimeout` first); a later answer is ignored. */
function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => {
      onTimeout();
      reject(new Error('snapshot timed out'));
    }, ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

/**
 * How often a camera's snapshot is asked for again: the Dashboard cards and the legacy
 * multi-view still tiles both use this one rate. Change it here to make stills faster or slower.
 */
export const SNAPSHOT_REFRESH_MS = 60_000;
/**
 * A refresh this much earlier than a full interval still counts as due, so a timer tick that lands
 * a few ms early (on Date.now) does not skip a whole interval.
 */
const DUE_SLACK_MS = 1000;
/** A replaced picture still on screen is looked at again after this long (once). */
const SWEEP_RETRY_MS = 2000;

/**
 * Legacy build (webOS 5): a snapshot request that never answers is not aborted, and the camera is
 * not asked again while it still hangs, for at most this long (then one more request may go).
 */
export const HUNG_RETRY_MS = 5 * 60_000;


/** Some <img> in the page shows this object URL (no DOM: nothing does). */
function shownInPage(url: string): boolean {
  if (typeof document === 'undefined' || !document.querySelector) return false;
  try {
    return !!document.querySelector('img[src="' + url + '"]');
  } catch (e) {
    return false;
  }
}

export interface SnapshotOptions {
  refreshMs?: number;
  now?: () => number;
}

/** Latest snapshot per camera as object URLs, refreshed at most once per `refreshMs`. */
export class SnapshotCache {
  private urls: { [id: number]: string } = {};
  private failed: { [id: number]: boolean } = {};
  private fetchedAt: { [id: number]: number } = {};
  /** When the image now cached was fetched (set on success only; fetchedAt is also stamped for failed attempts). */
  private imageAt: { [id: number]: number } = {};
  private listeners: Array<() => void> = [];
  /** Requests not settled yet, by camera: when each was sent. */
  private inFlight: { [id: number]: number } = {};
  /** Replaced object URLs not yet revoked because an <img> still showed them. */
  private retired: string[] = [];
  private sweepTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshMs: number;
  private now: () => number;

  constructor(private client: Pick<RingClient, 'request'>, options: SnapshotOptions = {}) {
    this.refreshMs = options.refreshMs === undefined ? SNAPSHOT_REFRESH_MS : options.refreshMs;
    this.now = options.now || Date.now;
  }

  get(cameraId: number): string | null {
    return this.urls[cameraId] || null;
  }

  /** When the cached image was fetched, or null when there is none. */
  fetchedTime(cameraId: number): number | null {
    return this.urls[cameraId] && this.imageAt[cameraId] !== undefined ? this.imageAt[cameraId] : null;
  }

  /**
   * When this camera is next due for a fetch (its last attempt, success or failure, plus the refresh
   * interval less the tick slack), or null before its first attempt.
   */
  nextRefreshAt(cameraId: number): number | null {
    const last = this.fetchedAt[cameraId];
    return last === undefined ? null : last + this.refreshMs - Math.min(DUE_SLACK_MS, this.refreshMs / 2);
  }

  /** The last fetch for this camera failed. */
  hasFailed(cameraId: number): boolean {
    return !!this.failed[cameraId];
  }

  subscribe(cb: () => void): () => void {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== cb);
    };
  }

  async refresh(cameraIds: number[]): Promise<void> {
    this.sweep(false);
    // Decide who is due, and stamp them, before the first await: fetching is sequential, so
    // stamping per turn would make later cameras look too fresh at the next tick and skip a pass.
    const start = this.now();
    const legacy = isLegacy();
    const due = cameraIds.filter((id) => {
      const last = this.fetchedAt[id];
      // Legacy: never a second request while the last one still hangs (see HUNG_RETRY_MS).
      const sent = this.inFlight[id];
      if (legacy && sent !== undefined && start - sent < HUNG_RETRY_MS) return false;
      return last === undefined || start - last >= this.refreshMs - Math.min(DUE_SLACK_MS, this.refreshMs / 2);
    });
    // A failure also waits a full interval (no hammering).
    for (const id of due) this.fetchedAt[id] = start;
    for (let i = 0; i < due.length; i++) {
      const id = due[i];
      try {
        // AbortController exists on Chromium 68 (AbortSignal.timeout does not). Not on the legacy
        // build: on webOS 5 the renderer crashed during live video right as a hung snapshot
        // request was aborted (Task 27 soaks); there a hung request is left to end by itself.
        const ctrl = !legacy && typeof AbortController === 'function' ? new AbortController() : null;
        const sentAt = this.now();
        this.inFlight[id] = sentAt;
        const req = this.client.request<Blob>(snapshotUrl(id), {
          raw: true,
          accept: 'image/jpeg',
          signal: ctrl ? ctrl.signal : undefined,
        });
        const settled = () => { if (this.inFlight[id] === sentAt) delete this.inFlight[id]; };
        req.then(settled, settled);
        const blob = await withTimeout(req, SNAPSHOT_TIMEOUT_MS, () => { if (ctrl) ctrl.abort(); });
        const old = this.urls[id];
        this.failed[id] = false;
        this.urls[id] = URL.createObjectURL(blob);
        this.imageAt[id] = this.now();
        this.notify();
        // Released only once no <img> shows it any more: the screens re-render with the new URL
        // just after notify(), and a covered screen keeps the old one until it is on top again.
        if (old) this.retire(old);
      } catch (e) {
        // keep the last image; a camera with none yet tells its card why
        const first = !this.failed[id] && !this.urls[id];
        this.failed[id] = true;
        if (first) this.notify();
      }
    }
  }

  private retire(url: string): void {
    this.retired.push(url);
    this.sweep();
  }

  /**
   * Revokes the retired URLs nothing shows. Right after a replacement, anything left is looked at
   * once more a little later (the screen re-renders meanwhile); after that only at the next refresh
   * (a covered screen lets go of its pictures when it is on top again and refreshes).
   */
  private sweep(retryLater = true): void {
    if (!this.retired.length) return;
    this.retired = this.retired.filter((u) => {
      if (shownInPage(u)) return true;
      URL.revokeObjectURL(u);
      return false;
    });
    if (retryLater && this.retired.length && this.sweepTimer === null && typeof document !== 'undefined') {
      this.sweepTimer = setTimeout(() => {
        this.sweepTimer = null;
        this.sweep(false);
      }, SWEEP_RETRY_MS);
    }
  }

  private notify(): void {
    const ls = this.listeners.slice();
    for (const cb of ls) {
      try {
        cb();
      } catch (e) {
        // a listener's failure must not break the others
      }
    }
  }
}
