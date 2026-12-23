// Final review M-3: a bridge that has moved (a new address by DHCP) is found again on the local
// network, by its id, and accepted only through a pinned connection (fingerprint and name).
// No real packet leaves the PC: the UDP searches use a fake dgram, and the "bridge" is a local TLS server.
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { createRequire } from 'node:module';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { EventEmitter } from 'node:events';
import { afterAll, afterEach, beforeAll } from 'vitest';
import { requireService, startFakeBridge, TEST_BRIDGE_ID, TEST_PIN } from './fakeBridge';

declare const Buffer: any;

const req = createRequire(import.meta.url);
const hue = requireService('hue.js');
const realDgram = req('node:dgram');
const realHttps = req('node:https');
const realCreate = realDgram.createSocket;
const realGet = realHttps.get;
const real: string[] = [];
beforeAll(() => {
  realDgram.createSocket = (...a: any[]) => { real.push('udp ' + JSON.stringify(a[0])); throw new Error('a real UDP socket in a test'); };
  realHttps.get = (...a: any[]) => { real.push('https'); throw new Error('the cloud in a test'); };
});
afterAll(() => {
  realDgram.createSocket = realCreate;
  realHttps.get = realGet;
  expect(real).toEqual([]);
});

let bridge: Awaited<ReturnType<typeof startFakeBridge>> | null = null;
afterEach(async () => {
  hue.closeAll();
  if (bridge) await bridge.close();
  bridge = null;
});

/** A fake dgram whose SSDP "bridge" answers from `from` with `id`. */
function ssdpAnswering(id: string | null, from = '127.0.0.1') {
  const sent: any[] = [];
  const lib = {
    createSocket: () => {
      const s: any = new EventEmitter();
      s.bind = (_p: any, cb: any) => { setTimeout(cb, 0); };
      s.setMulticastTTL = () => {};
      s.send = (buf: any, off: number, len: number, port: number, host: string, cb: any) => {
        sent.push({ port, host });
        setTimeout(() => {
          if (cb) cb();
          if (id && port === 1900) s.emit('message', Buffer.from('HTTP/1.1 200 OK\r\nhue-bridgeid: ' + id + '\r\n\r\n'), { address: from, port: 1900 });
        }, 5);
      };
      s.close = () => {};
      return s;
    },
  };
  return { lib, sent };
}

const stored = (over: Record<string, unknown> = {}) => ({ ip: '192.0.2.10', id: TEST_BRIDGE_ID, key: 'secret-app-key-123', fingerprint: TEST_PIN, ...over });

describe('relocate: the same bridge at a new address', () => {
  it('found by id at a new address, and the pinned connection there succeeds: that address (nothing is sent to it)', async () => {
    bridge = await startFakeBridge(() => ({ body: {} }));
    const d = ssdpAnswering(TEST_BRIDGE_ID.toUpperCase());
    expect(await hue.relocate(stored(), { dgram: d.lib, ssdpMs: 300, port: bridge.port })).toBe('127.0.0.1');
    // (the server may never see the handshake finish: the client closes as soon as the certificate checks out)
    expect(bridge.state.bytes).toBe(0);
    expect(d.sent.length).toBeGreaterThan(0); // the local searches only (the cloud would fail the test)
  });

  it('another certificate at the new address (not this bridge, or a new certificate): null', async () => {
    bridge = await startFakeBridge(() => ({ body: {} }));
    const d = ssdpAnswering(TEST_BRIDGE_ID);
    const pin = TEST_PIN.replace(/^./, (c: string) => (c === '0' ? '1' : '0'));
    expect(await hue.relocate(stored({ fingerprint: pin }), { dgram: d.lib, ssdpMs: 300, port: bridge.port })).toBeNull();
    expect(bridge.state.bytes).toBe(0);
  });

  it('only another bridge found, or none: null, with no connection made', async () => {
    bridge = await startFakeBridge(() => ({ body: {} }));
    expect(await hue.relocate(stored(), { dgram: ssdpAnswering('001788FFFE6B1C2D').lib, ssdpMs: 300, port: bridge.port })).toBeNull();
    expect(await hue.relocate(stored(), { dgram: ssdpAnswering(null).lib, ssdpMs: 300, port: bridge.port })).toBeNull();
    expect(bridge.state.connections).toBe(0);
  });

  it('found at the address it already has: that address, with no connection made', async () => {
    bridge = await startFakeBridge(() => ({ body: {} }));
    expect(await hue.relocate(stored({ ip: '127.0.0.1' }), { dgram: ssdpAnswering(TEST_BRIDGE_ID).lib, ssdpMs: 300, port: bridge.port })).toBe('127.0.0.1');
    expect(bridge.state.connections).toBe(0);
  });
});
