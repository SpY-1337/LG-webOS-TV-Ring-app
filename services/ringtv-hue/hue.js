/* Ring for LG TV, Hue bridge transport. Plain CommonJS, ES2017 only (Node 8.12 on webOS 5,
 * Node 12 on webOS 22+): nothing newer than ES2017 and no Node 9+ APIs; build/check-legacy.mjs
 * (checkServiceSource) lists what is banned. Built-in modules only. The pin uses sha256(cert.raw).
 *
 * Every connection to the bridge is pinned: the leaf certificate's SHA-256 (of its DER) must equal
 * the stored fingerprint and its CN must equal the bridge id. Both are checked on secureConnect,
 * before a single byte of the request is written. Verified sockets are kept alive and reused.
 * The app key is never logged and never put into an error message. */
'use strict';
var tls = require('tls');
var https = require('https');
var url = require('url');
var crypto = require('crypto');
var dgram = require('dgram');
var mdns = require('./mdns.js');

var TIMEOUT_MS = 6000;
var IDLE_MS = 20000;
var MAX_IDLE = 3;
var FRESH_MS = 1000;

function hueError(code, message) {
  var e = new Error(message || code);
  e.code = code;
  return e;
}

function normPin(p) {
  return String(p || '').replace(/:/g, '').toLowerCase();
}

function certInfo(sock) {
  var cert = sock.getPeerCertificate();
  var fingerprint = cert && cert.raw ? crypto.createHash('sha256').update(cert.raw).digest('hex') : '';
  var cn = cert && cert.subject ? String(cert.subject.CN || '') : '';
  return { fingerprint: fingerprint, cn: cn };
}

/**
 * Opens a TLS connection to `t.ip`. With `t.fingerprint` set, resolves only when the leaf
 * certificate matches it and its CN equals `t.id` (case-insensitive); otherwise the socket is
 * destroyed and the promise rejects with PIN_MISMATCH or CN_MISMATCH. Nothing is ever written
 * before this check. With `probe` true no pin is required (first contact while pairing).
 */
function connect(t, probe) {
  return new Promise(function (resolve, reject) {
    var done = false;
    var sock = tls.connect({ host: t.ip, port: t.port || 443, rejectUnauthorized: false });
    function fail(e) {
      if (done) return;
      done = true;
      sock.destroy();
      reject(e);
    }
    sock.setTimeout(t.timeoutMs || TIMEOUT_MS, function () { fail(hueError('TIMEOUT', 'bridge did not answer')); });
    // A socket must never be without an error listener: an unhandled error would end the service.
    sock.on('error', function (e) { fail(hueError('UNREACHABLE', 'bridge unreachable (' + (e && e.code ? e.code : 'error') + ')')); });
    sock.once('secureConnect', function () {
      if (done) return;
      var info = certInfo(sock);
      if (!probe) {
        var want = normPin(t.fingerprint);
        if (!want || info.fingerprint !== want) return fail(hueError('PIN_MISMATCH', 'bridge certificate does not match'));
        if (info.cn.toLowerCase() !== String(t.id || '').toLowerCase()) return fail(hueError('CN_MISMATCH', 'bridge name does not match'));
      }
      done = true;
      sock.setTimeout(0);
      sock.removeAllListeners('timeout');
      resolve({ sock: sock, fingerprint: info.fingerprint, cn: info.cn });
    });
  });
}

/** Reads the certificate of whatever answers at `ip` (no request is sent). */
function probe(ip, port) {
  return connect({ ip: ip, port: port }, true).then(function (c) {
    c.sock.destroy();
    return { fingerprint: c.fingerprint, cn: c.cn };
  });
}

function indexOfCrlf(buf, from) {
  for (var i = from; i < buf.length - 1; i++) if (buf[i] === 13 && buf[i + 1] === 10) return i;
  return -1;
}

