import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  SIGNAL_TICKET_URL,
  RPC_TIMEOUT_MS,
  PING_INTERVAL_MS,
  START_TIMEOUT_MS,
  LIVENESS_TIMEOUT_MS,
  CLOSE_LINGER_MS,
} from '../../src/live/signalSession';
import { LoggedOutError } from '../../src/ring/types';
import { ANSWER, ANSWER_SANITIZED, CAM, OFFER, OTHER_CAM, SESSION_ID, TICKET, UUID, makeHarness } from '../fakes/signalHarness';

afterEach(() => vi.restoreAllMocks());

const WS_URL =
  /^wss:\/\/api\.prod\.signalling\.ring\.devices\.a2z\.com:443\/ws\?api_version=4\.0&auth_type=ring_solutions&client_id=ring_site-([0-9a-f-]{36})&token=(.+)$/;

/** Settles a promise into a readable outcome without letting a rejection go unhandled. */
function track<T>(p: Promise<T>) {
  const out: { done: boolean; value?: T; error?: any } = { done: false };
  p.then(
    (v) => {
      out.done = true;
      out.value = v;
    },
    (e) => {
      out.done = true;
      out.error = e;
    },
  );
  return out;
}

describe('starting', () => {
  it('fetches one ticket through the app client, then opens the header-less socket with it', async () => {
    const h = makeHarness();
    track(h.session.start());
    await h.clock.flush();
    expect(h.requests).toEqual([{ url: SIGNAL_TICKET_URL, init: { method: 'POST', json: {} } }]);
    expect(SIGNAL_TICKET_URL).toBe('https://prd-api-us.prd.rings.solutions/api/v1/clap/ticket/request/signalsocket');
    expect(h.WS.instances.length).toBe(1);
    const m = WS_URL.exec(h.ws().url);
    expect(m).not.toBeNull();
    expect(m![1]).toMatch(UUID);
    expect(m![2]).toBe(encodeURIComponent(TICKET));
    expect(h.session.state).toBe('connecting');
  });

  it('builds a recvonly video+audio offer on the given peer', async () => {
    const h = makeHarness();
    track(h.session.start());
    await h.clock.flush();
    expect(h.pc.transceivers).toEqual([
      { kind: 'video', init: { direction: 'recvonly' } },
      { kind: 'audio', init: { direction: 'recvonly' } },
    ]);
    expect(h.pc.localDescription).toEqual({ type: 'offer', sdp: OFFER });
  });

  it('sends nothing until the socket opens, then exactly one live_view', async () => {
    const h = makeHarness();
    track(h.session.start());
    await h.clock.flush();
    expect(h.ws().sent).toEqual([]);
    h.ws().open();
    const sent = h.sent();
    expect(sent.length).toBe(1);
    expect(sent[0]).toEqual({
      method: 'live_view',
      dialog_id: expect.stringMatching(UUID),
      body: { stream_options: { audio_enabled: false, video_enabled: true }, sdp: OFFER, doorbot_id: CAM },
    });
    expect('session_id' in sent[0].body).toBe(false);
  });

  it('asks for audio when audio is on', async () => {
    const h = makeHarness({ audio: true });
    await h.goLive();
    const sent = h.sent();
    expect(sent[0].body.stream_options).toEqual({ audio_enabled: true, video_enabled: true });
    expect(sent[2]).toMatchObject({ method: 'stream_options', body: { audio_enabled: true, video_enabled: true } });
  });

  it('takes session_id from session_created and puts it on every later message, same dialog_id', async () => {
    const h = makeHarness();
    await h.goLive();
    const sent = h.sent();
    expect(sent.map((m) => m.method)).toEqual(['live_view', 'activate_session', 'stream_options']);
    expect(sent[1]).toEqual({ method: 'activate_session', dialog_id: sent[0].dialog_id, body: { doorbot_id: CAM, session_id: SESSION_ID } });
    expect(sent[2]).toEqual({
      method: 'stream_options',
      dialog_id: sent[0].dialog_id,
      body: { audio_enabled: false, video_enabled: true, doorbot_id: CAM, session_id: SESSION_ID },
    });
  });

  it('resolves start only when the answer is applied (sanitized), and goes live without session_started', async () => {
    const h = makeHarness();
    const started = track(h.session.start());
    await h.clock.flush();
    h.ws().open();
    h.server('session_created', { requested_at: 1 });
    h.server('notification', { is_ok: true, text: 'camera_connected' });
    await h.clock.flush();
    expect(started.done).toBe(false);
    expect(h.session.state).toBe('connecting');
    h.server('sdp', { sdp: ANSWER, type: 'answer' });
    await h.clock.flush();
    expect(started.done).toBe(true);
    expect(started.error).toBeUndefined();
    expect(h.pc.remoteDescription).toEqual({ type: 'answer', sdp: ANSWER_SANITIZED });
    expect(h.session.state).toBe('live');
  });

  it('also takes session_id from session_started, and from the answer when nothing named it before', async () => {
    const h = makeHarness();
    track(h.session.start());
    await h.clock.flush();
    h.ws().open();
    h.server('sdp', { sdp: ANSWER, type: 'answer', session_id: 'FROM-SDP' });
    await h.clock.flush();
    expect(h.sent()[1].body.session_id).toBe('FROM-SDP');

    const h2 = makeHarness();
    track(h2.session.start());
    await h2.clock.flush();
    h2.ws().open();
    h2.ws().receive({ method: 'session_started', dialog_id: 'd', body: { doorbot_id: CAM, session_id: 'FROM-STARTED' } });
    h2.ws().receive({ method: 'sdp', dialog_id: 'd', body: { doorbot_id: CAM, sdp: ANSWER, type: 'answer', session_id: 'FROM-STARTED' } });
    await h2.clock.flush();
    expect(h2.sent()[1].body.session_id).toBe('FROM-STARTED');
  });

  it('applies the answer once: a second sdp is ignored', async () => {
    const h = makeHarness();
    await h.goLive();
    const spy = vi.spyOn(h.pc, 'setRemoteDescription');
    h.server('sdp', { sdp: 'v=0\r\nother\r\n', type: 'answer' });
    await h.clock.flush();
    expect(spy).not.toHaveBeenCalled();
    expect(h.sent().length).toBe(3);
  });

  it('returns the same promise from a second start()', async () => {
    const h = makeHarness();
    const a = h.session.start();
    const b = h.session.start();
    expect(a).toBe(b);
    track(a);
    await h.clock.flush();
    expect(h.requests.length).toBe(1);
    expect(h.WS.instances.length).toBe(1);
  });

  it('ignores non-JSON messages', async () => {
    const h = makeHarness();
    await h.goLive();
    h.ws().receive('not json {');
    expect(h.session.state).toBe('live');
  });
});

