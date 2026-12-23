/* Ring for LG TV, alerts service (luna: com.family.ringtv.alerts). Plain CommonJS, ES2017 only.
 *
 * Each TV's one Ring login holder (login.js): the login lives in a DB8 kind owned by this service
 * (store.js), and the app page asks here for access tokens instead of refreshing itself.
 * Every answer carries returnValue; a failure carries errorCode and a short errorText, never a token.
 *
 *   ping                                   -> { node, pid, uptimeMs, caller } (caller: the bus's sender
 *                                             name for this call, to check the sender rule on a TV)
 *   hasLogin                               -> { hasLogin, hardwareId?, releasing? }
 *   adoptLogin  { refreshToken, hardwareId } -> {} saves the login (replacing any held one);
 *                                             STALE_LOGIN for a token this TV has rotated away from
 *   access      { force?, rejected? }      -> { accessToken, expiresInS }, refreshing when needed
 *                                             (one refresh at a time; `force` after a 401, `rejected`
 *                                             the refused access token, never handed back)
 *   releaseLogin                           -> { refreshToken, hardwareId, releaseId, frozenBefore } and
 *                                             freezes the login (token-pull, phase 1; nothing refreshes
 *                                             it now); frozenBefore: it was frozen already
 *   confirmRelease { releaseId }           -> {} forgets it (phase 2: the PC has saved it)
 *   cancelRelease  { releaseId }           -> {} unfreezes it (the PC could not save it)
 *   logout                                 -> {} forgets the login and the SSAP pairing, and stops
 *                                             the poller
 *
 * Doorbell alerts (poller.js, notify.js, prefs.js):
 *   setPrefs  { enabled?, motion?, style? } -> { prefs } (style 'stay' | 'bubble'); BAD_PREFS,
 *                                             PREFS_UNREAD (the saved prefs can't be read, so
 *                                             nothing is written), STORE_FAILED
 *   watch     { subscribe: true, visible }  the page's feed while the app is open: first
 *                                             { subscribed: true }, then { event: { dingId, cameraId,
 *                                             cameraName, kind: 'ding' | 'motion', at } } for each
 *                                             press while the page is visible
 *   setVisible { visible }                 -> {} the page was shown or hidden
 *   status                                 -> { listening, lastPollAt, lastError, lastEvent,
 *                                             lastNotice, pairingNeeded, prefs, prefsUnread }
 *                                             (lastNotice: how the last notification went:
 *                                             { dingId, via, fellBack, error, at }; prefs null and
 *                                             prefsUnread true while the saved prefs can't be read)
 *   pair                                   -> { paired, already } the one-time SSAP pairing prompt
 *                                             (accept it with the remote; on webOS 5 its default
 *                                             button is Decline). PAIRING_REJECTED, PAIRING_TIMEOUT,
 *                                             SSAP_UNAVAILABLE, STORE_FAILED
 *   simulate  { kind?, cameraId, cameraName, barOff? } -> { dingId } a simulated press, added to the
 *                                             next dings/active answer (on-TV checks; no Ring event);
 *                                             barOff: it falls back as if the doorbell bar were unavailable;
 *                                             SIMULATE_FULL with 10 already waiting
 *   status also carries paused ('RING_REFUSED': Ring refused fresh tokens twice in a row, so polling
 *                                             waits 15 minutes between tries; not listening meanwhile)
 *                                             and power { readable, on, state, processing, error, at }:
 *                                             the TV's last power state (power.js; nothing is shown
 *                                             while the screen is off; readable false: the TV refused
 *                                             the call, so the screen counts as on)
 *   status also carries bar { state: 'unknown' | 'checking' | 'available' | 'unavailable', why,
 *                                             proof: 'check' | 'cache' | 'press' | null, checkedAt,
 *                                             failures, lastPress, showing }: the doorbell bar over
 *                                             other apps (barRoute.js), which this service chooses by
 *                                             itself. The bar app reports over a loopback port, not
 *                                             Luna: the TV refuses its Luna calls to this service.
 *
 * Staying up and starting again (lifetime.js):
 *   bootstart                              -> { wanted } the 5-minute Activity Manager schedule's
 *                                             callback (called as this service; the bus starts the
 *                                             service for it after a TV restart). Nothing wanted
 *                                             (logged out, alerts off): the schedule is ended and
 *                                             the service exits by itself.
 *   status also carries polls and maxGapMs (good polls in this process, and the longest gap between
 *   two in one run), mem (the process's memory in kB) and lifetime { startedAt, held, heldSince,
 *   reasons, schedule, scheduleError, wanted, bootstarts, lastBootstartAt }. listening is true only
 *   while polling would carry on with Ring closed and the keep-alive holds the process up.
 *
 * STORE_FAILED also carries `cause`: DB8's error code as DB8_<n> (or DB8_TIMEOUT), never contents.
 * Errors: NO_LOGIN, LOGGED_OUT (Ring refused the login; it is forgotten), RATE_LIMITED, NETWORK,
 * TIMEOUT, HTTP_ERROR, STORE_FAILED, STALE_LOGIN, BAD_LOGIN, BUSY, RELEASING (frozen for a
 * hand-over), BAD_RELEASE, NO_RELEASE, NOT_ALLOWED.
 */
