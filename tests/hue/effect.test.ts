// The doorbell-lights effect (service side): which lights take part, the exact plan, what gets
// fixed, the bridge-clock lock, the safety net and clean-up. The adversarial sweeps (faults, lost
// and late reports, people, two TVs, a dying TV) are in attack.test.ts.
import { requireService } from './fakeBridge';
import { colourKey, fakeHue, light, makeScheduler } from './fakeHueApi';
import { allProblems, BLUE } from './safety';

const effect = requireService('effect.js');
const STAMP = 1800000000; // the fake bridge's clock at virtual time 0, in seconds

function home() {
  return {
    groups: {
      '81': { name: 'Living room', type: 'Room', lights: ['1', '2', '3', '4', '6', '7', '20'] },
      '200': { name: 'TV area', type: 'Entertainment', lights: ['2', '4', '5'], stream: { active: false } },
      '300': { name: 'Sync area', type: 'Entertainment', lights: ['6'], stream: { active: true } },
      '12': { name: 'Kitchen', type: 'Zone', lights: ['8'] },
    },
    lights: {
      '1': light({ bri: 200, xy: [0.4, 0.4] }),
      '2': light({ bri: 120, colormode: 'ct', ct: 367, xy: [0.44, 0.40], hue: 48681, sat: 228 }),
      '3': light({ on: false, bri: 254 }),
      '4': light({ bri: 8, colormode: 'hs', hue: 9000, sat: 120 }),
      '5': light({ bri: 254, xy: [0.3527, 0.3302] }),
      '6': light({ bri: 100 }),
      '7': { name: 'White', type: 'Dimmable light', state: { on: true, bri: 90, reachable: true } },
      '8': light({ bri: 60 }),
      '20': light({ reachable: false }),
    },
  };
}

const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));
/** Temporary items left on the bridge (the last run's "ringtv saved" record is meant to stay a while). */
const ours = (f: ReturnType<typeof fakeHue>) => ({
  groups: Object.keys(f.groups).filter((id) => /^ringtv /.test(f.groups[id].name)),
  scenes: Object.keys(f.scenes).filter((id) => !/^ringtv saved /.test(f.scenes[id].name)),
  schedules: Object.keys(f.schedules),
});

async function runOnce(groupIds: string[], setup?: (f: ReturnType<typeof fakeHue>) => void, init?: any) {
  const f = fakeHue(init || home());
  const before = clone(f.lights);
  if (setup) setup(f);
  const res = await f.run(effect.runBreathe(f.api, groupIds, f.deps));
  return { f, before, res, problems: allProblems(f, before) };
}

describe('which lights take part', () => {
  it('the union of the ticked areas, deduplicated, only lights that are on, reachable and can show colour', () => {
    const h = home();
    const sel = effect.selectLights(h.groups, h.lights, ['200', '81']);
    expect(sel.ids).toEqual(['1', '2', '4', '5']);
    expect(sel.skipped.off).toEqual(['3']);
    expect(sel.skipped.unreachable).toEqual(['20']);
    expect(sel.skipped.noColour).toEqual(['7']);
  });

  it('skips the lights of an Entertainment area that Hue Sync is streaming to, even through another area', () => {
    const h = home();
    expect(effect.selectLights(h.groups, h.lights, ['300']).ids).toEqual([]);
    const sel = effect.selectLights(h.groups, h.lights, ['81', '300']);
    expect(sel.ids).toEqual(['1', '2', '4']);
    expect(sel.skipped.streaming).toEqual(['6']);
  });

  it('never adopts a light already showing Ring blue (another run, or someone\'s own blue light)', () => {
    const h: any = home();
    h.lights['1'].state = { ...h.lights['1'].state, xy: BLUE, bri: 200 };
    const sel = effect.selectLights(h.groups, h.lights, ['81']);
    expect(sel.ids).toEqual(['2', '4']);
    expect(sel.skipped.blue).toEqual(['1']);
  });

  it('ignores areas that no longer exist', () => {
    const h = home();
    expect(effect.selectLights(h.groups, h.lights, ['999', '12']).ids).toEqual(['8']);
  });

  it('knows Ring blue as each bulb shows it (gamut-aware), and nothing else', () => {
    const gamutB = { capabilities: { control: { colorgamuttype: 'B' } } };
    expect(effect.isBlue({ on: true, colormode: 'xy', xy: BLUE }, {})).toBe(true);
    const clamped = effect.blueFor(gamutB);
    expect(Math.abs(clamped[0] - BLUE[0]) + Math.abs(clamped[1] - BLUE[1])).toBeGreaterThan(0.03);
    expect(effect.isBlue({ on: true, colormode: 'xy', xy: clamped }, gamutB)).toBe(true);
    expect(effect.isBlue({ on: true, colormode: 'xy', xy: [0.45, 0.41] }, gamutB)).toBe(false);
    expect(effect.isBlue({ on: true, colormode: 'ct', ct: 153, xy: BLUE }, {})).toBe(false);
  });
});