describe('another camera or another session', () => {
  it("ignores another camera's doorbot_id: no session id, no answer, no reply", async () => {
    const h = makeHarness();
    const started = track(h.session.start());
    await h.clock.flush();
    h.ws().open();
    h.ws().receive({ method: 'session_created', dialog_id: 'd', body: { doorbot_id: OTHER_CAM, session_id: 'FOREIGN' } });
    h.ws().receive({ method: 'sdp', dialog_id: 'd', body: { doorbot_id: OTHER_CAM, sdp: ANSWER, type: 'answer', session_id: 'FOREIGN' } });
    h.ws().receive({ method: 'ping', dialog_id: 'd', body: { doorbot_id: OTHER_CAM } });
    h.ws().receive({ method: 'close', dialog_id: 'd', body: { doorbot_id: OTHER_CAM, reason: { code: 0, text: '' } } });
    await h.clock.flush();
    expect(h.pc.remoteDescription).toBeNull();
    expect(started.done).toBe(false);
    expect(h.sent().map((m) => m.method)).toEqual(['live_view']);
    expect(h.session.state).toBe('connecting');

    h.server('session_created');
    h.server('sdp', { sdp: ANSWER, type: 'answer' });
    await h.clock.flush();
    expect(h.sent()[1].body.session_id).toBe(SESSION_ID);

    const r = track(h.session.rpc('PTZ.Get', {}));
    const id = h.lastRpc().body.command.id;
    h.ws().receive({ method: 'rpc', dialog_id: 'd', body: { doorbot_id: OTHER_CAM, session_id: SESSION_ID, command: { message: { id, result: { panAngle: 1, tiltAngle: 2 } } } } });
    await h.clock.flush();
    expect(r.done).toBe(false);
  });

  it('accepts a doorbot_id sent as a string of the same number', async () => {
    const h = makeHarness();
    await h.goLive();
    const r = track(h.session.rpc('PTZ.Get', {}));
    const id = h.lastRpc().body.command.id;
    h.ws().receive({ method: 'rpc', dialog_id: 'd', body: { doorbot_id: String(CAM), session_id: SESSION_ID, command: { message: { id, result: 1 } } } });
    await h.clock.flush();
    expect(r.value).toBe(1);
  });

  it('ignores messages for a different session id once ours is known', async () => {
    const h = makeHarness();
    await h.goLive();
    const r = track(h.session.rpc('PTZ.Get', {}));
    const id = h.lastRpc().body.command.id;
    h.server('rpc', { session_id: 'OTHER-SESSION', command: { message: { id, result: 1 } } });
    h.server('ping', { session_id: 'OTHER-SESSION' });
    h.server('close', { session_id: 'OTHER-SESSION', reason: { code: 0, text: '' } });
    await h.clock.flush();
    expect(r.done).toBe(false);
    expect(h.session.state).toBe('live');
    expect(h.sent().filter((m) => m.method === 'pong')).toEqual([]);
  });
});

