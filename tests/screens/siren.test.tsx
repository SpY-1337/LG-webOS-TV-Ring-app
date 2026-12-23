// @vitest-environment jsdom
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { LiveView } from '../../src/screens/LiveView';
import { DoorbellPopup } from '../../src/screens/DoorbellPopup';
import { ScreenStack } from '../../src/ui/router';
import type { Camera } from '../../src/ring/types';
import { afterPress } from '../motionHelpers';
import { resetSirenState } from '../../src/ring/sirenState';
import type { LiveState, Unavailable } from '../../src/live/liveSession';
import { CAM_CAPS } from '../fakes/camera';

const URL_ON = 'https://api.ring.com/clients_api/doorbots/7/siren_on';
const URL_OFF = 'https://api.ring.com/clients_api/doorbots/7/siren_off';

beforeEach(() => {
  resetSirenState();
  vi.useFakeTimers();
  (HTMLMediaElement.prototype as any).play = vi.fn(() => Promise.resolve());
  (HTMLMediaElement.prototype as any).pause = vi.fn();
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

const cam = (over: Partial<Camera> = {}): Camera => ({
  id: 7, name: 'Kitchen', kind: 'stickup_cam_mini', locationId: 'L1', isDoorbell: false, shared: false,
  batteryLife: null, hasBattery: false, hasSiren: true, sirenSecondsRemaining: 0, online: true, liveViewDisabled: false, encrypted: false,
  iconName: 'camera', signal: { rssi: null, level: null }, privacyCover: false, ...CAM_CAPS, ...over,
});

function setup(opts: { camera?: Camera; popup?: boolean; request?: (url: string, init: any) => Promise<unknown> } = {}) {
  const request = vi.fn(opts.request || (async () => ({})));
  const reloadDevices = vi.fn(async () => {});
  /** Sessions that can announce a state (e.g. `unavailable`) like LiveSession. */
  const sessions: Array<{ emit: (st: LiveState, r?: Unavailable) => void }> = [];
  const createSession = vi.fn(() => {
    let listeners: Array<(st: LiveState, r?: Unavailable) => void> = [];
    const s: any = {
      start: vi.fn(), stop: vi.fn(async () => {}), setAudio: vi.fn(), stream: null,
      onChange: (cb: (st: LiveState, r?: Unavailable) => void) => { listeners.push(cb); return () => { listeners = listeners.filter((l) => l !== cb); }; },
      emit: (st: LiveState, r?: Unavailable) => listeners.slice().forEach((l) => l(st, r)),
    };
    sessions.push(s);
    return s;
  });
  const ui = (camera: Camera | null) => {
  const ctx = { client: { request }, cameras: camera ? [camera] : [], locations: [], reloadDevices } as unknown as AppContextValue;
  return (
    <AppContext.Provider value={ctx}>
      <ScreenStack
        initial={{ name: 'live', cameraId: 7 }}
        render={(_route, active) => opts.popup
          ? <DoorbellPopup active={active} cameraId={7} createSession={createSession} />
          : <LiveView active={active} cameraId={7} createSession={createSession} />}
      />
    </AppContext.Provider>
  );
  };
  const r = render(ui(opts.camera || cam()));
  /** A device reload: the same camera, as a new object with new Ring data. */
  const reload = (camera: Camera | null) => act(() => { r.rerender(ui(camera)); });
  return { r, request, reloadDevices, reload, sessions };
}

const q = (r: ReturnType<typeof render>, sel: string) => r.container.querySelector(sel) as HTMLElement | null;
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const tick = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
const key = (k: string, keyCode: number) => act(() => { fireEvent.keyDown(document, { key: k, keyCode }); });

async function soundIt(h: ReturnType<typeof setup>) {
  fireEvent.click(q(h.r, '#live-siren')!);
  await afterPress();
  fireEvent.click(q(h.r, '#dialog-yes')!);
  await afterPress();
  await flush();
}

describe('siren button', () => {
  it('shows only for cameras with a siren', () => {
    expect(q(setup().r, '#live-siren')).toBeTruthy();
    cleanup();
    expect(q(setup({ camera: cam({ hasSiren: false }) }).r, '#live-siren')).toBeNull();
  });

  it('is in the doorbell pop-up when that camera has a siren, and absent when it has none', () => {
    expect(q(setup({ popup: true }).r, '#live-siren')).toBeTruthy();
    cleanup();
    expect(q(setup({ popup: true, camera: cam({ hasSiren: false, isDoorbell: true }) }).r, '#live-siren')).toBeNull();
  });

  it('OK asks first, with the camera name; No is pre-selected and No sends nothing', async () => {
    const h = setup();
    fireEvent.click(q(h.r, '#live-siren')!);
    await afterPress();
    expect(h.r.container.textContent).toContain('Sound the siren on Kitchen? It is very loud.');
    expect(q(h.r, '#dialog-no')!.classList.contains('focused')).toBe(true);
    fireEvent.click(q(h.r, '#dialog-no')!);
    await afterPress();
    await flush();
    expect(h.request).not.toHaveBeenCalled();
    expect(q(h.r, '#live-siren')!.textContent).not.toContain('Stop');
    expect(q(h.r, '.siren-banner')).toBeNull();
  });

  // Final review 2, item 3: the auto-hide must not run (and eat a key) while the question is open.
  it('5 s into the question, one Enter answers it (the controls do not hide under the dialog)', async () => {
    const h = setup();
    fireEvent.click(q(h.r, '#live-siren')!);
    await afterPress();
    expect(q(h.r, '.dialog-scrim')).toBeTruthy();
    await tick(5000);
    expect(q(h.r, '.live')!.getAttribute('data-controls')).toBe('visible');
    key('Enter', 13); // No is focused
    await afterPress();
    await flush();
    expect(q(h.r, '.dialog-scrim')).toBeNull();
    expect(h.request).not.toHaveBeenCalled();
    // with the question gone the controls hide again as usual
    await tick(4000);
    expect(q(h.r, '.live')!.getAttribute('data-controls')).toBe('hidden');
  });

  it('5 s into the question, an arrow key reaches the dialog (not held back to reveal the controls)', async () => {
    const h = setup();
    fireEvent.click(q(h.r, '#live-siren')!);
    await afterPress();
    await tick(5000);
    const seen = vi.fn();
    document.addEventListener('keydown', seen); // bubble phase, like the dialog's focus handling
    try {
      key('ArrowLeft', 37);
      expect(seen).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener('keydown', seen);
    }
    expect(q(h.r, '.dialog-scrim')).toBeTruthy();
  });

  it('Yes sends siren_on, shows the banner at 30, and Stop siren takes focus', async () => {
    const h = setup();
    await soundIt(h);
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.request).toHaveBeenCalledWith(URL_ON, { method: 'PUT' });
    expect(q(h.r, '.siren-banner')!.textContent).toContain('Siren on');
    expect(q(h.r, '.siren-banner')!.textContent).toContain('30');
    expect(q(h.r, '#siren-stop')!.textContent).toContain('Stop siren');
    expect(q(h.r, '#siren-stop')!.classList.contains('focused')).toBe(true);
  });

  it('counts down each second', async () => {
    const h = setup();
    await soundIt(h);
    await tick(5000);
    expect(q(h.r, '.siren-banner')!.textContent).toContain('25');
  });

  it('Stop siren sends siren_off and clears the banner', async () => {
    const h = setup();
    await soundIt(h);
    fireEvent.click(q(h.r, '#siren-stop')!);
    await afterPress();
    await flush();
    expect(h.request).toHaveBeenLastCalledWith(URL_OFF, { method: 'PUT' });
    expect(q(h.r, '.siren-banner')).toBeNull();
    expect(q(h.r, '#live-siren')!.textContent).not.toContain('Stop');
  });

  it('at 30 s the state returns to normal and the devices are reloaded', async () => {
    const h = setup();
    await soundIt(h);
    await tick(29000);
    expect(q(h.r, '.siren-banner')).toBeTruthy();
    expect(h.reloadDevices).toHaveBeenCalledTimes(1); // the one on entry
    await tick(1000);
    expect(q(h.r, '.siren-banner')).toBeNull();
    expect(q(h.r, '#live-siren')!.textContent).not.toContain('Stop');
    expect(h.reloadDevices).toHaveBeenCalledTimes(2);
  });

  it('the controls and banner never auto-hide while the siren is on', async () => {
    const h = setup();
    await soundIt(h);
    await tick(10000);
    expect(q(h.r, '.cb')!.className).not.toContain('is-hidden');
    expect(q(h.r, '.siren-banner')!.className).not.toContain('is-hidden');
    expect(q(h.r, '.live')!.getAttribute('data-controls')).toBe('visible');
  });

  it('a failed siren_on shows the message and restores the button', async () => {
    const h = setup({ request: async () => { throw new Error('no'); } });
    await soundIt(h);
    expect(h.r.container.textContent).toContain("Ring couldn't sound the siren.");
    expect(q(h.r, '.siren-banner')).toBeNull();
    expect(q(h.r, '#live-siren')!.textContent).not.toContain('Stop');
  });

  it('a failed siren_off shows the message and keeps Stop siren', async () => {
    let n = 0;
    const h = setup({ request: async () => { if (++n > 1) throw new Error('no'); return {}; } });
    await soundIt(h);
    fireEvent.click(q(h.r, '#siren-stop')!);
    await afterPress();
    await flush();
    expect(h.r.container.textContent).toContain("Ring couldn't stop the siren.");
    expect(q(h.r, '#siren-stop')!.textContent).toContain('Stop siren');
    expect(q(h.r, '.siren-banner')).toBeTruthy();
  });

  it('a siren already sounding in the Ring data starts in the on state', () => {
    const h = setup({ camera: cam({ sirenSecondsRemaining: 12 }) });
    expect(q(h.r, '.siren-banner')!.textContent).toContain('12');
    expect(q(h.r, '#siren-stop')!.textContent).toContain('Stop siren');
  });

  it('leaving and coming back while it still sounds shows the banner and a focused Stop siren', async () => {
    const h = setup();
    await soundIt(h);
    await tick(10000);
    h.r.unmount();
    const h2 = setup(); // Ring data in the camera object is stale (0 seconds)
    expect(q(h2.r, '.siren-banner')!.textContent).toContain('20');
    expect(q(h2.r, '#siren-stop')!.textContent).toContain('Stop siren');
    expect(q(h2.r, '#siren-stop')!.classList.contains('focused')).toBe(true);
    expect(h2.reloadDevices).toHaveBeenCalled(); // asked Ring on entry
  });

  it('after the 30 s have passed, coming back shows a quiet Siren button', async () => {
    const h = setup();
    await soundIt(h);
    await tick(31000);
    h.r.unmount();
    const h2 = setup();
    expect(q(h2.r, '.siren-banner')).toBeNull();
    expect(q(h2.r, '#live-siren')!.textContent).not.toContain('Stop');
  });

  it('a stale Ring reading just after a stop does not turn the siren back on; a fresh one later does', async () => {
    const h = setup();
    await soundIt(h);
    fireEvent.click(q(h.r, '#siren-stop')!);
    await afterPress();
    await flush();
    expect(q(h.r, '.siren-banner')).toBeNull();
    await tick(3000);
    h.reload(cam({ sirenSecondsRemaining: 25 }));
    expect(q(h.r, '.siren-banner')).toBeNull();
    expect(q(h.r, '#live-siren')!.textContent).not.toContain('Stop');
    await tick(8000); // 11 s after the stop
    h.reload(cam({ sirenSecondsRemaining: 25 }));
    expect(q(h.r, '.siren-banner')!.textContent).toContain('25');
  });

  // Final 2b: no false "Siren on" from stale Ring data.
  it('an old list (25 s, loaded 60 s ago) plus a reload saying 0 shows no banner and no Stop siren', async () => {
    const h = setup({ camera: cam({ sirenSecondsRemaining: 25, loadedAt: Date.now() - 60000 }) });
    expect(q(h.r, '.siren-banner')).toBeNull();
    h.reload(cam({ sirenSecondsRemaining: 0, loadedAt: Date.now() }));
    await flush();
    expect(q(h.r, '.siren-banner')).toBeNull();
    expect(q(h.r, '#siren-stop')).toBeNull();
    expect(q(h.r, '#live-siren')!.textContent).not.toContain('Stop');
  });

  it('a siren seeded by recent Ring data is cleared by a fresh reload saying 0', async () => {
    const h = setup({ camera: cam({ sirenSecondsRemaining: 25, loadedAt: Date.now() - 2000 }) });
    expect(q(h.r, '.siren-banner')).toBeTruthy();
    h.reload(cam({ sirenSecondsRemaining: 0, loadedAt: Date.now() }));
    await flush();
    expect(q(h.r, '.siren-banner')).toBeNull();
    expect(q(h.r, '#siren-stop')).toBeNull();
  });

  it('a fresh reload saying 20 shows the banner', async () => {
    const h = setup({ camera: cam({ sirenSecondsRemaining: 0, loadedAt: Date.now() - 60000 }) });
    expect(q(h.r, '.siren-banner')).toBeNull();
    h.reload(cam({ sirenSecondsRemaining: 20, loadedAt: Date.now() }));
    await flush();
    expect(q(h.r, '.siren-banner')!.textContent).toContain('20');
  });

  it('a siren sounded here stays visible after leaving and re-entering, even if a reload says 0', async () => {
    const h = setup();
    await soundIt(h);
    h.r.unmount();
    const h2 = setup({ camera: cam({ loadedAt: Date.now() - 60000 }) });
    expect(q(h2.r, '.siren-banner')).toBeTruthy();
    h2.reload(cam({ sirenSecondsRemaining: 0, loadedAt: Date.now() }));
    await flush();
    expect(q(h2.r, '.siren-banner')).toBeTruthy();
    expect(q(h2.r, '#siren-stop')).toBeTruthy();
  });

  it('after Stop siren the Siren button has focus', async () => {
    const h = setup();
    await soundIt(h);
    fireEvent.click(q(h.r, '#siren-stop')!);
    await afterPress();
    await flush();
    await tick(50); // the new Siren button registers after the paint
    expect(q(h.r, '#live-siren')!.textContent).not.toContain('Stop');
    expect(q(h.r, '#live-siren')!.classList.contains('focused')).toBe(true);
    expect(q(h.r, '#live-pause')!.classList.contains('focused')).toBe(false);
  });

  it('an error message goes after a few seconds, and on a later success', async () => {
    let fail = true;
    const h = setup({ request: async () => { if (fail) throw new Error('no'); return {}; } });
    await soundIt(h);
    expect(q(h.r, '.siren-error')).toBeTruthy();
    await tick(5100);
    expect(q(h.r, '.siren-error')).toBeNull();
    await soundIt(h);
    expect(q(h.r, '.siren-error')).toBeTruthy();
    fail = false;
    await soundIt(h);
    expect(q(h.r, '.siren-error')).toBeNull();
    expect(q(h.r, '.siren-banner')).toBeTruthy();
  });
});

/**
 * Final review 2, item 1: while the siren sounds a focusable Stop siren is always on screen, whatever
 * the stream is doing (stopped with the remote's Stop key, or unavailable), and it takes the focus
 * ahead of the big Play, Try again and Check again. One OK silences it.
 */
describe('Stop siren is always reachable while the siren sounds', () => {
  const focusedId = (r: ReturnType<typeof render>) => { const el = q(r, '.focused'); return el ? el.id : null; };
  const longFlush = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });
  const stopSirenCount = (r: ReturnType<typeof render>) =>
    (Array.prototype.slice.call(r.container.querySelectorAll('button')) as HTMLElement[]).filter((b) => (b.textContent || '').indexOf('Stop siren') >= 0).length;
  /** Stop siren is shown once and focused; one OK (Enter) sends siren_off and clears it. */
  async function stopsWithOneOk(h: ReturnType<typeof setup>) {
    expect(q(h.r, '#siren-stop')!.textContent).toBe('Stop siren');
    expect(stopSirenCount(h.r)).toBe(1);
    expect(focusedId(h.r)).toBe('siren-stop');
    const before = h.request.mock.calls.length;
    key('Enter', 13);
    await longFlush();
    expect(h.request.mock.calls.length).toBe(before + 1);
    expect(h.request).toHaveBeenLastCalledWith(URL_OFF, { method: 'PUT' });
    expect(q(h.r, '.siren-banner')).toBeNull();
    expect(q(h.r, '#siren-stop')).toBeNull();
  }

  it('with the stream playing there is one Stop siren (in the banner), and the bar has no Siren button meanwhile', async () => {
    const h = setup();
    await soundIt(h);
    expect(stopSirenCount(h.r)).toBe(1);
    expect(q(h.r, '.cb #live-siren')).toBeNull();
    await stopsWithOneOk(h);
    // the bar's Siren button is back, with the focus
    expect(q(h.r, '#live-siren')!.textContent).toBe('Siren');
    expect(focusedId(h.r)).toBe('live-siren');
  });

  it("the remote's Stop key while the siren sounds: the stream stops, Stop siren stays focused and one OK silences it", async () => {
    const h = setup();
    await soundIt(h);
    key('MediaStop', 413);
    expect(q(h.r, '.live-play')).toBeTruthy();
    expect(q(h.r, '.cb')).toBeNull();
    expect(q(h.r, '.siren-banner')).toBeTruthy();
    await stopsWithOneOk(h);
    expect(focusedId(h.r)).toBe('live-play');
  });

  it('the stopped state: a siren picked up from Ring data shows Stop siren, focused ahead of the big Play', async () => {
    const h = setup();
    key('MediaStop', 413);
    expect(focusedId(h.r)).toBe('live-play');
    expect(q(h.r, '#siren-stop')).toBeNull();
    h.reload(cam({ sirenSecondsRemaining: 20 }));
    expect(q(h.r, '.siren-banner')!.textContent).toContain('20');
    await stopsWithOneOk(h);
  });

  const REASONS: Array<[Unavailable, string | null]> = [
    ['error', 'live-retry'],
    ['offline', null],
    ['privacyCover', 'live-recheck'],
    ['encrypted', null],
    ['liveViewDisabled', null],
  ];
  for (const [reason, other] of REASONS) {
    it('unavailable (' + reason + "): Stop siren shows, takes the focus ahead of the screen's own button, and one OK silences it", async () => {
      const h = setup({ camera: cam({ sirenSecondsRemaining: 20 }) });
      act(() => h.sessions[0].emit('unavailable', reason));
      expect(q(h.r, '.live-unavailable')).toBeTruthy();
      if (other) expect(q(h.r, '#' + other)).toBeTruthy();
      await stopsWithOneOk(h);
      if (other) expect(focusedId(h.r)).toBe(other);
    });
  }

  it('a siren picked up from Ring data on an unavailable camera shows Stop siren, focused ahead of Try again', async () => {
    const h = setup();
    act(() => h.sessions[0].emit('unavailable', 'error'));
    expect(focusedId(h.r)).toBe('live-retry');
    expect(q(h.r, '#siren-stop')).toBeNull();
    h.reload(cam({ sirenSecondsRemaining: 18 }));
    expect(q(h.r, '.siren-banner')!.textContent).toContain('18');
    await stopsWithOneOk(h);
    expect(focusedId(h.r)).toBe('live-retry');
  });

  it('an offline camera whose Ring data says the siren sounds (e.g. on a reload) shows Stop siren', async () => {
    const h = setup({ camera: cam({ online: false, sirenSecondsRemaining: 15 }) });
    act(() => h.sessions[0].emit('unavailable', 'offline'));
    expect(q(h.r, '.live-message')!.textContent).toBe('This camera is offline.');
    await stopsWithOneOk(h);
  });

  it('unavailable: a failed stop says so and keeps Stop siren', async () => {
    const h = setup({ camera: cam({ sirenSecondsRemaining: 20 }), request: async (url) => { if (url === URL_OFF) throw new Error('no'); return {}; } });
    act(() => h.sessions[0].emit('unavailable', 'offline'));
    key('Enter', 13);
    await longFlush();
    expect(h.request).toHaveBeenLastCalledWith(URL_OFF, { method: 'PUT' });
    expect(h.r.container.textContent).toContain("Ring couldn't stop the siren.");
    expect(q(h.r, '#siren-stop')).toBeTruthy();
    expect(focusedId(h.r)).toBe('siren-stop');
  });

  it('Back does not silence it', async () => {
    const h = setup({ camera: cam({ sirenSecondsRemaining: 20 }) });
    act(() => h.sessions[0].emit('unavailable', 'offline'));
    key('GoBack', 461);
    await longFlush();
    expect(h.request.mock.calls.filter((c) => c[0] === URL_OFF)).toHaveLength(0);
  });
});

