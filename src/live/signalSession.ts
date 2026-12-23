/**
 * One camera's live view over Ring's WebRTC signalling WebSocket, which also carries JSON-RPC
 * commands to the camera (pan/tilt, see ptz.ts). Proven from the TV page alone on webOS 23
 * (docs/superpowers/notes/2026-10-28-signal-spike.md):
 *
 * - the ticket comes through the app's own client (POST, body {}); the browser WebSocket needs no
 *   custom header;
 * - `session_id` comes from `session_created`; `session_started` may never arrive;
 * - `sdp` and `camera_connected` arrive in either order; Ring's candidates are inside the answer,
 *   so remote `ice` and server `ping` are handled but are not on the critical path;
 * - Ring answers each of our pings with a pong, and does not send `close` back.
 *
 * ES2018 only (Chromium 68). Never logs the ticket, the socket URL, session ids or SDP: the log
 * hook only ever gets fixed event names and close reasons.
 */
import type { RingClient } from '../ring/client';
import { uuidv4 } from '../ring/tokenStore';
import { createRecvOnlyOffer, sanitizeSdp } from './sdp';

export const SIGNAL_TICKET_URL = 'https://prd-api-us.prd.rings.solutions/api/v1/clap/ticket/request/signalsocket';
export const SIGNAL_WS_BASE = 'wss://api.prod.signalling.ring.devices.a2z.com:443/ws';

/** An rpc not answered by then rejects RPC_TIMEOUT. */
export const RPC_TIMEOUT_MS = 7000;
/** Our ping period; Ring's session_info.ping_interval is 10 s. */
export const PING_INTERVAL_MS = 5000;
/** Nothing heard from Ring for this long (pongs included) means the session is lost. */
export const LIVENESS_TIMEOUT_MS = 20_000;
/** The answer not applied by then: give up on the start. */
export const START_TIMEOUT_MS = 20_000;
/** The socket is closed this long after our `close` message, so the message gets out first. */
export const CLOSE_LINGER_MS = 1500;

/** Just the part of the browser WebSocket the session uses. */
export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((e: any) => void) | null;
  onmessage: ((e: { data: any }) => void) | null;
  onclose: ((e: any) => void) | null;
  onerror: ((e: any) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}
export type WebSocketCtor = new (url: string) => WebSocketLike;

export type SignalState = 'connecting' | 'live' | 'closed';

/**
 * Why the session closed:
 * - `closed`: close() was called;
 * - `socket-closed` / `socket-error`: the socket dropped, failed or could not be made;
 * - `remote-close`: Ring sent `close`;
 * - `ticket-failed`, `offer-failed`, `answer-rejected`, `start-timeout`: start() failed;
 * - `ping-lost`: nothing heard from Ring for LIVENESS_TIMEOUT_MS;
 * - `camera-failed`: Ring said the camera could not connect (`camera_connected` with is_ok false).
 */
export type SignalCloseReason =
  | 'closed'
  | 'socket-closed'
  | 'socket-error'
  | 'remote-close'
  | 'ticket-failed'
  | 'offer-failed'
  | 'answer-rejected'
  | 'start-timeout'
  | 'ping-lost'
  | 'camera-failed';

/** The Error start() rejects with, for each close reason (ticket-failed keeps the client's own error). */
const CLOSE_ERRORS: { [R in SignalCloseReason]: string } = {
  closed: 'SESSION_CLOSED',
  'socket-closed': 'SOCKET_CLOSED',
  'socket-error': 'SOCKET_FAILED',
  'remote-close': 'REMOTE_CLOSE',
  'ticket-failed': 'TICKET_FAILED',
  'offer-failed': 'OFFER_FAILED',
  'answer-rejected': 'ANSWER_REJECTED',
  'start-timeout': 'START_TIMEOUT',
  'ping-lost': 'PING_LOST',
  'camera-failed': 'CAMERA_FAILED',
};

