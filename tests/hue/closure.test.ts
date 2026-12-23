// The closure round's probes (scratchpad/r6/mine: netskew, tempdeaf, twoclean2), ported to run in
// the suite against ./sim/sim.cjs, plus the parked-bulb details.
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
const { makeSim, makeBridge, home } = req('./sim/sim.cjs');
const effect = req('../../services/ringtv-hue/effect.js');

const T0 = 1800000000000;
const deps = (sim: any) => ({ now: () => T0 + sim.t, sleep: (ms: number) => sim.sleep(ms), apiBase: '/api/KEY' });

describe('closure 4: the net is read back, timer by timer (netskew)', () => {
  it('one net request reaching the bridge late (0.5–4 s, any timer): never out of order, never under 2 s apart, nothing left dim', async () => {
    const out: any[] = [];
    for (const k of [3, 2, 1, 0]) {
      for (const X of [500, 1000, 1500, 2000, 2500, 3000, 4000]) {
        for (let pre = 0; pre <= 900; pre += 300) {
          for (const dieAt of [9000, 30000]) {
            const sim = makeSim();
            const br = makeBridge(sim, home(), {});
            let dead = false;
            const A0 = br.api.for('TVA', { dead: () => dead });
            const A = { ...A0, post: async (p: string, b: any) => { if (p === '/schedules' && new RegExp(' ' + k + '$').test(b.name)) await sim.sleep(X); else if (p === '/schedules' && pre) await sim.sleep(pre); return A0.post(p, b); } };
            sim.at(dieAt, () => { dead = true; });
            effect.runBreathe(A, ['1'], deps(sim));
            await sim.run();
            const fired = br.log.filter((l: string) => /^\[NET\] @\d+ GROUP/.test(l)).map((l: string) => ({ t: Number(l.match(/@(\d+)/)![1]), what: /scene ringtv own/.test(l) ? 'own' : /scene ringtv up/.test(l) ? 'up' : 'dim' }));
            const order = fired.map((f: any) => f.what).join(',');
            const gaps = fired.slice(1).map((f: any, i: number) => f.t - fired[i].t);
            // Made last-first: a run cut short while making it leaves only its tail.
            const okOrder = !fired.length || 'dim,dim,own,up' === order || 'dim,dim,own,up'.endsWith(',' + order);
            if (!okOrder || gaps.some((g: number) => g < 2000) || br.problems.length || br.exceptions.length || br.endProblems().length) {
              out.push({ k, X, pre, dieAt, order, gaps, problems: br.problems.slice(0, 1), exc: br.exceptions.slice(0, 1), end: br.endProblems().slice(0, 1) });
            }
          }
        }
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 300000);

  it('a request that is always late is re-made allowing for the delay; the net then fits', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    const A0 = br.api.for('TVA', {});
    const A = { ...A0, post: async (p: string, b: any) => { if (p === '/schedules' && / 1$/.test(b.name)) await sim.sleep(2500); return A0.post(p, b); } };
    let r: any;
    effect.runBreathe(A, ['1'], deps(sim)).then((x: any) => { r = x; });
    await sim.run();
    expect(r).toMatchObject({ ran: true });
    expect(r.netSkewed).toBeUndefined();
    expect(br.log.filter((l: string) => /DELETE \/schedules/.test(l) && / 1\)$/.test(l)).length).toBeGreaterThanOrEqual(1);
  });

  it('a timer that will not fit after the re-makes: the whole net goes, the run carries on and puts the lights back itself', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    const A0 = br.api.for('TVA', {});
    let n = 0;
    // Each re-make of timer 2 arrives later still: no allowance can catch it.
    const A = { ...A0, post: async (p: string, b: any) => { if (p === '/schedules' && / 2$/.test(b.name)) await sim.sleep(2500 * ++n); return A0.post(p, b); } };
    let r: any;
    effect.runBreathe(A, ['1'], deps(sim)).then((x: any) => { r = x; });
    await sim.run();
    expect(r).toMatchObject({ ran: true, netSkewed: true, kept: false });
    expect(br.log.filter((l: string) => /^\[NET\]/.test(l))).toEqual([]);
    expect(Object.keys(br.schedules)).toEqual([]);
    expect(br.problems).toEqual([]);
    expect(br.endProblems()).toEqual([]);
  });
});

