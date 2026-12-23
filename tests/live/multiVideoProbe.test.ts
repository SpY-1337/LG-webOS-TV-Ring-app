// @vitest-environment jsdom
import { afterEach, beforeEach, vi } from 'vitest';
import { MULTI_VIDEO_KEY, canPlayManyVideos, recordProbe } from '../../src/live/multiVideoProbe';

function fakeVideo(readyState = 0) {
  const listeners: { [k: string]: Array<() => void> } = {};
  return {
    readyState,
    addEventListener: vi.fn((t: string, cb: () => void) => { (listeners[t] = listeners[t] || []).push(cb); }),
    removeEventListener: vi.fn((t: string, cb: () => void) => { listeners[t] = (listeners[t] || []).filter((x) => x !== cb); }),
    fire(t: string) { (listeners[t] || []).slice().forEach((cb) => cb()); },
    count() { return Object.keys(listeners).reduce((n, k) => n + listeners[k].length, 0); },
  };
}

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});
afterEach(() => vi.useRealTimers());

describe('canPlayManyVideos', () => {
  it('is null when never probed, else the stored answer', () => {
    expect(canPlayManyVideos()).toBeNull();
    localStorage.setItem(MULTI_VIDEO_KEY, 'true');
    expect(canPlayManyVideos()).toBe(true);
    localStorage.setItem(MULTI_VIDEO_KEY, 'false');
    expect(canPlayManyVideos()).toBe(false);
    localStorage.setItem(MULTI_VIDEO_KEY, '"yes"');
    expect(canPlayManyVideos()).toBeNull();
  });

  it('uses the key ring.caps.multiVideo', () => {
    expect(MULTI_VIDEO_KEY).toBe('ring.caps.multiVideo');
  });
});

describe('recordProbe', () => {
  it('true when the video reaches readyState >= 2 within the timeout; stores it', async () => {
    const v = fakeVideo(0);
    const p = recordProbe(v as unknown as HTMLVideoElement);
    await vi.advanceTimersByTimeAsync(1000);
    v.readyState = 2;
    v.fire('loadeddata');
    await expect(p).resolves.toBe(true);
    expect(canPlayManyVideos()).toBe(true);
    expect(v.count()).toBe(0);
  });

  it('notices readyState even without an event', async () => {
    const v = fakeVideo(0);
    const p = recordProbe(v as unknown as HTMLVideoElement);
    v.readyState = 4;
    await vi.advanceTimersByTimeAsync(500);
    await expect(p).resolves.toBe(true);
  });

  it('already playing → true at once', async () => {
    const v = fakeVideo(3);
    await expect(recordProbe(v as unknown as HTMLVideoElement)).resolves.toBe(true);
  });

  it('false after the timeout (default 3000 ms); stores it', async () => {
    const v = fakeVideo(1);
    let done: boolean | undefined;
    recordProbe(v as unknown as HTMLVideoElement).then((x) => { done = x; });
    await vi.advanceTimersByTimeAsync(2900);
    expect(done).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    expect(done).toBe(false);
    expect(canPlayManyVideos()).toBe(false);
    expect(v.count()).toBe(0);
  });

  it('a cancelled probe stores nothing', async () => {
    const v = fakeVideo(0);
    let cancelled = false;
    const p = recordProbe(v as unknown as HTMLVideoElement, 3000, () => cancelled);
    cancelled = true;
    await vi.advanceTimersByTimeAsync(3100);
    await expect(p).resolves.toBe(false);
    expect(canPlayManyVideos()).toBeNull();
  });
});