describe('Stop siren without the camera in the list', () => {
  it('a siren sounded here can still be stopped after a reload loses the camera', async () => {
    const h = setup();
    await soundIt(h);
    h.reload(null); // e.g. a device reload that no longer lists it
    await act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(q(h.r, '#siren-stop')).toBeTruthy();
    key('Enter', 13);
    await act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });
    expect(h.request).toHaveBeenLastCalledWith(URL_OFF, { method: 'PUT' });
    expect(q(h.r, '#siren-stop')).toBeNull();
  });
});

/** Final review 2, item 4: the Siren button takes the focus once after Stop siren, not on every bar remount. */
describe('focus after Stop siren is used once', () => {
  const focusedId = (r: ReturnType<typeof render>) => { const el = q(r, '.focused'); return el ? el.id : null; };
  const settle = async () => { await act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); }); await tick(50); };

  it('Stop siren, then Stop and Play: Pause has the focus, not Siren', async () => {
    const h = setup();
    await soundIt(h);
    key('Enter', 13); // Stop siren
    await settle();
    expect(focusedId(h.r)).toBe('live-siren');
    key('MediaStop', 413);
    await settle();
    expect(focusedId(h.r)).toBe('live-play');
    key('MediaPlay', 415);
    await settle();
    expect(q(h.r, '.cb')).toBeTruthy();
    expect(focusedId(h.r)).toBe('live-pause');
  });

  it('Stop siren while stopped, then Play: Pause has the focus', async () => {
    const h = setup();
    await soundIt(h);
    key('MediaStop', 413);
    key('Enter', 13); // Stop siren (focused ahead of the big Play)
    await settle();
    expect(q(h.r, '#siren-stop')).toBeNull();
    key('MediaPlay', 415);
    await settle();
    expect(focusedId(h.r)).toBe('live-pause');
  });
});
