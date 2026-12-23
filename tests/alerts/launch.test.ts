// @vitest-environment jsdom
// Opening Ring from a doorbell notification: the alert's View launches the app with
// { alert: { cameraId, cameraName, kind, at } } (services/ringtv-alerts/notify.js). A doorbell press
// opens the doorbell view, motion the live view, on top of the Dashboard, on a cold launch and on a
// relaunch while the app is open. Bad or missing params open nothing. With no params, a press shown
// as a bubble (it can't be pressed), or whose notification failed, in the last 2 minutes opens that
// camera (the spec's fallback). Never a "stays" alert that was shown.
import { act, cleanup, render } from '@testing-library/preact';
import { h } from 'preact';
import type { AlertsStatus } from '../../src/alerts/alertsClient';
import { parseAlertParams, readAlertParams, recentFallback, RECENT_MS, routeFor } from '../../src/alerts/launch';
import { AlertLauncher, OPENED_KEY } from '../../src/app/AlertLauncher';
import { ScreenStack } from '../../src/ui/router';
import type { Route, Router } from '../../src/ui/router';
import { useRouter } from '../../src/ui/router';

const T0 = Date.UTC(2026, 9, 26, 20, 0, 0);
const KITCHEN = { cameraId: 41, cameraName: 'Kitchen' };

function setParams(v: unknown, sys: 'webOSSystem' | 'PalmSystem' = 'webOSSystem') {
  (window as any)[sys] = { launchParams: typeof v === 'string' ? v : JSON.stringify(v) };
}

function status(over: Partial<AlertsStatus> = {}): AlertsStatus {
  return {
    listening: true, paused: null, lastPollAt: T0, lastError: null, lastEvent: null, lastNotice: null,
    pairingNeeded: false, prefs: { enabled: true, motion: false, style: 'bubble' }, prefsUnread: false, barState: null, ...over,
  };
}

