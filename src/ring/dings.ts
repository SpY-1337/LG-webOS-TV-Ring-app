import type { RingClient } from './client';
import { LoggedOutError, RateLimitedError } from './types';

export const DINGS_URL = 'https://api.ring.com/clients_api/dings/active';
const REMEMBER = 50;

export interface DoorbellEvent {
  dingId: string;
  cameraId: number;
  cameraName: string;
  /** From the alerts service's feed: 'ding' or 'motion'. The page's own poller reports dings only. */
  kind?: 'ding' | 'motion';
}

export interface DingPollerOptions {
  intervalMs?: number;
  errorBackoffMs?: number;
  rateLimitBackoffMs?: number;
  /** Schedules `fn`; returns a cancel function. Injected in tests. */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

const defaultTimer = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

/** Watches Ring's active dings and reports each doorbell press once. Motion is ignored. */
export class DingPoller {
  private intervalMs: number;
  private errorBackoffMs: number;
  private rateLimitBackoffMs: number;
  private setTimer: (fn: () => void, ms: number) => () => void;
  private listeners: Array<(d: DoorbellEvent) => void> = [];
  private seen: string[] = [];
  private cancel: (() => void) | null = null;
  private running = false;
  /** Bumped by stop(); a poll that started earlier drops its answer. */
  private epoch = 0;

  constructor(private client: Pick<RingClient, 'request'>, options: DingPollerOptions = {}) {
    this.intervalMs = options.intervalMs === undefined ? 4000 : options.intervalMs;
    this.errorBackoffMs = options.errorBackoffMs === undefined ? 15_000 : options.errorBackoffMs;
    this.rateLimitBackoffMs = options.rateLimitBackoffMs === undefined ? 60_000 : options.rateLimitBackoffMs;
    this.setTimer = options.setTimer || defaultTimer;
  }

  onDoorbell(cb: (d: DoorbellEvent) => void): () => void {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== cb);
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.poll();
  }

  stop(): void {
    this.running = false;
    this.epoch++;
    if (this.cancel) this.cancel();
    this.cancel = null;
  }

  private async poll(): Promise<void> {
    const mine = this.epoch;
    let next = this.intervalMs;
    try {
      const res = await this.client.request<unknown>(DINGS_URL);
      if (mine !== this.epoch) return;
      this.handle(res);
    } catch (e) {
      if (mine !== this.epoch) return;
      if (e instanceof LoggedOutError) {
        this.running = false; // the app returns to Login; nothing more to poll
        return;
      }
      next = e instanceof RateLimitedError ? this.rateLimitBackoffMs : this.errorBackoffMs;
    }
    if (mine !== this.epoch || !this.running) return;
    this.cancel = this.setTimer(() => {
      this.cancel = null;
      this.poll();
    }, next);
  }

  private handle(res: unknown): void {
    if (!Array.isArray(res)) return;
    for (const d of res) {
      if (!d || d.kind !== 'ding') continue;
      const id = String(d.id_str || d.id);
      if (this.seen.indexOf(id) >= 0) continue;
      this.seen.push(id);
      if (this.seen.length > REMEMBER) this.seen.shift();
      const event: DoorbellEvent = { dingId: id, cameraId: Number(d.doorbot_id), cameraName: String(d.doorbot_description || '') };
      this.listeners.slice().forEach((l) => l(event));
    }
  }
}
