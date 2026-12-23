// @vitest-environment jsdom
// Task 29: a doorbell press shows a drop-down bar over whatever is open; OK opens the full view.
import { render, cleanup, act } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { useEffect } from 'preact/hooks';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { DoorbellWatcher } from '../../src/app/DoorbellWatcher';
import { DoorbellPopup } from '../../src/screens/DoorbellPopup';
import { LiveView } from '../../src/screens/LiveView';
import { DOORBELL_BAR_MS, DoorbellBar as DoorbellBarUnderTest } from '../../src/ui/DoorbellBar';
import { HANDOFF_MS, cancelOffer, claimSession, offerSession } from '../../src/live/handoff';
import { LiveVideo, handOffVideo } from '../../src/ui/LiveVideo';
import { Button } from '../../src/ui/Button';
import { ScreenStack, useNoticeOpen, useRouter } from '../../src/ui/router';
import type { Route, Router } from '../../src/ui/router';
import type { Camera } from '../../src/ring/types';
import type { DoorbellEvent } from '../../src/ring/dings';
import type { LiveState, Unavailable } from '../../src/live/liveSession';
import { EXIT_MS, PRESS_MS } from '../motionHelpers';
import { CAM_CAPS } from '../fakes/camera';

let hidden = false;
Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });

beforeEach(() => {
  vi.useFakeTimers();
  (HTMLMediaElement.prototype as any).play = vi.fn(() => Promise.resolve());
  (HTMLMediaElement.prototype as any).pause = vi.fn();
});
afterEach(() => {
  cleanup();
  cancelOffer();
  hidden = false;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const key = (keyCode: number) => {
  const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true });
  Object.defineProperty(e, 'keyCode', { value: keyCode });
  act(() => { document.dispatchEvent(e); });
};
const OK = 13, BACK = 461, LEFT = 37, RIGHT = 39;
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

const cam = (id: number, name: string): Camera => ({
  id, name, kind: 'doorbell', locationId: 'L1', isDoorbell: true, shared: false,
  batteryLife: null, hasBattery: false, hasSiren: false, sirenSecondsRemaining: 0, online: true, liveViewDisabled: false, encrypted: false, iconName: 'cameraFilled', signal: { rssi: null, level: null }, privacyCover: false, ...CAM_CAPS,
});

class FakeSession {
  stream: any = null;
  options: { audio: boolean };
  cameraId: number;
  listeners: Array<(s: LiveState, r?: Unavailable) => void> = [];
  state: LiveState = 'connecting';
  reason: Unavailable | undefined;
  isRunning = false;
  start = vi.fn(() => { this.isRunning = true; });
  stop = vi.fn(async () => { this.isRunning = false; });
  setAudio = vi.fn();
  constructor(cameraId: number, options: { audio: boolean }) { this.cameraId = cameraId; this.options = options; }
  onChange(cb: any) { this.listeners.push(cb); return () => { this.listeners = this.listeners.filter((l) => l !== cb); }; }
  emit(st: LiveState, r?: Unavailable) {
    this.state = st;
    this.reason = r;
    if (st === 'unavailable') this.isRunning = false;
    this.listeners.slice().forEach((l) => l(st, r));
  }
}

class FakePoller {
  cb: ((d: DoorbellEvent) => void) | null = null;
  start() {}
  stop() {}
  onDoorbell(cb: (d: DoorbellEvent) => void) { this.cb = cb; return () => { this.cb = null; }; }
  ring(cameraId: number, name = 'x') { act(() => { this.cb && this.cb({ dingId: 'd' + Math.random(), cameraId, cameraName: name }); }); }
}

const dashOk = { a: vi.fn(), b: vi.fn() };
function FakeDashboard() {
  return (
    <div>
      <Button id="dash-a" label="A" onOk={dashOk.a} />
      <Button id="dash-b" label="B" onOk={dashOk.b} />
    </div>
  );
}

