// Fix round 6: the owner's real-light check. Back-to-back runs (a second run started while the
// bridge still reported the first run's bri 1 saved that as the lights' own brightness), a final
// fade-up that one bulb missed while the bridge's cache said it was back, and discovery that
// leaned on discovery.meethue.com only (HTTP 429). Runs against the safety simulator in
// ./sim/sim.cjs: every command each light really applied is checked (no fade under 1 s, nothing
// instant while bright, Ring blue or own colour only, group commands at least 1 s apart).
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { createRequire } from 'node:module';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { EventEmitter } from 'node:events';
import { CERT_PEM, KEY_PEM, TEST_BRIDGE_ID } from './fakeBridge';
import { FakeService } from './fakeService';
import { BREATHE_MS } from '../../src/hue/hueClient';

declare const Buffer: any;

const req = createRequire(import.meta.url);
const { makeSim, makeBridge, home } = req('./sim/sim.cjs');
const effect = req('../../services/ringtv-hue/effect.js');
const controller = req('../../services/ringtv-hue/controller.js');
const service = req('../../services/ringtv-hue/service.js');
const hue = req('../../services/ringtv-hue/hue.js');

const T0 = 1800000000000;
const BRIDGE = { ip: '10.0.0.2', id: '5e1b0d9e', key: 'KEY0123456', fingerprint: 'ff' };

/** Every GET /lights a runner made, with its time. */
function recording(api: any, sim: any, log: number[]) {
  return { ...api, get: (p: string) => { if (p === '/lights') log.push(sim.t); return api.get(p); } };
}

/** The time a group command matching `re` was last sent before `before`. */
function lastGroup(br: any, re: RegExp, before = Infinity) {
  let at = -1;
  br.log.forEach((l: string) => { const m = /^\[\w+\] @(\d+) GROUP /.exec(l); if (m && re.test(l) && Number(m[1]) < before) at = Number(m[1]); });
  return at;
}

/** The time of the first group command sent at or after `t`. */
function firstGroupAfter(br: any, t: number) {
  for (const l of br.log) { const m = /^\[\w+\] @(\d+) GROUP /.exec(l); if (m && Number(m[1]) >= t) return Number(m[1]); }
  return -1;
}

const DOORBELL = { tvId: 'tvA' };
const TEST = { tvId: 'tvA', claim: true };

/**
 * Run A through the service, then run B `gapMs` after A ended, while the bridge reports lights
 * `frozen` as they were at bri 1 (in A's last dim) for `staleMs` after A's end. `restart`: B goes
 * to a freshly started service (nothing in memory).
 */
async function backToBack(o: { a: any; b: any; gapMs?: number; restart?: boolean; frozen?: string[]; staleMs?: number; init?: any; afterA?: (br: any, sim: any) => void; fromAnswer?: boolean }) {
  const sim = makeSim();
  let freeze: { from: number; until: number; at: number } | null = null;
  const frozen = o.frozen || ['1', '3'];
  const br = makeBridge(sim, o.init || home(), {
    report: (id: string, t: number) => (freeze && frozen.indexOf(id) >= 0 && t >= freeze.from && t < freeze.until ? freeze.at : null),
  });
  const reads: number[] = [];
  const api = recording(br.api.for('TV', {}), sim, reads);
  const inject = { bridgeApi: () => api, now: () => sim.t, sleep: (ms: number) => sim.sleep(ms) };
  const sA = service.start(FakeService, inject);
  const sB = o.restart ? service.start(FakeService, inject) : sA;
  const out: any = { br, sim, reads };
  (async () => {
    if (!o.a.claim) await controller.claim(api, 'tvA'); // the feature is on: this TV holds the bridge
    out.a = await sA.call('breathe', { bridge: BRIDGE, groupIds: ['1'], ...o.a });
    out.aAnswered = sim.t;
    // A answers once its visible effect is over and goes on checking; B is asked after A has
    // really ended (or, with fromAnswer, right after A's answer: then it is held until A ends).
    if (!o.fromAnswer) await sA.whenIdle();
    out.aEnd = sim.t;
    // The bridge still reports A's dim for a while (as the real one did).
    // (Its own colour at bri 1: just after the own-colour scene, which since fix loop B comes after
    // each light's own dims.)
    const dimAt = lastGroup(br, /scene ringtv own /, sim.t) + 1200;
    freeze = { from: sim.t, until: sim.t + (o.staleMs === undefined ? 14000 : o.staleMs), at: dimAt };
    if (o.afterA) o.afterA(br, sim);
    await sim.sleep(o.gapMs === undefined ? 1000 : o.gapMs);
    out.bAsked = sim.t;
    out.readsBeforeB = reads.length;
    out.b = await sB.call('breathe', { bridge: BRIDGE, groupIds: ['1'], ...o.b });
    out.bTook = sim.t - out.bAsked;
  })();
  await sim.run();
  out.problems = br.problems.concat(br.endProblems());
  out.exceptions = br.exceptions;
  return out;
}

describe('fix 1: a run right after another never saves the effect\'s bri 1 as a light\'s own brightness', () => {
  for (const [name, a, b] of [['Test, then a doorbell', TEST, DOORBELL], ['a doorbell, then Test', DOORBELL, TEST]] as const) {
    it(`${name}: B waits out the 10 s cool-down, uses A's saved brightness, and every light ends as it was`, async () => {
      const r = await backToBack({ a, b });
      expect(r.a.result).toMatchObject({ ran: true });
      expect(r.b.result).toMatchObject({ ran: true });
      // B's first read of the lights is at least 10 s after A's end (the cool-down), not at once.
      const bReads = r.reads.slice(r.readsBeforeB);
      expect(bReads[0] - r.aEnd).toBeGreaterThanOrEqual(10000);
      // It read lights 1 and 3 at bri 1 (the bridge lagging) and used A's saved state for them.
      expect(r.b.result.remembered).toEqual(['1', '3']);
      expect(r.problems).toEqual([]);
      expect(r.exceptions).toEqual([]);
      const end = (id: string) => r.br.stateAt(id, r.sim.t + 1e6);
      expect([end('1').bri, end('2').bri, end('3').bri]).toEqual([254, 120, 200]);
    });
  }

  it('the same after the service restarted between A and B (the saved states are kept on the bridge)', async () => {
    for (const [a, b] of [[TEST, DOORBELL], [DOORBELL, TEST]]) {
      const r = await backToBack({ a, b, restart: true });
      expect(r.b.result).toMatchObject({ ran: true, remembered: ['1', '3'] });
      expect(r.problems).toEqual([]);
      expect(r.exceptions).toEqual([]);
      // B's first light command comes after the cool-down (counted from A's end, on the bridge clock).
      expect(firstGroupAfter(r.br, r.bAsked) - r.aEnd).toBeGreaterThanOrEqual(10000);
    }
  });

  it('nothing is remembered past 60 s: a light someone dims to bri 1 later is theirs', async () => {
    const r = await backToBack({ a: DOORBELL, b: DOORBELL, gapMs: 70000, staleMs: 0, afterA: (br: any, sim: any) => br.user(sim.t + 69000, '1', { bri: 1 }) });
    expect(r.b.result).toMatchObject({ ran: true, remembered: [] });
    expect(r.br.stateAt('1', r.sim.t + 1e6).bri).toBe(1);
    expect(r.problems).toEqual([]);
    expect(r.exceptions).toEqual([]);
  });

  it('a doorbell asked for during the cool-down is never dropped; one asked for during a run still is', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    const api = br.api.for('TV', {});
    const s = service.start(FakeService, { bridgeApi: () => api, now: () => sim.t, sleep: (ms: number) => sim.sleep(ms) });
    const got: any[] = [];
    (async () => {
      await controller.claim(api, 'tvA');
      const a = s.call('breathe', { bridge: BRIDGE, groupIds: ['1'], ...DOORBELL });
      await sim.sleep(3000);
      got.push(await s.call('breathe', { bridge: BRIDGE, groupIds: ['1'], ...DOORBELL })); // during A
      got.push(await a);
      await sim.sleep(2000);
      got.push(await s.call('breathe', { bridge: BRIDGE, groupIds: ['1'], ...DOORBELL })); // in the cool-down
    })();
    await sim.run();
    expect(got[0]).toEqual({ returnValue: true, ignored: true });
    expect(got[1].result).toMatchObject({ ran: true });
    expect(got[2].result).toMatchObject({ ran: true });
    expect(br.problems.concat(br.endProblems())).toEqual([]);
  });
});

