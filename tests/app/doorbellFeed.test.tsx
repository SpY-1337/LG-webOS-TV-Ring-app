// @vitest-environment jsdom
// The app's doorbell presses come from the alerts service's `watch` feed (one poller per TV); the
// page's own DingPoller runs only while the service can't be reached. The service is told when the
// page is shown or hidden, which decides between the in-app bar and the TV notification.
import { render, cleanup, act } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { DoorbellWatcher } from '../../src/app/DoorbellWatcher';
import { ScreenStack } from '../../src/ui/router';
import { DoorbellFeed, RESUBSCRIBE_MS, RETRY_MS, WATCH_MS } from '../../src/alerts/doorbellFeed';
import { createAlertsClient } from '../../src/alerts/alertsClient';
import type { AlertEvent, WatchHandlers } from '../../src/alerts/alertsClient';
import type { DoorbellEvent } from '../../src/ring/dings';

let hidden = false;
Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });

/** The service's side of the feed, as the page sees it. */
function fakeApi() {
  const api = {
    subs: [] as Array<{ visible: boolean; h: WatchHandlers; cancelled: boolean }>,
    told: [] as boolean[],
    watch: vi.fn((visible: boolean, h: WatchHandlers) => {
      const s = { visible, h, cancelled: false };
      api.subs.push(s);
      return () => { s.cancelled = true; };
    }),
    setVisible: vi.fn(async (v: boolean) => { api.told.push(v); }),
    get last() { return api.subs[api.subs.length - 1]; },
  };
  return api;
}

class FakeFallback {
  running = false;
  starts = 0;
  cb: ((d: DoorbellEvent) => void) | null = null;
  start() { this.running = true; this.starts++; }
  stop() { this.running = false; }
  onDoorbell(cb: (d: DoorbellEvent) => void) { this.cb = cb; return () => { this.cb = null; }; }
  ring(dingId: string, cameraId = 7) { this.cb && this.cb({ dingId, cameraId, cameraName: 'Front Door' }); }
}

const ev = (dingId: string, over: Partial<AlertEvent> = {}): AlertEvent => ({ dingId, cameraId: 7, cameraName: 'Front Door', kind: 'ding', at: 1, ...over });

function setup() {
  const api = fakeApi();
  const fb = new FakeFallback();
  const feed = new DoorbellFeed(api, fb);
  const got: DoorbellEvent[] = [];
  feed.onDoorbell((d) => got.push(d));
  return { api, fb, feed, got };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); cleanup(); hidden = false; });

