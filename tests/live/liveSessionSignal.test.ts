// LiveSession over Ring's signalling session (camera controls Task 4): a camera that can move, in a
// view that offers Move, gets its video and its pan/tilt adapter from one signalling session. Every
// other camera and view keeps liveview/start (tests/live/liveSession.test.ts, unchanged).
import { describe, it, expect, beforeEach } from 'vitest';
import { LiveSession, PENDING_END_WAIT_CAP_MS, SIGNAL_FALLBACK_AFTER, resetPendingEndsForTests, type LiveState, type Unavailable } from '../../src/live/liveSession';
import type { SignalCloseReason, SignalSessionOptions } from '../../src/live/signalSession';
import { LoggedOutError, type Camera } from '../../src/ring/types';
import { makeFakePeerCtor, type FakePeerBase, type FakePeerCtor } from '../fakes/fakePeer';
import { makeFakeClock, type FakeClock } from '../fakes/fakeClock';
import { CAM_CAPS } from '../fakes/camera';

beforeEach(() => resetPendingEndsForTests());

const START = 'https://api.ring.com/integrations/v1/liveview/start';
const END = 'https://api.ring.com/integrations/v1/liveview/end';
const ANSWER = 'v=0\r\nm=video 9\r\nm=audio 9\r\n';

const PTZ_CAM: Camera = {
  id: 90002,
  name: 'Downstairs',
  kind: 'stickup_cam_mini_ptz_v1',
  locationId: 'loc-1',
  isDoorbell: false,
  shared: false,
  batteryLife: null, hasBattery: false, hasSiren: true, sirenSecondsRemaining: 0,
  online: true,
  liveViewDisabled: false,
  encrypted: false,
  iconName: 'camera', signal: { rssi: null, level: null }, privacyCover: false, ...CAM_CAPS,
  canMove: true,
};

/** A stand-in for createSignalSession: the test plays Ring. */
class FakeSignal {
  state: 'connecting' | 'live' | 'closed' = 'connecting';
  closeReason: SignalCloseReason | null = null;
  startCalls = 0;
  closeCalls = 0;
  rpcs: Array<{ method: string; params: any; resolve: (v: unknown) => void; reject: (e: unknown) => void }> = [];
  private closeLs: Array<(r: SignalCloseReason) => void> = [];
  private notifyLs: Array<(m: string, p: any) => void> = [];
  private settle: { resolve: () => void; reject: (e: unknown) => void } | null = null;
  private started: Promise<void> | null = null;
  constructor(public opts: SignalSessionOptions) {}
  start() {
    this.startCalls++;
    if (!this.started) this.started = new Promise<void>((resolve, reject) => (this.settle = { resolve, reject }));
    return this.started;
  }
  /** Ring's answer is applied. */
  answer() {
    this.state = 'live';
    if (this.settle) this.settle.resolve();
  }
  /** The session ends on its own (a dropped socket, Ring's close, a failed start...). */
  drop(reason: SignalCloseReason, startError = 'SOCKET_CLOSED') {
    if (this.state === 'closed') return;
    this.state = 'closed';
    this.closeReason = reason;
    this.closeLs.splice(0).forEach((cb) => cb(reason));
    this.rpcs.splice(0).forEach((r) => r.reject(new Error('SESSION_CLOSED')));
    if (this.settle) this.settle.reject(startError === 'LOGGED_OUT' ? new LoggedOutError() : new Error(startError));
  }
  /** start() rejects with `err` (the ticket request failed). */
  failWith(err: unknown, reason: SignalCloseReason = 'ticket-failed') {
    this.state = 'closed';
    this.closeReason = reason;
    this.closeLs.splice(0).forEach((cb) => cb(reason));
    if (this.settle) this.settle.reject(err);
  }
  close() {
    this.closeCalls++;
    this.drop('closed', 'SESSION_CLOSED');
  }
  onClose(cb: (r: SignalCloseReason) => void) {
    if (this.state === 'closed') {
      cb(this.closeReason || 'closed');
      return () => {};
    }
    this.closeLs.push(cb);
    return () => (this.closeLs = this.closeLs.filter((l) => l !== cb));
  }
  onNotification(cb: (m: string, p: any) => void) {
    this.notifyLs.push(cb);
    return () => (this.notifyLs = this.notifyLs.filter((l) => l !== cb));
  }
  notify(method: string, params: any) {
    this.notifyLs.slice().forEach((cb) => cb(method, params));
  }
  rpc(method: string, params?: any) {
    if (this.state === 'closed') return Promise.reject(new Error('SESSION_CLOSED'));
    return new Promise<unknown>((resolve, reject) => this.rpcs.push({ method, params, resolve, reject }));
  }
}