/** Decodes a chunked body. Returns the body, or null while it is incomplete. */
function dechunk(buf) {
  var parts = [];
  var pos = 0;
  for (;;) {
    var eol = indexOfCrlf(buf, pos);
    if (eol < 0) return null;
    var size = parseInt(buf.slice(pos, eol).toString('latin1').split(';')[0].trim(), 16);
    if (isNaN(size)) throw hueError('BAD_REPLY', 'bad chunk');
    pos = eol + 2;
    if (size === 0) {
      // Optional trailers, then an empty line.
      for (;;) {
        var e2 = indexOfCrlf(buf, pos);
        if (e2 < 0) return null;
        if (e2 === pos) return Buffer.concat(parts);
        pos = e2 + 2;
      }
    }
    if (buf.length < pos + size + 2) return null;
    parts.push(buf.slice(pos, pos + size));
    pos += size + 2;
  }
}

/**
 * One HTTP/1.1 exchange over an open socket. Resolves { status, text, keepAlive }.
 * A failure before any response byte arrived is marked `noBytes` (safe to retry on a new socket).
 */
function exchange(sock, host, method, path, body, timeoutMs) {
  return new Promise(function (resolve, reject) {
    var data = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    var head = method + ' ' + path + ' HTTP/1.1\r\nHost: ' + host + '\r\nAccept: application/json\r\nConnection: keep-alive\r\n';
    if (data) head += 'Content-Type: application/json\r\nContent-Length: ' + data.length + '\r\n';
    else if (method === 'POST' || method === 'PUT') head += 'Content-Length: 0\r\n';
    head += '\r\n';
    var buf = Buffer.alloc(0);
    var parsed = null; // { status, headersEnd, length, chunked, close }
    var finished = false;

    function cleanup() {
      finished = true;
      clearTimeout(timer);
      sock.removeListener('data', onData);
      sock.removeListener('end', onEnd);
      sock.removeListener('close', onEnd);
      sock.removeListener('error', onError);
    }
    function fail(code, msg) {
      if (finished) return;
      cleanup();
      var e = hueError(code, msg);
      e.noBytes = buf.length === 0;
      reject(e);
    }
    function complete(bodyBuf, keepAlive) {
      if (finished) return;
      cleanup();
      resolve({ status: parsed.status, text: bodyBuf.toString('utf8'), keepAlive: keepAlive });
    }
    function check() {
      if (!parsed) {
        var end = -1;
        for (var i = 0; i < buf.length - 3; i++) {
          if (buf[i] === 13 && buf[i + 1] === 10 && buf[i + 2] === 13 && buf[i + 3] === 10) { end = i; break; }
        }
        if (end < 0) return;
        var lines = buf.slice(0, end).toString('latin1').split('\r\n');
        var m = /^HTTP\/1\.[01] (\d{3})/.exec(lines[0]);
        if (!m) return fail('BAD_REPLY', 'bad status line');
        var h = {};
        for (var j = 1; j < lines.length; j++) {
          var k = lines[j].indexOf(':');
          if (k > 0) h[lines[j].slice(0, k).trim().toLowerCase()] = lines[j].slice(k + 1).trim();
        }
        parsed = {
          status: Number(m[1]),
          headersEnd: end + 4,
          length: h['content-length'] !== undefined ? Number(h['content-length']) : -1,
          chunked: /chunked/i.test(h['transfer-encoding'] || ''),
          close: /close/i.test(h.connection || '') || /^HTTP\/1\.0/.test(lines[0]),
        };
      }
      var rest = buf.slice(parsed.headersEnd);
      if (parsed.chunked) {
        var b;
        try { b = dechunk(rest); } catch (e) { return fail('BAD_REPLY', 'bad chunked body'); }
        if (b) complete(b, !parsed.close);
      } else if (parsed.length >= 0) {
        if (rest.length >= parsed.length) complete(rest.slice(0, parsed.length), !parsed.close);
      }
      // Otherwise the body runs until the connection closes (onEnd).
    }
    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      check();
    }
    function onEnd() {
      if (finished) return;
      if (parsed && !parsed.chunked && parsed.length < 0) return complete(buf.slice(parsed.headersEnd), false);
      fail('CLOSED', 'bridge closed the connection');
    }
    function onError() { fail('UNREACHABLE', 'connection lost'); }
    var timer = setTimeout(function () { fail('TIMEOUT', 'bridge did not answer'); sock.destroy(); }, timeoutMs || TIMEOUT_MS);

    sock.on('data', onData);
    sock.on('end', onEnd);
    sock.on('close', onEnd);
    sock.on('error', onError);
    sock.write(data ? Buffer.concat([Buffer.from(head, 'latin1'), data]) : Buffer.from(head, 'latin1'));
  });
}

