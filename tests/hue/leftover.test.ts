// Task 30: the "ringtv saved" record a run leaves goes once the run's late check is over and the
// record is REMEMBER_MS old (spec item 7), unless a newer run has started (it owns the records).
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
const { makeSim, makeBridge, home } = req('./sim/sim.cjs');
const effect = req('../../services/ringtv-hue/effect.js');

const T0 = 1800000000000;
const deps = (sim: any, memory: any, extra: any = {}) => ({ now: () => T0 + sim.t, sleep: (ms: number) => sim.sleep(ms), apiBase: '/api/KEY', memory, ...extra });
const savedIds = (br: any) => Object.keys(br.scenes).filter((id) => /^ringtv saved /.test(br.scenes[id].name));

describe('task 30: the leftover "ringtv saved" scene', () => {
  it('after a run and its late check, with no new run, no record is left (in memory either), and the service is held until then', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    const memory: any = {};
    let held = 0;
    let released = 0;
    effect.runBreathe(br.api.for('TV', {}), ['1'], deps(sim, memory, { hold: () => { held++; return Promise.resolve(() => { released++; }); } }));
    await sim.run(40000);
    expect(savedIds(br)).toHaveLength(1);
    await sim.run();
    expect(savedIds(br)).toEqual([]);
    expect(Object.keys(memory.saved || {})).toEqual([]);
    expect(held).toBe(released);
    expect(br.problems.concat(br.endProblems(), br.exceptions)).toEqual([]);
  });

  it('a run starting meanwhile keeps its own record; the old timer deletes nothing of it', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    const memory: any = {};
    let second: any = null;
    let bEnd = 0;
    (async () => {
      await effect.runBreathe(br.api.for('TV', {}), ['1'], deps(sim, memory));
      await sim.sleep(10000);
      second = await effect.runBreathe(br.api.for('TV', {}), ['1'], deps(sim, memory));
      bEnd = sim.t;
    })();
    for (let g = 1; g < 200 && !bEnd; g++) await sim.run(g * 1000);
    expect(bEnd).toBeGreaterThan(0);
    const mine = savedIds(br);
    expect(mine).toHaveLength(1);
    // Past the moment A's own record would have expired, B's is still there (B's check is going).
    await sim.run(bEnd + 20000); // (sim time only moves with events)
    expect(savedIds(br)).toEqual(mine);
    expect(second).toMatchObject({ ran: true });
    await sim.run();
    expect(savedIds(br)).toEqual([]);
    expect(br.problems.concat(br.exceptions)).toEqual([]);
  });

  it('a failed delete does not throw, and leaves the record for cleanStale', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    const api = br.api.for('TV', {});
    const bad = { ...api, del: (p: string) => (/^\/scenes\//.test(p) ? Promise.reject(new Error('boom')) : api.del(p)) };
    let threw: any = null;
    const p = effect.runBreathe(bad, ['1'], deps(sim, {})).catch((e: any) => { threw = e; });
    await sim.run();
    await p;
    expect(threw).toBeNull();
    expect(savedIds(br)).toHaveLength(1);
  });
});
