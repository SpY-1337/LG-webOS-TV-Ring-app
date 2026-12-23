import { describe, it, expect } from 'vitest';
import { createPtz, type PtzAxis, type PtzHaltReason } from '../../src/live/ptz';
import { RPC_TIMEOUT_MS } from '../../src/live/signalSession';
import { OTHER_CAM, SESSION_ID, makeHarness } from '../fakes/signalHarness';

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

async function live() {
  const h = makeHarness();
  await h.goLive();
  const ptz = createPtz(h.session);
  const rpcs = () => h.sent().filter((m) => m.method === 'rpc').map((m) => m.body.command);
  return { h, ptz, rpcs };
}

describe('get', () => {
  it('sends PTZ.Get and maps panAngle/tiltAngle', async () => {
    const { h, ptz, rpcs } = await live();
    const r = track(ptz.get());
    expect(rpcs().length).toBe(1);
    expect(rpcs()[0].method).toBe('PTZ.Get');
    expect(Object.keys(rpcs()[0].params).sort()).toEqual(['sessionId', 'timestamp', 'version']);
    h.reply(rpcs()[0].id, { panAngle: 12.5, tiltAngle: -3 });
    await h.clock.flush();
    expect(r.value).toEqual({ pan: 12.5, tilt: -3 });
  });

  it('rejects INVALID_POSITION on a malformed result', async () => {
    const { h, ptz, rpcs } = await live();
    for (const bad of [null, {}, { panAngle: 'x', tiltAngle: 1 }, { panAngle: 1, tiltAngle: NaN }]) {
      const r = track(ptz.get());
      const all = rpcs();
      h.reply(all[all.length - 1].id, bad);
      await h.clock.flush();
      expect(r.error.message).toBe('INVALID_POSITION');
    }
  });

  it('can read the position while a step is in flight', async () => {
    const { ptz, rpcs } = await live();
    track(ptz.step('pan', 'LEFT'));
    track(ptz.get());
    expect(rpcs().map((c) => c.method)).toEqual(['PTZ.Pan.Step', 'PTZ.Get']);
  });
});

describe('step', () => {
  it('maps each axis and direction to its Step command', async () => {
    const cases: Array<[PtzAxis, 'LEFT' | 'RIGHT' | 'UP' | 'DOWN', string]> = [
      ['pan', 'LEFT', 'PTZ.Pan.Step'],
      ['pan', 'RIGHT', 'PTZ.Pan.Step'],
      ['tilt', 'UP', 'PTZ.Tilt.Step'],
      ['tilt', 'DOWN', 'PTZ.Tilt.Step'],
    ];
    for (const [axis, dir, method] of cases) {
      const { h, ptz, rpcs } = await live();
      const r = track(ptz.step(axis, dir));
      expect(rpcs().length).toBe(1);
      expect(rpcs()[0].method).toBe(method);
      expect(rpcs()[0].params).toEqual({ timestamp: h.clock.now(), version: 1, sessionId: expect.any(String), direction: dir });
      expect(ptz.busy).toBe(true);
      h.reply(rpcs()[0].id, {});
      await h.clock.flush();
      expect(r.done).toBe(true);
      expect(r.error).toBeUndefined();
      expect(ptz.busy).toBe(false);
    }
  });

  it('rejects a direction that does not belong to the axis, sending nothing', async () => {
    const { ptz, rpcs } = await live();
    const a = track(ptz.step('pan', 'UP'));
    const b = track(ptz.step('tilt', 'LEFT'));
    const c = track(ptz.step('zoom' as any, 'LEFT'));
    await Promise.resolve();
    await Promise.resolve();
    expect(a.error.message).toBe('BAD_DIRECTION');
    expect(b.error.message).toBe('BAD_DIRECTION');
    expect(c.error.message).toBe('BAD_DIRECTION');
    expect(rpcs()).toEqual([]);
  });

  it('allows one step in flight: a second step rejects BUSY and is not sent or queued', async () => {
    const { h, ptz, rpcs } = await live();
    const first = track(ptz.step('pan', 'LEFT'));
    const second = track(ptz.step('pan', 'LEFT'));
    const third = track(ptz.step('tilt', 'UP'));
    await h.clock.flush();
    expect(second.error.message).toBe('BUSY');
    expect(third.error.message).toBe('BUSY');
    expect(rpcs().length).toBe(1);
    h.reply(rpcs()[0].id, {});
    await h.clock.flush();
    expect(first.done).toBe(true);
    expect(rpcs().length).toBe(1); // nothing was queued
    const next = track(ptz.step('tilt', 'UP'));
    expect(rpcs().length).toBe(2);
    h.reply(rpcs()[1].id, {});
    await h.clock.flush();
    expect(next.done && !next.error).toBe(true);
  });

  it('times out with RPC_TIMEOUT, is never retried, and frees the step', async () => {
    const { h, ptz, rpcs } = await live();
    const r = track(ptz.step('pan', 'RIGHT'));
    await h.clock.advance(RPC_TIMEOUT_MS);
    expect(r.error.message).toBe('RPC_TIMEOUT');
    h.server('pong');
    await h.clock.advance(4000);
    h.server('pong');
    expect(rpcs().length).toBe(1);
    expect(ptz.busy).toBe(false);
  });

  it('a late ack for a timed-out step never completes the next step (Review Focus 3)', async () => {
    const { h, ptz, rpcs } = await live();
    const first = track(ptz.step('pan', 'LEFT'));
    const firstId = rpcs()[0].id;
    await h.clock.advance(RPC_TIMEOUT_MS);
    expect(first.error.message).toBe('RPC_TIMEOUT');
    h.server('pong');
    const second = track(ptz.step('pan', 'RIGHT'));
    const secondId = rpcs()[1].id;
    h.reply(firstId, {});
    await h.clock.flush();
    expect(second.done).toBe(false);
    expect(ptz.busy).toBe(true);
    const third = track(ptz.step('pan', 'RIGHT'));
    await h.clock.flush();
    expect(third.error.message).toBe('BUSY');
    expect(rpcs().length).toBe(2);
    h.reply(secondId, {});
    await h.clock.flush();
    expect(second.done && !second.error).toBe(true);
  });

  it('a remote error rejects RPC_REMOTE_ERROR, without a retry', async () => {
    const { h, ptz, rpcs } = await live();
    const r = track(ptz.step('tilt', 'DOWN'));
    h.server('rpc', { command: { message: { id: rpcs()[0].id, error: { code: 1 } } } });
    await h.clock.flush();
    expect(r.error.message).toBe('RPC_REMOTE_ERROR');
    await h.clock.advance(3000);
    expect(rpcs().length).toBe(1);
    expect(ptz.busy).toBe(false);
  });

  it('the session closing mid-step rejects it, and later steps are refused without sending (Review Focus 2)', async () => {
    const { h, ptz, rpcs } = await live();
    const r = track(ptz.step('pan', 'LEFT'));
    h.ws().serverClose(1006);
    await h.clock.flush();
    expect(r.error.message).toBe('SESSION_CLOSED');
    expect(ptz.busy).toBe(false);
    const later = track(ptz.step('pan', 'LEFT'));
    const pos = track(ptz.get());
    await h.clock.flush();
    expect(later.error.message).toBe('SESSION_CLOSED');
    expect(pos.error.message).toBe('SESSION_CLOSED');
    expect(rpcs().length).toBe(1);
  });

  it('refuses to step before the session is live', async () => {
    const h = makeHarness();
    const ptz = createPtz(h.session);
    const r = track(ptz.step('pan', 'LEFT'));
    await h.clock.flush();
    expect(r.error.message).toBe('SESSION_NOT_READY');
    expect(ptz.busy).toBe(false);
  });
});

