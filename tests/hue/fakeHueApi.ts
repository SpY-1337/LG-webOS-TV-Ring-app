// An in-memory Hue v1 bridge behind the service's api shape ({ get, put, post, del }), on a
// discrete-event virtual clock (so several runners can run at once). It models what matters for
// safety: every command that reaches a light (group action, scene recall through the group's
// current lights, light command), the light's brightness fade (target and end time), its colour,
// and on/off. Off lights ignore everything (nothing the runner sends may switch one on).
// Failures, lost broadcasts and user actions can be injected.

export interface LightState { on: boolean; bri?: number; colormode?: string; xy?: number[]; ct?: number; hue?: number; sat?: number; reachable?: boolean }
export interface Call { method: string; path: string; body?: any; at: number; ackAt: number; result?: string }
/** One command as it reached one light (or a user action), with the light just before it. */
export interface Applied {
  t: number;
  source: 'group' | 'scene' | 'light' | 'user';
  cmd: any;
  before: { on: boolean; briTarget: number; fadeEnd: number; colour: string };
}
/** What happens to a call: refused (Hue error array), lost to a light, or a timeout before/after applying. */
export type Fault = 'refuse' | 'timeout' | 'timeout-applied' | { lose: string[] } | undefined;

declare const setImmediate: (fn: () => void) => unknown;
const clone = <T,>(x: T): T => JSON.parse(JSON.stringify(x));

export function light(over: Partial<LightState> = {}): { state: LightState; name: string; type: string } {
  return { name: 'L', type: 'Extended color light', state: { on: true, bri: 150, colormode: 'xy', xy: [0.45, 0.41], ct: 366, hue: 8000, sat: 140, reachable: true, ...over } };
}

/** A light's colour as a comparable string, by its colour mode only. */
export function colourKey(s: any): string {
  if (s.colormode === 'ct') return 'ct:' + s.ct;
  if (s.colormode === 'hs') return 'hs:' + s.hue + '/' + s.sat;
  return 'xy:' + (s.xy || []).map((v: number) => v.toFixed(4)).join(',');
}

export function makeScheduler() {
  const s = { t: 0, seq: 0, timers: [] as Array<{ at: number; seq: number; fn: () => void }> };
  const at = (when: number, fn: () => void) => { s.timers.push({ at: when, seq: s.seq++, fn }); };
  const sleep = (ms: number) => new Promise<void>((r) => at(s.t + Math.max(0, ms), r));
  const flush = () => new Promise<void>((r) => setImmediate(r));
  /** Runs the virtual clock until every promise has settled. */
  const drive = async <T,>(work: Promise<T>): Promise<T> => {
    let done = false;
    const p = work.then((v) => { done = true; return v; }, (e) => { done = true; throw e; });
    for (let guard = 0; guard < 100000; guard++) {
      await flush();
      if (done) break;
      s.timers.sort((a, b) => a.at - b.at || a.seq - b.seq);
      const next = s.timers.shift();
      if (!next) { await flush(); if (done) break; throw new Error('virtual clock: deadlock'); }
      s.t = Math.max(s.t, next.at);
      next.fn();
    }
    return p;
  };
  return { s, at, sleep, drive, now: () => s.t };
}

