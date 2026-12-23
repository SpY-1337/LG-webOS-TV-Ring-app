// Discrete-event fake Hue bridge for attacking effect.js. Real fades (linear), lagging/frozen reports,
// lost broadcasts, lost-but-acked unicasts, lowest-free group ids, several runners with skewed clocks,
// runner death, user actions. Checks every command each light really applied.
// Extended in the repo (fix round 2): the bridge clock (GET /config: UTC and localtime, with its own
// offset), Hue schedules (POST/GET/DELETE /schedules; they fire at their localtime as 'NET'), a
// check that nothing is instant, and the one allowed exception (a colour change while bright as a
// 1 s fade) listed apart in `exceptions`.
// Fix round 3: relative timers (localtime 'PTHH:MM:SS', counted from when the bridge got them),
// single-item GETs (/groups/<id>, /schedules/<id>, /sensors/<id>), CLIP sensors (the controller
// claim), `groupDeleteDeletesScenes` (the reviewer's gs variant), and `down(t)`: the bridge is
// unreachable (calls fail; schedules due meanwhile are lost).
// Fix round 6: `phantomMs`, a bridge that reports what it was told (a light that missed a command
// reads as if it had applied it until phantomMs later, as a real bridge's cache does), and a check
// that group commands (any source) are at least 1 s apart (`GROUP RATE`).
// Fix loop B: `optimisticMs`, the bridge as the owner's real one behaved (2026-10-25). It reports
// what it sent: a group command updates every member's reported state at once, whether or not the
// bulb heard it, and so does a light command the bridge accepted. A light that missed a command is
// reported from that belief (every command since, heard or not, folded in) until optimisticMs after
// its last missed command; only then does its true state come through. `reportAs(id, t, state)`
// may replace a report (say a fade the bulb reported half-way). The "colour change mid-fade" check
// now counts only a brightness fade that starts or ends above bri 2 (a person's bri 1 -> 1 command
// is no fade); a colour change at the start of a rise from bri 1 is still caught.
// Fix loop B round 4: RAISED IN A THIRD COLOUR excuses a raise as a collision only when our command
// was sent no later than the person's change (it was on its way) and the runner's last answered
// GET /lights before it was taken before the change (it could not have seen it). Events are ordered
// by one counter, not the clock. Round 5: GET /lights/<id> (one light), which counts as a read of
// that light for the same rule.
'use strict';
const BLUE = [0.1578, 0.2248];

function makeSim() {
  const s = { t: 0, q: [], seq: 0 };
  s.sleep = (ms) => new Promise((r) => { s.q.push({ at: s.t + Math.max(0, ms || 0), r, n: s.seq++ }); });
  s.at = (t, fn) => { s.q.push({ at: t, r: fn, n: s.seq++ }); };
  s.run = async (until) => {
    for (let guard = 0; guard < 200000; guard++) {
      await new Promise((r) => setImmediate(r));
      if (!s.q.length) return;
      s.q.sort((a, b) => a.at - b.at || a.n - b.n);
      if (until !== undefined && s.q[0].at > until) return;
      const e = s.q.shift();
      s.t = Math.max(s.t, e.at);
      e.r();
    }
    throw new Error('sim did not settle');
  };
  return s;
}

function colKey(st) {
  st = Object.assign({}, st, { colormode: st.colormode || st.mode });
  if (st.colormode === 'ct') return 'ct:' + st.ct;
  if (st.colormode === 'hs') return 'hs:' + st.hue + '/' + st.sat;
  return 'xy:' + st.xy[0].toFixed(4) + ',' + st.xy[1].toFixed(4);
}
const BLUE_KEY = 'xy:' + BLUE[0].toFixed(4) + ',' + BLUE[1].toFixed(4);

