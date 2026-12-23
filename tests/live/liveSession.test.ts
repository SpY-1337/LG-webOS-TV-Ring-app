import { describe, it, expect, beforeEach } from 'vitest';
import { LiveSession, PENDING_END_SETTLE_MS, PENDING_END_WAIT_CAP_MS, resetPendingEndsForTests, type LiveState, type Unavailable } from '../../src/live/liveSession';
import { LoggedOutError, RateLimitedError, RingHttpError, type Camera } from '../../src/ring/types';
import { makeFakePeerCtor, type FakePeerBase, type FakePeerCtor } from '../fakes/fakePeer';
import { makeFakeClock, type FakeClock } from '../fakes/fakeClock';
import { CAM_CAPS } from '../fakes/camera';

beforeEach(() => resetPendingEndsForTests());

const START = 'https://api.ring.com/integrations/v1/liveview/start';
const END = 'https://api.ring.com/integrations/v1/liveview/end';
const ANSWER = 'v=0\r\na=extmap-allow-mixed\r\nm=video 9\r\nm=audio 9\r\n';
const STALL_RESTART_MS = 10_000; // the 8000 ms stall plus the 2000 ms poll that sees it
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const CAMERA: Camera = {
  id: 1234,
  name: 'Front Door',
  kind: 'lpd_v2',
  locationId: 'loc-1',
  isDoorbell: true,
  shared: false,
  batteryLife: null, hasBattery: false, hasSiren: false, sirenSecondsRemaining: 0,
  online: true,
  liveViewDisabled: false,
  encrypted: false,
  iconName: 'alerts', signal: { rssi: null, level: null }, privacyCover: false, ...CAM_CAPS,
};

interface Call {
  url: string;
  json: any;
  at: number;
}

function makeClient(clock: FakeClock) {
  const calls: Call[] = [];
  let startImpl: (json: any) => Promise<any> = async () => ({ sdp: ANSWER });
  return {
    calls,
    starts: () => calls.filter((c) => c.url === START),
    ends: () => calls.filter((c) => c.url === END),
    onStart(fn: (json: any) => Promise<any>) {
      startImpl = fn;
    },
    async request<T>(url: string, init: { method?: string; json?: unknown } = {}): Promise<T> {
      calls.push({ url, json: init.json, at: clock.now() });
      expect(init.method).toBe('POST');
      if (url === START) return startImpl(init.json);
      return undefined as T;
    },
  };
}

function setup(opts: { audio?: boolean; camera?: Partial<Camera>; gathered?: boolean } = {}) {
  const clock = makeFakeClock();
  const client = makeClient(clock);
  const Peer: FakePeerCtor = makeFakePeerCtor({ gathered: opts.gathered });
  const states: Array<[LiveState, Unavailable | undefined]> = [];
  const session = new LiveSession(client, { ...CAMERA, ...opts.camera }, {
    audio: opts.audio ?? true,
    now: clock.now,
    sleep: clock.sleep,
    setTimer: clock.setTimer,
    PeerImpl: Peer as any,
  });
  session.onChange((s, r) => states.push([s, r]));
  const peer = (): FakePeerBase => Peer.instances[Peer.instances.length - 1];
  const lastState = () => states[states.length - 1];
  return { clock, client, Peer, states, session, peer, lastState };
}

/** Starts the session and brings it to `live` with advancing frames. */
async function goLive(t: ReturnType<typeof setup>) {
  t.session.start();
  await t.clock.flush();
  t.peer().emitTrack('video');
  t.peer().emitTrack('audio');
  t.peer().autoFrames = true;
  await t.clock.advance(2000);
  expect(t.lastState()).toEqual(['live', undefined]);
}

