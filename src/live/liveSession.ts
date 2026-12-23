import type { RingClient } from '../ring/client';
import { uuidv4 } from '../ring/tokenStore';
import { offersMove } from '../ring/devices';
import { LoggedOutError, RateLimitedError, RingHttpError, type Camera } from '../ring/types';
import { createPtz, type Ptz } from './ptz';
import { connectionState, createRecvOnlyPeer, readVideoStats, sanitizeSdp, type PeerCtor } from './sdp';
import { createSignalSession, type SignalSession, type SignalSessionOptions } from './signalSession';

export const LIVE_START_URL = 'https://api.ring.com/integrations/v1/liveview/start';
export const LIVE_END_URL = 'https://api.ring.com/integrations/v1/liveview/end';

/** Wait before restart number n, where n = failures in the last 10 minutes. */
const BACKOFF_MS = [0, 1000, 2000, 5000, 10000, 30000];
const FAILURE_WINDOW_MS = 10 * 60_000;
/** A session that ran this long was healthy: Ring ending it is not a failure. */
const HEALTHY_MS = 30_000;
const DISCONNECT_GRACE_MS = 5000;
const STALL_MS = 8000;
const POLL_MS = 2000;
/** Ring answering 4xx this many times in a row means it will not work: stop trying. */
const MAX_CLIENT_ERRORS = 3;
/** After a 429, never try again sooner than this. */
const RATE_LIMIT_WAIT_MS = 30_000;
/** liveview/start not answered by then: give up on that attempt and restart with backoff. */
const START_TIMEOUT_MS = 20_000;

/**
 * The signalling path failing this many times in a row without a single frame (start failed, or
 * the session was lost before its first frame) falls back to liveview/start until the next
 * start(): the picture matters more than Move (camera controls Task 4).
 */
export const SIGNAL_FALLBACK_AFTER = 2;

/** A new liveview/start waits at most this long for the same camera's unanswered liveview/end. */
export const PENDING_END_WAIT_CAP_MS = 3000;

/** Ring still answers 400 to a start sent right after it answered the end of a stop(): wait this long more. */
export const PENDING_END_SETTLE_MS = 500;

/**
 * liveview/end requests not yet settled, by camera id. Ring answers 400 to a liveview/start for a
 * camera whose previous session is still being ended (Back from Live into Multi-view), so a new
 * attempt waits for this first.
 */
const pendingEnds: { [cameraId: number]: Promise<void> } = {};

/** Tests only: forget every pending end (a test's fake clock may never have released its entries). */
export function resetPendingEndsForTests(): void {
  for (const k of Object.keys(pendingEnds)) delete pendingEnds[Number(k)];
}

export type LiveState = 'connecting' | 'live' | 'reconnecting' | 'unavailable';
export type Unavailable = 'offline' | 'liveViewDisabled' | 'encrypted' | 'privacyCover' | 'error';

export interface LiveSessionOptions {
  /** false: received audio tracks are disabled (silent tiles). The offer always asks for audio. */
  audio: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** One-shot timer; returns a function that cancels it. */
  setTimer?: (fn: () => void, ms: number) => () => void;
  /** RTCPeerConnection implementation (tests). */
  PeerImpl?: PeerCtor;
  /**
   * The view offers Move camera (Live View, the doorbell pop-up). A camera that can move and is
   * not shared with this account (`offersMove`) then runs over Ring's signalling session, which also carries its pan/tilt
   * commands (`ptz`). Every other camera, and every view without Move (multi-view, Shuffle, the
   * doorbell bar), uses liveview/start exactly as before.
   */
  move?: boolean;
  /** Signalling session implementation (tests). */
  SignalImpl?: (opts: SignalSessionOptions) => SignalSession;
}

type Listener = (state: LiveState, reason?: Unavailable) => void;

/** How screens create sessions; tests inject a fake. */
export type CreateSession = (client: unknown, camera: Camera, options: LiveSessionOptions) => LiveSession;
export const createLiveSession: CreateSession = (client, camera, options) =>
  new LiveSession(client as Pick<RingClient, 'request'>, camera, options);

