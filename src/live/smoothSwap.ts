/**
 * When multi-view hands its "smooth" slot (the TV's one hardware decoder on webOS 22+, or the one
 * live tile on webOS 5) to the highlighted tile. Only the timing lives here; the swap itself is
 * the caller's `run`.
 *
 * - The highlight has to rest on a tile for SWAP_REST_MS; moving on before then cancels it.
 * - Swaps start at least SWAP_GAP_MS apart, and never while one is still running. A tile rested on
 *   meanwhile is queued (one at a time: the latest highlighted tile wins, and moving the highlight
 *   off it drops it).
 * - cancel() (leaving the screen) drops everything; a running swap sees `alive()` turn false.
 */

export const SWAP_REST_MS = 2000;
export const SWAP_GAP_MS = 5000;
/** The target's first frame not seen by then: the swap carries on (the old tile starts) anyway. */
export const SWAP_FIRST_FRAME_MS = 10_000;
export const MSG_MAKING_SMOOTH = 'Making this camera smooth…';

export interface SwapRun {
  /** False once the swap was cancelled: do nothing more (no session starts, no state). */
  alive(): boolean;
  /** Runs `cb` if the swap is cancelled (e.g. to drop listeners at once). */
  onCancel(cb: () => void): void;
}

export interface SwapSchedulerOptions {
  /** Should the highlight on this tile still make it the smooth one (false: it already is, or it cannot play)? */
  wants(id: number): boolean;
  /** The swap; resolves when it is over (the old tile has been started again). */
  run(id: number, run: SwapRun): Promise<void>;
  /** One-shot timer; returns a function that cancels it. */
  setTimer?: (fn: () => void, ms: number) => () => void;
}

const defaultTimer = (fn: () => void, ms: number) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

export class SwapScheduler {
  private opts: SwapSchedulerOptions;
  private setTimer: (fn: () => void, ms: number) => () => void;
  private cancelRest: (() => void) | null = null;
  private queued: number | null = null;
  private busy = false;
  /** False for SWAP_GAP_MS after a swap starts. */
  private gapOver = true;
  private cancelGap: (() => void) | null = null;
  private gen = 0;
  private cancels: Array<() => void> = [];

  constructor(opts: SwapSchedulerOptions) {
    this.opts = opts;
    this.setTimer = opts.setTimer || defaultTimer;
  }

  /** A swap is running. */
  get swapping(): boolean {
    return this.busy;
  }

  /** The highlight moved to tile `id` (null: off the tiles, or the screen is not on top). */
  highlight(id: number | null): void {
    if (this.cancelRest) this.cancelRest();
    this.cancelRest = null;
    this.queued = null;
    if (id === null) return;
    this.cancelRest = this.setTimer(() => {
      this.cancelRest = null;
      if (!this.opts.wants(id)) return;
      this.queued = id;
      this.pump();
    }, SWAP_REST_MS);
  }

  /** Leaving: no swap waits, runs on or starts any more. */
  cancel(): void {
    this.gen++;
    if (this.cancelRest) this.cancelRest();
    this.cancelRest = null;
    this.queued = null;
    this.busy = false;
    // The gap belongs to the swap just dropped: coming back must not wait for it.
    if (this.cancelGap) this.cancelGap();
    this.cancelGap = null;
    this.gapOver = true;
    const cbs = this.cancels;
    this.cancels = [];
    cbs.forEach((cb) => {
      try {
        cb();
      } catch (e) {
        // one failing clean-up must not stop the others
      }
    });
  }

  private pump(): void {
    if (this.busy || !this.gapOver || this.queued === null) return;
    const id = this.queued;
    this.queued = null;
    if (!this.opts.wants(id)) return;
    this.busy = true;
    this.gapOver = false;
    if (this.cancelGap) this.cancelGap();
    this.cancelGap = this.setTimer(() => {
      this.cancelGap = null;
      this.gapOver = true;
      this.pump();
    }, SWAP_GAP_MS);
    const gen = this.gen;
    const cancels: Array<() => void> = (this.cancels = []);
    const alive = () => gen === this.gen;
    let done: Promise<void>;
    try {
      done = Promise.resolve(this.opts.run(id, { alive, onCancel: (cb) => { if (alive()) cancels.push(cb); } }));
    } catch (e) {
      done = Promise.resolve();
    }
    done
      .catch(() => {})
      .then(() => {
        if (!alive()) return;
        this.busy = false;
        this.cancels = [];
        this.pump();
      });
  }
}

/**
 * A decoder name from the stats that is the TV's hardware decoder (not a software fallback). Only
 * a positive match counts: "unknown" or an empty value says nothing about who holds it.
 */
export function isHardwareDecoder(name: string | null | undefined): boolean {
  return !!name && /webos/i.test(name) && !/fallback|ffmpeg|libvpx|dav1d|libaom|openh264/i.test(name);
}
