// The TV's one dings/active poller (services/ringtv-alerts/poller.js), with fake time and a fake
// Ring: one notification per press, the page-or-notification rule across Home, motion limits,
// outages, back-off, Log out, and enabled: false. Then the same through the service's Luna methods.
import { testCredential } from '../fakes/credentials.mjs';
import { DbService, FakeService, fakeDb8, requireAlerts } from './fakes';

const { createPoller, REMEMBER } = requireAlerts('poller.js');
const { createPrefs } = requireAlerts('prefs.js');
const service = requireAlerts('service.js');
const { LOGIN_KIND } = requireAlerts('store.js');

const T0 = Date.UTC(2026, 9, 25, 20, 0, 0);

function memStore(init: any = null) {
  let v = init;
  return {
    read: async () => (v ? JSON.parse(JSON.stringify(v)) : null),
    write: async (o: any) => { v = JSON.parse(JSON.stringify(o)); },
    remove: async () => { v = null; },
    get value() { return v; },
  };
}

/** A dings/active row as Ring sends it. `ago`: ms since Ring created it. */
function row(id: string, over: any = {}, ago = 1000) {
  return { id_str: id, id: Number(id.replace(/\D/g, '')) || 1, kind: 'ding', doorbot_id: 7, doorbot_description: 'Front Door', created_at: new Date(Date.now() - ago).toISOString(), ...over };
}