/** One Ring live view attempt: its peer, Ring session id and health tracking. */
interface Conn {
  pc: RTCPeerConnection;
  /** Set once liveview/start has been sent; cleared once liveview/end has been sent. */
  sessionId: string | null;
  /** The signalling path's session (null on the liveview/start path); closed by teardown. */
  signal: SignalSession | null;
  /** True once the answer is applied: from then on state and frames are watched. */
  monitoring: boolean;
  startedAt: number;
  lastFrames: number;
  lastProgressAt: number;
  disconnectedAt: number | null;
  stream: MediaStream | null;
  cancelPoll: (() => void) | null;
  cancelGrace: (() => void) | null;
  /**
   * liveview/start has been sent and not yet answered. Ending the session now would race the
   * start on Ring's side, so a teardown leaves the end to whoever sees the start settle.
   */
  startPending: boolean;
  cancelWatchdog: (() => void) | null;
  /** A getStats() on `pc` that has not settled yet (resolves either way); null when none. */
  statsPending: Promise<void> | null;
  /** Releases this conn's entry in `pendingEnds`; set once registered (see registerEnd). */
  endRelease: (() => void) | null;
  /** The end was registered by stop(): its release waits PENDING_END_SETTLE_MS after Ring answers. */
  endSettle: boolean;
}

/**
 * Keeps one camera's live WebRTC stream running until stop(). Ring ends sessions on its own
 * every few minutes, and networks drop; each time, the session is ended cleanly and a new one
 * started after a backoff wait, so a broken camera is never hammered.
 *
 * Listeners are called on every state change, and also (with the unchanged state) whenever
 * `stream` gets a new value, so a view can attach it, or `decoder` does.
 */
export class LiveSession {
  stream: MediaStream | null = null;
  /**
   * The video decoder the current stream uses, as its own stats polls report it (e.g.
   * "RTCVideoDecoderWebOS" for the TV's hardware decoder); null when unknown or there is no stream.
   * Read from the polls the session makes anyway: nothing else calls getStats() on its peer.
   */
  decoder: string | null = null;
  /**
   * Pan/tilt for the current signalling session, once Ring's answer is applied: one adapter per
   * session, null otherwise (connecting, lost, stopped, or the liveview/start path). Listeners are
   * told (with the unchanged state) whenever it changes.
   */
  ptz: Ptz | null = null;

  private client: Pick<RingClient, 'request'>;
  private camera: Camera;
  private audio: boolean;
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;
  private setTimer: (fn: () => void, ms: number) => () => void;
  private PeerImpl: PeerCtor | undefined;
  private move: boolean;
  private SignalImpl: (opts: SignalSessionOptions) => SignalSession;
  /**
   * Signalling attempts in a row since start() that never showed a frame (start failed, or lost
   * before the first frame); SIGNAL_FALLBACK_AFTER switches to liveview/start. Frames reset it.
   */
  private signalFailures = 0;

  private listeners: Listener[] = [];
  private current: LiveState = 'connecting';
  private currentReason: Unavailable | undefined;
  private running = false;
  /** Bumped by start() and stop(); a pending restart only runs if it is unchanged. */
  private gen = 0;
  private conn: Conn | null = null;
  /** Times of recent failed sessions; kept across stop()/start() and pruned to 10 minutes. */
  private failures: number[] = [];
  private clientErrors = 0;
  private hasBeenLive = false;

  constructor(client: Pick<RingClient, 'request'>, camera: Camera, options: LiveSessionOptions) {
    this.client = client;
    this.camera = camera;
    this.audio = options.audio;
    this.now = options.now || Date.now;
    this.sleep = options.sleep || ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
    this.setTimer =
      options.setTimer ||
      ((fn, ms) => {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
      });
    this.PeerImpl = options.PeerImpl;
    this.move = !!options.move;
    this.SignalImpl = options.SignalImpl || createSignalSession;
  }

  get state(): LiveState {
    return this.current;
  }

  get reason(): Unavailable | undefined {
    return this.currentReason;
  }

  /** True from start() until stop() (or giving up): the stream is kept going. */
  get isRunning(): boolean {
    return this.running;
  }

