// The alerts service's login holder (services/ringtv-alerts/login.js + store.js): the TV's one
// Ring refresh-token holder. Fake Ring (as https) and a fake disk (as fs).
import { vi } from 'vitest';
import { fakeFs, fakeHttps, FakeService, requireAlerts } from './fakes';

const { createLogin, hashOf } = requireAlerts('login.js');
const { createStore } = requireAlerts('store.js');
const service = requireAlerts('service.js');

const FILE = '/svc/login.json';
const HW = '95fe79aa-0000-4000-8000-000000000000';
const R0 = 'REFRESH-0-aaaaaaaaaaaa';
const R1 = 'REFRESH-1-bbbbbbbbbbbb';
const R2 = 'REFRESH-2-cccccccccccc';
const R3 = 'REFRESH-3-ffffffffffff';
const A1 = 'ACCESS-1-dddddddddddd';
const A2 = 'ACCESS-2-eeeeeeeeeeee';
const A3 = 'ACCESS-3-gggggggggggg';
const SECRETS = [R0, R1, R2, R3, A1, A2, A3];

/** Save retries without waiting (the real delays are seconds). */
const FAST_RETRY = { inline: [0, 0, 0], everyMs: 1, tries: 3 };

const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)); };

function setup(opts: { saved?: string | null; auto?: Parameters<typeof fakeHttps>[0]; now?: () => number } = {}) {
  const disk = fakeFs(opts.saved === null ? {} : { [FILE]: JSON.stringify({ v: 1, refreshToken: opts.saved || R0, hardwareId: HW, retired: [] }) });
  const https = fakeHttps(opts.auto);
  const lines: string[] = [];
  const log = (event: string, fields: unknown) => lines.push(event + ' ' + JSON.stringify(fields));
  const store = createStore(FILE, { fs: disk.fs });
  const login = createLogin({ store, https, log, now: opts.now, saveRetry: FAST_RETRY });
  const saved = () => { const t = disk.files.get(FILE); return t ? JSON.parse(t) : null; };
  return { disk, https, lines, login, store, saved };
}

const ok = (refresh: string, access: string, expiresIn = 3600) => ({ status: 200, body: { access_token: access, refresh_token: refresh, expires_in: expiresIn, token_type: 'Bearer' } });

describe('access: one refresh at a time', () => {
  it('3 concurrent access calls make 1 refresh, and all get its access token', async () => {
    const t = setup();
    const calls = [t.login.access(false), t.login.access(false), t.login.access(true)];
    await flush();
    expect(t.https.posts.length).toBe(1);
    t.https.posts[0].respond(ok(R1, A1).status, ok(R1, A1).body);
    const answers = await Promise.all(calls);
    expect(answers.map((a: any) => a.accessToken)).toEqual([A1, A1, A1]);
    expect(answers[0].expiresInS).toBeGreaterThan(3500);
    expect(t.https.posts.length).toBe(1);
  });

  it('sends the refresh grant as the page did (client id, grant, the hardware_id header)', async () => {
    const t = setup({ auto: () => ok(R1, A1) });
    await t.login.access(false);
    const p = t.https.posts[0];
    expect(p.options).toMatchObject({ hostname: 'oauth.ring.com', path: '/oauth/token', method: 'POST' });
    expect(p.options.headers).toMatchObject({ 'Content-Type': 'application/json', hardware_id: HW, '2fa-support': 'true' });
    expect(p.body).toEqual({ client_id: 'ring_official_android', scope: 'client', grant_type: 'refresh_token', refresh_token: R0 });
  });

  it('a fresh access token is handed out again without a refresh; one close to expiry is refreshed first', async () => {
    let clock = 1000000;
    const t = setup({ auto: (_b, n) => (n === 1 ? ok(R1, A1) : ok(R2, A2)), now: () => clock });
    expect((await t.login.access(false)).accessToken).toBe(A1);
    clock += 30 * 60 * 1000;
    expect((await t.login.access(false)).accessToken).toBe(A1);
    expect(t.https.posts.length).toBe(1);
    clock += 26 * 60 * 1000; // 4 minutes left
    expect((await t.login.access(false)).accessToken).toBe(A2);
    expect(t.https.posts.length).toBe(2);
    expect(t.https.posts[1].body.refresh_token).toBe(R1);
  });

  it('force never hands back the token that just got a 401, even straight after the refresh that made it', async () => {
    const t = setup({ auto: (_b, n) => [ok(R1, A1), ok(R2, A2), ok(R3, A3)][n - 1] });
    expect((await t.login.access(false)).accessToken).toBe(A1);
    // A1 refused: a refresh, at once (no grace period).
    expect((await t.login.access(true, A1)).accessToken).toBe(A2);
    expect(t.https.posts.length).toBe(2);
    // A caller still holding A1 gets A2, the newer one, without another refresh.
    expect((await t.login.access(true, A1)).accessToken).toBe(A2);
    expect(t.https.posts.length).toBe(2);
    // Force without naming the refused token always refreshes.
    expect((await t.login.access(true)).accessToken).toBe(A3);
    expect(t.https.posts.length).toBe(3);
  });

  it('no login: NO_LOGIN and nothing sent', async () => {
    const t = setup({ saved: null });
    await expect(t.login.access(false)).rejects.toMatchObject({ code: 'NO_LOGIN' });
    expect(t.https.posts.length).toBe(0);
    expect(await t.login.hasLogin()).toEqual({ hasLogin: false });
  });
});