describe('ping, pong and ICE', () => {
  it('pings every 5 s once the session id is known', async () => {
    const h = makeHarness();
    expect(PING_INTERVAL_MS).toBe(5000);
    await h.goLive();
    await h.clock.advance(4999);
    expect(h.sent().filter((m) => m.method === 'ping')).toEqual([]);
    h.server('pong');
    await h.clock.advance(1);
    const pings = h.sent().filter((m) => m.method === 'ping');
    expect(pings).toEqual([{ method: 'ping', dialog_id: h.sent()[0].dialog_id, body: { doorbot_id: CAM, session_id: SESSION_ID } }]);
    h.server('pong');
    await h.clock.advance(5000);
    h.server('pong');
    await h.clock.advance(5000);
    expect(h.sent().filter((m) => m.method === 'ping').length).toBe(3);
  });

  it('does not ping before the session id is known', async () => {
    const h = makeHarness();
    track(h.session.start());
    await h.clock.flush();
    h.ws().open();
    await h.clock.advance(12000);
    expect(h.sent().map((m) => m.method)).toEqual(['live_view']);
  });

  it('answers a server ping with a pong at once', async () => {
    const h = makeHarness();
    await h.goLive();
    h.server('ping');
    expect(h.sent()[h.sent().length - 1]).toEqual({
      method: 'pong',
      dialog_id: h.sent()[0].dialog_id,
      body: { doorbot_id: CAM, session_id: SESSION_ID },
    });
  });

  it('queues local candidates until live_view is sent, then trickles them as ice', async () => {
    const h = makeHarness();
    track(h.session.start());
    await h.clock.flush();
    expect(typeof h.pc.onicecandidate).toBe('function');
    h.pc.onicecandidate!({ candidate: { candidate: 'candidate:1 1 udp 1 10.0.0.1 1 typ host', sdpMLineIndex: 0 } });
    expect(h.ws().sent).toEqual([]);
    h.ws().open();
    h.pc.onicecandidate!({ candidate: { candidate: 'candidate:2 1 udp 1 10.0.0.1 2 typ srflx', sdpMLineIndex: 1 } });
    h.pc.onicecandidate!({ candidate: null });
    h.pc.onicecandidate!({ candidate: { candidate: '', sdpMLineIndex: 0 } });
    const sent = h.sent();
    expect(sent.map((m) => m.method)).toEqual(['live_view', 'ice', 'ice']);
    expect(sent[1]).toEqual({
      method: 'ice',
      dialog_id: sent[0].dialog_id,
      body: { ice: 'candidate:1 1 udp 1 10.0.0.1 1 typ host', mlineindex: 0, doorbot_id: CAM },
    });
    expect(sent[2].body).toEqual({ ice: 'candidate:2 1 udp 1 10.0.0.1 2 typ srflx', mlineindex: 1, doorbot_id: CAM });
  });

  it('adds remote ice after the answer is applied (queued before it)', async () => {
    const h = makeHarness();
    track(h.session.start());
    await h.clock.flush();
    h.ws().open();
    h.server('session_created');
    h.server('ice', { ice: 'candidate:early', mlineindex: 0 });
    await h.clock.flush();
    expect(h.pc.addedIce).toEqual([]);
    h.server('sdp', { sdp: ANSWER, type: 'answer' });
    await h.clock.flush();
    expect(h.pc.addedIce).toEqual([{ candidate: 'candidate:early', sdpMLineIndex: 0 }]);
    h.server('ice', { ice: 'candidate:late', mlineindex: 1 });
    await h.clock.flush();
    expect(h.pc.addedIce).toEqual([
      { candidate: 'candidate:early', sdpMLineIndex: 0 },
      { candidate: 'candidate:late', sdpMLineIndex: 1 },
    ]);
  });

  it('survives a rejected remote candidate', async () => {
    const h = makeHarness();
    await h.goLive();
    h.pc.addIceCandidate = () => Promise.reject(new Error('bad'));
    h.server('ice', { ice: 'candidate:bad', mlineindex: 0 });
    await h.clock.flush();
    expect(h.session.state).toBe('live');
  });
});

