// @vitest-environment jsdom
// Where the TV's Ring login lives (src/ring/loginHolder.ts): the alerts service when it answers,
// else localStorage. The page never refreshes the login itself while the service holds it.
import { afterEach, beforeEach, vi } from 'vitest';
import { AlertsError } from '../../src/alerts/alertsClient';
import type { AlertsApi } from '../../src/alerts/alertsClient';
import * as oauth from '../../src/ring/oauth';
import { RingClient } from '../../src/ring/client';
import { createLoginHolder, getLoginHolder, LOGIN_IN_SERVICE_KEY, LoginNotKeptError, LOGOUT_PENDING_KEY } from '../../src/ring/loginHolder';
import { TokenStore } from '../../src/ring/tokenStore';
import { LoggedOutError, RateLimitedError, RingHttpError } from '../../src/ring/types';

vi.mock('../../src/ring/oauth', async (importOriginal) => {
  const real: any = await importOriginal();
  return { ...real, refreshAccess: vi.fn(real.refreshAccess) };
});

const HW = '95fe79aa-0000-4000-8000-000000000000';

/** An alerts service holding at most one login, as login.js does (the parts the page sees). */
function fakeApi(opts: { up?: boolean; login?: string | null; hw?: string } = {}) {
  const st = { login: opts.login === undefined ? null : opts.login, hw: opts.hw || HW, n: 0, retired: [] as string[], frozen: null as string | null, up: opts.up !== false };
  const api = {
    st,
    ping: vi.fn(async () => st.up),
    hasLogin: vi.fn(async () => (st.login ? { hasLogin: true, hardwareId: st.hw, releasing: !!st.frozen } : { hasLogin: false, hardwareId: null, releasing: false })),
    adoptLogin: vi.fn(async (t: string, hw: string) => {
      if (st.retired.indexOf(t) >= 0) throw new AlertsError('STALE_LOGIN');
      st.login = t;
      st.hw = hw;
      st.frozen = null;
    }),
    access: vi.fn(async (_force?: boolean, _rejected?: string) => {
      if (!st.login) throw new AlertsError('NO_LOGIN');
      if (st.frozen) throw new AlertsError('RELEASING');
      st.n++;
      return { accessToken: 'access-' + st.n, expiresInS: 3600 };
    }),
    releaseLogin: vi.fn(async () => {
      if (!st.login) throw new AlertsError('NO_LOGIN');
      st.frozen = st.frozen || 'a1b2c3d4e5f60718a1b2c3d4e5f60718';
      return { refreshToken: st.login, hardwareId: st.hw, releaseId: st.frozen };
    }),
    confirmRelease: vi.fn(async (id: string) => {
      if (!st.login) return;
      if (id !== st.frozen) throw new AlertsError('NO_RELEASE');
      st.login = null;
      st.frozen = null;
    }),
    cancelRelease: vi.fn(async (id: string) => {
      if (!st.login || id !== st.frozen) throw new AlertsError('NO_RELEASE');
      st.frozen = null;
    }),
    logout: vi.fn(async () => { st.login = null; }),
  };
  return api as typeof api & AlertsApi;
}

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };

beforeEach(() => {
  localStorage.clear();
  vi.mocked(oauth.refreshAccess).mockClear();
  delete (window as any).__ringTokenPull;
  delete (window as any).__ringTokenPullResult;
});

const fastSleep = () => new Promise<void>((r) => setTimeout(r, 1));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('choosing the holder', () => {
  it('the service holder when ping answers; it becomes the active holder', async () => {
    const api = fakeApi({ login: 'RT-service' });
    const h = await createLoginHolder({ api });
    expect(h.kind).toBe('service');
    expect(getLoginHolder()).toBe(h);
    expect(await h.hasLogin()).toBe(true);
  });

  it('the localStorage holder when the service does not answer (browser, tests): ring.auth as before', async () => {
    const api = fakeApi({ up: false });
    new TokenStore().saveRefreshToken('RT-local');
    const h = await createLoginHolder({ api });
    expect(h.kind).toBe('local');
    expect(api.ping).toHaveBeenCalledTimes(2); // once more, for a slow cold start
    expect(api.adoptLogin).not.toHaveBeenCalled();
    expect(new TokenStore().getRefreshToken()).toBe('RT-local');
    expect(await h.hasLogin()).toBe(true);
    expect((window as any).__ringTokenPull).toBeUndefined();
  });
});