function setup(initial: Route, opts: { snapshot?: string | null } = {}) {
  dashOk.a = vi.fn();
  dashOk.b = vi.fn();
  const poller = new FakePoller();
  const sessions: FakeSession[] = [];
  const createSession = vi.fn((_c: unknown, camera: Camera, o: { audio: boolean }) => {
    const s = new FakeSession(camera.id, o);
    sessions.push(s);
    return s as any;
  });
  const snapshots = {
    get: vi.fn(() => (opts.snapshot === undefined ? null : opts.snapshot)),
    refresh: vi.fn(async () => {}),
    subscribe: vi.fn(() => () => {}),
  };
  let router!: Router;
  let noticeOpen = false;
  const Grab = () => { router = useRouter(); noticeOpen = useNoticeOpen(); return null; };
  const ctx = {
    client: {}, cameras: [cam(7, 'Front door'), cam(8, 'Garden')], locations: [], snapshots, reloadDevices: async () => {},
  } as unknown as AppContextValue;
  const r = render(
    <AppContext.Provider value={ctx}>
      <ScreenStack
        initial={initial}
        render={(route: Route, active: boolean) => {
          if (route.name === 'doorbell') return <DoorbellPopup active={active} cameraId={route.cameraId} cameraName={route.cameraName} createSession={createSession as any} />;
          if (route.name === 'live') return <LiveView active={active} cameraId={route.cameraId} createSession={createSession as any} />;
          return <FakeDashboard />;
        }}
      >
        <Grab />
        <DoorbellWatcher poller={poller as any} createSession={createSession as any} />
      </ScreenStack>
    </AppContext.Provider>,
  );
  // jsdom has no layout: put the Dashboard's two buttons side by side for Left/Right.
  [['dash-a', 0], ['dash-b', 400]].forEach(([id, left]) => {
    const el = document.getElementById(id as string);
    if (el) el.getBoundingClientRect = () => ({ left, top: 0, width: 300, height: 88, right: (left as number) + 300, bottom: 88, x: left, y: 0, toJSON() {} }) as DOMRect;
  });
  const bar = () => r.container.querySelector('.dbar') as HTMLElement | null;
  const routes = () => Array.prototype.map.call(r.container.querySelectorAll('[data-route]'), (e: Element) => e.getAttribute('data-route'));
  const barSessions = () => sessions.filter((s) => !s.options.audio);
  const fullSessions = () => sessions.filter((s) => s.options.audio);
  return { r, poller, sessions, barSessions, fullSessions, createSession, snapshots, bar, routes, router: () => router, noticeOpen: () => noticeOpen };
}

const isFocused = (id: string) => (document.getElementById(id) as HTMLElement).classList.contains('focused');

