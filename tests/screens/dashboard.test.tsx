// @vitest-environment jsdom
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { Dashboard } from '../../src/screens/Dashboard';
import { ICONS } from '../../src/ui/icons';
import { ScreenStack, useRouter } from '../../src/ui/router';
import type { Router } from '../../src/ui/router';
import type { Route } from '../../src/ui/router';
import type { Camera, Location } from '../../src/ring/types';
import { afterPress, afterPressSync } from '../motionHelpers';
import { CAM_CAPS } from '../fakes/camera';

afterEach(() => { cleanup(); vi.useRealTimers(); });

const cam = (id: number, over: Partial<Camera> = {}): Camera => ({
  id, name: 'Cam ' + id, kind: 'stickup_cam', locationId: 'L1', isDoorbell: false, shared: false,
  batteryLife: null, hasBattery: false, hasSiren: false, sirenSecondsRemaining: 0, online: true, liveViewDisabled: false, encrypted: false, iconName: 'cameraFilled', signal: { rssi: null, level: null }, privacyCover: false, ...CAM_CAPS, ...over,
});

function setup(locations: Location[], opts: { snap?: (id: number) => string | null } = {}) {
  const snapshots = { get: vi.fn(opts.snap || (() => null)), hasFailed: () => false, refresh: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}) };
  const ctx = { locations, cameras: locations.reduce((a: Camera[], l) => a.concat(l.cameras), []), snapshots } as unknown as AppContextValue;
  const pushed: Route[] = [];
  const Covering = () => null;
  const r = render(
    <AppContext.Provider value={ctx}>
      <ScreenStack
        initial={{ name: 'dashboard' }}
        render={(route, active) => {
          if (route.name === 'dashboard') return <Dashboard active={active} />;
          pushed.push(route);
          return <Covering />;
        }}
      />
    </AppContext.Provider>,
  );
  return { r, snapshots, pushed };
}