describe('migration of ring.auth into the service', () => {
  it('adopts ring.auth (with this TV\'s hardware id), then removes it', async () => {
    localStorage.setItem('ring.hardwareId', JSON.stringify(HW));
    new TokenStore().saveRefreshToken('RT-seeded');
    const api = fakeApi();
    await createLoginHolder({ api });
    expect(api.adoptLogin).toHaveBeenCalledWith('RT-seeded', HW);
    expect(localStorage.getItem('ring.auth')).toBeNull();
    expect(api.st.login).toBe('RT-seeded');
  });

  it('replaces a login the service held (a token-seed carries the one live copy)', async () => {
    new TokenStore().saveRefreshToken('RT-new');
    const api = fakeApi({ login: 'RT-old' });
    await createLoginHolder({ api });
    expect(api.st.login).toBe('RT-new');
    expect(localStorage.getItem('ring.auth')).toBeNull();
  });

  it('a stale ring.auth (the service rotated it away) is dropped and the service keeps its login', async () => {
    new TokenStore().saveRefreshToken('RT-dead');
    const api = fakeApi({ login: 'RT-live' });
    api.st.retired.push('RT-dead');
    await createLoginHolder({ api });
    expect(api.st.login).toBe('RT-live');
    expect(localStorage.getItem('ring.auth')).toBeNull();
  });

  it('any other failure keeps ring.auth for the next start, and the page still never refreshes it', async () => {
    new TokenStore().saveRefreshToken('RT-seeded');
    const api = fakeApi();
    api.adoptLogin.mockRejectedValueOnce(new AlertsError('TIMEOUT'));
    const h = await createLoginHolder({ api });
    expect(h.kind).toBe('service');
    expect(new TokenStore().getRefreshToken()).toBe('RT-seeded');
    await expect(h.access()).rejects.toBeInstanceOf(LoggedOutError);
    expect(oauth.refreshAccess).not.toHaveBeenCalled();
    // A login the service will not take as given (BAD_LOGIN) is kept too: never thrown away on a guess.
    api.adoptLogin.mockRejectedValueOnce(new AlertsError('BAD_LOGIN'));
    await createLoginHolder({ api });
    expect(new TokenStore().getRefreshToken()).toBe('RT-seeded');
  });

  it('takes the service\'s hardware id (the login\'s) when the page has another', async () => {
    localStorage.setItem('ring.hardwareId', JSON.stringify('page-made-id'));
    await createLoginHolder({ api: fakeApi({ login: 'RT', hw: HW }) });
    expect(new TokenStore().getHardwareId()).toBe(HW);
  });
});