describe('the rotated refresh token is on disk before the access token is returned', () => {
  it('written to a temp file (0600), flushed, renamed over the login file and the directory flushed, all before access resolves', async () => {
    const t = setup();
    const p = t.login.access(false).then((a: any) => ({ a, ops: t.disk.ops.slice(), saved: t.saved() }));
    await flush();
    t.disk.ops.length = 0;
    t.https.posts[0].respond(200, ok(R1, A1).body);
    const { a, ops, saved } = await p;
    expect(a.accessToken).toBe(A1);
    expect(saved.refreshToken).toBe(R1);
    expect(saved.hardwareId).toBe(HW);
    expect(ops).toEqual([
      'open /svc/login.json.tmp 600', 'write', 'fsync', 'close', 'rename /svc/login.json.tmp -> /svc/login.json',
      'open /svc r', 'fsync', 'close',
    ]);
    expect(t.disk.files.has(FILE + '.tmp')).toBe(false);
  });

  it('a platform that cannot flush a directory still saves (best effort)', async () => {
    const disk = fakeFs();
    const fs = { ...disk.fs, openSync: (p: string, f: string, m?: number) => { if (f === 'r') throw Object.assign(new Error('EISDIR'), { code: 'EISDIR' }); return disk.fs.openSync(p, f, m); } };
    const store = createStore(FILE, { fs });
    store.write({ a: 1 });
    expect(JSON.parse(disk.files.get(FILE) as string)).toEqual({ a: 1 });
  });

  it('survives a restart: a new holder reads the rotated token from the same file', async () => {
    const t = setup({ auto: () => ok(R1, A1) });
    await t.login.access(false);
    const again = createLogin({ store: createStore(FILE, { fs: t.disk.fs }), https: fakeHttps(() => ok(R2, A2)) });
    expect(await again.hasLogin()).toEqual({ hasLogin: true, hardwareId: HW });
  });

  it('if the write fails: no access token, STORE_FAILED, and the new token is kept and saved before the next refresh', async () => {
    const t = setup({ auto: (_b, n) => (n === 1 ? ok(R1, A1) : ok(R2, A2)) });
    t.disk.fail.write = true;
    const err = await t.login.access(false).then(() => null, (e: any) => e);
    expect(err).toMatchObject({ code: 'STORE_FAILED' });
    expect(JSON.stringify(err) + String(err.message)).not.toContain(A1);
    expect(t.saved().refreshToken).toBe(R0); // the old (now dead) one is still on disk

    // Still failing: nothing is sent to Ring with a token the disk does not hold.
    await expect(t.login.access(false)).rejects.toMatchObject({ code: 'STORE_FAILED' });
    expect(t.https.posts.length).toBe(1);

    // The disk works again: R1 is saved first, then the refresh uses it.
    t.disk.fail.write = false;
    expect((await t.login.access(false)).accessToken).toBe(A2);
    expect(t.https.posts[1].body.refresh_token).toBe(R1);
    expect(t.saved().refreshToken).toBe(R2);
  });

  it('if the write fails, a hand-over still gets the live (rotated) token out (the disk holds only a dead one)', async () => {
    const t = setup({ auto: () => ok(R1, A1) });
    t.disk.fail.write = true;
    await t.login.access(false).catch(() => {});
    const r = await t.login.release();
    expect(r).toMatchObject({ refreshToken: R1, hardwareId: HW });
    expect(await t.login.confirmRelease(r.releaseId)).toEqual({ confirmed: true });
    expect(t.disk.files.has(FILE)).toBe(false);
  });
});