  /** Returns an unsubscribe function. */
  onChange(cb: Listener): () => void {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== cb);
    };
  }

  start(): void {
    if (this.running) return;
    const c = this.camera;
    const blocked: Unavailable | null = !c.online
      ? 'offline'
      : c.liveViewDisabled
        ? 'liveViewDisabled'
        : c.encrypted
          ? 'encrypted'
          : c.privacyCover
            ? 'privacyCover'
            : null;
    if (blocked) {
      this.setState('unavailable', blocked);
      return;
    }
    this.running = true;
    this.gen++;
    this.clientErrors = 0;
    this.hasBeenLive = false;
    this.signalFailures = 0;
    // Always announce a fresh start, even if the last state was also `connecting`.
    this.current = 'connecting';
    this.currentReason = undefined;
    this.notify();
    this.attempt();
  }

  /** Ends the Ring session, closes the peer and cancels any pending restart. */
  async stop(): Promise<void> {
    this.running = false;
    this.gen++;
    const conn = this.conn;
    this.conn = null;
    this.dropStream();
    if (conn) {
      // Registered now, not when the end request is sent (which waits for an unanswered start), so a
      // start for this camera created right after stop() already waits for the end.
      this.registerEnd(conn, true);
      await this.teardown(conn);
    }
  }

  setAudio(on: boolean): void {
    this.audio = on;
    if (this.stream) this.stream.getAudioTracks().forEach((t) => (t.enabled = on));
  }

  private async attempt(): Promise<void> {
    if (this.move && offersMove(this.camera) && this.signalFailures < SIGNAL_FALLBACK_AFTER) return this.attemptSignal();
    let conn: Conn | null = null;
    try {
      const peer = createRecvOnlyPeer(this.PeerImpl);
      const pc = peer.pc;
      const c: Conn = {
        pc,
        sessionId: null,
        signal: null,
        monitoring: false,
        startedAt: 0,
        lastFrames: 0,
        lastProgressAt: 0,
        disconnectedAt: null,
        stream: null,
        cancelPoll: null,
        cancelGrace: null,
        startPending: false,
        cancelWatchdog: null,
        statsPending: null,
        endRelease: null,
        endSettle: false,
      };
      conn = c;
      this.conn = c;
      pc.ontrack = (e) => this.onTrack(c, e);
      // Chromium 68 has no connectionState events, only ICE ones.
      pc.onconnectionstatechange = () => this.checkState(c);
      pc.oniceconnectionstatechange = () => this.checkState(c);

      const offer = await peer.createOffer();
      if (c !== this.conn) return; // stopped meanwhile: stop() closed the peer
      await this.waitForPendingEnd();
      if (c !== this.conn) return; // stopped or restarted while waiting
      c.sessionId = uuidv4();
      c.startPending = true;
      c.cancelWatchdog = this.setTimer(() => {
        c.cancelWatchdog = null;
        if (c === this.conn && c.startPending) this.startFailed(c, new Error('liveview/start timed out'));
      }, START_TIMEOUT_MS);
      let answer: { sdp: string };
      try {
        answer = await this.client.request<{ sdp: string }>(LIVE_START_URL, {
          method: 'POST',
          json: { session_id: c.sessionId, device_id: this.camera.id, sdp: offer, protocol: 'webrtc' },
        });
      } catch (e) {
        this.startSettled(c);
        if (c === this.conn) throw e;
        // Abandoned (stop() or watchdog) and then failed: end it unless Ring refused it.
        if (refusedByRing(e)) c.sessionId = null;
        this.endSession(c);
        return;
      }
      this.startSettled(c);
      if (c !== this.conn) {
        // Abandoned (stop() or watchdog) while Ring was answering: end the session it made.
        this.endSession(c);
        return;
      }
      this.clientErrors = 0;
      await pc.setRemoteDescription({ type: 'answer', sdp: sanitizeSdp(answer.sdp) });
      if (c !== this.conn) return;
      c.monitoring = true;
      c.startedAt = c.lastProgressAt = this.now();
      this.schedulePoll(c);
      this.checkState(c);
    } catch (e) {
      if (conn && conn !== this.conn) return;
      if (!this.running) return;
      this.startFailed(conn, e);
    }
  }

  /**
   * One attempt over Ring's signalling session: a fresh peer (the session makes the offer on it, so
   * LiveSession never does), a new session, and once Ring's answer is applied, its one pan/tilt
   * adapter. Health is watched as on the liveview/start path (frames, ICE); the session closing on
   * its own (socket, Ring's close, no pongs, the camera failing) is a lost stream like any other.
   */
  private async attemptSignal(): Promise<void> {
    const gen = this.gen;
    // As for liveview/start: this camera's session still being ended (Back from a Multi-view tile,
    // which runs on liveview/start) goes first, so Ring never sees the two overlap.
    await this.waitForPendingEnd();
    if (gen !== this.gen || !this.running || this.conn) return; // stopped or restarted while waiting
    let conn: Conn | null = null;
    try {
      const pc = createRecvOnlyPeer(this.PeerImpl).pc;
      const c: Conn = {
        pc,
        sessionId: null,
        signal: null,
        monitoring: false,
        startedAt: 0,
        lastFrames: 0,
        lastProgressAt: 0,
        disconnectedAt: null,
        stream: null,
        cancelPoll: null,
        cancelGrace: null,
        startPending: false,
        cancelWatchdog: null,
        statsPending: null,
        endRelease: null,
        endSettle: false,
      };
      conn = c;
      this.conn = c;
      pc.ontrack = (e) => this.onTrack(c, e);
      pc.onconnectionstatechange = () => this.checkState(c);
      pc.oniceconnectionstatechange = () => this.checkState(c);
      // Ring is always asked for sound; a silent view disables the audio track (onTrack), as on liveview/start.
      const sig = this.SignalImpl({ client: this.client, cameraId: this.camera.id, pc, audio: true, now: this.now, setTimer: this.setTimer });
      c.signal = sig;
      // Before the answer, start() rejecting reports the failure (catch below).
      sig.onClose((reason) => {
        if (reason !== 'closed' && c === this.conn && c.monitoring) this.lost(c);
      });
      await sig.start();
      if (c !== this.conn) return; // stopped meanwhile: stop() closed the session and the peer
      if (sig.state === 'closed') throw new Error('SESSION_CLOSED');
      this.clientErrors = 0;
      c.monitoring = true;
      c.startedAt = c.lastProgressAt = this.now();
      this.ptz = createPtz(sig);
      this.notify();
      this.schedulePoll(c);
      this.checkState(c);
    } catch (e) {
      if (conn && conn !== this.conn) return;
      if (!this.running) return;
      if (!(e instanceof LoggedOutError)) this.signalFailures++;
      this.startFailed(conn, e);
    }
  }

  /** Resolves when this camera's liveview/end has settled, or after PENDING_END_WAIT_CAP_MS. */
  private waitForPendingEnd(): Promise<void> {
    const pending = pendingEnds[this.camera.id];
    if (!pending) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let cancel: (() => void) | null = null;
      const done = () => {
        if (cancel) cancel();
        resolve();
      };
      cancel = this.setTimer(() => {
        // Ring never answered: do not make every later start wait for this stale entry.
        if (pendingEnds[this.camera.id] === pending) delete pendingEnds[this.camera.id];
        done();
      }, PENDING_END_WAIT_CAP_MS);
      pending.then(done, done);
    });
  }

  private startFailed(conn: Conn | null, e: unknown): void {
    const clientError = e instanceof RingHttpError && e.status >= 400 && e.status < 500;
    const rateLimited = e instanceof RateLimitedError;
    if (conn) {
      this.conn = null;
      // Ring refused the start outright: there is no session to end.
      if (refusedByRing(e)) conn.sessionId = null;
    }
    const gen = this.gen;
    this.dropStream();
    if (conn) this.teardown(conn);
    if (gen !== this.gen) return; // a listener stopped or restarted the session meanwhile
    if (e instanceof LoggedOutError) return this.giveUp();
    if (clientError && ++this.clientErrors >= MAX_CLIENT_ERRORS) return this.giveUp();
    this.restartAfter(true, rateLimited ? RATE_LIMIT_WAIT_MS : 0);
  }

  private giveUp(): void {
    this.running = false;
    this.gen++;
    this.setState('unavailable', 'error');
  }

  /** The stream died (Ring ended it, the network dropped or the picture froze). */
  private lost(conn: Conn): void {
    if (conn !== this.conn) return;
    this.conn = null;
    // A signalling session lost before its first frame never really started (signalling path only).
    if (conn.signal && conn.lastFrames === 0) this.signalFailures++;
    const gen = this.gen;
    // The <video> lets go of the dying track before the peer is closed (see teardown).
    this.dropStream();
    this.teardown(conn);
    if (gen !== this.gen) return; // a listener stopped or restarted the session meanwhile
    this.restartAfter(this.now() - conn.startedAt < HEALTHY_MS, 0);
  }

  /** Forgets the current stream and tells listeners at once, so a view detaches it now. */
  private dropStream(): void {
    this.decoder = null;
    if (this.ptz) {
      // Never on the liveview/start path (no adapter there).
      this.ptz = null;
      if (!this.stream) {
        this.notify();
        return;
      }
    }
    if (!this.stream) return;
    this.stream = null;
    this.notify();
  }

  private restartAfter(failed: boolean, minWait: number): void {
    const t = this.now();
    this.failures = failed ? this.failures.filter((x) => t - x < FAILURE_WINDOW_MS) : [];
    const wait = Math.max(minWait, BACKOFF_MS[Math.min(this.failures.length, BACKOFF_MS.length - 1)]);
    if (failed) this.failures.push(t);
    this.setState(this.hasBeenLive ? 'reconnecting' : 'connecting');
    const gen = this.gen;
    this.sleep(wait).then(() => {
      if (gen === this.gen && this.running && !this.conn) this.attempt();
    });
  }

  private schedulePoll(conn: Conn): void {
    conn.cancelPoll = this.setTimer(() => {
      conn.cancelPoll = null;
      this.poll(conn).then(() => {
        if (conn === this.conn) this.schedulePoll(conn);
      });
    }, POLL_MS);
  }

  private async poll(conn: Conn): Promise<void> {
    this.checkState(conn);
    if (conn !== this.conn) return;
    let frames = conn.lastFrames;
    let decoder: string | undefined;
    const request = readVideoStats(conn.pc);
    const settled = request.then(
      () => undefined,
      () => undefined,
    );
    conn.statsPending = settled;
    try {
      const stats = await request;
      if (stats) {
        frames = stats.framesDecoded;
        decoder = stats.decoder;
      }
    } catch (e) {
      // no stats this round; the stall check below still applies
    } finally {
      if (conn.statsPending === settled) conn.statsPending = null;
    }
    if (conn !== this.conn) return;
    const decoderChanged = decoder !== undefined && decoder !== this.decoder;
    if (decoderChanged) this.decoder = decoder as string;
    if (frames > conn.lastFrames) {
      conn.lastFrames = frames;
      conn.lastProgressAt = this.now();
      this.hasBeenLive = true;
      if (conn.signal) this.signalFailures = 0;
      if (decoderChanged && this.current === 'live') this.notify();
      else this.setState('live');
    } else if (this.now() - conn.lastProgressAt >= STALL_MS) {
      this.lost(conn);
    } else if (decoderChanged) {
      this.notify();
    }
  }

  private checkState(conn: Conn): void {
    if (conn !== this.conn || !conn.monitoring) return;
    const s = connectionState(conn.pc);
    if (s === 'failed' || s === 'closed') {
      this.lost(conn);
    } else if (s === 'disconnected') {
      if (conn.disconnectedAt === null) {
        conn.disconnectedAt = this.now();
        conn.cancelGrace = this.setTimer(() => {
          conn.cancelGrace = null;
          this.checkState(conn);
        }, DISCONNECT_GRACE_MS);
      } else if (this.now() - conn.disconnectedAt >= DISCONNECT_GRACE_MS) {
        this.lost(conn);
      }
    } else {
      conn.disconnectedAt = null;
      if (conn.cancelGrace) conn.cancelGrace();
      conn.cancelGrace = null;
    }
  }

  private onTrack(conn: Conn, e: RTCTrackEvent): void {
    if (conn !== this.conn) return;
    const track = e.track;
    if (track.kind === 'audio') track.enabled = this.audio;
    let stream: MediaStream | null = (e.streams && e.streams[0]) || conn.stream;
    if (!stream) stream = new MediaStream([track]);
    else if (stream.getTracks().indexOf(track) < 0) stream.addTrack(track);
    conn.stream = stream;
    if (this.stream !== stream) {
      this.stream = stream;
      this.notify();
    }
  }

  private startSettled(conn: Conn): void {
    conn.startPending = false;
    if (conn.cancelWatchdog) conn.cancelWatchdog();
    conn.cancelWatchdog = null;
  }

  /**
   * Stops watching, closes the peer (in a later task) and sends liveview/end once if a session was started.
   * While liveview/start is still unanswered the end is deferred to when it settles (see attempt).
   */
  private teardown(conn: Conn): Promise<void> {
    conn.monitoring = false;
    if (conn.cancelPoll) conn.cancelPoll();
    if (conn.cancelGrace) conn.cancelGrace();
    if (conn.cancelWatchdog) conn.cancelWatchdog();
    conn.cancelPoll = conn.cancelGrace = conn.cancelWatchdog = null;
    const pc = conn.pc;
    pc.ontrack = null;
    pc.onconnectionstatechange = null;
    pc.oniceconnectionstatechange = null;
    // The signalling path: tell Ring now (close is idempotent and sends nothing more after).
    if (conn.signal) conn.signal.close();
    // The peer is closed in a later task of its own, never synchronously here: teardown runs inside
    // the peer's own iceconnectionstatechange (ICE failed or closed) and right after the stream was
    // dropped, and on webOS 5 a close there, before the <video> has let go of the track, is where the
    // multi-view soak hung the renderer when Ring ended a session. On Chromium 68 close() while this
    // peer's getStats() is pending also blocks the main thread for good (Task 19b), so it waits for
    // the stats as well. Ring's session is still ended at once below, so nothing waits on this.
    const closeWhenIdle = () => {
      if (conn.statsPending) {
        conn.statsPending.then(() => {
          this.setTimer(closeWhenIdle, 0);
        });
        return;
      }
      try {
        pc.close();
      } catch (e) {
        // already closed
      }
    };
    this.setTimer(closeWhenIdle, 0);
    if (conn.startPending) return Promise.resolve();
    return this.endSession(conn);
  }

  /** Records that this conn's Ring session is being ended; released by endSession when that settles. */
  private registerEnd(conn: Conn, settle = false): void {
    if (conn.endRelease || !conn.sessionId) return;
    conn.endSettle = settle;
    const cameraId = this.camera.id;
    let release!: () => void;
    const p = new Promise<void>((resolve) => (release = resolve));
    p.then(() => {
      if (pendingEnds[cameraId] === p) delete pendingEnds[cameraId];
    });
    pendingEnds[cameraId] = p;
    conn.endRelease = release;
  }

  /** Sends liveview/end for the conn's session, at most once. Always releases the conn's pending end. */
  private endSession(conn: Conn): Promise<void> {
    this.registerEnd(conn);
    const id = conn.sessionId;
    conn.sessionId = null;
    const release = () => {
      const r = conn.endRelease;
      conn.endRelease = null;
      if (r) r();
    };
    if (!id) {
      release();
      return Promise.resolve();
    }
    return this.client
      .request(LIVE_END_URL, { method: 'POST', json: { session_id: id } })
      .then(
        () => undefined,
        () => undefined,
      )
      .then(() => {
        // After a stop() (Back from Live): a moment after Ring answered, never at once (see PENDING_END_SETTLE_MS).
        if (conn.endSettle) this.setTimer(release, PENDING_END_SETTLE_MS);
        else release();
      });
  }

  private setState(state: LiveState, reason?: Unavailable): void {
    if (state === this.current && reason === this.currentReason) return;
    this.current = state;
    this.currentReason = reason;
    this.notify();
  }

  private notify(): void {
    const ls = this.listeners.slice();
    for (const cb of ls) {
      try {
        cb(this.current, this.currentReason);
      } catch (e) {
        // one listener's failure must not break the others
      }
    }
  }
}

/** Ring answered the start with a refusal, so no session exists to end. */
function refusedByRing(e: unknown): boolean {
  return (
    (e instanceof RingHttpError && e.status >= 400 && e.status < 500) ||
    e instanceof RateLimitedError ||
    e instanceof LoggedOutError
  );
}