describe('while the service holds the login, the page never refreshes it', () => {
  it('RingClient gets every access token from the service (force after a 401); oauth.refreshAccess is never called', async () => {
    const api = fakeApi({ login: 'RT' });
    await createLoginHolder({ api });
    const seen: string[] = [];
    let first = true;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      seen.push(String(url));
      if (String(url).indexOf('oauth') >= 0) throw new Error('the page must not call the token endpoint');
      const auth = init.headers.Authorization;
      if (first) { first = false; return { status: 401, ok: false, text: async () => '' }; }
      return { status: 200, ok: true, text: async () => JSON.stringify({ auth }) };
    }));
    const client = new RingClient();
    await client.refreshAccess();
    expect(await client.request('https://api.ring.com/clients_api/ring_devices')).toEqual({ auth: 'Bearer access-2' });
    // The retry names the refused token, so the service never hands it back.
    expect(api.access.mock.calls.map((c) => [!!c[0], c[1]])).toEqual([[false, undefined], [true, 'access-1']]);
    expect(seen.every((u) => u.indexOf('oauth') < 0)).toBe(true);
    expect(oauth.refreshAccess).not.toHaveBeenCalled();
  });

  it('service errors become the app\'s errors (Login, busy, Ring error)', async () => {
    const api = fakeApi({ login: 'RT' });
    const h = await createLoginHolder({ api });
    api.access.mockRejectedValueOnce(new AlertsError('LOGGED_OUT'));
    await expect(h.access()).rejects.toBeInstanceOf(LoggedOutError);
    api.access.mockRejectedValueOnce(new AlertsError('RATE_LIMITED'));
    await expect(h.access()).rejects.toBeInstanceOf(RateLimitedError);
    api.access.mockRejectedValueOnce(new AlertsError('HTTP_ERROR', 'Ring answered 503', 503));
    await expect(h.access()).rejects.toMatchObject({ status: 503 });
    api.access.mockRejectedValueOnce(new AlertsError('HTTP_ERROR', 'x', 503));
    await expect(h.access()).rejects.toBeInstanceOf(RingHttpError);
    expect(oauth.refreshAccess).not.toHaveBeenCalled();
  });

  it('a new login (Login / 2FA) goes to the service, not to ring.auth', async () => {
    const api = fakeApi();
    await createLoginHolder({ api });
    vi.stubGlobal('fetch', vi.fn(async () => ({ status: 200, text: async () => JSON.stringify({ access_token: 'a', refresh_token: 'RT-fresh' }) })));
    expect(await oauth.startLogin('me@example.co.uk', 'pw')).toEqual({ kind: 'ok' });
    expect(api.adoptLogin).toHaveBeenCalledWith('RT-fresh', new TokenStore().getHardwareId());
    expect(localStorage.getItem('ring.auth')).toBeNull();
  });

  it('final review I3: a new 2FA login the service cannot take is kept in ring.auth (never thrown away); the next start hands it over', async () => {
    const api = fakeApi();
    await createLoginHolder({ api });
    api.adoptLogin.mockRejectedValueOnce(new AlertsError('DB8_TIMEOUT'));
    let posts = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      posts++;
      return posts === 1
        ? { status: 412, text: async () => JSON.stringify({ tsv_state: 'sms', phone: '+44xxxx' }) }
        : { status: 200, text: async () => JSON.stringify({ access_token: 'a', refresh_token: 'RT-fresh' }) };
    }));
    expect(await oauth.startLogin('me@example.co.uk', 'pw')).toMatchObject({ kind: 'needs2fa' });
    // The login itself is done: the app's startup takes it from here (no second login, no new code).
    expect(await oauth.submitCode('123456')).toEqual({ kind: 'ok' });
    expect(new TokenStore().getRefreshToken()).toBe('RT-fresh');
    expect(localStorage.getItem(LOGIN_IN_SERVICE_KEY)).toBe('true'); // the page never refreshes it meanwhile
    expect(api.st.login).toBeNull();
    expect(oauth.refreshAccess).not.toHaveBeenCalled();
    // The next start (or the app's hasLogin, Try again) hands it over, and ring.auth goes.
    const h = await createLoginHolder({ api });
    expect(api.st.login).toBe('RT-fresh');
    expect(localStorage.getItem('ring.auth')).toBeNull();
    expect(await h.hasLogin()).toBe(true);
    expect(posts).toBe(2);
  });

  it('final review I3: while the service still refuses it, hasLogin says the login was not kept (the existing error screen), and keeps it', async () => {
    const api = fakeApi();
    const h = await createLoginHolder({ api });
    api.adoptLogin.mockRejectedValue(new AlertsError('STORE_FAILED', 'x', undefined, 'DB8_TIMEOUT'));
    await expect(h.adopt('RT-fresh')).rejects.toBeInstanceOf(LoginNotKeptError);
    expect(new TokenStore().getRefreshToken()).toBe('RT-fresh');
    await expect(h.hasLogin()).rejects.toMatchObject({ name: 'LoginNotKeptError', message: 'This TV could not keep your Ring login (STORE_FAILED DB8_TIMEOUT). Nothing was lost. Try again.' });
    expect(new TokenStore().getRefreshToken()).toBe('RT-fresh');
    // A copy the service did take and has rotated away from is dropped as before.
    api.adoptLogin.mockRejectedValue(new AlertsError('STALE_LOGIN'));
    api.st.login = 'RT-rotated';
    expect(await h.hasLogin()).toBe(true);
    expect(localStorage.getItem('ring.auth')).toBeNull();
  });
});

