/* Ring for LG TV, alerts service: where the TV's Ring login is kept. Plain CommonJS, ES2017 only
 * (Node 8.12 on webOS 5, Node 12.22 on webOS 23).
 *
 * createDbStore (the store in use): one record in a DB8 kind owned by this service
 * (luna://com.webos.service.db). The service's own directory is NOT writable after an app update:
 * ares-install leaves it root:root 0775 while the service runs as uid 6084 (lgtv, webOS 23,
 * storeCheck), so login.json could not even be created there (STORE_FAILED EACCES). DB8 worked
 * there and a record survived two app updates. Every write is one DB8 put of the whole record,
 * which DB8 commits whole or not at all.
 *
 * createStore: the old file store (one JSON file), kept only to move an existing login.json into
 * DB8 once (see createDbStore's `legacy`). Its writes are atomic: temp file, fsync, rename, fsync
 * of the directory.
 *
 * The contents are never logged, and no error carries them.
 */
'use strict';

const fs = require('fs');
const path = require('path');

function storeError(what, e) {
  const err = new Error('could not ' + what + ' the saved file');
  err.code = 'STORE_FAILED';
  err.cause = e && e.code ? e.code : undefined;
  return err;
}

/**
 * `file`: the JSON file's full path. `deps.fs` replaces the fs module (tests).
 * read() -> the parsed object, or null when there is none (or it is unreadable as JSON);
 * write(obj) and remove() throw an error with code STORE_FAILED when the disk refuses.
 */
function createStore(file, deps) {
  const io = (deps && deps.fs) || fs;
  const tmp = file + '.tmp';

  function read() {
    let text;
    try {
      text = io.readFileSync(file, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return null;
      throw storeError('read', e);
    }
    try {
      const v = JSON.parse(text);
      return v && typeof v === 'object' ? v : null;
    } catch (e) {
      return null;
    }
  }

  function write(obj) {
    const data = JSON.stringify(obj);
    try {
      const fd = io.openSync(tmp, 'w', 0o600);
      try {
        io.writeSync(fd, data);
        io.fsyncSync(fd);
      } finally {
        io.closeSync(fd);
      }
      io.renameSync(tmp, file);
    } catch (e) {
      try { io.unlinkSync(tmp); } catch (e2) { /* nothing was left */ }
      throw storeError('write', e);
    }
    syncDir();
  }

  /** Flushes the directory entry (the rename). Best effort: some platforms cannot open a directory. */
  function syncDir() {
    let fd = null;
    try {
      fd = io.openSync(path.dirname(file), 'r');
      io.fsyncSync(fd);
    } catch (e) {
      // not supported here; the file's own contents are already flushed
    }
    if (fd !== null) {
      try { io.closeSync(fd); } catch (e) { /* already closed */ }
    }
  }

  function remove() {
    for (const f of [tmp, file]) {
      try {
        io.unlinkSync(f);
      } catch (e) {
        if (!e || e.code !== 'ENOENT') throw storeError('remove', e);
      }
    }
    syncDir();
  }

  return { read: read, write: write, remove: remove, file: file };
}

const DB = 'luna://com.webos.service.db/';
const OWNER = 'com.family.ringtv.alerts';
const LOGIN_KIND = OWNER + '.login:1';
const LOGIN_NAME = 'login';
/** A record saying login.json has been dealt with, so it is never moved in again (after a log out). */
const LEGACY_NAME = 'legacy-moved';
const DB_TIMEOUT_MS = 10000;

/** STORE_FAILED with DB8's error code as `cause` (DB8_3960, DB8_TIMEOUT, ...), never any contents. */
function dbError(what, e) {
  const err = new Error('could not ' + what + ' the saved login');
  err.code = 'STORE_FAILED';
  const c = e && e.errorCode;
  if (typeof c === 'number' && isFinite(c)) err.cause = 'DB8_' + Math.abs(Math.round(c));
  else if (typeof c === 'string' && /^[A-Z0-9_]{1,20}$/.test(c)) err.cause = 'DB8_' + c;
  else err.cause = 'DB8';
  return err;
}

/**
 * call(method, params) over webos-service: a promise of DB8's answer, rejecting { errorCode }
 * (DB8's number, or TIMEOUT / CALL). Never rejects with anything from the payload but its code.
 */
function lunaDb(service, timeoutMs) {
  const limit = timeoutMs || DB_TIMEOUT_MS;
  return function call(method, params) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) { settled = true; reject({ errorCode: 'TIMEOUT' }); }
      }, limit);
      try {
        service.call(DB + method, params, (m) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const p = (m && m.payload) || {};
          if (p.returnValue === true) resolve(p);
          else reject({ errorCode: p.errorCode });
        });
      } catch (e) {
        if (!settled) { settled = true; clearTimeout(timer); reject({ errorCode: 'CALL' }); }
      }
    });
  };
}

/**
 * One saved object in DB8: one record { _kind, name, login: <the saved object> } in this service's
 * kind. `name` is 'login' (the Ring login, the default), 'ssap' (the SSAP client key) or 'prefs'
 * (the alert settings); each is its own store with the same rules.
 * deps: { call (lunaDb), name?, legacy? (a createStore for the old login.json; the login only), log? }
 * read() -> a promise of the saved object or null; write(obj) and remove() -> promises; all reject
 * with code STORE_FAILED. The first use creates the kind (putKind is idempotent) and, once ever,
 * moves a readable login.json into DB8 and then deletes that file.
 */