/** A press shown as a bubble `ago` ms before now. */
function bubble(ago: number, over: any = {}): AlertsStatus {
  return status({
    lastEvent: { dingId: 'd1', ...KITCHEN, kind: 'ding', at: Date.now() - ago, ...over },
    lastNotice: { dingId: 'd1', via: 'toast', fellBack: null, error: null, unanswered: false, at: Date.now() - ago + 1500 },
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  localStorage.clear();
  delete (window as any).webOSSystem;
  delete (window as any).PalmSystem;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  delete (window as any).webOSSystem;
  delete (window as any).PalmSystem;
});

describe('readAlertParams', () => {
  it('reads webOSSystem.launchParams (webOS 22+) and PalmSystem.launchParams (webOS 5), as JSON text or an object', () => {
    setParams({ alert: { ...KITCHEN, kind: 'ding', at: 5 } });
    expect(readAlertParams()).toEqual({ ...KITCHEN, kind: 'ding', at: 5 });
    delete (window as any).webOSSystem;
    setParams({ alert: { ...KITCHEN, kind: 'motion', at: 6 } }, 'PalmSystem');
    expect(readAlertParams()).toEqual({ ...KITCHEN, kind: 'motion', at: 6 });
    (window as any).PalmSystem = { launchParams: { alert: { ...KITCHEN, kind: 'ding', at: 7 } } };
    expect(readAlertParams()).toEqual({ ...KITCHEN, kind: 'ding', at: 7 });
  });

  it('missing or bad params give null', () => {
    expect(readAlertParams()).toBeNull();
    for (const bad of ['', '{}', 'not json', '{"alert":null}', '{"alert":"x"}']) {
      setParams(bad);
      expect(readAlertParams()).toBeNull();
    }
    const cases: any[] = [
      { cameraName: 'Kitchen', kind: 'ding' }, // no camera
      { cameraId: 'abc', kind: 'ding' },
      { cameraId: -3, kind: 'ding' },
      { cameraId: 1.5, kind: 'ding' },
      { cameraId: 0, kind: 'ding' },
      { cameraId: 41 }, // no kind
      { cameraId: 41, kind: 'session_initiated' },
    ];
    for (const a of cases) expect(parseAlertParams({ alert: a })).toBeNull();
    expect(parseAlertParams({ cameraId: 41, kind: 'ding' })).toBeNull(); // not under `alert`
  });

  it('fills a missing name and time, and keeps a numeric-string id', () => {
    expect(parseAlertParams({ alert: { cameraId: '41', kind: 'ding' } })).toEqual({ cameraId: 41, cameraName: '', kind: 'ding', at: 0 });
  });

  it('"invalid camera" is not special-cased (that rule is for testing only)', () => {
    const p = parseAlertParams({ alert: { cameraId: 90000, cameraName: "invalid camera", kind: 'motion', at: 1 } });
    expect(p).toEqual({ cameraId: 90000, cameraName: "invalid camera", kind: 'motion', at: 1 });
    expect(routeFor(p!)).toEqual({ name: 'live', cameraId: 90000 });
  });
});

describe('routeFor', () => {
  it('a doorbell press opens the doorbell view; motion the live view', () => {
    expect(routeFor({ ...KITCHEN, kind: 'ding' })).toEqual({ name: 'doorbell', ...KITCHEN });
    expect(routeFor({ ...KITCHEN, kind: 'motion' })).toEqual({ name: 'live', cameraId: 41 });
  });
});

describe('recentFallback (the 2-minute fallback)', () => {
  it('a press shown as a bubble up to 2 minutes ago', () => {
    expect(RECENT_MS).toBe(120000);
    expect(recentFallback(bubble(119000), Date.now())).toMatchObject({ dingId: 'd1', ...KITCHEN, kind: 'ding' });
    expect(recentFallback(bubble(121000), Date.now())).toBeNull();
  });

  it('not a press shown as an alert (View carries params; Dismiss was the answer), nor one that went to the open app', () => {
    const s = bubble(10000);
    expect(recentFallback({ ...s, lastNotice: { ...s.lastNotice!, via: 'alert' } }, Date.now())).toBeNull();
    // An alert shown after "stays" fell back from nothing: still an alert.
    expect(recentFallback({ ...s, lastNotice: { ...s.lastNotice!, via: 'alert', fellBack: null, error: null } }, Date.now())).toBeNull();
    // The last notice was for an older press: this one went to the in-app bar.
    expect(recentFallback({ ...s, lastNotice: { ...s.lastNotice!, dingId: 'd0' } }, Date.now())).toBeNull();
    // No via and no error is not a failure the user missed.
    expect(recentFallback({ ...s, lastNotice: { ...s.lastNotice!, via: null, error: null } }, Date.now())).toBeNull();
    expect(recentFallback({ ...s, lastNotice: null }, Date.now())).toBeNull();
    expect(recentFallback(status(), Date.now())).toBeNull();
    expect(recentFallback(null, Date.now())).toBeNull();
  });

  it('a press whose notification failed: the user saw nothing, so it counts (up to 2 minutes)', () => {
    const s = bubble(10000);
    const failed = { ...s, lastNotice: { ...s.lastNotice!, via: null, error: 'TOAST_REFUSED' } };
    expect(recentFallback(failed, Date.now())).toMatchObject({ dingId: 'd1', ...KITCHEN, kind: 'ding' });
    const late = bubble(RECENT_MS + 1000);
    expect(recentFallback({ ...late, lastNotice: { ...late.lastNotice!, via: null, error: 'TOAST_REFUSED' } }, Date.now())).toBeNull();
  });

  it('a press not notified because the settings could not be read (error PREFS_UNREAD) counts', () => {
    const s = bubble(10000);
    expect(recentFallback({ ...s, lastNotice: { ...s.lastNotice!, via: null, error: 'PREFS_UNREAD' } }, Date.now())).toMatchObject({ dingId: 'd1' });
  });

  it('final review I2: a doorbell bar nobody answered with "Quick bubble" counts like a bubble (up to 2 minutes)', () => {
    const s = bubble(40000);
    const bar = { ...s, lastNotice: { ...s.lastNotice!, via: 'bar' as const, unanswered: true } };
    expect(recentFallback(bar, Date.now())).toMatchObject({ dingId: 'd1', ...KITCHEN, kind: 'ding' });
    const late = bubble(121000);
    expect(recentFallback({ ...late, lastNotice: { ...late.lastNotice!, via: 'bar', unanswered: true } }, Date.now())).toBeNull();
    // A bar that was answered (Watch, Back) or is still up: nothing.
    expect(recentFallback({ ...s, lastNotice: { ...s.lastNotice!, via: 'bar', unanswered: false } }, Date.now())).toBeNull();
    // "Stays": the stays alert that followed the bar carries View.
    expect(recentFallback({ ...s, lastNotice: { ...s.lastNotice!, via: 'alert', unanswered: false } }, Date.now())).toBeNull();
    // ...but if that alert could only be a bubble, the bubble rule applies.
    expect(recentFallback({ ...s, lastNotice: { ...s.lastNotice!, via: 'toast', unanswered: false } }, Date.now())).toMatchObject({ dingId: 'd1' });
  });

  it('final review I4: a press while the TV was in standby (SCREEN_OFF) is never opened at power-on', () => {
    const s = bubble(30000);
    expect(recentFallback({ ...s, lastNotice: { ...s.lastNotice!, via: null, error: 'SCREEN_OFF' } }, Date.now())).toBeNull();
  });

  it('motion shown as a bubble opens that camera too', () => {
    expect(recentFallback(bubble(5000, { kind: 'motion' }), Date.now())).toMatchObject({ kind: 'motion', cameraId: 41 });
  });
});

/** A screen stack with stand-in screens, and the launcher. */
function mount(opts: { status?: () => Promise<AlertsStatus>; initial?: Route } = {}) {
  let router: Router | null = null;
  const statusFn = vi.fn(opts.status || (async () => status()));
  function Grab() {
    router = useRouter();
    return null;
  }
  const r = render(
    h(ScreenStack, {
      initial: opts.initial || { name: 'dashboard' },
      render: (route: Route) => h('div', { class: 'stand-in' }, route.name),
      children: [h(Grab, {}), h(AlertLauncher, { status: statusFn })],
    }),
  );
  const routes = () => Array.from(r.container.querySelectorAll('.screen')).map((e) => e.getAttribute('data-route'));
  return { r, routes, router: () => router!, statusFn };
}

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(10); });
const relaunch = (detail?: unknown) => act(() => { document.dispatchEvent(new CustomEvent('webOSRelaunch', { detail })); });