describe('Log out', () => {
  it('clears the login in the service (and any ring.auth)', async () => {
    const api = fakeApi({ login: 'RT' });
    await createLoginHolder({ api });
    localStorage.setItem('ring.auth', JSON.stringify({ refreshToken: 'stray' }));
    new RingClient().logout();
    await flush();
    expect(api.logout).toHaveBeenCalledTimes(1);
    expect(api.st.login).toBeNull();
    expect(localStorage.getItem('ring.auth')).toBeNull();
    expect(localStorage.getItem(LOGOUT_PENDING_KEY)).toBeNull();
  });

  it('a Log out the service missed is finished on the next start', async () => {
    vi.useFakeTimers();
    const api = fakeApi({ login: 'RT' });
    const h = await createLoginHolder({ api });
    api.logout.mockRejectedValue(new AlertsError('TIMEOUT'));
    const p = h.logout().catch((e) => e);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await p).toBeInstanceOf(AlertsError);
    expect(api.logout).toHaveBeenCalledTimes(3);
    expect(localStorage.getItem(LOGOUT_PENDING_KEY)).toBe('true');
    vi.useRealTimers();

    api.logout.mockImplementation(async () => { api.st.login = null; });
    const again = await createLoginHolder({ api });
    expect(api.st.login).toBeNull();
    expect(await again.hasLogin()).toBe(false);
    expect(localStorage.getItem(LOGOUT_PENDING_KEY)).toBeNull();
  });

  it('final review M5: the Log out retries stop once a newer login is adopted; the new login is never logged out', async () => {
    vi.useFakeTimers();
    const api = fakeApi({ login: 'RT' });
    const h = await createLoginHolder({ api });
    api.logout.mockRejectedValueOnce(new AlertsError('TIMEOUT'));
    const out = h.logout().catch((e) => e);
    await vi.advanceTimersByTimeAsync(10);
    expect(api.logout).toHaveBeenCalledTimes(1);
    await h.adopt('RT-new'); // a new login within the retry pause
    await vi.advanceTimersByTimeAsync(5000);
    await out;
    expect(api.logout).toHaveBeenCalledTimes(1);
    expect(api.st.login).toBe('RT-new');
    expect(localStorage.getItem(LOGIN_IN_SERVICE_KEY)).toBe('true');
    expect(localStorage.getItem(LOGOUT_PENDING_KEY)).toBeNull();
  });

  it('final review M5: a login adopted while a Log out call is out keeps the marker (the call\'s answer changes nothing)', async () => {
    const api = fakeApi({ login: 'RT' });
    const h = await createLoginHolder({ api });
    let answer: () => void = () => {};
    api.logout.mockImplementationOnce(() => new Promise<void>((r) => { answer = () => { api.st.login = null; r(); }; }));
    const out = h.logout();
    await flush();
    answer(); // the old login goes first...
    await h.adopt('RT-new'); // ...then the new one arrives, before the page hears the answer
    await out;
    expect(api.st.login).toBe('RT-new');
    expect(localStorage.getItem(LOGIN_IN_SERVICE_KEY)).toBe('true');
  });

  it('a new login after a missed Log out cancels it (the new login is not logged out on the next start)', async () => {
    const api = fakeApi({ login: 'RT' });
    const h = await createLoginHolder({ api });
    localStorage.setItem(LOGOUT_PENDING_KEY, 'true');
    await h.adopt('RT-new');
    expect(localStorage.getItem(LOGOUT_PENDING_KEY)).toBeNull();
    await createLoginHolder({ api });
    expect(api.st.login).toBe('RT-new');
  });
});

