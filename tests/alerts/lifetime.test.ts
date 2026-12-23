// How long the alerts service lives (services/ringtv-alerts/lifetime.js): one keep-alive activity
// while alerts are on and a login is held (and while the page is subscribed), the 5-minute restart
// schedule registered once, both let go on Log out and on enabled: false, a held login polling again
// on start without the page, and presses already handled surviving a restart (DB8 record 'seen').
import { DbService, fakeDb8, requireAlerts } from './fakes';

const service = requireAlerts('service.js');
const { createPoller, SEEN_KEEP_MS } = requireAlerts('poller.js');
const { createPrefs } = requireAlerts('prefs.js');
const { bootSpec, BOOT_NAME } = requireAlerts('lifetime.js');
const { LOGIN_KIND } = requireAlerts('store.js');

const T0 = Date.UTC(2026, 9, 26, 9, 0, 0);
const AM = 'luna://com.webos.service.activitymanager/';
const SELF = 'com.family.ringtv.alerts';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  DbService.db = null;
  vi.useRealTimers();
});

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

/** A promise that needs zero-delay timers (the fake DB8 answers a turn later) under fake time. */
async function settle<T>(p: Promise<T>): Promise<T> {
  let done = false;
  p.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 100 && !done; i++) await vi.advanceTimersByTimeAsync(1);
  return p;
}
const call = (s: any, m: string, p: any = {}, x: any = {}) => settle<any>(s.call(m, p, x));

/** A Ring login stand-in: held or not; Log out forgets it (and tells its listeners, as login.js does). */
function fakeLogin(held = true) {
  const listeners: Array<(r: string) => void> = [];
  const st = { held, releasing: false, broken: false };
  return {
    st,
    access: vi.fn(async () => {
      if (!st.held) throw Object.assign(new Error('x'), { code: 'NO_LOGIN' });
      if (st.releasing) throw Object.assign(new Error('x'), { code: 'RELEASING' });
      return { accessToken: 'ACCESS', expiresInS: 3600 };
    }),
    hasLogin: vi.fn(async () => {
      if (st.broken) throw Object.assign(new Error('x'), { code: 'STORE_FAILED' });
      if (!st.held) return { hasLogin: false };
      return st.releasing ? { hasLogin: true, hardwareId: 'hw-1', releasing: true } : { hasLogin: true, hardwareId: 'hw-1' };
    }),
    adopt: vi.fn(async () => { st.held = true; }),
    cancelRelease: vi.fn(async () => { st.releasing = false; }),
    logout: vi.fn(async () => { st.held = false; listeners.forEach((f) => f('logout')); }),
    onForgotten: (cb: (r: string) => void) => { listeners.push(cb); return () => {}; },
  };
}

/** A dings/active row; `ago`: ms since Ring created it. */
function row(id: string, ago = 1000) {
  return { id_str: id, kind: 'ding', doorbot_id: 7, doorbot_description: 'Kitchen', created_at: new Date(Date.now() - ago).toISOString() };
}

/**
 * One service process on a shared fake DB8 (prefs, seen, ssap records), a fake Ring and no SSAP
 * (so every notification is the bubble). `db`/`ring`/`login` passed in = the same TV after a restart.
 */
function boot(opts: { db?: any; ring?: any; login?: any; prefs?: any; lunaCall?: any } = {}) {
  const db = opts.db || fakeDb8();
  DbService.db = db;
  const ring = opts.ring || { rows: [] as any[], polls: [] as number[] };
  const login = opts.login || fakeLogin();
  const shown: string[] = [];
  const s: any = service.start(DbService, {
    login,
    log: () => {},
    fetchDings: async () => { ring.polls.push(Date.now()); return { status: 200, body: JSON.parse(JSON.stringify(ring.rows)) }; },
    ssapConnect: () => Promise.reject(Object.assign(new Error('x'), { code: 'SSAP_UNAVAILABLE' })),
    notifyCall: async (_uri: string, params: any) => { shown.push(params.message); return { returnValue: true }; },
    ...(opts.lunaCall ? { lunaCall: opts.lunaCall } : {}),
  });
  const am = (method: string) => s.luna.filter((c: any) => c.uri === AM + method);
  return { s, db, ring, login, shown, am };
}

/** Saves prefs straight into the fake DB8, as an earlier process would have. */
async function savePrefs(db: any, prefs: any) {
  await settle(db.call('putKind', { id: LOGIN_KIND, owner: SELF }));
  await settle(db.call('put', { objects: [{ _kind: LOGIN_KIND, name: 'prefs', login: prefs }] }));
}

