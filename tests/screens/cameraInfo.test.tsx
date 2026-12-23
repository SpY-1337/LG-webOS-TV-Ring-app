// @vitest-environment jsdom
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { useState } from 'preact/hooks';
import { afterEach, beforeEach, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { LiveView } from '../../src/screens/LiveView';
import { DoorbellPopup } from '../../src/screens/DoorbellPopup';
import {
  ALERTS_COOLDOWN_MS, ALERTS_NOTE, CameraInfo, HEAD_ABOUT, HEAD_ALERTS, HEAD_VOLUME, LABEL_MOTION, LABEL_SNOOZE, MSG_LOADING, MSG_SAVING,
  MSG_VOLUMES_FAILED, NOT_REPORTED, ROW_LABELS, SHARED_NOTE, SNOOZE_CHOICES, STOP_SNOOZE, VOLUME_SETTLE_MS, msgSaveFailed,
} from '../../src/screens/CameraInfo';
import { MSG_REFRESH_FAILED, PAGE_TITLE, PAGE_TITLE_EDIT, pageTitle } from '../../src/screens/cameraTitle';
import { ScreenStack } from '../../src/ui/router';
import type { Route } from '../../src/ui/router';
import type { Camera } from '../../src/ring/types';
import { CAM_CAPS } from '../fakes/camera';
import { afterExit, afterPress } from '../motionHelpers';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { readFileSync } from 'node:fs';

afterEach(() => { cleanup(); vi.useRealTimers(); });
beforeEach(() => {
  (HTMLMediaElement.prototype as any).play = vi.fn(() => Promise.resolve());
  (HTMLMediaElement.prototype as any).pause = vi.fn();
});

const BACK = 461;
const LEFT = 37;
const RIGHT = 39;
const key = (keyCode: number) => act(() => { fireEvent.keyDown(document, { keyCode }); });
/** A keydown alone (held, no keyup yet); `repeat` as an auto-repeat marks it. */
const down = (keyCode: number, init: { repeat?: boolean } = {}) => act(() => { fireEvent.keyDown(document, { keyCode, ...init }); });
const up = (keyCode: number) => act(() => { fireEvent.keyUp(document, { keyCode }); });
const OK = 13;
/** Lets pending promise callbacks run (real or fake timers). */
const flush = () => act(async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); });
const advance = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); for (let i = 0; i < 10; i++) await Promise.resolve(); });

const DOORBOT = 'https://api.ring.com/clients_api/doorbots/7';
const SETTINGS = 'https://api.ring.com/devices/v1/devices/7/settings';

const cam = (over: Partial<Camera> = {}): Camera => ({
  id: 7, name: 'Downstairs', kind: 'stickup_cam_mini_ptz_v1', locationId: 'L1', isDoorbell: false, shared: false,
  batteryLife: 100, hasBattery: false, hasSiren: false, sirenSecondsRemaining: 0, online: true, liveViewDisabled: false, encrypted: false,
  iconName: 'stickupCam', signal: { rssi: -48, level: 'strong' }, privacyCover: false,
  ...CAM_CAPS,
  model: 'Pan-Tilt Indoor Cam',
  canMove: true,
  health: { battery: null, power: 'wired', wifi: { rssi: -48, network: 'HomeNet' }, firmware: 'cam-1.2.3', online: true },
  ...over,
});
/** Kitchen as Ring reported it in the spike: alerts on, no snooze. */
const kitchen = (over: Partial<Camera> = {}) => cam({ motionAlerts: true, snoozeSecondsLeft: 0, ...over });
const shared = (over: Partial<Camera> = {}) => cam({ shared: true, motionAlerts: true, ...over });

function fakeSession() {
  return { state: 'connecting', reason: undefined, stream: null, start: vi.fn(), stop: vi.fn(async () => {}), setAudio: vi.fn(), onChange: () => () => {} } as any;
}

interface Deferred { resolve(v?: unknown): void; reject(e?: unknown): void; promise: Promise<unknown> }
function deferred(): Deferred {
  let resolve!: (v?: unknown) => void;
  let reject!: (e?: unknown) => void;
  const promise = new Promise<unknown>((a, b) => { resolve = a; reject = b; });
  return { resolve, reject, promise };
}

/**
 * A device reload succeeds at once with no change, unless the test holds it (`holdReloads`) and
 * settles it later (`succeed` with the cameras Ring now reports, or `fail`), makes every reload fail
 * (`failReloads`), makes reloads report new cameras (`reloadsGive`), or makes it throw.
 *
 * Ring's requests go to a fake: the settings GET answers `volumes` (or fails with `volumesFail`), a
 * PATCH answers the settings with its change applied, the rest answer `{}`. `hold(part, method)`
 * keeps the next matching request open for the test to settle.
 */
function mount(
  camera: Camera,
  initial: Route = { name: 'cameraInfo', cameraId: 7 },
  opts: { throwReload?: boolean; volumes?: { [k: string]: number }; volumesFail?: boolean } = {},
) {
  const createSession = vi.fn(() => fakeSession());
  let setCams: (c: Camera[]) => void = () => {};
  let held: { resolve: () => void; reject: (e: unknown) => void } | null = null;
  let hold = false;
  let failing = false;
  let gives: Camera[] | null = null;
  const reloadDevices = vi.fn(() => {
    if (opts.throwReload) throw new Error('boom');
    if (hold) return new Promise<void>((resolve, reject) => (held = { resolve, reject }));
    if (failing) return Promise.reject(new Error('net'));
    if (gives) setCams(gives);
    return Promise.resolve();
  });
  const vol: { [k: string]: number } = opts.volumes || { doorbell_volume: 8, mic_volume: 11, voice_volume: 11 };
  const holds: Array<{ part: string; method: string; d: Deferred }> = [];
  const request = vi.fn((url: string, init?: { method?: string; json?: any }) => {
    const method = (init && init.method) || 'GET';
    const i = holds.findIndex((h) => url.indexOf(h.part) >= 0 && h.method === method);
    if (i >= 0) return holds.splice(i, 1)[0].d.promise;
    if (url === SETTINGS) {
      if (method === 'GET' && opts.volumesFail) return Promise.reject(new Error('net'));
      if (method === 'PATCH') Object.assign(vol, init!.json.volume_settings);
      return Promise.resolve({ volume_settings: { ...vol } });
    }
    return Promise.resolve({});
  });
  /** Ring's requests other than the settings GET, as [method, url, body]. */
  const changes = () => request.mock.calls
    .filter((c: any[]) => c[1] && c[1].method)
    .map((c: any[]) => [c[1].method, c[0], c[1].json]);
  function Harness() {
    const [cams, set] = useState<Camera[]>([camera]);
    setCams = set;
    const ctx = { client: { request }, cameras: cams, locations: [], reloadDevices } as unknown as AppContextValue;
    return (
      <AppContext.Provider value={ctx}>
        <ScreenStack
          initial={initial}
          render={(route, active) => {
            if (route.name === 'live') return <LiveView active={active} cameraId={route.cameraId} createSession={createSession} />;
            if (route.name === 'doorbell') return <DoorbellPopup active={active} cameraId={route.cameraId} createSession={createSession} />;
            if (route.name === 'cameraInfo') return <CameraInfo active={active} cameraId={route.cameraId} />;
            return null;
          }}
        />
      </AppContext.Provider>
    );
  }
  const r = render(<Harness />);
  return {
    r,
    createSession,
    reloadDevices,
    request,
    changes,
    holdReloads() { hold = true; },
    /** Reloads answer at once again. */
    releaseReloads() { hold = false; },
    failReloads() { failing = true; },
    /** Every later reload reports these cameras. */
    reloadsGive(next: Camera[]) { gives = next; },
    /** Ring's cameras change without a reload (another screen's reload). */
    async setCameras(next: Camera[]) { await act(async () => { setCams(next); }); },
    /** The next request with `part` in its URL and this method stays open. */
    hold(part: string, method = 'POST') {
      const d = deferred();
      holds.push({ part, method, d });
      return d;
    },
    /** The held reload succeeds with these cameras. */
    async succeed(next: Camera[]) {
      await act(async () => { setCams(next); held!.resolve(); await Promise.resolve(); });
    },
    async fail() { await act(async () => { held!.reject(new Error('net')); await Promise.resolve(); }); },
  };
}

