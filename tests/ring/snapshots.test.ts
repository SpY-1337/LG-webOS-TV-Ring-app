import { SNAPSHOT_REFRESH_MS, SnapshotCache } from '../../src/ring/snapshots';
import { RingHttpError } from '../../src/ring/types';

const url = (id: number) => 'https://app-snaps.ring.com/snapshots/next/' + id + '?after-ms=0';

describe('SnapshotCache', () => {
  let n: number;
  let revoked: string[];
  beforeEach(() => {
    n = 0;
    revoked = [];
    (URL as any).createObjectURL = vi.fn(() => 'blob:' + ++n);
    (URL as any).revokeObjectURL = vi.fn((u: string) => revoked.push(u));
  });

  it('refetches only after refreshMs (less the 1 s tick slack) and revokes the replaced URL', async () => {
    let t = 1000;
    const request = vi.fn(async () => new Blob(['x']));
    const cache = new SnapshotCache({ request } as any, { now: () => t });
    expect(cache.get(1)).toBeNull();
    await cache.refresh([1]);
    expect(request).toHaveBeenCalledWith(url(1), { raw: true, accept: 'image/jpeg', signal: expect.any(AbortSignal) });
    expect(cache.get(1)).toBe('blob:1');
    t += 58_999;
    await cache.refresh([1]);
    expect(request).toHaveBeenCalledTimes(1);
    t += 1;
    await cache.refresh([1]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(cache.get(1)).toBe('blob:2');
    expect(revoked).toEqual(['blob:1']);
  });

  // Review (Task 17b round 1): a timer tick can land a few ms before the full interval has passed
  // on Date.now(); every tick must still fetch, or a still tile updates only every other tick.
  it('a tick that comes slightly early still refetches (no every-other-tick skips)', async () => {
    let t = 0;
    const request = vi.fn(async () => new Blob(['x']));
    const cache = new SnapshotCache({ request } as any, { now: () => t });
    await cache.refresh([1]);
    t += SNAPSHOT_REFRESH_MS - 20;
    await cache.refresh([1]);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('defaults to the one shared refresh rate', async () => {
    let t = 0;
    const request = vi.fn(async () => new Blob(['x']));
    const cache = new SnapshotCache({ request } as any, { now: () => t });
    await cache.refresh([1]);
    t += SNAPSHOT_REFRESH_MS / 2;
    await cache.refresh([1]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('keeps the last image on failure and notifies subscribers on success', async () => {
    let t = 0;
    let fail = false;
    const request = vi.fn(async () => {
      if (fail) throw new RingHttpError(500, null);
      return new Blob(['x']);
    });
    const cache = new SnapshotCache({ request } as any, { now: () => t });
    const cb = vi.fn();
    const off = cache.subscribe(cb);
    await cache.refresh([1]);
    expect(cb).toHaveBeenCalledTimes(1);
    fail = true;
    t += 60_000;
    await cache.refresh([1]);
    expect(cache.get(1)).toBe('blob:1');
    expect(revoked).toEqual([]);
    expect(cb).toHaveBeenCalledTimes(1);
    off();
  });

  it('fetches sequentially', async () => {
    let active = 0;
    let max = 0;
    const request = vi.fn(async () => {
      active++;
      max = Math.max(max, active);
      await Promise.resolve();
      active--;
      return new Blob(['x']);
    });
    const cache = new SnapshotCache({ request } as any);
    await cache.refresh([1, 2, 3]);
    expect(max).toBe(1);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('fetches every camera on every 60 s tick even when each fetch is slow', async () => {
    vi.useFakeTimers();
    try {
      let t = 0;
      const fetched: number[] = [];
      const request = vi.fn(async (u: string) => {
        fetched.push(Number(u.match(/next\/(\d+)/)![1]));
        t += 500; // a slow network
        return new Blob(['x']);
      });
      const cache = new SnapshotCache({ request } as any, { now: () => t });
      const ids = [1, 2, 3, 4];
      await cache.refresh(ids);
      expect(fetched).toEqual([1, 2, 3, 4]);
      t = 60_000; // the next tick, 60 s after the first started
      await cache.refresh(ids);
      expect(fetched).toEqual([1, 2, 3, 4, 1, 2, 3, 4]);
      // and a camera is still never fetched twice within 59 s (60 s less the tick slack)
      t = 118_999; // 58 999 ms after the second pass started
      await cache.refresh(ids);
      expect(request).toHaveBeenCalledTimes(8);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Seen on the small TV: one camera's snapshot request never answered, and because fetching is
// sequential, the cameras after it never got a snapshot at all.
describe('SnapshotCache: a request that never answers', () => {
  let created: number;
  beforeEach(() => {
    created = 0;
    (URL as any).createObjectURL = vi.fn(() => 'blob:' + ++created);
    (URL as any).revokeObjectURL = vi.fn();
  });

  /** Camera 2 never answers on its own; the test can answer it late through `late`. */
  function hanging() {
    const signals: AbortSignal[] = [];
    const late: Array<(b: Blob) => void> = [];
    const request = vi.fn((u: string, init: { signal?: AbortSignal }) => {
      if (u.indexOf('next/2?') < 0) return Promise.resolve(new Blob(['x']));
      signals.push(init.signal as AbortSignal);
      return new Promise<Blob>((resolve) => late.push(resolve));
    });
    return { request, signals, late };
  }

  it('gives up on it after 15 s, aborts it, and fetches the cameras after it', async () => {
    vi.useFakeTimers();
    try {
      const h = hanging();
      const cache = new SnapshotCache({ request: h.request } as any);
      const done = cache.refresh([1, 2, 3]);
      await vi.advanceTimersByTimeAsync(14_999);
      expect(cache.get(1)).not.toBeNull();
      expect(cache.get(3)).toBeNull();
      expect(h.signals[0].aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(h.signals[0].aborted).toBe(true);
      expect(cache.get(3)).not.toBeNull();
      expect(cache.get(2)).toBeNull();
      expect(cache.hasFailed(2)).toBe(true);
      expect(h.request).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a late answer after the timeout creates no image, and the next tick asks again', async () => {
    vi.useFakeTimers();
    try {
      let t = 0;
      const h = hanging();
      const cache = new SnapshotCache({ request: h.request } as any, { now: () => t });
      const done = cache.refresh([2]);
      await vi.advanceTimersByTimeAsync(15_000);
      await done;
      const before = created;
      h.late[0](new Blob(['late']));
      await vi.advanceTimersByTimeAsync(0);
      expect(created).toBe(before);
      expect(cache.get(2)).toBeNull();
      t = 60_000;
      const again = cache.refresh([2]);
      expect(h.request).toHaveBeenCalledTimes(2);
      expect(h.signals[1]).not.toBe(h.signals[0]);
      expect(h.signals[1].aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(15_000);
      await again;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('SnapshotCache.hasFailed', () => {
  it('is true after a failed fetch, false after a success, and notifies when a camera with no image fails', async () => {
    (URL as any).createObjectURL = vi.fn(() => 'blob:1');
    (URL as any).revokeObjectURL = vi.fn();
    let t = 0;
    let fail = true;
    const request = vi.fn(async () => { if (fail) throw new RingHttpError(404, null); return new Blob(['x']); });
    const cache = new SnapshotCache({ request } as any, { now: () => t });
    const cb = vi.fn();
    cache.subscribe(cb);
    expect(cache.hasFailed(1)).toBe(false);
    await cache.refresh([1]);
    expect(cache.hasFailed(1)).toBe(true);
    expect(cb).toHaveBeenCalledTimes(1);
    fail = false;
    t += 60_000;
    await cache.refresh([1]);
    expect(cache.hasFailed(1)).toBe(false);
  });
});

describe('SnapshotCache.fetchedTime', () => {
  it('fetchedTime returns the fetch time of the cached image and null before the first', async () => {
    (URL as any).createObjectURL = vi.fn(() => 'blob:1');
    (URL as any).revokeObjectURL = vi.fn();
    let t = 5000;
    let fail = false;
    const request = vi.fn(async () => { if (fail) throw new RingHttpError(404, null); return new Blob(['x']); });
    const cache = new SnapshotCache({ request } as any, { now: () => t });
    expect(cache.fetchedTime(1)).toBeNull();
    await cache.refresh([1]);
    expect(cache.fetchedTime(1)).toBe(5000);
    // a failed attempt does not move the time of the image still shown
    fail = true;
    t += 60_000;
    await cache.refresh([1]);
    expect(cache.hasFailed(1)).toBe(true);
    expect(cache.fetchedTime(1)).toBe(5000);
    fail = false;
    t += 60_000;
    await cache.refresh([1]);
    expect(cache.fetchedTime(1)).toBe(125000);
  });

  it('is null for a camera whose first fetch failed', async () => {
    const request = vi.fn(async () => { throw new RingHttpError(404, null); });
    const cache = new SnapshotCache({ request } as any, { now: () => 1 });
    await cache.refresh([1]);
    expect(cache.fetchedTime(1)).toBeNull();
  });
});

// webOS 5 (77" TV, Task 27 soaks): the renderer crashed in 3 of 4 Shuffle soaks with Ring snapshot
// fetches on (twice ~15 s, the snapshot timeout, after a burst of fetches), and in none of 100
// minutes with them off. On the legacy build a request that never answers is therefore not aborted: it is
// given up on (the cameras after it carry on) and left alone, and the camera is not asked again
// while it still hangs, so hung requests never pile up.
describe('SnapshotCache: legacy build never aborts', () => {
  let created: number;
  beforeEach(() => {
    created = 0;
    (globalThis as any).__FLAVOR__ = 'legacy';
    (URL as any).createObjectURL = vi.fn(() => 'blob:' + ++created);
    (URL as any).revokeObjectURL = vi.fn();
    vi.useFakeTimers();
  });
  afterEach(() => {
    delete (globalThis as any).__FLAVOR__;
    vi.useRealTimers();
  });

  function hanging() {
    const inits: Array<{ signal?: AbortSignal }> = [];
    const late: Array<(b: Blob) => void> = [];
    const request = vi.fn((u: string, init: { signal?: AbortSignal }) => {
      if (u.indexOf('next/2?') < 0) return Promise.resolve(new Blob(['x']));
      inits.push(init);
      return new Promise<Blob>((resolve) => late.push(resolve));
    });
    return { request, inits, late };
  }

  it('gives up after 15 s without aborting, and fetches the cameras after it', async () => {
    const h = hanging();
    const cache = new SnapshotCache({ request: h.request } as any);
    const done = cache.refresh([1, 2, 3]);
    await vi.advanceTimersByTimeAsync(15_000);
    await done;
    expect(h.inits[0].signal).toBeUndefined();
    expect(cache.get(3)).not.toBeNull();
    expect(cache.hasFailed(2)).toBe(true);
  });

  it('does not ask a camera again while its last request still hangs; asks again once it has settled', async () => {
    let t = 0;
    const h = hanging();
    const cache = new SnapshotCache({ request: h.request } as any, { now: () => t });
    const first = cache.refresh([2]);
    await vi.advanceTimersByTimeAsync(15_000);
    await first;
    t = 60_000;
    await cache.refresh([2]);
    t = 120_000;
    await cache.refresh([2]);
    expect(h.request).toHaveBeenCalledTimes(1);
    // the hung request finally ends (its late answer creates no image)
    h.late[0](new Blob(['late']));
    await vi.advanceTimersByTimeAsync(0);
    expect(cache.get(2)).toBeNull();
    t = 180_000;
    const again = cache.refresh([2]);
    expect(h.request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15_000);
    await again;
  });

  it('a request hung for 5 minutes no longer blocks a new one (at most one more per 5 minutes)', async () => {
    let t = 0;
    const h = hanging();
    const cache = new SnapshotCache({ request: h.request } as any, { now: () => t });
    const first = cache.refresh([2]);
    await vi.advanceTimersByTimeAsync(15_000);
    await first;
    t = 299_000;
    await cache.refresh([2]);
    expect(h.request).toHaveBeenCalledTimes(1);
    t = 300_000;
    const again = cache.refresh([2]);
    expect(h.request).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15_000);
    await again;
  });
});

describe('SnapshotCache: a replaced picture is released only once nothing shows it', () => {
  afterEach(() => { delete (globalThis as any).document; });

  it('keeps the old object URL while a mounted <img> still uses it, and revokes it at a later pass', async () => {
    let n = 0;
    const revoked: string[] = [];
    (URL as any).createObjectURL = vi.fn(() => 'blob:' + ++n);
    (URL as any).revokeObjectURL = vi.fn((u: string) => revoked.push(u));
    // a minimal page: one <img> showing whatever `shown` is
    let shown = '';
    (globalThis as any).document = { querySelector: (sel: string) => (shown && sel.indexOf('"' + shown + '"') >= 0 ? {} : null) };
    let t = 0;
    const cache = new SnapshotCache({ request: async () => new Blob(['x']) } as any, { now: () => t });
    await cache.refresh([1]);
    shown = 'blob:1';
    t = 60_000;
    await cache.refresh([1]);
    expect(cache.get(1)).toBe('blob:2');
    // the screen has not re-rendered yet: blob:1 is still on screen
    expect(revoked).toEqual([]);
    shown = 'blob:2';
    t = 61_000;
    await cache.refresh([1]); // not due; a pass releases what nothing shows any more
    expect(revoked).toEqual(['blob:1']);
  });
});

describe('SnapshotCache.nextRefreshAt', () => {
  it('is when the camera is next due (last attempt + refreshMs less the tick slack), null before any attempt', async () => {
    (URL as any).createObjectURL = vi.fn(() => 'blob:1');
    (URL as any).revokeObjectURL = vi.fn();
    let t = 5000;
    let fail = false;
    const request = vi.fn(async () => { if (fail) throw new RingHttpError(404, null); return new Blob(['x']); });
    const cache = new SnapshotCache({ request } as any, { now: () => t });
    expect(cache.nextRefreshAt(1)).toBeNull();
    await cache.refresh([1]);
    expect(cache.nextRefreshAt(1)).toBe(5000 + SNAPSHOT_REFRESH_MS - 1000);
    // a failed attempt also waits a full interval
    fail = true;
    t = 5000 + SNAPSHOT_REFRESH_MS;
    await cache.refresh([1]);
    expect(cache.nextRefreshAt(1)).toBe(t + SNAPSHOT_REFRESH_MS - 1000);
    // asking at that moment fetches again
    fail = false;
    t = cache.nextRefreshAt(1) as number;
    await cache.refresh([1]);
    expect(request).toHaveBeenCalledTimes(3);
  });
});
