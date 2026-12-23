/* Ring for LG TV, alerts service: the TV's one Ring login holder. Plain CommonJS, ES2017 only.
 *
 * Ring rotates the refresh token on every refresh and the old one stops working at once, so on each
 * TV exactly one place may refresh: this module. The page asks it for access tokens.
 *
 * Rules (each one pinned by tests/alerts/login.test.ts):
 * - One refresh at a time: every access() while a refresh runs shares it.
 * - The rotated refresh token is saved (one atomic write, store.js) BEFORE the access token is
 *   returned or used. If the disk refuses, the access token is dropped and the call fails with
 *   STORE_FAILED; the new token stays in memory (the only live copy) and is saved before anything
 *   else is tried.
 * - Ring refusing the login (400, 401 or invalid_grant) forgets it and answers LOGGED_OUT, once: it
 *   is never retried.
 * - No token ever goes into a log line or an error.
 * - A login that changes while a refresh is in flight (adopt, logout, release) wins: the old
 *   refresh's answer is thrown away, never saved.
 * - Hashes of the refresh tokens this holder has rotated away from are kept (`retired`), so a stale
 *   copy (an old ring.auth, a stale PC file) can never replace the live login: adopt answers
 *   STALE_LOGIN.
 * - access only joins a refresh started under the same login. A caller of a refresh that a login
 *   change overtook is answered from the login held now (a new login's token, or NO_LOGIN).
 * - `force` (the caller's token got a 401) never hands back the token named as refused.
 * - Hand-over (token-pull) is two-phase: release() hands the login out and freezes it (no refresh,
 *   kept on disk, the freeze saved too); confirmRelease(id) forgets it once the PC has saved it;
 *   cancelRelease(id) unfreezes it if the PC could not.
 * - The store may answer at once (a file) or with a promise (DB8). Every change of the held login
 *   together with its write runs one at a time (`exclusive`), so memory and the store never
 *   disagree about which change came last. Ring's answer is awaited outside that lock, so a login
 *   change during a refresh still voids it.
 */
'use strict';

const https = require('https');
const crypto = require('crypto');

const OAUTH_HOST = 'oauth.ring.com';
const OAUTH_PATH = '/oauth/token';
/** A refresh that takes longer than this is abandoned (Ring may still have rotated the token). */
const REFRESH_TIMEOUT_MS = 20000;
/** An access token with less than this left is refreshed before it is handed out. */
const MIN_LEFT_S = 300;
/** Ring's access tokens last an hour; used when Ring does not say. */
const DEFAULT_EXPIRES_S = 3600;
const RETIRED_MAX = 8;
const TOKEN_RE = /^[\x21-\x7e]{8,16384}$/;
const HARDWARE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const RELEASE_ID_RE = /^[0-9a-f]{16,64}$/;
/** refresh(): the login changed while Ring answered; serve the caller from the login held now. */
const AGAIN = {};
/**
 * A rotated refresh token whose save failed is the only live copy (Ring has retired the saved one).
 * The refresh tries the save again after each of `inline` (the access token waits for it, and the
 * lock is held), but starts no further try once `inlineMaxMs` would be passed: Log out, adopt and
 * release queue behind it and must stay within the page's time limits. A single try is bounded by
 * DB8's own timeouts. If it still fails, the call answers STORE_FAILED and a background saver,
 * holding the service up, tries every `everyMs` (taking the lock one try at a time) up to `tries`
 * times. Any later failed save (each access saves it first) starts the saver again.
 */
const SAVE_RETRY = { inline: [1000, 2000, 4000], inlineMaxMs: 9000, everyMs: 5000, tries: 36 };

function loginError(code, message) {
  const e = new Error(message || code);
  e.code = code;
  return e;
}

/** STORE_FAILED, carrying the disk's error code (e.g. EACCES, ENOSPC; never any contents) as `cause`. */
function storeFailed(message, e) {
  const err = loginError('STORE_FAILED', message);
  if (e && typeof e.cause === 'string') err.cause = e.cause;
  return err;
}

