/* Ring for LG TV, alerts service: the TV notification for a doorbell press (or motion) with Ring
 * closed. Plain CommonJS, ES2017 only.
 *
 * The mechanisms are the ones spike A proved on both TVs (docs/superpowers/notes/2026-10-25-alert-spikes.md):
 * - 'stay' ("Stays until I press a button"): an SSAP createAlert with View / Dismiss, from a session
 *   this service opens to its own TV (ws://127.0.0.1:3000). A direct Luna createAlert is refused
 *   (Permission Denied) for a developer-mode app. The session needs a client key from a one-time
 *   on-screen pairing prompt (pair()); the key is kept in DB8 like the login (store.js, record
 *   'ssap'): it survives restarts, is never logged, and Log out clears it.
 *   View launches com.family.ringtv with { alert: { cameraId, cameraName, kind, at } }. Dismiss is
 *   a plain button: SSAP refuses any callback to our own service.
 * - 'bubble' ("Quick bubble"): a direct Luna createToast, text only. The owner ruled that a bubble
 *   can't be pressed (OK goes to the app underneath and it is gone in seconds), so it has no onclick.
 *
 * show(event, style) is the one way a press goes out with Ring closed. Where this TV can show it, the
 * doorbell bar over other apps (barRoute.js, `deps.bar`) comes first; a press the bar doesn't take
 * (not ready within 2 s, an early close, no login, ...) gets the notification instead, exactly once.
 * A press is never dropped for want of pairing: 'stay' that can't be shown (not paired, the TV
 * refused, SSAP down) falls back to the bubble.
 *
 * The style with the bar (final review I2, controller ruling): on a TV that shows the bar, the style
 * is what shows when the bar can't. After a bar that ran out its 30 s with nobody pressing Watch or
 * Back, "stays" leaves a stays alert for that press, so it isn't missed; "Quick bubble" adds nothing
 * (the press then counts like a bubble for opening Ring within 2 minutes: `unanswered`).
 *
 * Nothing goes on a screen that is off (`deps.screenOn`, power.js): show() rejects SCREEN_OFF.
 */
'use strict';

const APP_ID = 'com.family.ringtv';
const LAUNCH_URI = 'luna://com.webos.applicationManager/launch';
const TOAST_URI = 'luna://com.webos.notification/createToast';
const SSAP_HOST = '127.0.0.1';
const SSAP_PORT = 3000;
/** The only permission asked for: it alone was enough for createAlert (spike A, lgtv). */
const SSAP_PERMISSIONS = ['WRITE_NOTIFICATION_TOAST'];
/**
 * How long a notification's SSAP session may take, connect and register together (no prompt: it is
 * quick). A hung port reaches the bubble within about 5 s of the press, even after the bar's 2 s
 * (final review M9).
 */
const SESSION_MS = 2500;
/** How long createAlert may take to answer on a registered session. */
const REQUEST_MS = 2500;
/** How long the pairing prompt waits for someone to press a button on it. */
const PAIR_MS = 60000;
const KEY_RE = /^[\x21-\x7e]{8,512}$/;

function notifyError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/** `Someone's at the {cameraName}` / `Motion at the {cameraName}`; the name falls back to `door`. */
function messageFor(event) {
  const raw = event && typeof event.cameraName === 'string' ? event.cameraName.trim() : '';
  const name = raw || 'door';
  return event && event.kind === 'motion' ? 'Motion at the ' + name : 'Someone\'s at the ' + name;
}

/** What View hands the app: { alert: { cameraId, cameraName, kind, at } } (Task 4 reads it). */
function launchParams(event) {
  return {
    alert: {
      cameraId: Number(event.cameraId),
      cameraName: typeof event.cameraName === 'string' ? event.cameraName : '',
      kind: event.kind === 'motion' ? 'motion' : 'ding',
      at: Number(event.at),
    },
  };
}

function alertPayload(event) {
  return {
    message: messageFor(event),
    buttons: [
      { label: 'View', focus: true, onClick: LAUNCH_URI, params: { id: APP_ID, params: launchParams(event) } },
      { label: 'Dismiss' },
    ],
  };
}

