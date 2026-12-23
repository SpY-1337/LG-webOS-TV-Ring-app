// Task 8: the alerts service chooses the doorbell bar over other apps by itself
// (services/ringtv-alerts/barRoute.js). The bar app can't call the service (the TV refuses its Luna
// calls) and the service may not read app life events (refused too, measured on lgtv), so the bar
// reports over the service's loopback port: ready / watch / closed / error, plus a live line whose
// end is the window going away.
// @ts-expect-error the project has no @types/node; vitest runs on Node
import http from 'node:http';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import net from 'node:net';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { createRequire } from 'node:module';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { tmpdir } from 'node:os';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { join } from 'node:path';
import { requireAlerts } from './fakes';

const { createBarRoute, httpListen, readStamp, STAMP_FILE, READY_MS, EARLY_MS, CHECK_READY_MS, START_DELAY_MS, IDLE_MS, FAILURES_OFF, WATCH_WAIT_MS, REQUEST_MS, RECHECK_MS, SCREEN_WAIT_MS, CHECK_RETRIES } = requireAlerts('barRoute.js');
const nodeCrypto = createRequire(import.meta.url)('crypto');
const { createNotifier, launchParams } = requireAlerts('notify.js');

const BAR = 'com.family.ringtv.bar';
const LAUNCH = 'luna://com.webos.applicationManager/launch';
const KITCHEN = { dingId: 'd1', cameraId: 90001, cameraName: 'Kitchen', kind: 'ding', at: 1792930000000 };
const FRONT = { dingId: 'd2', cameraId: 22, cameraName: 'Front Door', kind: 'ding', at: 1792930001000 };

/** A request to the fake loopback listener, as the bar would make it. */
function fakeConn() {
  const c: any = {
    status: null as number | null,
    held: false,
    sent: [] as string[],
    ended: false,
    gones: [] as Array<() => void>,
    reply(s: number) { c.status = s; c.ended = true; },
    hold() { c.held = true; c.status = 200; },
    send(t: string) { c.sent.push(t); },
    end() { c.ended = true; },
    onGone(cb: () => void) { c.gones.push(cb); },
    gone() { c.gones.forEach((g: () => void) => g()); },
  };
  return c;
}

function setup(opts: { stamp?: string | null; firmware?: string; installed?: boolean; saved?: any; launch?: (params: any) => any; access?: () => Promise<any>; noListen?: boolean; screenOn?: () => Promise<boolean> } = {}) {
  const calls: Array<{ uri: string; params: any }> = [];
  const saved: any[] = [];
  let record = opts.saved || null;
  let handler: ((url: string, conn: any) => void) | null = null;
  const net = { listens: 0, closes: 0 };
  const keeps: boolean[] = [];
  let seq = 0;
  const route = createBarRoute({
    call: (uri: string, params: any) => {
      calls.push({ uri, params: JSON.parse(JSON.stringify(params)) });
      if (uri.indexOf('getAppLoadStatus') >= 0) return Promise.resolve({ returnValue: true, exist: opts.installed !== false });
      if (uri.indexOf('getSystemInfo') >= 0) return Promise.resolve({ returnValue: true, sdkVersion: '8.5.0', firmwareVersion: opts.firmware || '13.50.44' });
      if (opts.launch) return opts.launch(params);
      return Promise.resolve({ returnValue: true });
    },
    access: opts.access || (() => Promise.resolve({ accessToken: 'ACCESS-TOKEN', hardwareId: 'hw-1' })),
    store: {
      read: () => Promise.resolve(record),
      write: (r: any) => { record = r; saved.push(r); return Promise.resolve(); },
    },
    listen: (h: any) => {
      if (opts.noListen) return Promise.reject(Object.assign(new Error('x'), { code: 'EACCES' }));
      net.listens++;
      handler = h;
      return Promise.resolve({ port: 41234, close() { net.closes++; } });
    },
    stamp: () => (opts.stamp === undefined ? '1.0.0:4096:111' : opts.stamp),
    keep: (on: boolean) => keeps.push(on),
    launchParams,
    screenOn: opts.screenOn,
    nonce: () => (++seq).toString(16).padStart(32, '0'),
    log: () => {},
  });
  const barLaunches = () => calls.filter((c) => c.uri === LAUNCH && c.params.id === BAR);
  const ringLaunches = () => calls.filter((c) => c.uri === LAUNCH && c.params.id === 'com.family.ringtv');
  /** The bar's request to the service. */
  const req = (url: string) => {
    const c = fakeConn();
    handler!(url, c);
    return c;
  };
  /** What the launched bar does: opens its live line, then says ready (or not). */
  const bar = (n: number) => {
    const p = barLaunches()[n].params.params;
    return {
      p,
      live: () => req(`/bar/${p.report.nonce}/live`),
      say: (state: string, reason: string) => req(`/bar/${p.report.nonce}/${state}/${reason}`),
    };
  };
  return { route, calls, saved, net, keeps, barLaunches, ringLaunches, req, bar, record: () => record };
}

const flush = async () => { for (let i = 0; i < 60; i++) await Promise.resolve(); };
const advance = async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await flush(); };

/** A route whose check passed (the bar reported ready/check). */
async function checked(opts: Parameters<typeof setup>[0] = {}) {
  const t = setup(opts);
  await t.route.start();
  await advance(START_DELAY_MS);
  const c = t.bar(0);
  expect(c.p.mode).toBe('check');
  const live = c.live();
  await advance(300);
  c.say('ready', 'check');
  await flush();
  live.gone(); // the check's window closes itself after about a second
  expect(t.route.status().state).toBe('available');
  return t;
}

