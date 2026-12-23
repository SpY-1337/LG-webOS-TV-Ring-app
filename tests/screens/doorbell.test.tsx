// @vitest-environment jsdom
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { useEffect } from 'preact/hooks';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { accept } from '../../src/legal/acceptance';
import { App } from '../../src/app/App';
import { DoorbellWatcher } from '../../src/app/DoorbellWatcher';
import { DoorbellPopup } from '../../src/screens/DoorbellPopup';
import { ScreenStack, useRouter } from '../../src/ui/router';
import type { Route, Router } from '../../src/ui/router';
import type { Camera } from '../../src/ring/types';
import type { DoorbellEvent } from '../../src/ring/dings';
import { afterPress, afterPressSync } from '../motionHelpers';
import { CAM_CAPS } from '../fakes/camera';

let hidden = false;
Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
const setHidden = (h: boolean) => act(() => { hidden = h; document.dispatchEvent(new Event('visibilitychange')); });

afterEach(() => { cleanup(); hidden = false; });
beforeEach(() => { accept(); (HTMLMediaElement.prototype as any).play = vi.fn(() => Promise.resolve()); });

const cam = (id: number, name: string, over: Partial<Camera> = {}): Camera => ({
  id, name, kind: 'doorbell', locationId: 'L1', isDoorbell: true, shared: false,
  batteryLife: null, hasBattery: false, hasSiren: false, sirenSecondsRemaining: 0, online: true, liveViewDisabled: false, encrypted: false, iconName: 'cameraFilled', signal: { rssi: null, level: null }, privacyCover: false, ...CAM_CAPS, ...over,
});

class FakePoller {
  started = 0; stopped = 0; cb: ((d: DoorbellEvent) => void) | null = null;
  start() { this.started++; }
  stop() { this.stopped++; }
  onDoorbell(cb: (d: DoorbellEvent) => void) { this.cb = cb; return () => { this.cb = null; }; }
  ring(cameraId: number, name = 'x') { act(() => { this.cb && this.cb({ dingId: 'd' + Math.random(), cameraId, cameraName: name }); }); }
  /** Several new dings from ONE poll response: delivered synchronously, in one go. */
  ringMany(ids: number[]) { act(() => { ids.forEach((cameraId) => this.cb && this.cb({ dingId: 'd' + Math.random(), cameraId, cameraName: 'x' })); }); }
}

/** A stand-in "multi-view" that counts its streams like the real screens do. */
const running = new Set<object>();
const count = () => running.size;
function FakeScreen(props: { active: boolean }) {
  useEffect(() => {
    if (!props.active) return;
    const me = {};
    running.add(me);
    return () => { running.delete(me); };
  }, [props.active]);
  return <div>screen</div>;
}

function setup(cameras: Camera[] = [cam(7, 'Front door'), cam(8, 'Garden')]) {
  running.clear();
  const poller = new FakePoller();
  const sessions: any[] = [];
  const createSession = vi.fn(() => {
    const s: any = { start: vi.fn(), stop: vi.fn(async () => {}), setAudio: vi.fn(), onChange: () => () => {}, stream: null };
    sessions.push(s);
    return s;
  });
  let router!: Router;
  const Grab = () => { router = useRouter(); return null; };
  const ctx = { client: {}, cameras, locations: [] } as unknown as AppContextValue;
  const r = render(
    <AppContext.Provider value={ctx}>
      <ScreenStack
        initial={{ name: 'multiview' }}
        render={(route: Route, active: boolean) =>
          route.name === 'doorbell'
            ? <DoorbellPopup active={active} cameraId={route.cameraId} cameraName={route.cameraName} createSession={createSession as any} />
            : <FakeScreen active={active} />}
      >
        <Grab />
        <DoorbellWatcher poller={poller as any} createSession={createSession as any} />
      </ScreenStack>
    </AppContext.Provider>,
  );
  /** The full view's sessions (with sound), not the bar's silent thumbnail. */
  const full = () => sessions.filter((_s, i) => (createSession.mock.calls[i] as any)[2].audio);
  return { r, poller, router: () => router, sessions, full, createSession };
}

/** Since Task 29 a doorbell press drops the bar first; OK on it opens the full-screen pop-up. */
async function open() {
  fireEvent.keyDown(document, { keyCode: 13 });
  await afterPress();
}

