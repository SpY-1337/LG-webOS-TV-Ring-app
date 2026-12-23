// @vitest-environment jsdom
import { render, cleanup, act } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { LiveView } from '../../src/screens/LiveView';
import { MultiView } from '../../src/screens/MultiView';
import { DoorbellPopup } from '../../src/screens/DoorbellPopup';
import { MULTI_VIDEO_KEY } from '../../src/live/multiVideoProbe';
import { LiveSession } from '../../src/live/liveSession';
import { ScreenStack } from '../../src/ui/router';
import type { Route } from '../../src/ui/router';
import type { Camera } from '../../src/ring/types';
import { makeFakePeerCtor } from '../fakes/fakePeer';
import { makeFakeClock } from '../fakes/fakeClock';
import { CAM_CAPS } from '../fakes/camera';

/**
 * Final review, finding 1. webOS 5 freezes timers and animation frames while the app is hidden
 * (Home, another input), but still runs microtasks. Preact runs useEffect cleanups after a frame or
 * a 35 ms timeout, so sessions stopped there kept streaming in the background until Ring cut them
 * off ~10 minutes later. Hiding the page must stop every live session (and send liveview/end)
 * with no timer or frame running at all.
 */

let hidden = false;
Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });

beforeEach(() => {
  localStorage.clear();
  hidden = false;
  (HTMLMediaElement.prototype as any).play = vi.fn(() => Promise.resolve());
  (HTMLMediaElement.prototype as any).pause = vi.fn();
});
afterEach(() => {
  vi.useRealTimers();
  cleanup();
  hidden = false;
  delete (globalThis as any).__FLAVOR__;
});

/** Hides the page the way webOS 5 does: from now on no timer or animation frame ever fires. */
async function hideWithTimersFrozen() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  hidden = true;
  document.dispatchEvent(new Event('visibilitychange'));
  for (let i = 0; i < 10; i++) await Promise.resolve(); // microtasks still run
}

const cam = (id: number, over: Partial<Camera> = {}): Camera => ({
  id, name: 'Cam ' + id, kind: 'doorbell', locationId: 'L1', isDoorbell: true, shared: false,
  batteryLife: null, hasBattery: false, hasSiren: false, sirenSecondsRemaining: 0, online: true, liveViewDisabled: false, encrypted: false, iconName: 'cameraFilled',
  signal: { rssi: null, level: null }, privacyCover: false, ...CAM_CAPS, ...over,
});

function fakeSessions() {
  const sessions: any[] = [];
  const createSession = vi.fn((_c: unknown, camera: Camera) => {
    const s: any = {
      camera, state: 'connecting', reason: undefined, stream: null, start: vi.fn(), setAudio: vi.fn(),
      stop: vi.fn(async () => {}),
      onChange: () => () => {},
    };
    sessions.push(s);
    return s;
  });
  return { sessions, createSession };
}

const snapshots = {
  get: () => null, hasFailed: () => false, nextRefreshAt: () => null, refresh: vi.fn(async () => {}), subscribe: () => () => {},
};

function mount(cameras: Camera[], initial: Route, screen: (route: Route, active: boolean) => any) {
  const ctx = { client: {}, cameras, locations: [], snapshots, reloadDevices: vi.fn(async () => {}) } as unknown as AppContextValue;
  return render(
    <AppContext.Provider value={ctx}>
      <ScreenStack initial={initial} render={screen} />
    </AppContext.Provider>,
  );
}

describe('hiding the app stops live sessions with timers frozen (webOS 5)', () => {
  it('live view: the session is stopped at once', async () => {
    const { sessions, createSession } = fakeSessions();
    mount([cam(7)], { name: 'live', cameraId: 7 }, (_r, a) => <LiveView active={a} cameraId={7} createSession={createSession} />);
    expect(sessions).toHaveLength(1);
    expect(sessions[0].start).toHaveBeenCalledTimes(1);
    await hideWithTimersFrozen();
    expect(sessions[0].stop).toHaveBeenCalledTimes(1);
  });

  it('live view with a real LiveSession: liveview/end is sent while hidden (Review Focus 4)', async () => {
    const clock = makeFakeClock();
    const Peer = makeFakePeerCtor();
    const calls: string[] = [];
    const client = {
      request: vi.fn(async (url: string) => {
        calls.push(url.split('/').pop() as string);
        return url.indexOf('liveview/start') >= 0 ? { sdp: 'v=0\r\nm=video 9\r\n' } : undefined;
      }),
    };
    const createSession = (_c: unknown, camera: Camera, o: { audio: boolean }) =>
      new LiveSession(client as any, camera, { ...o, now: clock.now, sleep: clock.sleep, setTimer: clock.setTimer, PeerImpl: Peer as any });
    mount([cam(7)], { name: 'live', cameraId: 7 }, (_r, a) => <LiveView active={a} cameraId={7} createSession={createSession} />);
    await act(async () => { await clock.flush(); });
    expect(calls).toEqual(['start']);
    await hideWithTimersFrozen();
    expect(calls).toEqual(['start', 'end']);
  });

  it('doorbell pop-up: the session is stopped at once', async () => {
    const { sessions, createSession } = fakeSessions();
    mount([cam(7)], { name: 'doorbell', cameraId: 7 }, (_r, a) => <DoorbellPopup active={a} cameraId={7} createSession={createSession} />);
    expect(sessions[0].start).toHaveBeenCalledTimes(1);
    await hideWithTimersFrozen();
    expect(sessions[0].stop).toHaveBeenCalledTimes(1);
  });

  it('multi-view (modern, four live tiles): every session is stopped at once', async () => {
    localStorage.setItem(MULTI_VIDEO_KEY, 'true');
    const { sessions, createSession } = fakeSessions();
    mount([cam(1), cam(2), cam(3), cam(4)], { name: 'multiview' }, (_r, a) => <MultiView active={a} createSession={createSession} />);
    expect(sessions).toHaveLength(4);
    await hideWithTimersFrozen();
    expect(sessions.map((s) => s.stop.mock.calls.length)).toEqual([1, 1, 1, 1]);
  });

  it('multi-view (legacy, one live tile): its session is stopped at once', async () => {
    (globalThis as any).__FLAVOR__ = 'legacy';
    const { sessions, createSession } = fakeSessions();
    mount([cam(1), cam(2), cam(3), cam(4)], { name: 'multiview' }, (_r, a) => <MultiView active={a} createSession={createSession} />);
    expect(sessions).toHaveLength(1);
    await hideWithTimersFrozen();
    expect(sessions[0].stop).toHaveBeenCalledTimes(1);
  });
});