describe('closure 2: a bulb given up on keeps its own state and is put back once it answers (tempdeaf)', () => {
  for (const [deafUntil, gap] of [[400000, 120000], [400000, 60000], [200000, 30000], [1000000, 120000]]) {
    it(`deaf until ${deafUntil / 1000} s, dings every ${gap / 1000} s`, async () => {
      const sim = makeSim();
      const deaf = (id: string, t: number) => id === '1' && t > 5000 && t < deafUntil;
      const br = makeBridge(sim, home(), { loseGroup: (id: string, t: number, who: string) => (who === 'NET' && t < 100000) || deaf(id, t), loseUni: (id: string, t: number) => deaf(id, t) });
      let deadA = false;
      effect.runBreathe(br.api.for('TVA', { dead: () => deadA }), ['1'], deps(sim));
      sim.at(4000, () => { deadA = true; });
      const R = br.api.for('TVR', {});
      const out: string[] = [];
      const stuck: string[] = [];
      (async () => {
        // After the dead run's declared lifetime (80 s for 3 lights since fix loop B).
        await sim.sleep(85000);
        for (let k = 0; k < 12; k++) {
          const r = await effect.runBreathe(R, ['1'], deps(sim));
          (r.stuck || []).forEach((s: any) => stuck.push(s.name));
          out.push(r.ignored ? r.reason : r.ran ? 'ran' : 'err');
          await sim.sleep(gap);
        }
      })();
      await sim.run();
      // Dings are never held up for long; the bulb is named once; it ends restored.
      expect(out.filter((o) => o === 'restoring').length).toBeLessThanOrEqual(2);
      expect(out.slice(3)).toEqual(out.slice(3).map(() => 'ran'));
      expect(stuck).toEqual(['L1']);
      expect(br.problems).toEqual([]);
      expect(br.exceptions).toEqual([]);
      expect(br.endProblems()).toEqual([]);
      expect(Object.keys(br.scenes).filter((id) => /^ringtv/.test(br.scenes[id].name) && !/^ringtv saved /.test(br.scenes[id].name))).toEqual([]);
    }, 60000);
  }

  it('a parked bulb sits the effect out (never adopted at bri 1), and its record never makes a ding wait', async () => {
    const h: any = home();
    const old = Math.floor(T0 / 1000) - 600;
    // Light 1 was left at bri 1 in its own colour; its own state is parked.
    h.lights['1'].bri = 1;
    h.scenes = { P: { name: 'ringtv parked ' + old + ' abcd', type: 'LightScene', lights: ['1'], lightstates: { '1': { on: true, bri: 254, xy: [0.4573, 0.41] } } } };
    const sim = makeSim();
    const br = makeBridge(sim, h, { loseGroup: (id: string) => id === '1', loseUni: (id: string) => id === '1' });
    let ups: any = null;
    const R0 = br.api.for('TVR', {});
    const R = { ...R0, post: (p: string, b: any) => { if (p === '/scenes' && /ringtv up/.test(b.name)) ups = b.lightstates; return R0.post(p, b); } };
    let r: any;
    effect.runBreathe(R, ['1'], deps(sim)).then((x: any) => { r = x; });
    await sim.run();
    expect(r).toMatchObject({ ran: true });
    expect(r.skipped.parked).toEqual(['1']);
    expect(Object.keys(ups)).not.toContain('1');
    expect(br.scenes.P).toBeDefined(); // still deaf: still parked
  });
});

describe('closure 1: two clean-ups at once (twoclean2)', () => {
  it('never two writers; one goes on; a later ding finds the lights back', async () => {
    const out: any[] = [];
    for (const lats of [[40, 1000], [1000, 40], [300, 300], [40, 40, 40], [40, 600, 1200]]) {
      for (let d = -2000; d <= 2000; d += 200) {
        const sim = makeSim();
        const br = makeBridge(sim, home(), { loseGroup: (_id: string, t: number, who: string) => who === 'NET' && t < 100000 });
        let deadA = false;
        effect.runBreathe(br.api.for('TVA', { dead: () => deadA }), ['1'], deps(sim));
        sim.at(5000, () => { deadA = true; });
        lats.forEach((lat, i) => { (async () => { await sim.sleep(120000 + (i ? d * i : 0)); await effect.cleanStale(br.api.for('TV' + (i + 1), { latency: lat }), deps(sim)); })(); });
        let rl: any = null;
        (async () => { await sim.sleep(260000); rl = await effect.runBreathe(br.api.for('TVR', {}), ['1'], deps(sim)); })();
        await sim.run();
        const w: any = {};
        br.log.forEach((l: string) => { const m = /^\[(TV\d)\] @(\d+) (LIGHT|GROUP)/.exec(l); if (m) { w[m[1]] = w[m[1]] || [Infinity, -Infinity]; w[m[1]][0] = Math.min(w[m[1]][0], +m[2]); w[m[1]][1] = Math.max(w[m[1]][1], +m[2]); } });
        const ks = Object.keys(w);
        let overlap = false;
        for (let a = 0; a < ks.length; a++) for (let b = a + 1; b < ks.length; b++) if (w[ks[a]][0] < w[ks[b]][1] && w[ks[b]][0] < w[ks[a]][1]) overlap = true;
        if (overlap || br.problems.length || br.exceptions.length || br.endProblems().length || !rl || rl.ignored) out.push({ lats, d, overlap, p: br.problems.slice(0, 1), end: br.endProblems().slice(0, 1), rl: rl && (rl.reason || 'ran') });
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 300000);
});