function setup(opts: { prefs?: any } = {}) {
  const ring: { rows: any[]; status: number | (() => number); polls: number[]; tokens: string[] } = { rows: [], status: 200, polls: [], tokens: [] };
  let n = 0;
  const login = {
    access: vi.fn(async (_force?: boolean, _rejected?: string) => ({ accessToken: 'ACCESS-' + ++n, expiresInS: 3600 })),
    hasLogin: vi.fn(async () => ({ hasLogin: true, hardwareId: 'hw-1' })),
  };
  const fetchDings = vi.fn(async (token: string, hw: string) => {
    expect(hw).toBe('hw-1');
    ring.polls.push(Date.now());
    ring.tokens.push(token);
    const status = typeof ring.status === 'function' ? ring.status() : ring.status;
    return { status, body: status === 200 ? JSON.parse(JSON.stringify(ring.rows)) : { error: 'x' } };
  });
  const shown: Array<{ event: any; style: string }> = [];
  const notify = { show: vi.fn(async (event: any, style: string) => { shown.push({ event, style }); return { via: style === 'bubble' ? 'toast' : 'alert' }; }) };
  const prefsStore = memStore(opts.prefs || null);
  const prefs = createPrefs({ store: prefsStore });
  let holds = 0;
  const hold = async () => { holds++; return () => { holds--; }; };
  const poller = createPoller({ login, prefs, notify, fetchDings, hold, log: () => {} });
  const page: any[] = [];
  // Each settles the first poll it starts.
  const open = async (visible: boolean, token = 'page-1') => { await poller.addWatcher(token, (r: any) => page.push(r.event), visible); await advance(0); };
  const close = async (token = 'page-1') => { await poller.removeWatcher(token); await advance(0); };
  return { ring, login, fetchDings, notify, shown, prefs, prefsStore, poller, page, open, close, holds: () => holds };
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

const call = (svc: any, m: string, p: any = {}, x: any = {}) => settle<any>(svc.call(m, p, x));

/** A promise that needs zero-delay timers (the fake DB8 answers a turn later) under fake time. */
async function settle<T>(p: Promise<T>): Promise<T> {
  let done = false;
  p.then(() => { done = true; }, () => { done = true; });
  // 1 ms a step: a zero-delay timer set during a fake tick is due 1 ms later.
  for (let i = 0; i < 100 && !done; i++) await vi.advanceTimersByTimeAsync(1);
  return p;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('one notification per press (page hidden or closed)', () => {
  it('a press gives one notification, in the chosen style, with the event the page would get', async () => {
    const t = setup();
    await t.open(true);
    await t.poller.setVisible(false); // Home: Ring in the background
    await advance(4000);
    const pressedAt = Date.now() - 1000;
    t.ring.rows = [row('101')];
    await advance(4000);
    expect(t.shown).toHaveLength(1);
    expect(t.shown[0]).toEqual({ style: 'stay', event: { dingId: '101', cameraId: 7, cameraName: 'Front Door', kind: 'ding', at: pressedAt } });
    expect(t.page).toEqual([]);
  });

  it('the same id_str over 10 polls gives one', async () => {
    const t = setup();
    await t.open(true);
    await t.close(); // Ring closed
    t.ring.rows = [row('202')];
    await advance(10 * 4000);
    expect(t.ring.polls.length).toBeGreaterThanOrEqual(10);
    expect(t.shown).toHaveLength(1);
  });

  it('kinds other than ding and motion (session_initiated: a live view started somewhere) are ignored', async () => {
    const t = setup({ prefs: { enabled: true, motion: true, style: 'stay' } });
    await t.open(true);
    t.ring.rows = [row('301', { kind: 'session_initiated' }), row('302', { kind: 'on_demand' })];
    await advance(4000);
    expect(t.page).toEqual([]);
    await t.close();
    t.ring.rows = [row('303', { kind: 'session_initiated' })];
    await advance(8000);
    expect(t.shown).toEqual([]);
  });

  it('motion is ignored unless prefs.motion', async () => {
    const t = setup();
    await t.open(false);
    t.ring.rows = [row('401', { kind: 'motion', doorbot_id: 9, doorbot_description: 'Kitchen' })];
    await advance(8000);
    expect(t.shown).toEqual([]);
    const u = setup({ prefs: { enabled: true, motion: true, style: 'bubble' } });
    await u.open(false);
    u.ring.rows = [row('402', { kind: 'motion', doorbot_id: 9, doorbot_description: 'Kitchen' })];
    await advance(4000);
    expect(u.shown).toHaveLength(1);
    expect(u.shown[0]).toMatchObject({ style: 'bubble', event: { dingId: '402', cameraId: 9, cameraName: 'Kitchen', kind: 'motion' } });
  });

  it('with motion on, a camera gets at most one motion notification per 60 s (others and dings are not held back)', async () => {
    const t = setup({ prefs: { enabled: true, motion: true, style: 'stay' } });
    await t.open(false);
    const m = (id: string, cam = 9) => row(id, { kind: 'motion', doorbot_id: cam, doorbot_description: 'Cam ' + cam });
    t.ring.rows = [m('501')];
    await advance(4000);
    t.ring.rows = [m('501'), m('502'), m('503', 10), row('504', { doorbot_id: 9 })];
    await advance(4000);
    t.ring.rows = [m('505')];
    await advance(40000); // 48 s after the first
    t.ring.rows = [m('506')]; // seen at 52 s: still within the minute, so dropped for good
    await advance(12000);
    expect(t.shown.map((s) => s.event.dingId)).toEqual(['501', '503', '504']);
    t.ring.rows = [m('507')];
    await advance(4000); // seen at 64 s: past the minute
    expect(t.shown.map((s) => s.event.dingId)).toEqual(['501', '503', '504', '507']);
  });

  it('remembers the last 50 id_str, as src/ring/dings.ts', () => {
    expect(REMEMBER).toBe(50);
  });
});

describe('page or notification, never both, across Home (Review Focus 4)', () => {
  it('visible, then a ding, then hidden within the same press: one page event and no notification', async () => {
    const t = setup();
    await t.open(true);
    t.ring.rows = [row('601')];
    await advance(4000);
    expect(t.page.map((e) => e.dingId)).toEqual(['601']);
    await t.poller.setVisible(false); // Home while it rings
    await advance(4000 * 5); // Ring keeps listing it
    await t.close(); // and the app is closed
    await advance(4000 * 5);
    expect(t.shown).toEqual([]);
    expect(t.page).toHaveLength(1);
  });

  it('hidden, then a ding, then visible: one notification, and no page bar for that dingId', async () => {
    const t = setup();
    await t.open(false);
    t.ring.rows = [row('701')];
    await advance(4000);
    expect(t.shown).toHaveLength(1);
    await t.poller.setVisible(true);
    await advance(4000 * 5);
    expect(t.page).toEqual([]);
    // A fresh page (Ring reopened from the alert) does not get it either.
    await t.close();
    await t.open(true, 'page-2');
    await advance(4000 * 3);
    expect(t.page).toEqual([]);
    expect(t.shown).toHaveLength(1);
  });

  it('the page event has the event shape { dingId, cameraId, cameraName, kind, at }', async () => {
    const t = setup();
    await t.open(true);
    t.ring.rows = [row('801', { doorbot_id: 42, doorbot_description: 'Porch' }, 3000)];
    await advance(4000);
    expect(t.page).toEqual([{ dingId: '801', cameraId: 42, cameraName: 'Porch', kind: 'ding', at: T0 - 3000 }]);
  });
});

describe('outages and stale presses (Review Focus 5)', () => {
  it('after a 10-minute outage, dings already notified are not repeated, and one created more than 120 s ago is not notified', async () => {
    const t = setup();
    await t.open(false);
    t.ring.rows = [row('901')];
    await advance(4000);
    expect(t.shown).toHaveLength(1);
    t.ring.status = 503;
    await advance(10 * 60 * 1000);
    expect(t.shown).toHaveLength(1);
    // Back: Ring lists the notified one again, one 130 s old, and one fresh.
    t.ring.status = 200;
    t.ring.rows = [row('901'), row('902', {}, 130000), row('903', {}, 2000)];
    await advance(16000);
    expect(t.shown.map((s) => s.event.dingId)).toEqual(['901', '903']);
  });

  it('the age is by Ring\'s own clock (`now`) when it sends one, so a TV clock that is off changes nothing', async () => {
    const t = setup();
    await t.open(false);
    const ringNow = (Date.now() + 10 * 60 * 1000) / 1000; // the TV is 10 minutes slow
    t.ring.rows = [
      { ...row('1001'), created_at: new Date(ringNow * 1000 - 5000).toISOString(), now: ringNow },
      { ...row('1002'), created_at: new Date(ringNow * 1000 - 125000).toISOString(), now: ringNow },
    ];
    await advance(4000);
    expect(t.shown.map((s) => s.event.dingId)).toEqual(['1001']);
    // `at` is on the TV's clock: when it was pressed, 5 s before it was seen.
    expect(t.shown[0].event.at).toBe(Date.now() - 5000);
  });
});

describe('back-off', () => {
  it('429 backs off: no poll for at least 60 s', async () => {
    const t = setup();
    await t.open(true);
    expect(t.ring.polls).toHaveLength(1);
    t.ring.status = 429;
    await advance(4000);
    const at = t.ring.polls.length;
    await advance(59999);
    expect(t.ring.polls).toHaveLength(at);
    t.ring.status = 200;
    await advance(1);
    expect(t.ring.polls).toHaveLength(at + 1);
    expect(t.poller.status()).toMatchObject({ listening: true, lastError: null });
  });

  it('a Ring rate limit on the refresh (RATE_LIMITED) backs off 60 s too', async () => {
    const t = setup();
    t.login.access.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'RATE_LIMITED' }));
    await t.open(true);
    expect(t.ring.polls).toHaveLength(0);
    await advance(59999);
    expect(t.ring.polls).toHaveLength(0);
    await advance(1);
    expect(t.ring.polls).toHaveLength(1);
  });

  it('an error backs off: no poll for at least 15 s; the status says what failed', async () => {
    const t = setup();
    await t.open(true);
    t.ring.status = 500;
    await advance(4000);
    const at = t.ring.polls.length;
    expect(t.poller.status()).toMatchObject({ listening: true, lastError: 'HTTP_500' });
    await advance(14999);
    expect(t.ring.polls).toHaveLength(at);
    await advance(1);
    expect(t.ring.polls).toHaveLength(at + 1);
    t.login.access.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'NETWORK' }));
    t.ring.status = 200;
    await advance(15000);
    const at2 = t.ring.polls.length;
    await advance(14999);
    expect(t.ring.polls).toHaveLength(at2);
    await advance(1);
    expect(t.ring.polls).toHaveLength(at2 + 1);
  });

  it('a 401 asks the login for a fresh token, naming the refused one; a forced one refused too waits 15 s', async () => {
    const t = setup();
    await t.open(true);
    t.ring.status = 401;
    await advance(4000); // ACCESS-2 refused
    expect(t.ring.tokens).toEqual(['ACCESS-1', 'ACCESS-2']);
    await advance(4000); // the next poll asks for a fresh one, naming ACCESS-2; ACCESS-3 is refused too
    expect(t.login.access).toHaveBeenLastCalledWith(true, 'ACCESS-2');
    expect(t.ring.tokens).toEqual(['ACCESS-1', 'ACCESS-2', 'ACCESS-3']);
    const at = t.ring.polls.length;
    await advance(14999);
    expect(t.ring.polls).toHaveLength(at);
    t.ring.status = 200;
    await advance(1);
    expect(t.ring.polls).toHaveLength(at + 1);
  });

  it('polls every 4000 ms', async () => {
    const t = setup();
    await t.open(true);
    await advance(40000);
    const gaps = t.ring.polls.slice(1).map((p, i) => p - t.ring.polls[i]);
    expect(gaps.every((g) => g === 4000)).toBe(true);
  });
});