describe('rpc', () => {
  it('sends the exact rpc envelope with its own rpc sessionId, distinct from session_id', async () => {
    const h = makeHarness();
    await h.goLive();
    track(h.session.rpc('PTZ.Get', {}));
    track(h.session.rpc('PTZ.Pan.Step', { direction: 'LEFT' }));
    const rpcs = h.sent().filter((m) => m.method === 'rpc');
    expect(rpcs[0]).toEqual({
      method: 'rpc',
      dialog_id: h.sent()[0].dialog_id,
      body: {
        command: {
          jsonrpc: '2.0',
          id: expect.stringMatching(UUID),
          method: 'PTZ.Get',
          params: { timestamp: h.clock.now(), version: 1, sessionId: expect.stringMatching(UUID) },
        },
        doorbot_id: CAM,
        session_id: SESSION_ID,
      },
    });
    expect(rpcs[1].body.command.params).toEqual({
      timestamp: h.clock.now(),
      version: 1,
      sessionId: rpcs[0].body.command.params.sessionId,
      direction: 'LEFT',
    });
    expect(rpcs[0].body.command.params.sessionId).not.toBe(SESSION_ID);
    expect(rpcs[0].body.command.id).not.toBe(rpcs[1].body.command.id);
  });

  it('decodes the reply from body.command.message', async () => {
    const h = makeHarness();
    await h.goLive();
    const r = track(h.session.rpc('PTZ.Get', {}));
    h.reply(h.lastRpc().body.command.id, { panAngle: 10, tiltAngle: -5 });
    await h.clock.flush();
    expect(r.value).toEqual({ panAngle: 10, tiltAngle: -5 });
  });

  it('decodes the reply from body.command when there is no message', async () => {
    const h = makeHarness();
    await h.goLive();
    const r = track(h.session.rpc('PTZ.Get', {}));
    h.server('rpc', { command: { jsonrpc: '2.0', id: h.lastRpc().body.command.id, result: { panAngle: 3, tiltAngle: 4 } } });
    await h.clock.flush();
    expect(r.value).toEqual({ panAngle: 3, tiltAngle: 4 });
  });

  it('decodes a message sent as a JSON string', async () => {
    const h = makeHarness();
    await h.goLive();
    const r = track(h.session.rpc('PTZ.Get', {}));
    h.server('rpc', { command: { message: JSON.stringify({ id: h.lastRpc().body.command.id, result: 'ok' }) } });
    await h.clock.flush();
    expect(r.value).toBe('ok');
  });

  it('rejects RPC_REMOTE_ERROR on an error reply, with its numeric code only', async () => {
    const h = makeHarness();
    await h.goLive();
    const r = track(h.session.rpc('PTZ.Pan.Step', { direction: 'LEFT' }));
    h.server('rpc', { command: { message: { id: h.lastRpc().body.command.id, error: { code: -32000, message: 'busy' } } } });
    await h.clock.flush();
    expect(r.error.message).toBe('RPC_REMOTE_ERROR');
    expect(r.error.code).toBe(-32000);
  });

  it('ignores a reply with an unknown id (Review Focus 3)', async () => {
    const h = makeHarness();
    await h.goLive();
    const r = track(h.session.rpc('PTZ.Get', {}));
    h.reply('00000000-0000-4000-8000-000000000000', { panAngle: 99, tiltAngle: 99 });
    h.server('rpc', { command: { message: { result: { panAngle: 99, tiltAngle: 99 } } } });
    h.server('rpc', {});
    await h.clock.flush();
    expect(r.done).toBe(false);
    h.reply(h.lastRpc().body.command.id, { panAngle: 1, tiltAngle: 2 });
    await h.clock.flush();
    expect(r.value).toEqual({ panAngle: 1, tiltAngle: 2 });
  });

  it('times out after 7 s with RPC_TIMEOUT, and a late reply to it never settles a newer rpc (Review Focus 3)', async () => {
    const h = makeHarness();
    expect(RPC_TIMEOUT_MS).toBe(7000);
    await h.goLive();
    const first = track(h.session.rpc('PTZ.Get', {}));
    const firstId = h.lastRpc().body.command.id;
    await h.clock.advance(6999);
    expect(first.done).toBe(false);
    await h.clock.advance(1);
    expect(first.error.message).toBe('RPC_TIMEOUT');
    // The session stays up (pongs keep it alive), so a newer command can go.
    h.server('pong');
    const second = track(h.session.rpc('PTZ.Get', {}));
    const secondId = h.lastRpc().body.command.id;
    expect(secondId).not.toBe(firstId);
    h.reply(firstId, { panAngle: 111, tiltAngle: 111 });
    await h.clock.flush();
    expect(second.done).toBe(false);
    h.reply(secondId, { panAngle: 2, tiltAngle: 2 });
    await h.clock.flush();
    expect(second.value).toEqual({ panAngle: 2, tiltAngle: 2 });
  });

  it('rejects SESSION_NOT_READY before the answer, and sends nothing', async () => {
    const h = makeHarness();
    const early = track(h.session.rpc('PTZ.Get', {}));
    track(h.session.start());
    await h.clock.flush();
    h.ws().open();
    h.server('session_created');
    const r = track(h.session.rpc('PTZ.Get', {}));
    await h.clock.flush();
    expect(early.error.message).toBe('SESSION_NOT_READY');
    expect(r.error.message).toBe('SESSION_NOT_READY');
    expect(h.sent().map((m) => m.method)).toEqual(['live_view']);
  });

  it('passes PTZ notifications to listeners, decoded from either place', async () => {
    const h = makeHarness();
    await h.goLive();
    const seen: Array<[string, any]> = [];
    const off = h.session.onNotification((method, params) => seen.push([method, params]));
    h.server('rpc', { command: { message: { jsonrpc: '2.0', method: 'PTZ.Pan.Halted', params: { reason: 'LIMIT_REACHED' } } } });
    h.server('rpc', { command: { jsonrpc: '2.0', method: 'PTZ.Tilt.Aborted', params: { reason: 'CALIBRATION_LOST' } } });
    off();
    h.server('rpc', { command: { message: { method: 'PTZ.Pan.Halted', params: {} } } });
    expect(seen).toEqual([
      ['PTZ.Pan.Halted', { reason: 'LIMIT_REACHED' }],
      ['PTZ.Tilt.Aborted', { reason: 'CALIBRATION_LOST' }],
    ]);
  });
});