describe('the token-pull hook (two phases)', () => {
  it('__ringTokenPull() gets the login (frozen in the service) once; __ringTokenPullConfirm forgets it everywhere', async () => {
    const api = fakeApi({ login: 'RT' });
    await createLoginHolder({ api });
    localStorage.setItem('ring.auth', JSON.stringify({ refreshToken: 'RT' })); // left over from a lost migration answer
    const w = window as any;
    expect(w.__ringTokenPull()).toBe('pending');
    expect(w.__ringTokenPull()).toBe('pending');
    await flush();
    const id = api.st.frozen;
    expect(w.__ringTokenPullResult).toEqual({ state: 'done', refreshToken: 'RT', hardwareId: HW, releaseId: id, seq: expect.any(Number) });
    expect(w.__ringTokenPull()).toBe('done'); // a lost answer can be read again
    expect(api.releaseLogin).toHaveBeenCalledTimes(1);
    expect(api.st.login).toBe('RT'); // not forgotten before the PC has it
    await expect(getLoginHolder().access()).rejects.toBeInstanceOf(LoggedOutError); // frozen: the page cannot use it

    expect(w.__ringTokenPullConfirm(id)).toBe('confirming');
    await flush();
    expect(w.__ringTokenPullResult).toEqual({ state: 'confirmed' });
    expect(api.st.login).toBeNull();
    expect(localStorage.getItem('ring.auth')).toBeNull();
    expect(localStorage.getItem(LOGIN_IN_SERVICE_KEY)).toBeNull();
  });

  it('__ringTokenPull(true) asks the service again even with an answer kept, under a new number; a late earlier answer is dropped', async () => {
    const api = fakeApi({ login: 'RT' });
    await createLoginHolder({ api });
    const w = window as any;
    w.__ringTokenPull();
    await flush();
    const firstSeq = w.__ringTokenPullResult.seq;
    expect(w.__ringTokenPullResult).toMatchObject({ state: 'done', refreshToken: 'RT' });
    expect(w.__ringTokenPull()).toBe('done'); // without `true`: the kept answer
    expect(api.releaseLogin).toHaveBeenCalledTimes(1);

    // With `true`: a new call at once, even though an answer is kept.
    let answerFirst: (v: any) => void = () => undefined;
    api.releaseLogin.mockImplementationOnce(() => new Promise((r) => { answerFirst = r; }));
    expect(w.__ringTokenPull(true)).toBe('pending');
    const slowSeq = w.__ringTokenPullResult.seq;
    expect(slowSeq).toBeGreaterThan(firstSeq);
    expect(w.__ringTokenPullResult).toEqual({ state: 'pending', seq: slowSeq });
    expect(w.__ringTokenPull(true)).toBe('pending'); // a newer call overtakes the slow one
    const seq = w.__ringTokenPullResult.seq;
    expect(seq).toBeGreaterThan(slowSeq);
    await flush();
    expect(api.releaseLogin).toHaveBeenCalledTimes(3);
    expect(w.__ringTokenPullResult).toMatchObject({ state: 'done', refreshToken: 'RT', releaseId: api.st.frozen, seq });
    answerFirst({ refreshToken: 'RT-OLD', hardwareId: HW, releaseId: 'old', frozenBefore: false });
    await flush();
    expect(w.__ringTokenPullResult).toMatchObject({ state: 'done', refreshToken: 'RT', seq }); // the late answer is dropped
  });

  it('__ringTokenPullCancel unfreezes it: the service keeps it and the page uses it again', async () => {
    const api = fakeApi({ login: 'RT' });
    await createLoginHolder({ api });
    const w = window as any;
    w.__ringTokenPull();
    await flush();
    w.__ringTokenPullCancel(api.st.frozen);
    await flush();
    expect(w.__ringTokenPullResult).toEqual({ state: 'cancelled' });
    expect(api.st.login).toBe('RT');
    expect(await getLoginHolder().access()).toBe('access-1');
    expect(localStorage.getItem(LOGIN_IN_SERVICE_KEY)).toBe('true');
  });

  it('no login: an error result; a ring.auth the service never took is handed over instead (and removed only on confirm)', async () => {
    const api = fakeApi();
    await createLoginHolder({ api });
    const w = window as any;
    w.__ringTokenPull();
    await flush();
    expect(w.__ringTokenPullResult).toEqual({ state: 'error', code: 'NO_LOGIN', seq: expect.any(Number) });

    delete w.__ringTokenPullResult;
    localStorage.setItem('ring.hardwareId', JSON.stringify(HW));
    localStorage.setItem('ring.auth', JSON.stringify({ refreshToken: 'RT-unmigrated' }));
    w.__ringTokenPull();
    await flush();
    expect(w.__ringTokenPullResult).toEqual({ state: 'done', refreshToken: 'RT-unmigrated', hardwareId: HW, releaseId: 'ring.auth', seq: expect.any(Number), source: 'ring.auth' });
    expect(localStorage.getItem('ring.auth')).not.toBeNull();
    w.__ringTokenPullConfirm('ring.auth');
    expect(localStorage.getItem('ring.auth')).toBeNull();
  });
});