describe('Log out, and Ring refusing the login', () => {
  it('LOGGED_OUT stops polling and status.listening is false', async () => {
    const t = setup();
    await t.open(false);
    await advance(8000);
    expect(t.poller.status().listening).toBe(true);
    t.login.access.mockRejectedValue(Object.assign(new Error('x'), { code: 'LOGGED_OUT' }));
    await advance(4000);
    const at = t.ring.polls.length;
    const calls = t.login.access.mock.calls.length;
    await t.poller.setVisible(true); // even the page coming back does not start it again
    await t.poller.update();
    await advance(10 * 60 * 1000);
    expect(t.ring.polls).toHaveLength(at);
    expect(t.login.access.mock.calls.length).toBe(calls); // no refresh loop
    expect(t.poller.status()).toMatchObject({ listening: false, lastError: 'LOGGED_OUT' });
    expect(t.holds()).toBe(0); // the service is let go
    // A new login (adopted) polls again.
    t.login.access.mockImplementation(async () => ({ accessToken: 'NEW', expiresInS: 3600 }));
    await t.poller.loginBack();
    await advance(0);
    expect(t.poller.status().listening).toBe(true);
    expect(t.ring.polls).toHaveLength(at + 1);
  });

  it('the login forgotten (logout) stops it at once', async () => {
    const t = setup();
    await t.open(false);
    await advance(4000);
    t.poller.loginGone('logout');
    const at = t.ring.polls.length;
    await advance(60000);
    expect(t.ring.polls).toHaveLength(at);
    expect(t.poller.status().listening).toBe(false);
  });
});