describe('LiveSession happy path', () => {
  it('starts a Ring live view and goes connecting -> live when frames advance', async () => {
    const t = setup();
    t.session.start();
    expect(t.states).toEqual([['connecting', undefined]]);
    await t.clock.flush();

    expect(t.client.starts()).toHaveLength(1);
    const body = t.client.starts()[0].json;
    expect(body.session_id).toMatch(UUID);
    expect(body.device_id).toBe(1234);
    expect(body.protocol).toBe('webrtc');
    expect(body.sdp).toBe('v=0\r\nm=video\r\n');
    expect(t.peer().remoteDescription).toEqual({ type: 'answer', sdp: 'v=0\r\nm=video 9\r\nm=audio 9\r\n' });
    // the offer keeps its recvonly audio m-line
    expect(t.peer().transceivers.map((x) => x.kind)).toEqual(['video', 'audio']);

    t.peer().emitTrack('video');
    t.peer().emitTrack('audio');
    expect(t.session.stream).toBe(t.peer().remoteStream);
    // no frames yet: still connecting
    await t.clock.advance(2000);
    expect(t.lastState()).toEqual(['connecting', undefined]);
    t.peer().setFrames(12);
    await t.clock.advance(2000);
    expect(t.lastState()).toEqual(['live', undefined]);
    expect(t.session.state).toBe('live');
  });

  it('keeps the decoder the stats name (from its own polls), announces a change, and forgets it with the stream', async () => {
    const t = setup();
    t.session.start();
    await t.clock.flush();
    t.peer().emitTrack('video');
    expect(t.session.decoder).toBeNull();
    const rtp = (frames: number, decoder: string) => [{ type: 'inbound-rtp', kind: 'video', framesDecoded: frames, decoderImplementation: decoder, bytesReceived: frames }];
    t.peer().stats = rtp(5, 'RTCVideoDecoderWebOS');
    await t.clock.advance(2000);
    expect(t.session.state).toBe('live');
    expect(t.session.decoder).toBe('RTCVideoDecoderWebOS');
    const heard = t.states.length;
    t.peer().stats = rtp(40, 'FFmpeg (fallback from: RTCVideoDecoderWebOS)');
    await t.clock.advance(2000);
    expect(t.session.decoder).toBe('FFmpeg (fallback from: RTCVideoDecoderWebOS)');
    expect(t.states.length).toBe(heard + 1); // announced, with the state unchanged
    t.peer().stats = rtp(80, 'FFmpeg (fallback from: RTCVideoDecoderWebOS)');
    await t.clock.advance(2000);
    expect(t.states.length).toBe(heard + 1); // nothing new: not announced again
    await t.session.stop();
    expect(t.session.decoder).toBeNull();
  });

  it('audio: false disables every received audio track; setAudio toggles them', async () => {
    const t = setup({ audio: false });
    t.session.start();
    await t.clock.flush();
    const a = t.peer().emitTrack('audio');
    const v = t.peer().emitTrack('video');
    expect(a.enabled).toBe(false);
    expect(v.enabled).toBe(true);
    expect(t.session.stream!.getAudioTracks().every((x) => x.enabled === false)).toBe(true);
    t.session.setAudio(true);
    expect(a.enabled).toBe(true);
    t.session.setAudio(false);
    expect(a.enabled).toBe(false);
    expect(v.enabled).toBe(true);
  });

  it('keeps a healthy stream running without restarting', async () => {
    const t = setup();
    await goLive(t);
    await t.clock.advance(10 * 60_000);
    expect(t.client.starts()).toHaveLength(1);
    expect(t.client.ends()).toHaveLength(0);
    expect(t.lastState()).toEqual(['live', undefined]);
  });
});

describe('LiveSession unavailable (Review Focus 2)', () => {
  it.each([
    [{ online: false }, 'offline'],
    [{ liveViewDisabled: true }, 'liveViewDisabled'],
    [{ encrypted: true }, 'encrypted'],
    [{ privacyCover: true }, 'privacyCover'],
  ] as Array<[Partial<Camera>, Unavailable]>)('camera %o -> unavailable/%s with no request', async (camera, reason) => {
    const t = setup({ camera });
    t.session.start();
    await t.clock.advance(60_000);
    expect(t.states).toEqual([['unavailable', reason]]);
    expect(t.client.calls).toHaveLength(0);
    expect(t.Peer.instances).toHaveLength(0);
  });

  it('liveview/start answering 4xx three times in a row -> unavailable/error and no further attempts', async () => {
    const t = setup();
    t.client.onStart(async () => {
      throw new RingHttpError(400, { error: 'bad request' });
    });
    t.session.start();
    await t.clock.advance(60 * 60_000);
    expect(t.client.starts()).toHaveLength(3);
    expect(t.lastState()).toEqual(['unavailable', 'error']);
    expect(t.Peer.instances.every((p) => p.closed)).toBe(true);
    // Ring refused each start, so there is no session to end
    expect(t.client.ends()).toHaveLength(0);
    expect(t.clock.pending()).toBe(0);
  });

  it('a success between 4xx answers resets the run', async () => {
    const t = setup();
    let n = 0;
    t.client.onStart(async () => {
      n++;
      if (n === 3) return { sdp: ANSWER };
      throw new RingHttpError(404, null);
    });
    t.session.start();
    // 404, 404, ok -> stalls (no frames) -> 404, 404, 404 -> give up
    await t.clock.advance(60 * 60_000);
    expect(t.client.starts()).toHaveLength(6);
    expect(t.lastState()).toEqual(['unavailable', 'error']);
  });

  it('LoggedOutError is not retried', async () => {
    const t = setup();
    t.client.onStart(async () => {
      throw new LoggedOutError();
    });
    t.session.start();
    await t.clock.advance(60 * 60_000);
    expect(t.client.starts()).toHaveLength(1);
    expect(t.client.ends()).toHaveLength(0);
    expect(t.lastState()).toEqual(['unavailable', 'error']);
  });

  it('5xx answers keep retrying with backoff', async () => {
    const t = setup();
    t.client.onStart(async () => {
      throw new RingHttpError(503, null);
    });
    t.session.start();
    await t.clock.advance(60_000);
    const at = t.client.starts().map((c) => c.at - t.client.starts()[0].at);
    expect(at.slice(0, 6)).toEqual([0, 0, 1000, 3000, 8000, 18000]);
    // a 5xx may have left a half-made session behind: each one is ended
    expect(t.client.ends().map((c) => c.json.session_id)).toEqual(t.client.starts().map((c) => c.json.session_id));
    expect(t.lastState()).toEqual(['connecting', undefined]);
  });

  it('a 429 waits at least 30 000 ms before the next attempt', async () => {
    const t = setup();
    t.client.onStart(async () => {
      throw new RateLimitedError();
    });
    t.session.start();
    await t.clock.advance(29_999);
    expect(t.client.starts()).toHaveLength(1);
    await t.clock.advance(1);
    expect(t.client.starts()).toHaveLength(2);
  });

  it('start() after unavailable/error tries again', async () => {
    const t = setup();
    t.client.onStart(async () => {
      throw new LoggedOutError();
    });
    t.session.start();
    await t.clock.flush();
    t.client.onStart(async () => ({ sdp: ANSWER }));
    t.session.start();
    await t.clock.flush();
    expect(t.client.starts()).toHaveLength(2);
    expect(t.lastState()).toEqual(['connecting', undefined]);
  });
});