describe('Ring refuses the login', () => {
  it.each([
    [400, { error: 'invalid_grant' }],
    [401, {}],
    [403, { error: 'invalid_grant' }],
  ])('%s: the login is cleared, LOGGED_OUT, and it is never retried', async (status, body) => {
    const t = setup();
    const forgotten: string[] = [];
    t.login.onForgotten((r: string) => forgotten.push(r));
    const p = t.login.access(false);
    await flush();
    t.https.posts[0].respond(status, body);
    await expect(p).rejects.toMatchObject({ code: 'LOGGED_OUT' });
    expect(t.disk.files.has(FILE)).toBe(false);
    expect(forgotten).toEqual(['refused']);
    await expect(t.login.access(false)).rejects.toMatchObject({ code: 'NO_LOGIN' });
    await expect(t.login.access(true)).rejects.toMatchObject({ code: 'NO_LOGIN' });
    await flush();
    expect(t.https.posts.length).toBe(1);
  });

  it('429 and other failures keep the login', async () => {
    const t = setup({ auto: (_b, n) => (n === 1 ? { status: 429, body: {} } : { status: 503, body: 'down' }) });
    await expect(t.login.access(false)).rejects.toMatchObject({ code: 'RATE_LIMITED' });
    await expect(t.login.access(false)).rejects.toMatchObject({ code: 'HTTP_ERROR', status: 503 });
    expect(t.saved().refreshToken).toBe(R0);
  });

  it('a network failure keeps the login', async () => {
    const t = setup();
    const p = t.login.access(false);
    await flush();
    t.https.posts[0].fail();
    await expect(p).rejects.toMatchObject({ code: 'NETWORK' });
    expect(t.saved().refreshToken).toBe(R0);
  });
});