/* ---- pool of verified, kept-alive sockets per bridge ---- */

var pools = {};

function poolKey(t) {
  return t.ip + '|' + (t.port || 443) + '|' + normPin(t.fingerprint) + '|' + String(t.id || '').toLowerCase();
}

/** A kept socket, or null. `maxAgeMs`: only one released at most that long ago. */
function takeIdle(t, maxAgeMs) {
  var p = pools[poolKey(t)];
  while (p && p.length) {
    var c = p.pop();
    c.detach();
    if (!c.sock.destroyed && c.sock.writable && Date.now() - c.at <= maxAgeMs) return c;
    c.sock.destroy();
  }
  return null;
}

function putIdle(t, sock) {
  var key = poolKey(t);
  var p = pools[key] || (pools[key] = []);
  if (p.length >= MAX_IDLE) { sock.destroy(); return; }
  var entry = { sock: sock, detach: null, at: Date.now() };
  function drop() {
    entry.detach();
    var i = p.indexOf(entry);
    if (i >= 0) p.splice(i, 1);
    sock.destroy();
  }
  var timer = setTimeout(drop, IDLE_MS);
  if (timer.unref) timer.unref();
  sock.on('end', drop);
  sock.on('close', drop);
  sock.on('error', drop);
  sock.on('data', drop); // unsolicited bytes: not a clean idle socket
  entry.detach = function () {
    clearTimeout(timer);
    sock.removeListener('end', drop);
    sock.removeListener('close', drop);
    sock.removeListener('error', drop);
    sock.removeListener('data', drop);
  };
  p.push(entry);
}

/** Closes every kept-alive socket (tests). */
function closeAll() {
  Object.keys(pools).forEach(function (k) {
    pools[k].forEach(function (c) { c.detach(); c.sock.destroy(); });
    delete pools[k];
  });
}

/**
 * One pinned request. `t` = { ip, id, fingerprint, port?, timeoutMs? }; `path` is the full path
 * (e.g. '/api/<key>/lights'). Resolves { status, json }.
 */
function request(t, method, path, body) {
  // GET, PUT and DELETE may be sent again; a POST may have created something, so it never is,
  // and it only rides a kept socket that was in use a moment ago (not one the bridge may close).
  var repeatable = method !== 'POST';
  function attempt(reused) {
    var got = reused ? Promise.resolve({ sock: reused.sock }) : connect(t, false);
    return got.then(function (c) {
      return exchange(c.sock, t.ip, method, path, body, t.timeoutMs).then(function (res) {
        if (res.keepAlive) putIdle(t, c.sock);
        else c.sock.destroy();
        var json = null;
        try { json = JSON.parse(res.text); } catch (e) { json = null; }
        return { status: res.status, json: json };
      }, function (e) {
        c.sock.destroy();
        // A reused socket that the bridge had already closed: try once more on a fresh one.
        if (reused && e.noBytes && repeatable) return attempt(null);
        throw e;
      });
    });
  }
  return attempt(takeIdle(t, repeatable ? IDLE_MS : FRESH_MS));
}

/** The Hue v1 API for one paired bridge: get/put/post/del with paths under /api/<key>. */
function bridgeApi(bridge, opts) {
  var t = { ip: bridge.ip, id: bridge.id, fingerprint: bridge.fingerprint, port: bridge.port, timeoutMs: opts && opts.timeoutMs };
  var base = '/api/' + bridge.key;
  function call(method, path, body) {
    return request(t, method, base + path, body).then(function (r) {
      if (r.status !== 200 || r.json === null) throw hueError('HTTP_' + r.status, 'bridge answered ' + r.status);
      // An unauthorised key comes back as [{ error: { type: 1 } }].
      if (Array.isArray(r.json) && r.json[0] && r.json[0].error && r.json[0].error.type === 1) throw hueError('UNAUTHORISED', 'the bridge no longer accepts this app');
      return r.json;
    });
  }
  return {
    get: function (p) { return call('GET', p); },
    put: function (p, b) { return call('PUT', p, b); },
    post: function (p, b) { return call('POST', p, b); },
    del: function (p) { return call('DELETE', p); },
  };
}

