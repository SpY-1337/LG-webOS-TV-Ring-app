/* Ring for LG TV, alerts service: the TV's one dings/active poller. Plain CommonJS, ES2017 only.
 *
 * One poller per TV (spec "Constraints"): the app page no longer polls while this service answers;
 * it subscribes to `watch` and gets the presses from here.
 *
 * Where a press goes (each dingId once, ever, in this process):
 * - the page subscribed and visible: to the page only (its in-app doorbell bar), never a notification;
 * - the page hidden or closed: a notification only (notify.js), if `enabled`.
 * So a press seen while visible is never notified after Home, and one notified while hidden never
 * gets a page bar when Ring comes back.
 *
 * When it polls: while the page is subscribed and visible, and, with `enabled`, also while the page
 * is hidden or closed (holding the service up meanwhile) once it has been armed: by the page's first
 * `watch` in this process, or by arm() (Task 5: a service start with a held login). With
 * `enabled: false` it polls only for the visible page, so the in-app bar and Doorbell lights still
 * work with a single poller.
 *
 * Every 4000 ms, as src/ring/dings.ts; 15 s after an error, 60 s after a 429. Ring refusing the
 * login (LOGGED_OUT), or no login, stops it until a login is adopted again. A 401 from dings/active
 * gets a freshly refreshed token; if Ring refuses fresh tokens twice in a row, it waits 15 minutes
 * between tries (not listening meanwhile, `paused` RING_REFUSED) rather than rotating the login every
 * 15 s, and keeps the login: a 401 here alone never clears it (final review M6). A good poll ends
 * the pause.
 *
 * The TV's screen off (standby: notify.js rejects SCREEN_OFF): the press is remembered as handled
 * and not shown, then or later.
 * Only `ding` and `motion` count: other kinds (e.g. `session_initiated`, a live view started
 * somewhere) are ignored. Motion only with `prefs.motion`, and at most once per camera per 60 s.
 * A press whose created_at is more than 120 s old (by Ring's own clock when it sends `now`) is
 * dropped, so a long outage never ends in a burst.
 *
 * Saved settings that can't be read (prefs.js PREFS_UNREAD) are never taken as the defaults: until a
 * read succeeds nothing is notified (a press meanwhile is recorded in lastNotice with error
 * PREFS_UNREAD) and nothing polls in the background (the visible page is still fed). While armed and
 * not stopped by the login, the read is tried again every 15 s.
 *
 * Already handled presses survive a service restart (Task 3 review M9): each new id seen within the
 * 120 s age window is saved (`seenStore`, DB8 record 'seen': the last 50, each with the TV time it
 * was seen). A restarted service reads them before its first poll and drops any older than 120 s
 * (Ring would not count such a press any more), so a press notified just before a restart is not
 * notified again by the next process.
 */
'use strict';

const https = require('https');

const DINGS_HOST = 'api.ring.com';
const DINGS_PATH = '/clients_api/dings/active';
const INTERVAL_MS = 4000;
const ERROR_BACKOFF_MS = 15000;
const RATE_LIMIT_BACKOFF_MS = 60000;
/** Ring refusing freshly refreshed tokens on dings/active this many times in a row, */
const REFUSED_FRESH_MAX = 2;
/** waits this long before the next try. */
const REFUSED_BACKOFF_MS = 15 * 60 * 1000;
/** Simulated presses waiting for the next poll (simulate, on-TV checks) at most. */
const INJECT_MAX = 10;
/** The same as src/ring/dings.ts. */
const REMEMBER = 50;
const MOTION_GAP_MS = 60000;
const MAX_AGE_MS = 120000;
const FETCH_TIMEOUT_MS = 10000;
const KINDS = ['ding', 'motion'];
/** How long a saved "already handled" id is kept: a press older than this is dropped anyway. */
const SEEN_KEEP_MS = MAX_AGE_MS;
/** The login's answers that stop polling until a login is adopted again. */
const STOP_CODES = ['LOGGED_OUT', 'NO_LOGIN', 'RELEASING'];

function pollError(code) {
  const e = new Error(code);
  e.code = code;
  return e;
}

