/* Ring for LG TV, alerts service: whether the TV's screen is on (final review I4). Plain CommonJS,
 * ES2017 only.
 *
 * The service keeps running through Quick Start+ standby (spike C), and keeps polling then, so a
 * press is remembered and never shown late at power-on. But nothing is put on a screen that is off:
 * no notification and no doorbell bar launch while the TV says it is not on.
 *
 * The TV's own answer: luna://com.webos.service.tvpower/power/getPowerState -> { state, processing? }.
 * On: state 'Active' (or 'Screen Saver': the panel is lit) with no power-off, standby or suspend in
 * progress. Anything else ('Active Standby', 'Screen Off', 'Suspend', ...) is off.
 *
 * If the TV refuses the call (or doesn't answer), the screen counts as on, exactly as before this
 * check existed, and status() says so (readable false, with the error code) for the on-TV check.
 */
'use strict';

const POWER_URI = 'luna://com.webos.service.tvpower/power/getPowerState';
/** A press waits at most this long for the answer (then the screen counts as on). */
const POWER_MS = 1500;
const ON_STATES = ['Active', 'Screen Saver'];
/** A `processing` naming one of these means the screen is going off. */
const GOING_OFF = /off|standby|suspend|shutdown|reboot/i;

/** Whether an answer of getPowerState means the screen is on: true, false, or null (not an answer). */
function isOn(r) {
  if (!r || typeof r.state !== 'string') return null;
  if (ON_STATES.indexOf(r.state) < 0) return false;
  if (typeof r.processing === 'string' && r.processing && GOING_OFF.test(r.processing)) return false;
  return true;
}

/**
 * deps:
 * - call(uri, params): a Luna call as this service (rejects { errorCode }).
 * - now(), log(event, fields), timeoutMs (tests).
 */
function createPower(deps) {
  const call = deps.call;
  const now = deps.now || Date.now;
  const log = deps.log || function () {};
  const timeoutMs = deps.timeoutMs || POWER_MS;
  /** The last answer: { readable, on, state, processing, error, at }. */
  let last = null;
  let lastLogged = null;

  function note(v) {
    last = v;
    const key = String(v.readable) + '/' + String(v.on) + '/' + String(v.state) + '/' + String(v.error);
    if (key !== lastLogged) {
      lastLogged = key;
      log('power-state', { readable: v.readable, on: v.on, state: v.state, processing: v.processing, error: v.error });
    }
  }

  /** A promise of false while the TV says its screen is off; true when it is on or can't be told. */
  function screenOn() {
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        note(v);
        resolve(v.on !== false);
      };
      const timer = setTimeout(() => finish({ readable: null, on: null, state: null, processing: null, error: 'TIMEOUT', at: now() }), timeoutMs);
      Promise.resolve()
        .then(() => call(POWER_URI, {}))
        .then((r) => {
          const on = isOn(r);
          finish({
            readable: on !== null,
            on: on,
            state: r && typeof r.state === 'string' ? r.state.slice(0, 40) : null,
            processing: r && typeof r.processing === 'string' ? r.processing.slice(0, 40) : null,
            error: on === null ? 'NO_STATE' : null,
            at: now(),
          });
        }, (e) => {
          const code = e && e.errorCode !== undefined ? String(e.errorCode).slice(0, 24) : 'ERROR';
          finish({ readable: false, on: null, state: null, processing: null, error: code, at: now() });
        });
    });
  }

  /** The last answer (status): readable false with an error code if the TV refused the call. */
  function status() {
    return last ? Object.assign({}, last) : { readable: null, on: null, state: null, processing: null, error: null, at: null };
  }

  return { screenOn: screenOn, status: status };
}

module.exports = { createPower: createPower, isOn: isOn, POWER_URI: POWER_URI, POWER_MS: POWER_MS };
