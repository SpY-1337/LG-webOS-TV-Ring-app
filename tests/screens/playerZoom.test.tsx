// @vitest-environment jsdom
// Camera zoom in recording playback (camera zoom spec, plan Task 3). Driven by remote keys through
// the real ScreenStack and FocusProvider.
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { Player, PLAYER_HINT, PLAYER_HINT_ZOOMED, PLAYER_ZOOM_HINT } from '../../src/screens/Player';
import { rememberEvents } from '../../src/screens/eventInfo';
import { ScreenStack, useRouter } from '../../src/ui/router';
import type { Route, Router } from '../../src/ui/router';
import { ZOOM_IDENTITY, pan, toTransform } from '../../src/ui/zoom/zoomModel';
import type { ZoomState } from '../../src/ui/zoom/zoomModel';
import { afterEnter, afterExit } from '../motionHelpers';
import { expectNoBlack } from '../zoomHelpers';

const CH_UP = 33;
const LEFT = 37;
const RIGHT = 39;
const OK = 13;
const BACK = 461;
const STILL = 'data:image/jpeg;base64,STILL1';

beforeEach(() => {
  vi.useFakeTimers();
  (HTMLMediaElement.prototype as any).play = vi.fn(() => Promise.resolve());
  (HTMLMediaElement.prototype as any).pause = vi.fn();
  (HTMLMediaElement.prototype as any).load = vi.fn();
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

function Under(props: { name: string; active: boolean }) {
  return <div class="under" data-name={props.name} data-active={props.active ? 'yes' : 'no'}>{props.name}</div>;
}

function setup() {
  rememberEvents([{ id: 'ev9', cameraId: 1, cameraName: 'Front door', kind: 'ding', person: false, createdAt: new Date(2026, 9, 23, 14, 5), hasRecording: true }]);
  const request = vi.fn(async () => ({ url: 'https://x/v.mp4' }));
  const snapshots = { get: (id: number) => (id === 1 ? STILL : null), subscribe: () => () => {} };
  const ctx = { client: { request }, cameras: [], locations: [], snapshots } as unknown as AppContextValue;
  let router!: Router;
  const Grab = () => { router = useRouter(); return null; };
  const r = render(
    <AppContext.Provider value={ctx}>
      <ScreenStack
        initial={{ name: 'history' }}
        render={(route: Route, active: boolean) => (route.name === 'player'
          ? <Player active={active} eventId={(route as any).eventId} />
          : <Under name={route.name} active={active} />)}
      >
        <Grab />
      </ScreenStack>
    </AppContext.Provider>,
  );
  const open = async () => {
    act(() => { router.push({ name: 'player', eventId: 'ev9' }); });
    await afterEnter();
    await flush();
    // The recording is ready: let its effects run (after paint), as the TV would before any key.
    await act(async () => { vi.advanceTimersByTime(100); });
  };
  return { r, router: () => router, open };
}
type H = ReturnType<typeof setup>;

const flush = () => act(async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); });
const key = (keyCode: number) => act(() => { fireEvent.keyDown(document, { keyCode }); });
const q = (h: H, sel: string) => h.r.container.querySelector(sel) as HTMLElement | null;
const transform = (h: H) => q(h, '.zoom-pane')!.style.transform;
const expectZoom = (h: H, s: ZoomState) => expect(transform(h)).toBe(s.level > 1 ? toTransform(s) : 'none');
const at = (level: number): ZoomState => ({ level, cx: 0.5, cy: 0.5 });
const historyActive = (h: H) => q(h, '.under[data-name="history"]')!.getAttribute('data-active') === 'yes';
const play = () => (HTMLMediaElement.prototype as any).play as ReturnType<typeof vi.fn>;
const pause = () => (HTMLMediaElement.prototype as any).pause as ReturnType<typeof vi.fn>;

