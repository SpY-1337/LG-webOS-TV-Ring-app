/* Ring for LG TV, alerts service: the doorbell bar over other apps (com.family.ringtv.bar), chosen
 * automatically (spec "The doorbell bar over other apps (automatic)"). Plain CommonJS, ES2017 only.
 *
 * Each press launches the bar app, an overlay window over whatever is playing, with the press, a
 * short-lived ACCESS token for its pictures (never the refresh token) and where to report. A press
 * the bar can't take falls back to the notification (notify.js), so a press is never missed:
 * - no `ready` from the bar within READY_MS of the launch, or
 * - its window gone without a reason (an early close) within EARLY_MS of the launch.
 *
 * How the service hears the bar (measured on lgtv, webOS 23, Task 8): every applicationManager state
 * method (getAppLifeEvents, getAppLifeStatus, running, getForegroundAppInfo, getAppStatus) and
 * closeByAppId answer "Denied method call" to this service, as Luna calls from the bar to this
 * service do (Task 7). So, while a bar may be up, this service listens on a loopback port of its
 * own (127.0.0.1, a port the system picks), named in the launch params with a one-time random
 * nonce per launch. The bar reports with plain GETs:
 *   /bar/<nonce>/<state>/<reason>   ready (shown | check), watch (ok | launch-failed),
 *                                   closed (back | timeout | service), error (render | bad-params)
 *   /bar/<nonce>/live               held open while that launch's window lives: its end without a
 *                                   reason first is the window going away by itself (early); the
 *                                   service writes "close\n" on it to close the bar.
 * A request with an unknown nonce is refused. Nothing secret goes over it, and the port is closed
 * again once no bar is up.
 *
 * The check (available()): the bar launched in `check` mode holds an invisible window for about a
 * second and reports ready. It runs when this install of the app (the service's own version and
 * files: it is installed with the app and the bar app) or the TV's firmware differs from the last
 * check's, and never while the Ring page is visible (it waits for the page to be hidden) or the
 * screen is off (standby). A failed check of the same install is tried again at most once a day,
 * and only at a service start (never because the Ring page was hidden). The TV can't tell this
 * service that an overlay window was actually drawn, so a passing check proves the bar app launches and runs; the first
 * real press is the proof that it shows, and every press still falls back on its own. Two failed
 * presses in a row turn the bar off until the service starts again.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');

const BAR_APP_ID = 'com.family.ringtv.bar';
const RING_APP_ID = 'com.family.ringtv';
const LAUNCH_URI = 'luna://com.webos.applicationManager/launch';
const SYSINFO_URI = 'luna://com.webos.service.tv.systemproperty/getSystemInfo';
/** Whether an app is installed: { exist } (application.query; allowed to this service, unlike running). */
const LOAD_STATUS_URI = 'luna://com.webos.applicationManager/getAppLoadStatus';
/** A press: the bar must say ready this soon after its launch, */
const READY_MS = 2000;
/** and not go away by itself before this. */
const EARLY_MS = 3000;
/** The check: a cold launch with nothing else waiting on it. */
const CHECK_READY_MS = 5000;
/** The check waits this long after the service starts (a Ring page opening has subscribed by then). */
const START_DELAY_MS = 10000;
/** A failed check of the same install is tried again at most this often (final review M7). */
const RECHECK_MS = 24 * 60 * 60 * 1000;
/**
 * On a firmware the bar has worked on, a failed check is taken as a passing hiccup (the TV may have been
 * switching off: owner bug 2026-10-28) and run again when Ring is next hidden, at most this many in one run.
 */