function toastPayload(event) {
  return { sourceId: APP_ID, message: messageFor(event), noaction: true };
}

function manifest() {
  return {
    manifestVersion: 1,
    appVersion: '1.0',
    localizedAppNames: { '': 'Ring' },
    localizedVendorNames: { '': 'Ring for LG TV' },
    permissions: SSAP_PERMISSIONS,
  };
}

/**
 * deps:
 * - call(uri, params): a promise of the Luna answer's payload (rejects { errorCode } on failure).
 * - connect(host, port, onMessage, onClose, timeoutMs): ssap.js connect.
 * - keyStore: store.js record 'ssap' (read / write / remove, promises).
 * - log(event, fields): never given the client key.
 * - screenOn(): a promise of false while the TV's screen is off (power.js); optional.
 * - sessionMs, requestMs, pairMs, closeAfterMs: tests shorten them.
 */
function createNotifier(deps) {
  const call = deps.call;
  const connect = deps.connect;
  const keyStore = deps.keyStore;
  const log = deps.log || function () {};
  const sessionMs = deps.sessionMs || SESSION_MS;
  const requestMs = deps.requestMs || REQUEST_MS;
  const screenOn = deps.screenOn || function () { return Promise.resolve(true); };
  const pairMs = deps.pairMs || PAIR_MS;
  const closeAfterMs = deps.closeAfterMs === undefined ? 1000 : deps.closeAfterMs;
  /** barRoute.js (wanted, show), or null: notifications only. */
  const bar = deps.bar || null;
  /** undefined: not read yet; null: not paired; else the client key. */
  let key;
  let pairing = null;

  function readKey() {
    if (key !== undefined) return Promise.resolve(key);
    return Promise.resolve().then(() => keyStore.read()).then((v) => {
      key = v && typeof v.key === 'string' && KEY_RE.test(v.key) ? v.key : null;
      return key;
    });
  }

  function saveKey(k) {
    if (k === key) return Promise.resolve();
    return Promise.resolve().then(() => keyStore.write({ key: k, savedAt: new Date().toISOString() })).then(() => {
      key = k;
      log('ssap-key-saved', {});
    });
  }

  /**
   * A registered SSAP session: { request(uri, payload) -> promise of the reply, close() }.
   * allowPrompt false: if the TV would show its pairing prompt (no key, or one it no longer knows),
   * the session is closed at once and this rejects PAIRING_NEEDED, so no prompt pops up over what
   * someone is watching when the doorbell rings.
   */
  function session(withKey, allowPrompt, limitMs) {
    return new Promise((resolve, reject) => {
      const pending = {};
      let seq = 0;
      let done = false;
      let sock = null;
      const finish = (err, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) {
          if (sock) sock.close();
          reject(err);
        } else resolve(value);
      };
      const timer = setTimeout(() => finish(notifyError(allowPrompt ? 'PAIRING_TIMEOUT' : 'SSAP_TIMEOUT', allowPrompt ? 'nobody answered the pairing prompt' : 'the TV did not register this service in time')), limitMs);
      const api = {
        request(uri, payload) {
          return new Promise((res, rej) => {
            const id = 'r' + (++seq);
            const t = setTimeout(() => { delete pending[id]; rej(notifyError('SSAP_TIMEOUT', 'the TV did not answer')); }, requestMs);
            pending[id] = (msg) => { clearTimeout(t); res(msg); };
            try { sock.send({ id: id, type: 'request', uri: uri, payload: payload }); } catch (e) { clearTimeout(t); delete pending[id]; rej(notifyError('SSAP_UNAVAILABLE', 'the SSAP session closed')); }
          });
        },
        close() { if (sock) sock.close(); },
      };
      connect(SSAP_HOST, SSAP_PORT, (msg) => {
        if (msg.id === 'register') {
          if (msg.type === 'registered') {
            const k = msg.payload && msg.payload['client-key'];
            if (typeof k === 'string' && KEY_RE.test(k)) api.clientKey = k;
            finish(null, api);
          } else if (msg.type === 'error') {
            const text = String(msg.error || '');
            finish(/403|reject/i.test(text) ? notifyError('PAIRING_REJECTED', 'the pairing prompt was declined') : notifyError('SSAP_REFUSED', 'the TV refused to register this service'));
          } else if (msg.type === 'response' && msg.payload && msg.payload.pairingType === 'PROMPT' && !allowPrompt) {
            // The TV is about to ask on screen: not now. Closing the session takes the prompt away.
            finish(notifyError('PAIRING_NEEDED', 'this TV has not allowed the alerts yet'));
          }
          return;
        }
        const f = pending[msg.id];
        if (f) { delete pending[msg.id]; f(msg); }
      }, () => {
        finish(notifyError('SSAP_UNAVAILABLE', 'the SSAP session closed'));
      }, sessionMs).then((s) => {
        sock = s;
        if (done) { s.close(); return; }
        const payload = { pairingType: 'PROMPT', forcePairing: false, manifest: manifest() };
        if (withKey) payload['client-key'] = withKey;
        s.send({ id: 'register', type: 'register', payload: payload });
      }, (e) => finish(e && e.code ? e : notifyError('SSAP_UNAVAILABLE', 'could not reach the TV\'s local SSAP port')));
    });
  }

  /**
   * The one-time pairing (setup): the TV shows its prompt; someone accepts it with the remote (on
   * webOS 5 the prompt's default button is Decline). Resolves { paired: true, already } once the key
   * is saved; rejects PAIRING_REJECTED, PAIRING_TIMEOUT, SSAP_UNAVAILABLE or STORE_FAILED.
   */
  function pair() {
    if (pairing) return pairing;
    const p = readKey().then(null, () => null).then((k) => session(k, true, pairMs).then((s) => {
      s.close();
      const got = s.clientKey || k;
      if (!got) throw notifyError('SSAP_REFUSED', 'the TV gave no client key');
      return saveKey(got).then(() => {
        log('ssap-paired', { already: !!k && got === k });
        return { paired: true, already: !!k && got === k };
      }, (e) => {
        const err = notifyError('STORE_FAILED', 'could not save the pairing');
        if (e && typeof e.cause === 'string') err.cause = e.cause;
        throw err;
      });
    }));
    pairing = p;
    const clear = () => { if (pairing === p) pairing = null; };
    p.then(clear, (e) => { clear(); log('ssap-pair-failed', { code: e && e.code }); });
    return p;
  }

  /** Whether 'stay' needs the pairing prompt accepted first (no key saved). */
  function pairingNeeded() {
    return readKey().then((k) => !k, () => true);
  }

  /** Forgets the key (Log out). */
  function forget() {
    return Promise.resolve().then(() => keyStore.remove()).then(() => { key = null; log('ssap-key-removed', {}); });
  }

  function stay(event) {
    return readKey().then((k) => {
      if (!k) throw notifyError('PAIRING_NEEDED', 'this TV has not allowed the alerts yet');
      return session(k, false, sessionMs).then((s) => {
        const p = s.clientKey && s.clientKey !== k ? saveKey(s.clientKey).then(null, () => {}) : Promise.resolve();
        return p.then(() => s.request('ssap://system.notifications/createAlert', alertPayload(event))).then((reply) => {
          setTimeout(() => s.close(), closeAfterMs);
          const r = (reply && reply.payload) || {};
          if (reply && reply.type === 'response' && r.returnValue !== false) return { via: 'alert', id: typeof r.alertId === 'string' ? r.alertId : null };
          throw notifyError('ALERT_REFUSED', 'the TV did not show the alert');
        }, (e) => { s.close(); throw e; });
      }, (e) => {
        if (e && e.code === 'PAIRING_NEEDED') {
          // The TV no longer knows this key: setup must pair again.
          key = null;
          return Promise.resolve().then(() => keyStore.remove()).then(null, () => {}).then(() => { throw e; });
        }
        throw e;
      });
    });
  }

  function bubble(event) {
    return Promise.resolve()
      .then(() => call(TOAST_URI, toastPayload(event)))
      .then((r) => {
        if (r && r.returnValue === false) throw notifyError('TOAST_REFUSED', 'the TV did not show the bubble');
        return { via: 'toast', id: r && typeof r.toastId === 'string' ? r.toastId : null };
      }, (e) => {
        const err = notifyError('TOAST_REFUSED', 'the TV did not show the bubble');
        if (e && e.errorCode !== undefined) err.cause = String(e.errorCode).slice(0, 24);
        throw err;
      });
  }

  /**
   * Shows one notification for `event` ({ dingId, cameraId, cameraName, kind, at }) in `style`
   * ('stay' | 'bubble'). Resolves { via: 'alert' | 'toast', id, fellBack? }.
   */
  function notice(event, style) {
    if (style === 'bubble') return bubble(event);
    return stay(event).then(null, (e) => {
      log('alert-failed', { code: e && e.code, kind: event.kind });
      return bubble(event).then((r) => Object.assign(r, { fellBack: (e && e.code) || 'ERROR' }));
    });
  }

  /**
   * After a bar nobody answered (its 30 s ran out): "stays" leaves a stays alert (falling back to the
   * bubble as any stays alert does); "Quick bubble" adds nothing. `later(result)` hears what became
   * of the press then: { via: 'alert' | 'toast', id, afterBar: 'timeout', fellBack? }, or
   * { via: 'bar', id: null, unanswered: true } (Quick bubble), or { via: null, error, afterBar }.
   */
  function afterBar(event, style, later, how) {
    if (how !== 'closed/timeout') return;
    const tell = (r) => {
      if (typeof later !== 'function') return;
      try { later(r); } catch (e) { /* the caller's own problem */ }
    };
    log('bar-unanswered', { kind: event.kind, style: style });
    if (style === 'bubble') {
      tell({ via: 'bar', id: null, unanswered: true });
      return;
    }
    Promise.resolve()
      .then(() => screenOn())
      .then((on) => on !== false, () => true)
      .then((on) => {
        // Switched off while the bar was up: nothing is left waiting on a dark screen.
        if (!on) return;
        return notice(event, 'stay').then(
          (r) => tell(Object.assign(r, { afterBar: 'timeout' })),
          (e) => tell({ via: null, id: null, error: (e && e.code) || 'ERROR', afterBar: 'timeout' })
        );
      });
  }

  /**
   * The doorbell bar where this TV takes it ({ via: 'bar', id: null }); otherwise, or when the bar
   * doesn't take this press, the notification, with `fellBack` naming why the bar didn't (and why
   * the alert didn't, after a comma). Rejects SCREEN_OFF while the TV's screen is off (nothing is
   * shown). `later(result)`: see afterBar.
   */
  function show(event, style, later) {
    return Promise.resolve()
      .then(() => screenOn())
      .then((on) => on !== false, () => true)
      .then((on) => {
        if (!on) throw notifyError('SCREEN_OFF', 'the TV screen is off');
        if (!bar || !bar.wanted()) return notice(event, style);
        return bar.show(event, { onEnd: (how) => afterBar(event, style, later, how) }).then(() => ({ via: 'bar', id: null }), (e) => {
          const code = (e && e.code) || 'BAR_ERROR';
          log('bar-failed', { code: code, kind: event.kind });
          return notice(event, style).then((r) => Object.assign(r, { fellBack: r.fellBack ? code + ',' + r.fellBack : code }));
        });
      });
  }

  return { show: show, pair: pair, pairingNeeded: pairingNeeded, forget: forget };
}

module.exports = {
  createNotifier: createNotifier,
  messageFor: messageFor,
  launchParams: launchParams,
  alertPayload: alertPayload,
  toastPayload: toastPayload,
  APP_ID: APP_ID,
  SSAP_PERMISSIONS: SSAP_PERMISSIONS,
};