export function fakeHue(
  init: { groups: Record<string, any>; lights: Record<string, any>; scenes?: Record<string, any> },
  opts: { latency?: number; sched?: ReturnType<typeof makeScheduler>; bridgeClock?: number } = {},
) {
  const sched = opts.sched || makeScheduler();
  const groups: Record<string, any> = clone(init.groups);
  const lights: Record<string, any> = clone(init.lights);
  const scenes: Record<string, any> = clone(init.scenes || {});
  const calls: Call[] = [];
  const sceneNames: Record<string, string> = {};
  const history: Record<string, Applied[]> = {};
  /** Safety-net schedules that fired: { t, body }. */
  const netFired: Array<{ t: number; body: any }> = [];
  const phys: Record<string, { fadeEnd: number }> = {};
  Object.keys(lights).forEach((id) => { history[id] = []; phys[id] = { fadeEnd: 0 }; });
  let nextGroup = 900;
  let nextScene = 1;
  let nextSchedule = 1;
  const schedules: Record<string, any> = {};
  /** The bridge's clock: epoch ms at virtual time 0 (UTC = localtime here). */
  const clock0 = opts.bridgeClock === undefined ? 1800000000000 : opts.bridgeClock;
  const hueTime = (ms: number) => new Date(ms).toISOString().slice(0, 19);
  /** Decides each call's fault; `n` counts calls of the same kind (group action, light command). */
  let faultFor: (c: Call, n: { action: number; light: number }) => Fault = () => undefined;
  let latencyFor: (c: Call) => number = () => (opts.latency === undefined ? 50 : opts.latency);
  /** What a read of the lights returns (a bridge may report a stale or commanded value). */
  let readHook: (l: Record<string, any>, t: number) => Record<string, any> = (l) => l;
  const counts = { action: 0, light: 0 };

  const snapshotOf = (id: string) => {
    const s = lights[id].state;
    return { on: !!s.on, briTarget: s.bri, fadeEnd: phys[id].fadeEnd, colour: colourKey(s) };
  };

  const apply = (id: string, st: any, source: Applied['source']): boolean => {
    const l = lights[id];
    if (!l || l.state.reachable === false) return false;
    if (source !== 'user' && !l.state.on && st.on !== true) return false; // off lights ignore it
    history[id].push({ t: sched.s.t, source, cmd: clone(st), before: snapshotOf(id) });
    const s = l.state;
    if (st.on !== undefined) s.on = st.on;
    if (st.bri !== undefined && st.bri !== s.bri) {
      s.bri = st.bri;
      phys[id].fadeEnd = sched.s.t + (st.transitiontime === undefined ? 4 : st.transitiontime) * 100;
    }
    if (st.xy) { s.xy = st.xy.slice(); s.colormode = 'xy'; }
    if (st.ct !== undefined) { s.ct = st.ct; s.colormode = 'ct'; }
    if (st.hue !== undefined) { s.hue = st.hue; s.sat = st.sat; s.colormode = 'hs'; }
    return true;
  };

  const handle = (c: Call, fault: Fault): any => {
    const { method, path, body } = c;
    let m: RegExpExecArray | null;
    const lose = fault && typeof fault === 'object' ? fault.lose : [];
    if (method === 'GET' && path === '/config') return { name: 'Fake', UTC: hueTime(clock0 + sched.s.t), localtime: hueTime(clock0 + sched.s.t) };
    if (method === 'GET' && path === '/schedules') return clone(schedules);
    if (method === 'GET' && (m = /^\/(groups|schedules)\/(\w+)$/.exec(path))) {
      const table = m[1] === 'groups' ? groups : schedules;
      return table[m[2]] ? clone(table[m[2]]) : [{ error: { type: 3 } }];
    }
    if (method === 'POST' && path === '/schedules') {
      const id = String(nextSchedule++);
      schedules[id] = clone(body);
      const rel = /^PT(\d\d):(\d\d):(\d\d)$/.exec(String(body.localtime));
      if (rel) schedules[id].starttime = hueTime(clock0 + sched.s.t); // a timer says when it started
      const at = rel ? sched.s.t + ((Number(rel[1]) * 60 + Number(rel[2])) * 60 + Number(rel[3])) * 1000 : Date.parse(body.localtime + 'Z') - clock0;
      sched.at(Math.max(sched.s.t, at), () => {
        if (!schedules[id]) return;
        const c = schedules[id].command;
        delete schedules[id];
        netFired.push({ t: sched.s.t, body: c.body });
        handle({ method: c.method, path: c.address.replace(/^\/api\/[^/]+/, ''), body: c.body, at: sched.s.t, ackAt: sched.s.t }, undefined);
      });
      return [{ success: { id } }];
    }
    if (method === 'DELETE' && (m = /^\/schedules\/(\w+)$/.exec(path))) {
      if (!schedules[m[1]]) return [{ error: { type: 3 } }];
      delete schedules[m[1]];
      return [{ success: path + ' deleted' }];
    }
    if (method === 'GET' && path === '/groups') return clone(groups);
    if (method === 'GET' && path === '/lights') return readHook(clone(lights), sched.s.t);
    if (method === 'GET' && (m = /^\/lights\/(\w+)$/.exec(path))) {
      // One light, as a read of them all would report it.
      const all = readHook(clone(lights), sched.s.t);
      return all[m[1]] ? all[m[1]] : [{ error: { type: 3, description: 'resource, /lights/' + m[1] + ', not available' } }];
    }
    if (method === 'GET' && path === '/scenes') {
      const out: Record<string, any> = {};
      Object.keys(scenes).forEach((id) => { const sc = clone(scenes[id]); delete sc.lightstates; out[id] = sc; });
      return out;
    }
    if (method === 'GET' && (m = /^\/scenes\/(\w+)$/.exec(path))) return scenes[m[1]] ? clone(scenes[m[1]]) : [{ error: { type: 3 } }];
    if (method === 'POST' && path === '/groups') {
      const id = String(nextGroup++);
      groups[id] = { name: body.name, type: body.type, lights: body.lights.slice() };
      return [{ success: { id } }];
    }
    if (method === 'POST' && path === '/scenes') {
      const id = 'sc' + nextScene++;
      scenes[id] = clone(body);
      scenes[id].lights = groups[body.group] ? groups[body.group].lights.slice() : [];
      sceneNames[id] = body.name;
      return [{ success: { id } }];
    }
    if ((m = /^\/groups\/(\w+)\/action$/.exec(path)) && method === 'PUT') {
      const g = groups[m[1]];
      if (!g) return [{ error: { type: 3, description: 'group gone' } }];
      if (body.scene) {
        const sc = scenes[body.scene];
        if (!sc) return [{ error: { type: 3, description: 'scene gone' } }];
        // As measured on the real bridge: a GroupScene only reaches the group's current lights.
        g.lights.forEach((id: string) => { if (sc.lightstates[id] && lose.indexOf(id) < 0) apply(id, sc.lightstates[id], 'scene'); });
      } else g.lights.forEach((id: string) => { if (lose.indexOf(id) < 0) apply(id, body, 'group'); });
      return [{ success: {} }];
    }
    if ((m = /^\/groups\/(\w+)$/.exec(path)) && method === 'PUT') {
      if (!groups[m[1]]) return [{ error: { type: 3 } }];
      if (body.name !== undefined) groups[m[1]].name = body.name;
      if (!body.lights) return [{ success: {} }];
      groups[m[1]].lights = body.lights.slice();
      Object.keys(scenes).forEach((sid) => { if (scenes[sid].group === m![1]) scenes[sid].lights = body.lights.slice(); });
      return [{ success: {} }];
    }
    if ((m = /^\/lights\/(\w+)\/state$/.exec(path)) && method === 'PUT') {
      if (lose.indexOf(m[1]) >= 0) return [{ success: {} }];
      return apply(m[1], body, 'light') ? [{ success: {} }] : [{ error: { type: 201, description: 'device is set to off' } }];
    }
    if ((m = /^\/(groups|scenes)\/(\w+)$/.exec(path)) && method === 'DELETE') {
      const table = m[1] === 'groups' ? groups : scenes;
      if (!table[m[2]]) return [{ error: { type: 3 } }];
      delete table[m[2]];
      return [{ success: path + ' deleted' }];
    }
    throw new Error('fake bridge: unexpected ' + method + ' ' + path);
  };

  const call = async (method: string, path: string, body?: any) => {
    const c: Call = { method, path, body: body === undefined ? undefined : clone(body), at: sched.s.t, ackAt: 0 };
    calls.push(c);
    const isAction = method === 'PUT' && /\/action$/.test(path);
    const isLight = method === 'PUT' && /^\/lights\/\w+\/state$/.test(path);
    if (isAction) counts.action++;
    if (isLight) counts.light++;
    const fault = faultFor(c, { action: isAction ? counts.action : 0, light: isLight ? counts.light : 0 });
    await sched.sleep(latencyFor(c));
    c.ackAt = sched.s.t;
    if (fault === 'refuse') { c.result = 'refused'; return [{ error: { type: 901, description: 'internal error' } }]; }
    if (fault === 'timeout') { c.result = 'timeout'; throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' }); }
    const r = handle(c, fault);
    if (fault === 'timeout-applied') { c.result = 'timeout-applied'; throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' }); }
    return r;
  };

  return {
    sched,
    groups,
    lights,
    scenes,
    sceneNames,
    schedules,
    netFired,
    calls,
    history,
    setFault(f: typeof faultFor) { faultFor = f; },
    setLatency(f: (c: Call) => number) { latencyFor = f; },
    setReadHook(f: (l: Record<string, any>, t: number) => Record<string, any>) { readHook = f; },
    /** A person changes a light at virtual time `t` (from a phone or a switch). */
    userAt(t: number, id: string, st: any) { sched.at(t, () => { apply(id, st, 'user'); }); },
    api: {
      get: (p: string) => call('GET', p),
      put: (p: string, b: any) => call('PUT', p, b),
      post: (p: string, b: any) => call('POST', p, b),
      del: (p: string) => call('DELETE', p),
    },
    deps: { now: () => sched.s.t, sleep: (ms: number) => sched.sleep(ms), apiBase: '/api/KEY' },
    run(p: Promise<any>): Promise<any> { return sched.drive(p); },
    /** Group commands (actions), in order. */
    groupActions: () => calls.filter((c) => c.method === 'PUT' && /^\/groups\/\w+\/action$/.test(c.path)),
  };
}