/** The recording's <video>, fully loaded at 30 s of 60, playing unless `paused()` says otherwise. */
function video(h: H) {
  const v = q(h, 'video') as HTMLVideoElement;
  let t = 30;
  let paused = false;
  Object.defineProperty(v, 'duration', { configurable: true, get: () => 60 });
  Object.defineProperty(v, 'currentTime', { configurable: true, get: () => t, set: (x) => { t = x; } });
  Object.defineProperty(v, 'paused', { configurable: true, get: () => paused });
  Object.defineProperty(v, 'buffered', { configurable: true, get: () => ({ length: 1, start: () => 0, end: () => 60 }) });
  return { v, time: () => t, setPaused: (p: boolean) => { paused = p; } };
}

async function openPlayer() {
  const h = setup();
  await h.open();
  return h;
}

describe('Player zoom', () => {
  it('the recording is inside the zoom, at the whole picture', async () => {
    const h = await openPlayer();
    expect(q(h, '.zoom-pane video')).toBeTruthy();
    expectZoom(h, ZOOM_IDENTITY);
  });

  it('at 1× Left skips 10 s; at 2× Left pans and does not skip', async () => {
    const h = await openPlayer();
    const { time } = video(h);
    await key(LEFT);
    expect(time()).toBe(20);
    await key(CH_UP);
    await key(CH_UP);
    expectZoom(h, at(2));
    await key(LEFT);
    expect(time()).toBe(20);
    expectZoom(h, pan(at(2), -0.1, 0));
    await key(RIGHT);
    await key(RIGHT);
    expect(time()).toBe(20);
    expectZoom(h, pan(pan(pan(at(2), -0.1, 0), 0.1, 0), 0.1, 0));
  });

  it('OK pauses at any level', async () => {
    const h = await openPlayer();
    const { setPaused } = video(h);
    pause().mockClear();
    play().mockClear();
    await key(OK);
    expect(pause()).toHaveBeenCalledTimes(1);
    setPaused(true);
    await key(OK);
    expect(play()).toHaveBeenCalledTimes(1);
    setPaused(false);
    await key(CH_UP);
    await key(CH_UP);
    await key(OK);
    expect(pause()).toHaveBeenCalledTimes(2);
    expectZoom(h, at(2));
    setPaused(true);
    await key(CH_UP);
    await key(OK);
    expect(play()).toHaveBeenCalledTimes(2);
    expectZoom(h, at(3));
  });

  it('Review Focus 5: paused at 2×, the arrows pan and do not skip or play', async () => {
    const h = await openPlayer();
    const { time, setPaused } = video(h);
    await key(CH_UP);
    await key(CH_UP);
    pause().mockClear();
    play().mockClear();
    await key(OK);
    expect(pause()).toHaveBeenCalledTimes(1);
    setPaused(true);
    await key(RIGHT);
    await key(LEFT);
    await key(LEFT);
    expect(time()).toBe(30);
    expect(play()).not.toHaveBeenCalled();
    expectZoom(h, pan(pan(pan(at(2), 0.1, 0), -0.1, 0), -0.1, 0));
  });

  it('Back zooms out a step at a time, then leaves', async () => {
    const h = await openPlayer();
    video(h);
    await key(CH_UP);
    await key(CH_UP);
    await key(BACK);
    expectZoom(h, at(1.5));
    expect(historyActive(h)).toBe(false);
    await key(BACK);
    expectZoom(h, ZOOM_IDENTITY);
    expect(historyActive(h)).toBe(false);
    await key(BACK);
    expect(historyActive(h)).toBe(true);
  });

  it('the hint, exactly: at 1×, while zoomed, and after zooming back out', async () => {
    const h = await openPlayer();
    video(h);
    const hint = () => q(h, '.player-hint')!.textContent;
    const ONE = 'Left and Right skip 10 seconds. OK pauses.';
    const ZOOMED = 'Arrows move the picture. OK pauses. CH +/− to zoom.';
    expect(PLAYER_HINT).toBe(ONE);
    expect(PLAYER_ZOOM_HINT).toBe('CH +/− to zoom');
    expect(PLAYER_HINT_ZOOMED).toBe(ZOOMED);
    // 1×: today's line, then how to zoom (its own span, spaced by CSS).
    expect(hint()).toBe(ONE + 'CH +/− to zoom');
    expect(q(h, '.player-hint .player-zoom-hint')!.textContent).toBe('CH +/− to zoom');
    await key(CH_UP);
    expect(hint()).toBe(ZOOMED);
    expect(q(h, '.player-zoom-hint')).toBeNull();
    await key(CH_UP);
    expect(hint()).toBe(ZOOMED);
    await key(BACK);
    await key(BACK);
    expectZoom(h, ZOOM_IDENTITY);
    expect(hint()).toBe(ONE + 'CH +/− to zoom');
  });

  // Final review M5: the camera's live snapshot may show another scene than an old recording.
  it('the mini-map is a dark box with the frame, not the camera\'s live snapshot', async () => {
    const h = await openPlayer();
    await key(CH_UP);
    expect(q(h, '.zoom-map')).toBeTruthy();
    expect(q(h, '.zoom-map-still')).toBeNull();
    expect(h.r.container.innerHTML).not.toContain(STILL);
    expect(q(h, '.zoom-map .zoom-frame')).toBeTruthy();
  });

  it('re-opening the recording shows the whole picture', async () => {
    const h = await openPlayer();
    await key(CH_UP);
    await key(CH_UP);
    expectZoom(h, at(2));
    act(() => { h.router().pop(); });
    await afterExit();
    expect(historyActive(h)).toBe(true);
    await h.open();
    expectZoom(h, ZOOM_IDENTITY);
    expect(q(h, '.zoom-chrome')).toBeNull();
  });
});