/* ---- discovery and pairing ---- */

/** How long the local searches (mDNS and SSDP, together) listen for bridges. */
var SSDP_MS = 3000;
/** Once a bridge has answered (either search), how long to wait for any other before answering. */
var SSDP_SETTLE_MS = 500;
/** How long Philips' discovery service may stay silent before it counts as failed. */
var CLOUD_MS = 8000;
var SSDP_ADDRESS = '239.255.255.250';
var SSDP_PORT = 1900;
var MDNS_ADDRESS = '224.0.0.251';
var MDNS_PORT = 5353;
var IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * One local UDP search: `o.packet` sent twice (UDP may be lost) from an ephemeral port to
 * `o.host`:`o.port`, answers to that same socket parsed by `o.parse(msg, rinfo)` into
 * [{ id, ip }] (deduplicated by id, case aside). Ends after `o.wait` ms, on a socket error, when
 * both sends fail to go out, or on stop(). Never throws: a socket that cannot be made, bound or
 * used counts as none found. `o.onHit()` is called when a bridge is first found.
 * Returns { found, stop, ended } (`ended`: a promise of `found`).
 */
function udpSearch(o) {
  var found = [];
  var sock = null;
  var timer = null;
  var done = false;
  var end;
  var ended = new Promise(function (r) { end = r; });
  function finish() {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    try { if (sock) sock.close(); } catch (e) { /* already closed */ }
    end(found);
  }
  var search = { found: found, stop: finish, ended: ended };
  try {
    sock = o.lib.createSocket({ type: 'udp4', reuseAddr: true });
  } catch (e) {
    finish();
    return search;
  }
  // A socket must never be without an error listener: an unhandled error would end the service.
  // A send that fails reports it to its callback; any other socket error ends the search.
  try {
    sock.on('error', finish);
    sock.on('message', function (msg, rinfo) {
      if (done) return;
      var got;
      try { got = o.parse(msg, rinfo) || []; } catch (e) { got = []; } // a malformed answer: none found in it
      got.forEach(function (b) {
        var key = String(b.id).toLowerCase();
        if (found.some(function (x) { return String(x.id).toLowerCase() === key; })) return;
        found.push(b);
        if (found.length === 1 && o.onHit) o.onHit();
      });
    });
  } catch (e) {
    finish();
    return search;
  }
  timer = setTimeout(finish, o.wait);
  try {
    // Port 0: an ephemeral port the answers come back to (never 5353 or 1900; no group joined).
    sock.bind(0, function () {
      if (done) return;
      try { sock.setMulticastTTL(o.ttl); } catch (e) { /* the default will do */ }
      // Only when both fail to go out is the search over (none found): one transient failure is
      // not the end of it.
      var failed = 0;
      var sendFailed = function () { if (++failed >= 2) finish(); };
      [0, 400].forEach(function (delay) {
        setTimeout(function () {
          if (done) return;
          try {
            sock.send(o.packet, 0, o.packet.length, o.port, o.host, function (err) { if (err) sendFailed(); });
          } catch (e) {
            sendFailed();
          }
        }, delay);
      });
    });
  } catch (e) {
    finish();
  }
  return search;
}

/** An SSDP answer from a Hue Bridge: its `hue-bridgeid` header ({ id (upper case, as sent), ip }). */
function parseSsdp(msg, rinfo) {
  var m = /(?:^|\r?\n)hue-bridgeid:[ \t]*([0-9a-z]+)[ \t]*(?:\r?\n|$)/i.exec(String(msg));
  if (!m || !rinfo || !IPV4.test(String(rinfo.address))) return [];
  return [{ id: m[1].toUpperCase(), ip: String(rinfo.address) }];
}

function ssdpSearch(opts, onHit) {
  return udpSearch({
    lib: opts.dgram || dgram,
    wait: opts.ssdpMs || SSDP_MS,
    host: opts.ssdpAddress || SSDP_ADDRESS,
    port: opts.ssdpPort || SSDP_PORT,
    ttl: 2,
    onHit: onHit,
    parse: parseSsdp,
    packet: Buffer.from([
      'M-SEARCH * HTTP/1.1',
      'HOST: ' + SSDP_ADDRESS + ':' + SSDP_PORT,
      'MAN: "ssdp:discover"',
      'MX: 2',
      'ST: ssdp:all',
      '', '',
    ].join('\r\n'), 'latin1'),
  });
}

