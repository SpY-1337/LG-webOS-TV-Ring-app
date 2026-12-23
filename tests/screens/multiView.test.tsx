// @vitest-environment jsdom
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { MULTIVIEW_IDS_KEY, MULTIVIEW_NOTE, MULTIVIEW_STILLS_NOTE, STILL_REFRESH_MS, MultiView, GRID_AREA, initialMultiVideo, tileRects } from '../../src/screens/MultiView';
import { MultiViewPicker } from '../../src/screens/MultiViewPicker';
import { MULTI_VIDEO_KEY } from '../../src/live/multiVideoProbe';
import { tickerCount } from '../../src/ui/secondTicker';
import { SNAPSHOT_REFRESH_MS } from '../../src/ring/snapshots';
import { ScreenStack } from '../../src/ui/router';
import type { Route } from '../../src/ui/router';
import type { Camera } from '../../src/ring/types';
import type { LiveState, Unavailable } from '../../src/live/liveSession';
import { afterExit, afterPress } from '../motionHelpers';
import { CAM_CAPS } from '../fakes/camera';

const NOTE = "Multi-view depends on your TV's hardware. Some cameras may update slowly. Newer TVs may play them more smoothly.";

const cam = (id: number): Camera => ({
  id, name: 'Cam ' + id, kind: 'stickup_cam', locationId: 'L1', isDoorbell: false, shared: false,
  batteryLife: null, hasBattery: false, hasSiren: false, sirenSecondsRemaining: 0, online: true, liveViewDisabled: false, encrypted: false, iconName: 'stickupCam', signal: { rssi: null, level: null }, privacyCover: false, ...CAM_CAPS,
});

class FakeTrack {
  enabled = true;
  readyState = 'live';
  constructor(public kind: string, public id: string) {}
}

class FakeStream {
  video: FakeTrack;
  audio: FakeTrack;
  constructor(public id: string) {
    this.video = new FakeTrack('video', id + '-v');
    this.audio = new FakeTrack('audio', id + '-a');
  }
  getVideoTracks() { return [this.video]; }
  getAudioTracks() { return [this.audio]; }
  getTracks() { return [this.video, this.audio]; }
}

/** Every start()/stop() of every fake session, in call order ('start 3', 'stop 1'). */
let callLog: string[] = [];

class FakeSession {
  state: LiveState = 'connecting';
  reason: Unavailable | undefined;
  stream: any = null;
  /** decoderImplementation from the stats (null: not known). */
  decoder: string | null = null;
  listeners: Array<(s: LiveState, r?: Unavailable) => void> = [];
  // like LiveSession: a start always announces `connecting`
  start = vi.fn(() => { callLog.push('start ' + this.camera.id); this.emit('connecting'); });
  // like LiveSession: the stream is dropped (and announced) at once
  stop = vi.fn(async () => {
    callLog.push('stop ' + this.camera.id);
    if (this.stream) { this.stream = null; this.decoder = null; this.emit(this.state, this.reason); }
  });
  setAudio = vi.fn();
  constructor(public camera: Camera, public options: { audio: boolean }) {}
  onChange(cb: any) { this.listeners.push(cb); return () => { this.listeners = this.listeners.filter((l) => l !== cb); }; }
  emit(s: LiveState, r?: Unavailable) { this.state = s; this.reason = r; this.listeners.slice().forEach((l) => l(s, r)); }
  goLive() { this.stream = new FakeStream('s' + this.camera.id); this.emit('live'); }
}

interface FakeTile { track: any; canvas: HTMLCanvasElement; start: any; stop: any; finish: () => void }

const origRect = HTMLElement.prototype.getBoundingClientRect;
beforeEach(() => {
  localStorage.clear();
  callLog = [];
  (HTMLMediaElement.prototype as any).play = vi.fn(() => Promise.resolve());
  // Tiles are absolutely positioned with inline px styles: use them as the layout.
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const n = (v: string) => parseFloat(v) || 0;
    const left = n(this.style.left), top = n(this.style.top), width = n(this.style.width), height = n(this.style.height);
    return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top } as DOMRect;
  };
});
afterEach(() => {
  cleanup();
  // nothing may stay subscribed to the shared 1 s ticker once a screen is gone
  expect(tickerCount()).toBe(0);
  HTMLElement.prototype.getBoundingClientRect = origRect;
});

function setup(opts: { cameras?: Camera[]; stored?: number[]; multi?: boolean | null; snaps?: { [id: number]: string } } = {}) {
  const cameras = opts.cameras || [cam(1), cam(2), cam(3), cam(4), cam(5), cam(6)];
  if (opts.stored) localStorage.setItem(MULTIVIEW_IDS_KEY, JSON.stringify(opts.stored));
  const multi = opts.multi === undefined ? false : opts.multi;
  if (multi !== null) localStorage.setItem(MULTI_VIDEO_KEY, JSON.stringify(multi));
  const sessions: FakeSession[] = [];
  const createSession = vi.fn((_c: unknown, camera: Camera, o: { audio: boolean }) => {
    const s = new FakeSession(camera, o);
    sessions.push(s);
    return s as any;
  });
  const tiles: FakeTile[] = [];
  const createCanvasTile = vi.fn((track: any, canvas: HTMLCanvasElement) => {
    let finish: () => void = () => {};
    const done = new Promise<void>((r) => { finish = r; });
    const t = { track, canvas, start: vi.fn(), stop: vi.fn(() => done), finish: () => finish() };
    tiles.push(t);
    return t;
  });
  const snapListeners: Array<() => void> = [];
  const snapshots = {
    urls: { ...(opts.snaps || {}) } as { [id: number]: string },
    failed: {} as { [id: number]: boolean },
    get(id: number) { return this.urls[id] || null; },
    hasFailed(id: number) { return !!this.failed[id]; },
    // like SnapshotCache: due 59 s after the last attempt
    attempts: {} as { [id: number]: number },
    nextRefreshAt(id: number) { return this.attempts[id] === undefined ? null : this.attempts[id] + 59000; },
    refresh: vi.fn(async (ids: number[]) => {
      const t = Date.now();
      ids.forEach((id) => { if (snapshots.attempts[id] === undefined || t - snapshots.attempts[id] >= 59000) snapshots.attempts[id] = t; });
    }),
    subscribe(cb: () => void) { snapListeners.push(cb); return () => { snapListeners.splice(snapListeners.indexOf(cb), 1); }; },
    set(id: number, url: string) { this.urls[id] = url; snapListeners.slice().forEach((l) => l()); },
    fail(id: number) { this.failed[id] = true; snapListeners.slice().forEach((l) => l()); },
  };
  const ctx = { client: {}, cameras, locations: [], snapshots } as unknown as AppContextValue;
  const renderRoute = (active: boolean) => (route: Route, routeActive: boolean) => {
    if (route.name === 'multiview') {
      return <MultiView active={active && routeActive} createSession={createSession} createCanvasTile={createCanvasTile} />;
    }
    if (route.name === 'multiviewPicker') return <MultiViewPicker active={routeActive} />;
    if (route.name === 'live') return <div data-testid="live">{'live ' + route.cameraId}</div>;
    return null;
  };
  const ui = (active: boolean) => (
    <AppContext.Provider value={ctx}>
      <ScreenStack initial={{ name: 'multiview' }} render={renderRoute(active)} />
    </AppContext.Provider>
  );
  const r = render(ui(true));
  const bySession = (id: number) => sessions.filter((s) => s.camera.id === id).slice(-1)[0];
  const tileEl = (id: number) => r.container.querySelector('[data-camera-id="' + id + '"]') as HTMLElement;
  const shared = () => r.container.querySelector('.mv-video') as HTMLVideoElement;
  const key = (k: string, code: number) => act(() => { fireEvent.keyDown(document, { key: k, keyCode: code }); });
  return { r, sessions, createSession, tiles, createCanvasTile, bySession, tileEl, shared, key, snapshots, rerender: (a: boolean) => r.rerender(ui(a)) };
}