describe('once the login is in the service, the page never falls back to holding it', () => {
  it('the marker is set before the migration\'s adopt, and stays when the adopt times out (it may have arrived)', async () => {
    new TokenStore().saveRefreshToken('RT-seeded');
    const api = fakeApi();
    api.adoptLogin.mockImplementationOnce(async () => {
      expect(localStorage.getItem(LOGIN_IN_SERVICE_KEY)).toBe('true');
      api.st.login = 'RT-seeded'; // it arrived, but the answer was lost
      throw new AlertsError('TIMEOUT');
    });
    await createLoginHolder({ api });
    expect(localStorage.getItem(LOGIN_IN_SERVICE_KEY)).toBe('true');
  });

  it('a new login sets the marker before it is handed over', async () => {
    const api = fakeApi();
    const h = await createLoginHolder({ api });
    api.adoptLogin.mockImplementationOnce(async () => {
      expect(localStorage.getItem(LOGIN_IN_SERVICE_KEY)).toBe('true');
      throw new AlertsError('TIMEOUT');
    });
    await expect(h.adopt('RT-new')).rejects.toBeInstanceOf(LoginNotKeptError);
    expect(localStorage.getItem(LOGIN_IN_SERVICE_KEY)).toBe('true');
    expect(new TokenStore().getRefreshToken()).toBe('RT-new'); // kept for the next hand-over
  });

  it('service down with the marker set: no local holder, no page refresh, it keeps trying, then uses the service', async () => {
    const api = fakeApi({ login: 'RT', up: false });
    localStorage.setItem(LOGIN_IN_SERVICE_KEY, 'true');
    localStorage.setItem('ring.auth', JSON.stringify({ refreshToken: 'RT-leftover' }));
    let settled: any = null;
    const p = createLoginHolder({ api, sleep: fastSleep }).then((h) => { settled = h; });
    for (let i = 0; i < 10; i++) await flush();
    expect(settled).toBeNull();
    expect(api.ping.mock.calls.length).toBeGreaterThan(4);
    expect(oauth.refreshAccess).not.toHaveBeenCalled();
    api.st.up = true;
    await p;
    expect(settled.kind).toBe('service');
    expect(getLoginHolder()).toBe(settled);
    expect(oauth.refreshAccess).not.toHaveBeenCalled();
  });

  it('a running service saying it has no login clears the marker (the local fallback is allowed again)', async () => {
    localStorage.setItem(LOGIN_IN_SERVICE_KEY, 'true');
    await createLoginHolder({ api: fakeApi() });
    expect(localStorage.getItem(LOGIN_IN_SERVICE_KEY)).toBeNull();
    const h = await createLoginHolder({ api: fakeApi({ up: false }) });
    expect(h.kind).toBe('local');
  });

  it('a running service holding the login sets the marker; a confirmed Log out clears it', async () => {
    const api = fakeApi({ login: 'RT' });
    const h = await createLoginHolder({ api });
    expect(localStorage.getItem(LOGIN_IN_SERVICE_KEY)).toBe('true');
    await h.logout();
    expect(localStorage.getItem(LOGIN_IN_SERVICE_KEY)).toBeNull();
  });
});