describe('the login changes', () => {
  it('a logout during a refresh wins: the answer is thrown away, nothing is saved, the caller gets NO_LOGIN', async () => {
    const t = setup();
    const p = t.login.access(false);
    await flush();
    await t.login.logout();
    t.https.posts[0].respond(200, ok(R1, A1).body);
    await expect(p).rejects.toMatchObject({ code: 'NO_LOGIN' });
    expect(t.disk.files.has(FILE)).toBe(false);
    expect(await t.login.hasLogin()).toEqual({ hasLogin: false });
    expect(t.https.posts.length).toBe(1);
  });

  it('adopt during a refresh: the old refresh is void, and every caller (old and new) gets a token from the NEW login', async () => {
    const t = setup();
    const old = t.login.access(false);
    await flush();
    await t.login.adopt(R2, HW);
    const fresh = t.login.access(false); // must not join the old login's refresh
    await flush();
    expect(t.https.posts.length).toBe(2);
    expect(t.https.posts[1].body.refresh_token).toBe(R2);
    t.https.posts[0].respond(200, ok(R1, A1).body); // the old login's answer: thrown away
    await flush();
    t.https.posts[1].respond(200, ok(R3, A3).body);
    expect((await fresh).accessToken).toBe(A3);
    expect((await old).accessToken).toBe(A3);
    expect(t.saved().refreshToken).toBe(R3);
    expect(t.https.posts.length).toBe(2);
  });

  it('adopt refuses a token this TV has rotated away from (STALE_LOGIN), and a malformed one', async () => {
    const t = setup({ auto: () => ok(R1, A1) });
    await t.login.access(false);
    await expect(t.login.adopt(R0, HW)).rejects.toMatchObject({ code: 'STALE_LOGIN' });
    expect(t.saved().refreshToken).toBe(R1);
    expect(t.saved().retired).toEqual([hashOf(R0)]);
    await expect(t.login.adopt('', HW)).rejects.toMatchObject({ code: 'BAD_LOGIN' });
    await expect(t.login.adopt(R2, 'bad id\r\n')).rejects.toMatchObject({ code: 'BAD_LOGIN' });
    // The same login again is a no-op (keeps the access token).
    expect(await t.login.adopt(R1, HW)).toEqual({ adopted: false });
    expect((await t.login.access(false)).accessToken).toBe(A1);
    expect(t.https.posts.length).toBe(1);
  });

  it('logout that cannot remove the file says so (STORE_FAILED), and a second logout removes it', async () => {
    const t = setup();
    t.disk.fail.unlink = true;
    await expect(t.login.logout()).rejects.toMatchObject({ code: 'STORE_FAILED' });
    t.disk.fail.unlink = false;
    await t.login.logout();
    expect(t.disk.files.has(FILE)).toBe(false);
  });
});

describe('hand-over (token-pull) is two-phase', () => {
  it('release waits for a refresh in flight, hands over the token Ring accepts now, and freezes it (on disk too)', async () => {
    const t = setup();
    const p = t.login.access(false);
    await flush();
    const rel = t.login.release();
    const later = t.login.access(false);
    t.https.posts[0].respond(200, ok(R1, A1).body);
    expect((await p).accessToken).toBe(A1);
    const r = await rel;
    expect(r).toMatchObject({ refreshToken: R1, hardwareId: HW, frozenBefore: false });
    expect(r.releaseId).toMatch(/^[0-9a-f]{32}$/);
    // Frozen: nothing refreshes it, and the file still holds it (with the freeze).
    await expect(later).rejects.toMatchObject({ code: 'RELEASING' });
    await expect(t.login.access(true)).rejects.toMatchObject({ code: 'RELEASING' });
    expect(t.saved()).toMatchObject({ refreshToken: R1, release: { id: r.releaseId } });
    expect(await t.login.hasLogin()).toEqual({ hasLogin: true, hardwareId: HW, releasing: true });
    // A restart keeps the freeze.
    const again = createLogin({ store: createStore(FILE, { fs: t.disk.fs }), https: t.https });
    await expect(again.access(false)).rejects.toMatchObject({ code: 'RELEASING' });
    expect(t.https.posts.length).toBe(1);
    // A lost answer: asking again answers the same (and says it was frozen already).
    expect(await t.login.release()).toEqual({ ...r, frozenBefore: true });
  });

  it('confirmRelease forgets it (file and memory); confirming again is harmless; a wrong id is refused', async () => {
    const t = setup();
    const forgotten: string[] = [];
    t.login.onForgotten((x: string) => forgotten.push(x));
    const r = await t.login.release();
    await expect(t.login.confirmRelease('0'.repeat(32))).rejects.toMatchObject({ code: 'NO_RELEASE' });
    await expect(t.login.confirmRelease('not-hex')).rejects.toMatchObject({ code: 'BAD_RELEASE' });
    expect(t.disk.files.has(FILE)).toBe(true);
    expect(await t.login.confirmRelease(r.releaseId)).toEqual({ confirmed: true });
    expect(t.disk.files.has(FILE)).toBe(false);
    expect(forgotten).toEqual(['released']);
    expect(await t.login.hasLogin()).toEqual({ hasLogin: false });
    expect(await t.login.confirmRelease(r.releaseId)).toEqual({ confirmed: true });
    await expect(t.login.release()).rejects.toMatchObject({ code: 'NO_LOGIN' });
  });

  it('cancelRelease unfreezes it (the PC could not save it): it is used and refreshed again', async () => {
    const t = setup({ auto: () => ok(R1, A1) });
    const r = await t.login.release();
    expect(await t.login.cancelRelease(r.releaseId)).toEqual({ cancelled: true });
    expect(t.saved().release).toBeUndefined();
    expect((await t.login.access(false)).accessToken).toBe(A1);
  });

  it('adopting the login back (a re-seed) or a new login ends the freeze', async () => {
    const t = setup({ auto: () => ok(R1, A1) });
    await t.login.release();
    expect(await t.login.adopt(R0, HW)).toEqual({ adopted: true });
    expect(t.saved().release).toBeUndefined();
    expect((await t.login.access(false)).accessToken).toBe(A1);
  });

  it('nothing is handed over if the freeze cannot be saved; a confirm whose file stays is not finished', async () => {
    const t = setup();
    t.disk.fail.write = true;
    await expect(t.login.release()).rejects.toMatchObject({ code: 'STORE_FAILED' });
    t.disk.fail.write = false;
    const r = await t.login.release();
    t.disk.fail.unlink = true;
    await expect(t.login.confirmRelease(r.releaseId)).rejects.toMatchObject({ code: 'STORE_FAILED' });
    t.disk.fail.unlink = false;
    expect(await t.login.hasLogin()).toMatchObject({ hasLogin: true, releasing: true });
    expect(await t.login.confirmRelease(r.releaseId)).toEqual({ confirmed: true });
    expect(t.disk.files.has(FILE)).toBe(false);
  });
});

