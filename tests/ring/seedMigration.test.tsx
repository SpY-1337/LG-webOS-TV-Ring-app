// @vitest-environment jsdom
// On-TV finding (lgtv, 4aae717): after token-seed the reloaded page stayed on Login, ring.auth still
// there, no "login in the service" marker, and the service said it held no login. These drive a page
// start as on the TV: exactly what seedToken writes, the real alerts client over a PalmServiceBridge
// stand-in, and the real service (on a fake disk) that starts cold and answers its first call only
// after ~5 s.
import { act, cleanup, render } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { App } from '../../src/app/App';
import { createAlertsClient } from '../../src/alerts/alertsClient';
import { accept } from '../../src/legal/acceptance';
import { createLoginHolder, LOGIN_DIAG_KEY, LOGIN_IN_SERVICE_KEY } from '../../src/ring/loginHolder';
import { fakeFs, fakeHttps, FakeService, requireAlerts } from '../alerts/fakes';

const { createStore } = requireAlerts('store.js');
const service = requireAlerts('service.js');

const HW = '95fe79aa-0000-4000-8000-000000000000';
const RT = 'TOKEN-0-abcdefghij';
const SVC_FILE = '/svc/login.json';
const COLD_MS = 5000;

/**
 * The real service behind a PalmServiceBridge stand-in. Its first call waits COLD_MS (a cold start);
 * `refuseWrites`: the disk refuses to create files in the service's directory.
 */
function tvBridge(opts: { refuseWrites?: boolean } = {}) {
  const disk = fakeFs();
  if (opts.refuseWrites) disk.fail.write = true;
  const https = fakeHttps(() => ({ status: 200, body: { access_token: 'ACCESS-1', refresh_token: 'TOKEN-1-abcdefghij', expires_in: 3600 } }));
  const svc = service.start(FakeService, { store: createStore(SVC_FILE, { fs: disk.fs }), https, log: () => {} });
  const calls: string[] = [];
  let warmAt: number | null = null;
  class FakePSB {
    onservicecallback: (m: string) => void = () => {};
    call(uri: string, params: string) {
      const method = uri.split('/').pop() as string;
      calls.push(method);
      if (warmAt === null) warmAt = Date.now() + COLD_MS;
      setTimeout(() => {
        svc.call(method, JSON.parse(params)).then((r: any) => this.onservicecallback(JSON.stringify(r)));
      }, Math.max(0, warmAt - Date.now()));
    }
    cancel() {}
  }
  (window as any).PalmServiceBridge = FakePSB;
  return { svc, disk, calls, https, holds: () => disk.files.has(SVC_FILE) };
}

/** Exactly what tools/token-lib.mjs seedToken writes. */
function seed() {
  localStorage.setItem('ring.auth', JSON.stringify({ refreshToken: RT }));
  localStorage.setItem('ring.hardwareId', JSON.stringify(HW));
}

function fakeClient() {
  return {
    reset: vi.fn(),
    refreshAccess: vi.fn(async () => 'access'),
    registerSession: vi.fn(async () => undefined),
    request: vi.fn(async (url: string) => (url.indexOf('ring_devices') >= 0 ? { doorbots: [], stickup_cams: [] } : url.indexOf('dings') >= 0 ? [] : { user_locations: [] })),
    onLoggedOut: vi.fn(() => () => undefined),
  } as any;
}

const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const diag = () => JSON.parse(localStorage.getItem(LOGIN_DIAG_KEY) as string);

beforeEach(() => {
  localStorage.clear();
  accept();
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as any).PalmServiceBridge;
});

it('token-seed, then a page start against a cold service: ring.auth moves into the service and the session starts', async () => {
  const tv = tvBridge();
  seed();
  const client = fakeClient();
  const r = render(<App client={client} loginHolder={createLoginHolder({ api: createAlertsClient() })} />);
  await advance(COLD_MS + 2000);
  expect(tv.holds()).toBe(true);
  expect(localStorage.getItem('ring.auth')).toBeNull();
  expect(localStorage.getItem(LOGIN_IN_SERVICE_KEY)).toBe('true');
  expect(client.refreshAccess).toHaveBeenCalled(); // the session started, not Login
  expect(r.queryByText('Log in')).toBeNull();
  expect(diag()).toMatchObject({ chose: 'service', migrated: 'adopted' });
  expect(diag().pingMs).toBeGreaterThanOrEqual(COLD_MS);
});

it('the service cannot save the seeded login: no Login screen, ring.auth kept (never refreshed by the page), the reason recorded; Try again migrates once it can', async () => {
  const tv = tvBridge({ refuseWrites: true });
  seed();
  const client = fakeClient();
  const r = render(<App client={client} loginHolder={createLoginHolder({ api: createAlertsClient() })} />);
  await advance(COLD_MS + 5000);
  // What lgtv showed was Login here, with ring.auth kept and nothing to say why.
  expect(r.queryByText('Log in')).toBeNull();
  expect(r.getByText(/could not keep your Ring login[\s\S]*STORE_FAILED/)).toBeTruthy();
  expect(JSON.parse(localStorage.getItem('ring.auth') as string).refreshToken).toBe(RT);
  expect(tv.holds()).toBe(false);
  expect(tv.https.posts.length).toBe(0); // nobody refreshed it
  expect(client.refreshAccess).not.toHaveBeenCalled();
  expect(diag()).toMatchObject({ chose: 'service', migrated: 'failed', reason: expect.stringMatching(/STORE_FAILED.*ENOSPC/) });
  expect(JSON.stringify(diag())).not.toMatch(/TOKEN-/);

  // The disk takes it again: Try again hands it over and starts the session.
  tv.disk.fail.write = false;
  await act(() => { r.getByText('Try again').click(); });
  await advance(2000);
  expect(tv.holds()).toBe(true);
  expect(localStorage.getItem('ring.auth')).toBeNull();
  expect(localStorage.getItem(LOGIN_IN_SERVICE_KEY)).toBe('true');
  expect(client.refreshAccess).toHaveBeenCalled();
  expect(diag()).toMatchObject({ migrated: 'adopted' });
});

it('the service says why it could not save: STORE_FAILED with the disk error code, and nothing of the login', async () => {
  vi.useRealTimers();
  const tv = tvBridge({ refuseWrites: true });
  const r = await tv.svc.call('adoptLogin', { refreshToken: RT, hardwareId: HW });
  expect(r).toMatchObject({ returnValue: false, errorCode: 'STORE_FAILED', cause: 'ENOSPC' });
  expect(JSON.stringify(r)).not.toMatch(/TOKEN-|95fe79aa/);
});

it('the diagnostic when the service never answers: the localStorage holder, and why', async () => {
  class Silent {
    onservicecallback: (m: string) => void = () => {};
    call() {}
    cancel() {}
  }
  (window as any).PalmServiceBridge = Silent;
  const ready = createLoginHolder({ api: createAlertsClient() });
  await vi.advanceTimersByTimeAsync(30000);
  expect((await ready).kind).toBe('local');
  expect(diag()).toMatchObject({ chose: 'local', pingMs: null, pings: 2, migrated: 'none', reason: expect.stringMatching(/did not answer/) });
});