describe('closing (Review Focus 2)', () => {
  it('close() mid-rpc rejects every pending rpc, sends close once, and never sends again', async () => {
    const h = makeHarness();
    await h.goLive();
    const a = track(h.session.rpc('PTZ.Get', {}));
    const b = track(h.session.rpc('PTZ.Pan.Step', { direction: 'RIGHT' }));
    const before = h.ws().sent.length;
    h.session.close();
    h.session.close();
    await h.clock.flush();
    expect(a.error.message).toBe('SESSION_CLOSED');
    expect(b.error.message).toBe('SESSION_CLOSED');
    expect(h.session.state).toBe('closed');
    expect(h.closes).toEqual(['closed']);
    const after = h.sent().slice(before);
    expect(after).toEqual([
      { method: 'close', dialog_id: h.sent()[0].dialog_id, body: { reason: { code: 0, text: '' }, doorbot_id: CAM, session_id: SESSION_ID } },
    ]);
    const count = h.ws().sent.length;

    // Nothing more, whatever happens next.
    h.server('ping');
    h.server('ice', { ice: 'candidate:x', mlineindex: 0 });
    h.pc.onicecandidate && h.pc.onicecandidate({ candidate: { candidate: 'candidate:3', sdpMLineIndex: 0 } });
    const c = track(h.session.rpc('PTZ.Get', {}));
    await h.clock.advance(60_000);
    expect(c.error.message).toBe('SESSION_CLOSED');
    expect(h.ws().sent.length).toBe(count);
    expect(h.pc.addedIce).toEqual([]);
  });

  it('closes the socket with 1000 after the close message has had time to go', async () => {
    const h = makeHarness();
    expect(CLOSE_LINGER_MS).toBe(1500);
    await h.goLive();
    h.session.close();
    expect(h.ws().closeCalls).toEqual([]);
    await h.clock.advance(1499);
    expect(h.ws().closeCalls).toEqual([]);
    await h.clock.advance(1);
    expect(h.ws().closeCalls).toEqual([{ code: 1000, reason: undefined }]);
    expect(h.pc.onicecandidate).toBeNull();
    expect(h.pc.closed).toBe(false); // the caller owns the peer
  });

  it('a dropped socket mid-rpc rejects everything, reports socket-closed and sends nothing', async () => {
    const h = makeHarness();
    await h.goLive();
    const a = track(h.session.rpc('PTZ.Get', {}));
    const count = h.ws().sent.length;
    h.ws().serverClose(1006);
    await h.clock.flush();
    expect(a.error.message).toBe('SESSION_CLOSED');
    expect(h.closes).toEqual(['socket-closed']);
    expect(h.session.state).toBe('closed');
    await h.clock.advance(30_000);
    expect(h.ws().sent.length).toBe(count);
  });

  it('a socket error closes the session as socket-error', async () => {
    const h = makeHarness();
    await h.goLive();
    h.ws().fail();
    expect(h.closes).toEqual(['socket-error']);
    expect(h.session.state).toBe('closed');
  });

  it("Ring's close message ends the session without a close sent back", async () => {
    const h = makeHarness();
    await h.goLive();
    const count = h.ws().sent.length;
    h.server('close', { reason: { code: 0, text: '' } });
    await h.clock.advance(CLOSE_LINGER_MS);
    expect(h.closes).toEqual(['remote-close']);
    expect(h.ws().sent.length).toBe(count);
    expect(h.ws().closeCalls.length).toBe(1);
  });

  it('closes as ping-lost when nothing arrives for the liveness window, but stays up while pongs come', async () => {
    const h = makeHarness();
    expect(LIVENESS_TIMEOUT_MS).toBe(20_000);
    await h.goLive();
    for (let i = 0; i < 12; i++) {
      await h.clock.advance(PING_INTERVAL_MS);
      h.server('pong');
    }
    expect(h.session.state).toBe('live');
    const r = track(h.session.rpc('PTZ.Get', {}));
    await h.clock.advance(LIVENESS_TIMEOUT_MS + PING_INTERVAL_MS);
    expect(h.session.state).toBe('closed');
    expect(h.closes).toEqual(['ping-lost']);
    expect(r.error).toBeDefined();
  });

  it('close() before the ticket arrives: start rejects SESSION_CLOSED and no socket is ever opened', async () => {
    const h = makeHarness();
    let give!: (v: any) => void;
    h.setTicket(() => new Promise((r) => (give = r)));
    const started = track(h.session.start());
    await h.clock.flush();
    h.session.close();
    give({ ticket: TICKET });
    await h.clock.flush();
    expect(started.error.message).toBe('SESSION_CLOSED');
    expect(h.WS.instances.length).toBe(0);
    expect(h.closes).toEqual(['closed']);
  });

  it('close() while the answer is being applied: start rejects, nothing more is sent', async () => {
    const h = makeHarness();
    let apply!: () => void;
    h.pc.setRemoteDescription = (d: any) =>
      new Promise<void>((r) => {
        apply = () => {
          h.pc.remoteDescription = d;
          r();
        };
      });
    const started = track(h.session.start());
    await h.clock.flush();
    h.ws().open();
    h.server('session_created');
    h.server('sdp', { sdp: ANSWER, type: 'answer' });
    await h.clock.flush();
    h.session.close();
    apply();
    await h.clock.advance(5000);
    expect(started.error.message).toBe('SESSION_CLOSED');
    expect(h.sent().map((m) => m.method)).toEqual(['live_view', 'close']);
    expect(h.session.state).toBe('closed');
  });

  it('close() before the socket opens sends nothing and closes the socket at once', async () => {
    const h = makeHarness();
    const started = track(h.session.start());
    await h.clock.flush();
    h.session.close();
    await h.clock.flush();
    expect(started.error.message).toBe('SESSION_CLOSED');
    expect(h.ws().sent).toEqual([]);
    expect(h.ws().closeCalls.length).toBe(1);
    h.ws().open();
    expect(h.ws().sent).toEqual([]);
  });

  it('start() after close() rejects SESSION_CLOSED without fetching a ticket', async () => {
    const h = makeHarness();
    h.session.close();
    const started = track(h.session.start());
    await h.clock.flush();
    expect(started.error.message).toBe('SESSION_CLOSED');
    expect(h.requests).toEqual([]);
  });

  it('a late onClose listener hears the reason at once; listener errors do not break others', async () => {
    const h = makeHarness();
    h.session.onClose(() => {
      throw new Error('listener');
    });
    const seen: string[] = [];
    h.session.onClose((r) => seen.push(r));
    await h.goLive();
    h.session.close();
    expect(seen).toEqual(['closed']);
    const late: string[] = [];
    h.session.onClose((r) => late.push(r));
    expect(late).toEqual(['closed']);
  });
});