/** Settles a promise's outcome into a value the test can read later. */
function track(p: Promise<any>) {
  const out: { value?: any; error?: any; done: boolean } = { done: false };
  p.then((v) => { out.value = v; out.done = true; }, (e) => { out.error = e; out.done = true; });
  return out;
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('the check: does this TV take the bar?', () => {
  it('at service start: launches the bar in check mode with where to report; ready (check) makes it available, saved for this install', async () => {
    const t = await checked();
    const launch = t.barLaunches()[0].params;
    expect(launch).toEqual({ id: BAR, params: { mode: 'check', report: { port: 41234, nonce: expect.stringMatching(/^[0-9a-f]{32}$/) } } });
    expect(t.saved).toEqual([{ app: '1.0.0:4096:111', firmware: '8.5.0/13.50.44', result: 'available', at: expect.any(Number), worked: '8.5.0/13.50.44' }]);
    expect(t.route.status()).toMatchObject({ state: 'available', proof: 'check', checkedAt: expect.any(Number), checkReadyMs: 300, app: '1.0.0:4096:111', firmware: '8.5.0/13.50.44' });
    // The port closes again once nothing is in play.
    await advance(IDLE_MS + 10);
    expect(t.net.closes).toBe(1);
    expect(t.keeps).toEqual([true, false]);
  });

  it('cached: the same install and firmware are not checked again; an app version or firmware change re-runs it', async () => {
    const saved = { app: '1.0.0:4096:111', firmware: '8.5.0/13.50.44', result: 'available', at: 5 };
    const same = setup({ saved });
    await same.route.start();
    expect(same.barLaunches()).toHaveLength(0);
    expect(same.route.status()).toMatchObject({ state: 'available', proof: 'cache', checkedAt: 5 });

    const updated = setup({ saved, stamp: '1.0.1:5000:222' });
    await updated.route.start();
    await advance(START_DELAY_MS);
    expect(updated.barLaunches().map((c) => c.params.params.mode)).toEqual(['check']);

    const firmware = setup({ saved, firmware: '13.60.01' });
    await firmware.route.start();
    await advance(START_DELAY_MS);
    expect(firmware.barLaunches().map((c) => c.params.params.mode)).toEqual(['check']);
  });

  it('a check that failed last time runs again at the next start', async () => {
    const t = setup({ saved: { app: '1.0.0:4096:111', firmware: '8.5.0/13.50.44', result: 'unavailable', at: 5 } });
    await t.route.start();
    expect(t.barLaunches()).toHaveLength(0); // not at once: the service often starts as Ring opens
    await advance(START_DELAY_MS);
    expect(t.barLaunches()).toHaveLength(1);
  });

  it(`no ready (check) within ${CHECK_READY_MS} ms: unavailable, saved; presses get the notification`, async () => {
    const t = setup();
    await t.route.start();
    await advance(START_DELAY_MS);
    await advance(CHECK_READY_MS + 10);
    expect(t.route.status()).toMatchObject({ state: 'unavailable', why: 'check-no-ready' });
    expect(t.saved[0]).toMatchObject({ result: 'unavailable' });
    expect(t.route.wanted()).toBe(false);
    await expect(t.route.show(KITCHEN)).rejects.toMatchObject({ code: 'BAR_UNAVAILABLE' });
  });

  it('the TV refusing the launch, or the bar app not installed: unavailable', async () => {
    const refused = setup({ launch: () => Promise.reject({ errorCode: -101 }) });
    await refused.route.start();
    await advance(START_DELAY_MS);
    expect(refused.route.status()).toMatchObject({ state: 'unavailable', why: 'launch-refused' });
    const missing = setup({ installed: false });
    await missing.route.start();
    expect(missing.barLaunches()).toHaveLength(0);
    expect(missing.route.status()).toMatchObject({ state: 'unavailable', why: 'not-installed' });
  });

  it('never over the open Ring page: the check waits until the page is hidden (a press meanwhile tries the bar)', async () => {
    const t = setup();
    t.route.setPageVisible(true);
    await t.route.start();
    await advance(START_DELAY_MS * 3);
    expect(t.barLaunches()).toHaveLength(0);
    expect(t.route.status()).toMatchObject({ state: 'unknown', why: 'check-waits' });
    expect(t.route.wanted()).toBe(true);
    t.route.setPageVisible(false);
    await flush();
    expect(t.barLaunches().map((c) => c.params.params.mode)).toEqual(['check']);
  });
});

describe('a press', () => {
  it('available: the bar is launched for that camera with a fresh access token (never the refresh token) and where to report', async () => {
    const t = await checked();
    const out = track(t.route.show(KITCHEN));
    await flush();
    const b = t.bar(1);
    expect(b.p).toEqual({
      mode: 'show', cameraId: 90001, cameraName: 'Kitchen', kind: 'ding', at: KITCHEN.at,
      access: { token: 'ACCESS-TOKEN', hardwareId: 'hw-1' },
      report: { port: 41234, nonce: expect.stringMatching(/^[0-9a-f]{32}$/) },
    });
    expect(b.p.report.nonce).not.toBe(t.bar(0).p.report.nonce);
    b.live();
    await advance(400);
    b.say('ready', 'shown');
    await advance(EARLY_MS - 400 - 10);
    expect(out.done).toBe(false); // an early close is still possible
    await advance(20);
    expect(out.value).toEqual({ via: 'bar', readyMs: 400 });
    expect(t.route.status()).toMatchObject({ state: 'available', proof: 'press', failures: 0, lastPress: { result: 'bar', readyMs: 400 } });
    // Nothing secret in status.
    expect(JSON.stringify(t.route.status())).not.toMatch(/ACCESS-TOKEN|hw-1|0{20}/);
  });

  it(`no ready within ${READY_MS} ms: BAR_NO_READY; a bar turning up later is told to close`, async () => {
    const t = await checked();
    const out = track(t.route.show(KITCHEN));
    await flush();
    await advance(READY_MS + 10);
    expect(out.error).toMatchObject({ code: 'BAR_NO_READY' });
    const b = t.bar(1);
    const live = b.live();
    expect(live.sent).toEqual(['close\n']);
    b.say('ready', 'shown');
    expect(out.value).toBeUndefined();
  });

  it(`an early close (the window gone without a reason within ${EARLY_MS} ms): BAR_EARLY`, async () => {
    const t = await checked();
    const out = track(t.route.show(KITCHEN));
    await flush();
    const b = t.bar(1);
    const live = b.live();
    b.say('ready', 'shown');
    await advance(1500);
    live.gone();
    await flush();
    expect(out.error).toMatchObject({ code: 'BAR_EARLY' });
    expect(t.route.status().lastEnd).toMatchObject({ how: 'window-gone', afterMs: 1500 });
  });

  it('closed by a key before 3 s (Back) is the bar doing its job: no fallback', async () => {
    const t = await checked();
    const out = track(t.route.show(KITCHEN));
    await flush();
    const b = t.bar(1);
    const live = b.live();
    b.say('ready', 'shown');
    await advance(800);
    b.say('closed', 'back');
    live.gone();
    await flush();
    expect(out.value).toMatchObject({ via: 'bar' });
  });

  it('a window gone after 3 s is not an early close', async () => {
    const t = await checked();
    const out = track(t.route.show(KITCHEN));
    await flush();
    const b = t.bar(1);
    const live = b.live();
    b.say('ready', 'shown');
    await advance(EARLY_MS + 500);
    live.gone();
    await flush();
    expect(out.value).toMatchObject({ via: 'bar' });
  });

  it('watch: the bar opens Ring itself (no launch here); if it could not, the service launches Ring once with the press params', async () => {
    const t = await checked();
    track(t.route.show(KITCHEN));
    await flush();
    let b = t.bar(1);
    b.live();
    b.say('ready', 'shown');
    await advance(500);
    b.say('watch', 'ok');
    await flush();
    expect(t.ringLaunches()).toHaveLength(0);

    track(t.route.show(FRONT));
    await flush();
    b = t.bar(2);
    b.live();
    b.say('ready', 'shown');
    await advance(500);
    b.say('watch', 'launch-failed');
    b.say('watch', 'launch-failed'); // a repeat is ignored
    await flush();
    expect(t.ringLaunches().map((c) => c.params)).toEqual([{ id: 'com.family.ringtv', params: launchParams(FRONT) }]);
    expect(t.ringLaunches()[0].params.params).toEqual({ alert: { cameraId: 22, cameraName: 'Front Door', kind: 'ding', at: FRONT.at } });
  });

  it('one bar at a time: a newer press relaunches the bar for the new camera; the shown press counts as shown', async () => {
    const t = await checked();
    const first = track(t.route.show(KITCHEN));
    await flush();
    const a = t.bar(1);
    const aLive = a.live();
    a.say('ready', 'shown');
    await advance(1000);
    const second = track(t.route.show({ ...FRONT, kind: 'motion' }));
    await flush();
    expect(first.value).toMatchObject({ via: 'bar' });
    const b = t.bar(2);
    expect(b.p).toMatchObject({ mode: 'show', cameraId: 22, cameraName: 'Front Door', kind: 'motion' });
    expect(b.p.report.nonce).not.toBe(a.p.report.nonce);
    aLive.gone(); // the bar moved to the new launch's line: not an early close
    const bLive = b.live();
    b.say('ready', 'shown');
    await advance(EARLY_MS + 10);
    expect(second.value).toMatchObject({ via: 'bar' });
    expect(bLive.sent).toEqual([]);
    expect(t.barLaunches()).toHaveLength(3); // check, Kitchen, Front Door
  });

  it('two presses before the bar is up: the same door is shown once (one fallback at most); another door keeps its own fallback', async () => {
    const t = await checked();
    const a = track(t.route.show(KITCHEN));
    await flush();
    const b = track(t.route.show({ ...KITCHEN, dingId: 'd1b' }));
    await flush();
    expect(a.value).toMatchObject({ via: 'bar', merged: true });
    const c = track(t.route.show(FRONT));
    await flush();
    const front = t.bar(3);
    expect(front.p.cameraId).toBe(22);
    front.live();
    await advance(500);
    front.say('ready', 'shown');
    // Another door replaced it before it was up: its notification at once, not counted against the bar.
    expect(b.error).toMatchObject({ code: 'BAR_REPLACED' });
    await advance(READY_MS);
    await advance(EARLY_MS);
    expect(c.value).toMatchObject({ via: 'bar' });
  });

  it('the Ring page becoming visible closes the bar', async () => {
    const t = await checked();
    track(t.route.show(KITCHEN));
    await flush();
    const b = t.bar(1);
    const live = b.live();
    b.say('ready', 'shown');
    await advance(EARLY_MS + 10);
    t.route.setPageVisible(true);
    expect(live.sent).toEqual(['close\n']);
    expect(t.route.status().showing).toBe(true);
    b.say('closed', 'service');
    expect(t.route.status().showing).toBe(false);
    expect(t.route.status().lastEnd).toMatchObject({ how: 'closed/service' });
  });

  it('logged out: no bar (BAR_NO_LOGIN, nothing launched); Log out closes a bar that is up', async () => {
    let loggedIn = true;
    const t = await checked({ access: () => (loggedIn ? Promise.resolve({ accessToken: 'A', hardwareId: 'h' }) : Promise.reject(Object.assign(new Error('x'), { code: 'NO_LOGIN' }))) });
    track(t.route.show(KITCHEN));
    await flush();
    const live = t.bar(1).live();
    t.bar(1).say('ready', 'shown');
    t.route.close('logout');
    expect(live.sent).toEqual(['close\n']);
    loggedIn = false;
    await expect(t.route.show(FRONT)).rejects.toMatchObject({ code: 'BAR_NO_LOGIN' });
    expect(t.barLaunches()).toHaveLength(2);
  });

  it(`${FAILURES_OFF} failed presses in a row of a bar that ran: the bar is not used again in this process`, async () => {
    const t = await checked();
    for (let i = 0; i < FAILURES_OFF; i++) {
      const out = track(t.route.show(KITCHEN));
      await flush();
      t.bar(i + 1).live(); // the bar ran (it reached the service), but never said ready
      await advance(READY_MS + 10);
      expect(out.error).toMatchObject({ code: 'BAR_NO_READY' });
    }
    expect(t.route.status()).toMatchObject({ state: 'unavailable', why: 'presses-failed', failures: FAILURES_OFF });
    expect(t.route.wanted()).toBe(false);
  });

  it('M4: launches whose bar never reached the service (a client holding the port, say) fall back but never turn the bar off', async () => {
    const t = await checked();
    for (let i = 0; i < FAILURES_OFF + 2; i++) {
      const out = track(t.route.show(KITCHEN));
      await flush();
      // Requests without a valid code don't count as the bar reaching the service.
      expect(t.req('/bar/' + 'e'.repeat(32) + '/live').status).toBe(404);
      await advance(READY_MS + 10);
      expect(out.error).toMatchObject({ code: 'BAR_NO_READY' });
    }
    expect(t.route.status()).toMatchObject({ state: 'available', failures: 0 });
    expect(t.route.wanted()).toBe(true);
  });

  it('I1: a bar that reports its own early close or an error after ready, before 3 s, is not shown: one notification', async () => {
    for (const [state, reason, code] of [['closed', 'early', 'BAR_EARLY'], ['error', 'render', 'BAR_ERROR'], ['closed', 'whatever', 'BAR_EARLY']]) {
      const t = await checked();
      const out = track(t.route.show(KITCHEN));
      await flush();
      const b = t.bar(1);
      const live = b.live();
      b.say('ready', 'shown');
      await advance(1000);
      b.say(state, reason); // reported before the live line ends (both on loopback)
      await flush();
      expect(out.error, state + '/' + reason).toMatchObject({ code });
      live.gone();
      await advance(EARLY_MS);
      expect(out.value).toBeUndefined();
    }
  });

  it('I1: closes that mean the bar did its job count as shown (Back, the 30 s, the service), and so does Watch', async () => {
    for (const [state, reason] of [['closed', 'back'], ['closed', 'timeout'], ['closed', 'service'], ['watch', 'ok']]) {
      const t = await checked();
      const out = track(t.route.show(KITCHEN));
      await flush();
      const b = t.bar(1);
      b.live();
      b.say('ready', 'shown');
      await advance(1000);
      b.say(state, reason);
      await flush();
      expect(out.value, state + '/' + reason).toMatchObject({ via: 'bar' });
    }
  });

  it('after 3 s a reported early close changes nothing (the press was shown)', async () => {
    const t = await checked();
    const out = track(t.route.show(KITCHEN));
    await flush();
    const b = t.bar(1);
    b.live();
    b.say('ready', 'shown');
    await advance(EARLY_MS + 10);
    b.say('closed', 'early');
    await flush();
    expect(out.value).toMatchObject({ via: 'bar' });
    expect(t.route.status()).toMatchObject({ failures: 0, lastEnd: { how: 'closed/early' } });
  });

  it('M5: watch launch-unknown (the TV answered the bar late): Ring is launched only if its page has not shown up within the wait', async () => {
    const t = await checked();
    track(t.route.show(KITCHEN));
    await flush();
    let b = t.bar(1);
    b.live();
    b.say('ready', 'shown');
    await advance(500);
    b.say('watch', 'launch-unknown');
    await advance(WATCH_WAIT_MS - 100);
    t.route.setPageVisible(true); // Ring did open
    await advance(1000);
    expect(t.ringLaunches()).toHaveLength(0);

    t.route.setPageVisible(false);
    track(t.route.show(FRONT));
    await flush();
    b = t.bar(2);
    b.live();
    b.say('ready', 'shown');
    await advance(500);
    b.say('watch', 'launch-unknown');
    b.say('watch', 'launch-failed'); // a second final report is ignored
    await advance(WATCH_WAIT_MS + 10);
    expect(t.ringLaunches().map((c) => c.params)).toEqual([{ id: 'com.family.ringtv', params: launchParams(FRONT) }]);
    await advance(WATCH_WAIT_MS * 2);
    expect(t.ringLaunches()).toHaveLength(1);
  });

  it('M2: a code is matched in constant time against every launch in play, never by a keyed lookup', async () => {
    // Two launches in play: the check (its window still up, holding its live line) and a press.
    const t = setup();
    await t.route.start();
    await advance(START_DELAY_MS);
    const c = t.bar(0);
    c.live();
    c.say('ready', 'check');
    await flush();
    track(t.route.show(KITCHEN));
    await flush();
    const spy = vi.spyOn(nodeCrypto, 'timingSafeEqual');
    try {
      expect(t.req('/bar/' + 'd'.repeat(32) + '/ready/shown').status).toBe(404);
      expect(spy).toHaveBeenCalledTimes(2); // both launches compared, no early exit
      spy.mockClear();
      expect(t.bar(1).say('ready', 'shown').status).toBe(204);
      expect(spy).toHaveBeenCalledTimes(2);
      // Only the exact 32-hex form is looked at all.
      const n = t.bar(1).p.report.nonce;
      expect(t.req('/bar/' + n.slice(0, 31) + '/ready/shown').status).toBe(404);
      expect(t.req('/bar/' + n + 'a/ready/shown').status).toBe(404);
      expect(t.req('/bar/' + n.slice(0, 31) + 'A' + '/ready/shown').status).toBe(404);
      expect(t.req('/bar/' + n + '/ready/shown?x=1').status).toBe(404);
    } finally {
      spy.mockRestore();
    }
  });

  it('the TV refusing the launch: BAR_LAUNCH_FAILED', async () => {
    let refuse = false;
    const t = await checked({ launch: () => (refuse ? Promise.reject({ errorCode: -1 }) : Promise.resolve({ returnValue: true })) });
    refuse = true;
    await expect(t.route.show(KITCHEN)).rejects.toMatchObject({ code: 'BAR_LAUNCH_FAILED' });
  });

  it('only requests naming a launch in play are taken', async () => {
    const t = await checked();
    track(t.route.show(KITCHEN));
    await flush();
    expect(t.req('/bar/' + 'f'.repeat(32) + '/ready/shown').status).toBe(404);
    expect(t.req('/bar/' + t.bar(1).p.report.nonce + '/explode/now').status).toBe(400);
    expect(t.req('/other').status).toBe(404);
    expect(t.bar(1).say('ready', 'shown').status).toBe(204);
  });

  it('failNext (simulate { barOff }): only the next press falls back, with nothing launched', async () => {
    const t = await checked();
    t.route.failNext();
    await expect(t.route.show(KITCHEN)).rejects.toMatchObject({ code: 'BAR_TEST_OFF' });
    expect(t.barLaunches()).toHaveLength(1); // the check only
    track(t.route.show(KITCHEN));
    await flush();
    expect(t.barLaunches()).toHaveLength(2);
  });

  it('cannot listen: no bar for that press', async () => {
    const t = setup({ noListen: true, saved: { app: '1.0.0:4096:111', firmware: '8.5.0/13.50.44', result: 'available', at: 5 } });
    await t.route.start();
    await expect(t.route.show(KITCHEN)).rejects.toMatchObject({ code: 'BAR_LISTEN' });
  });
});

describe('notify.show with the bar route', () => {
  function notifier(bar: any) {
    const toasts: any[] = [];
    const n = createNotifier({
      call: (uri: string, params: any) => { toasts.push({ uri, params }); return Promise.resolve({ returnValue: true, toastId: 't1' }); },
      connect: () => Promise.reject(Object.assign(new Error('x'), { code: 'SSAP_UNAVAILABLE' })),
      keyStore: { read: async () => null, write: async () => {}, remove: async () => {} },
      bar,
    });
    return { n, toasts };
  }

  it('available: the bar, no notification', async () => {
    const t = await checked();
    const { n, toasts } = notifier(t.route);
    const out = track(n.show(KITCHEN, 'bubble'));
    await flush();
    t.bar(1).live();
    t.bar(1).say('ready', 'shown');
    await advance(EARLY_MS + 10);
    expect(out.value).toEqual({ via: 'bar', id: null });
    expect(toasts).toEqual([]);
  });

  it('unavailable: the notification at once, nothing launched', async () => {
    const t = setup({ installed: false });
    await t.route.start();
    const { n, toasts } = notifier(t.route);
    expect(await n.show(KITCHEN, 'bubble')).toEqual({ via: 'toast', id: 't1' });
    expect(toasts).toHaveLength(1);
    expect(t.barLaunches()).toHaveLength(0);
  });

  it('no ready in 2 s: exactly one notification for that press, even if the bar turns up after', async () => {
    const t = await checked();
    const { n, toasts } = notifier(t.route);
    const out = track(n.show(KITCHEN, 'bubble'));
    await flush();
    await advance(READY_MS + 10);
    expect(out.value).toEqual({ via: 'toast', id: 't1', fellBack: 'BAR_NO_READY' });
    t.bar(1).live();
    t.bar(1).say('ready', 'shown');
    await advance(EARLY_MS + 10);
    expect(toasts).toHaveLength(1);
    expect(toasts[0].params.message).toBe("Someone's at the Kitchen");
  });

  it('an early close: exactly one notification', async () => {
    const t = await checked();
    const { n, toasts } = notifier(t.route);
    const out = track(n.show(KITCHEN, 'bubble'));
    await flush();
    const live = t.bar(1).live();
    t.bar(1).say('ready', 'shown');
    await advance(1000);
    live.gone();
    await advance(EARLY_MS);
    expect(out.value).toEqual({ via: 'toast', id: 't1', fellBack: 'BAR_EARLY' });
    expect(toasts).toHaveLength(1);
  });
});

describe('final review I1: presses for different cameras close together each end in one outcome', () => {
  function notifier(bar: any) {
    const toasts: any[] = [];
    const n = createNotifier({
      call: (uri: string, params: any) => { toasts.push({ uri, params }); return Promise.resolve({ returnValue: true, toastId: 't' + toasts.length }); },
      connect: () => Promise.reject(Object.assign(new Error('x'), { code: 'SSAP_UNAVAILABLE' })),
      keyStore: { read: async () => null, write: async () => {}, remove: async () => {} },
      bar,
    });
    return { n, toasts };
  }
  const GARDEN = { dingId: 'm1', cameraId: 33, cameraName: 'Garden', kind: 'motion', at: 1792930000500 };

  it("the reviewer's sequence: A's live line up, B (another camera) replaces it, A's line ends: A gets its notification, B its bar", async () => {
    const t = await checked();
    const a = track(t.route.show(FRONT));
    await flush();
    const aBar = t.bar(1);
    const aLive = aBar.live();
    const b = track(t.route.show(GARDEN));
    await flush();
    expect(a.error).toMatchObject({ code: 'BAR_REPLACED' });
    aLive.gone(); // the bar follows B's nonce
    const bBar = t.bar(2);
    bBar.live();
    bBar.say('ready', 'shown');
    await advance(EARLY_MS + 10);
    expect(b.value).toMatchObject({ via: 'bar' });
    expect(t.route.status()).toMatchObject({ state: 'available', failures: 0 }); // a replaced press is not the bar's failure
  });

  it('a ding and motion in one poll (delivered in the same turn): the ding gets a notification, the motion its bar; nothing is lost', async () => {
    const t = await checked();
    const { n, toasts } = notifier(t.route);
    const ding = track(n.show(FRONT, 'bubble'));
    const motion = track(n.show(GARDEN, 'bubble'));
    await flush();
    expect(t.barLaunches().map((c) => c.params.params.cameraId)).toEqual([undefined, 22, 33]);
    expect(ding.value).toEqual({ via: 'toast', id: 't1', fellBack: 'BAR_REPLACED' });
    expect(toasts[0].params.message).toBe("Someone's at the Front Door");
    // The bar app may have started on the ding's launch before the motion's arrived.
    t.bar(1).live().gone();
    const m = t.bar(2);
    m.live();
    m.say('ready', 'shown');
    await advance(EARLY_MS + 10);
    expect(motion.value).toEqual({ via: 'bar', id: null });
    expect(toasts).toHaveLength(1);
  });

  it('two dings 1 s apart for different cameras, the first shown by then: it counts as shown; the second gets the bar; one outcome each', async () => {
    const t = await checked();
    const { n, toasts } = notifier(t.route);
    const first = track(n.show(KITCHEN, 'stay'));
    await flush();
    const k = t.bar(1);
    const kLive = k.live();
    await advance(800);
    k.say('ready', 'shown');
    await advance(200);
    const second = track(n.show(FRONT, 'stay'));
    await flush();
    expect(first.value).toEqual({ via: 'bar', id: null });
    kLive.gone();
    const f = t.bar(2);
    f.live();
    f.say('ready', 'shown');
    await advance(EARLY_MS + 10);
    expect(second.value).toEqual({ via: 'bar', id: null });
    expect(toasts).toEqual([]);
  });

  it('two dings 1 s apart for different cameras, the first bar not up yet: the first gets a notification, the second its bar', async () => {
    const t = await checked();
    const { n, toasts } = notifier(t.route);
    const first = track(n.show(KITCHEN, 'bubble'));
    await flush();
    t.bar(1).live(); // running, but not ready after 1 s (a slow cold start)
    await advance(1000);
    const second = track(n.show(FRONT, 'bubble'));
    await flush();
    expect(first.value).toEqual({ via: 'toast', id: 't1', fellBack: 'BAR_REPLACED' });
    const f = t.bar(2);
    f.live();
    f.say('ready', 'shown');
    await advance(READY_MS + EARLY_MS);
    expect(second.value).toEqual({ via: 'bar', id: null });
    expect(toasts).toHaveLength(1);
  });
});

describe('final review I2: how a shown bar ended (show opts.onEnd)', () => {
  it('its 30 s ran out: closed/timeout; Back: closed/back; Watch: watch/ok; once each', async () => {
    for (const [state, reason, how] of [['closed', 'timeout', 'closed/timeout'], ['closed', 'back', 'closed/back'], ['watch', 'ok', 'watch/ok']]) {
      const t = await checked();
      const ends: string[] = [];
      track(t.route.show(KITCHEN, { onEnd: (h: string) => ends.push(h) }));
      await flush();
      const b = t.bar(1);
      const live = b.live();
      b.say('ready', 'shown');
      await advance(EARLY_MS + 10);
      expect(ends).toEqual([]);
      await advance(26000);
      b.say(state, reason);
      live.gone();
      await flush();
      expect(ends, how).toEqual([how]);
    }
  });

  it('a newer press: replaced; a press that fell back never hears of its bar again', async () => {
    const t = await checked();
    const ends: string[] = [];
    track(t.route.show(KITCHEN, { onEnd: (h: string) => ends.push(h) }));
    await flush();
    t.bar(1).live();
    t.bar(1).say('ready', 'shown');
    await advance(EARLY_MS + 10);
    track(t.route.show(FRONT));
    await flush();
    expect(ends).toEqual(['replaced']);

    const u = await checked();
    const none: string[] = [];
    const out = track(u.route.show(KITCHEN, { onEnd: (h: string) => none.push(h) }));
    await flush();
    await advance(READY_MS + 10);
    expect(out.error).toMatchObject({ code: 'BAR_NO_READY' });
    u.bar(1).live();
    u.bar(1).say('ready', 'shown');
    u.bar(1).say('closed', 'timeout');
    await flush();
    expect(none).toEqual([]);
  });
});

describe('final review M7 and I4: when the check runs', () => {
  const failed = (at: number) => ({ app: '1.0.0:4096:111', firmware: '8.5.0/13.50.44', result: 'unavailable', at });

  it('a check this install failed less than 24 h ago is not run again, and the bar stays off', async () => {
    const t = setup({ saved: failed(Date.now() - 60 * 60 * 1000) });
    await t.route.start();
    await advance(START_DELAY_MS * 2);
    t.route.setPageVisible(false);
    await flush();
    expect(t.barLaunches()).toHaveLength(0);
    expect(t.route.status()).toMatchObject({ state: 'unavailable', why: 'check-failed' });
    expect(t.route.wanted()).toBe(false);
  });

  it('a day later it runs again once, from the start timer only (never because the Ring page was hidden)', async () => {
    const t = setup({ saved: failed(Date.now() - RECHECK_MS - 1000) });
    await t.route.start();
    t.route.setPageVisible(false); // a hidden page is no reason to run it
    await flush();
    expect(t.barLaunches()).toHaveLength(0);
    expect(t.route.wanted()).toBe(false); // meanwhile presses get the notification at once
    await advance(START_DELAY_MS);
    expect(t.barLaunches().map((c) => c.params.params.mode)).toEqual(['check']);
    await advance(CHECK_READY_MS + 10); // fails again
    expect(t.saved[t.saved.length - 1]).toMatchObject({ result: 'unavailable' });
    t.route.setPageVisible(true);
    t.route.setPageVisible(false);
    await advance(START_DELAY_MS * 3);
    expect(t.barLaunches()).toHaveLength(1);
  });

  it('a re-run due while the Ring page is up is skipped for this process', async () => {
    const t = setup({ saved: failed(Date.now() - RECHECK_MS - 1000) });
    t.route.setPageVisible(true);
    await t.route.start();
    await advance(START_DELAY_MS);
    t.route.setPageVisible(false);
    await advance(START_DELAY_MS * 3);
    expect(t.barLaunches()).toHaveLength(0);
    expect(t.route.status()).toMatchObject({ state: 'unavailable', why: 'check-failed' });
  });

  it('never over a TV in standby: the check waits for the screen to be on', async () => {
    let on = false;
    let asked = 0;
    const t = setup({ screenOn: async () => { asked++; return on; } });
    await t.route.start();
    await advance(START_DELAY_MS);
    expect(asked).toBe(1);
    expect(t.barLaunches()).toHaveLength(0);
    await advance(SCREEN_WAIT_MS);
    expect(t.barLaunches()).toHaveLength(0);
    on = true;
    await advance(SCREEN_WAIT_MS);
    expect(t.barLaunches().map((c) => c.params.params.mode)).toEqual(['check']);
  });
});

describe('owner bug 2026-10-28: a TV that has shown the bar is not written off by one failed check', () => {
  const FW = '8.5.0/13.50.44';
  const refusedOnce = () => {
    let n = 0;
    return (params: any) => (params.params && params.params.mode === 'check' && n++ === 0 ? Promise.reject({ errorCode: -1 }) : Promise.resolve({ returnValue: true }));
  };

  it('a check that passes, or a press that shows the bar, saves the firmware it worked on', async () => {
    const t = await checked();
    expect(t.record()).toMatchObject({ result: 'available', worked: FW });
  });

  it('on a firmware the bar worked on, a refused check leaves presses trying the bar and runs again when Ring is next hidden', async () => {
    const t = setup({ saved: { app: '0.9.0:1:1', firmware: FW, result: 'available', at: 5, worked: FW }, launch: refusedOnce() });
    await t.route.start();
    await advance(START_DELAY_MS);
    expect(t.route.status()).toMatchObject({ state: 'unknown', why: 'check-failed-retry' });
    expect(t.route.wanted()).toBe(true);
    expect(t.record()).toMatchObject({ result: 'unavailable', worked: FW });
    t.route.setPageVisible(true);
    t.route.setPageVisible(false);
    await flush();
    const c = t.bar(1);
    expect(c.p.mode).toBe('check');
    const live = c.live();
    c.say('ready', 'check');
    await flush();
    live.gone();
    expect(t.route.status()).toMatchObject({ state: 'available', proof: 'check' });
  });

  it('a saved failed check is no reason to wait a day on a firmware the bar worked on', async () => {
    const t = setup({ saved: { app: '1.0.0:4096:111', firmware: FW, result: 'unavailable', at: Date.now() - 60 * 1000, worked: FW } });
    await t.route.start();
    expect(t.route.status()).toMatchObject({ state: 'unknown' });
    expect(t.route.wanted()).toBe(true);
    await advance(START_DELAY_MS);
    expect(t.barLaunches().map((c) => c.params.params.mode)).toEqual(['check']);
  });

  it('a record from before this fix: an earlier "available" on the same firmware counts as worked', async () => {
    const t = setup({ saved: { app: '0.9.0:1:1', firmware: FW, result: 'available', at: 5 }, launch: refusedOnce() });
    await t.route.start();
    await advance(START_DELAY_MS);
    expect(t.route.status()).toMatchObject({ state: 'unknown', why: 'check-failed-retry' });
    expect(t.record()).toMatchObject({ worked: FW });
  });

  it('worked on another firmware does not count: a refused check turns the bar off as before', async () => {
    const t = setup({ saved: { app: '0.9.0:1:1', firmware: '8.4.0/13.40.00', result: 'available', at: 5, worked: '8.4.0/13.40.00' }, launch: () => Promise.reject({ errorCode: -1 }) });
    await t.route.start();
    await advance(START_DELAY_MS);
    expect(t.route.status()).toMatchObject({ state: 'unavailable', why: 'launch-refused' });
    expect(t.route.wanted()).toBe(false);
  });

  it(`at most ${CHECK_RETRIES} failed checks in one run, then the bar is off until the next start`, async () => {
    const t = setup({ saved: { app: '0.9.0:1:1', firmware: FW, result: 'available', at: 5, worked: FW }, launch: () => Promise.reject({ errorCode: -1 }) });
    await t.route.start();
    await advance(START_DELAY_MS);
    for (let i = 1; i < CHECK_RETRIES; i++) {
      expect(t.route.status()).toMatchObject({ state: 'unknown', why: 'check-failed-retry' });
      t.route.setPageVisible(true);
      t.route.setPageVisible(false);
      await flush();
    }
    expect(t.barLaunches()).toHaveLength(CHECK_RETRIES);
    expect(t.route.status()).toMatchObject({ state: 'unavailable', why: 'launch-refused' });
    expect(t.route.wanted()).toBe(false);
    t.route.setPageVisible(true);
    t.route.setPageVisible(false);
    await flush();
    expect(t.barLaunches()).toHaveLength(CHECK_RETRIES);
  });
});

describe('the real loopback listener (httpListen)', () => {
  beforeEach(() => { vi.useRealTimers(); });

  const get = (port: number, path: string) => new Promise<{ status: number; body: string; headers: any }>((resolve, reject) => {
    const r = http.get({ host: '127.0.0.1', port, path }, (res: any) => {
      let body = '';
      res.on('data', (d: any) => { body += d; });
      res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }));
    });
    r.on('error', reject);
  });

  it('listens on 127.0.0.1 only, answers a report, holds the live line, writes commands and sees it end', async () => {
    const seen: string[] = [];
    let held: any = null;
    let goneCount = 0;
    const s = await httpListen((url: string, conn: any) => {
      seen.push(url);
      if (url.endsWith('/live')) {
        held = conn;
        conn.hold();
        conn.onGone(() => { goneCount++; });
      } else conn.reply(url.indexOf('/bar/') === 0 ? 204 : 404);
    });
    try {
      expect(s.port).toBeGreaterThan(0);
      const r = await get(s.port, '/bar/abcdef0123456789/ready/shown');
      expect(r.status).toBe(204);
      expect((await get(s.port, '/nope')).status).toBe(404);
      // The live line: held open, a command arrives on it; the client going away is seen.
      const chunks: string[] = [];
      let headersSeen: any = null;
      const ended = new Promise<void>((resolve) => {
        const lr = http.get({ host: '127.0.0.1', port: s.port, path: '/bar/abcdef0123456789/live' }, (res: any) => {
          headersSeen = res.headers;
          res.on('data', (d: any) => {
            chunks.push(String(d));
            if (chunks.join('').indexOf('close\n') >= 0) lr.destroy();
          });
        });
        lr.on('close', () => resolve());
        lr.on('error', () => {});
      });
      while (!held) await new Promise((r) => setTimeout(r, 5));
      held.send('close\n');
      await ended;
      for (let i = 0; i < 50 && goneCount === 0; i++) await new Promise((r) => setTimeout(r, 10));
      // A first line long enough to get past Chromium's type sniffing (it held a short "close" back
      // on lgtv), then the command.
      const text = chunks.join('');
      expect(headersSeen['x-content-type-options']).toBe('nosniff');
      expect(text.split('\n')).toEqual(['ok' + ' '.repeat(1024), 'close', '']);
      expect(goneCount).toBeGreaterThan(0);
      expect(seen).toEqual(['/bar/abcdef0123456789/ready/shown', '/nope', '/bar/abcdef0123456789/live']);
    } finally {
      s.close();
    }
  });
  it('M6: bound to 127.0.0.1, no CORS header; a held live line, then close() destroys every socket', async () => {
    let held: any = null;
    const s = await httpListen((url: string, conn: any) => {
      if (url.endsWith('/live')) { held = conn; conn.hold(); } else conn.reply(204);
    });
    let closed = false;
    try {
      expect(s.address).toBe('127.0.0.1');
      const r = await get(s.port, '/bar/' + 'a'.repeat(32) + '/ready/shown');
      expect(r.headers['access-control-allow-origin']).toBeUndefined();
      const lr = http.get({ host: '127.0.0.1', port: s.port, path: '/bar/' + 'a'.repeat(32) + '/live' }, (res: any) => { res.on('data', () => {}); });
      const gone = new Promise<void>((resolve) => { lr.on('close', () => resolve()); lr.on('error', () => {}); });
      while (!held) await new Promise((r2) => setTimeout(r2, 5));
      s.close();
      closed = true;
      await gone; // the held socket was destroyed, not left open
      held.send('close\n'); // a write after the end: ignored, no crash
      held.end();
    } finally {
      if (!closed) s.close();
    }
  });

  it('M3/M4/M6: hostile requests: non-GET 405, an over-long path 414, a refused request loses its connection, a silent connection is dropped', async () => {
    const s = await httpListen((url: string, conn: any) => conn.reply(url.indexOf('/bar/ok') === 0 ? 204 : 404));
    try {
      const status = (opts: any) => new Promise<{ status: number; closed: boolean }>((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port: s.port, agent: false, ...opts }, (res: any) => {
          res.on('data', () => {});
          res.on('end', () => resolve({ status: res.statusCode, closed: res.headers.connection === 'close' }));
        });
        r.on('error', reject);
        r.end();
      });
      expect(await status({ method: 'POST', path: '/bar/ok' })).toEqual({ status: 405, closed: true });
      expect(await status({ method: 'GET', path: '/bar/' + 'x'.repeat(300) })).toEqual({ status: 414, closed: true });
      expect(await status({ method: 'GET', path: '/bar/nope' })).toEqual({ status: 404, closed: true });
      // Oversized headers: refused by Node itself, and the service lives on.
      await status({ method: 'GET', path: '/bar/ok', headers: { 'x-big': 'y'.repeat(100 * 1024) } }).then((r) => expect(r.status).toBe(431), () => {});
      expect((await status({ method: 'GET', path: '/bar/ok' })).status).toBe(204);
      // A connection that never sends a request is dropped within REQUEST_MS (plus a margin).
      const t0 = Date.now();
      await new Promise<void>((resolve) => {
        const sock = net.connect(s.port, '127.0.0.1');
        sock.on('close', () => resolve());
        sock.on('error', () => {});
      });
      expect(Date.now() - t0).toBeLessThan(REQUEST_MS + 2500);
    } finally {
      s.close();
    }
  }, 15000);
});