describe('doorbell bar', () => {
  it('a doorbell on the Dashboard shows the bar with the exact copy; no doorbell route is pushed', () => {
    const t = setup({ name: 'dashboard' });
    t.poller.ring(7, 'Front door');
    const bar = t.bar();
    expect(bar).toBeTruthy();
    expect(t.r.getByText("Someone's at the Front door")).toBeTruthy();
    expect(t.r.getByText('Just now · press OK to see them')).toBeTruthy();
    expect(t.r.getByText('Watch')).toBeTruthy();
    expect(t.r.getByText('Back to dismiss')).toBeTruthy();
    expect(t.routes()).toEqual(['dashboard']);
    expect(t.noticeOpen()).toBe(true);
    // Watch is highlighted (it has the focus).
    expect(isFocused('dbar-watch')).toBe(true);
  });

  it('uses the name from the ding when the camera is unknown, then "door"', () => {
    const t = setup({ name: 'dashboard' });
    t.poller.ring(99, 'Porch');
    expect(t.r.getByText("Someone's at the Porch")).toBeTruthy();
    t.poller.ring(98, '');
    expect(t.r.getByText("Someone's at the door")).toBeTruthy();
  });

  it('OK pushes { name: "doorbell", cameraId } and closes the bar', () => {
    const t = setup({ name: 'dashboard' });
    t.poller.ring(7, 'Front door');
    key(OK);
    advance(PRESS_MS);
    expect(t.routes()).toEqual(['dashboard', 'doorbell']);
    const top = t.r.container.querySelector('[data-route="doorbell"]');
    expect(top).toBeTruthy();
    expect(t.bar()).toBeNull(); // a video screen drops the bar at once (no exit over the video)
    expect(t.noticeOpen()).toBe(false);
    expect(t.r.getByText('Press BACK to close')).toBeTruthy(); // the existing full view
  });

  it('OK hands the running thumbnail session to the full view: no end, no new start, sound on', () => {
    const t = setup({ name: 'dashboard' });
    t.poller.ring(7, 'Front door');
    const thumb = t.barSessions()[0];
    const stream = {} as MediaStream;
    thumb.stream = stream;
    act(() => { thumb.emit('live'); });
    const thumbVideo = t.bar()!.querySelector('video') as HTMLVideoElement;
    expect(thumbVideo.srcObject).toBe(stream);
    // Every srcObject write from now on: the picture must never be cut (a write reloads it).
    const writes: unknown[] = [];
    let current: unknown = thumbVideo.srcObject; // jsdom keeps srcObject as a plain property
    Object.defineProperty(thumbVideo, 'srcObject', {
      configurable: true,
      get() { return current; },
      set(x) { writes.push(x); current = x; },
    });
    key(OK);
    advance(PRESS_MS);
    advance(100); // after paint: the bar's deferred effect cleanups have run
    expect(writes).toEqual([]);
    expect(t.routes()).toEqual(['dashboard', 'doorbell']);
    expect(t.sessions).toHaveLength(1); // the full view made none of its own
    // The thumbnail's own <video> moved into the full view, still on its stream, now with sound.
    const full = t.r.container.querySelector('[data-route="doorbell"] video') as HTMLVideoElement;
    expect(full).toBe(thumbVideo);
    expect(full.className).toBe('live-video');
    expect(full.srcObject).toBe(stream);
    expect(full.muted).toBe(false);
    expect(thumb.stop).not.toHaveBeenCalled();
    expect(thumb.start).toHaveBeenCalledTimes(1);
    expect(thumb.setAudio).toHaveBeenLastCalledWith(true);
    // Only the full view listens to it now (LiveView's state and its <video>), and shows its state.
    expect(thumb.listeners).toHaveLength(2);
    expect(t.r.container.querySelectorAll('video')).toHaveLength(1);
    expect(t.r.container.querySelector('video.live-video')).toBeTruthy();
    expect(t.r.container.querySelector('.live-pill')).toBeTruthy();
    expect(t.r.queryByText('Connecting…')).toBeNull();
    act(() => { thumb.emit('reconnecting'); });
    expect(t.r.getByText('Reconnecting…')).toBeTruthy();
    expect(claimSession(7)).toBeNull(); // the slot is empty
    // The handoff timer is gone: the full view's session is not stopped from under it.
    advance(HANDOFF_MS * 2);
    expect(thumb.stop).not.toHaveBeenCalled();
    // Back from the full view ends it as usual, and the <video> lets go of the stream.
    key(BACK);
    expect(thumb.stop).toHaveBeenCalledTimes(1);
    advance(EXIT_MS);
    expect(thumbVideo.srcObject).toBeNull();
    expect(thumbVideo.isConnected).toBe(false);
  });

  it('a later start in the same full view (Stop, then Play) renders a <video> of its own as usual', () => {
    const t = setup({ name: 'dashboard' });
    t.poller.ring(7, 'Front door');
    const thumb = t.barSessions()[0];
    act(() => { thumb.emit('live'); });
    const thumbVideo = t.bar()!.querySelector('video') as HTMLVideoElement;
    key(OK);
    advance(PRESS_MS);
    key(413); // Stop
    expect(t.r.container.querySelector('[data-route="doorbell"] video')).toBeNull();
    expect(thumbVideo.isConnected).toBe(false);
    key(415); // Play
    const again = t.r.container.querySelector('[data-route="doorbell"] video');
    expect(again).toBeTruthy();
    expect(again).not.toBe(thumbVideo);
  });

  it('OK with a thumbnail that cannot be handed over (given up): the full view starts its own, after the stop', () => {
    const t = setup({ name: 'dashboard' });
    t.poller.ring(7, 'Front door');
    const thumb = t.barSessions()[0];
    act(() => { thumb.emit('unavailable', 'error'); });
    key(OK);
    advance(PRESS_MS);
    expect(t.fullSessions()).toHaveLength(1);
    const full = t.fullSessions()[0];
    expect(full.cameraId).toBe(7);
    expect(full.start).toHaveBeenCalledTimes(1);
    expect(thumb.stop).toHaveBeenCalledTimes(1);
    expect(thumb.stop.mock.invocationCallOrder[0]).toBeLessThan(full.start.mock.invocationCallOrder[0]);
  });

  it('legacy still thumbnail: OK opens the full view with its own session (nothing to hand over)', () => {
    vi.stubGlobal('__FLAVOR__', 'legacy');
    const t = setup({ name: 'live', cameraId: 8 }, { snapshot: 'blob:front' });
    t.poller.ring(7, 'Front door');
    key(OK);
    advance(PRESS_MS);
    const mine = t.fullSessions().filter((s) => s.cameraId === 7);
    expect(mine).toHaveLength(1);
    expect(mine[0].start).toHaveBeenCalledTimes(1);
  });

  it('Back closes the bar, nothing is pushed, and the Dashboard keeps its focus', () => {
    const t = setup({ name: 'dashboard' });
    key(RIGHT);
    expect(isFocused('dash-b')).toBe(true);
    t.poller.ring(7, 'Front door');
    expect(isFocused('dash-b')).toBe(false); // the bar has the keys
    key(BACK);
    expect(t.noticeOpen()).toBe(false);
    expect(t.bar()!.closest('.notice')!.classList.contains('is-leaving')).toBe(true); // slides back up
    advance(EXIT_MS);
    expect(t.bar()).toBeNull();
    expect(t.routes()).toEqual(['dashboard']);
    expect(isFocused('dash-b')).toBe(true);
    key(OK);
    advance(PRESS_MS);
    expect(dashOk.b).toHaveBeenCalledTimes(1);
    expect(dashOk.a).not.toHaveBeenCalled();
  });

  it('closes by itself after 30 000 ms; key presses do not restart the wait', () => {
    expect(DOORBELL_BAR_MS).toBe(30000);
    const t = setup({ name: 'dashboard' });
    t.poller.ring(7, 'Front door');
    advance(20000);
    key(LEFT);
    key(RIGHT);
    advance(9999);
    expect(t.noticeOpen()).toBe(true);
    advance(1);
    expect(t.noticeOpen()).toBe(false);
    advance(EXIT_MS);
    expect(t.bar()).toBeNull();
    expect(t.routes()).toEqual(['dashboard']);
    expect(t.barSessions()[0].stop).toHaveBeenCalledTimes(1);
  });

  it('while open, Left/Right/OK never reach the screen underneath', () => {
    const t = setup({ name: 'dashboard' });
    expect(isFocused('dash-a')).toBe(true);
    t.poller.ring(7, 'Front door');
    key(RIGHT);
    key(LEFT);
    key(RIGHT);
    key(OK);
    advance(PRESS_MS);
    expect(dashOk.a).not.toHaveBeenCalled();
    expect(dashOk.b).not.toHaveBeenCalled();
    // After the full view closes, the Dashboard's focus is where it was.
    key(BACK);
    advance(EXIT_MS);
    expect(t.routes()).toEqual(['dashboard']);
    expect(isFocused('dash-a')).toBe(true);
  });

  it('over Live of another camera (modern): the live session keeps running; the bar has its own silent one', () => {
    const t = setup({ name: 'live', cameraId: 8 });
    expect(t.fullSessions()).toHaveLength(1);
    const live = t.fullSessions()[0];
    expect(live.start).toHaveBeenCalledTimes(1);
    t.poller.ring(7, 'Front door');
    expect(t.bar()).toBeTruthy();
    expect(live.stop).not.toHaveBeenCalled();
    expect(t.barSessions()).toHaveLength(1);
    expect(t.barSessions()[0].cameraId).toBe(7);
    expect(t.barSessions()[0].options.audio).toBe(false);
    expect(t.barSessions()[0].start).toHaveBeenCalledTimes(1);
    expect(t.bar()!.querySelector('video')).toBeTruthy();
    expect((t.bar()!.querySelector('video') as HTMLVideoElement).muted).toBe(true);
    // The live view's controls stay up while the bar holds the keys (auto-hide holds).
    advance(10000);
    expect(t.r.container.querySelector('.live')!.getAttribute('data-controls')).toBe('visible');
    // Back: the bar goes, the live stream was never restarted.
    key(BACK);
    advance(EXIT_MS);
    expect(live.stop).not.toHaveBeenCalled();
    expect(t.fullSessions()).toHaveLength(1);
    expect(t.barSessions()[0].stop).toHaveBeenCalledTimes(1);
  });

  it('legacy over Live: the thumbnail is a still (refreshed once), with no second <video>', () => {
    vi.stubGlobal('__FLAVOR__', 'legacy');
    const t = setup({ name: 'live', cameraId: 8 }, { snapshot: 'blob:front' });
    t.poller.ring(7, 'Front door');
    const bar = t.bar()!;
    expect(bar.querySelector('video')).toBeNull();
    const img = bar.querySelector('img') as HTMLImageElement;
    expect(img.getAttribute('src')).toBe('blob:front');
    expect(t.r.container.querySelectorAll('video')).toHaveLength(1);
    expect(t.barSessions()).toHaveLength(0);
    expect(t.snapshots.refresh).toHaveBeenCalledTimes(1);
    expect(t.snapshots.refresh).toHaveBeenCalledWith([7]);
  });

  it('legacy over Multi-view, Shuffle, a doorbell view or the Player: a still too', () => {
    vi.stubGlobal('__FLAVOR__', 'legacy');
    const unders: Route[] = [{ name: 'multiview' }, { name: 'shuffle' }, { name: 'doorbell', cameraId: 8 }, { name: 'player', eventId: 'e1' }];
    for (const under of unders) {
      const t = setup(under, { snapshot: 'blob:front' });
      t.poller.ring(7, 'Front door');
      expect(t.bar()!.querySelector('video')).toBeNull();
      expect(t.bar()!.querySelector('img')).toBeTruthy();
      expect(t.barSessions()).toHaveLength(0);
      // Over Shuffle the cached still only, like Shuffle's own static stills (M-9); elsewhere fetched once.
      if (under.name === 'shuffle') expect(t.snapshots.refresh).not.toHaveBeenCalled();
      else expect(t.snapshots.refresh).toHaveBeenCalledWith([7]);
      cleanup();
    }
  });

  it("over Live, the media keys don't reach the live view while the bar is open", () => {
    const t = setup({ name: 'live', cameraId: 8 });
    t.poller.ring(7, 'Front door');
    key(413); // Stop
    key(19); // Pause
    expect(t.fullSessions()[0].stop).not.toHaveBeenCalled();
    expect(t.r.container.querySelector('.live-pill.live-paused')).toBeNull();
    key(BACK);
    advance(EXIT_MS);
    key(413);
    expect(t.fullSessions()[0].stop).toHaveBeenCalledTimes(1); // the bar gone, they work again
  });

  it('legacy over the Dashboard (no video playing): the thumbnail is live', () => {
    vi.stubGlobal('__FLAVOR__', 'legacy');
    const t = setup({ name: 'dashboard' }, { snapshot: 'blob:front' });
    t.poller.ring(7, 'Front door');
    expect(t.bar()!.querySelector('video')).toBeTruthy();
    expect(t.barSessions()).toHaveLength(1);
  });

  it('no bar when that same camera is already on screen full size (doorbell or live)', () => {
    const a = setup({ name: 'doorbell', cameraId: 7 });
    a.poller.ring(7, 'Front door');
    expect(a.bar()).toBeNull();
    expect(a.noticeOpen()).toBe(false);
    cleanup();
    const b = setup({ name: 'live', cameraId: 7 });
    b.poller.ring(7, 'Front door');
    expect(b.bar()).toBeNull();
    expect(b.barSessions()).toHaveLength(0);
  });

  it('a second doorbell from another camera switches the bar (name and session) and restarts the wait', () => {
    const t = setup({ name: 'dashboard' });
    t.poller.ring(7, 'Front door');
    advance(20000);
    t.poller.ring(8, 'Garden');
    expect(t.r.getByText("Someone's at the Garden")).toBeTruthy();
    expect(t.r.queryByText("Someone's at the Front door")).toBeNull();
    expect(t.r.container.querySelectorAll('.dbar')).toHaveLength(1);
    const [first, second] = t.barSessions();
    expect(first.cameraId).toBe(7);
    expect(first.stop).toHaveBeenCalledTimes(1);
    expect(second.cameraId).toBe(8);
    expect(second.start).toHaveBeenCalledTimes(1);
    advance(29999);
    expect(t.noticeOpen()).toBe(true);
    advance(1);
    expect(t.noticeOpen()).toBe(false);
    expect(second.stop).toHaveBeenCalledTimes(1);
  });

  it('the same camera again while open keeps its session and restarts the wait', () => {
    const t = setup({ name: 'dashboard' });
    t.poller.ring(7, 'Front door');
    advance(20000);
    t.poller.ring(7, 'Front door');
    expect(t.barSessions()).toHaveLength(1);
    expect(t.barSessions()[0].stop).not.toHaveBeenCalled();
    advance(29999);
    expect(t.noticeOpen()).toBe(true);
    advance(1);
    expect(t.noticeOpen()).toBe(false);
  });

  it('Back and auto-close leave no session behind (none waiting in the handoff slot)', () => {
    const t = setup({ name: 'dashboard' });
    t.poller.ring(7, 'Front door');
    key(BACK);
    advance(EXIT_MS);
    t.poller.ring(7, 'Front door');
    advance(DOORBELL_BAR_MS + EXIT_MS);
    expect(t.barSessions()).toHaveLength(2);
    t.barSessions().forEach((s) => expect(s.stop).toHaveBeenCalledTimes(1));
    expect(claimSession(7)).toBeNull();
  });

  it('Back stops the thumbnail session at once', () => {
    const t = setup({ name: 'dashboard' });
    t.poller.ring(7, 'Front door');
    key(BACK);
    expect(t.barSessions()[0].stop).toHaveBeenCalledTimes(1);
    advance(EXIT_MS);
    expect(t.barSessions()[0].stop).toHaveBeenCalledTimes(1);
  });

  it('a doorbell that lands while the app is already hidden: no bar stays, no session starts', () => {
    const t = setup({ name: 'dashboard' });
    hidden = true; // hidden, but the poll answer arrives before the poller is stopped
    t.poller.ring(7, 'Front door');
    expect(t.createSession).not.toHaveBeenCalled();
    expect(t.noticeOpen()).toBe(false);
    expect(t.bar()).toBeNull();
    expect(claimSession(7)).toBeNull();
  });

  it('claimed, but the full view goes away before adopting the <video>: it lets go of the stream', () => {
    const camera = cam(7, 'Front door');
    const ctx = { client: {}, cameras: [camera], locations: [], reloadDevices: async () => {} } as unknown as AppContextValue;
    const handed = new FakeSession(7, { audio: false });
    handed.start();
    const stream = {} as MediaStream;
    handed.stream = stream;
    const video = document.createElement('video'); // detached: the bar is already gone
    video.srcObject = stream;
    const createSession = vi.fn((_c: unknown, c: Camera, o: { audio: boolean }) => new FakeSession(c.id, o) as any);
    const ui = (active: boolean) => (
      <AppContext.Provider value={ctx}>
        <ScreenStack initial={{ name: 'doorbell', cameraId: 7 }} render={() => <LiveView active={active} cameraId={7} adopt createSession={createSession as any} />} />
      </AppContext.Provider>
    );
    // Rendered first: its act() also runs the last test's after-paint cleanups (its watcher empties the slot).
    const r = render(ui(false));
    handOffVideo(video);
    offerSession(7, handed as any, video);
    // Active (it claims), then gone before its next render could mount the LiveVideo and adopt.
    act(() => {
      r.rerender(ui(true));
      r.rerender(<div />);
    });
    expect(createSession).not.toHaveBeenCalled(); // it did claim the handed session
    expect(handed.stop).toHaveBeenCalledTimes(1);
    expect(video.srcObject).toBeNull();
    expect(video.isConnected).toBe(false);
    // Released: no view can adopt it any more.
    const other = render(<LiveVideo session={handed as any} muted={false} adopt={video} />);
    const shown = other.container.querySelector('video');
    expect(shown).toBeTruthy();
    expect(shown).not.toBe(video);
  });

  it('the app going to the background closes the bar and stops its session', () => {
    const t = setup({ name: 'dashboard' });
    t.poller.ring(7, 'Front door');
    act(() => { hidden = true; document.dispatchEvent(new Event('visibilitychange')); });
    expect(t.barSessions()[0].stop).toHaveBeenCalledTimes(1);
    expect(t.noticeOpen()).toBe(false);
    expect(t.bar()).toBeNull();
  });

  it('an open "Exit Ring?" is dismissed (as No) when the bar appears', async () => {
    const t = setup({ name: 'dashboard' });
    let answer: boolean | null = null;
    act(() => { t.router().confirm('Exit Ring?').then((y) => { answer = y; }); });
    expect(t.r.getByText('Exit Ring?')).toBeTruthy();
    t.poller.ring(7, 'Front door');
    await act(async () => { await Promise.resolve(); });
    expect(answer).toBe(false);
    expect(t.r.queryByText('Exit Ring?')).toBeNull();
    expect(t.bar()).toBeTruthy();
    expect(isFocused('dbar-watch')).toBe(true);
  });

  it('over a doorbell view of another camera, OK replaces it (depth unchanged)', () => {
    const t = setup({ name: 'dashboard' });
    t.poller.ring(7, 'Front door');
    key(OK);
    advance(PRESS_MS);
    const first = t.barSessions()[0]; // adopted by the full view of camera 7
    t.poller.ring(8, 'Garden');
    expect(t.bar()).toBeTruthy();
    expect(first.stop).not.toHaveBeenCalled(); // the full view keeps playing underneath
    const garden = t.barSessions()[1];
    key(OK);
    advance(PRESS_MS);
    expect(t.routes()).toEqual(['dashboard', 'doorbell']);
    expect(t.r.getByText("Someone's at the Garden")).toBeTruthy();
    expect(first.stop).toHaveBeenCalledTimes(1); // the replaced view ended its stream
    expect(garden.stop).not.toHaveBeenCalled(); // handed over
    expect(garden.setAudio).toHaveBeenLastCalledWith(true);
    expect(t.sessions).toHaveLength(2);
  });
});

