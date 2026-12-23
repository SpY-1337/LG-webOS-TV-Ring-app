// @vitest-environment jsdom
// The app's side of the luna calls to its bundled Hue service.
import { afterEach, vi } from 'vitest';
import { BREATHE_MS, createHueClient, DISCOVER_MS, HueError, HUE_SERVICE } from '../../src/hue/hueClient';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { createRequire } from 'node:module';

const bridge = { ip: '192.168.1.2', id: 'ecb5fafffe0a1b2c', key: 'K', fingerprint: 'ab'.repeat(32) };

/** A stand-in for webOS's PalmServiceBridge: records calls; tests answer them. */
class FakePSB {
  static all: FakePSB[] = [];
  onservicecallback: ((msg: string) => void) | null = null;
  uri = '';
  params: any = null;
  cancelled = false;
  constructor() { FakePSB.all.push(this); }
  call(uri: string, params: string) { this.uri = uri; this.params = JSON.parse(params); }
  cancel() { this.cancelled = true; }
  reply(r: unknown) { this.onservicecallback!(JSON.stringify(r)); }
}
const last = () => FakePSB.all[FakePSB.all.length - 1];

beforeEach(() => { FakePSB.all = []; (window as any).PalmServiceBridge = FakePSB; });
afterEach(() => { delete (window as any).PalmServiceBridge; vi.useRealTimers(); });

