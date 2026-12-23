// The third safety review's probes (scratchpad/r3: probe3, div, late2, netlost, stale2, clean2,
// clean3, gs/warm2), ported to run in the suite against ./sim/sim.cjs; plus a bridge power cut
// (recovery when it answers again) and the one-controller-TV claim. Every scenario checks every
// command each light really applied (see sim.cjs) and the end state.
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
const { makeSim, makeBridge, home } = req('./sim/sim.cjs');
const effect = req('../../services/ringtv-hue/effect.js');
const controller = req('../../services/ringtv-hue/controller.js');

const T0 = 1800000000000;

function runner(sim: any, br: any, who: string, o: any = {}) {
  let dead = false;
  if (o.dieAt !== undefined) sim.at(o.dieAt, () => { dead = true; br.log.push(`[${who}] @${o.dieAt} *** DIES ***`); });
  let api = br.api.for(who, { fault: o.fault, dead: () => dead, latency: o.latency });
  if (o.wrap) api = o.wrap(api, sim);
  const deps: any = {
    now: () => T0 + sim.t + (o.skew || 0),
    sleep: (ms: number) => (dead ? new Promise(() => {}) : sim.sleep(ms).then(() => (dead ? new Promise(() => {}) : undefined))),
    apiBase: '/api/KEY',

  };
  if (o.tvId) deps.tvId = o.tvId;
  if (o.claim) deps.claim = true;
  return (async () => {
    if (o.startAt) await sim.sleep(o.startAt);
    if (o.clean) { const c = await effect.cleanStale(api, deps).catch((e: any) => ({ err: e.message })); br.log.push(`[${who}] @${sim.t} cleanStale -> ${JSON.stringify(c)}`); }
    if (o.noRun) return { cleanOnly: true };
    return effect.runBreathe(api, o.groups || ['1'], deps);
  })();
}

async function scenario(init: any, setup: any = {}) {
  const sim = makeSim();
  const br = makeBridge(sim, init || home(), setup.bridge || {});
  (setup.users || []).forEach((u: any) => br.user(u[0], u[1], u[2]));
  const results: any[] = [];
  const ps = (setup.runners || [{}]).map((r: any, i: number) =>
    runner(sim, br, r.who || 'TV' + (i + 1), r).then((x: any) => { results[i] = x; }, (e: any) => { results[i] = { threw: e.message }; }));
  await sim.run();
  await Promise.race([Promise.all(ps), new Promise((r) => setTimeout(r, 50))]);
  return { problems: br.problems.concat(br.endProblems()) as string[], exceptions: br.exceptions as string[], results, br, sim };
}

/** A bridge holding the items of a run that ended long ago (lights already back). */
function staleHome(stampAgeS = 600) {
  const h: any = home();
  const old = Math.floor(T0 / 1000) - stampAgeS;
  h.groups['3'] = { name: 'ringtv tmp ' + old, type: 'LightGroup', lights: ['1', '2', '3'] };
  h.scenes = {
    oldup: { name: 'ringtv up ' + old, type: 'GroupScene', group: '3', lightstates: { '1': { bri: 254, transitiontime: 10 }, '2': { bri: 120, transitiontime: 10 }, '3': { bri: 200, transitiontime: 10 } } },
    oldown: { name: 'ringtv own ' + old, type: 'GroupScene', group: '3', lightstates: { '1': { xy: [0.4573, 0.41], transitiontime: 10 }, '2': { ct: 367, transitiontime: 10 }, '3': { xy: [0.3227, 0.329], transitiontime: 10 } } },
  };
  return h;
}

function bigHome(n: number) {
  const h: any = home();
  h.groups['1'].lights = [];
  for (let i = 1; i <= n; i++) { h.lights[String(10 + i)] = { on: true, bri: 200 - i, colormode: 'xy', xy: [0.4573, 0.41], reachable: true }; h.groups['1'].lights.push(String(10 + i)); }
  return h;
}

/**
 * The one exception the rulings allow: a light that never got a dim (both group dims lost while
 * its late report said "dim", or the bridge down during the net's dims) takes its own colour as a
 * smooth 1 s fade. Nothing instant, ever.
 */