describe('enabled: false', () => {
  it('no notifications and no background polling; the visible page is still fed by the one poller', async () => {
    const t = setup({ prefs: { enabled: false, motion: false, style: 'stay' } });
    await t.open(true);
    t.ring.rows = [row('1101')];
    await advance(4000);
    expect(t.page.map((e) => e.dingId)).toEqual(['1101']); // the in-app bar (and Doorbell lights)
    await t.poller.setVisible(false);
    const at = t.ring.polls.length;
    t.ring.rows = [row('1102')];
    await advance(60000);
    expect(t.ring.polls).toHaveLength(at); // no background polling
    expect(t.poller.status().listening).toBe(false);
    expect(t.holds()).toBe(0);
    await t.close();
    await advance(60000);
    expect(t.ring.polls).toHaveLength(at);
    expect(t.shown).toEqual([]);
  });

  it('switched off while hidden: polling stops; switched on again: it resumes', async () => {
    const t = setup();
    await t.open(false);
    await advance(4000);
    await t.prefs.set({ enabled: false });
    await t.poller.update();
    const at = t.ring.polls.length;
    await advance(30000);
    expect(t.ring.polls).toHaveLength(at);
    await t.prefs.set({ enabled: true });
    await t.poller.update();
    await advance(0);
    expect(t.ring.polls).toHaveLength(at + 1);
  });
});

describe('when it polls at all', () => {
  it('nothing polls until a page has watched (or Task 5 arms it); then it holds the service up while it polls', async () => {
    const t = setup();
    await t.poller.update();
    await advance(60000);
    expect(t.ring.polls).toEqual([]);
    expect(t.holds()).toBe(0);
    await t.poller.arm();
    await advance(0);
    expect(t.ring.polls).toHaveLength(1);
    expect(t.holds()).toBe(1);
  });
});