describe('doorbell pop-up', () => {
  it('shows the banner for the camera and the Back hint, with audio on and a mute button', async () => {
    const { r, poller, full } = setup();
    poller.ring(7);
    expect(r.queryByText('Press BACK to close')).toBeNull(); // the bar comes first
    await open();
    expect(r.getByText("Someone's at the Front door")).toBeTruthy();
    expect(r.getByText('Press BACK to close')).toBeTruthy();
    expect(full()).toHaveLength(1);
    expect(r.container.querySelector('#live-mute')).toBeTruthy(); // it is LiveView underneath
  });

  it('pushes over multi-view: its streams stop; Back restores it and they restart', async () => {
    const { r, poller, full } = setup();
    expect(count()).toBe(1);
    poller.ring(7);
    expect(count()).toBe(1); // under the bar, multi-view keeps playing
    await open();
    expect(count()).toBe(0);
    expect(full()).toHaveLength(1);
    fireEvent.keyDown(document, { keyCode: 461 }); // webOS Back
    expect(full()[0].stop).toHaveBeenCalled();
    expect(count()).toBe(1);
    expect(r.queryByText('Press BACK to close')).toBeNull();
  });

  it('ignores a ding for the camera already on top; replaces the pop-up for a different camera', async () => {
    const { r, poller, full } = setup();
    poller.ring(7);
    await open();
    poller.ring(7);
    expect(r.container.querySelector('.dbar')).toBeNull();
    expect(r.container.querySelectorAll('[data-route="doorbell"]')).toHaveLength(1);
    expect(full()).toHaveLength(1);
    poller.ring(8);
    await open();
    expect(r.container.querySelectorAll('[data-route="doorbell"]')).toHaveLength(1);
    expect(r.getByText("Someone's at the Garden")).toBeTruthy();
    fireEvent.keyDown(document, { keyCode: 461 });
    expect(count()).toBe(1); // straight back to multi-view
  });

  it('two dings for the same camera in one poll make one pop-up', async () => {
    const { r, poller, full, createSession } = setup();
    poller.ringMany([7, 7]);
    expect(r.container.querySelectorAll('.dbar')).toHaveLength(1);
    expect(createSession).toHaveBeenCalledTimes(1); // one silent thumbnail
    await open();
    expect(r.container.querySelectorAll('[data-route="doorbell"]')).toHaveLength(1);
    expect(full()).toHaveLength(1);
    fireEvent.keyDown(document, { keyCode: 461 });
    expect(count()).toBe(1);
    expect(r.container.querySelectorAll('[data-route]')).toHaveLength(1);
  });

  it('two dings for different cameras in one poll: the second replaces the first, depth unchanged', async () => {
    const { r, poller } = setup();
    poller.ringMany([7, 8]);
    expect(r.container.querySelectorAll('.dbar')).toHaveLength(1);
    await open();
    expect(r.container.querySelectorAll('[data-route]')).toHaveLength(2); // multi-view + one pop-up
    expect(r.getByText("Someone's at the Garden")).toBeTruthy();
    expect(r.queryByText("Someone's at the Front door")).toBeNull();
    fireEvent.keyDown(document, { keyCode: 461 });
    expect(count()).toBe(1);
  });

  it('uses the name from the ding when the camera is not in the list, then "the door"', () => {
    const { r, poller } = setup([]);
    poller.ring(99, 'Porch');
    expect(r.getByText("Someone's at the Porch")).toBeTruthy();
    const b = setup([]);
    b.poller.ring(98, '');
    expect(b.r.getByText("Someone's at the door")).toBeTruthy();
  });

  it('dismisses an open "Exit Ring?" (as No) before showing the pop-up', async () => {
    const { r, poller, router } = setup();
    let answer: boolean | null = null;
    act(() => { router().confirm('Exit Ring?').then((y) => { answer = y; }); });
    expect(r.getByText('Exit Ring?')).toBeTruthy();
    poller.ring(7);
    await act(async () => { await Promise.resolve(); });
    expect(answer).toBe(false);
    expect(r.queryByText('Exit Ring?')).toBeNull();
    await open();
    expect(r.getByText('Press BACK to close')).toBeTruthy();
  });
});

describe('App wiring', () => {
  const tokens = { getRefreshToken: () => 'rt' } as any;
  const client = () => ({
    refreshAccess: vi.fn(async () => 'a'),
    registerSession: vi.fn(async () => {}),
    request: vi.fn(async (url: string) => (url.indexOf('ring_devices') >= 0 ? { doorbots: [{ id: 7, description: 'Front door', kind: 'lpd_v2', location_id: 'L1' }], stickup_cams: [] } : { user_locations: [{ location_id: 'L1', name: 'Home' }] })),
    onLoggedOut: vi.fn(() => () => {}),
  }) as any;
  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

  it('polls only while logged in and visible', async () => {
    const poller = new FakePoller();
    render(<App client={client()} tokens={tokens} dingPoller={poller as any} />);
    expect(poller.started).toBe(0); // still loading, not logged in yet
    await flush();
    expect(poller.started).toBe(1);
    await setHidden(true);
    expect(poller.stopped).toBeGreaterThan(0);
    const before = poller.started;
    await setHidden(false);
    expect(poller.started).toBe(before + 1);
  });

  it('does not poll on the login screen', async () => {
    const poller = new FakePoller();
    render(<App client={client()} tokens={{ getRefreshToken: () => null } as any} dingPoller={poller as any} />);
    await flush();
    expect(poller.started).toBe(0);
  });
});

