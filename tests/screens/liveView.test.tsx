// @vitest-environment jsdom
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { LiveView } from '../../src/screens/LiveView';
import { ScreenStack } from '../../src/ui/router';
import type { Camera } from '../../src/ring/types';
import type { LiveState, Unavailable } from '../../src/live/liveSession';
import { afterPress } from '../motionHelpers';
import { CAM_CAPS } from '../fakes/camera';

afterEach(cleanup);
beforeEach(() => {
  (HTMLMediaElement.prototype as any).play = vi.fn(() => Promise.resolve());
  (HTMLMediaElement.prototype as any).pause = vi.fn();
});

const cam = (over: Partial<Camera> = {}): Camera => ({
  id: 7, name: 'Front door', kind: 'doorbell', locationId: 'L1', isDoorbell: true, shared: false,
  batteryLife: null, hasBattery: false, hasSiren: false, sirenSecondsRemaining: 0, online: true, liveViewDisabled: false, encrypted: false, iconName: 'cameraFilled', signal: { rssi: null, level: null }, privacyCover: false, ...CAM_CAPS, ...over,
});

class FakeSession {
  state: LiveState = 'connecting';
  reason: Unavailable | undefined;
  stream: any = null;
  listeners: Array<(s: LiveState, r?: Unavailable) => void> = [];
  start = vi.fn();
  stop = vi.fn(async () => {});
  setAudio = vi.fn();
  onChange(cb: any) { this.listeners.push(cb); return () => { this.listeners = this.listeners.filter((l) => l !== cb); }; }
  emit(s: LiveState, r?: Unavailable) { this.state = s; this.reason = r; this.listeners.forEach((l) => l(s, r)); }
}

function setup(opts: { camera?: Camera; active?: boolean } = {}) {
  const camera = opts.camera || cam();
  const sessions: FakeSession[] = [];
  const createSession = vi.fn((_c: unknown, _cam: Camera, o: { audio: boolean }) => {
    const s = new FakeSession();
    (s as any).options = o;
    sessions.push(s);
    return s as any;
  });
  const ctx = { client: {}, cameras: [camera], locations: [] } as unknown as AppContextValue;
  const ui = (active: boolean) => (
    <AppContext.Provider value={ctx}>
      <ScreenStack initial={{ name: 'live', cameraId: 7 }} render={() => <LiveView active={active} cameraId={7} createSession={createSession} />} />
    </AppContext.Provider>
  );
  const r = render(ui(opts.active !== false));
  return { r, sessions, createSession, rerender: (a: boolean) => r.rerender(ui(a)) };
}