describe('DoorbellFeed: presses from the alerts service', () => {
  it('visible: subscribes with visible true; dings come through, motion does not; the page never polls', () => {
    const t = setup();
    t.feed.start();
    expect(t.api.watch).toHaveBeenCalledTimes(1);
    expect(t.api.last.visible).toBe(true);
    t.api.last.h.onReady();
    expect(t.feed.source).toBe('service');
    t.api.last.h.onEvent(ev('a1'));
    t.api.last.h.onEvent(ev('a2', { kind: 'motion' }));
    expect(t.got).toEqual([{ dingId: 'a1', cameraId: 7, cameraName: 'Front Door', kind: 'ding' }]);
    vi.advanceTimersByTime(10 * RETRY_MS);
    expect(t.fb.starts).toBe(0);
    expect(t.api.watch).toHaveBeenCalledTimes(1);
  });

  it('hidden and shown again: the service is told each time (hidden means notifications)', () => {
    const t = setup();
    t.feed.start();
    t.api.last.h.onReady();
    t.feed.stop();
    t.feed.start();
    expect(t.api.told).toEqual([false, true]);
    expect(t.api.last.cancelled).toBe(false); // the subscription stays while the app is open
  });

  it('a change while the subscription is being set up is told once it is up', () => {
    const t = setup();
    t.feed.start();
    t.feed.stop();
    t.api.last.h.onReady();
    expect(t.api.told).toEqual([false]);
  });

  it('off the TV (NO_LUNA): the page polls itself while visible, and never asks the service again', () => {
    const t = setup();
    t.feed.start();
    t.api.last.h.onEnd('NO_LUNA');
    expect(t.fb.running).toBe(true);
    expect(t.feed.source).toBe('page');
    t.fb.ring('p1');
    expect(t.got.map((d) => d.dingId)).toEqual(['p1']);
    t.feed.stop();
    expect(t.fb.running).toBe(false);
    t.feed.start();
    expect(t.fb.running).toBe(true);
    vi.advanceTimersByTime(10 * RETRY_MS);
    expect(t.api.watch).toHaveBeenCalledTimes(1);
  });

  it('no answer within WATCH_MS: the page polls meanwhile, tries the service again, and stops polling once it answers', () => {
    const t = setup();
    t.feed.start();
    vi.advanceTimersByTime(WATCH_MS - 1);
    expect(t.fb.running).toBe(false);
    vi.advanceTimersByTime(1);
    expect(t.fb.running).toBe(true);
    expect(t.api.subs[0].cancelled).toBe(true);
    vi.advanceTimersByTime(RETRY_MS);
    expect(t.api.watch).toHaveBeenCalledTimes(2);
    expect(t.fb.running).toBe(true); // still polling while it connects
    t.api.last.h.onReady();
    expect(t.fb.running).toBe(false);
    expect(t.feed.source).toBe('service');
  });

  it('the subscription dropped (the service restarted): subscribes again, the page does not poll in between', () => {
    const t = setup();
    t.feed.start();
    t.api.last.h.onReady();
    t.api.last.h.onEnd('ERROR');
    expect(t.fb.running).toBe(false);
    vi.advanceTimersByTime(RESUBSCRIBE_MS);
    expect(t.api.watch).toHaveBeenCalledTimes(2);
    t.api.last.h.onEnd('TIMEOUT'); // that fails too
    expect(t.fb.running).toBe(true);
  });

  it('a press seen by both sources (a switch-over) shows once', () => {
    const t = setup();
    t.feed.start();
    t.api.last.h.onEnd('ERROR'); // fallback
    t.fb.ring('x1');
    vi.advanceTimersByTime(RETRY_MS);
    t.api.last.h.onReady();
    t.api.last.h.onEvent(ev('x1'));
    expect(t.got.map((d) => d.dingId)).toEqual(['x1']);
  });

  it('close() ends the subscription (the service then counts the page as closed); start() subscribes again', () => {
    const t = setup();
    t.feed.start();
    t.api.last.h.onReady();
    t.feed.close();
    expect(t.api.subs[0].cancelled).toBe(true);
    t.feed.start();
    expect(t.api.watch).toHaveBeenCalledTimes(2);
  });
});

