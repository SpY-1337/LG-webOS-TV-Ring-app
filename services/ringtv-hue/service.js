/* Ring for LG TV, Hue service (luna: com.family.ringtv.hue). Plain CommonJS, ES2017 only.
 *
 * Every call carries the bridge { ip, id, key, fingerprint } the app stored; nothing is written to
 * disk. The key is never logged and is scrubbed from every error answer. The only state kept is,
 * per bridge, what the last effect saved and when it ended (effect.js: so a run right after another
 * never takes the effect's bri 1 for a light's own brightness), and its late check (the lights read
 * again ~30 s and ~60 s after the run, held up by an activity); a "ringtv saved" record on the
 * bridge keeps the saved states across a restart.
 *
 *   ping                                  -> { node, pid, uptimeMs }
 *   discover                              -> { bridges: [{ id, ip }] } (local mDNS and SSDP together,
 *                                          then the cloud only if they find none)
 *   pair      { ip }                      -> { status: 'waiting' } | { status: 'paired', bridge }
 *   groups    { bridge }                  -> { groups: [{ id, name, type, streamActive }] }
 *   breathe   { bridge, groupIds, tvId, claim? } -> { result } once the visible effect is over (the
 *                                          run goes on checking the lights, the service held up by an
 *                                          activity); { ignored: true } during the visible effect, or
 *                                          when this TV is not the bridge's controller. A ding after
 *                                          the visible effect, while the run is still checking, is
 *                                          held (one at most) and runs once it ends (and the cool-down).
 *   forget    { bridge }                  -> { deleted } removes our saved-state and parked records
 *                                          (Disconnect; best effort)
 *   claim     { bridge, tvId, force? }    -> { status: 'mine' | 'other', ageS } (one controller TV per bridge)
 *   release   { bridge, tvId }            -> { status: 'released' } (once no run is going or held)
 *   relocate  { bridge }                  -> { ip } where the local searches (mDNS and SSDP, never the
 *                                          cloud) find this bridge id now, its certificate pinned and
 *                                          named as before; { ip: null } if they do not
 *   keepalive { subscribe: true, bridge? } holds the service up (it exits ~5 s after its last call)
 *                                          and, once per bridge, removes stale temporary scenes.
 */
'use strict';

const hue = require('./hue.js');
const effect = require('./effect.js');
const controller = require('./controller.js');

const SERVICE_ID = 'com.family.ringtv.hue';

/*
 * What a call may carry. The key goes into the request line ('/api/' + key) and the ip into the
 * Host header, so anything else (a CR/LF, a space, a hostname) is refused with NO_BRIDGE.
 */
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const KEY = /^[A-Za-z0-9-]{10,64}$/;
const HEX_ID = /^[0-9A-Fa-f]{1,32}$/;
const PIN = /^([0-9A-Fa-f]{2,128}|[0-9A-Fa-f]{2}(:[0-9A-Fa-f]{2}){1,63})$/;
const isIp = (v) => typeof v === 'string' && IPV4.test(v);
const isId = (v) => typeof v === 'string' && HEX_ID.test(v);

function bridgeOf(p) {
  const b = p && p.bridge;
  if (!b || typeof b !== 'object') return null;
  if (!isIp(b.ip) || !isId(b.id) || typeof b.key !== 'string' || !KEY.test(b.key) || typeof b.fingerprint !== 'string' || !PIN.test(b.fingerprint)) return null;
  return { ip: b.ip, id: b.id, key: b.key, fingerprint: b.fingerprint };
}

function scrub(text, key) {
  let s = String(text);
  if (key) s = s.split(key).join('<KEY>');
  return s;
}

/**
 * Registers the methods on `Service` (webos-service). `inject` replaces parts for tests:
 * { bridgeApi, pair, discover, relocate, runBreathe, cleanStale, claim, release, forget, now, sleep }.
 */
