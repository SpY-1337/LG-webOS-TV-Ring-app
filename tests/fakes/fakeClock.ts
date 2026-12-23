/**
 * A manual clock for code that takes injected `now` / `sleep` / `setTimer`. Nothing fires
 * until the test advances time; between timers all pending promise work is flushed.
 */
export interface FakeClock {
  now(): number;
  sleep(ms: number): Promise<void>;
  setTimer(fn: () => void, ms: number): () => void;
  /** Lets every pending promise chain run, without moving time. */
  flush(): Promise<void>;
  /** Moves time forward by `ms`, firing due timers in order. */
  advance(ms: number): Promise<void>;
  /** Fires timers in order until `pred()` is true; throws if it is still false after `maxMs`. */
  runUntil(pred: () => boolean, maxMs: number): Promise<void>;
  /** Every duration passed to sleep(), in call order. */
  sleeps: number[];
  /** Number of timers not yet fired or cancelled. */
  pending(): number;
}

export function makeFakeClock(start = 1_700_000_000_000): FakeClock {
  let t = start;
  let seq = 0;
  let timers: Array<{ at: number; seq: number; fn: () => void }> = [];
  const sleeps: number[] = [];

  function setTimer(fn: () => void, ms: number): () => void {
    const timer = { at: t + Math.max(0, ms), seq: seq++, fn };
    timers.push(timer);
    return () => {
      timers = timers.filter((x) => x !== timer);
    };
  }

  async function flush() {
    // setImmediate runs after every queued microtask, so each round drains pending promise work.
    const tick: (cb: () => void) => void = (globalThis as any).setImmediate;
    for (let i = 0; i < 10; i++) await new Promise<void>((r) => tick(r));
  }

  function next(limit: number) {
    timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
    const n = timers[0];
    return n && n.at <= limit ? n : null;
  }

  async function fire(n: { at: number; fn: () => void }) {
    timers = timers.filter((x) => x !== n);
    t = n.at;
    n.fn();
    await flush();
  }

  return {
    now: () => t,
    sleep(ms: number) {
      sleeps.push(ms);
      return new Promise<void>((r) => setTimer(r, ms));
    },
    setTimer,
    flush,
    async advance(ms: number) {
      const end = t + ms;
      await flush();
      for (let n = next(end); n; n = next(end)) await fire(n);
      t = end;
      await flush();
    },
    async runUntil(pred: () => boolean, maxMs: number) {
      const end = t + maxMs;
      await flush();
      while (!pred()) {
        const n = next(end);
        if (!n) throw new Error('runUntil: condition still false after ' + maxMs + ' ms');
        await fire(n);
      }
    },
    sleeps,
    pending: () => timers.length,
  };
}