const activity = (id = 104) => ({ activityId: id, name: BOOT_NAME });
const bootstart = (s: any, act: any = activity()) => call(s, 'bootstart', { via: 'schedule', $activity: act }, { sender: SELF, activity: act });

describe('kept up: one activity while alerts are on and a login is held', () => {
  it('on start, with no page: polling resumes, exactly one keep-alive is held, status says Listening', async () => {
    const t = boot();
    await advance(100);
    expect(t.ring.polls).toHaveLength(1); // nobody opened Ring
    expect(t.s.active).toBe(1);
    expect(t.s.created).toEqual(['ringtv-alerts-keep-1']);
    await advance(10 * 60 * 1000);
    expect(t.ring.polls.length).toBeGreaterThanOrEqual(150); // every 4 s, for 10 minutes
    expect(t.s.created).toHaveLength(1); // the same one activity the whole time
    const st = await call(t.s, 'status');
    expect(st).toMatchObject({ listening: true, lifetime: { held: true, schedule: 'registered', wanted: true } });
    expect(st.polls).toBe(t.ring.polls.length);
    expect(st.maxGapMs).toBe(4000);
  });

  it('the page subscribing and hiding while it polls in the background: still exactly one activity', async () => {
    const t = boot();
    await advance(100);
    const cancel = t.s.subscribe('watch', { visible: true }, () => {});
    await advance(100);
    expect(t.s.active).toBe(1);
    await call(t.s, 'setVisible', { visible: false });
    await advance(8000);
    expect(t.s.active).toBe(1);
    cancel();
    await advance(8000);
    expect(t.s.active).toBe(1); // still polling with Ring closed
    expect(t.s.created).toHaveLength(1);
  });

  it('Log out releases the keep-alive and cancels the schedule; polling stops; nothing holds the service up', async () => {
    const t = boot();
    await advance(100);
    expect(t.s.active).toBe(1);
    expect(await call(t.s, 'logout')).toEqual({ returnValue: true });
    await advance(100);
    expect(t.s.active).toBe(0);
    expect(t.am('cancel')).toEqual([{ uri: AM + 'cancel', params: { activityName: BOOT_NAME } }]);
    const at = t.ring.polls.length;
    await advance(5 * 60 * 1000);
    expect(t.ring.polls).toHaveLength(at);
    expect(await call(t.s, 'status')).toMatchObject({ listening: false, lifetime: { held: false, schedule: 'cancelled', wanted: false } });
  });

  it('enabled: false releases them too; enabled: true takes them again (and registers the schedule again)', async () => {
    const t = boot();
    await advance(100);
    expect(t.am('create')).toHaveLength(1);
    await call(t.s, 'setPrefs', { enabled: false });
    await advance(100);
    expect(t.s.active).toBe(0);
    expect(t.am('cancel')).toHaveLength(1);
    const at = t.ring.polls.length;
    await advance(60000);
    expect(t.ring.polls).toHaveLength(at);
    expect((await call(t.s, 'status')).listening).toBe(false);
    await call(t.s, 'setPrefs', { enabled: true });
    await advance(100);
    expect(t.s.active).toBe(1);
    expect(t.am('create')).toHaveLength(2);
    expect(t.ring.polls.length).toBeGreaterThan(at);
    expect((await call(t.s, 'status')).listening).toBe(true);
  });

  it('M6: the page subscribed with nothing to poll (alerts off, Ring in the background) holds one activity, so no exit-and-resubscribe loop; closing Ring lets go', async () => {
    const db = fakeDb8();
    await savePrefs(db, { enabled: false, motion: false, style: 'stay' });
    const t = boot({ db });
    await advance(100);
    expect(t.s.active).toBe(0); // alerts off, no page: the service may exit
    const cancel = t.s.subscribe('watch', { visible: true }, () => {});
    await advance(100);
    await call(t.s, 'setVisible', { visible: false });
    await advance(60000);
    expect(t.s.active).toBe(1); // held for the subscribed page
    expect(t.ring.polls.length).toBeLessThanOrEqual(2); // but nothing polls for a hidden page with alerts off
    cancel();
    await advance(100);
    expect(t.s.active).toBe(0);
  });

  it('M6: logged out, the page subscribed: held while subscribed, let go when it closes', async () => {
    const t = boot({ login: fakeLogin(false) });
    await advance(100);
    expect(t.s.active).toBe(0);
    const cancel = t.s.subscribe('watch', { visible: false }, () => {});
    await advance(30000);
    expect(t.s.active).toBe(1);
    expect(t.ring.polls).toEqual([]);
    cancel();
    await advance(100);
    expect(t.s.active).toBe(0);
  });

  it('status.listening is false while background polling runs without the keep-alive held', async () => {
    const t = boot();
    // An activity manager that never answers: polling runs while the process lives, but nothing
    // holds it up, so it is not Listening.
    t.s.activityManager.create = () => {};
    await call(t.s, 'logout');
    t.login.st.held = true;
    await call(t.s, 'adoptLogin', { refreshToken: 'r', hardwareId: 'hw-1' });
    await advance(5000);
    expect(t.ring.polls.length).toBeGreaterThan(0);
    const st = await call(t.s, 'status');
    expect(st.lifetime.held).toBe(false);
    expect(st.listening).toBe(false);
  });
});