// Final review I1: the stage is shorter than 16:9, so the recording is drawn narrower than the
// stage. The zoom layer is that drawn rectangle, so panning never reaches the black bars.
describe('Player zoom: only over the drawn recording', () => {
  const STAGE = { w: 1920, h: 856 };
  async function fitted(vw: number, vh: number) {
    const h = await openPlayer();
    const area = q(h, '.zoom-area')!;
    area.getBoundingClientRect = () => ({ left: 0, top: 0, width: STAGE.w, height: STAGE.h, right: STAGE.w, bottom: STAGE.h, x: 0, y: 0 } as DOMRect);
    const v = q(h, 'video') as HTMLVideoElement;
    Object.defineProperty(v, 'videoWidth', { configurable: true, get: () => vw });
    Object.defineProperty(v, 'videoHeight', { configurable: true, get: () => vh });
    act(() => { v.dispatchEvent(new Event('loadedmetadata')); });
    return h;
  }

  it('a 16:9 recording: the layer is the 1521.78 × 856 rectangle in the middle of the stage', async () => {
    const h = await fitted(1920, 1080);
    const layer = q(h, '.zoom')!;
    expect(parseFloat(layer.style.width)).toBeCloseTo(856 * 16 / 9, 1);
    expect(parseFloat(layer.style.height)).toBeCloseTo(856, 1);
    expect(parseFloat(layer.style.left)).toBeCloseTo((1920 - 856 * 16 / 9) / 2, 1);
    expect(parseFloat(layer.style.top)).toBeCloseTo(0, 3);
    // The recording is inside the layer, and the map has the recording's shape (16:9: the whole map).
    expect(q(h, '.zoom .zoom-pane video')).toBeTruthy();
    await key(CH_UP);
    const pic = q(h, '.zoom-map-pic')!;
    expect(parseFloat(pic.style.width)).toBeCloseTo(320, 1);
    expect(parseFloat(pic.style.height)).toBeCloseTo(180, 1);
  });

  for (const level of [2, 4]) {
    it('at ' + level + '×, panning to every edge shows no black', async () => {
      const h = await fitted(1920, 1080);
      const presses = level === 2 ? 2 : 4;
      for (let i = 0; i < presses; i++) await key(CH_UP);
      expect(q(h, '.zoom-badge')!.textContent).toBe(level + '×');
      for (const [dir, n] of [[LEFT, 12], [RIGHT, 24], [38, 12], [40, 24], [LEFT, 24]] as [number, number][]) {
        for (let i = 0; i < n; i++) await key(dir);
        expectNoBlack(q(h, '.zoom')!, q(h, '.zoom-pane')!, STAGE, { w: 1920, h: 1080 });
      }
    });
  }
});
