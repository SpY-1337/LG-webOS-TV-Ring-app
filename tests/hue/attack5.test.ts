// The fifth safety review's probes (scratchpad/r5/new: staleread2, lockexp2, lockexp3, blip2,
// claimC, stuck, slownet, slownet1), ported to run in the suite against ./sim/sim.cjs.
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
const { makeSim, makeBridge, home } = req('./sim/sim.cjs');
const effect = req('../../services/ringtv-hue/effect.js');
const controller = req('../../services/ringtv-hue/controller.js');

const T0 = 1800000000000;
const deps = (sim: any, extra: any = {}) => ({ now: () => T0 + sim.t, sleep: (ms: number) => sim.sleep(ms), apiBase: '/api/KEY', ...extra });
function bigHome(n: number) {
  const lights: any = {};
  const ids: string[] = [];
  for (let i = 1; i <= n; i++) { ids.push(String(i)); lights[String(i)] = { on: true, bri: 200, colormode: 'xy', xy: [0.4573, 0.41], reachable: true }; }
  return { groups: { '1': { name: 'All', type: 'Room', lights: ids } }, lights };
}
/** A run that dies (TV off) at `dieAt`, with its net lost (so its lights stay as it left them). */
function deadRun(sim: any, br: any, dieAt: number, groups = ['1']) {
  let dead = false;
  effect.runBreathe(br.api.for('TVA', { dead: () => dead }), groups, deps(sim));
  sim.at(dieAt, () => { dead = true; });
}
const loseNet = { loseGroup: (_id: string, t: number, who: string) => who === 'NET' && t < 100000 };

describe('fifth review 1: a run never plans from a read taken before a clean-up', () => {
  it('staleread2: another TV cleans while this TV rings (links 40–600 ms): no light is ever left at bri 1', async () => {
    const out: any[] = [];
    for (const latR of [40, 100, 200, 300, 400, 600]) {
      for (const dieAt of [12500, 13000]) {
        for (let d = -6000; d <= 500; d += 100) {
          const sim = makeSim();
          const br = makeBridge(sim, home(), loseNet);
          deadRun(sim, br, dieAt);
          let ups: any = null;
          const R0 = br.api.for('TVR', { latency: latR });
          const R = { ...R0, post: (p: string, b: any) => { if (p === '/scenes' && /ringtv up/.test(b.name)) ups = b.lightstates; return R0.post(p, b); } };
          (async () => { await sim.sleep(120000); await effect.cleanStale(br.api.for('TVC', {}), deps(sim)); })();
          (async () => { await sim.sleep(120000 + d); await effect.runBreathe(R, ['1'], deps(sim)); })();
          await sim.run();
          const adopted = ups ? Object.keys(ups).filter((id) => ups[id].bri <= 2 && br.L[id].saved.bri > 2) : [];
          const end = br.endProblems();
          if (adopted.length || end.length || br.problems.length) out.push({ latR, dieAt, d, adopted, end: end.slice(0, 2), problems: br.problems.slice(0, 2) });
        }
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 300000);

  it('a ding that finds a dead run\'s items recovers first and starts no effect then', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), loseNet);
    deadRun(sim, br, 12500);
    let r: any;
    (async () => { await sim.sleep(120000); r = await effect.runBreathe(br.api.for('TVR', {}), ['1'], deps(sim)); })();
    await sim.run();
    expect(r).toMatchObject({ ran: false, ignored: true, reason: 'restored' });
    expect(br.endProblems()).toEqual([]);
  });
});