function setup(opts: { camera?: Partial<Camera>; move?: boolean; audio?: boolean } = {}) {
  const clock: FakeClock = makeFakeClock();
  const calls: Array<{ url: string; json: any }> = [];
  const client = {
    async request<T>(url: string, init: { method?: string; json?: unknown } = {}): Promise<T> {
      calls.push({ url, json: init.json });
      if (url === START) return { sdp: ANSWER } as unknown as T;
      return undefined as T;
    },
  };
  const Peer: FakePeerCtor = makeFakePeerCtor();
  const signals: FakeSignal[] = [];
  const states: Array<[LiveState, Unavailable | undefined]> = [];
  let notifications = 0;
  const session = new LiveSession(client, { ...PTZ_CAM, ...opts.camera }, {
    audio: opts.audio ?? true,
    move: opts.move ?? true,
    now: clock.now,
    sleep: clock.sleep,
    setTimer: clock.setTimer,
    PeerImpl: Peer as any,
    SignalImpl: (o: SignalSessionOptions) => {
      const s = new FakeSignal(o);
      signals.push(s);
      return s as any;
    },
  });
  session.onChange((s, r) => {
    notifications++;
    states.push([s, r]);
  });
  const peer = (): FakePeerBase => Peer.instances[Peer.instances.length - 1];
  const signal = () => signals[signals.length - 1];
  const lastState = () => states[states.length - 1];
  return { clock, calls, Peer, signals, session, peer, signal, states, lastState, notifications: () => notifications };
}

type T = ReturnType<typeof setup>;

/** Starts, answers, and brings the stream to `live` with advancing frames. */
async function goLive(t: T) {
  t.session.start();
  await t.clock.flush();
  t.signal().answer();
  await t.clock.flush();
  t.peer().emitTrack('video');
  t.peer().emitTrack('audio');
  t.peer().autoFrames = true;
  await t.clock.advance(2000);
  expect(t.lastState()).toEqual(['live', undefined]);
}

describe('which path a camera takes', () => {
  it('a camera that can move, in a view with Move: one signalling session, no liveview/start or end', async () => {
    const t = setup();
    await goLive(t);
    expect(t.signals.length).toBe(1);
    expect(t.calls.filter((c) => c.url === START || c.url === END)).toEqual([]);
    const o = t.signal().opts;
    expect(o.cameraId).toBe(90002);
    expect(o.pc).toBe(t.peer() as any);
    expect(o.audio).toBe(true);
    expect(t.session.stream).toBe(t.peer().remoteStream);
    await t.session.stop();
    expect(t.calls.filter((c) => c.url === END)).toEqual([]);
  });

  it('passes a fresh peer: LiveSession makes no offer of its own on it (the session does)', async () => {
    const t = setup();
    t.session.start();
    await t.clock.flush();
    expect(t.signal().opts.pc).toBe(t.peer() as any);
    expect(t.peer().transceivers).toEqual([]);
    expect(t.peer().localDescription).toBeNull();
  });

  it('a camera that cannot move keeps liveview/start, even in a view with Move', async () => {
    const t = setup({ camera: { canMove: false, kind: 'stickup_cam_mini_v2', id: 90003 } });
    t.session.start();
    await t.clock.flush();
    expect(t.signals).toEqual([]);
    expect(t.calls.filter((c) => c.url === START).length).toBe(1);
    expect(t.calls[0].json.device_id).toBe(90003);
    expect(t.session.ptz).toBeNull();
  });

  it('a camera that can move but is shared with this account keeps liveview/start (no Move)', async () => {
    const t = setup({ camera: { shared: true } });
    t.session.start();
    await t.clock.flush();
    expect(t.signals).toEqual([]);
    expect(t.calls.filter((c) => c.url === START).length).toBe(1);
    expect(t.session.ptz).toBeNull();
  });

  it('a camera that can move, in a view without Move (multi-view, shuffle, the doorbell bar), keeps liveview/start', async () => {
    const t = setup({ move: false });
    t.session.start();
    await t.clock.flush();
    expect(t.signals).toEqual([]);
    expect(t.calls.filter((c) => c.url === START).length).toBe(1);
    expect(t.session.ptz).toBeNull();
  });
});

