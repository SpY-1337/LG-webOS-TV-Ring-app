// The alerts service keeps the Ring login in DB8 (services/ringtv-alerts/store.js createDbStore):
// on lgtv (webOS 23) the service's own directory is root-owned after an app update, so login.json
// could not be created there (STORE_FAILED EACCES); a DB8 kind owned by the service worked and
// survived two app updates (storeCheck). A fake DB8 and a fake disk stand in for the TV.
import { vi } from 'vitest';
import { DbService, fakeDb8, fakeFs, fakeHttps, FakeService, requireAlerts } from './fakes';

const { createDbStore, createStore, lunaDb, LOGIN_KIND } = requireAlerts('store.js');
const { createLogin } = requireAlerts('login.js');
const service = requireAlerts('service.js');

const FILE = '/svc/login.json';
const HW = '95fe79aa-0000-4000-8000-000000000000';
const R0 = 'REFRESH-0-aaaaaaaaaaaa';
const R1 = 'REFRESH-1-bbbbbbbbbbbb';
const R2 = 'REFRESH-2-cccccccccccc';
const A1 = 'ACCESS-1-dddddddddddd';
const A2 = 'ACCESS-2-eeeeeeeeeeee';
const SECRETS = [R0, R1, R2, A1, A2];

const doc = (refreshToken: string, extra: Record<string, unknown> = {}) => ({ v: 1, refreshToken, hardwareId: HW, retired: [], savedAt: new Date().toISOString(), ...extra });
const ok = (refresh: string, access: string) => ({ status: 200, body: { access_token: access, refresh_token: refresh, expires_in: 3600 } });
const FAST_RETRY = { inline: [0, 0, 0], everyMs: 1, tries: 3 };
const flush = async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); };

function setup(opts: { legacy?: Record<string, string> } = {}) {
  const db = fakeDb8();
  const disk = fakeFs(opts.legacy || {});
  const lines: string[] = [];
  const log = (event: string, fields: unknown) => lines.push(event + ' ' + JSON.stringify(fields));
  const make = () => createDbStore({ call: db.call, legacy: createStore(FILE, { fs: disk.fs }), log });
  const logins = () => db.named(LOGIN_KIND, 'login');
  return { db, disk, lines, log, make, store: make(), logins };
}

describe('the DB8 store', () => {
  it('creates a kind owned by the service, then keeps the login as one record, written by one put', async () => {
    const t = setup();
    expect(await t.store.read()).toBeNull();
    expect(t.db.kinds.get(LOGIN_KIND)).toMatchObject({ id: 'com.family.ringtv.alerts.login:1', owner: 'com.family.ringtv.alerts' });
    t.db.ops.length = 0;
    await t.store.write(doc(R0));
    expect(t.db.ops).toEqual(['put']);
    t.db.ops.length = 0;
    await t.store.write(doc(R1, { release: { id: 'abcdef0123456789' } }));
    await t.store.write(doc(R2));
    expect(t.db.ops).toEqual(['put', 'put']);
    expect(t.logins()).toHaveLength(1);
    expect(t.logins()[0].login).toMatchObject({ refreshToken: R2, hardwareId: HW });
    expect(t.logins()[0].login.release).toBeUndefined(); // a replace, not a merge: a dropped field is gone
    expect(await t.store.read()).toMatchObject({ refreshToken: R2 });
  });

  it('a new process reads the saved login back; remove deletes it', async () => {
    const t = setup();
    await t.store.write(doc(R1));
    const again = t.make();
    expect(await again.read()).toMatchObject({ refreshToken: R1, hardwareId: HW });
    await again.remove();
    expect(t.logins()).toHaveLength(0);
    expect(await t.make().read()).toBeNull();
    await again.write(doc(R2)); // after a remove, the next write makes a new record
    expect(t.logins()).toHaveLength(1);
  });

  it('a refused write is STORE_FAILED with DB8\'s code as the cause, and nothing of the login', async () => {
    const t = setup();
    await t.store.write(doc(R0));
    t.db.fail.put = -986;
    const e = await t.store.write(doc(R1)).catch((x: any) => x);
    expect(e).toMatchObject({ code: 'STORE_FAILED', cause: 'DB8_986' });
    expect(JSON.stringify({ m: e.message, c: e.cause })).not.toMatch(/REFRESH|ACCESS/);
    expect(t.logins()[0].login.refreshToken).toBe(R0);
    t.db.fail.put = undefined;
    t.db.fail.find = 'TIMEOUT';
    const fresh = t.make();
    await expect(fresh.read()).rejects.toMatchObject({ code: 'STORE_FAILED', cause: 'DB8_TIMEOUT' });
    t.db.fail.find = undefined;
    expect(await fresh.read()).toMatchObject({ refreshToken: R0 }); // tried again, not stuck
  });

  it('a put whose answer was lost (it did land) is retried once under the _rev read again; still one record', async () => {
    const t = setup();
    await t.store.write(doc(R0));
    t.db.lose.put = true;
    t.db.ops.length = 0;
    await t.store.write(doc(R1));
    expect(t.db.ops).toEqual(['put', 'find', 'put']);
    expect(t.logins()[0].login.refreshToken).toBe(R1);
    await t.store.write(doc(R2));
    expect(t.logins()).toHaveLength(1);
    expect(t.logins()[0].login.refreshToken).toBe(R2);
  });

  it('two login records (never written by this store) are reduced to the newest', async () => {
    const t = setup();
    await t.store.read();
    await t.db.call('put', { objects: [{ _kind: LOGIN_KIND, name: 'login', login: doc(R0, { savedAt: '2026-01-01T00:00:00.000Z' }) }] });
    await t.db.call('put', { objects: [{ _kind: LOGIN_KIND, name: 'login', login: doc(R1, { savedAt: '2026-02-01T00:00:00.000Z' }) }] });
    const s = t.make();
    expect(await s.read()).toMatchObject({ refreshToken: R1 });
    expect(t.logins()).toHaveLength(1);
    await s.write(doc(R2));
    expect(t.logins()).toHaveLength(1);
  });
});