describe('LiveSession restart backoff (Review Focus 3)', () => {
  /** Lets the current session live `liveMs`, fails it, and returns the wait until the next start. */
  async function failAfter(t: ReturnType<typeof setup>, liveMs: number): Promise<number> {
    const before = t.client.starts().length;
    await t.clock.advance(liveMs);
    const failAt = t.clock.now();
    t.peer().setState('failed');
    await t.clock.runUntil(() => t.client.starts().length === before + 1, 120_000);
    return t.client.starts()[before].at - failAt;
  }

  it('five failures within 10 minutes wait 0, 1000, 2000, 5000, 10000 ms, then 30000', async () => {
    const t = setup();
    t.session.start();
    await t.clock.flush();
    const waits: number[] = [];
    for (let i = 0; i < 6; i++) waits.push(await failAfter(t, 1000));
    expect(waits).toEqual([0, 1000, 2000, 5000, 10000, 30000]);
    // every failed session was ended, each with its own id
    const ids = t.client.starts().map((c) => c.json.session_id);
    expect(new Set(ids).size).toBe(7);
    expect(t.client.ends().map((c) => c.json.session_id)).toEqual(ids.slice(0, 6));
    expect(t.lastState()).toEqual(['connecting', undefined]);
  });

  it('reports reconnecting after having been live', async () => {
    const t = setup();
    await goLive(t);
    t.peer().setState('failed');
    expect(t.lastState()).toEqual(['reconnecting', undefined]);
    expect(t.session.stream).toBeNull();
    await t.clock.advance(0);
    t.peer().emitTrack('video');
    t.peer().autoFrames = true;
    await t.clock.advance(2000);
    expect(t.lastState()).toEqual(['live', undefined]);
  });

  it('a session that lived 30 000 ms resets the failure count', async () => {
    const t = setup();
    t.session.start();
    await t.clock.flush();
    expect(await failAfter(t, 1000)).toBe(0);
    expect(await failAfter(t, 1000)).toBe(1000);
    expect(await failAfter(t, 1000)).toBe(2000);
    // healthy run: frames keep flowing for 30 s
    t.peer().autoFrames = true;
    expect(await failAfter(t, 30_000)).toBe(0);
    expect(await failAfter(t, 1000)).toBe(0);
    expect(await failAfter(t, 1000)).toBe(1000);
  });

  it('failures older than 10 minutes no longer count (history kept across stop/start)', async () => {
    const t = setup();
    t.session.start();
    await t.clock.flush();
    for (let i = 0; i < 5; i++) await failAfter(t, 1000);
    await t.session.stop();
    await t.clock.advance(PENDING_END_SETTLE_MS);
    t.session.start();
    await t.clock.flush();
    expect(await failAfter(t, 1000)).toBe(30000);
    await t.session.stop();
    await t.clock.advance(10 * 60_000);
    t.session.start();
    await t.clock.flush();
    expect(await failAfter(t, 1000)).toBe(0);
  });

  it('stop() during a pending wait -> no further liveview/start, exactly one liveview/end for the current id', async () => {
    const t = setup();
    t.session.start();
    await t.clock.flush();
    await failAfter(t, 1000);
    await failAfter(t, 1000);
    await t.clock.advance(1000);
    t.peer().setState('failed'); // next wait is 2000 ms
    const current = t.client.starts()[2].json.session_id;
    await t.clock.advance(1000);
    await t.session.stop();
    await t.clock.advance(60 * 60_000);
    expect(t.client.starts()).toHaveLength(3);
    expect(t.client.ends().filter((c) => c.json.session_id === current)).toHaveLength(1);
    expect(t.clock.pending()).toBe(0);
  });

  // Task 19b. On webOS 5 (Chromium 68) RTCPeerConnection.close() while that peer's getStats() is
  // still pending blocks the page's main thread for good (4 of 5 on the TV; 0 of 6 once the stats
  // had settled). Back during the 2 s stats poll froze the app. close() must wait for the stats.
  describe('never closes the peer while its getStats() is pending (Chromium 68 hang)', () => {
    async function liveWithStatsInFlight() {
      const t = setup();
      await goLive(t);
      t.peer().holdStats = true;
      await t.clock.advance(2000); // the next poll asks for stats, which stay pending
      expect(t.peer().statsInFlight).toBe(1);
      return t;
    }

    it('stop() during a stats poll ends the session at once and closes the peer once the stats settle', async () => {
      const t = await liveWithStatsInFlight();
      const p = t.peer();
      const id = t.client.starts()[0].json.session_id;
      await t.session.stop();
      expect(t.session.stream).toBeNull();
      expect(t.client.ends().map((c) => c.json.session_id)).toEqual([id]);
      expect(p.closed).toBe(false);
      await t.clock.advance(0); // the deferred close runs while the stats are still pending
      expect(p.closed).toBe(false);
      p.releaseStats();
      await t.clock.advance(0); // the peer closes in a task of its own (final review, finding 2)
      expect(p.closed).toBe(true);
      expect(p.closedDuringStats).toBe(0);
      await t.clock.advance(60 * 60_000);
      expect(t.client.starts()).toHaveLength(1);
      expect(t.clock.pending()).toBe(0);
    });

    it('a stats request that fails still lets the peer close afterwards', async () => {
      const t = await liveWithStatsInFlight();
      const p = t.peer();
      await t.session.stop();
      expect(p.closed).toBe(false);
      await t.clock.advance(0); // the deferred close runs while the stats are still pending
      expect(p.closed).toBe(false);
      p.releaseStats(new Error('stats failed'));
      await t.clock.advance(0); // the peer closes in a task of its own (final review, finding 2)
      expect(p.closed).toBe(true);
      expect(p.closedDuringStats).toBe(0);
    });

    it('a connection lost during a stats poll restarts at once but closes the old peer only after its stats', async () => {
      const t = await liveWithStatsInFlight();
      const old = t.peer();
      old.setState('failed');
      await t.clock.advance(0); // the restart's zero backoff
      expect(old.closed).toBe(false);
      expect(t.Peer.instances).toHaveLength(2); // the restart did not wait
      old.releaseStats();
      await t.clock.advance(0); // the peer closes in a task of its own (final review, finding 2)
      expect(old.closed).toBe(true);
      expect(old.closedDuringStats).toBe(0);
    });
  });

  it('stop() while live closes the peer, ends the session once and stops polling', async () => {
    const t = setup();
    await goLive(t);
    const id = t.client.starts()[0].json.session_id;
    await t.session.stop();
    await t.clock.advance(0); // the peer closes in a task of its own (final review, finding 2)
    expect(t.peer().closed).toBe(true);
    expect(t.session.stream).toBeNull();
    expect(t.client.ends().map((c) => c.json.session_id)).toEqual([id]);
    await t.clock.advance(60 * 60_000);
    expect(t.client.calls).toHaveLength(2);
    expect(t.clock.pending()).toBe(0);
    await t.session.stop();
    expect(t.client.ends()).toHaveLength(1);
  });

  /** Makes every liveview/start hang until the test settles it through the returned list. */
  function holdStarts(t: ReturnType<typeof setup>) {
    const pending: Array<{ resolve: (v: any) => void; reject: (e: unknown) => void }> = [];
    t.client.onStart(() => new Promise((resolve, reject) => pending.push({ resolve, reject })));
    return pending;
  }

  it('stop() while liveview/start is in flight ends that session only after Ring answers', async () => {
    const t = setup();
    const pending = holdStarts(t);
    t.session.start();
    await t.clock.flush();
    const id = t.client.starts()[0].json.session_id;
    await t.session.stop();
    await t.clock.advance(0); // the peer closes in a task of its own (final review, finding 2)
    expect(t.peer().closed).toBe(true);
    // the end must not race ahead of the start on Ring's side
    await t.clock.advance(5000);
    expect(t.client.ends()).toHaveLength(0);
    pending[0].resolve({ sdp: ANSWER });
    await t.clock.advance(60_000);
    expect(t.client.ends().map((c) => c.json.session_id)).toEqual([id]);
    expect(t.peer().remoteDescription).toBeNull();
    expect(t.client.starts()).toHaveLength(1);
    expect(t.clock.pending()).toBe(0);
  });

  it('stop() while liveview/start is in flight: a 4xx answer needs no end, a 5xx gets one', async () => {
    const t = setup();
    const pending = holdStarts(t);
    t.session.start();
    await t.clock.flush();
    await t.session.stop();
    pending[0].reject(new RingHttpError(400, null));
    await t.clock.advance(60_000);
    expect(t.client.ends()).toHaveLength(0);

    t.session.start();
    await t.clock.flush();
    const id = t.client.starts()[1].json.session_id;
    await t.session.stop();
    pending[1].reject(new RingHttpError(502, null));
    await t.clock.advance(60_000);
    expect(t.client.ends().map((c) => c.json.session_id)).toEqual([id]);
    expect(t.client.starts()).toHaveLength(2);
  });

  it('liveview/start unanswered for 20 000 ms counts as a failure; a late answer is ended, never applied', async () => {
    const t = setup();
    const pending = holdStarts(t);
    t.session.start();
    await t.clock.flush();
    const first = t.peer();
    const id = t.client.starts()[0].json.session_id;
    await t.clock.advance(19_999);
    expect(t.client.starts()).toHaveLength(1);
    await t.clock.advance(1);
    // first failure: wait 0, so the next attempt starts at once
    expect(t.client.starts()).toHaveLength(2);
    expect(first.closed).toBe(true);
    expect(t.client.ends()).toHaveLength(0);
    expect(t.lastState()).toEqual(['connecting', undefined]);

    pending[0].resolve({ sdp: ANSWER });
    await t.clock.flush();
    expect(t.client.ends().map((c) => c.json.session_id)).toEqual([id]);
    expect(first.remoteDescription).toBeNull();

    // the second attempt hangs too: second failure waits 1000 ms
    const secondAt = t.client.starts()[1].at;
    await t.clock.runUntil(() => t.client.starts().length === 3, 60_000);
    expect(t.client.starts()[2].at - secondAt).toBe(20_000 + 1000);
    expect(t.client.ends()).toHaveLength(1);
  });

  it('an answer within 20 000 ms disarms the watchdog', async () => {
    const t = setup();
    const pending = holdStarts(t);
    t.session.start();
    await t.clock.flush();
    await t.clock.advance(19_000);
    pending[0].resolve({ sdp: ANSWER });
    await t.clock.flush();
    t.peer().emitTrack('video');
    t.peer().autoFrames = true;
    await t.clock.advance(60_000);
    expect(t.client.starts()).toHaveLength(1);
    expect(t.client.ends()).toHaveLength(0);
    expect(t.lastState()).toEqual(['live', undefined]);
  });

  it('stop() while the offer is still being made sends nothing', async () => {
    const t = setup({ gathered: false });
    t.session.start();
    await t.clock.flush();
    const p = t.peer();
    await t.session.stop();
    await t.clock.advance(0); // the peer closes in a task of its own (final review, finding 2)
    expect(p.closed).toBe(true);
    p.finishGathering();
    await t.clock.advance(60_000);
    expect(t.client.calls).toHaveLength(0);
    expect(t.Peer.instances).toHaveLength(1);
  });

  it('events from an old peer after a restart are ignored', async () => {
    const t = setup();
    await goLive(t);
    const old = t.peer();
    old.setState('failed');
    await t.clock.advance(0);
    const fresh = t.peer();
    expect(fresh).not.toBe(old);
    fresh.emitTrack('video');
    fresh.autoFrames = true;
    await t.clock.advance(2000);
    old.setState('failed');
    old.setState('disconnected');
    old.emitTrack('video');
    await t.clock.advance(60_000);
    expect(t.client.starts()).toHaveLength(2);
    expect(t.client.ends()).toHaveLength(1);
    expect(t.session.stream).toBe(fresh.remoteStream);
    expect(t.lastState()).toEqual(['live', undefined]);
  });

  it('a closed connection restarts too', async () => {
    const t = setup();
    await goLive(t);
    t.peer().setState('closed');
    await t.clock.advance(0);
    expect(t.client.starts()).toHaveLength(2);
  });
});