describe('after the same camera on liveview/start (Multi-view to Live View)', () => {
  it("waits for that session's liveview/end, as liveview/start does", async () => {
    const clock = makeFakeClock();
    let endDone!: () => void;
    const httpClient = {
      async request<T>(url: string): Promise<T> {
        if (url === START) return { sdp: ANSWER } as unknown as T;
        if (url === END) await new Promise<void>((r) => (endDone = r));
        return undefined as T;
      },
    };
    const Peer = makeFakePeerCtor();
    const tile = new LiveSession(httpClient, PTZ_CAM, { audio: false, now: clock.now, sleep: clock.sleep, setTimer: clock.setTimer, PeerImpl: Peer as any });
    tile.start();
    await clock.flush();
    tile.stop();
    await clock.flush();
    const signals: FakeSignal[] = [];
    const live = new LiveSession(httpClient, PTZ_CAM, {
      audio: true, move: true, now: clock.now, sleep: clock.sleep, setTimer: clock.setTimer, PeerImpl: Peer as any,
      SignalImpl: (o: SignalSessionOptions) => { const x = new FakeSignal(o); signals.push(x); return x as any; },
    });
    live.start();
    await clock.flush();
    expect(signals.length).toBe(0);
    endDone();
    await clock.flush();
    expect(signals.length).toBe(0); // and the settle wait after a stop()
    await clock.advance(PENDING_END_WAIT_CAP_MS);
    expect(signals.length).toBe(1);
  });

  it('stopped while waiting: no session is made', async () => {
    const clock = makeFakeClock();
    const httpClient = {
      async request<T>(url: string): Promise<T> {
        if (url === START) return { sdp: ANSWER } as unknown as T;
        if (url === END) await new Promise<void>(() => {});
        return undefined as T;
      },
    };
    const Peer = makeFakePeerCtor();
    const tile = new LiveSession(httpClient, PTZ_CAM, { audio: false, now: clock.now, sleep: clock.sleep, setTimer: clock.setTimer, PeerImpl: Peer as any });
    tile.start();
    await clock.flush();
    tile.stop();
    await clock.flush();
    const signals: FakeSignal[] = [];
    const live = new LiveSession(httpClient, PTZ_CAM, {
      audio: true, move: true, now: clock.now, sleep: clock.sleep, setTimer: clock.setTimer, PeerImpl: Peer as any,
      SignalImpl: (o: SignalSessionOptions) => { const x = new FakeSignal(o); signals.push(x); return x as any; },
    });
    const peersBefore = Peer.instances.length;
    live.start();
    await clock.flush();
    await live.stop();
    await clock.advance(PENDING_END_WAIT_CAP_MS);
    expect(signals.length).toBe(0);
    expect(Peer.instances.length).toBe(peersBefore);
  });
});