describe('a keep-alive the activity manager refuses is tried again', () => {
  /** Makes the next creates fail (`fail` of them answer no activity, or never answer), then work. */
  async function failing(mode: 'none' | 'silent', fail: number) {
    const t = boot();
    await advance(100);
    await call(t.s, 'logout'); // let go of the first one
    t.login.st.held = true;
    const real = t.s.activityManager.create;
    const tries: number[] = [];
    t.s.activityManager.create = (name: string, cb: (a: unknown) => void) => {
      tries.push(Date.now());
      if (fail-- > 0) { if (mode === 'none') cb(null); return; }
      real(name, cb);
    };
    const t0 = Date.now();
    await call(t.s, 'adoptLogin', { refreshToken: 'r', hardwareId: 'hw-1' }); // polling wants it again
    await advance(10);
    return { t, tries, t0 };
  }

  it('with backoff (1 s, 2 s, 4 s), until it holds', async () => {
    const { t, tries, t0 } = await failing('none', 3);
    await advance(8000);
    expect(tries.map((x) => Math.round((x - t0) / 1000))).toEqual([0, 1, 3, 7]);
    expect(t.s.active).toBe(1);
    expect((await call(t.s, 'status')).listening).toBe(true);
  });

  it('a create that never answers counts as failed after 10 s', async () => {
    const { t, tries, t0 } = await failing('silent', 1);
    await advance(11500);
    expect(tries.map((x) => Math.round((x - t0) / 1000))).toEqual([0, 11]);
    expect(t.s.active).toBe(1);
  });

  it('gives up after one schedule slot (5 min); a new reason tries afresh', async () => {
    const { t, tries } = await failing('none', 1000);
    await advance(5 * 60 * 1000 + 61000);
    const n = tries.length;
    expect(n).toBeGreaterThan(5);
    expect(n).toBeLessThan(15);
    await advance(20 * 60 * 1000);
    expect(tries).toHaveLength(n); // no retry loop
    const cancel = t.s.subscribe('watch', { visible: true }, () => {});
    await advance(100);
    expect(tries).toHaveLength(n + 1);
    cancel();
  });

  it('nothing is retried once no reason is open', async () => {
    const { t, tries } = await failing('none', 1000);
    await call(t.s, 'logout');
    const n = tries.length;
    await advance(10 * 60 * 1000);
    expect(tries).toHaveLength(n);
  });
});