const tileIds = (r: ReturnType<typeof render>) =>
  Array.prototype.map.call(r.container.querySelectorAll('.mv-tile'), (el: HTMLElement) => Number(el.getAttribute('data-camera-id')));

describe('MultiView', () => {
  it('has no siren button, even for cameras with a siren', () => {
    const { r } = setup({ cameras: [1, 2, 3, 4].map((i) => ({ ...cam(i), hasSiren: true })) });
    expect(r.container.querySelector('#live-siren')).toBeNull();
    expect(r.container.textContent).not.toContain('Siren');
  });

  it('creates one silent session per tile and disables their audio tracks', () => {
    const { sessions } = setup();
    expect(sessions).toHaveLength(4);
    for (const s of sessions) {
      expect(s.options.audio).toBe(false);
      expect(s.start).toHaveBeenCalledTimes(1);
    }
    act(() => sessions.forEach((s) => s.goLive()));
    for (const s of sessions) expect(s.stream.audio.enabled).toBe(false);
    for (const v of Array.prototype.slice.call(document.querySelectorAll('video'))) expect((v as HTMLVideoElement).muted).toBe(true);
  });

  describe('Review Focus 5: which cameras', () => {
    it('drops stored ids that no longer exist and rewrites storage', () => {
      const { r } = setup({ cameras: [cam(1), cam(2), cam(3)], stored: [1, 999, 3] });
      expect(tileIds(r)).toEqual([1, 3]);
      expect(JSON.parse(localStorage.getItem(MULTIVIEW_IDS_KEY) as string)).toEqual([1, 3]);
    });

    it('an account with one camera gets one tile, as large as a 16:9 picture fits, centred', () => {
      const { r, sessions, tileEl } = setup({ cameras: [cam(1)] });
      expect(tileIds(r)).toEqual([1]);
      expect(sessions).toHaveLength(1);
      const t = tileEl(1);
      const [one] = tileRects(1);
      expect(t.style.left).toBe(one.left + 'px');
      expect(t.style.top).toBe(one.top + 'px');
      expect(t.style.width).toBe(one.width + 'px');
      expect(t.style.height).toBe(one.height + 'px');
      expect(one.height).toBe(GRID_AREA.height);
    });

    it('no stored ids → the first 4 cameras', () => {
      const { r } = setup();
      expect(tileIds(r)).toEqual([1, 2, 3, 4]);
    });

    it('two cameras sit side by side; three are 2+1', () => {
      const two = setup({ cameras: [cam(1), cam(2)] });
      const a = two.tileEl(1).style, b = two.tileEl(2).style;
      expect(a.top).toBe(b.top);
      expect(parseFloat(b.left)).toBeGreaterThan(parseFloat(a.left) + parseFloat(a.width) - 1);
      cleanup();
      localStorage.clear();
      const three = setup({ cameras: [cam(1), cam(2), cam(3)] });
      const t1 = three.tileEl(1).style, t2 = three.tileEl(2).style, t3 = three.tileEl(3).style;
      expect(t1.top).toBe(t2.top);
      expect(parseFloat(t3.top)).toBeGreaterThan(parseFloat(t1.top));
    });
  });

  it('moving focus right moves the shared video to the next tile without restarting any session', () => {
    const { sessions, shared, tileEl, key, bySession, createSession } = setup({ multi: true });
    act(() => sessions.forEach((s) => s.goLive()));
    const video = shared();
    expect(video.srcObject).toBe(bySession(1).stream);
    expect(video.style.left).toBe(tileEl(1).style.left);
    expect(video.style.top).toBe(tileEl(1).style.top);
    expect(tileEl(1).classList.contains('focused')).toBe(true);

    key('ArrowRight', 39);

    expect(tileEl(2).classList.contains('focused')).toBe(true);
    expect(shared()).toBe(video);
    expect(video.srcObject).toBe(bySession(2).stream);
    expect(video.style.left).toBe(tileEl(2).style.left);
    expect(createSession).toHaveBeenCalledTimes(4);
    for (const s of sessions) {
      expect(s.start).toHaveBeenCalledTimes(1);
      expect(s.stop).not.toHaveBeenCalled();
    }
    expect(document.querySelectorAll('.mv-video')).toHaveLength(1);
  });

  it('OK on a tile opens single live view', () => {
    const { r, tileEl } = setup();
    fireEvent.click(tileEl(3));
    expect(r.getByTestId('live').textContent).toBe('live 3');
  });

  describe('canvas path (canPlayManyVideos() === false) — Ruling 1', () => {
    it('the first tile holds the shared video; the others draw to canvases', () => {
      const { r, sessions, tiles, tileEl, bySession, shared } = setup({ multi: false });
      act(() => sessions.forEach((s) => s.goLive()));
      expect(r.container.querySelectorAll('video')).toHaveLength(1);
      expect(shared().srcObject).toBe(bySession(1).stream);
      expect(shared().style.left).toBe(tileEl(1).style.left);
      expect(tileEl(1).querySelector('canvas')).toBeNull();
      for (const id of [2, 3, 4]) expect(tileEl(id).querySelector('canvas')).toBeTruthy();
      expect(tiles.map((t) => t.track)).toEqual([2, 3, 4].map((id) => bySession(id).stream.video));
      for (const t of tiles) {
        expect(t.start).toHaveBeenCalledTimes(1);
        expect(t.stop).not.toHaveBeenCalled();
        expect(t.canvas.tagName).toBe('CANVAS');
      }
    });

    it('focus moves only the highlight: the video stays on the first tile, no session or canvas restarts', () => {
      const { sessions, tiles, key, bySession, shared, tileEl, createSession } = setup({ multi: false });
      act(() => sessions.forEach((s) => s.goLive()));
      const v = shared();
      const videoTrack1 = bySession(1).stream.video;
      for (const [k, code, id] of [['ArrowRight', 39, 2], ['ArrowDown', 40, 4], ['ArrowLeft', 37, 3], ['ArrowUp', 38, 1], ['ArrowRight', 39, 2]] as Array<[string, number, number]>) {
        key(k, code);
        expect(tileEl(id).classList.contains('focused')).toBe(true);
        expect(shared()).toBe(v);
        expect(v.srcObject).toBe(bySession(1).stream);
        expect(v.style.left).toBe(tileEl(1).style.left);
        expect(v.style.top).toBe(tileEl(1).style.top);
      }
      expect(createSession).toHaveBeenCalledTimes(4);
      for (const s of sessions) {
        expect(s.start).toHaveBeenCalledTimes(1);
        expect(s.stop).not.toHaveBeenCalled();
      }
      // the video tile's track is never drawn (grabFrame on it kills webOS 5); the canvases never restart
      expect(tiles.filter((t) => t.track === videoTrack1)).toHaveLength(0);
      expect(tiles).toHaveLength(3);
      for (const t of tiles) expect(t.stop).not.toHaveBeenCalled();
    });

    it('OK on a canvas tile still opens single live view', () => {
      const { r, tileEl, key } = setup({ multi: false });
      key('ArrowRight', 39);
      fireEvent.click(tileEl(2));
      expect(r.getByTestId('live').textContent).toBe('live 2');
    });

    it('the first camera in the chosen order holds the video', () => {
      const { bySession, sessions, shared, tileEl } = setup({ multi: false, stored: [3, 1] });
      act(() => sessions.forEach((s) => s.goLive()));
      expect(shared().srcObject).toBe(bySession(3).stream);
      expect(tileEl(3).querySelector('canvas')).toBeNull();
      expect(tileEl(1).querySelector('canvas')).toBeTruthy();
    });

    it('a restarted session gets a new canvas tile for its new track', () => {
      const { sessions, tiles, bySession } = setup({ multi: false });
      act(() => sessions.forEach((s) => s.goLive()));
      const s3 = bySession(3);
      const old = tiles.filter((t) => t.track === s3.stream.video)[0];
      act(() => { s3.stream = new FakeStream('again'); s3.emit('live'); });
      expect(old.stop).toHaveBeenCalled();
      expect(tiles.filter((t) => t.track === s3.stream.video)).toHaveLength(1);
    });

    it('every session and canvas tile stops when the screen goes inactive, and restarts when active', () => {
      const { sessions, tiles, rerender, createSession } = setup({ multi: false });
      act(() => sessions.forEach((s) => s.goLive()));
      rerender(false);
      for (const s of sessions) expect(s.stop).toHaveBeenCalledTimes(1);
      for (const t of tiles) expect(t.stop).toHaveBeenCalled();
      rerender(true);
      expect(createSession).toHaveBeenCalledTimes(8);
      for (const s of sessions.slice(4)) expect(s.start).toHaveBeenCalledTimes(1);
    });

    it('stops every session on unmount', () => {
      const { r, sessions } = setup({ multi: false });
      act(() => { r.unmount(); });
      for (const s of sessions) expect(s.stop).toHaveBeenCalledTimes(1);
    });
  });

  it('canPlayManyVideos() === true: non-focused tiles get their own videos', () => {
    const { r, sessions, tiles, tileEl, bySession } = setup({ multi: true });
    act(() => sessions.forEach((s) => s.goLive()));
    expect(r.container.querySelectorAll('canvas')).toHaveLength(0);
    expect(tiles).toHaveLength(0);
    expect(tileEl(1).querySelector('video')).toBeNull();
    for (const id of [2, 3, 4]) {
      const v = tileEl(id).querySelector('video') as HTMLVideoElement;
      expect(v.srcObject).toBe(bySession(id).stream);
      expect(v.muted).toBe(true);
    }
  });

  describe('flavor (Ruling 3)', () => {
    afterEach(() => { delete (globalThis as any).__FLAVOR__; });

    it('legacy build: never probes and never plays a second video, even when a probe once said true', () => {
      (globalThis as any).__FLAVOR__ = 'legacy';
      expect(initialMultiVideo()).toBe(false);
      for (const stored of [null, true] as Array<boolean | null>) {
        cleanup();
        localStorage.clear();
        const { r, sessions } = setup({ multi: stored });
        act(() => sessions.forEach((s) => s.goLive()));
        expect(r.container.querySelectorAll('.mv-tile video')).toHaveLength(0);
        expect(localStorage.getItem(MULTI_VIDEO_KEY)).toBe(stored === null ? null : 'true');
      }
    });

    it('modern build: uses the remembered probe answer, null when never probed', () => {
      (globalThis as any).__FLAVOR__ = 'modern';
      expect(initialMultiVideo()).toBeNull();
      localStorage.setItem(MULTI_VIDEO_KEY, 'true');
      expect(initialMultiVideo()).toBe(true);
      localStorage.setItem(MULTI_VIDEO_KEY, 'false');
      expect(initialMultiVideo()).toBe(false);
    });
  });

  /**
   * webOS 5 (measured on the 77" TV): drawing live frames into canvases (ImageCapture.grabFrame +
   * drawImage) leaked ~55 MB of renderer memory per multi-view visit that GC never returned, and
   * multi-view with canvas tiles restarted the app ~1 visit in 7 (0 in 20 without ImageCapture).
   * So the legacy build plays only the shared video live and shows the latest snapshot elsewhere.
   */
  describe('legacy build: one live tile, still pictures for the others', () => {
    beforeEach(() => { (globalThis as any).__FLAVOR__ = 'legacy'; });
    afterEach(() => { delete (globalThis as any).__FLAVOR__; vi.useRealTimers(); });

    it("the live tile's <video> lies exactly over its 16:9 tile", () => {
      const { sessions, shared, tileEl } = setup();
      act(() => sessions[0].goLive());
      const v = shared().style, t = tileEl(1).style;
      expect([v.left, v.top, v.width, v.height]).toEqual([t.left, t.top, t.width, t.height]);
      expect(Math.abs(parseFloat(t.width) - (parseFloat(t.height) * 16) / 9)).toBeLessThanOrEqual(1);
    });

    it('starts a live session only for the first tile and draws no canvases', () => {
      const { r, sessions, createCanvasTile, shared } = setup();
      expect(sessions.map((s) => s.camera.id)).toEqual([1]);
      act(() => sessions[0].goLive());
      expect(shared().srcObject).toBe(sessions[0].stream);
      expect(r.container.querySelectorAll('canvas')).toHaveLength(0);
      expect(createCanvasTile).not.toHaveBeenCalled();
    });

    it('the other tiles show their latest snapshot, updated when a new one arrives', () => {
      const { tileEl, snapshots } = setup();
      expect(tileEl(2).querySelector('img')).toBeNull();
      act(() => snapshots.set(2, 'blob:two'));
      expect((tileEl(2).querySelector('img.mv-media') as HTMLImageElement).getAttribute('src')).toBe('blob:two');
      act(() => snapshots.set(2, 'blob:two-b'));
      expect((tileEl(2).querySelector('img.mv-media') as HTMLImageElement).getAttribute('src')).toBe('blob:two-b');
      expect(tileEl(2).querySelector('.mv-status')).toBeNull();
    });

    // The cache is asked every second (shared ticker) and fetches each camera only when it is due,
    // so a still changes exactly when its SNAPSHOT badge says.
    it("asks for the still tiles' snapshots at once and on the 1 s ticker while active, not while inactive", () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
      const { snapshots, rerender } = setup();
      expect(snapshots.refresh).toHaveBeenCalledTimes(1);
      expect(snapshots.refresh.mock.calls[0][0]).toEqual([2, 3, 4]);
      act(() => { vi.advanceTimersByTime(STILL_REFRESH_MS); });
      expect(snapshots.refresh.mock.calls.length).toBeGreaterThanOrEqual(STILL_REFRESH_MS / 1000);
      expect(snapshots.refresh.mock.calls.every((c: any[]) => String(c[0]) === '2,3,4')).toBe(true);
      const n = snapshots.refresh.mock.calls.length;
      rerender(false);
      act(() => { vi.advanceTimersByTime(STILL_REFRESH_MS * 3); });
      expect(snapshots.refresh).toHaveBeenCalledTimes(n);
    });

    it('every still tile has a SNAPSHOT badge counting down to its next picture; the live tile has none', () => {
      vi.useFakeTimers();
      const { tileEl, snapshots } = setup({ snaps: { 2: 'blob:2', 3: 'blob:3', 4: 'blob:4' } });
      act(() => { vi.advanceTimersByTime(1000); });
      expect(tileEl(1).querySelector('.snap-badge')).toBeNull();
      for (const id of [2, 3, 4]) expect(tileEl(id).querySelector('.snap-badge')!.textContent).toBe('SNAPSHOT · updates in 0:58');
      act(() => { vi.advanceTimersByTime(20000); });
      expect(tileEl(2).querySelector('.snap-badge')!.textContent).toBe('SNAPSHOT · updates in 0:38');
      act(() => snapshots.fail(3));
      expect(tileEl(3).querySelector('.snap-badge')!.textContent).toBe('SNAPSHOT');
    });

    it('OK on a still tile opens single live view', () => {
      const { r, key } = setup();
      key('ArrowRight', 39);
      key('Enter', 13);
      expect(r.getByTestId('live').textContent).toBe('live 2');
    });

    it('shows a cached snapshot on the first render', () => {
      const { tileEl } = setup({ snaps: { 3: 'blob:three' } });
      expect((tileEl(3).querySelector('img.mv-media') as HTMLImageElement).getAttribute('src')).toBe('blob:three');
    });

    it('a still tile whose snapshot failed says so instead of waiting forever', () => {
      const { tileEl, snapshots } = setup();
      expect(tileEl(2).textContent).toContain('Waiting for a picture…');
      act(() => snapshots.fail(2));
      expect(tileEl(2).textContent).toContain('No picture right now');
      expect(tileEl(2).textContent).not.toContain('Privacy');
    });

    it('the still tiles refresh at the shared snapshot rate', () => {
      expect(STILL_REFRESH_MS).toBe(SNAPSHOT_REFRESH_MS);
    });

    it('says which camera plays live', () => {
      const { r } = setup();
      expect(r.container.textContent).toContain(MULTIVIEW_STILLS_NOTE);
    });

    // Final review, finding 4: a covered multi-view does not re-render for new snapshots; it
    // catches up when it is on top again.
    // (Final review 2, item 7: tile 2, highlighted, is the live tile on return; tile 3 stays a still.)
    it('ignores new snapshots while covered and shows the latest once back on top', () => {
      const { r, tileEl, snapshots, key } = setup({ snaps: { 3: 'blob:three' } });
      key('ArrowRight', 39);
      key('Enter', 13);
      expect(r.getByTestId('live').textContent).toBe('live 2');
      act(() => snapshots.set(3, 'blob:three-b'));
      expect((tileEl(3).querySelector('img.mv-media') as HTMLImageElement).getAttribute('src')).toBe('blob:three');
      key('GoBack', 461);
      expect(r.queryByTestId('live')).toBeNull();
      expect((tileEl(3).querySelector('img.mv-media') as HTMLImageElement).getAttribute('src')).toBe('blob:three-b');
    });
  });

  describe('unknown capability: probes once with the second tile', () => {
    beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }));
    afterEach(() => vi.useRealTimers());

    it('the second tile tries a video; no picture in 3 s → canvases, remembered; that session restarts once', async () => {
      const { sessions, tileEl, bySession } = setup({ multi: null });
      expect(tileEl(2).querySelector('video')).toBeTruthy();
      expect(tileEl(3).querySelector('canvas')).toBeTruthy();
      act(() => sessions.forEach((s) => s.goLive()));
      const s2 = bySession(2);
      expect((tileEl(2).querySelector('video') as HTMLVideoElement).srcObject).toBe(s2.stream);
      await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
      expect(localStorage.getItem(MULTI_VIDEO_KEY)).toBe('false');
      expect(tileEl(2).querySelector('video')).toBeNull();
      expect(tileEl(2).querySelector('canvas')).toBeTruthy();
      // the probed track was in a <video>: the session restarts once for a fresh track
      expect(s2.stop).toHaveBeenCalledTimes(1);
      expect(s2.start).toHaveBeenCalledTimes(2);
      for (const id of [1, 3, 4]) {
        expect(bySession(id).stop).not.toHaveBeenCalled();
        expect(bySession(id).start).toHaveBeenCalledTimes(1);
      }
    });

    it('no CanvasTile is ever created with a track a probe video showed', async () => {
      const { sessions, tileEl, bySession, tiles } = setup({ multi: null });
      act(() => sessions.forEach((s) => s.goLive()));
      const s2 = bySession(2);
      const probed: any[] = [];
      const note = () => {
        const v = tileEl(2).querySelector('video') as HTMLVideoElement | null;
        if (v && v.srcObject) probed.push((v.srcObject as any).video);
      };
      note();
      // Ring cuts the probe tile's session once during the probe: the video gets a second track
      act(() => { s2.stream = new FakeStream('again'); s2.emit('live'); });
      note();
      await act(async () => { await vi.advanceTimersByTimeAsync(3100); });
      expect(probed).toHaveLength(2);
      for (const t of tiles) expect(probed).not.toContain(t.track);
      // the restarted session's fresh track is drawn
      act(() => s2.goLive());
      const drawn = tiles.filter((t) => t.track === s2.stream.video);
      expect(drawn).toHaveLength(1);
      expect(drawn[0].start).toHaveBeenCalled();
    });

    it('a second video that plays → videos everywhere, remembered', async () => {
      const { sessions, tileEl } = setup({ multi: null });
      act(() => sessions.forEach((s) => s.goLive()));
      const v = tileEl(2).querySelector('video') as HTMLVideoElement;
      Object.defineProperty(v, 'readyState', { configurable: true, get: () => 2 });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(localStorage.getItem(MULTI_VIDEO_KEY)).toBe('true');
      for (const id of [2, 3, 4]) expect(tileEl(id).querySelector('video')).toBeTruthy();
    });

    // Review (Task 17b round 1): LiveVideo drops its stream on blur, so a system menu opened during
    // the 3 s probe must not be read as "this TV cannot play a second video".
    it('losing window focus mid-probe stores nothing; the probe runs again once focus is back', async () => {
      const { sessions, tileEl } = setup({ multi: null });
      act(() => sessions.forEach((s) => s.goLive()));
      act(() => { window.dispatchEvent(new Event('blur')); });
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(localStorage.getItem(MULTI_VIDEO_KEY)).toBeNull();
      expect(tileEl(2).querySelector('video')).toBeTruthy();
      act(() => { window.dispatchEvent(new Event('focus')); });
      const v = tileEl(2).querySelector('video') as HTMLVideoElement;
      Object.defineProperty(v, 'readyState', { configurable: true, get: () => 2 });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(localStorage.getItem(MULTI_VIDEO_KEY)).toBe('true');
    });

    it('leaving the screen mid-probe stores nothing', async () => {
      const { sessions, rerender } = setup({ multi: null });
      act(() => sessions.forEach((s) => s.goLive()));
      rerender(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(localStorage.getItem(MULTI_VIDEO_KEY)).toBeNull();
    });
  });

  it('shows the camera name and the connecting / unavailable state per tile', () => {
    const { r, bySession } = setup();
    expect(r.getByText('Cam 2')).toBeTruthy();
    expect(r.getAllByText('Connecting…').length).toBe(4);
    act(() => bySession(2).emit('unavailable', 'offline'));
    expect(r.getByText('This camera is offline.')).toBeTruthy();
  });

  it('shows the multi-view note and a Choose cameras button', () => {
    const { r } = setup();
    expect(MULTIVIEW_NOTE).toBe(NOTE);
    expect(r.getByText(NOTE)).toBeTruthy();
    expect(r.getByText('Choose cameras')).toBeTruthy();
  });
});