describe('Dashboard', () => {
  it('renders cards in location and camera order; two locations get headers', () => {
    const { r } = setup([
      { id: 'L1', name: 'Home', cameras: [cam(1), cam(2)] },
      { id: 'L2', name: 'Cabin', cameras: [cam(3)] },
    ]);
    const names = Array.from(r.container.querySelectorAll('.cam-name')).map((e) => e.textContent);
    expect(names).toEqual(['Cam 1', 'Cam 2', 'Cam 3']);
    const heads = Array.from(r.container.querySelectorAll('.loc-head')).map((e) => e.textContent);
    expect(heads).toEqual(['Home', 'Cabin']);
  });

  it('a single location has no header', () => {
    const { r } = setup([{ id: 'L1', name: 'Home', cameras: [cam(1)] }]);
    expect(r.container.querySelector('.loc-head')).toBeNull();
  });

  it('has the top bar buttons', () => {
    const { r } = setup([{ id: 'L1', name: 'Home', cameras: [cam(1)] }]);
    expect(r.getByText('Multi-view')).toBeTruthy();
    expect(r.getByText('History')).toBeTruthy();
    expect(r.getByText('Settings')).toBeTruthy();
  });

  it('shows the snapshot, or the camera icon when there is none', () => {
    const { r } = setup([{ id: 'L1', name: 'Home', cameras: [cam(1), cam(2)] }], { snap: (id) => (id === 1 ? 'blob:x' : null) });
    const imgs = r.container.querySelectorAll('img.cam-snap');
    expect(imgs.length).toBe(1);
    expect(imgs[0].getAttribute('src')).toBe('blob:x');
    // Task 19: the camera glyph is the outline until its card is focused (card 2 is not).
    expect(r.container.querySelectorAll('.cam-card')[1].querySelector('.cam-placeholder')!.textContent).toBe(ICONS.camera);
  });

  // ---- Task 19: motion and icon polish ----

  // The cascade sits on a wrapper: an animation's transform would override the card's focus scale.
  it('cards cascade in: each carries its index', () => {
    const { r } = setup([{ id: 'L1', name: 'Home', cameras: [cam(1), cam(2), cam(3)] }]);
    const cards = Array.from(r.container.querySelectorAll('.cam-cell')) as HTMLElement[];
    expect(cards.map((c) => c.firstElementChild!.className)).toEqual(['cam-card focused', 'cam-card', 'cam-card']);
    expect(cards.map((c) => c.classList.contains('cascade'))).toEqual([true, true, true]);
    expect(cards.map((c) => c.style.getPropertyValue('--i'))).toEqual(['0', '1', '2']);
  });

  it('the index runs on across locations and stops after 10 cards', () => {
    const many = (from: number, n: number) => Array.from({ length: n }, (_x, k) => cam(from + k));
    const { r } = setup([
      { id: 'L1', name: 'Home', cameras: many(1, 6) },
      { id: 'L2', name: 'Cabin', cameras: many(20, 6) },
    ]);
    const cards = Array.from(r.container.querySelectorAll('.cam-cell')) as HTMLElement[];
    expect(cards.map((c) => c.style.getPropertyValue('--i'))).toEqual(['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '', '']);
    expect(cards[10].classList.contains('cascade')).toBe(false);
  });

  it('the focused card swaps to the filled camera glyph', () => {
    const { r } = setup([{ id: 'L1', name: 'Home', cameras: [cam(1), cam(2)] }]);
    const cards = r.container.querySelectorAll('.cam-card');
    expect(cards[0].className).toContain('focused');
    expect(cards[0].querySelector('.cam-placeholder')!.textContent).toBe(ICONS.cameraFilled);
    expect(cards[1].querySelector('.cam-placeholder')!.textContent).toBe(ICONS.camera);
    act(() => { fireEvent.mouseEnter(cards[1]); });
    expect(cards[0].querySelector('.cam-placeholder')!.textContent).toBe(ICONS.camera);
    expect(cards[1].querySelector('.cam-placeholder')!.textContent).toBe(ICONS.cameraFilled);
  });

  it('top bar buttons carry icons; the focused one swaps to the filled glyph where the font has one', () => {
    const { r } = setup([{ id: 'L1', name: 'Home', cameras: [cam(1)] }]);
    const icon = (id: string) => r.container.querySelector('#' + id + ' .rs-icon')!.textContent;
    expect(icon('dash-multiview')).toBe(ICONS.gridViewOutline);
    expect(icon('dash-history')).toBe(ICONS.alerts);
    expect(icon('dash-settings')).toBe(ICONS.settingsGear);
    act(() => { fireEvent.mouseEnter(r.container.querySelector('#dash-multiview')!); });
    expect(icon('dash-multiview')).toBe(ICONS.gridView);
    act(() => { fireEvent.mouseEnter(r.container.querySelector('#dash-history')!); });
    expect(icon('dash-history')).toBe(ICONS.alertsFilled);
    expect(icon('dash-multiview')).toBe(ICONS.gridViewOutline);
  });

  it('battery glyph follows the level', () => {
    const levels: Array<[number, keyof typeof ICONS]> = [[5, 'battery0'], [10, 'battery0'], [11, 'battery20'], [35, 'battery20'], [50, 'battery50'], [65, 'battery50'], [80, 'battery80'], [90, 'battery80'], [91, 'battery100']];
    for (const [lvl, icon] of levels) {
      const { r } = setup([{ id: 'L1', name: 'Home', cameras: [cam(1, { batteryLife: lvl, hasBattery: true })] }]);
      expect(r.container.querySelector('.cam-battery')!.textContent).toBe(ICONS[icon]);
      cleanup();
    }
    const { r } = setup([{ id: 'L1', name: 'Home', cameras: [cam(1)] }]);
    expect(r.container.querySelector('.cam-battery')).toBeNull();
  });

  it('no battery icon on a camera that has a level but is not a real battery camera', () => {
    const { r } = setup([{ id: 'L1', name: 'Home', cameras: [cam(1, { batteryLife: 100, hasBattery: false })] }]);
    expect(r.container.querySelector('.cam-battery')).toBeNull();
  });

  it('offline and encrypted badges', () => {
    const { r } = setup([{ id: 'L1', name: 'Home', cameras: [cam(1, { online: false, encrypted: true }), cam(2)] }]);
    expect(r.container.querySelectorAll('.cam-offline').length).toBe(1);
    expect(r.getByText('Offline')).toBeTruthy();
    expect(r.container.querySelectorAll('.cam-lock').length).toBe(1);
  });

  it('OK on the focused card opens its live view', async () => {
    const { r, pushed } = setup([{ id: 'L1', name: 'Home', cameras: [cam(7), cam(8)] }]);
    act(() => { (r.container.querySelectorAll('.cam-card')[1] as HTMLElement).click(); });
    await afterPress(); // Task 19: the press squash comes first
    expect(pushed.some((p) => p.name === 'live' && (p as any).cameraId === 8)).toBe(true);
  });

  it('top bar buttons push their routes', async () => {
    const { r, pushed } = setup([{ id: 'L1', name: 'Home', cameras: [cam(1)] }]);
    act(() => { (r.getByText('History') as HTMLElement).click(); });
    await afterPress(); // Task 19: the press squash comes first
    expect(pushed.some((p) => p.name === 'history')).toBe(true);
  });

  it('Multi-view asks how to watch (multiviewChoice), not straight to Multi-view', async () => {
    const { r, pushed } = setup([{ id: 'L1', name: 'Home', cameras: [cam(1)] }]);
    act(() => { (r.getByText('Multi-view') as HTMLElement).click(); });
    await afterPress();
    expect(pushed.map((p) => p.name)).toEqual(['multiviewChoice']);
  });

  it('refreshes snapshots now and every 60 s while active', () => {
    vi.useFakeTimers();
    const { snapshots } = setup([{ id: 'L1', name: 'Home', cameras: [cam(1), cam(2)] }]);
    expect(snapshots.refresh).toHaveBeenCalledTimes(1);
    expect(snapshots.refresh).toHaveBeenCalledWith([1, 2]);
    act(() => { vi.advanceTimersByTime(60000); });
    expect(snapshots.refresh).toHaveBeenCalledTimes(2);
  });

  it('does not fetch while inactive, and stops the timer when it goes inactive', () => {
    vi.useFakeTimers();
    const { r, snapshots, pushed } = setup([{ id: 'L1', name: 'Home', cameras: [cam(1)] }]);
    expect(snapshots.refresh).toHaveBeenCalledTimes(1);
    act(() => { (r.container.querySelector('.cam-card') as HTMLElement).click(); });
    afterPressSync(); // Task 19: the press squash comes first
    expect(pushed.length).toBe(1);
    act(() => { vi.advanceTimersByTime(180000); });
    expect(snapshots.refresh).toHaveBeenCalledTimes(1);
  });

  it('never fetches when mounted inactive', () => {
    vi.useFakeTimers();
    const snapshots = { get: () => null, hasFailed: () => false, refresh: vi.fn(async () => {}), subscribe: () => () => {} };
    const ctx = { locations: [{ id: 'L1', name: 'H', cameras: [cam(1)] }], cameras: [cam(1)], snapshots } as unknown as AppContextValue;
    render(<AppContext.Provider value={ctx}><ScreenStack initial={{ name: 'settings' }} render={(route, active) => <Dashboard active={false} />} /></AppContext.Provider>);
    act(() => { vi.advanceTimersByTime(120000); });
    expect(snapshots.refresh).not.toHaveBeenCalled();
  });
});

describe('Dashboard signal, privacy cover and device refresh', () => {
  function setup3(cams: Camera[], opts: { failed?: (id: number) => boolean; snap?: (id: number) => string | null } = {}) {
    const snapshots = { get: vi.fn(opts.snap || (() => null)), hasFailed: vi.fn(opts.failed || (() => false)), refresh: vi.fn(async () => {}), subscribe: vi.fn(() => () => {}) };
    const reloadDevices = vi.fn(async () => {});
    const ctx = { locations: [{ id: 'L1', name: 'Home', cameras: cams }], cameras: cams, snapshots, reloadDevices } as unknown as AppContextValue;
    const r = render(
      <AppContext.Provider value={ctx}>
        <ScreenStack initial={{ name: 'dashboard' }} render={(route, active) => (route.name === 'dashboard' ? <Dashboard active={active} /> : null)} />
      </AppContext.Provider>,
    );
    return { r, reloadDevices };
  }

  it('shows an icon-only Wi-Fi badge per card', () => {
    const { r } = setup3([cam(1, { signal: { rssi: -50, level: 'strong' } }), cam(2)]);
    const badges = r.container.querySelectorAll('.cam-card .signal');
    expect(badges.length).toBe(1);
    expect(badges[0].textContent).toBe(ICONS.wifi4);
  });

  it('closed cover shows lock and label', () => {
    const { r } = setup3([cam(1, { privacyCover: true })]);
    expect(r.getByText('Privacy Cover is Closed')).toBeTruthy();
    expect(r.container.querySelector('.cam-cover')!.textContent).toContain(ICONS.lock);
  });

  it('heuristic label only when open cover, online, no snapshot and the fetch failed', () => {
    const text = 'No snapshot. The privacy cover may be closed.';
    expect(setup3([cam(1)], { failed: () => true }).r.queryByText(text)).toBeTruthy();
    cleanup();
    expect(setup3([cam(1)], { failed: () => false }).r.queryByText(text)).toBeNull();
    cleanup();
    expect(setup3([cam(1)], { failed: () => true, snap: () => 'blob:x' }).r.queryByText(text)).toBeNull();
    cleanup();
    expect(setup3([cam(1, { online: false })], { failed: () => true }).r.queryByText(text)).toBeNull();
    cleanup();
    expect(setup3([cam(1, { privacyCover: true })], { failed: () => true }).r.queryByText(text)).toBeNull();
  });

  it('reloads devices every 300 s only while active', () => {
    vi.useFakeTimers();
    const { r, reloadDevices } = setup3([cam(1)]);
    act(() => { vi.advanceTimersByTime(299999); });
    expect(reloadDevices).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(reloadDevices).toHaveBeenCalledTimes(1);
    act(() => { vi.advanceTimersByTime(300000); });
    expect(reloadDevices).toHaveBeenCalledTimes(2);
    act(() => { (r.container.querySelector('.cam-card') as HTMLElement).click(); });
    afterPressSync(); // Task 19: the press squash comes first
    act(() => { vi.advanceTimersByTime(900000); });
    expect(reloadDevices).toHaveBeenCalledTimes(2);
  });

  it('a failing reload does not break the timer', async () => {
    vi.useFakeTimers();
    const { reloadDevices } = setup3([cam(1)]);
    reloadDevices.mockRejectedValueOnce(new Error('429'));
    await act(async () => { vi.advanceTimersByTime(300000); });
    await act(async () => { vi.advanceTimersByTime(300000); });
    expect(reloadDevices).toHaveBeenCalledTimes(2);
  });
});

// Final review, finding 4: a covered Dashboard (Live, Multi-view, Settings on top) must not
// re-render and repoint its hidden <img> tags each time a snapshot arrives. It catches up when
// it is on top again.
describe('Dashboard while another screen covers it', () => {
  it('ignores new snapshots while covered and shows the latest once it is back on top', () => {
    const urls: { [id: number]: string } = { 1: 'blob:a' };
    const listeners: Array<() => void> = [];
    const snapshots = {
      get: (id: number) => urls[id] || null,
      hasFailed: () => false,
      refresh: vi.fn(async () => {}),
      subscribe: (cb: () => void) => { listeners.push(cb); return () => { listeners.splice(listeners.indexOf(cb), 1); }; },
      set(id: number, url: string) { urls[id] = url; listeners.slice().forEach((l) => l()); },
    };
    const locations: Location[] = [{ id: 'L1', name: 'Home', cameras: [cam(1)] }];
    const ctx = { locations, cameras: locations[0].cameras, snapshots, reloadDevices: vi.fn(async () => {}) } as unknown as AppContextValue;
    let router!: Router;
    const Grab = () => { router = useRouter(); return null; };
    const r = render(
      <AppContext.Provider value={ctx}>
        <ScreenStack initial={{ name: 'dashboard' }} render={(route, active) => (route.name === 'dashboard' ? <Dashboard active={active} /> : <div />)}>
          <Grab />
        </ScreenStack>
      </AppContext.Provider>,
    );
    const src = () => (r.container.querySelector('img.cam-snap') as HTMLImageElement).getAttribute('src');
    expect(src()).toBe('blob:a');
    act(() => router.push({ name: 'live', cameraId: 1 }));
    expect(listeners).toHaveLength(0);
    act(() => snapshots.set(1, 'blob:b'));
    expect(src()).toBe('blob:a');
    act(() => router.pop());
    expect(src()).toBe('blob:b');
    act(() => snapshots.set(1, 'blob:c'));
    expect(src()).toBe('blob:c');
  });
});