function makeBridge(sim, init, opts) {
  opts = opts || {};
  const groups = JSON.parse(JSON.stringify(init.groups));
  const scenes = JSON.parse(JSON.stringify(init.scenes || {}));
  const schedules = {};
  let scheduleN = 1;
  /** The bridge's own clock: epoch ms at sim time 0 (its UTC), and its local offset. */
  const clock0 = opts.bridgeClock === undefined ? 1800000000000 : opts.bridgeClock;
  const tz = opts.tzOffsetMs || 0;
  const fmt = (ms) => new Date(ms).toISOString().slice(0, 19);
  const parse = (str) => Date.parse(str + 'Z');
  const exceptions = [];
  /**
   * Rises on a light in a third colour that were collisions: our command was sent no later than the
   * person's change (it was on its way when they acted), and the runner's last answered read before
   * it was taken before the change (it could not have seen it).
   */
  const collisions = [];
  /** One counter for every event the collision rule orders (a person's change, a read taken, a send). */
  let evN = 0;
  /** Per runner: the last GET /lights it had an answer to ({ seq, t } of when the bridge took it). */
  const lastRead = {};
  /** Per runner and light: the last GET /lights/<id> it had an answer to (its seq). */
  const lastReadOne = {};
  const sensors = JSON.parse(JSON.stringify(init.sensors || {}));
  let sensorN = 100;
  const isDown = () => !!(opts.down && opts.down(sim.t));
  let sceneN = 1;
  const L = {};
  Object.keys(init.lights).forEach((id) => {
    const s = init.lights[id];
    L[id] = { saved: JSON.parse(JSON.stringify(s)), hist: [{ t: -1e9, on: s.on, from: s.bri, to: s.bri, fs: -1e9, fe: -1e9, mode: s.colormode, xy: s.xy, ct: s.ct, hue: s.hue, sat: s.sat }],
      problems: [], lastUp: -Infinity, lastDown: -Infinity, userColours: [], userTouched: false, groupN: 0, uniN: 0,
      // Its own colour: as it starts, or as `init.own` declares (a home a dead run left Ring blue).
      ownKeys: [colKey(s)].concat(init.own && init.own[id] ? [colKey(init.own[id])] : []) };
  });
  const log = [];
  const problems = [];
  function stateAt(id, t) {
    const h = L[id].hist;
    let e = h[0];
    for (const x of h) if (x.t <= t) e = x;
    let bri = e.to;
    if (t < e.fe) bri = e.from + (e.to - e.from) * Math.max(0, (t - e.fs) / (e.fe - e.fs));
    return { on: e.on, bri: Math.round(bri), briTarget: e.to, briFrom: e.from, fadeEnd: e.fe, colormode: e.mode, xy: e.xy, ct: e.ct, hue: e.hue, sat: e.sat };
  }
  /** What the bridge believes of each light while one of its commands went unheard: { state, until }. */
  const belief = {};
  /** The bridge folds `cmd` into what it believes of light `id`; `missedIt`: the bulb did not hear it. */
  function believe(id, cmd, missedIt) {
    if (!opts.optimisticMs || !cmd || typeof cmd !== 'object') return;
    const cur = belief[id] && sim.t < belief[id].until ? belief[id] : null;
    if (!cur && !missedIt) return; // nothing outstanding: it reports the bulb as it is
    let base = cur ? cur.state : null;
    if (!base) {
      const r = stateAt(id, sim.t);
      base = { on: r.on, bri: r.briTarget, colormode: r.colormode, xy: r.xy ? r.xy.slice() : [0.3, 0.3], ct: r.ct, hue: r.hue, sat: r.sat };
    }
    const st = Object.assign({}, base);
    if (cmd.on !== undefined) st.on = cmd.on;
    if (cmd.bri !== undefined) st.bri = cmd.bri;
    if (cmd.xy) { st.colormode = 'xy'; st.xy = cmd.xy.slice(); }
    if (cmd.ct !== undefined) { st.colormode = 'ct'; st.ct = cmd.ct; }
    if (cmd.hue !== undefined) { st.colormode = 'hs'; st.hue = cmd.hue; st.sat = cmd.sat; }
    belief[id] = { state: st, until: missedIt ? sim.t + opts.optimisticMs : cur.until };
  }
  function report(id) {
    const b = belief[id];
    if (b && sim.t < b.until) {
      const o = Object.assign({}, b.state, { xy: b.state.xy.slice(), reachable: true });
      const r = opts.reportAs ? opts.reportAs(id, sim.t, o) : null;
      return r || o;
    }
    const cfg = (opts.report && opts.report(id, sim.t)) || null; // a time to report from instead of now
    const at = cfg === null ? sim.t : cfg;
    const st = stateAt(id, at);
    const ph = L[id].phantom;
    if (ph && sim.t < ph.until) {
      // The bridge's cache: the command it sent, as if the bulb had applied it.
      if (ph.cmd.bri !== undefined) st.bri = ph.cmd.bri;
      if (ph.cmd.xy) { st.colormode = 'xy'; st.xy = ph.cmd.xy.slice(); }
      if (ph.cmd.ct !== undefined) { st.colormode = 'ct'; st.ct = ph.cmd.ct; }
      if (ph.cmd.hue !== undefined) { st.colormode = 'hs'; st.hue = ph.cmd.hue; st.sat = ph.cmd.sat; }
    }
    const out = { on: st.on, bri: st.bri, colormode: st.colormode, xy: st.xy ? st.xy.slice() : [0.3, 0.3], ct: st.ct, hue: st.hue, sat: st.sat, reachable: true };
    const r = opts.reportAs ? opts.reportAs(id, sim.t, out) : null;
    return r || out;
  }
  /** `sent`: { t, readSeq } of our command (when it was sent, and the runner's last answered read then). */
  function apply(id, cmd, source, who, sent) {
    const l = L[id];
    const t = sim.t;
    const cur = stateAt(id, t);
    if (source !== 'user' && !cur.on && cmd.on !== true) return false;
    const tag = `[${who}] light ${id} @${t} ${source} ${JSON.stringify(cmd)} (real bri ${cur.bri}, ${colKey(cur)})`;
    l.phantom = null; // applied: the bridge reports the bulb as it is
    const P = (m) => { l.problems.push(tag + ': ' + m); problems.push(tag + ': ' + m); };
    const tt = cmd.transitiontime === undefined ? 4 : cmd.transitiontime;
    const nxt = { t, on: cmd.on !== undefined ? cmd.on : cur.on, from: cur.bri, to: cmd.bri !== undefined ? cmd.bri : cur.briTarget,
      fs: t, fe: cmd.bri !== undefined ? t + tt * 100 : cur.fadeEnd, mode: cur.colormode, xy: cur.xy, ct: cur.ct, hue: cur.hue, sat: cur.sat };
    if (cmd.bri === undefined) { nxt.from = (L[id].hist[L[id].hist.length - 1]).from; nxt.fs = L[id].hist[L[id].hist.length - 1].fs; }
    if (cmd.xy) { nxt.mode = 'xy'; nxt.xy = cmd.xy.slice(); }
    if (cmd.ct !== undefined) { nxt.mode = 'ct'; nxt.ct = cmd.ct; }
    if (cmd.hue !== undefined) { nxt.mode = 'hs'; nxt.hue = cmd.hue; nxt.sat = cmd.sat; }
    if (source === 'user') {
      l.userTouched = true;
      if (cmd.xy || cmd.ct !== undefined || cmd.hue !== undefined) { l.userColours.push(colKey(nxt)); l.userColourAt = t; l.userColourSeq = ++evN; }
      if (cmd.bri !== undefined) l.userBri = cmd.bri;
      l.hist.push(nxt);
      log.push(tag);
      return true;
    }
    if (cmd.on === true) P('switches a light on');
    const sb = l.saved.bri;
    if (cmd.bri !== undefined && cmd.bri > Math.max(sb, l.userBri || 0)) P('above its own brightness ' + sb);
    const changesBri = cmd.bri !== undefined && Math.abs(cmd.bri - cur.bri) > 2;
    if (changesBri && tt < 10) P('INSTANT brightness change (' + cur.bri + ' -> ' + cmd.bri + ')');
    if (tt < 10 && colKey(nxt) !== colKey(cur)) P('INSTANT colour change (tt ' + tt + ')');
    if (changesBri && cmd.bri > cur.bri) { if (t - l.lastUp < 2000) P('second rise within 2 s (prev ' + l.lastUp + ')'); l.lastUp = t; }
    if (changesBri && cmd.bri < cur.bri) { if (t - l.lastDown < 2000) P('second drop within 2 s (prev ' + l.lastDown + ')'); l.lastDown = t; }
    const ck = colKey(nxt);
    const own = colKey(l.saved);
    // Never raised while it shows a colour other than Ring blue or its own (spec item 9). The one
    // exception is a collision: our command was sent no later than the person's change (it was on
    // its way), and the last read the runner had an answer to then was taken before the change (it
    // could not have seen it). Listed apart in `collisions`. (A bridge-side timer reads nothing.)
    if (changesBri && cmd.bri > cur.bri && colKey(cur) !== BLUE_KEY && l.ownKeys.indexOf(colKey(cur)) < 0) {
      const s0 = sent || { t: t, readSeq: Infinity };
      const seen = Math.max(s0.readSeq, s0.one && s0.one[id] !== undefined ? s0.one[id] : -1);
      if (l.userColourAt !== undefined && s0.t <= l.userColourAt && seen < l.userColourSeq) collisions.push(tag + ': raised in a third colour, a collision (person ' + l.userColourAt + ', ours sent ' + s0.t + ')');
      else P('RAISED IN A THIRD COLOUR (' + colKey(cur) + ')');
    }
    if (ck !== colKey(cur)) {
      if (ck !== BLUE_KEY && ck !== own && l.userColours.indexOf(ck) < 0) P('colour other than blue/own: ' + ck);
      const after = cmd.bri !== undefined ? cmd.bri : cur.briTarget;
      if ((cur.bri > 2 || after > 2) && tt >= 10 && (cmd.bri === undefined || cmd.bri <= cur.bri)) { const m = tag + ': colour fade while bright (real bri ' + cur.bri + ')'; l.exceptions = (l.exceptions || []).concat([m]); exceptions.push(m); }
      else if (cur.bri > 2 || after > 2) P('COLOUR CHANGE WHILE BRIGHT (real bri ' + cur.bri + ', after ' + after + ', tt ' + tt + ')');
      // Mid-fade: a brightness fade still going that starts or ends above bri 2 (a 1 -> 1 "fade" is none).
      else if (t < cur.fadeEnd && (cur.briTarget > 2 || cur.briFrom > 2)) P('colour change mid-fade');
    }
    l.hist.push(nxt);
    log.push(tag);
    return true;
  }
  const api = {
    // returns a per-runner api
    for(who, cfg) {
      cfg = cfg || {};
      let n = 0;
      const call = async (method, path, body) => {
        if (cfg.dead && cfg.dead()) return new Promise(() => {});
        const k = ++n;
        // When it was sent, and the last read this runner had an answer to by then (of all the
        // lights, or of one light: `one`).
        const sent = { t: sim.t, readSeq: lastRead[who] ? lastRead[who].seq : -1, one: Object.assign({}, lastReadOne[who] || {}) };
        if (isDown()) { await sim.sleep(cfg.latency === undefined ? 40 : cfg.latency); log.push(`[${who}] @${sim.t} UNREACHABLE ${method} ${path}`); const e = new Error('UNREACHABLE'); e.code = 'UNREACHABLE'; throw e; }
        const fault = cfg.fault ? cfg.fault({ method, path, body, n: k, t: sim.t }) : undefined;
        await sim.sleep(cfg.latency === undefined ? 40 : cfg.latency);
        if (cfg.dead && cfg.dead()) return new Promise(() => {});
        if (fault === 'refuse') { log.push(`[${who}] @${sim.t} REFUSED ${method} ${path} ${JSON.stringify(body || '')}`); if (method === 'GET') { const e = new Error('HTTP_500'); e.code = 'HTTP_500'; throw e; } return [{ error: { type: 901 } }]; }
        if (fault === 'timeout') { await sim.sleep(6000); log.push(`[${who}] @${sim.t} TIMEOUT ${method} ${path}`); const e = new Error('TIMEOUT'); e.code = 'TIMEOUT'; throw e; }
        const r = handle(who, method, path, body, fault, sent);
        const readSeq = method === 'GET' && path === '/lights' ? ++evN : null;
        const oneId = method === 'GET' && /^\/lights\/\w+$/.test(path) ? path.slice(8) : null;
        const oneSeq = oneId !== null ? ++evN : null;
        if (fault === 'timeout-applied') { await sim.sleep(6000); log.push(`[${who}] @${sim.t} TIMEOUT(applied) ${method} ${path}`); const e = new Error('TIMEOUT'); e.code = 'TIMEOUT'; throw e; }
        await sim.sleep(cfg.latency2 === undefined ? 10 : cfg.latency2);
        if (readSeq !== null && !(lastRead[who] && lastRead[who].seq > readSeq)) lastRead[who] = { seq: readSeq, t: sim.t };
        if (oneId !== null) { const o = lastReadOne[who] = lastReadOne[who] || {}; if (!(o[oneId] > oneSeq)) o[oneId] = oneSeq; }
        return r;
      };
      return { get: (p) => call('GET', p), put: (p, b) => call('PUT', p, b), post: (p, b) => call('POST', p, b), del: (p) => call('DELETE', p) };
    },
  };
  /** A light missed `cmd`: with phantomMs, the bridge reports it as applied for that long. */
  function missed(id, cmd) {
    if (opts.phantomMs && cmd) L[id].phantom = { until: sim.t + opts.phantomMs, cmd: cmd };
  }
  let lastGroupAt = -Infinity;
  function lowestFreeGroup() { for (let i = 1; ; i++) if (!groups[String(i)]) return String(i); }
  function handle(who, method, path, body, fault, sent) {
    let m;
    const lose = (fault && fault.lose) || [];
    if (method === 'GET' && path === '/config') return { name: 'Sim', bridgeid: 'SIMBRIDGE', UTC: fmt(clock0 + sim.t), localtime: fmt(clock0 + tz + sim.t) };
    if (method === 'GET' && path === '/schedules') { const o = {}; Object.keys(schedules).forEach((id) => { o[id] = { name: schedules[id].name, localtime: schedules[id].localtime, command: schedules[id].command }; }); return o; }
    if (method === 'POST' && path === '/schedules') {
      const id = String(scheduleN++);
      schedules[id] = JSON.parse(JSON.stringify(body));
      const rel = /^PT(\d\d):(\d\d):(\d\d)$/.exec(String(body.localtime));
      if (!rel && isNaN(parse(body.localtime))) return [{ error: { type: 7, description: 'invalid value, ' + body.localtime + ', for parameter, localtime' } }];
      // A timer counts from when the bridge got it (and may run up to `timerLateMs` late); an
      // absolute time runs on the bridge's own clock, to the second.
      const at = rel ? sim.t + ((Number(rel[1]) * 60 + Number(rel[2])) * 60 + Number(rel[3])) * 1000 + (opts.timerLateMs || 0) : parse(body.localtime) - tz - clock0;
      // A timer reports when it started (UTC, to the second), as a Hue bridge does.
      if (rel) schedules[id].starttime = fmt(clock0 + sim.t);
      log.push(`[${who}] @${sim.t} SCHEDULE ${id} ${body.name} at sim ${at}`);
      sim.at(Math.max(sim.t, at), () => {
        if (!schedules[id]) return;
        if (isDown()) { log.push(`[NET] @${sim.t} schedule ${id} due while the bridge is down: lost`); delete schedules[id]; return; }
        const c = schedules[id].command;
        delete schedules[id]; // autodelete
        const mm = /^\/api\/[^/]+(\/.*)$/.exec(c.address);
        log.push(`[NET] @${sim.t} schedule ${id} fires ${c.method} ${mm ? mm[1] : c.address}`);
        try { handle('NET', c.method, mm ? mm[1] : c.address, c.body); } catch (e) { log.push('[NET] ' + e.message); }
      });
      return [{ success: { id } }];
    }
    if (method === 'DELETE' && (m = /^\/schedules\/(\w+)$/.exec(path))) {
      if (!schedules[m[1]]) return [{ error: { type: 3 } }];
      log.push(`[${who}] @${sim.t} DELETE ${path} (${schedules[m[1]].name})`);
      delete schedules[m[1]];
      return [{ success: path }];
    }
    if (method === 'GET' && path === '/groups') return JSON.parse(JSON.stringify(groups));
    if (method === 'GET' && (m = /^\/(groups|schedules|sensors)\/(\w+)$/.exec(path))) {
      const table = m[1] === 'groups' ? groups : m[1] === 'schedules' ? schedules : sensors;
      return table[m[2]] ? JSON.parse(JSON.stringify(table[m[2]])) : [{ error: { type: 3, description: 'resource, /' + m[1] + '/' + m[2] + ', not available' } }];
    }
    if (method === 'GET' && path === '/sensors') return JSON.parse(JSON.stringify(sensors));
    if (method === 'POST' && path === '/sensors') {
      const id = String(sensorN++);
      sensors[id] = JSON.parse(JSON.stringify(body));
      sensors[id].state = Object.assign({}, body.state || {}, { lastupdated: 'none' }); // as the real bridge: set by the first state write
      log.push(`[${who}] @${sim.t} SENSOR ${id} ${body.name} ${body.uniqueid}`);
      return [{ success: { id } }];
    }
    if (method === 'PUT' && (m = /^\/sensors\/(\w+)\/state$/.exec(path))) {
      if (!sensors[m[1]]) return [{ error: { type: 3 } }];
      sensors[m[1]].state = Object.assign({}, sensors[m[1]].state, body, { lastupdated: fmt(clock0 + sim.t) });
      return [{ success: {} }];
    }
    if (method === 'DELETE' && (m = /^\/sensors\/(\w+)$/.exec(path))) {
      if (!sensors[m[1]]) return [{ error: { type: 3 } }];
      log.push(`[${who}] @${sim.t} DELETE ${path} (${sensors[m[1]].name} ${sensors[m[1]].uniqueid})`);
      delete sensors[m[1]];
      return [{ success: path }];
    }
    if (method === 'GET' && (m = /^\/lights\/(\w+)$/.exec(path))) return L[m[1]] ? { name: 'L' + m[1], state: report(m[1]), capabilities: { control: { colorgamuttype: 'C' } } } : [{ error: { type: 3, description: 'resource, /lights/' + m[1] + ', not available' } }];
    if (method === 'GET' && path === '/lights') { const o = {}; Object.keys(L).forEach((id) => { o[id] = { name: 'L' + id, state: report(id), capabilities: { control: { colorgamuttype: 'C' } } }; }); return o; }
    if (method === 'GET' && path === '/scenes') { const o = {}; Object.keys(scenes).forEach((id) => { o[id] = { name: scenes[id].name, group: scenes[id].group, type: scenes[id].type }; }); return o; }
    if (method === 'GET' && (m = /^\/scenes\/(\w+)$/.exec(path))) return scenes[m[1]] ? JSON.parse(JSON.stringify(scenes[m[1]])) : [{ error: { type: 3 } }];
    if (method === 'POST' && path === '/groups') { const id = lowestFreeGroup(); groups[id] = { name: body.name, type: body.type, lights: body.lights.slice() }; log.push(`[${who}] @${sim.t} group ${id} = ${body.name}`); return [{ success: { id } }]; }
    if (method === 'POST' && path === '/scenes') { const id = 'S' + (sceneN++); scenes[id] = JSON.parse(JSON.stringify(body)); return [{ success: { id } }]; }
    if ((m = /^\/groups\/(\w+)\/action$/.exec(path)) && method === 'PUT') {
      const g = groups[m[1]];
      if (!g) return [{ error: { type: 3 } }];
      const sc = body.scene ? scenes[body.scene] : null;
      if (body.scene && !sc) return [{ error: { type: 3 } }];
      log.push(`[${who}] @${sim.t} GROUP ${m[1]} ${body.scene ? 'scene ' + sc.name : JSON.stringify(body)}`);
      if (sim.t - lastGroupAt < 1000) problems.push(`[${who}] @${sim.t} GROUP RATE: a group command ${sim.t - lastGroupAt} ms after the last`);
      lastGroupAt = sim.t;
      g.lights.forEach((id) => {
        L[id].groupN++;
        const cmd = sc ? sc.lightstates[id] : body;
        if (lose.indexOf(id) >= 0 || (opts.loseGroup && opts.loseGroup(id, sim.t, who, sc ? 'scene ' + sc.name : body))) { log.push(`   (light ${id} missed it)`); missed(id, cmd); believe(id, cmd, true); return; }
        if (cmd && apply(id, cmd, sc ? 'scene' : 'group', who, sent)) believe(id, cmd, false);
      });
      return [{ success: {} }];
    }
    if ((m = /^\/groups\/(\w+)$/.exec(path)) && method === 'PUT') {
      if (!groups[m[1]]) return [{ error: { type: 3 } }];
      if (body.name !== undefined) groups[m[1]].name = body.name; // attributes: name and/or lights
      if (!body.lights) return [{ success: {} }];
      groups[m[1]].lights = body.lights.slice();
      Object.keys(scenes).forEach((sid) => { if (scenes[sid].group === m[1]) Object.keys(scenes[sid].lightstates).forEach((lid) => { if (body.lights.indexOf(lid) < 0) delete scenes[sid].lightstates[lid]; }); });
      return [{ success: {} }];
    }
    if ((m = /^\/scenes\/(\w+)$/.exec(path)) && method === 'PUT') {
      if (!scenes[m[1]]) return [{ error: { type: 3 } }];
      if (body.name !== undefined) scenes[m[1]].name = body.name;
      return [{ success: {} }];
    }
    if ((m = /^\/lights\/(\w+)\/state$/.exec(path)) && method === 'PUT') {
      const id = m[1];
      L[id].uniN++;
      if (lose.indexOf(id) >= 0 || (opts.loseUni && opts.loseUni(id, sim.t, who, body))) { log.push(`[${who}] @${sim.t} LIGHT ${id} ${JSON.stringify(body)} (answered OK, LOST)`); missed(id, body); believe(id, body, true); return [{ success: {} }]; }
      log.push(`[${who}] @${sim.t} LIGHT ${id} ${JSON.stringify(body)}`);
      if (!apply(id, body, 'light', who, sent)) return [{ error: { type: 201 } }];
      believe(id, body, false);
      return [{ success: {} }];
    }
    if ((m = /^\/(groups|scenes)\/(\w+)$/.exec(path)) && method === 'DELETE') {
      const table = m[1] === 'groups' ? groups : scenes;
      if (!table[m[2]]) return [{ error: { type: 3 } }];
      log.push(`[${who}] @${sim.t} DELETE ${path} (${table[m[2]].name})`);
      if (m[1] === 'groups' && opts.groupDeleteDeletesScenes) Object.keys(scenes).forEach((sid) => { if (scenes[sid].group === m[2]) delete scenes[sid]; });
      delete table[m[2]];
      return [{ success: path }];
    }
    throw new Error('unexpected ' + method + ' ' + path);
  }
  function user(t, id, cmd) { sim.at(t, () => { if (apply(id, cmd, 'user', 'USER')) believe(id, cmd, false); }); }
  function endProblems() {
    const out = [];
    Object.keys(L).forEach((id) => {
      const l = L[id];
      if (!l.saved.on) { if (stateAt(id, sim.t + 1e6).on) out.push('light ' + id + ' switched on'); return; }
      const f = stateAt(id, sim.t + 1e6);
      if (f.on && colKey(f) === BLUE_KEY && colKey(l.saved) !== BLUE_KEY) out.push(`light ${id}: LEFT RING BLUE (bri ${f.bri})`);
      else if (!l.userTouched && (!f.on || f.bri !== l.saved.bri || colKey(f) !== colKey(l.saved))) out.push(`light ${id}: ended ${f.on} ${f.bri} ${colKey(f)} vs saved ${l.saved.bri} ${colKey(l.saved)}`);
      else if (l.userTouched && l.userBri !== undefined && f.on && f.bri !== l.userBri) out.push(`light ${id}: user's brightness ${l.userBri} not kept (ended ${f.bri})`);
    });
    return out;
  }
  return { api, groups, scenes, schedules, sensors, L, log, problems, exceptions, collisions, user, endProblems, stateAt };
}

function home() {
  return {
    groups: { '1': { name: 'Living', type: 'Room', lights: ['1', '2', '3'] }, '2': { name: 'Hall', type: 'Room', lights: ['4'] } },
    lights: {
      '1': { on: true, bri: 254, colormode: 'xy', xy: [0.4573, 0.41], reachable: true },
      '2': { on: true, bri: 120, colormode: 'ct', ct: 367, xy: [0.45, 0.41], reachable: true },
      '3': { on: true, bri: 200, colormode: 'xy', xy: [0.3227, 0.329], reachable: true },
      '4': { on: false, bri: 200, colormode: 'xy', xy: [0.3227, 0.329], reachable: true },
    },
  };
}

module.exports = { makeSim, makeBridge, home, BLUE, colKey };