describe('no token text in any log line or error', () => {
  it('through every path of the service (fake https, fake disk, console)', async () => {
    const out: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.map(String).join(' ')); });
    try {
      const disk = fakeFs();
      let n = 0;
      const answers = [ok(R1, A1), { status: 503, body: { error: 'x', refresh_token: R0 } }, ok(R2, A2), { status: 401, body: { error: 'invalid_grant' } }];
      const https = fakeHttps(() => answers[n++] || null);
      const s = service.start(FakeService, { store: createStore(FILE, { fs: disk.fs }), https, background: false });
      const replies: unknown[] = [];
      const call = async (m: string, p: any = {}) => { const r = await s.call(m, p); replies.push(r); return r; };
      expect(await call('adoptLogin', { refreshToken: R0, hardwareId: HW })).toEqual({ returnValue: true });
      expect(await call('hasLogin')).toEqual({ returnValue: true, hasLogin: true, hardwareId: HW });
      expect(await call('access')).toMatchObject({ returnValue: true, accessToken: A1 });
      expect(await call('access', { force: true, rejected: A2 })).toMatchObject({ returnValue: true, accessToken: A1 }); // A1 is newer than the refused one
      expect(await call('adoptLogin', { refreshToken: R0, hardwareId: HW })).toMatchObject({ returnValue: false, errorCode: 'STALE_LOGIN' });
      disk.fail.write = true;
      expect(await call('adoptLogin', { refreshToken: R2, hardwareId: HW })).toMatchObject({ returnValue: false, errorCode: 'STORE_FAILED' });
      disk.fail.write = false;
      const rel = await call('releaseLogin');
      expect(rel).toMatchObject({ returnValue: true, refreshToken: R1, hardwareId: HW });
      expect(await call('access')).toMatchObject({ returnValue: false, errorCode: 'RELEASING' });
      expect(await call('confirmRelease', { releaseId: 'nope' })).toMatchObject({ returnValue: false, errorCode: 'BAD_RELEASE' });
      expect(await call('cancelRelease', { releaseId: rel.releaseId })).toEqual({ returnValue: true });
      expect(await call('releaseLogin')).toMatchObject({ returnValue: true, refreshToken: R1 });
      const rel2 = replies[replies.length - 1] as any;
      expect(await call('confirmRelease', { releaseId: rel2.releaseId })).toEqual({ returnValue: true });
      expect(await call('adoptLogin', { refreshToken: R1, hardwareId: HW })).toEqual({ returnValue: true });
      expect(await call('access', { force: true, rejected: A1 })).toMatchObject({ returnValue: false, errorCode: 'HTTP_ERROR', status: 503 });
      expect(await call('access', { force: true, rejected: A1 })).toMatchObject({ returnValue: true, accessToken: A2 });
      disk.fail.unlink = true;
      expect(await call('logout')).toMatchObject({ returnValue: false, errorCode: 'STORE_FAILED' });
      disk.fail.unlink = false;
      expect(await call('adoptLogin', { refreshToken: R2, hardwareId: HW })).toEqual({ returnValue: true });
      expect(await call('access', { force: true })).toMatchObject({ returnValue: false, errorCode: 'LOGGED_OUT' });
      expect(await call('access')).toMatchObject({ returnValue: false, errorCode: 'NO_LOGIN' });
      expect(await call('logout')).toEqual({ returnValue: true });
      expect(await call('releaseLogin', {}, )).toMatchObject({ returnValue: false, errorCode: 'NO_LOGIN' });
      await s.call('access', {}, { sender: 'com.example.other' });

      expect(out.length).toBeGreaterThan(5);
      const errors = replies.filter((r: any) => !r.returnValue);
      const text = out.join('\n') + JSON.stringify(errors);
      for (const secret of SECRETS) expect(text).not.toContain(secret);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('the service process is held up while a refresh runs', () => {
  it('an activity is open from before the request until after the save', async () => {
    const disk = fakeFs({ [FILE]: JSON.stringify({ refreshToken: R0, hardwareId: HW }) });
    const https = fakeHttps();
    const s = service.start(FakeService, { store: createStore(FILE, { fs: disk.fs }), https, log: () => {}, background: false });
    const p = s.call('access');
    await flush();
    expect(s.active).toBe(1);
    expect(s.created[0]).toMatch(/^ringtvlogin-/);
    https.posts[0].respond(200, ok(R1, A1).body);
    expect(await p).toMatchObject({ returnValue: true, accessToken: A1 });
    expect(s.active).toBe(0);
    expect(JSON.parse(disk.files.get(FILE) as string).refreshToken).toBe(R1);
  });
});

describe('who may call', () => {
  it('only com.family.ringtv and com.family.ringtv.bar, by exact name (a call with no sender name is allowed for now)', async () => {
    const disk = fakeFs({ [FILE]: JSON.stringify({ refreshToken: R0, hardwareId: HW }) });
    const s = service.start(FakeService, { store: createStore(FILE, { fs: disk.fs }), https: fakeHttps(), log: () => {}, background: false });
    for (const sender of ['com.example.other', 'com.family.ringtvx', 'com.family.ringtv.alertprobe', 'com.family.ringtv-1234', 'com.family.ringtv.bar.evil']) {
      for (const m of ['hasLogin', 'access', 'releaseLogin', 'confirmRelease', 'cancelRelease', 'logout', 'adoptLogin']) {
        expect({ sender, m, r: await s.call(m, {}, { sender }) }).toMatchObject({ r: { returnValue: false, errorCode: 'NOT_ALLOWED' } });
      }
    }
    expect(disk.files.has(FILE)).toBe(true);
    expect(await s.call('hasLogin', {}, { sender: 'com.family.ringtv' })).toMatchObject({ returnValue: true, hasLogin: true });
    expect(await s.call('hasLogin', {}, { sender: 'com.family.ringtv.bar' })).toMatchObject({ returnValue: true });
    expect(await s.call('hasLogin', {}, { sender: undefined })).toMatchObject({ returnValue: true });
    // ping is open, and names the caller as the bus gave it (to check the rule on a TV).
    expect(await s.call('ping', {}, { sender: 'com.example.other' })).toMatchObject({ returnValue: true, caller: 'com.example.other' });
  });
});
