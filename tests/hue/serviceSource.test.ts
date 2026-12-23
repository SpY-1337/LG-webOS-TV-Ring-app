// The bundled JS service must run on Node 8.12 (webOS 5) and Node 12 (webOS 22+).
import { testCredential } from '../fakes/credentials.mjs';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { readdirSync, readFileSync } from 'node:fs';
import { parse } from 'acorn';
import { checkServiceSource } from '../../build/check-legacy.mjs';
import { requireService } from './fakeBridge';
import { BareService as FakeService } from './fakeService';

const dir = new URL('../../services/ringtv-hue/', import.meta.url);
const jsFiles: string[] = readdirSync(dir).filter((f: string) => f.endsWith('.js'));

describe('service source', () => {
  it('has the service files', () => {
    expect(jsFiles.sort()).toEqual(['controller.js', 'effect.js', 'hue.js', 'mdns.js', 'service.js']);
  });

  it.each(jsFiles)('%s parses as ES2017 CommonJS and uses nothing newer than Node 8.12', (f) => {
    const code = readFileSync(new URL(f, dir), 'utf8');
    expect(() => parse(code, { ecmaVersion: 2017, sourceType: 'script' })).not.toThrow();
    expect(checkServiceSource(code)).toEqual([]);
    expect(code).toMatch(/^[\s\S]*'use strict';/);
    // Built-in modules only (plus webos-service, provided by the TV).
    const required = Array.from(code.matchAll(/require\('([^']+)'\)/g), (m: any) => m[1]);
    required.forEach((r) => expect(['tls', 'https', 'url', 'crypto', 'dgram', 'webos-service', './hue.js', './effect.js', './controller.js', './mdns.js']).toContain(r));
  });

  it('the check catches what Node 8 lacks', () => {
    expect(checkServiceSource('a?.b').join()).toMatch(/parse/);
    expect(checkServiceSource('var o = {...a};').join()).toMatch(/parse/);
    expect(checkServiceSource('try {} catch {}').join()).toMatch(/parse/);
    expect(checkServiceSource('p.finally(f); c.fingerprint256; Object.fromEntries(x); y.flat(); new URL(u)').join()).toMatch(/finally.*fingerprint256.*fromEntries.*flat.*URL/s);
    // https.get(url, options, callback) is Node 10.9+; Node 8 takes (options, callback).
    expect(checkServiceSource("https.get(url, { headers: h }, cb)").join()).toMatch(/3-argument/);
    expect(checkServiceSource("https.request('https://x/', { method: 'GET' }, cb)").join()).toMatch(/3-argument/);
    expect(checkServiceSource('https.get(Object.assign(parse(u), { headers: h }), cb)')).toEqual([]);
  });

  it('the luna ids: the app id plus a suffix, so the app may call it', () => {
    const pkg = JSON.parse(readFileSync(new URL('package.json', dir), 'utf8'));
    const svc = JSON.parse(readFileSync(new URL('services.json', dir), 'utf8'));
    expect(pkg).toMatchObject({ name: 'com.family.ringtv.hue', main: 'service.js' });
    expect(pkg.type).toBeUndefined(); // CommonJS
    expect(svc.id).toBe('com.family.ringtv.hue');
    expect(svc.services).toEqual([expect.objectContaining({ name: 'com.family.ringtv.hue' })]);
  });
});

describe('service methods', () => {
  const service = requireService('service.js');

  it('registers under its id with pair, discover, groups, breathe, keepalive, claim, release and forget', () => {
    const s = service.start(FakeService, {});
    expect(s.name).toBe('com.family.ringtv.hue');
    expect(Object.keys(s.methods).sort()).toEqual(['breathe', 'claim', 'discover', 'forget', 'groups', 'keepalive', 'pair', 'ping', 'release', 'relocate']);
  });

  it('claim and release: one controller TV per bridge', async () => {
    const claim = vi.fn().mockResolvedValue({ status: 'other', ageS: 30 });
    const release = vi.fn().mockResolvedValue({ status: 'released' });
    const s = service.start(FakeService, { bridgeApi: () => ({}), claim, release, cleanStale: () => Promise.resolve({}) });
    const bridge = { ip: '1.2.3.4', id: 'ab', key: 'K123456789', fingerprint: 'ff' };
    expect(await s.call('claim', { bridge, tvId: 'tvB', force: true })).toEqual({ returnValue: true, status: 'other', ageS: 30 });
    expect(claim).toHaveBeenCalledWith(expect.anything(), 'tvB', { force: true });
    expect(await s.call('release', { bridge, tvId: 'tvB' })).toEqual({ returnValue: true, status: 'released' });
    expect(await s.call('claim', { bridge })).toMatchObject({ returnValue: false, errorCode: 'NO_TV' });
  });

  it('a claim made straight after a release waits for the release, so it is never deleted by it (Home, then Back)', async () => {
    const order: string[] = [];
    let finishRelease: () => void = () => {};
    const release = vi.fn(() => new Promise((r) => { order.push('release start'); finishRelease = () => { order.push('release done'); r({ status: 'released' }); }; }));
    const claim = vi.fn(() => { order.push('claim'); return Promise.resolve({ status: 'mine' }); });
    const s = service.start(FakeService, { bridgeApi: () => ({}), claim, release, cleanStale: () => Promise.resolve({}) });
    const bridge = { ip: '1.2.3.4', id: 'ab', key: 'K123456789', fingerprint: 'ff' };
    const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    const rel = s.call('release', { bridge, tvId: 'tvA' });
    await flush();
    const cl = s.call('claim', { bridge, tvId: 'tvA', force: false });
    await flush();
    expect(order).toEqual(['release start']);
    finishRelease();
    expect(await rel).toEqual({ returnValue: true, status: 'released' });
    expect(await cl).toEqual({ returnValue: true, status: 'mine' });
    expect(order).toEqual(['release start', 'release done', 'claim']);
  });

  it('breathe runs as this TV (only the controller acts) and claims first for Test; there is no background recovery', async () => {
    const runBreathe = vi.fn((_api: any, _ids: any, deps: any) => Promise.resolve({ ran: true, deps: { tvId: deps.tvId, claim: deps.claim, bg: typeof deps.background } }));
    const s = service.start(FakeService, { bridgeApi: () => ({}), runBreathe, cleanStale: () => Promise.resolve({}) });
    const bridge = { ip: '1.2.3.4', id: 'ab', key: 'K123456789', fingerprint: 'ff' };
    const r = await s.call('breathe', { bridge, groupIds: ['81'], tvId: 'tvA', claim: true });
    expect(r.result.deps).toEqual({ tvId: 'tvA', claim: true, bg: 'undefined' });
  });

  it('refuses calls without a complete bridge, and never echoes the key in errors', async () => {
    const s = service.start(FakeService, {
      bridgeApi: () => ({ get: () => Promise.reject(Object.assign(new Error('bad KEY1234567 here'), { code: 'X' })) }),
    });
    expect(await s.call('groups', {})).toMatchObject({ returnValue: false, errorCode: 'NO_BRIDGE' });
    const r = await s.call('groups', { bridge: { ip: '1.2.3.4', id: 'ab', key: 'KEY1234567', fingerprint: 'ff' } });
    expect(r.returnValue).toBe(false);
    expect(JSON.stringify(r)).not.toContain('KEY1234567');
  });

  it('an ignored breathe says why, and names the bulbs given up on (for Settings)', async () => {
    const runBreathe = vi.fn(() => Promise.resolve({ ran: false, ignored: true, reason: 'restored', stuck: [{ id: '7', name: 'Hall lamp' }] }));
    const s = service.start(FakeService, { bridgeApi: () => ({}), runBreathe, cleanStale: () => Promise.resolve({}) });
    const bridge = { ip: '1.2.3.4', id: 'ab', key: 'K123456789', fingerprint: 'ff' };
    expect(await s.call('breathe', { bridge, groupIds: ['81'], tvId: 'tvA' })).toEqual({ returnValue: true, ignored: true, reason: 'restored', stuck: [{ id: '7', name: 'Hall lamp' }] });
  });

  it('bulbs the start-up clean-up gave up on reach the app with the next breathe (once)', async () => {
    const runBreathe = vi.fn(() => Promise.resolve({ ran: true, lights: 2 }));
    const cleanStale = vi.fn(() => Promise.resolve({ deleted: 3, stuck: [{ id: '7', name: 'Hall lamp' }] }));
    const s = service.start(FakeService, { bridgeApi: () => ({}), runBreathe, cleanStale });
    const bridge = { ip: '1.2.3.4', id: 'ab', key: 'K123456789', fingerprint: 'ff' };
    expect(await s.call('breathe', { bridge, groupIds: ['81'], tvId: 'tvA' })).toEqual({ returnValue: true, result: { ran: true, lights: 2, stuck: [{ id: '7', name: 'Hall lamp' }] } });
    expect(await s.call('breathe', { bridge, groupIds: ['81'], tvId: 'tvA' })).toEqual({ returnValue: true, result: { ran: true, lights: 2 } });
    // An ignored ding carries them too.
    const s2 = service.start(FakeService, { bridgeApi: () => ({}), runBreathe: () => Promise.resolve({ ran: false, ignored: true, reason: 'busy' }), cleanStale });
    expect(await s2.call('breathe', { bridge, groupIds: ['81'], tvId: 'tvA' })).toEqual({ returnValue: true, ignored: true, reason: 'busy', stuck: [{ id: '7', name: 'Hall lamp' }] });
  });

  it('a second breathe while one runs is ignored', async () => {
    let finish!: (v: unknown) => void;
    const runBreathe = vi.fn(() => new Promise((r) => { finish = r; }));
    const s = service.start(FakeService, { bridgeApi: () => ({}), runBreathe, cleanStale: () => Promise.resolve(0) });
    const bridge = { ip: '1.2.3.4', id: 'ab', key: 'K123456789', fingerprint: 'ff' };
    const first = s.call('breathe', { bridge, groupIds: ['81'] });
    await new Promise((r) => setTimeout(r, 0));
    expect(await s.call('breathe', { bridge, groupIds: ['81'] })).toEqual({ returnValue: true, ignored: true });
    finish({ ran: true, lights: 3 });
    expect(await first).toEqual({ returnValue: true, result: { ran: true, lights: 3 } });
    expect(runBreathe).toHaveBeenCalledTimes(1);
  });

  it('holds an activity for the whole effect, so the service cannot exit half-way (app hidden or gone)', async () => {
    let finish!: (v: unknown) => void;
    const events: string[] = [];
    class WithActivities extends FakeService {
      activityManager = {
        create: (id: string, cb: (a: unknown) => void) => { events.push('create ' + id.split('-')[0]); cb({ id }); },
        complete: (a: { id: string }, cb?: () => void) => { events.push('complete ' + a.id.split('-')[0]); if (cb) cb(); },
      };
    }
    const runBreathe = vi.fn(() => { events.push('run'); return new Promise((r) => { finish = r; }); });
    const s = service.start(WithActivities, { bridgeApi: () => ({}), runBreathe, cleanStale: () => Promise.resolve(0) });
    const p = s.call('breathe', { bridge: { ip: '1.2.3.4', id: 'ab', key: 'K123456789', fingerprint: 'ff' }, groupIds: ['81'] });
    await new Promise((r) => setTimeout(r, 0));
    expect(events).toEqual(['create ringtvbreathe', 'run']);
    finish({ ran: true });
    await p;
    expect(events).toEqual(['create ringtvbreathe', 'run', 'complete ringtvbreathe']);
  });

  it('pair passes on the bridge id that discovery gave', async () => {
    const pair = vi.fn().mockResolvedValue({ status: 'waiting' });
    const s = service.start(FakeService, { pair });
    await s.call('pair', { ip: '1.2.3.4', id: 'ECB5' });
    expect(pair).toHaveBeenCalledWith('1.2.3.4', { expectId: 'ecb5' });
    await s.call('pair', { ip: '1.2.3.4' });
    expect(pair).toHaveBeenLastCalledWith('1.2.3.4', { expectId: undefined });
  });

  it('keepalive holds a subscription and cleans stale temporary scenes once per bridge', async () => {
    const cleanStale = vi.fn(() => Promise.resolve(2));
    const s = service.start(FakeService, { bridgeApi: () => ({}), cleanStale });
    const bridge = { ip: '1.2.3.4', id: 'ab', key: 'K123456789', fingerprint: 'ff' };
    expect(await s.call('keepalive', { subscribe: true, bridge }, { isSubscription: true })).toMatchObject({ returnValue: true, subscribed: true });
    await s.call('keepalive', { subscribe: true, bridge }, { isSubscription: true });
    expect(cleanStale).toHaveBeenCalledTimes(1);
  });

  it('pair answers waiting or paired', async () => {
    const pair = vi.fn().mockResolvedValueOnce({ status: 'waiting' }).mockResolvedValueOnce({ status: 'paired', bridge: { ip: '1.2.3.4', id: 'ab', key: 'K123456789', fingerprint: 'ff' } });
    const s = service.start(FakeService, { pair });
    expect(await s.call('pair', { ip: '1.2.3.4' })).toEqual({ returnValue: true, status: 'waiting' });
    expect(await s.call('pair', { ip: '1.2.3.4' })).toEqual({ returnValue: true, status: 'paired', bridge: { ip: '1.2.3.4', id: 'ab', key: 'K123456789', fingerprint: 'ff' } });
    expect(await s.call('pair', {})).toMatchObject({ returnValue: false, errorCode: 'NO_IP' });
  });

  it('groups lists Rooms, Zones and Entertainment areas with their stream state', async () => {
    const s = service.start(FakeService, {
      bridgeApi: () => ({
        get: () => Promise.resolve({
          '1': { name: 'Hall', type: 'LightGroup', lights: ['1'] },
          '81': { name: 'Living room', type: 'Room', lights: ['1', '2'] },
          '200': { name: 'TV area', type: 'Entertainment', lights: ['2'], stream: { active: true } },
          '12': { name: 'Downstairs', type: 'Zone', lights: ['1'] },
        }),
      }),
      cleanStale: () => Promise.resolve(0),
    });
    const r = await s.call('groups', { bridge: { ip: '1.2.3.4', id: 'ab', key: 'K123456789', fingerprint: 'ff' } });
    expect(r).toEqual({
      returnValue: true,
      groups: [
        { id: '81', name: 'Living room', type: 'Room', streamActive: false },
        { id: '12', name: 'Downstairs', type: 'Zone', streamActive: false },
        { id: '200', name: 'TV area', type: 'Entertainment', streamActive: true },
      ],
    });
  });
});

describe('final review fixes: the service checks what it is given (M-5), finds a moved bridge (M-3), lets go only once idle (I-1)', () => {
  const service = requireService('service.js');
  const good = { ip: '192.168.99.20', id: 'ecb5fafffe0a1b2c', key: testCredential(), fingerprint: 'ab'.repeat(32) };

  it('a bridge is used only with an IPv4 ip, a plain key, a hex id and a hex (or colon-hex) fingerprint; anything else is NO_BRIDGE and reaches no bridge', async () => {
    const bridgeApi = vi.fn(() => ({ get: () => Promise.resolve({}) }));
    const s = service.start(FakeService, { bridgeApi, cleanStale: () => Promise.resolve(0) });
    expect(await s.call('groups', { bridge: good })).toMatchObject({ returnValue: true });
    expect(await s.call('groups', { bridge: { ...good, fingerprint: 'AB:'.repeat(31) + 'AB' } })).toMatchObject({ returnValue: true });
    expect(await s.call('groups', { bridge: { ...good, id: 'ECB5FAFFFE0A1B2C' } })).toMatchObject({ returnValue: true });
    bridgeApi.mockClear();
    const bad: any[] = [
      { key: 'abc\r\nX-Evil: 1' }, { key: 'abcdefghij\r\n' }, { key: 'abcdefghij\n' }, { key: 'short' }, { key: 'a'.repeat(65) },
      { key: 'abcdefghij/../x' }, { key: 'abcdefghij klm' }, { key: 1234567890123 },
      { ip: 'bridge.local' }, { ip: '192.168.99.256' }, { ip: '192.168.99.20\r\n' }, { ip: '192.168.50' }, { ip: ' 192.168.99.20' }, { ip: '::1' },
      { id: 'not-hex' }, { id: 'ecb5\r\n' }, { id: '' },
      { fingerprint: 'zz' }, { fingerprint: 'ab:cd:' }, { fingerprint: 'ab cd' }, { fingerprint: '' },
    ];
    for (const over of bad) {
      for (const method of ['groups', 'breathe', 'claim', 'release', 'forget', 'relocate']) {
        const r = await s.call(method, { bridge: { ...good, ...over }, groupIds: ['81'], tvId: 'tvA' });
        expect({ over, method, r }).toMatchObject({ r: { returnValue: false, errorCode: 'NO_BRIDGE' } });
        expect(JSON.stringify(r)).not.toContain('Evil');
      }
    }
    expect(bridgeApi).not.toHaveBeenCalled();
  });

  it('pair takes only an IPv4 ip and, if given, a hex id (else NO_BRIDGE)', async () => {
    const pair = vi.fn().mockResolvedValue({ status: 'waiting' });
    const s = service.start(FakeService, { pair });
    for (const p of [{ ip: 'bridge.local' }, { ip: '10.0.0.1\r\nHost: x' }, { ip: '300.1.1.1' }, { ip: '10.0.0.1', id: 'xyz' }, { ip: '10.0.0.1', id: 'ab\r\n' }, { ip: 42 }]) {
      expect(await s.call('pair', p)).toMatchObject({ returnValue: false, errorCode: 'NO_BRIDGE' });
    }
    expect(pair).not.toHaveBeenCalled();
    expect(await s.call('pair', { ip: '10.0.0.1', id: 'ECB5FAFFFE0A1B2C' })).toEqual({ returnValue: true, status: 'waiting' });
    expect(pair).toHaveBeenCalledWith('10.0.0.1', { expectId: 'ecb5fafffe0a1b2c' });
  });

  it('relocate answers where the local searches find this bridge now (or null), never echoing the key', async () => {
    const relocate = vi.fn().mockResolvedValueOnce('192.168.99.31').mockResolvedValueOnce(null).mockResolvedValueOnce('not an ip')
      .mockRejectedValueOnce(Object.assign(new Error('failed ' + good.key), { code: 'X' }));
    const s = service.start(FakeService, { relocate });
    expect(await s.call('relocate', { bridge: good })).toEqual({ returnValue: true, ip: '192.168.99.31' });
    expect(relocate).toHaveBeenCalledWith(good);
    expect(await s.call('relocate', { bridge: good })).toEqual({ returnValue: true, ip: null });
    expect(await s.call('relocate', { bridge: good })).toEqual({ returnValue: true, ip: null });
    const r = await s.call('relocate', { bridge: good });
    expect(r).toMatchObject({ returnValue: false, errorCode: 'X' });
    expect(JSON.stringify(r)).not.toContain(good.key);
  });

  it('a release (the app hidden) waits for the run going now and for a ding held behind it', async () => {
    const gates: Array<() => void> = [];
    const runBreathe = vi.fn((_api: unknown, _ids: unknown, deps: any) => new Promise((resolve) => {
      deps.onVisible({ ran: true });
      gates.push(() => resolve({ ran: true }));
    }));
    const release = vi.fn().mockResolvedValue({ status: 'released' });
    const s = service.start(FakeService, { bridgeApi: () => ({}), runBreathe, release, cleanStale: () => Promise.resolve({}) });
    const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
    await s.call('breathe', { bridge: good, groupIds: ['81'], tvId: 'tvA' }); // answered at the end of its visible effect
    s.call('breathe', { bridge: good, groupIds: ['81'], tvId: 'tvA' }); // held for after it
    const rel = s.call('release', { bridge: good, tvId: 'tvA' });
    await flush();
    gates[0](); // the first run ends; the held ding starts
    await flush();
    expect(runBreathe).toHaveBeenCalledTimes(2);
    expect(release).not.toHaveBeenCalled();
    gates[1]();
    expect(await rel).toEqual({ returnValue: true, status: 'released' });
    expect(release).toHaveBeenCalledTimes(1);
  });
});
