// The fourth safety review's probes (scratchpad/r4: recover, recover2, recover4), ported to run in
// the suite against ./sim/sim.cjs, and the round-4 ruling: one recovery path (clean-up under the
// busy lock), no write to a group or scene without an exact-name check right before it, Test never
// touches another TV's claim, and monotonic pacing in the service.
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { createRequire } from 'node:module';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { readFileSync } from 'node:fs';

const req = createRequire(import.meta.url);
const { makeSim, makeBridge, home } = req('./sim/sim.cjs');
const effect = req('../../services/ringtv-hue/effect.js');
const controller = req('../../services/ringtv-hue/controller.js');

const T0 = 1800000000000;
const depsFor = (sim: any) => ({ now: () => T0 + sim.t, sleep: (ms: number) => sim.sleep(ms), apiBase: '/api/KEY' });

/** Light `uid` drops off the network at `offAt`: the bridge then shows it unreachable, with its last state. */
function unreachable(api: any, sim: any, uid: string, offAt: number) {
  return { ...api, get: async (p: string) => { const r = await api.get(p); if (p === '/lights' && sim.t >= offAt && r[uid]) r[uid].state.reachable = false; return r; } };
}

describe('fourth review: a kept run, then later dings (A, B)', () => {
  it('recover: light 3 drops off mid-effect (the run cannot confirm), a second ding 60–600 s later', async () => {
    const out: any[] = [];
    for (const offAt of [3000, 6000, 9000, 12000]) {
      for (let s = 60000; s <= 600000; s += 7000) {
        const sim = makeSim();
        const br = makeBridge(sim, home(), { report: (id: string, t: number) => (id === '3' && t >= offAt ? offAt : null) });
        const api = unreachable(br.api.for('TV1', {}), sim, '3', offAt);
        const res: any[] = [];
        effect.runBreathe(api, ['1'], depsFor(sim)).then((r: any) => { res[0] = r; });
        (async () => { await sim.sleep(s); res[1] = await effect.runBreathe(api, ['1'], depsFor(sim)); })();
        await sim.run();
        // Light 3 is gone from the network: nothing can be said of how it ends.
        const problems = br.problems.concat(br.endProblems()).filter((x: string) => !/^light 3/.test(x));
        if (problems.length || br.exceptions.length) out.push({ offAt, s, problems: problems.slice(0, 4), exceptions: br.exceptions.slice(0, 2) });
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 300000);

  it('recover2: nothing ever writes to a group that is no longer ours (light 3, not in the second run, is never touched by it)', async () => {
    const out: any[] = [];
    for (let s = 61000; s < 300000; s += 9700) {
      for (let u = 500; u <= 14000; u += 500) {
        const sim = makeSim();
        const br = makeBridge(sim, home(), { report: (id: string, t: number) => (id === '3' && t >= 6000 ? 6000 : null) });
        br.user(s + u, '2', { on: false });
        const api = unreachable(br.api.for('TV1', {}), sim, '3', 6000);
        effect.runBreathe(api, ['1'], depsFor(sim));
        (async () => { await sim.sleep(s); await effect.runBreathe(api, ['1'], depsFor(sim)); })();
        await sim.run();
        // (Closure, N5-2: light 3's reports froze while it was bright, so it is never read dim again
        // and takes no colour: it is left dim, Ring blue at bri 1. Never written while bright.)
        const l3 = br.problems.concat(br.endProblems()).filter((x: string) => /light 3\b/.test(x) && !/^light 3: ended/.test(x) && !/^light 3: LEFT RING BLUE \(bri 1\)$/.test(x));
        if (l3.length) out.push({ s, u, l3 });
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 300000);

  it('a write to the temporary group (taking a light out) checks its exact name first', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    // Light 1 is switched off mid-effect (so it must leave the group); just before, the temporary
    // group is renamed (as if its id now belonged to someone else).
    br.user(3500, '1', { on: false });
    sim.at(3400, () => { Object.keys(br.groups).forEach((id) => { if (/^ringtv tmp/.test(br.groups[id].name)) br.groups[id].name = 'Somebody else'; }); });
    const puts: string[] = [];
    const raw = br.api.for('TV1', {});
    const api = { ...raw, put: (p: string, b: any) => { if (/^\/groups\/\w+(\/action)?$/.test(p)) puts.push(p + '@' + sim.t); return raw.put(p, b); } };
    let res: any;
    effect.runBreathe(api, ['1'], depsFor(sim)).then((r: any) => { res = r; });
    await sim.run();
    expect(puts.filter((p) => Number(p.split('@')[1]) > 3400)).toEqual([]);
    expect(res.error).toBe('GROUP_TAKEN');
    // Our net targets that group id: it is removed at once, and never fires on someone else's group.
    expect(Object.keys(br.schedules)).toEqual([]);
    expect(br.log.filter((l: string) => /\[NET\]/.test(l))).toEqual([]);
    expect(br.groups[Object.keys(br.groups).find((id) => br.groups[id].name === 'Somebody else')!]).toBeDefined();
  });
});

describe('one recovery path: clean-up under the busy lock', () => {
  it('recover4: a power cut leaves the lights blue; another TV\'s clean-up (any moment after) puts them back, alone', async () => {
    const out: any[] = [];
    for (const downAt of [5000, 9000, 13000]) {
      // From after the run's declared lifetime (80 s for 3 lights since fix loop B: the final steps
      // per light make the run, and so its net, a few seconds later): before it, the run is live.
      for (const upAt of [85000, 100000, 130000]) {
        for (let d = 0; d <= 12000; d += 250) {
          const sim = makeSim();
          const br = makeBridge(sim, home(), { down: (t: number) => t >= downAt && t < upAt });
          const res: any[] = [];
          effect.runBreathe(br.api.for('TV1', {}), ['1'], depsFor(sim)).then((r: any) => { res[0] = r; });
          (async () => { await sim.sleep(upAt + d); res[1] = await effect.cleanStale(br.api.for('TV2', {}), depsFor(sim)); })();
          await sim.run();
          const all = br.problems.concat(br.endProblems());
          if (all.length) out.push({ downAt, upAt, d, all: all.slice(0, 4), clean: res[1] });
        }
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 300000);

  it('a power cut, then the next ding on this TV: it recovers first (under the lock) and starts no effect then', async () => {
    for (const [downAt, upAt, dingAt] of [[4000, 30000, 90000], [9000, 120000, 125000], [13000, 300000, 400000]]) {
      const sim = makeSim();
      const br = makeBridge(sim, home(), { down: (t: number) => t >= downAt && t < upAt });
      const res: any[] = [];
      effect.runBreathe(br.api.for('TV1', {}), ['1'], depsFor(sim)).then((r: any) => { res[0] = r; });
      (async () => { await sim.sleep(dingAt); res[1] = await effect.runBreathe(br.api.for('TV1', {}), ['1'], depsFor(sim)); })();
      await sim.run();
      expect({ downAt, kept: res[0].kept }).toEqual({ downAt, kept: true });
      // Whether the net or the clean-up put the lights back, a ding that found leftover items starts
      // nothing (its first read may predate the recovery); the next one runs.
      expect({ downAt, second: res[1].ignored && res[1].reason }).toEqual({ downAt, second: 'restored' });
      expect({ downAt, problems: br.problems.concat(br.endProblems()) }).toEqual({ downAt, problems: [] });
      const lock = br.log.filter((l: string) => /group \d+ = ringtv tmp/.test(l));
      expect(lock.length).toBeLessThanOrEqual(2); // the first run's group, then the clean-up's lock if it had lights to put back
      const left = Object.keys(br.groups).filter((id) => /^ringtv/.test(br.groups[id].name)).length + Object.keys(br.scenes).filter((id) => !/^ringtv saved /.test(br.scenes[id].name)).length + Object.keys(br.schedules).length;
      expect(left).toBe(0);
    }
  });

  it('while the clean-up cannot confirm, the next ding says "restoring" and starts nothing; items stay for later', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), { down: (t: number) => t >= 9000 && t < 100000 });
    const res: any[] = [];
    effect.runBreathe(br.api.for('TV1', {}), ['1'], depsFor(sim)).then((r: any) => { res[0] = r; });
    // The second ding's reads of the lights all fail (so its clean-up cannot confirm).
    let reads = 0;
    const flaky = br.api.for('TV1b', { fault: (c: any) => (c.method === 'GET' && c.path === '/lights' && ++reads > 1 ? 'refuse' : undefined) });
    (async () => { await sim.sleep(160000); res[1] = await effect.runBreathe(flaky, ['1'], depsFor(sim)); })();
    await sim.run();
    expect(res[1]).toMatchObject({ ran: false, ignored: true, reason: 'restoring' });
    expect(br.problems).toEqual([]);
    expect(Object.keys(br.scenes).length).toBeGreaterThan(0); // kept for the next start
  });

  it('the clean-up\'s lock is a fresh, refreshed run-level item that runs and other clean-ups see as live', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), { down: (t: number) => t >= 9000 && t < 100000 });
    const res: any[] = [];
    effect.runBreathe(br.api.for('TV1', {}), ['1'], depsFor(sim));
    (async () => { await sim.sleep(160000); res[0] = await effect.cleanStale(br.api.for('TV2', {}), depsFor(sim)); })();
    (async () => { await sim.sleep(161000); res[1] = await effect.runBreathe(br.api.for('TV3', {}), ['1'], depsFor(sim)); })();
    (async () => { await sim.sleep(161500); res[2] = await effect.cleanStale(br.api.for('TV4', {}), depsFor(sim)); })();
    await sim.run();
    expect(res[0]).toMatchObject({ touched: true });
    expect(res[1]).toMatchObject({ ran: false, ignored: true, reason: 'busy' });
    expect(res[2]).toMatchObject({ live: true, touched: false });
    expect(br.problems.concat(br.endProblems())).toEqual([]);
    // Restore steps at least 2 s apart for each light.
    const l1 = br.log.filter((l: string) => /^\[TV2\] light 1 @\d+ light /.test(l)).map((l: string) => Number(l.match(/@(\d+)/)![1]));
    for (let i = 1; i < l1.length; i++) expect(l1[i] - l1[i - 1]).toBeGreaterThanOrEqual(2000);
  });
});

describe('clean-up details', () => {
  /** A dead run (10 min ago) that left lights 1 and 3 Ring blue, its net still pending. */
  function deadRunHome(netPending: boolean) {
    const h: any = home();
    const old = Math.floor(T0 / 1000) - 600;
    h.groups['3'] = { name: 'ringtv tmp ' + old + ' dead', type: 'LightGroup', lights: ['1', '2', '3'] };
    h.scenes = {
      su: { name: 'ringtv up ' + old + ' dead', type: 'GroupScene', group: '3', lightstates: { '1': { bri: 254, transitiontime: 10 }, '2': { bri: 120, transitiontime: 10 }, '3': { bri: 200, transitiontime: 10 } } },
      so: { name: 'ringtv own ' + old + ' dead', type: 'GroupScene', group: '3', lightstates: { '1': { xy: [0.4573, 0.41], transitiontime: 10 }, '2': { ct: 367, transitiontime: 10 }, '3': { xy: [0.3227, 0.329], transitiontime: 10 } } },
    };
    ['1', '3'].forEach((id) => { h.lights[id].xy = [0.1578, 0.2248]; });
    h.own = { '1': { colormode: 'xy', xy: [0.4573, 0.41] }, '3': { colormode: 'xy', xy: [0.3227, 0.329] } }; // their own colours (the dead run's scenes)
    return { h, old, netPending };
  }

  it('if a dead run\'s net will not go, no light is touched (it could fire mid-restore) and the items stay', async () => {
    const { h, old } = deadRunHome(true);
    const sim = makeSim();
    const br = makeBridge(sim, h, {});
    // A leftover net step of that run, still pending.
    br.schedules['9'] = { name: 'ringtv net ' + old + ' dead 3', command: { address: '/api/KEY/groups/3/action', method: 'PUT', body: { scene: 'su', transitiontime: 10 } }, localtime: 'PT01:00:00' };
    const api = br.api.for('TV2', { fault: (c: any) => (c.method === 'DELETE' && /^\/schedules\//.test(c.path) ? 'refuse' : undefined) });
    let out: any;
    effect.cleanStale(api, depsFor(sim)).then((r: any) => { out = r; });
    await sim.run();
    expect(out).toMatchObject({ touched: false, unconfirmed: true });
    expect(br.log.filter((l: string) => /^\[TV2\] light/.test(l))).toEqual([]);
    expect(br.groups['3']).toBeDefined();
  });

  it('a slow restore keeps its lock fresh while it works (others see it live), sends nothing once it is 40 s old, and the next clean-up finishes', async () => {
    const { h } = deadRunHome(false);
    // Many lights left blue, and a slow bridge: the restore takes well over a minute.
    h.groups['3'].lights = [];
    // (30 lights since fix loop B: single-light commands go out several at a time.)
    for (let i = 1; i <= 30; i++) {
      const id = String(100 + i);
      h.lights[id] = { on: true, bri: 150, colormode: 'xy', xy: [0.1578, 0.2248], reachable: true };
      h.own[id] = { colormode: 'xy', xy: [0.45, 0.41] };
      h.groups['3'].lights.push(id);
      h.scenes.su.lightstates[id] = { bri: 150, transitiontime: 10 };
      h.scenes.so.lightstates[id] = { xy: [0.45, 0.41], transitiontime: 10 };
    }
    const sim = makeSim();
    const br = makeBridge(sim, h, {});
    const res: any[] = [];
    effect.cleanStale(br.api.for('TV2', { latency: 1200 }), depsFor(sim)).then((r: any) => { res[0] = r; });
    (async () => { await sim.sleep(30000); res[1] = await effect.cleanStale(br.api.for('TV3', {}), depsFor(sim)); })();
    (async () => { await sim.sleep(35000); res[2] = await effect.runBreathe(br.api.for('TV4', {}), ['1'], depsFor(sim)); })();
    // Later clean-ups (one at a time) carry on where it stopped.
    (async () => {
      await sim.sleep(120000);
      for (let k = 0; k < 8; k++) {
        const r = await effect.cleanStale(br.api.for('TV2', { latency: 1200 }), depsFor(sim));
        res.push(r);
        if (!r.unconfirmed && !r.live) break;
        await sim.sleep(5000);
      }
    })();
    await sim.run();
    expect(res[0]).toMatchObject({ touched: true, unconfirmed: true }); // stopped at 40 s, items kept
    expect(res[1]).toMatchObject({ live: true, touched: false });
    expect(res[2]).toMatchObject({ ignored: true, reason: 'busy' });
    expect(res[res.length - 1]).toMatchObject({ unconfirmed: false });
    // No light command once its lock (as first made) is 40 s old.
    let lockAt = -Infinity;
    const late: string[] = [];
    br.log.forEach((l: string) => {
      const m = /^\[TV2\] @(\d+) (group \d+ = ringtv tmp|LIGHT)/.exec(l);
      if (!m) return;
      if (m[2] !== 'LIGHT') lockAt = Number(m[1]);
      else if (Number(m[1]) - lockAt >= 40000) late.push(l);
    });
    expect(late).toEqual([]);
    expect(br.problems.filter((p: string) => !/colour other than/.test(p))).toEqual([]);
    // The sim takes the lights' starting Ring blue as their own; ended at the scenes' own colour is right.
    expect(br.endProblems().filter((p: string) => !/vs saved \d+ xy:0\.1578,0\.2248$/.test(p))).toEqual([]);
  }, 60000);
});

describe('Test never touches another TV\'s claim (C)', () => {
  it('a Test with the feature off on TV B leaves TV A\'s claim alone, even a stale one', async () => {
    for (const ageMin of [1, 11, 60]) {
      const init: any = home();
      const seen = new Date(T0 - ageMin * 60000).toISOString().slice(0, 19);
      init.sensors = { '50': { name: 'ringtv controller', type: 'CLIPGenericStatus', uniqueid: 'ringtv-TVA', swversion: '1', state: { status: 1, lastupdated: seen } } };
      const sim = makeSim();
      const br = makeBridge(sim, init, {});
      let res: any;
      effect.runBreathe(br.api.for('B'), ['1'], { ...depsFor(sim), tvId: 'TVB', claim: true }).then((r: any) => { res = r; });
      await sim.run();
      expect({ ageMin, res: res.reason }).toEqual({ ageMin, res: 'not-controller' });
      expect(Object.values(br.sensors).map((s: any) => s.uniqueid)).toEqual(['ringtv-TVA']);
    }
  });

  it('with no claim at all, Test claims for its run', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    let res: any;
    effect.runBreathe(br.api.for('B'), ['1'], { ...depsFor(sim), tvId: 'TVB', claim: true }).then((r: any) => { res = r; });
    await sim.run();
    expect(res.ran).toBe(true);
  });

  it('turning the feature on may take over a stale claim; only "Use this TV instead" takes a fresh one', async () => {
    const init: any = home();
    init.sensors = { '50': { name: 'ringtv controller', type: 'CLIPGenericStatus', uniqueid: 'ringtv-TVA', swversion: '1', state: { status: 1, lastupdated: new Date(T0 - 11 * 60000).toISOString().slice(0, 19) } } };
    const sim = makeSim();
    const br = makeBridge(sim, init, {});
    let out: any;
    controller.claim(br.api.for('B'), 'TVB', { force: false }).then((r: any) => { out = r; });
    await sim.run();
    expect(out).toEqual({ status: 'mine' });
  });
});

describe('monotonic pacing in the service (D)', () => {
  it('the service paces and times by process.hrtime, not the wall clock (bridge UTC only for stamps)', () => {
    const src = readFileSync(new URL('../../services/ringtv-hue/service.js', import.meta.url), 'utf8');
    expect(src).toMatch(/process\.hrtime\(\)/);
    expect(src).not.toMatch(/now: inject\.now \|\| \(\(\) => Date\.now\(\)\)/);
    const eff = readFileSync(new URL('../../services/ringtv-hue/effect.js', import.meta.url), 'utf8');
    expect(eff).not.toMatch(/Date\.now\(\)/);
  });
});