describe('LiveSession disconnect grace and stall', () => {
  it('disconnected shorter than 5000 ms is ridden out', async () => {
    const t = setup();
    await goLive(t);
    t.peer().setState('disconnected');
    await t.clock.advance(4000);
    t.peer().setState('connected');
    await t.clock.advance(60_000);
    expect(t.client.starts()).toHaveLength(1);
    expect(t.lastState()).toEqual(['live', undefined]);
  });

  it('disconnected for more than 5000 ms restarts', async () => {
    const t = setup();
    await goLive(t);
    t.peer().autoFrames = false;
    t.peer().setState('disconnected');
    await t.clock.advance(4900);
    expect(t.client.starts()).toHaveLength(1);
    await t.clock.advance(200);
    expect(t.client.starts()).toHaveLength(2);
    expect(t.client.ends()).toHaveLength(1);
  });

  it('frames frozen for 8000 ms -> restart with a new session id and an end for the old one', async () => {
    const t = setup();
    t.session.start();
    await t.clock.flush();
    t.peer().emitTrack('video');
    t.peer().setFrames(50);
    await t.clock.advance(2000); // frames advanced at +2000
    expect(t.lastState()).toEqual(['live', undefined]);
    const old = t.client.starts()[0].json.session_id;
    await t.clock.advance(7999);
    expect(t.client.ends()).toHaveLength(0);
    await t.clock.advance(1);
    expect(t.client.ends().map((c) => c.json.session_id)).toEqual([old]);
    expect(t.client.starts()).toHaveLength(2);
    const fresh = t.client.starts()[1].json.session_id;
    expect(fresh).toMatch(UUID);
    expect(fresh).not.toBe(old);
    expect(t.Peer.instances[0].closed).toBe(true);
  });

  it('a stream that never decodes a frame restarts after 8000 ms', async () => {
    const t = setup();
    t.session.start();
    await t.clock.flush();
    await t.clock.advance(7999);
    expect(t.client.starts()).toHaveLength(1);
    await t.clock.advance(1);
    expect(t.client.starts()).toHaveLength(2);
  });
});