describe('doorbell bar: the still prop (the bar app over other apps, Task 7)', () => {
  function mount(still: any, snapshot: string | null = 'blob:cached') {
    const createSession = vi.fn(() => new FakeSession(7, { audio: false }) as any);
    const snapshots = { get: vi.fn(() => snapshot), refresh: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}) };
    const ctx = { client: {}, cameras: [cam(7, 'Front door')], locations: [], snapshots, reloadDevices: async () => {} } as unknown as AppContextValue;
    const onClose = vi.fn();
    const Host = () => {
      const router = useRouter();
      useEffect(() => {
        router.showNotice(<DoorbellBarUnderTest cameraId={7} still={still} onWatch={() => {}} onClose={onClose} createSession={createSession} />);
      }, []);
      return null;
    };
    const r = render(
      <AppContext.Provider value={ctx}>
        <ScreenStack initial={{ name: 'dashboard' }} render={() => <FakeDashboard />}>
          <Host />
        </ScreenStack>
      </AppContext.Provider>,
    );
    advance(0);
    return { r, createSession, snapshots, onClose };
  }

  it('with `still`: the given thumbnail, no live session, no snapshot cache use, no <video>', () => {
    const t = mount(<img class="dbar-still" src="blob:given" alt="" />);
    const thumb = t.r.container.querySelector('.dbar-thumb')!;
    expect(Array.prototype.map.call(thumb.querySelectorAll('img'), (i: HTMLImageElement) => i.getAttribute('src'))).toEqual(['blob:given']);
    expect(t.createSession).not.toHaveBeenCalled();
    expect(t.snapshots.subscribe).not.toHaveBeenCalled();
    expect(t.snapshots.refresh).not.toHaveBeenCalled();
    expect(t.r.container.querySelectorAll('video')).toHaveLength(0);
    expect(t.r.getByText("Someone's at the Front door")).toBeTruthy();
  });

  it('a `still` of null: a dark thumbnail (nothing in it), still no session', () => {
    const t = mount(null);
    expect(t.r.container.querySelector('.dbar-thumb')!.children).toHaveLength(0);
    expect(t.createSession).not.toHaveBeenCalled();
  });

  it('without `still` (the app\'s own bar): live as before', () => {
    const t = mount(undefined);
    expect(t.createSession).toHaveBeenCalledTimes(1);
  });
});
