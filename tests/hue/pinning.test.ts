// The service's pinned HTTPS transport, against a local TLS "bridge" (real sockets, Node's tls).
import { afterEach } from 'vitest';
import { requireService, startFakeBridge, TEST_BRIDGE_ID, TEST_PIN, wait } from './fakeBridge';

const hue = requireService('hue.js');

let bridge: Awaited<ReturnType<typeof startFakeBridge>> | null = null;
afterEach(async () => {
  hue.closeAll();
  if (bridge) await bridge.close();
  bridge = null;
});

const KEY = 'secret-app-key-123';
const target = (over: Record<string, unknown> = {}) => ({ ip: '127.0.0.1', port: bridge!.port, id: TEST_BRIDGE_ID, fingerprint: TEST_PIN, key: KEY, ...over });

async function refused(over: Record<string, unknown>) {
  bridge = await startFakeBridge(() => ({ body: { ok: true } }));
  const api = hue.bridgeApi(target(over));
  const err = await api.put('/groups/1/action', { bri: 1, transitiontime: 10 }).then(() => null, (e: any) => e);
  await wait(50); // let the server see the close
  return err;
}

describe('pinning', () => {
  it('a matching fingerprint and bridge name: the request goes through', async () => {
    bridge = await startFakeBridge((r) => ({ body: { got: r.method + ' ' + r.path } }));
    const api = hue.bridgeApi(target());
    expect(await api.get('/lights')).toEqual({ got: 'GET /api/' + KEY + '/lights' });
  });

  it('a wrong fingerprint is refused before any byte of the request is sent', async () => {
    const err = await refused({ fingerprint: TEST_PIN.replace(/^./, (c) => (c === '0' ? '1' : '0')) });
    expect(err.code).toBe('PIN_MISMATCH');
    expect(bridge!.state.bytes).toBe(0);
    expect(bridge!.state.requests).toEqual([]);
  });

  it('an empty fingerprint is refused, nothing sent', async () => {
    const err = await refused({ fingerprint: '' });
    expect(err.code).toBe('PIN_MISMATCH');
    expect(bridge!.state.bytes).toBe(0);
  });

  it('a wrong bridge name (certificate CN) is refused, nothing sent', async () => {
    const err = await refused({ id: 'ecb5fafffe000000' });
    expect(err.code).toBe('CN_MISMATCH');
    expect(bridge!.state.bytes).toBe(0);
  });

  it('the fingerprint may be given with colons and in capitals', async () => {
    bridge = await startFakeBridge(() => ({ body: [1] }));
    const pin = TEST_PIN.toUpperCase().match(/../g)!.join(':');
    expect(await hue.bridgeApi(target({ fingerprint: pin, id: TEST_BRIDGE_ID.toUpperCase() })).get('/config')).toEqual([1]);
  });

  it('never puts the key in an error', async () => {
    bridge = await startFakeBridge(() => ({ status: 500, body: { e: 1 } }));
    const err = await hue.bridgeApi(target()).get('/lights').then(() => null, (e: any) => e);
    expect(err.code).toBe('HTTP_500');
    expect(JSON.stringify({ m: err.message, c: err.code, s: String(err.stack) })).not.toContain(KEY);
  });
});

describe('keep-alive transport', () => {
  it('reuses one verified connection for several requests', async () => {
    bridge = await startFakeBridge(() => ({ body: { ok: 1 } }));
    const api = hue.bridgeApi(target());
    await api.get('/a');
    await api.put('/b', { x: 1 });
    await api.get('/c');
    expect(bridge.state.connections).toBe(1);
    expect(bridge.state.requests.map((r) => r.path)).toEqual(['/api/' + KEY + '/a', '/api/' + KEY + '/b', '/api/' + KEY + '/c']);
    expect(JSON.parse(bridge.state.requests[1].body)).toEqual({ x: 1 });
  });

  it('parallel requests open parallel connections', async () => {
    bridge = await startFakeBridge(() => ({ body: { ok: 1 } }));
    const api = hue.bridgeApi(target());
    await Promise.all([api.get('/a'), api.get('/b')]);
    expect(bridge.state.connections).toBe(2);
  });

  it('reads chunked, length and close-delimited replies', async () => {
    const framings = ['chunked', 'length', 'close'] as const;
    let i = 0;
    bridge = await startFakeBridge(() => ({ body: { n: i, long: 'x'.repeat(5000) }, framing: framings[i++] }));
    const api = hue.bridgeApi(target());
    for (let n = 0; n < 3; n++) expect((await api.get('/x')).n).toBe(n);
  });

  it('a kept socket the bridge has closed is replaced transparently', async () => {
    bridge = await startFakeBridge(() => ({ body: { ok: 1 } }));
    const api = hue.bridgeApi(target());
    await api.get('/a');
    bridge.dropConnections();
    await wait(30);
    expect(await api.get('/b')).toEqual({ ok: 1 });
    expect(bridge.state.connections).toBe(2);
  });
});