'use strict';

const path = require('path');
const storeLib = require('./store.js');
const loginLib = require('./login.js');
const prefsLib = require('./prefs.js');
const notifyLib = require('./notify.js');
const pollerLib = require('./poller.js');
const ssapLib = require('./ssap.js');
const lifetimeLib = require('./lifetime.js');
const barRouteLib = require('./barRoute.js');
const powerLib = require('./power.js');

const SERVICE_ID = 'com.family.ringtv.alerts';
/**
 * Callers allowed to touch the login, by exact name: the app and its doorbell bar app. A call whose
 * sender the bus does not name is allowed for now (the name's format is verified on webOS 23 only).
 */
const ALLOWED_SENDERS = ['com.family.ringtv', 'com.family.ringtv.bar'];
const LOGIN_FILE = 'login.json';
const LUNA_TIMEOUT_MS = 10000;

/** Event names and token-free fields only; any field that looks like a secret is dropped anyway. */
function defaultLog(event, fields) {
  const safe = {};
  Object.keys(fields || {}).forEach((k) => {
    if (!/token|secret|password|authori[sz]ation|key/i.test(k)) safe[k] = fields[k];
  });
  try {
    console.log('[ringtv-alerts] ' + event + ' ' + JSON.stringify(safe));
  } catch (e) {
    // logging must never break a call
  }
}

/**
 * Registers the methods on `Service` (webos-service). `inject` replaces parts for tests:
 * { store, https, now, log, login, saveRetry, ssapStore, prefsStore, seenStore, fetchDings,
 *   ssapConnect, notifyCall, setTimer, notifier, poller, lunaCall, background }.
 * `background: false` (tests of the login alone): nothing is armed or scheduled at start.
 */