describe('final review M6: Ring refusing fresh tokens on dings/active', () => {
  it('two fresh tokens refused in a row: a 15-minute wait (not listening, the reason given), the login kept, at most one fresh token per wait', async () => {
    const t = setup();
    await t.open(false);
    await advance(4000);
    expect(t.poller.status()).toMatchObject({ listening: true, paused: null });
    t.ring.status = 401;
    await advance(4000); // ACCESS-3 refused (a normal one)
    await advance(4000); // fresh ACCESS-4 refused: 15 s
    await advance(15000); // fresh ACCESS-5 refused: the second in a row
    expect(t.ring.tokens.slice(-3)).toEqual(['ACCESS-3', 'ACCESS-4', 'ACCESS-5']);
    expect(t.poller.status()).toMatchObject({ listening: false, paused: 'RING_REFUSED', lastError: 'HTTP_401' });
    const at = t.ring.polls.length;
    const refreshes = t.login.access.mock.calls.filter((c: any[]) => c[0] === true).length;
    await advance(15 * 60 * 1000 - 1);
    expect(t.ring.polls).toHaveLength(at); // nothing for 15 minutes: no rotation every 15 s
    await advance(1);
    expect(t.ring.polls).toHaveLength(at + 1);
    // Still refused: one fresh token, then another 15 minutes.
    expect(t.login.access.mock.calls.filter((c: any[]) => c[0] === true).length).toBe(refreshes + 1);
    await advance(15 * 60 * 1000 - 1);
    expect(t.ring.polls).toHaveLength(at + 1);
    // Over an hour: about four fresh tokens, not 240.
    await advance(45 * 60 * 1000);
    expect(t.login.access.mock.calls.filter((c: any[]) => c[0] === true).length).toBeLessThanOrEqual(refreshes + 5);
    // The login was never let go (no stop); a good answer ends the wait.
    t.ring.status = 200;
    await advance(15 * 60 * 1000);
    expect(t.poller.status()).toMatchObject({ listening: true, paused: null, lastError: null });
    await advance(4000);
    expect(t.ring.polls.length).toBeGreaterThan(at + 6);
  });
});

describe('final review I2 and I4: what the press became', () => {
  function withNotify(show: (event: any, style: string, later: (r: any) => void) => Promise<any>, prefs?: any) {
    const t = setup(prefs ? { prefs } : {});
    t.notify.show.mockImplementation(show as any);
    return t;
  }

  it('a bar nobody answered: lastNotice follows (a stays alert after it, or `unanswered` with Quick bubble)', async () => {
    let later: (r: any) => void = () => {};
    const t = withNotify(async (_e, _s, l) => { later = l; return { via: 'bar', id: null }; });
    await t.open(false);
    t.ring.rows = [row('901')];
    await advance(4000);
    expect(t.poller.status().lastNotice).toEqual({ dingId: '901', via: 'bar', fellBack: null, error: null, unanswered: false, at: expect.any(Number) });
    later({ via: 'alert', id: 'a1', afterBar: 'timeout' });
    expect(t.poller.status().lastNotice).toMatchObject({ dingId: '901', via: 'alert', unanswered: false });
    later({ via: 'bar', id: null, unanswered: true });
    expect(t.poller.status().lastNotice).toMatchObject({ dingId: '901', via: 'bar', unanswered: true });
    // A newer press has its own notice: a late word about an older one changes nothing.
    t.ring.rows = [row('902')];
    const first = later;
    await advance(4000);
    first({ via: 'alert', id: 'a9', afterBar: 'timeout' });
    expect(t.poller.status().lastNotice).toMatchObject({ dingId: '902', via: 'bar', unanswered: false });
  });

  it('the screen off (standby): the press is remembered, not shown, and not shown later either', async () => {
    let on = false;
    const t = withNotify(async (e) => {
      if (!on) throw Object.assign(new Error('x'), { code: 'SCREEN_OFF' });
      return { via: 'alert', id: e.dingId };
    });
    await t.open(false);
    t.ring.rows = [row('951')];
    await advance(4000);
    expect(t.poller.status().lastNotice).toMatchObject({ dingId: '951', via: null, error: 'SCREEN_OFF' });
    expect(t.poller.status().listening).toBe(true); // it keeps polling through standby
    on = true; // switched on: the same press is still in dings/active
    const calls = t.notify.show.mock.calls.length;
    await advance(8000);
    expect(t.notify.show.mock.calls.length).toBe(calls);
  });
});