describe('I2: the install stamp (readStamp)', () => {
  it("is the build's bar-stamp.json (app and bar versions, the bar bundle hash); a source checkout falls back to this file", () => {
    const dir = mkdtempSync(join(tmpdir(), 'ring-barstamp-'));
    try {
      writeFileSync(join(dir, 'barRoute.js'), '// x');
      expect(readStamp(dir)).toMatch(/^src \d+:\d+$/);
      writeFileSync(join(dir, STAMP_FILE), JSON.stringify({ app: '1.0.0', bar: '1.0.0', hash: 'a'.repeat(64) }));
      const a = readStamp(dir);
      expect(a).toBe('app 1.0.0 bar 1.0.0 ' + 'a'.repeat(16));
      writeFileSync(join(dir, STAMP_FILE), JSON.stringify({ app: '1.0.0', bar: '1.0.0', hash: 'b'.repeat(64) }));
      expect(readStamp(dir)).not.toBe(a);
      writeFileSync(join(dir, STAMP_FILE), JSON.stringify({ app: '1.0.1', bar: '1.0.0', hash: 'a'.repeat(64) }));
      expect(readStamp(dir)).not.toBe(a);
      writeFileSync(join(dir, STAMP_FILE), '{ broken');
      expect(readStamp(dir)).toMatch(/^src /);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