describe('before startup has decided, and while the service is waited for, no page-side holder is used', () => {
  /** A webOS PalmServiceBridge stand-in answering as the alerts service; `up` decides whether it answers. */
  function stubBridge(state: { up: boolean; calls: string[] }) {
    class FakePSB {
      onservicecallback: (m: string) => void = () => {};
      call(uri: string) {
        const method = uri.split('/').pop() as string;
        state.calls.push(method);
        const reply = !state.up
          ? { returnValue: false, errorCode: -1, errorText: 'Service does not exist' }
          : method === 'hasLogin' ? { returnValue: true, hasLogin: true, hardwareId: HW }
          : method === 'access' ? { returnValue: true, accessToken: 'svc-access', expiresInS: 3600 }
          : { returnValue: true };
        setTimeout(() => this.onservicecallback(JSON.stringify(reply)), 0);
      }
      cancel() {}
    }
    vi.stubGlobal('PalmServiceBridge', FakePSB);
    (window as any).PalmServiceBridge = FakePSB;
  }

  afterEach(() => { delete (window as any).PalmServiceBridge; });

  it('a RingClient request waits for the decision: with the login in the service and the service down it never refreshes from the page, then uses the service', async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const fresh = await import('../../src/ring/loginHolder');
    const { RingClient: FreshClient } = await import('../../src/ring/client');
    const freshOauth: any = await import('../../src/ring/oauth');
    freshOauth.refreshAccess.mockClear();
    localStorage.setItem(fresh.LOGIN_IN_SERVICE_KEY, 'true');
    localStorage.setItem('ring.auth', JSON.stringify({ refreshToken: 'RT-leftover' }));
    const state = { up: false, calls: [] as string[] };
    stubBridge(state);

    expect(fresh.getLoginHolder().kind).toBe('pending');
    let got: string | null = null;
    new FreshClient().refreshAccess().then((t: string) => { got = t; });
    await vi.advanceTimersByTimeAsync(20000);
    expect(got).toBeNull(); // still waiting: the app stays on Loading
    expect(state.calls.filter((c) => c === 'ping').length).toBeGreaterThan(3);
    expect(freshOauth.refreshAccess).not.toHaveBeenCalled();
    expect(fresh.getLoginHolder().kind).toBe('pending');

    state.up = true;
    await vi.advanceTimersByTimeAsync(5000);
    expect(got).toBe('svc-access');
    expect(fresh.getLoginHolder().kind).toBe('service');
    expect(freshOauth.refreshAccess).not.toHaveBeenCalled();
  });

  it('without the marker, off the TV, a request waits for the decision and then uses the localStorage holder', async () => {
    vi.resetModules();
    const fresh = await import('../../src/ring/loginHolder');
    const freshOauth: any = await import('../../src/ring/oauth');
    freshOauth.refreshAccess.mockImplementationOnce(async () => 'local-access');
    expect(fresh.getLoginHolder().kind).toBe('pending');
    expect(await fresh.getLoginHolder().access()).toBe('local-access');
    expect(fresh.getLoginHolder().kind).toBe('local');
  });

  it('the localStorage holder itself refuses to refresh or save while the marker is set', async () => {
    const { createLocalHolder } = await import('../../src/ring/loginHolder');
    const local = createLocalHolder();
    localStorage.setItem(LOGIN_IN_SERVICE_KEY, 'true');
    await expect(local.access()).rejects.toMatchObject({ code: 'LOGIN_IN_SERVICE' });
    await expect(local.adopt('RT')).rejects.toMatchObject({ code: 'LOGIN_IN_SERVICE' });
    expect(localStorage.getItem('ring.auth')).toBeNull();
    expect(oauth.refreshAccess).not.toHaveBeenCalled();
  });
});