function start(Service, inject) {
  inject = inject || {};
  const log = inject.log || defaultLog;
  const service = new Service(SERVICE_ID);
  const startedAt = Date.now();

  /** Holds the service up while a refresh runs (it exits ~5 s after its last activity otherwise). */
  let holdSeq = 0;
  function hold() {
    const am = service.activityManager;
    if (!am || typeof am.create !== 'function') return Promise.resolve(() => {});
    return new Promise((resolve) => {
      let settled = false;
      const give = (release) => { if (!settled) { settled = true; resolve(release); } };
      setTimeout(() => give(() => {}), 1000); // a missing callback must not hold up the login
      try {
        am.create('ringtvlogin-' + Date.now() + '-' + ++holdSeq, (activity) => {
          give(() => { try { am.complete(activity, () => {}); } catch (e) { /* already gone */ } });
        });
      } catch (e) {
        give(() => {});
      }
    });
  }

  // The login lives in a DB8 kind of this service's own; an old login.json here is moved in once.
  const store = inject.store || storeLib.createDbStore({
    call: storeLib.lunaDb(service),
    legacy: storeLib.createStore(path.join(__dirname, LOGIN_FILE)),
    log: log,
  });
  const login = inject.login || loginLib.createLogin({ store: store, https: inject.https, now: inject.now, log: log, hold: hold, saveRetry: inject.saveRetry });

  /** One Luna call from this service: a promise of the answer's payload; rejects { errorCode }. */
  function lunaCall(uri, params) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => { if (!settled) { settled = true; reject({ errorCode: 'TIMEOUT' }); } }, LUNA_TIMEOUT_MS);
      try {
        service.call(uri, params, (m) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const p = (m && m.payload) || {};
          if (p.returnValue === false) reject({ errorCode: p.errorCode === undefined ? 'FAILED' : p.errorCode });
          else resolve(p);
        });
      } catch (e) {
        if (!settled) { settled = true; clearTimeout(timer); reject({ errorCode: 'CALL' }); }
      }
    });
  }

  // The SSAP client key, the alert settings and the presses already handled live next to the login,
  // in the same DB8 kind.
  const ssapStore = inject.ssapStore || storeLib.createDbStore({ call: storeLib.lunaDb(service), name: 'ssap', log: log });
  const prefsStore = inject.prefsStore || storeLib.createDbStore({ call: storeLib.lunaDb(service), name: 'prefs', log: log });
  const seenStore = inject.seenStore || storeLib.createDbStore({ call: storeLib.lunaDb(service), name: 'seen', log: log });
  const prefs = prefsLib.createPrefs({ store: prefsStore, log: log });
  // The doorbell bar over other apps (barRoute.js): this TV's own check, then each press.
  const barStore = inject.barStore || storeLib.createDbStore({ call: storeLib.lunaDb(service), name: 'bar', log: log });
  // Whether the TV's screen is on (power.js): nothing is shown, and no bar launched, while it is off.
  const power = inject.power || powerLib.createPower({ call: inject.powerCall || inject.lunaCall || lunaCall, now: inject.now, log: log });
  const screenOn = () => power.screenOn();
  const barRoute = inject.barRoute || barRouteLib.createBarRoute({
    call: inject.barCall || inject.lunaCall || lunaCall,
    access: () => Promise.all([login.hasLogin(), login.access(false)]).then((r) => ({ accessToken: r[1] && r[1].accessToken, hardwareId: r[0] && r[0].hardwareId })),
    store: barStore,
    listen: inject.barListen,
    stamp: inject.barStamp,
    keep: (on) => { if (lifetime) lifetime.keep('bar', on, 'bar'); },
    launchParams: notifyLib.launchParams,
    screenOn: screenOn,
    now: inject.now,
    setTimer: inject.setTimer,
    log: log,
  });
  const notifier = inject.notifier || notifyLib.createNotifier({
    bar: barRoute,
    screenOn: screenOn,
    call: inject.notifyCall || lunaCall,
    connect: inject.ssapConnect || ssapLib.connect,
    keyStore: ssapStore,
    log: log,
  });
  // The keep-alive and the restart schedule (lifetime.js). The poller holds the service up through
  // the lifetime's one keep-alive activity.
  let lifetime = null;
  const poller = inject.poller || pollerLib.createPoller({
    login: login,
    prefs: prefs,
    notify: notifier,
    fetchDings: inject.fetchDings,
    hold: () => lifetime.hold('poll'),
    seenStore: seenStore,
    now: inject.now,
    setTimer: inject.setTimer,
    log: log,
  });
  lifetime = lifetimeLib.createLifetime({
    am: service.activityManager,
    call: inject.lunaCall || lunaCall,
    login: login,
    prefs: prefs,
    poller: poller,
    now: inject.now,
    setTimer: inject.setTimer,
    log: log,
  });
  const background = inject.background !== false;
  /** After anything that changes whether alerts run with Ring closed: arm, or (un)schedule. */
  function resync(why) {
    if (background) lifetime.sync(why).then(null, () => {});
  }
  // Ring refused the login, Log out, or a hand-over: nothing to poll with, nothing to start again.
  login.onForgotten((reason) => {
    barRoute.close('logout');
    poller.loginGone(reason);
    resync('login-' + reason);
  });

  /** The process's memory in kB (diagnostics: a service that runs for days must stay flat). */
  function memory() {
    try {
      const m = process.memoryUsage();
      const kb = (n) => (typeof n === 'number' ? Math.round(n / 1024) : null);
      return { rssKb: kb(m.rss), heapUsedKb: kb(m.heapUsed), heapTotalKb: kb(m.heapTotal), externalKb: kb(m.external) };
    } catch (e) {
      return null;
    }
  }

  /** The app or its bar app. A caller the bus names as anything else is refused. */
  function allowed(m) {
    const s = m.sender;
    return s === undefined || s === null || s === '' || ALLOWED_SENDERS.indexOf(s) >= 0;
  }

  function fail(m, e) {
    const code = (e && e.code) || 'ERROR';
    // Only our own fixed messages (login.js); nothing from a payload or from Ring.
    const text = e && e.code && typeof e.message === 'string' ? e.message : 'alerts service error';
    const reply = { returnValue: false, errorCode: code, errorText: text };
    if (e && typeof e.status === 'number') reply.status = e.status;
    // STORE_FAILED: the disk's error code (EACCES, ENOSPC, ...), so the page can say why. Never contents.
    if (e && typeof e.cause === 'string' && /^[A-Z0-9_]{1,24}$/.test(e.cause)) reply.cause = e.cause;
    m.respond(reply);
  }

  function guarded(name, fn) {
    service.register(name, (m) => {
      if (!allowed(m)) {
        log('refused-caller', { method: name, sender: String(m.sender).slice(0, 80) });
        m.respond({ returnValue: false, errorCode: 'NOT_ALLOWED', errorText: 'not allowed' });
        return;
      }
      let p;
      try {
        p = Promise.resolve(fn(m.payload || {}));
      } catch (e) {
        p = Promise.reject(e);
      }
      p.then((r) => m.respond(Object.assign({ returnValue: true }, r || {})), (e) => fail(m, e));
    });
  }

  service.register('ping', (m) => {
    m.respond({ returnValue: true, node: process.version, pid: process.pid, uptimeMs: Date.now() - startedAt, caller: m.sender === undefined ? null : String(m.sender).slice(0, 80) });
  });

  guarded('hasLogin', () => login.hasLogin());

  guarded('adoptLogin', (p) => login.adopt(p.refreshToken, p.hardwareId).then(() => {
    poller.loginBack();
    resync('adopt');
    return {};
  }));

  guarded('access', (p) => login.access(p.force === true, typeof p.rejected === 'string' ? p.rejected : undefined));

  guarded('releaseLogin', () => login.release());

  guarded('confirmRelease', (p) => login.confirmRelease(p.releaseId).then(() => ({})));

  guarded('cancelRelease', (p) => login.cancelRelease(p.releaseId).then(() => {
    poller.loginBack();
    resync('cancel-release');
    return {};
  }));

  // Log out clears everything this TV holds for the user: the login and the SSAP pairing; the
  // keep-alive and the restart schedule go with them.
  guarded('logout', () => login.logout().then(() => {
    barRoute.close('logout');
    poller.loginGone('logout');
    resync('logout');
    return notifier.forget();
  }).then(() => ({})));

  guarded('setPrefs', (p) => {
    const change = {};
    ['enabled', 'motion', 'style'].forEach((k) => { if (p[k] !== undefined) change[k] = p[k]; });
    return prefs.set(change).then((saved) => {
      resync('prefs');
      return poller.update().then(() => ({ prefs: saved }), () => ({ prefs: saved }));
    });
  });

  guarded('setVisible', (p) => {
    if (typeof p.visible !== 'boolean') {
      const e = new Error('visible must be true or false');
      e.code = 'BAD_VISIBLE';
      throw e;
    }
    return poller.setVisible(p.visible).then(() => {
      barRoute.setPageVisible(poller.pageVisible());
      return {};
    });
  });

  // Saved prefs that can't be read: prefs null and prefsUnread true (never the defaults).
  guarded('status', () => Promise.all([
    notifier.pairingNeeded(),
    prefs.get().then((p) => ({ prefs: p, prefsUnread: false }), () => ({ prefs: null, prefsUnread: true })),
  ]).then((r) => {
    const st = poller.status();
    // Background polling is running AND the keep-alive holds the process up for it.
    st.listening = st.listening && lifetime.held();
    return Object.assign(st, { pairingNeeded: r[0], prefs: r[1].prefs, prefsUnread: r[1].prefsUnread, lifetime: lifetime.status(), mem: memory(), bar: barRoute.status(), power: power.status() });
  }));

  guarded('pair', () => hold().then((release) => {
    const done = (fn) => (v) => { try { release(); } catch (e) { /* gone */ } return fn(v); };
    return notifier.pair().then(done((r) => r), done((e) => { throw e; }));
  }));

  let simSeq = 0;
  guarded('simulate', (p) => {
    const cameraId = Number(p.cameraId);
    if (p.cameraId === undefined || !isFinite(cameraId) || typeof p.cameraName !== 'string' || p.cameraName.length > 120) {
      const e = new Error('cameraId and cameraName are needed');
      e.code = 'BAD_SIMULATION';
      throw e;
    }
    const kind = p.kind === 'motion' ? 'motion' : 'ding';
    const dingId = 'sim-' + Date.now() + '-' + ++simSeq;
    const taken = poller.inject([{ id_str: dingId, kind: kind, doorbot_id: cameraId, doorbot_description: p.cameraName, created_at: new Date().toISOString() }]);
    if (taken === 0) {
      const e = new Error('too many simulated presses are waiting');
      e.code = 'SIMULATE_FULL';
      throw e;
    }
    // barOff: this press falls back as if the doorbell bar were unavailable (the forced-fallback check).
    if (p.barOff === true && typeof barRoute.failNext === 'function') barRoute.failNext();
    log('simulated', { kind: kind, cameraId: cameraId });
    return { dingId: dingId };
  });

  // The page's feed while the app is open. Its end (the page closed) counts as hidden.
  service.register('watch', (m) => {
    if (!allowed(m)) {
      log('refused-caller', { method: 'watch', sender: String(m.sender).slice(0, 80) });
      m.respond({ returnValue: false, errorCode: 'NOT_ALLOWED', errorText: 'not allowed' });
      return;
    }
    const p = m.payload || {};
    if (!m.isSubscription) {
      m.respond({ returnValue: true, subscribed: false });
      return;
    }
    const token = m.uniqueToken;
    // Held while the page is subscribed, even with nothing to poll (alerts off or logged out, Ring in
    // the background): otherwise the service would exit and the page subscribe again, in a loop.
    lifetime.keep('page:' + token, true, 'page');
    m.respond({ returnValue: true, subscribed: true });
    poller.addWatcher(token, (reply) => m.respond(reply), typeof p.visible === 'boolean' ? p.visible : undefined).then(() => {
      barRoute.setPageVisible(poller.pageVisible());
    }, (e) => {
      log('watch-failed', { code: e && e.code });
    });
  }, (m) => {
    poller.removeWatcher(m.uniqueToken).then(null, () => {}).then(() => {
      barRoute.setPageVisible(poller.pageVisible());
      lifetime.keep('page:' + m.uniqueToken, false);
    });
  });

  // The restart schedule's callback. The Activity Manager calls it as this service itself.
  service.register('bootstart', (m) => {
    const s = m.sender;
    if (!(s === undefined || s === null || s === '' || s === SERVICE_ID || ALLOWED_SENDERS.indexOf(s) >= 0)) {
      log('refused-caller', { method: 'bootstart', sender: String(s).slice(0, 80) });
      m.respond({ returnValue: false, errorCode: 'NOT_ALLOWED', errorText: 'not allowed' });
      return;
    }
    const act = m.activity || null;
    (background ? lifetime.bootstart(act) : Promise.resolve({ wanted: null })).then(
      (r) => m.respond({ returnValue: true, wanted: r.wanted }),
      () => m.respond({ returnValue: true, wanted: null })
    );
  });

  log('service-start', { node: process.version, pid: process.pid });
  // A held login with alerts on: poll with Ring closed, and make sure the schedule exists.
  if (background) lifetime.start().then(null, () => {});
  // Whether this TV can show the doorbell bar: the last check of this install, or a new one.
  if (background) barRoute.start().then(null, () => {});
  return service;
}

let Service = null;
try {
  Service = require('webos-service'); // provided by the TV
} catch (e) {
  Service = null; // tests and the PC
}
if (Service) start(Service);

module.exports = { start: start, SERVICE_ID: SERVICE_ID, LOGIN_FILE: LOGIN_FILE };