/** GET dings/active: resolves { status, body }; rejects NETWORK / TIMEOUT. Never logs the token. */
function fetchDings(accessToken, hardwareId) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (code) => { if (!settled) { settled = true; reject(pollError(code)); } };
    let req;
    try {
      req = https.request({
        hostname: DINGS_HOST,
        port: 443,
        path: DINGS_PATH,
        method: 'GET',
        headers: { Authorization: 'Bearer ' + accessToken, hardware_id: hardwareId, Accept: 'application/json' },
      }, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > 262144) { fail('NETWORK'); try { req.abort(); } catch (e) { /* closed */ } return; }
          chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
        });
        res.on('error', () => fail('NETWORK'));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          let body = null;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { body = null; }
          resolve({ status: res.statusCode, body: body });
        });
      });
    } catch (e) {
      fail('NETWORK');
      return;
    }
    req.on('error', () => fail('NETWORK'));
    req.setTimeout(FETCH_TIMEOUT_MS, () => {
      fail('TIMEOUT');
      try { req.abort(); } catch (e) { /* closed */ }
    });
    req.end();
  });
}

const defaultTimer = (fn, ms) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

/**
 * deps:
 * - login: login.js (access(force, rejected), hasLogin()).
 * - prefs: prefs.js (get()).
 * - notify: notify.js (show(event, style)).
 * - fetchDings(accessToken, hardwareId) -> { status, body } (tests: a fake Ring).
 * - hold(): a promise of a release function (keeps the service process up while polling).
 * - seenStore: { read(), write(obj) } (promises), where the already handled ids are kept across a
 *   restart ({ ids: [{ id, at }] }); optional.
 * - now(), setTimer(fn, ms) -> cancel (tests: fake time).
 * - log(event, fields).
 */