/** The About rows' label/value pairs as shown, in order. */
const rows = (root: Element) =>
  Array.from(root.querySelectorAll('.cs-rows .cs-row')).map((row) => [row.querySelector('.cs-label')!.textContent, row.querySelector('.cs-value')!.textContent]);
/** The settings rows (Ring alerts and Volume) as label/value pairs, in order. */
const ctl = (root: Element) =>
  Array.from(root.querySelectorAll('.cs-edit .cs-row')).map((row) => [row.querySelector('.cs-label')!.textContent, row.querySelector('.cs-value')!.textContent]);
const value = (root: Element, label: string) => {
  const hit = ctl(root).filter((p) => p[0] === label)[0];
  return hit ? hit[1] : undefined;
};
const heads = (root: Element) => Array.from(root.querySelectorAll('.cs h2')).map((h) => h.textContent);
const msgs = (root: Element) => Array.from(root.querySelectorAll('.cs-msg')).map((m) => m.textContent);
const choices = (root: Element) => Array.from(root.querySelectorAll('.cs-choices .btn')).map((b) => b.textContent);
const choice = (root: Element, label: string) => Array.from(root.querySelectorAll('.cs-choices .btn')).filter((b) => b.textContent === label)[0] as HTMLElement;
const focused = (root: Element) => { const el = root.querySelector('.screen:not(.screen-exit) .focused'); return el ? el.id : null; };
const top = (root: Element) => {
  const s = Array.from(root.querySelectorAll('.screen:not(.screen-exit)'));
  return s[s.length - 1].getAttribute('data-route');
};
/** Focus a control the way the pointer does (jsdom has no layout for arrow moves). */
const point = (root: Element, id: string) => act(() => { fireEvent.mouseEnter(root.querySelector('#' + id)!); });
/** OK on a control (the press squash included). */
const ok = async (root: Element, id: string) => {
  act(() => { fireEvent.click(root.querySelector('#' + id)!); });
  await afterPress();
  await flush();
};