describe('an old login.json is moved into DB8 once', () => {
  it('readable: moved, the file deleted, and never moved in again', async () => {
    const t = setup({ legacy: { [FILE]: JSON.stringify(doc(R0)) } });
    expect(await t.store.read()).toMatchObject({ refreshToken: R0, hardwareId: HW });
    expect(t.logins()).toHaveLength(1);
    expect(t.disk.files.has(FILE)).toBe(false);
    expect(t.lines.join('\n')).toMatch(/store-legacy-moved[\s\S]*store-legacy-removed/);
  });

  it('a file that cannot be deleted (a root-owned directory) never brings a logged-out login back', async () => {
    const t = setup({ legacy: { [FILE]: JSON.stringify(doc(R0)) } });
    t.disk.fail.unlink = true;
    expect(await t.store.read()).toMatchObject({ refreshToken: R0 });
    expect(t.disk.files.has(FILE)).toBe(true);
    expect(t.lines.join('\n')).toMatch(/store-legacy-kept \{"cause":"EIO"\}/);
    await t.store.remove(); // Log out
    expect(await t.make().read()).toBeNull(); // the next process does not move the old file in again
    expect(t.logins()).toHaveLength(0);
  });

  it('a login already in DB8 wins over the file (a move interrupted before its marker)', async () => {
    const t = setup();
    await t.store.write(doc(R1));
    for (const m of t.db.named(LOGIN_KIND, 'legacy-moved')) t.db.records.delete(m._id); // the marker never landed
    t.disk.files.set(FILE, JSON.stringify(doc(R0)));
    expect(await t.make().read()).toMatchObject({ refreshToken: R1 });
    expect(t.db.named(LOGIN_KIND, 'legacy-moved')).toHaveLength(1);
    expect(t.logins()).toHaveLength(1);
    expect(t.disk.files.has(FILE)).toBe(false);
  });

  it('an unreadable file is left (logged with its errno) and the store starts empty; a move that DB8 refuses is tried again', async () => {
    const t = setup({ legacy: { [FILE]: JSON.stringify(doc(R0)) } });
    t.db.fail.put = -1;
    await expect(t.store.read()).rejects.toMatchObject({ code: 'STORE_FAILED' });
    expect(t.disk.files.has(FILE)).toBe(true); // nothing lost
    t.db.fail.put = undefined;
    expect(await t.store.read()).toMatchObject({ refreshToken: R0 });

    const u = setup({ legacy: { [FILE]: JSON.stringify(doc(R0)) } });
    u.disk.fail.read = true;
    expect(await u.store.read()).toBeNull();
    expect(u.lines.join('\n')).toMatch(/store-legacy-unreadable \{"cause":"EIO"\}/);
  });

  it('no log line carries the login', async () => {
    const t = setup({ legacy: { [FILE]: JSON.stringify(doc(R0)) } });
    t.disk.fail.unlink = true;
    await t.store.read();
    await t.store.write(doc(R1));
    t.db.fail.put = -5;
    await t.store.write(doc(R2)).catch(() => {});
    const text = t.lines.join('\n');
    for (const s of SECRETS) expect(text).not.toContain(s);
  });
});

