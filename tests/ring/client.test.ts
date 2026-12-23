// @vitest-environment jsdom
import { RingClient } from '../../src/ring/client';
import { TokenStore } from '../../src/ring/tokenStore';
import { LoggedOutError, RateLimitedError, RingHttpError } from '../../src/ring/types';
import { createFakeFetch, deferred, flush, FakeReply, RecordedRequest } from '../fakes/fakeFetch';

const OAUTH = 'https://oauth.ring.com/oauth/token';
const API = 'https://api.ring.com/clients_api/';
const DEVICES = API + 'ring_devices';

function useFetch(handler: (req: RecordedRequest) => FakeReply | Promise<FakeReply>) {
  const f = createFakeFetch(handler);
  vi.stubGlobal('fetch', f.fetch);
  return f;
}

/** Ring's token endpoint: each refresh token works once and returns the next one. */
function ringOAuth() {
  let n = 0;
  let valid = 'r0';
  return {
    reply(req: RecordedRequest): FakeReply {
      if (req.body.refresh_token !== valid) return { status: 400, body: { error: 'invalid_grant' } };
      n++;
      valid = 'r' + n;
      return { status: 200, body: { access_token: 'a' + n, refresh_token: valid, expires_in: 3600 } };
    },
    get count() {
      return n;
    },
  };
}

const auth = (req: RecordedRequest) => req.headers['authorization'];

beforeEach(() => {
  localStorage.clear();
  new TokenStore().saveRefreshToken('r0');
});

afterEach(() => vi.unstubAllGlobals());