describe('hue client (luna)', () => {
  it('calls its own service and returns the answer', async () => {
    const api = createHueClient();
    const p = api.groups(bridge);
    expect(HUE_SERVICE).toBe('luna://com.family.ringtv.hue/');
    expect(last().uri).toBe('luna://com.family.ringtv.hue/groups');
    expect(last().params).toEqual({ bridge });
    last().reply({ returnValue: true, groups: [{ id: '81', name: 'Living room', type: 'Room', streamActive: false }] });
    expect(await p).toEqual([{ id: '81', name: 'Living room', type: 'Room', streamActive: false }]);
  });

  it('pair: waiting, then paired with the bridge', async () => {
    const api = createHueClient();
    const a = api.pair('192.168.1.2');
    expect(last().params).toEqual({ ip: '192.168.1.2' });
    last().reply({ returnValue: true, status: 'waiting' });
    expect(await a).toEqual({ status: 'waiting' });
    const b = api.pair('192.168.1.2');
    last().reply({ returnValue: true, status: 'paired', bridge });
    expect(await b).toEqual({ status: 'paired', bridge });
    // Found by discovery: the service also checks the certificate carries that id.
    const c = api.pair('192.168.1.2', 'ecb5fafffe0a1b2c');
    expect(last().params).toEqual({ ip: '192.168.1.2', id: 'ecb5fafffe0a1b2c' });
    last().reply({ returnValue: true, status: 'waiting' });
    await c;
  });

  it('breathe passes the bridge and the ticked areas', async () => {
    const api = createHueClient();
    const p = api.breathe(bridge, ['200', '81'], { tvId: 'tv1' });
    expect(last().uri).toBe('luna://com.family.ringtv.hue/breathe');
    expect(last().params).toEqual({ bridge, groupIds: ['200', '81'], tvId: 'tv1' });
    last().reply({ returnValue: true, result: { ran: true, lights: 5 } });
    expect(await p).toEqual({ ran: true, lights: 5 });
  });

  it('claims and releases the bridge as this TV; breathe goes as this TV too', async () => {
    const api = createHueClient();
    const a = api.claim(bridge, 'tv1', true);
    expect(last().uri).toBe('luna://com.family.ringtv.hue/claim');
    expect(last().params).toEqual({ bridge, tvId: 'tv1', force: true });
    last().reply({ returnValue: true, status: 'other', ageS: 12 });
    expect(await a).toEqual({ status: 'other', ageS: 12 });
    const b = api.release(bridge, 'tv1');
    expect(last().params).toEqual({ bridge, tvId: 'tv1' });
    last().reply({ returnValue: true, status: 'released' });
    await b;
    const c = api.breathe(bridge, ['81'], { tvId: 'tv1', claim: true });
    expect(last().params).toEqual({ bridge, groupIds: ['81'], tvId: 'tv1', claim: true });
    last().reply({ returnValue: true, ignored: true });
    expect(await c).toEqual({ ignored: true });
    const f = api.forget(bridge);
    expect(last().uri).toBe('luna://com.family.ringtv.hue/forget');
    expect(last().params).toEqual({ bridge });
    last().reply({ returnValue: true, deleted: 2 });
    await f;
    const d = api.breathe(bridge, ['81'], { tvId: 'tv1' });
    last().reply({ returnValue: true, ignored: true, reason: 'restored', stuck: [{ id: '7', name: 'Hall lamp' }] });
    expect(await d).toEqual({ ignored: true, reason: 'restored', stuck: [{ id: '7', name: 'Hall lamp' }] });
  });

  it('a service error becomes a HueError with its code', async () => {
    const api = createHueClient();
    const p = api.discover();
    last().reply({ returnValue: false, errorCode: 'DISCOVERY_FAILED', errorText: 'x' });
    const e = await p.catch((x) => x);
    expect(e).toBeInstanceOf(HueError);
    expect(e.code).toBe('DISCOVERY_FAILED');
  });

  it('finding the bridge may take a cold start, the local search and the cloud: it waits for all of that', async () => {
    const hue = createRequire(import.meta.url)('../../services/ringtv-hue/hue.js');
    expect(DISCOVER_MS).toBeGreaterThanOrEqual(6000 + hue.SSDP_MS + hue.CLOUD_MS + 5000);
    vi.useFakeTimers();
    const api = createHueClient();
    const p = api.discover().catch((x) => x);
    vi.advanceTimersByTime(DISCOVER_MS - 1000);
    expect(last().cancelled).toBe(false);
    last().reply({ returnValue: true, bridges: [{ id: 'ECB5FAFFFE0A1B2C', ip: '192.168.1.2' }] });
    expect(await p).toEqual([{ id: 'ECB5FAFFFE0A1B2C', ip: '192.168.1.2' }]);
  });

  it('an effect may take a cool-down, the effect, its checks and the last read: the call stays open for all of it', async () => {
    vi.useFakeTimers();
    const api = createHueClient();
    const p = api.breathe(bridge, ['81'], { tvId: 'tv1' }).catch((x) => x);
    vi.advanceTimersByTime(120000);
    expect(last().cancelled).toBe(false);
    vi.advanceTimersByTime(BREATHE_MS - 120000 + 1);
    expect((await p).code).toBe('TIMEOUT');
  });

  it('gives up on a call that never answers', async () => {
    vi.useFakeTimers();
    const api = createHueClient();
    const p = api.groups(bridge).catch((x) => x);
    vi.advanceTimersByTime(30000);
    expect((await p).code).toBe('TIMEOUT');
    expect(last().cancelled).toBe(true);
  });

  it('keepAlive holds a subscription until cancelled', () => {
    const api = createHueClient();
    const stop = api.keepAlive(bridge);
    expect(last().uri).toBe('luna://com.family.ringtv.hue/keepalive');
    expect(last().params).toEqual({ subscribe: true, bridge });
    last().reply({ returnValue: true, subscribed: true });
    expect(last().cancelled).toBe(false);
    stop();
    expect(last().cancelled).toBe(true);
  });

  it('keepAlive subscribes again a few seconds after the service drops it (for example a restart)', () => {
    vi.useFakeTimers();
    const api = createHueClient();
    const stop = api.keepAlive(bridge);
    const first = last();
    first.reply({ returnValue: false, errorCode: 'SERVICE_DIED' });
    expect(FakePSB.all).toHaveLength(1);
    vi.advanceTimersByTime(5000);
    expect(FakePSB.all).toHaveLength(2);
    expect(last().uri).toBe('luna://com.family.ringtv.hue/keepalive');
    stop();
    expect(last().cancelled).toBe(true);
    last().reply({ returnValue: false });
    vi.advanceTimersByTime(10000);
    expect(FakePSB.all).toHaveLength(2); // stopped: no more
  });

  it('off the TV (no luna) every call fails cleanly', async () => {
    delete (window as any).PalmServiceBridge;
    const e = await createHueClient().discover().catch((x) => x);
    expect(e.code).toBe('NO_LUNA');
    expect(() => createHueClient().keepAlive(bridge)()).not.toThrow();
  });
});