const onlyAllowed = (ex: string[]) => ex.filter((e) => !/colour fade while bright/.test(e) || !/"transitiontime":10/.test(e));
const ran = (r: any) => r.results.filter((x: any) => x && x.ran).length;
const report = (name: string, r: any, more: any = {}) => ({ name, problems: r.problems, exceptions: r.exceptions, threw: r.results.filter((x: any) => x && x.threw).map((x: any) => x.threw), ...more });
/** Per-command problems only (for homes where the sim's "saved" state is the blue one a dead run left). */
const perCommand = (ps: string[]) => ps.filter((x) => !/^light \d+:/.test(x) && !/colour other than|above its own/.test(x));

describe('third review: two TVs and stale items (New-1, New-5)', () => {
  it('coldRace: one TV rings while another cold-starts and cleans the same stale items', async () => {
    const out: any[] = [];
    for (let d = -400; d <= 1200; d += 10) {
      for (const lat of [20, 40, 80]) {
        const runners: any[] = [{ who: 'TV1', latency: lat }, { who: 'TV2', clean: true, latency: lat }];
        if (d < 0) runners[0].startAt = -d; else runners[1].startAt = d;
        const r = await scenario(staleHome(), { runners });
        if (r.problems.length || r.exceptions.length || ran(r) > 1) out.push(report(`d=${d} lat=${lat}`, r, { ran: ran(r) }));
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 120000);

  it('warmRace: two warm TVs both clean the same stale items from what they read', async () => {
    for (const gs of [false, true]) {
      const out: any[] = [];
      for (let d = 0; d <= 1200; d += 10) {
        for (const lat of [20, 40, 80]) {
          const r = await scenario(staleHome(), { bridge: { groupDeleteDeletesScenes: gs }, runners: [{ who: 'TV1', latency: lat }, { who: 'TV2', startAt: d, latency: lat }] });
          if (r.problems.length || r.exceptions.length || ran(r) > 1) out.push(report(`gs=${gs} d=${d} lat=${lat}`, r, { ran: ran(r) }));
        }
      }
      expect(out.slice(0, 3)).toEqual([]);
    }
  }, 120000);

  it('div: two TVs on stale items with a refusal or timeout at any call 8–40 on either', async () => {
    const out: any[] = [];
    for (const diff of [false, true]) {
      for (const d of [20, 60, 100, 200, 300, 500]) {
        for (const kind of ['refuse', 'timeout', 'timeout-applied']) {
          for (let k = 8; k <= 40; k++) {
            for (const who of [0, 1]) {
              const runners: any[] = [{ who: 'TV1', latency: 40 }, { who: 'TV2', startAt: d, latency: 40, groups: diff ? ['1', '2'] : ['1'] }];
              runners[who].fault = (c: any) => (c.n === k ? kind : undefined);
              const r = await scenario(staleHome(), { runners });
              if (r.problems.length || r.exceptions.length || ran(r) > 1) out.push(report(`diff=${diff} d=${d} ${kind}@${k} on TV${who + 1}`, r, { ran: ran(r) }));
            }
          }
        }
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 300000);

  it('clean2/clean3: a dead run left lights Ring blue (bright or dim); a run and a clean-up meet', async () => {
    const out: any[] = [];
    for (let d = 0; d <= 4000; d += 25) {
      for (const mode of ['run+run', 'run+cold']) {
        for (const bri of [254, 1]) {
          const h = staleHome();
          ['1', '3'].forEach((id) => { h.lights[id].xy = [0.1578, 0.2248]; h.lights[id].bri = bri; });
          h.own = { '1': { colormode: 'xy', xy: [0.4573, 0.41] }, '3': { colormode: 'xy', xy: [0.3227, 0.329] } }; // their own colours (the dead run's scenes)
          const r = await scenario(h, { runners: [{ who: 'TV1' }, { who: 'TV2', startAt: d, clean: mode === 'run+cold' }] });
          const pr = perCommand(r.problems);
          if (pr.length || r.exceptions.length || ran(r) > 1) out.push(report(`d=${d} ${mode} bri=${bri}`, { ...r, problems: pr }, { ran: ran(r) }));
        }
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 300000);
});

describe('third review: the net and deletes (New-2, New-3, New-4)', () => {
  it('partialNet: a net delete times out (and the retry finds it gone) or is refused twice; a person changes a light later', async () => {
    const out: any[] = [];
    for (const w of [0, 1, 2, 3]) {
      for (const kind of ['timeout-applied', 'refuse2']) {
        for (const uc of [null, { xy: [0.6, 0.3], bri: 254 }, { xy: [0.6, 0.3], bri: 60 }, { bri: 40 }, { on: false }]) {
          let seen = 0;
          const fault = (c: any) => {
            if (c.method === 'DELETE' && /^\/schedules\//.test(c.path)) {
              const k = seen++;
              if (kind === 'timeout-applied' && k === w) return 'timeout-applied';
              if (kind === 'refuse2' && (k === w || k === w + 1)) return 'refuse';
            }
            return undefined;
          };
          const users = uc ? [[30000, '1', { transitiontime: 10, ...uc }]] : [];
          const r = await scenario(null, { runners: [{ fault }], users });
          if (r.problems.length || r.exceptions.length) out.push(report(`del#${w} ${kind} user=${JSON.stringify(uc)}`, r));
        }
      }
    }
    expect(out).toEqual([]);
  }, 60000);

  it('a rival\'s temporary group that appears while the net is being made stops the run before its first light command', async () => {
    for (const at of [160, 200, 260, 320]) {
      const sim = makeSim();
      const br = makeBridge(sim, home(), {});
      // Another TV's (or clean-up's) fresh temporary group shows up mid set-up.
      sim.at(at, () => { br.groups['77'] = { name: 'ringtv tmp ' + Math.floor((T0 + at) / 1000) + ' zzzz', type: 'LightGroup', lights: ['1'] }; });
      let res: any;
      effect.runBreathe(br.api.for('TV1'), ['1'], { now: () => T0 + sim.t, sleep: (ms: number) => sim.sleep(ms), apiBase: '/api/KEY' }).then((x: any) => { res = x; });
      await sim.run();
      expect({ at, ignored: res.ignored, reason: res.reason }).toEqual({ at, ignored: true, reason: 'busy' });
      expect(br.log.filter((l: string) => /^\[TV1\] light/.test(l))).toEqual([]);
      expect(Object.keys(br.schedules)).toEqual([]);
    }
  });

  it('the temporary group cannot be deleted: everything is kept and the net still runs whole', async () => {
    const r = await scenario(null, { runners: [{ fault: (c: any) => (c.method === 'DELETE' && /^\/groups\//.test(c.path) ? 'refuse' : undefined) }] });
    expect(report('group kept', r)).toEqual(report('group kept', { ...r, problems: [], exceptions: [] }));
    expect(r.results[0]).toMatchObject({ kept: true });
  });

  it('lateNet: a slow bridge, late reads and timeouts never bring our commands within 2 s of the net', async () => {
    const out: any[] = [];
    for (const lag of [0, 500, 1000, 1500, 2000, 3000]) {
      for (const frac of [0, 500, 999]) {
        for (const lat of [40, 150, 300]) {
          for (const nTo of [0, 1, 2, 3, 4]) {
            for (const at of [3, 5, 8]) {
              const lagged: any = {};
              const wrap = (api: any, sim: any) => ({ ...api, get: (p: string) => api.get(p).then((x: any) => (p === '/lights' && !lagged.done ? (lagged.done = true, sim.sleep(lag).then(() => x)) : x)) });
              let k = 0;
              const fault = (c: any) => { if (c.method === 'PUT' && /action$/.test(c.path)) { k++; if (k >= at && k < at + nTo) return 'timeout-applied'; } return undefined; };
              const r = await scenario(bigHome(12), { bridge: { bridgeClock: T0 + frac }, runners: [{ wrap, latency: lat, fault }] });
              const netM = (r.br.log.find((l: string) => /^\[NET\] @\d+ schedule/.test(l)) || '').match(/@(\d+)/);
              const ours = r.br.log.filter((l: string) => /^\[TV1\] light \d+ @\d+ (group|scene|light) /.test(l)).map((l: string) => Number(l.match(/@(\d+)/)![1]));
              const close = netM && ours.length && Number(netM[1]) - Math.max(...ours) < 2000;
              if (r.problems.length || r.exceptions.length || close) out.push(report(`lag=${lag} frac=${frac} lat=${lat} timeouts=${nTo}@${at}`, r, { close }));
            }
          }
        }
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 300000);

  it('late2: late first read, refusals and timeouts in a row on 3 or 8 lights', async () => {
    const out: any[] = [];
    for (const nL of [3, 8]) {
      for (const lag of [1000, 2000, 3000, 4000]) {
        for (const frac of [0, 999]) {
          for (const lat of [40, 200]) {
            for (const nTo of [2, 3, 5]) {
              for (let at = 1; at <= 30; at += 3) {
                for (const kind of ['timeout', 'timeout-applied']) {
                  const lagged: any = {};
                  const wrap = (api: any, sim: any) => ({ ...api, get: (q: string) => api.get(q).then((x: any) => (q === '/lights' && !lagged.done ? (lagged.done = true, sim.sleep(lag).then(() => x)) : x)) });
                  let k = 0;
                  const fault = (c: any) => { if (c.method === 'PUT') { k++; if (k >= at && k < at + nTo) return kind; } return undefined; };
                  const r = await scenario(bigHome(nL), { bridge: { bridgeClock: T0 + frac }, runners: [{ wrap, latency: lat, fault }] });
                  if (r.problems.length || r.exceptions.length) out.push(report(`nL=${nL} lag=${lag} frac=${frac} lat=${lat} ${kind} ${nTo}@${at}`, r));
                }
              }
            }
          }
        }
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
  }, 600000);

  it('netlost: the TV dies at any moment and the net\'s first dim is lost: its second dim covers it', async () => {
    const out: any[] = [];
    for (let die = 1000; die <= 18000; die += 250) {
      const r = await scenario(null, { bridge: { loseGroup: (id: string, t: number, who: string) => who === 'NET' && id === '1' && t < 41000 }, runners: [{ dieAt: die }] });
      if (r.problems.length || r.exceptions.length) out.push(report(`die=${die}`, r));
    }
    expect(out).toEqual([]);
  }, 60000);

  it('the net\'s timers count from when the bridge gets them, so they never run early (even made slowly)', async () => {
    for (const late of [0, 700, 3000]) {
      const r = await scenario(null, { bridge: { timerLateMs: late }, runners: [{ dieAt: 6000, latency: 300 }] });
      const made = r.br.log.filter((l: string) => / SCHEDULE /.test(l)).map((l: string) => Number(l.match(/@(\d+)/)![1]));
      const fired = r.br.log.filter((l: string) => /^\[NET\] @\d+ schedule/.test(l)).map((l: string) => Number(l.match(/@(\d+)/)![1]));
      expect(fired).toHaveLength(4);
      // The dim made last fires 40 s after it was made, or later.
      expect(Math.min(...fired)).toBeGreaterThanOrEqual(Math.max(...made) + 40000);
      expect(report(`late ${late}`, r)).toEqual(report(`late ${late}`, { ...r, problems: [], exceptions: [] }));
    }
  });

  it('stale2: light 1 reports late while it misses group commands near the end', async () => {
    const out: any[] = [];
    let allowed = 0;
    for (let lag = 500; lag <= 8000; lag += 250) {
      for (const lose of [[9500, 11300], [9000, 11300], [9500, 12000], [11000, 14000], [12000, 16000]]) {
        const r = await scenario(null, { bridge: { report: (id: string, t: number) => (id === '1' ? Math.max(0, t - lag) : null), loseGroup: (id: string, t: number, who: string) => who === 'TV1' && id === '1' && t >= lose[0] && t <= lose[1] } });
        if (r.exceptions.length) allowed++;
        if (r.problems.length || onlyAllowed(r.exceptions).length) out.push(report(`lag=${lag} lose=${lose}`, r));
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
    expect(allowed).toBeLessThan(40); // of 155: only where both dims are lost and the report is late
  }, 120000);

  it('keptUser: a run that cannot confirm keeps its net; a later change is only ever undone safely', async () => {
    const out: any[] = [];
    for (const ut of [5000, 20000, 39000, 41000, 43000, 47000]) {
      for (const uc of [{ on: false }, { xy: [0.6, 0.3], bri: 254 }, { bri: 30 }, { ct: 200 }]) {
        let reads = 0;
        const fault = (c: any) => (c.method === 'GET' && c.path === '/lights' && ++reads > 1 ? 'refuse' : undefined);
        const r = await scenario(null, { runners: [{ fault }], users: [[ut, '1', { transitiontime: 10, ...uc }]] });
        // The trade-off of keeping the net (documented): a change made after the effect may be undone.
        const pr = r.problems.filter((p) => !/user's brightness .* not kept|second (drop|rise) within 2 s/.test(p));
        if (pr.length || r.exceptions.length) out.push(report(`t=${ut} ${JSON.stringify(uc)}`, { ...r, problems: pr }));
      }
    }
    expect(out).toEqual([]);
  }, 60000);
});

describe('a bridge power cut mid-effect (round 4: one recovery path)', () => {
  it('the run keeps its items; once the bridge is back, the next ding (after the run is stale) puts the lights back first', async () => {
    const out: any[] = [];
    for (const down of [2000, 4000, 7000, 10000, 13000]) {
      for (const up of [20000, 45000, 90000, 300000, 590000]) {
        const ding = Math.max(up, 60000) + 5000;
        const r = await scenario(null, { bridge: { down: (t: number) => t >= down && t < up }, runners: [{ who: 'TV1' }, { who: 'TV1', startAt: ding }] });
        if (r.problems.length || onlyAllowed(r.exceptions).length) out.push(report(`down ${down}–${up}, ding ${ding}`, r));
      }
    }
    expect(out).toEqual([]);
  }, 120000);

  it('there is no recovery of its own in the background: nothing is sent after the run answers', async () => {
    const r = await scenario(null, { bridge: { down: (t: number) => t >= 4000 } });
    const answeredAt = r.results[0].totalMs;
    const after = r.br.log.filter((l: string) => /^\[TV1\] @(\d+)/.test(l) && Number(l.match(/@(\d+)/)![1]) > answeredAt + 100);
    // Fix loop B: only the late check's two reads (each /lights, /groups, /config; round 4: each
    // tried twice more when it fails), once the net is done; it never writes, and it leaves the
    // lights of a kept group to the net and clean-up.
    expect(after.every((l: string) => / UNREACHABLE GET \/(lights|groups|config|scenes)$/.test(l))).toBe(true);
    expect(after.length).toBeLessThanOrEqual(2 * 3 * 3 + 2); // (+ the saved record's expiry reads, task 30)
    expect(r.results[0]).toMatchObject({ ran: true, kept: true });
  });
});
describe('one controller TV per bridge', () => {
  async function onBridge(fn: (api: any, br: any, sim: any) => Promise<any>, init?: any) {
    const sim = makeSim();
    const br = makeBridge(sim, init || home(), {});
    let result: any;
    fn(br.api.for('TV'), br, sim).then((x) => { result = x; }, (e) => { result = { threw: e.message }; });
    await sim.run();
    return { result, br, sim };
  }
  const claims = (br: any) => Object.keys(br.sensors).filter((id) => br.sensors[id].name === 'ringtv controller').map((id) => br.sensors[id].uniqueid);

  it('the first TV to turn it on becomes the controller (a CLIP generic status sensor)', async () => {
    const { result, br } = await onBridge((api) => controller.claim(api, 'TVA'));
    expect(result).toEqual({ status: 'mine' });
    const s: any = Object.values(br.sensors)[0];
    expect(s).toMatchObject({ name: 'ringtv controller', type: 'CLIPGenericStatus', uniqueid: 'ringtv-TVA' });
  });

  it('another TV sees a fresh controller: "set up on another TV"; "Use this TV instead" takes over', async () => {
    const { result, br } = await onBridge(async (api) => {
      await controller.claim(api, 'TVA');
      const b = await controller.claim(api, 'TVB');
      const isA = await controller.isController(api, 'TVA');
      const forced = await controller.claim(api, 'TVB', { force: true });
      return { b, isA, forced, isA2: await controller.isController(api, 'TVA'), isB: await controller.isController(api, 'TVB') };
    });
    expect(result.b.status).toBe('other');
    expect(result.isA).toBe(true);
    expect(result.forced).toEqual({ status: 'mine' });
    expect(result.isA2).toBe(false);
    expect(result.isB).toBe(true);
    expect(claims(br)).toEqual(['ringtv-TVB']);
  });

  it('a stale claim (no heartbeat for FRESH_S, 3 minutes, on the bridge clock) is taken over without asking', async () => {
    expect(controller.FRESH_S).toBe(180);
    const { result, br } = await onBridge(async (api, _br, sim) => {
      await controller.claim(api, 'TVA');
      await sim.sleep(2 * 60 * 1000);
      const early = await controller.claim(api, 'TVB');
      await sim.sleep(2 * 60 * 1000);
      return { early, late: await controller.claim(api, 'TVB') };
    });
    expect(result.early.status).toBe('other');
    expect(result.late).toEqual({ status: 'mine' });
    expect(claims(br)).toEqual(['ringtv-TVB']);
  });

  /** TV B, app open with the feature on, heartbeats every minute; when does it first become the controller? */
  async function takeOverAt(aLetsGo: boolean) {
    let at = -1;
    let aLastBeat = -1;
    const { br } = await onBridge(async (api, _br, sim) => {
      await controller.claim(api, 'TVA');
      for (let i = 0; i < 3; i++) { await sim.sleep(60000); await controller.claim(api, 'TVA'); }
      aLastBeat = sim.t;
      // A is hidden: it lets go (I-1), or (standby) the release never gets out.
      if (aLetsGo) await controller.release(api, 'TVA');
      for (let i = 0; i < 10 && at < 0; i++) {
        const b = await controller.claim(api, 'TVB');
        if (b.status === 'mine') at = sim.t - aLastBeat;
        else await sim.sleep(60000);
      }
    });
    return { at, br };
  }

  it('I-1: TV A hidden lets go, so TV B takes over at its next heartbeat (within a minute)', async () => {
    const { at, br } = await takeOverAt(true);
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBeLessThanOrEqual(60000);
    expect(claims(br)).toEqual(['ringtv-TVB']);
  });

  it('I-1: TV A put in standby without letting go: TV B takes over within FRESH_S plus one heartbeat, not before', async () => {
    const { at, br } = await takeOverAt(false);
    expect(at).toBeGreaterThanOrEqual(controller.FRESH_S * 1000);
    expect(at).toBeLessThanOrEqual(controller.FRESH_S * 1000 + 60000);
    expect(claims(br)).toEqual(['ringtv-TVB']);
  });

  it('the heartbeat keeps a claim fresh; turning off (release) removes only our own', async () => {
    const { result, br } = await onBridge(async (api, _br, sim) => {
      await controller.claim(api, 'TVA');
      for (let i = 0; i < 12; i++) { await sim.sleep(60000); await controller.claim(api, 'TVA'); } // 12 minutes of heartbeats
      const b = await controller.claim(api, 'TVB');
      await controller.release(api, 'TVB'); // not B's: nothing happens
      const stillA = await controller.isController(api, 'TVA');
      await controller.release(api, 'TVA');
      return { b, stillA };
    });
    expect(result.b.status).toBe('other');
    expect(result.stillA).toBe(true);
    expect(claims(br)).toEqual([]);
  });

  it('two TVs claiming at the same moment: exactly one is the controller', async () => {
    for (const off of [0, 10, 40, 100]) {
      const sim = makeSim();
      const br = makeBridge(sim, home(), {});
      const res: any[] = [];
      controller.claim(br.api.for('A'), 'TVA').then((x: any) => { res[0] = x; });
      sim.sleep(off).then(() => controller.claim(br.api.for('B'), 'TVB')).then((x: any) => { res[1] = x; });
      await sim.run();
      expect({ off, mine: res.filter((x) => x.status === 'mine').length }).toEqual({ off, mine: 1 });
      expect(claims(br)).toHaveLength(1);
    }
  });

  it('only the controller acts: a ding or Test on another TV does nothing, and two TVs never run together', async () => {
    const init: any = home();
    init.sensors = { '50': { name: 'ringtv controller', type: 'CLIPGenericStatus', uniqueid: 'ringtv-TVA', state: { status: 1, lastupdated: new Date(T0).toISOString().slice(0, 19) } } };
    const r = await scenario(init, { runners: [{ who: 'A', tvId: 'TVA' }, { who: 'B', tvId: 'TVB', startAt: 0 }, { who: 'B2', tvId: 'TVB', claim: true, startAt: 30000 }] });
    expect(r.results[0]).toMatchObject({ ran: true });
    expect(r.results[1]).toMatchObject({ ran: false, ignored: true, reason: 'not-controller' });
    expect(r.results[2]).toMatchObject({ ran: false, ignored: true, reason: 'not-controller' });
    expect(r.br.log.filter((l: string) => /^\[B2?\] (light|@\d+ (GROUP|LIGHT))/.test(l))).toEqual([]);
    expect(r.problems).toEqual([]);
  });

  it('Test on a TV with the feature off claims first when nobody else is the controller', async () => {
    const r = await scenario(null, { runners: [{ who: 'A', tvId: 'TVA', claim: true }] });
    expect(r.results[0]).toMatchObject({ ran: true });
    expect(r.problems).toEqual([]);
  });
});
