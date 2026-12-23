// @vitest-environment jsdom
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { Shuffle } from '../../src/screens/Shuffle';
import { GRID_AREA, STILL_REFRESH_MS, tileRects } from '../../src/screens/MultiView';
import { FIRST_FRAME_CAP_MS, SHUFFLE_PREFS_KEY, ShuffleDeck } from '../../src/live/shuffle';
import type { ShuffleEvery, ShuffleLayout } from '../../src/live/shuffle';
import { ScreenStack, useRouter } from '../../src/ui/router';
import { tickerCount } from '../../src/ui/secondTicker';
import type { Route, Router } from '../../src/ui/router';
import type { Camera } from '../../src/ring/types';
import type { LiveState, Unavailable } from '../../src/live/liveSession';
import { CAM_CAPS } from '../fakes/camera';

const EMPTY = 'None of your cameras can show live video right now.';

const cam = (id: number, extra: Partial<Camera> = {}): Camera => ({
  id, name: 'Cam ' + id, kind: 'stickup_cam', locationId: 'L1', isDoorbell: false, shared: false,
  batteryLife: null, hasBattery: false, hasSiren: false, sirenSecondsRemaining: 0, online: true, liveViewDisabled: false,
  encrypted: false, iconName: 'stickupCam', signal: { rssi: null, level: null }, privacyCover: false, ...CAM_CAPS, ...extra,
});

/** Deterministic pseudo-random sequence (LCG), as in the deck tests. */
function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

/** The sets a deck with this seed hands out, in order (what the screen must show). */
function expectedSets(seed: number, ids: number[], size: number, n: number): number[][] {
  const d = new ShuffleDeck(seeded(seed));
  const out: number[][] = [];
  for (let i = 0; i < n; i++) out.push(d.nextSet(ids, size));
  return out;
}

class FakeTrack {
  enabled = true;
  constructor(public kind: string) {}
}
class FakeStream {
  video = new FakeTrack('video');
  audio = new FakeTrack('audio');
  getVideoTracks() { return [this.video]; }
  getAudioTracks() { return [this.audio]; }
  getTracks() { return [this.video, this.audio]; }
}

/** Every start()/stop() of every fake session, in call order ('start 3', 'stop 1'). */
let callLog: string[] = [];
/** When set, stop() resolves only when the test calls the stored release. */
let holdStops = false;
let releases: Array<() => void> = [];
let rejecters: Array<() => void> = [];

class FakeSession {
  state: LiveState = 'connecting';
  reason: Unavailable | undefined;
  stream: any = null;
  decoder: string | null = null;
  listeners: Array<(s: LiveState, r?: Unavailable) => void> = [];
  start = vi.fn(() => { callLog.push('start ' + this.camera.id); this.emit('connecting'); });
  stop = vi.fn(() => {
    callLog.push('stop ' + this.camera.id);
    if (this.stream) { this.stream = null; this.emit(this.state, this.reason); }
    if (!holdStops) return Promise.resolve();
    return new Promise<void>((r, j) => { releases.push(r); rejecters.push(() => j(new Error('stop failed'))); });
  });
  setAudio = vi.fn();
  constructor(public camera: Camera, public options: { audio: boolean }) {}
  onChange(cb: any) { this.listeners.push(cb); return () => { this.listeners = this.listeners.filter((l) => l !== cb); }; }
  emit(s: LiveState, r?: Unavailable) { this.state = s; this.reason = r; this.listeners.slice().forEach((l) => l(s, r)); }
  goLive() { this.stream = new FakeStream(); this.emit('live'); }
}

beforeEach(() => {
  localStorage.clear();
  callLog = [];
  holdStops = false;
  releases = [];
  rejecters = [];
  vi.useFakeTimers();
  (HTMLMediaElement.prototype as any).play = vi.fn(() => Promise.resolve());
});
afterEach(() => {
  cleanup();
  // nothing may stay subscribed to the shared 1 s ticker once Shuffle is gone
  expect(tickerCount()).toBe(0);
  vi.useRealTimers();
  delete (globalThis as any).__FLAVOR__;
});

interface Opts {
  cameras?: Camera[];
  layout?: ShuffleLayout;
  everyMs?: ShuffleEvery;
  seed?: number;
  /** Snapshot urls by camera id (default: one for every camera). */
  snaps?: { [id: number]: string };
}