describe('RingClient', () => {
  it('sends Authorization, hardware_id and JSON headers, and parses JSON', async () => {
    const oauth = ringOAuth();
    const f = useFetch((req) => (req.url === OAUTH ? oauth.reply(req) : { status: 200, body: { doorbots: [] } }));
    const client = new RingClient();

    const data = await client.request<{ doorbots: unknown[] }>(DEVICES);

    expect(data).toEqual({ doorbots: [] });
    const [req] = f.to(API);
    expect(req.method).toBe('GET');
    expect(req.headers['authorization']).toBe('Bearer a1');
    expect(req.headers['hardware_id']).toBe(new TokenStore().getHardwareId());
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.headers['accept']).toBe('application/json');
    expect(req.headers['user-agent']).toBeUndefined();
    expect(new TokenStore().getRefreshToken()).toBe('r1');
  });

  it('sends a JSON body and returns undefined for an empty response', async () => {
    const oauth = ringOAuth();
    const f = useFetch((req) => (req.url === OAUTH ? oauth.reply(req) : { status: 204 }));
    const client = new RingClient();
    const r = await client.request(API + 'x', { method: 'PATCH', json: { a: 1 } });
    expect(r).toBeUndefined();
    expect(f.to(API)[0].method).toBe('PATCH');
    expect(f.to(API)[0].body).toEqual({ a: 1 });
  });

  it('raw requests return a Blob', async () => {
    const oauth = ringOAuth();
    useFetch((req) => (req.url === OAUTH ? oauth.reply(req) : { status: 200, body: new Blob(['jpeg']) }));
    const client = new RingClient();
    const blob = await client.request<Blob>(API + 'snapshots/image/1', { raw: true });
    expect(blob).toBeInstanceOf(Blob);
    expect(await blob.text()).toBe('jpeg');
  });

  it('accept overrides the Accept header of a raw request', async () => {
    const oauth = ringOAuth();
    const f = useFetch((req) => (req.url === OAUTH ? oauth.reply(req) : { status: 200, body: new Blob(['jpeg']) }));
    const client = new RingClient();
    await client.request<Blob>(API + 'x', { raw: true, accept: 'image/jpeg' });
    expect(f.to(API)[0].headers['accept']).toBe('image/jpeg');
  });

  it('passes the caller abort signal to fetch, also on the retry after a 401', async () => {
    const oauth = ringOAuth();
    let first = true;
    const f = useFetch((req) => {
      if (req.url === OAUTH) return oauth.reply(req);
      if (first) { first = false; return { status: 401 }; }
      return { status: 200, body: new Blob(['jpeg']) };
    });
    const client = new RingClient();
    const ctrl = new AbortController();
    await client.request<Blob>(API + 'x', { raw: true, signal: ctrl.signal });
    const sent = f.to(API);
    expect(sent).toHaveLength(2);
    expect(sent[0].signal).toBe(ctrl.signal);
    expect(sent[1].signal).toBe(ctrl.signal);
    // and requests without one send none
    await client.request(API + 'y');
    expect(f.to(API + 'y')[0].signal).toBeUndefined();
  });

  it('registerSession posts the session body', async () => {
    const oauth = ringOAuth();
    const f = useFetch((req) => (req.url === OAUTH ? oauth.reply(req) : { status: 200, body: { profile: {} } }));
    const client = new RingClient();
    await client.registerSession();
    const [req] = f.to(API);
    expect(req.url).toBe('https://api.ring.com/clients_api/session');
    expect(req.method).toBe('POST');
    expect(req.body).toEqual({
      device: {
        hardware_id: new TokenStore().getHardwareId(),
        metadata: { api_version: 11, device_model: 'LG webOS TV' },
        os: 'android',
      },
    });
  });

  it('concurrent first requests share one refresh', async () => {
    const oauth = ringOAuth();
    useFetch((req) => (req.url === OAUTH ? oauth.reply(req) : { status: 200, body: {} }));
    const client = new RingClient();
    await Promise.all([client.request(DEVICES), client.request(DEVICES), client.registerSession()]);
    expect(oauth.count).toBe(1);
  });

  it('Review Focus 1: two concurrent 401s cause exactly one refresh, both retried once and succeed', async () => {
    const oauth = ringOAuth();
    const gate = deferred<void>();
    let refreshesHeld = false;
    const f = useFetch(async (req) => {
      if (req.url === OAUTH) {
        // Hold the second refresh until both requests have seen their 401.
        if (oauth.count === 1) {
          refreshesHeld = true;
          await gate.promise;
        }
        return oauth.reply(req);
      }
      return auth(req) === 'Bearer a2' ? { status: 200, body: { ok: req.url } } : { status: 401, body: {} };
    });
    const client = new RingClient();
    await client.refreshAccess(); // startup refresh -> a1, r1
    expect(oauth.count).toBe(1);

    const p1 = client.request<{ ok: string }>(API + 'one');
    const p2 = client.request<{ ok: string }>(API + 'two');
    await flush();
    await flush();
    expect(refreshesHeld).toBe(true);
    // Both requests have had their 401 before the refresh answers.
    expect(f.to(API).filter((r) => auth(r) === 'Bearer a1')).toHaveLength(2);
    gate.resolve();

    expect(await p1).toEqual({ ok: API + 'one' });
    expect(await p2).toEqual({ ok: API + 'two' });
    expect(oauth.count).toBe(2); // the startup refresh + exactly one more
    expect(f.to(OAUTH)).toHaveLength(2);
    const retried = f.to(API).filter((r) => auth(r) === 'Bearer a2');
    expect(retried.map((r) => r.url).sort()).toEqual([API + 'one', API + 'two']);
    expect(f.to(API)).toHaveLength(4);
    expect(new TokenStore().getRefreshToken()).toBe('r2');
  });

  it('Review Focus 1 (client alone): single refresh even when the refresh function itself does not de-duplicate', async () => {
    let refreshes = 0;
    const gate = deferred<void>();
    const refresh = async () => {
      refreshes++;
      if (refreshes > 1) await gate.promise;
      return 'a' + refreshes;
    };
    const f = useFetch((req) =>
      auth(req) === 'Bearer a2' ? { status: 200, body: { ok: req.url } } : { status: 401, body: {} },
    );
    const client = new RingClient({ refresh });
    await client.refreshAccess();

    const p1 = client.request(API + 'one');
    const p2 = client.request(API + 'two');
    await flush();
    await flush();
    expect(f.to(API).filter((r) => auth(r) === 'Bearer a1')).toHaveLength(2);
    gate.resolve();

    expect(await p1).toEqual({ ok: API + 'one' });
    expect(await p2).toEqual({ ok: API + 'two' });
    expect(refreshes).toBe(2);
    expect(f.to(API)).toHaveLength(4);
  });

  it('a 401 that arrives after another request already refreshed retries without refreshing again', async () => {
    const oauth = ringOAuth();
    const slow = deferred<FakeReply>();
    const f = useFetch((req) => {
      if (req.url === OAUTH) return oauth.reply(req);
      if (req.url === API + 'slow' && auth(req) === 'Bearer a1') return slow.promise;
      return auth(req) === 'Bearer a2' ? { status: 200, body: {} } : { status: 401, body: {} };
    });
    const client = new RingClient();
    await client.refreshAccess();

    const pSlow = client.request(API + 'slow');
    await client.request(API + 'fast'); // 401 -> refresh -> a2 -> ok
    slow.resolve({ status: 401, body: {} }); // stale a1 401 arrives late
    await pSlow;

    expect(oauth.count).toBe(2);
    expect(f.to(OAUTH)).toHaveLength(2);
    expect(new TokenStore().getRefreshToken()).toBe('r2');
  });

  it('refresh rejected with invalid_grant: both requests get LoggedOutError, onLoggedOut fires once, token cleared, no further refresh', async () => {
    const gate = deferred<void>();
    let oauthCalls = 0;
    const f = useFetch(async (req) => {
      if (req.url === OAUTH) {
        oauthCalls++;
        if (oauthCalls === 1) return { status: 200, body: { access_token: 'a1', refresh_token: 'r1' } };
        await gate.promise;
        return { status: 400, body: { error: 'invalid_grant' } };
      }
      return { status: 401, body: {} };
    });
    const client = new RingClient();
    const loggedOut = vi.fn();
    client.onLoggedOut(loggedOut);
    await client.refreshAccess();

    const p1 = client.request(API + 'one');
    const p2 = client.request(API + 'two');
    await flush();
    gate.resolve();

    await expect(p1).rejects.toBeInstanceOf(LoggedOutError);
    await expect(p2).rejects.toBeInstanceOf(LoggedOutError);
    expect(loggedOut).toHaveBeenCalledTimes(1);
    expect(new TokenStore().getRefreshToken()).toBeNull();
    expect(oauthCalls).toBe(2);

    await expect(client.request(API + 'three')).rejects.toBeInstanceOf(LoggedOutError);
    expect(oauthCalls).toBe(2);
    expect(f.to(OAUTH)).toHaveLength(2);
    expect(loggedOut).toHaveBeenCalledTimes(1);
    expect(new TokenStore().getHardwareId()).toBeTruthy();
  });

  it('onLoggedOut returns an unsubscribe function', async () => {
    localStorage.clear();
    useFetch(() => ({ status: 200, body: {} }));
    const client = new RingClient();
    const cb = vi.fn();
    const off = client.onLoggedOut(cb);
    off();
    await expect(client.request(DEVICES)).rejects.toBeInstanceOf(LoggedOutError);
    expect(cb).not.toHaveBeenCalled();
  });

  it('429 throws RateLimitedError', async () => {
    const oauth = ringOAuth();
    useFetch((req) => (req.url === OAUTH ? oauth.reply(req) : { status: 429, body: '' }));
    const client = new RingClient();
    await expect(client.request(DEVICES)).rejects.toBeInstanceOf(RateLimitedError);
  });

  it('a second 401 after a successful refresh throws RingHttpError(401) without looping', async () => {
    const oauth = ringOAuth();
    const f = useFetch((req) => (req.url === OAUTH ? oauth.reply(req) : { status: 401, body: { error: 'nope' } }));
    const client = new RingClient();
    await client.refreshAccess();

    const err: any = await client.request(DEVICES).catch((e) => e);
    expect(err).toBeInstanceOf(RingHttpError);
    expect(err.status).toBe(401);
    expect(err.body).toEqual({ error: 'nope' });
    expect(f.to(API)).toHaveLength(2);
    expect(oauth.count).toBe(2);
    expect(new TokenStore().getRefreshToken()).toBe('r2');
  });

  it('other HTTP errors throw RingHttpError with status and body', async () => {
    const oauth = ringOAuth();
    useFetch((req) => (req.url === OAUTH ? oauth.reply(req) : { status: 404, body: { error: 'not found' } }));
    const client = new RingClient();
    const err: any = await client.request(DEVICES).catch((e) => e);
    expect(err).toBeInstanceOf(RingHttpError);
    expect(err.status).toBe(404);
    expect(err.body).toEqual({ error: 'not found' });
  });

  it('a network failure during refresh does not log out', async () => {
    useFetch(() => {
      throw new TypeError('Failed to fetch');
    });
    const client = new RingClient();
    const cb = vi.fn();
    client.onLoggedOut(cb);
    const err: any = await client.request(DEVICES).catch((e) => e);
    expect(err).not.toBeInstanceOf(LoggedOutError);
    expect(cb).not.toHaveBeenCalled();
    expect(new TokenStore().getRefreshToken()).toBe('r0');
  });
});