describe('MultiViewPicker', () => {
  const rows = (r: ReturnType<typeof render>) =>
    Array.prototype.slice.call(r.container.querySelectorAll('[data-route="multiviewPicker"] [role="checkbox"]')) as HTMLElement[];
  /** Task 19: a click (OK) squashes for 90 ms before its action runs. */
  const click = async (el: Element) => { act(() => { fireEvent.click(el); }); await afterPress(); };
  const checked = (r: ReturnType<typeof render>) =>
    rows(r).filter((el) => el.getAttribute('aria-checked') === 'true').map((el) => el.textContent);

  it('lists every camera with the current tiles ticked; refuses a 5th; Done saves and returns', async () => {
    const { r, createSession } = setup();
    await click(r.getByText('Choose cameras'));
    expect(rows(r)).toHaveLength(6);
    expect(checked(r)).toEqual(['Cam 1', 'Cam 2', 'Cam 3', 'Cam 4'].map((n) => expect.stringContaining(n)));
    const row = (name: string) => rows(r).filter((el) => (el.textContent || '').indexOf(name) >= 0)[0];
    expect(row('Cam 1').querySelector('.rs-icon')).toBeTruthy();

    await click(row('Cam 5'));
    expect(row('Cam 5').getAttribute('aria-checked')).toBe('false');
    expect(checked(r)).toHaveLength(4);

    await click(row('Cam 2'));
    await click(row('Cam 5'));
    expect(row('Cam 2').getAttribute('aria-checked')).toBe('false');
    expect(row('Cam 5').getAttribute('aria-checked')).toBe('true');

    await click(r.getByText('Done'));
    await afterExit(); // Task 19: the picker plays its exit, then unmounts
    expect(JSON.parse(localStorage.getItem(MULTIVIEW_IDS_KEY) as string)).toEqual([1, 3, 4, 5]);
    expect(r.container.querySelector('[data-route="multiviewPicker"]')).toBeNull();
    expect(tileIds(r)).toEqual([1, 3, 4, 5]);
    // the old sessions stopped while the picker was open; new ones for the new cameras
    const last4 = createSession.mock.calls.slice(-4).map((c) => (c[1] as Camera).id);
    expect(last4).toEqual([1, 3, 4, 5]);
  });

  it('says the highlighted camera plays most smoothly where the smooth tile follows it, and saves in the order chosen', async () => {
    const { r } = setup({ multi: true });
    await click(r.getByText('Choose cameras'));
    expect(r.getByText('The highlighted camera plays most smoothly.')).toBeTruthy();
    expect(r.container.textContent).not.toContain('The first camera you choose');
    const row = (name: string) => rows(r).filter((el) => (el.textContent || '').indexOf(name) >= 0)[0];
    await click(row('Cam 1'));
    await click(row('Cam 6'));
    await click(r.getByText('Done'));
    expect(JSON.parse(localStorage.getItem(MULTIVIEW_IDS_KEY) as string)).toEqual([2, 3, 4, 6]);
    expect(tileIds(r)).toEqual([2, 3, 4, 6]);
  });

  // Final review 2, item 10: on the canvas path the shared video stays on the first tile.
  it('canvas path (one video at a time) or never probed: says the first camera chosen plays most smoothly', async () => {
    for (const multi of [false, null] as Array<boolean | null>) {
      cleanup();
      localStorage.clear();
      const { r } = setup({ multi });
      await click(r.getByText('Choose cameras'));
      expect(r.getByText('The first camera you choose plays most smoothly.')).toBeTruthy();
      expect(r.container.textContent).not.toContain('The highlighted camera');
    }
  });

  it('legacy build (the live tile follows the highlight): says the highlighted camera', async () => {
    (globalThis as any).__FLAVOR__ = 'legacy';
    try {
      const { r } = setup();
      await click(r.getByText('Choose cameras'));
      expect(r.getByText('The highlighted camera plays most smoothly.')).toBeTruthy();
      expect(r.container.textContent).not.toContain('The first camera you choose');
    } finally {
      delete (globalThis as any).__FLAVOR__;
    }
  });

  it('Done is refused with nothing ticked', async () => {
    const { r } = setup({ cameras: [cam(1), cam(2)] });
    await click(r.getByText('Choose cameras'));
    for (const el of rows(r)) await click(el);
    expect(checked(r)).toHaveLength(0);
    await click(r.getByText('Done'));
    await afterExit(); // a closing picker would be gone by now
    expect(r.container.querySelector('[data-route="multiviewPicker"]')).toBeTruthy();
    expect(localStorage.getItem(MULTIVIEW_IDS_KEY)).toBeNull();
  });
});