describe('CameraInfo (read-only: shared cameras)', () => {
  it('uses the exact row copy, in order', () => {
    expect(ROW_LABELS).toEqual(['Battery', 'Power', 'Wi-Fi signal', 'Network', 'Firmware', 'Status', 'Moves (pan and tilt)']);
    expect(NOT_REPORTED).toBe('Not reported');
  });

  it('is titled Camera info, with the camera name and model under it', () => {
    expect(PAGE_TITLE).toBe('Camera info');
    const { r } = mount(shared());
    expect(r.container.querySelector('.cs-title')!.textContent).toBe('Camera info');
    expect(r.container.querySelector('.cs-sub')!.textContent).toBe('Downstairs · Pan-Tilt Indoor Cam');
  });

  it("says why nothing can be changed: one note under the title (the owner's page has none)", () => {
    expect(SHARED_NOTE).toBe("Only the camera's owner can change its settings.");
    const { r } = mount(shared());
    const note = r.container.querySelector('.cs-shared')!;
    expect(note.textContent).toBe(SHARED_NOTE);
    // Under the title and its subtitle, above the rows.
    expect(note.parentElement!.classList.contains('cs-head')).toBe(true);
    expect(note.previousElementSibling!.classList.contains('cs-sub')).toBe(true);
    const owned = mount(kitchen());
    expect(owned.r.container.querySelector('.cs-shared')).toBeNull();
    expect(owned.r.container.textContent).not.toContain(SHARED_NOTE);
  });

  it("renders exactly today's page: no settings, no headings, and asks Ring for nothing", async () => {
    const h = mount(shared());
    await flush();
    expect(h.r.container.querySelector('.cs-edit')).toBeNull();
    expect(heads(h.r.container)).toEqual([]);
    expect(h.request).not.toHaveBeenCalled();
    expect(h.r.container.querySelector('.focused')).toBeNull();
  });

  it('shows each reported value', () => {
    const { r } = mount(shared());
    expect(rows(r.container)).toEqual([
      ['Battery', NOT_REPORTED],
      ['Power', 'Wired'],
      ['Wi-Fi signal', 'Strong (-48 dBm)'],
      ['Network', 'HomeNet'],
      ['Firmware', 'cam-1.2.3'],
      ['Status', 'Online'],
      ['Moves (pan and tilt)', 'Yes'],
    ]);
  });

  it('formats a battery camera that is offline with a weak signal and cannot move', () => {
    const { r } = mount(shared({ canMove: false, health: { battery: 76, power: 'battery', wifi: { rssi: -75, network: 'Garden' }, firmware: 'cam-9', online: false } }));
    expect(rows(r.container)).toEqual([
      ['Battery', '76%'],
      ['Power', 'Battery'],
      ['Wi-Fi signal', 'Poor (-75 dBm)'],
      ['Network', 'Garden'],
      ['Firmware', 'cam-9'],
      ['Status', 'Offline'],
      ['Moves (pan and tilt)', 'No'],
    ]);
    const solar = mount(shared({ health: { battery: 50, power: 'solar', wifi: { rssi: -65, network: 'x' }, firmware: 'f', online: true } }));
    expect(rows(solar.r.container)[1]).toEqual(['Power', 'Solar']);
    expect(rows(solar.r.container)[2]).toEqual(['Wi-Fi signal', 'Medium (-65 dBm)']);
  });

  it('shows Not reported for every null value, and no subtitle without a model', () => {
    const { r } = mount(shared({ model: null, canMove: false, health: { battery: null, power: null, wifi: { rssi: null, network: null }, firmware: null, online: null } }));
    expect(rows(r.container)).toEqual([
      ['Battery', NOT_REPORTED],
      ['Power', NOT_REPORTED],
      ['Wi-Fi signal', NOT_REPORTED],
      ['Network', NOT_REPORTED],
      ['Firmware', NOT_REPORTED],
      ['Status', NOT_REPORTED],
      ['Moves (pan and tilt)', 'No'],
    ]);
    expect(r.container.querySelector('.cs-sub')!.textContent).toBe('Downstairs');
  });

  it('a camera that is not in the list says so', () => {
    const { r } = mount(cam({ id: 99 }));
    expect(r.container.textContent).toContain("This camera isn't available right now.");
    expect(r.container.querySelector('.cs-row')).toBeNull();
  });

  it('is reached from the Live View Camera info button, and Back returns to Live View', async () => {
    const { r, createSession } = mount(shared(), { name: 'live', cameraId: 7 });
    const btn = r.container.querySelector('#live-info')!;
    expect(btn.textContent).toBe('Camera info');
    expect(btn.getAttribute('aria-label')).toBe("Camera info. Press OK to see this camera's details.");
    expect(r.container.querySelector('.cb')!.classList.contains('cb-info-long')).toBe(false);
    act(() => { fireEvent.click(btn); });
    expect(top(r.container)).toBe('cameraInfo');
    expect(r.container.querySelector('.cs-title')!.textContent).toBe('Camera info');
    act(() => { fireEvent.keyDown(document, { keyCode: BACK }); });
    await afterExit();
    expect(top(r.container)).toBe('live');
    expect(r.container.querySelector('.cs-title')).toBeNull();
    // Live View started a fresh session on its return.
    expect(createSession).toHaveBeenCalledTimes(2);
  });

  it('Back returns the focus to Camera info, not Pause', async () => {
    const { r } = mount(shared(), { name: 'live', cameraId: 7 });
    expect(r.container.querySelector('#live-pause')!.classList.contains('focused')).toBe(true);
    // The remote's path: focus Camera info (jsdom has no layout for arrow moves; the pointer focuses it), then OK.
    act(() => { fireEvent.mouseEnter(r.container.querySelector('#live-info')!); });
    expect(r.container.querySelector('#live-info')!.classList.contains('focused')).toBe(true);
    key(13);
    expect(top(r.container)).toBe('cameraInfo');
    key(BACK);
    await afterExit();
    expect(top(r.container)).toBe('live');
    expect(r.container.querySelector('#live-info')!.classList.contains('focused')).toBe(true);
    expect(r.container.querySelector('#live-pause')!.classList.contains('focused')).toBe(false);
  });

  it("Back from the doorbell pop-up's Camera info returns to the pop-up", async () => {
    const { r } = mount(shared(), { name: 'doorbell', cameraId: 7 });
    act(() => { fireEvent.click(r.container.querySelector('#live-info')!); });
    expect(top(r.container)).toBe('cameraInfo');
    key(BACK);
    await afterExit();
    expect(top(r.container)).toBe('doorbell');
    expect(r.container.querySelector('.doorbell-banner')).not.toBeNull();
    expect(r.container.querySelector('.cs-title')).toBeNull();
  });

  it('Camera info does nothing while the siren sounds (Stop siren stays one OK away)', () => {
    const { r } = mount(shared({ hasSiren: true, sirenSecondsRemaining: 20, loadedAt: Date.now() }), { name: 'live', cameraId: 7 });
    const btn = r.container.querySelector('#live-info')!;
    expect(btn.getAttribute('aria-disabled')).toBe('true');
    act(() => { fireEvent.click(btn); });
    expect(top(r.container)).toBe('live');
  });

  it('reloads the devices on entry, showing the cached values first, then the fresh ones', async () => {
    const h = mount(shared(), { name: 'live', cameraId: 7 });
    h.holdReloads();
    const before = h.reloadDevices.mock.calls.length;
    act(() => { fireEvent.click(h.r.container.querySelector('#live-info')!); });
    expect(h.reloadDevices.mock.calls.length).toBe(before + 1);
    // The cached values at once, and no note.
    expect(rows(h.r.container)[2]).toEqual(['Wi-Fi signal', 'Strong (-48 dBm)']);
    expect(h.r.container.querySelector('.cs-note')).toBeNull();
    await h.succeed([shared({ health: { battery: null, power: 'wired', wifi: { rssi: -70, network: 'HomeNet' }, firmware: 'cam-1.2.4', online: true } })]);
    expect(rows(h.r.container)[2]).toEqual(['Wi-Fi signal', 'Medium (-70 dBm)']);
    expect(rows(h.r.container)[4]).toEqual(['Firmware', 'cam-1.2.4']);
    expect(h.r.container.querySelector('.cs-note')).toBeNull();
  });

  it("a failed reload keeps the cached values and adds Couldn't refresh just now", async () => {
    expect(MSG_REFRESH_FAILED).toBe("Couldn't refresh just now");
    const h = mount(shared(), { name: 'live', cameraId: 7 });
    h.holdReloads();
    act(() => { fireEvent.click(h.r.container.querySelector('#live-info')!); });
    const cached = rows(h.r.container);
    await h.fail();
    expect(rows(h.r.container)).toEqual(cached);
    expect(h.r.container.querySelector('.cs-note')!.textContent).toBe(MSG_REFRESH_FAILED);
  });

  it('a reload that throws at once is a failed reload too, and the cached values stay', async () => {
    const h = mount(shared(), undefined, { throwReload: true });
    await act(async () => { await Promise.resolve(); });
    expect(rows(h.r.container)[1]).toEqual(['Power', 'Wired']);
    expect(h.r.container.querySelector('.cs-note')!.textContent).toBe(MSG_REFRESH_FAILED);
  });

  it('every entry reloads again; an answer after leaving is ignored', async () => {
    const h = mount(shared(), { name: 'live', cameraId: 7 });
    h.holdReloads();
    act(() => { fireEvent.click(h.r.container.querySelector('#live-info')!); });
    key(BACK);
    await afterExit();
    await h.fail();
    const n = h.reloadDevices.mock.calls.length;
    act(() => { fireEvent.click(h.r.container.querySelector('#live-info')!); });
    expect(h.reloadDevices.mock.calls.length).toBe(n + 1);
    expect(h.r.container.querySelector('.cs-note')).toBeNull();
  });

  it('the note uses a theme token and text of at least 28px', () => {
    const el = document.createElement('style');
    el.textContent = readFileSync('src/ui/app.css', 'utf8');
    document.head.appendChild(el);
    try {
      let found: CSSStyleDeclaration | null = null;
      for (const r of Array.prototype.slice.call((el.sheet as CSSStyleSheet).cssRules) as CSSStyleRule[]) {
        if (r.selectorText === '.cs-note') found = r.style;
      }
      expect(found).not.toBeNull();
      expect(parseInt(found!.fontSize, 10)).toBeGreaterThanOrEqual(28);
      expect(found!.color).toMatch(/^var\(--/);
    } finally {
      el.remove();
    }
  });
});

describe('Camera settings (owned cameras)', () => {
  it('is titled Camera settings for an owned camera and Camera info for a shared one', () => {
    expect(PAGE_TITLE_EDIT).toBe('Camera settings');
    expect(pageTitle(cam())).toBe('Camera settings');
    expect(pageTitle(cam({ shared: true }))).toBe('Camera info');
    const { r } = mount(kitchen());
    expect(r.container.querySelector('.cs-title')!.textContent).toBe('Camera settings');
    expect(r.container.querySelector('.cs-sub')!.textContent).toBe('Downstairs · Pan-Tilt Indoor Cam');
  });

  it("Live View's button reads Camera settings for an owned camera, in a wider slot, and opens the page", async () => {
    const { r } = mount(kitchen(), { name: 'live', cameraId: 7 });
    const btn = r.container.querySelector('#live-info')!;
    expect(btn.textContent).toBe('Camera settings');
    expect(btn.getAttribute('aria-label')).toBe("Camera settings. Press OK to change this camera's settings.");
    expect(r.container.querySelector('.cb')!.classList.contains('cb-info-long')).toBe(true);
    act(() => { fireEvent.click(btn); });
    expect(top(r.container)).toBe('cameraInfo');
    expect(r.container.querySelector('.cs-title')!.textContent).toBe('Camera settings');
    key(BACK);
    await afterExit();
    expect(top(r.container)).toBe('live');
  });

  it('the long label has its own wider slot in the control bar', () => {
    const el = document.createElement('style');
    el.textContent = readFileSync('src/ui/app.css', 'utf8');
    document.head.appendChild(el);
    try {
      let wide = '';
      let long = '';
      for (const r of Array.prototype.slice.call((el.sheet as CSSStyleSheet).cssRules) as CSSStyleRule[]) {
        if (r.selectorText === '.cb.cb-info-wide') wide = r.style.getPropertyValue('--cb-info').trim();
        if (r.selectorText === '.cb.cb-info-long') long = r.style.getPropertyValue('--cb-info').trim();
      }
      expect(parseInt(long, 10)).toBeGreaterThan(parseInt(wide, 10));
    } finally {
      el.remove();
    }
  });

  it('Kitchen-like data: Ring alerts, Volume (no chime on a camera) and About this camera, in order', async () => {
    const h = mount(kitchen());
    await flush();
    expect(heads(h.r.container)).toEqual([HEAD_ALERTS, HEAD_VOLUME, HEAD_ABOUT]);
    expect([HEAD_ALERTS, HEAD_VOLUME, HEAD_ABOUT]).toEqual(['Ring alerts', 'Volume', 'About this camera']);
    expect(ctl(h.r.container)).toEqual([
      ['Motion alerts to phones', 'On'],
      ['Snooze motion alerts', 'Off'],
      ['Speaker', '11 of 11'],
      ['Microphone', '11 of 11'],
    ]);
    expect(LABEL_MOTION).toBe('Motion alerts to phones');
    expect(LABEL_SNOOZE).toBe('Snooze motion alerts');
    expect(h.r.container.querySelector('.cs-sep')!.textContent).toBe("Ring's alerts on your phones. TV alerts are in Settings.");
    expect(ALERTS_NOTE).toBe("Ring's alerts on your phones. TV alerts are in Settings.");
    // The separating copy sits between the two alerts rows.
    const order = Array.from(h.r.container.querySelectorAll('.cs-edit .cs-row, .cs-sep')).map((e) => e.classList.contains('cs-sep') ? 'sep' : e.querySelector('.cs-label')!.textContent);
    expect(order.slice(0, 3)).toEqual(['Motion alerts to phones', 'sep', 'Snooze motion alerts']);
    // About this camera: today's rows, unchanged.
    expect(rows(h.r.container)).toEqual([
      ['Battery', NOT_REPORTED],
      ['Power', 'Wired'],
      ['Wi-Fi signal', 'Strong (-48 dBm)'],
      ['Network', 'HomeNet'],
      ['Firmware', 'cam-1.2.3'],
      ['Status', 'Online'],
      ['Moves (pan and tilt)', 'Yes'],
    ]);
    // The volumes came from Ring's settings on entry.
    expect(h.request).toHaveBeenCalledWith(SETTINGS);
  });

  it('a doorbell also has the Doorbell chime', async () => {
    const h = mount(kitchen({ isDoorbell: true }));
    await flush();
    expect(ctl(h.r.container).slice(2)).toEqual([
      ['Speaker', '11 of 11'],
      ['Microphone', '11 of 11'],
      ['Doorbell chime', '8 of 11'],
    ]);
  });

  it('values Ring does not report show Not reported, with no control', async () => {
    const h = mount(cam({ motionAlerts: null, isDoorbell: true }), undefined, { volumes: { voice_volume: 4 } });
    await flush();
    expect(ctl(h.r.container)).toEqual([
      ['Motion alerts to phones', NOT_REPORTED],
      ['Snooze motion alerts', 'Off'],
      ['Speaker', '4 of 11'],
      ['Microphone', NOT_REPORTED],
      ['Doorbell chime', NOT_REPORTED],
    ]);
    const focusable = Array.from(h.r.container.querySelectorAll('.cs-edit .cs-row[id]')).map((e) => e.id);
    expect(focusable).toEqual(['cs-snooze', 'cs-vol-voice']);
  });

  it('focus starts on the first control', async () => {
    const h = mount(kitchen());
    await flush();
    expect(focused(h.r.container)).toBe('cs-alerts');
    const without = mount(cam({ motionAlerts: null }));
    await flush();
    expect(focused(without.r.container)).toBe('cs-snooze');
  });

  it('Up/Down move between the control rows (rows stacked as laid out)', async () => {
    const h = mount(kitchen());
    await flush();
    // jsdom has no layout: give each row its place in the column (80px tall, in DOM order).
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const list = Array.from(document.querySelectorAll('.cs-edit .cs-row'));
      const i = list.indexOf(this);
      return { left: 96, top: 200 + i * 80, width: 800, height: 80, right: 896, bottom: 280 + i * 80, x: 96, y: 200 + i * 80, toJSON() {} } as DOMRect;
    });
    try {
      expect(focused(h.r.container)).toBe('cs-alerts');
      key(40);
      expect(focused(h.r.container)).toBe('cs-snooze');
      key(40);
      expect(focused(h.r.container)).toBe('cs-vol-voice');
      key(40);
      expect(focused(h.r.container)).toBe('cs-vol-mic');
      key(38); key(38);
      expect(focused(h.r.container)).toBe('cs-snooze');
    } finally {
      spy.mockRestore();
    }
  });

  describe('Motion alerts', () => {
    it('a held OK changes motion alerts once, even after a fast save (repeats marked or not)', async () => {
      vi.useFakeTimers();
      const h = mount(kitchen());
      await flush();
      expect(focused(h.r.container)).toBe('cs-alerts');
      h.reloadsGive([kitchen({ motionAlerts: false })]);
      down(OK);
      await afterPress();
      await flush();
      expect(h.changes()).toEqual([['POST', DOORBOT + '/motions_unsubscribe', undefined]]);
      // Saved and reloaded already, and past the cool-down: the row takes presses again.
      expect(value(h.r.container, LABEL_MOTION)).toBe('Off');
      await advance(ALERTS_COOLDOWN_MS);
      h.reloadsGive([kitchen({ motionAlerts: true })]);
      for (let i = 0; i < 5; i++) {
        down(OK, { repeat: true });
        await afterPress();
        await flush();
      }
      // webOS may not mark auto-repeats: another keydown with no keyup between is one too.
      for (let i = 0; i < 3; i++) {
        down(OK);
        await afterPress();
        await flush();
      }
      expect(h.changes().length).toBe(1);
      expect(value(h.r.container, LABEL_MOTION)).toBe('Off');
      // Let go and pressed again: a new change.
      up(OK);
      down(OK);
      await afterPress();
      await flush();
      expect(h.changes()[1]).toEqual(['POST', DOORBOT + '/motions_subscribe', undefined]);
      expect(value(h.r.container, LABEL_MOTION)).toBe('On');
    });

    it('an OK still held from the press that opened the page changes nothing until it is let go', async () => {
      down(OK); // the press on Live View's Camera settings button, not yet let go
      const h = mount(kitchen());
      await flush();
      expect(focused(h.r.container)).toBe('cs-alerts');
      h.reloadsGive([kitchen({ motionAlerts: false })]);
      for (let i = 0; i < 3; i++) {
        down(OK); // webOS auto-repeats, unmarked
        await afterPress();
        await flush();
      }
      expect(h.changes()).toEqual([]);
      up(OK);
      down(OK);
      await afterPress();
      await flush();
      expect(h.changes()).toEqual([['POST', DOORBOT + '/motions_unsubscribe', undefined]]);
    });

    it('an accepted value shown after a failed reload gives way to camera data loaded later', async () => {
      const h = mount(kitchen({ loadedAt: 1000 }));
      await flush();
      h.failReloads();
      await ok(h.r.container, 'cs-alerts');
      expect(value(h.r.container, LABEL_MOTION)).toBe('Off');
      expect(msgs(h.r.container)).toEqual([MSG_REFRESH_FAILED]);
      // A later reload (from anywhere) reports the camera again: that is what shows, with no note.
      await h.setCameras([kitchen({ motionAlerts: true, loadedAt: 2000 })]);
      expect(value(h.r.container, LABEL_MOTION)).toBe('On');
      expect(msgs(h.r.container)).toEqual([]);
    });

    it('OK sends the change, says Saving… (ignoring presses), then shows the reloaded value', async () => {
      vi.useFakeTimers();
      const h = mount(kitchen());
      await flush();
      const d = h.hold('/motions_unsubscribe');
      h.reloadsGive([kitchen({ motionAlerts: false })]);
      const reloads = h.reloadDevices.mock.calls.length;
      await ok(h.r.container, 'cs-alerts');
      expect(h.changes()).toEqual([['POST', DOORBOT + '/motions_unsubscribe', undefined]]);
      expect(value(h.r.container, LABEL_MOTION)).toBe(MSG_SAVING);
      expect(MSG_SAVING).toBe('Saving…');
      await ok(h.r.container, 'cs-alerts');
      expect(h.changes().length).toBe(1);
      await act(async () => { d.resolve({}); });
      await flush();
      expect(h.reloadDevices.mock.calls.length).toBe(reloads + 1);
      expect(value(h.r.container, LABEL_MOTION)).toBe('Off');
      expect(msgs(h.r.container)).toEqual([]);
      // And back on (after the cool-down).
      await advance(ALERTS_COOLDOWN_MS);
      h.reloadsGive([kitchen({ motionAlerts: true })]);
      await ok(h.r.container, 'cs-alerts');
      expect(h.changes()[1]).toEqual(['POST', DOORBOT + '/motions_subscribe', undefined]);
      expect(value(h.r.container, LABEL_MOTION)).toBe('On');
    });

    it('ignores presses for about 1 s after a change finishes (a Magic Remote click on release), as Light does', async () => {
      vi.useFakeTimers();
      expect(ALERTS_COOLDOWN_MS).toBe(1000);
      const h = mount(kitchen());
      await flush();
      const d = h.hold('/motions_unsubscribe');
      h.reloadsGive([kitchen({ motionAlerts: false })]);
      down(OK); // a long press: Ring takes its time
      await advance(3000);
      await act(async () => { d.resolve({}); });
      await flush();
      expect(value(h.r.container, LABEL_MOTION)).toBe('Off');
      // Released: the pointer's click lands on the row just after the answer, and another 500 ms on.
      h.reloadsGive([kitchen({ motionAlerts: true })]);
      up(OK);
      await ok(h.r.container, 'cs-alerts');
      await advance(400);
      await ok(h.r.container, 'cs-alerts');
      expect(h.changes()).toEqual([['POST', DOORBOT + '/motions_unsubscribe', undefined]]);
      expect(value(h.r.container, LABEL_MOTION)).toBe('Off');
      // 1 s after the answer: a press works again.
      await advance(500);
      await ok(h.r.container, 'cs-alerts');
      expect(h.changes()[1]).toEqual(['POST', DOORBOT + '/motions_subscribe', undefined]);
      expect(value(h.r.container, LABEL_MOTION)).toBe('On');
    });

    it('the cool-down follows a refusal too', async () => {
      vi.useFakeTimers();
      const h = mount(kitchen());
      await flush();
      const d = h.hold('/motions_unsubscribe');
      await ok(h.r.container, 'cs-alerts');
      await act(async () => { d.reject(new Error('Ring HTTP 500')); });
      await flush();
      await ok(h.r.container, 'cs-alerts');
      expect(h.changes().length).toBe(1);
      await advance(ALERTS_COOLDOWN_MS);
      await ok(h.r.container, 'cs-alerts');
      expect(h.changes().length).toBe(2);
    });

    it("a later reload that works clears Couldn't refresh just now from under the title", async () => {
      const h = mount(kitchen(), { name: 'live', cameraId: 7 });
      h.holdReloads();
      act(() => { fireEvent.click(h.r.container.querySelector('#live-info')!); });
      await flush();
      await h.fail();
      expect(h.r.container.querySelector('.cs-note')!.textContent).toBe(MSG_REFRESH_FAILED);
      // The change's own reload works: the rows are fresh, so the title must not say otherwise.
      h.releaseReloads();
      h.reloadsGive([kitchen({ motionAlerts: false })]);
      await ok(h.r.container, 'cs-alerts');
      expect(value(h.r.container, LABEL_MOTION)).toBe('Off');
      expect(h.r.container.querySelector('.cs-note')).toBeNull();
    });

    it('shows what Ring reports after the reload, not what was asked', async () => {
      const h = mount(kitchen());
      await flush();
      h.reloadsGive([kitchen({ motionAlerts: true })]);
      await ok(h.r.container, 'cs-alerts');
      expect(value(h.r.container, LABEL_MOTION)).toBe('On');
    });

    it("a reload failure after Ring accepted shows the accepted value and Couldn't refresh just now", async () => {
      const h = mount(kitchen());
      await flush();
      h.failReloads();
      await ok(h.r.container, 'cs-alerts');
      expect(value(h.r.container, LABEL_MOTION)).toBe('Off');
      expect(msgs(h.r.container)).toEqual([MSG_REFRESH_FAILED]);
    });

    it("a refused change keeps the last value with Couldn't save — still On", async () => {
      vi.useFakeTimers();
      const h = mount(kitchen());
      await flush();
      const d = h.hold('/motions_unsubscribe');
      const reloads = h.reloadDevices.mock.calls.length;
      await ok(h.r.container, 'cs-alerts');
      await act(async () => { d.reject(new Error('Ring HTTP 500')); });
      await flush();
      expect(value(h.r.container, LABEL_MOTION)).toBe('On');
      expect(msgs(h.r.container)).toEqual(["Couldn't save — still On"]);
      expect(msgSaveFailed('On')).toBe("Couldn't save — still On");
      expect(h.reloadDevices.mock.calls.length).toBe(reloads);
      // A new try (after the cool-down) clears the note.
      await advance(ALERTS_COOLDOWN_MS);
      h.reloadsGive([kitchen({ motionAlerts: false })]);
      await ok(h.r.container, 'cs-alerts');
      expect(msgs(h.r.container)).toEqual([]);
      expect(value(h.r.container, LABEL_MOTION)).toBe('Off');
    });
  });

  describe('Snooze', () => {
    beforeEach(() => { vi.useFakeTimers(); });

    it('a held OK that opened the choices picks nothing, however long it is held', async () => {
      const h = mount(kitchen());
      await flush();
      point(h.r.container, 'cs-snooze');
      down(OK);
      await afterPress();
      await flush();
      expect(choices(h.r.container).length).toBe(4);
      expect(focused(h.r.container)).toBe('cs-snooze-30');
      // Well past the 300 ms guard, still held: repeats marked or not.
      await advance(400);
      down(OK, { repeat: true });
      await afterPress();
      down(OK);
      await afterPress();
      await advance(1000);
      down(OK);
      await afterPress();
      await flush();
      expect(h.changes()).toEqual([]);
      expect(choices(h.r.container).length).toBe(4);
      // Let go, then OK: the focused choice.
      up(OK);
      down(OK);
      await afterPress();
      await flush();
      expect(h.changes()).toEqual([['POST', DOORBOT + '/motion_snooze?time=30', undefined]]);
    });

    it('choices opened by OK take a pointer click once that OK is let go, with no other key', async () => {
      const h = mount(kitchen());
      await flush();
      point(h.r.container, 'cs-snooze');
      down(OK);
      await afterPress();
      await flush();
      await advance(400);
      act(() => { fireEvent.click(choice(h.r.container, '1 hour')); });
      await afterPress();
      await flush();
      expect(h.changes()).toEqual([]);
      up(OK);
      act(() => { fireEvent.click(choice(h.r.container, '1 hour')); });
      await afterPress();
      await flush();
      expect(h.changes()).toEqual([['POST', DOORBOT + '/motion_snooze?time=60', undefined]]);
    });

    it("the Couldn't save note follows the countdown shown next to it", async () => {
      const h = mount(kitchen({ snoozeSecondsLeft: 600, loadedAt: Date.now() }));
      await flush();
      await ok(h.r.container, 'cs-snooze');
      await advance(300);
      const d = h.hold('/motion_snooze?time=30');
      await ok(h.r.container, 'cs-snooze-30');
      await act(async () => { d.reject(new Error('Ring HTTP 500')); });
      await flush();
      expect(value(h.r.container, LABEL_SNOOZE)).toBe('Snoozed · 10 min left');
      expect(msgs(h.r.container)).toEqual(["Couldn't save — still Snoozed · 10 min left"]);
      await advance(120000);
      expect(value(h.r.container, LABEL_SNOOZE)).toBe('Snoozed · 8 min left');
      expect(msgs(h.r.container)).toEqual(["Couldn't save — still Snoozed · 8 min left"]);
    });

    it('OK opens the four choices (focused, in Settings style); Back closes them and stays on the page', async () => {
      const h = mount(kitchen(), { name: 'live', cameraId: 7 });
      act(() => { fireEvent.click(h.r.container.querySelector('#live-info')!); });
      await flush();
      await ok(h.r.container, 'cs-snooze');
      expect(choices(h.r.container)).toEqual(['30 minutes', '1 hour', '2 hours', '4 hours']);
      expect(SNOOZE_CHOICES.map((c) => c.minutes)).toEqual([30, 60, 120, 240]);
      expect(focused(h.r.container)).toBe('cs-snooze-30');
      // The rows behind wait: the choices have the keys.
      expect(h.r.container.querySelector('#cs-alerts')).toBeNull();
      key(BACK);
      await flush();
      expect(top(h.r.container)).toBe('cameraInfo');
      expect(choices(h.r.container)).toEqual([]);
      expect(focused(h.r.container)).toBe('cs-snooze');
      // Closed, Back leaves the page.
      key(BACK);
      await afterExit();
      expect(top(h.r.container)).toBe('live');
      expect(h.r.container.querySelector('.cs')).toBeNull();
    });

    it('a choice snoozes for its minutes, says Saving…, then shows the reloaded countdown', async () => {
      const h = mount(kitchen());
      await flush();
      await ok(h.r.container, 'cs-snooze');
      await advance(300);
      const d = h.hold('/motion_snooze?time=60');
      h.reloadsGive([kitchen({ snoozeSecondsLeft: 3600, loadedAt: Date.now() })]);
      await ok(h.r.container, 'cs-snooze-60');
      expect(h.changes()).toEqual([['POST', DOORBOT + '/motion_snooze?time=60', undefined]]);
      expect(choices(h.r.container)).toEqual([]);
      expect(value(h.r.container, LABEL_SNOOZE)).toBe(MSG_SAVING);
      expect(focused(h.r.container)).toBe('cs-snooze');
      // Presses wait while it saves.
      await ok(h.r.container, 'cs-snooze');
      expect(choices(h.r.container)).toEqual([]);
      // Ring's time_remaining is not the truth (it may be malformed): the reload is.
      await act(async () => { d.resolve({ time_remaining: 0 }); });
      await flush();
      expect(value(h.r.container, LABEL_SNOOZE)).toBe('Snoozed · 60 min left');
    });

    it('OK on a choice the moment the choices open does nothing (a held OK)', async () => {
      const h = mount(kitchen());
      await flush();
      await ok(h.r.container, 'cs-snooze');
      await ok(h.r.container, 'cs-snooze-30');
      expect(h.changes()).toEqual([]);
      expect(choices(h.r.container).length).toBe(4);
    });

    it('while snoozed it offers Stop snooze, which clears it', async () => {
      const h = mount(kitchen({ snoozeSecondsLeft: 600, loadedAt: Date.now() }));
      await flush();
      expect(value(h.r.container, LABEL_SNOOZE)).toBe('Snoozed · 10 min left');
      await ok(h.r.container, 'cs-snooze');
      await advance(300);
      expect(choices(h.r.container)).toEqual(['30 minutes', '1 hour', '2 hours', '4 hours', 'Stop snooze']);
      expect(STOP_SNOOZE).toBe('Stop snooze');
      h.reloadsGive([kitchen({ snoozeSecondsLeft: 0, loadedAt: Date.now() })]);
      act(() => { fireEvent.click(choice(h.r.container, 'Stop snooze')); });
      await afterPress();
      await flush();
      expect(h.changes()).toEqual([['POST', DOORBOT + '/motion_snooze/clear', undefined]]);
      expect(value(h.r.container, LABEL_SNOOZE)).toBe('Off');
    });

    it('the four choices fit on one line of the 1920 px page; Stop snooze may wrap', () => {
      const el = document.createElement('style');
      el.textContent = readFileSync('src/ui/app.css', 'utf8');
      document.head.appendChild(el);
      try {
        const list = Array.prototype.slice.call((el.sheet as CSSStyleSheet).cssRules) as CSSStyleRule[];
        const decl = (sel: string) => {
          let found: CSSStyleDeclaration | null = null;
          for (const r of list) if (r.selectorText === sel) found = r.style;
          if (!found) throw new Error('no rule for ' + sel);
          return found;
        };
        const px = (v: string) => parseFloat(v) || 0;
        // The left column: the page less its side padding, split in two around the columns' gap.
        const set = decl('.set');
        const column = (1920 - px(set.paddingLeft) - px(set.paddingRight) - px(decl('.cs-col + .cs-col').marginLeft)) / 2;
        const btn = decl('.btn');
        const pill = decl('.cs-choices .btn');
        // The choices' own rule, else Settings' button.
        const own = (name: string) => pill.getPropertyValue(name) || btn.getPropertyValue(name);
        const font = px(own('font-size'));
        const pad = px(own('padding-left')) + px(own('padding-right'));
        const border = 2 * px(btn.borderWidth || (btn.border.match(/\d+px/) || ['0'])[0]);
        // RingSans Medium averages 0.51 em a character on these labels: 0.55 leaves room. The right
        // margin counts on the last pill too (flex-wrap breaks on the outer width).
        const width = (label: string) => label.length * font * 0.55 + pad + border + px(own('margin-right'));
        const four = SNOOZE_CHOICES.reduce((sum, c) => sum + width(c.label), 0);
        expect(four).toBeLessThanOrEqual(column);
        // Settings' text size: the pills are not shrunk to fit.
        expect(font).toBe(32);
        // The flex container never uses gap (Chromium 68 has no flex gap): margins space the pills.
        expect(decl('.cs-choices').getPropertyValue('gap')).toBe('');
      } finally {
        el.remove();
      }
    });

    it("a refused snooze keeps the last value with Couldn't save — still Off", async () => {
      const h = mount(kitchen());
      await flush();
      await ok(h.r.container, 'cs-snooze');
      await advance(300);
      const d = h.hold('/motion_snooze?time=30');
      await ok(h.r.container, 'cs-snooze-30');
      await act(async () => { d.reject(new Error('Ring HTTP 500')); });
      await flush();
      expect(value(h.r.container, LABEL_SNOOZE)).toBe('Off');
      expect(msgs(h.r.container)).toEqual(["Couldn't save — still Off"]);
    });

    it("an accepted snooze whose reload fails counts down from the accepted minutes, with Couldn't refresh just now", async () => {
      const h = mount(kitchen());
      await flush();
      await ok(h.r.container, 'cs-snooze');
      await advance(300);
      h.failReloads();
      await ok(h.r.container, 'cs-snooze-120');
      expect(value(h.r.container, LABEL_SNOOZE)).toBe('Snoozed · 120 min left');
      expect(msgs(h.r.container)).toEqual([MSG_REFRESH_FAILED]);
    });

    it('the countdown reaches Off by itself, with no reload', async () => {
      const h = mount(kitchen({ snoozeSecondsLeft: 90, loadedAt: Date.now() }));
      await flush();
      const reloads = h.reloadDevices.mock.calls.length;
      expect(value(h.r.container, LABEL_SNOOZE)).toBe('Snoozed · 2 min left');
      await advance(31000);
      expect(value(h.r.container, LABEL_SNOOZE)).toBe('Snoozed · 1 min left');
      await advance(60000);
      expect(value(h.r.container, LABEL_SNOOZE)).toBe('Off');
      expect(h.reloadDevices.mock.calls.length).toBe(reloads);
    });

    it('a snooze already part-run when loaded is aged by its load time', async () => {
      const h = mount(kitchen({ snoozeSecondsLeft: 600, loadedAt: Date.now() - 300000 }));
      await flush();
      expect(value(h.r.container, LABEL_SNOOZE)).toBe('Snoozed · 5 min left');
    });

    it('Stop snooze goes when the snooze runs out while the choices are open', async () => {
      const h = mount(kitchen({ snoozeSecondsLeft: 5, loadedAt: Date.now() }));
      await flush();
      await ok(h.r.container, 'cs-snooze');
      expect(choices(h.r.container)).toContain('Stop snooze');
      await advance(6000);
      expect(choices(h.r.container)).toEqual(['30 minutes', '1 hour', '2 hours', '4 hours']);
    });
  });

  describe('Volume', () => {
    beforeEach(() => { vi.useFakeTimers(); });

    it("each save takes only its own row from Ring's reply: an older reply landing last undoes nothing", async () => {
      const h = mount(kitchen());
      await flush();
      const voice = h.hold('/settings', 'PATCH');
      const mic = h.hold('/settings', 'PATCH');
      point(h.r.container, 'cs-vol-voice');
      key(LEFT);
      point(h.r.container, 'cs-vol-mic');
      key(LEFT);
      await advance(VOLUME_SETTLE_MS);
      expect(h.changes()).toEqual([
        ['PATCH', SETTINGS, { volume_settings: { voice_volume: 10 } }],
        ['PATCH', SETTINGS, { volume_settings: { mic_volume: 10 } }],
      ]);
      await act(async () => { voice.resolve({ volume_settings: { voice_volume: 10, mic_volume: 11 } }); });
      await flush();
      // The mic reply was read before the speaker change landed.
      await act(async () => { mic.resolve({ volume_settings: { voice_volume: 11, mic_volume: 10 } }); });
      await flush();
      expect(value(h.r.container, 'Speaker')).toBe('10 of 11');
      expect(value(h.r.container, 'Microphone')).toBe('10 of 11');
    });

    it('Left three times within 600 ms shows each step and sends one PATCH of the final value', async () => {
      const h = mount(kitchen());
      await flush();
      point(h.r.container, 'cs-vol-voice');
      const d = h.hold('/settings', 'PATCH');
      key(LEFT);
      expect(value(h.r.container, 'Speaker')).toBe('10 of 11');
      await advance(200);
      key(LEFT);
      await advance(200);
      key(LEFT);
      expect(value(h.r.container, 'Speaker')).toBe('8 of 11');
      // The focus stayed on the row (Left/Right belong to the volume).
      expect(focused(h.r.container)).toBe('cs-vol-voice');
      await advance(VOLUME_SETTLE_MS - 1);
      expect(h.changes()).toEqual([]);
      await advance(1);
      expect(VOLUME_SETTLE_MS).toBe(600);
      expect(h.changes()).toEqual([['PATCH', SETTINGS, { volume_settings: { voice_volume: 8 } }]]);
      expect(value(h.r.container, 'Speaker')).toBe(MSG_SAVING);
      // Presses wait while it saves.
      key(LEFT);
      await advance(1000);
      expect(h.changes().length).toBe(1);
      // The reply decides what shows.
      await act(async () => { d.resolve({ volume_settings: { voice_volume: 9, mic_volume: 11 } }); });
      await flush();
      expect(value(h.r.container, 'Speaker')).toBe('9 of 11');
    });

    it('clamps at 0 and 11 and never sends a value outside them', async () => {
      const h = mount(kitchen(), undefined, { volumes: { voice_volume: 1, mic_volume: 10 } });
      await flush();
      point(h.r.container, 'cs-vol-voice');
      key(LEFT); key(LEFT); key(LEFT);
      expect(value(h.r.container, 'Speaker')).toBe('0 of 11');
      point(h.r.container, 'cs-vol-mic');
      key(RIGHT); key(RIGHT); key(RIGHT);
      expect(value(h.r.container, 'Microphone')).toBe('11 of 11');
      await advance(VOLUME_SETTLE_MS);
      expect(h.changes()).toEqual([
        ['PATCH', SETTINGS, { volume_settings: { voice_volume: 0 } }],
        ['PATCH', SETTINGS, { volume_settings: { mic_volume: 11 } }],
      ]);
      await flush();
      expect(value(h.r.container, 'Speaker')).toBe('0 of 11');
      expect(value(h.r.container, 'Microphone')).toBe('11 of 11');
    });

    it('presses that end where they started send nothing', async () => {
      const h = mount(kitchen());
      await flush();
      point(h.r.container, 'cs-vol-voice');
      key(LEFT); key(RIGHT); key(RIGHT);
      expect(value(h.r.container, 'Speaker')).toBe('11 of 11');
      await advance(VOLUME_SETTLE_MS);
      expect(h.changes()).toEqual([]);
    });

    it("a refused volume keeps the last value with Couldn't save — still 11 of 11", async () => {
      const h = mount(kitchen());
      await flush();
      point(h.r.container, 'cs-vol-voice');
      const d = h.hold('/settings', 'PATCH');
      key(LEFT);
      await advance(VOLUME_SETTLE_MS);
      await act(async () => { d.reject(new Error('Ring HTTP 400')); });
      await flush();
      expect(value(h.r.container, 'Speaker')).toBe('11 of 11');
      expect(msgs(h.r.container)).toEqual(["Couldn't save — still 11 of 11"]);
    });

    it('says Loading… while the volumes load', async () => {
      const h = mount(kitchen({ isDoorbell: true }));
      expect(ctl(h.r.container).slice(2)).toEqual([
        ['Speaker', MSG_LOADING],
        ['Microphone', MSG_LOADING],
        ['Doorbell chime', MSG_LOADING],
      ]);
      expect(MSG_LOADING).toBe('Loading…');
      expect(h.r.container.querySelector('#cs-vol-voice')).toBeNull();
      await flush();
      expect(value(h.r.container, 'Speaker')).toBe('11 of 11');
    });

    it("a failed load says Couldn't load volumes and has no controls", async () => {
      const h = mount(kitchen(), undefined, { volumesFail: true });
      await flush();
      expect(MSG_VOLUMES_FAILED).toBe("Couldn't load volumes");
      expect(h.r.container.querySelector('.cs-vols')!.textContent).toBe("Couldn't load volumes");
      expect(ctl(h.r.container).map((p) => p[0])).toEqual([LABEL_MOTION, LABEL_SNOOZE]);
      expect(h.r.container.querySelector('[id^="cs-vol-"]')).toBeNull();
    });

    it('Left/Right on other rows do not change a volume', async () => {
      const h = mount(kitchen());
      await flush();
      expect(focused(h.r.container)).toBe('cs-alerts');
      key(LEFT); key(RIGHT);
      await advance(VOLUME_SETTLE_MS);
      expect(h.changes()).toEqual([]);
      expect(value(h.r.container, 'Speaker')).toBe('11 of 11');
    });
  });

  describe('Leaving and changes from elsewhere (Review Focus 1, 5)', () => {
    it('Back while Saving… leaves; the change still finishes at Ring and nothing updates the gone page', async () => {
      const h = mount(kitchen(), { name: 'live', cameraId: 7 });
      act(() => { fireEvent.click(h.r.container.querySelector('#live-info')!); });
      await flush();
      const d = h.hold('/motions_unsubscribe');
      await ok(h.r.container, 'cs-alerts');
      expect(value(h.r.container, LABEL_MOTION)).toBe(MSG_SAVING);
      key(BACK);
      await afterExit();
      expect(top(h.r.container)).toBe('live');
      expect(h.r.container.querySelector('.cs')).toBeNull();
      const reloads = h.reloadDevices.mock.calls.length;
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      await act(async () => { d.resolve({}); });
      await flush();
      expect(h.changes()).toEqual([['POST', DOORBOT + '/motions_unsubscribe', undefined]]);
      // The devices are still reloaded (the Dashboard and the next visit must show the change), and
      // the gone page has no render error.
      expect(h.reloadDevices.mock.calls.length).toBe(reloads + 1);
      expect(errors).not.toHaveBeenCalled();
      errors.mockRestore();
      // Coming back shows no stale Saving… or note.
      act(() => { fireEvent.click(h.r.container.querySelector('#live-info')!); });
      await flush();
      expect(value(h.r.container, LABEL_MOTION)).toBe('On');
      expect(msgs(h.r.container)).toEqual([]);
    });

    it("Back while a volume says Saving…: its answer after the page is gone updates nothing, and re-entry reads Ring's value", async () => {
      vi.useFakeTimers();
      const h = mount(kitchen(), { name: 'live', cameraId: 7 });
      act(() => { fireEvent.click(h.r.container.querySelector('#live-info')!); });
      await flush();
      const d = h.hold('/settings', 'PATCH');
      point(h.r.container, 'cs-vol-voice');
      key(LEFT);
      await advance(VOLUME_SETTLE_MS);
      expect(value(h.r.container, 'Speaker')).toBe(MSG_SAVING);
      key(BACK);
      await afterExit();
      expect(top(h.r.container)).toBe('live');
      expect(h.r.container.querySelector('.cs')).toBeNull();
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      await act(async () => { d.resolve({ volume_settings: { voice_volume: 10, mic_volume: 11 } }); });
      await flush();
      expect(errors).not.toHaveBeenCalled();
      errors.mockRestore();
      expect(h.changes()).toEqual([['PATCH', SETTINGS, { volume_settings: { voice_volume: 10 } }]]);
      // Coming back: getVolumes again, Ring's answer (the fake still says 11), no Saving… or note.
      act(() => { fireEvent.click(h.r.container.querySelector('#live-info')!); });
      await flush();
      expect(value(h.r.container, 'Speaker')).toBe('11 of 11');
      expect(msgs(h.r.container)).toEqual([]);
    });

    it("a camera gone from the reload after the page's own change shows the missing message", async () => {
      const h = mount(kitchen());
      await flush();
      const d = h.hold('/motions_unsubscribe');
      await ok(h.r.container, 'cs-alerts');
      h.reloadsGive([]);
      const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
      await act(async () => { d.resolve({}); });
      await flush();
      expect(h.r.container.textContent).toContain("This camera isn't available right now.");
      expect(errors).not.toHaveBeenCalled();
      errors.mockRestore();
      expect(h.changes().length).toBe(1);
    });

    it('Back before a volume is sent sends it at once (the number shown is what Ring gets)', async () => {
      vi.useFakeTimers();
      const h = mount(kitchen(), { name: 'live', cameraId: 7 });
      act(() => { fireEvent.click(h.r.container.querySelector('#live-info')!); });
      await flush();
      point(h.r.container, 'cs-vol-voice');
      key(LEFT); key(LEFT);
      key(BACK);
      await flush();
      expect(h.changes()).toEqual([['PATCH', SETTINGS, { volume_settings: { voice_volume: 9 } }]]);
      await advance(VOLUME_SETTLE_MS * 2);
      expect(h.changes().length).toBe(1);
    });

    it('a camera gone from the reload shows the missing message and sends no pending volume', async () => {
      vi.useFakeTimers();
      const h = mount(kitchen());
      await flush();
      point(h.r.container, 'cs-vol-voice');
      key(LEFT);
      await h.setCameras([]);
      expect(h.r.container.textContent).toContain("This camera isn't available right now.");
      await advance(VOLUME_SETTLE_MS * 2);
      expect(h.changes()).toEqual([]);
    });

    it('a camera turned shared drops to the read-only page and sends no pending volume', async () => {
      vi.useFakeTimers();
      const h = mount(kitchen());
      await flush();
      point(h.r.container, 'cs-vol-voice');
      key(LEFT);
      await h.setCameras([shared()]);
      expect(h.r.container.querySelector('.cs-title')!.textContent).toBe('Camera info');
      expect(h.r.container.querySelector('.cs-edit')).toBeNull();
      await advance(VOLUME_SETTLE_MS * 2);
      expect(h.changes()).toEqual([]);
      key(LEFT);
      await advance(VOLUME_SETTLE_MS * 2);
      expect(h.changes()).toEqual([]);
    });

    it('the volumes load when an owned camera appears after entry', async () => {
      const h = mount(cam({ id: 99 }));
      await flush();
      expect(h.request).not.toHaveBeenCalled();
      await h.setCameras([kitchen()]);
      await flush();
      expect(value(h.r.container, 'Speaker')).toBe('11 of 11');
    });
  });
});