describe('final review M10: simulate', () => {
  it('at most 10 simulated presses wait for the next poll', () => {
    const t = setup();
    for (let i = 0; i < 10; i++) expect(t.poller.inject([row('s' + i)])).toBe(1);
    expect(t.poller.inject([row('s10')])).toBe(0);
  });
});

/** The service end to end: Luna methods, a fake DB8, a fake Ring, a fake SSAP-less notifier. */
describe('through the service', () => {
  function svc(more: any = {}) {
    const db = fakeDb8();
    DbService.db = db;
    const ring = { rows: [] as any[], polls: 0 };
    const shown: any[] = [];
    const login = {
      access: async () => ({ accessToken: 'ACCESS', expiresInS: 3600 }),
      hasLogin: async () => ({ hasLogin: true, hardwareId: 'hw-1' }),
      adopt: async () => ({ adopted: true }),
      logout: vi.fn(async () => {}),
      onForgotten: () => () => {},
    };
    const s = service.start(DbService, {
      login,
      log: () => {},
      fetchDings: async () => { ring.polls++; return { status: 200, body: ring.rows }; },
      ssapConnect: () => Promise.reject(Object.assign(new Error('x'), { code: 'SSAP_UNAVAILABLE' })),
      notifyCall: async (uri: string, params: any) => { shown.push({ uri, params }); return { returnValue: true, toastId: 't' }; },
      ...more,
    });
    return { s, db, ring, shown, login };
  }
  afterEach(() => { DbService.db = null; });

  it('defaults, setPrefs persisted in DB8 (record prefs), status shape, and BAD_PREFS', async () => {
    const { s, db } = svc({ background: false }); // nothing armed at start: the bare defaults
    expect(await call(s, 'status')).toEqual({
      returnValue: true, listening: false, paused: null, lastPollAt: null, lastError: null, lastEvent: null, lastNotice: null,
      pairingNeeded: true, prefs: { enabled: true, motion: false, style: 'stay' }, prefsUnread: false,
      polls: 0, maxGapMs: 0,
      lifetime: { startedAt: T0, held: false, heldSince: null, reasons: [], schedule: null, scheduleError: null, wanted: null, bootstarts: 0, lastBootstartAt: null },
      mem: { rssKb: expect.any(Number), heapUsedKb: expect.any(Number), heapTotalKb: expect.any(Number), externalKb: expect.any(Number) },
      bar: { state: 'unknown', why: null, proof: null, checkedAt: null, checkReadyMs: null, failures: 0, lastPress: null, lastEnd: null, showing: false, app: null, firmware: null },
      power: { readable: null, on: null, state: null, processing: null, error: null, at: null },
    });
    expect(await call(s, 'setPrefs', { motion: true, style: 'bubble' })).toEqual({ returnValue: true, prefs: { enabled: true, motion: true, style: 'bubble' } });
    expect(db.named(LOGIN_KIND, 'prefs')[0].login).toEqual({ enabled: true, motion: true, style: 'bubble' });
    expect(await call(s, 'setPrefs', { style: 'loud' })).toMatchObject({ returnValue: false, errorCode: 'BAD_PREFS' });
    expect(await call(s, 'setPrefs', { enabled: 'yes' })).toMatchObject({ returnValue: false, errorCode: 'BAD_PREFS' });
    // A restarted service reads them back.
    const again = service.start(DbService, { login: svc().login, log: () => {} });
    DbService.db = db;
    expect((await call(again, 'status')).prefs).toEqual({ enabled: true, motion: true, style: 'bubble' });
  });

  it('watch feeds the visible page; setVisible(false) and the page closing turn presses into notifications', async () => {
    const { s, ring, shown } = svc();
    const got: any[] = [];
    const cancel = s.subscribe('watch', { visible: true }, (r: any) => got.push(r));
    await advance(50);
    expect(got[0]).toEqual({ returnValue: true, subscribed: true });
    ring.rows = [row('1201')];
    await advance(4100);
    expect(got.slice(1)).toEqual([{ returnValue: true, event: expect.objectContaining({ dingId: '1201', kind: 'ding' }) }]);
    expect(shown).toEqual([]);
    expect(await call(s, 'setVisible', { visible: false })).toEqual({ returnValue: true });
    ring.rows = [row('1201'), row('1202')];
    await advance(4100);
    expect(shown.map((x) => x.params.message)).toEqual(["Someone's at the Front Door"]); // not paired yet: the bubble
    cancel(); // the app is closed
    ring.rows = [row('1203', { doorbot_description: 'Back Door' })];
    await advance(4100);
    expect(shown.map((x) => x.params.message)).toEqual(["Someone's at the Front Door", "Someone's at the Back Door"]);
    expect(got).toHaveLength(2);
    const st = await call(s, 'status');
    expect(st).toMatchObject({ listening: true, lastError: null, lastEvent: { dingId: '1203', cameraName: 'Back Door', kind: 'ding' } });
    expect(st.lastPollAt).toBeGreaterThan(Date.now() - 4001);
    // Not paired yet: "stay" fell back to the bubble.
    expect(st.lastNotice).toEqual({ dingId: '1203', via: 'toast', fellBack: 'PAIRING_NEEDED', error: null, unanswered: false, at: expect.any(Number) });
    expect(await call(s, 'setVisible', {})).toMatchObject({ returnValue: false, errorCode: 'BAD_VISIBLE' });
  });

  it('simulate: a fake press goes through the same path (the next dings/active answer), no Ring event needed', async () => {
    const { s, shown } = svc();
    const cancel = s.subscribe('watch', { visible: false }, () => {});
    await advance(50);
    const r = await call(s, 'simulate', { kind: 'ding', cameraId: 7, cameraName: 'Kitchen' });
    expect(r).toMatchObject({ returnValue: true, dingId: expect.stringMatching(/^sim-/) });
    await advance(4100);
    expect(shown.map((x) => x.params.message)).toEqual(["Someone's at the Kitchen"]);
    expect(await call(s, 'simulate', { cameraName: 'x' })).toMatchObject({ returnValue: false, errorCode: 'BAD_SIMULATION' });
    // At most 10 waiting for the next poll (final review M10).
    for (let i = 0; i < 10; i++) expect(await call(s, 'simulate', { cameraId: 7, cameraName: 'Kitchen' })).toMatchObject({ returnValue: true });
    expect(await call(s, 'simulate', { cameraId: 7, cameraName: 'Kitchen' })).toMatchObject({ returnValue: false, errorCode: 'SIMULATE_FULL' });
    cancel();
  });

  it('logout clears the SSAP key (DB8 record ssap) and stops the poller', async () => {
    const { s, db, ring, login } = svc();
    const cancel = s.subscribe('watch', { visible: false }, () => {});
    await advance(4100);
    await settle(DbService.db!.call('putKind', { id: LOGIN_KIND, owner: 'com.family.ringtv.alerts' }));
    await settle(DbService.db!.call('put', { objects: [{ _kind: LOGIN_KIND, name: 'ssap', login: { key: testCredential() } }] }));
    expect(await call(s, 'logout')).toEqual({ returnValue: true });
    expect(login.logout).toHaveBeenCalled();
    expect(db.named(LOGIN_KIND, 'ssap')).toEqual([]);
    const at = ring.polls;
    await advance(60000);
    expect(ring.polls).toBe(at);
    expect((await call(s, 'status')).listening).toBe(false);
    cancel();
  });

  describe('the doorbell bar over other apps (Task 8)', () => {
    function fakeBar(outcome: () => Promise<any>) {
      return {
        started: 0,
        visible: [] as boolean[],
        closes: [] as string[],
        shows: [] as any[],
        start() { this.started++; return Promise.resolve(); },
        wanted: () => true,
        show(e: any) { this.shows.push(e); return outcome(); },
        close(why: string) { this.closes.push(why); },
        setPageVisible(v: boolean) { this.visible.push(v); },
        status: () => ({ state: 'available', why: null, proof: 'check', checkedAt: 1, failures: 0, lastPress: null, showing: false }),
        failed: 0,
        failNext() { this.failed++; },
      };
    }

    it('no barEvent method any more (the TV refuses the bar app\'s Luna calls); status carries the route', async () => {
      const bar = fakeBar(() => Promise.resolve({ via: 'bar' }));
      const { s } = svc({ barRoute: bar });
      expect(s.methods.barEvent).toBeUndefined();
      expect((await call(s, 'status')).bar).toEqual({ state: 'available', why: null, proof: 'check', checkedAt: 1, failures: 0, lastPress: null, showing: false });
      expect(bar.started).toBe(1); // the check (or its cached result) at service start
    });

    it('a press with Ring closed takes the bar: no notification', async () => {
      const bar = fakeBar(() => Promise.resolve({ via: 'bar' }));
      const { s, shown } = svc({ barRoute: bar });
      const cancel = s.subscribe('watch', { visible: false }, () => {});
      await advance(50);
      await call(s, 'simulate', { kind: 'ding', cameraId: 7, cameraName: 'Kitchen' });
      await advance(4100);
      expect(bar.shows).toEqual([expect.objectContaining({ cameraId: 7, cameraName: 'Kitchen', kind: 'ding' })]);
      expect(shown).toEqual([]);
      expect((await call(s, 'status')).lastNotice).toEqual({ dingId: expect.stringMatching(/^sim-/), via: 'bar', fellBack: null, error: null, unanswered: false, at: expect.any(Number) });
      cancel();
    });

    it('a press the bar does not take gets exactly one notification, saying why', async () => {
      const bar = fakeBar(() => Promise.reject(Object.assign(new Error('x'), { code: 'BAR_NO_READY' })));
      const { s, shown } = svc({ barRoute: bar });
      const cancel = s.subscribe('watch', { visible: false }, () => {});
      await advance(50);
      await call(s, 'simulate', { kind: 'ding', cameraId: 7, cameraName: 'Kitchen' });
      await advance(4100);
      expect(shown.map((x) => x.params.message)).toEqual(["Someone's at the Kitchen"]);
      expect((await call(s, 'status')).lastNotice).toMatchObject({ via: 'toast', fellBack: 'BAR_NO_READY,PAIRING_NEEDED' });
      cancel();
    });

    it('the Ring page becoming visible closes the bar (setVisible, and a visible watch); hidden lets a waiting check run', async () => {
      const bar = fakeBar(() => Promise.resolve({ via: 'bar' }));
      const { s } = svc({ barRoute: bar });
      const cancel = s.subscribe('watch', { visible: false }, () => {});
      await advance(50);
      expect(bar.visible).toEqual([false]);
      await call(s, 'setVisible', { visible: true });
      expect(bar.visible).toEqual([false, true]);
      cancel();
      await advance(10);
      expect(bar.visible).toEqual([false, true, false]);
      const again = s.subscribe('watch', { visible: true }, () => {});
      await advance(50);
      expect(bar.visible).toEqual([false, true, false, true]);
      again();
    });

    it('simulate { barOff: true } makes that press fall back (the forced-fallback check); plain simulate does not', async () => {
      const bar = fakeBar(() => Promise.resolve({ via: 'bar' }));
      const { s } = svc({ barRoute: bar });
      await call(s, 'simulate', { kind: 'ding', cameraId: 7, cameraName: 'Kitchen' });
      expect(bar.failed).toBe(0);
      await call(s, 'simulate', { kind: 'ding', cameraId: 7, cameraName: 'Kitchen', barOff: true });
      expect(bar.failed).toBe(1);
    });

    it('Log out closes the bar', async () => {
      const bar = fakeBar(() => Promise.resolve({ via: 'bar' }));
      const { s } = svc({ barRoute: bar });
      await call(s, 'logout');
      expect(bar.closes).toContain('logout');
    });
  });

  it('watch and the alert methods refuse another app', async () => {
    const { s } = svc();
    const got: any[] = [];
    s.subscribe('watch', { visible: true }, (r: any) => got.push(r), { sender: 'com.other.app' });
    expect(got).toEqual([{ returnValue: false, errorCode: 'NOT_ALLOWED', errorText: 'not allowed' }]);
    for (const m of ['setPrefs', 'setVisible', 'status', 'pair', 'simulate']) {
      expect(await call(s, m, {}, { sender: 'com.other.app' })).toMatchObject({ returnValue: false, errorCode: 'NOT_ALLOWED' });
    }
  });
});

describe('the default service wiring (FakeService: its own DB8)', () => {
  it('Log out with no SSAP pairing saved still answers', async () => {
    const s = service.start(FakeService, { store: { read: () => null, write() {}, remove() {} }, log: () => {} });
    expect(await call(s, 'logout')).toEqual({ returnValue: true });
  });
});