export interface SignalSessionOptions {
  client: Pick<RingClient, 'request'>;
  cameraId: number;
  /** A fresh peer. The session makes the recvonly offer on it; the caller owns it and closes it. */
  pc: RTCPeerConnection;
  /** stream_options.audio_enabled, in live_view and after the answer. */
  audio: boolean;
  /** WebSocket implementation (tests); defaults to the browser's. */
  ws?: WebSocketCtor;
  now?: () => number;
  /** One-shot timer; returns a function that cancels it. */
  setTimer?: (fn: () => void, ms: number) => () => void;
  /** Gets fixed event names only, never secrets. Default: silent. */
  log?: (event: string, fields?: { [k: string]: string | number | boolean }) => void;
}

export interface SignalSession {
  readonly state: SignalState;
  /** Why it closed; null while not closed. */
  readonly closeReason: SignalCloseReason | null;
  /**
   * Makes the offer, fetches a ticket, opens the socket and sends live_view. Resolves once Ring's
   * answer is applied (state `live`). Rejects, and closes the session, on any failure; rejects
   * SESSION_CLOSED if close() comes first. Calling it again returns the same promise.
   */
  start(): Promise<void>;
  /**
   * Sends one JSON-RPC command (only while `live`) and resolves with its result. Rejects
   * RPC_TIMEOUT after 7 s, RPC_REMOTE_ERROR (with a numeric `code`) on an error reply,
   * SESSION_NOT_READY before `live` and SESSION_CLOSED once closed, whatever the close's reason
   * (read it from closeReason or onClose). Never retried.
   */
  rpc(method: string, params?: { [k: string]: unknown }): Promise<unknown>;
  /** JSON-RPC notifications from the camera (e.g. PTZ.Pan.Halted). Returns an unsubscribe. */
  onNotification(cb: (method: string, params: { [k: string]: unknown }) => void): () => void;
  /** Called once when the session closes; at once if it already has. Returns an unsubscribe. */
  onClose(cb: (reason: SignalCloseReason) => void): () => void;
  /** Sends `close` (if the session got that far) and closes the socket. Nothing is sent after. */
  close(): void;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
  cancel: () => void;
}

function codedError(message: string, code?: number): Error {
  const e = new Error(message) as Error & { code?: number };
  if (code !== undefined) e.code = code;
  return e;
}

