// Fix loop B: the owner's real-light re-test (2026-10-25). A room (group) command is a broadcast
// nobody acknowledges, and the bridge at once reports every member as having done it; spot 8 was
// read back "own colour, full" at 2 s and 8 s while it really sat at bri 1, Ring blue, and its true
// state reached the bridge only 20–40 s later. So the final steps also go to every light on its own,
// and the lights are read again about 30 s and 60 s after the last step. And the owner's BSB003
// bridge answers mDNS, not SSDP.
// Every scenario runs on the safety simulator (./sim/sim.cjs, `optimisticMs`): every command each
// light really applied is checked (no fade under 1 s, nothing instant while bright, colour only at
// bri 1, Ring blue or own colour only, group commands at least 1 s apart).
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { createRequire } from 'node:module';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { EventEmitter } from 'node:events';
import { CERT_PEM, KEY_PEM, TEST_BRIDGE_ID } from './fakeBridge';
import { FakeService } from './fakeService';

declare const Buffer: any;

const req = createRequire(import.meta.url);
const { makeSim, makeBridge, home, colKey } = req('./sim/sim.cjs');
const effect = req('../../services/ringtv-hue/effect.js');
const service = req('../../services/ringtv-hue/service.js');
const hue = req('../../services/ringtv-hue/hue.js');

const T0 = 1800000000000;
const OPTIMISTIC_MS = 25000;
const BRIDGE = { ip: '10.0.0.2', id: '5e1b0d9e', key: 'KEY0123456', fingerprint: 'ff' };

/** The run's group commands, in order (as light 1 sees them): 0 dim, 1 dim again, 2 blue, 3 up, 4 dim, 5 up, 6 dim, 7 up, 8 dim, 9 dim again, 10 own colour, 11 up. */
const FINAL_DIMS = [8, 9];
const OWN = 10;
const FINAL_UP = 11;

/** Light `id` misses the run's group commands whose index (0–11, above) `which` picks. */
function missesGroup(id: string, which: (k: number) => boolean, who = 'TV') {
  let k = -1;
  return (lid: string, _t: number, w: string) => {
    if (w !== who || lid !== id) return false;
    k++;
    return which(k);
  };
}

/** Light `id`'s first own command that matches `re` (on the body's JSON) is answered OK but never reaches it. */
function losesOwn(id: string, re: RegExp, who = 'TV') {
  let lost = false;
  return (lid: string, _t: number, w: string, body: any) => {
    if (lost || w !== who || lid !== id || !re.test(JSON.stringify(body))) return false;
    lost = true;
    return true;
  };
}

function deps(sim: any, memory: any, extra: any = {}) {
  return { now: () => T0 + sim.t, sleep: (ms: number) => sim.sleep(ms), apiBase: '/api/KEY', memory, ...extra };
}

/** The time of every log line matching `re`. */
function times(br: any, re: RegExp) {
  return br.log.filter((l: string) => re.test(l)).map((l: string) => Number(/@(\d+)/.exec(l)![1]));
}

/** One run with the bridge's optimistic reports; light 1 misses what `bridge` says. */
async function one(bridge: any, o: { init?: any; memory?: any; latency?: number; after?: (br: any, sim: any) => void } = {}) {
  const sim = makeSim();
  const br = makeBridge(sim, o.init || home(), { optimisticMs: OPTIMISTIC_MS, ...bridge });
  const memory = o.memory === undefined ? {} : o.memory;
  const reads: number[] = [];
  const configReads: number[] = [];
  const api = br.api.for('TV', { latency: o.latency });
  const rec = { ...api, get: (p: string) => { if (p === '/lights') reads.push(sim.t); if (p === '/config') configReads.push(sim.t); return api.get(p); } };
  let res: any;
  let endAt = -1;
  if (o.after) o.after(br, sim);
  effect.runBreathe(rec, ['1'], deps(sim, memory)).then((x: any) => { res = x; endAt = sim.t; });
  await sim.run();
  // The late check's reads: the lights, the groups and the bridge's clock together (a fix's own reads
  // before each of its rounds are the lights only).
  const lateReads = reads.filter((t) => configReads.indexOf(t) >= 0);
  return { res, br, sim, reads, lateReads, memory, endAt, last: lastStep(br, 'TV', endAt), problems: br.problems.concat(br.endProblems()), exceptions: br.exceptions };
}

/** The last command (group or light) `who` sent up to `until` (the run's end: its visible effect and checks). */
function lastStep(br: any, who = 'TV', until = Infinity) {
  return Math.max(...times(br, new RegExp('^\\[' + who + '\\] @\\d+ (GROUP|LIGHT) ')).filter((t: number) => t <= until));
}

