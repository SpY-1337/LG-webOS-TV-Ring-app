/* Ring for LG TV, alerts service: a minimal SSAP client to the TV's own ws://127.0.0.1:3000. Plain
 * CommonJS, ES2017 only (Node 8.12 safe), built-ins only. Ported from tools/alert-probe/service/ssap.js,
 * which proved it on both TVs (spike A).
 *
 * A plain WebSocket: text frames only, client frames masked, as RFC 6455 requires.
 *   connect(host, port, onMessage, onClose, timeoutMs?) -> Promise<{ send(obj), close() }>
 * Nothing it carries is logged here (a register message carries the client key).
 */
'use strict';

const net = require('net');
const crypto = require('crypto');

const CONNECT_TIMEOUT_MS = 8000;

function ssapError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

function frame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | opcode, 0x80 | len]);
  else if (len < 65536) head = Buffer.from([0x80 | opcode, 0x80 | 126, len >> 8, len & 255]);
  else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 0x80 | 127;
    head.writeUInt32BE(0, 2);
    head.writeUInt32BE(len, 6);
  }
  const mask = crypto.randomBytes(4);
  const body = Buffer.alloc(len);
  for (let i = 0; i < len; i++) body[i] = payload[i] ^ mask[i & 3];
  return Buffer.concat([head, mask, body]);
}

function connect(host, port, onMessage, onClose, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: host, port: port });
    const key = crypto.randomBytes(16).toString('base64');
    let buf = Buffer.alloc(0);
    let open = false;
    let closed = false;
    let parts = [];
    const timer = setTimeout(() => {
      sock.destroy();
      reject(ssapError('SSAP_UNAVAILABLE', 'the TV did not answer on its local SSAP port'));
    }, timeoutMs || CONNECT_TIMEOUT_MS);
    sock.on('connect', () => {
      sock.write('GET / HTTP/1.1\r\nHost: ' + host + ':' + port + '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Key: ' + key + '\r\nSec-WebSocket-Version: 13\r\n\r\n');
    });
    const api = {
      send(obj) { sock.write(frame(1, Buffer.from(JSON.stringify(obj), 'utf8'))); },
      close() {
        try { sock.write(frame(8, Buffer.alloc(0))); } catch (e) { /* closed */ }
        try { sock.end(); } catch (e) { /* closed */ }
      },
    };
    function parse() {
      for (;;) {
        if (buf.length < 2) return;
        const b1 = buf[1] & 127;
        let off = 2;
        let len = b1;
        if (b1 === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (b1 === 127) {
          if (buf.length < 10) return;
          len = buf.readUInt32BE(6);
          off = 10;
        }
        const masked = (buf[1] & 128) !== 0;
        const maskKey = masked ? buf.slice(off, off + 4) : null;
        if (masked) off += 4;
        if (buf.length < off + len) return;
        const data = buf.slice(off, off + len);
        if (masked) { for (let i = 0; i < len; i++) data[i] ^= maskKey[i & 3]; }
        const fin = (buf[0] & 128) !== 0;
        const op = buf[0] & 15;
        buf = buf.slice(off + len);
        if (op === 8) { sock.end(); return; }
        if (op === 9) { sock.write(frame(10, data)); continue; }
        if (op === 1 || op === 0) {
          parts.push(data);
          if (fin) {
            const text = Buffer.concat(parts).toString('utf8');
            parts = [];
            let msg = null;
            try { msg = JSON.parse(text); } catch (e) { msg = null; }
            if (msg) {
              try { onMessage(msg); } catch (e) { /* a handler must not break the socket */ }
            }
          }
        }
      }
    }
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!open) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buf.slice(0, end).toString();
        buf = buf.slice(end + 4);
        if (!/^HTTP\/1\.1 101/.test(head)) {
          clearTimeout(timer);
          sock.destroy();
          reject(ssapError('SSAP_UNAVAILABLE', 'the TV refused the SSAP connection'));
          return;
        }
        open = true;
        clearTimeout(timer);
        resolve(api);
      }
      parse();
    });
    sock.on('error', () => {
      clearTimeout(timer);
      if (!open) reject(ssapError('SSAP_UNAVAILABLE', 'could not reach the TV\'s local SSAP port'));
    });
    sock.on('close', () => {
      if (closed) return;
      closed = true;
      if (open && onClose) {
        try { onClose(); } catch (e) { /* ignore */ }
      }
    });
  });
}

module.exports = { connect: connect, CONNECT_TIMEOUT_MS: CONNECT_TIMEOUT_MS };