describe('the login holder over the DB8 store (answers a turn later)', () => {
  const login = (t: ReturnType<typeof setup>, https: any) => createLogin({ store: t.store, https, log: t.log, saveRetry: FAST_RETRY });

  it('the rotated token is in DB8 before access resolves; a failed put returns no access token', async () => {
    const t = setup();
    const https = fakeHttps(() => ok(R1, A1));
    const l = login(t, https);
    await l.adopt(R0, HW);
    let saved: string | null = null;
    const r = await l.access(false).then((a: any) => { saved = t.logins()[0].login.refreshToken; return a; });
    expect(r.accessToken).toBe(A1);
    expect(saved).toBe(R1);

    const u = setup();
    await u.store.write(doc(R0));
    let atSecondPost: string | null = null;
    const https2 = fakeHttps((b, n) => {
      if (n === 1) return ok(R1, A1);
      atSecondPost = u.logins()[0].login.refreshToken;
      expect(b.refresh_token).toBe(R1);
      return ok(R2, A2);
    });
    const l2 = login(u, https2);
    u.db.fail.put = -986;
    await expect(l2.access(false)).rejects.toMatchObject({ code: 'STORE_FAILED', cause: 'DB8_986' });
    expect(u.logins()[0].login.refreshToken).toBe(R0);
    u.db.fail.put = undefined;
    // The rotated token (memory only) is saved before Ring is asked again.
    expect((await l2.access(false)).accessToken).toBe(A2);
    expect(atSecondPost).toBe(R1);
    expect(u.logins()[0].login.refreshToken).toBe(R2);
  });

  it('adopt during a refresh: both callers get the new login\'s token; DB8 and memory agree on it', async () => {
    const t = setup();
    await t.store.write(doc(R0));
    const https = fakeHttps((b) => (b.refresh_token === R2 ? ok(R2 + 'x', A2) : null));
    const l = login(t, https);
    const first = l.access(false);
    await flush();
    expect(https.posts).toHaveLength(1);
    await l.adopt(R2, HW);
    https.posts[0].respond(200, ok(R1, A1).body); // the old login's answer: void, never saved
    expect((await first).accessToken).toBe(A2);
    expect(t.logins()).toHaveLength(1);
    expect(t.logins()[0].login.refreshToken).toBe(R2 + 'x');
    expect(await l.hasLogin()).toMatchObject({ hasLogin: true });
    expect(await t.make().read()).toMatchObject({ refreshToken: R2 + 'x' });
  });

  it('a refresh answered while an adopt is being saved: the adopt is saved last and wins', async () => {
    const t = setup();
    await t.store.write(doc(R0));
    const https = fakeHttps((b) => (b.refresh_token === R2 ? ok(R2 + 'y', A2) : null));
    const l = login(t, https);
    const first = l.access(false);
    await flush();
    const adopting = l.adopt(R2, HW); // its put is in flight...
    https.posts[0].respond(200, ok(R1, A1).body); // ...when Ring answers the old login's refresh
    await adopting;
    expect((await first).accessToken).toBe(A2);
    expect(t.logins()[0].login.refreshToken).toBe(R2 + 'y');
    expect(await t.make().read()).toMatchObject({ refreshToken: R2 + 'y' });
  });

  it('logout and the two-phase hand-over work over DB8', async () => {
    const t = setup();
    const l = login(t, fakeHttps(() => ok(R1, A1)));
    await l.adopt(R0, HW);
    const rel = await l.release();
    expect(t.logins()[0].login.release).toEqual({ id: rel.releaseId });
    expect(await t.make().read()).toMatchObject({ release: { id: rel.releaseId } }); // the freeze survives a restart
    await l.cancelRelease(rel.releaseId);
    expect(t.logins()[0].login.release).toBeUndefined();
    const rel2 = await l.release();
    expect(await l.confirmRelease(rel2.releaseId)).toEqual({ confirmed: true });
    expect(t.logins()).toHaveLength(0);
    await l.adopt(R1, HW);
    await l.logout();
    expect(t.logins()).toHaveLength(0);
    expect(await l.hasLogin()).toEqual({ hasLogin: false });
  });
});