describe('start failures', () => {
  it('a ticket failure rejects start with that error and closes as ticket-failed', async () => {
    const h = makeHarness();
    const err = new LoggedOutError();
    h.setTicket(() => Promise.reject(err));
    const started = track(h.session.start());
    await h.clock.flush();
    expect(started.error).toBe(err);
    expect(h.closes).toEqual(['ticket-failed']);
    expect(h.WS.instances.length).toBe(0);
  });

  it('a ticket response without a ticket rejects NO_TICKET', async () => {
    const h = makeHarness();
    h.setTicket(async () => ({}));
    const started = track(h.session.start());
    await h.clock.flush();
    expect(started.error.message).toBe('NO_TICKET');
    expect(h.closes).toEqual(['ticket-failed']);
  });

  it('a failed offer closes as offer-failed', async () => {
    const h = makeHarness();
    h.pc.createOffer = () => Promise.reject(new Error('no'));
    const started = track(h.session.start());
    await h.clock.flush();
    expect(started.error.message).toBe('OFFER_FAILED');
    expect(h.closes).toEqual(['offer-failed']);
    expect(h.requests).toEqual([]);
  });

  it('a rejected answer closes as answer-rejected', async () => {
    const h = makeHarness();
    h.pc.setRemoteDescription = () => Promise.reject(new Error('bad sdp'));
    const started = track(h.session.start());
    await h.clock.flush();
    h.ws().open();
    h.server('session_created');
    h.server('sdp', { sdp: ANSWER, type: 'answer' });
    await h.clock.flush();
    expect(started.error.message).toBe('ANSWER_REJECTED');
    expect(h.closes).toEqual(['answer-rejected']);
    expect(h.sent().map((m) => m.method)).toEqual(['live_view', 'close']);
  });

  it('no answer within the start window closes as start-timeout', async () => {
    const h = makeHarness();
    expect(START_TIMEOUT_MS).toBe(20_000);
    const started = track(h.session.start());
    await h.clock.flush();
    h.ws().open();
    h.server('session_created');
    await h.clock.advance(START_TIMEOUT_MS - 1);
    expect(started.done).toBe(false);
    await h.clock.advance(1);
    expect(started.error.message).toBe('START_TIMEOUT');
    expect(h.closes).toEqual(['start-timeout']);
  });

  it('a socket that drops before the answer rejects start', async () => {
    const h = makeHarness();
    const started = track(h.session.start());
    await h.clock.flush();
    h.ws().serverClose(1006);
    await h.clock.flush();
    expect(started.error.message).toBe('SOCKET_CLOSED');
    expect(h.closes).toEqual(['socket-closed']);
  });

  it('a socket constructor that throws closes as socket-error', async () => {
    const Throwing = function (url: string) {
      throw new SyntaxError("Failed to construct 'WebSocket': The URL '" + url + "' is invalid.");
    };
    const h2 = makeHarness({ WsImpl: Throwing });
    const started = track(h2.session.start());
    await h2.clock.flush();
    expect(started.error.message).toBe('SOCKET_FAILED');
    expect(h2.closes).toEqual(['socket-error']);
    expect(h2.logs.join('\n')).not.toContain(TICKET);
  });
});