describe('LiveView', () => {
  it('starts a session with audio when active', () => {
    const { sessions } = setup();
    expect(sessions).toHaveLength(1);
    expect((sessions[0] as any).options.audio).toBe(true);
    expect(sessions[0].start).toHaveBeenCalledTimes(1);
  });

  it('does not start while inactive; stops when it turns inactive, restarts when active again', () => {
    const { sessions, rerender } = setup({ active: false });
    expect(sessions.length === 0 || sessions[0].start.mock.calls.length === 0).toBe(true);
    rerender(true);
    const s = sessions[sessions.length - 1];
    expect(s.start).toHaveBeenCalledTimes(1);
    rerender(false);
    expect(s.stop).toHaveBeenCalledTimes(1);
    rerender(true);
    const s2 = sessions[sessions.length - 1];
    expect(s2.start).toHaveBeenCalledTimes(1);
  });

  it('stops on unmount', () => {
    const { r, sessions } = setup();
    act(() => { r.unmount(); });
    expect(sessions[0].stop).toHaveBeenCalledTimes(1);
  });

  it('shows the name and LIVE pill when live, overlay while connecting/reconnecting', () => {
    const { r, sessions } = setup();
    expect(r.getByText('Connecting…')).toBeTruthy();
    expect(r.getByText('Front door')).toBeTruthy();
    expect(r.queryByText('LIVE')).toBeNull();
    act(() => sessions[0].emit('live'));
    expect(r.getByText('LIVE')).toBeTruthy();
    expect(r.queryByText('Connecting…')).toBeNull();
    act(() => sessions[0].emit('reconnecting'));
    expect(r.getByText('Reconnecting…')).toBeTruthy();
    expect(r.queryByText('LIVE')).toBeNull();
  });

  it('has exactly one video, unmuted by default; the mute button toggles video.muted', () => {
    const { r } = setup();
    const videos = r.container.querySelectorAll('video');
    expect(videos).toHaveLength(1);
    const v = videos[0] as HTMLVideoElement;
    expect(v.muted).toBe(false);
    expect(v.autoplay).toBe(true);
    const btn = r.container.querySelector('#live-mute') as HTMLElement;
    expect(btn).toBeTruthy();
    fireEvent.click(btn);
    expect(v.muted).toBe(true);
    fireEvent.click(btn);
    expect(v.muted).toBe(false);
  });

  it('attaches the stream and plays', () => {
    const { r, sessions } = setup();
    const stream = { id: 'x' };
    sessions[0].stream = stream;
    act(() => sessions[0].emit('live'));
    const v = r.container.querySelector('video') as any;
    expect(v.srcObject).toBe(stream);
    expect((HTMLMediaElement.prototype as any).play).toHaveBeenCalled();
  });

  const messages: Array<[Unavailable, string]> = [
    ['offline', 'This camera is offline.'],
    ['liveViewDisabled', 'Live view is turned off for this camera in the Ring app.'],
    ['encrypted', "This camera uses end-to-end encryption, so it can't be shown on the TV."],
    ['error', "Ring couldn't start live view. Press OK to try again."],
  ];
  for (const [reason, msg] of messages) {
    it('unavailable/' + reason + ' shows its message', () => {
      const { r, sessions } = setup();
      act(() => sessions[0].emit('unavailable', reason));
      expect(r.getByText(msg)).toBeTruthy();
    });
  }

  it('OK on error retries with start()', async () => {
    const { r, sessions } = setup();
    act(() => sessions[0].emit('unavailable', 'error'));
    expect(sessions[0].start).toHaveBeenCalledTimes(1);
    fireEvent.click(r.container.querySelector('#live-retry') as HTMLElement);
    await afterPress(); // Task 19: a Button squashes for 90 ms before its action
    expect(sessions[0].start).toHaveBeenCalledTimes(2);
  });
});

