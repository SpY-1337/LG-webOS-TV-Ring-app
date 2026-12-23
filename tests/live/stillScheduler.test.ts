import {
  LEGACY_STILL_EVERY_MS,
  LEGACY_STILL_GAP_MS,
  LEGACY_STILL_MODE,
  LEGACY_STILL_RETRY_MS,
  LEGACY_STILL_QUIET_MS,
  LegacyStillScheduler,
} from '../../src/live/stillScheduler';

/** A snapshot source whose fetches the test answers by hand. */
function source(pictures: { [id: number]: number | null }) {
  const pending: Array<{ id: number; resolve: () => void }> = [];
  const src = {
    fetchedTime: (id: number) => (pictures[id] === undefined ? null : pictures[id]),
    refresh: vi.fn((ids: number[]) => new Promise<void>((resolve) => pending.push({ id: ids[0], resolve }))),
  };
  return { src, pending, pictures };
}

describe('LegacyStillScheduler (webOS 5 Shuffle stills)', () => {
  let t: number;
  const now = () => t;
  /** Lets the answered fetch's promise callbacks run (microtasks only: no real timers). */
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  /** Ticks once a second for `ms`. */
  async function run(s: LegacyStillScheduler, ms: number) {
    for (let i = 0; i < ms / 1000; i++) {
      t += 1000;
      s.tick();
      await flush();
    }
  }
  /** Answers the fetch in flight; the picture is now "fetched" at the current time. */
  async function answer(h: ReturnType<typeof source>) {
    const p = h.pending.shift()!;
    h.pictures[p.id] = t;
    p.resolve();
    await flush();
  }

  beforeEach(() => { t = 1_000_000; });

  it('one fetch in flight at a time, oldest picture first', async () => {
    const h = source({ 1: 500_000, 2: 100_000, 3: null });
    const s = new LegacyStillScheduler(h.src, now, 'scheduled');
    s.setTiles([1, 2, 3]);
    s.tick();
    await flush();
    // no picture at all counts as the oldest
    expect(h.src.refresh.mock.calls.map((c) => c[0])).toEqual([[3]]);
    await run(s, 10_000);
    expect(h.src.refresh).toHaveBeenCalledTimes(1);
  });

  it('waits at least 20 s after a fetch ends before the next starts', async () => {
    const h = source({ 1: null, 2: null });
    const s = new LegacyStillScheduler(h.src, now, 'scheduled');
    s.setTiles([1, 2]);
    s.tick();
    await flush();
    await run(s, 3000);
    await answer(h);
    const ended = t;
    await run(s, LEGACY_STILL_GAP_MS - 1000);
    expect(h.src.refresh).toHaveBeenCalledTimes(1);
    await run(s, 1000);
    expect(h.src.refresh).toHaveBeenCalledTimes(2);
    expect(t - ended).toBeGreaterThanOrEqual(LEGACY_STILL_GAP_MS);
  });

  it('nothing for 20 s after the main camera changes, nor while it is still connecting', async () => {
    const h = source({ 1: null });
    const s = new LegacyStillScheduler(h.src, now, 'scheduled');
    s.setTiles([1]);
    s.mainChanged();
    await run(s, LEGACY_STILL_QUIET_MS - 1000);
    expect(h.src.refresh).not.toHaveBeenCalled();
    s.setConnecting(true);
    await run(s, 30_000);
    expect(h.src.refresh).not.toHaveBeenCalled();
    s.setConnecting(false);
    await run(s, 1000);
    expect(h.src.refresh).toHaveBeenCalledTimes(1);
  });

  it('refreshes each tile at most every 3 minutes', async () => {
    const h = source({ 1: null });
    const s = new LegacyStillScheduler(h.src, now, 'scheduled');
    s.setTiles([1]);
    s.tick();
    await flush();
    const started = t;
    await answer(h);
    await run(s, LEGACY_STILL_EVERY_MS - 2000);
    expect(h.src.refresh).toHaveBeenCalledTimes(1);
    await run(s, 2000);
    expect(h.src.refresh).toHaveBeenCalledTimes(2);
    expect(t - started).toBeGreaterThanOrEqual(LEGACY_STILL_EVERY_MS);
  });

  it('a picture fetched recently elsewhere (the Dashboard) also waits its 3 minutes', async () => {
    const h = source({ 1: 1_000_000 - 60_000 });
    const s = new LegacyStillScheduler(h.src, now, 'scheduled');
    s.setTiles([1]);
    await run(s, LEGACY_STILL_EVERY_MS - 60_000 - 1000);
    expect(h.src.refresh).not.toHaveBeenCalled();
    await run(s, 1000);
    expect(h.src.refresh).toHaveBeenCalledTimes(1);
  });

  it('the badge counts down for the tile fetched next and says "from HH:MM" for the others', async () => {
    const h = source({ 1: 1_000_000 - 170_000, 2: 1_000_000 - 100_000 });
    const s = new LegacyStillScheduler(h.src, now, 'scheduled');
    s.setTiles([1, 2]);
    // tile 1 (older picture) is due in 10 s; tile 2 waits behind it
    expect(s.badge(1)).toEqual({ kind: 'countdown', at: 1_000_000 + 10_000 });
    expect(s.badge(2)).toEqual({ kind: 'from', at: 1_000_000 - 100_000 });
    // after a main-camera change the quiet window moves tile 1's time
    s.mainChanged();
    expect(s.badge(1)).toEqual({ kind: 'countdown', at: 1_000_000 + LEGACY_STILL_QUIET_MS });
    // while the main camera connects nothing can be predicted
    s.setConnecting(true);
    expect(s.badge(1)).toEqual({ kind: 'from', at: 1_000_000 - 170_000 });
    // no picture yet and not next: plain
    const h2 = source({ 3: null, 4: null });
    const s2 = new LegacyStillScheduler(h2.src, now, 'scheduled');
    s2.setTiles([3, 4]);
    expect(s2.badge(3).kind).toBe('countdown');
    expect(s2.badge(4)).toEqual({ kind: 'plain' });
  });

  it('static mode: each still is fetched at most once, only if there is none; the badge says "from HH:MM"', async () => {
    const h = source({ 1: 900_000, 2: null });
    const s = new LegacyStillScheduler(h.src, now, 'static');
    s.setTiles([1, 2]);
    s.tick();
    await flush();
    expect(h.src.refresh.mock.calls.map((c) => c[0])).toEqual([[2]]);
    await answer(h);
    await run(s, 10 * 60_000);
    expect(h.src.refresh).toHaveBeenCalledTimes(1);
    expect(s.badge(1)).toEqual({ kind: 'from', at: 900_000 });
    expect(s.badge(2).kind).toBe('from');
  });

  it('static mode: a still still missing after its try is retried once, 60 s later, then left', async () => {
    const h = source({ 1: null });
    const s = new LegacyStillScheduler(h.src, now, 'static');
    s.setTiles([1]);
    expect(s.attempted(1)).toBe(false);
    s.tick();
    await flush();
    expect(s.attempted(1)).toBe(false); // in flight
    h.pending.shift()!.resolve(); // no picture came of it
    await flush();
    expect(s.attempted(1)).toBe(true);
    await run(s, LEGACY_STILL_RETRY_MS - 1000);
    expect(h.src.refresh).toHaveBeenCalledTimes(1);
    await run(s, 21_000);
    expect(h.src.refresh).toHaveBeenCalledTimes(2);
    h.pending.shift()!.resolve();
    await flush();
    await run(s, 10 * 60_000);
    expect(h.src.refresh).toHaveBeenCalledTimes(2);
  });

  it('the default mode is the one legacy Shuffle uses', async () => {
    const h = source({ 1: 900_000, 2: null });
    const s = new LegacyStillScheduler(h.src, now);
    expect(LEGACY_STILL_MODE).toBe('static');
    s.setTiles([1]);
    await run(s, 10 * 60_000);
    expect(h.src.refresh).not.toHaveBeenCalled();
  });

  it('a failed fetch still ends the slot (the next waits 20 s), and that tile waits its 3 minutes', async () => {
    const h = source({ 1: null, 2: null });
    const s = new LegacyStillScheduler(h.src, now, 'scheduled');
    s.setTiles([1, 2]);
    s.tick();
    await flush();
    const p = h.pending.shift()!;
    p.resolve(); // no picture came
    await flush();
    await run(s, LEGACY_STILL_GAP_MS);
    expect(h.src.refresh.mock.calls.map((c) => c[0])).toEqual([[1], [2]]);
  });
});
