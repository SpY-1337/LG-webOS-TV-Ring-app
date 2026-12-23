/* Ring for LG TV, alerts service: the user's Doorbell alerts settings. Plain CommonJS, ES2017 only.
 *
 *   { enabled: boolean, motion: boolean, style: 'stay' | 'bubble' }
 *   defaults { enabled: true, motion: false, style: 'stay' } (spec "Settings")
 *
 * Kept in this service's DB8 kind (store.js, record 'prefs'). Log out does not clear them: they are
 * the TV's settings, not part of the login.
 */
'use strict';

const DEFAULTS = { enabled: true, motion: false, style: 'stay' };
const STYLES = ['stay', 'bubble'];

function prefsError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/** A full, valid prefs object from a saved one (anything unknown or of the wrong type: the default). */
function normalise(v) {
  const o = v && typeof v === 'object' ? v : {};
  return {
    enabled: typeof o.enabled === 'boolean' ? o.enabled : DEFAULTS.enabled,
    motion: typeof o.motion === 'boolean' ? o.motion : DEFAULTS.motion,
    style: STYLES.indexOf(o.style) >= 0 ? o.style : DEFAULTS.style,
  };
}

/**
 * deps: { store (read/write, may return promises), log? }
 * get() -> a promise of the prefs (the defaults until something is saved). If the store can't be
 *          read it rejects with PREFS_UNREAD (and `cause`), never the defaults: the defaults could
 *          switch back on alerts the user turned off. Nothing is kept, so the next get() reads again.
 * set(partial) -> a promise of the saved prefs; BAD_PREFS for a wrong value, PREFS_UNREAD if the
 *          saved prefs can't be read first (nothing is written then, so no saved field is lost),
 *          STORE_FAILED if the store refuses the write (nothing changes then);
 * current() -> the prefs read so far, or null before a successful read.
 */
function createPrefs(deps) {
  const store = deps.store;
  const log = deps.log || function () {};
  let cur = null;
  let loading = null;

  function get() {
    if (cur) return Promise.resolve(Object.assign({}, cur));
    if (!loading) {
      loading = Promise.resolve()
        .then(() => store.read())
        .then((v) => {
          loading = null;
          cur = normalise(v);
          return Object.assign({}, cur);
        }, (e) => {
          loading = null;
          log('prefs-read-failed', { cause: e && e.cause });
          // Not kept: the next get() reads again.
          const err = prefsError('PREFS_UNREAD', 'could not read the settings');
          if (e && typeof e.cause === 'string') err.cause = e.cause;
          throw err;
        });
    }
    return loading;
  }

  function set(partial) {
    const p = partial && typeof partial === 'object' ? partial : {};
    if (p.enabled !== undefined && typeof p.enabled !== 'boolean') return Promise.reject(prefsError('BAD_PREFS', 'enabled must be true or false'));
    if (p.motion !== undefined && typeof p.motion !== 'boolean') return Promise.reject(prefsError('BAD_PREFS', 'motion must be true or false'));
    if (p.style !== undefined && STYLES.indexOf(p.style) < 0) return Promise.reject(prefsError('BAD_PREFS', 'style must be stay or bubble'));
    return get().then((was) => {
      const next = normalise(Object.assign({}, was, p));
      return Promise.resolve()
        .then(() => store.write(next))
        .then(() => {
          cur = next;
          log('prefs-set', next);
          return Object.assign({}, next);
        }, (e) => {
          log('prefs-not-saved', { cause: e && e.cause });
          const err = prefsError('STORE_FAILED', 'could not save the settings');
          if (e && typeof e.cause === 'string') err.cause = e.cause;
          throw err;
        });
    });
  }

  function current() {
    return cur ? Object.assign({}, cur) : null;
  }

  return { get: get, set: set, current: current };
}

module.exports = { createPrefs: createPrefs, DEFAULTS: DEFAULTS, normalise: normalise };