// Final review, finding 2. The webOS 5 multi-view soak's renderer went silent for 35–50 s and was
// killed about 10 minutes in, which is when Ring ends a session and LiveSession starts a new one.
// On that path the peer was closed before the <video> let go of its track (the stream was dropped
// without telling listeners), and when ICE failed it was closed from inside the peer's own
// iceconnectionstatechange dispatch. A dying stream is now dropped and announced first, and the
// peer is closed in a later task (still never while its getStats() is pending).
describe('LiveSession lets the video go before it closes the peer (webOS 5 restart hang)', () => {
  /** Records, at each notification, the session's stream and whether `peer` was closed yet. */
  function watch(t: ReturnType<typeof setup>, peer: FakePeerBase) {
    const seen: Array<{ stream: unknown; closed: boolean }> = [];
    t.session.onChange(() => seen.push({ stream: t.session.stream, closed: peer.closed }));
    return seen;
  }

  it('Ring ends the session (ICE failed): the loss is announced first and the peer is not closed inside its own event', async () => {
    const t = setup();
    await goLive(t);
    const old = t.peer();
    const seen = watch(t, old);
    old.setState('failed');
    expect(t.session.stream).toBeNull();
    expect(seen[0]).toEqual({ stream: null, closed: false });
    expect(old.closed).toBe(false);
    await t.clock.advance(0);
    expect(old.closed).toBe(true);
    expect(old.closedInEvent).toBe(0);
  });

  it('a frozen picture (stall): listeners hear the stream is gone while the peer is still open', async () => {
    const t = setup();
    await goLive(t);
    const old = t.peer();
    old.autoFrames = false;
    const seen = watch(t, old);
    await t.clock.advance(STALL_RESTART_MS);
    expect(t.client.starts()).toHaveLength(2);
    expect(seen.filter((x) => x.stream === null)[0]).toEqual({ stream: null, closed: false });
    expect(old.closed).toBe(true);
  });

  it('stop(): the stream is dropped and announced at once; the peer closes in the next task', async () => {
    const t = setup();
    await goLive(t);
    const p = t.peer();
    const seen = watch(t, p);
    const done = t.session.stop();
    expect(seen).toEqual([{ stream: null, closed: false }]);
    expect(p.closed).toBe(false);
    await done;
    await t.clock.advance(0);
    expect(p.closed).toBe(true);
    expect(t.clock.pending()).toBe(1); // the pending end's settle wait
    await t.clock.advance(PENDING_END_SETTLE_MS);
    expect(t.clock.pending()).toBe(0);
  });

  it('a failed start that already had a track announces the loss even though the state stays connecting', async () => {
    const t = setup();
    (t.Peer as any).prototype.setRemoteDescription = async function (this: FakePeerBase) {
      this.emitTrack('video');
      throw new Error('bad answer');
    };
    const streams: unknown[] = [];
    t.session.onChange(() => streams.push(t.session.stream));
    t.session.start();
    await t.clock.flush();
    const first = t.Peer.instances[0];
    expect(streams).toContain(first.remoteStream);
    expect(t.session.state).toBe('connecting');
    expect(streams[streams.length - 1]).toBeNull();
    expect(first.closed).toBe(false);
    await t.clock.advance(0);
    expect(first.closed).toBe(true);
  });
});