describe('the pan/tilt adapter', () => {
  it('appears (with a notify) once the answer is applied, and goes with the session', async () => {
    const t = setup();
    t.session.start();
    await t.clock.flush();
    expect(t.session.ptz).toBeNull();
    const before = t.notifications();
    t.signal().answer();
    await t.clock.flush();
    expect(t.session.ptz).not.toBeNull();
    expect(t.notifications()).toBeGreaterThan(before);
    const ptz = t.session.ptz!;
    // It drives this session's rpc.
    ptz.step('pan', 'LEFT').catch(() => {});
    expect(t.signal().rpcs.map((r) => [r.method, r.params])).toEqual([['PTZ.Pan.Step', { direction: 'LEFT' }]]);
    await t.session.stop();
    expect(t.session.ptz).toBeNull();
  });

  it('is one adapter per session: the same object for the whole session, a new one after a reconnect', async () => {
    const t = setup();
    await goLive(t);
    const first = t.session.ptz;
    await t.clock.advance(4000);
    expect(t.session.ptz).toBe(first);
    t.signal().drop('socket-closed');
    expect(t.session.ptz).toBeNull();
    await t.clock.advance(60_000);
    t.signal().answer();
    await t.clock.flush();
    expect(t.signals.length).toBe(2);
    expect(t.session.ptz).not.toBeNull();
    expect(t.session.ptz).not.toBe(first);
  });

  it('a session that closes between its answer and LiveSession seeing it never exposes an adapter', async () => {
    const t = setup();
    t.session.start();
    await t.clock.flush();
    const s = t.signal();
    s.answer();
    s.state = 'closed'; // closed in the same turn, before the start's continuation runs
    await t.clock.flush();
    expect(t.session.ptz).toBeNull();
  });
});

describe('losing the session (Review Focus 2)', () => {
  it('a dropped session: stream and adapter go at once, the peer is closed later, a new peer and session follow', async () => {
    const t = setup();
    await goLive(t);
    const pc1 = t.peer();
    t.signal().drop('ping-lost');
    expect(t.session.stream).toBeNull();
    expect(t.session.ptz).toBeNull();
    expect(pc1.closed).toBe(false); // never inside the session's own close
    await t.clock.flush();
    await t.clock.advance(0);
    expect(pc1.closed).toBe(true);
    expect(t.lastState()[0]).toBe('reconnecting');
    await t.clock.advance(60_000);
    expect(t.signals.length).toBe(2);
    expect(t.Peer.instances.length).toBe(2);
    expect(t.signals[1].opts.pc).toBe(t.Peer.instances[1] as any);
    expect(t.signals[1].opts.pc).not.toBe(pc1 as any);
  });

  it('the camera saying it could not connect (camera-failed) is a lost session too', async () => {
    const t = setup();
    await goLive(t);
    t.signal().drop('camera-failed', 'CAMERA_FAILED');
    expect(t.session.ptz).toBeNull();
    expect(t.lastState()[0]).toBe('reconnecting');
  });

  it('keeps the frame-stall check: frames stop -> the session is closed and restarted', async () => {
    const t = setup();
    await goLive(t);
    t.peer().autoFrames = false;
    await t.clock.advance(10_000);
    expect(t.signals[0].closeCalls).toBe(1);
    expect(t.session.ptz).toBeNull();
    await t.clock.advance(60_000);
    expect(t.signals.length).toBe(2);
  });

  it('keeps the ICE check: a failed peer closes the session', async () => {
    const t = setup();
    await goLive(t);
    t.peer().setState('failed');
    expect(t.signals[0].closeCalls).toBe(1);
    expect(t.peer().closedInEvent).toBe(0);
    expect(t.session.ptz).toBeNull();
  });

  it('never closes the peer while its getStats is pending (Chromium 68)', async () => {
    const t = setup();
    await goLive(t);
    const pc = t.peer();
    pc.holdStats = true;
    await t.clock.advance(2000); // a poll's getStats now hangs
    t.signal().drop('socket-closed');
    await t.clock.advance(0);
    await t.clock.flush();
    expect(pc.closed).toBe(false);
    pc.releaseStats();
    await t.clock.flush();
    await t.clock.advance(0);
    expect(pc.closed).toBe(true);
    expect(pc.closedDuringStats).toBe(0);
  });

  it('stop() closes the session and the peer, and no new session follows', async () => {
    const t = setup();
    await goLive(t);
    await t.session.stop();
    expect(t.signals[0].closeCalls).toBe(1);
    await t.clock.advance(0);
    expect(t.peer().closed).toBe(true);
    await t.clock.advance(120_000);
    expect(t.signals.length).toBe(1);
    expect(t.session.isRunning).toBe(false);
  });

  it('stop() while the session is still starting closes it and makes no adapter', async () => {
    const t = setup();
    t.session.start();
    await t.clock.flush();
    const s = t.signal();
    await t.session.stop();
    expect(s.closeCalls).toBe(1);
    await t.clock.flush();
    expect(t.session.ptz).toBeNull();
    await t.clock.advance(120_000);
    expect(t.signals.length).toBe(1);
  });
});