describe('fix B 1: the final steps go to every light on its own as well', () => {
  const cases: Array<[string, (k: number) => boolean]> = [
    ['light 1 misses only the final group fade-up', (k) => k === FINAL_UP],
    ['light 1 misses the final dims, its own colour and the fade-up', (k) => FINAL_DIMS.indexOf(k) >= 0 || k === OWN || k === FINAL_UP],
    ['light 1 misses every group command after the blue', (k) => k > 2],
  ];
  for (const [name, which] of cases) {
    it(`${name}, read back as done for 25 s: it ends at its own state, with no limit broken`, async () => {
      const r = await one({ loseGroup: missesGroup('1', which) });
      expect(r.res).toMatchObject({ ran: true, kept: false });
      expect(r.problems).toEqual([]);
      expect(r.exceptions).toEqual([]);
      expect(r.br.endProblems()).toEqual([]);
      // Every light had its own two dims, its own colour and its own fade-up.
      for (const id of ['1', '2', '3']) {
        const own = r.br.log.filter((l: string) => new RegExp('^\\[TV\\] @\\d+ LIGHT ' + id + ' ').test(l));
        expect(own.filter((l: string) => /"bri":1,"transitiontime":10/.test(l)).length).toBeGreaterThanOrEqual(2);
        expect(own.filter((l: string) => /"(xy|ct)":/.test(l)).length).toBeGreaterThanOrEqual(1);
        expect(own.filter((l: string) => /\{"bri":(254|120|200),"transitiontime":10\}/.test(l)).length).toBeGreaterThanOrEqual(1);
      }
    });
  }

  it('the own colour reaches a light only after its own dims have finished; the fade-up comes after the group up', async () => {
    const r = await one({});
    expect(r.problems).toEqual([]);
    const ownScene = times(r.br, /^\[TV\] @\d+ GROUP \d+ scene ringtv own /)[0];
    const finalUp = Math.max(...times(r.br, /^\[TV\] @\d+ GROUP \d+ scene ringtv up /));
    for (const id of ['1', '2', '3']) {
      const dims = times(r.br, new RegExp('^\\[TV\\] @\\d+ LIGHT ' + id + ' \\{"bri":1,"transitiontime":10\\}')).filter((t: number) => t < ownScene);
      const colour = times(r.br, new RegExp('^\\[TV\\] @\\d+ LIGHT ' + id + ' \\{"(xy|ct)"'))[0];
      const up = times(r.br, new RegExp('^\\[TV\\] @\\d+ LIGHT ' + id + ' \\{"bri":(254|120|200),'))[0];
      expect(dims.length).toBe(2);
      expect(ownScene - Math.max(...dims)).toBeGreaterThanOrEqual(1000);
      expect(colour - Math.max(...dims)).toBeGreaterThanOrEqual(1000);
      expect(up - finalUp).toBeGreaterThanOrEqual(1000);
    }
  });

  it('a light whose own dim or own colour the bridge refused gets no fade-up of its own (it may still be blue)', async () => {
    for (const refuse of [/"bri":1,/, /"xy":\[0\.4573/]) {
      const sim = makeSim();
      const br = makeBridge(sim, home(), { optimisticMs: OPTIMISTIC_MS });
      let first = true;
      const api = br.api.for('TV', {
        fault: (c: any) => {
          if (c.method !== 'PUT' || c.path !== '/lights/1/state' || !refuse.test(JSON.stringify(c.body)) || !first) return undefined;
          // Refuse the first of light 1's own dims (or its own colour) in the final steps.
          first = false;
          return 'refuse';
        },
      });
      let res: any;
      effect.runBreathe(api, ['1'], deps(sim, {})).then((x: any) => { res = x; });
      await sim.run();
      expect(res).toMatchObject({ ran: true });
      const finalUp = Math.max(...times(br, /^\[TV\] @\d+ GROUP \d+ scene ringtv up /));
      expect(br.log.filter((l: string) => { const m = /^\[TV\] @(\d+) LIGHT 1 \{"bri":254,"transitiontime":10\}/.exec(l); return m && Number(m[1]) > finalUp && Number(m[1]) < finalUp + 2500; })).toEqual([]);
      expect(br.log.filter((l: string) => { const m = /^\[TV\] @(\d+) LIGHT 2 \{"bri":120,"transitiontime":10\}/.exec(l); return m && Number(m[1]) > finalUp; }).length).toBe(1);
      expect(br.problems.concat(br.endProblems())).toEqual([]);
      expect(br.exceptions).toEqual([]);
    }
  });

  it('no colour change without a fresh read: a light someone sets bright red just after its own dims, with the read before the colour failing, never takes a colour while bright', async () => {
    for (const where of ['room', 'own']) {
      const sim = makeSim();
      const br = makeBridge(sim, home(), { optimisticMs: OPTIMISTIC_MS });
      let failFrom = Infinity;
      let ownScene = Infinity;
      const a0 = br.api.for('TV', {});
      let light3Dims = 0;
      const api = {
        ...a0,
        get: (p: string) => (p === '/lights' && sim.t >= failFrom && sim.t < failFrom + 9000 ? Promise.reject(Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' })) : a0.get(p)),
        put: (p: string, b: any) => {
          // The last of the lights' own dims (light 3's second): a person sets light 1 bright red
          // 300 ms later, and from then the lights cannot be read for 9 s (room colour case).
          if (where === 'room' && p === '/lights/3/state' && b.bri === 1 && ++light3Dims === 2) { failFrom = sim.t + 100; br.user(sim.t + 300, '1', { xy: [0.6, 0.3], bri: 180 }); }
          // Own colour case: right after the room's colour, before the per-light colour round.
          if (where === 'own' && /\/groups\/\d+\/action$/.test(p) && b.scene && ownScene === Infinity && /own/.test(String(br.scenes[b.scene] && br.scenes[b.scene].name))) { ownScene = sim.t; failFrom = sim.t + 100; br.user(sim.t + 300, '1', { xy: [0.6, 0.3], bri: 180 }); }
          return a0.put(p, b);
        },
      };
      let res: any;
      effect.runBreathe(api, ['1'], deps(sim, {})).then((x: any) => { res = x; });
      await sim.run();
      expect({ where, exceptions: br.exceptions }).toEqual({ where, exceptions: [] });
      expect({ where, problems: br.problems }).toEqual({ where, problems: [] });
      if (where === 'room') {
        // The room colour was not sent: the run went the safe way (dims, then the net or the checks).
        expect(res.error).toBe('READ_FAILED');
      } else {
        // The per-light colour round was skipped, and so were the lights' own fade-ups.
        const after = times(br, /^\[TV\] @\d+ LIGHT \d \{"(xy|ct)"/).filter((t: number) => t > ownScene && t < ownScene + 5000);
        expect(after).toEqual([]);
      }
      // Whatever happened, no light ends Ring blue (the person's red, if kept, is theirs).
      expect(br.endProblems().filter((p: string) => /RING BLUE/.test(p))).toEqual([]);
    }
  });

  it('worst case: light 1 hears only some of the final commands (every subset of dim, dim, own dim, own scene, own colour, up, own up): never a limit broken, and it never ends wrong', async () => {
    // The final commands light 1 can hear or miss: the two group dims (8, 9), its own dim (round 2:
    // one, not two; its first own dim is the opening one, before the blue), the group own colour
    // (10), its own colour, the group up (11), its own fade-up.
    const out: any[] = [];
    let n = 0;
    let withException = 0;
    for (let mask = 0; mask < 128; mask++) {
      const miss = (bit: number) => (mask & (1 << bit)) !== 0;
      let ownDims = 0;
      const sim = makeSim();
      const br = makeBridge(sim, home(), {
        optimisticMs: OPTIMISTIC_MS,
        loseGroup: missesGroup('1', (k) => (k === 8 && miss(0)) || (k === 9 && miss(1)) || (k === OWN && miss(3)) || (k === FINAL_UP && miss(5))),
        loseUni: (id: string, t: number, who: string, body: any) => {
          if (who !== 'TV' || id !== '1') return false;
          if (body.bri === 1) { ownDims++; return ownDims === 2 && miss(2); }
          if (body.xy) return miss(4) && t < 30000;
          if (body.bri === 254) return miss(6) && t < 30000;
          return false;
        },
      });
      let res: any;
      effect.runBreathe(br.api.for('TV', {}), ['1'], deps(sim, {})).then((x: any) => { res = x; });
      await sim.run();
      n++;
      const p = br.problems.concat(br.endProblems());
      // Missing all three dims while hearing a colour is the one way to a colour fade while bright
      // (the documented exception, a smooth 1 s fade): it must never be anything worse.
      const allDimsMissed = miss(0) && miss(1) && miss(2);
      if (br.exceptions.length) withException++;
      if (p.length || (br.exceptions.length && !allDimsMissed)) out.push({ mask, p: p.slice(0, 2), e: br.exceptions.slice(0, 1), res: res && res.error });
    }
    expect(n).toBe(128);
    expect(out.slice(0, 3)).toEqual([]);
    // The exception needs all three dims missed and a colour heard: 12 of the 16 such subsets.
    expect(withException).toBe(12);
  }, 120000);

  it('round 2 (I-2): a bulb that misses both opening group dims never gets the blue while bright (its own dim, or sitting out, covers it)', async () => {
    // Light 1 misses the two opening group dims (0, 1); its own opening dim is heard, lost (answered
    // OK) or refused. Every limit holds; only a lost own dim on top of both missed broadcasts (three
    // dims missed) can let the blue through bright: the documented exception, never worse.
    for (const own of ['heard', 'refused', 'lost']) {
      for (const missBlue of [false, true]) {
        const sim = makeSim();
        let ownDims = 0;
        const br = makeBridge(sim, home(), {
          optimisticMs: OPTIMISTIC_MS,
          loseGroup: missesGroup('1', (k) => k === 0 || k === 1 || (missBlue && k === 2)),
          loseUni: (id: string, _t: number, who: string, body: any) => who === 'TV' && id === '1' && body.bri === 1 && ++ownDims === 1 && own === 'lost',
        });
        let refusedOnce = false;
        const api = br.api.for('TV', { fault: (c: any) => (own === 'refused' && !refusedOnce && c.method === 'PUT' && c.path === '/lights/1/state' && c.body.bri === 1 ? ((refusedOnce = true), 'refuse') : undefined) });
        let res: any;
        effect.runBreathe(api, ['1'], deps(sim, {})).then((x: any) => { res = x; });
        await sim.run();
        const blueBright = br.log.filter((l: string) => /light 1 @\d+ group \{"xy":\[0\.1578/.test(l) && !/real bri 1,/.test(l));
        if (own === 'lost' && !missBlue) {
          expect({ own, missBlue, exceptions: br.exceptions.length }).toEqual({ own, missBlue, exceptions: 1 });
        } else {
          expect({ own, missBlue, blueBright, exceptions: br.exceptions }).toEqual({ own, missBlue, blueBright: [], exceptions: [] });
        }
        expect({ own, missBlue, p: br.problems.concat(br.endProblems()) }).toEqual({ own, missBlue, p: [] });
        if (own === 'refused') expect(res.sitOut).toContain('1');
      }
    }
  });
});

describe('fix B 2: a late check once the bridge has caught up (~30 s and ~60 s after the last step)', () => {
  it('light 1 misses the final group up and its own fade-up is lost: the reads at 2 s and 8 s are fooled, the ~30 s read puts it back', async () => {
    const r = await one({ loseGroup: missesGroup('1', (k) => k === FINAL_UP), loseUni: losesOwn('1', /^\{"bri":254,/) });
    expect(r.res).toMatchObject({ ran: true, kept: false, fixes: 0 });
    const last = r.last;
    expect(r.problems).toEqual([]);
    expect(r.exceptions).toEqual([]);
    // Reads about 30 s and 60 s after the run's last command (before its fix by the late check).
    const lateReads = r.lateReads.filter((t) => t > last + 20000);
    expect(lateReads.length).toBe(2);
    expect(lateReads[0] - last).toBeGreaterThanOrEqual(29900); // 30 s after it was sent (it reached the bridge 40 ms later)
    expect(lateReads[0] - last).toBeLessThan(31000);
    // The fix: a light command, after the ~30 s read.
    const fix = times(r.br, /^\[TV\] @\d+ LIGHT 1 \{"bri":254,"transitiontime":10\}/).filter((t: number) => t > lateReads[0]);
    expect(fix.length).toBe(1);
    expect(lateReads[1] - lateReads[0]).toBeGreaterThanOrEqual(29000);
  });

  it('light 1 misses its own colour (group and its own command) and comes up Ring blue: the late check dims it, recolours it at bri 1 and fades it up', async () => {
    const r = await one({ loseGroup: missesGroup('1', (k) => k === OWN), loseUni: losesOwn('1', /^\{"xy":\[0\.4573/) });
    expect(r.res).toMatchObject({ ran: true, kept: false });
    expect(r.problems).toEqual([]);
    expect(r.exceptions).toEqual([]);
    const lateFix = r.br.log.filter((l: string) => { const m = /^\[TV\] @(\d+) LIGHT 1 /.exec(l); return m && Number(m[1]) > r.last; });
    expect(lateFix.map((l: string) => /LIGHT 1 (\{.*\})/.exec(l)![1])).toEqual([
      '{"bri":1,"transitiontime":10}', '{"bri":1,"transitiontime":10}', '{"xy":[0.4573,0.41],"transitiontime":10}', '{"bri":254,"transitiontime":10}',
    ]);
    expect(Number(/@(\d+)/.exec(lateFix[0])![1]) - r.last).toBeGreaterThanOrEqual(30000);
  });

  it('a light reported at bri 1 in a half-way colour (xy 0.352,0.181) is put back, not taken for a person\'s change; a light set bright in a third colour is left alone', async () => {
    // `sticky`: the bridge goes on reporting the half-way colour even after our own colour command
    // (round 4: then the fix's read before the fade-up shows a third colour, and it is not faded up
    // until a read shows it in its own colour: the ~60 s read). Otherwise the bridge reports what it
    // was told once it was sent the colour.
    for (const sticky of [false, true]) {
      let lastAt = Infinity;
      let b: any = null;
      const told = () => !!b && times(b, /^\[TV\] @\d+ LIGHT 1 \{"xy"/).some((t: number) => t > lastAt + 20000);
      const r = await one({
        loseGroup: missesGroup('1', (k) => k >= OWN),
        loseUni: (id: string, t: number, who: string, body: any) => who === 'TV' && id === '1' && (!!body.xy || body.bri === 254) && t < 40000,
        reportAs: (id: string, t: number, st: any) => (id === '1' && t > lastAt + 20000 && t < lastAt + 45000 && (sticky || !told()) ? { ...st, on: true, bri: 1, colormode: 'xy', xy: [0.352, 0.181] } : null),
      }, {
        after: (br: any, sim: any) => {
          b = br;
          // Note the last step once it is sent, and have a person set light 2 to a bright green 25 s on.
          const tick = () => { const l = lastStepOr(br); if (l > 0 && sim.t > l + 3000) { lastAt = l; br.user(sim.t + 22000, '2', { bri: 200, xy: [0.2, 0.6], transitiontime: 4 }); return; } sim.at(sim.t + 500, tick); };
          sim.at(500, tick);
        },
      });
      expect({ sticky, p: r.problems }).toEqual({ sticky, p: [] });
      expect({ sticky, e: r.exceptions }).toEqual({ sticky, e: [] });
      expect(r.br.stateAt('1', r.sim.t + 1e6)).toMatchObject({ on: true, bri: 254 });
      expect(colKey(r.br.stateAt('1', r.sim.t + 1e6))).toBe(colKey({ colormode: 'xy', xy: [0.4573, 0.41] }));
      // Put back at the ~30 s read (it was reported half-way then): dims, its own colour at bri 1, up.
      const late = r.lateReads.filter((t) => t > lastAt + 25000);
      const thirty = late[0];
      const fix = r.br.log.filter((l: string) => { const m = /^\[TV\] @(\d+) LIGHT 1 /.exec(l); return m && Number(m[1]) > thirty && Number(m[1]) < thirty + 10000; });
      const DIM = '{"bri":1,"transitiontime":10}';
      const COLOUR = '{"xy":[0.4573,0.41],"transitiontime":10}';
      const UP = '{"bri":254,"transitiontime":10}';
      if (!sticky) {
        expect(fix.map((l: string) => /LIGHT 1 (\{.*\})/.exec(l)![1])).toEqual([DIM, DIM, COLOUR, UP]);
      } else {
        // Still reported in a third colour after our colour: no fade-up then. The ~60 s read shows
        // its own colour at bri 1, and only then does it come up.
        expect(fix.map((l: string) => /LIGHT 1 (\{.*\})/.exec(l)![1])).toEqual([DIM, DIM, COLOUR]);
        const ups = times(r.br, /^\[TV\] @\d+ LIGHT 1 \{"bri":254,/).filter((t: number) => t > thirty);
        expect(ups.length).toBe(1);
        expect(ups[0]).toBeGreaterThan(late[1]);
      }
      // (A light the late check took for a person's change would get nothing at all.)
      // Light 2 (bright green, a person's choice) got nothing after the change.
      const userAt = times(r.br, /^\[USER\] light 2 /)[0];
      expect(times(r.br, /^\[TV\] @\d+ LIGHT 2 /).filter((t: number) => t > userAt)).toEqual([]);
      expect(r.br.stateAt('2', r.sim.t + 1e6)).toMatchObject({ bri: 200 });
    }
  });

  it('round 2/3 (I-1, the review\'s sweep): a person\'s bri-1 night light at any moment ends in its own colour or as they set it; only a collision (accepted) leaves it at 254 in the night colour', async () => {
    const NIGHT = colKey({ colormode: 'xy', xy: [0.561, 0.4042] });
    const OWN1 = colKey({ colormode: 'xy', xy: [0.4573, 0.41] });
    const ends: Record<string, number> = {};
    const bad: any[] = [];
    let collisions = 0;
    for (let t = 200; t <= 30000; t += 100) {
      const sim = makeSim();
      const br = makeBridge(sim, home(), {});
      br.user(t, '1', { bri: 1, xy: [0.561, 0.4042] });
      effect.runBreathe(br.api.for('TV', {}), ['1'], deps(sim, {}));
      await sim.run();
      const end = br.stateAt('1', 1e12);
      const kind = end.bri === 254 && colKey(end) === OWN1 ? 'own, 254' : end.bri === 1 && colKey(end) === NIGHT ? 'night, 1 (kept)' : end.bri === 254 && colKey(end) === NIGHT ? 'night, 254 (collision)' : `${colKey(end)}, ${end.bri}`;
      ends[kind] = (ends[kind] || 0) + 1;
      // The simulator flags any rise of ours on a light showing a third colour (RAISED IN A THIRD
      // COLOUR) unless it was a collision: the person's change under 60 ms before ours was sent.
      if (br.collisions.length) collisions++;
      if (kind === 'night, 254 (collision)' && !br.collisions.length) bad.push({ t, kind });
      if (br.problems.length || br.exceptions.length) bad.push({ t, p: br.problems.slice(0, 1), e: br.exceptions.slice(0, 1) });
    }
    // 299 runs (0.2 s to 30 s): before round 2, 75 ended at 254 in the night colour.
    expect(Object.keys(ends).filter((k) => ['own, 254', 'night, 1 (kept)', 'night, 254 (collision)'].indexOf(k) < 0)).toEqual([]);
    expect(Object.values(ends).reduce((a, b) => a + b, 0)).toBe(299);
    expect(bad).toEqual([]);
    expect(collisions).toBeLessThanOrEqual(6);
    expect(ends['night, 254 (collision)'] || 0).toBe(collisions);
  }, 120000);

  it('round 3/4 (M-3): no fade-up without a fresh read: a person sets red at bri 100 while the lights cannot be read, after the final room fade-up or just before a breathing one; it is never raised in red', async () => {
    /**
     * The `upN`th room fade-up is noted; from `fromMs` after it (negative: before it) the lights
     * cannot be read for `durMs`; the person sets red 100 at `personMs` after it.
     */
    async function scenario(upN: number, personMs: number, fromMs: number, durMs: number, beforeUp: boolean) {
      const sim = makeSim();
      const br = makeBridge(sim, home(), {});
      const a0 = br.api.for('TV', {});
      let failFrom = Infinity;
      let personAt = Infinity;
      let ups = 0;
      let dims = 0;
      const reads: Array<{ t: number; ok: boolean }> = [];
      const api = {
        ...a0,
        get: (p: string) => {
          if (p !== '/lights') return a0.get(p);
          const t = sim.t;
          if (t >= failFrom && t < failFrom + durMs) { reads.push({ t, ok: false }); return Promise.reject(Object.assign(new Error('TIMEOUT'), { code: 'TIMEOUT' })); }
          reads.push({ t, ok: true });
          return a0.get(p);
        },
        put: (p: string, b: any) => {
          const scene = /\/groups\/\d+\/action$/.test(p) && b.scene && String(br.scenes[b.scene] && br.scenes[b.scene].name);
          if (!beforeUp && scene && /^ringtv up /.test(scene) && ++ups === upN) { failFrom = sim.t + fromMs; personAt = sim.t + personMs; br.user(personAt, '1', { xy: [0.6, 0.3], bri: 100 }); }
          // Before a breathing fade-up: from the `upN`th room dim (1 and 2 are the opening dims).
          if (beforeUp && /\/groups\/\d+\/action$/.test(p) && b.bri === 1 && ++dims === upN) { failFrom = sim.t + fromMs; personAt = sim.t + personMs; br.user(personAt, '1', { xy: [0.6, 0.3], bri: 100 }); }
          return a0.put(p, b);
        },
      };
      let res: any;
      effect.runBreathe(api, ['1'], deps(sim, {})).then((x: any) => { res = x; });
      await sim.run();
      // No command of ours (or the net's) ever raised light 1 while it showed the person's red.
      const rises = br.log.filter((l: string) => { const m = /^\[(TV|NET)\] light 1 @\d+ \w+ \{"bri":(\d+),.*\(real bri (\d+), xy:0\.6000,0\.3000\)/.exec(l); return m && Number(m[2]) > Number(m[3]) + 2; });
      return { br, res, reads, personAt, failFrom, rises };
    }

    // After the final room fade-up: reads fail from 200 ms to 3 s after it; the person acts at 1.2 s.
    // The read before each light's own fade-up fails and is tried again about 1 s later: that read
    // sees the red and the own fade-ups leave light 1 out. The run confirms the rest and removes its
    // net: red 100 stays theirs. (Round 3 gave up on the first failed read, kept the net, and the
    // net put the light back over the person's change.)
    const a = await scenario(4, 1200, 200, 2800, false);
    expect(a.failFrom).toBeLessThan(Infinity);
    expect(a.br.problems).toEqual([]);
    expect(a.br.exceptions).toEqual([]);
    expect(a.rises).toEqual([]);
    const tried = a.reads.filter((x) => x.t > a.personAt);
    expect(tried[0].ok).toBe(false);
    expect(tried.some((x) => x.ok && x.t < a.failFrom + 4000)).toBe(true);
    expect(a.res.kept).toBe(false);
    expect(a.res.userChanged).toContain('1');
    expect(times(a.br, /^\[(TV|NET)\] @\d+ (LIGHT 1|GROUP) /).filter((t: number) => t > a.personAt).filter((t: number) => a.br.log.some((l: string) => new RegExp('light 1 @' + t + ' ').test(l)))).toEqual([]);
    expect(a.br.stateAt('1', 1e12)).toMatchObject({ bri: 100, xy: [0.6, 0.3] });

    // Just before a breathing fade-up (the first breathing dim, then the 2nd room up): the person
    // acts 500 ms after that dim, and the lights cannot be read from 900 ms after it for 30 s. The read before
    // the fade-up and both retries fail: no fade-up, the safe tail (dims only, no read succeeding),
    // then the net. Nothing is ever raised in red; it is dimmed and, with the net, put back the safe
    // way (the accepted trade-off when the run cannot read).
    const b = await scenario(3, 500, 900, 30000, true);
    expect(b.br.problems).toEqual([]);
    expect(b.br.exceptions).toEqual([]);
    expect(b.rises).toEqual([]);
    expect(b.res.error).toBe('READ_FAILED');
    // The room fade-ups after the person's change: none until a read had succeeded again.
    const upsAfter = times(b.br, /^\[TV\] @\d+ GROUP \d+ scene ringtv up /).filter((t: number) => t > b.personAt);
    const okAfter = b.reads.filter((x) => x.ok && x.t > b.personAt).map((x) => x.t);
    expect(upsAfter.every((t: number) => okAfter.some((r: number) => r < t))).toBe(true);
  });

  it('round 3: the accepted collision, pinned: a night light set 40 ms before our room fade-up arrives (already sent) stays at its own brightness in the night colour, and nothing sends it anything after', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    // The first room fade-up is sent at 5400 and reaches the bridge at 5440 (in this simulator).
    br.user(5400, '1', { bri: 1, xy: [0.561, 0.4042] });
    let res: any;
    effect.runBreathe(br.api.for('TV', {}), ['1'], deps(sim, {})).then((x: any) => { res = x; });
    await sim.run();
    expect(times(br, /^\[TV\] @\d+ GROUP \d+ scene ringtv up /)[0]).toBe(5440);
    expect(br.collisions).toHaveLength(1);
    expect(br.problems).toEqual([]);
    expect(br.exceptions).toEqual([]);
    expect(res.userChanged).toContain('1');
    expect(br.stateAt('1', 1e12)).toMatchObject({ on: true, bri: 254, xy: [0.561, 0.4042] });
    expect(times(br, /^\[TV\] @\d+ LIGHT 1 /).filter((t: number) => t > 5440)).toEqual([]);
  });

  it('round 3/4 (N-1, M-2): a person\'s bright colour change 0–3 s after any of our rises is kept (red colour-only, red at its own 254, red at 180); a collision ends at its own brightness in their colour', async () => {
    // Our rises: the four room fade-ups, then each light's own fade-up (light 1's own comes later).
    const ref = makeSim();
    const rb = makeBridge(ref, home(), {});
    effect.runBreathe(rb.api.for('TV', {}), ['1'], deps(ref, {}));
    await ref.run();
    const ups = times(rb, /^\[TV\] @\d+ GROUP \d+ scene ringtv up /);
    const ownUp = times(rb, /^\[TV\] @\d+ LIGHT 1 \{"bri":254,/)[0];
    expect(ups.length).toBe(4);
    const RED = colKey({ colormode: 'xy', xy: [0.6, 0.3] });
    const OWN1 = colKey({ colormode: 'xy', xy: [0.4573, 0.41] });
    const out: any[] = [];
    const collidedOut: any[] = [];
    let n = 0;
    let collisions = 0;
    for (const [name, cmd, bri] of [['red', { xy: [0.6, 0.3] }, 254], ['red 254', { xy: [0.6, 0.3], bri: 254 }, 254], ['red 180', { xy: [0.6, 0.3], bri: 180 }, 180]] as Array<[string, any, number]>) {
      for (const rise of ups.concat([ownUp])) {
        const last = rise === ups[3] || rise === ownUp;
        // Colour-only red is a bright change only while the light is bright: up to our next dim
        // (1.15 s after a breathing rise; the whole 3 s after the final one). Set while it is
        // dimming to bri 1 it reads as a fade reported half-way (spec item 9) and is put back.
        const span = cmd.bri === undefined && !last ? 1000 : 3000;
        for (let d = 0; d <= span; d += 100) {
          n++;
          const at = rise + d;
          const sim = makeSim();
          const br = makeBridge(sim, home(), {});
          br.user(at, '1', cmd);
          effect.runBreathe(br.api.for('TV', {}), ['1'], deps(sim, {}));
          await sim.run();
          const end = br.stateAt('1', 1e12);
          // A collision: a command of ours to light 1 already on its way when the person acted (sent
          // no later than their change, reaching the bridge 40 ms later, at or after it).
          const sent = br.log.map((l: string) => /^\[TV\] light 1 @(\d+) (group|scene|light) (\{.*\}) \(/.exec(l)).filter(Boolean).map((m: any) => ({ at: Number(m[1]) - 40, cmd: m[3] }));
          const inFlight = sent.filter((s: any) => s.at <= at && s.at + 40 >= at);
          const p = br.problems.concat(br.exceptions);
          if (inFlight.length) {
            collisions++;
            // The accepted outcomes, and nothing else (and no problem: the simulator lists such a
            // raise apart, as a collision):
            //  - our rise on its way: their colour at the light's own brightness;
            //  - our dim on its way: their colour at bri 1, which spec item 9 takes for a fade
            //    reported half-way: the late check puts its own colour back at bri 1, then fades up.
            const dim = inFlight.some((s: any) => /^\{"bri":1,/.test(s.cmd));
            const want = dim ? OWN1 : RED;
            if (colKey(end) !== want || end.bri !== 254 || br.problems.length) collidedOut.push({ name, rise, d, inFlight: inFlight.map((s: any) => s.cmd), end: [end.bri, colKey(end)], p: p.slice(0, 1) });
            continue;
          }
          if (colKey(end) !== RED || end.bri !== bri || p.length) out.push({ name, rise, d, end: [end.bri, colKey(end)], p: p.slice(0, 1) });
        }
      }
    }
    expect(out.slice(0, 3)).toEqual([]);
    expect(collidedOut.slice(0, 3)).toEqual([]);
    expect(n).toBeGreaterThan(300);
    // (The 100 ms grid from each rise lines up with our ~1.15 s command grid, so it hits collisions
    // more often than a random moment would.)
    expect(collisions).toBeGreaterThan(0);
    expect(collisions).toBeLessThan(n * 0.1);
  }, 300000);

  it('round 2 (I-1): a light reported half-way after the run is left to the late check: the run\'s own checks (2 s, 8 s) send it nothing', async () => {
    // Light 1 is really back (own colour, 254); the bridge reports it at bri 1 in a half-way colour
    // from 1 s to 20 s after the run's last step, then truly.
    let br: any = null;
    const r = await one({
      reportAs: (id: string, t: number, st: any) => {
        const last = br ? lastStepOr(br) : -1;
        return id === '1' && last > 0 && t > last + 1000 && t < last + 20000 ? { ...st, bri: 1, colormode: 'xy', xy: [0.352, 0.181] } : null;
      },
    }, { after: (b: any) => { br = b; } });
    expect(r.res.halfWay).toContain('1');
    expect(r.res.userChanged).not.toContain('1');
    expect(times(r.br, /^\[TV\] @\d+ LIGHT 1 /).filter((t: number) => t > lastStepOr(r.br))).toEqual([]);
    expect(r.problems).toEqual([]);
    expect(r.br.stateAt('1', 1e12)).toMatchObject({ bri: 254 });
  });

  it('the half-way rule itself: bri <= 2 in a colour neither blue nor own needs its colour put back; bright in a third colour does not', () => {
    const saved = { '1': { on: true, bri: 254, colormode: 'ct', ct: 367, xy: [0.45, 0.41] } };
    const halfWay = { '1': { on: true, bri: 1, colormode: 'xy', xy: [0.352, 0.181], reachable: true } };
    const bright = { '1': { on: true, bri: 200, colormode: 'xy', xy: [0.352, 0.181], reachable: true } };
    expect(effect.fixNeeds(saved, halfWay, ['1'], {})).toEqual({ colour: ['1'], bri: [] });
    expect(effect.fixNeeds(saved, bright, ['1'], {})).toEqual({ colour: [], bri: [] });
  });

  it('lights that are off are left alone by the late check', async () => {
    const r = await one({ loseGroup: missesGroup('1', (k) => k === FINAL_UP), loseUni: losesOwn('1', /^\{"bri":254,/) }, {
      after: (br: any) => br.user(40000, '1', { on: false, transitiontime: 4 }),
    });
    expect(r.problems).toEqual([]);
    expect(times(r.br, /^\[TV\] @\d+ LIGHT 1 /).filter((t: number) => t > 40000)).toEqual([]);
  });

  it('the late check never touches lights while another run (or clean-up) holds the bridge', async () => {
    const r = await one({ loseGroup: missesGroup('1', (k) => k === FINAL_UP), loseUni: losesOwn('1', /^\{"bri":254,/) }, {
      after: (br: any, sim: any) => {
        // Another TV's run group appears 25 s after the start and stays (live) for a minute.
        sim.at(40000, () => { br.groups['77'] = { name: 'ringtv tmp ' + Math.floor((T0 + sim.t) / 1000 - 0) + ' zzzz', type: 'LightGroup', lights: ['3'] }; });
        sim.at(85000, () => { delete br.groups['77']; });
      },
    });
    expect(times(r.br, /^\[TV\] @\d+ LIGHT /).filter((t: number) => t > 40000 && t < 85000)).toEqual([]);
  });

  it('Disconnect (forget) stops the late check: no read or command after it', async () => {
    let gone = false;
    const sim = makeSim();
    const br = makeBridge(sim, home(), { optimisticMs: OPTIMISTIC_MS, loseGroup: missesGroup('1', (k) => k === FINAL_UP), loseUni: losesOwn('1', /^\{"bri":254,/) });
    const reads: number[] = [];
    const api = br.api.for('TV', {});
    const rec = { ...api, get: (p: string) => { if (p === '/lights') reads.push(sim.t); return api.get(p); } };
    effect.runBreathe(rec, ['1'], deps(sim, {}, { forgotten: () => gone }));
    sim.at(35000, () => { gone = true; });
    await sim.run();
    expect(reads.filter((t) => t > 35000)).toEqual([]);
    expect(times(br, /^\[TV\] @\d+ LIGHT /).filter((t: number) => t > 35000)).toEqual([]);
  });

  it('the service holds an activity for the late check, and still answers at the end of the visible effect', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, home(), { optimisticMs: OPTIMISTIC_MS, loseGroup: missesGroup('1', (k) => k === FINAL_UP), loseUni: losesOwn('1', /^\{"bri":254,/) });
    const api = br.api.for('TV', {});
    const s = service.start(FakeService, { bridgeApi: () => api, now: () => sim.t, sleep: (ms: number) => sim.sleep(ms) });
    let answeredAt = -1;
    let idleAt = -1;
    (async () => {
      const r = await s.call('breathe', { bridge: BRIDGE, groupIds: ['1'] });
      answeredAt = sim.t;
      expect(r.result).toMatchObject({ ran: true });
      await s.whenAllIdle();
      idleAt = sim.t;
    })();
    await sim.run();
    const finalUp = Math.max(...times(br, /^\[TV\] @\d+ GROUP \d+ scene ringtv up /));
    // The answer comes once the visible effect is over: the room fade-up and each light's own.
    const ownUps = times(br, /^\[TV\] @\d+ LIGHT \d \{"bri":(254|120|200),/).filter((t: number) => t > finalUp && t < finalUp + 5000);
    expect(ownUps.length).toBe(3);
    expect(answeredAt).toBeGreaterThanOrEqual(Math.max(...ownUps));
    expect(answeredAt - Math.max(...ownUps)).toBeLessThan(1000);
    expect(idleAt - lastStepOr(br)).toBeGreaterThan(0);
    expect(idleAt).toBeGreaterThan(finalUp + 60000);
    expect(br.problems.concat(br.endProblems())).toEqual([]);
  });
});

/** The last command of the run's visible effect and first checks, or -1 before the final up. */
function lastStepOr(br: any) {
  const ups = times(br, /^\[TV\] @\d+ GROUP \d+ scene ringtv up /);
  if (ups.length < 4) return -1;
  const finalUp = Math.max(...ups);
  const after = times(br, /^\[TV\] @\d+ LIGHT /).filter((t: number) => t > finalUp && t < finalUp + 5000);
  return after.length ? Math.max(...after) : finalUp;
}

describe('fix B 2: the late check and a new run within that minute (the new run wins; the old check stands aside)', () => {
  /**
   * Run A (as api 'A') leaves light 1 needing the late check; run B (as api 'B', same service memory)
   * is asked `bAfterMs` after A's last command. `bGroups`: what B runs on.
   */
  async function aThenB(o: { bAfterMs: number; bGroups?: string[]; aBridge?: any }) {
    const sim = makeSim();
    const br = makeBridge(sim, home(), { optimisticMs: OPTIMISTIC_MS, ...(o.aBridge || { loseGroup: missesGroup('1', (k) => k === FINAL_UP, 'A'), loseUni: losesOwn('1', /^\{"bri":254,/, 'A') }) });
    const memory: any = {};
    const out: any = { br, sim, memory };
    (async () => {
      out.a = await effect.runBreathe(br.api.for('A', {}), ['1'], deps(sim, memory));
      out.aEnd = sim.t;
      out.aLast = lastStep(br, 'A');
      await sim.sleep(Math.max(0, out.aLast + o.bAfterMs - sim.t));
      out.bAsked = sim.t;
      out.b = await effect.runBreathe(br.api.for('B', {}), o.bGroups || ['1'], deps(sim, memory));
      out.bEnd = sim.t;
      out.lateAfterB = (memory.lates || [])[(memory.lates || []).length - 1];
      out.lateChecksAfterB = (memory.lates || []).map((L: any) => Object.keys(L.entries).sort());
    })();
    await sim.run();
    out.problems = br.problems.concat(br.endProblems());
    out.exceptions = br.exceptions;
    out.bFirst = times(br, /^\[B\] @\d+ (GROUP|LIGHT) /)[0];
    out.bLast = out.b && out.b.lights ? lastStep(br, 'B', out.bEnd) : -1;
    return out;
  }

  it('B asked 20 s after A\'s last step (A\'s late check not yet due): A\'s check never runs, B puts every light back and checks them late itself', async () => {
    const r = await aThenB({ bAfterMs: 20000 });
    expect(r.b).toMatchObject({ ran: true });
    expect(r.problems).toEqual([]);
    expect(r.exceptions).toEqual([]);
    // Nothing from A once B was asked.
    expect(times(r.br, /^\[A\] @\d+ /).filter((t: number) => t >= r.bAsked)).toEqual([]);
    // B's own late reads came about 30 s and 60 s after B's last step.
    const bReads = times(r.br, /^\[B\] @\d+ (GROUP|LIGHT) /);
    expect(bReads.length).toBeGreaterThan(0);
    expect(Math.abs(r.lateAfterB.from - (T0 + r.bLast))).toBeLessThan(100);
    // B's lights left A's check (B's saved states win): only B's own check goes on.
    expect(r.lateChecksAfterB).toEqual([['1', '2', '3']]);
    // B's own fade-up reached light 1: its late check found nothing to put back.
    expect(times(r.br, /^\[B\] @\d+ LIGHT 1 /).filter((t: number) => t > r.bEnd)).toEqual([]);
    expect(r.lateAfterB.reads.map((t: number) => t - T0 - r.bLast)).toEqual([expect.any(Number), expect.any(Number)]);
    expect(r.lateAfterB.reads[0] - T0 - r.bLast).toBeGreaterThanOrEqual(29900);
  });

  it('round 2 (M-1): B asked while A\'s late fix is under way: the fix stops at its next command, B waits only for the fade of the one sent, and A finishes the light after B', async () => {
    // Light 1 comes up Ring blue (its own colour missed both ways): A's late fix is dim, dim, colour, up.
    const r = await aThenB({ bAfterMs: 31000, aBridge: { loseGroup: missesGroup('1', (k) => k === OWN, 'A'), loseUni: losesOwn('1', /^\{"xy":\[0\.4573/, 'A') } });
    const aFix = times(r.br, /^\[A\] @\d+ LIGHT 1 /).filter((t: number) => t > r.aLast + 29000);
    const beforeB = aFix.filter((t: number) => t < r.bFirst);
    const afterB = aFix.filter((t: number) => t > r.bFirst);
    // Stopped part-way (not all four commands before B).
    expect(beforeB.length).toBeGreaterThanOrEqual(1);
    expect(beforeB.length).toBeLessThan(4);
    expect(beforeB[0]).toBeLessThan(r.bAsked);
    // B waited for that command's fade, and no longer than that (plus its own reads).
    expect(r.bFirst - beforeB[beforeB.length - 1]).toBeGreaterThanOrEqual(1000);
    expect(r.bFirst - r.bAsked).toBeLessThan(3000);
    // Nothing from A during B; A's check put light 1 back once B had ended (dim, dim, colour, up).
    expect(times(r.br, /^\[A\] @\d+ /).filter((t: number) => t > r.bFirst && t < r.bEnd)).toEqual([]);
    expect(afterB.length).toBe(4);
    expect(afterB[0]).toBeGreaterThan(r.bEnd);
    expect(r.b).toMatchObject({ ran: true });
    expect(r.problems).toEqual([]);
    expect(r.exceptions).toEqual([]);
  });

  it('B on other lights: A\'s late check for light 1 stands aside during B, then goes on (its read overdue: at once), and nothing is fought over', async () => {
    const h: any = home();
    h.lights['4'] = { on: true, bri: 150, colormode: 'xy', xy: [0.4, 0.4], reachable: true };
    const sim = makeSim();
    const br = makeBridge(sim, h, { optimisticMs: OPTIMISTIC_MS, loseGroup: missesGroup('1', (k) => k === FINAL_UP, 'A'), loseUni: losesOwn('1', /^\{"bri":254,/, 'A') });
    const memory: any = {};
    let aLast = 0;
    let bAsked = 0;
    let bEnd = 0;
    (async () => {
      await effect.runBreathe(br.api.for('A', {}), ['1'], deps(sim, memory));
      aLast = lastStep(br, 'A');
      await sim.sleep(aLast + 20000 - sim.t);
      bAsked = sim.t;
      await effect.runBreathe(br.api.for('B', {}), ['2'], deps(sim, memory));
      bEnd = sim.t;
    })();
    await sim.run();
    const bLast = lastStep(br, 'B', bEnd);
    // Nothing from A's check while B goes on.
    expect(times(br, /^\[A\] @\d+ /).filter((t: number) => t >= bAsked && t <= bEnd)).toEqual([]);
    // A's ~30 s read came due during B: light 1 is put back by A's check once B has ended.
    const fix = times(br, /^\[A\] @\d+ LIGHT 1 \{"bri":254/).filter((t: number) => t > aLast + 1000);
    expect(fix.length).toBe(1);
    expect(fix[0]).toBeGreaterThan(bEnd);
    expect(fix[0] - bLast).toBeGreaterThanOrEqual(1100);
    expect(fix[0] - bEnd).toBeLessThan(2000);
    expect(br.problems.concat(br.endProblems())).toEqual([]);
    expect(br.exceptions).toEqual([]);
  });

  it('a new run that sends nothing (no light on in its area): A\'s late check resumes on its own schedule', async () => {
    const r = await aThenB({ bAfterMs: 20000, bGroups: ['2'] });
    expect(r.b).toMatchObject({ lights: 0 });
    const fix = times(r.br, /^\[A\] @\d+ LIGHT 1 \{"bri":254/).filter((t: number) => t > r.aLast + 29000);
    expect(fix.length).toBe(1);
    expect(fix[0] - r.aLast).toBeLessThan(33000);
    expect(r.problems).toEqual([]);
  });

  it('within the minute a light still dim from A (late fix not yet done) is taken at A\'s saved brightness by B, even once A\'s memory is over 60 s old', async () => {
    // Light 1 misses the final up and its own fade-up, and the bridge says it is back for 45 s (so
    // A's checks and its ~30 s read are fooled, and A ends with its items gone): B, asked 58 s after
    // A's last step (before A's ~60 s read; A's read of light 1 is then over 60 s old), reads it at
    // bri 1 and must not take that for its own.
    const r = await aThenB({ bAfterMs: 58000, aBridge: { optimisticMs: 45000, loseGroup: missesGroup('1', (k) => k === FINAL_UP, 'A'), loseUni: losesOwn('1', /^\{"bri":254,/, 'A') } });
    expect(r.a).toMatchObject({ ran: true, kept: false });
    expect(r.b).toMatchObject({ ran: true });
    expect(r.b.remembered).toContain('1');
    expect(r.problems).toEqual([]);
    expect(r.exceptions).toEqual([]);
  });
});

describe('fix B round 2 (M-3): single-light commands go out several at a time', () => {
  const many = (n: number) => {
    const lights: any = {};
    const ids: string[] = [];
    for (let i = 1; i <= n; i++) { ids.push(String(i)); lights[String(i)] = { on: true, bri: 254 - i * 5, colormode: 'xy', xy: [0.3 + i * 0.005, 0.33], reachable: true }; }
    return { groups: { '1': { name: 'Living', type: 'Room', lights: ids } }, lights };
  };

  it('19 lights at 300 ms a request: at most 3 waiting for an answer, at least 100 ms apart, at most 10 requests a second (round 5: reads counted); each colour and fade-up right after a read of that light; the room is at bri 1 for at most 15 s at the end, and the net is due within 90 s', async () => {
    const sim = makeSim();
    const br = makeBridge(sim, many(19), {});
    const a0 = br.api.for('TV', { latency: 300 });
    let inFlight = 0;
    let maxInFlight = 0;
    /** Every single-light request: its kind, light, send and answer times. */
    const reqs: Array<{ kind: string; id: string; t: number; done: number; body?: any }> = [];
    const track = async (kind: string, id: string, f: () => Promise<any>, body?: any) => {
      const r = { kind, id, t: sim.t, done: -1, body };
      reqs.push(r);
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      try { return await f(); } finally { inFlight--; r.done = sim.t; }
    };
    const api = {
      ...a0,
      get: (p: string) => { const m = /^\/lights\/(\w+)$/.exec(p); return m ? track('read', m[1], () => a0.get(p)) : a0.get(p); },
      put: (p: string, b: any) => { const m = /^\/lights\/(\w+)\/state$/.exec(p); return m ? track('cmd', m[1], () => a0.put(p, b), b) : a0.put(p, b); },
    };
    let res: any;
    effect.runBreathe(api, ['1'], deps(sim, {})).then((x: any) => { res = x; });
    await sim.run();
    expect(br.problems.concat(br.endProblems())).toEqual([]);
    expect(br.exceptions).toEqual([]);
    const cmds = reqs.filter((r) => r.kind === 'cmd');
    expect(cmds.length).toBe(19 * 4); // opening dims, final dims, own colour, own fade-up
    expect(reqs.filter((r) => r.kind === 'read').length).toBe(19 * 2); // before each colour and fade-up
    expect(maxInFlight).toBe(3);
    // Commands at least 100 ms apart; a read at least 100 ms after any request.
    cmds.slice(1).forEach((c, i) => expect(c.t - cmds[i].t).toBeGreaterThanOrEqual(100));
    reqs.forEach((r, i) => { if (i && r.kind === 'read') expect(r.t - reqs[i - 1].t).toBeGreaterThanOrEqual(100); });
    // At most 10 requests (reads and commands) in any second.
    for (let i = 10; i < reqs.length; i++) expect(reqs[i].t - reqs[i - 10].t).toBeGreaterThanOrEqual(1000);
    // Each colour and fade-up goes right after a read of that light (back to back: nothing else to
    // that light between, and sent within 100 ms of that read's answer).
    for (const c of cmds.filter((x) => x.body.bri !== 1)) {
      const before = reqs.filter((r) => r.id === c.id && r.t < c.t);
      const read = before[before.length - 1];
      expect(read.kind).toBe('read');
      expect(c.t - read.done).toBeGreaterThanOrEqual(0);
      expect(c.t - read.done).toBeLessThan(100);
    }
    // The room's last bri-1 period: from the final room dim to the final room fade-up.
    const g = times(br, /^\[TV\] @\d+ GROUP /);
    expect(g.length).toBe(12);
    expect(g[11] - g[8]).toBeLessThanOrEqual(15000);
    expect(res.netDelayS).toBeLessThanOrEqual(90);
  });
});

describe('fix B round 2 (M-5): a bridge that stays optimistic past the ~30 s read', () => {
  it('light 1 misses the final up and its own fade-up, and the bridge says it is back for 45 s: the ~30 s read is fooled, the ~60 s read puts it back', async () => {
    const r = await one({ optimisticMs: 45000, loseGroup: missesGroup('1', (k) => k === FINAL_UP), loseUni: losesOwn('1', /^\{"bri":254,/) });
    expect(r.res).toMatchObject({ ran: true, kept: false, fixes: 0 });
    expect(r.problems).toEqual([]);
    expect(r.exceptions).toEqual([]);
    const late = r.lateReads.filter((t) => t > r.last + 20000);
    expect(late.length).toBe(2);
    const fix = times(r.br, /^\[TV\] @\d+ LIGHT 1 \{"bri":254,"transitiontime":10\}/).filter((t: number) => t > late[0]);
    expect(fix.length).toBe(1);
    expect(fix[0]).toBeGreaterThan(late[1]); // after the ~60 s read, not the ~30 s one
  });
});

describe('fix B round 4: a fix reads before its colour and its fade-up; a failed read is tried again; the collision rule is exact', () => {
  const NIGHT = { bri: 1, xy: [0.561, 0.4042] };
  const RED180 = { xy: [0.6, 0.3], bri: 180 };
  const RED254 = { xy: [0.6, 0.3], bri: 254 };
  const RED = { xy: [0.6, 0.3] };
  const OWN1 = colKey({ colormode: 'xy', xy: [0.4573, 0.41] });

  /**
   * Light 1 misses the room's own colour and the final up, and its own colour command is lost: it
   * comes up Ring blue, and a fix puts it back (dim, dim, own colour, up). `optimistic`: the bridge
   * reports it back for 25 s, so the reads at 2 s and 8 s are fooled and the late check fixes it.
   */
  const fixBridge = (optimistic: boolean) => {
    let lost = false;
    return {
      ...(optimistic ? { optimisticMs: OPTIMISTIC_MS } : {}),
      loseGroup: missesGroup('1', (k) => k === OWN || k === FINAL_UP),
      loseUni: (id: string, _t: number, w: string, b: any) => { if (lost || w !== 'TV' || id !== '1' || !b.xy) return false; lost = true; return true; },
    };
  };
  async function fixRun(optimistic: boolean, at: number | null, cmd: any) {
    const sim = makeSim();
    const br = makeBridge(sim, home(), fixBridge(optimistic));
    if (at !== null) br.user(at, '1', cmd);
    let res: any;
    effect.runBreathe(br.api.for('TV', {}), ['1'], deps(sim, {})).then((x: any) => { res = x; });
    await sim.run();
    return { br, res, sim };
  }
  /** Our commands to light 1 on their way when the person acted (sent no later, applied no earlier). */
  const inFlight = (br: any, at: number) => br.log.map((l: string) => /^\[TV\] light 1 @(\d+) (?:group|scene|light) (\{.*\}) \(/.exec(l)).filter(Boolean)
    .filter((m: any) => Number(m[1]) - 40 <= at && Number(m[1]) >= at).map((m: any) => m[2]);

  for (const optimistic of [false, true]) {
    const which = optimistic ? 'the late check\'s fix (~30 s after the run)' : 'the in-run fix (after the ~8 s read)';
    it(`I-1, ${which}: a person's night light set during the fix is never raised; a bright change during it is kept, with no colour fade while bright`, async () => {
      const ref = await fixRun(optimistic, null, null);
      const fix = times(ref.br, /^\[TV\] @\d+ LIGHT 1 /).slice(-4);
      // The fix: dim, dim, own colour, up (light commands, each round after a read).
      expect(ref.br.log.filter((l: string) => /^\[TV\] @\d+ LIGHT 1 /.test(l)).slice(-4).map((l: string) => /LIGHT 1 (\{.*\})/.exec(l)![1]))
        .toEqual(['{"bri":1,"transitiontime":10}', '{"bri":1,"transitiontime":10}', '{"xy":[0.4573,0.41],"transitiontime":10}', '{"bri":254,"transitiontime":10}']);
      expect(fix[0]).toBeGreaterThan(optimistic ? ref.res.totalMs + 20000 : 20000);
      expect(ref.br.problems.concat(ref.br.endProblems())).toEqual([]);
      const bad: any[] = [];
      let n = 0;
      let collided = 0;
      for (const [name, cmd] of [['night', NIGHT], ['red 180', RED180], ['red 254', RED254], ['red', RED]] as Array<[string, any]>) {
        for (let at = fix[0] - 1000; at <= fix[3] + 500; at += 50) {
          n++;
          const r = await fixRun(optimistic, at, cmd);
          const end = r.br.stateAt('1', 1e12);
          const coll = inFlight(r.br, at);
          // Never a limit broken, never raised in a third colour (a raise on its way when they acted
          // is listed apart as a collision); collisions aside, no colour fade while bright either.
          if (r.br.problems.length) bad.push({ name, at, p: r.br.problems.slice(0, 1) });
          if (coll.length) { collided++; continue; }
          if (r.br.exceptions.length) bad.push({ name, at, e: r.br.exceptions.slice(0, 1) });
          // A bright change is theirs: it ends as they set it.
          if (cmd.bri !== undefined && cmd.bri > 2 && !(colKey(end) === colKey({ colormode: 'xy', xy: cmd.xy }) && end.bri === cmd.bri)) bad.push({ name, at, end: [end.bri, colKey(end)] });
          // A night light (or a colour set while the light is at or on its way to bri 1) is kept, or
          // put back to its own colour by the late check's half-way rule (spec item 9); never left
          // bright in that colour.
          const dimThen = cmd.bri !== undefined ? cmd.bri <= 2 : r.br.stateAt('1', at + 450).briTarget <= 2;
          if (dimThen && colKey(end) !== OWN1 && end.bri > 2) bad.push({ name, at, end: [end.bri, colKey(end)] });
        }
      }
      expect(bad.slice(0, 3)).toEqual([]);
      expect(n).toBeGreaterThan(250);
      expect(collided).toBeLessThan(n * 0.05);
    }, 300000);
  }

  it('I-1: a person\'s bright red set between a fix\'s dims and its colour leaves the fix: no colour while bright, kept as set', async () => {
    const ref = await fixRun(false, null, null);
    const fix = times(ref.br, /^\[TV\] @\d+ LIGHT 1 /).slice(-4);
    // The person sets red 180 just after the fix's second dim has landed.
    const r = await fixRun(false, fix[1] + 300, RED180);
    expect(r.br.problems).toEqual([]);
    expect(r.br.exceptions).toEqual([]);
    expect(times(r.br, /^\[TV\] @\d+ LIGHT 1 /).filter((t: number) => t > fix[1] + 300)).toEqual([]);
    expect(r.br.stateAt('1', 1e12)).toMatchObject({ bri: 180, xy: [0.6, 0.3] });
    expect(r.res.userChanged).toContain('1');
  });

  /** Reads of the lights are refused from `from` for `dur` ms; a person sets light 1 to `cmd` at `at`. */
  async function readsFail(from: number, dur: number, at: number, cmd: any) {
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    br.user(at, '1', cmd);
    const reads: Array<{ t: number; ok: boolean }> = [];
    const a0 = br.api.for('TV', { fault: (c: any) => (c.method === 'GET' && c.path === '/lights' && c.t >= from && c.t < from + dur ? 'refuse' : undefined) });
    const api = { ...a0, get: (p: string) => { if (p !== '/lights') return a0.get(p); const t = sim.t; return a0.get(p).then((x: any) => { reads.push({ t, ok: true }); return x; }, (e: any) => { reads.push({ t, ok: false }); throw e; }); } };
    let res: any;
    effect.runBreathe(api, ['1'], deps(sim, {})).then((x: any) => { res = x; });
    await sim.run();
    return { br, res, reads };
  }

  it('I-2: a person\'s red 180 survives one or two failed reads before a room fade-up: the read is tried again (about 1 s apart), sees it, and the fade-up leaves it out', async () => {
    // The first room fade-up is read for at 5350 and sent at 5400 (light 1 is at bri 1, blue); the
    // person sets red 180 at 5000.
    for (const fails of [1, 2]) {
      const r = await readsFail(5340, fails * 1000, 5000, RED180);
      const around = r.reads.filter((x) => x.t >= 5300 && x.t < 5300 + (fails + 1) * 1100);
      expect({ fails, reads: around.map((x) => x.ok) }).toEqual({ fails, reads: fails === 1 ? [false, true] : [false, false, true] });
      // About 1 s apart.
      expect(around[1].t - around[0].t).toBeGreaterThanOrEqual(1000);
      expect(around[1].t - around[0].t).toBeLessThan(1200);
      expect(r.res.error).toBeUndefined();
      expect(r.res.userChanged).toContain('1');
      expect({ fails, p: r.br.problems.concat(r.br.exceptions) }).toEqual({ fails, p: [] });
      expect(r.br.stateAt('1', 1e12)).toMatchObject({ bri: 180, xy: [0.6, 0.3] });
      // Every room fade-up still went (to the other lights).
      expect(times(r.br, /^\[TV\] @\d+ GROUP \d+ scene ringtv up /).length).toBe(4);
    }
  });

  it('I-2: three failed reads before a room fade-up go to the safe tail, which reads first: a read that succeeds there leaves the person\'s red 180 out; only when none succeeds does it dim without one (never a rise)', async () => {
    // Refused for 2.5 s: the read and both retries fail; the tail's own read (or its retry) gets through.
    const r = await readsFail(5340, 2500, 5000, RED180);
    expect(r.res.error).toBe('READ_FAILED');
    expect(r.res.userChanged).toContain('1');
    expect(r.br.problems.concat(r.br.exceptions)).toEqual([]);
    expect(times(r.br, /^\[TV\] @\d+ LIGHT 1 /).filter((t: number) => t > 5000)).toEqual([]);
    expect(times(r.br, /^\[TV\] @\d+ GROUP /).filter((t: number) => t > 5000).length).toBeGreaterThan(0);
    expect(r.br.stateAt('1', 1e12)).toMatchObject({ bri: 180, xy: [0.6, 0.3] });
    // Refused for 60 s: no read succeeds at all. The tail dims without a read (the person's red is
    // dimmed: accepted, on the safe side); nothing is ever raised in red, and no limit is broken.
    const r2 = await readsFail(5340, 60000, 5000, RED180);
    expect(r2.res.error).toBe('READ_FAILED');
    expect(r2.br.problems.concat(r2.br.exceptions)).toEqual([]);
    const rises = r2.br.log.filter((l: string) => { const m = /^\[(TV|NET)\] light 1 @\d+ \w+ \{"bri":(\d+),.*\(real bri (\d+), xy:0\.6000,0\.3000\)/.exec(l); return m && Number(m[2]) > Number(m[3]); });
    expect(rises).toEqual([]);
  });

  /**
   * Reads of the lights are refused in each window [from, ms]; people act ([at, light, command]).
   * `bridge`: the bridge's options (say fixBridge's).
   */
  async function flaky(o: { windows: Array<[number, number]>; people?: Array<[number, string, any]>; bridge?: any }) {
    const sim = makeSim();
    const br = makeBridge(sim, home(), o.bridge || {});
    (o.people || []).forEach(([at, id, cmd]) => br.user(at, id, cmd));
    const reads: Array<{ t: number; ok: boolean }> = [];
    const a0 = br.api.for('TV', { fault: (c: any) => (c.method === 'GET' && c.path === '/lights' && o.windows.some(([f, d]) => c.t >= f && c.t < f + d) ? 'refuse' : undefined) });
    const api = { ...a0, get: (p: string) => { if (p !== '/lights') return a0.get(p); const t = sim.t; return a0.get(p).then((x: any) => { reads.push({ t, ok: true }); return x; }, (e: any) => { reads.push({ t, ok: false }); throw e; }); } };
    let res: any;
    effect.runBreathe(api, ['1'], deps(sim, {})).then((x: any) => { res = x; });
    await sim.run();
    return { br, res, reads, problems: br.problems.concat(br.exceptions) };
  }

  it('I-2: the read right before the first command is tried again too: a person\'s red 180 set after the run\'s first read is left out, never dimmed', async () => {
    // The run reads everything at 0 s and the lights again at 550 ms, right before its first command
    // (600 ms); that read is refused once.
    const r = await flaky({ windows: [[540, 20]], people: [[300, '1', RED180]] });
    expect(r.problems).toEqual([]);
    expect(r.res.userChanged).toContain('1');
    expect(r.br.log.filter((l: string) => /^\[TV\] light 1 @/.test(l))).toEqual([]);
    expect(r.br.stateAt('1', 1e12)).toMatchObject({ bri: 180, xy: [0.6, 0.3] });
  });

  it('I-2: once a read in the safe tail has succeeded, the tail never dims without one: a person\'s red 180 set after it is not dimmed (the tail stops; the verify reads it)', async () => {
    // Reads refused 5.34-7.84 s (the fade-up's read and both retries: the tail, whose read gets
    // through at 8.6 s and leaves light 1 out); then 9-12.5 s (the read before the tail's second dim
    // and both retries). Light 3 is set red 180 at 9.2 s, after the tail's first dim.
    const r = await flaky({ windows: [[5340, 2500], [9000, 3500]], people: [[5000, '1', RED180], [9200, '3', RED180]] });
    expect(r.res.error).toBe('READ_FAILED');
    expect(r.res.tailError).toBe('READ_FAILED');
    expect(r.problems).toEqual([]);
    expect(r.res.userChanged).toEqual(expect.arrayContaining(['1', '3']));
    expect(times(r.br, /^\[TV\] @\d+ GROUP /).filter((t: number) => t > 9200)).toEqual([]);
    expect(r.br.stateAt('3', 1e12)).toMatchObject({ bri: 180, xy: [0.6, 0.3] });
    expect(r.br.stateAt('1', 1e12)).toMatchObject({ bri: 180, xy: [0.6, 0.3] });
    // Light 2, dimmed by the tail, is put back by the verify.
    expect(r.br.endProblems()).toEqual([]);
  });

  it('I-2: an unreadable ~2 s check gives way to the ~8 s one (before the net): a person\'s red 254 set then is kept, and the run does not leave it to its net', async () => {
    // Reads refused for 3 s around the ~2 s check after the last own fade-up (taken from the same run
    // without failures): that read and both retries fail. The person acts 250 ms before it.
    const ref = await flaky({ windows: [] });
    const lastCmd = Math.max(...times(ref.br, /^\[TV\] @\d+ (LIGHT|GROUP) /));
    const twoS = ref.reads.filter((x) => x.t > lastCmd)[0].t;
    const r = await flaky({ windows: [[twoS - 400, 3000]], people: [[twoS - 250, '1', RED254]] });
    const tried = r.reads.filter((x) => x.t >= twoS - 400 && x.t < twoS + 2600);
    expect(tried.map((x) => x.ok)).toEqual([false, false, false]);
    expect(r.problems).toEqual([]);
    expect(r.res.kept).toBe(false);
    expect(r.res.userChanged).toContain('1');
    expect(r.br.log.filter((l: string) => /^\[NET\] @\d+ GROUP/.test(l))).toEqual([]);
    expect(r.br.stateAt('1', 1e12)).toMatchObject({ bri: 254, xy: [0.6, 0.3] });
  });

  it('I-2: the late check\'s read is tried again about 1 s later when it fails (not left to the ~60 s read)', async () => {
    // Light 1 misses the final room fade-up and its own is lost (the bridge says it is back for 25 s).
    const bridge = () => {
      let lost = false;
      return { optimisticMs: OPTIMISTIC_MS, loseGroup: missesGroup('1', (k) => k === FINAL_UP), loseUni: (id: string, _t: number, w: string, b: any) => { if (lost || w !== 'TV' || id !== '1' || b.bri !== 254) return false; lost = true; return true; } };
    };
    // The ~30 s read, from the same run without failures; then that read is refused once.
    const ref = await flaky({ windows: [], bridge: bridge() });
    const at = ref.reads.filter((x) => x.t > 40000)[0].t;
    const r = await flaky({ windows: [[at - 10, 100]], bridge: bridge() });
    expect(r.problems.concat(r.br.endProblems())).toEqual([]);
    const late = r.reads.filter((x) => x.t > 40000);
    expect(late[0]).toMatchObject({ ok: false });
    expect(late[1].ok).toBe(true);
    expect(late[1].t - late[0].t).toBeGreaterThanOrEqual(1000);
    expect(late[1].t - late[0].t).toBeLessThan(1200);
    const fix = times(r.br, /^\[TV\] @\d+ LIGHT 1 \{"bri":254,/).filter((t: number) => t > 40000);
    expect(fix.length).toBe(1);
    expect(fix[0] - late[0].t).toBeLessThan(2000);
  });

  it('I-1: a light a person changes during the in-run fix also leaves the run\'s group: if the run then cannot read and keeps its net, the net leaves it alone', async () => {
    // The fix of light 1 (missed own colour and up, own colour lost): the person sets red 180 300 ms
    // after its second dim (before its colour); from 500 ms after its fade-up the lights cannot be read.
    const ref = await fixRun(false, null, null);
    const fix = times(ref.br, /^\[TV\] @\d+ LIGHT 1 /).slice(-4);
    const r = await flaky({ windows: [[fix[3] + 500, 100000]], people: [[fix[1] + 300, '1', RED180]], bridge: fixBridge(false) });
    expect(r.problems).toEqual([]);
    expect(r.res.kept).toBe(true);
    expect(r.res.userChanged).toContain('1');
    expect(r.br.log.filter((l: string) => /^\[NET\] @\d+ GROUP/.test(l)).length).toBeGreaterThan(0);
    expect(r.br.log.filter((l: string) => /^\[NET\] light 1 @/.test(l))).toEqual([]);
    expect(r.br.stateAt('1', 1e12)).toMatchObject({ bri: 180, xy: [0.6, 0.3] });
  });

  it('I-2: a read is tried again only while the wait and another read as long still fit before the net: reads that time out (6 s) from the ~8 s check on never run the run into its net', async () => {
    // Light reads time out from just after the ~2 s check (taken from the same run without failures)
    // on, so the ~8 s read and its retries time out.
    const ref = await flaky({ windows: [] });
    const lastCmd = Math.max(...times(ref.br, /^\[TV\] @\d+ (LIGHT|GROUP) /));
    const twoS = ref.reads.filter((x) => x.t > lastCmd)[0].t;
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    const api = br.api.for('TV', { fault: (c: any) => (c.method === 'GET' && c.path === '/lights' && c.t > twoS ? 'timeout' : undefined) });
    let res: any;
    effect.runBreathe(api, ['1'], deps(sim, {})).then((x: any) => { res = x; });
    await sim.run();
    // The ~8 s read and one retry (13 s); a second retry would end after the net's first timer, so
    // the run stops there and removes its net before that timer is due: no net command at all.
    expect(res).toMatchObject({ ran: true, kept: false });
    expect(br.log.filter((l: string) => /^\[NET\] @\d+ GROUP/.test(l))).toEqual([]);
    const netDel = times(br, /^\[TV\] @\d+ DELETE \/schedules\//);
    expect(netDel.length).toBe(4);
    expect(Math.max(...netDel)).toBeLessThan(res.netDelayS * 1000);
    expect(br.problems.concat(br.endProblems())).toEqual([]);
  });

  it('M-1: the simulator excuses a raise in a third colour only when ours was already on its way and no read before it could have seen the change', async () => {
    /** We read at `readAt`, the person sets light 1 red at `personAt` (it is at bri 1), we send it up at `sendAt`. */
    const probe = async (readAt: number, personAt: number, sendAt: number) => {
      const sim = makeSim();
      const br = makeBridge(sim, home(), {});
      const api = br.api.for('X', {});
      sim.at(0, () => { api.put('/lights/1/state', { bri: 1, transitiontime: 10 }); });
      sim.at(readAt, () => { api.get('/lights'); });
      br.user(personAt, '1', { xy: [0.6, 0.3] });
      sim.at(sendAt, () => { api.put('/lights/1/state', { bri: 254, transitiontime: 10 }); });
      await sim.run();
      return { raised: br.problems.filter((p: string) => /RAISED IN A THIRD COLOUR/.test(p)).length, collisions: br.collisions.length };
    };
    // On its way (sent at or before the change, applied 40 ms later): a collision.
    expect(await probe(2000, 3000, 3000)).toEqual({ raised: 0, collisions: 1 });
    expect(await probe(2000, 3030, 3000)).toEqual({ raised: 0, collisions: 1 });
    // Sent after the change, with no read since: ours, flagged (the old 60 ms rule excused the first two).
    expect(await probe(2000, 2950, 3000)).toEqual({ raised: 1, collisions: 0 });
    expect(await probe(2000, 2990, 3000)).toEqual({ raised: 1, collisions: 0 });
    expect(await probe(2000, 2500, 3000)).toEqual({ raised: 1, collisions: 0 });
    // Sent after a read that saw the change: flagged.
    expect(await probe(2800, 2500, 3000)).toEqual({ raised: 1, collisions: 0 });
  });

  it('M-1: a run that ignores its reads (mutant) is caught at every moment before its raise is sent; the real run never is', async () => {
    // effect.js with leaveOut ignoring every read (a light someone changed stays in the run).
    const Module = req('module');
    const fs = req('fs');
    const file = req.resolve('../../services/ringtv-hue/effect.js');
    const src = fs.readFileSync(file, 'utf8');
    const hook = 'async function leaveOut(cur, ids) {';
    expect(src.indexOf(hook)).toBeGreaterThan(0);
    const m = new Module(file, null);
    m.filename = file;
    m.paths = Module._nodeModulePaths(file.replace(/[\\/][^\\/]*$/, ''));
    m._compile(src.replace(hook, hook + ' return;'), file);
    const mutant = m.exports;
    // The first room fade-up is sent at 5400 (light 1 at bri 1, blue): the person sets red 180 at
    // every 10 ms from 5200 to 5430.
    const caught: number[] = [];
    const excused: number[] = [];
    for (let at = 5200; at <= 5430; at += 10) {
      for (const [who, eff] of [['mutant', mutant], ['real', effect]] as Array<[string, any]>) {
        const sim = makeSim();
        const br = makeBridge(sim, home(), {});
        br.user(at, '1', RED180);
        eff.runBreathe(br.api.for('TV', {}), ['1'], deps(sim, {}));
        await sim.run();
        // The first room fade-up reaches light 1 at 5440.
        const first = (l: string) => /light 1 @5440 scene /.test(l);
        if (who === 'real') expect({ at, p: br.problems }).toEqual({ at, p: [] });
        else if (br.problems.some((p: string) => first(p) && /RAISED IN A THIRD COLOUR/.test(p))) caught.push(at);
        else if (br.collisions.some(first)) excused.push(at);
        // (The mutant raises the red light again at its later fade-ups: flagged every time.)
        if (who === 'mutant') expect({ at, later: br.problems.some((p: string) => !first(p) && /RAISED IN A THIRD COLOUR/.test(p)) }).toEqual({ at, later: true });
      }
    }
    // Caught for every change before the send (the old 60 ms rule let 5340-5390 through as
    // "collisions"); a change at or after the send is the accepted collision.
    expect(caught).toEqual(Array.from({ length: 20 }, (_x, i) => 5200 + i * 10));
    expect(excused).toEqual([5400, 5410, 5420, 5430]);
  }, 60000);
});

describe('fix B round 5: each light is read right before its colour or fade-up', () => {
  const many19 = () => {
    const lights: any = {};
    const ids: string[] = [];
    for (let i = 1; i <= 19; i++) { ids.push(String(i)); lights[String(i)] = { on: true, bri: 254 - i * 5, colormode: 'xy', xy: [0.3 + i * 0.005, 0.33], reachable: true }; }
    return { groups: { '1': { name: 'Living', type: 'Room', lights: ids } }, lights };
  };
  const ACTS: Array<[string, any]> = [['night', { bri: 1, xy: [0.561, 0.4042] }], ['red 180', { xy: [0.6, 0.3], bri: 180 }], ['red 254', { xy: [0.6, 0.3], bri: 254 }], ['red', { xy: [0.6, 0.3] }]];

  /** One run on `init` (requests taking `latency`); a person sets light `id` to `cmd` at `at`. */
  async function runOn(init: () => any, latency: number, id: string, at: number | null, cmd: any) {
    const sim = makeSim();
    const br = makeBridge(sim, init(), {});
    if (at !== null) br.user(at, id, cmd);
    effect.runBreathe(br.api.for('TV', { latency }), ['1'], deps(sim, {}));
    await sim.run();
    return br;
  }

  for (const [scale, init, latency, id] of [['the test home, light 3 (the last of each round)', home, 40, '3'], ['the owner\'s scale (19 lights, 300 ms requests), light 19', many19, 300, '19']] as Array<[string, () => any, number, string]>) {
    it(`${scale}: a person acting just before its own colour or its own fade-up is never raised in a third colour and never gets a colour fade while bright (only a command already on its way collides)`, async () => {
      const ref = await runOn(init, latency, id, null, null);
      const own = ref.log.filter((l: string) => new RegExp('^\\[TV\\] @\\d+ LIGHT ' + id + ' ').test(l));
      // Its own colour and its own fade-up (the last two of its four commands), as they reached the bridge.
      const marks = own.slice(-2).map((l: string) => Number(/@(\d+)/.exec(l)![1]));
      expect(own.slice(-2).map((l: string) => /LIGHT \d+ (\{"\w+)/.exec(l)![1])).toEqual(['{"xy', '{"bri']);
      const bad: any[] = [];
      let n = 0;
      let collided = 0;
      for (const [name, cmd] of ACTS) {
        for (const m of marks) {
          for (let at = m - 3000; at <= m + 200; at += 50) {
            n++;
            const br = await runOn(init, latency, id, at, cmd);
            // A command of ours to that light already on its way when the person acted.
            const onWay = br.log.some((l: string) => { const x = new RegExp('^\\[TV\\] light ' + id + ' @(\\d+) ').exec(l); return !!x && Number(x[1]) - latency <= at && Number(x[1]) >= at; });
            if (onWay) collided++;
            const raised = br.problems.filter((p: string) => /RAISED IN A THIRD COLOUR/.test(p));
            if (raised.length) bad.push({ name, at, raised: raised.slice(0, 1) });
            if (!onWay && (br.problems.length || br.exceptions.length)) bad.push({ name, at, p: br.problems.slice(0, 1), e: br.exceptions.slice(0, 1) });
          }
        }
      }
      expect(bad.slice(0, 3)).toEqual([]);
      expect(n).toBeGreaterThan(400);
      expect(collided).toBeLessThan(n * 0.15);
    }, 300000);
  }

  it('the fixes and the sit-out fade-up read each light right before its colour or fade-up too: a person acting on light 3 (the last of three) just before is never raised in a third colour, nor gets a colour fade while bright', async () => {
    const all = ['1', '2', '3'];
    /** Each light misses some of the run's group commands (`k`), and loses its first own command matching `re`. */
    const misses = (k: (n: number) => boolean, re: RegExp | null) => {
      const seen: Record<string, number> = {};
      const lost: Record<string, boolean> = {};
      return {
        loseGroup: (id: string, _t: number, w: string) => { if (w !== 'TV') return false; seen[id] = (seen[id] === undefined ? -1 : seen[id]) + 1; return k(seen[id]); },
        loseUni: (id: string, _t: number, w: string, b: any) => { if (!re || w !== 'TV' || lost[id] || !re.test(JSON.stringify(b))) return false; lost[id] = true; return true; },
      };
    };
    const scenarios: Array<[string, () => any, any]> = [
      // All three come up Ring blue: the in-run fix dims, recolours and fades each up.
      ['a colour fix', () => misses((n) => n === OWN || n === FINAL_UP, /^\{"(xy|ct)"/), null],
      // All three stay at bri 1 in their own colour: the in-run fix fades each up.
      ['a fade-up fix', () => misses((n) => n === FINAL_UP, /^\{"bri":(254|120|200),/), null],
      // Each light's own opening dim is refused: they sit the blue out and are faded back up.
      ['the sit-out fade-up', () => ({}), (c: any) => (c.method === 'PUT' && /^\/lights\/\d\/state$/.test(c.path) && c.body.bri === 1 && c.t < 4000 ? 'refuse' : undefined)],
    ];
    const bad: any[] = [];
    let n = 0;
    for (const [name, bridge, fault] of scenarios) {
      const go = async (at: number | null, cmd: any) => {
        const sim = makeSim();
        const br = makeBridge(sim, home(), bridge());
        if (at !== null) br.user(at, '3', cmd);
        let res: any;
        effect.runBreathe(br.api.for('TV', fault ? { fault } : {}), ['1'], deps(sim, {})).then((x: any) => { res = x; });
        await sim.run();
        return { br, res };
      };
      const ref = await go(null, null);
      expect({ name, p: ref.br.problems.concat(ref.br.endProblems()) }).toEqual({ name, p: [] });
      // Light 3's colours and fade-ups that came after a read of light 3 alone (as they reached the bridge).
      const marks = ref.br.log.filter((l: string) => /^\[TV\] @\d+ LIGHT 3 \{"(xy|bri":200)/.test(l)).map((l: string) => Number(/@(\d+)/.exec(l)![1]));
      expect({ name, some: marks.length > 0 }).toEqual({ name, some: true });
      for (const cmd of [{ bri: 1, xy: [0.561, 0.4042] }, { xy: [0.6, 0.3], bri: 180 }]) {
        for (const m of marks) {
          for (let at = m - 1000; at <= m + 60; at += 20) {
            n++;
            const r = await go(at, cmd);
            const onWay = r.br.log.some((l: string) => { const x = /^\[TV\] light 3 @(\d+) /.exec(l); return !!x && Number(x[1]) - 40 <= at && Number(x[1]) >= at; });
            const raised = r.br.problems.filter((p: string) => /RAISED IN A THIRD COLOUR/.test(p));
            if (raised.length || (!onWay && (r.br.problems.length || r.br.exceptions.length))) bad.push({ name, at, p: r.br.problems.slice(0, 1), e: r.br.exceptions.slice(0, 1) });
          }
        }
      }
    }
    expect(bad.slice(0, 3)).toEqual([]);
    expect(n).toBeGreaterThan(300);
  }, 300000);

  it('a light whose own read fails right before its colour is left out (no colour, no fade-up of its own): it stays as it is, and the checks put it back', async () => {
    const sim = makeSim();
    // Light 1 misses the room's own colour, so only its own colour command could set it.
    const br = makeBridge(sim, home(), { loseGroup: missesGroup('1', (k) => k === OWN) });
    let ownScene = Infinity;
    const a0 = br.api.for('TV', { fault: (c: any) => (c.method === 'GET' && c.path === '/lights/1' && c.t > ownScene && c.t < ownScene + 3000 ? 'refuse' : undefined) });
    const api = {
      ...a0,
      put: (p: string, b: any) => {
        if (/\/groups\/\d+\/action$/.test(p) && b.scene && /^ringtv own /.test(String(br.scenes[b.scene] && br.scenes[b.scene].name))) ownScene = sim.t;
        return a0.put(p, b);
      },
    };
    let res: any;
    effect.runBreathe(api, ['1'], deps(sim, {})).then((x: any) => { res = x; });
    await sim.run();
    expect(ownScene).toBeLessThan(Infinity);
    // No own colour and no own fade-up for light 1 in the run's own rounds.
    const own = times(br, /^\[TV\] @\d+ LIGHT 1 \{"(xy|bri":254)/).filter((t: number) => t > ownScene && t < ownScene + 5000);
    expect(own).toEqual([]);
    // Lights 2 and 3 got theirs.
    expect(times(br, /^\[TV\] @\d+ LIGHT [23] \{"(xy|ct)"/).filter((t: number) => t > ownScene).length).toBe(2);
    expect(res.fixes).toBeGreaterThan(0);
    expect(br.problems.concat(br.endProblems())).toEqual([]);
    expect(br.exceptions).toEqual([]);
  });
});

describe('fix B closure (N5-1, N5-2, N5-3)', () => {
  const manyN = (n: number) => {
    const lights: any = {};
    const ids: string[] = [];
    for (let i = 1; i <= n; i++) { ids.push(String(i)); lights[String(i)] = { on: true, bri: 254 - i * 5, colormode: 'xy', xy: [0.3 + i * 0.005, 0.33], reachable: true }; }
    return { groups: { '1': { name: 'Living', type: 'Room', lights: ids } }, lights };
  };
  /** One run; `track` records every single-light request (kind, light, sent, answered, body). */
  async function paced(init: any, latency: number, opts: { person?: [number, string, any]; bridge?: any; fault?: any } = {}) {
    const sim = makeSim();
    const br = makeBridge(sim, init, opts.bridge || {});
    if (opts.person) br.user(opts.person[0], opts.person[1], opts.person[2]);
    const a0 = br.api.for('TV', { latency, fault: opts.fault });
    let inFlight = 0;
    let maxInFlight = 0;
    const reqs: Array<{ kind: string; id: string; t: number; done: number; body?: any }> = [];
    const track = async (kind: string, id: string, f: () => Promise<any>, body?: any) => {
      const r = { kind, id, t: sim.t, done: -1, body };
      reqs.push(r);
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      try { return await f(); } finally { inFlight--; r.done = sim.t; }
    };
    const api = {
      ...a0,
      get: (p: string) => { const m = /^\/lights\/(\w+)$/.exec(p); return m ? track('read', m[1], () => a0.get(p)) : a0.get(p); },
      put: (p: string, b: any) => { const m = /^\/lights\/(\w+)\/state$/.exec(p); return m ? track('cmd', m[1], () => a0.put(p, b), b) : a0.put(p, b); },
    };
    let res: any;
    effect.runBreathe(api, ['1'], deps(sim, {})).then((x: any) => { res = x; });
    await sim.run();
    return { br, res, reqs, maxInFlight, sim };
  }
  /** Our command to light `id` on its way when the person acted at `at` (sent no later, applied no earlier). */
  const onWay = (br: any, id: string, at: number, latency: number) => br.log.some((l: string) => {
    const x = new RegExp('^\\[TV\\] light ' + id + ' @(\\d+) ').exec(l);
    return !!x && Number(x[1]) - latency <= at && Number(x[1]) >= at;
  });

  it('N5-1: at 100, 150, 240 and 300 ms a request, with 6, 19 and 25 lights, each colour and fade-up goes the moment its own read has answered (never held by the 10-a-second cap), and every limit holds', async () => {
    for (const n of [6, 19, 25]) {
      for (const latency of [100, 150, 240, 300]) {
        const r = await paced(manyN(n), latency);
        const where = { n, latency };
        expect({ ...where, p: r.br.problems.concat(r.br.endProblems()), e: r.br.exceptions }).toEqual({ ...where, p: [], e: [] });
        const cmds = r.reqs.filter((x) => x.kind === 'cmd');
        expect({ ...where, cmds: cmds.length, reads: r.reqs.filter((x) => x.kind === 'read').length }).toEqual({ ...where, cmds: n * 4, reads: n * 2 });
        expect({ ...where, maxInFlight: r.maxInFlight <= 3 }).toEqual({ ...where, maxInFlight: true });
        cmds.slice(1).forEach((c, i) => expect({ ...where, gap: c.t - cmds[i].t >= 100 }).toEqual({ ...where, gap: true }));
        r.reqs.forEach((x, i) => { if (i && x.kind === 'read') expect({ ...where, readGap: x.t - r.reqs[i - 1].t >= 100 }).toEqual({ ...where, readGap: true }); });
        for (let i = 10; i < r.reqs.length; i++) expect({ ...where, perSecond: r.reqs[i].t - r.reqs[i - 10].t >= 1000 }).toEqual({ ...where, perSecond: true });
        for (const c of cmds.filter((x) => x.body.bri !== 1)) {
          const before = r.reqs.filter((x) => x.id === c.id && x.t < c.t);
          const read = before[before.length - 1];
          expect({ ...where, kind: read.kind, held: c.t - read.done }).toEqual({ ...where, kind: 'read', held: 0 });
        }
      }
    }
  }, 120000);

  it('N5-1: a command that would still be held more than 100 ms after its own read answered (reads answering together) is left out, not sent late', async () => {
    // The one-light reads of lights 1, 2 and 3 take 300, 200 and 100 ms longer: sent 100 ms apart,
    // they answer together, and the commands must still go 100 ms apart.
    const sim = makeSim();
    const br = makeBridge(sim, home(), {});
    const a0 = br.api.for('TV', {});
    const extra: Record<string, number> = { '1': 300, '2': 200, '3': 100 };
    const reqs: Array<{ kind: string; id: string; t: number; done: number; body?: any }> = [];
    const track = async (kind: string, id: string, f: () => Promise<any>, body?: any) => {
      const r = { kind, id, t: sim.t, done: -1, body };
      reqs.push(r);
      try { return await f(); } finally { r.done = sim.t; }
    };
    const api = {
      ...a0,
      get: (p: string) => { const m = /^\/lights\/(\w+)$/.exec(p); return m ? track('read', m[1], async () => { await sim.sleep(extra[m[1]]); return a0.get(p); }) : a0.get(p); },
      put: (p: string, b: any) => { const m = /^\/lights\/(\w+)\/state$/.exec(p); return m ? track('cmd', m[1], () => a0.put(p, b), b) : a0.put(p, b); },
    };
    effect.runBreathe(api, ['1'], deps(sim, {}));
    await sim.run();
    let leftOut = 0;
    for (const rd of reqs.filter((x) => x.kind === 'read')) {
      const next = reqs.filter((x) => x.id === rd.id && x.t > rd.t)[0];
      if (!next || next.kind !== 'cmd' || next.body.bri === 1) { leftOut++; continue; }
      expect(next.t - rd.done).toBeLessThanOrEqual(100);
    }
    expect(leftOut).toBeGreaterThan(0);
    expect(br.problems).toEqual([]);
    expect(br.exceptions).toEqual([]);
    // The lights left out are put back by the checks.
    expect(br.endProblems()).toEqual([]);
  });

  it('N5-1 (the review\'s sweep): 19 lights at 100 ms a request; a night light or red 180 just before any light\'s colour or fade-up is never raised in a third colour nor gets a colour fade while bright (only a command already on its way collides)', async () => {
    const ref = await paced(manyN(19), 100);
    const bad: any[] = [];
    let n = 0;
    let collided = 0;
    for (const id of ['5', '12', '19']) {
      const marks = ref.reqs.filter((x) => x.kind === 'cmd' && x.id === id && x.body.bri !== 1).map((x) => x.t);
      expect(marks.length).toBe(2);
      for (const cmd of [{ bri: 1, xy: [0.561, 0.4042] }, { xy: [0.6, 0.3], bri: 180 }]) {
        for (const m of marks) {
          for (let at = m - 700; at <= m + 100; at += 25) {
            n++;
            const r = await paced(manyN(19), 100, { person: [at, id, cmd] });
            if (onWay(r.br, id, at, 100)) { collided++; continue; }
            if (r.br.problems.length || r.br.exceptions.length) bad.push({ id, at, p: r.br.problems.slice(0, 1), e: r.br.exceptions.slice(0, 1) });
          }
        }
      }
    }
    expect(bad.slice(0, 3)).toEqual([]);
    expect(n).toBeGreaterThan(350);
    expect(collided).toBeLessThan(n * 0.2);
  }, 300000);

  it('N5-2: a person who raises only the brightness of a light still at bri 1 in Ring blue gets no colour change while bright: at the room\'s own colour, at its own colour (it missed the room\'s), and in a fix (in the run and in the late check)', async () => {
    const BRI = { bri: 200 };
    const bad: any[] = [];
    let n = 0;
    // The run: light 3 (the last of each round), with and without missing the room's own colour.
    for (const missOwn of [false, true]) {
      for (let at = 200; at <= 30000; at += 100) {
        n++;
        const r = await paced(home(), 40, { person: [at, '3', BRI], bridge: missOwn ? { loseGroup: missesGroup('3', (k) => k === OWN) } : {} });
        if (onWay(r.br, '3', at, 40)) continue;
        if (r.br.exceptions.length) bad.push({ missOwn, at, e: r.br.exceptions.slice(0, 1) });
      }
    }
    // A fix: light 1 misses the room's own colour and the final up, and loses its own colour.
    for (const optimistic of [false, true]) {
      const bridge = () => {
        let lost = false;
        return { ...(optimistic ? { optimisticMs: OPTIMISTIC_MS } : {}), loseGroup: missesGroup('1', (k) => k === OWN || k === FINAL_UP), loseUni: (id: string, _t: number, w: string, b: any) => { if (lost || w !== 'TV' || id !== '1' || !b.xy) return false; lost = true; return true; } };
      };
      const ref = await paced(home(), 40, { bridge: bridge() });
      const fix = ref.reqs.filter((x) => x.kind === 'cmd' && x.id === '1').slice(-4);
      expect(fix.map((x) => Object.keys(x.body)[0])).toEqual(['bri', 'bri', 'xy', 'bri']);
      const reads = ref.reqs.filter((x) => x.kind === 'read' && x.id === '1');
      for (let at = fix[0].t - 1500; at <= fix[3].t + 1000; at += 20) {
        n++;
        const r = await paced(home(), 40, { person: [at, '1', BRI], bridge: bridge() });
        if (onWay(r.br, '1', at, 40)) continue;
        // (A brightness rise the person starts within the few ms before our read of that light is
        // still read at bri <= 2: the accepted read-to-send window of the exact rule, N5-4.)
        const readJustBefore = r.reqs.some((x) => x.kind === 'read' && x.id === '1' && x.t + 40 >= at && x.t + 40 - at <= 5);
        if (r.br.exceptions.length && !readJustBefore) bad.push({ optimistic, at, e: r.br.exceptions.slice(0, 1) });
      }
      expect(reads.length).toBeGreaterThan(0);
    }
    expect(bad.slice(0, 3)).toEqual([]);
    expect(n).toBeGreaterThan(1000);
  }, 300000);

  it('N5-2: before the room\'s own colour, a light read brighter than bri 2 leaves the group (no colour, no fade-up of its own), and the checks put it back the safe way', async () => {
    // The person raises light 1's brightness (still Ring blue, at bri 1 after its own dim) 400 ms
    // before the room's own colour reaches it, just before the read for it.
    const ref = await paced(home(), 40);
    const own = times(ref.br, /^\[TV\] @\d+ GROUP \d+ scene ringtv own /)[0];
    const r = await paced(home(), 40, { person: [own - 400, '1', { bri: 200 }] });
    expect(r.res.notDim).toContain('1');
    expect(r.br.exceptions).toEqual([]);
    expect(r.br.problems.filter((p: string) => !/second drop within 2 s/.test(p))).toEqual([]);
    const ownAt = times(r.br, /^\[TV\] @\d+ GROUP \d+ scene ringtv own /)[0];
    expect(r.br.log.filter((l: string) => new RegExp('^\\[TV\\] light 1 @' + ownAt + ' ').test(l))).toEqual([]);
    // Put back by the fix: dims first, its colour at bri 1, then up.
    expect(r.br.stateAt('1', 1e12)).toMatchObject({ bri: 254, xy: [0.4573, 0.41] });
  });

  it('N5-3: with only GET /lights/<id> timing out (from the own-colour round on), no one-light read runs past the net\'s deadline: the run keeps its net, and the net puts every light back', async () => {
    const ref = await paced(manyN(19), 300);
    const first = ref.reqs.filter((x) => x.kind === 'read')[0].t;
    for (const from of [first, first + 1000, first + 5000]) {
      const r = await paced(manyN(19), 300, { fault: (c: any) => (c.method === 'GET' && /^\/lights\/\w+$/.test(c.path) && c.t >= from ? 'timeout' : undefined) });
      const netAt = times(r.br, /^\[NET\] @\d+ GROUP/)[0];
      if (from > first) {
        // Reads already slow (6 s) when the round runs out of room: it stops at the deadline, keeps
        // its net, and the net puts the lights back.
        expect({ from, kept: r.res.kept, error: r.res.error, net: netAt > 0 }).toEqual({ from, kept: true, error: 'DEADLINE', net: true });
      }
      // (From the very first one-light read, every light is left out of its own colour and fade-up:
      // the room's own colour and fade-up bring them back, and the run removes its net before it acts.)
      // No request of ours to a light (read or command) is still under way once the net acts.
      if (netAt) expect({ from, late: r.reqs.filter((x) => x.done > netAt) }).toEqual({ from, late: [] });
      expect({ from, p: r.br.problems.concat(r.br.endProblems()), e: r.br.exceptions }).toEqual({ from, p: [], e: [] });
    }
  }, 60000);
});

describe('fix B closure 2 (NC-1): the last read before a room colour command comes after the last change to the group', () => {
  const manyN = (n: number) => {
    const lights: any = {};
    const ids: string[] = [];
    for (let i = 1; i <= n; i++) { ids.push(String(i)); lights[String(i)] = { on: true, bri: 254 - i * 5, colormode: 'xy', xy: [0.3 + i * 0.005, 0.33], reachable: true }; }
    return { groups: { '1': { name: 'Living', type: 'Room', lights: ids } }, lights };
  };
  /** One run; `onRead(k, t)` is told of every read of all the lights. */
  async function run(init: any, latency: number, people: Array<[number, string, any]>, onRead?: (br: any, t: number) => void) {
    const sim = makeSim();
    const br = makeBridge(sim, init, {});
    people.forEach(([at, id, cmd]) => br.user(at, id, cmd));
    const reads: Array<{ t: number; done: number }> = [];
    const a0 = br.api.for('TV', { latency });
    const api = { ...a0, get: (p: string) => { if (p !== '/lights') return a0.get(p); const t = sim.t; if (onRead) onRead(br, t); return a0.get(p).then((x: any) => { reads.push({ t, done: sim.t }); return x; }); } };
    let res: any;
    effect.runBreathe(api, ['1'], deps(sim, {})).then((x: any) => { res = x; });
    await sim.run();
    return { br, res, reads };
  }
  const COLOUR: Array<[string, RegExp]> = [['the blue', /^\[TV\] @\d+ GROUP \d+ \{"xy"/], ['the room\'s own colour', /^\[TV\] @\d+ GROUP \d+ scene ringtv own /]];

  for (const [scale, init, latency, last] of [['the test home', home, 40, '3'], ['the owner\'s scale (19 lights, 300 ms)', () => manyN(19), 300, '19']] as Array<[string, () => any, number, string]>) {
    it(`${scale}: light 1 brightened, switched off or set to a third colour (taken out) just before the read for a room colour command, and a person brightens or sets red the last light around it: no colour fade while bright`, async () => {
      const ref = await run(init(), latency, []);
      const bad: any[] = [];
      let n = 0;
      let out1 = 0;
      for (const [name, re] of COLOUR) {
        const sent = times(ref.br, re)[0] - latency;
        const read = ref.reads.filter((x) => x.done <= sent).pop()!;
        for (const [trigger, cmd, step] of [[{ bri: 200 }, { bri: 200 }, 25], [{ bri: 200 }, { xy: [0.6, 0.3], bri: 180 }, 25], [{ on: false }, { xy: [0.6, 0.3], bri: 180 }, 50], [{ xy: [0.2, 0.6], bri: 150 }, { xy: [0.6, 0.3], bri: 180 }, 50]] as Array<[any, any, number]>) {
          for (let at = read.t - 300; at <= sent + 1500; at += step) {
            n++;
            const r = await run(init(), latency, [[read.t - 400, '1', trigger], [at, last, cmd]]);
            if (r.res.notDim.indexOf('1') >= 0 || r.res.sitOut.indexOf('1') >= 0 || r.res.userChanged.indexOf('1') >= 0) out1++;
            const onWay = r.br.log.some((l: string) => { const x = new RegExp('^\\[TV\\] light ' + last + ' @(\\d+) ').exec(l); return !!x && Number(x[1]) - latency <= at && Number(x[1]) >= at; });
            if (onWay) continue;
            if (r.br.exceptions.length || r.br.problems.some((p: string) => /RAISED/.test(p))) bad.push({ name, at, e: r.br.exceptions.slice(0, 1), p: r.br.problems.slice(0, 1) });
          }
        }
      }
      expect(bad.slice(0, 3)).toEqual([]);
      expect(out1).toBe(n); // light 1 really was taken out every time
    }, 300000);
  }

  it('a read before a room colour command that keeps taking lights out is repeated at most 3 times, then no colour: the safe tail', async () => {
    // From the read right before the blue on, every read finds another light brightened (a person
    // acts just as it is sent): each takes one more light out of the group.
    const ref = await run(manyN(8), 40, []);
    const sent = times(ref.br, COLOUR[0][1])[0] - 40;
    const from = ref.reads.filter((x) => x.done <= sent).pop()!.t;
    let k = 0;
    const r = await run(manyN(8), 40, [], (br, t) => { if (t >= from && k < 4) { k++; br.user(t, String(k), { bri: 200 }); } });
    expect(r.res.error).toBe('READ_FAILED');
    // No blue at all: the first read and 3 repeats (4 lights out), then the safe tail.
    expect(times(r.br, COLOUR[0][1])).toEqual([]);
    expect(k).toBe(4);
    expect(r.res.sitOut.length).toBe(4);
    expect(r.br.problems).toEqual([]);
    expect(r.br.exceptions).toEqual([]);
  });
});

describe('fix B 3: the Hue Bridge is found with mDNS (the BSB003 answers it, not SSDP), merged with SSDP', () => {
  const https = req('node:https');
  // No real packet ever leaves the PC: every socket here is a fake, and a real one fails the test.
  const realDgram = req('node:dgram');
  const realCreate = realDgram.createSocket;
  const realSockets: string[] = [];
  beforeAll(() => { realDgram.createSocket = (...a: any[]) => { realSockets.push(JSON.stringify(a[0])); throw new Error('a real UDP socket in a test'); }; });
  afterAll(() => { realDgram.createSocket = realCreate; expect(realSockets).toEqual([]); });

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

  /** A DNS message writer with name compression (pointers to earlier names). */
  function writer() {
    const b: number[] = [];
    const w = {
      b,
      at: () => b.length,
      u16: (n: number) => { b.push((n >> 8) & 255, n & 255); },
      u32: (n: number) => { w.u16(Math.floor(n / 65536)); w.u16(n & 0xffff); },
      name: (labels: string[], ptr?: number) => {
        const at = b.length;
        labels.forEach((l) => { const x = Buffer.from(l, 'utf8'); b.push(x.length, ...x); });
        if (ptr !== undefined) w.u16(0xc000 | ptr); else b.push(0);
        return at;
      },
      rr: (name: () => void, type: number, cls: number, rdata: () => void) => {
        name();
        w.u16(type); w.u16(cls); w.u32(120);
        const lenAt = b.length;
        w.u16(0);
        const start = b.length;
        rdata();
        const len = b.length - start;
        b[lenAt] = len >> 8; b[lenAt + 1] = len & 255;
      },
      buf: () => Buffer.from(b),
    };
    return w;
  }

  const ID = 'c42996fffe5d1234';
  /** A BSB003-style answer: PTR, then TXT/SRV/A as additional records, names compressed. */
  function bsb003(o: { compressed?: boolean; withA?: boolean; question?: boolean; id?: string; txtFirst?: boolean } = {}) {
    const compressed = o.compressed !== false;
    const w = writer();
    w.u16(0); w.u16(0x8400); w.u16(o.question ? 1 : 0); w.u16(1); w.u16(0); w.u16(o.withA === false ? 2 : 3);
    let svcAt = -1;
    if (o.question) { svcAt = w.name(['_hue', '_tcp', 'local']); w.u16(12); w.u16(1); }
    let instAt = -1;
    w.rr(() => { if (compressed && svcAt >= 0) w.u16(0xc000 | svcAt); else svcAt = w.name(['_hue', '_tcp', 'local']); }, 12, 1, () => {
      instAt = compressed ? w.name(['Hue Bridge - 5D1234'], svcAt) : w.name(['Hue Bridge - 5D1234', '_hue', '_tcp', 'local']);
    });
    const localAt = svcAt + 10; // "_hue" (5) "_tcp" (5) then "local"
    const inst = () => { if (compressed) w.u16(0xc000 | instAt); else w.name(['Hue Bridge - 5D1234', '_hue', '_tcp', 'local']); };
    const txt = () => w.rr(inst, 16, 0x8001, () => { ['bridgeid=' + (o.id || ID), 'modelid=BSB003'].forEach((s) => { const x = Buffer.from(s); w.b.push(x.length, ...x); }); });
    let targetAt = -1;
    const srv = () => w.rr(inst, 33, 0x8001, () => { w.u16(0); w.u16(0); w.u16(443); targetAt = compressed ? w.name([ID], localAt) : w.name([ID, 'local']); });
    if (o.txtFirst === false) { srv(); txt(); } else { txt(); srv(); }
    if (o.withA !== false) w.rr(() => { if (compressed) w.u16(0xc000 | targetAt); else w.name([ID, 'local']); }, 1, 0x8001, () => { w.b.push(192, 168, 99, 61); });
    return w.buf();
  }

  /** Fake dgram: records every socket call; `reply(query)` gives the packets the "bridge" sends back. */
  function fakeDgram(reply: (q: any) => Array<{ buf: any; from?: any }>, opts: { bindThrows?: boolean; sendErr?: boolean; error?: boolean } = {}) {
    const rec: any = { created: [], bound: [], joined: 0, sent: [] };
    const lib = {
      createSocket: (o: any) => {
        rec.created.push(o);
        const s: any = new EventEmitter();
        s.bind = (port: any, cb: any) => { if (opts.bindThrows) throw new Error('EADDRINUSE'); rec.bound.push(port); if (typeof cb === 'function') setTimeout(cb, 0); };
        s.addMembership = () => { rec.joined++; };
        s.setMulticastTTL = () => {};
        s.setMulticastLoopback = () => {};
        s.send = (buf: any, off: number, len: number, port: number, host: string, cb: any) => {
          rec.sent.push({ buf: Buffer.from(buf.slice(off, off + len)), port, host });
          setTimeout(() => {
            if (opts.sendErr) { if (cb) cb(new Error('send EPERM')); return; }
            if (cb) cb();
            if (opts.error) { s.emit('error', new Error('boom')); return; }
            reply(buf).forEach((r) => s.emit('message', r.buf, r.from || { address: '192.168.99.61', port: 5353, family: 'IPv4' }));
          }, 5);
        };
        s.close = () => {};
        return s;
      },
    };
    return { lib, rec };
  }
  const silent = () => fakeDgram(() => []);
  const base = (cloud: any) => ({ url: cloud.url, ca: CERT_PEM, servername: TEST_BRIDGE_ID, ssdpMs: 600, mdnsMs: 600 });

  it('a BSB003-style answer is found with the right id (lower case) and ip, and the cloud is not asked; the query is a one-shot PTR _hue._tcp.local from an ephemeral port', async () => {
    const cloud = await cloudStub(200, [{ id: 'other', internalipaddress: '10.9.9.9' }]);
    try {
      const m = fakeDgram(() => [{ buf: bsb003() }]);
      const list = await hue.discover({ ...base(cloud), dgram: silent().lib, mdnsDgram: m.lib });
      expect(list).toEqual([{ id: ID, ip: '192.168.99.61' }]);
      expect(cloud.hits).toEqual([]);
      // To 224.0.0.251:5353, from an ephemeral port (bound to 0, never 5353), no group joined.
      expect(m.rec.sent.length).toBeGreaterThanOrEqual(1);
      m.rec.sent.forEach((s: any) => { expect(s.host).toBe('224.0.0.251'); expect(s.port).toBe(5353); });
      expect(m.rec.bound.every((p: any) => p === 0 || p === undefined || (p && p.port === 0))).toBe(true);
      expect(m.rec.joined).toBe(0);
      const q = m.rec.sent[0].buf;
      expect(q.readUInt16BE(2) & 0x8000).toBe(0); // a query
      expect(q.readUInt16BE(4)).toBe(1); // one question
      expect(q.slice(12, 12 + 17).toString('latin1')).toBe('\u0004_hue\u0004_tcp\u0005local\u0000');
      expect(q.readUInt16BE(29)).toBe(12); // PTR
      expect(q.readUInt16BE(31) & 0x7fff).toBe(1); // IN (the QU bit may be set)
    } finally {
      await cloud.close();
    }
  });

  it('names are read whether compressed or not, with or without the question echoed, in either record order; without an A record the sender\'s address is used', async () => {
    const cloud = await cloudStub(200, []);
    try {
      for (const o of [{ compressed: false }, { question: true }, { question: true, compressed: false }, { txtFirst: false }]) {
        const m = fakeDgram(() => [{ buf: bsb003(o) }]);
        expect(await hue.discover({ ...base(cloud), dgram: silent().lib, mdnsDgram: m.lib })).toEqual([{ id: ID, ip: '192.168.99.61' }]);
      }
      const noA = fakeDgram(() => [{ buf: bsb003({ withA: false }), from: { address: '192.168.99.77', port: 5353 } }]);
      expect(await hue.discover({ ...base(cloud), dgram: silent().lib, mdnsDgram: noA.lib })).toEqual([{ id: ID, ip: '192.168.99.77' }]);
      // An upper-case bridgeid is normalised to lower case, as HueBridge.id is.
      const upper = fakeDgram(() => [{ buf: bsb003({ id: ID.toUpperCase() }) }]);
      expect(await hue.discover({ ...base(cloud), dgram: silent().lib, mdnsDgram: upper.lib })).toEqual([{ id: ID, ip: '192.168.99.61' }]);
      expect(cloud.hits).toEqual([]);
    } finally {
      await cloud.close();
    }
  });

  it('a malformed packet never throws (none found from it, then the cloud); a good answer next to it still counts', async () => {
    const cloud = await cloudStub(200, [{ id: 'ECB5FAFFFE0A1B2C', internalipaddress: '192.168.99.20' }]);
    try {
      const good = bsb003();
      const loop = Buffer.from(good);
      loop[12] = 0xc0; loop[13] = 12; // the first name points at itself
      const bad = [
        Buffer.alloc(0), Buffer.from([1, 2, 3]), good.slice(0, 40), loop,
        Buffer.from('HTTP/1.1 200 OK\r\nhue-bridgeid: 001788FFFE6B1C2D\r\n\r\n'),
        (() => { const x = Buffer.from(good); x.writeUInt16BE(9, 6); return x; })(), // claims 9 answers
        (() => { const x = Buffer.from(good); x.writeUInt16BE(0x0000, 2); return x; })(), // a query, not a response
        (() => { const x = Buffer.from(good); for (let i = 30; i < x.length; i += 7) x[i] = 0xff; return x; })(),
      ];
      const m = fakeDgram(() => bad.map((b) => ({ buf: b })));
      expect(await hue.discover({ ...base(cloud), dgram: silent().lib, mdnsDgram: m.lib })).toEqual([{ id: 'ecb5fafffe0a1b2c', ip: '192.168.99.20' }]);
      const mixed = fakeDgram(() => bad.map((b) => ({ buf: b })).concat([{ buf: good }]));
      expect(await hue.discover({ ...base(cloud), dgram: silent().lib, mdnsDgram: mixed.lib })).toEqual([{ id: ID, ip: '192.168.99.61' }]);
      expect(cloud.hits).toHaveLength(1);
    } finally {
      await cloud.close();
    }
  });

  it('a socket error, a failed send, a bind that throws or a dgram that throws: none found from mDNS (no crash), SSDP still counts, else the cloud', async () => {
    const cloud = await cloudStub(200, [{ id: 'ECB5FAFFFE0A1B2C', internalipaddress: '192.168.99.20' }]);
    try {
      const fakes = [
        fakeDgram(() => [{ buf: bsb003() }], { error: true }).lib,
        fakeDgram(() => [{ buf: bsb003() }], { sendErr: true }).lib,
        fakeDgram(() => [{ buf: bsb003() }], { bindThrows: true }).lib,
        { createSocket: () => { throw new Error('ENOSYS'); } },
      ];
      for (const f of fakes) {
        expect(await hue.discover({ ...base(cloud), dgram: silent().lib, mdnsDgram: f })).toEqual([{ id: 'ecb5fafffe0a1b2c', ip: '192.168.99.20' }]);
      }
      expect(cloud.hits).toHaveLength(4);
      // SSDP finds it while mDNS fails: no cloud.
      const ssdp = fakeDgram(() => [{ buf: Buffer.from('HTTP/1.1 200 OK\r\nhue-bridgeid: 001788FFFE6B1C2D\r\n\r\n'), from: { address: '192.168.99.62', port: 1900 } }]);
      expect(await hue.discover({ ...base(cloud), dgram: ssdp.lib, mdnsDgram: fakes[0] })).toEqual([{ id: '001788FFFE6B1C2D', ip: '192.168.99.62' }]);
      expect(cloud.hits).toHaveLength(4);
    } finally {
      await cloud.close();
    }
  });

  it('the same bridge from SSDP and mDNS is listed once; different bridges are both listed', async () => {
    const cloud = await cloudStub(200, []);
    try {
      const ssdpSame = fakeDgram(() => [{ buf: Buffer.from('HTTP/1.1 200 OK\r\nhue-bridgeid: ' + ID.toUpperCase() + '\r\n\r\n'), from: { address: '192.168.99.61', port: 1900 } }]);
      const m = fakeDgram(() => [{ buf: bsb003() }]);
      expect(await hue.discover({ ...base(cloud), dgram: ssdpSame.lib, mdnsDgram: m.lib })).toEqual([{ id: ID, ip: '192.168.99.61' }]);
      const ssdpOther = fakeDgram(() => [{ buf: Buffer.from('HTTP/1.1 200 OK\r\nhue-bridgeid: 001788FFFE6B1C2D\r\n\r\n'), from: { address: '192.168.99.62', port: 1900 } }]);
      const m2 = fakeDgram(() => [{ buf: bsb003() }, { buf: bsb003() }]);
      const both = await hue.discover({ ...base(cloud), dgram: ssdpOther.lib, mdnsDgram: m2.lib });
      expect(both).toHaveLength(2);
      expect(both).toEqual(expect.arrayContaining([{ id: ID, ip: '192.168.99.61' }, { id: '001788FFFE6B1C2D', ip: '192.168.99.62' }]));
      expect(cloud.hits).toEqual([]);
    } finally {
      await cloud.close();
    }
  });

  it('answers about 500 ms after the first bridge is heard (either search), not after the whole window', async () => {
    const cloud = await cloudStub(200, []);
    try {
      const m = fakeDgram(() => [{ buf: bsb003() }]);
      const t0 = Date.now();
      const list = await hue.discover({ url: cloud.url, ca: CERT_PEM, servername: TEST_BRIDGE_ID, dgram: silent().lib, mdnsDgram: m.lib });
      const took = Date.now() - t0;
      expect(list).toEqual([{ id: ID, ip: '192.168.99.61' }]);
      expect(took).toBeGreaterThanOrEqual(400);
      expect(took).toBeLessThan(hue.SSDP_MS - 1000);
    } finally {
      await cloud.close();
    }
  });
});