describe("LiveSession: a new start waits for the same camera's pending liveview/end", () => {
  /** Two sessions (A, B) for `cameraId` sharing one clock and client; every end request is held until released. */
  function pair(cameraId: number, cameraB = cameraId) {
    const clock = makeFakeClock();
    const calls: Call[] = [];
    const releases: Array<() => void> = [];
    let startImpl: (json: any) => Promise<any> = async () => ({ sdp: ANSWER });
    const client = {
      async request<T>(url: string, init: { json?: any } = {}): Promise<T> {
        calls.push({ url, json: init.json, at: clock.now() });
        if (url === START) return startImpl(init.json);
        return new Promise<T>((r) => releases.push(() => r(undefined as T)));
      },
    };
    const mk = (id: number) =>
      new LiveSession(client, { ...CAMERA, id }, {
        audio: false,
        now: clock.now,
        sleep: clock.sleep,
        setTimer: clock.setTimer,
        PeerImpl: makeFakePeerCtor({}) as any,
      });
    const starts = () => calls.filter((c) => c.url === START);
    const ends = () => calls.filter((c) => c.url === END);
    const peersA = makeFakePeerCtor({});
    const a = new LiveSession(client, { ...CAMERA, id: cameraId }, {
      audio: false,
      now: clock.now,
      sleep: clock.sleep,
      setTimer: clock.setTimer,
      PeerImpl: peersA as any,
    });
    return { clock, a, b: mk(cameraB), starts, ends, releases, peersA, onStart: (fn: (json: any) => Promise<any>) => (startImpl = fn) };
  }

  it("a start for a camera waits for that camera's pending liveview/end", async () => {
    const t = pair(7);
    t.a.start();
    await t.clock.flush();
    expect(t.starts()).toHaveLength(1);
    const stopping = t.a.stop();
    await t.clock.flush();
    expect(t.ends()).toHaveLength(1);
    t.b.start();
    await t.clock.advance(1000);
    expect(t.starts()).toHaveLength(1); // still only A's start
    t.releases[0]();
    await stopping;
    await t.clock.advance(PENDING_END_SETTLE_MS - 1);
    expect(t.starts()).toHaveLength(1); // the end was answered, but Ring needs a moment
    await t.clock.advance(1);
    expect(t.starts()).toHaveLength(2);
    await t.clock.advance(5000);
    expect(t.starts()).toHaveLength(2);
    t.b.stop();
    t.releases.forEach((r) => r());
  });

  it('the wait is capped at 3000 ms', async () => {
    expect(PENDING_END_WAIT_CAP_MS).toBe(3000);
    const t = pair(8);
    t.a.start();
    await t.clock.flush();
    t.a.stop();
    await t.clock.flush();
    const begun = t.clock.now();
    t.b.start();
    await t.clock.advance(2999);
    expect(t.starts()).toHaveLength(1);
    await t.clock.advance(1);
    expect(t.starts()).toHaveLength(2);
    expect(t.starts()[1].at - begun).toBe(3000);
    t.releases.forEach((r) => r());
  });

  it('a different camera does not wait', async () => {
    const t = pair(9, 10);
    t.a.start();
    await t.clock.flush();
    t.a.stop();
    await t.clock.flush();
    t.b.start();
    await t.clock.flush();
    expect(t.starts()).toHaveLength(2);
    t.releases.forEach((r) => r());
  });

  it('a session stopped while waiting never starts', async () => {
    const t = pair(11);
    t.a.start();
    await t.clock.flush();
    t.a.stop();
    await t.clock.flush();
    t.b.start();
    await t.clock.flush();
    t.b.stop();
    t.releases[0]();
    await t.clock.advance(5000);
    expect(t.starts()).toHaveLength(1);
    expect(t.ends()).toHaveLength(1);
    t.releases.forEach((r) => r());
  });

  it('a stopped session that never started leaves no pending end', async () => {
    const t = pair(12);
    t.a.start();
    t.a.stop(); // before liveview/start was sent
    await t.clock.flush();
    expect(t.starts()).toHaveLength(0);
    t.b.start();
    await t.clock.flush();
    expect(t.starts()).toHaveLength(1);
    expect(t.clock.pending()).toBeGreaterThan(-1);
    t.releases.forEach((r) => r());
  });

  it('a start created right after stop() of the same camera waits for the end even though the end request has not been sent yet (start still in flight)', async () => {
    const t = pair(13);
    let answer!: (v: any) => void;
    t.onStart(() => new Promise((r) => (answer = r)));
    t.a.start();
    await t.clock.flush();
    expect(t.starts()).toHaveLength(1);
    t.a.stop(); // liveview/start unanswered: the end is deferred until it settles
    t.onStart(async () => ({ sdp: ANSWER }));
    t.b.start(); // created synchronously after stop()
    await t.clock.advance(1000);
    expect(t.ends()).toHaveLength(0); // the end has not been sent
    expect(t.starts()).toHaveLength(1); // and B waits
    answer({ sdp: ANSWER });
    await t.clock.flush();
    expect(t.ends()).toHaveLength(1);
    expect(t.starts()).toHaveLength(1);
    t.releases[0]();
    await t.clock.advance(PENDING_END_SETTLE_MS);
    expect(t.starts()).toHaveLength(2);
    t.b.stop();
    t.releases.forEach((r) => r());
  });

  it('a start created right after stop() waits for the end while the old peer getStats is pending', async () => {
    const t = pair(14);
    t.a.start();
    await t.clock.flush();
    const p = t.peersA.instances[0];
    p.emitTrack('video');
    p.autoFrames = true;
    await t.clock.advance(2000);
    p.holdStats = true;
    await t.clock.advance(2000);
    expect(p.statsInFlight).toBe(1);
    t.a.stop();
    t.b.start();
    await t.clock.advance(1000);
    expect(t.starts()).toHaveLength(1);
    t.releases[0]();
    await t.clock.advance(PENDING_END_SETTLE_MS);
    expect(t.starts()).toHaveLength(2);
    p.releaseStats();
    await t.clock.advance(0);
    expect(p.closedDuringStats).toBe(0);
    t.b.stop();
    t.releases.forEach((r) => r());
  });

  it('if no end is needed (Ring refused the start) the waiter is released at once', async () => {
    const t = pair(15);
    let refuse!: (e: unknown) => void;
    t.onStart(() => new Promise((_, rej) => (refuse = rej)));
    t.a.start();
    await t.clock.flush();
    t.a.stop();
    t.onStart(async () => ({ sdp: ANSWER }));
    t.b.start();
    await t.clock.advance(500);
    expect(t.starts()).toHaveLength(1);
    refuse(new RingHttpError(400, 'bad'));
    await t.clock.flush();
    expect(t.ends()).toHaveLength(0);
    expect(t.starts()).toHaveLength(2); // released without waiting for the 3000 ms cap
    expect(t.clock.now() - t.starts()[1].at).toBe(0);
    t.b.stop();
    t.releases.forEach((r) => r());
  });

  it('start is sent 500 ms after the end is answered, not before', async () => {
    expect(PENDING_END_SETTLE_MS).toBe(500);
    const t = pair(16);
    t.a.start();
    await t.clock.flush();
    t.a.stop();
    await t.clock.flush();
    t.b.start();
    await t.clock.advance(1000); // end unanswered: waiting
    expect(t.starts()).toHaveLength(1);
    t.releases[0]();
    const answeredAt = t.clock.now();
    await t.clock.advance(PENDING_END_SETTLE_MS);
    expect(t.starts()).toHaveLength(2);
    expect(t.starts()[1].at - answeredAt).toBe(500);
    t.b.stop();
    t.releases.forEach((r) => r());
  });

  it('cap still applies when the end never settles (3000 ms from when the waiter starts waiting)', async () => {
    const t = pair(17);
    t.a.start();
    await t.clock.flush();
    t.a.stop();
    await t.clock.advance(2000); // the end has been pending for a while
    const begun = t.clock.now();
    t.b.start();
    await t.clock.advance(2999);
    expect(t.starts()).toHaveLength(1);
    await t.clock.advance(1);
    expect(t.starts()).toHaveLength(2);
    expect(t.starts()[1].at - begun).toBe(PENDING_END_WAIT_CAP_MS);
    t.b.stop();
    t.releases.forEach((r) => r());
  });
});