describe('the service uses DB8 by default', () => {
  it('adoptLogin lands in the DB8 kind through webos-service call(); nothing is written to the service directory', async () => {
    const out: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { out.push(a.map(String).join(' ')); });
    try {
      const db = fakeDb8();
      DbService.db = db;
      const s = service.start(DbService, { https: fakeHttps(() => ok(R1, A1)), background: false });
      expect(await s.call('adoptLogin', { refreshToken: R0, hardwareId: HW })).toEqual({ returnValue: true });
      expect(db.named(LOGIN_KIND, 'login')[0].login).toMatchObject({ refreshToken: R0, hardwareId: HW });
      expect(await s.call('access')).toMatchObject({ returnValue: true, accessToken: A1 });
      expect(db.named(LOGIN_KIND, 'login')[0].login.refreshToken).toBe(R1);
      db.fail.put = -3963;
      expect(await s.call('adoptLogin', { refreshToken: R2, hardwareId: HW })).toMatchObject({ returnValue: false, errorCode: 'STORE_FAILED', cause: 'DB8_3963' });
      db.fail.put = undefined;
      expect(await s.call('logout')).toEqual({ returnValue: true });
      expect(db.named(LOGIN_KIND, 'login')).toHaveLength(0);
      const text = out.join('\n');
      for (const sec of SECRETS) expect(text).not.toContain(sec);
    } finally {
      spy.mockRestore();
      DbService.db = null;
    }
  });

  it('lunaDb: a DB8 that never answers is a TIMEOUT, not a hang', async () => {
    vi.useFakeTimers();
    try {
      const call = lunaDb({ call: () => {} }, 50);
      const p = call('find', {}).catch((e: any) => e);
      vi.advanceTimersByTime(60);
      expect(await p).toEqual({ errorCode: 'TIMEOUT' });
    } finally {
      vi.useRealTimers();
    }
  });
});


void FakeService;