/* ---- mDNS (RFC 6762/6763): a one-shot query, answered straight back to the asking port; the
 * query and the reader of its answer are in mdns.js ---- */

function mdnsSearch(opts, onHit) {
  return udpSearch({
    lib: opts.mdnsDgram || opts.dgram || dgram,
    wait: opts.mdnsMs || opts.ssdpMs || SSDP_MS,
    host: opts.mdnsAddress || MDNS_ADDRESS,
    port: opts.mdnsPort || MDNS_PORT,
    ttl: 255,
    onHit: onHit,
    parse: mdns.parseMdns,
    packet: mdns.mdnsQuery(mdns.MDNS_SERVICE),
  });
}

/**
 * The local searches, together in one window: an mDNS query for `_hue._tcp.local` (bridges with
 * newer firmware, such as the BSB003, answer only this) and an SSDP M-SEARCH (older bridges answer
 * it with a `hue-bridgeid` header). Resolves [{ id, ip }], merged and deduplicated by id (case
 * aside; mDNS's lower-case id kept). It resolves about SSDP_SETTLE_MS after the first bridge
 * answers either, else when both windows end. Never rejects: a socket error, a malformed answer or
 * multicast refused counts as none found from that search. `opts` (tests only): ssdpAddress,
 * ssdpPort, ssdpMs, dgram (both searches' sockets, unless) mdnsDgram, mdnsAddress, mdnsPort, mdnsMs.
 */
function localDiscover(opts) {
  return new Promise(function (resolve) {
    var settle = null;
    var done = false;
    var searches = [];
    function finish() {
      if (done) return;
      done = true;
      if (settle) clearTimeout(settle);
      searches.forEach(function (s) { s.stop(); });
      var out = [];
      searches.forEach(function (s) {
        s.found.forEach(function (b) {
          var key = String(b.id).toLowerCase();
          if (!out.some(function (x) { return String(x.id).toLowerCase() === key; })) out.push({ id: b.id, ip: b.ip });
        });
      });
      resolve(out);
    }
    // A bridge answered: give any other a moment, then answer (Connect need not wait 3 s).
    var onHit = function () { if (!settle && !done) settle = setTimeout(finish, SSDP_SETTLE_MS); };
    searches.push(mdnsSearch(opts, onHit));
    searches.push(ssdpSearch(opts, onHit));
    Promise.all(searches.map(function (s) { return s.ended; })).then(finish);
  });
}

/**
 * The Hue Bridges on this network, [{ id, ip }]: first the local searches (mDNS and SSDP in the same
 * window), then, only if they find none, Philips' discovery service (which allows about one lookup
 * per 15 minutes per home). Rejects DISCOVERY_FAILED when all fail (Settings then asks for the IP
 * address). The time this can take (SSDP_MS + CLOUD_MS, plus a cold start) is covered by the
 * app's DISCOVER_MS.
 */
function discover(opts) {
  opts = opts || {};
  return localDiscover(opts).then(function (found) {
    return found.length ? found : cloudDiscover(opts);
  });
}


/**
 * Where `bridge` (a paired one) is now: the local searches only (mDNS and SSDP; never the cloud),
 * after its address stopped answering (a router restart gave it another one by DHCP). Resolves the
 * ip a search found for the same bridge id, but a new one only once a pinned connection there
 * (the stored certificate fingerprint, and the bridge id as its name) has succeeded; no request is
 * sent. Resolves null when it is not found, or what answers there is not this bridge.
 * `opts` (tests only): as localDiscover's, plus `port`.
 */
function relocate(bridge, opts) {
  opts = opts || {};
  var want = String(bridge.id).toLowerCase();
  return localDiscover(opts).then(function (found) {
    var hit = found.filter(function (b) { return String(b.id).toLowerCase() === want && IPV4.test(String(b.ip)); })[0];
    if (!hit) return null;
    if (hit.ip === bridge.ip) return hit.ip;
    var t = { ip: hit.ip, port: opts.port, id: bridge.id, fingerprint: bridge.fingerprint, timeoutMs: opts.timeoutMs };
    return connect(t, false).then(function (c) {
      c.sock.destroy();
      return hit.ip;
    }, function () { return null; });
  });
}