describe('LiveView signal and privacy cover', () => {
  function setup2(opts: { camera?: Camera; active?: boolean; health?: any } = {}) {
    let camera = opts.camera || cam({ signal: { rssi: -50, level: 'strong' } });
    const sessions: FakeSession[] = [];
    const createSession = vi.fn(() => { const s = new FakeSession(); sessions.push(s); return s as any; });
    const request = vi.fn(async (_url: string) => opts.health || { device_health: { latest_signal_strength: -75, latest_signal_category: 'poor' } });
    const reloadDevices = vi.fn(async () => { camera = { ...camera, privacyCover: false }; r.rerender(ui(true)); });
    const ctx = () => ({ client: { request }, cameras: [camera], locations: [], reloadDevices }) as unknown as AppContextValue;
    const ui = (active: boolean) => (
      <AppContext.Provider value={ctx()}>
        <ScreenStack initial={{ name: 'live', cameraId: 7 }} render={() => <LiveView active={active} cameraId={7} createSession={createSession} />} />
      </AppContext.Provider>
    );
    const r = render(ui(opts.active !== false));
    return { r, sessions, request, reloadDevices, rerender: (a: boolean) => r.rerender(ui(a)) };
  }

  it('shows the labelled badge next to the name', () => {
    const { r } = setup2();
    expect(r.getByText('Wi-Fi: Strong')).toBeTruthy();
    expect(r.queryByText('Weak Wi-Fi: the picture may freeze or drop.')).toBeNull();
  });

  it('polls health every 60 s only while active; poor shows the weak-Wi-Fi line', async () => {
    vi.useFakeTimers();
    try {
      const { r, request, rerender } = setup2();
      expect(request).not.toHaveBeenCalled();
      await act(async () => { vi.advanceTimersByTime(60000); for (let i = 0; i < 10; i++) await Promise.resolve(); });
      expect(request).toHaveBeenCalledTimes(1);
      expect(request.mock.calls[0][0]).toBe('https://api.ring.com/clients_api/doorbots/7/health');
      expect(r.getByText('Wi-Fi: Poor')).toBeTruthy();
      expect(r.getByText('Weak Wi-Fi: the picture may freeze or drop.')).toBeTruthy();
      await act(async () => { vi.advanceTimersByTime(60000); });
      expect(request).toHaveBeenCalledTimes(2);
      rerender(false);
      await act(async () => { vi.advanceTimersByTime(300000); });
      expect(request).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('a failed health poll keeps the last badge', async () => {
    vi.useFakeTimers();
    try {
      const { r, request } = setup2();
      request.mockRejectedValueOnce(new Error('429'));
      await act(async () => { vi.advanceTimersByTime(60000); });
      expect(r.getByText('Wi-Fi: Strong')).toBeTruthy();
    } finally { vi.useRealTimers(); }
  });

  it('privacy cover shows both lines; OK reloads devices then starts a session', async () => {
    const { r, sessions, reloadDevices } = setup2({ camera: cam({ privacyCover: true }) });
    act(() => sessions[0].emit('unavailable', 'privacyCover'));
    expect(r.getByText("This device's Privacy Cover is closed.")).toBeTruthy();
    expect(r.getByText('Open the cover on the camera to see live video.')).toBeTruthy();
    const n = sessions.length;
    await act(async () => { fireEvent.click(r.container.querySelector('#live-recheck') as HTMLElement); });
    await afterPress(); // Task 19: a Button squashes for 90 ms before its action
    expect(reloadDevices).toHaveBeenCalledTimes(1);
    expect(sessions.length).toBe(n + 1);
    expect(sessions[sessions.length - 1].start).toHaveBeenCalledTimes(1);
  });
});

describe('LiveView auto-hiding controls', () => {
  const press = (keyCode: number) => fireEvent.keyDown(document.body, { keyCode });
  const controls = (r: ReturnType<typeof setup>['r']) => (r.container.querySelector('.live') as HTMLElement).getAttribute('data-controls');
  const live = (sessions: FakeSession[]) => act(() => sessions[0].emit('live'));
  const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  const proto = HTMLMediaElement.prototype as any;
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('shows the controls on entry, hides after 4 s, an arrow brings them back and does nothing else', () => {
    const { r, sessions } = setup();
    live(sessions);
    expect(controls(r)).toBe('visible');
    tick(4000);
    expect(controls(r)).toBe('hidden');
    const before = (r.container.querySelector('.focused') as HTMLElement).id;
    const seen = vi.fn();
    document.addEventListener('keydown', seen);
    press(39);
    expect(controls(r)).toBe('visible');
    expect(seen).not.toHaveBeenCalled(); // focus movement (a bubble listener) never saw it
    expect((r.container.querySelector('.focused') as HTMLElement).id).toBe(before);
    press(39);
    expect(seen).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', seen);
  });

  it('OK while hidden only reveals: it does not press the focused button', () => {
    const { r, sessions } = setup();
    live(sessions);
    tick(4000);
    press(13);
    expect(controls(r)).toBe('visible');
    expect(proto.pause).not.toHaveBeenCalled();
    expect(sessions[0].stop).not.toHaveBeenCalled();
  });

  it('Pause calls video.pause but not session.stop; Play calls video.play', () => {
    const { r, sessions } = setup();
    live(sessions);
    fireEvent.click(r.container.querySelector('#live-pause') as HTMLElement);
    expect(proto.pause).toHaveBeenCalled();
    expect(sessions[0].stop).not.toHaveBeenCalled();
    expect(r.container.querySelector('#live-pause')!.getAttribute('aria-label')).toMatch(/^Play/);
    const plays = proto.play.mock.calls.length;
    fireEvent.click(r.container.querySelector('#live-pause') as HTMLElement);
    expect(proto.play.mock.calls.length).toBeGreaterThan(plays);
    expect(sessions[0].stop).not.toHaveBeenCalled();
  });

  it('a new stream while paused stays paused', () => {
    const { r, sessions } = setup();
    live(sessions);
    fireEvent.click(r.container.querySelector('#live-pause') as HTMLElement);
    proto.pause.mockClear();
    sessions[0].stream = { id: 'again' };
    act(() => sessions[0].emit('live'));
    expect(proto.pause).toHaveBeenCalled();
  });

  it('media keys: pause 19, play 415, playPause 10252, stop 413', () => {
    const { r, sessions } = setup();
    live(sessions);
    press(19);
    expect(proto.pause).toHaveBeenCalledTimes(1);
    press(415);
    expect(r.container.querySelector('#live-pause')!.getAttribute('aria-label')).toMatch(/^Pause/);
    press(10252);
    expect(proto.pause).toHaveBeenCalledTimes(2);
    press(10252);
    press(413);
    expect(sessions[0].stop).toHaveBeenCalledTimes(1);
  });

  it('Stop calls session.stop, shows a large Play; Play calls start', async () => {
    const { r, sessions } = setup();
    live(sessions);
    expect(r.container.querySelector('#live-play')).toBeNull();
    await act(async () => { fireEvent.click(r.container.querySelector('#live-stop') as HTMLElement); });
    expect(sessions[0].stop).toHaveBeenCalledTimes(1);
    const big = r.container.querySelector('#live-play') as HTMLElement;
    expect(big).toBeTruthy();
    expect(r.container.querySelector('video')).toBeNull();
    const starts = sessions[0].start.mock.calls.length;
    await act(async () => { fireEvent.click(big); });
    expect(sessions[0].start.mock.calls.length).toBe(starts + 1);
    expect(r.container.querySelector('#live-play')).toBeNull();
    expect(r.container.querySelector('video')).toBeTruthy();
  });

  it('the stopped screen and the big Play never auto-hide', async () => {
    const { r, sessions } = setup();
    live(sessions);
    await act(async () => { fireEvent.click(r.container.querySelector('#live-stop') as HTMLElement); });
    tick(10000);
    expect(r.container.querySelector('#live-play')).toBeTruthy();
    expect(controls(r)).toBe('visible');
  });

  it('error messages and Try again never auto-hide', () => {
    const { r, sessions } = setup();
    act(() => sessions[0].emit('unavailable', 'error'));
    tick(20000);
    expect(controls(r)).toBe('visible');
    expect(r.getByText("Ring couldn't start live view. Press OK to try again.")).toBeTruthy();
    expect(r.container.querySelector('#live-retry')).toBeTruthy();
  });

  it('the poor Wi-Fi line follows the info visibility', () => {
    const { r, sessions } = setup({ camera: cam({ signal: { rssi: -80, level: 'poor' } }) });
    live(sessions);
    const weak = () => r.container.querySelector('.live-weak')!.classList.contains('is-hidden');
    expect(weak()).toBe(false);
    tick(4000);
    expect(weak()).toBe(true);
  });
});

describe('LiveView stop/play races and reloads', () => {
  const press = (keyCode: number) => fireEvent.keyDown(document.body, { keyCode });

  it('Play right after Stop waits for stop() to resolve and starts once; no LIVE pill meanwhile', async () => {
    const { r, sessions } = setup();
    act(() => sessions[0].emit('live'));
    let resolveStop!: () => void;
    sessions[0].stop.mockImplementationOnce(() => new Promise<void>((res) => { resolveStop = res; }));
    const starts = sessions[0].start.mock.calls.length;
    act(() => { press(413); });
    act(() => { press(415); });
    expect(sessions[0].start.mock.calls.length).toBe(starts);
    expect(r.queryByText('LIVE')).toBeNull();
    await act(async () => { resolveStop(); await Promise.resolve(); await Promise.resolve(); });
    expect(sessions[0].start.mock.calls.length).toBe(starts + 1);
    expect(sessions).toHaveLength(1);
    expect(r.queryByText('LIVE')).toBeNull();
    act(() => sessions[0].emit('live'));
    expect(r.getByText('LIVE')).toBeTruthy();
  });

  it('a camera object replaced with the same id does not restart a stopped stream', async () => {
    let camera = cam();
    const sessions: FakeSession[] = [];
    const createSession = vi.fn(() => { const s = new FakeSession(); sessions.push(s); return s as any; });
    const ui = () => (
      <AppContext.Provider value={{ client: {}, cameras: [camera], locations: [] } as unknown as AppContextValue}>
        <ScreenStack initial={{ name: 'live', cameraId: 7 }} render={() => <LiveView active cameraId={7} createSession={createSession} />} />
      </AppContext.Provider>
    );
    const r = render(ui());
    act(() => sessions[0].emit('live'));
    await act(async () => { press(413); });
    expect(r.container.querySelector('#live-play')).toBeTruthy();
    const stops = sessions[0].stop.mock.calls.length;
    camera = { ...camera, liveViewDisabled: !camera.liveViewDisabled }; // a session-relevant change
    r.rerender(ui());
    expect(sessions).toHaveLength(1);
    expect(sessions[0].stop.mock.calls.length).toBe(stops);
    expect(r.container.querySelector('#live-play')).toBeTruthy();
    expect(r.container.querySelector('video')).toBeNull();
    // Play after a reload uses the new camera: one fresh session, started once.
    await act(async () => { fireEvent.click(r.container.querySelector('#live-play') as HTMLElement); });
    expect(sessions).toHaveLength(2);
    expect(sessions[1].start).toHaveBeenCalledTimes(1);
    expect(r.container.querySelector('#live-play')).toBeNull();
  });
});

describe('LiveView stop/play races, round 2', () => {
  const press = (keyCode: number) => fireEvent.keyDown(document.body, { keyCode });
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

  it('Stop, reload (same id), Play while stop() is pending: the new session starts only after stop() resolves, once', async () => {
    let camera = cam();
    const sessions: FakeSession[] = [];
    const createSession = vi.fn(() => { const s = new FakeSession(); sessions.push(s); return s as any; });
    const ui = () => (
      <AppContext.Provider value={{ client: {}, cameras: [camera], locations: [] } as unknown as AppContextValue}>
        <ScreenStack initial={{ name: 'live', cameraId: 7 }} render={() => <LiveView active cameraId={7} createSession={createSession} />} />
      </AppContext.Provider>
    );
    const r = render(ui());
    act(() => sessions[0].emit('live'));
    let resolveStop!: () => void;
    sessions[0].stop.mockImplementationOnce(() => new Promise<void>((res) => { resolveStop = res; }));
    act(() => { press(413); });
    camera = { ...camera, liveViewDisabled: !camera.liveViewDisabled }; // a session-relevant change
    r.rerender(ui());
    expect(sessions).toHaveLength(1);
    act(() => { press(415); });
    expect(sessions).toHaveLength(2);
    expect(sessions[1].start).not.toHaveBeenCalled();
    expect(sessions[0].start).toHaveBeenCalledTimes(1);
    await act(async () => { resolveStop(); await flush(); });
    expect(sessions[1].start).toHaveBeenCalledTimes(1);
    expect(sessions[0].start).toHaveBeenCalledTimes(1);
  });

  it('two quick Play presses after Stop lead to a single start', async () => {
    const { sessions } = setup();
    act(() => sessions[0].emit('live'));
    let resolveStop!: () => void;
    sessions[0].stop.mockImplementationOnce(() => new Promise<void>((res) => { resolveStop = res; }));
    const starts = sessions[0].start.mock.calls.length;
    act(() => { press(413); });
    act(() => { press(415); });
    act(() => { press(415); });
    act(() => { press(10252); });
    await act(async () => { resolveStop(); await flush(); });
    expect(sessions[0].start.mock.calls.length).toBe(starts + 1);
    expect(sessions).toHaveLength(1);
  });
});

describe('LiveView stop/play races, round 3 (Stop always wins)', () => {
  const press = (keyCode: number) => fireEvent.keyDown(document.body, { keyCode });
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

  function reloadSetup() {
    let camera = cam();
    const sessions: FakeSession[] = [];
    const createSession = vi.fn(() => { const s = new FakeSession(); sessions.push(s); return s as any; });
    const ui = () => (
      <AppContext.Provider value={{ client: {}, cameras: [camera], locations: [] } as unknown as AppContextValue}>
        <ScreenStack initial={{ name: 'live', cameraId: 7 }} render={() => <LiveView active cameraId={7} createSession={createSession} />} />
      </AppContext.Provider>
    );
    const r = render(ui());
    act(() => sessions[0].emit('live'));
    const stops: Array<() => void> = [];
    const hold = (s: FakeSession) => s.stop.mockImplementationOnce(() => new Promise<void>((res) => { stops.push(res); }));
    hold(sessions[0]);
    return { r, sessions, stops, hold, reload: () => { camera = { ...camera, liveViewDisabled: !camera.liveViewDisabled }; r.rerender(ui()); } };
  }

  it('Stop, reload, Play while pending, Stop again, resolve both: the new session never starts', async () => {
    const { sessions, stops, hold, reload } = reloadSetup();
    act(() => { press(413); });
    reload();
    act(() => { press(415); });
    expect(sessions).toHaveLength(2);
    hold(sessions[1]);
    act(() => { press(413); });
    expect(sessions[1].stop).toHaveBeenCalledTimes(1);
    await act(async () => { stops.forEach((f) => f()); await flush(); });
    expect(sessions[1].start).not.toHaveBeenCalled();
    expect(sessions).toHaveLength(2);
  });

  it('Stop, reload, Play, Stop again, Play again: exactly one start, after the latest stop settles', async () => {
    const { sessions, stops, hold, reload } = reloadSetup();
    act(() => { press(413); });
    reload();
    act(() => { press(415); });
    hold(sessions[1]);
    act(() => { press(413); });
    act(() => { press(415); });
    await act(async () => { stops[0](); await flush(); });
    expect(sessions[1].start).not.toHaveBeenCalled();
    await act(async () => { stops[1](); await flush(); });
    expect(sessions[1].start).toHaveBeenCalledTimes(1);
    expect(sessions).toHaveLength(2);
  });
});

describe('LiveView and device reloads (session key)', () => {
  function reloadable(initial: Camera) {
    let camera = initial;
    const sessions: FakeSession[] = [];
    const createSession = vi.fn(() => { const s = new FakeSession(); sessions.push(s); return s as any; });
    const ui = () => (
      <AppContext.Provider value={{ client: {}, cameras: [camera], locations: [] } as unknown as AppContextValue}>
        <ScreenStack initial={{ name: 'live', cameraId: 7 }} render={() => <LiveView active cameraId={7} createSession={createSession} />} />
      </AppContext.Provider>
    );
    const r = render(ui());
    return { r, sessions, createSession, reload: (over: Partial<Camera>) => { camera = { ...camera, ...over }; act(() => { r.rerender(ui()); }); } };
  }

  it('a reload with the same id and session fields (new siren, Wi-Fi, battery data) does not touch the session', () => {
    const h = reloadable(cam());
    expect(h.sessions).toHaveLength(1);
    h.reload({ sirenSecondsRemaining: 12, hasSiren: true, batteryLife: 50, hasBattery: true, signal: { rssi: -60, level: 'good' as any } });
    expect(h.createSession).toHaveBeenCalledTimes(1);
    expect(h.sessions[0].stop).not.toHaveBeenCalled();
    expect(h.sessions[0].start).toHaveBeenCalledTimes(1);
  });

  it('a reload that opens the privacy cover starts a session', () => {
    const h = reloadable(cam({ privacyCover: true }));
    h.reload({ privacyCover: false });
    expect(h.createSession).toHaveBeenCalledTimes(2);
    expect(h.sessions[0].stop).toHaveBeenCalledTimes(1);
    expect(h.sessions[1].start).toHaveBeenCalledTimes(1);
  });

  it('a reload that brings the camera online starts a session', () => {
    const h = reloadable(cam({ online: false }));
    h.reload({ online: true });
    expect(h.createSession).toHaveBeenCalledTimes(2);
    expect(h.sessions[1].start).toHaveBeenCalledTimes(1);
  });
});