describe('store review fixes', () => {
  const hashOf = requireAlerts('login.js').hashOf;

  it.each(['putKind', 'find'])('Important 1: a DB8 read that fails (%s) never counts as empty: adopt of a stale token rejects and the live login stays', async (method) => {
    const t = setup();
    await t.store.write(doc(R1, { retired: [hashOf(R0)] })); // R0 was rotated away from on this TV
    const before = JSON.stringify(t.logins());
    const l = createLogin({ store: t.make(), https: fakeHttps(), log: t.log, saveRetry: FAST_RETRY }); // a new process
    t.db.failTimes[method] = 1;
    await expect(l.adopt(R0, HW)).rejects.toMatchObject({ code: 'STORE_FAILED' });
    expect(JSON.stringify(t.logins())).toBe(before); // nothing overwritten
    await expect(l.adopt(R0, HW)).rejects.toMatchObject({ code: 'STALE_LOGIN' }); // DB8 healthy again
    expect(JSON.stringify(t.logins())).toBe(before);
    expect(await l.hasLogin()).toMatchObject({ hasLogin: true });
  });

  it('Important 1 (file store too): an unreadable login.json is not replaced by adopt', async () => {
    const disk = fakeFs({ [FILE]: JSON.stringify(doc(R1, { retired: [hashOf(R0)] })) });
    const l = createLogin({ store: createStore(FILE, { fs: disk.fs }), https: fakeHttps(), saveRetry: FAST_RETRY });
    disk.fail.read = true;
    await expect(l.adopt(R0, HW)).rejects.toMatchObject({ code: 'STORE_FAILED' });
    expect(JSON.parse(disk.files.get(FILE) as string).refreshToken).toBe(R1);
  });

  it('Important 2: the save fails twice, then succeeds: the service is held up and the access token comes only after the save', async () => {
    const t = setup();
    await t.store.write(doc(R0));
    let held = 0;
    let maxHeld = 0;
    const hold = () => { held++; maxHeld = Math.max(maxHeld, held); return Promise.resolve(() => { held--; }); };
    const l = createLogin({ store: t.store, https: fakeHttps(() => ok(R1, A1)), log: t.log, hold, saveRetry: { inline: [30, 30, 30], everyMs: 1, tries: 3 } });
    t.db.failTimes.put = 4; // each failed write is a put, a re-read and one more put: 2 writes fail
    let resolved = false;
    let savedWhenResolved: string | null = null;
    const p = l.access(false).then((a: any) => { resolved = true; savedWhenResolved = t.logins()[0].login.refreshToken; return a; });
    await new Promise((r) => setTimeout(r, 40)); // after the first failed save
    expect(resolved).toBe(false);
    expect(held).toBe(1); // held up while it retries
    expect(t.logins()[0].login.refreshToken).toBe(R0);
    const a = await p;
    expect(a.accessToken).toBe(A1);
    expect(savedWhenResolved).toBe(R1); // in DB8 before the token was handed out
    expect(held).toBe(0);
    expect(t.lines.join('\n')).toMatch(/refresh-save-retry[\s\S]*refresh-save-retry/);
    expect(t.lines.join('\n')).not.toMatch(/refresh-not-saved/);
    const text = t.lines.join('\n');
    for (const s of SECRETS) expect(text).not.toContain(s);
  });

  it('Important 2: saves that keep failing answer STORE_FAILED; the service stays up and saves it in the background with no further call', async () => {
    const db = fakeDb8();
    DbService.db = db;
    try {
      const s = service.start(DbService, { https: fakeHttps(() => ok(R1, A1)), log: () => {}, saveRetry: { inline: [5, 5, 5], everyMs: 20, tries: 50 }, background: false });
      expect(await s.call('adoptLogin', { refreshToken: R0, hardwareId: HW })).toEqual({ returnValue: true });
      db.fail.put = -986;
      expect(await s.call('access')).toMatchObject({ returnValue: false, errorCode: 'STORE_FAILED' });
      expect(db.named(LOGIN_KIND, 'login')[0].login.refreshToken).toBe(R0);
      await new Promise((r) => setTimeout(r, 60));
      expect(s.active).toBe(1); // the background saver holds an activity
      db.fail.put = undefined; // DB8 recovers; nobody calls
      for (let i = 0; i < 50 && s.active > 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(db.named(LOGIN_KIND, 'login')[0].login.refreshToken).toBe(R1);
      expect(s.active).toBe(0);
      expect(await s.call('access')).toMatchObject({ returnValue: true, accessToken: A1 });
    } finally {
      DbService.db = null;
    }
  });

  it('Minor 3: a first put (no _id yet) whose answer was lost is re-read, so the retry replaces it; no second record', async () => {
    const t = setup();
    await t.store.read();
    t.db.lose.put = true;
    await t.store.write(doc(R0));
    expect(t.logins()).toHaveLength(1);
    expect(t.db.ops.slice(-3)).toEqual(['put', 'find', 'put']);
  });

  it('Minor 3: after a write that failed outright, the next write re-reads first (the page retrying adopt makes no second record)', async () => {
    const t = setup();
    await t.store.read();
    t.db.lose.put = true; // lands, answer lost
    t.db.failTimes.find = 1; // and the re-read fails too
    await expect(t.store.write(doc(R0))).rejects.toMatchObject({ code: 'STORE_FAILED' });
    expect(t.logins()).toHaveLength(1);
    t.db.ops.length = 0;
    await t.store.write(doc(R0));
    expect(t.db.ops).toEqual(['find', 'put']);
    expect(t.logins()).toHaveLength(1);
  });

  it('Minor 3: the newest record is the highest _rev, whatever the clock said', async () => {
    const t = setup();
    await t.store.read();
    await t.db.call('put', { objects: [{ _kind: LOGIN_KIND, name: 'login', login: doc(R0, { savedAt: '2030-01-01T00:00:00.000Z' }) }] }); // clock ahead
    await t.db.call('put', { objects: [{ _kind: LOGIN_KIND, name: 'login', login: doc(R1, { savedAt: '2020-01-01T00:00:00.000Z' }) }] }); // written later
    expect(await t.make().read()).toMatchObject({ refreshToken: R1 });
    expect(t.logins()).toHaveLength(1);
  });
});

describe('store re-review fixes', () => {
  /** A store whose every call takes `delayMs`; writes fail while `failing`. */
  function slowStore(delayMs: number) {
    const st: any = { saved: doc(R0), failing: false, writes: 0 };
    const later = <T>(fn: () => T) => new Promise<T>((res, rej) => setTimeout(() => { try { res(fn()); } catch (e) { rej(e); } }, delayMs));
    st.store = {
      read: () => later(() => JSON.parse(JSON.stringify(st.saved))),
      write: (o: any) => later(() => { st.writes++; if (st.failing) throw Object.assign(new Error('x'), { code: 'STORE_FAILED', cause: 'DB8_TIMEOUT' }); st.saved = JSON.parse(JSON.stringify(o)); }),
      remove: () => later(() => { st.saved = null; }),
    };
    return st;
  }
  const holdCounter = () => {
    const h = { held: 0, fn: () => { h.held++; return Promise.resolve(() => { h.held--; }); } };
    return h;
  };

  it('M1: the inline retries stop at their time limit, so a Log out queued behind them is not held up; the background saver takes over', async () => {
    const st = slowStore(40);
    const h = holdCounter();
    const https = fakeHttps();
    // Uncapped this would be 4 writes and 3 pauses (about 190 ms) before the Log out could run.
    const l = createLogin({ store: st.store, https, log: () => {}, hold: h.fn, saveRetry: { inline: [10, 10, 10], inlineMaxMs: 45, everyMs: 1000, tries: 5 } });
    const p = l.access(false).catch((e: any) => e);
    await flush();
    await new Promise((r) => setTimeout(r, 60)); // the read
    st.failing = true;
    https.posts[0].respond(200, ok(R1, A1).body);
    await new Promise((r) => setTimeout(r, 5));
    const t0 = Date.now();
    const out = l.logout();
    const err = await p;
    expect(err).toMatchObject({ code: 'STORE_FAILED' });
    expect(st.writes).toBe(1); // 40 ms + a 10 ms pause would pass the 45 ms limit: no inline retry
    expect(h.held).toBe(1); // the background saver holds the service up
    st.failing = false;
    await out;
    expect(Date.now() - t0).toBeLessThan(150);
    expect(st.saved).toBeNull();
    await new Promise((r) => setTimeout(r, 1100)); // the saver sees the login gone and stops
    expect(h.held).toBe(0);
  });

  it('M2: after the saver gave up, an access whose first save fails starts it again; the token then reaches the store with no further call', async () => {
    const st = slowStore(0);
    const h = holdCounter();
    let n = 0;
    const l = createLogin({ store: st.store, https: fakeHttps(() => (++n === 1 ? ok(R1, A1) : ok(R2, A2))), log: () => {}, hold: h.fn, saveRetry: { inline: [0], everyMs: 5, tries: 2 } });
    await l.hasLogin();
    st.failing = true;
    await expect(l.access(false)).rejects.toMatchObject({ code: 'STORE_FAILED' });
    for (let i = 0; i < 50 && h.held > 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(h.held).toBe(0); // the saver gave up
    expect(st.saved.refreshToken).toBe(R0);
    await expect(l.access(false)).rejects.toMatchObject({ code: 'STORE_FAILED' }); // the save first, failing
    expect(n).toBe(1); // nothing sent to Ring with a token the store does not hold
    expect(h.held).toBe(1); // held up again
    st.failing = false;
    for (let i = 0; i < 50 && h.held > 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(st.saved.refreshToken).toBe(R1);
    expect(h.held).toBe(0);
  });
});