describe('the plan (exact)', () => {
  const h = home();
  const ids = ['1', '2', '4'];
  const saved: any = {};
  ids.forEach((id) => { saved[id] = (h.lights as any)[id].state; });
  const plan = effect.buildPlan(saved, ids);

  it('Ring blue, bri 1, 1 s fades, steps 1.1 s apart, 1 s after the bridge answered, net about 40 s later', () => {
    expect(effect.BLUE).toEqual(BLUE);
    expect(effect.DIM).toBe(1);
    expect(effect.FADE).toBe(10);
    expect(effect.STEP_MS).toBe(1100);
    expect(effect.MIN_AFTER_ACK_MS).toBe(1000);
    expect(effect.NET_DELAY_MS).toBe(40000);
  });

  it('dim (twice), blue as a 1 s fade at bri 1, up, breathe twice, dim (twice), own colour as a 1 s fade, up', () => {
    const dim = { action: { bri: 1, transitiontime: 10 } };
    expect(plan.steps).toEqual([
      { ...dim, redim: true },
      { action: { xy: BLUE, transitiontime: 10 }, needsDim: 'exclude' },
      { scene: 'up' },
      dim,
      { scene: 'up' },
      dim,
      { scene: 'up' },
      { ...dim, redim: true },
      { scene: 'own', needsDim: 'unicast', unicastColour: true },
      { scene: 'up', unicastUp: true },
    ]);
  });

  it('two scenes, nothing instant and never `on`: up = own brightness only; own = own colour only, as a 1 s fade', () => {
    expect(plan.scenes.up).toEqual({
      '1': { bri: 200, transitiontime: 10 },
      '2': { bri: 120, transitiontime: 10 },
      '4': { bri: 8, transitiontime: 10 },
    });
    expect(plan.scenes.own).toEqual({
      '1': { xy: [0.4, 0.4], transitiontime: 10 },
      '2': { ct: 367, transitiontime: 10 }, // ct mode: never the stale hue/sat
      '4': { hue: 9000, sat: 120, transitiontime: 10 },
    });
    expect(JSON.stringify(plan)).not.toContain('"on"');
    expect(JSON.stringify(plan)).not.toMatch(/"transitiontime":[0-9](?!\d)/);
  });

  it('fixes only lights still Ring blue or still at bri 1; leaves anything else alone', () => {
    const s = { on: true, bri: 200, colormode: 'xy', xy: [0.45, 0.41] };
    const needs = effect.fixNeeds(
      { a: s, b: s, c: s, d: s, e: s },
      { a: { ...s, xy: BLUE }, b: { ...s, bri: 1 }, c: { ...s, on: false }, d: { ...s, xy: [0.6, 0.3] }, e: { ...s, bri: 150 } },
      ['a', 'b', 'c', 'd', 'e'],
      {},
    );
    expect(needs).toEqual({ colour: ['a'], bri: ['b'] });
  });
});