function createPoller(deps) {
  const login = deps.login;
  const prefs = deps.prefs;
  const notify = deps.notify;
  const fetch = deps.fetchDings || fetchDings;
  const hold = deps.hold || function () { return Promise.resolve(function () {}); };
  const now = deps.now || Date.now;
  const setTimer = deps.setTimer || defaultTimer;
  const log = deps.log || function () {};
  const intervalMs = deps.intervalMs || INTERVAL_MS;
  const seenStore = deps.seenStore || null;

  /** The page's subscriptions: token -> send(reply). */
  const watchers = new Map();
  let visible = false;
  /** Background polling (page hidden or closed) is allowed: see arm(). */
  let armed = false;
  let cur = null;
  let running = false;
  /** Bumped by every start and stop: a poll from an earlier run drops its answer. */
  let gen = 0;
  let cancelTimer = null;
  let releaseHold = null;
  /** Why the login stopped polling (LOGGED_OUT, NO_LOGIN, RELEASING), until a login is adopted. */
  let stopped = null;
  /** The access token dings/active refused (401): the next one is asked for with force. */
  let refused = null;
  let forcedLast = false;
  /** 401s in a row on a freshly refreshed token; at REFUSED_FRESH_MAX the poller waits 15 minutes. */
  let refusedFresh = 0;
  /** Why polling waits although wanted (RING_REFUSED), or null. */
  let paused = null;
  let hardwareId = null;
  const seen = [];
  /** The ids seen within the age window, with the TV time each was seen: what is saved. */
  let recent = [];
  /** The saved ids, read once per process before the first rows are handled. */
  let seenLoaded = null;
  /** One write at a time; while one runs, only the latest list waits (never a queue). */
  let seenWriting = false;
  let seenPending = null;
  /** Good polls in this process, and the longest gap between two in one run (diagnostics). */
  let polls = 0;
  let maxGapMs = 0;
  let gapFrom = null;
  const motionAt = {};
  let injected = [];
  let lastPollAt = null;
  let lastError = null;
  let lastEvent = null;
  /**
   * How the last notification went: { dingId, via: 'bar' | 'alert' | 'toast' | null, fellBack, error,
   * unanswered, at } (unanswered: its bar ran out with nobody pressing a button, Quick bubble).
   */
  let lastNotice = null;
  /** The saved prefs could not be read (cur is null meanwhile). */
  let prefsUnread = false;
  let cancelPrefsRetry = null;

  function pageVisible() {
    return watchers.size > 0 && visible;
  }

  function wanted() {
    if (stopped) return false;
    if (pageVisible()) return true;
    return armed && !!(cur && cur.enabled);
  }

  function begin() {
    if (running) return;
    running = true;
    gapFrom = null;
    const mine = ++gen;
    log('poll-start', { forPage: pageVisible() });
    Promise.resolve().then(() => hold()).then((release) => {
      if (gen === mine && running) releaseHold = release;
      else { try { release(); } catch (e) { /* gone */ } }
    }, () => {});
    tick(mine);
  }

  function end(why) {
    if (!running) return;
    running = false;
    gen++;
    if (cancelTimer) cancelTimer();
    cancelTimer = null;
    const r = releaseHold;
    releaseHold = null;
    if (r) { try { r(); } catch (e) { /* gone */ } }
    log('poll-stop', { why: why });
  }

  /**
   * The prefs, or null if they can't be read: then `cur` is null too (no notification, no background
   * polling: never the defaults), and, while armed, update() runs again in 15 s.
   */
  function readPrefs() {
    return Promise.resolve().then(() => prefs.get()).then((p) => {
      cur = p;
      prefsUnread = false;
      if (cancelPrefsRetry) { cancelPrefsRetry(); cancelPrefsRetry = null; }
      return p;
    }, (e) => {
      cur = null;
      if (!prefsUnread) log('poll-prefs-unread', { code: (e && e.code) || 'ERROR' });
      prefsUnread = true;
      if (armed && !stopped && !cancelPrefsRetry) {
        cancelPrefsRetry = setTimer(() => {
          cancelPrefsRetry = null;
          update();
        }, ERROR_BACKOFF_MS);
      }
      return null;
    });
  }

  /** Re-reads the prefs and starts or stops polling to match. A promise. */
  function update() {
    return readPrefs().then(() => {
      if (wanted()) begin();
      else end(stopped ? stopped : prefsUnread ? 'prefs-unread' : 'not-wanted');
    });
  }

  function schedule(mine, ms) {
    if (gen !== mine || !running) return;
    cancelTimer = setTimer(() => {
      cancelTimer = null;
      tick(mine);
    }, ms);
  }

  function stopFor(code) {
    stopped = code;
    // Nothing to poll with: stop re-reading the prefs too (loginBack's update() starts it again).
    if (cancelPrefsRetry) { cancelPrefsRetry(); cancelPrefsRetry = null; }
    lastError = code;
    end(code);
  }

  function access() {
    const force = !!refused;
    const rejected = refused;
    refused = null;
    forcedLast = force;
    const hw = hardwareId
      ? Promise.resolve(hardwareId)
      : Promise.resolve(login.hasLogin()).then((h) => {
        if (!h || !h.hasLogin || typeof h.hardwareId !== 'string') throw pollError('NO_LOGIN');
        hardwareId = h.hardwareId;
        return hardwareId;
      });
    return hw.then((id) => Promise.resolve(login.access(force, rejected || undefined)).then((a) => ({ token: a.accessToken, hardwareId: id })));
  }

  function tick(mine) {
    if (gen !== mine || !running) return;
    readPrefs()
      .then(() => loadSeen())
      .then(() => {
        if (!wanted()) { end(prefsUnread ? 'prefs-unread' : 'not-wanted'); return null; }
        return access().then((a) => Promise.resolve(fetch(a.token, a.hardwareId)).then((r) => ({ r: r || {}, token: a.token })));
      })
      .then((x) => {
        if (!x || gen !== mine) return;
        const r = x.r;
        if (r.status >= 200 && r.status < 300) {
          const at = now();
          if (gapFrom !== null) maxGapMs = Math.max(maxGapMs, at - gapFrom);
          gapFrom = at;
          polls++;
          lastPollAt = at;
          lastError = null;
          refusedFresh = 0;
          paused = null;
          const rows = (Array.isArray(r.body) ? r.body : []).concat(injected);
          injected = [];
          handle(rows);
          schedule(mine, intervalMs);
        } else if (r.status === 401) {
          // The access token was refused: ask for a fresh one (never this one again). If a forced one
          // is refused too, wait as for an error rather than refreshing every 4 s; fresh ones refused
          // twice in a row, wait 15 minutes before the next (one) fresh token.
          lastError = 'HTTP_401';
          refused = x.token;
          if (forcedLast) refusedFresh++;
          if (refusedFresh >= REFUSED_FRESH_MAX) {
            if (paused !== 'RING_REFUSED') log('poll-refused-pause', { minutes: Math.round(REFUSED_BACKOFF_MS / 60000) });
            paused = 'RING_REFUSED';
            schedule(mine, REFUSED_BACKOFF_MS);
          } else {
            schedule(mine, forcedLast ? ERROR_BACKOFF_MS : intervalMs);
          }
        } else if (r.status === 429) {
          lastError = 'RATE_LIMITED';
          log('poll-rate-limited', {});
          schedule(mine, RATE_LIMIT_BACKOFF_MS);
        } else {
          lastError = 'HTTP_' + r.status;
          log('poll-failed', { status: r.status });
          schedule(mine, ERROR_BACKOFF_MS);
        }
      }, (e) => {
        if (gen !== mine) return;
        const code = (e && e.code) || 'ERROR';
        if (STOP_CODES.indexOf(code) >= 0) {
          log('poll-login-gone', { code: code });
          stopFor(code);
          return;
        }
        lastError = code;
        log('poll-error', { code: code });
        schedule(mine, code === 'RATE_LIMITED' ? RATE_LIMIT_BACKOFF_MS : ERROR_BACKOFF_MS);
      });
  }

  /** The ids a previous process saved (within 120 s), once per process. Never blocks a poll for good. */
  function loadSeen() {
    if (!seenStore) return Promise.resolve();
    if (!seenLoaded) {
      seenLoaded = Promise.resolve()
        .then(() => seenStore.read())
        .then((v) => {
          const t = now();
          const ids = v && Array.isArray(v.ids) ? v.ids : [];
          ids.forEach((e) => {
            if (!e || typeof e.id !== 'string' || typeof e.at !== 'number') return;
            if (t - e.at > SEEN_KEEP_MS || e.at - t > SEEN_KEEP_MS) return; // stale (or a clock jump)
            if (seen.indexOf(e.id) >= 0) return;
            seen.push(e.id);
            recent.push({ id: e.id, at: e.at });
          });
          while (seen.length > REMEMBER) seen.shift();
          if (recent.length > REMEMBER) recent = recent.slice(recent.length - REMEMBER);
          if (recent.length) log('seen-loaded', { n: recent.length });
        }, (e) => {
          // A press may be shown twice rather than never: carry on with none.
          log('seen-unread', { cause: e && e.cause });
        });
    }
    return seenLoaded;
  }

  /**
   * Saves the ids seen within the last 120 s. One write at a time: while one runs (a slow or failing
   * DB8 can take ~40 s), a newer list replaces any still waiting, so only the latest is written
   * next. A failure is only logged.
   */
  function saveSeen() {
    if (!seenStore) return;
    const t = now();
    recent = recent.filter((e) => t - e.at <= SEEN_KEEP_MS);
    if (recent.length > REMEMBER) recent = recent.slice(recent.length - REMEMBER);
    seenPending = { ids: recent.map((e) => ({ id: e.id, at: e.at })) };
    if (!seenWriting) writeSeen();
  }

  function writeSeen() {
    const doc = seenPending;
    seenPending = null;
    if (!doc) { seenWriting = false; return; }
    seenWriting = true;
    Promise.resolve()
      .then(() => seenStore.write(doc))
      .then(null, (e) => { log('seen-not-saved', { cause: e && e.cause }); })
      .then(() => writeSeen());
  }

  /** Each new press, once: to the visible page, or a notification. */
  function handle(rows) {
    const t = now();
    let added = false;
    rows.forEach((d) => {
      if (!d || typeof d !== 'object' || KINDS.indexOf(d.kind) < 0) return;
      const id = String(d.id_str || d.id || '');
      if (!id || seen.indexOf(id) >= 0) return;
      seen.push(id);
      if (seen.length > REMEMBER) seen.shift();
      // Motion while motion alerts are off: ignored, and not saved (a busy camera must not cause writes).
      if (d.kind === 'motion' && !(cur && cur.motion)) return;
      // Age by Ring's own clock when it says (the TV's clock may be off), else the TV's.
      const created = Date.parse(d.created_at);
      const ringNow = typeof d.now === 'number' && isFinite(d.now) ? d.now * 1000 : t;
      const age = isFinite(created) ? Math.max(0, ringNow - created) : 0;
      if (age <= MAX_AGE_MS) {
        // Could still count after a restart: saved, so the next process skips it too.
        recent.push({ id: id, at: t });
        added = true;
      }
      if (age > MAX_AGE_MS) {
        log('event-too-old', { kind: d.kind, ageS: Math.round(age / 1000) });
        return;
      }
      const cameraId = Number(d.doorbot_id);
      if (d.kind === 'motion') {
        if (motionAt[cameraId] !== undefined && t - motionAt[cameraId] < MOTION_GAP_MS) return;
        motionAt[cameraId] = t;
      }
      const event = {
        dingId: id,
        cameraId: cameraId,
        cameraName: typeof d.doorbot_description === 'string' ? d.doorbot_description.slice(0, 120) : '',
        kind: d.kind,
        at: t - age,
      };
      deliver(event);
    });
    if (added) saveSeen();
  }

  function deliver(event) {
    lastEvent = event;
    if (pageVisible()) {
      log('event-to-page', { kind: event.kind, cameraId: event.cameraId });
      watchers.forEach((send) => {
        try { send({ returnValue: true, event: event }); } catch (e) { /* that page is gone */ }
      });
      return;
    }
    if (!cur) {
      // The user saw nothing: recorded as a failed notice, so opening Ring within 2 minutes shows it
      // (src/alerts/launch.ts).
      lastNotice = { dingId: event.dingId, via: null, fellBack: null, error: 'PREFS_UNREAD', unanswered: false, at: now() };
      log('event-not-notified', { kind: event.kind, why: 'prefs-unread' });
      return;
    }
    if (!cur.enabled) return;
    const style = cur.style;
    // What became of the press after its bar (notify.js afterBar): a stays alert, or `unanswered`.
    const later = (r) => {
      if (!lastNotice || lastNotice.dingId !== event.dingId) return; // a newer press has its own
      lastNotice = noticeOf(event, r);
      log('notified-after-bar', { kind: event.kind, via: lastNotice.via, unanswered: lastNotice.unanswered, error: lastNotice.error });
    };
    Promise.resolve()
      .then(() => notify.show(event, style, later))
      .then((r) => {
        lastNotice = noticeOf(event, r);
        log('notified', { kind: event.kind, cameraId: event.cameraId, via: r && r.via, fellBack: r && r.fellBack });
      }, (e) => {
        const code = (e && e.code) || 'ERROR';
        lastNotice = { dingId: event.dingId, via: null, fellBack: null, error: code, unanswered: false, at: now() };
        if (code === 'SCREEN_OFF') log('event-not-notified', { kind: event.kind, why: 'screen-off' });
        else log('notify-failed', { kind: event.kind, code: code });
      });
  }

  /** lastNotice for a notifier's result. */
  function noticeOf(event, r) {
    return {
      dingId: event.dingId,
      via: (r && r.via) || null,
      fellBack: (r && r.fellBack) || null,
      error: (r && typeof r.error === 'string' && r.error) || null,
      unanswered: !!(r && r.unanswered === true),
      at: now(),
    };
  }

  /** The page subscribed (`watch`); `send(reply)` reaches it. */
  function addWatcher(token, send, isVisible) {
    watchers.set(token, send);
    armed = true;
    if (typeof isVisible === 'boolean') visible = isVisible;
    return update();
  }

  /** That subscription ended (the page closed, or cancelled it). */
  function removeWatcher(token) {
    watchers.delete(token);
    if (!watchers.size) visible = false;
    return update();
  }

  /** The page was shown or hidden. */
  function setVisible(v) {
    visible = v === true;
    return update();
  }

  /** A login was adopted: poll again if wanted. */
  function loginBack() {
    stopped = null;
    hardwareId = null;
    refused = null;
    refusedFresh = 0;
    paused = null;
    return update();
  }

  /** The login was forgotten (logout, refused by Ring, handed over): stop. */
  function loginGone(reason) {
    hardwareId = null;
    stopFor(reason === 'refused' ? 'LOGGED_OUT' : 'NO_LOGIN');
  }

  /** Allows background polling (with `enabled`) without a page having subscribed. */
  function arm() {
    armed = true;
    return update();
  }

  /**
   * Dev and on-TV checks: rows added to the next dings/active answer (simulated presses), at most
   * INJECT_MAX waiting at once. Returns how many were taken.
   */
  function inject(rows) {
    const room = Math.max(0, INJECT_MAX - injected.length);
    const taken = (rows || []).slice(0, room);
    injected = injected.concat(taken);
    return taken.length;
  }

  /**
   * listening: polling is running and would carry on with Ring closed (armed, alerts on, not stopped
   * by the login). Polling only for the visible page with alerts off is not listening.
   */
  function status() {
    return {
      listening: running && !stopped && !paused && armed && !!(cur && cur.enabled),
      paused: paused,
      polls: polls,
      maxGapMs: maxGapMs,
      lastPollAt: lastPollAt,
      lastError: lastError,
      lastEvent: lastEvent,
      lastNotice: lastNotice,
    };
  }

  return {
    addWatcher: addWatcher,
    removeWatcher: removeWatcher,
    setVisible: setVisible,
    pageVisible: pageVisible,
    update: update,
    loginBack: loginBack,
    loginGone: loginGone,
    arm: arm,
    inject: inject,
    status: status,
  };
}

module.exports = {
  createPoller: createPoller,
  fetchDings: fetchDings,
  INTERVAL_MS: INTERVAL_MS,
  ERROR_BACKOFF_MS: ERROR_BACKOFF_MS,
  RATE_LIMIT_BACKOFF_MS: RATE_LIMIT_BACKOFF_MS,
  REFUSED_FRESH_MAX: REFUSED_FRESH_MAX,
  REFUSED_BACKOFF_MS: REFUSED_BACKOFF_MS,
  INJECT_MAX: INJECT_MAX,
  REMEMBER: REMEMBER,
  SEEN_KEEP_MS: SEEN_KEEP_MS,
  MOTION_GAP_MS: MOTION_GAP_MS,
  MAX_AGE_MS: MAX_AGE_MS,
};