/**
 * Philips' discovery service: [{ id, ip }]. Uses normal certificate checks (`ca`/`servername`
 * only for tests). Node 8 has only https.get(options, callback), hence url.parse.
 */
function cloudDiscover(opts) {
  opts = opts || {};
  var options = Object.assign(url.parse(opts.url || 'https://discovery.meethue.com/'), { headers: { Accept: 'application/json' } });
  if (opts.ca) options.ca = opts.ca;
  if (opts.servername) options.servername = opts.servername;
  return new Promise(function (resolve, reject) {
    var req = https.get(options, function (res) {
      var chunks = [];
      res.on('data', function (c) { chunks.push(c); });
      res.on('end', function () {
        var list;
        try { list = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (e) { list = null; }
        if (res.statusCode !== 200 || !Array.isArray(list)) return reject(hueError('DISCOVERY_FAILED', 'discovery answered ' + res.statusCode));
        resolve(list.filter(function (b) { return b && b.internalipaddress; }).map(function (b) {
          return { id: String(b.id || '').toLowerCase(), ip: String(b.internalipaddress) };
        }));
      });
    });
    req.on('error', function () { reject(hueError('DISCOVERY_FAILED', 'discovery unreachable')); });
    req.setTimeout(CLOUD_MS, function () { req.abort(); reject(hueError('DISCOVERY_FAILED', 'discovery timed out')); });
  });
}

/** Certificates seen while pairing, per IP (trust on first use, kept for one pairing window). */
var firstSeen = {};

/**
 * One pairing attempt. First contact reads the certificate (trust on first use), checks that its
 * name equals the bridge id from the unauthenticated /api/config, then asks for an app key.
 * Resolves { status: 'waiting' } while the link button has not been pressed, or
 * { status: 'paired', bridge: { ip, id, key, fingerprint } }.
 */
function pair(ip, opts) {
  opts = opts || {};
  var port = opts.port;
  var seen = firstSeen[ip];
  var first = seen && Date.now() - seen.at < 120000 ? Promise.resolve(seen) : probe(ip, port).then(function (c) {
    var s = { fingerprint: c.fingerprint, cn: c.cn, at: Date.now() };
    firstSeen[ip] = s;
    return s;
  });
  return first.then(function (cert) {
    // Found by discovery: the certificate must also carry the id discovery gave.
    if (opts.expectId && cert.cn.toLowerCase() !== String(opts.expectId).toLowerCase()) {
      delete firstSeen[ip];
      throw hueError('CN_MISMATCH', 'this is not the Hue Bridge that was found');
    }
    var t = { ip: ip, port: port, id: cert.cn, fingerprint: cert.fingerprint, timeoutMs: opts.timeoutMs };
    return request(t, 'GET', '/api/config').then(function (cfg) {
      var id = cfg.json && cfg.json.bridgeid ? String(cfg.json.bridgeid).toLowerCase() : '';
      if (!id || id !== cert.cn.toLowerCase()) {
        delete firstSeen[ip];
        throw hueError('CN_MISMATCH', 'this is not a Hue Bridge');
      }
      return request(t, 'POST', '/api', { devicetype: opts.devicetype || 'ringtv#lgtv', generateclientkey: true }).then(function (r) {
        var first0 = Array.isArray(r.json) ? r.json[0] : null;
        if (first0 && first0.error && first0.error.type === 101) return { status: 'waiting' };
        if (first0 && first0.success && first0.success.username) {
          delete firstSeen[ip];
          return { status: 'paired', bridge: { ip: ip, id: id, key: String(first0.success.username), fingerprint: cert.fingerprint } };
        }
        throw hueError('PAIR_FAILED', 'the bridge refused to pair');
      });
    });
  });
}

module.exports = {
  connect: connect,
  probe: probe,
  request: request,
  bridgeApi: bridgeApi,
  discover: discover,
  relocate: relocate,
  SSDP_MS: SSDP_MS,
  CLOUD_MS: CLOUD_MS,
  pair: pair,
  closeAll: closeAll,
  hueError: hueError,
  _dechunk: dechunk,
};