describe('onHalted', () => {
  it('reports Halted and Aborted per axis with their reasons', async () => {
    const { h, ptz } = await live();
    const seen: Array<[PtzAxis, PtzHaltReason, string]> = [];
    ptz.onHalted((axis, reason, kind) => seen.push([axis, reason, kind]));
    h.server('rpc', { command: { message: { jsonrpc: '2.0', method: 'PTZ.Pan.Halted', params: { reason: 'LIMIT_REACHED' } } } });
    h.server('rpc', { command: { jsonrpc: '2.0', method: 'PTZ.Tilt.Halted', params: { reason: 'LIMIT_REACHED' } } });
    h.server('rpc', { command: { message: { method: 'PTZ.Pan.Aborted', params: { reason: 'CALIBRATION_LOST' } } } });
    h.server('rpc', { command: { message: { method: 'PTZ.Tilt.Aborted', params: { reason: 'SOMETHING_NEW' } } } });
    h.server('rpc', { command: { message: { method: 'PTZ.Tilt.Halted' } } });
    expect(seen).toEqual([
      ['pan', 'LIMIT_REACHED', 'halted'],
      ['tilt', 'LIMIT_REACHED', 'halted'],
      ['pan', 'CALIBRATION_LOST', 'aborted'],
      ['tilt', 'OTHER', 'aborted'],
      ['tilt', 'OTHER', 'halted'],
    ]);
  });

  it('ignores other methods, another camera and another session', async () => {
    const { h, ptz } = await live();
    const seen: unknown[] = [];
    ptz.onHalted((...a) => seen.push(a));
    h.server('rpc', { command: { message: { method: 'PTZ.Pan.Moved', params: { reason: 'LIMIT_REACHED' } } } });
    h.server('rpc', { command: { message: { method: 'PTZ.Zoom.Halted', params: { reason: 'LIMIT_REACHED' } } } });
    h.server('rpc', { doorbot_id: OTHER_CAM, command: { message: { method: 'PTZ.Pan.Halted', params: { reason: 'LIMIT_REACHED' } } } });
    h.server('rpc', { session_id: SESSION_ID + 'x', command: { message: { method: 'PTZ.Pan.Halted', params: { reason: 'LIMIT_REACHED' } } } });
    expect(seen).toEqual([]);
  });

  it('a halt does not settle the step in flight; the ack does', async () => {
    const { h, ptz, rpcs } = await live();
    const r = track(ptz.step('pan', 'LEFT'));
    h.server('rpc', { command: { message: { method: 'PTZ.Pan.Halted', params: { reason: 'LIMIT_REACHED' } } } });
    await h.clock.flush();
    expect(r.done).toBe(false);
    h.reply(rpcs()[0].id, {});
    await h.clock.flush();
    expect(r.done).toBe(true);
  });

  it('stops calling after unsubscribe', async () => {
    const { h, ptz } = await live();
    const seen: unknown[] = [];
    const off = ptz.onHalted((...a) => seen.push(a));
    off();
    h.server('rpc', { command: { message: { method: 'PTZ.Pan.Halted', params: { reason: 'LIMIT_REACHED' } } } });
    expect(seen).toEqual([]);
  });
});