describe("the camera says it couldn't connect (camera_connected is_ok:false)", () => {
  it('before the answer: start rejects CAMERA_FAILED and the session closes as camera-failed, close sent', async () => {
    const h = makeHarness();
    const started = track(h.session.start());
    await h.clock.flush();
    h.ws().open();
    h.server('session_created');
    h.server('notification', { is_ok: false, text: 'camera_connected' });
    await h.clock.flush();
    expect(started.error.message).toBe('CAMERA_FAILED');
    expect(h.closes).toEqual(['camera-failed']);
    expect(h.session.closeReason).toBe('camera-failed');
    expect(h.sent().map((m) => m.method)).toEqual(['live_view', 'close']);
  });

  it('once live: the session closes as camera-failed and pending rpcs reject', async () => {
    const h = makeHarness();
    await h.goLive();
    const r = track(h.session.rpc('PTZ.Get', {}));
    h.server('notification', { is_ok: false, text: 'camera_connected' });
    await h.clock.flush();
    expect(h.session.state).toBe('closed');
    expect(h.closes).toEqual(['camera-failed']);
    expect(r.error.message).toBe('SESSION_CLOSED');
  });

  it('is_ok:true (or absent) keeps the session up', async () => {
    const h = makeHarness();
    await h.goLive();
    h.server('notification', { is_ok: true, text: 'camera_connected' });
    h.server('notification', { text: 'camera_connected' });
    expect(h.session.state).toBe('live');
    expect(h.closes).toEqual([]);
  });
});