describe('alertsClient.watch', () => {
  it('subscribes with { subscribe: true, visible }, reports ready, valid events only, and the end', () => {
    const replies: Array<(r: any) => void> = [];
    const calls: any[] = [];
    const cancel = vi.fn();
    const api = createAlertsClient((method, params, onReply) => { calls.push({ method, params }); replies.push(onReply); return cancel; });
    const h = { onReady: vi.fn(), onEvent: vi.fn(), onEnd: vi.fn() };
    api.watch(true, h);
    expect(calls).toEqual([{ method: 'watch', params: { subscribe: true, visible: true } }]);
    replies[0]({ returnValue: true, subscribed: true });
    replies[0]({ returnValue: true, event: { dingId: 'd1', cameraId: 7, cameraName: 'Front Door', kind: 'ding', at: 5 } });
    replies[0]({ returnValue: true, event: { dingId: 'd2', cameraId: 'x', kind: 'ding' } });
    replies[0]({ returnValue: true, event: { dingId: 'd3', cameraId: 7, kind: 'session_initiated' } });
    replies[0]({ returnValue: false, errorCode: -1 });
    replies[0]({ returnValue: true, event: { dingId: 'd4', cameraId: 7, kind: 'ding' } });
    expect(h.onReady).toHaveBeenCalledTimes(1);
    expect(h.onEvent.mock.calls).toEqual([[{ dingId: 'd1', cameraId: 7, cameraName: 'Front Door', kind: 'ding', at: 5 }]]);
    expect(h.onEnd.mock.calls).toEqual([[-1]]);
    expect(cancel).toHaveBeenCalled();
  });

  it('setPrefs, status and setVisible shapes', async () => {
    const calls: any[] = [];
    const answers: Record<string, any> = {
      setPrefs: { returnValue: true, prefs: { enabled: false, motion: true, style: 'bubble' } },
      status: { returnValue: true, listening: true, lastPollAt: 9, lastError: null, lastEvent: { dingId: 'd', cameraId: 1, cameraName: 'K', kind: 'motion', at: 3 }, lastNotice: { dingId: 'd', via: 'toast', fellBack: null, error: null, at: 4 }, pairingNeeded: false, prefs: { enabled: true, motion: false, style: 'stay' }, prefsUnread: true },
      setVisible: { returnValue: true },
    };
    const api = createAlertsClient((method, params, onReply) => { calls.push({ method, params }); setTimeout(() => onReply(answers[method]), 0); return () => {}; });
    const p1 = api.setPrefs({ enabled: false });
    const p2 = api.status();
    const p3 = api.setVisible(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await p1).toEqual({ enabled: false, motion: true, style: 'bubble' });
    // Unreadable settings come back as null, never the defaults (Task 4 M5).
    expect(await p2).toEqual({ listening: true, paused: null, lastPollAt: 9, lastError: null, lastEvent: { dingId: 'd', cameraId: 1, cameraName: 'K', kind: 'motion', at: 3 }, lastNotice: { dingId: 'd', via: 'toast', fellBack: null, error: null, unanswered: false, at: 4 }, pairingNeeded: false, prefs: null, prefsUnread: true, barState: null });
    await p3;
    // Readable settings, the bar's state, a bar nobody answered, and Ring refusing the TV.
    answers.status = { ...answers.status, prefsUnread: false, paused: 'RING_REFUSED', bar: { state: 'available', why: null }, lastNotice: { dingId: 'd', via: 'bar', fellBack: null, error: null, unanswered: true, at: 5 } };
    const p4 = api.status();
    await vi.advanceTimersByTimeAsync(1);
    expect(await p4).toMatchObject({ prefs: { enabled: true, motion: false, style: 'stay' }, prefsUnread: false, paused: 'RING_REFUSED', barState: 'available', lastNotice: { via: 'bar', unanswered: true } });
    calls.pop();
    expect(calls).toEqual([
      { method: 'setPrefs', params: { enabled: false } },
      { method: 'status', params: {} },
      { method: 'setVisible', params: { visible: false } },
    ]);
  });
});

describe('DoorbellWatcher fed by the service', () => {
  function mount() {
    const api = fakeApi();
    const fb = new FakeFallback();
    const feed = new DoorbellFeed(api, fb);
    const ctx = { client: {}, cameras: [], locations: [] } as unknown as AppContextValue;
    const lights = { onDoorbell: vi.fn(), setVisible: vi.fn() };
    const r = render(
      <AppContext.Provider value={ctx}>
        <ScreenStack initial={{ name: 'dashboard' }} render={() => <div>screen</div>}>
          <DoorbellWatcher poller={feed} lights={lights} createSession={(() => ({ start() {}, stop: async () => {}, setAudio() {}, onChange: () => () => {}, stream: null })) as any} />
        </ScreenStack>
      </AppContext.Provider>,
    );
    return { r, api, fb, lights, feed };
  }

  it('a doorbell press from the service drops the in-app bar (and the Doorbell lights); motion does not', () => {
    const t = mount();
    expect(t.api.last.visible).toBe(true);
    act(() => { t.api.last.h.onReady(); });
    act(() => { t.api.last.h.onEvent(ev('m1', { kind: 'motion', cameraName: 'Kitchen' })); });
    expect(t.r.container.querySelector('.dbar')).toBeNull();
    act(() => { t.api.last.h.onEvent(ev('d1')); });
    expect(t.r.getByText("Someone's at the Front Door")).toBeTruthy();
    expect(t.lights.onDoorbell).toHaveBeenCalledTimes(1);
    expect(t.fb.starts).toBe(0);
  });

  it('Home tells the service the page is hidden; leaving (unmount) ends the subscription', () => {
    const t = mount();
    act(() => { t.api.last.h.onReady(); });
    act(() => { hidden = true; document.dispatchEvent(new Event('visibilitychange')); });
    expect(t.api.told).toEqual([false]);
    act(() => t.r.unmount());
    expect(t.api.subs.map((x) => x.cancelled)).toEqual([true]);
  });
});