export function createSignalSession(opts: SignalSessionOptions): SignalSession {
  const cameraId = opts.cameraId;
  const pc = opts.pc;
  const audio = opts.audio === true;
  const client = opts.client;
  const WS: WebSocketCtor = opts.ws || ((window as any).WebSocket as WebSocketCtor);
  const now = opts.now || Date.now;
  const setTimer =
    opts.setTimer ||
    ((fn: () => void, ms: number) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    });
  const log = (event: string, fields?: { [k: string]: string | number | boolean }) => {
    if (!opts.log) return;
    try {
      opts.log(event, fields);
    } catch (e) {
      // logging never breaks the session
    }
  };

  const dialogId = uuidv4();
  /** The rpc params' sessionId: ours, distinct from Ring's session_id. */
  const rpcSessionId = uuidv4();

  let state: SignalState = 'connecting';
  let closeReason: SignalCloseReason | null = null;
  let ws: WebSocketLike | null = null;
  let sessionId: string | null = null;
  let liveViewSent = false;
  let answerSeen = false;
  let answerApplied = false;
  let lastInboundAt = 0;
  const localIce: RTCIceCandidate[] = [];
  const remoteIce: RTCIceCandidateInit[] = [];
  const pending = new Map<string, Pending>();
  let notifyListeners: Array<(method: string, params: { [k: string]: unknown }) => void> = [];
  let closeListeners: Array<(reason: SignalCloseReason) => void> = [];
  let cancelPing: (() => void) | null = null;
  let cancelStartTimer: (() => void) | null = null;

  let startPromise: Promise<void> | null = null;
  let startResolve: (() => void) | null = null;
  let startReject: ((e: unknown) => void) | null = null;

  /** Sends one message; a no-op once closed or while the socket is not open. */
  function send(method: string, body?: { [k: string]: unknown }): boolean {
    if (state === 'closed') return false;
    return rawSend(method, body);
  }

  function rawSend(method: string, body?: { [k: string]: unknown }): boolean {
    if (!ws || ws.readyState !== 1) return false;
    const b: { [k: string]: unknown } = Object.assign({}, body || {});
    b.doorbot_id = cameraId;
    if (sessionId) b.session_id = sessionId;
    try {
      ws.send(JSON.stringify({ method, dialog_id: dialogId, body: b }));
      return true;
    } catch (e) {
      return false;
    }
  }

  function sendIce(c: RTCIceCandidate): void {
    send('ice', { ice: c.candidate, mlineindex: c.sdpMLineIndex });
  }

  function onLocalCandidate(e: RTCPeerConnectionIceEvent): void {
    if (state === 'closed') return;
    const c = e && e.candidate;
    if (!c || !c.candidate) return;
    if (liveViewSent) sendIce(c);
    else localIce.push(c);
  }

  function addRemoteIce(c: RTCIceCandidateInit): void {
    try {
      pc.addIceCandidate(c).catch(() => log('signal-remote-ice-rejected'));
    } catch (e) {
      log('signal-remote-ice-rejected');
    }
  }

  function settleStart(error: unknown | null): void {
    const resolve = startResolve;
    const reject = startReject;
    startResolve = startReject = null;
    if (cancelStartTimer) cancelStartTimer();
    cancelStartTimer = null;
    if (error === null) {
      if (resolve) resolve();
    } else if (reject) reject(error);
  }

  function schedulePing(): void {
    cancelPing = setTimer(() => {
      cancelPing = null;
      if (state === 'closed') return;
      if (sessionId && now() - lastInboundAt >= LIVENESS_TIMEOUT_MS) {
        shutdown('ping-lost', true);
        return;
      }
      if (sessionId) send('ping');
      schedulePing();
    }, PING_INTERVAL_MS);
  }

  /**
   * Closes the session once: stops every timer, rejects the start and every rpc, tells listeners,
   * sends `close` when asked to and the session got a session id, then closes the socket.
   */
  function shutdown(reason: SignalCloseReason, sendClose: boolean, startError?: unknown): void {
    if (state === 'closed') return;
    const closeSent = sendClose && sessionId !== null && rawSend('close', { reason: { code: 0, text: '' } });
    state = 'closed';
    closeReason = reason;
    log('signal-closed', { reason });
    if (cancelPing) cancelPing();
    cancelPing = null;
    if (pc.onicecandidate === onLocalCandidate) pc.onicecandidate = null;
    localIce.length = 0;
    remoteIce.length = 0;

    settleStart(startError !== undefined ? startError : codedError(CLOSE_ERRORS[reason]));
    const ps: Pending[] = [];
    pending.forEach((p) => ps.push(p));
    pending.clear();
    ps.forEach((p) => {
      p.cancel();
      p.reject(codedError('SESSION_CLOSED'));
    });

    const sock = ws;
    if (sock) {
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      const closeSocket = () => {
        try {
          if (sock.readyState < 2) sock.close(1000);
        } catch (e) {
          // already closing
        }
      };
      if (closeSent) setTimer(closeSocket, CLOSE_LINGER_MS);
      else closeSocket();
    }

    notifyListeners = [];
    const ls = closeListeners;
    closeListeners = [];
    ls.forEach((cb) => {
      try {
        cb(reason);
      } catch (e) {
        // one listener's failure must not break the others
      }
    });
  }

  function onOpen(): void {
    if (state === 'closed') return;
    log('signal-open');
    lastInboundAt = now();
    const local = pc.localDescription;
    send('live_view', { stream_options: { audio_enabled: audio, video_enabled: true }, sdp: local ? local.sdp : '' });
    liveViewSent = true;
    localIce.splice(0).forEach(sendIce);
    schedulePing();
  }

  function onAnswer(sdp: string): void {
    if (answerSeen) return;
    answerSeen = true;
    let applying: Promise<void>;
    try {
      applying = pc.setRemoteDescription({ type: 'answer', sdp: sanitizeSdp(sdp) });
    } catch (e) {
      applying = Promise.reject(e);
    }
    applying.then(
      () => {
        if (state === 'closed') return;
        answerApplied = true;
        log('signal-answer-applied');
        send('activate_session');
        send('stream_options', { audio_enabled: audio, video_enabled: true });
        remoteIce.splice(0).forEach(addRemoteIce);
        state = 'live';
        settleStart(null);
      },
      () => {
        if (state === 'closed') return;
        shutdown('answer-rejected', true);
      },
    );
  }

  function onRpcMessage(body: any): void {
    const outer = body.command;
    if (!outer || typeof outer !== 'object') return;
    let command: any = outer;
    if (outer.message && typeof outer.message === 'object') command = outer.message;
    else if (typeof outer.message === 'string') {
      try {
        command = JSON.parse(outer.message);
      } catch (e) {
        return;
      }
    }
    if (!command || typeof command !== 'object') return;
    const id = command.id;
    const p = typeof id === 'string' ? pending.get(id) : undefined;
    if (p) {
      pending.delete(id);
      p.cancel();
      if (command.error) {
        const code = Number(command.error.code);
        log('signal-rpc-error', { code: isFinite(code) ? code : 0 });
        p.reject(codedError('RPC_REMOTE_ERROR', isFinite(code) ? code : 0));
      } else p.resolve(command.result);
      return;
    }
    if (typeof command.method === 'string' && command.method) {
      const params = command.params && typeof command.params === 'object' ? command.params : {};
      notifyListeners.slice().forEach((cb) => {
        try {
          cb(command.method, params);
        } catch (e) {
          // one listener's failure must not break the others
        }
      });
    }
    // Anything else (a stale or unknown id) is ignored.
  }

  function onMessage(e: { data: any }): void {
    if (state === 'closed') return;
    let m: any = null;
    try {
      m = JSON.parse(String(e.data));
    } catch (err) {
      return;
    }
    if (!m || typeof m !== 'object' || typeof m.method !== 'string') return;
    const body = m.body && typeof m.body === 'object' ? m.body : {};
    if (body.doorbot_id !== undefined && body.doorbot_id !== null && Number(body.doorbot_id) !== cameraId) return;
    const method: string = m.method;
    const sid = typeof body.session_id === 'string' && body.session_id ? body.session_id : null;

    if (method === 'session_created' || method === 'session_started') {
      if (sid && !sessionId) sessionId = sid;
      if (sid === sessionId) lastInboundAt = now();
      log('signal-' + method.replace('_', '-'));
      return;
    }
    if (sid && sessionId && sid !== sessionId) return; // another session's message
    lastInboundAt = now();

    switch (method) {
      case 'sdp':
        if (!sessionId && sid) sessionId = sid;
        if (typeof body.sdp === 'string' && body.sdp) onAnswer(body.sdp);
        return;
      case 'ice': {
        if (typeof body.ice !== 'string' || !body.ice) return;
        const c: RTCIceCandidateInit = { candidate: body.ice, sdpMLineIndex: Number(body.mlineindex) || 0 };
        if (answerApplied) addRemoteIce(c);
        else remoteIce.push(c);
        return;
      }
      case 'ping':
        send('pong');
        return;
      case 'rpc':
        onRpcMessage(body);
        return;
      case 'notification':
        if (body.text === 'camera_connected') {
          const ok = body.is_ok !== false;
          log('signal-camera-connected', { ok });
          // No picture will come: fail now (start rejects CAMERA_FAILED) instead of waiting for a stall.
          if (!ok) shutdown('camera-failed', true);
        }
        return;
      case 'close':
        shutdown('remote-close', false);
        return;
      default:
        // pong, camera_started, stream_info and anything new: nothing to do
        return;
    }
  }

  /** A function, so TypeScript does not narrow `state` across the awaits below. */
  function isClosed(): boolean {
    return state === 'closed';
  }

  async function run(): Promise<void> {
    pc.onicecandidate = onLocalCandidate;
    try {
      await createRecvOnlyOffer(pc);
    } catch (e) {
      shutdown('offer-failed', false);
      return;
    }
    if (isClosed()) return;

    let ticket: string;
    try {
      const r = await client.request<{ ticket?: unknown }>(SIGNAL_TICKET_URL, { method: 'POST', json: {} });
      if (isClosed()) return;
      if (!r || typeof r.ticket !== 'string' || !r.ticket) {
        shutdown('ticket-failed', false, codedError('NO_TICKET'));
        return;
      }
      ticket = r.ticket;
    } catch (e) {
      shutdown('ticket-failed', false, e);
      return;
    }
    if (isClosed()) return;

    const url =
      SIGNAL_WS_BASE +
      '?api_version=4.0&auth_type=ring_solutions&client_id=ring_site-' +
      uuidv4() +
      '&token=' +
      encodeURIComponent(ticket);
    try {
      ws = new WS(url);
    } catch (e) {
      // The browser's error names the URL, so it is never passed on.
      shutdown('socket-error', false);
      return;
    }
    ws.onopen = onOpen;
    ws.onmessage = onMessage;
    ws.onerror = () => shutdown('socket-error', false);
    ws.onclose = () => shutdown('socket-closed', false);
  }

  const session: SignalSession = {
    get state() {
      return state;
    },
    get closeReason() {
      return closeReason;
    },
    start() {
      if (startPromise) return startPromise;
      if (state === 'closed') {
        startPromise = Promise.reject(codedError(CLOSE_ERRORS[closeReason || 'closed']));
        return startPromise;
      }
      startPromise = new Promise<void>((resolve, reject) => {
        startResolve = resolve;
        startReject = reject;
      });
      cancelStartTimer = setTimer(() => {
        cancelStartTimer = null;
        if (state === 'connecting') shutdown('start-timeout', true);
      }, START_TIMEOUT_MS);
      log('signal-start');
      run().catch(() => shutdown('socket-error', false));
      return startPromise;
    },
    rpc(method, params) {
      if (state === 'closed') return Promise.reject(codedError('SESSION_CLOSED'));
      if (state !== 'live') return Promise.reject(codedError('SESSION_NOT_READY'));
      const id = uuidv4();
      return new Promise<unknown>((resolve, reject) => {
        const cancel = setTimer(() => {
          if (pending.get(id) !== entry) return;
          pending.delete(id);
          log('signal-rpc-timeout');
          reject(codedError('RPC_TIMEOUT'));
        }, RPC_TIMEOUT_MS);
        const entry: Pending = { resolve, reject, cancel };
        pending.set(id, entry);
        const command = {
          jsonrpc: '2.0',
          id,
          method,
          params: Object.assign({ timestamp: now(), version: 1, sessionId: rpcSessionId }, params || {}),
        };
        if (!send('rpc', { command })) {
          pending.delete(id);
          cancel();
          reject(codedError('SESSION_NOT_READY'));
        }
      });
    },
    onNotification(cb) {
      if (state === 'closed') return () => {};
      notifyListeners.push(cb);
      return () => {
        notifyListeners = notifyListeners.filter((l) => l !== cb);
      };
    },
    onClose(cb) {
      if (state === 'closed') {
        try {
          cb(closeReason || 'closed');
        } catch (e) {
          // the caller's own failure
        }
        return () => {};
      }
      closeListeners.push(cb);
      return () => {
        closeListeners = closeListeners.filter((l) => l !== cb);
      };
    },
    close() {
      shutdown('closed', true);
    },
  };
  return session;
}
