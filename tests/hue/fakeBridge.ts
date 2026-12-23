// A local TLS "Hue bridge" for transport tests. TLS material is generated for this test process.
// @ts-expect-error the project has no @types/node; vitest runs on Node
import tls from 'node:tls';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { createHash } from 'node:crypto';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { createRequire } from 'node:module';
import { createTestTls } from './fixtures/create-test-tls.mjs';

declare const Buffer: any;

export const TEST_BRIDGE_ID = 'ecb5fafffe0a1b2c';
const material = createTestTls(TEST_BRIDGE_ID);
export const KEY_PEM = material.key;
export const CERT_PEM = material.cert;
/** SHA-256 of the certificate's DER, as the service pins it. */
export const TEST_PIN: string = createHash('sha256')
  .update(Buffer.from(CERT_PEM.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''), 'base64'))
  .digest('hex');

/** Loads a service module through Node's own require (CommonJS, exactly as on the TV). */
export const requireService: (name: string) => any = (name) => createRequire(import.meta.url)('../../services/ringtv-hue/' + name);

export type Framing = 'length' | 'chunked' | 'close';
export interface SeenRequest { method: string; path: string; body: string }
export interface Reply { status?: number; body: unknown; framing?: Framing; closeAfter?: boolean }

/**
 * Starts the fake bridge. `handler` answers each request. Counts TLS connections and every
 * application byte received, so tests can prove nothing was sent before the pin check.
 */
export async function startFakeBridge(handler: (r: SeenRequest) => Reply) {
  const state = { connections: 0, bytes: 0, requests: [] as SeenRequest[], closed: 0, sockets: [] as any[], dropNext: false };
  const server = tls.createServer({ key: KEY_PEM, cert: CERT_PEM }, (sock: any) => {
    state.connections++;
    state.sockets.push(sock);
    let buf = Buffer.alloc(0);
    sock.on('error', () => {});
    sock.on('close', () => { state.closed++; });
    sock.on('data', (chunk: any) => {
      state.bytes += chunk.length;
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        const head = buf.slice(0, end).toString('latin1').split('\r\n');
        const len = Number((head.find((l: string) => /^content-length:/i.test(l)) || 'x:0').split(':')[1]);
        if (buf.length < end + 4 + len) return;
        const body = buf.slice(end + 4, end + 4 + len).toString('utf8');
        buf = buf.slice(end + 4 + len);
        const [method, path] = head[0].split(' ');
        const req = { method, path, body };
        state.requests.push(req);
        if (state.dropNext) { state.dropNext = false; sock.destroy(); return; } // went stale: no answer
        const reply = handler(req);
        const text = JSON.stringify(reply.body);
        const framing = reply.framing || 'length';
        const status = reply.status || 200;
        let out = `HTTP/1.1 ${status} OK\r\nContent-Type: application/json\r\n`;
        if (framing === 'length') out += `Content-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`;
        else if (framing === 'chunked') {
          const half = Math.floor(text.length / 2);
          const c1 = text.slice(0, half), c2 = text.slice(half);
          out += 'Transfer-Encoding: chunked\r\n\r\n' +
            Buffer.byteLength(c1).toString(16) + '\r\n' + c1 + '\r\n' +
            Buffer.byteLength(c2).toString(16) + '\r\n' + c2 + '\r\n0\r\n\r\n';
        } else out += `Connection: close\r\n\r\n${text}`;
        sock.write(out);
        if (framing === 'close' || reply.closeAfter) sock.end();
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port: number = server.address().port;
  return {
    port,
    state,
    /** Closes every open connection from the bridge side (an idle keep-alive socket going stale). */
    dropConnections() { state.sockets.forEach((s) => s.destroy()); },
    close: () => new Promise<void>((r) => { state.sockets.forEach((s) => s.destroy()); server.close(() => r()); }),
  };
}

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