describe('RingClient.reset and logout', () => {
  it('reset drops the in-memory access token so the next request refreshes again', async () => {
    const tokens = new TokenStore();
    const refresh = vi.fn(async () => 'tok' + refresh.mock.calls.length);
    const f = useFetch(() => ({ status: 200, body: {} }));
    const client = new RingClient({ tokens, refresh });
    await client.request(DEVICES);
    await client.request(DEVICES);
    expect(refresh).toHaveBeenCalledTimes(1);
    client.reset();
    await client.request(DEVICES);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(f.requests[2].headers['authorization']).toBe('Bearer tok2');
  });

  it('a refresh that finishes after reset does not give the client its token back', async () => {
    const gate = deferred<string>();
    const refresh = vi.fn(() => gate.promise);
    useFetch(() => ({ status: 200, body: {} }));
    const client = new RingClient({ tokens: new TokenStore(), refresh });
    const p = client.refreshAccess();
    client.reset();
    gate.resolve('stale');
    await p;
    refresh.mockImplementation(async () => 'fresh');
    const f = useFetch(() => ({ status: 200, body: {} }));
    await client.request(DEVICES);
    expect(f.requests[0].headers['authorization']).toBe('Bearer fresh');
  });

  it('a stale refresh failing with LoggedOutError after reset does not log out again', async () => {
    let fail: (e: unknown) => void = () => {};
    const gate = new Promise<string>((_res, rej) => { fail = rej; });
    const client = new RingClient({ tokens: new TokenStore(), refresh: () => gate });
    const cb = vi.fn();
    client.onLoggedOut(cb);
    const p = client.refreshAccess().catch(() => 'rejected');
    client.reset();
    fail(new LoggedOutError());
    await p;
    expect(cb).not.toHaveBeenCalled();
  });

  it('logout clears the saved login, drops the access token and tells the app once', async () => {
    const tokens = new TokenStore();
    tokens.saveRefreshToken('rt');
    const refresh = vi.fn(async () => 'tok');
    useFetch(() => ({ status: 200, body: {} }));
    const client = new RingClient({ tokens, refresh });
    const cb = vi.fn();
    client.onLoggedOut(cb);
    await client.request(DEVICES);
    client.logout();
    expect(tokens.getRefreshToken()).toBeNull();
    expect(cb).toHaveBeenCalledTimes(1);
    await client.request(DEVICES); // would need a new access token: refreshes rather than reusing
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});