describe('retries (only what is safe to repeat)', () => {
  it('a GET, PUT or DELETE that dies unanswered on a kept socket is sent once more on a new one', async () => {
    bridge = await startFakeBridge(() => ({ body: { ok: 1 } }));
    const api = hue.bridgeApi(target());
    await api.get('/a');
    bridge.state.dropNext = true;
    expect(await api.put('/groups/1/action', { bri: 1, transitiontime: 10 })).toEqual({ ok: 1 });
    expect(bridge.state.requests.filter((r) => r.method === 'PUT')).toHaveLength(2);
  });

  it('a POST is never repeated: it may have created something', async () => {
    bridge = await startFakeBridge(() => ({ body: [{ success: { id: '1' } }] }));
    const api = hue.bridgeApi(target());
    await api.get('/a');
    bridge.state.dropNext = true;
    const err = await api.post('/groups', { name: 'x' }).then(() => null, (e: any) => e);
    expect(err.code).toBe('CLOSED');
    expect(bridge.state.requests.filter((r) => r.method === 'POST')).toHaveLength(1);
  });
});

describe('discovery', () => {
  it('asks Philips\' discovery service and lists the bridges (Node 8 style request)', async () => {
    // A local HTTPS server standing in for discovery.meethue.com, trusted through `ca`.
    // @ts-expect-error the project has no @types/node; vitest runs on Node
    const https = (await import('node:https')).default;
    const { KEY_PEM, CERT_PEM } = await import('./fakeBridge');
    let seen = '';
    const server = https.createServer({ key: KEY_PEM, cert: CERT_PEM }, (req: any, res: any) => {
      seen = req.headers.accept;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify([{ id: 'ECB5FAFFFE0A1B2C', internalipaddress: '192.168.99.20', port: 443 }, { id: 'x' }]));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    try {
      // No local search here (a stand-in dgram that finds nothing): never a multicast onto the real network.
      const noSsdp = { createSocket: () => { throw new Error('no SSDP in this test'); } };
      const list = await hue.discover({ dgram: noSsdp, url: 'https://127.0.0.1:' + server.address().port + '/', ca: CERT_PEM, servername: TEST_BRIDGE_ID });
      expect(list).toEqual([{ id: 'ecb5fafffe0a1b2c', ip: '192.168.99.20' }]);
      expect(seen).toBe('application/json');
    } finally {
      server.close();
    }
  });
});

describe('pairing', () => {
  it('a bridge found by discovery must present a certificate named with the id discovery gave', async () => {
    bridge = await startFakeBridge(() => ({ body: { bridgeid: TEST_BRIDGE_ID } }));
    const err = await hue.pair('127.0.0.1', { port: bridge.port, expectId: 'ecb5fafffe000000' }).then(() => null, (e: any) => e);
    expect(err.code).toBe('CN_MISMATCH');
    expect(bridge.state.bytes).toBe(0);
  });

  it('waits while the link button is not pressed, then returns the key, id and fingerprint', async () => {
    let pressed = false;
    bridge = await startFakeBridge((r) => {
      if (r.path === '/api/config') return { body: { name: 'Hue', bridgeid: TEST_BRIDGE_ID.toUpperCase() } };
      if (r.path === '/api' && r.method === 'POST') {
        expect(JSON.parse(r.body)).toEqual({ devicetype: 'ringtv#lgtv', generateclientkey: true });
        return pressed
          ? { body: [{ success: { username: 'NEWKEY', clientkey: 'CK' } }] }
          : { body: [{ error: { type: 101, address: '', description: 'link button not pressed' } }] };
      }
      return { status: 404, body: {} };
    });
    expect(await hue.pair('127.0.0.1', { port: bridge.port })).toEqual({ status: 'waiting' });
    pressed = true;
    expect(await hue.pair('127.0.0.1', { port: bridge.port })).toEqual({
      status: 'paired',
      bridge: { ip: '127.0.0.1', id: TEST_BRIDGE_ID, key: 'NEWKEY', fingerprint: TEST_PIN },
    });
  });

  it('refuses a device whose certificate name is not its bridge id', async () => {
    bridge = await startFakeBridge((r) => (r.path === '/api/config' ? { body: { bridgeid: 'AAAAAAAAAAAAAAAA' } } : { body: [{ success: { username: 'K' } }] }));
    const err = await hue.pair('127.0.0.1', { port: bridge.port }).then(() => null, (e: any) => e);
    expect(err.code).toBe('CN_MISMATCH');
    expect(bridge.state.requests.map((r) => r.path)).toEqual(['/api/config']); // never asked for a key
  });
});