describe('MultiView signal and privacy cover', () => {
  it('shows a labelled badge in each tile that has a level', () => {
    const { r } = setup({ cameras: [{ ...cam(1), signal: { rssi: -50, level: 'strong' } }, cam(2)] });
    expect(r.container.querySelectorAll('.mv-tile .signal').length).toBe(1);
    expect(r.getByText('Wi-Fi: Strong')).toBeTruthy();
  });

  it('a tile with a closed cover shows the label and creates no session', () => {
    const { r, sessions, createSession } = setup({ cameras: [{ ...cam(1), privacyCover: true }, cam(2)] });
    expect(r.getByText('Privacy Cover is Closed')).toBeTruthy();
    expect(sessions.map((s) => s.camera.id)).toEqual([2]);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect(r.container.querySelectorAll('.mv-status').length).toBe(2);
  });
});

describe('MultiView auto-hiding labels', () => {
  const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  const labels = (r: ReturnType<typeof render>) => (r.container.querySelector('.mv') as HTMLElement).getAttribute('data-labels');
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('tile names hide after 4 s; the first key only reveals them, the next moves focus', () => {
    const { r, key } = setup({ cameras: [cam(1), cam(2)] });
    expect(labels(r)).toBe('visible');
    tick(4000);
    expect(labels(r)).toBe('hidden');
    const focused = () => (r.container.querySelector('.mv-tile.focused') as HTMLElement).getAttribute('data-camera-id');
    expect(focused()).toBe('1');
    key('ArrowRight', 39);
    expect(labels(r)).toBe('visible');
    expect(focused()).toBe('1');
    key('ArrowRight', 39);
    expect(focused()).toBe('2');
  });

  // Owner (Task 27 fix round 3): the bottom bar reserves no space; it lies over the tiles along the
  // bottom edge and shows and hides with the tile labels.
  it('the bottom bar is an overlay that shows and hides with the labels', () => {
    const { r, key } = setup({ cameras: [cam(1), cam(2), cam(3), cam(4)] });
    const bar = () => r.container.querySelector('.mv-bar') as HTMLElement;
    expect(bar().classList.contains('is-hidden')).toBe(false);
    tick(4000);
    expect(bar().classList.contains('is-hidden')).toBe(true);
    key('ArrowRight', 39);
    expect(bar().classList.contains('is-hidden')).toBe(false);
    // the tiles go down to the screen's 24 px edge: the bar does not take their space
    const bottom = Math.max(...Array.prototype.map.call(r.container.querySelectorAll('.mv-tile'), (t: HTMLElement) => parseFloat(t.style.top) + parseFloat(t.style.height)) as number[]);
    expect(bottom).toBe(1080 - 24);
  });

  it('while the bar shows, the bottom row badges and Wi-Fi signal are lifted above it; they drop back when it hides', () => {
    const { r } = setup({ cameras: [cam(1), cam(2), cam(3), cam(4)] });
    const tile = (id: number) => r.container.querySelector('[data-camera-id="' + id + '"]') as HTMLElement;
    expect(tile(3).classList.contains('lifted')).toBe(true);
    expect(tile(4).classList.contains('lifted')).toBe(true);
    expect(tile(4).style.getPropertyValue('--lift')).toBe('112px');
    expect(tile(1).classList.contains('lifted')).toBe(false);
    tick(4000);
    expect(tile(3).classList.contains('lifted')).toBe(false);
    expect(tile(4).classList.contains('lifted')).toBe(false);
  });

  it('Down from the bottom row reaches Choose cameras, which keeps the bar shown; Up goes back to the tiles', () => {
    const { r, key } = setup({ cameras: [cam(1), cam(2), cam(3), cam(4)] });
    const choose = r.container.querySelector('#mv-choose') as HTMLElement;
    // jsdom has no layout: the button sits in the bar along the bottom edge
    choose.getBoundingClientRect = () => ({ left: 72, top: 980, width: 380, height: 72, right: 452, bottom: 1052, x: 72, y: 980, toJSON() { return {}; } }) as DOMRect;
    const focused = () => r.container.querySelector('.focused') as HTMLElement;
    key('ArrowDown', 40); // tile 1 -> tile 3
    expect(focused().getAttribute('data-camera-id')).toBe('3');
    key('ArrowDown', 40);
    expect(focused().id).toBe('mv-choose');
    tick(10000);
    expect((r.container.querySelector('.mv-bar') as HTMLElement).classList.contains('is-hidden')).toBe(false);
    key('ArrowUp', 38);
    expect(focused().classList.contains('mv-tile')).toBe(true);
    tick(4000);
    expect((r.container.querySelector('.mv-bar') as HTMLElement).classList.contains('is-hidden')).toBe(true);
  });

  it('status messages (privacy cover) never hide', () => {
    const { r } = setup({ cameras: [{ ...cam(1), privacyCover: true }, cam(2)] });
    tick(10000);
    expect(r.container.querySelector('.mv-status')!.closest('.is-hidden')).toBeNull();
    expect(r.container.querySelector('.mv-name')!.classList.contains('is-hidden')).toBe(true);
  });
});

