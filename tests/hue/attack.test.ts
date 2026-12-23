// The second safety reviewer's adversarial scenarios (scratchpad/huecheck/attack.cjs), ported to run
// in the suite against the simulator in ./sim/sim.cjs: real (linear) fades, late and frozen reports,
// lost broadcasts, unicasts answered OK but lost, refusals and 6 s timeouts at any call, two TVs
// with skewed clocks, a TV that dies mid-effect, people changing lights, failing reads.
// The simulator checks every command each light really applied (see sim.cjs `apply`): no instant
// change, no fade under 1 s, at most one rise and one drop per 2 s, colour changes only at bri <= 2
// and never mid-fade, Ring blue or own colour (or the user's), off lights stay off, never above its
// own brightness; and at the end: the saved state or the user's change, never left Ring blue.
// The one allowed exception (a 1 s colour fade on a light never confirmed dim) is listed apart and
// must not happen in any of these scenarios.
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
const { makeSim, makeBridge, home, colKey } = req('./sim/sim.cjs');
/** The night light a person sets in the users sweep (a third colour). */
const NIGHT = 'xy:0.5610,0.4042';
const effect = req('../../services/ringtv-hue/effect.js');

const T0 = 1800000000000; // epoch ms at sim time 0 (the TV clocks; the bridge has its own)

function runner(sim: any, br: any, who: string, o: any = {}) {
  let dead = false;
  if (o.dieAt !== undefined) sim.at(o.dieAt, () => { dead = true; br.log.push(`[${who}] @${o.dieAt} *** SERVICE DIES ***`); });
  const api = br.api.for(who, { fault: o.fault, dead: () => dead, latency: o.latency });
  const deps = {
    now: () => T0 + sim.t + (o.skew || 0),
    sleep: (ms: number) => (dead ? new Promise(() => {}) : sim.sleep(ms).then(() => (dead ? new Promise(() => {}) : undefined))),
    apiBase: '/api/KEY',
  };
  return (async () => {
    if (o.startAt) await sim.sleep(o.startAt);
    if (o.clean) await effect.cleanStale(api, deps).catch(() => {});
    return effect.runBreathe(api, o.groups || ['1'], deps);
  })();
}

async function scenario(setup: any = {}, init?: any) {
  const sim = makeSim();
  const br = makeBridge(sim, init || home(), setup.bridge || {});
  (setup.users || []).forEach((u: any) => br.user(u[0], u[1], u[2]));
  const results: any[] = [];
  const ps = (setup.runners || [{}]).map((r: any, i: number) =>
    runner(sim, br, r.who || 'TV' + (i + 1), r).then((x: any) => { results[i] = x; }, (e: any) => { results[i] = { threw: e.message }; }));
  await sim.run();
  await Promise.race([Promise.all(ps), new Promise((r) => setTimeout(r, 50))]);
  const problems: string[] = br.problems.concat(br.endProblems());
  const left = Object.keys(br.groups).filter((g) => /^ringtv/.test(br.groups[g].name)).length +
    Object.keys(br.scenes).filter((s) => /^ringtv/.test(br.scenes[s].name) && !/^ringtv saved /.test(br.scenes[s].name)).length; // the last run's saved states stay a while
  return { problems, exceptions: br.exceptions as string[], results, left, schedules: Object.keys(br.schedules).length, br };
}

/** Problems and exceptions only (what must be empty), with the scenario name for a readable diff. */
const bad = (name: string, r: { problems: string[]; exceptions: string[]; results: any[] }) => ({
  name,
  problems: r.problems,
  exceptions: r.exceptions,
  threw: r.results.filter((x) => x && x.threw).map((x) => x.threw),
});
const clean = (name: string) => ({ name, problems: [], exceptions: [], threw: [] });