const CHECK_RETRIES = 3;
/** With the screen off (standby), a wanted check is looked at again this much later. */
const SCREEN_WAIT_MS = 60000;
/** The port stays open this long after the last bar went, */
const IDLE_MS = 2000;
/** and never longer than this after the last launch (the bar closes itself at 30 s, 45 s at most). */
const SESSION_MAX_MS = 60000;
/** Presses in a row that the bar didn't take before it is not used again in this process. */
const FAILURES_OFF = 2;
const STATES = ['ready', 'watch', 'closed', 'error'];
/** Reasons a bar closed that mean it did its job (a key, its 30 s, or this service asked). */
const SHOWN_CLOSES = ['back', 'timeout', 'service'];
/** The bar couldn't tell whether Ring's launch went (the TV answered late): Ring's page should be up by then. */
const WATCH_WAIT_MS = 8000;
/** The listener: a request (not the live line) must have arrived this fast, or its connection is dropped. */
const REQUEST_MS = 3000;
/** The longest request path taken. */
const URL_MAX = 200;
/** Spaces after the live line's first "ok": 1 KB, past Chromium's type sniffing (it held back short lines). */
const LIVE_PAD = new Array(1025).join(' ');
/** Connections at once (the bar needs two per launch). */
const MAX_CONNECTIONS = 16;

function barError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/** The file the build writes into the packaged copy of this service (build/build.mjs). */
const STAMP_FILE = 'bar-stamp.json';

/**
 * This install of the app and the bar app. The build writes bar-stamp.json into the packaged copy
 * of this service: { app, bar, hash }, the two appinfo versions and a SHA-256 of the bar app's
 * built files and this service's own staged files. The service runs jailed (lgtv: its root is
 * /var/palm/jail/com.family.ringtv.alerts, with only its own directory in it), so it can't read the bar app's files itself; the service, the
 * app and the bar app are built and installed together. Without the file (a source checkout), this
 * file's own size and time stand in.
 */
function readStamp(dir) {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(dir, STAMP_FILE), 'utf8'));
    if (st && typeof st.hash === 'string' && /^[0-9a-f]{16,64}$/.test(st.hash)) {
      return 'app ' + String(st.app || '?').slice(0, 20) + ' bar ' + String(st.bar || '?').slice(0, 20) + ' ' + st.hash.slice(0, 16);
    }
  } catch (e) {
    // no stamp: below
  }
  try {
    const f = fs.statSync(path.join(dir, 'barRoute.js'));
    return 'src ' + f.size + ':' + Math.round(f.mtime.getTime() / 1000);
  } catch (e) {
    return 'unknown';
  }
}

/**
 * The loopback listener: handler(url, conn) for each request, conn = { reply(status), hold(),
 * send(text), end(), onGone(cb) }. Resolves { port, address, close() }. Bound to 127.0.0.1 only.
 * Hostile or broken clients are dropped fast:
 * - a request must arrive (headers included) within REQUEST_MS;
 * - a refused request closes its connection;
 * - close() destroys every socket;
 * - writes after the end are ignored.
 * There is no CORS header: the bar's file:// page sends no Origin (measured on lgtv), and nothing
 * else needs to read these answers.
 */