/**
 * Task 22 (spike-smooth-tile.md, webOS 23): the TV's one hardware decoder goes to whichever stream
 * decodes first. Swap order that worked 6/6: stop the hardware tile and the target, start the
 * target, wait for its first frame, only then start the old tile.
 */
describe('smooth tile follows the highlight (modern, several videos)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  /** Hover moves focus like the Magic Remote pointer (no key, so the auto-hide never swallows it). */
  function live(opts: { order?: number[] } = {}) {
    const h = setup({ multi: true });
    const focusTile = (id: number) => act(() => { fireEvent.mouseOver(h.tileEl(id)); });
    for (const id of opts.order || [1, 2, 3, 4]) act(() => h.bySession(id).goLive());
    callLog = [];
    return { ...h, focusTile };
  }
  const label = (h: ReturnType<typeof setup>, id: number) => (h.tileEl(id).querySelector('.mv-swap') as HTMLElement | null);

  it('a 2 s rest on another tile swaps; 1.9 s does not, and moving on cancels', async () => {
    const h = live();
    h.focusTile(3);
    await advance(1900);
    h.focusTile(4);
    await advance(1900);
    expect(callLog).toEqual([]);
    await advance(100);
    expect(callLog).toEqual(['stop 1', 'stop 4', 'start 4']);
  });

  it('a 2 s rest after a remote key also swaps', async () => {
    const h = live();
    h.key('ArrowRight', 39);
    expect(h.tileEl(2).classList.contains('focused')).toBe(true);
    await advance(2000);
    expect(callLog).toEqual(['stop 1', 'stop 2', 'start 2']);
  });

  it('resting on the smooth tile itself, or on the bottom bar, does nothing', async () => {
    const h = live();
    h.focusTile(2);
    h.focusTile(1);
    await advance(10000);
    h.focusTile(3);
    act(() => { fireEvent.mouseOver(h.r.container.querySelector('#mv-choose') as HTMLElement); });
    await advance(10000);
    expect(callLog).toEqual([]);
  });

  it('order: stop old, stop target, start target, wait for its first frame, then start old', async () => {
    const h = live();
    h.focusTile(3);
    await advance(2000);
    expect(callLog).toEqual(['stop 1', 'stop 3', 'start 3']);
    await advance(9000);
    expect(callLog).toEqual(['stop 1', 'stop 3', 'start 3']); // the old tile waits
    act(() => h.bySession(3).goLive());
    await advance(0);
    expect(callLog).toEqual(['stop 1', 'stop 3', 'start 3', 'start 1']);
  });

  it("the target's first frame can also come from its <video> (loadeddata)", async () => {
    const h = live();
    h.focusTile(3);
    await advance(2000);
    const s3 = h.bySession(3);
    s3.stream = new FakeStream('again'); // a track, but no frames counted by the stats yet
    act(() => s3.emit('connecting'));
    const v = h.shared(); // the focused tile shows its stream in the shared video
    expect(v.srcObject).toBe(s3.stream);
    act(() => { v.dispatchEvent(new Event('loadeddata')); });
    await advance(0);
    expect(callLog.slice(-1)).toEqual(['start 1']);
  });

  it('no first frame within 10 s: the old tile starts anyway', async () => {
    const h = live();
    h.focusTile(2);
    await advance(2000);
    await advance(9900);
    expect(callLog).not.toContain('start 1');
    await advance(100);
    expect(callLog.slice(-1)).toEqual(['start 1']);
  });

  it('the target then counts as the smooth tile: resting on it again does nothing', async () => {
    const h = live();
    h.focusTile(2);
    await advance(2000);
    act(() => h.bySession(2).goLive());
    await advance(0);
    act(() => h.bySession(1).goLive());
    callLog = [];
    h.focusTile(4);
    h.focusTile(2);
    await advance(20000);
    expect(callLog).toEqual([]);
  });

  it('at most one swap every 5 s', async () => {
    const h = live();
    h.focusTile(2);
    await advance(2000); // swap 1 starts
    act(() => h.bySession(2).goLive()); // ...and ends at once
    await advance(0);
    act(() => h.bySession(1).goLive());
    callLog = [];
    h.focusTile(3);
    await advance(2000); // rested, but only 2 s since swap 1 began
    expect(callLog).toEqual([]);
    await advance(2900);
    expect(callLog).toEqual([]);
    await advance(100); // 5 s after swap 1 began
    expect(callLog).toEqual(['stop 2', 'stop 3', 'start 3']);
  });

  it('never during a swap: one swap is queued and the latest highlighted tile wins', async () => {
    const h = live();
    h.focusTile(2);
    await advance(2000); // swap to 2 starts; 2 has no frame yet
    h.focusTile(3);
    await advance(2000); // queued: 3
    h.focusTile(4);
    await advance(2000); // queued: 4 (replaces 3)
    await advance(3000);
    expect(callLog).toEqual(['stop 1', 'stop 2', 'start 2']); // nothing new while swap 1 runs
    act(() => h.bySession(2).goLive());
    await advance(0);
    expect(callLog).toEqual(['stop 1', 'stop 2', 'start 2', 'start 1', 'stop 2', 'stop 4', 'start 4']);
    expect(callLog).not.toContain('stop 3');
  });

  it('shows "Making this camera smooth…" on the target until its first frame; the old tile says Connecting…', async () => {
    const h = live();
    expect(label(h, 3)).toBeNull();
    h.focusTile(3);
    await advance(2000);
    expect(label(h, 3)!.textContent).toBe('Making this camera smooth…');
    expect(h.tileEl(3).textContent).not.toContain('Connecting…');
    expect(h.tileEl(1).querySelector('.mv-status')!.textContent).toBe('Connecting…');
    // labels auto-hide; the swap label does not
    await advance(5000);
    expect((h.r.container.querySelector('.mv') as HTMLElement).getAttribute('data-labels')).toBe('hidden');
    expect(label(h, 3)!.closest('.is-hidden')).toBeNull();
    act(() => h.bySession(3).goLive());
    await advance(0);
    expect(label(h, 3)).toBeNull();
    expect(h.r.container.textContent).not.toContain('Making this camera smooth…');
    expect(h.tileEl(1).querySelector('.mv-status')!.textContent).toBe('Connecting…'); // until the old tile is back
    act(() => h.bySession(1).goLive());
    expect(h.tileEl(1).querySelector('.mv-status')).toBeNull();
  });

  // Final review 2, item 8.
  it('the target going unavailable mid-swap ends the wait: the old tile starts again and stays the smooth one, the label goes', async () => {
    const h = live();
    h.focusTile(3);
    await advance(2000);
    expect(callLog).toEqual(['stop 1', 'stop 3', 'start 3']);
    expect(label(h, 3)).toBeTruthy();
    act(() => h.bySession(3).emit('unavailable', 'offline'));
    await advance(0);
    expect(callLog).toEqual(['stop 1', 'stop 3', 'start 3', 'start 1']);
    expect(label(h, 3)).toBeNull();
    expect(h.tileEl(3).textContent).toContain('This camera is offline.');
    act(() => h.bySession(1).goLive());
    callLog = [];
    // tile 1 still has the decoder: resting on it does nothing...
    h.focusTile(1);
    await advance(6000);
    expect(callLog).toEqual([]);
    // ...and the next swap hands it over from tile 1
    h.focusTile(2);
    await advance(2000);
    expect(callLog).toEqual(['stop 1', 'stop 2', 'start 2']);
  });

  // Final review 2, item 9.
  it('a throw inside the swap still clears the label and starts the parked old tile again', async () => {
    const h = live();
    const s3 = h.bySession(3);
    s3.start.mockImplementation(() => { callLog.push('start 3'); throw new Error('boom'); });
    h.focusTile(3);
    await advance(2000);
    await advance(0);
    expect(callLog).toEqual(['stop 1', 'stop 3', 'start 3', 'start 1']);
    expect(label(h, 3)).toBeNull();
    // the scheduler is not stuck: a later rest still swaps, from tile 1 (still the smooth one)
    act(() => h.bySession(1).goLive());
    callLog = [];
    h.focusTile(2);
    await advance(5000);
    expect(callLog).toEqual(['stop 1', 'stop 2', 'start 2']);
  });

  it("the other tiles' sessions are untouched", async () => {
    const h = live();
    h.focusTile(4);
    await advance(2000);
    act(() => h.bySession(4).goLive());
    await advance(0);
    expect(callLog).toEqual(['stop 1', 'stop 4', 'start 4', 'start 1']);
    for (const id of [2, 3]) {
      expect(h.bySession(id).start).toHaveBeenCalledTimes(1);
      expect(h.bySession(id).stop).not.toHaveBeenCalled();
    }
    expect(h.createSession).toHaveBeenCalledTimes(4);
  });

  it('OK during a swap opens Live and cancels the swap: nothing starts after leaving', async () => {
    const h = live();
    h.focusTile(3);
    await advance(2000);
    h.focusTile(2);
    await advance(2000); // a second swap queued
    expect(callLog).toEqual(['stop 1', 'stop 3', 'start 3']); // tile 1 waits for 3's first frame
    expect(h.tileEl(3).querySelector('.mv-swap')).toBeTruthy();
    fireEvent.click(h.tileEl(2));
    expect(h.r.getByTestId('live').textContent).toBe('live 2');
    callLog = [];
    act(() => h.bySession(3).goLive());
    await advance(30000);
    expect(callLog.filter((c) => c.indexOf('start') === 0)).toEqual([]);
    expect(h.createSession).toHaveBeenCalledTimes(4);
  });

  it('leaving (unmount) during a swap starts nothing afterwards', async () => {
    const h = live();
    h.focusTile(3);
    await advance(2000);
    expect(callLog).toEqual(['stop 1', 'stop 3', 'start 3']);
    act(() => { h.r.unmount(); });
    callLog = [];
    await advance(30000);
    expect(callLog.filter((c) => c.indexOf('start') === 0)).toEqual([]);
  });

  it('the smooth tile is the one with the hardware decoder, when the stats say so', async () => {
    const h = setup({ multi: true });
    const focusTile = (id: number) => act(() => { fireEvent.mouseOver(h.tileEl(id)); });
    act(() => h.bySession(2).goLive()); // first to go live...
    act(() => { const s = h.bySession(3); s.goLive(); s.decoder = 'RTCVideoDecoderWebOS'; s.emit('live'); }); // ...but 3 got the decoder
    act(() => { const s = h.bySession(1); s.goLive(); s.decoder = 'FFmpeg (fallback from: RTCVideoDecoderWebOS)'; s.emit('live'); });
    callLog = [];
    focusTile(3);
    await advance(3000);
    expect(callLog).toEqual([]);
    focusTile(2);
    await advance(2000);
    expect(callLog).toEqual(['stop 3', 'stop 2', 'start 2']);
  });

  it('without decoder stats, the first tile to go live is the smooth one', async () => {
    const h = live({ order: [3, 1, 2, 4] });
    h.focusTile(1);
    await advance(2000);
    expect(callLog).toEqual(['stop 3', 'stop 1', 'start 1']);
  });

  it('no audio, ever: restarted sessions stay silent', async () => {
    const h = live();
    h.focusTile(2);
    await advance(2000);
    act(() => h.bySession(2).goLive());
    await advance(0);
    act(() => h.bySession(1).goLive());
    expect(callLog).toEqual(['stop 1', 'stop 2', 'start 2', 'start 1']);
    for (const s of h.sessions) expect(s.options.audio).toBe(false);
    for (const id of [1, 2]) expect(h.bySession(id).stream.audio.enabled).toBe(false);
    for (const v of Array.prototype.slice.call(document.querySelectorAll('video'))) expect((v as HTMLVideoElement).muted).toBe(true);
  });

  it('the canvas path (one video at a time) never swaps', async () => {
    const h = setup({ multi: false });
    act(() => h.sessions.forEach((s) => s.goLive()));
    callLog = [];
    act(() => { fireEvent.mouseOver(h.tileEl(3)); });
    await advance(10000);
    expect(callLog).toEqual([]);
  });
});