async function setup(opts: Opts = {}) {
  const cameras0 = opts.cameras || [1, 2, 3, 4, 5, 6].map((i) => cam(i));
  localStorage.setItem(SHUFFLE_PREFS_KEY, JSON.stringify({ layout: opts.layout || 'four', everyMs: opts.everyMs || 30000 }));
  const seed = opts.seed === undefined ? 5 : opts.seed;
  const random = seeded(seed);
  const sessions: FakeSession[] = [];
  const createSession = vi.fn((_c: unknown, camera: Camera, o: { audio: boolean }) => {
    const s = new FakeSession(camera, o);
    sessions.push(s);
    return s as any;
  });
  const snapListeners: Array<() => void> = [];
  const urls: { [id: number]: string } = {};
  if (opts.snaps) Object.keys(opts.snaps).forEach((k) => { urls[Number(k)] = opts.snaps![Number(k)]; });
  else cameras0.forEach((c) => { urls[c.id] = 'blob:snap-' + c.id; });
  // Like SnapshotCache: a camera is fetched when due (59 s after its last attempt), and says when.
  const attempts: { [id: number]: number } = {};
  const failed: { [id: number]: boolean } = {};
  // every cached picture is 10 minutes old at the start; a fetch makes it new
  const takenAt: { [id: number]: number } = {};
  const oldPicture = Date.now() - 600_000;
  const snapshots = {
    get: (id: number) => urls[id] || null,
    fetchedTime: (id: number) => (urls[id] ? (takenAt[id] === undefined ? oldPicture : takenAt[id]) : null),
    hasFailed: (id: number) => !!failed[id],
    nextRefreshAt: (id: number) => (attempts[id] === undefined ? null : attempts[id] + 59000),
    refresh: vi.fn(async (ids: number[]) => {
      const t = Date.now();
      ids.forEach((id) => { if (attempts[id] === undefined || t - attempts[id] >= 59000) { attempts[id] = t; if (urls[id]) takenAt[id] = t; } });
    }),
    fail(id: number) { failed[id] = true; snapListeners.slice().forEach((l) => l()); },
    subscribe(cb: () => void) { snapListeners.push(cb); return () => { snapListeners.splice(snapListeners.indexOf(cb), 1); }; },
    set(id: number, url: string) { urls[id] = url; snapListeners.slice().forEach((l) => l()); },
  };
  let router!: Router;
  const Grab = () => { router = useRouter(); return null; };
  let active = true;
  let cameras = cameras0;
  const ui = () => {
    const ctx = { client: {}, cameras, locations: [], snapshots, reloadDevices: async () => {} } as unknown as AppContextValue;
    const a = active;
    const renderRoute = (route: Route, routeActive: boolean) => {
      if (route.name === 'shuffle') {
        return <Shuffle active={a && routeActive} createSession={createSession} random={random} now={() => Date.now()} />;
      }
      if (route.name === 'live') return <div data-testid="live">{'live ' + route.cameraId}</div>;
      return <div class="stub">{route.name}</div>;
    };
    return (
      <AppContext.Provider value={ctx}>
        <ScreenStack initial={{ name: 'dashboard' }} render={renderRoute}>
          <Grab />
        </ScreenStack>
      </AppContext.Provider>
    );
  };
  const r = render(ui());
  // let the first screen's entrance finish, so no stray timer is left
  await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
  await act(async () => { router.push({ name: 'shuffle' }); await vi.advanceTimersByTimeAsync(0); });
  const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const key = (code: number) => act(async () => { fireEvent.keyDown(document, { keyCode: code }); await vi.advanceTimersByTimeAsync(0); });
  const root = () => r.container.querySelector('.sh') as HTMLElement | null;
  const mainId = () => Number(root()!.getAttribute('data-main'));
  const setIds = () => root()!.getAttribute('data-set')!.split(',').map(Number);
  const last = (id: number) => sessions.filter((s) => s.camera.id === id).slice(-1)[0];
  const current = () => last(mainId());
  const tile = (id: number) => r.container.querySelector('.sh-tile[data-camera-id="' + id + '"]') as HTMLElement | null;
  const video = () => r.container.querySelector('video') as HTMLVideoElement | null;
  const label = () => r.container.querySelector('.sh-label') as HTMLElement | null;
  const stack = () => Array.from(r.container.querySelectorAll('[data-route]:not(.screen-exit)')).map((e) => e.getAttribute('data-route'));
  const goLive = async () => { await act(async () => { current().goLive(); await vi.advanceTimersByTimeAsync(0); }); };
  const setActive = async (v: boolean) => { active = v; r.rerender(ui()); await flush(); };
  const setCameras = async (c: Camera[]) => { cameras = c; r.rerender(ui()); await flush(); };
  const starts = () => callLog.filter((l) => l.indexOf('start') === 0);
  return {
    r, sessions, createSession, snapshots, flush, tick, key, root, mainId, setIds, last, current, tile, video, label, stack,
    goLive, setActive, setCameras, starts, seed, router: () => router,
  };
}

const ALL6 = [1, 2, 3, 4, 5, 6];
const rectOf = (el: HTMLElement) => ({ left: parseFloat(el.style.left), top: parseFloat(el.style.top), width: parseFloat(el.style.width), height: parseFloat(el.style.height) });

