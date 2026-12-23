// @vitest-environment jsdom
import { startLogin, submitCode, refreshAccess, cancelLogin } from '../../src/ring/oauth';
import { TokenStore } from '../../src/ring/tokenStore';
import { LoggedOutError, RateLimitedError } from '../../src/ring/types';
import { createFakeFetch, deferred, flush, FakeReply, RecordedRequest } from '../fakes/fakeFetch';

const OAUTH = 'https://oauth.ring.com/oauth/token';

function useFetch(handler: (req: RecordedRequest) => FakeReply | Promise<FakeReply>) {
  const f = createFakeFetch(handler);
  vi.stubGlobal('fetch', f.fetch);
  return f;
}

const tokenReply = (refresh: string, access = 'acc-' + refresh): FakeReply => ({
  status: 200,
  body: { access_token: access, refresh_token: refresh, expires_in: 3600, token_type: 'Bearer' },
});

beforeEach(() => {
  localStorage.clear();
  cancelLogin();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('startLogin', () => {
  it('sends the password grant with Ring headers and saves the refresh token on 200', async () => {
    const f = useFetch(() => tokenReply('r1'));
    const hw = new TokenStore().getHardwareId();

    const result = await startLogin('me@example.com', 'secret');

    expect(result).toEqual({ kind: 'ok' });
    expect(f.requests).toHaveLength(1);
    const req = f.requests[0];
    expect(req.url).toBe(OAUTH);
    expect(req.method).toBe('POST');
    expect(req.body).toEqual({
      client_id: 'ring_official_android',
      scope: 'client',
      grant_type: 'password',
      username: 'me@example.com',
      password: 'secret',
    });
    expect(req.headers['2fa-support']).toBe('true');
    expect(req.headers['2fa-code']).toBe('');
    expect(req.headers['hardware_id']).toBe(hw);
    expect(req.headers['content-type']).toBe('application/json');
    expect(req.headers['user-agent']).toBeUndefined();
    expect(new TokenStore().getRefreshToken()).toBe('r1');
  });

  it('412 sms asks for the texted code', async () => {
    useFetch(() => ({ status: 412, body: { tsv_state: 'sms', phone: '+44xxxxxx12' } }));
    expect(await startLogin('a@b.c', 'p')).toEqual({
      kind: 'needs2fa',
      prompt: 'Enter the code sent to +44xxxxxx12 by text message.',
    });
  });

  it('412 email asks for the emailed code', async () => {
    useFetch(() => ({ status: 412, body: { tsv_state: 'email', phone: 'm***@example.com' } }));
    expect(await startLogin('a@b.c', 'p')).toEqual({
      kind: 'needs2fa',
      prompt: 'Enter the code sent to m***@example.com by email.',
    });
  });

  it('412 totp asks for the authenticator code', async () => {
    useFetch(() => ({ status: 412, body: { tsv_state: 'totp' } }));
    expect(await startLogin('a@b.c', 'p')).toEqual({
      kind: 'needs2fa',
      prompt: 'Enter the code from your authenticator app.',
    });
  });

  it('401 means a wrong email or password', async () => {
    useFetch(() => ({ status: 401, body: { error: 'access_denied' } }));
    expect(await startLogin('a@b.c', 'p')).toEqual({
      kind: 'error',
      message: 'Ring did not accept that email and password.',
    });
  });

  it('invalid_grant means a wrong email or password', async () => {
    useFetch(() => ({ status: 400, body: { error: 'invalid_grant', error_description: 'bad creds' } }));
    expect(await startLogin('a@b.c', 'p')).toEqual({
      kind: 'error',
      message: 'Ring did not accept that email and password.',
    });
  });

  it('429 means Ring is rate-limiting', async () => {
    useFetch(() => ({ status: 429, body: '' }));
    expect(await startLogin('a@b.c', 'p')).toEqual({
      kind: 'error',
      message: 'Ring is rate-limiting logins. Wait a few minutes and try again.',
    });
  });

  it('too many requests from dependency service means too many codes', async () => {
    useFetch(() => ({
      status: 400,
      body: { error: 'invalid_request', error_description: 'too many requests from dependency service' },
    }));
    expect(await startLogin('a@b.c', 'p')).toEqual({
      kind: 'error',
      message: 'Too many codes have been requested. Wait 10 minutes and try again.',
    });
  });

  it('a network failure gives a readable error and saves nothing', async () => {
    useFetch(() => {
      throw new TypeError('Failed to fetch');
    });
    const r = await startLogin('a@b.c', 'p');
    expect(r.kind).toBe('error');
    expect(new TokenStore().getRefreshToken()).toBeNull();
  });
});

describe('submitCode', () => {
  it('repeats the password grant with the code and saves the token', async () => {
    const f = useFetch((req) =>
      req.headers['2fa-code'] === '123456' ? tokenReply('r2') : { status: 412, body: { tsv_state: 'sms', phone: '+44xxxxxx12' } },
    );
    await startLogin('me@example.com', 'secret');

    const result = await submitCode(' 123456 ');

    expect(result).toEqual({ kind: 'ok' });
    expect(f.requests).toHaveLength(2);
    expect(f.requests[1].headers['2fa-code']).toBe('123456');
    expect(f.requests[1].body).toEqual(f.requests[0].body);
    expect(f.requests[1].body.username).toBe('me@example.com');
    expect(f.requests[1].body.password).toBe('secret');
    expect(new TokenStore().getRefreshToken()).toBe('r2');
  });

  it('a wrong code keeps the login so the code can be retried', async () => {
    let n = 0;
    const f = useFetch((req) => {
      n++;
      if (req.headers['2fa-code'] === '') return { status: 412, body: { tsv_state: 'sms', phone: '+44xxxxxx12' } };
      if (req.headers['2fa-code'] === '000000') return { status: 400, body: { error: 'Verification Code is invalid or expired' } };
      return tokenReply('r3');
    });
    await startLogin('a@b.c', 'p');

    expect(await submitCode('000000')).toEqual({
      kind: 'error',
      message: 'Ring did not accept that code. Check it and try again.',
    });
    expect(await submitCode('654321')).toEqual({ kind: 'ok' });
    expect(n).toBe(3);
    expect(f.requests[2].body.password).toBe('p');
  });

  it('drops the email and password after success', async () => {
    useFetch((req) => (req.headers['2fa-code'] ? tokenReply('r4') : { status: 412, body: { tsv_state: 'totp' } }));
    await startLogin('a@b.c', 'p');
    expect(await submitCode('111111')).toEqual({ kind: 'ok' });
    expect(await submitCode('111111')).toEqual({ kind: 'error', message: 'This login has expired. Start again.' });
  });

  it('drops the email and password after 10 minutes', async () => {
    vi.useFakeTimers();
    const f = useFetch(() => ({ status: 412, body: { tsv_state: 'totp' } }));
    await startLogin('a@b.c', 'p');
    vi.advanceTimersByTime(10 * 60 * 1000 + 1);
    expect(await submitCode('111111')).toEqual({ kind: 'error', message: 'This login has expired. Start again.' });
    expect(f.requests).toHaveLength(1);
  });

  it('without startLogin reports an expired login and sends nothing', async () => {
    const f = useFetch(() => tokenReply('x'));
    expect(await submitCode('111111')).toEqual({ kind: 'error', message: 'This login has expired. Start again.' });
    expect(f.requests).toHaveLength(0);
  });
});

describe('refreshAccess', () => {
  it('sends the refresh grant with the stored token and saves the new token before resolving', async () => {
    new TokenStore().saveRefreshToken('old');
    const hw = new TokenStore().getHardwareId();
    let savedWhenResolved: string | null = null;
    const f = useFetch(() => tokenReply('new', 'access-1'));

    const access = await refreshAccess().then((a) => {
      savedWhenResolved = new TokenStore().getRefreshToken();
      return a;
    });

    expect(access).toBe('access-1');
    expect(savedWhenResolved).toBe('new');
    const req = f.requests[0];
    expect(req.url).toBe(OAUTH);
    expect(req.body).toEqual({
      client_id: 'ring_official_android',
      scope: 'client',
      grant_type: 'refresh_token',
      refresh_token: 'old',
    });
    expect(req.headers['hardware_id']).toBe(hw);
    expect(req.headers['2fa-support']).toBe('true');
  });

  it('concurrent calls share one refresh (the old token must never be sent twice)', async () => {
    new TokenStore().saveRefreshToken('old');
    const gate = deferred<FakeReply>();
    const f = useFetch(() => gate.promise);

    const a = refreshAccess();
    const b = refreshAccess();
    await flush();
    gate.resolve(tokenReply('new', 'access-2'));

    expect(await a).toBe('access-2');
    expect(await b).toBe('access-2');
    expect(f.requests).toHaveLength(1);
    expect(new TokenStore().getRefreshToken()).toBe('new');
  });

  it('invalid_grant throws LoggedOutError and clears the stored token', async () => {
    new TokenStore().saveRefreshToken('dead');
    useFetch(() => ({ status: 400, body: { error: 'invalid_grant' } }));
    await expect(refreshAccess()).rejects.toBeInstanceOf(LoggedOutError);
    expect(new TokenStore().getRefreshToken()).toBeNull();
  });

  it('401 throws LoggedOutError', async () => {
    new TokenStore().saveRefreshToken('dead');
    useFetch(() => ({ status: 401, body: {} }));
    await expect(refreshAccess()).rejects.toBeInstanceOf(LoggedOutError);
  });

  it('with no stored token throws LoggedOutError without a request', async () => {
    const f = useFetch(() => tokenReply('x'));
    await expect(refreshAccess()).rejects.toBeInstanceOf(LoggedOutError);
    expect(f.requests).toHaveLength(0);
  });

  it('a network failure or 5xx keeps the stored token (not logged out)', async () => {
    new TokenStore().saveRefreshToken('keep');
    useFetch(() => {
      throw new TypeError('Failed to fetch');
    });
    await expect(refreshAccess()).rejects.not.toBeInstanceOf(LoggedOutError);
    useFetch(() => ({ status: 503, body: 'down' }));
    await expect(refreshAccess()).rejects.not.toBeInstanceOf(LoggedOutError);
    expect(new TokenStore().getRefreshToken()).toBe('keep');
  });

  it('429 throws RateLimitedError and keeps the token', async () => {
    new TokenStore().saveRefreshToken('keep');
    useFetch(() => ({ status: 429, body: '' }));
    await expect(refreshAccess()).rejects.toBeInstanceOf(RateLimitedError);
    expect(new TokenStore().getRefreshToken()).toBe('keep');
  });
});

describe('refreshAccess while the login changes underneath it', () => {
  it('logout during the refresh: the rotated token is not saved and the caller gets LoggedOutError', async () => {
    new TokenStore().saveRefreshToken('old');
    const gate = deferred<FakeReply>();
    useFetch(() => gate.promise);

    const p = refreshAccess();
    const settled = p.then(() => 'resolved', (e) => e);
    await flush();
    new TokenStore().clear(); // the user logs out while Ring is answering
    gate.resolve(tokenReply('rotated', 'access-x'));

    expect(await settled).toBeInstanceOf(LoggedOutError);
    expect(new TokenStore().getRefreshToken()).toBeNull();
  });

  it('new login during the refresh: the new login is kept, the old refresh fails with LoggedOutError', async () => {
    new TokenStore().saveRefreshToken('old');
    const gate = deferred<FakeReply>();
    useFetch(() => gate.promise);

    const settled = refreshAccess().then(() => 'resolved', (e) => e);
    await flush();
    new TokenStore().saveRefreshToken('fresh-login');
    gate.resolve(tokenReply('rotated', 'access-x'));

    expect(await settled).toBeInstanceOf(LoggedOutError);
    expect(new TokenStore().getRefreshToken()).toBe('fresh-login');
  });

  it('a refresh started after a new login does not join the stale one in flight', async () => {
    new TokenStore().saveRefreshToken('old');
    const gate = deferred<FakeReply>();
    const f = useFetch((req) => (req.body.refresh_token === 'old' ? gate.promise : tokenReply('next', 'access-new')));

    const stale = refreshAccess().then(() => 'resolved', (e) => e);
    await flush();
    new TokenStore().saveRefreshToken('fresh-login');
    expect(await refreshAccess()).toBe('access-new');
    expect(f.requests.map((r) => r.body.refresh_token)).toEqual(['old', 'fresh-login']);
    gate.resolve(tokenReply('rotated', 'access-x'));
    expect(await stale).toBeInstanceOf(LoggedOutError);
    expect(new TokenStore().getRefreshToken()).toBe('next');
  });
});