/**
 * Final review 2, item 7: the TV's hardware decoder goes to the first stream to decode, so on entry
 * (and on return from Live) the highlighted tile starts first and the others only after its first
 * frame (or 10 s): no swap is needed afterwards.
 */
describe('entry and return from Live: the highlighted tile starts first (modern, several videos)', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const starts = () => callLog.filter((c) => c.indexOf('start') === 0);

  it('on entry the highlighted (first) tile starts alone; the others start at its first frame', () => {
    const h = setup({ multi: true });
    expect(callLog).toEqual(['start 1']);
    expect(h.sessions).toHaveLength(4); // every tile has its session, only not started yet
    act(() => h.bySession(1).goLive());
    expect(callLog).toEqual(['start 1', 'start 2', 'start 3', 'start 4']);
  });

  it('the first frame can also come from the shared <video> (loadeddata)', () => {
    const h = setup({ multi: true });
    const s1 = h.bySession(1);
    s1.stream = new FakeStream('early');
    act(() => s1.emit('connecting'));
    expect(h.shared().srcObject).toBe(s1.stream);
    act(() => { h.shared().dispatchEvent(new Event('loadeddata')); });
    expect(callLog).toEqual(['start 1', 'start 2', 'start 3', 'start 4']);
  });

  it('no first frame within 10 s, or the tile turns unavailable: the others start anyway', async () => {
    const h = setup({ multi: true });
    await advance(9900);
    expect(callLog).toEqual(['start 1']);
    await advance(100);
    expect(callLog).toEqual(['start 1', 'start 2', 'start 3', 'start 4']);
    cleanup();
    callLog = [];
    const h2 = setup({ multi: true });
    act(() => h2.bySession(1).emit('unavailable', 'offline'));
    expect(callLog).toEqual(['start 1', 'start 2', 'start 3', 'start 4']);
    void h;
  });

  it('on return from Live with the highlight on tile 3: tile 3 starts first, the others after its first frame, and no swap happens', async () => {
    const h = setup({ multi: true });
    act(() => h.bySession(1).goLive());
    act(() => [2, 3, 4].forEach((id) => h.bySession(id).goLive()));
    act(() => { fireEvent.mouseOver(h.tileEl(3)); });
    h.key('Enter', 13); // straight away: no 2 s rest, so no swap before leaving
    expect(h.r.getByTestId('live').textContent).toBe('live 3');
    callLog = [];
    h.key('GoBack', 461);
    expect(h.r.queryByTestId('live')).toBeNull();
    expect(h.tileEl(3).classList.contains('focused')).toBe(true);
    expect(callLog).toEqual(['start 3']);
    act(() => h.bySession(3).goLive());
    expect(callLog).toEqual(['start 3', 'start 1', 'start 2', 'start 4']);
    act(() => [1, 2, 4].forEach((id) => h.bySession(id).goLive()));
    await advance(20000);
    expect(callLog.filter((c) => c.indexOf('stop') === 0)).toEqual([]);
    expect(starts()).toHaveLength(4);
    expect(h.tileEl(3).querySelector('.mv-swap')).toBeNull();
  });

  it('leaving before the first frame starts nothing more', async () => {
    const h = setup({ multi: true });
    h.rerender(false);
    callLog = [];
    act(() => h.sessions[0].goLive());
    await advance(20000);
    expect(starts()).toEqual([]);
  });

  it('later highlight moves still swap after a 2 s rest', async () => {
    const h = setup({ multi: true });
    act(() => [1, 2, 3, 4].forEach((id) => h.bySession(id).goLive()));
    callLog = [];
    act(() => { fireEvent.mouseOver(h.tileEl(2)); });
    await advance(2000);
    expect(callLog).toEqual(['stop 1', 'stop 2', 'start 2']);
  });

  it('the canvas path still starts every tile at once', () => {
    setup({ multi: false });
    expect(callLog).toEqual(['start 1', 'start 2', 'start 3', 'start 4']);
  });
});