describe('Shuffle', () => {
  it('four: only the main camera has a session; others are stills', async () => {
    const s = await setup();
    const [set1, set2] = expectedSets(s.seed, ALL6, 4, 2);
    expect(s.setIds()).toEqual(set1);
    expect(s.mainId()).toBe(set1[0]);
    expect(s.createSession).toHaveBeenCalledTimes(1);
    expect(s.sessions[0].camera.id).toBe(set1[0]);
    expect(s.sessions[0].options.audio).toBe(false);
    expect(s.sessions[0].start).toHaveBeenCalledTimes(1);
    await s.goLive();
    // the three others are stills from the cache, with the snapshot time
    for (const id of set1.slice(1)) {
      const t = s.tile(id)!;
      expect(t.querySelector('img')!.getAttribute('src')).toBe('blob:snap-' + id);
      expect(t.querySelector('.sh-time')!.textContent).toMatch(/^\d{2}:\d{2}$/);
      expect(t.querySelector('video')).toBeNull();
    }
    expect(s.r.container.querySelectorAll('video')).toHaveLength(1);
    expect(s.r.container.querySelectorAll('canvas')).toHaveLength(0);
    expect(s.video()!.srcObject).toBe(s.current().stream);
    expect(s.video()!.muted).toBe(true);
    // stills of this set and of the next set are refreshed in the background
    const asked = ([] as number[]).concat(...s.snapshots.refresh.mock.calls.map((c: any[]) => c[0]));
    for (const id of set1.concat(set2)) expect(asked).toContain(id);
    const before = s.snapshots.refresh.mock.calls.length;
    await s.tick(STILL_REFRESH_MS);
    expect(s.snapshots.refresh.mock.calls.length).toBeGreaterThan(before);
  });

  it('a camera with no picture yet shows Loading picture…', async () => {
    const s = await setup({ snaps: {} });
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    expect(s.tile(set1[1])!.textContent).toContain('Loading picture…');
    act(() => s.snapshots.set(set1[1], 'blob:new'));
    expect(s.tile(set1[1])!.textContent).not.toContain('Loading picture…');
    expect(s.tile(set1[1])!.querySelector('img')!.getAttribute('src')).toBe('blob:new');
  });

  it('the main changes after everyMs counted from the first frame', async () => {
    const s = await setup({ everyMs: 30000 });
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    await s.tick(5000);
    expect(s.label()!.textContent).toBe('Cam ' + set1[0] + ' is live · next in 0:30');
    await s.goLive();
    await s.tick(10000);
    expect(s.label()!.textContent).toBe('Cam ' + set1[0] + ' is live · next in 0:20');
    await s.tick(19999);
    expect(s.mainId()).toBe(set1[0]);
    await s.tick(1);
    expect(s.mainId()).toBe(set1[1]);
    expect(s.last(set1[1]).start).toHaveBeenCalledTimes(1);
  });

  it('the timer starts at 15 s if no frame arrives', async () => {
    const s = await setup({ everyMs: 30000 });
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    await s.tick(FIRST_FRAME_CAP_MS - 1);
    expect(s.label()!.textContent).toContain('next in 0:30');
    await s.tick(1);
    await s.tick(29999);
    expect(s.mainId()).toBe(set1[0]);
    await s.tick(1);
    expect(s.mainId()).toBe(set1[1]);
  });

  it('a camera that turns unavailable starts the timer and shows its message', async () => {
    const s = await setup({ everyMs: 30000 });
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    await act(async () => { s.current().emit('unavailable', 'error'); await vi.advanceTimersByTimeAsync(0); });
    expect(s.tile(set1[0])!.textContent).toContain("Ring couldn't start live view.");
    await s.tick(30000);
    expect(s.mainId()).toBe(set1[1]);
  });

  it('each of the four is main once, then a new set comes in', async () => {
    const s = await setup({ everyMs: 60000 });
    const [set1, set2] = expectedSets(s.seed, ALL6, 4, 2);
    for (let i = 0; i < 4; i++) {
      expect(s.setIds()).toEqual(set1);
      expect(s.mainId()).toBe(set1[i]);
      await s.goLive();
      await s.tick(60000);
    }
    expect(s.setIds()).toEqual(set2);
    expect(s.mainId()).toBe(set2[0]);
    // one session per turn, never two at once
    expect(s.createSession).toHaveBeenCalledTimes(5);
  });

  it('old session is stopped before the new one starts', async () => {
    holdStops = true;
    const s = await setup();
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    await s.goLive();
    callLog = [];
    await s.key(39);
    expect(s.mainId()).toBe(set1[1]);
    expect(callLog).toEqual(['stop ' + set1[0]]);
    await act(async () => { releases.forEach((r) => r()); await vi.advanceTimersByTimeAsync(0); });
    expect(callLog).toEqual(['stop ' + set1[0], 'start ' + set1[1]]);
  });

  it('a stop that never settles holds the next start for 3 s at most', async () => {
    holdStops = true;
    const s = await setup();
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    await s.key(39);
    await s.tick(2999);
    expect(s.last(set1[1]).start).not.toHaveBeenCalled();
    await s.tick(1);
    expect(s.last(set1[1]).start).toHaveBeenCalledTimes(1);
  });

  it('a new set that starts with the camera still waiting to start starts it (once)', async () => {
    // two cameras: a seed whose second set begins with the first set's second camera
    let seed = 1;
    while (seed < 200) {
      const [x, y] = expectedSets(seed, [1, 2], 4, 2);
      if (y[0] === x[1]) break;
      seed++;
    }
    holdStops = true;
    const s = await setup({ cameras: [cam(1), cam(2)], seed });
    const [set1, set2] = expectedSets(seed, [1, 2], 4, 2);
    expect(set2[0]).toBe(set1[1]);
    await s.key(39); // to set1[1]: its start waits for set1[0]'s stop
    await s.key(39); // new set, same main camera, still not started
    expect(s.setIds()).toEqual(set2);
    expect(s.mainId()).toBe(set1[1]);
    expect(s.createSession).toHaveBeenCalledTimes(2);
    expect(s.current().start).not.toHaveBeenCalled();
    await act(async () => { releases.forEach((r) => r()); await vi.advanceTimersByTimeAsync(0); });
    expect(s.current().start).toHaveBeenCalledTimes(1);
  });

  it('the incoming tile keeps its still until the first frame', async () => {
    const s = await setup();
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    await s.goLive();
    expect(s.video()!.className).not.toContain('sh-wait');
    await s.key(39);
    const incoming = s.tile(set1[1])!;
    expect(incoming.querySelector('img')!.getAttribute('src')).toBe('blob:snap-' + set1[1]);
    // the video is over the incoming tile but hidden until it has a picture
    expect(rectOf(s.video()!)).toEqual(rectOf(incoming));
    expect(s.video()!.className).toContain('sh-wait');
    // the old main is a still again
    expect(s.tile(set1[0])!.querySelector('img')!.getAttribute('src')).toBe('blob:snap-' + set1[0]);
    await s.goLive();
    expect(s.video()!.className).not.toContain('sh-wait');
    expect(s.video()!.srcObject).toBe(s.current().stream);
  });

  it('Right skips now; Left goes back within the set and not across sets', async () => {
    const s = await setup({ everyMs: 30000 });
    const [set1, set2] = expectedSets(s.seed, ALL6, 4, 2);
    await s.key(39);
    expect(s.mainId()).toBe(set1[1]);
    await s.key(37);
    expect(s.mainId()).toBe(set1[0]);
    const made = s.createSession.mock.calls.length;
    await s.key(37); // first of the set: nothing
    expect(s.mainId()).toBe(set1[0]);
    expect(s.createSession.mock.calls.length).toBe(made);
    // Right restarts the timer
    await s.key(39);
    await s.goLive();
    await s.tick(29999);
    expect(s.mainId()).toBe(set1[1]);
    await s.key(39);
    await s.key(39);
    expect(s.mainId()).toBe(set1[3]);
    await s.key(39);
    expect(s.setIds()).toEqual(set2);
    expect(s.mainId()).toBe(set2[0]);
    await s.key(37); // no history across sets
    expect(s.setIds()).toEqual(set2);
    expect(s.mainId()).toBe(set2[0]);
  });

  it('four: tiles keep their squares and only the outline and LIVE marker move', async () => {
    const s = await setup();
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    const squares = tileRects(4);
    const before = set1.map((id) => rectOf(s.tile(id)!));
    expect(before).toEqual(squares);
    await s.goLive();
    let outline = s.r.container.querySelector('.sh-outline') as HTMLElement;
    expect(rectOf(outline)).toEqual(squares[0]);
    expect(outline.textContent).toContain('LIVE');
    await s.key(39);
    await s.goLive();
    expect(set1.map((id) => rectOf(s.tile(id)!))).toEqual(before);
    outline = s.r.container.querySelector('.sh-outline') as HTMLElement;
    expect(rectOf(outline)).toEqual(squares[1]);
    expect(outline.textContent).toContain('LIVE');
  });

  it('bigSmall: main is always in the big area', async () => {
    const s = await setup({ layout: 'bigSmall', everyMs: 30000 });
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    let big: ReturnType<typeof rectOf> | null = null;
    for (let i = 0; i < 4; i++) {
      expect(s.mainId()).toBe(set1[i]);
      const r = rectOf(s.tile(set1[i])!);
      if (!big) big = r;
      expect(r).toEqual(big);
      expect(r.left).toBe(GRID_AREA.left);
      expect(r.width).toBeGreaterThan(GRID_AREA.width * 0.7);
      expect(r.width).toBeLessThan(GRID_AREA.width * 0.8);
      expect(rectOf(s.video()!)).toEqual(big);
      // the other three are stacked on the right
      const smalls = set1.filter((id) => id !== set1[i]).map((id) => rectOf(s.tile(id)!));
      for (const sm of smalls) {
        expect(sm.left).toBeGreaterThan(big!.left + big!.width);
        expect(sm.width).toBe(smalls[0].width);
      }
      expect(new Set(smalls.map((x) => x.top)).size).toBe(3);
      await s.goLive();
      await s.tick(30000);
    }
  });

  it('one: silent each turn; Down shows Sound; OK on Sound toggles audio; OK without the bar opens live', async () => {
    const s = await setup({ layout: 'one', everyMs: 30000 });
    const [first, second] = expectedSets(s.seed, ALL6, 1, 2).map((x) => x[0]);
    expect(s.mainId()).toBe(first);
    expect(s.current().options.audio).toBe(false);
    await s.goLive();
    expect(s.video()!.muted).toBe(true);
    expect(rectOf(s.video()!)).toEqual({ left: 0, top: 0, width: 1920, height: 1080 });
    expect(s.r.container.querySelector('.sh-sound')).toBeNull();
    await s.key(40); // Down
    const bar = s.r.container.querySelector('.sh-sound') as HTMLElement;
    expect(bar).not.toBeNull();
    expect(bar.querySelectorAll('button')).toHaveLength(1);
    expect(bar.querySelector('button')!.getAttribute('aria-label')).toMatch(/^Sound/);
    await s.key(13); // OK on Sound
    expect(s.current().setAudio).toHaveBeenLastCalledWith(true);
    expect(s.video()!.muted).toBe(false);
    expect(s.stack()).toEqual(['dashboard', 'shuffle']);
    // the next turn is silent again
    await s.tick(30000);
    expect(s.mainId()).toBe(second);
    expect(s.current().options.audio).toBe(false);
    expect(s.current().setAudio).not.toHaveBeenCalledWith(true);
    await s.goLive();
    expect(s.video()!.muted).toBe(true);
    // the bar hides by itself; then OK opens Live for the camera on screen
    await s.tick(4000);
    expect(s.r.container.querySelector('.sh-sound')).toBeNull();
    await s.key(13);
    expect(s.stack()).toEqual(['dashboard', 'shuffle', 'live']);
    expect(s.r.container.querySelector('[data-testid="live"]')!.textContent).toBe('live ' + second);
  });

  it('one: Left goes back one camera only, and Right returns', async () => {
    const s = await setup({ layout: 'one' });
    const [a, b, c] = expectedSets(s.seed, ALL6, 1, 3).map((x) => x[0]);
    await s.key(39);
    await s.key(39);
    expect(s.mainId()).toBe(c);
    await s.key(37);
    expect(s.mainId()).toBe(b);
    await s.key(37);
    expect(s.mainId()).toBe(b);
    await s.key(39);
    expect(s.mainId()).toBe(c);
    expect(a).not.toBe(b);
  });

  it('OK opens live for the main camera; on return the same set and main resume with exactly one start', async () => {
    const s = await setup({ everyMs: 30000 });
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    await s.key(39);
    await s.goLive();
    const main = s.current();
    await s.key(13);
    expect(s.stack()).toEqual(['dashboard', 'shuffle', 'live']);
    expect(s.r.container.querySelector('[data-testid="live"]')!.textContent).toBe('live ' + set1[1]);
    expect(main.stop).toHaveBeenCalledTimes(1);
    expect(s.r.container.querySelectorAll('video')).toHaveLength(0);
    callLog = [];
    await s.tick(60000); // no turns while Live is open
    expect(callLog).toEqual([]);
    await s.key(461);
    expect(s.stack()).toEqual(['dashboard', 'shuffle']);
    expect(s.setIds()).toEqual(set1);
    expect(s.mainId()).toBe(set1[1]);
    expect(callLog).toEqual(['start ' + set1[1]]);
    // the timer starts again
    await s.goLive();
    await s.tick(29999);
    expect(s.mainId()).toBe(set1[1]);
    await s.tick(1);
    expect(s.mainId()).toBe(set1[2]);
  });

  it('inactive mid-connect stops the session and no start happens later', async () => {
    holdStops = true;
    const s = await setup();
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    // connecting: started, no frame yet
    const first = s.current();
    await s.setActive(false);
    expect(first.stop).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    await s.setActive(true);
    expect(s.mainId()).toBe(set1[0]);
    // Right while the old stop is pending, then hidden before the new start
    await s.key(39);
    const incoming = s.last(set1[1]);
    expect(incoming.start).not.toHaveBeenCalled();
    await s.setActive(false);
    await act(async () => { releases.forEach((r) => r()); await vi.advanceTimersByTimeAsync(20000); });
    expect(incoming.start).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    callLog = [];
    await s.setActive(true);
    expect(s.mainId()).toBe(set1[1]);
    await act(async () => { releases.forEach((r) => r()); await vi.advanceTimersByTimeAsync(0); });
    expect(callLog.filter((l) => l === 'start ' + set1[1])).toHaveLength(1);
  });

  it('a camera removed from the list is skipped; none playable shows the empty-state message', async () => {
    const s = await setup({ everyMs: 30000 });
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    const all = ALL6.map((i) => cam(i));
    // set1[1] goes from the account while set1[0] is main
    await s.setCameras(all.filter((c) => c.id !== set1[1]));
    expect(s.mainId()).toBe(set1[0]);
    expect(s.tile(set1[1])).toBeNull();
    await s.goLive();
    await s.tick(30000);
    expect(s.mainId()).toBe(set1[2]);
    expect(s.sessions.some((x) => x.camera.id === set1[1])).toBe(false);
    // the main camera itself goes offline: the next one takes over at once
    await s.setCameras(all.filter((c) => c.id !== set1[1]).map((c) => (c.id === set1[2] ? cam(c.id, { online: false }) : c)));
    expect(s.mainId()).toBe(set1[3]);
    // every camera unavailable: the message, no session, no timers
    const main = s.current();
    await s.setCameras(all.map((c) => cam(c.id, { online: false })));
    expect(s.r.container.textContent).toContain(EMPTY);
    expect(s.r.container.textContent).toContain('Press BACK to go back.');
    expect(main.stop).toHaveBeenCalled();
    expect(s.r.container.querySelectorAll('video')).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
    // cameras back: Shuffle carries on
    await s.setCameras(all);
    expect(s.r.container.textContent).not.toContain(EMPTY);
    expect(s.current().start).toHaveBeenCalledTimes(1);
  });

  it('no playable camera at the start shows the empty-state message', async () => {
    const s = await setup({ cameras: [cam(1, { privacyCover: true }), cam(2, { encrypted: true })] });
    expect(s.r.container.textContent).toContain(EMPTY);
    expect(s.createSession).not.toHaveBeenCalled();
  });

  it('fewer than 4 playable: empty slots stay blank; exactly 1 playable: four-camera layouts behave like one (full screen, silent)', async () => {
    const cams = [cam(1), cam(2), cam(3), cam(4, { liveViewDisabled: true })];
    const s = await setup({ cameras: cams });
    const [set1] = expectedSets(s.seed, [1, 2, 3], 4, 1);
    expect(set1).toHaveLength(3);
    expect(s.r.container.querySelectorAll('.sh-tile')).toHaveLength(3);
    const squares = tileRects(4);
    expect(set1.map((id) => rectOf(s.tile(id)!))).toEqual(squares.slice(0, 3));
    cleanup();
    for (const layout of ['four', 'bigSmall'] as ShuffleLayout[]) {
      callLog = [];
      const one = await setup({ cameras: [cam(1), cam(2, { online: false })], layout });
      expect(one.r.container.querySelectorAll('.sh-tile')).toHaveLength(1);
      expect(rectOf(one.tile(1)!)).toEqual({ left: 0, top: 0, width: 1920, height: 1080 });
      expect(one.current().options.audio).toBe(false);
      await one.goLive();
      expect(rectOf(one.video()!)).toEqual({ left: 0, top: 0, width: 1920, height: 1080 });
      expect(one.video()!.muted).toBe(true);
      await one.key(40);
      expect(one.r.container.querySelector('.sh-sound')).toBeNull();
      // the same camera again: it keeps playing (no restart)
      await one.tick(30000);
      expect(one.mainId()).toBe(1);
      expect(one.createSession).toHaveBeenCalledTimes(1);
      cleanup();
    }
  });

  it('the label auto-hides like the Multi-view labels', async () => {
    const s = await setup({ everyMs: 60000 });
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    expect(s.label()!.textContent).toBe('Cam ' + set1[0] + ' is live · next in 1:00');
    expect(s.label()!.className).not.toContain('is-hidden');
    expect(s.tile(set1[0])!.querySelector('.mv-name')!.className).not.toContain('is-hidden');
    await s.tick(4000);
    expect(s.label()!.className).toContain('is-hidden');
    expect(s.tile(set1[0])!.querySelector('.mv-name')!.className).toContain('is-hidden');
    await s.key(38); // any key brings them back
    expect(s.label()!.className).not.toContain('is-hidden');
    await s.tick(4000);
    // a new main camera shows the label again; the key still skipped
    await s.key(39);
    expect(s.mainId()).toBe(set1[1]);
    expect(s.label()!.className).not.toContain('is-hidden');
    expect(s.label()!.textContent).toBe('Cam ' + set1[1] + ' is live · next in 1:00');
  });

  it('every still tile has a SNAPSHOT badge counting down to its next picture; the live tile has none', async () => {
    const s = await setup({ everyMs: 60000 });
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    const badge = (id: number) => s.tile(id)!.querySelector('.snap-badge');
    expect(badge(set1[0])).toBeNull();
    // the first fetch is asked for as Shuffle opens; the badges show its countdown within a second
    await s.tick(1000);
    for (const id of set1.slice(1)) expect(badge(id)!.textContent).toBe('SNAPSHOT · updates in 0:58');
    await s.goLive();
    await s.tick(9000);
    for (const id of set1.slice(1)) expect(badge(id)!.textContent).toBe('SNAPSHOT · updates in 0:49');
    // due: the still is fetched and the countdown starts again
    await s.tick(49000);
    for (const id of set1.slice(1)) expect(badge(id)!.textContent).toBe('SNAPSHOT · updates in 0:59');
    // a failed fetch: no countdown
    act(() => s.snapshots.fail(set1[1]));
    expect(badge(set1[1])!.textContent).toBe('SNAPSHOT');
    // after a turn change the old live tile is a still with a badge, and the new live tile has none
    await s.key(39);
    expect(s.mainId()).toBe(set1[1]);
    expect(badge(set1[1])).toBeNull();
    expect(badge(set1[0])!.textContent).toMatch(/^SNAPSHOT · updates in 0:\d\d$/);
    expect(s.r.container.querySelectorAll('.snap-badge')).toHaveLength(3);
  });

  it('the badges tick on one shared timer, not by re-rendering the grid', async () => {
    const s = await setup({ everyMs: 60000 });
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    await s.goLive();
    const tile = s.tile(set1[1])!;
    const img = tile.querySelector('img')!;
    await s.tick(6000);
    // the same elements, only the text changed
    expect(s.tile(set1[1])).toBe(tile);
    expect(tile.querySelector('img')).toBe(img);
    expect(tile.querySelector('.snap-badge')!.textContent).toBe('SNAPSHOT · updates in 0:53');
    // one interval for every badge, the label and the stills
    expect(vi.getTimerCount()).toBeLessThanOrEqual(3);
  });

  it('One camera has no SNAPSHOT badge', async () => {
    const s = await setup({ layout: 'one' });
    await s.goLive();
    expect(s.r.container.querySelector('.snap-badge')).toBeNull();
  });

  it('while the "next in" pill shows, the bottom row labels are lifted above it; they drop back when it hides', async () => {
    const s = await setup({ everyMs: 60000 });
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    await s.goLive();
    const lifted = (id: number) => s.tile(id)!.classList.contains('lifted');
    // set1[2] and set1[3] are the bottom row
    expect(lifted(set1[2])).toBe(true);
    expect(lifted(set1[3])).toBe(true);
    expect(s.tile(set1[3])!.style.getPropertyValue('--lift')).toBe('80px');
    expect(lifted(set1[0])).toBe(false);
    expect(lifted(set1[1])).toBe(false);
    await s.tick(4000);
    expect(s.label()!.className).toContain('is-hidden');
    expect(lifted(set1[2])).toBe(false);
    expect(lifted(set1[3])).toBe(false);
  });

  it('no Siren or Reply anywhere', async () => {
    for (const layout of ['one', 'four', 'bigSmall'] as ShuffleLayout[]) {
      const s = await setup({ layout, cameras: ALL6.map((i) => cam(i, { hasSiren: true, isDoorbell: i === 1 })) });
      await s.goLive();
      await s.key(40);
      for (const sel of ['#live-siren', '#live-reply', '.cb-siren', '.cb-reply', '.siren-stop']) {
        expect(s.r.container.querySelector(sel)).toBeNull();
      }
      expect(s.r.container.textContent).not.toMatch(/Siren|Reply/);
      cleanup();
    }
  });

  // webOS 5 (owner, 2026-10-24): stills were first refreshed one at a time and spaced out
  // (LegacyStillScheduler 'scheduled', unit-tested); the 77" TV still crashed within 11 minutes, so
  // legacy Shuffle stills are static: a still is fetched at most once, only when its set comes in
  // and the cache has none, never for the live camera, never refreshed; the badge says when the
  // picture was taken.
  it('legacy flavor: stills are static: only a missing one is fetched, once, never the live camera', async () => {
    (globalThis as any).__FLAVOR__ = 'legacy';
    const [set1] = expectedSets(5, ALL6, 4, 1);
    const snaps: { [id: number]: string } = {};
    ALL6.filter((id) => id !== set1[2]).forEach((id) => { snaps[id] = 'blob:snap-' + id; });
    const s = await setup({ everyMs: 300000, snaps });
    await s.tick(30000); // the main camera is still connecting: nothing
    expect(s.snapshots.refresh).not.toHaveBeenCalled();
    await s.goLive();
    await s.tick(1000);
    expect(s.snapshots.refresh.mock.calls).toEqual([[[set1[2]]]]);
    act(() => s.snapshots.set(set1[2], 'blob:new'));
    await s.tick(10 * 60_000);
    expect(s.snapshots.refresh).toHaveBeenCalledTimes(1);
  });

  it('legacy flavor: a still that stays missing says No picture yet after its try, and is retried once after 60 s', async () => {
    (globalThis as any).__FLAVOR__ = 'legacy';
    const [set1] = expectedSets(5, ALL6, 4, 1);
    const snaps: { [id: number]: string } = {};
    ALL6.filter((id) => id !== set1[2]).forEach((id) => { snaps[id] = 'blob:snap-' + id; });
    const s = await setup({ everyMs: 300000, snaps });
    expect(s.tile(set1[2])!.textContent).toContain('Loading picture…');
    await s.tick(30000);
    await s.goLive();
    await s.tick(1000);
    expect(s.snapshots.refresh).toHaveBeenCalledTimes(1);
    await s.tick(1000); // the next second's tick redraws the tile
    expect(s.tile(set1[2])!.textContent).toContain('No picture yet');
    expect(s.tile(set1[2])!.textContent).not.toContain('Loading picture…');
    await s.tick(57000);
    expect(s.snapshots.refresh).toHaveBeenCalledTimes(1);
    await s.tick(2000);
    expect(s.snapshots.refresh).toHaveBeenCalledTimes(2);
    await s.tick(10 * 60_000);
    expect(s.snapshots.refresh).toHaveBeenCalledTimes(2);
  });

  it('legacy flavor: a missing still waits 20 s after a skip', async () => {
    (globalThis as any).__FLAVOR__ = 'legacy';
    const [set1] = expectedSets(5, ALL6, 4, 1);
    const snaps: { [id: number]: string } = {};
    ALL6.filter((id) => id !== set1[0]).forEach((id) => { snaps[id] = 'blob:snap-' + id; });
    const s = await setup({ everyMs: 300000, snaps });
    await s.tick(30000);
    await s.goLive();
    await s.tick(1000);
    expect(s.snapshots.refresh).not.toHaveBeenCalled(); // set1[0] is live: no still for it
    await s.key(39); // set1[0] becomes a still with no picture
    await s.goLive();
    await s.tick(19000);
    expect(s.snapshots.refresh).not.toHaveBeenCalled();
    await s.tick(1000);
    expect(s.snapshots.refresh.mock.calls).toEqual([[[set1[0]]]]);
  });

  it('legacy flavor, One camera: no still is fetched for the camera under the video', async () => {
    (globalThis as any).__FLAVOR__ = 'legacy';
    const s = await setup({ layout: 'one', everyMs: 300000, snaps: {} });
    await s.goLive();
    await s.tick(5 * 60_000);
    expect(s.snapshots.refresh).not.toHaveBeenCalled();
  });

  it('legacy flavor: every still badge says "SNAPSHOT · from HH:MM"', async () => {
    (globalThis as any).__FLAVOR__ = 'legacy';
    const s = await setup({ everyMs: 300000 });
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    await s.goLive();
    await s.tick(2 * 60_000);
    const hhmm = (ms: number) => new Date(ms).toLocaleString('en-GB', { hour: '2-digit', minute: '2-digit' });
    for (const id of set1.slice(1)) {
      expect(s.tile(id)!.querySelector('.snap-badge')!.textContent).toBe('SNAPSHOT · from ' + hhmm(s.snapshots.fetchedTime(id) as number));
    }
    expect(s.snapshots.refresh).not.toHaveBeenCalled();
  });

  it('modern flavor keeps the shared-rate refresh of this set and the next', async () => {
    const s = await setup();
    const [set1, set2] = expectedSets(s.seed, ALL6, 4, 2);
    const asked = ([] as number[]).concat(...s.snapshots.refresh.mock.calls.map((c: any[]) => c[0]));
    for (const id of set1.concat(set2)) expect(asked).toContain(id);
  });

  it('pressing Right quickly never starts a camera while an older stop is still pending', async () => {
    holdStops = true;
    const s = await setup();
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    await s.goLive();
    await s.key(39); // A -> B: A's stop pending, B waits
    await s.key(39); // B -> C: B (never started) stops at once
    expect(s.mainId()).toBe(set1[2]);
    // B's stop settles, A's is still pending: C must still wait
    await act(async () => { releases[1](); await vi.advanceTimersByTimeAsync(0); });
    expect(s.last(set1[2]).start).not.toHaveBeenCalled();
    await act(async () => { releases[0](); await vi.advanceTimersByTimeAsync(0); });
    expect(s.last(set1[2]).start).toHaveBeenCalledTimes(1);
  });

  it('a rejected stop cannot release the next start while an older stop is still pending', async () => {
    holdStops = true;
    const s = await setup();
    const [set1] = expectedSets(s.seed, ALL6, 4, 1);
    await s.goLive();
    await s.key(39);
    await s.key(39);
    await act(async () => { rejecters[1](); await vi.advanceTimersByTimeAsync(0); });
    expect(s.last(set1[2]).start).not.toHaveBeenCalled();
    await act(async () => { releases[0](); await vi.advanceTimersByTimeAsync(0); });
    expect(s.last(set1[2]).start).toHaveBeenCalledTimes(1);
  });

  it('legacy flavor: the <video> and the LIVE outline lie exactly over the main 16:9 tile, in both four-camera layouts', async () => {
    (globalThis as any).__FLAVOR__ = 'legacy';
    for (const layout of ['four', 'bigSmall'] as ShuffleLayout[]) {
      const s = await setup({ layout, everyMs: 30000 });
      for (let i = 0; i < 2; i++) {
        await s.goLive();
        const tile = rectOf(s.tile(s.mainId())!);
        expect(rectOf(s.video()!)).toEqual(tile);
        expect(rectOf(s.r.container.querySelector('.sh-outline') as HTMLElement)).toEqual(tile);
        expect(Math.abs(tile.width - (tile.height * 16) / 9)).toBeLessThanOrEqual(1);
        await s.tick(30000);
      }
      cleanup();
    }
  });

  it('legacy flavor: one <video> and no <canvas>', async () => {
    (globalThis as any).__FLAVOR__ = 'legacy';
    const s = await setup({ everyMs: 30000 });
    for (let i = 0; i < 6; i++) {
      expect(s.r.container.querySelectorAll('video').length).toBeLessThanOrEqual(1);
      await s.goLive();
      expect(s.r.container.querySelectorAll('video')).toHaveLength(1);
      expect(s.r.container.querySelectorAll('canvas')).toHaveLength(0);
      await s.tick(30000);
    }
  });
});
