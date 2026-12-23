/* Ring for LG TV, alerts service: how long the service process lives. Plain CommonJS, ES2017 only.
 *
 * The mechanisms are exactly the ones spike B and C proved on the TVs
 * (docs/superpowers/notes/2026-10-25-alert-spikes.md):
 *
 * Kept up (B): webos-service exits the process 5 s after its last open activity. One activity made
 *   with service.activityManager.create(name, cb), never completed while it is wanted, holds it up
 *   (webOS 23: a library-internal hold; webOS 5: a real Activity Manager activity). It ran 20.7 min
 *   (lgtv) and 590.9 min (lgtv2) with no gap. This service holds exactly one such activity, for as
 *   long as any reason for it is open:
 *   - 'poll': the poller is polling (for the visible page, or in the background with alerts on and a
 *     login held);
 *   - 'page:<token>': a page is subscribed to `watch`, even with nothing to poll (alerts off or
 *     logged out, Ring in the background): without it the service would exit, the page would
 *     subscribe again 2 s later and the service would start again, over and over (Task 3 review M6).
 *   With no reason open the activity is completed and the service exits by itself. A create that
 *   fails (or never answers in 10 s) is tried again with backoff (1 s doubling to 60 s), for up to
 *   one schedule slot (5 min).
 *
 * Started again (C): a persistent Activity Manager activity on a smart 5-minute schedule whose
 *   callback is this service's `bootstart`. The Activity Manager calls it as this service, and the
 *   bus starts the service for it when it is down: on lgtv it came back 4 min 8 s after the process
 *   ended, ~66 s after a cold boot, and ran straight through standby. Each callback re-arms it with
 *   complete { restart: true }. A 'background' activity never ran its callback and a precise '1m'
 *   schedule fired only once, so it is 'foreground' + interval '5m', exactly as proved.
 *   - It is registered (create, replace: true, so never a second copy) once per process, and only
 *     while background alerts are wanted: alerts on and a login held.
 *   - Log out, Ring refusing the login, a hand-over (frozen or finished), or alerts switched off
 *     cancel it. A failed registration is tried again on the next check and every 5 minutes.
 *   - A callback that finds nothing wanted completes it without restart (and cancels it): the
 *     service does nothing more and exits, and the schedule does not fire again.
 *   - Not knowing (DB8 can't be read) changes nothing.
 *   The service can't read its activities back (getDetails, list: denied for a dev-mode service).
 *
 * On start (by the page, by the schedule, or by any call): a held login arms the poller, so polling
 * resumes with Ring closed, without the page.
 */
'use strict';

const SERVICE_ID = 'com.family.ringtv.alerts';
const BOOT_NAME = SERVICE_ID + '.boot';
const AM = 'luna://com.webos.service.activitymanager/';
const KEEP_NAME = 'ringtv-alerts-keep';
const BOOT_INTERVAL = '5m';
/** The schedule's slot: how long a keep-alive is retried, and how often a failed registration is. */
const SLOT_MS = 5 * 60 * 1000;
const KEEP_RETRY_MS = 1000;
const KEEP_RETRY_MAX_MS = 60000;
const KEEP_RETRY_LIMIT_MS = SLOT_MS;
const KEEP_CREATE_TIMEOUT_MS = 10000;
const REGISTER_RETRY_MS = SLOT_MS;

const defaultTimer = (fn, ms) => {
  const t = setTimeout(fn, ms);
  return () => clearTimeout(t);
};

/** The persistent schedule spike C proved (lgtv, webOS 23). */
function bootSpec() {
  return {
    activity: {
      name: BOOT_NAME,
      description: 'Ring for LG TV: keep doorbell alerts running after the TV restarts',
      // 'background' activities never ran their callback on webOS 23; 'foreground' ones do.
      type: { foreground: true, persist: true, explicit: true },
      // A smart interval (fired every 5 min); a precise '1m' fired once only.
      schedule: { interval: BOOT_INTERVAL },
      callback: { method: 'luna://' + SERVICE_ID + '/bootstart', params: { via: 'schedule' } },
    },
    start: true,
    replace: true,
  };
}

/**
 * deps:
 * - am: webos-service's activityManager ({ create(name, cb), complete(activity, options, cb) }).
 * - call(uri, params): one Luna call, a promise of the answer's payload (rejects { errorCode }).
 * - login: login.js (hasLogin()).
 * - prefs: prefs.js (get()).
 * - poller: poller.js (arm()).
 * - now(), setTimer(fn, ms) -> cancel (tests: fake time), log(event, fields).
 */
