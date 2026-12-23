// Doorbell alerts settings that can't be read (Task 3 review M5): never taken as the defaults (which
// could switch back on alerts the user turned off). prefs.js reports the failure; the poller notifies
// nothing and doesn't poll in the background until a read succeeds; setPrefs meanwhile writes nothing.
import { DbService, FakeService, requireAlerts } from './fakes';

const { createPrefs } = requireAlerts('prefs.js');
const { createPoller } = requireAlerts('poller.js');
const service = requireAlerts('service.js');

const T0 = Date.UTC(2026, 9, 26, 20, 0, 0);

/** A saved-prefs store whose reads fail while `broken` (as DB8 answering an error). */
function flakyStore(init: any) {
  const st = {
    value: init as any,
    broken: true,
    reads: 0,
    writes: 0,
    read: async () => {
      st.reads++;
      if (st.broken) throw Object.assign(new Error('STORE_FAILED'), { code: 'STORE_FAILED', cause: 'DB8_-986' });
      return st.value ? JSON.parse(JSON.stringify(st.value)) : null;
    },
    write: async (o: any) => { st.writes++; st.value = JSON.parse(JSON.stringify(o)); },
    remove: async () => { st.value = null; },
  };
  return st;
}

function row(id: string, over: any = {}) {
  return { id_str: id, kind: 'ding', doorbot_id: 7, doorbot_description: 'Front Door', created_at: new Date(Date.now() - 1000).toISOString(), ...over };
}

function setup(saved: any) {
  const store = flakyStore(saved);
  const prefs = createPrefs({ store });
  const ring = { rows: [] as any[], polls: 0 };
  const shown: any[] = [];
  const poller = createPoller({
    login: { access: async () => ({ accessToken: 'A', expiresInS: 3600 }), hasLogin: async () => ({ hasLogin: true, hardwareId: 'hw' }) },
    prefs,
    notify: { show: async (event: any, style: string) => { shown.push({ event, style }); return { via: 'alert' }; } },
    fetchDings: async () => { ring.polls++; return { status: 200, body: JSON.parse(JSON.stringify(ring.rows)) }; },
    log: () => {},
  });
  const page: any[] = [];
  return { store, prefs, ring, shown, poller, page };
}

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
});
afterEach(() => { vi.useRealTimers(); });

describe('prefs.js: a failed read is reported, never the defaults', () => {
  it('get() rejects PREFS_UNREAD with the cause, keeps nothing, and reads again next time', async () => {
    const store = flakyStore({ enabled: false, motion: true, style: 'bubble' });
    const prefs = createPrefs({ store });
    await expect(prefs.get()).rejects.toMatchObject({ code: 'PREFS_UNREAD', cause: 'DB8_-986' });
    expect(prefs.current()).toBeNull();
    store.broken = false;
    expect(await prefs.get()).toEqual({ enabled: false, motion: true, style: 'bubble' });
    expect(store.reads).toBe(2);
  });

  it('set() during the failure writes nothing (no saved field is lost) and rejects PREFS_UNREAD', async () => {
    const store = flakyStore({ enabled: false, motion: true, style: 'bubble' });
    const prefs = createPrefs({ store });
    await expect(prefs.set({ style: 'stay' })).rejects.toMatchObject({ code: 'PREFS_UNREAD' });
    expect(store.writes).toBe(0);
    expect(store.value).toEqual({ enabled: false, motion: true, style: 'bubble' });
    // Once it reads, the change merges into what was saved.
    store.broken = false;
    expect(await prefs.set({ style: 'stay' })).toEqual({ enabled: false, motion: true, style: 'stay' });
    expect(store.value).toEqual({ enabled: false, motion: true, style: 'stay' });
  });

  it('nothing saved yet (a read that works and finds nothing) still gives the defaults', async () => {
    const store = flakyStore(null);
    store.broken = false;
    expect(await createPrefs({ store }).get()).toEqual({ enabled: true, motion: false, style: 'stay' });
  });
});