function start(Service, inject) {
  inject = inject || {};
  const bridgeApi = inject.bridgeApi || hue.bridgeApi;
  const pair = inject.pair || hue.pair;
  const discover = inject.discover || hue.discover;
  const relocate = inject.relocate || hue.relocate;
  const runBreathe = inject.runBreathe || effect.runBreathe;
  const cleanStale = inject.cleanStale || effect.cleanStale;
  const claim = inject.claim || controller.claim;
  const release = inject.release || controller.release;
  const forget = inject.forget || effect.forgetRecords;
  const deps = {
    // A monotonic clock for pacing and deadlines (a wall-clock jump must never shorten a fade
    // gap); the bridge's UTC is used only for stamps and ages.
    now: inject.now || (() => { const h = process.hrtime(); return h[0] * 1000 + h[1] / 1e6; }),
    sleep: inject.sleep || ((ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)))),
  };
  const service = new Service(SERVICE_ID);
  const startedAt = deps.now();
  /** Stale clean-up, once per bridge per service start. */
  const cleaned = {};
  /** Bulbs a clean-up gave up on (they did not answer), not yet passed to the app. */
  const stuckFor = {};
  /** Per bridge: the last run's saved light states and when it ended (kept by effect.js). */
  const memories = {};
  /** Per bridge: bumped by Disconnect's clean-up (forget); a run from before it remembers nothing. */
  const epochs = {};
  function withMemory(b) {
    const k = b.ip + '|' + b.id;
    const epoch = epochs[k] || 0;
    return Object.assign({}, deps, {
      memory: memories[k] || (memories[k] = {}),
      forgotten: () => (epochs[k] || 0) !== epoch,
      // The late check (~30 s and ~60 s after a run) holds the service up while it waits.
      hold: () => holdActivity('late'),
    });
  }
  const subs = {};

  function fail(m, e, key) {
    m.respond({ returnValue: false, errorCode: (e && e.code) || 'ERROR', errorText: scrub(e && e.message ? e.message : e, key) });
  }

  function ensureClean(b) {
    const k = b.ip + '|' + b.id;
    if (!cleaned[k]) {
      cleaned[k] = Promise.resolve()
        .then(() => cleanStale(bridgeApi(b), withMemory(b)))
        .then((c) => {
          if (c && c.stuck && c.stuck.length) stuckFor[k] = (stuckFor[k] || []).concat(c.stuck);
          return c;
        })
        .catch(() => { delete cleaned[k]; return 0; });
    }
    return cleaned[k];
  }

  /** Adds the bulbs the start-up clean-up gave up on to a breathe result (Settings names them). */
  function withStuck(b, r) {
    const k = b.ip + '|' + b.id;
    const s = stuckFor[k];
    if (!s || !r || typeof r !== 'object') return r;
    delete stuckFor[k];
    r.stuck = (r.stuck || []).concat(s);
    return r;
  }

  /**
   * Keeps the service process alive until `done` is called, whether or not the app still holds
   * its subscription (Home pressed mid-effect): an activity, released when the effect ends.
   * `kind` names it: 'breathe' (a run) or 'late' (a run's late check, ~30 s and ~60 s after it).
   */
  function holdActivity(kind) {
    const am = service.activityManager;
    if (!am || typeof am.create !== 'function') return Promise.resolve(() => {});
    return new Promise((resolve) => {
      let settled = false;
      const give = (release) => { if (!settled) { settled = true; resolve(release); } };
      setTimeout(() => give(() => {}), 1000); // never let a missing callback hold up the doorbell
      try {
        am.create('ringtv' + (kind || 'breathe') + '-' + deps.now(), (activity) => {
          give(() => { try { am.complete(activity, () => {}); } catch (e) { /* already gone */ } });
        });
      } catch (e) {
        give(() => {});
      }
    });
  }

  /** Keeps bulbs given up on for the next answer (this run has answered already). */
  function stashStuck(b, r) {
    if (!r || !r.stuck || !r.stuck.length) return;
    const k = b.ip + '|' + b.id;
    stuckFor[k] = (stuckFor[k] || []).concat(r.stuck);
  }

  /**
   * One effect at a time, never stacked. The run going now ({ visible }: its visible effect is
   * over) and at most one ding held for after it: a ding during the visible effect is ignored; one
   * after it, while the run still checks the lights, waits and runs once that run has fully ended
   * (its cool-down then applies). Each call is answered once its own visible effect is over (or
   * when it ends without one); the activity holds the service up until the run really ends.
   */
  let current = null;
  let pending = null;
  /** A held ding that finds the last run's items still there tries again (this many times at most). */
  const HELD_RETRIES = 2;
  const HELD_RETRY_MS = 15000;
  function startRun(job) {
    let ended;
    const run = { visible: false, ended: new Promise((r) => { ended = r; }) };
    current = run;
    let answered = false;
    let last = null;
    const answer = (r) => { if (!answered) { answered = true; job.resolve(withStuck(job.b, r)); } };
    const once = () => runBreathe(bridgeApi(job.b), job.ids, Object.assign(withMemory(job.b), {
      // apiBase: the safety-net schedules call the bridge's own API, which needs the key in the path.
      apiBase: '/api/' + job.b.key, tvId: job.who.tvId, claim: job.who.claim,
      onVisible: (r) => { run.visible = true; answer(r); },
    }));
    // A held ding is not turned away because the run before it kept its net (its items stay "live"
    // until about a minute after its last stamp): it waits for that, lets the net or the clean-up
    // finish, then runs (still the only run).
    // A held ding whose bridge has been disconnected while it waited runs nothing.
    const disconnected = { ignored: true, reason: 'disconnected' };
    const attempt = (n) => (job.forgotten && job.forgotten() ? Promise.resolve(disconnected) : once()).then((r) => {
      const blocked = job.held && r && r.ignored && (r.reason === 'busy' || r.reason === 'restored' || r.reason === 'restoring');
      if (!blocked || n >= HELD_RETRIES) return r;
      return deps.sleep(r.reason === 'restored' ? 0 : HELD_RETRY_MS).then(() => attempt(n + 1));
    });
    const after = job.after;
    holdActivity().then((done) => Promise.resolve()
      .then(() => {
        const wait = after && after.kept && typeof after.busyUntil === 'number' ? after.busyUntil - deps.now() : 0;
        return wait > 0 ? deps.sleep(wait) : null;
      })
      .then(() => ensureClean(job.b))
      .then(() => attempt(0))
      .then((r) => { last = r; if (answered) stashStuck(job.b, r); else answer(r); }, (e) => { if (!answered) { answered = true; job.reject(e); } })
      .then(() => {
        done();
        current = null;
        ended();
        const next = pending;
        pending = null;
        if (next) { next.after = last; startRun(next); }
      }));
  }
  function breathe(b, ids, who) {
    return new Promise((resolve, reject) => {
      const job = { b: b, ids: ids, who: who, resolve: resolve, reject: reject };
      if (!current) return startRun(job);
      if (!current.visible || pending) return resolve({ ignored: true });
      job.held = true;
      job.forgotten = withMemory(b).forgotten; // as of now: a Disconnect from here on cancels it
      pending = job;
    });
  }

  /** Releases wanted once the run going now has fully ended (Test with the feature off). */
  const releaseAfter = {};
  /**
   * Claim and release bridge requests per TV, one after another: a claim made just after a release
   * (Home, then straight back) waits for that release's delete, so it can never remove the new claim.
   */
  const claimOps = {};
  function serial(key, fn) {
    const next = (claimOps[key] || Promise.resolve()).then(fn, fn);
    claimOps[key] = next.then(() => {}, () => {});
    return next;
  }

  service.register('ping', (m) => {
    m.respond({ returnValue: true, node: process.version, pid: process.pid, uptimeMs: deps.now() - startedAt });
  });

  service.register('discover', (m) => {
    Promise.resolve().then(() => discover()).then((bridges) => m.respond({ returnValue: true, bridges: bridges }), (e) => fail(m, e));
  });

  service.register('pair', (m) => {
    const p = m.payload || {};
    if (!p.ip) return m.respond({ returnValue: false, errorCode: 'NO_IP', errorText: 'no bridge address' });
    if (!isIp(p.ip) || (p.id !== undefined && !isId(p.id))) return m.respond({ returnValue: false, errorCode: 'NO_BRIDGE', errorText: 'not a Hue Bridge address' });
    // The id discovery gave (when it found the bridge): its certificate must carry it too.
    const expectId = p.id ? String(p.id).toLowerCase() : undefined;
    Promise.resolve().then(() => pair(p.ip, { expectId: expectId })).then((r) => {
      if (r.status === 'paired') m.respond({ returnValue: true, status: 'paired', bridge: r.bridge });
      else m.respond({ returnValue: true, status: 'waiting' });
    }, (e) => fail(m, e));
  });

  service.register('groups', (m) => {
    const b = bridgeOf(m.payload);
    if (!b) return m.respond({ returnValue: false, errorCode: 'NO_BRIDGE', errorText: 'not connected to a Hue Bridge' });
    ensureClean(b);
    Promise.resolve().then(() => bridgeApi(b).get('/groups')).then((all) => {
      const order = { Room: 0, Zone: 1, Entertainment: 2 };
      const list = Object.keys(all || {})
        .filter((id) => all[id] && order[all[id].type] !== undefined)
        .map((id) => ({ id: id, name: String(all[id].name || ''), type: all[id].type, streamActive: !!(all[id].stream && all[id].stream.active) }));
      list.sort((a, b2) => order[a.type] - order[b2.type] || (a.name < b2.name ? -1 : a.name > b2.name ? 1 : 0));
      m.respond({ returnValue: true, groups: list });
    }, (e) => fail(m, e, b.key));
  });

  service.register('breathe', (m) => {
    const p = m.payload || {};
    const b = bridgeOf(p);
    if (!b) return m.respond({ returnValue: false, errorCode: 'NO_BRIDGE', errorText: 'not connected to a Hue Bridge' });
    const ids = Array.isArray(p.groupIds) ? p.groupIds.map(String) : [];
    breathe(b, ids, { tvId: p.tvId ? String(p.tvId) : undefined, claim: p.claim === true }).then((r) => {
      if (r && r.ignored) m.respond(Object.assign({ returnValue: true, ignored: true, reason: r.reason }, r.stuck && r.stuck.length ? { stuck: r.stuck } : {}));
      else m.respond({ returnValue: true, result: r });
    }, (e) => fail(m, e, b.key));
  });

  service.register('claim', (m) => {
    const p = m.payload || {};
    const b = bridgeOf(p);
    if (!b) return m.respond({ returnValue: false, errorCode: 'NO_BRIDGE', errorText: 'not connected to a Hue Bridge' });
    if (!p.tvId) return m.respond({ returnValue: false, errorCode: 'NO_TV', errorText: 'no TV id' });
    // Claimed again (the feature turned on meanwhile): a release still waiting for a run is dropped.
    const key = b.ip + '|' + b.id + '|' + String(p.tvId);
    delete releaseAfter[key];
    serial(key, () => claim(bridgeApi(b), String(p.tvId), { force: p.force === true }))
      .then((r) => m.respond(Object.assign({ returnValue: true }, r)), (e) => fail(m, e, b.key));
  });

  service.register('release', (m) => {
    const p = m.payload || {};
    const b = bridgeOf(p);
    if (!b) return m.respond({ returnValue: false, errorCode: 'NO_BRIDGE', errorText: 'not connected to a Hue Bridge' });
    if (!p.tvId) return m.respond({ returnValue: false, errorCode: 'NO_TV', errorText: 'no TV id' });
    // Not while a run still goes on (it may still be checking the lights after Test answered), nor
    // while a ding is held for after it (the app hidden just then): the claim is let go once they
    // have fully ended, unless this TV claims it again meanwhile.
    const key = b.ip + '|' + b.id + '|' + String(p.tvId);
    const token = {};
    releaseAfter[key] = token;
    const idle = () => (current ? current.ended.then(idle) : null);
    Promise.resolve(idle()).then(() => {
      if (releaseAfter[key] !== token) return { status: 'kept' };
      delete releaseAfter[key];
      return serial(key, () => (releaseAfter[key] === undefined ? release(bridgeApi(b), String(p.tvId)) : { status: 'kept' }));
    }).then((r) => m.respond(Object.assign({ returnValue: true }, r)), (e) => fail(m, e, b.key));
  });

  service.register('forget', (m) => {
    const b = bridgeOf(m.payload);
    if (!b) return m.respond({ returnValue: false, errorCode: 'NO_BRIDGE', errorText: 'not connected to a Hue Bridge' });
    // Disconnect wins: a run still checking remembers nothing from now on, and a held ding for this
    // bridge is dropped.
    const k = b.ip + '|' + b.id;
    epochs[k] = (epochs[k] || 0) + 1;
    delete memories[k];
    if (pending && pending.b.ip + '|' + pending.b.id === k) {
      const dropped = pending;
      pending = null;
      dropped.resolve({ ignored: true, reason: 'disconnected' });
    }
    Promise.resolve().then(() => forget(bridgeApi(b))).then((r) => {
      delete memories[k];
      m.respond({ returnValue: true, deleted: (r && r.deleted) || 0 });
    }, (e) => fail(m, e, b.key));
  });

  service.register('relocate', (m) => {
    const b = bridgeOf(m.payload);
    if (!b) return m.respond({ returnValue: false, errorCode: 'NO_BRIDGE', errorText: 'not connected to a Hue Bridge' });
    Promise.resolve().then(() => relocate(b)).then((ip) => m.respond({ returnValue: true, ip: isIp(ip) ? ip : null }), (e) => fail(m, e, b.key));
  });

  service.register('keepalive', (m) => {
    const b = bridgeOf(m.payload);
    if (m.isSubscription) subs[m.uniqueToken] = m;
    if (b) ensureClean(b);
    m.respond({ returnValue: true, subscribed: !!m.isSubscription });
  }, (m) => { delete subs[m.uniqueToken]; });

  return service;
}

let Service = null;
try {
  Service = require('webos-service'); // provided by the TV
} catch (e) {
  Service = null; // tests and the PC
}
if (Service) start(Service);

module.exports = { start: start, SERVICE_ID: SERVICE_ID };