describe('started again: the 5-minute schedule', () => {
  it('is registered once, exactly as spike C proved: foreground + persist, interval 5m, callback bootstart, replace', async () => {
    const t = boot();
    await advance(100);
    expect(t.am('create')).toEqual([{ uri: AM + 'create', params: bootSpec() }]);
    expect(bootSpec()).toEqual({
      activity: {
        name: 'com.family.ringtv.alerts.boot',
        description: expect.any(String),
        type: { foreground: true, persist: true, explicit: true },
        schedule: { interval: '5m' },
        callback: { method: 'luna://com.family.ringtv.alerts/bootstart', params: { via: 'schedule' } },
      },
      start: true,
      replace: true,
    });
    // Everything else that re-checks the state registers nothing more.
    await call(t.s, 'setPrefs', { motion: true });
    await call(t.s, 'setPrefs', { style: 'bubble' });
    await call(t.s, 'adoptLogin', { refreshToken: 'r', hardwareId: 'hw-1' });
    const cancel = t.s.subscribe('watch', { visible: true }, () => {});
    await advance(100);
    cancel();
    await bootstart(t.s);
    await advance(60000);
    expect(t.am('create')).toHaveLength(1);
  });

  it('idempotent across processes: a new process registers with replace (never a second copy); one started by the schedule registers nothing', async () => {
    const t = boot();
    await advance(100);
    expect(t.am('create')).toHaveLength(1);
    // The next process, started by the page: the same name, replace: true.
    const t2 = boot({ db: t.db, ring: t.ring, login: t.login });
    await advance(100);
    expect(t2.am('create')).toEqual([{ uri: AM + 'create', params: expect.objectContaining({ replace: true, activity: expect.objectContaining({ name: BOOT_NAME }) }) }]);
    // A process the schedule started (its callback arrives first): no create, the activity re-armed.
    const t3 = boot({ db: t.db, ring: t.ring, login: t.login });
    const act = activity(105);
    const r = await bootstart(t3.s, act);
    await advance(100);
    expect(r).toEqual({ returnValue: true, wanted: true });
    expect(t3.am('create')).toEqual([]);
    expect(t3.s.completed).toEqual([{ activity: act, options: { restart: true } }]);
  });

  it('a service started by the schedule polls with Ring never opened, and keeps re-arming every slot', async () => {
    const t = boot();
    const r = await bootstart(t.s, activity(104));
    expect(r.wanted).toBe(true);
    await advance(100);
    expect(t.ring.polls.length).toBeGreaterThan(0);
    expect(t.s.active).toBe(1);
    await advance(5 * 60 * 1000);
    await bootstart(t.s, activity(104));
    expect(t.s.completed.filter((c: any) => c.activity.activityId === 104).map((c: any) => c.options)).toEqual([{ restart: true }, { restart: true }]);
    const st = await call(t.s, 'status');
    expect(st).toMatchObject({ listening: true, lifetime: { bootstarts: 2, lastBootstartAt: expect.any(Number) } });
  });

  it('started by the schedule with alerts off: does nothing, ends the schedule (no restart), holds nothing', async () => {
    const db = fakeDb8();
    await savePrefs(db, { enabled: false, motion: false, style: 'stay' });
    const t = boot({ db });
    const act = activity(104);
    expect(await bootstart(t.s, act)).toEqual({ returnValue: true, wanted: false });
    await advance(60000);
    expect(t.s.completed).toEqual([{ activity: act, options: {} }]); // completed without restart
    expect(t.am('cancel')).toEqual([{ uri: AM + 'cancel', params: { activityName: BOOT_NAME } }]);
    expect(t.am('create')).toEqual([]);
    expect(t.s.active).toBe(0); // nothing holds it: the service exits by itself
    expect(t.ring.polls).toEqual([]);
  });

  it('started by the schedule logged out: the same', async () => {
    const t = boot({ login: fakeLogin(false) });
    const act = activity(104);
    expect(await bootstart(t.s, act)).toEqual({ returnValue: true, wanted: false });
    await advance(60000);
    expect(t.s.completed).toEqual([{ activity: act, options: {} }]);
    expect(t.s.active).toBe(0);
    expect(t.ring.polls).toEqual([]);
    expect(t.login.access).not.toHaveBeenCalled();
  });

  it('not knowing (the login store unreadable) cancels nothing and keeps the schedule', async () => {
    const login = fakeLogin();
    login.st.broken = true;
    const t = boot({ login });
    const act = activity(104);
    expect(await bootstart(t.s, act)).toEqual({ returnValue: true, wanted: null });
    expect(t.s.completed).toEqual([{ activity: act, options: { restart: true } }]);
    expect(t.am('cancel')).toEqual([]);
  });

  it('a login frozen for a hand-over is not wanted: no keep-alive and no re-arm across 3 slots; unfreezing resumes', async () => {
    const login = fakeLogin();
    login.st.releasing = true; // saved with the login: it lasts across restarts until the PC finishes
    const t = boot({ login });
    await advance(100);
    expect(t.am('cancel')).toEqual([{ uri: AM + 'cancel', params: { activityName: BOOT_NAME } }]);
    for (let slot = 0; slot < 3; slot++) {
      const act = activity(200 + slot);
      expect(await bootstart(t.s, act)).toEqual({ returnValue: true, wanted: false });
      expect(t.s.completed[t.s.completed.length - 1]).toEqual({ activity: act, options: {} }); // no restart
      await advance(5 * 60 * 1000);
      expect(t.s.active).toBe(0); // nothing holds it up: it exits
    }
    expect(t.s.completed.some((c: any) => c.options.restart)).toBe(false);
    expect(t.am('create')).toEqual([]);
    expect(t.ring.polls).toEqual([]);
    // The PC could not save it: cancelRelease unfreezes it, and everything resumes.
    expect(await call(t.s, 'cancelRelease', { releaseId: 'r1' })).toEqual({ returnValue: true });
    await advance(100);
    expect(t.am('create')).toEqual([{ uri: AM + 'create', params: bootSpec() }]);
    expect(t.ring.polls.length).toBeGreaterThan(0);
    expect(t.s.active).toBe(1);
    expect((await call(t.s, 'status')).listening).toBe(true);
  });

  it('a registration the Activity Manager refuses is tried again every 5 minutes with no other event', async () => {
    const calls: Array<{ uri: string; params: any }> = [];
    let refuse = 2;
    const lunaCall = async (uri: string, params: any) => {
      calls.push({ uri, params });
      if (uri === AM + 'create' && refuse-- > 0) throw { errorCode: -1 };
      return { returnValue: true, activityId: 7 };
    };
    const t = boot({ lunaCall });
    await advance(100);
    expect(calls.filter((c) => c.uri === AM + 'create')).toHaveLength(1);
    expect((await call(t.s, 'status')).lifetime).toMatchObject({ schedule: null, scheduleError: { op: 'create', code: -1 } });
    await advance(5 * 60 * 1000 - 1000);
    expect(calls.filter((c) => c.uri === AM + 'create')).toHaveLength(1);
    await advance(1000);
    expect(calls.filter((c) => c.uri === AM + 'create')).toHaveLength(2); // refused again
    await advance(5 * 60 * 1000);
    expect(calls.filter((c) => c.uri === AM + 'create')).toHaveLength(3);
    expect((await call(t.s, 'status')).lifetime).toMatchObject({ schedule: 'registered', scheduleError: null });
    await advance(20 * 60 * 1000);
    expect(calls.filter((c) => c.uri === AM + 'create')).toHaveLength(3); // registered: no more
  });

  it('no retry timer once alerts are switched off', async () => {
    const calls: string[] = [];
    const lunaCall = async (uri: string) => { calls.push(uri); if (uri === AM + 'create') throw { errorCode: -1 }; return { returnValue: true }; };
    const t = boot({ lunaCall });
    await advance(100);
    await call(t.s, 'setPrefs', { enabled: false });
    await advance(30 * 60 * 1000);
    expect(calls.filter((u) => u === AM + 'create')).toHaveLength(1);
  });

  it('only this service (the Activity Manager calls as it), the app, or an unnamed caller may call bootstart', async () => {
    const t = boot();
    expect(await call(t.s, 'bootstart', {}, { sender: 'com.example.other' })).toMatchObject({ returnValue: false, errorCode: 'NOT_ALLOWED' });
    expect(await call(t.s, 'bootstart', {}, { sender: SELF })).toMatchObject({ returnValue: true });
  });
});