describe('fix 1: what a run saved is kept on the bridge (for a restarted service), never in the way', () => {
  const deps = (sim: any, memory?: any) => ({ now: () => T0 + sim.t, sleep: (ms: number) => sim.sleep(ms), apiBase: '/api/KEY', memory });
  const savedRecs = (br: any) => Object.keys(br.scenes).filter((id) => /^ringtv saved /.test(br.scenes[id].name)).map((id) => ({ id, ...br.scenes[id] }));

  it('a run ends by leaving one "ringtv saved" record of every light (its own state), made once the net is gone', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    const memory: any = {};
    let res: any;
    effect.runBreathe(br.api.for('TV', {}), ['1'], deps(sim, memory)).then((x: any) => { res = x; });
    await sim.run(40000); // (the record goes at the end of the late check, see task 30)
    expect(res).toMatchObject({ ran: true, kept: false });
    const recs = savedRecs(br);
    expect(recs).toHaveLength(1);
    expect(recs[0]).toMatchObject({ type: 'LightScene', lights: ['1', '2', '3'], recycle: true });
    // "<end stamp> <nonce> <n>": read at least n tens of seconds before the end (here ~23 s: 3).
    const m = /^ringtv saved (\d+) [a-z0-9]{4} (\d)$/.exec(recs[0].name)!;
    expect(Number(m[1])).toBe(Math.floor((T0 + res.totalMs) / 1000));
    // The read time taken back from it is never later than the real one, and at most 10 s earlier.
    const readBack = (Number(m[1]) - Number(m[2]) * 10) * 1000;
    expect(readBack).toBeLessThanOrEqual(memory.saved['1'].at);
    expect(memory.saved['1'].at - readBack).toBeLessThan(11000);
    expect(recs[0].lightstates).toEqual({
      '1': { on: true, bri: 254, xy: [0.4573, 0.41] },
      '2': { on: true, bri: 120, ct: 367 },
      '3': { on: true, bri: 200, xy: [0.3227, 0.329] },
    });
    // In memory too: each light with the time it was really read (before the first command), and
    // the end time the cool-down counts from.
    expect(Object.keys(memory.saved).sort()).toEqual(['1', '2', '3']);
    expect(memory.saved['2']).toEqual({ state: expect.objectContaining({ bri: 120, colormode: 'ct', ct: 367 }), at: expect.any(Number) });
    expect(memory.saved['1'].at - T0).toBeLessThan(res.firstCommandMs);
    expect(memory.endAt).toBe(T0 + res.totalMs);
    // Made after the temporary group (which carries the net) was deleted.
    const groupGone = br.log.findIndex((l: string) => /DELETE \/groups\//.test(l));
    expect(groupGone).toBeGreaterThan(0);
    expect(Object.keys(br.schedules)).toEqual([]);
  });

  it('the next run replaces it; a record never makes a run or a clean-up wait or say busy; clean-up removes one over 60 s old', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    const out: any[] = [];
    (async () => {
      out.push(await effect.runBreathe(br.api.for('TV', {}), ['1'], deps(sim)));
      out.push(savedRecs(br).map((r) => r.id));
      await sim.sleep(20000);
      out.push(await effect.cleanStale(br.api.for('TV', {}), deps(sim)));
      out.push(await effect.runBreathe(br.api.for('TV', {}), ['1'], deps(sim)));
      out.push(savedRecs(br).map((r) => r.id));
      await sim.sleep(61000);
      out.push(await effect.cleanStale(br.api.for('TV', {}), deps(sim)));
      out.push(savedRecs(br).map((r) => r.id));
    })();
    await sim.run();
    expect(out[0]).toMatchObject({ ran: true });
    expect(out[1]).toHaveLength(1);
    expect(out[2]).toMatchObject({ live: false, deleted: 0, touched: false });
    expect(out[3]).toMatchObject({ ran: true });
    expect(out[4]).toHaveLength(1);
    expect(out[4]).not.toEqual(out[1]);
    expect(out[5]).toMatchObject({ live: false, touched: false });
    expect(out[6]).toEqual([]);
    expect(br.problems.concat(br.endProblems())).toEqual([]);
  });

  it('a light someone changed during a run is not remembered (its new state is theirs)', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    // (Bright: since fix loop B a third colour at bri <= 2 is taken for a fade reported half-way.)
    br.user(6000, '2', { ct: 250, bri: 100 });
    const memory: any = {};
    effect.runBreathe(br.api.for('TV', {}), ['1'], deps(sim, memory));
    await sim.run(40000);
    expect(Object.keys(memory.saved).sort()).toEqual(['1', '3']);
    expect(Object.keys(savedRecs(br)[0].lightstates).sort()).toEqual(['1', '3']);
  });

  it('fix loop B: a light read at bri 1 in another colour right after a run is a fade reported half-way (spec item 9): it takes the remembered state', async () => {
    // Before fix loop B this was a night light someone set, kept as theirs. Spec item 9: a light at
    // bri <= 2 in a colour neither Ring blue nor its own is the effect's, reported half-way (seen on
    // spot 8), and is put back; so a run right after another takes the state that run saved for it.
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    const memory: any = {};
    const got: any[] = [];
    (async () => {
      got.push(await effect.runBreathe(br.api.for('TV', {}), ['1'], deps(sim, memory)));
      br.user(sim.t + 500, '1', { xy: [0.561, 0.4042], bri: 1 });
      await sim.sleep(1000);
      got.push(await effect.runBreathe(br.api.for('TV', {}), ['1'], deps(sim, memory)));
    })();
    await sim.run();
    expect(got[1]).toMatchObject({ ran: true, remembered: ['1'] });
    expect(br.stateAt('1', sim.t + 1e6)).toMatchObject({ bri: 254, xy: [0.4573, 0.41] });
    // The only "problem" is the person's bri 1 not kept, which is the rule; every limit holds.
    expect(br.problems).toEqual([]);
    expect(br.exceptions).toEqual([]);
    expect(br.endProblems()).toEqual(["light 1: user's brightness 1 not kept (ended 254)"]);
  });
});

describe('fix round 7: each remembered light expires 60 s after it was really read (M1); the controller check first (M10)', () => {
  const withHall = () => {
    const h: any = home();
    h.lights['4'] = { on: true, bri: 200, colormode: 'xy', xy: [0.3227, 0.329], reachable: true };
    return h;
  };
  for (const viaRecord of [false, true]) {
    it(`a light carried from run to run is not remembered past 60 s from its read${viaRecord ? ' (the record after a restart)' : ' (memory)'}`, async () => {
      const sim = makeSim();
      const br = makeBridge(sim, withHall(), {});
      const memory: any = {};
      const dep = (mem: any) => ({ now: () => T0 + sim.t, sleep: (ms: number) => sim.sleep(ms), apiBase: '/api/KEY', memory: mem });
      const got: any[] = [];
      (async () => {
        got.push(await effect.runBreathe(br.api.for('TV', {}), ['1', '2'], dep(memory))); // reads light 4 at about 0.3 s
        await sim.sleep(25000 - sim.t);
        got.push(await effect.runBreathe(br.api.for('TV', {}), ['1'], dep(memory))); // light 4 not in it: carried
        got.push({ carried: memory.saved['4'] && memory.saved['4'].at - T0 });
        // Someone dims the hall light, same colour: after every late check of A and B is over (fix
        // loop B: within one, a light at bri 1 below its own brightness is put back, spec item 9).
        br.user(100000, '4', { bri: 1 });
        await sim.sleep(101000 - sim.t);
        got.push(await effect.runBreathe(br.api.for('TV', {}), ['1', '2'], dep(viaRecord ? undefined : memory)));
      })();
      await sim.run();
      expect(got[1]).toMatchObject({ ran: true });
      // Carried with its first read time (0.3 s), never B's: B ends at about 67 s, so it has expired
      // and is gone. (Since fix loop B, B cannot end under 60 s after that read: A ~29 s, the 10 s
      // cool-down, B ~28 s. An entry made younger by the carry would still be here.)
      expect(got[2].carried).toBeUndefined();
      expect(got[3]).toMatchObject({ ran: true });
      expect(got[3].remembered).not.toContain('4');
      expect(br.stateAt('4', sim.t + 1e6).bri).toBe(1);
      expect(br.problems.concat(br.endProblems())).toEqual([]);
    }, 30000);
  }

  it('a TV that is not the controller is turned away at once, not after the record\'s cool-down', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    const api = br.api.for('TV', {});
    const got: any = {};
    (async () => {
      await controller.claim(api, 'tvA');
      await effect.runBreathe(api, ['1'], { now: () => T0 + sim.t, sleep: (ms: number) => sim.sleep(ms), apiBase: '/api/KEY', tvId: 'tvA' });
      const asked = sim.t;
      got.r = await effect.runBreathe(api, ['1'], { now: () => T0 + sim.t, sleep: (ms: number) => sim.sleep(ms), apiBase: '/api/KEY', tvId: 'tvB' });
      got.took = sim.t - asked;
    })();
    await sim.run();
    expect(got.r).toMatchObject({ ignored: true, reason: 'not-controller' });
    expect(got.took).toBeLessThan(1000);
  });
});