describe('AlertLauncher: launch params', () => {
  it('a cold launch with a doorbell press opens its doorbell view on top of the Dashboard', async () => {
    setParams({ alert: { ...KITCHEN, kind: 'ding', at: T0 - 3000 } });
    const t = mount();
    await settle();
    expect(t.routes()).toEqual(['dashboard', 'doorbell']);
    expect(t.r.container.textContent).toContain('doorbell');
  });

  it('a cold launch with motion opens that camera\'s live view', async () => {
    setParams({ alert: { ...KITCHEN, kind: 'motion', at: T0 - 3000 } });
    const t = mount();
    await settle();
    expect(t.routes()).toEqual(['dashboard', 'live']);
  });

  it('a relaunch while the app is open (params in the event, or in launchParams) opens it, over whatever was open', async () => {
    const t = mount();
    await settle();
    expect(t.routes()).toEqual(['dashboard']);
    act(() => { t.router().push({ name: 'settings' }); });
    await settle();
    // webOS hands the new params to the relaunch.
    relaunch({ alert: { ...KITCHEN, kind: 'ding', at: T0 } });
    await settle();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); }); // settings' exit
    expect(t.routes()).toEqual(['dashboard', 'doorbell']);
    // A second press (motion, another time), this time only in launchParams.
    setParams({ alert: { cameraId: 42, cameraName: 'Garden', kind: 'motion', at: T0 + 5000 } });
    relaunch();
    await settle();
    expect(t.routes()).toEqual(['dashboard', 'live']);
  });

  it('the camera already on screen full size: nothing changes', async () => {
    const t = mount({ initial: { name: 'dashboard' } });
    await settle();
    act(() => { t.router().push({ name: 'live', cameraId: 41 }); });
    relaunch({ alert: { ...KITCHEN, kind: 'ding', at: T0 } });
    await settle();
    expect(t.routes()).toEqual(['dashboard', 'live']);
  });

  it('bad or missing params open nothing', async () => {
    setParams({ alert: { cameraId: 'x', kind: 'ding' } });
    const t = mount();
    await settle();
    relaunch({ alert: { cameraId: 41, kind: 'chime' } });
    await settle();
    delete (window as any).webOSSystem;
    relaunch();
    await settle();
    expect(t.routes()).toEqual(['dashboard']);
  });

  it('the same params are opened once: a later relaunch with stale launchParams, or a reload, opens nothing', async () => {
    setParams({ alert: { ...KITCHEN, kind: 'ding', at: T0 - 3000 } });
    const a = mount();
    await settle();
    expect(a.routes()).toEqual(['dashboard', 'doorbell']);
    act(() => { a.router().pop(); });
    relaunch(); // opened from the launcher: launchParams still name the old press
    await settle();
    expect(a.routes()).toEqual(['dashboard']);
    cleanup();
    const b = mount(); // the page reloaded
    await settle();
    expect(b.routes()).toEqual(['dashboard']);
    expect(localStorage.getItem(OPENED_KEY)).toContain('p:ding:41:');
  });
});