describe('legacy build: the live tile follows the highlight', () => {
  beforeEach(() => { (globalThis as any).__FLAVOR__ = 'legacy'; vi.useFakeTimers(); });
  afterEach(() => { delete (globalThis as any).__FLAVOR__; vi.useRealTimers(); });

  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  function legacy(snaps: { [id: number]: string } = { 1: 'blob:one', 3: 'blob:three' }) {
    const h = setup({ snaps });
    const focusTile = (id: number) => act(() => { fireEvent.mouseOver(h.tileEl(id)); });
    act(() => h.sessions[0].goLive());
    callLog = [];
    return { ...h, focusTile };
  }

  it('a 2 s rest moves the live tile: the old tile turns into its still at once, one <video>, no canvas', async () => {
    const h = legacy();
    h.focusTile(3);
    await advance(1900);
    expect(callLog).toEqual([]);
    const s1 = h.bySession(1);
    const v = h.shared();
    await advance(100);
    expect(callLog).toEqual(['stop 1', 'start 3']);
    expect(h.sessions.map((s) => s.camera.id)).toEqual([1, 3]);
    const s3 = h.bySession(3);
    expect(s3.options.audio).toBe(false);
    expect(s1.stream).toBeNull();
    // the one <video> sits on tile 3 now and shows the new session
    expect(h.r.container.querySelectorAll('video')).toHaveLength(1);
    expect(h.shared()).toBe(v);
    expect(v.style.left).toBe(h.tileEl(3).style.left);
    expect(v.style.top).toBe(h.tileEl(3).style.top);
    act(() => s3.goLive());
    expect(v.srcObject).toBe(s3.stream);
    expect(s3.stream.audio.enabled).toBe(false);
    // tile 1 shows its cached still, tile 3 no longer does
    expect((h.tileEl(1).querySelector('img.mv-media') as HTMLImageElement).getAttribute('src')).toBe('blob:one');
    expect(h.tileEl(3).querySelector('img')).toBeNull();
    expect(h.r.container.querySelectorAll('canvas')).toHaveLength(0);
    expect(h.createCanvasTile).not.toHaveBeenCalled();
  });

  it('the old session lets go of the <video> before anything else happens', async () => {
    const h = legacy();
    const v = h.shared();
    const s1 = h.bySession(1);
    let srcAtStop: unknown = 'unset';
    s1.stop.mockImplementation(async () => {
      callLog.push('stop 1');
      s1.stream = null;
      s1.emit(s1.state);
      srcAtStop = v.srcObject;
    });
    h.focusTile(2);
    await advance(2000);
    expect(srcAtStop).toBeNull();
    expect(callLog).toEqual(['stop 1', 'start 2']);
  });

  it('shows the swap label on the new live tile until its first frame', async () => {
    const h = legacy();
    h.focusTile(4);
    await advance(2000);
    expect(h.tileEl(4).querySelector('.mv-swap')!.textContent).toBe('Making this camera smooth…');
    act(() => h.bySession(4).goLive());
    await advance(0);
    expect(h.tileEl(4).querySelector('.mv-swap')).toBeNull();
  });

  it('the still tiles that refresh are the ones that are not live', async () => {
    const h = legacy();
    h.focusTile(3);
    await advance(2000);
    const calls = h.snapshots.refresh.mock.calls.map((c) => c[0]);
    expect(calls[0]).toEqual([2, 3, 4]);
    expect(calls[calls.length - 1]).toEqual([1, 2, 4]);
  });

  it('5 s between moves; six moves leave one live session at a time', async () => {
    const h = legacy();
    const order = [2, 3, 4, 1, 2, 3];
    for (const id of order) {
      h.focusTile(id);
      await advance(2000);
      act(() => h.bySession(id).goLive());
      await advance(3000);
    }
    const started = callLog.filter((c) => c.indexOf('start') === 0);
    expect(started).toEqual(order.map((id) => 'start ' + id));
    // every session but the last was stopped
    const running = h.sessions.filter((s) => s.stop.mock.calls.length === 0);
    expect(running).toHaveLength(1);
    expect(running[0].camera.id).toBe(3);
    expect(h.r.container.querySelectorAll('video')).toHaveLength(1);
  });

  it('a move rested on sooner than 5 s after the last one waits for the 5 s', async () => {
    const h = legacy();
    h.focusTile(2);
    await advance(2000);
    act(() => h.bySession(2).goLive());
    h.focusTile(3);
    await advance(2000);
    expect(callLog).toEqual(['stop 1', 'start 2']);
    await advance(2900);
    expect(callLog).toEqual(['stop 1', 'start 2']);
    await advance(100); // 5 s after the first move began
    expect(callLog).toEqual(['stop 1', 'start 2', 'stop 2', 'start 3']);
  });

  it('OK during a move opens Live and nothing starts afterwards', async () => {
    const h = legacy();
    h.focusTile(2);
    await advance(2000);
    h.focusTile(3);
    await advance(5000); // move to 3 queued behind the move to 2, which has no frame yet
    expect(callLog).toEqual(['stop 1', 'start 2']);
    expect(h.tileEl(2).querySelector('.mv-swap')).toBeTruthy();
    fireEvent.click(h.tileEl(2));
    expect(h.r.getByTestId('live').textContent).toBe('live 2');
    callLog = [];
    await advance(30000);
    expect(callLog.filter((c) => c.indexOf('start') === 0)).toEqual([]);
  });

  // Final review 2, item 7: the live tile is the highlighted one on return from Live.
  it('on return from Live the highlighted tile is the live one: no move afterwards', async () => {
    const h = legacy();
    h.focusTile(3);
    h.key('Enter', 13); // before the 2 s rest: no move yet
    expect(h.r.getByTestId('live').textContent).toBe('live 3');
    callLog = [];
    h.key('GoBack', 461);
    expect(callLog).toEqual(['start 3']);
    expect(h.sessions.slice(-1)[0].camera.id).toBe(3);
    act(() => h.bySession(3).goLive());
    expect(h.shared().style.left).toBe(h.tileEl(3).style.left);
    expect(h.shared().style.top).toBe(h.tileEl(3).style.top);
    await advance(20000);
    expect(callLog).toEqual(['start 3']);
  });

  // Final review 2, item 9.
  it('a throw while starting the new live tile still clears the label', async () => {
    const h = legacy();
    h.createSession.mockImplementationOnce((_c: unknown, camera: Camera, o: { audio: boolean }) => {
      const s = new FakeSession(camera, o);
      s.start = vi.fn(() => { callLog.push('start ' + camera.id); throw new Error('boom'); });
      h.sessions.push(s);
      return s as any;
    });
    h.focusTile(3);
    await advance(2000);
    await advance(0);
    expect(callLog).toEqual(['stop 1', 'start 3']);
    expect(h.tileEl(3).querySelector('.mv-swap')).toBeNull();
  });

  it('says the highlighted camera plays live', () => {
    const h = legacy();
    expect(MULTIVIEW_STILLS_NOTE).toBe('On this TV the highlighted camera plays live. The others show their latest picture, updated every minute.');
    expect(h.r.container.textContent).toContain(MULTIVIEW_STILLS_NOTE);
  });
});