describe('M9: presses already handled survive a restart (DB8 record seen)', () => {
  it('a press notified, then the service restarts within 120 s: the next process does not notify it again', async () => {
    const t = boot();
    await advance(100);
    t.ring.rows = [row('9001')];
    await advance(4100);
    expect(t.shown).toEqual(["Someone's at the Kitchen"]);
    const saved = t.db.named(LOGIN_KIND, 'seen')[0].login;
    expect(saved).toEqual({ ids: [{ id: '9001', at: expect.any(Number) }] });
    // The process ends (killed, or a TV restart) and the schedule starts a new one 60 s later; Ring
    // still lists the press (it keeps a ding ~180 s).
    await advance(60000);
    const t2 = boot({ db: t.db, ring: t.ring, login: t.login });
    await bootstart(t2.s);
    await advance(8000);
    expect(t2.ring.polls.length).toBeGreaterThan(0);
    expect(t2.shown).toEqual([]);
    // A new press after the restart is notified as usual.
    t.ring.rows = [row('9001', 70000), row('9002')];
    await advance(4100);
    expect(t2.shown).toEqual(["Someone's at the Kitchen"]);
    expect(t2.db.named(LOGIN_KIND, 'seen')[0].login.ids.map((e: any) => e.id)).toEqual(['9001', '9002']);
  });

  it('the poller keeps the last 50 within 120 s, and ignores saved ids older than 120 s', async () => {
    let saved: any = null;
    const seenStore = { read: async () => saved, write: async (o: any) => { saved = JSON.parse(JSON.stringify(o)); } };
    const shown: string[] = [];
    let rows: any[] = [];
    const make = () => createPoller({
      login: { access: async () => ({ accessToken: 'A', expiresInS: 3600 }), hasLogin: async () => ({ hasLogin: true, hardwareId: 'hw' }) },
      prefs: createPrefs({ store: { read: async () => null, write: async () => {} } }),
      notify: { show: async (e: any) => { shown.push(e.dingId); return { via: 'toast' }; } },
      fetchDings: async () => ({ status: 200, body: JSON.parse(JSON.stringify(rows)) }),
      seenStore,
      log: () => {},
    });
    const p = make();
    await p.arm();
    // 60 presses in two answers (Ring lists a press for ~3 minutes, then drops it).
    rows = Array.from({ length: 30 }, (_, i) => row('m' + i));
    await advance(4000);
    rows = Array.from({ length: 30 }, (_, i) => row('m' + (30 + i)));
    await advance(4000);
    expect(shown).toHaveLength(60);
    expect(saved.ids).toHaveLength(50);
    expect(saved.ids[0].id).toBe('m10');
    expect(SEEN_KEEP_MS).toBe(120000);
    // Older than 120 s: dropped from what is saved on the next write.
    await advance(121000);
    rows = [row('n1')];
    await advance(4000);
    expect(saved.ids.map((e: any) => e.id)).toEqual(['n1']);
    // A saved id older than 120 s does not hold back a press with that id (e.g. a TV clock jump).
    saved = { ids: [{ id: 'z1', at: Date.now() - 121000 }, { id: 'z2', at: Date.now() - 1000 }] };
    shown.length = 0;
    rows = [row('z1'), row('z2')];
    const p2 = make();
    await p2.arm();
    await advance(100);
    expect(shown).toEqual(['z1']);
  });

  it('while DB8 is slow or failing, only the latest list waits (no queue of writes); ignored motion is not saved', async () => {
    const writes: any[] = [];
    let release: (() => void) | null = null;
    const seenStore = {
      read: async () => null,
      write: (o: any) => { writes.push(JSON.parse(JSON.stringify(o))); return new Promise<void>((r) => { release = r; }); },
    };
    let rows: any[] = [];
    const p = createPoller({
      login: { access: async () => ({ accessToken: 'A', expiresInS: 3600 }), hasLogin: async () => ({ hasLogin: true, hardwareId: 'hw' }) },
      prefs: createPrefs({ store: { read: async () => null, write: async () => {} } }), // motion off
      notify: { show: async () => ({ via: 'toast' }) },
      fetchDings: async () => ({ status: 200, body: JSON.parse(JSON.stringify(rows)) }),
      seenStore,
      log: () => {},
    });
    await p.arm();
    rows = [row('w1')];
    await advance(100);
    expect(writes).toHaveLength(1); // w1, and that write hangs
    for (let i = 2; i <= 6; i++) {
      rows = [row('w' + i), { ...row('mo' + i), kind: 'motion' }];
      await advance(4000);
    }
    expect(writes).toHaveLength(1); // nothing queued behind it
    release!();
    await advance(10);
    expect(writes).toHaveLength(2); // only the latest list
    expect(writes[1].ids.map((e: any) => e.id)).toEqual(['w1', 'w2', 'w3', 'w4', 'w5', 'w6']); // no motion
    release!();
    await advance(10);
    expect(writes).toHaveLength(2);
  });

  it('a saved list that cannot be read never stops polling or notifying', async () => {
    const shown: string[] = [];
    const p = createPoller({
      login: { access: async () => ({ accessToken: 'A', expiresInS: 3600 }), hasLogin: async () => ({ hasLogin: true, hardwareId: 'hw' }) },
      prefs: createPrefs({ store: { read: async () => null, write: async () => {} } }),
      notify: { show: async (e: any) => { shown.push(e.dingId); return { via: 'toast' }; } },
      fetchDings: async () => ({ status: 200, body: [row('q1')] }),
      seenStore: { read: async () => { throw Object.assign(new Error('x'), { code: 'STORE_FAILED' }); }, write: async () => { throw Object.assign(new Error('x'), { code: 'STORE_FAILED' }); } },
      log: () => {},
    });
    await p.arm();
    await advance(100);
    expect(shown).toEqual(['q1']);
    await advance(8000);
    expect(shown).toEqual(['q1']);
  });
});