describe('fifth review 2: the clean-up lock, before every light command', () => {
  // (Fix loop B: single-light commands go out several at a time, so a restore needs more lights than
  // before to outrun one lock: 30 and 48, not 12 and 24.)
  for (const [n, lat] of [[30, 1500], [48, 1000]]) {
    it(`lockexp2: a slow clean-up (${n} lights, ${lat} ms) never lets its lock get 40 s old, sends nothing after 40 s, and the clean-ups that follow finish`, async () => {
      const sim = makeSim();
      const br = makeBridge(sim, bigHome(n), loseNet);
      // Dies after the blue (fix loop B: the opening per-light dims come first, ~5 s for 48 lights).
      deadRun(sim, br, 12000);
      let r: any;
      const all: any[] = [];
      (async () => {
        await sim.sleep(120000);
        for (let k = 0; k < 10; k++) {
          r = await effect.cleanStale(br.api.for('TV1', { latency: lat }), deps(sim));
          all.push(r);
          if (!r.unconfirmed && !r.live) break;
          await sim.sleep(5000);
        }
      })();
      let maxAge = 0;
      for (let t = 120000; t < 600000; t += 500) {
        sim.at(t, () => {
          Object.keys(br.groups).forEach((id) => {
            const p = effect.parseName(br.groups[id].name);
            if (p && p.kind === 'tmp' && p.stamp > 1800000100 && br.groups[id].lights.length === n) maxAge = Math.max(maxAge, (T0 + sim.t) / 1000 - p.stamp);
          });
        });
      }
      await sim.run();
      expect(all[0]).toMatchObject({ touched: true, unconfirmed: true }); // too many for one lock: stopped
      expect(r).toMatchObject({ unconfirmed: false });
      expect(all.length).toBeLessThanOrEqual(6);
      expect(maxAge).toBeLessThan(40);
      let lockAt = -Infinity;
      const late: string[] = [];
      br.log.forEach((l: string) => {
        const m = /^\[TV1\] @(\d+) (group \d+ = ringtv tmp|LIGHT)/.exec(l);
        if (!m) return;
        if (m[2] !== 'LIGHT') lockAt = Number(m[1]);
        else if (Number(m[1]) - lockAt >= 40000) late.push(l);
      });
      expect(late).toEqual([]);
      expect(br.problems).toEqual([]);
      expect(br.endProblems()).toEqual([]);
    }, 120000);
  }

  it('lockexp3: a slow clean-up and a second clean-up or run at any moment: never two writers, no problem', async () => {
    const out: any[] = [];
    for (const mode of ['clean', 'run']) {
      for (let d = 2000; d <= 90000; d += 2000) {
        const sim = makeSim();
        const br = makeBridge(sim, bigHome(12), loseNet);
        deadRun(sim, br, 5000);
        (async () => { await sim.sleep(120000); await effect.cleanStale(br.api.for('TV1', { latency: 1500 }), deps(sim)); })();
        (async () => { await sim.sleep(120000 + d); if (mode === 'clean') await effect.cleanStale(br.api.for('TV2', { latency: 40 }), deps(sim)); else await effect.runBreathe(br.api.for('TV2', { latency: 40 }), ['1'], deps(sim)); })();
        await sim.run();
        const w: any = {};
        br.log.forEach((l: string) => { const m = /^\[(TV\d)\] @(\d+) (LIGHT|GROUP)/.exec(l); if (m) { w[m[1]] = w[m[1]] || [Infinity, -Infinity]; w[m[1]][0] = Math.min(w[m[1]][0], +m[2]); w[m[1]][1] = Math.max(w[m[1]][1], +m[2]); } });
        const overlap = !!(w.TV1 && w.TV2 && w.TV2[0] < w.TV1[1] && w.TV1[0] < w.TV2[1]);
        if (overlap || br.problems.length || br.exceptions.length) out.push({ mode, d, overlap, problems: br.problems.slice(0, 2) });
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 300000);

  it('blip2: the first clean-up loses the bridge for 40–100 s mid-work; a second comes later: never a reversal within 2 s', async () => {
    const out: any[] = [];
    for (let blipAt = 300; blipAt <= 9000; blipAt += 2200) {
      for (let len = 40000; len <= 100000; len += 20000) {
        for (let d = 30000; d <= 160000; d += 8000) {
          const sim = makeSim();
          const br = makeBridge(sim, bigHome(6), loseNet);
          deadRun(sim, br, 5000);
          const C1 = br.api.for('TV1', { fault: (c: any) => (c.t >= 120000 + blipAt && c.t < 120000 + blipAt + len ? 'timeout' : undefined) });
          (async () => { await sim.sleep(120000); await effect.cleanStale(C1, deps(sim)); })();
          (async () => { await sim.sleep(120000 + d); await effect.cleanStale(br.api.for('TV2', {}), deps(sim)); })();
          await sim.run();
          const rev: string[] = [];
          Object.keys(br.L).forEach((id) => {
            const h = br.L[id].hist.filter((x: any) => x.t >= 120000 && Math.abs(x.to - x.from) > 2);
            for (let i = 1; i < h.length; i++) { const a = h[i - 1], b = h[i]; if (Math.sign(a.to - a.from) !== Math.sign(b.to - b.from) && b.t - a.t < 2000) rev.push(`light ${id} @${a.t}/${b.t}`); }
          });
          if (rev.length || br.problems.length) out.push({ blipAt, len, d, rev: rev.slice(0, 2), problems: br.problems.slice(0, 2) });
        }
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 300000);
});

describe('fifth review 3: Test never deletes or out-ranks another TV\'s claim (claimC)', () => {
  const fmt = (ms: number) => new Date(ms).toISOString().slice(0, 19);
  for (const [ourAgeMin, ourId, theirAgeMin, theirId] of [[120, '100', 11, '101'], [120, '100', 60, '101'], [120, '100', 1, '101'], [0.5, '100', 1, '101'], [120, '101', 1, '100'], [30, '101', 15, '100']] as Array<[number, string, number, string]>) {
    it(`ours ${ourAgeMin} min (id ${ourId}), theirs ${theirAgeMin} min (id ${theirId})`, async () => {
      const h: any = home();
      h.sensors = {};
      h.sensors[ourId] = { name: controller.NAME, type: 'CLIPGenericStatus', uniqueid: controller.uidOf('tvX'), swversion: '1', state: { status: 1, lastupdated: fmt(T0 - ourAgeMin * 60000) } };
      h.sensors[theirId] = { name: controller.NAME, type: 'CLIPGenericStatus', uniqueid: controller.uidOf('tvY'), swversion: '1', state: { status: 1, lastupdated: fmt(T0 - theirAgeMin * 60000) } };
      const sim = makeSim();
      const br = makeBridge(sim, h, {});
      let r: any;
      effect.runBreathe(br.api.for('TVX', {}), ['1'], deps(sim, { tvId: 'tvX', claim: true })).then((x: any) => { r = x; });
      await sim.run();
      expect(r).toMatchObject({ ran: false, ignored: true, reason: 'not-controller' });
      expect(Object.keys(br.sensors).filter((id) => br.sensors[id].uniqueid === controller.uidOf('tvY'))).toEqual([theirId]);
      expect(br.log.filter((l: string) => /^\[TVX\] (light|@\d+ (GROUP|LIGHT))/.test(l))).toEqual([]);
    });
  }
});

describe('fifth review 4: the net on a slow bridge (slownet, slownet1)', () => {
  it('pendnet: a slow run\'s net still pending when another TV cleans up (or rings): no command within 2 s of the net\'s, nothing left dim', async () => {
    const out: any[] = [];
    for (const latA of [2500, 3500, 4000, 5000]) {
      for (const dieAt of [0, 30000]) {
        for (const mode of ['clean', 'run']) {
          for (let d = 55000; d <= 80000; d += 250) {
            const sim = makeSim();
            const br = makeBridge(sim, home(), {});
            let dead = false;
            effect.runBreathe(br.api.for('TVA', { latency: latA, dead: () => dead }), ['1'], deps(sim));
            if (dieAt) sim.at(dieAt, () => { dead = true; });
            (async () => { await sim.sleep(d); const B = br.api.for('TV2', {}); if (mode === 'clean') await effect.cleanStale(B, deps(sim)); else await effect.runBreathe(B, ['1'], deps(sim)); })();
            await sim.run();
            const pr = br.problems.filter((x: string) => !/^\[NET\].*colour change mid-fade/.test(x));
            if (pr.length || br.endProblems().length) out.push({ latA, dieAt, mode, d, problems: pr.slice(0, 2), end: br.endProblems().slice(0, 1) });
          }
        }
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 300000);

  it('at 0.2–4 s per request the net still runs dim, dim, own colour, up (or only its tail if cut short), at least 2 s apart, and no light is left at bri 1', async () => {
    const out: any[] = [];
    for (let latA = 200; latA <= 4000; latA += 300) {
      for (const dieAt of [0, 8000, 12000, 16000, 20000, 25000, 30000]) {
        const sim = makeSim();
        const br = makeBridge(sim, home(), {});
        let dead = false;
        if (dieAt) sim.at(dieAt, () => { dead = true; });
        effect.runBreathe(br.api.for('TVA', { latency: latA, dead: () => dead }), ['1'], deps(sim));
        await sim.run();
        const fired = br.log.filter((l: string) => /^\[NET\] @\d+ GROUP/.test(l)).map((l: string) => ({ t: Number(l.match(/@(\d+)/)![1]), what: /scene ringtv own/.test(l) ? 'own' : /scene ringtv up/.test(l) ? 'up' : 'dim' }));
        const order = fired.map((f: any) => f.what).join(',');
        const gaps = fired.slice(1).map((f: any, i: number) => f.t - fired[i].t);
        // The net is made last-first, so a run cut short while making it leaves only its tail (never a dim alone).
        const okOrder = !fired.length || ('dim,dim,own,up' === order || 'dim,dim,own,up'.endsWith(',' + order));
        const okGaps = gaps.every((g: number) => g >= 2000);
        if (!okOrder || !okGaps || br.problems.length || br.exceptions.length || br.endProblems().length) out.push({ latA, dieAt, order, gaps, end: br.endProblems().slice(0, 1), problems: br.problems.slice(0, 1) });
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 300000);
});

describe('fifth review 5: a bulb that never answers does not block the feature (stuck)', () => {
  for (const kind of ['deaf-bulb', 'late-report-12s', 'reads-fail-after-restore']) {
    it(kind, async () => {
      const sim = makeSim();
      let readFail = false;
      const opts: any = {
        loseGroup: (id: string, t: number, who: string) => (who === 'NET' && t < 100000) || (kind === 'deaf-bulb' && id === '1' && t > 5000),
        loseUni: (id: string, t: number) => kind === 'deaf-bulb' && id === '1' && t > 5000,
      };
      if (kind === 'late-report-12s') opts.report = (id: string, t: number) => (id === '1' && t > 100000 ? t - 12000 : null);
      const br = makeBridge(sim, home(), opts);
      deadRun(sim, br, 4000);
      const R0 = br.api.for('TVR', {});
      const R = { ...R0, get: (p: string) => (readFail && p === '/lights' ? Promise.reject(Object.assign(new Error('x'), { code: 'HTTP_500' })) : R0.get(p)) };
      if (kind === 'reads-fail-after-restore') { sim.at(129000, () => { readFail = true; }); sim.at(135000, () => { readFail = false; }); }
      const out: string[] = [];
      const stuck: string[] = [];
      (async () => {
        for (let k = 0; k < 10; k++) {
          await sim.sleep(120000);
          const r = await effect.runBreathe(R, ['1'], deps(sim));
          (r.stuck || []).forEach((s: any) => stuck.push(s.name));
          out.push(r.ignored ? r.reason : r.ran ? 'ran' : 'err:' + r.error);
        }
      })();
      await sim.run();
      // The feature recovers: within a few dings the effect runs again.
      expect(out.slice(0, 5)).toContain('ran');
      expect(out[out.length - 1]).toBe('ran');
      if (kind === 'deaf-bulb') {
        expect(stuck).toEqual(['L1']); // named once, for Settings
        expect(out.filter((o) => o === 'restoring').length).toBeLessThanOrEqual(3);
      }
      expect(br.problems).toEqual([]);
    }, 60000);
  }
});