describe('logging', () => {
  it('never logs the ticket, session id, socket URL or SDP', async () => {
    const consoleCalls: string[] = [];
    for (const k of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, k).mockImplementation((...args: unknown[]) => {
        consoleCalls.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
      });
    }
    const h = makeHarness({ audio: true });
    await h.goLive();
    h.server('notification', { is_ok: true, text: 'camera_connected' });
    h.server('ping');
    const a = track(h.session.rpc('PTZ.Get', {}));
    h.reply(h.lastRpc().body.command.id, { panAngle: 1, tiltAngle: 2 });
    track(h.session.rpc('PTZ.Pan.Step', { direction: 'LEFT' }));
    await h.clock.advance(RPC_TIMEOUT_MS);
    h.server('rpc', { command: { message: { method: 'PTZ.Pan.Halted', params: { reason: 'LIMIT_REACHED' } } } });
    h.session.close();
    await h.clock.advance(CLOSE_LINGER_MS);
    expect(a.done).toBe(true);
    expect(h.logs.length).toBeGreaterThan(0);
    const all = h.logs.concat(consoleCalls).join('\n');
    for (const secret of [TICKET, encodeURIComponent(TICKET), SESSION_ID, 'ANSWER-s3cr3t', OFFER, 'wss://', 'token=']) {
      expect(all).not.toContain(secret);
    }
    const rpcSessionId = h.sent().filter((m) => m.method === 'rpc')[0].body.command.params.sessionId;
    expect(all).not.toContain(rpcSessionId);
    expect(all).not.toContain(h.sent()[0].dialog_id);
  });
});