describe('a normal run', () => {
  it('stamps its items with the bridge clock, arms the safety net before the first light command, and removes it all after', async () => {
    const { f, res, problems } = await runOnce(['200', '81']);
    const g = f.calls.find((c) => c.method === 'POST' && c.path === '/groups')!;
    // Every name carries the bridge-clock stamp and this run's nonce (ids are reused; names are not).
    const m = /^ringtv tmp \d+ ([a-z0-9]{4})( \d)?$/.exec(g.body.name)!;
    const nonce = m[1];
    // The run declares its lifetime in a trailing digit when its net is due after 40 s (fix loop B:
    // the final steps also go to every light on its own, so the run and its net are a little later).
    expect(g.body).toEqual({ name: 'ringtv tmp ' + STAMP + ' ' + nonce + (m[2] || ''), type: 'LightGroup', lights: ['1', '2', '4', '5'] });
    expect(res.netDelayS).toBeGreaterThanOrEqual(40);
    expect(res.netDelayS).toBeLessThanOrEqual(50);
    const two = (x: number) => ('0' + x).slice(-2);
    const pt = (s: number) => 'PT00:' + two(Math.floor((res.netDelayS + s) / 60)) + ':' + two((res.netDelayS + s) % 60);
    const scenes = f.calls.filter((c) => c.method === 'POST' && c.path === '/scenes' && c.body.type === 'GroupScene');
    expect(scenes.map((c) => [c.body.name, c.body.type, c.body.group, c.body.recycle]).sort()).toEqual([
      ['ringtv own ' + STAMP + ' ' + nonce, 'GroupScene', '900', true],
      ['ringtv up ' + STAMP + ' ' + nonce, 'GroupScene', '900', true],
    ]);
    const net = f.calls.filter((c) => c.method === 'POST' && c.path === '/schedules');
    // Read back once made (each timer's start and duration), before any light command.
    const back = f.calls.filter((c) => c.method === 'GET' && /^\/schedules\/\w+$/.test(c.path));
    expect(back.length).toBeGreaterThanOrEqual(4);
    expect(res.netUnverified).toBeUndefined();
    expect(res.netSkewed).toBeUndefined();
    // Made last-first (up, own colour, dim, dim), as timers counted from when the bridge gets them.
    expect(net.map((c) => [c.body.name, c.body.command.address, c.body.command.method, c.body.autodelete, c.body.localtime])).toEqual([
      ['ringtv net ' + STAMP + ' ' + nonce + ' 3', '/api/KEY/groups/900/action', 'PUT', true, pt(13)],
      ['ringtv net ' + STAMP + ' ' + nonce + ' 2', '/api/KEY/groups/900/action', 'PUT', true, pt(9)],
      ['ringtv net ' + STAMP + ' ' + nonce + ' 1', '/api/KEY/groups/900/action', 'PUT', true, pt(5)],
      ['ringtv net ' + STAMP + ' ' + nonce + ' 0', '/api/KEY/groups/900/action', 'PUT', true, pt(1)],
    ]);
    expect(net.map((c) => c.body.command.body)).toEqual([
      { scene: 'sc1', transitiontime: 10 }, { scene: 'sc2', transitiontime: 10 }, { bri: 1, transitiontime: 10 }, { bri: 1, transitiontime: 10 },
    ]);
    const acts = f.groupActions();
    expect(f.calls.indexOf(net[3])).toBeLessThan(f.calls.indexOf(acts[0]));
    // Scene recalls carry their own 1 s fade.
    expect(acts.filter((c) => c.body.scene).every((c) => c.body.transitiontime === 10)).toBe(true);
    expect(acts).toHaveLength(12); // ten steps, two of them sent twice
    for (let i = 1; i < acts.length; i++) {
      expect(acts[i].at - acts[i - 1].at).toBeGreaterThanOrEqual(1100);
      expect(acts[i].at - acts[i - 1].ackAt).toBeGreaterThanOrEqual(1000);
    }
    expect(res.firstCommandMs).toBe(acts[0].at);
    expect(problems).toEqual([]);
    expect(ours(f)).toEqual({ groups: [], scenes: [], schedules: [] });
    expect(f.netFired).toEqual([]);
    expect(res).toMatchObject({ ran: true, lights: 4, fixes: 0, leftBlue: 0, kept: false });
  });

  it('a person who switches a light off at any moment keeps it off', async () => {
    for (const t of [200, 1500, 3500, 7600, 11000, 14000]) {
      const { f, problems } = await runOnce(['81'], (x) => x.userAt(t, '1', { on: false }));
      expect({ t, problems }).toEqual({ t, problems: [] });
      expect(f.lights['1'].state.on).toBe(false);
    }
  });

  it('does nothing when no ticked light is on', async () => {
    const { f, res } = await runOnce(['300']);
    expect(f.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    expect(res).toMatchObject({ ran: false, lights: 0 });
  });

  it('if a scene or a schedule cannot be made, no light is touched and nothing is left', async () => {
    for (const what of ['/scenes', '/schedules']) {
      const { f, res } = await runOnce(['81'], (x) => x.setFault((c) => (c.method === 'POST' && c.path === what ? 'refuse' : undefined)));
      expect(f.groupActions()).toEqual([]);
      expect(ours(f)).toEqual({ groups: [], scenes: [], schedules: [] });
      expect(res.ran).toBe(false);
    }
  });

  it('without the bridge clock it does not run (the lock needs it)', async () => {
    const { f, res } = await runOnce(['81'], (x) => x.setFault((c) => (c.path === '/config' ? 'refuse' : undefined)));
    expect(res.ran).toBe(false);
    expect(f.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });
});

describe('one effect per bridge, on the bridge\'s clock', () => {
  it('a recent temporary item (any TV, whatever its own clock says) means another run is going: ignored', async () => {
    for (const table of ['groups', 'scenes'] as const) {
      const h: any = home();
      const scenes: any = {};
      if (table === 'groups') h.groups['950'] = { name: 'ringtv tmp ' + (STAMP - 10), type: 'LightGroup', lights: ['1'] };
      else scenes.s = { name: 'ringtv up ' + (STAMP - 30), type: 'GroupScene', group: '1', lights: [], lightstates: {} };
      const f = fakeHue({ ...h, scenes });
      const res = await f.run(effect.runBreathe(f.api, ['81'], { ...f.deps, now: () => f.sched.s.t + 5 * 60 * 1000 })); // TV clock 5 min fast
      expect(res).toMatchObject({ ran: false, ignored: true, reason: 'busy' });
      expect(f.calls.filter((c) => c.method !== 'GET')).toEqual([]);
    }
  });

  it('an old one is cleaned up (the lights put back first) and that ding starts nothing; the next ding runs', async () => {
    const h: any = home();
    h.groups['950'] = { name: 'ringtv tmp ' + (STAMP - 300), type: 'LightGroup', lights: ['1'] };
    const f = fakeHue(h);
    const first = await f.run(effect.runBreathe(f.api, ['81'], f.deps));
    expect(first).toMatchObject({ ran: false, ignored: true, reason: 'restored' });
    expect(f.groups['950']).toBeUndefined();
    const res = await f.run(effect.runBreathe(f.api, ['81'], f.deps));
    expect(res.ran).toBe(true);
  });

  it('two runners started together: never both; one runs once the other can see it', async () => {
    for (const offset of [0, 30, 120, 300]) {
      const sched = makeScheduler();
      const f = fakeHue(home(), { sched });
      const before = clone(f.lights);
      const a = effect.runBreathe(f.api, ['81', '200'], f.deps);
      const b = (async () => { await sched.sleep(offset); return effect.runBreathe(f.api, ['200'], f.deps); })();
      const [ra, rb] = await f.run(Promise.all([a, b]));
      // Never both (ids are reused, so any rival means back off: two started in the same instant may
      // both stand down, which is safe); once B starts after A's group exists, exactly A runs.
      const n = [ra, rb].filter((r: any) => r.ran).length;
      expect({ offset, ok: offset >= 120 ? n === 1 : n <= 1 }).toEqual({ offset, ok: true });
      expect({ offset, p: allProblems(f, before) }).toEqual({ offset, p: [] });
      expect(ours(f)).toEqual({ groups: [], scenes: [], schedules: [] });
    }
  });
});

describe('clean-up and single flight', () => {
  it('removes only stale ringtv items (over a minute old on the bridge clock, or unstamped)', async () => {
    const h: any = home();
    h.groups['901'] = { name: 'ringtv tmp ' + (STAMP - 300), type: 'LightGroup', lights: ['1'] };
    h.groups['903'] = { name: 'ringtv lounge', type: 'Room', lights: ['1'] };
    const scenes = {
      a: { name: 'ringtv restore', type: 'GroupScene', group: '1', lights: [], lightstates: {} },
      b: { name: 'ringtv blueup', type: 'GroupScene', group: '1', lights: [], lightstates: {} },
      d: { name: 'Relax', type: 'GroupScene', group: '81', lights: [], lightstates: {} },
    };
    const f = fakeHue({ ...h, scenes });
    const out = await f.run(effect.cleanStale(f.api, f.deps));
    expect(out).toMatchObject({ deleted: 3, live: false });
    expect(Object.keys(f.scenes)).toEqual(['d']);
    expect(f.groups['901']).toBeUndefined();
    expect(f.groups['903']).toBeDefined();
  });

  it('touches nothing while any run is live (a recent item from any TV)', async () => {
    const h: any = home();
    h.groups['901'] = { name: 'ringtv tmp ' + (STAMP - 300), type: 'LightGroup', lights: ['1'] };
    h.groups['902'] = { name: 'ringtv tmp ' + (STAMP - 5), type: 'LightGroup', lights: ['2'] };
    const f = fakeHue(h);
    const out = await f.run(effect.cleanStale(f.api, f.deps));
    expect(out).toMatchObject({ deleted: 0, live: true });
    expect(f.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  it('a run cut short is recovered the safe way (dim twice, own colour as a 1 s fade, up), then its items go', async () => {
    const h: any = home();
    const saved1 = clone(h.lights['1'].state);
    const saved2 = clone(h.lights['2'].state);
    h.lights['1'].state = { ...saved1, xy: BLUE };
    h.lights['2'].state = { ...saved2, bri: 1 };
    const old = STAMP - 300;
    h.groups['901'] = { name: 'ringtv tmp ' + old, type: 'LightGroup', lights: ['1', '2'] };
    const scenes = {
      s1: { name: 'ringtv up ' + old, type: 'GroupScene', group: '901', lights: ['1', '2'], lightstates: { '1': { bri: 200, transitiontime: 10 }, '2': { bri: 120, transitiontime: 10 } } },
      s2: { name: 'ringtv own ' + old, type: 'GroupScene', group: '901', lights: ['1', '2'], lightstates: { '1': { xy: [0.4, 0.4], transitiontime: 10 }, '2': { ct: 367, transitiontime: 10 } } },
    };
    const f = fakeHue({ ...h, scenes });
    const out = await f.run(effect.cleanStale(f.api, f.deps));
    expect(out).toMatchObject({ touched: true });
    expect(f.calls.filter((c) => c.path === '/lights/1/state').map((c) => c.body)).toEqual([
      { bri: 1, transitiontime: 10 }, { bri: 1, transitiontime: 10 }, { xy: [0.4, 0.4], transitiontime: 10 }, { bri: 200, transitiontime: 10 },
    ]);
    expect(colourKey(f.lights['1'].state)).toBe(colourKey(saved1));
    expect(f.lights['1'].state.bri).toBe(200);
    expect(f.lights['2'].state.bri).toBe(120);
    expect(allProblems(f, { '1': { state: saved1 }, '2': { state: saved2 } })).toEqual([]);
    expect(ours(f)).toEqual({ groups: [], scenes: [], schedules: [] });
  });

  it('a second request while the effect runs is ignored, not stacked', async () => {
    let finish!: (v: unknown) => void;
    const fn = vi.fn(() => new Promise((r) => { finish = r; }));
    const once = effect.singleFlight(fn);
    const a = once('x');
    expect(await once('y')).toEqual({ ignored: true });
    expect(fn).toHaveBeenCalledTimes(1);
    finish({ ran: true });
    expect(await a).toEqual({ ran: true });
    once('z');
    expect(fn).toHaveBeenCalledTimes(2);
  });
});