function httpListen(handler) {
  return new Promise((resolve, reject) => {
    const sockets = new Set();
    const server = http.createServer((req, res) => {
      let held = false;
      let ended = false;
      res.on('error', () => {});
      req.on('error', () => {});
      const drop = () => { try { req.socket.destroy(); } catch (e) { /* gone */ } };
      const conn = {
        reply(status) {
          if (ended) return;
          ended = true;
          if (status >= 400) res.on('finish', drop); // anything refused: its connection goes at once
          try {
            res.writeHead(status, { 'Cache-Control': 'no-store', Connection: 'close', 'Content-Length': '0' });
            res.end();
          } catch (e) { /* gone */ }
        },
        hold() {
          if (ended) return;
          held = true;
          try {
            // The live line lasts as long as the window; the session's own limit ends it.
            req.socket.setTimeout(SESSION_MAX_MS + 5000);
            // Chromium holds back the first bytes of a text/plain answer to sniff its type, so a short
            // "close" line would never reach the bar (seen on lgtv). nosniff, and a first line long
            // enough to get past the sniffer anyway.
            res.writeHead(200, { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
            res.write('ok' + LIVE_PAD + '\n');
          } catch (e) { /* gone */ }
        },
        send(text) {
          if (ended || res.finished) return;
          try { res.write(text); } catch (e) { /* gone */ }
        },
        end() {
          if (ended) return;
          ended = true;
          try { res.end(); } catch (e) { /* gone */ }
        },
        onGone(cb) { req.on('close', cb); res.on('close', cb); res.on('finish', cb); },
      };
      const url = String(req.url || '');
      if (req.method !== 'GET') { conn.reply(405); return; }
      if (url.length > URL_MAX) { conn.reply(414); return; }
      try {
        handler(url, conn);
      } catch (e) {
        if (!held) conn.reply(500);
      }
    });
    server.maxConnections = MAX_CONNECTIONS;
    // A connection that sends nothing, or too slowly, is closed.
    server.setTimeout(REQUEST_MS);
    if ('headersTimeout' in server) server.headersTimeout = REQUEST_MS;
    server.keepAliveTimeout = 500;
    server.on('connection', (sock) => {
      sockets.add(sock);
      sock.on('close', () => sockets.delete(sock));
      sock.on('error', () => {});
    });
    server.on('clientError', (e, sock) => { try { sock.destroy(); } catch (e2) { /* gone */ } });
    let up = false;
    server.on('error', (e) => { if (!up) reject(e); });
    server.listen(0, '127.0.0.1', () => {
      up = true;
      const addr = server.address();
      resolve({
        port: addr.port,
        address: addr.address,
        close() {
          try { server.close(); } catch (e) { /* closed */ }
          sockets.forEach((sock) => { try { sock.destroy(); } catch (e) { /* gone */ } });
          sockets.clear();
        },
      });
    });
  });
}

/**
 * deps:
 * - call(uri, params): a Luna call as this service (launch, getSystemInfo).
 * - access(): { accessToken, hardwareId } from the login (rejects without one).
 * - store: a DB8 record (read / write) for the last check: { app, firmware, result, at }.
 * - listen(handler): the loopback listener (httpListen; tests replace it).
 * - stamp(): this install's stamp (readStamp; tests replace it).
 * - keep(on): holds the service up while a bar session runs.
 * - launchParams(event): what Ring's own launch for a press is (notify.js, Task 3).
 * - screenOn(): a promise of false while the TV's screen is off (standby: power.js), else true.
 * - now, setTimer(fn, ms) -> cancel, nonce(), log(event, fields) (never a token or a nonce).
 */
function createBarRoute(deps) {
  const call = deps.call;
  const log = deps.log || function () {};
  const now = deps.now || Date.now;
  const setTimer = deps.setTimer || function (fn, ms) { const t = setTimeout(fn, ms); return function () { clearTimeout(t); }; };
  const nonce = deps.nonce || function () { return crypto.randomBytes(16).toString('hex'); };
  const listen = deps.listen || httpListen;
  const stamp = deps.stamp || function () { return readStamp(__dirname); };
  const keep = deps.keep || function () {};
  const store = deps.store || null;
  const screenOn = deps.screenOn || function () { return Promise.resolve(true); };

  /** 'unknown' (not checked yet: a press tries it), 'checking', 'available' or 'unavailable'. */
  let avail = 'unknown';
  let why = null;
  /** What showed it works: 'check', 'cache' (an earlier check of this same install) or 'press'. */
  let proof = null;
  let checkedAt = null;
  let checking = null;
  let checkWanted = false;
  /** The wanted check is a re-run of a failed one: only from the start timer. */
  let retryOnly = false;
  let cancelScreenWait = null;
  let checkReadyMs = null;
  let identity = null;
  let failures = 0;
  /** The firmware the bar has come up on (a check or a press), kept across app updates; or null. */
  let worked = null;
  let checkFailures = 0;
  let pageVisible = false;
  let lastPress = null;
  let lastEnd = null;
  /** On-TV checks (simulate { barOff: true }): the next press is treated as the bar being unavailable. */
  let failNextPress = false;

  /** The listener while a bar may be up: { port, close } (a promise while it opens). */
  let session = null;
  let opening = null;
  let cancelIdle = null;
  let cancelMax = null;
  /** Launches still in play, by nonce. */
  const recs = new Map();
  /** The latest show launch: the bar's window shows this one. */
  let current = null;

  function setAvail(a, w, p) {
    avail = a;
    why = w || null;
    if (p !== undefined) proof = p;
    log('bar-route', { avail: a, why: why, proof: proof });
  }

  /* ---------------- the loopback session ---------------- */

  /**
   * The launch a code names, compared in constant time against every launch in play (never a lookup
   * keyed by the code), or null.
   */
  function byCode(code) {
    const given = Buffer.from(code, 'hex');
    let found = null;
    recs.forEach((r) => {
      if (r.code.length === given.length && crypto.timingSafeEqual(r.code, given) && !found) found = r;
    });
    return found;
  }

  function handle(url, conn) {
    const m = /^\/bar\/([0-9a-f]{32})\/(live|[a-z]{1,12})(?:\/([a-z-]{1,24}))?$/.exec(url);
    const rec = m ? byCode(m[1]) : null;
    if (!rec) { conn.reply(404); return; }
    // The bar of this launch is running: only now can its failure count against the bar.
    rec.contact = true;
    if (m[2] === 'live') {
      if (rec.live) rec.live.end();
      rec.live = conn;
      conn.hold();
      conn.onGone(() => liveGone(rec, conn));
      if (rec.closeWanted) conn.send('close\n');
      return;
    }
    if (STATES.indexOf(m[2]) < 0) { conn.reply(400); return; }
    conn.reply(204);
    report(rec, m[2], m[3] || null);
  }

  function open() {
    if (cancelIdle) { cancelIdle(); cancelIdle = null; }
    if (session) return Promise.resolve(session);
    if (opening) return opening;
    keep(true);
    opening = Promise.resolve().then(() => listen(handle)).then((s) => {
      session = s;
      opening = null;
      log('bar-listen', {});
      return s;
    }, (e) => {
      opening = null;
      keep(false);
      throw barError('BAR_LISTEN', 'could not listen for the bar (' + ((e && e.code) || 'error') + ')');
    });
    return opening;
  }

  function shut() {
    if (cancelIdle) { cancelIdle(); cancelIdle = null; }
    if (cancelMax) { cancelMax(); cancelMax = null; }
    recs.forEach((r) => {
      if (!r.settled && r.reject) fail(r, 'BAR_NO_READY');
      r.over = true;
      r.timers.forEach((c) => c());
      r.timers = [];
      if (r.live) { r.live.end(); r.live = null; }
    });
    recs.clear();
    current = null;
    if (session) {
      session.close();
      session = null;
      keep(false);
      log('bar-unlisten', {});
    }
  }

  /** Closes the port once nothing is in play any more. */
  function maybeShut() {
    let busy = false;
    recs.forEach((r) => { if (!r.over) busy = true; });
    if (busy || cancelIdle) return;
    cancelIdle = setTimer(() => { cancelIdle = null; shut(); }, IDLE_MS);
  }

  function launched() {
    if (cancelMax) cancelMax();
    cancelMax = setTimer(() => { cancelMax = null; shut(); }, SESSION_MAX_MS);
  }

  function addRec(kind, event) {
    const n = nonce();
    const rec = { nonce: n, code: Buffer.from(n, 'hex'), kind: kind, event: event, at: now(), ready: false, final: null, live: null, over: false, settled: false, won: false, onEnd: null, superseded: false, closeWanted: false, contact: false, timers: [] };
    recs.set(n, rec);
    return rec;
  }

  function over(rec) {
    let how = null;
    if (rec.kind === 'show' && !rec.over) {
      // A press is never left without an outcome (final review I1): one still unsettled here gets
      // its notification. Never reached by the paths above, which all settle first.
      if (!rec.settled && rec.reject) fail(rec, rec.superseded ? 'BAR_REPLACED' : 'BAR_ENDED');
      // How the last bar ended (diagnostics): its reason, the window going by itself, or replaced.
      how = rec.final || (rec.superseded ? 'replaced' : rec.gone ? 'window-gone' : 'ended');
      lastEnd = { how: how, afterMs: now() - rec.at, at: now() };
    }
    rec.over = true;
    rec.timers.forEach((c) => c());
    rec.timers = [];
    if (rec.live) { rec.live.end(); rec.live = null; }
    recs.delete(rec.nonce);
    if (current === rec) current = null;
    maybeShut();
    // A press the bar showed: how its bar ended (notify.js: a "stays" alert after an unanswered bar).
    if (how && rec.won && rec.onEnd) {
      const cb = rec.onEnd;
      rec.onEnd = null;
      try { cb(how); } catch (e) { log('bar-end-failed', {}); }
    }
  }

  /**
   * Asks the bar showing `rec` to close: over its live line (at once, or as soon as it connects).
   * A bar that said ready but has no live line is closed by a close relaunch instead.
   */
  function askClose(rec, reason) {
    rec.closeWanted = true;
    if (rec.live) { rec.live.send('close\n'); return; }
    if (!rec.ready) return;
    call(LAUNCH_URI, { id: BAR_APP_ID, params: { mode: 'close' } }).then(null, () => {});
    log('bar-close-launch', { why: reason });
  }

  /* ---------------- reports ---------------- */

  function report(rec, state, reason) {
    if (rec.over) return;
    if (rec.kind === 'check') {
      if (state === 'ready') rec.onReady();
      return;
    }
    if (state === 'ready') {
      if (rec.ready) return;
      rec.ready = true;
      rec.readyMs = now() - rec.at;
      if (rec.settled) {
        // Too late: this press has had its notification. Not two of them on screen.
        if (!rec.superseded) askClose(rec, 'late');
        return;
      }
      const left = EARLY_MS - (now() - rec.at);
      if (left <= 0) succeed(rec);
      else rec.timers.push(setTimer(() => succeed(rec), left));
      return;
    }
    if (rec.final) return; // one final report per launch
    rec.final = state + (reason ? '/' + reason : '');
    if (state === 'watch') watchRing(rec, reason);
    // Shown: Watch, or a close by a key, the 30 s or this service. Anything else before EARLY_MS
    // (the window closing by itself, an error) is not shown, and that press gets its notification.
    // After EARLY_MS the press is settled already and nothing changes.
    const shown = state === 'watch' || (state === 'closed' && SHOWN_CLOSES.indexOf(reason) >= 0);
    if (state === 'error') fail(rec, 'BAR_ERROR');
    else if (!rec.ready) fail(rec, 'BAR_NO_READY');
    else if (shown) succeed(rec);
    else fail(rec, 'BAR_EARLY');
    over(rec);
  }

  /**
   * Watch: the bar opens Ring itself. Ring is launched here once at most:
   * - at once, when the TV refused the bar's launch;
   * - when the bar couldn't tell (the TV answered late), only if Ring's page hasn't shown up within
   *   WATCH_WAIT_MS.
   */
  let pendingWatch = null;
  function watchRing(rec, reason) {
    if (reason !== 'launch-failed' && reason !== 'launch-unknown') return;
    if (pendingWatch) { pendingWatch(); pendingWatch = null; }
    const go = () => {
      pendingWatch = null;
      call(LAUNCH_URI, { id: RING_APP_ID, params: deps.launchParams(rec.event) }).then(null, (e) => {
        log('watch-launch-failed', { code: e && e.errorCode });
      });
    };
    if (reason === 'launch-failed') { go(); return; }
    if (pageVisible) return;
    pendingWatch = setTimer(() => { pendingWatch = null; if (!pageVisible) go(); }, WATCH_WAIT_MS);
  }

  function liveGone(rec, conn) {
    if (rec.live !== conn) return;
    rec.live = null;
    if (rec.over) return;
    if (rec.kind === 'check') { over(rec); return; }
    if (rec.final || rec.superseded) { over(rec); return; }
    // The window went without saying why: an overlay closing by itself.
    rec.gone = true;
    if (!rec.settled) fail(rec, 'BAR_EARLY');
    else log('bar-gone', { afterMs: now() - rec.at });
    over(rec);
  }

  function succeed(rec) {
    if (rec.settled) return;
    rec.settled = true;
    rec.won = true;
    failures = 0;
    if (avail !== 'available' || proof !== 'press') {
      const first = proof !== 'press';
      if (identity) worked = identity.firmware;
      setAvail('available', null, 'press');
      if (first) save('available');
    }
    lastPress = { result: 'bar', readyMs: rec.readyMs, at: now() };
    rec.resolve({ via: 'bar', readyMs: rec.readyMs });
  }

  function fail(rec, code) {
    if (rec.settled) return;
    rec.settled = true;
    // Only a bar that was launched and ran (it reached this service with its code), or a launch the
    // TV refused, counts toward turning the bar off. A client holding the port can force a
    // fallback, never that; nor can a press replaced by a newer one (the bar is busy with that).
    if (code !== 'BAR_REPLACED' && (rec.contact || code === 'BAR_LAUNCH_FAILED')) failures++;
    lastPress = { result: code, readyMs: rec.readyMs === undefined ? null : rec.readyMs, at: now() };
    if (failures >= FAILURES_OFF && avail !== 'unavailable') setAvail('unavailable', 'presses-failed');
    rec.reject(barError(code, 'the doorbell bar did not show'));
  }

  /* ---------------- the check ---------------- */

  /** { app, firmware, installed }: installed is false only when the TV says the bar app isn't there. */
  function getIdentity() {
    const app = stamp() || 'unknown';
    const installed = Promise.resolve()
      .then(() => call(LOAD_STATUS_URI, { appId: BAR_APP_ID }))
      .then((r) => !(r && r.exist === false), () => true);
    const firmware = Promise.resolve()
      .then(() => call(SYSINFO_URI, { keys: ['firmwareVersion', 'sdkVersion'] }))
      .then((r) => String((r && r.sdkVersion) || '?') + '/' + String((r && r.firmwareVersion) || '?'), () => 'unknown');
    return Promise.all([installed, firmware]).then((r) => ({ app: app, firmware: r[1], installed: r[0] }));
  }

  function save(result) {
    if (!store || !identity) return;
    Promise.resolve()
      .then(() => store.write({ app: identity.app, firmware: identity.firmware, result: result, at: now(), worked: worked }))
      .then(null, (e) => log('bar-save-failed', { code: e && e.code }));
  }

  /** At service start: the last check of this install, else a check (once the page is hidden). */
  function start() {
    if (checking) return checking;
    checking = getIdentity().then((id) => {
      identity = id;
      if (!id.installed) {
        setAvail('unavailable', 'not-installed', null);
        return;
      }
      return Promise.resolve()
        .then(() => (store ? store.read() : null))
        .then(null, () => null)
        .then((last) => {
          const same = !!last && last.app === id.app && last.firmware === id.firmware;
          // A record from before `worked` was kept: an "available" on this firmware counts.
          if (last && (last.worked === id.firmware || (last.worked === undefined && last.firmware === id.firmware && last.result === 'available'))) worked = id.firmware;
          if (same && last.result === 'available') {
            checkedAt = last.at || null;
            setAvail('available', null, 'cache');
            return;
          }
          if (same && last.result === 'unavailable' && worked !== id.firmware) {
            // This install failed its check: the check takes the remote's keys for about a second
            // over whatever is on, so it is tried again at most once a day, and only from here.
            checkedAt = last.at || null;
            const age = now() - (Number(last.at) || 0);
            setAvail('unavailable', 'check-failed', null);
            if (age < RECHECK_MS && age > -RECHECK_MS) return;
            retryOnly = true;
            checkWanted = true;
            setTimer(() => checkIfFree('start'), START_DELAY_MS);
            return;
          }
          // Not at once: the service often starts because Ring's page is opening, and the check never
          // runs over the open page (it waits until the page is hidden). Until then a press tries the bar.
          checkWanted = true;
          setAvail('unknown', 'check-waits');
          setTimer(() => checkIfFree('start'), START_DELAY_MS);
        });
    }).then(() => { checking = null; }, (e) => {
      checking = null;
      log('bar-check-error', { code: e && e.code });
    });
    return checking;
  }

  function runCheck() {
    checkWanted = false;
    retryOnly = false;
    setAvail('checking', null);
    return open().then(() => new Promise((resolve) => {
      const rec = addRec('check', null);
      let done = false;
      const finish = (ok, w) => {
        if (done) return;
        done = true;
        checkedAt = now();
        if (ok) {
          checkFailures = 0;
          worked = identity.firmware;
          setAvail('available', null, 'check');
        } else if (worked === identity.firmware && ++checkFailures < CHECK_RETRIES) {
          // The bar has come up on this firmware before: presses keep trying it (each falls back on
          // its own if it doesn't), and the check runs again when Ring is next hidden.
          log('bar-check-failed-retry', { why: w, failures: checkFailures });
          setAvail('unknown', 'check-failed-retry', null);
          checkWanted = true;
        } else setAvail('unavailable', w, null);
        save(ok ? 'available' : 'unavailable');
        if (!ok) over(rec);
        else if (!rec.live) over(rec);
        resolve();
      };
      rec.onReady = () => {
        checkReadyMs = now() - rec.at;
        finish(true);
      };
      rec.timers.push(setTimer(() => finish(false, 'check-no-ready'), CHECK_READY_MS));
      launched();
      call(LAUNCH_URI, { id: BAR_APP_ID, params: { mode: 'check', report: { port: session.port, nonce: rec.nonce } } })
        .then(null, (e) => {
          log('bar-check-launch-refused', { code: e && e.errorCode });
          finish(false, 'launch-refused');
        });
    }), () => {
      checkedAt = now();
      setAvail('unavailable', 'listen-failed', null);
    });
  }

  /* ---------------- presses ---------------- */

  /** Whether a press should try the bar at all. */
  function wanted() {
    return avail !== 'unavailable';
  }

  /**
   * Shows the bar for `event` ({ dingId, cameraId, cameraName, kind, at }). Resolves { via: 'bar' }
   * once the bar is ready and still up EARLY_MS after its launch (or closed by a key before then);
   * rejects BAR_UNAVAILABLE, BAR_NO_LOGIN, BAR_LISTEN, BAR_LAUNCH_FAILED, BAR_NO_READY, BAR_EARLY,
   * BAR_ERROR, BAR_REPLACED (a press for another camera came before this one's bar was up):
   * the caller shows the notification instead. Every press settles exactly once.
   * opts.onEnd(how): for a press the bar showed, called once when its bar has gone, with how it
   * ended: 'closed/timeout' (its 30 s ran out: nobody pressed Watch or Back), 'closed/back',
   * 'closed/service', 'watch/<reason>', 'replaced', 'window-gone' or 'ended'.
   */
  function show(event, opts) {
    const waitCheck = checking || Promise.resolve();
    return waitCheck.then(() => {
      if (avail === 'unavailable') throw barError('BAR_UNAVAILABLE', 'the doorbell bar is not used on this TV');
      if (failNextPress) {
        failNextPress = false;
        throw barError('BAR_TEST_OFF', 'the doorbell bar was switched off for this simulated press');
      }
      return Promise.resolve()
        .then(() => deps.access())
        .then((a) => {
          if (!a || typeof a.accessToken !== 'string' || !a.accessToken || typeof a.hardwareId !== 'string' || !a.hardwareId) throw new Error('no login');
          return a;
        })
        .then(null, () => { throw barError('BAR_NO_LOGIN', 'no Ring login for the bar'); })
        .then((a) => open().then(() => a))
        .then((a) => new Promise((resolve, reject) => {
          const rec = addRec('show', event);
          rec.resolve = resolve;
          rec.reject = reject;
          rec.onEnd = opts && typeof opts.onEnd === 'function' ? opts.onEnd : null;
          if (current && current !== rec) {
            // One bar at a time: this launch replaces what the window shows.
            const prev = current;
            prev.superseded = true;
            if (prev.ready && !prev.settled) succeed(prev);
            else if (!prev.settled && Number(prev.event.cameraId) === Number(event.cameraId)) {
              // The same doorbell again before its bar was up: this launch shows it (and falls back
              // for it if it can't), so not a second notification for the same door.
              prev.settled = true;
              prev.resolve({ via: 'bar', readyMs: null, merged: true });
            } else if (!prev.settled) {
              // Another camera before this one's bar was up (a ding and motion in one poll, say): the
              // window follows the new launch, so that press gets its notification now (final
              // review I1: it was left with neither).
              fail(prev, 'BAR_REPLACED');
            }
            over(prev);
          }
          current = rec;
          rec.timers.push(setTimer(() => {
            if (rec.ready) return;
            fail(rec, 'BAR_NO_READY');
            if (rec.superseded) { over(rec); return; }
            // It may still turn up: not two of them on screen. Kept until it does, or the session ends.
            askClose(rec, 'no-ready');
          }, READY_MS));
          launched();
          const params = {
            mode: 'show',
            cameraId: Number(event.cameraId),
            cameraName: typeof event.cameraName === 'string' ? event.cameraName : '',
            kind: event.kind === 'motion' ? 'motion' : 'ding',
            at: Number(event.at) || now(),
            access: { token: a.accessToken, hardwareId: a.hardwareId },
            report: { port: session.port, nonce: rec.nonce },
          };
          call(LAUNCH_URI, { id: BAR_APP_ID, params: params }).then(null, (e) => {
            log('bar-launch-refused', { code: e && e.errorCode });
            fail(rec, 'BAR_LAUNCH_FAILED');
            over(rec);
          });
        }));
    });
  }

  /** Closes the bar if one is up (Ring's page became visible, or Log out). */
  function close(reason) {
    if (current && !current.over) {
      const rec = current;
      if (rec.ready && !rec.settled) succeed(rec);
      askClose(rec, reason);
      log('bar-close', { why: reason });
    }
  }

  /** The Ring page was shown or hidden: a shown page closes the bar; a hidden one may run the check. */
  function setPageVisible(v) {
    pageVisible = v === true;
    // Ring's page is up: a Watch launch this service was holding back is not needed.
    if (pageVisible && pendingWatch) { pendingWatch(); pendingWatch = null; }
    if (pageVisible) close('ring');
    else checkIfFree('hidden');
  }

  /**
   * Runs a wanted check unless the Ring page is visible, the screen is off or one is running.
   * trigger: 'start' (the timer after a service start), 'hidden' (the Ring page was hidden) or
   * 'screen' (the screen was off a minute ago). A re-run of a failed check runs from 'start' only,
   * and not at all in this process if the page is up then.
   */
  function checkIfFree(trigger) {
    if (!checkWanted || checking || avail === 'checking') return;
    if (retryOnly) {
      if (trigger !== 'start') return;
      if (pageVisible) { checkWanted = false; return; }
    }
    if (pageVisible) return;
    checking = Promise.resolve()
      .then(() => screenOn())
      .then((on) => on !== false, () => true)
      .then((on) => {
        if (!on) {
          // Never over a TV in standby: looked at again later (one wait at a time).
          if (!cancelScreenWait) {
            cancelScreenWait = setTimer(() => { cancelScreenWait = null; checkIfFree(retryOnly ? 'start' : 'screen'); }, SCREEN_WAIT_MS);
          }
          return null;
        }
        if (!checkWanted || pageVisible) return null;
        return runCheck();
      })
      .then(() => { checking = null; }, () => { checking = null; });
  }

  function status() {
    return {
      state: avail,
      why: why,
      proof: proof,
      checkedAt: checkedAt,
      checkReadyMs: checkReadyMs,
      failures: failures,
      lastPress: lastPress,
      lastEnd: lastEnd,
      showing: !!(current && !current.over),
      app: identity ? identity.app : null,
      firmware: identity ? identity.firmware : null,
    };
  }

  /** On-TV checks only: the next press falls back as if the bar were unavailable (BAR_TEST_OFF). */
  function failNext() {
    failNextPress = true;
  }

  return { start: start, wanted: wanted, show: show, close: close, setPageVisible: setPageVisible, status: status, failNext: failNext };
}

module.exports = {
  createBarRoute: createBarRoute,
  httpListen: httpListen,
  readStamp: readStamp,
  STAMP_FILE: STAMP_FILE,
  WATCH_WAIT_MS: WATCH_WAIT_MS,
  REQUEST_MS: REQUEST_MS,
  BAR_APP_ID: BAR_APP_ID,
  READY_MS: READY_MS,
  EARLY_MS: EARLY_MS,
  CHECK_READY_MS: CHECK_READY_MS,
  START_DELAY_MS: START_DELAY_MS,
  RECHECK_MS: RECHECK_MS,
  CHECK_RETRIES: CHECK_RETRIES,
  SCREEN_WAIT_MS: SCREEN_WAIT_MS,
  IDLE_MS: IDLE_MS,
  SESSION_MAX_MS: SESSION_MAX_MS,
  FAILURES_OFF: FAILURES_OFF,
};
