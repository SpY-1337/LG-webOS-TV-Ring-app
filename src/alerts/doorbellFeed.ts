/**
 * Where the app's doorbell bar gets its presses: from the alerts service (the TV's one dings/active
 * poller) through its `watch` subscription, and from the page's own DingPoller only while the
 * service can't be reached. One poller per TV: the page polls only on that fallback.
 *
 * The service is told whether the page is visible (start/stop): visible, a press comes here for the
 * in-app bar; hidden or closed, the service shows the TV notification instead. Same interface as
 * DingPoller (start = visible, stop = hidden), plus close() when the doorbell watcher goes away.
 */
import { PING_MS } from './alertsClient';
import type { AlertEvent, AlertsFeedApi } from './alertsClient';
import type { DingPoller, DoorbellEvent } from '../ring/dings';

/** Same as src/ring/dings.ts and the service. */
const REMEMBER = 50;
/** No answer to `watch` within this (a cold start takes ~5.4 s): the page polls itself meanwhile. */
export const WATCH_MS = PING_MS;
/** The subscription dropped (say the service restarted): subscribe again after this. */
export const RESUBSCRIBE_MS = 2000;
/** While on the fallback, try the service again this often. */
export const RETRY_MS = 30000;

type Fallback = Pick<DingPoller, 'start' | 'stop' | 'onDoorbell'>;

export interface DoorbellFeedOptions {
  /** Schedules `fn`; returns a cancel function. Injected in tests. */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

const defaultTimer = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

export class DoorbellFeed {
  private listeners: Array<(d: DoorbellEvent) => void> = [];
  private seen: string[] = [];
  private visible = false;
  /** Subscribed, connecting, or not (idle). */
  private state: 'idle' | 'connecting' | 'ready' = 'idle';
  /** The page polls itself (the service is not reachable). */
  private onFallback = false;
  /** Off the TV: there is no service at all, never try again. */
  private noService = false;
  private cancelSub: (() => void) | null = null;
  private cancelTimer: (() => void) | null = null;
  /** The visibility the service was last told (on subscribe or by setVisible). */
  private told: boolean | null = null;
  private setTimer: (fn: () => void, ms: number) => () => void;

  constructor(
    private api: Pick<AlertsFeedApi, 'watch' | 'setVisible'>,
    private fallback: Fallback,
    options: DoorbellFeedOptions = {},
  ) {
    this.setTimer = options.setTimer || defaultTimer;
    fallback.onDoorbell((d) => this.emit({ ...d, kind: 'ding' }));
  }

  onDoorbell(cb: (d: DoorbellEvent) => void): () => void {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== cb);
    };
  }

  /** The app is visible. */
  start(): void {
    this.visible = true;
    this.apply();
  }

  /** The app is hidden. */
  stop(): void {
    this.visible = false;
    this.apply();
  }

  /** The doorbell watcher went away (logged out, a fresh stack): end the subscription. */
  close(): void {
    this.visible = false;
    this.fallback.stop();
    this.onFallback = false;
    this.endSub();
    this.clearTimer();
    this.state = 'idle';
  }

  /** Whether presses come from the service now (tests, diagnostics). */
  get source(): 'service' | 'page' | 'none' {
    if (this.state === 'ready') return 'service';
    return this.onFallback ? 'page' : 'none';
  }

  private apply(): void {
    if (this.onFallback && this.visible) this.fallback.start();
    else this.fallback.stop();
    if (this.noService) return;
    if (this.state === 'idle') {
      if (this.visible) this.connect();
      return;
    }
    if (this.state === 'ready') this.tell();
  }

  private tell(): void {
    if (this.told === this.visible) return;
    this.told = this.visible;
    this.api.setVisible(this.visible).catch(() => {
      // Not told: tell it again on the next change (the subscription ending also means hidden).
      this.told = null;
    });
  }

  private connect(): void {
    this.endSub();
    this.clearTimer();
    this.state = 'connecting';
    this.told = this.visible;
    let answered = false;
    this.cancelTimer = this.setTimer(() => {
      this.cancelTimer = null;
      if (!answered) this.failed('TIMEOUT');
    }, WATCH_MS);
    this.cancelSub = this.api.watch(this.visible, {
      onReady: () => {
        answered = true;
        this.clearTimer();
        this.state = 'ready';
        this.onFallback = false;
        this.fallback.stop();
        this.tell(); // in case it changed while connecting
      },
      onEvent: (e: AlertEvent) => {
        if (e.kind === 'ding') this.emit({ dingId: e.dingId, cameraId: e.cameraId, cameraName: e.cameraName, kind: 'ding' });
      },
      onEnd: (code: string) => {
        answered = true;
        const wasReady = this.state === 'ready';
        this.cancelSub = null;
        if (code === 'NO_LUNA') {
          this.noService = true;
          this.failed(code);
          return;
        }
        if (wasReady) {
          // Dropped: subscribe again shortly; the page polls itself only if that fails too.
          this.state = 'idle';
          this.clearTimer();
          this.cancelTimer = this.setTimer(() => {
            this.cancelTimer = null;
            this.connect();
          }, RESUBSCRIBE_MS);
          return;
        }
        this.failed(code);
      },
    });
  }

  /** The service could not be reached: the page polls itself, and tries the service again later. */
  private failed(_code: string): void {
    this.endSub();
    this.clearTimer();
    this.state = 'idle';
    this.onFallback = true;
    if (this.visible) this.fallback.start();
    if (this.noService) return;
    this.cancelTimer = this.setTimer(() => {
      this.cancelTimer = null;
      if (this.state === 'idle') this.connect();
    }, RETRY_MS);
  }

  private endSub(): void {
    const c = this.cancelSub;
    this.cancelSub = null;
    if (c) c();
  }

  private clearTimer(): void {
    if (this.cancelTimer) this.cancelTimer();
    this.cancelTimer = null;
  }

  private emit(d: DoorbellEvent): void {
    if (this.seen.indexOf(d.dingId) >= 0) return;
    this.seen.push(d.dingId);
    if (this.seen.length > REMEMBER) this.seen.shift();
    this.listeners.slice().forEach((l) => l(d));
  }
}