describe('fix round 7: a ring after the lights look finished is not lost (M3)', () => {
  function setup() {
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    const reads: number[] = [];
    const api = recording(br.api.for('TV', {}), sim, reads);
    const s = service.start(FakeService, { bridgeApi: () => api, now: () => sim.t, sleep: (ms: number) => sim.sleep(ms) });
    const ding = () => s.call('breathe', { bridge: BRIDGE, groupIds: ['1'], ...DOORBELL });
    return { sim, br, api, s, ding, reads };
  }
  const groupTimes = (br: any) => br.log.map((l: string) => /^\[TV\] @(\d+) GROUP /.exec(l)).filter(Boolean).map((m: any) => Number(m[1]));

  it('the answer comes once the visible effect is over; the service is held up until the run really ends', async () => {
    const { sim, br, api, s, ding } = setup();
    const got: any = {};
    (async () => {
      await controller.claim(api, 'tvA');
      got.r = await ding();
      got.answeredAt = sim.t;
      got.activeThen = s.active;
      await s.whenIdle();
      got.endedAt = sim.t;
    })();
    await sim.run();
    expect(got.r.result).toMatchObject({ ran: true, lights: 3 });
    // After the last visible step: the room fade-up and (fix loop B) each light's own fade-up.
    const lastGroupStep = Math.max(...groupTimes(br));
    const ownUps = br.log.map((l: string) => /^\[TV\] @(\d+) LIGHT \d \{"bri":(254|120|200),/.exec(l)).filter(Boolean).map((m: any) => Number(m[1])).filter((t: number) => t > lastGroupStep && t < lastGroupStep + 5000);
    expect(ownUps.length).toBe(3);
    const last = Math.max(...ownUps);
    expect(got.answeredAt).toBeGreaterThanOrEqual(last);
    expect(got.answeredAt - last).toBeLessThan(1000);
    expect(got.activeThen).toBe(1); // still checking the lights
    expect(got.endedAt - got.answeredAt).toBeGreaterThan(7000); // the ~8 s read
    expect(br.problems.concat(br.endProblems())).toEqual([]);
  });

  it('a ding during the visible effect is ignored; one after it is held (one at most) and runs after the run ends and the cool-down', async () => {
    const { sim, br, api, ding } = setup();
    const got: any = {};
    (async () => {
      await controller.claim(api, 'tvA');
      const a = ding();
      await sim.sleep(5000);
      got.during = await ding(); // lights visibly breathing
      got.a = await a;
      got.aAnswered = sim.t;
      await sim.sleep(2000);
      const b = ding(); // lights look finished; the run is still checking
      await sim.sleep(500);
      got.third = await ding(); // one is already waiting
      got.b = await b;
    })();
    await sim.run();
    expect(got.during).toEqual({ returnValue: true, ignored: true });
    expect(got.third).toEqual({ returnValue: true, ignored: true });
    expect(got.a.result).toMatchObject({ ran: true });
    expect(got.b.result).toMatchObject({ ran: true });
    // Never two runs at once: B's first command comes after A's group is gone (A really ended),
    // and at least the cool-down after it.
    const aGone = br.log.findIndex((l: string) => /DELETE \/groups\//.test(l));
    const aEnd = Number(/@(\d+)/.exec(br.log[aGone])![1]);
    const bFirst = groupTimes(br).filter((t: number) => t > aEnd)[0];
    expect(bFirst - aEnd).toBeGreaterThanOrEqual(10000);
    expect(br.log.filter((l: string) => /group \d+ = ringtv tmp/.test(l))).toHaveLength(2);
    expect(br.problems.concat(br.endProblems())).toEqual([]);
    expect(br.exceptions).toEqual([]);
  });

  it('the owner\'s case end to end: Test pressed just after the doorbell\'s lights look finished, while the bridge still reports bri 1', async () => {
    const r = await backToBack({ a: DOORBELL, b: TEST, fromAnswer: true, gapMs: 1000 });
    expect(r.b.result).toMatchObject({ ran: true });
    expect(r.problems).toEqual([]);
    expect(r.exceptions).toEqual([]);
    const end = (id: string) => r.br.stateAt(id, r.sim.t + 1e6);
    expect([end('1').bri, end('2').bri, end('3').bri]).toEqual([254, 120, 200]);
  });
});

describe('fix round 8: held dings after a kept net (N3); Disconnect and release wait for the run (N4)', () => {
  function setup(opts: any = {}) {
    const sim = makeSim();
    const br = makeBridge(sim, home(), opts.bridge || {});
    const a0 = br.api.for('TV', {});
    const api = opts.wrap ? opts.wrap(a0, sim) : a0;
    const s = service.start(FakeService, { bridgeApi: () => api, now: () => sim.t, sleep: (ms: number) => sim.sleep(ms) });
    const call = (extra: any = {}) => s.call('breathe', { bridge: BRIDGE, groupIds: ['1'], ...DOORBELL, ...extra });
    return { sim, br, api, s, call };
  }
  const tmpGroups = (br: any) => br.log.filter((l: string) => /group \d+ = ringtv tmp/.test(l)).length;

  it('N3: a ding held while a run checks, when that run then keeps its net, is not answered "busy": it runs once the net and clean-up are done', async () => {
    // Every read of the lights fails from 21 to 41 s (after the visible effect; fix loop B: a read
    // failing right before a colour change stops it, and the run then ends sooner): run A cannot
    // confirm and keeps its net.
    const { sim, br, api, call, s } = setup({
      wrap: (a0: any, sim: any) => ({ ...a0, get: (p: string) => (p === '/lights' && sim.t > 21000 && sim.t < 41000 ? Promise.reject(Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' })) : a0.get(p)) }),
    });
    const got: any = {};
    (async () => {
      await controller.claim(api, 'tvA');
      got.a = await call();
      await sim.sleep(1500);
      got.b = await call(); // held
      got.bAt = sim.t;
      await s.whenIdle();
    })();
    await sim.run();
    expect(got.a.result).toMatchObject({ ran: true });
    expect(got.b.result).toMatchObject({ ran: true });
    // A's net put its lights back; then B ran, alone.
    expect(br.log.filter((l: string) => /^\[NET\] @\d+ schedule/.test(l))).toHaveLength(4);
    const netLast = Math.max(...br.log.filter((l: string) => /^\[NET\] @\d+ GROUP/.test(l)).map((l: string) => Number(/@(\d+)/.exec(l)![1])));
    const bFirst = br.log.map((l: string) => /^\[TV\] @(\d+) GROUP/.exec(l)).filter(Boolean).map((m: any) => Number(m[1])).filter((t: number) => t > netLast)[0];
    expect(bFirst).toBeGreaterThan(netLast);
    expect(tmpGroups(br)).toBe(2);
    expect(br.problems.concat(br.endProblems())).toEqual([]);
    expect(br.exceptions).toEqual([]);
  }, 60000);

  it('R3: Disconnect cancels a held ding already waiting behind a kept net', async () => {
    const { sim, br, api, call, s } = setup({
      wrap: (a0: any, sim: any) => ({ ...a0, get: (p: string) => (p === '/lights' && sim.t > 21000 && sim.t < 41000 ? Promise.reject(Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' })) : a0.get(p)) }),
    });
    const got: any = {};
    (async () => {
      await controller.claim(api, 'tvA');
      got.a = await call();
      const held = call();
      await sim.sleep(1500);
      await sim.sleep(45000 - sim.t); // A has ended (kept its net); the held ding waits for it
      got.waitingRuns = tmpGroups(br);
      got.f = await s.call('forget', { bridge: BRIDGE });
      got.held = await held;
      await s.whenIdle();
    })();
    await sim.run();
    expect(got.a.result).toMatchObject({ ran: true });
    expect(got.waitingRuns).toBe(1);
    expect(got.held).toMatchObject({ returnValue: true, ignored: true, reason: 'disconnected' });
    expect(tmpGroups(br)).toBe(1); // it never ran
    expect(br.problems.concat(br.endProblems())).toEqual([]);
  }, 60000);

  it('N4: Disconnect while a run is still checking: that run writes no saved record (in memory or on the bridge)', async () => {
    const { sim, br, api, s, call } = setup();
    const got: any = {};
    (async () => {
      await controller.claim(api, 'tvA');
      got.a = await call(); // the visible effect is over; the run checks for ~8 s more
      got.f = await s.call('forget', { bridge: BRIDGE });
      await s.whenIdle();
    })();
    await sim.run();
    expect(got.a.result).toMatchObject({ ran: true });
    expect(got.f).toMatchObject({ returnValue: true });
    expect(Object.keys(br.scenes).filter((id) => /^ringtv/.test(br.scenes[id].name))).toEqual([]);
    expect(br.problems.concat(br.endProblems())).toEqual([]);
  });

  it('N4: a held ding for a bridge being disconnected is dropped', async () => {
    const { sim, api, s, call } = setup();
    const got: any = {};
    (async () => {
      await controller.claim(api, 'tvA');
      got.a = await call();
      const held = call();
      await sim.sleep(500);
      await s.call('forget', { bridge: BRIDGE });
      got.held = await held;
      await s.whenIdle();
    })();
    await sim.run();
    expect(got.held).toMatchObject({ returnValue: true, ignored: true, reason: 'disconnected' });
  });

  it('N4: Test with the feature off lets go of the claim only once its run has fully ended; claiming again meanwhile keeps it', async () => {
    for (const reclaim of [false, true]) {
      const { sim, br, s, call } = setup();
      const got: any = {};
      const claims = () => Object.keys(br.sensors).filter((id) => br.sensors[id].name === 'ringtv controller').length;
      (async () => {
        got.a = await call({ claim: true }); // Test: claims for this run
        got.answeredAt = sim.t;
        const rel = s.call('release', { bridge: BRIDGE, tvId: 'tvA' }); // the app, at the answer
        await sim.sleep(1000);
        got.claimsDuring = claims();
        if (reclaim) await s.call('claim', { bridge: BRIDGE, tvId: 'tvA' }); // the feature turned on
        got.rel = await rel;
        got.relAt = sim.t;
        got.claimsAfter = claims();
      })();
      const ends: number[] = [];
      s.whenIdle().then(() => ends.push(sim.t));
      await sim.run();
      expect(got.a.result).toMatchObject({ ran: true });
      expect(got.claimsDuring).toBe(1);
      expect(got.relAt - got.answeredAt).toBeGreaterThan(5000); // not at the answer: at the run's end
      if (reclaim) {
        expect(got.rel).toMatchObject({ returnValue: true, status: 'kept' });
        expect(got.claimsAfter).toBe(1);
      } else {
        expect(got.rel).toMatchObject({ returnValue: true, status: 'released' });
        expect(got.claimsAfter).toBe(0);
      }
    }
  });
});

describe('fix 2: the final restore does not depend on one broadcast or one early read', () => {
  /** Light 1 misses only the run's last "scene ringtv up" recall (the 4th: up, breathe, breathe, final). */
  const dropFinalUp = () => {
    let ups = 0;
    return (id: string, _t: number, who: string, what: any) => {
      if (who !== 'TV' || typeof what !== 'string' || !/^scene ringtv up /.test(what)) return false;
      if (id === '1') ups++;
      return id === '1' && ups === 4;
    };
  };
  /**
   * Light 1's own fade-up (fix loop B: after the room's, every light also gets its own) is answered
   * OK but lost: its first light command raising it. With the room's lost too, it is left at bri 1
   * and only the checks put it back (what these tests are about).
   */
  const dropOwnUp = () => {
    let lost = false;
    return (id: string, _t: number, who: string, body: any) => {
      if (lost || who !== 'TV' || id !== '1' || typeof body.bri !== 'number' || body.bri <= 2 || body.xy || body.ct !== undefined) return false;
      lost = true;
      return true;
    };
  };
  const missFinalUp = () => ({ loseGroup: dropFinalUp(), loseUni: dropOwnUp() });
  /** The last of the lights' own fade-ups that follow the room's at `finalUp` (the run's last command). */
  const lastOwnUp = (br: any, finalUp: number) => Math.max(finalUp, ...br.log.map((l: string) => /^\[TV\] @(\d+) LIGHT \d+ \{"bri":(\d+),"transitiontime":10\}/.exec(l)).filter((m: any) => m && Number(m[2]) > 2 && Number(m[1]) > finalUp && Number(m[1]) < finalUp + 3000).map((m: any) => Number(m[1])));
  /** Exactly one "missed it" line, and it is light 1 right after the last up recall. */
  const missedOnlyFinalUp = (br: any) => {
    const missed = br.log.map((l: string, i: number) => (/missed it/.test(l) ? i : -1)).filter((i: number) => i >= 0);
    const lastUp = br.log.reduce((m: number, l: string, i: number) => (/^\[TV\] @\d+ GROUP \d+ scene ringtv up /.test(l) ? i : m), -1);
    return missed.length === 1 && missed[0] > lastUp && /light 1 missed it/.test(br.log[missed[0]]) && br.log.slice(lastUp + 1, missed[0]).every((l: string) => /missed it/.test(l) || !/GROUP|LIGHT/.test(l));
  };
  const deps = (sim: any) => ({ now: () => T0 + sim.t, sleep: (ms: number) => sim.sleep(ms), apiBase: '/api/KEY' });

  for (const lag of [0, 5000]) {
    it(`one light misses the final fade-up while the bridge says it is back for 5 s${lag ? ', and every read lags 5 s' : ''}: the ~8 s read catches it and a light command fixes only that light`, async () => {
      const sim = makeSim();
      const br = makeBridge(sim, home(), {
        phantomMs: 5000,
        report: lag ? (_id: string, t: number) => (t > lag ? t - lag : 0) : undefined,
        ...missFinalUp(),
      });
      let res: any;
      effect.runBreathe(br.api.for('TV', {}), ['1'], deps(sim)).then((x: any) => { res = x; });
      await sim.run();
      expect(res).toMatchObject({ ran: true, kept: false });
      if (lag) {
        // Closure (N5-2): with every read 5 s late, the read right before the own colour still
        // shows the lights on their way down (bri > 2), so they take no colour then (a colour only
        // at bri 1, by a read). The in-run fix puts them back light by light once a read shows them
        // dim: no limit broken, every light back, the net gone.
        expect(res.notDim.length).toBeGreaterThan(0);
        expect(res.fixes).toBeGreaterThan(0);
        expect(br.problems).toEqual([]);
        expect(br.exceptions).toEqual([]);
        expect(br.endProblems()).toEqual([]);
        expect(Object.keys(br.schedules)).toEqual([]);
        return;
      }
      expect(missedOnlyFinalUp(br)).toBe(true);
      const finalUp = lastGroup(br, /scene ringtv up/);
      // A light command (not a broadcast) puts light 1 back after the final fade-up (and after each
      // light's own fade-up, light 1's lost); lights 2 and 3 (already back) get nothing, even when
      // the first read was stale for all of them (M4).
      const after = br.log.filter((l: string) => { const m = /^\[TV\] @(\d+) LIGHT (\d+) /.exec(l); return m && Number(m[1]) > lastOwnUp(br, finalUp); });
      expect(after.length).toBeGreaterThanOrEqual(1);
      expect(after.every((l: string) => /LIGHT 1 \{"bri":254,"transitiontime":10\}/.test(l))).toBe(true);
      expect(br.problems).toEqual([]);
      expect(br.exceptions).toEqual([]);
      expect(br.endProblems()).toEqual([]);
      expect(Object.keys(br.schedules)).toEqual([]);
    });
  }

  it('without lag, the first (~2 s) read is fooled and only the ~8 s read sees it', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), { phantomMs: 5000, ...missFinalUp() });
    const reads: number[] = [];
    let res: any;
    effect.runBreathe(recording(br.api.for('TV', {}), sim, reads), ['1'], deps(sim)).then((x: any) => { res = x; });
    await sim.run();
    expect(missedOnlyFinalUp(br)).toBe(true);
    // The reads count from the run's last command: since fix loop B, the last light's own fade-up.
    const finalUp = lastOwnUp(br, lastGroup(br, /scene ringtv up/));
    const after = reads.filter((t) => t > finalUp).map((t) => t - finalUp);
    expect(after[0]).toBeGreaterThanOrEqual(2000);
    expect(after[0]).toBeLessThan(3000);
    expect(after[1]).toBeGreaterThanOrEqual(7900); // 8 s after the command was sent (it reached the bridge 40 ms later)
    expect(after[1]).toBeLessThan(9000);
    const fix = br.log.find((l: string) => /^\[TV\] @\d+ LIGHT 1 \{"bri":254/.test(l) && !/LOST/.test(l));
    expect(Number(/@(\d+)/.exec(fix)![1]) - finalUp).toBeGreaterThan(8000);
    // Fixed while the net is still armed (fix round 7, I1); the net goes only after the re-read.
    expect(res).toMatchObject({ fixes: 1, lateFixes: 0, kept: false });
    const netGone = br.log.find((l: string) => /DELETE \/groups\//.test(l));
    expect(Number(/@(\d+)/.exec(netGone)![1])).toBeGreaterThan(Number(/@(\d+)/.exec(fix)![1]) + 8000);
    expect(br.endProblems()).toEqual([]);
  });

  it('the TV switching off at any moment from 17 to 25 s still ends with every light at its own state (net armed until the check is done)', async () => {
    const out: any[] = [];
    for (let dieAt = 17000; dieAt <= 25000; dieAt += 250) {
      const sim = makeSim();
      const br = makeBridge(sim, home(), { phantomMs: 5000, ...missFinalUp() });
      let dead = false;
      sim.at(dieAt, () => { dead = true; });
      const api = br.api.for('TV', { dead: () => dead });
      effect.runBreathe(api, ['1'], { now: () => T0 + sim.t, sleep: (ms: number) => (dead ? new Promise(() => {}) : sim.sleep(ms).then(() => (dead ? new Promise(() => {}) : undefined))), apiBase: '/api/KEY' });
      await sim.run();
      const p = br.problems.concat(br.endProblems());
      if (p.length || br.exceptions.length) out.push({ dieAt, p: p.slice(0, 2), e: br.exceptions.slice(0, 1) });
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 60000);

  it('sweep: light 1 misses the final up (cache says applied 2–6 s) and the TV stops at last command + 1–14 s: always ends right (net or fix)', async () => {
    const out: any[] = [];
    for (const phantomMs of [2000, 4000, 6000]) {
      for (let k = 1; k <= 14; k++) {
        const sim = makeSim();
        const br = makeBridge(sim, home(), { phantomMs, ...missFinalUp() });
        let dead = false;
        // The last command of a normal run is the final up at about 14.84 s.
        sim.at(14840 + k * 1000, () => { dead = true; });
        const api = br.api.for('TV', { dead: () => dead });
        effect.runBreathe(api, ['1'], { now: () => T0 + sim.t, sleep: (ms: number) => (dead ? new Promise(() => {}) : sim.sleep(ms).then(() => (dead ? new Promise(() => {}) : undefined))), apiBase: '/api/KEY' });
        await sim.run();
        const p = br.problems.concat(br.endProblems());
        if (p.length || br.exceptions.length) out.push({ phantomMs, k, p: p.slice(0, 2), e: br.exceptions.slice(0, 1) });
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 60000);

  /** The bridge's answers slow down by `extra` ms each from `after` on (after the net is sized). */
  const slowsDown = (api: any, sim: any, extra: number, after: number) => {
    const slow = (f: any) => async (...a: any[]) => { if (sim.t > after) await sim.sleep(extra); return f(...a); };
    return { get: slow(api.get), put: slow(api.put), post: slow(api.post), del: slow(api.del) };
  };

  it('a bridge that slows down after the net was sized: a fix made under the net whose re-read no longer fits; the net goes (not left to fire), the check finishes light by light', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), { ...missFinalUp() });
    let res: any;
    effect.runBreathe(slowsDown(br.api.for('TV', {}), sim, 400, 3000), ['1'], deps(sim)).then((x: any) => { res = x; });
    await sim.run();
    expect(res).toMatchObject({ ran: true, kept: false, fixes: 1, checkedWithoutNet: true });
    expect(br.log.filter((l: string) => /^\[NET\]/.test(l))).toEqual([]);
    expect(br.problems.concat(br.endProblems())).toEqual([]);
  }, 60000);

  it('N1: when the full ~8 s read no longer fits, a read as late as still fits under the net (never the last word); the full one once the net has gone', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), { phantomMs: 5000, ...missFinalUp() });
    let res: any;
    effect.runBreathe(slowsDown(br.api.for('TV', {}), sim, 300, 3000), ['1'], deps(sim)).then((x: any) => { res = x; });
    await sim.run();
    // The short read under the net caught light 1 and fixed it there; the full read came after.
    expect(res).toMatchObject({ ran: true, kept: false, shortRead: true, fixes: 1, checkedWithoutNet: true });
    expect(br.log.filter((l: string) => /^\[NET\]/.test(l))).toEqual([]);
    expect(br.problems.concat(br.endProblems())).toEqual([]);
    expect(br.exceptions).toEqual([]);
  }, 60000);

  it('N1: 19 and 25 lights at 200–400 ms a request: the whole check fits under the net, and a TV switched off at any 0.5 s ends with every light right', async () => {
    const many = (n: number) => {
      const lights: any = {};
      const ids: string[] = [];
      for (let i = 1; i <= n; i++) {
        ids.push(String(i));
        lights[String(i)] = i % 3 === 0
          ? { on: true, bri: 60 + i * 7, colormode: 'ct', ct: 300 + i, xy: [0.45, 0.41], reachable: true }
          : { on: true, bri: 254 - i * 5, colormode: 'xy', xy: [0.3 + i * 0.005, 0.33], reachable: true };
      }
      return { groups: { '1': { name: 'Living', type: 'Room', lights: ids } }, lights };
    };
    const one = async (n: number, lat: number, dieAt: number) => {
      const sim = makeSim();
      const br = makeBridge(sim, many(n), { phantomMs: 5000, ...missFinalUp() });
      let dead = false;
      if (dieAt) sim.at(dieAt, () => { dead = true; });
      let res: any;
      effect.runBreathe(br.api.for('TV', { latency: lat, dead: () => dead }), ['1'], { now: () => T0 + sim.t, sleep: (ms: number) => (dead ? new Promise(() => {}) : sim.sleep(ms).then(() => (dead ? new Promise(() => {}) : undefined))), apiBase: '/api/KEY' }).then((x: any) => { res = x; });
      await sim.run();
      return { res, br, p: br.problems.concat(br.endProblems()) };
    };
    const out: any[] = [];
    let runs = 0;
    for (const n of [19, 25]) {
      for (const lat of [200, 250, 300, 400]) {
        const whole = await one(n, lat, 0);
        // Undisturbed: light 1 fixed under the net, the net gone only after it was read back.
        if (whole.p.length || whole.res.kept || whole.res.checkedWithoutNet || whole.res.fixes !== 1) out.push({ n, lat, whole: whole.res, p: whole.p.slice(0, 1) });
        for (let dieAt = 500; dieAt <= whole.res.totalMs + 2000; dieAt += 500) {
          runs++;
          const r = await one(n, lat, dieAt);
          if (r.p.length || r.br.exceptions.length) out.push({ n, lat, dieAt, p: r.p.slice(0, 2) });
        }
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
    expect(runs).toBeGreaterThan(700);
  }, 300000);

  it('N2: a colour fix cut off by the deadline after its dims keeps the net, which puts the light back (whenever the TV goes off)', async () => {
    // Light 1 misses the own-colour scene and loses its own-colour unicast: it comes up Ring blue.
    // Its colour fix starts at the ~8 s read; the answer to its second dim hangs for 18 s, so the
    // deadline passes before the colour.
    const setup = (dieAt: number) => {
      const sim = makeSim();
      let lostUni = false;
      const br = makeBridge(sim, home(), {
        loseGroup: (id: string, _t: number, who: string, what: any) => who === 'TV' && id === '1' && typeof what === 'string' && /^scene ringtv own /.test(what),
        loseUni: (id: string, _t: number, _w: string, body: any) => {
          if (id !== '1' || lostUni || !body.xy || body.xy[0] !== 0.4573) return false;
          lostUni = true;
          return true;
        },
      });
      let dead = false;
      if (dieAt) sim.at(dieAt, () => { dead = true; });
      const a0 = br.api.for('TV', { dead: () => dead });
      let dims = 0;
      let blueSeen = false;
      const api = {
        ...a0,
        get: async (p: string) => { const r = await a0.get(p); if (p === '/lights' && r['1'] && r['1'].state.bri > 2 && Math.abs(r['1'].state.xy[0] - 0.1578) < 0.01) blueSeen = true; return r; },
        put: async (p: string, b: any) => { if (blueSeen && p === '/lights/1/state' && b.bri === 1 && ++dims === 2) await sim.sleep(18000); return a0.put(p, b); },
      };
      let res: any;
      effect.runBreathe(api, ['1'], { now: () => T0 + sim.t, sleep: (ms: number) => (dead ? new Promise(() => {}) : sim.sleep(ms).then(() => (dead ? new Promise(() => {}) : undefined))), apiBase: '/api/KEY' }).then((x: any) => { res = x; });
      return { sim, br, get res() { return res; } };
    };
    const s0 = setup(0);
    await s0.sim.run();
    expect(s0.res).toMatchObject({ ran: true, kept: true, fixError: 'DEADLINE' });
    expect(s0.res.checkedWithoutNet).toBeUndefined();
    expect(s0.br.log.filter((l: string) => /^\[NET\] @\d+ schedule/.test(l))).toHaveLength(4);
    expect(s0.br.problems.concat(s0.br.endProblems())).toEqual([]);
    const out: any[] = [];
    for (let dieAt = 22000; dieAt <= 44000; dieAt += 1000) {
      const s = setup(dieAt);
      await s.sim.run();
      const p = s.br.problems.concat(s.br.endProblems());
      if (p.length) out.push({ dieAt, p: p.slice(0, 2) });
    }
    expect(out).toEqual([]);
  }, 60000);

  it('R1/R2: a long run declares its lifetime and is never renamed: another TV\'s clean-up never takes it for dead while it lives; if it dies, a later clean-up finds all its items', async () => {
    const many = (n: number) => {
      const lights: any = {};
      const ids: string[] = [];
      for (let i = 1; i <= n; i++) { ids.push(String(i)); lights[String(i)] = { on: true, bri: 254 - i * 5, colormode: 'xy', xy: [0.3 + i * 0.005, 0.33], reachable: true }; }
      return { groups: { '1': { name: 'Living', type: 'Room', lights: ids } }, lights };
    };
    // Alive (light 1 misses the final up, so the run checks and fixes it): another TV starts its
    // service (clean-up) at any moment past the old one-minute mark while the run still goes on.
    for (const lat of [400, 500]) {
      for (let at = 61000; at <= 73000; at += 2000) {
        const sim = makeSim();
        const br = makeBridge(sim, many(25), { phantomMs: 5000, ...missFinalUp() });
        const groupNames: string[] = [];
        const a0 = br.api.for('TV', { latency: lat });
        const A = { ...a0, put: (p: string, b: any) => { if (/^\/groups\/\w+$/.test(p) && b && b.name) groupNames.push(b.name); return a0.put(p, b); } };
        let a: any; let c: any;
        effect.runBreathe(A, ['1'], deps(sim)).then((x: any) => { a = x; });
        (async () => { await sim.sleep(at); c = await effect.cleanStale(br.api.for('TV2', {}), deps(sim)); })();
        await sim.run();
        expect(groupNames).toEqual([]); // never renamed
        expect(a).toMatchObject({ ran: true, kept: false });
        expect(a.lifeS).toBeGreaterThan(a.totalMs / 1000);
        // Until the run itself starts removing its items (group first), the clean-up sees it live and
        // touches nothing; never a light or group command from it at all.
        const gone = br.log.map((l: string) => /^\[TV\] @(\d+) DELETE \/groups\//.exec(l)).filter(Boolean).map((m: any) => Number(m[1]))[0];
        if (at < gone - 1000) {
          expect({ lat, at, c }).toMatchObject({ lat, at, c: { live: true, touched: false } });
          expect(br.log.filter((l: string) => /^\[TV2\] @\d+ DELETE/.test(l))).toEqual([]);
        }
        expect(br.log.filter((l: string) => /^\[TV2\] @\d+ (LIGHT|GROUP)/.test(l))).toEqual([]);
        expect(br.problems.concat(br.endProblems())).toEqual([]);
      }
    }
    // Dead at 50 s: the net puts the lights back; a later ding's clean-up removes every item.
    {
      const sim = makeSim();
      const br = makeBridge(sim, many(25), {});
      let dead = false;
      sim.at(50000, () => { dead = true; });
      effect.runBreathe(br.api.for('TV', { latency: 400, dead: () => dead }), ['1'], { now: () => T0 + sim.t, sleep: (ms: number) => (dead ? new Promise(() => {}) : sim.sleep(ms).then(() => (dead ? new Promise(() => {}) : undefined))), apiBase: '/api/KEY' });
      let r: any;
      (async () => { await sim.sleep(200000); r = await effect.runBreathe(br.api.for('TV2', {}), ['1'], deps(sim)); })();
      await sim.run();
      expect(r).toMatchObject({ ignored: true, reason: 'restored' });
      expect(Object.keys(br.groups).filter((id) => /^ringtv/.test(br.groups[id].name))).toEqual([]);
      expect(Object.keys(br.scenes).filter((id) => /^ringtv/.test(br.scenes[id].name) && !/^ringtv saved /.test(br.scenes[id].name))).toEqual([]);
      expect(Object.keys(br.schedules)).toEqual([]);
      expect(br.problems.concat(br.endProblems())).toEqual([]);
    }
  }, 120000);

  it('R1/R2: items are live until their declared lifetime, stale after it; an absurd lifetime digit is capped at 3 min', async () => {
    const S = 1800000000; // the bridge clock at sim time 0, in seconds
    const leftover = (stampS: number, digit: string) => {
      const h: any = home();
      h.groups['3'] = { name: 'ringtv tmp ' + stampS + ' dead' + digit, type: 'LightGroup', lights: ['1', '2', '3'] };
      h.scenes = {
        su: { name: 'ringtv up ' + stampS + ' dead', type: 'GroupScene', group: '3', lightstates: { '1': { bri: 254, transitiontime: 10 }, '2': { bri: 120, transitiontime: 10 }, '3': { bri: 200, transitiontime: 10 } } },
        so: { name: 'ringtv own ' + stampS + ' dead', type: 'GroupScene', group: '3', lightstates: { '1': { xy: [0.4573, 0.41], transitiontime: 10 }, '2': { ct: 367, transitiontime: 10 }, '3': { xy: [0.3227, 0.329], transitiontime: 10 } } },
      };
      return h;
    };
    const clean = async (stampS: number, digit: string) => {
      const sim = makeSim();
      const br = makeBridge(sim, leftover(stampS, digit), {});
      let c: any;
      effect.cleanStale(br.api.for('TV2', {}), deps(sim)).then((x: any) => { c = x; });
      await sim.run();
      return { c, left: Object.keys(br.groups).filter((id) => /^ringtv/.test(br.groups[id].name)).length };
    };
    expect(effect.lifeS(0)).toBe(60);
    expect(effect.lifeS(2)).toBe(100);
    expect(effect.lifeS(9)).toBe(180); // capped
    // Declared 100 s: live at 90 s, stale (cleaned) at 101 s.
    expect(await clean(S - 90, ' 2')).toMatchObject({ c: { live: true }, left: 1 });
    expect(await clean(S - 101, ' 2')).toMatchObject({ c: { live: false }, left: 0 });
    // No digit (an older build, or a short run): one minute, as before.
    expect(await clean(S - 55, '')).toMatchObject({ c: { live: true } });
    expect(await clean(S - 61, '')).toMatchObject({ c: { live: false }, left: 0 });
    // A digit of 9 (corrupted): never more than 3 min.
    expect(await clean(S - 170, ' 9')).toMatchObject({ c: { live: true } });
    expect(await clean(S - 181, ' 9')).toMatchObject({ c: { live: false }, left: 0 });
    // A stamp far in the future (a broken clock) is never live.
    expect(await clean(S + 400, ' 6')).toMatchObject({ c: { live: false }, left: 0 });
  });

  it('R1 backstop: our group (and so the net) gone from under the run before the ~8 s check: the lights still get the light-by-light check', async () => {
    // Light 1 misses the final up (the cache says applied); at 18 s someone renames our group, and
    // at 20 s a person changes light 2: excluding it finds the group not ours (GROUP_TAKEN).
    const sim = makeSim();
    const br = makeBridge(sim, home(), { phantomMs: 5000, ...missFinalUp() });
    sim.at(18000, () => { Object.keys(br.groups).forEach((id) => { if (/^ringtv tmp/.test(br.groups[id].name)) br.groups[id].name = 'Somebody else'; }); });
    br.user(20000, '2', { ct: 250 });
    let res: any;
    effect.runBreathe(br.api.for('TV', {}), ['1'], deps(sim)).then((x: any) => { res = x; });
    await sim.run();
    expect(res.fixError).toBe('GROUP_TAKEN');
    expect(res).toMatchObject({ kept: false, checkedWithoutNet: true });
    expect(res.lateFixes).toBeGreaterThanOrEqual(1);
    expect(Object.keys(br.schedules)).toEqual([]);
    expect(br.problems.concat(br.endProblems())).toEqual([]);
  });

  it('V1: the pace comes from the small GET /config: a slow GET /scenes does not move the net; the net never lands past the longest lifetime', async () => {
    const many = (n: number) => {
      const lights: any = {};
      const ids: string[] = [];
      for (let i = 1; i <= n; i++) { ids.push(String(i)); lights[String(i)] = { on: true, bri: 254 - i * 5, colormode: 'xy', xy: [0.3 + i * 0.005, 0.33], reachable: true }; }
      return { groups: { '1': { name: 'Living', type: 'Room', lights: ids } }, lights };
    };
    const run = async (slowScenesMs: number) => {
      const sim = makeSim();
      const br = makeBridge(sim, many(19), {});
      const a0 = br.api.for('TV', { latency: 300 });
      const A = { ...a0, get: async (p: string) => { if (p === '/scenes' && slowScenesMs) await sim.sleep(slowScenesMs); return a0.get(p); } };
      let res: any;
      effect.runBreathe(A, ['1'], deps(sim)).then((x: any) => { res = x; });
      await sim.run();
      return { res, p: br.problems.concat(br.endProblems()) };
    };
    const steady = await run(0);
    const slow = await run(1800);
    // 19 lights at 300 ms: about 64 s before fix loop B; since then the run also sends 4 rounds of
    // single-light commands (opening dims, final dims, own colour, fade-up), several at a time: 69 s.
    expect(steady.res.netDelayS).toBeGreaterThan(60);
    expect(steady.res.netDelayS).toBeLessThanOrEqual(90); // spec item 8: about 90 s accepted
    expect(slow.res.netDelayS).toBe(steady.res.netDelayS);
    expect(slow.res.lifeS).toBe(steady.res.lifeS);
    expect(slow.p).toEqual([]);
    // However slow the bridge looks, the net's first timer stays inside the longest lifetime.
    expect(effect.netDelayS(200, 2000)).toBe(160);
    expect(effect.lifeS(6) - effect.netDelayS(200, 2000)).toBeGreaterThanOrEqual(20);
    for (const n of [1, 5, 19, 25, 50, 200]) {
      for (const rtt of [20, 300, 700, 2000]) {
        const netS = effect.netDelayS(n, rtt);
        expect({ n, rtt, ok: netS >= 40 && netS <= 160 }).toEqual({ n, rtt, ok: true });
      }
    }
  });

  it('V2: another TV\'s clean-up never acts on any item of a live run, also while the run removes its own items (the group goes last)', async () => {
    const many = (n: number) => {
      const lights: any = {};
      const ids: string[] = [];
      for (let i = 1; i <= n; i++) { ids.push(String(i)); lights[String(i)] = { on: true, bri: 254 - i * 5, colormode: 'xy', xy: [0.3 + i * 0.005, 0.33], reachable: true }; }
      return { groups: { '1': { name: 'Living', type: 'Room', lights: ids } }, lights };
    };
    const out: any[] = [];
    // 25 lights at 400 and 500 ms, and one bridge that slows down after the net was sized (the
    // check then finishes without the net, after a long removal).
    // (Fix loop B: the run sends 4 rounds of single-light commands, so 500 ms more per request now
    // overruns the net's deadline mid-effect: kept as a safety case, where the net puts the lights
    // back; 200 ms takes the net-free path after a long removal.)
    for (const v of [{ lat: 400, slow: 0 }, { lat: 500, slow: 0 }, { lat: 300, slow: 200 }, { lat: 300, slow: 500, net: true }]) {
      const probe = async (at: number) => {
        const sim = makeSim();
        const br = makeBridge(sim, many(25), { phantomMs: 5000, ...missFinalUp() });
        const a0 = br.api.for('TV', { latency: v.lat });
        const A = v.slow ? slowsDown(a0, sim, v.slow, 3000) : a0;
        let res: any; let c: any;
        effect.runBreathe(A, ['1'], deps(sim)).then((x: any) => { res = x; });
        if (at) (async () => { await sim.sleep(at); c = await effect.cleanStale(br.api.for('TV2', {}), deps(sim)); })();
        await sim.run();
        return { res, c, br };
      };
      const whole = await probe(0);
      const order = whole.br.log.filter((l: string) => /^\[TV\] @\d+ DELETE/.test(l)).map((l: string) => /DELETE \/(\w+)\//.exec(l)![1]);
      if (v.net) {
        // Cut by the net's deadline: the items are kept and the net puts the lights back.
        expect({ v, kept: whole.res.kept, netFired: whole.br.log.filter((l: string) => /^\[NET\] @\d+ schedule/.test(l)).length }).toEqual({ v, kept: true, netFired: 4 });
        expect(whole.br.problems.concat(whole.br.endProblems())).toEqual([]);
      } else {
        expect({ v, last: order[order.length - 1], kept: whole.res.kept }).toEqual({ v, last: 'groups', kept: false }); // the group goes last
      }
      for (let at = 50000; at <= whole.res.totalMs + 2000; at += 1000) {
        const r = await probe(at);
        const tv2 = r.br.log.filter((l: string) => /^\[TV2\] @\d+ (LIGHT|GROUP|DELETE)/.test(l));
        const p = r.br.problems.concat(r.br.endProblems());
        if (tv2.length || (r.c && r.c.touched) || p.length) out.push({ v, at, tv2: tv2.slice(0, 2), c: r.c, p: p.slice(0, 1) });
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 300000);

  it('V3: the clean-up lock is never renamed: a long restore (over 20 s) with a lost answer finishes, and nothing is left', async () => {
    const many = (n: number) => {
      const lights: any = {};
      const ids: string[] = [];
      for (let i = 1; i <= n; i++) { ids.push(String(i)); lights[String(i)] = { on: true, bri: 254 - i * 5, colormode: 'xy', xy: [0.3 + i * 0.005, 0.33], reachable: true }; }
      return { groups: { '1': { name: 'Living', type: 'Room', lights: ids } }, lights };
    };
    for (const lostAt of [3, 20, 40]) {
      const sim = makeSim();
      // A run dies at 6 s (lights Ring blue) and its net never reaches the lights.
      const br = makeBridge(sim, many(12), { loseGroup: (_id: string, _t: number, who: string) => who === 'NET' });
      let dead = false;
      sim.at(6000, () => { dead = true; });
      effect.runBreathe(br.api.for('TVA', { dead: () => dead }), ['1'], { now: () => T0 + sim.t, sleep: (ms: number) => (dead ? new Promise(() => {}) : sim.sleep(ms).then(() => (dead ? new Promise(() => {}) : undefined))), apiBase: '/api/KEY' });
      // The clean-up's bridge answers slowly; one light command's answer is lost (applied), and so
      // would any rename of a group be.
      let lights = 0;
      const groupPuts: string[] = [];
      const a0 = br.api.for('TVC', { latency: 200, fault: (c: any) => (c.method === 'PUT' && (/^\/groups\/\w+$/.test(c.path) || (/^\/lights\//.test(c.path) && ++lights === lostAt)) ? 'timeout-applied' : undefined) });
      const C = { ...a0, put: (p: string, b: any) => { if (/^\/groups\/\w+$/.test(p)) groupPuts.push(p); return a0.put(p, b); } };
      let c: any; let took = 0;
      (async () => { await sim.sleep(120000); const t0 = sim.t; c = await effect.cleanStale(C, deps(sim)); took = sim.t - t0; })();
      await sim.run();
      expect({ lostAt, took: took > 20000 }).toEqual({ lostAt, took: true });
      expect(groupPuts).toEqual([]);
      expect(c).toMatchObject({ touched: true, unconfirmed: false, live: false });
      expect(Object.keys(br.groups).filter((id) => /^ringtv/.test(br.groups[id].name))).toEqual([]);
      expect(br.problems.concat(br.endProblems())).toEqual([]);
    }
  }, 60000);

  it('W1: a light left bright Ring blue and a removal cut short after 1, 2 or 3 deletes: only dims are left, never an own-colour timer on a bright light', async () => {
    for (const cutAfter of [1, 2, 3]) {
      const sim = makeSim();
      let finalUp = Infinity;
      let ups = 0;
      const br = makeBridge(sim, home(), {
        // Light 1 misses the own-colour scene and loses its own-colour unicast (so it comes up
        // bright Ring blue), and for a minute after the final up every command of its own is lost too.
        loseGroup: (id: string, t: number, who: string, what: any) => {
          if (who !== 'TV' || id !== '1' || typeof what !== 'string') return false;
          if (/^scene ringtv up /.test(what) && ++ups === 4) { finalUp = t; return false; }
          return /^scene ringtv own /.test(what);
        },
        loseUni: (id: string, t: number, _w: string, body: any) => id === '1' && t < finalUp + 60000 && (!!(body && body.xy && body.xy[0] === 0.4573) || t > finalUp),
      });
      // The bridge slows down after the net is sized: the run ends on the out-of-time path, and the
      // TV switches off right after the cutAfter-th net timer is deleted.
      let dead = false;
      let dels = 0;
      let firstDel = -1;
      const a0 = br.api.for('TV', { dead: () => dead });
      // (300 ms: round 4's fixes read the lights before each round; at 400 ms this fix no longer fits
      // before the net, and the run keeps its items instead: no removal to cut short.)
      const slow = (f: any) => async (...a: any[]) => { if (sim.t > 3000) await sim.sleep(300); return f(...a); };
      const api = {
        get: slow(a0.get), put: slow(a0.put), post: slow(a0.post),
        del: slow(async (p: string) => { const r = await a0.del(p); if (/^\/schedules\//.test(p)) { if (firstDel < 0) firstDel = sim.t; if (++dels === cutAfter) dead = true; } return r; }),
      };
      effect.runBreathe(api, ['1'], { now: () => T0 + sim.t, sleep: (ms: number) => (dead ? new Promise(() => {}) : sim.sleep(ms).then(() => (dead ? new Promise(() => {}) : undefined))), apiBase: '/api/KEY' });
      // A later ding's clean-up (long after the run's lifetime) puts everything back.
      (async () => { await sim.sleep(300000); await effect.runBreathe(br.api.for('TV2', {}), ['1'], deps(sim)); })();
      await sim.run();
      // The removal began while light 1 was still bright Ring blue (not confirmed back). (Closure,
      // N5-2: the fix sends a colour only after a read at bri <= 2, so a bright light 1 takes none;
      // the run then cannot confirm and may keep its net instead: no removal to cut short. Either
      // way the checks below hold.)
      if (firstDel >= 0) {
        const at = br.stateAt('1', firstDel);
        expect({ cutAfter, bright: at.bri > 2, blue: at.xy[0] === 0.1578 }).toEqual({ cutAfter, bright: true, blue: true });
      }
      // No colour change ever reached a bright light (the "colour fade while bright" exception).
      expect({ cutAfter, exceptions: br.exceptions }).toEqual({ cutAfter, exceptions: [] });
      // An own-colour timer that fires at all finds light 1 dim (its dims fire first).
      const ownAt = br.log.map((l: string) => /^\[NET\] @(\d+) GROUP \d+ scene ringtv own/.exec(l)).filter(Boolean).map((m: any) => Number(m[1]));
      expect({ cutAfter, brightAtOwn: ownAt.filter((t: number) => br.stateAt('1', t - 1).bri > 2) }).toEqual({ cutAfter, brightAtOwn: [] });
      expect({ cutAfter, p: br.problems.concat(br.endProblems()) }).toEqual({ cutAfter, p: [] });
    }
  }, 60000);

  it('W2: a removal that stalls past the net\'s first timer (a dim fires mid-removal): the light-by-light check runs anyway', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    const a0 = br.api.for('TV', {});
    let stalled = false;
    // During the removal, the first read-back of a net timer hangs until just after the net's
    // first timer (a dim) has fired on the whole group.
    // (Until the net has fired, rather than a fixed 19.5 s: since fix loop B the run, and so its net,
    // is a few seconds later.)
    const api = { ...a0, get: async (p: string) => { if (!stalled && /^\/schedules\/\w+$/.test(p) && sim.t > 15000) { stalled = true; while (!br.log.some((l: string) => /^\[NET\] @\d+ GROUP/.test(l))) await sim.sleep(250); await sim.sleep(500); } return a0.get(p); } };
    let res: any;
    effect.runBreathe(api, ['1'], deps(sim)).then((x: any) => { res = x; });
    await sim.run();
    expect(br.log.filter((l: string) => /^\[NET\] @\d+ GROUP \d+ \{"bri":1/.test(l)).length).toBeGreaterThanOrEqual(1);
    expect(res).toMatchObject({ ran: true, kept: false, removedLate: true, checkedWithoutNet: true });
    expect(res.lateFixes).toBeGreaterThanOrEqual(1);
    expect(br.problems.concat(br.endProblems())).toEqual([]);
  }, 60000);

  it('a later read that finds leftovers withdraws the early "all back": if the lights then cannot be read, the net stays and puts them back', async () => {
    // Light 1 misses the final up (the cache says applied), its light-by-light fix is answered but
    // lost, and from then on every read of the lights fails.
    // (Fix loop B: its own fade-up after the room's is lost too; the fix is its second raise.)
    const sim = makeSim();
    let lost = 0;
    const br = makeBridge(sim, home(), {
      phantomMs: 5000,
      ...missFinalUp(),
      loseUni: (id: string, _t: number, _w: string, body: any) => id === '1' && body.bri === 254 && ++lost <= 2,
    });
    let fixedAt = Infinity;
    let raises = 0;
    const api0 = br.api.for('TV', {});
    const api = { ...api0, put: (p: string, b: any) => { if (p === '/lights/1/state' && b.bri === 254 && ++raises === 2) fixedAt = Math.min(fixedAt, sim.t); return api0.put(p, b); },
      get: (p: string) => (p === '/lights' && sim.t > fixedAt ? Promise.reject(Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' })) : api0.get(p)) };
    let res: any;
    effect.runBreathe(api, ['1'], deps(sim)).then((x: any) => { res = x; });
    await sim.run();
    expect(res).toMatchObject({ ran: true, kept: true, fixes: 1 });
    expect(br.log.filter((l: string) => /^\[NET\] @\d+ schedule/.test(l))).toHaveLength(4);
    expect(br.problems.concat(br.endProblems())).toEqual([]);
  }, 60000);

  it('a first read that is not all back yet (a report 1.5 s late, mid-fade) is read again at ~8 s, not left to the net', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), { report: (id: string, t: number) => (id === '1' && t > 14000 ? t - 1500 : null) });
    let res: any;
    effect.runBreathe(br.api.for('TV', {}), ['1'], { now: () => T0 + sim.t, sleep: (ms: number) => sim.sleep(ms), apiBase: '/api/KEY' }).then((x: any) => { res = x; });
    await sim.run();
    expect(res).toMatchObject({ ran: true, kept: false, fixes: 0, mismatches: 0 });
    expect(br.log.filter((l: string) => /^\[NET\]/.test(l))).toEqual([]);
    expect(br.problems.concat(br.endProblems())).toEqual([]);
  });
});

describe('fix 1 + 2: safety sweep in the simulator (0 limit violations)', () => {
  it('back-to-back runs, B 0–15 s after A, any lights reading stale, with or without a restart', async () => {
    const out: any[] = [];
    let slowest = 0;
    for (const gapMs of [0, 500, 1000, 3000, 6000, 9500, 12000, 15000]) {
      for (const frozen of [['1'], ['1', '3'], ['1', '2', '3']]) {
        for (const restart of [false, true]) {
          for (const staleMs of [5000, 14000, 25000]) {
            const r = await backToBack({ a: DOORBELL, b: TEST, gapMs, frozen, restart, staleMs });
            slowest = Math.max(slowest, r.bTook);
            if (r.problems.length || r.exceptions.length || !r.b.result || !r.b.result.ran) out.push({ gapMs, frozen, restart, staleMs, p: r.problems.slice(0, 2), e: r.exceptions.slice(0, 1), b: r.b });
          }
        }
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
    // The app keeps the call (and the keep-alive) open long enough, with room to spare.
    expect(slowest).toBeLessThan(BREATHE_MS / 2);
  }, 120000);

  it('one light misses any one group command, and the bridge cache says it applied it for 2–6 s', async () => {
    const out: any[] = [];
    for (const phantomMs of [2000, 4000, 5000, 6000]) {
      for (let g = 1; g <= 12; g++) {
        for (const lag of [0, 3000]) {
          const sim = makeSim();
          let n = 0;
          const br = makeBridge(sim, home(), {
            phantomMs,
            report: lag ? (_id: string, t: number) => Math.max(0, t - lag) : undefined,
            loseGroup: (id: string, _t: number, who: string) => id === '1' && who === 'TV' && ++n === g,
          });
          effect.runBreathe(br.api.for('TV', {}), ['1'], { now: () => T0 + sim.t, sleep: (ms: number) => sim.sleep(ms), apiBase: '/api/KEY' });
          await sim.run();
          const p = br.problems.concat(br.endProblems());
          if (p.length || br.exceptions.length) out.push({ phantomMs, g, lag, p: p.slice(0, 2), e: br.exceptions.slice(0, 1) });
        }
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 120000);
});

describe('fix 3: the Hue Bridge is found on the local network first (SSDP), the cloud only if not', () => {
  const dgram = req('node:dgram');
  const https = req('node:https');
  /** Fix loop B: the mDNS search runs in the same window; here it never sends a real packet. */
  const noMdns = { createSocket: () => { throw new Error('no mDNS in this test'); } };

  /** A local SSDP responder (stands in for the multicast group); `answer` builds its replies. */
  async function ssdpStub(answer: (msg: string) => string[]) {
    const seen: string[] = [];
    const sock = dgram.createSocket('udp4');
    sock.on('message', (m: any, rinfo: any) => {
      seen.push(m.toString());
      answer(m.toString()).forEach((text) => sock.send(Buffer.from(text), rinfo.port, rinfo.address));
    });
    await new Promise<void>((r) => sock.bind(0, '127.0.0.1', () => r()));
    return { port: sock.address().port, seen, close: () => sock.close() };
  }

  /** A local stand-in for discovery.meethue.com. */
  async function cloudStub(status: number, body: unknown) {
    const hits: string[] = [];
    const server = https.createServer({ key: KEY_PEM, cert: CERT_PEM }, (q: any, res: any) => {
      hits.push(q.url);
      res.statusCode = status;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    return { url: 'https://127.0.0.1:' + server.address().port + '/', hits, close: () => new Promise<void>((r) => server.close(() => r())) };
  }

  const reply = (id: string) => [
    'HTTP/1.1 200 OK',
    'HOST: 239.255.255.250:1900',
    'EXT:',
    'CACHE-CONTROL: max-age=100',
    'LOCATION: http://192.168.99.20:80/description.xml',
    'SERVER: Hue/1.0 UPnP/1.0 IpBridge/1.60.0',
    'hue-bridgeid: ' + id,
    'ST: upnp:rootdevice',
    'USN: uuid:2f402f80-da50-11e1-9b23-' + id.toLowerCase().slice(-12) + '::upnp:rootdevice',
    '', '',
  ].join('\r\n');

  it('a bridge answering the M-SEARCH with hue-bridgeid is found (id upper case, its address), and the cloud is not asked', async () => {
    const ssdp = await ssdpStub(() => [reply('ecb5fafffe0a1b2c'), reply('ECB5FAFFFE0A1B2C'), 'HTTP/1.1 200 OK\r\nST: upnp:rootdevice\r\nSERVER: a printer\r\n\r\n']);
    const cloud = await cloudStub(200, [{ id: 'other', internalipaddress: '10.9.9.9' }]);
    try {
      const list = await hue.discover({ mdnsDgram: noMdns, ssdpAddress: '127.0.0.1', ssdpPort: ssdp.port, ssdpMs: 400, url: cloud.url, ca: CERT_PEM, servername: TEST_BRIDGE_ID });
      expect(list).toEqual([{ id: 'ECB5FAFFFE0A1B2C', ip: '127.0.0.1' }]);
      expect(cloud.hits).toEqual([]);
      expect(ssdp.seen[0]).toMatch(/^M-SEARCH \* HTTP\/1\.1\r\n/);
      expect(ssdp.seen[0]).toMatch(/\r\nMAN: "ssdp:discover"\r\n/);
      expect(ssdp.seen[0]).toMatch(/\r\nST: (ssdp:all|upnp:rootdevice)\r\n/);
    } finally {
      ssdp.close();
      await cloud.close();
    }
  });

  it('no SSDP answer: the cloud is asked', async () => {
    const ssdp = await ssdpStub(() => []);
    const cloud = await cloudStub(200, [{ id: 'ECB5FAFFFE0A1B2C', internalipaddress: '192.168.99.20' }]);
    try {
      const list = await hue.discover({ mdnsDgram: noMdns, ssdpAddress: '127.0.0.1', ssdpPort: ssdp.port, ssdpMs: 300, url: cloud.url, ca: CERT_PEM, servername: TEST_BRIDGE_ID });
      expect(list).toEqual([{ id: 'ecb5fafffe0a1b2c', ip: '192.168.99.20' }]);
      expect(cloud.hits).toHaveLength(1);
    } finally {
      ssdp.close();
      await cloud.close();
    }
  });

  it('no SSDP answer and the cloud answers 429: DISCOVERY_FAILED (Settings then asks for the IP address)', async () => {
    const ssdp = await ssdpStub(() => []);
    const cloud = await cloudStub(429, { error: 'rate limited' });
    try {
      const e = await hue.discover({ mdnsDgram: noMdns, ssdpAddress: '127.0.0.1', ssdpPort: ssdp.port, ssdpMs: 300, url: cloud.url, ca: CERT_PEM, servername: TEST_BRIDGE_ID }).then(() => null, (x: any) => x);
      expect(e.code).toBe('DISCOVERY_FAILED');
      // Through the service: the app gets the code, and HueSettings shows the manual IP entry
      // (tests/screens/hueSettings.test.tsx, "when no bridge is found, the IP address can be typed in").
      const s = service.start(FakeService, { discover: () => hue.discover({ mdnsDgram: noMdns, ssdpAddress: '127.0.0.1', ssdpPort: ssdp.port, ssdpMs: 300, url: cloud.url, ca: CERT_PEM, servername: TEST_BRIDGE_ID }) });
      expect(await s.call('discover', {})).toMatchObject({ returnValue: false, errorCode: 'DISCOVERY_FAILED' });
    } finally {
      ssdp.close();
      await cloud.close();
    }
  });

  it('a socket error, a refused multicast or a dgram that throws counts as none found (no crash), then the cloud', async () => {
    const cloud = await cloudStub(200, [{ id: 'ECB5FAFFFE0A1B2C', internalipaddress: '192.168.99.20' }]);
    try {
      const fakes = [
        // 'error' event on send (multicast refused, EPERM / ENETUNREACH)
        { createSocket: () => { const s: any = new EventEmitter(); s.send = () => setTimeout(() => s.emit('error', Object.assign(new Error('send EPERM'), { code: 'EPERM' })), 5); s.close = () => {}; s.bind = (_p: any, cb: any) => { if (cb) setTimeout(cb, 0); }; s.setMulticastTTL = () => { throw new Error('EBADF'); }; return s; } },
        // send throws synchronously, close throws too
        { createSocket: () => { const s: any = new EventEmitter(); s.send = () => { throw new Error('ERR_SOCKET_BAD_PORT'); }; s.close = () => { throw new Error('ERR_SOCKET_DGRAM_NOT_RUNNING'); }; s.bind = (_p: any, cb: any) => { if (cb) setTimeout(cb, 0); }; return s; } },
        // createSocket throws
        { createSocket: () => { throw new Error('ENOSYS'); } },
      ];
      for (const fake of fakes) {
        const list = await hue.discover({ dgram: fake, ssdpMs: 200, url: cloud.url, ca: CERT_PEM, servername: TEST_BRIDGE_ID });
        expect(list).toEqual([{ id: 'ecb5fafffe0a1b2c', ip: '192.168.99.20' }]);
      }
      expect(cloud.hits).toHaveLength(3);
    } finally {
      await cloud.close();
    }
  });

  /** A fake dgram socket: `onSend(n, cb)` decides what each send does (n = 1, 2). */
  const fakeDgram = (onSend: (n: number, cb: (e?: Error) => void, s: any) => void) => ({
    createSocket: () => {
      const s: any = new EventEmitter();
      let n = 0;
      s.bind = (_p: any, cb: any) => { if (cb) setTimeout(cb, 0); };
      s.setMulticastTTL = () => {};
      s.send = (_b: any, _o: any, _l: any, _port: any, _host: any, cb: any) => { n++; onSend(n, cb, s); };
      s.close = () => {};
      return s;
    },
  });
  const hueReply = (id: string) => Buffer.from('HTTP/1.1 200 OK\r\nST: upnp:rootdevice\r\nhue-bridgeid: ' + id + '\r\n\r\n');

  it('fix round 7 (M6): one failed send is not the end; the other still finds the bridge', async () => {
    const cloud = await cloudStub(200, [{ id: 'other', internalipaddress: '10.9.9.9' }]);
    try {
      const firstFails = fakeDgram((n, cb, s) => {
        if (n === 1) setTimeout(() => cb(Object.assign(new Error('send ENOBUFS'), { code: 'ENOBUFS' })), 5);
        else setTimeout(() => { cb(); s.emit('message', hueReply('001788FFFE6B1C2D'), { address: '192.168.99.61', port: 1900 }); }, 5);
      });
      expect(await hue.discover({ dgram: firstFails, ssdpMs: 2000, url: cloud.url, ca: CERT_PEM, servername: TEST_BRIDGE_ID })).toEqual([{ id: '001788FFFE6B1C2D', ip: '192.168.99.61' }]);
      const secondFails = fakeDgram((n, cb, s) => {
        if (n === 1) setTimeout(() => { cb(); s.emit('message', hueReply('001788FFFE6B1C2D'), { address: '192.168.99.61', port: 1900 }); }, 5);
        else setTimeout(() => cb(Object.assign(new Error('send ENOBUFS'), { code: 'ENOBUFS' })), 5);
      });
      expect(await hue.discover({ dgram: secondFails, ssdpMs: 2000, url: cloud.url, ca: CERT_PEM, servername: TEST_BRIDGE_ID })).toEqual([{ id: '001788FFFE6B1C2D', ip: '192.168.99.61' }]);
      // Both fail to go out: none found, so the cloud.
      const bothFail = fakeDgram((_n, cb) => setTimeout(() => cb(new Error('send EPERM')), 5));
      expect(await hue.discover({ dgram: bothFail, ssdpMs: 2000, url: cloud.url, ca: CERT_PEM, servername: TEST_BRIDGE_ID })).toEqual([{ id: 'other', ip: '10.9.9.9' }]);
      expect(cloud.hits).toHaveLength(1);
    } finally {
      await cloud.close();
    }
  });

  it('fix round 7 (M6): answers about 500 ms after the first bridge is heard, not after the full 3 s', async () => {
    const ssdp = await ssdpStub(() => [reply('ECB5FAFFFE0A1B2C')]);
    try {
      const t0 = Date.now();
      const list = await hue.discover({ mdnsDgram: noMdns, ssdpAddress: '127.0.0.1', ssdpPort: ssdp.port, url: 'https://127.0.0.1:1/', ca: CERT_PEM, servername: TEST_BRIDGE_ID });
      const took = Date.now() - t0;
      expect(list).toEqual([{ id: 'ECB5FAFFFE0A1B2C', ip: '127.0.0.1' }]);
      expect(took).toBeGreaterThanOrEqual(400);
      expect(took).toBeLessThan(hue.SSDP_MS - 1000);
    } finally {
      ssdp.close();
    }
  });
});

describe('fix round 7 (M5): Disconnect removes our records from the bridge', () => {
  it('forgetRecords deletes the saved-state and parked records (by exact name) and nothing else', async () => {
    const h: any = home();
    h.scenes = {
      A: { name: 'ringtv saved 1800000000 abcd 2', type: 'LightScene', lights: ['1'], lightstates: { '1': { on: true, bri: 254, xy: [0.4573, 0.41] } } },
      B: { name: 'ringtv parked 1799999000 efgh', type: 'LightScene', lights: ['2'], lightstates: { '2': { on: true, bri: 120, ct: 367 } } },
      C: { name: 'Relax', type: 'GroupScene', group: '1', lightstates: {} },
      D: { name: 'ringtv up 1800000000 abcd', type: 'GroupScene', group: '1', lightstates: {} },
    };
    const sim = makeSim();
    const br = makeBridge(sim, h, {});
    let r: any;
    effect.forgetRecords(br.api.for('TV', {})).then((x: any) => { r = x; });
    await sim.run();
    expect(r).toEqual({ deleted: 2, failed: false });
    expect(Object.keys(br.scenes).sort()).toEqual(['C', 'D']);
  });

  it('the service method answers, and forgets this bridge\'s memory; an unreachable bridge is an error the app ignores', async () => {
    const forget = vi.fn(() => Promise.resolve({ deleted: 3, failed: false }));
    const memories: any[] = [];
    const runBreathe = (_api: any, _ids: any, deps: any) => { memories.push(JSON.stringify(deps.memory)); deps.memory.saved = { '1': {} }; return Promise.resolve({ ran: true }); };
    const s = service.start(FakeService, { bridgeApi: () => ({}), forget, runBreathe, cleanStale: () => Promise.resolve({}) });
    await s.call('breathe', { bridge: BRIDGE, groupIds: ['1'], ...DOORBELL });
    expect(await s.call('forget', { bridge: BRIDGE })).toEqual({ returnValue: true, deleted: 3 });
    await s.call('breathe', { bridge: BRIDGE, groupIds: ['1'], ...DOORBELL });
    expect(memories).toEqual(['{}', '{}']); // what the first run left was forgotten
    expect(await s.call('forget', {})).toMatchObject({ returnValue: false, errorCode: 'NO_BRIDGE' });
    const s2 = service.start(FakeService, { bridgeApi: () => ({}), forget: () => Promise.reject(Object.assign(new Error('bridge unreachable K9SECRET-KEY'), { code: 'UNREACHABLE' })) });
    const r = await s2.call('forget', { bridge: { ...BRIDGE, key: 'K9SECRET-KEY' } });
    expect(r).toMatchObject({ returnValue: false, errorCode: 'UNREACHABLE' });
    expect(JSON.stringify(r)).not.toContain('K9SECRET-KEY');
  });
});