describe('attack scenarios (second safety review)', () => {
  it('baseline: one ding, the lights breathe and come back exactly; nothing left behind', async () => {
    const r = await scenario();
    expect(bad('baseline', r)).toEqual(clean('baseline'));
    expect(r.results[0]).toMatchObject({ ran: true });
    expect(r.left).toBe(0);
    expect(r.schedules).toBe(0);
  });

  it('faults: a refusal, a timeout or a timeout-after-apply at any call 1–70 (and a second one soon after)', async () => {
    const out: any[] = [];
    for (const kind of ['refuse', 'timeout', 'timeout-applied']) {
      for (let k = 1; k <= 70; k++) {
        for (const k2 of [0, 1, 2, 3, 5]) {
          const name = `${kind} at call ${k}` + (k2 ? ` and ${k + k2}` : '');
          const r = await scenario({ runners: [{ fault: (c: any) => (c.n === k || (k2 && c.n === k + k2) ? kind : undefined) }] });
          if (r.problems.length || r.exceptions.length || r.schedules) out.push({ ...bad(name, r), schedules: r.schedules });
        }
      }
    }
    expect(out.slice(0, 5)).toEqual([]);
  }, 120000);

  it('lost: light 1 misses any one group command, and any one of its unicasts is answered OK but lost', async () => {
    const out: any[] = [];
    for (let g = 1; g <= 14; g++) {
      for (let u = 0; u <= 6; u++) {
        let gc = 0; let uc = 0;
        const name = `misses group cmd ${g}` + (u ? ` + unicast #${u} lost` : '');
        const r = await scenario({ bridge: { loseGroup: (id: string) => id === '1' && ++gc === g, loseUni: (id: string) => id === '1' && u > 0 && ++uc === u } });
        if (r.problems.length || r.exceptions.length) out.push(bad(name, r));
      }
    }
    expect(out.slice(0, 5)).toEqual([]);
  }, 60000);

  it('stale: light 1 reports 1.5–12 s late, with or without a lost group command', async () => {
    const out: any[] = [];
    for (const lag of [1500, 2500, 3500, 5000, 8000, 12000]) {
      for (let g = 0; g <= 14; g++) {
        let gc = 0;
        const name = `reports ${lag} ms late` + (g ? `, misses group cmd ${g}` : '');
        const r = await scenario({ bridge: { report: (id: string, t: number) => (id === '1' && t > 300 ? Math.max(0, t - lag) : null), loseGroup: (id: string) => id === '1' && g > 0 && ++gc === g } });
        if (r.problems.length || r.exceptions.length) out.push(bad(name, r));
      }
    }
    expect(out.slice(0, 5)).toEqual([]);
  }, 60000);

  it('frozen: light 1\'s reports freeze at its state at any moment (light 12 on the TV), with or without a lost group command', async () => {
    const out: any[] = [];
    for (const from of [500, 1200, 1700, 2800, 4000, 4500, 6000, 6700, 8900, 9500, 12000, 14000]) {
      for (let g = 0; g <= 14; g++) {
        let gc = 0;
        const name = `frozen at ${from} ms` + (g ? `, misses group cmd ${g}` : '');
        const r = await scenario({ bridge: { report: (id: string, t: number) => (id === '1' && t > from ? from : null), loseGroup: (id: string) => id === '1' && g > 0 && ++gc === g } });
        // Closure (N5-2): a colour goes only after a read at bri <= 2. Frozen at a bright state, light 1
        // can never be read dim again, so it takes no colour: it is left as it really is, dim (bri 1,
        // Ring blue or its own colour), never changed while bright. Anything else is a problem.
        const frozenBright = r.br.stateAt('1', from).bri > 2;
        const end = r.br.stateAt('1', 1e12);
        const p = r.problems.filter((x: string) => !(frozenBright && end.bri <= 2 && /^light 1: (LEFT RING BLUE \(bri 1\)|ended true 1 )/.test(x)));
        if (p.length || r.exceptions.length) out.push(bad(name, { ...r, problems: p }));
      }
    }
    expect(out.slice(0, 5)).toEqual([]);
  }, 60000);

  it('two TVs: never both run, whatever their clocks say (the bridge clock decides), and nothing breaks a limit', async () => {
    const out: any[] = [];
    for (const skew of [0, 5000, -5000, 60000, 119000, 125000, -125000, 600000]) {
      for (const off of [0, 10, 30, 45, 60, 100, 300, 2000, 4000, 9000]) {
        for (const lat of [40, 400]) {
          const name = `B starts ${off} ms later, clock ${skew} ms off, latency ${lat}`;
          const r = await scenario({ runners: [{ who: 'A' }, { who: 'B', startAt: off, skew, latency: lat }] });
          const both = r.results.filter((x) => x && x.ran).length;
          if (r.problems.length || r.exceptions.length || both > 1) out.push({ ...bad(name, r), both });
        }
      }
    }
    expect(out.slice(0, 5)).toEqual([]);
  }, 60000);

  it('death: a TV switched off mid-effect; the bridge\'s own safety net puts the lights back; a later ding elsewhere is safe', async () => {
    const out: any[] = [];
    for (const dieAt of [300, 1200, 2500, 3000, 5000, 9500, 13000, 16000]) {
      for (const later of [30000, 70000, 130000]) {
        for (const clean2 of [false, true]) {
          const name = `A dies at ${dieAt}; B rings at ${later}${clean2 ? ' after clean-up' : ''}`;
          const r = await scenario({ runners: [{ who: 'A', dieAt }, { who: 'B', startAt: later, clean: clean2 }] });
          if (r.problems.length || r.exceptions.length) out.push(bad(name, r));
        }
      }
    }
    expect(out.slice(0, 5)).toEqual([]);
  }, 60000);

  it('a dead run from long ago, a live run, and a third TV cleaning up during it', async () => {
    for (const bStart of [1000, 3000, 4500, 6000, 12000]) {
      const name = `old run dead at 2.5 s; A rings at 600 s; B cleans at 600 s + ${bStart}`;
      const r = await scenario({ runners: [{ who: 'OLD', dieAt: 2500 }, { who: 'A', startAt: 600000 }, { who: 'B', startAt: 600000 + bStart, clean: true, groups: [] }] });
      expect(bad(name, r)).toEqual(clean(name));
    }
  });

  it('users: off, red, a bri-1 night light, red at 180 — at any moment, during or after the effect — are kept (the night light: kept or put back to its own colour, never bright in the night colour)', async () => {
    const out: any[] = [];
    const acts: Array<[string, any]> = [['off', { on: false }], ['red', { xy: [0.6, 0.3] }], ['nightlight bri1', { bri: 1, xy: [0.561, 0.4042] }], ['red bri 180', { xy: [0.6, 0.3], bri: 180 }]];
    const races: string[] = [];
    let n = 0;
    for (const [nm, cmd] of acts) {
      for (let t = 200; t <= 30000; t += 100) {
        n++;
        const name = `${nm} on light 1 at ${t}`;
        const r = await scenario({ users: [[t, '1', cmd]] });
        // Fix loop B (spec item 9): a light at bri <= 2 in a third colour is a fade the bulb reported
        // half-way, not a person's change: it sits the run out and the late check may put it back
        // (its own colour at bri 1, then up). So the night light ends as the person set it or at its
        // own state. A rise of ours while it shows the night colour is a simulator problem (RAISED
        // IN A THIRD COLOUR), except a collision (the person's change under 60 ms before ours was
        // sent), which round 3 accepts: it then stays at its own brightness in the night colour.
        if (nm === 'nightlight bri1') {
          const end = r.br.stateAt('1', 1e12);
          const endOk = (end.bri === 1 && colKey(end) === NIGHT) || (end.bri === 254 && colKey(end) === colKey({ colormode: 'xy', xy: [0.4573, 0.41] }));
          const collided = r.br.collisions.length > 0;
          if (collided) races.push(name + ' (a rise already sent: stays 254 in the night colour, accepted)');
          if (!(endOk || (collided && end.bri === 254 && colKey(end) === NIGHT))) out.push({ name, end: [end.bri, colKey(end)], collisions: r.br.collisions.slice(0, 1) });
          r.problems = r.problems.filter((p) => !/^light 1: user's brightness 1 not kept \(ended 254\)$/.test(p));
        }
        if (!r.problems.length && !r.exceptions.length) continue;
        // A true collision: the change lands between our last read and our next command to that
        // light (no controller can see a change it has not read yet). Our command (always a 1 s
        // fade, never above its own brightness, blue or its own colour only) may then undo the
        // person's change or follow it within 2 s; nothing instant, foreign, switched on or left
        // blue, and every other limit holds.
        const ours = r.br.log.map((l: string) => /^\[TV1\] light 1 @(\d+)/.exec(l)).filter(Boolean).map((m: any) => Number(m[1]));
        const collided = ours.some((c: number) => c - t >= 0 && c - t <= 60);
        const onlyRace = r.problems.every((p) => /user's brightness .* not kept|second (drop|rise) within 2 s|colour change mid-fade/.test(p)) &&
          r.exceptions.every((e) => /colour fade while bright/.test(e));
        if (collided && onlyRace) races.push(name);
        else out.push(bad(name, r));
      }
    }
    expect(out.slice(0, 5)).toEqual([]);
    // Collisions are rare (a change within 60 ms before one of our commands).
    console.log('users sweep: ' + n + ' scenarios, ' + races.length + ' collisions: ' + races.join('; '));
    expect(races.length).toBeLessThan(n * 0.05);
  }, 120000);

  it('reads: every GET /lights fails from some call on', async () => {
    for (const fromCall of [5, 10, 15, 20, 25, 30, 35, 40, 45, 60]) {
      const name = `GET /lights fails from call ${fromCall}`;
      const r = await scenario({ runners: [{ fault: (c: any) => (c.method === 'GET' && c.path === '/lights' && c.n >= fromCall ? 'timeout' : undefined) }] });
      expect(bad(name, r)).toEqual(clean(name));
    }
  }, 60000);
});

describe('fix round 2 rulings', () => {
  it('no instant command is ever sent: every colour switch and fix is a 1 s fade', async () => {
    const r = await scenario({ bridge: { loseGroup: (() => { let n = 0; return (id: string) => id === '1' && ++n === 9; })() } });
    const cmds = r.br.log.filter((l: string) => /GROUP|LIGHT/.test(l));
    expect(cmds.length).toBeGreaterThan(10);
    expect(cmds.filter((l: string) => /"transitiontime":[0-9](?!\d)/.test(l))).toEqual([]);
    expect(bad('lost own colour', r)).toEqual(clean('lost own colour'));
  });

  it('the only exception: a light that never read dim and lost every dim gets its colour back as a 1 s fade', async () => {
    // Light 1 loses every group command from the last dim on, and both of its own dims.
    let g = 0;
    const r = await scenario({ bridge: {
      loseGroup: (id: string, _t: number) => id === '1' && ++g >= 8,
      loseUni: (id: string, _t: number, _who: string, body: any) => id === '1' && body.bri === 1,
    } });
    expect(r.problems.filter((p) => !/ended|LEFT RING BLUE/.test(p))).toEqual([]);
    expect(r.exceptions.every((e) => /colour fade while bright/.test(e))).toBe(true);
  });

  it('each light also gets its own colour on its own: a lost broadcast and a frozen "dim" report cannot leave it blue until the net', async () => {
    // Light 1 reports its 1.7 s state (dim, own colour) for ever, and misses the group "own colour".
    let g = 0;
    const r = await scenario({ bridge: { report: (id: string, t: number) => (id === '1' && t > 1700 ? 1700 : null), loseGroup: (id: string, _t: number, who: string) => id === '1' && who !== 'NET' && ++g === 11 } });
    expect(bad('frozen + lost own colour', r)).toEqual(clean('frozen + lost own colour'));
    // Back in its own colour by 30 s, before the net (which then fires anyway: the frozen report
    // can never confirm, so the run keeps it; its dim, own colour, up is harmless here).
    const at30 = r.br.stateAt('1', 30000);
    expect([at30.on, at30.bri, at30.xy]).toEqual([true, 254, [0.4573, 0.41]]);
  });

  it('the tail dims first even when a late report says the lights are dim', async () => {
    // Light 1 reports a dim state for ever; the dim at step 3 is refused while the lights are bright blue.
    let acts = 0;
    const r = await scenario({
      bridge: { report: (id: string, t: number) => (id === '1' && t > 1700 ? 1700 : null) },
      runners: [{ fault: (c: any) => (c.method === 'PUT' && /\/action$/.test(c.path) && ++acts === 5 ? 'refuse' : undefined) }],
    });
    expect(bad('tail with a late "dim" report', r)).toEqual(clean('tail with a late "dim" report'));
  });

  it('if the net\'s dim cannot be removed (and nor can the group), its scenes stay so the net still ends with own colour and up', async () => {
    let schedDeletes = 0;
    const r = await scenario({ runners: [{ fault: (c: any) => (c.method === 'DELETE' && (/^\/schedules\//.test(c.path) ? ++schedDeletes <= 2 : /^\/groups\//.test(c.path)) ? 'refuse' : undefined) }] });
    expect(bad('net kept', r)).toEqual(clean('net kept'));
    expect(r.results[0]).toMatchObject({ kept: true });
  });

  it('a safety net on the bridge: schedules made before the first light command, removed after a normal run', async () => {
    const r = await scenario();
    const made = r.br.log.filter((l: string) => / SCHEDULE /.test(l));
    expect(made.length).toBe(4);
    const firstCmd = r.br.log.findIndex((l: string) => / GROUP /.test(l));
    expect(r.br.log.findIndex((l: string) => / SCHEDULE /.test(l))).toBeLessThan(firstCmd);
    expect(r.br.log.filter((l: string) => /\[NET\]/.test(l))).toEqual([]); // never fired
    expect(r.schedules).toBe(0);
  });

  it('a TV switched off at 3 s: the net dims, restores colour (1 s fade at bri 1), then fades up, about 40 s later', async () => {
    const r = await scenario({ runners: [{ who: 'A', dieAt: 3000 }] });
    const net = r.br.log.filter((l: string) => /\[NET\] @\d+ schedule/.test(l));
    expect(net).toHaveLength(4);
    expect(bad('death at 3 s', r)).toEqual(clean('death at 3 s'));
  });

  it('a person who recolours a light after a normal run keeps it (the net is removed)', async () => {
    const r = await scenario({ users: [[25000, '1', { xy: [0.6, 0.3], bri: 180 }], [45000, '2', { on: false }]] });
    expect(bad('user after', r)).toEqual(clean('user after'));
    expect(r.br.log.filter((l: string) => /\[NET\]/.test(l))).toEqual([]);
  });

  it('the trade-off when a run cannot confirm (every read fails): the net puts the lights back safely, even over a later change', async () => {
    // Ruling (e): unconfirmed runs keep the net. It cannot read, so a change made after the
    // effect is overridden by the same safe dim, own colour, up; nothing else is broken.
    const r = await scenario({
      users: [[25000, '1', { xy: [0.6, 0.3], bri: 180 }]],
      runners: [{ fault: (c: any) => (c.method === 'GET' && c.path === '/lights' && c.t > 15000 ? 'timeout' : undefined) }],
    });
    expect(r.results[0]).toMatchObject({ ran: true, kept: true });
    expect(r.br.log.filter((l: string) => /\[NET\] @\d+ schedule/.test(l))).toHaveLength(4);
    expect(r.problems.filter((p) => !/user's brightness 180 not kept/.test(p))).toEqual([]);
    expect(r.exceptions).toEqual([]);
  });
});
