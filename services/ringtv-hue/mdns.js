/* Ring for LG TV, mDNS (RFC 6762/6763) for finding a Hue Bridge: the one-shot query and a reader for
 * the answer (PTR, SRV, TXT, A, with name compression). Plain CommonJS, ES2017 only (Node 8.12 on
 * webOS 5), no modules at all. Every malformed answer throws (BAD_REPLY): the caller counts it as
 * none found. Used by hue.js (discovery). */
'use strict';

/** The service Hue Bridges announce over mDNS (the BSB003 answers this, and not SSDP). */
var MDNS_SERVICE = '_hue._tcp.local';
var IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** A DNS query for PTR `name`, class IN with the QU bit (unicast answer wanted). */
function mdnsQuery(name) {
  var parts = [];
  var head = Buffer.alloc(12);
  head.writeUInt16BE(0, 0); // id (mDNS ignores it)
  head.writeUInt16BE(0, 2); // a standard query
  head.writeUInt16BE(1, 4); // one question
  parts.push(head);
  name.split('.').forEach(function (label) {
    var b = Buffer.from(label, 'utf8');
    parts.push(Buffer.from([b.length]), b);
  });
  var tail = Buffer.alloc(5);
  tail.writeUInt8(0, 0); // the root label
  tail.writeUInt16BE(12, 1); // PTR
  tail.writeUInt16BE(0x8001, 3); // IN, QU
  parts.push(tail);
  return Buffer.concat(parts);
}

function dnsError() {
  var e = new Error('bad mDNS answer');
  e.code = 'BAD_REPLY';
  return e;
}

/** A (possibly compressed) name at `off`: { name, next } (next: the byte after it where it sits). */
function readName(buf, off) {
  var labels = [];
  var pos = off;
  var next = -1;
  var jumps = 0;
  for (;;) {
    if (pos >= buf.length) throw dnsError();
    var len = buf[pos];
    if (len === 0) { pos += 1; break; }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) throw dnsError();
      var ptr = ((len & 0x3f) << 8) | buf[pos + 1];
      // A pointer only ever points back (so it can never loop), and not too often.
      if (ptr >= pos || ++jumps > 32) throw dnsError();
      if (next < 0) next = pos + 2;
      pos = ptr;
      continue;
    }
    if (len & 0xc0) throw dnsError(); // reserved label types
    if (pos + 1 + len > buf.length || labels.length >= 127) throw dnsError();
    labels.push(buf.toString('utf8', pos + 1, pos + 1 + len));
    pos += 1 + len;
  }
  return { name: labels.join('.'), next: next >= 0 ? next : pos };
}

/** The records of a DNS answer (answers, authority and additional): [{ name, type, data }]. Throws if malformed. */
function dnsRecords(buf) {
  if (!buf || buf.length < 12) throw dnsError();
  if (!(buf.readUInt16BE(2) & 0x8000)) throw dnsError(); // a query, not an answer
  var qd = buf.readUInt16BE(4);
  var count = buf.readUInt16BE(6) + buf.readUInt16BE(8) + buf.readUInt16BE(10);
  var pos = 12;
  for (var q = 0; q < qd; q++) {
    pos = readName(buf, pos).next + 4;
    if (pos > buf.length) throw dnsError();
  }
  var out = [];
  for (var i = 0; i < count; i++) {
    var n = readName(buf, pos);
    pos = n.next;
    if (pos + 10 > buf.length) throw dnsError();
    var type = buf.readUInt16BE(pos);
    var len = buf.readUInt16BE(pos + 8);
    var start = pos + 10;
    var end = start + len;
    if (end > buf.length) throw dnsError();
    var data = null;
    if (type === 12) {
      data = readName(buf, start).name; // PTR
    } else if (type === 33) {
      if (len < 7) throw dnsError(); // SRV: priority, weight, port, target
      data = { port: buf.readUInt16BE(start + 4), target: readName(buf, start + 6).name };
    } else if (type === 16) {
      data = []; // TXT: length-prefixed strings
      for (var p = start; p < end;) {
        var l = buf[p];
        if (p + 1 + l > end) throw dnsError();
        data.push(buf.toString('utf8', p + 1, p + 1 + l));
        p += 1 + l;
      }
    } else if (type === 1) {
      if (len !== 4) throw dnsError(); // A
      data = buf[start] + '.' + buf[start + 1] + '.' + buf[start + 2] + '.' + buf[start + 3];
    }
    out.push({ name: n.name, type: type, data: data });
    pos = end;
  }
  return out;
}

/**
 * Hue Bridges in an mDNS answer: each `_hue._tcp.local` instance (by its PTR, or a TXT/SRV under the
 * service), its id from the TXT `bridgeid` (lower case, as HueBridge.id), its address from the A
 * record of the SRV target, else the sender's. Throws if the packet is malformed.
 */
function parseMdns(msg, rinfo) {
  var rrs = dnsRecords(msg);
  var lc = function (s) { return String(s || '').toLowerCase().replace(/\.$/, ''); };
  var suffix = '.' + MDNS_SERVICE;
  var instances = [];
  var add = function (name) { if (instances.indexOf(name) < 0) instances.push(name); };
  rrs.forEach(function (r) { if (r.type === 12 && lc(r.name) === MDNS_SERVICE) add(lc(r.data)); });
  rrs.forEach(function (r) {
    var nm = lc(r.name);
    if ((r.type === 16 || r.type === 33) && nm.length > suffix.length && nm.slice(-suffix.length) === suffix) add(nm);
  });
  var out = [];
  instances.forEach(function (inst) {
    var id = '';
    rrs.forEach(function (r) {
      if (r.type !== 16 || lc(r.name) !== inst || id) return;
      r.data.forEach(function (s) { var m = /^bridgeid=([0-9a-z]{1,32})$/i.exec(s); if (m && !id) id = m[1].toLowerCase(); });
    });
    if (!id) return;
    var ip = '';
    rrs.forEach(function (r) {
      if (r.type !== 33 || lc(r.name) !== inst || ip) return;
      rrs.forEach(function (a) { if (!ip && a.type === 1 && lc(a.name) === lc(r.data.target) && IPV4.test(a.data)) ip = a.data; });
    });
    if (!ip && rinfo && IPV4.test(String(rinfo.address))) ip = String(rinfo.address);
    if (ip) out.push({ id: id, ip: ip });
  });
  return out;
}

module.exports = {
  MDNS_SERVICE: MDNS_SERVICE,
  mdnsQuery: mdnsQuery,
  readName: readName,
  dnsRecords: dnsRecords,
  parseMdns: parseMdns,
};