describe('start failures', () => {
  it('a failed start restarts with backoff on a new peer and session', async () => {
    const t = setup();
    t.session.start();
    await t.clock.flush();
    t.signal().drop('socket-closed', 'SOCKET_CLOSED');
    await t.clock.flush();
    expect(t.lastState()).toEqual(['connecting', undefined]);
    // First failure: no wait.
    await t.clock.advance(0);
    expect(t.signals.length).toBe(2);
    expect(t.Peer.instances.length).toBe(2);
    expect(t.Peer.instances[0].closed).toBe(true);
  });

  it('a lost login (ticket request) gives up: unavailable, error', async () => {
    const t = setup();
    t.session.start();
    await t.clock.flush();
    t.signal().failWith(new LoggedOutError());
    await t.clock.flush();
    expect(t.lastState()).toEqual(['unavailable', 'error']);
    await t.clock.advance(120_000);
    expect(t.signals.length).toBe(1);
  });

  it('after two failed starts in a row, falls back to liveview/start (no Move) until the next start()', async () => {
    expect(SIGNAL_FALLBACK_AFTER).toBe(2);
    const t = setup();
    t.session.start();
    await t.clock.flush();
    t.signal().drop('start-timeout', 'START_TIMEOUT');
    await t.clock.flush();
    await t.clock.advance(60_000);
    expect(t.signals.length).toBe(2);
    t.signal().drop('socket-error', 'SOCKET_FAILED');
    await t.clock.flush();
    await t.clock.advance(1000); // the second failure's backoff
    expect(t.signals.length).toBe(2);
    expect(t.calls.filter((c) => c.url === START).length).toBe(1);
    expect(t.session.ptz).toBeNull();
    // Stop and Play: signalling is tried again.
    await t.session.stop();
    await t.clock.advance(5000);
    t.session.start();
    await t.clock.flush();
    expect(t.signals.length).toBe(3);
  });

  it('a session that showed frames resets the count', async () => {
    const t = setup();
    t.session.start();
    await t.clock.flush();
    t.signal().drop('start-timeout', 'START_TIMEOUT');
    await t.clock.flush();
    await t.clock.advance(0);
    expect(t.signals.length).toBe(2);
    t.signal().answer();
    await t.clock.flush();
    t.peer().emitTrack('video');
    t.peer().autoFrames = true;
    await t.clock.advance(2000);
    expect(t.lastState()).toEqual(['live', undefined]);
    t.signal().drop('socket-closed');
    await t.clock.advance(60_000);
    expect(t.signals.length).toBe(3);
    t.signal().drop('start-timeout', 'START_TIMEOUT');
    await t.clock.flush();
    await t.clock.advance(60_000);
    expect(t.signals.length).toBe(4);
    expect(t.calls.filter((c) => c.url === START).length).toBe(0);
  });

  it('answered but never a frame counts as a failed start: twice, and it falls back', async () => {
    const t = setup();
    t.session.start();
    await t.clock.flush();
    t.signal().answer();
    await t.clock.flush();
    await t.clock.advance(10_000); // the stall check: no frame in 8 s
    expect(t.signals[0].closeCalls).toBe(1);
    await t.clock.advance(1000);
    expect(t.signals.length).toBe(2);
    t.signal().answer();
    await t.clock.flush();
    await t.clock.advance(10_000);
    await t.clock.advance(5000);
    expect(t.signals.length).toBe(2);
    expect(t.calls.filter((c) => c.url === START).length).toBe(1);
  });
});

describe('sound', () => {
  it('always asks Ring for audio; a silent session disables the audio track, as on the HTTP path', async () => {
    const t = setup({ audio: false });
    t.session.start();
    await t.clock.flush();
    expect(t.signal().opts.audio).toBe(true);
    t.signal().answer();
    await t.clock.flush();
    const track = t.peer().emitTrack('audio');
    expect(track.enabled).toBe(false);
    t.session.setAudio(true);
    expect(track.enabled).toBe(true);
  });
});