function createDbStore(deps) {
  const call = deps.call;
  const NAME = typeof deps.name === 'string' && deps.name ? deps.name : LOGIN_NAME;
  const legacy = NAME === LOGIN_NAME ? deps.legacy || null : null;
  const log = deps.log || function () {};
  const where = (name) => ({ from: LOGIN_KIND, where: [{ prop: 'name', op: '=', val: name }] });
  /** The login record held now: { id, rev, doc } (doc null when there is none). */
  let rec = null;
  let ready = null;

  const step = (what, method, params) => call(method, params).then((p) => p, (e) => { throw dbError(what, e); });
  const results = (p) => (Array.isArray(p && p.results) ? p.results : []);

  /** The record DB8 wrote last: the highest _rev (DB8 raises it on every write; no clock involved). */
  function newest(rs) {
    let best = null;
    rs.forEach((r) => {
      if (!r || typeof r._id !== 'string') return;
      const rev = Number(r._rev);
      const at = isFinite(rev) ? rev : -1;
      if (!best || at > best.at) best = { r: r, at: at };
    });
    return best ? best.r : null;
  }

  /** Takes the newest login record as the one held; any others are deleted (best effort). */
  function take(rs, doc) {
    const r = newest(rs);
    rec = r ? { id: r._id, rev: r._rev, doc: doc !== undefined ? doc : (r.login && typeof r.login === 'object' ? r.login : null) } : { id: null, rev: null, doc: doc !== undefined ? doc : null };
    const extra = rs.filter((x) => x && x !== r && typeof x._id === 'string').map((x) => x._id);
    if (!extra.length) return Promise.resolve();
    log('store-extra-records', { n: extra.length });
    return step('tidy', 'del', { ids: extra, purge: true }).then(() => {}, () => {});
  }

  /** The legacy file's login, or null (none, or unreadable: logged, never retried). */
  function readLegacy() {
    if (!legacy) return null;
    try {
      const v = legacy.read();
      return v && typeof v === 'object' && typeof v.refreshToken === 'string' ? v : null;
    } catch (e) {
      log('store-legacy-unreadable', { cause: e && e.cause });
      return null;
    }
  }

  function moveLegacy(markers) {
    if (!legacy || markers.length) return Promise.resolve();
    const old = rec.doc ? null : readLegacy();
    const putOld = old
      ? step('move', 'put', { objects: [{ _kind: LOGIN_KIND, name: NAME, login: old }] }).then((p) => {
        const r = results(p)[0];
        if (!r || typeof r.id !== 'string') throw dbError('move', null);
        rec = { id: r.id, rev: r.rev, doc: old };
        log('store-legacy-moved', {});
      })
      : Promise.resolve();
    return putOld
      .then(() => step('mark', 'put', { objects: [{ _kind: LOGIN_KIND, name: LEGACY_NAME, at: new Date().toISOString() }] }))
      .then(() => {
        try {
          legacy.remove();
          log('store-legacy-removed', {});
        } catch (e) {
          // DB8 is the store now and the marker stops this file ever coming back.
          log('store-legacy-kept', { cause: e && e.cause });
        }
      });
  }

  function init() {
    if (!ready) {
      ready = step('prepare', 'putKind', { id: LOGIN_KIND, owner: OWNER, indexes: [{ name: 'name', props: [{ name: 'name' }] }] })
        .then(() => step('read', 'find', { query: where(NAME) }))
        .then((p) => take(results(p)))
        .then(() => (legacy ? step('read', 'find', { query: where(LEGACY_NAME) }).then((p) => moveLegacy(results(p))) : undefined))
        .then(() => {}, (e) => {
          ready = null;
          rec = null;
          throw e;
        });
    }
    return ready;
  }

  function read() {
    return init().then(() => (rec.doc ? JSON.parse(JSON.stringify(rec.doc)) : null));
  }

  function put(obj) {
    const o = { _kind: LOGIN_KIND, name: NAME, login: obj };
    if (rec.id) { o._id = rec.id; o._rev = rec.rev; }
    return call('put', { objects: [o] }).then((p) => {
      const r = results(p)[0];
      if (!r || typeof r.id !== 'string') throw { errorCode: 'NO_ID' };
      rec = { id: r.id, rev: r.rev, doc: obj };
    });
  }

  /**
   * After a put that failed, what DB8 holds is unknown (its answer may have been lost after it
   * landed, with or without an _id): the record is read again before the next put, so that put
   * replaces it instead of making a second one, under its current _rev.
   */
  let unsure = false;
  function reread() {
    return call('find', { query: where(NAME) }).then((p) => take(results(p), rec.doc)).then(() => { unsure = false; });
  }

  /** One put of the whole record. A failed put is re-read and tried once. */
  function write(obj) {
    const doc = JSON.parse(JSON.stringify(obj));
    return init()
      .then(() => (unsure ? reread() : null))
      .then(() => put(doc).then(() => {}, () => {
        unsure = true;
        return reread().then(() => put(doc));
      }))
      .then(() => { unsure = false; }, (e) => { unsure = true; throw e && e.code === 'STORE_FAILED' ? e : dbError('write', e); });
  }

  function remove() {
    return init()
      .then(() => step('remove', 'del', { query: where(NAME), purge: true }))
      .then(() => { rec = { id: null, rev: null, doc: null }; unsure = false; });
  }

  return { read: read, write: write, remove: remove, kind: LOGIN_KIND };
}

module.exports = { createStore: createStore, createDbStore: createDbStore, lunaDb: lunaDb, LOGIN_KIND: LOGIN_KIND, DB_TIMEOUT_MS: DB_TIMEOUT_MS };