describe('the poller with unreadable prefs', () => {
  it('alerts the user switched off stay off: no notification, no background polling, during and after the failure', async () => {
    const t = setup({ enabled: false, motion: false, style: 'stay' });
    await t.poller.addWatcher('p', (r: any) => t.page.push(r.event), true);
    await advance(0);
    await t.poller.removeWatcher('p'); // Ring closed
    await advance(0);
    const polls = t.ring.polls;
    t.ring.rows = [row('1')];
    await advance(30000);
    expect(t.shown).toEqual([]);
    expect(t.ring.polls).toBe(polls); // the defaults (enabled) would have polled
    expect(t.poller.status().listening).toBe(false);
    t.store.broken = false; // the read works again: still off
    await advance(30000);
    expect(t.shown).toEqual([]);
    expect(t.poller.status().listening).toBe(false);
  });

  it('alerts on: nothing is notified until the read succeeds, then it polls in the background again (retried every 15 s)', async () => {
    const t = setup({ enabled: true, motion: false, style: 'bubble' });
    await t.poller.addWatcher('p', (r: any) => t.page.push(r.event), true);
    await advance(0);
    // The visible page is still fed while the prefs can't be read.
    t.ring.rows = [row('1')];
    await advance(4000);
    expect(t.page.map((e: any) => e.dingId)).toEqual(['1']);
    await t.poller.removeWatcher('p');
    await advance(0);
    t.ring.rows = [row('1'), row('2')];
    await advance(16000);
    expect(t.shown).toEqual([]);
    expect(t.poller.status().listening).toBe(false);
    t.store.broken = false;
    await advance(15000); // the retry reads them and polling resumes
    expect(t.poller.status().listening).toBe(true);
    // Press 2 (30 s ago, still under the 120 s age limit) is shown late rather than lost; 1 went to the page.
    expect(t.shown.map((x) => [x.event.dingId, x.style])).toEqual([['2', 'bubble']]);
    t.ring.rows = [row('3')];
    await advance(4000);
    expect(t.shown.map((x) => [x.event.dingId, x.style])).toEqual([['2', 'bubble'], ['3', 'bubble']]);
  });

  it('Ring closed while they are unread: a press isn’t polled in the background, so opening Ring within 2 minutes gives it to the page (its bar)', async () => {
    const t = setup({ enabled: true, motion: false, style: 'stay' });
    await t.poller.addWatcher('p', (r: any) => t.page.push(r.event), true);
    await advance(0);
    await t.poller.removeWatcher('p'); // Ring closed
    await advance(0);
    t.ring.rows = [row('7')];
    await advance(60000);
    expect(t.shown).toEqual([]);
    await t.poller.addWatcher('p2', (r: any) => t.page.push(r.event), true); // Ring opened again
    await advance(0);
    expect(t.page.map((e: any) => e.dingId)).toEqual(['7']);
  });

  it('the 15 s re-read stops when the login stops polling (logout, refused) and starts again with loginBack', async () => {
    const t = setup({ enabled: true, motion: false, style: 'stay' });
    await t.poller.arm();
    await advance(0);
    await advance(30000);
    const before = t.store.reads;
    expect(before).toBeGreaterThanOrEqual(3); // arm + two retries
    t.poller.loginGone('logout');
    await advance(60000);
    expect(t.store.reads).toBe(before);
    await t.poller.loginBack();
    await advance(15000);
    expect(t.store.reads).toBeGreaterThanOrEqual(before + 2);
  });

  it('a press answered just after the page hid, while the prefs are unread, is not notified', async () => {
    const store = flakyStore({ enabled: true, motion: false, style: 'stay' });
    const shown: any[] = [];
    let answer: (r: any) => void = () => {};
    const poller = createPoller({
      login: { access: async () => ({ accessToken: 'A', expiresInS: 3600 }), hasLogin: async () => ({ hasLogin: true, hardwareId: 'hw' }) },
      prefs: createPrefs({ store }),
      notify: { show: async (event: any) => { shown.push(event); return { via: 'alert' }; } },
      fetchDings: () => new Promise((r) => { answer = r; }),
      log: () => {},
    });
    await poller.addWatcher('p', () => {}, true);
    await advance(0); // the poll for the visible page is in flight
    await poller.setVisible(false); // Home
    answer({ status: 200, body: [row('9')] });
    await advance(0);
    expect(shown).toEqual([]);
  });
});

describe('through the service', () => {
  function svc(prefsStore: any) {
    DbService.db = null;
    return service.start(FakeService, {
      store: { read: () => null, write() {}, remove() {} },
      prefsStore,
      ssapStore: { read: async () => null, write: async () => {}, remove: async () => {} },
      login: {
        access: async () => ({ accessToken: 'A', expiresInS: 3600 }),
        hasLogin: async () => ({ hasLogin: true, hardwareId: 'hw' }),
        adopt: async () => ({}),
        logout: async () => {},
        onForgotten: () => () => {},
      },
      fetchDings: async () => ({ status: 200, body: [] }),
      log: () => {},
    });
  }
  const call = async (s: any, m: string, p: any = {}) => {
    const r = s.call(m, p, {});
    await advance(10);
    return r;
  };

  it('setPrefs answers PREFS_UNREAD and the saved record is untouched; status says prefsUnread with no prefs', async () => {
    const store = flakyStore({ enabled: false, motion: true, style: 'bubble' });
    const s = svc(store);
    expect(await call(s, 'setPrefs', { style: 'stay' })).toMatchObject({ returnValue: false, errorCode: 'PREFS_UNREAD' });
    expect(store.writes).toBe(0);
    expect(store.value).toEqual({ enabled: false, motion: true, style: 'bubble' });
    expect(await call(s, 'status')).toMatchObject({ returnValue: true, prefs: null, prefsUnread: true });
    store.broken = false;
    expect(await call(s, 'status')).toMatchObject({ prefs: { enabled: false, motion: true, style: 'bubble' }, prefsUnread: false });
    expect(await call(s, 'setPrefs', { style: 'stay' })).toEqual({ returnValue: true, prefs: { enabled: false, motion: true, style: 'stay' } });
  });
});
