/** A signalling session wired to a fake socket, peer, client and clock, plus server-side helpers. */
import { expect } from 'vitest';
import { createSignalSession, SIGNAL_TICKET_URL, type SignalCloseReason, type SignalSession } from '../../src/live/signalSession';
import { makeFakeClock, type FakeClock } from './fakeClock';
import { makeFakePeerCtor, type FakePeerBase } from './fakePeer';
import { makeFakeWebSocketCtor, type FakeWebSocketBase, type FakeWebSocketCtor } from './fakeWebSocket';

export const CAM = 4242;
export const OTHER_CAM = 9999;
export const TICKET = 'TICKET-s3cr3t/+=value';
export const SESSION_ID = 'SESSION-s3cr3t-id';
export const OFFER = 'v=0\r\nm=video\r\n';
export const ANSWER = 'v=0\r\na=extmap-allow-mixed\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=candidate:ANSWER-s3cr3t\r\n';
export const ANSWER_SANITIZED = 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 102\r\na=candidate:ANSWER-s3cr3t\r\n';
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export interface TestPeer extends FakePeerBase {
  onicecandidate: ((e: any) => void) | null;
  addedIce: any[];
  addIceCandidate(c: any): Promise<void>;
}

export interface Harness {
  clock: FakeClock;
  WS: FakeWebSocketCtor;
  pc: TestPeer;
  session: SignalSession;
  requests: Array<{ url: string; init: any }>;
  logs: string[];
  closes: SignalCloseReason[];
  /** Replaces what the ticket request returns (or throws). */
  setTicket(fn: () => Promise<any>): void;
  ws(): FakeWebSocketBase;
  /** Every message the session sent, parsed. */
  sent(): any[];
  /** A server message for this camera and session. */
  server(method: string, body?: any): void;
  /** Brings the session to `live`: socket open, session_created, answer applied. */
  goLive(): Promise<void>;
  /** The last rpc the session sent. */
  lastRpc(): any;
  /** Replies to rpc `id` the way the camera does (inside body.command.message). */
  reply(id: string, result: any): void;
}

export function makeHarness(opts: { audio?: boolean; WsImpl?: unknown } = {}): Harness {
  const clock = makeFakeClock();
  const WS = makeFakeWebSocketCtor();
  const Peer = makeFakePeerCtor();
  const pc = new Peer({}) as TestPeer;
  pc.onicecandidate = null;
  pc.addedIce = [];
  pc.addIceCandidate = async (c: any) => {
    pc.addedIce.push(c);
  };
  const requests: Array<{ url: string; init: any }> = [];
  let ticketImpl: () => Promise<any> = async () => ({ ticket: TICKET });
  const client = {
    async request<T>(url: string, init: any = {}): Promise<T> {
      requests.push({ url, init });
      expect(url).toBe(SIGNAL_TICKET_URL);
      return (await ticketImpl()) as T;
    },
  };
  const logs: string[] = [];
  const session = createSignalSession({
    client,
    cameraId: CAM,
    pc: pc as unknown as RTCPeerConnection,
    audio: opts.audio === true,
    ws: (opts.WsImpl || WS) as any,
    now: clock.now,
    setTimer: clock.setTimer,
    log: (event, fields) => logs.push(JSON.stringify([event, fields])),
  });
  const closes: SignalCloseReason[] = [];
  session.onClose((r) => closes.push(r));
  const ws = () => WS.instances[WS.instances.length - 1];
  const h: Harness = {
    clock,
    WS,
    pc,
    session,
    requests,
    logs,
    closes,
    setTicket(fn) {
      ticketImpl = fn;
    },
    ws,
    sent: () => ws().messages(),
    server(method, body = {}) {
      ws().receive({ method, dialog_id: 'server-dialog', body: Object.assign({ doorbot_id: CAM, session_id: SESSION_ID }, body) });
    },
    async goLive() {
      const started = session.start();
      await clock.flush();
      ws().open();
      ws().receive({ method: 'session_created', dialog_id: 'server-dialog', body: { doorbot_id: CAM, requested_at: 1, session_id: SESSION_ID } });
      h.server('sdp', { sdp: ANSWER, type: 'answer', session_info: { ping_interval: 10, ding_kind: 'on_demand' } });
      await clock.flush();
      await started;
    },
    lastRpc() {
      const rpcs = h.sent().filter((m) => m.method === 'rpc');
      return rpcs[rpcs.length - 1];
    },
    reply(id, result) {
      h.server('rpc', { command: { message: { jsonrpc: '2.0', id, result } } });
    },
  };
  return h;
}