function createLifetime(deps) {
  const am = deps.am || null;
  const call = deps.call;
  const login = deps.login;
  const prefs = deps.prefs;
  const poller = deps.poller;
  const now = deps.now || Date.now;
  const log = deps.log || function () {};
  const setTimer = deps.setTimer || defaultTimer;

  /* ---------- kept up: one activity while any reason is open ---------- */
  const reasons = new Map(); // key -> label
  let keepSeq = 0;
  let keepAct = null;
  let creating = false;
  let heldSince = null;
  /** A failed create is tried again with backoff (1 s, 2 s, 4 s ... 60 s), up to the next slot. */
  let keepFailures = 0;
  let keepFirstFailAt = null;
  let cancelKeepRetry = null;

  function completeQuietly(a) {
    try { am.complete(a, {}, () => {}); } catch (e) { /* already gone */ }
  }

  function keepFailed(why) {
    log('keep-failed', { why: why });
    if (!reasons.size) return;
    const t = now();
    if (keepFirstFailAt === null) keepFirstFailAt = t;
    if (t - keepFirstFailAt >= KEEP_RETRY_LIMIT_MS) {
      // The process will exit; the next schedule slot starts it again and it tries afresh.
      log('keep-gave-up', { tries: keepFailures + 1 });
      keepFailures = 0;
      keepFirstFailAt = null;
      return;
    }
    const delay = Math.min(KEEP_RETRY_MS * Math.pow(2, keepFailures), KEEP_RETRY_MAX_MS);
    keepFailures++;
    cancelKeepRetry = setTimer(() => {
      cancelKeepRetry = null;
      reconcile();
    }, delay);
  }

  function create() {
    if (!am || typeof am.create !== 'function') return;
    creating = true;
    const name = KEEP_NAME + '-' + ++keepSeq;
    let answered = false;
    // An answer that never comes counts as a failure (a late one is still taken, or let go).
    const cancelTimeout = setTimer(() => {
      if (answered) return;
      answered = true;
      creating = false;
      keepFailed('no answer');
    }, KEEP_CREATE_TIMEOUT_MS);
    try {
      am.create(name, (a) => {
        const late = answered;
        answered = true;
        if (!late) {
          cancelTimeout();
          creating = false;
        }
        if (!a) {
          if (!late) keepFailed('no activity');
          return;
        }
        if (keepAct || !reasons.size) {
          completeQuietly(a); // one is held already, or nothing needs it any more
          return;
        }
        if (cancelKeepRetry) { cancelKeepRetry(); cancelKeepRetry = null; }
        keepAct = a;
        heldSince = now();
        keepFailures = 0;
        keepFirstFailAt = null;
        log('keep-held', { reasons: Array.from(reasons.values()) });
      });
    } catch (e) {
      answered = true;
      cancelTimeout();
      creating = false;
      keepFailed('create threw');
    }
  }

  function reconcile() {
    if (reasons.size && !keepAct && !creating && !cancelKeepRetry) {
      create();
    } else if (!reasons.size) {
      if (cancelKeepRetry) { cancelKeepRetry(); cancelKeepRetry = null; }
      keepFailures = 0;
      keepFirstFailAt = null;
      if (keepAct) {
        const a = keepAct;
        keepAct = null;
        heldSince = null;
        completeQuietly(a);
        log('keep-released', {});
      }
    }
  }

  /** Opens (on) or closes a named reason to stay up. */
  function keep(key, on, label) {
    if (on) {
      if (reasons.has(key)) return;
      reasons.set(key, label || key);
    } else {
      if (!reasons.delete(key)) return;
    }
    reconcile();
  }

  let holdSeq = 0;
  /** The poller's hold(): a promise of a release function; one activity in all, however many holds. */
  function hold(label) {
    const key = (label || 'hold') + '#' + ++holdSeq;
    keep(key, true, label || 'hold');
    let done = false;
    return Promise.resolve(() => {
      if (done) return;
      done = true;
      keep(key, false);
    });
  }

  function held() {
    return !!keepAct;
  }

  /* ---------- started again: the 5-minute schedule ---------- */
  /** null (not known in this process), 'registering', 'registered', 'cancelled'. */
  let schedule = null;
  /** The last create/cancel the Activity Manager refused: { op, code, at } (diagnostics). */
  let scheduleError = null;

  let cancelRegisterRetry = null;

  function register() {
    if (schedule === 'registered' || schedule === 'registering') return Promise.resolve();
    schedule = 'registering';
    return Promise.resolve().then(() => call(AM + 'create', bootSpec())).then((r) => {
      schedule = 'registered';
      scheduleError = null;
      log('boot-registered', { activityId: r && r.activityId });
    }, (e) => {
      schedule = null;
      scheduleError = { op: 'create', code: e && e.errorCode !== undefined ? e.errorCode : null, at: now() };
      log('boot-register-failed', { code: e && e.errorCode });
      // Tried again on the next sync, and on a timer: a process polling alone may see no other event.
      if (!cancelRegisterRetry) {
        cancelRegisterRetry = setTimer(() => {
          cancelRegisterRetry = null;
          sync('register-retry').then(null, () => {});
        }, REGISTER_RETRY_MS);
      }
    });
  }

  function cancel(why) {
    if (cancelRegisterRetry) { cancelRegisterRetry(); cancelRegisterRetry = null; }
    if (schedule === 'cancelled') return Promise.resolve();
    schedule = 'cancelled';
    return Promise.resolve().then(() => call(AM + 'cancel', { activityName: BOOT_NAME })).then(() => {
      log('boot-cancelled', { why: why });
    }, (e) => {
      // Usually: there was none. A schedule that fires anyway finds nothing to do and ends itself.
      scheduleError = { op: 'cancel', code: e && e.errorCode !== undefined ? e.errorCode : null, at: now() };
      log('boot-cancel-failed', { why: why, code: e && e.errorCode });
    });
  }

  /**
   * Whether alerts should run with Ring closed: true (a login held and alerts on), false (no login,
   * alerts off, or the login frozen for a hand-over), or null (not known: DB8 can't be read).
   * A frozen login is false, not null: the freeze is saved and can last (the PC may never finish),
   * and re-arming every slot would start the service every 5 minutes for nothing. Both ways out
   * arrive as calls here: confirmRelease forgets the login, cancelRelease resyncs and registers.
   */
  function wanted() {
    return Promise.resolve()
      .then(() => login.hasLogin())
      .then((h) => {
        if (!h || !h.hasLogin) return false;
        if (h.releasing) return false;
        return Promise.resolve().then(() => prefs.get()).then((p) => !!(p && p.enabled), () => null);
      }, () => null);
  }

  let lastWanted = null;
  /** Brings the poller's arming and the schedule in line with what is wanted. One at a time. */
  function syncOnce(why) {
    return wanted().then((w) => {
      lastWanted = w;
      if (w === true) {
        return Promise.resolve()
          .then(() => poller.arm())
          .then(null, () => {})
          .then(() => register());
      }
      if (w === false) return cancel(why);
      return undefined;
    }).then(() => lastWanted);
  }

  let chain = Promise.resolve();
  function sync(why) {
    const p = chain.then(() => syncOnce(why || 'sync'));
    chain = p.then(null, () => {});
    return p;
  }

  let started = null;
  const startedAt = now();
  let bootstarts = 0;
  let lastBootstartAt = null;

  /** At service start: a held login arms the poller (polling resumes with Ring closed). */
  function start() {
    if (!started) {
      started = sync('start').then((w) => {
        log('lifetime-start', { wanted: w });
        return w;
      });
    }
    return started;
  }

  /**
   * The schedule's callback (the Activity Manager calls it as this service; the bus started the
   * service for it if it was down). `activity`: the message's activity (webos-service), or null.
   * Resolves { wanted } once the activity is re-armed (wanted, or not known) or ended (not wanted).
   */
  function bootstart(activity) {
    bootstarts++;
    lastBootstartAt = now();
    // The schedule exists (it just fired): this process must not create it again over itself.
    if (activity && schedule === null) schedule = 'registered';
    return start().then(() => sync('bootstart')).then((w) => {
      log('bootstart', { wanted: w, activityId: activity && activity.activityId });
      if (activity && am && typeof am.complete === 'function') {
        if (w === false) {
          // Nothing to do: end it (no restart), so the schedule stops firing; the service exits.
          try { am.complete(activity, {}, () => {}); } catch (e) { /* gone */ }
          schedule = 'cancelled';
        } else if (schedule !== 'cancelled') {
          // Re-arm for the next slot. This also marks it completed, so webos-service does not
          // complete it a second time (without restart) when bootstart answers.
          try { am.complete(activity, { restart: true }, () => {}); } catch (e) { /* gone */ }
          schedule = 'registered';
        }
      }
      return { wanted: w };
    });
  }

  function status() {
    return {
      startedAt: startedAt,
      held: held(),
      heldSince: heldSince,
      reasons: Array.from(reasons.values()),
      schedule: schedule,
      scheduleError: scheduleError,
      wanted: lastWanted,
      bootstarts: bootstarts,
      lastBootstartAt: lastBootstartAt,
    };
  }

  return { start: start, sync: sync, bootstart: bootstart, keep: keep, hold: hold, held: held, status: status };
}

module.exports = { createLifetime: createLifetime, bootSpec: bootSpec, BOOT_NAME: BOOT_NAME, KEEP_NAME: KEEP_NAME };