describe('doorbell banner auto-hide', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });
  const banner = (r: any) => r.container.querySelector('.doorbell-banner') as HTMLElement;

  it('stays visible for the first 8 s, then hides; a key press while hidden only reveals it', () => {
    const { r, poller } = setup();
    poller.ring(7);
    fireEvent.keyDown(document, { keyCode: 13 }); // Watch on the bar
    afterPressSync();
    act(() => { vi.advanceTimersByTime(7999); });
    expect(banner(r).classList.contains('is-hidden')).toBe(false);
    act(() => { vi.advanceTimersByTime(1); });
    expect(banner(r).classList.contains('is-hidden')).toBe(true);
    fireEvent.keyDown(document.body, { keyCode: 39 });
    expect(banner(r).classList.contains('is-hidden')).toBe(false);
    act(() => { vi.advanceTimersByTime(4000); });
    expect(banner(r).classList.contains('is-hidden')).toBe(true);
  });
});

// Final review, finding 8: a doorbell press for a camera the app does not know yet (added in the
// Ring app since the last device load) used to sit on "Connecting…" for ever.
describe('doorbell pop-up for a camera that is not in the list', () => {
  function setupMissing(found: Camera | null) {
    let cameras: Camera[] = [cam(7, 'Front door')];
    const createSession = vi.fn(() => ({ start: vi.fn(), stop: vi.fn(async () => {}), setAudio: vi.fn(), onChange: () => () => {}, stream: null, state: 'connecting' }));
    const reloadDevices = vi.fn(async () => {
      await Promise.resolve(); // like the real fetch, it answers later
      if (found) cameras = cameras.concat([found]);
      r.rerender(ui());
    });
    const ui = () => (
      <AppContext.Provider value={{ client: {}, cameras, locations: [], reloadDevices } as unknown as AppContextValue}>
        <ScreenStack
          initial={{ name: 'doorbell', cameraId: 9, cameraName: 'Side gate' }}
          render={(route: Route, active: boolean) => (
            <DoorbellPopup active={active} cameraId={(route as any).cameraId} cameraName={(route as any).cameraName} createSession={createSession as any} />
          )}
        />
      </AppContext.Provider>
    );
    const r = render(ui());
    return { r, reloadDevices, createSession };
  }
  const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

  it('reloads the devices once; still missing, it says so and starts nothing', async () => {
    const { r, reloadDevices, createSession } = setupMissing(null);
    await settle();
    expect(reloadDevices).toHaveBeenCalledTimes(1);
    expect(r.container.textContent).toContain("This camera isn't available right now.");
    expect(r.container.textContent).not.toContain('Connecting…');
    expect(r.container.textContent).toContain('Side gate');
    expect(createSession).not.toHaveBeenCalled();
    await settle();
    expect(reloadDevices).toHaveBeenCalledTimes(1);
  });

  it('a camera that the reload finds plays live as usual', async () => {
    const { r, reloadDevices, createSession } = setupMissing(cam(9, 'Side gate'));
    await settle();
    expect(reloadDevices).toHaveBeenCalledTimes(1);
    expect(createSession).toHaveBeenCalledTimes(1);
    expect((createSession.mock.results[0].value as any).start).toHaveBeenCalledTimes(1);
    expect(r.container.textContent).not.toContain("isn't available");
  });

  it('goes inactive while the reload is in flight, then returns: still missing, it says so (no stuck Connecting�)', async () => {
    let release: () => void = () => {};
    const reloadDevices = vi.fn(() => new Promise<void>((res) => { release = res; }));
    const createSession = vi.fn();
    const ui = (active: boolean) => (
      <AppContext.Provider value={{ client: {}, cameras: [cam(7, 'Front door')], locations: [], reloadDevices } as unknown as AppContextValue}>
        <ScreenStack
          initial={{ name: 'doorbell', cameraId: 9, cameraName: 'Side gate' }}
          render={() => <DoorbellPopup active={active} cameraId={9} cameraName="Side gate" createSession={createSession as any} />}
        />
      </AppContext.Provider>
    );
    const r = render(ui(true));
    await settle();
    expect(reloadDevices).toHaveBeenCalledTimes(1);
    r.rerender(ui(false));
    await settle();
    release();
    await settle();
    r.rerender(ui(true));
    await settle();
    expect(r.container.textContent).toContain("This camera isn't available right now.");
    expect(r.container.textContent).not.toContain('Connecting…');
    expect(createSession).not.toHaveBeenCalled();
  });
});