describe('AlertLauncher: the 2-minute fallback (a bubble can\'t be pressed)', () => {
  it('opening Ring within 2 minutes of a bubble opens that doorbell first, once', async () => {
    const t = mount({ status: async () => bubble(60000) });
    await settle();
    expect(t.routes()).toEqual(['dashboard', 'doorbell']);
    act(() => { t.router().pop(); });
    relaunch();
    await settle();
    expect(t.routes()).toEqual(['dashboard']);
  });

  it('later than 2 minutes, or a press shown as an alert, opens nothing', async () => {
    const late = mount({ status: async () => bubble(RECENT_MS + 1000) });
    await settle();
    expect(late.routes()).toEqual(['dashboard']);
    cleanup();
    const s = bubble(10000);
    const alert = mount({ status: async () => ({ ...s, lastNotice: { ...s.lastNotice!, via: 'alert' as const } }) });
    await settle();
    expect(alert.routes()).toEqual(['dashboard']);
  });

  it('opening Ring within 2 minutes of a press whose notification failed, or was not sent (settings unread), opens it', async () => {
    for (const error of ['TOAST_REFUSED', 'PREFS_UNREAD']) {
      localStorage.clear();
      const s = bubble(30000);
      const t = mount({ status: async () => ({ ...s, lastNotice: { ...s.lastNotice!, via: null, fellBack: null, error } }) });
      await settle();
      expect({ error, routes: t.routes() }).toEqual({ error, routes: ['dashboard', 'doorbell'] });
      cleanup();
    }
  });

  it('a "stays" alert that was shown never opens by itself', async () => {
    const s = bubble(10000);
    const t = mount({ status: async () => ({ ...s, lastNotice: { ...s.lastNotice!, via: 'alert' as const, fellBack: null, error: null } }) });
    await settle();
    expect(t.routes()).toEqual(['dashboard']);
  });

  it('a relaunch within 2 minutes of a bubble opens it', async () => {
    let st = status();
    const t = mount({ status: async () => st });
    await settle();
    expect(t.routes()).toEqual(['dashboard']);
    st = bubble(20000, { kind: 'motion' });
    relaunch();
    await settle();
    expect(t.routes()).toEqual(['dashboard', 'live']);
  });

  it('params win: a View launch never also opens the fallback', async () => {
    setParams({ alert: { cameraId: 42, cameraName: 'Garden', kind: 'ding', at: T0 } });
    const t = mount({ status: async () => bubble(10000) });
    await settle();
    expect(t.statusFn).not.toHaveBeenCalled();
    expect(t.routes()).toEqual(['dashboard', 'doorbell']);
  });

  it('the screen moved on before the service answered: nothing opens; an unreachable service opens nothing', async () => {
    let answer: (s: AlertsStatus) => void = () => {};
    const t = mount({ status: () => new Promise((r) => { answer = r; }) });
    act(() => { t.router().push({ name: 'settings' }); });
    await act(async () => { answer(bubble(10000)); await vi.advanceTimersByTimeAsync(10); });
    expect(t.routes().filter((x) => x !== 'dashboard')).toEqual(['settings']);
    cleanup();
    const down = mount({ status: async () => { throw new Error('NO_LUNA'); } });
    await settle();
    expect(down.routes()).toEqual(['dashboard']);
  });
});

describe('inside the app', () => {
  it('a logged-in start with View\'s params lands on the doorbell view over the Dashboard; the Login screen never opens one', async () => {
    vi.useRealTimers();
    const { App } = await import('../../src/app/App');
    const { accept } = await import('../../src/legal/acceptance');
    accept();
    const client: any = {
      reset: vi.fn(),
      refreshAccess: vi.fn(async () => 'access'),
      registerSession: vi.fn(async () => {}),
      request: vi.fn(async (url: string) => {
        if (url.indexOf('snapshots') >= 0) return new Blob(['x']);
        if (url.indexOf('ring_devices') >= 0) return { doorbots: [{ id: 41, description: 'Kitchen', kind: 'lpd_v2', location_id: 'L1' }] };
        if (url.indexOf('locations') >= 0) return { user_locations: [{ location_id: 'L1', name: 'Home' }] };
        return [];
      }),
      onLoggedOut: vi.fn(() => () => {}),
    };
    const poller = { start: vi.fn(), stop: vi.fn(), onDoorbell: vi.fn(() => () => {}) };
    const alerts: any = { status: vi.fn(async () => status()), setPrefs: vi.fn(), pair: vi.fn(), setVisible: vi.fn(), watch: vi.fn() };
    setParams({ alert: { ...KITCHEN, kind: 'motion', at: Date.now() } });
    const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    const loggedOut = render(h(App, { client, tokens: { getRefreshToken: () => null } as any, dingPoller: poller, alerts }));
    await flush();
    expect(Array.from(loggedOut.container.querySelectorAll('.screen')).map((e) => e.getAttribute('data-route'))).toEqual(['login']);
    cleanup();
    localStorage.removeItem(OPENED_KEY);
    const r = render(h(App, { client, tokens: { getRefreshToken: () => 'rt' } as any, dingPoller: poller, alerts }));
    await flush();
    await flush();
    expect(Array.from(r.container.querySelectorAll('.screen')).map((e) => e.getAttribute('data-route'))).toEqual(['dashboard', 'live']);
  });
});