function hashOf(token) {
  return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
}

function validLogin(refreshToken, hardwareId) {
  return typeof refreshToken === 'string' && TOKEN_RE.test(refreshToken) && typeof hardwareId === 'string' && HARDWARE_ID_RE.test(hardwareId);
}

/**
 * opts: { store, https?, now?, log?, hold?, saveRetry? }
 * - store: store.js (read / write / remove; each may return a promise).
 * - log(event, fields): fields never carry a token.
 * - hold(): a promise of a release function; keeps the service process up while a refresh runs
 *   (a service killed between Ring's answer and the write would lose the login).
 * - saveRetry: { inline: [ms...], inlineMaxMs, everyMs, tries } (tests shorten it; SAVE_RETRY otherwise).
 */
function createLogin(opts) {
  opts = opts || {};
  const store = opts.store;
  const httpsMod = opts.https || https;
  const now = opts.now || Date.now;
  const log = opts.log || function () {};
  const hold = opts.hold || function () { return Promise.resolve(function () {}); };
  const retry = Object.assign({}, SAVE_RETRY, opts.saveRetry || {});
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** undefined: not read yet; null: no login; else { refreshToken, hardwareId, retired, release }. */
  let state;
  /** The rotated token in memory has not reached the disk yet. */
  let dirty = false;
  /** { token, at, expiresAt } */
  let current = null;
  let inflight = null;
  /** Bumped whenever the login is replaced or forgotten; a refresh from an older epoch is void. */
  let epoch = 0;
  let releasing = null;
  let loading = null;
  const listeners = [];
  /** The tail of the one-at-a-time chain of login changes (see exclusive). */
  let chain = Promise.resolve();

  /** Runs fn (which may return a promise) after every change queued before it has finished. */
  function exclusive(fn) {
    const p = chain.then(() => fn());
    chain = p.then(() => {}, () => {});
    return p;
  }

  /** Reads the saved login once per process: a promise of the held login (null for none). */
  function ensureLoaded() {
    if (state !== undefined) return Promise.resolve(state);
    if (!loading) {
      loading = Promise.resolve()
        .then(() => store.read())
        .then((s) => {
          loading = null;
          if (state !== undefined) return state;
          if (s && validLogin(s.refreshToken, s.hardwareId)) {
            const retired = Array.isArray(s.retired) ? s.retired.filter((h) => typeof h === 'string' && HASH_RE.test(h)).slice(-RETIRED_MAX) : [];
            const rel = s.release && typeof s.release.id === 'string' && RELEASE_ID_RE.test(s.release.id) ? { id: s.release.id } : null;
            state = { refreshToken: s.refreshToken, hardwareId: s.hardwareId, retired: retired, release: rel };
          } else {
            state = null;
          }
          return state;
        }, (e) => {
          loading = null;
          log('store-read-failed', { cause: e && e.cause });
          throw storeFailed('could not read the saved login', e);
        });
    }
    return loading;
  }

  /**
   * fn() once the saved login has been read, as a promise. When it is in memory already, fn runs
   * at once (not a turn later): an access() starts or joins its refresh before the call returns,
   * as a release() that follows relies on.
   */
  function withLoaded(fn) {
    if (state === undefined) return ensureLoaded().then(() => fn());
    try {
      return Promise.resolve(fn());
    } catch (e) {
      return Promise.reject(e);
    }
  }

  /** A promise: the login written to the store (rejects with the store's STORE_FAILED error). */
  function persist(s) {
    const doc = { v: 1, refreshToken: s.refreshToken, hardwareId: s.hardwareId, retired: s.retired, savedAt: new Date(now()).toISOString() };
    if (s.release) doc.release = { id: s.release.id };
    return Promise.resolve().then(() => store.write(doc));
  }

  function answer(a) {
    return { accessToken: a.token, expiresInS: Math.max(0, Math.floor((a.expiresAt - now()) / 1000)) };
  }

  /**
   * Forgets the login (memory at once, then the store). A promise; rejects STORE_FAILED if the
   * saved copy stays. Called only inside exclusive().
   */
  function forget(reason) {
    epoch++;
    const had = !!state;
    state = null;
    current = null;
    dirty = false;
    const finish = (failed) => {
      log('login-forgotten', { reason: reason, had: had, stored: failed ? 'kept' : 'removed' });
      if (had) {
        listeners.slice().forEach((cb) => {
          try { cb(reason); } catch (e) { /* one listener must not break the others */ }
        });
      }
      if (failed) throw storeFailed('could not remove the saved login', failed);
    };
    return Promise.resolve().then(() => store.remove()).then(() => finish(null), (e) => finish(e || new Error('remove failed')));
  }

  /** POSTs the refresh grant, as src/ring/oauth.ts does. Resolves { status, body }. */
  function post(s) {
    return new Promise((resolve, reject) => {
      const body = JSON.stringify({ client_id: 'ring_official_android', scope: 'client', grant_type: 'refresh_token', refresh_token: s.refreshToken });
      let settled = false;
      const fail = (code, message) => {
        if (settled) return;
        settled = true;
        reject(loginError(code, message));
      };
      let req;
      try {
        req = httpsMod.request({
          hostname: OAUTH_HOST,
          port: 443,
          path: OAUTH_PATH,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(body),
            '2fa-support': 'true',
            '2fa-code': '',
            hardware_id: s.hardwareId,
          },
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => { chunks.push(typeof c === 'string' ? Buffer.from(c) : c); });
          res.on('error', () => fail('NETWORK', 'the answer from Ring was cut off'));
          res.on('end', () => {
            if (settled) return;
            settled = true;
            const text = Buffer.concat(chunks).toString('utf8');
            let parsed = null;
            if (text) {
              try { parsed = JSON.parse(text); } catch (e) { parsed = null; }
            }
            resolve({ status: res.statusCode, body: parsed });
          });
        });
      } catch (e) {
        fail('NETWORK', 'could not reach Ring');
        return;
      }
      req.on('error', () => fail('NETWORK', 'could not reach Ring'));
      req.setTimeout(REFRESH_TIMEOUT_MS, () => {
        fail('TIMEOUT', 'Ring did not answer in time');
        try { req.abort(); } catch (e) { /* already closed */ }
      });
      req.end(body);
    });
  }

  /** Saves the rotated login (inside the lock), trying again after each inline delay. */
  function saveRotated(next, i, startedAt) {
    const t0 = startedAt === undefined ? Date.now() : startedAt;
    return persist(next).then(() => {
      if (state === next) dirty = false;
    }, (e) => {
      if (i >= retry.inline.length) throw e;
      // No try that would end the inline phase past its limit: the background saver takes over.
      if (Date.now() - t0 + retry.inline[i] > retry.inlineMaxMs) throw e;
      log('refresh-save-retry', { cause: e && e.cause, attempt: i + 1 });
      return sleep(retry.inline[i]).then(() => saveRotated(next, i + 1, t0));
    });
  }

  /**
   * While a rotated token is in memory only: hold the service up and keep trying to save it, until
   * it is saved, the login changes (adopt, logout, release), or `tries` runs out (then each access
   * still saves it first).
   */
  let saving = false;
  function keepSaving() {
    if (saving) return;
    saving = true;
    Promise.resolve(hold()).then((release) => {
      const stop = (why) => {
        saving = false;
        try { release(); } catch (e) { /* already released */ }
        log('save-retry-stopped', { why: why });
      };
      const attempt = (n) => {
        if (!dirty) return stop('saved');
        if (n >= retry.tries) return stop('gave-up');
        return sleep(retry.everyMs).then(() => exclusive(() => {
          if (!dirty) return 'done';
          const target = state;
          return persist(target).then(() => {
            if (state === target) dirty = false;
            return 'done';
          }, (e) => {
            log('save-retry-failed', { cause: e && e.cause, attempt: n + 1 });
            return 'again';
          });
        })).then((r) => (r === 'done' && !dirty ? stop('saved') : attempt(n + 1)), () => attempt(n + 1));
      };
      return attempt(0);
    }).then(null, () => { saving = false; });
  }

  /** Ring's answer, saved where needed: the access token is cached and handed out. */
  function granted(b) {
    const expiresS = Number(b.expires_in) > 0 ? Number(b.expires_in) : DEFAULT_EXPIRES_S;
    const t = now();
    current = { token: b.access_token, at: t, expiresAt: t + expiresS * 1000 };
    log('refreshed', { expiresInS: expiresS });
    return answer(current);
  }

  function refresh(force, rejected) {
    const myEpoch = epoch;
    const s = state;
    const entry = { p: null, epoch: myEpoch };
    entry.p = Promise.resolve(hold()).then((release) => {
      const done = (fn) => (v) => {
        try { release(); } catch (e) { /* already released */ }
        return fn(v);
      };
      return Promise.resolve()
        .then(() => {
          // A rotated token that never reached the disk is saved before anything else.
          if (!dirty) return undefined;
          return exclusive(() => {
            if (!dirty || epoch !== myEpoch) return undefined;
            return persist(s).then(() => { dirty = false; }, (e) => {
              // Still only in memory (the saver may have given up): hold the service up again.
              log('dirty-save-failed', { cause: e && e.cause });
              keepSaving();
              throw e;
            });
          });
        })
        .then(() => post(s))
        .then((r) => exclusive(() => {
          // The login changed while Ring answered: this answer belongs to a login that is gone and
          // is never saved. The caller is served from the login held now instead (outside the lock).
          if (epoch !== myEpoch) {
            if (releasing) throw loginError('NO_LOGIN', 'no saved Ring login');
            return AGAIN;
          }
          const b = r.body && typeof r.body === 'object' ? r.body : {};
          if (r.status >= 200 && r.status < 300 && typeof b.access_token === 'string' && b.access_token) {
            if (typeof b.refresh_token === 'string' && b.refresh_token && b.refresh_token !== s.refreshToken) {
              const next = {
                refreshToken: b.refresh_token,
                hardwareId: s.hardwareId,
                retired: s.retired.concat(hashOf(s.refreshToken)).slice(-RETIRED_MAX),
                release: null,
              };
              // Memory first: the old token is dead now, so this is the only live copy. The access
              // token is handed out only once it is saved.
              state = next;
              dirty = true;
              current = null;
              return saveRotated(next, 0, undefined).then(() => granted(b), (e) => {
                log('refresh-not-saved', { cause: e && e.cause });
                keepSaving();
                throw storeFailed('could not save the new login', e);
              });
            }
            return granted(b);
          }
          if (r.status === 429) {
            log('refresh-rate-limited', {});
            throw loginError('RATE_LIMITED', 'Ring is rate-limiting');
          }
          if (r.status === 400 || r.status === 401 || b.error === 'invalid_grant') {
            log('refresh-refused', { status: r.status });
            const out = () => { throw loginError('LOGGED_OUT', 'Ring did not accept the saved login'); };
            // A copy left in the store is retried on the next forget.
            return forget('refused').then(out, out);
          }
          log('refresh-failed', { status: r.status });
          const he = loginError('HTTP_ERROR', 'Ring answered ' + r.status);
          he.status = r.status;
          throw he;
        }))
        .then(done((v) => v), done((e) => { throw e; }))
        .then((v) => (v === AGAIN ? access(force, rejected) : v));
    });
    inflight = entry;
    const clear = () => { if (inflight === entry) inflight = null; };
    entry.p.then(clear, clear);
    return entry.p;
  }

  /**
   * { accessToken, expiresInS }. `force`: the caller's token was refused (401); `rejected` is that
   * token, which is never handed back (without it, force always refreshes).
   */
  function access(force, rejected) {
    if (releasing) {
      const again = () => access(force, rejected);
      return releasing.then(again, again);
    }
    return withLoaded(() => {
      if (releasing) return access(force, rejected); // a hand-over began while the store was read
      const s = state;
      if (!s) throw loginError('NO_LOGIN', 'no saved Ring login');
      if (s.release) throw loginError('RELEASING', 'the login is being handed over');
      if (inflight && inflight.epoch === epoch) return inflight.p;
      const t = now();
      if (current && !dirty && current.expiresAt - t > MIN_LEFT_S * 1000) {
        if (!force) return answer(current);
        // A newer token than the refused one (another caller refreshed meanwhile): no new refresh.
        if (typeof rejected === 'string' && rejected && current.token !== rejected) return answer(current);
      }
      return refresh(force, rejected);
    });
  }

  /** Takes a login from the page (a new login, or ring.auth migrated). Replaces any held one. */
  function adopt(refreshToken, hardwareId) {
    if (!validLogin(refreshToken, hardwareId)) return Promise.reject(loginError('BAD_LOGIN', 'not a Ring login'));
    if (releasing) return Promise.reject(loginError('BUSY', 'the login is being handed over'));
    // A store that cannot be read is never taken as empty: the login it may hold could be newer
    // than this one (a stale ring.auth), so nothing is written and the caller keeps its copy.
    // (A failed confirm leaves state unread, so it is read again inside the lock.)
    return ensureLoaded().then(() => exclusive(() => {
      if (state !== undefined) return adoptHeld(refreshToken, hardwareId);
      return ensureLoaded().then(() => adoptHeld(refreshToken, hardwareId));
    }));
  }

  /** adopt, inside the lock, with the saved login read. */
  function adoptHeld(refreshToken, hardwareId) {
    if (releasing) throw loginError('BUSY', 'the login is being handed over');
    if (state === undefined) throw storeFailed('could not read the saved login', null);
    const s = state;
    if (s && s.refreshToken === refreshToken && s.hardwareId === hardwareId && !s.release) return { adopted: false };
    const h = hashOf(refreshToken);
    if (s && s.refreshToken !== refreshToken && s.retired.indexOf(h) >= 0) {
      log('adopt-stale', {});
      throw loginError('STALE_LOGIN', 'that login has already been replaced on this TV');
    }
    // A frozen hand-over is ended by this (the login was seeded back, or a new login replaces it).
    const next = { refreshToken: refreshToken, hardwareId: hardwareId, retired: s ? s.retired.slice() : [], release: null };
    return persist(next).then(() => {
      epoch++;
      state = next;
      current = null;
      dirty = false;
      log('login-adopted', { replaced: !!s });
      return { adopted: true };
    }, (e) => {
      log('adopt-not-saved', { cause: e && e.cause });
      throw storeFailed('could not save the login', e);
    });
  }

  /**
   * Phase 1 of a hand-over (token-pull): returns { refreshToken, hardwareId, releaseId } and freezes
   * the login (no refresh from now on, and the freeze is on disk too, so a restart keeps it). Waits
   * for a refresh in flight first, so what it hands over is the token Ring accepts now. While frozen,
   * a second call answers the same again (a lost answer can be fetched again). The login is
   * forgotten only by confirmRelease, after the PC has saved it.
   */
  function release() {
    if (releasing) return Promise.reject(loginError('BUSY', 'a release is already running'));
    const wait = inflight ? inflight.p.then(() => {}, () => {}) : Promise.resolve();
    const p = wait.then(() => ensureLoaded()).then(() => exclusive(() => {
      const s = state;
      if (!s) throw loginError('NO_LOGIN', 'no saved Ring login');
      const frozenBefore = !!s.release;
      const handOut = () => ({ refreshToken: state.refreshToken, hardwareId: state.hardwareId, releaseId: state.release.id, frozenBefore: frozenBefore });
      if (s.release) return handOut();
      const frozen = { refreshToken: s.refreshToken, hardwareId: s.hardwareId, retired: s.retired, release: { id: crypto.randomBytes(16).toString('hex') } };
      return persist(frozen).then(() => {}, (e) => {
        // Not frozen on disk: a restart could refresh it behind the PC's back, so nothing is handed
        // over. Unless the disk holds only a token Ring has already retired (dirty): this memory is
        // then the one live copy, and handing it over is the only way to save it.
        if (!dirty) throw storeFailed('could not save the hand-over', e);
        log('release-frozen-in-memory', {});
      }).then(() => {
        state = frozen;
        current = null;
        log('release-started', {});
        return handOut();
      });
    }));
    releasing = p;
    const clear = () => { if (releasing === p) releasing = null; };
    p.then(clear, clear);
    return p;
  }

  function releaseIdOk(id) {
    return typeof id === 'string' && RELEASE_ID_RE.test(id);
  }

  /** Phase 2: the PC has the login; forget it here. Answers again for an id already confirmed. */
  function confirmRelease(id) {
    if (!releaseIdOk(id)) return Promise.reject(loginError('BAD_RELEASE', 'not a hand-over id'));
    return ensureLoaded().then(() => exclusive(() => {
      const s = state;
      if (!s) return { confirmed: true }; // already forgotten (an answer lost on the way)
      if (!s.release || s.release.id !== id) throw loginError('NO_RELEASE', 'no such hand-over');
      return forget('released').then(() => ({ confirmed: true }), (e) => {
        // The saved copy stays: the login is still here, so the hand-over is not finished.
        state = undefined;
        throw e;
      });
    }));
  }

  /** The PC could not save the login: unfreeze it here (it stays the only live copy). */
  function cancelRelease(id) {
    if (!releaseIdOk(id)) return Promise.reject(loginError('BAD_RELEASE', 'not a hand-over id'));
    return ensureLoaded().then(() => exclusive(() => {
      const s = state;
      if (!s || !s.release || s.release.id !== id) throw loginError('NO_RELEASE', 'no such hand-over');
      const thawed = { refreshToken: s.refreshToken, hardwareId: s.hardwareId, retired: s.retired, release: null };
      return persist(thawed).then(() => {
        state = thawed;
        log('release-cancelled', {});
        return { cancelled: true };
      }, (e) => {
        throw storeFailed('could not save the login', e);
      });
    }));
  }

  /** Log out: forgets the login (a refresh waiting for Ring's answer is void). */
  function logout() {
    return exclusive(() => forget('logout')).then(() => undefined);
  }

  function hasLogin() {
    return withLoaded(() => {
      const s = state;
      if (!s) return { hasLogin: false };
      const r = { hasLogin: true, hardwareId: s.hardwareId };
      if (s.release) r.releasing = true;
      return r;
    });
  }

  /** cb(reason) when a held login is forgotten: 'logout', 'refused' (by Ring) or 'released'. */
  function onForgotten(cb) {
    listeners.push(cb);
    return () => {
      const i = listeners.indexOf(cb);
      if (i >= 0) listeners.splice(i, 1);
    };
  }

  return {
    access: access,
    adopt: adopt,
    release: release,
    confirmRelease: confirmRelease,
    cancelRelease: cancelRelease,
    logout: logout,
    hasLogin: hasLogin,
    onForgotten: onForgotten,
  };
}

module.exports = { createLogin: createLogin, hashOf: hashOf, MIN_LEFT_S: MIN_LEFT_S, REFRESH_TIMEOUT_MS: REFRESH_TIMEOUT_MS };
