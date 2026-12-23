// @vitest-environment jsdom
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { useRef } from 'preact/hooks';
import { afterEach, beforeEach, vi } from 'vitest';
import { FocusProvider, useFocusable } from '../../../src/ui/focus/FocusProvider';
import { useAutoHide } from '../../../src/ui/useAutoHide';
import { ZoomLayer } from '../../../src/ui/zoom/ZoomLayer';
import { useZoomKeys } from '../../../src/ui/zoom/useZoomKeys';
import type { ZoomKeys } from '../../../src/ui/zoom/useZoomKeys';
import { toTransform, zoomLevels } from '../../../src/ui/zoom/zoomModel';
import type { ZoomState } from '../../../src/ui/zoom/zoomModel';
import type { RemoteKey } from '../../../src/platform/keys';
import { zoomMs } from '../../../src/ui/motion';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { readFileSync } from 'node:fs';
import { expectNoBlack } from '../../zoomHelpers';
import { ScreenStack, useRouter } from '../../../src/ui/router';
import type { Router } from '../../../src/ui/router';

const UP = 33;
const DOWN = 34;
const LEFT = 37;
const RIGHT = 39;
const OK = 13;
const BACK = 461;

/** The layer is 1000 × 500 at the top left of the screen. */
const W = 1000;
const H = 500;

let api: ZoomKeys;

function BarButton(props: { id: string; onOk: () => void }) {
  const { ref, focused } = useFocusable(props.id, { onOk: props.onOk, immediate: true });
  return (
    <button
      data-testid={props.id}
      class={focused ? 'focused' : ''}
      ref={(el: HTMLButtonElement | null) => {
        if (el) {
          const left = props.id === 'a' ? 0 : 200;
          el.getBoundingClientRect = () => ({ left, top: 400, width: 100, height: 50, right: left + 100, bottom: 450, x: left, y: 400 } as DOMRect);
        }
        (ref as { current: HTMLElement | null }).current = el;
      }}
    />
  );
}

/** A screen the way Task 3 wires it: auto-hiding bar (live only), zoom keys, the layer over a video. */
function Screen(props: { mode: 'live' | 'player'; enabled?: boolean; onZoom: (s: ZoomState) => void; onBarOk: (id: string) => void; still?: string; videoKey?: number }) {
  const zoomRef = useRef<ZoomKeys | null>(null);
  const bar = useAutoHide({
    active: props.mode === 'live',
    ignoreKeys: (k: RemoteKey) => !!zoomRef.current && zoomRef.current.ignoreKeys(k),
  });
  const zk = useZoomKeys({
    enabled: props.enabled !== false,
    barVisible: props.mode === 'live' && bar.visible,
    mode: props.mode,
    onZoom: props.onZoom,
  });
  zoomRef.current = zk;
  api = zk;
  return (
    <div data-bar={bar.visible ? 'visible' : 'hidden'}>
      <ZoomLayer zoom={zk.zoom} still={props.still} showChrome={zk.chromeVisible} box={zk.box} layerRef={zk.layerRef}>
        <video key={props.videoKey || 0} class="live-video" />
      </ZoomLayer>
      {props.mode === 'live' && (
        <div class="cb">
          <BarButton id="a" onOk={() => props.onBarOk('a')} />
          <BarButton id="b" onOk={() => props.onBarOk('b')} />
        </div>
      )}
    </div>
  );
}

function setup(opts: { mode?: 'live' | 'player'; still?: string } = {}) {
  const onZoom = vi.fn();
  const onBack = vi.fn();
  const onBarOk = vi.fn();
  const pastScreen = vi.fn();
  const mode = opts.mode || 'live';
  const ui = (enabled: boolean, videoKey = 0) => (
    <FocusProvider onBack={onBack}>
      <Screen mode={mode} enabled={enabled} onZoom={onZoom} onBarOk={onBarOk} still={opts.still} videoKey={videoKey} />
    </FocusProvider>
  );
  const r = render(ui(true));
  const layer = r.container.querySelector('.zoom') as HTMLElement;
  layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: W, height: H, right: W, bottom: H, x: 0, y: 0 } as DOMRect);
  // Sees what reaches the screen's own listeners (Player's skip, LiveView's media keys).
  document.addEventListener('keydown', pastScreen);
  const cleanupSpy = () => document.removeEventListener('keydown', pastScreen);
  return { r, layer, onZoom, onBack, onBarOk, pastScreen, cleanupSpy, rerender: (enabled: boolean, videoKey = 0) => r.rerender(ui(enabled, videoKey)) };
}

const key = (keyCode: number) => fireEvent.keyDown(document.body, { keyCode });
/** Channel up from 1× to `level`. */
const zoomTo = (level: 2 | 3) => { for (let i = 0; i < (level === 2 ? 2 : 3); i++) key(UP); expect(api.zoom.level).toBe(level); };
const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const near = (a: number, b: number) => expect(a).toBeCloseTo(b, 9);
const pane = (r: ReturnType<typeof render>) => r.container.querySelector('.zoom-pane') as HTMLElement;
const chrome = (r: ReturnType<typeof render>) => r.container.querySelector('.zoom-chrome') as HTMLElement;
const barState = (r: ReturnType<typeof render>) => (r.container.querySelector('[data-bar]') as HTMLElement).dataset.bar;
/** One wheel event (not yet a step: a burst steps 200 ms after its last event). */
const wheel = (el: HTMLElement, deltaY: number, x: number, y: number) =>
  fireEvent.wheel(el, { deltaY, clientX: x * W, clientY: y * H });
/** The quiet after a wheel burst that ends it (WHEEL_BURST_GAP_MS). */
const BURST_END = 200;
/** The picture point (fraction) under a screen fraction `a` of the view. */
const under = (z: ZoomState, a: number, c: number) => c - 1 / (2 * z.level) + a / z.level;

let spies: (() => void)[] = [];
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => {
  spies.forEach((f) => f());
  spies = [];
  cleanup();
  vi.useRealTimers();
});
function start(opts: { mode?: 'live' | 'player'; still?: string } = {}) {
  const s = setup(opts);
  spies.push(s.cleanupSpy);
  return s;
}

describe('zoom keys, live mode', () => {
  // The brief says "three times gives 2×", but the steps are 1, 1.5, 2, 3, 4: the third press is 3×.
  it('Channel up steps 1.5×, 2× (with its transform), then 3×; Channel down steps back', () => {
    const { r, onZoom } = start();
    key(UP);
    expect(api.zoom.level).toBe(1.5);
    key(UP);
    expect(api.zoom).toEqual({ level: 2, cx: 0.5, cy: 0.5 });
    expect(pane(r).style.transform).toBe(toTransform({ level: 2, cx: 0.5, cy: 0.5 }));
    expect(pane(r).style.transform).toBe('translate(-50%, -50%) scale(2)');
    expect(onZoom).toHaveBeenLastCalledWith({ level: 2, cx: 0.5, cy: 0.5 });
    key(UP);
    expect(api.zoom.level).toBe(3);
    expect(pane(r).style.transform).toBe('translate(-100%, -100%) scale(3)');
    key(DOWN);
    expect(api.zoom.level).toBe(2);
    key(DOWN); key(DOWN);
    expect(api.zoom).toEqual({ level: 1, cx: 0.5, cy: 0.5 });
    expect(pane(r).style.transform).toBe('none');
  });

  it('Channel keys never reveal the bar or reach the screen', () => {
    const { r, pastScreen } = start();
    tick(4000);
    expect(barState(r)).toBe('hidden');
    key(UP);
    key(DOWN);
    expect(barState(r)).toBe('hidden');
    expect(pastScreen).not.toHaveBeenCalled();
  });

  it('at 2× with the bar hidden, Right pans and the bar stays hidden', () => {
    const { r, pastScreen, getFocused } = Object.assign(start(), { getFocused: () => document.querySelector('.cb .focused') });
    zoomTo(2);
    tick(4000);
    expect(barState(r)).toBe('hidden');
    const focusedBefore = getFocused();
    key(RIGHT);
    near(api.zoom.cx, 0.55);
    expect(api.zoom.level).toBe(2);
    expect(barState(r)).toBe('hidden');
    expect(getFocused()).toBe(focusedBefore);
    expect(pastScreen).not.toHaveBeenCalled();
    key(LEFT); key(LEFT);
    near(api.zoom.cx, 0.45);
  });

  it('with the bar showing, the arrows move the bar focus and do not pan', () => {
    const { r } = start();
    zoomTo(2);
    expect(barState(r)).toBe('visible');
    expect(r.getByTestId('a').className).toBe('focused');
    key(RIGHT);
    expect(r.getByTestId('b').className).toBe('focused');
    expect(api.zoom.cx).toBe(0.5);
  });

  it('at 1× with the bar hidden, an arrow only reveals the bar, as today', () => {
    const { r } = start();
    tick(4000);
    key(RIGHT);
    expect(barState(r)).toBe('visible');
    expect(api.zoom).toEqual({ level: 1, cx: 0.5, cy: 0.5 });
  });

  it('OK reveals the bar and the zoom is unchanged', () => {
    const { r, onBarOk } = start();
    zoomTo(2);
    tick(4000);
    key(RIGHT);
    const before = api.zoom;
    key(OK);
    expect(barState(r)).toBe('visible');
    expect(api.zoom).toEqual(before);
    expect(onBarOk).not.toHaveBeenCalled();
    // The bar shows: the arrows move its focus again, OK presses.
    key(RIGHT);
    expect(api.zoom).toEqual(before);
    key(OK);
    expect(onBarOk).toHaveBeenCalledWith('b');
  });

  it('Back from 3× gives 2×, 1.5×, then 1×; the next Back is not consumed', () => {
    const { onBack } = start();
    zoomTo(3);
    expect(api.zoom.level).toBe(3);
    const levels: number[] = [];
    for (let i = 0; i < 3; i++) {
      key(BACK);
      levels.push(api.zoom.level);
    }
    expect(levels).toEqual([2, 1.5, 1]);
    expect(onBack).not.toHaveBeenCalled();
    key(BACK);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('box: startBox, Right ×2, then OK gives 2× at the box centre', () => {
    const { r, onBarOk } = start();
    act(() => api.startBox());
    expect(api.box).toEqual({ cx: 0.5, cy: 0.5 });
    expect(r.container.querySelector('.zoom-box')).not.toBeNull();
    key(RIGHT);
    key(RIGHT);
    near((api.box as { cx: number }).cx, 0.7);
    // The bar is showing (the Zoom button opened the box), yet the arrows moved the box, not the focus.
    expect(r.getByTestId('a').className).toBe('focused');
    key(OK);
    expect(onBarOk).not.toHaveBeenCalled();
    expect(api.box).toBeNull();
    expect(api.zoom.level).toBe(2);
    near(api.zoom.cx, 0.7);
    near(api.zoom.cy, 0.5);
    expect(r.container.querySelector('.zoom-box')).toBeNull();
  });

  it('box: it stays inside the picture', () => {
    start();
    act(() => api.startBox());
    for (let i = 0; i < 6; i++) key(LEFT);
    for (let i = 0; i < 6; i++) key(40);
    expect(api.box).toEqual({ cx: 0.25, cy: 0.75 });
  });

  it('Review Focus 1: from the box opened at 3×, Back cancels it, then steps out and leaves (5 presses)', () => {
    const { onBack } = start();
    zoomTo(3);
    act(() => api.startBox());
    expect(api.zoom.level).toBe(1);
    key(BACK);
    expect(api.box).toBeNull();
    expect(api.zoom.level).toBe(3);
    key(BACK); key(BACK); key(BACK);
    expect(api.zoom.level).toBe(1);
    expect(onBack).not.toHaveBeenCalled();
    key(BACK);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('cancelBox and a disable both close the box, back to the zoom it was opened at', () => {
    const { rerender } = start();
    zoomTo(2);
    act(() => api.startBox());
    act(() => api.cancelBox());
    expect(api.box).toBeNull();
    expect(api.zoom.level).toBe(2);
    act(() => api.startBox());
    rerender(false);
    expect(api.box).toBeNull();
    expect(api.zoom.level).toBe(2);
    // Disabled: startBox does nothing.
    act(() => api.startBox());
    expect(api.box).toBeNull();
  });

  it('reset: the whole picture, box closed', () => {
    start();
    zoomTo(3);
    act(() => api.startBox());
    act(() => api.reset());
    expect(api.box).toBeNull();
    expect(api.zoom).toEqual({ level: 1, cx: 0.5, cy: 0.5 });
  });

  it('wheel notch up at pointer (0.25, 0.25): that point stays fixed', () => {
    const { layer } = start();
    wheel(layer, -100, 0.25, 0.25);
    tick(BURST_END);
    const z = api.zoom;
    expect(z.level).toBe(1.5);
    near(under(z, 0.25, z.cx), 0.25);
    near(under(z, 0.25, z.cy), 0.25);
    // Down again: back to the whole picture.
    wheel(layer, 100, 0.25, 0.25);
    tick(BURST_END);
    expect(api.zoom).toEqual({ level: 1, cx: 0.5, cy: 0.5 });
  });

  it('Review Focus 4: 8 quick wheel notches end at 4×, and 8 back end at 1×', () => {
    const { layer } = start();
    // A notch is a burst of 4 events (as the Magic Remote sends), each notch as quick as a burst allows.
    const notch = (deltaY: number) => {
      for (let i = 0; i < 4; i++) { wheel(layer, deltaY, 0.6, 0.4); tick(10); }
      tick(BURST_END);
    };
    for (let i = 0; i < 8; i++) notch(-53);
    expect(api.zoom.level).toBe(4);
    for (let i = 0; i < 8; i++) notch(53);
    expect(api.zoom).toEqual({ level: 1, cx: 0.5, cy: 0.5 });
  });

  it('wheel-button drag pans with the picture and does not bring the bar back', () => {
    const { r, layer } = start();
    zoomTo(2);
    tick(4000);
    fireEvent.mouseDown(layer, { button: 1, buttons: 4, clientX: 500, clientY: 250 });
    fireEvent.mouseMove(layer, { buttons: 4, clientX: 400, clientY: 300 });
    // The picture follows the pointer: 100 px left (0.1 of the view) moves the view right.
    near(api.zoom.cx, 0.55);
    near(api.zoom.cy, 0.45);
    expect(barState(r)).toBe('hidden');
    fireEvent.mouseUp(layer, { button: 1 });
    fireEvent.mouseMove(layer, { clientX: 100, clientY: 100 });
    near(api.zoom.cx, 0.55);
    // An ordinary pointer move still brings the bar back, as today.
    expect(barState(r)).toBe('visible');
  });

  it('chrome shows while zooming or panning and hides 2000 ms after the last key', () => {
    const { r } = start();
    // Never zoomed yet: no chrome at all.
    expect(chrome(r)).toBeNull();
    zoomTo(2);
    tick(4000);
    expect(barState(r)).toBe('hidden');
    expect(api.chromeVisible).toBe(false);
    key(RIGHT);
    expect(api.chromeVisible).toBe(true);
    expect(chrome(r).className).not.toContain('is-hidden');
    expect(r.container.querySelector('.zoom-badge')!.textContent).toBe('2×');
    tick(1999);
    expect(api.chromeVisible).toBe(true);
    tick(1);
    expect(api.chromeVisible).toBe(false);
    expect(chrome(r).className).toContain('is-hidden');
  });

  it('chrome stays while the bar shows; the badge reads 1.5×; the map frames the view', () => {
    const { r } = start({ still: 'data:image/png;base64,AAAA' });
    key(UP);
    tick(2000);
    expect(barState(r)).toBe('visible');
    expect(api.chromeVisible).toBe(true);
    expect(r.container.querySelector('.zoom-badge')!.textContent).toBe('1.5×');
    expect((r.container.querySelector('.zoom-map img') as HTMLImageElement).getAttribute('src')).toBe('data:image/png;base64,AAAA');
    const frame = r.container.querySelector('.zoom-frame') as HTMLElement;
    expect(parseFloat(frame.style.width)).toBeCloseTo(100 / 1.5, 3);
    expect(parseFloat(frame.style.left)).toBeCloseTo((0.5 - 1 / 3) * 100, 3);
  });

  it('no still: the map is a plain dark box', () => {
    const { r } = start();
    key(UP);
    expect(r.container.querySelector('.zoom-map img')).toBeNull();
    expect(r.container.querySelector('.zoom-map')).not.toBeNull();
  });

  it('disabled: keys, wheel and drag pass through untouched', () => {
    const { layer, rerender, pastScreen, onBack } = start();
    rerender(false);
    key(UP);
    wheel(layer, -100, 0.5, 0.5);
    tick(BURST_END);
    expect(api.zoom.level).toBe(1);
    expect(pastScreen).toHaveBeenCalledTimes(1);
    key(BACK);
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});

describe('zoom keys, player mode', () => {
  it('at 1× the arrows and OK reach the player (skip, pause); at 2× the arrows pan', () => {
    const { pastScreen } = start({ mode: 'player' });
    key(LEFT);
    expect(pastScreen).toHaveBeenCalledTimes(1);
    zoomTo(2);
    expect(api.zoom.level).toBe(2);
    expect(pastScreen).toHaveBeenCalledTimes(1);
    key(LEFT);
    near(api.zoom.cx, 0.45);
    expect(pastScreen).toHaveBeenCalledTimes(1);
    key(OK);
    expect(pastScreen).toHaveBeenCalledTimes(2);
    expect(api.zoom.level).toBe(2);
  });

  it('Back steps out, then is the player\'s own Back', () => {
    const { onBack } = start({ mode: 'player' });
    zoomTo(2);
    key(BACK);
    key(BACK);
    expect(api.zoom.level).toBe(1);
    expect(onBack).not.toHaveBeenCalled();
    key(BACK);
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('chrome hides 2000 ms after the last zoom key (no bar)', () => {
    start({ mode: 'player' });
    key(UP);
    expect(api.chromeVisible).toBe(true);
    tick(2000);
    expect(api.chromeVisible).toBe(false);
  });
});

// Review fix 1: a Yes/No question or the doorbell bar (a notice) has the keys. The zoom listens on
// the window ahead of everything, so it must leave every key and the wheel to the overlay.
describe('zoom keys while a Yes/No question or the doorbell bar is open', () => {
  let router: Router;
  function Routed(props: { mode: 'live' | 'player'; onZoom: (s: ZoomState) => void }) {
    router = useRouter();
    return <Screen mode={props.mode} onZoom={props.onZoom} onBarOk={() => {}} />;
  }
  const rect = (id: string, left: number) => {
    const el = document.getElementById(id) as HTMLElement;
    el.getBoundingClientRect = () => ({ left, top: 300, width: 100, height: 50, right: left + 100, bottom: 350, x: left, y: 300 } as DOMRect);
  };
  function NoticeButton(props: { id: string; autoFocus?: boolean; onOk: () => void }) {
    const { ref, focused } = useFocusable(props.id, { onOk: props.onOk, autoFocus: props.autoFocus, immediate: true });
    return <button id={props.id} class={focused ? 'focused' : ''} ref={(el: HTMLButtonElement | null) => { (ref as { current: HTMLElement | null }).current = el; }} />;
  }

  function open(mode: 'live' | 'player') {
    const onZoom = vi.fn();
    const r = render(<ScreenStack initial={{ name: 'live', cameraId: 1 }} render={() => <Routed mode={mode} onZoom={onZoom} />} />);
    const layer = r.container.querySelector('.zoom') as HTMLElement;
    layer.getBoundingClientRect = () => ({ left: 0, top: 0, width: W, height: H, right: W, bottom: H, x: 0, y: 0 } as DOMRect);
    const seen: number[] = [];
    const spy = (e: KeyboardEvent) => { seen.push(e.keyCode); };
    document.addEventListener('keydown', spy);
    spies.push(() => document.removeEventListener('keydown', spy));
    // Zoomed to 2× with the bar hidden: unguarded, the zoom would take every key below.
    zoomTo(2);
    key(RIGHT);
    tick(4000);
    return { r, layer, seen, onZoom };
  }

  /** Arrows, CH+/− and the wheel go to the overlay; the zoom stays where it was. */
  function untouched(layer: HTMLElement, seen: number[], onZoom: ReturnType<typeof vi.fn>) {
    const before = api.zoom;
    const calls = onZoom.mock.calls.length;
    seen.length = 0;
    for (const k of [UP, DOWN, LEFT, RIGHT, 38, 40]) key(k);
    expect(seen).toEqual([UP, DOWN, LEFT, RIGHT, 38, 40]);
    // fireEvent returns false when a listener called preventDefault.
    expect(wheel(layer, -100, 0.3, 0.3)).toBe(true);
    expect(wheel(layer, 100, 0.3, 0.3)).toBe(true);
    expect(wheel(layer, -100, 0.3, 0.3)).toBe(true);
    tick(BURST_END + 50);
    fireEvent.mouseDown(layer, { button: 1, buttons: 4, clientX: 500, clientY: 250 });
    fireEvent.mouseMove(layer, { buttons: 4, clientX: 300, clientY: 250 });
    fireEvent.mouseUp(layer, { button: 1 });
    expect(api.zoom).toEqual(before);
    expect(onZoom.mock.calls.length).toBe(calls);
  }

  /** The overlay is gone: Channel up, an arrow (player mode) and Back zoom again. */
  function zoomWorksAgain(mode: 'live' | 'player', seen: number[]) {
    seen.length = 0;
    key(UP);
    expect(api.zoom.level).toBe(3);
    expect(seen).toEqual([]);
    if (mode === 'player') {
      const cx = api.zoom.cx;
      key(LEFT);
      expect(api.zoom.cx).toBeLessThan(cx);
      expect(seen).toEqual([]);
    }
    key(BACK);
    expect(api.zoom.level).toBe(2);
    expect(seen).toEqual([]);
  }

  for (const mode of ['live', 'player'] as const) {
    it(mode + ': the Yes/No question gets the arrows and OK; the zoom waits, then works again', async () => {
      const { layer, seen, onZoom } = open(mode);
      let answer: boolean | null = null;
      act(() => { router.confirm('Sound the siren?').then((yes) => { answer = yes; }); });
      rect('dialog-yes', 300);
      rect('dialog-no', 600);
      untouched(layer, seen, onZoom);
      // No is focused first; Left moves to Yes (the arrows reached the dialog), OK answers Yes.
      key(LEFT);
      expect((document.getElementById('dialog-yes') as HTMLElement).className).toContain('focused');
      const before = api.zoom;
      key(OK);
      await act(async () => { vi.advanceTimersByTime(200); });
      expect(answer).toBe(true);
      expect(document.querySelector('.dialog')).toBeNull();
      expect(api.zoom).toEqual(before);
      zoomWorksAgain(mode, seen);
    });

    it(mode + ': Back answers the Yes/No question (No) and does not zoom out', async () => {
      const { seen } = open(mode);
      let answer: boolean | null = null;
      act(() => { router.confirm('Exit Ring?').then((yes) => { answer = yes; }); });
      const before = api.zoom;
      key(BACK);
      await act(async () => {});
      expect(answer).toBe(false);
      expect(document.querySelector('.dialog')).toBeNull();
      expect(api.zoom).toEqual(before);
      zoomWorksAgain(mode, seen);
    });

    it(mode + ': the doorbell bar gets the arrows, OK and Back; the zoom waits, then works again', () => {
      const { layer, seen, onZoom } = open(mode);
      const watch = vi.fn();
      const dismiss = vi.fn();
      act(() => {
        router.showNotice(
          <div>
            <NoticeButton id="n-watch" autoFocus onOk={watch} />
            <NoticeButton id="n-dismiss" onOk={dismiss} />
          </div>,
        );
      });
      rect('n-watch', 300);
      rect('n-dismiss', 600);
      untouched(layer, seen, onZoom);
      // Right moved the bar's focus to Dismiss (the arrows reached it), then OK pressed it.
      key(RIGHT);
      expect((document.getElementById('n-dismiss') as HTMLElement).className).toContain('focused');
      const before = api.zoom;
      key(OK);
      expect(dismiss).toHaveBeenCalledTimes(1);
      expect(watch).not.toHaveBeenCalled();
      // Back closes the notice, not a zoom step.
      key(BACK);
      tick(200);
      expect(document.querySelector('.notice')).toBeNull();
      expect(api.zoom).toEqual(before);
      zoomWorksAgain(mode, seen);
    });
  }
});

// On-TV finding (task-4-finding-wheel.md): the wheel must keep the picture point under the pointer
// at every level, measured from clientX/clientY against the layer's un-transformed box, and one
// notch (a burst of same-sign events within about 150 ms) is one step.
describe('Magic Remote wheel: anchor and notches', () => {
  /** 1.5× to 2× with Channel up. */
  const zoomTo2From15 = () => { key(UP); expect(api.zoom.level).toBe(2); };
  /** What the pane's transform (as rendered) shows at screen fraction (x, y): a picture point. */
  function pictureAt(r: ReturnType<typeof render>, x: number, y: number): { x: number; y: number } {
    const t = pane(r).style.transform;
    if (t === 'none' || !t) return { x, y };
    const m = /^translate\((-?[\d.]+)%, (-?[\d.]+)%\) scale\(([\d.]+)\)$/.exec(t) as RegExpExecArray;
    const tx = parseFloat(m[1]) / 100;
    const ty = parseFloat(m[2]) / 100;
    const l = parseFloat(m[3]);
    return { x: (x - tx) / l, y: (y - ty) / l };
  }
  /** A wheel event on the transformed <video> (as on the TV), whose own box is the zoomed one. */
  function wheelOnVideo(r: ReturnType<typeof render>, deltaY: number, x: number, y: number) {
    const v = r.container.querySelector('video') as HTMLElement;
    const l = api.zoom.level;
    v.getBoundingClientRect = () => ({ left: -W, top: -H, width: W * l, height: H * l, right: W * (l - 1), bottom: H * (l - 1), x: -W, y: -H } as DOMRect);
    return fireEvent.wheel(v, { deltaY, clientX: x * W, clientY: y * H });
  }
  const POINTS: [string, number, number][] = [
    ['top edge', 0.5, 0.02],
    ['top-left corner', 0.03, 0.03],
    ['top-right corner', 0.97, 0.03],
    ['bottom-left corner', 0.03, 0.97],
  ];
  const STARTS: [string, 1.5 | 2 | 3, number][] = [['1.5×', 1.5, 1], ['2×', 2, 2], ['3×', 3, 3]];

  for (const [startName, level, presses] of STARTS) {
    for (const [pointName, x, y] of POINTS) {
      for (const dir of [-53, 53]) {
        if (level === 1.5 && dir > 0) continue; // out from 1.5× is the whole picture (clamped)
        it('from ' + startName + ', ' + (dir < 0 ? 'in' : 'out') + ' at the ' + pointName + ': that picture point stays under the pointer', () => {
          const { r } = start();
          for (let i = 0; i < presses; i++) key(UP);
          expect(api.zoom.level).toBe(level);
          tick(200);
          const before = pictureAt(r, x, y);
          wheelOnVideo(r, dir, x, y);
          tick(BURST_END);
          expect(api.zoom.level).toBe(level === 1.5 ? 2 : dir < 0 ? (level === 2 ? 3 : 4) : (level === 2 ? 1.5 : 2));
          const after = pictureAt(r, x, y);
          expect(after.x).toBeCloseTo(before.x, 4);
          expect(after.y).toBeCloseTo(before.y, 4);
        });
      }
    }
  }

  it('after panning to the top, in and out at the top edge keep the point (the clamp is the only exception)', () => {
    const { r } = start();
    zoomTo(2);
    tick(4000);
    for (let i = 0; i < 6; i++) key(38);
    key(LEFT);
    expect(api.zoom.cy).toBe(0.25);
    tick(200);
    for (const dir of [-53, -53, 53, 53, 53]) {
      const before = pictureAt(r, 0.2, 0.04);
      wheelOnVideo(r, dir, 0.2, 0.04);
      tick(BURST_END);
      const after = pictureAt(r, 0.2, 0.04);
      // Each axis: the point stays, or the view sits against the picture's edge (the clamp).
      const z = api.zoom;
      const atEdge = (c: number) => Math.abs(c - 1 / (2 * z.level)) < 1e-9 || Math.abs(c - (1 - 1 / (2 * z.level))) < 1e-9;
      if (Math.abs(after.x - before.x) > 1e-4) expect(atEdge(z.cx)).toBe(true);
      if (Math.abs(after.y - before.y) > 1e-4) expect(atEdge(z.cy)).toBe(true);
      if (dir < 0) {
        // Zooming in never needs the clamp: the point is always kept.
        expect(after.x).toBeCloseTo(before.x, 4);
        expect(after.y).toBeCloseTo(before.y, 4);
      }
      tick(200);
    }
    expect(api.zoom.level).toBe(1.5);
  });

  it('a drag that missed its mouseup ends at the next move without the wheel button: pointing up never pushes the picture down', () => {
    const { r, layer } = start();
    zoomTo(2);
    tick(4000);
    fireEvent.mouseDown(layer, { button: 1, buttons: 4, clientX: 500, clientY: 500 });
    // No mouseup: the pointer moves up to the top with no button held.
    fireEvent.mouseMove(layer, { buttons: 0, clientX: 500, clientY: 20 });
    fireEvent.mouseMove(layer, { buttons: 0, clientX: 500, clientY: 10 });
    expect(api.zoom).toEqual({ level: 2, cx: 0.5, cy: 0.5 });
    // An ordinary pointer move again: it brings the bar back, as today.
    expect(barState(r)).toBe('visible');
    // A key also ends a drag.
    fireEvent.mouseDown(layer, { button: 1, buttons: 4, clientX: 500, clientY: 250 });
    key(OK);
    fireEvent.mouseMove(layer, { buttons: 4, clientX: 300, clientY: 100 });
    expect(api.zoom).toEqual({ level: 2, cx: 0.5, cy: 0.5 });
  });

  // On-TV finding 2 (task-4-finding-wheel2.md): a notch's events spread over about 300 ms and can
  // mix signs. A burst (gaps under 200 ms) steps once when it ends, by its summed deltaY.
  it('a burst of 5 events over 300 ms is 1 step, applied 200 ms after its last event', () => {
    const { r } = start();
    for (let i = 0; i < 5; i++) {
      if (i) tick(75);
      // Each one is still taken (no scrolling underneath), and nothing steps mid-burst.
      expect(wheelOnVideo(r, -53, 0.2, 0.1)).toBe(false);
      expect(api.zoom.level).toBe(1);
    }
    tick(BURST_END - 1);
    expect(api.zoom.level).toBe(1);
    tick(1);
    expect(api.zoom.level).toBe(1.5);
    tick(1000);
    expect(api.zoom.level).toBe(1.5);
  });

  it('a burst with mixed signs steps once, the way its sum points', () => {
    const { r } = start();
    // Starts with an "out" event, but sums to -53: one step in (never in, out, in...).
    for (const d of [53, -53, -53, 53, -53]) { wheelOnVideo(r, d, 0.5, 0.5); tick(40); }
    tick(BURST_END);
    expect(api.zoom.level).toBe(1.5);
    zoomTo2From15();
    // Sums to +53: one step out.
    for (const d of [-53, 53, 53]) { wheelOnVideo(r, d, 0.5, 0.5); tick(40); }
    tick(BURST_END);
    expect(api.zoom.level).toBe(1.5);
    // Sums to 0: nothing.
    for (const d of [-53, 53, -53, 53]) { wheelOnVideo(r, d, 0.5, 0.5); tick(40); }
    tick(BURST_END);
    expect(api.zoom.level).toBe(1.5);
  });

  it('two bursts 250 ms apart are 2 steps', () => {
    const { r } = start();
    for (let i = 0; i < 3; i++) { wheelOnVideo(r, -53, 0.5, 0.5); tick(50); }
    tick(200); // 250 ms after the first burst's last event
    expect(api.zoom.level).toBe(1.5);
    for (let i = 0; i < 3; i++) { wheelOnVideo(r, -53, 0.5, 0.5); tick(50); }
    tick(BURST_END);
    expect(api.zoom.level).toBe(2);
  });

  for (const from of [1, 2] as const) {
    it('from ' + from + '×, a burst at the top edge keeps the point under its last pointer position', () => {
      const { r } = start();
      if (from === 2) zoomTo(2);
      tick(200);
      // The pointer drifts during the burst; the step anchors at where it ended.
      const before = pictureAt(r, 0.5, 0.02);
      wheelOnVideo(r, -53, 0.4, 0.1); tick(80);
      wheelOnVideo(r, -53, 0.45, 0.05); tick(80);
      wheelOnVideo(r, -53, 0.5, 0.02);
      tick(BURST_END);
      expect(api.zoom.level).toBe(from === 1 ? 1.5 : 3);
      const after = pictureAt(r, 0.5, 0.02);
      expect(after.x).toBeCloseTo(before.x, 4);
      expect(after.y).toBeCloseTo(before.y, 4);
    });
  }

  it('a burst is dropped when zoom is turned off before it ends', () => {
    const { r, rerender } = start();
    wheelOnVideo(r, -53, 0.5, 0.5);
    rerender(false);
    tick(BURST_END);
    expect(api.zoom.level).toBe(1);
  });

  it('a wheel over an overlay (not the video) still uses the layer box', () => {
    const { r } = start();
    zoomTo(2);
    tick(200);
    const before = pictureAt(r, 0.1, 0.05);
    fireEvent.wheel(document.body, { deltaY: -53, clientX: 0.1 * W, clientY: 0.05 * H });
    tick(BURST_END);
    expect(api.zoom.level).toBe(3);
    const after = pictureAt(r, 0.1, 0.05);
    expect(after.x).toBeCloseTo(before.x, 4);
    expect(after.y).toBeCloseTo(before.y, 4);
  });
});

// On-TV finding 3 (task-4-finding-legacy-zoom.md): webOS 5's video plane only follows a zoom past
// about 2× when the pane leaves `transform: none` through a glide whose start is at or under 2×.
describe('webOS 5 video plane: how the pane gets to a zoom', () => {
  type Write = { transform: string; transition: string };
  /** Logs every write to the pane's transform with the transition in force at that moment. */
  function logPane(el: HTMLElement): Write[] {
    const log: Write[] = [];
    const st = el.style as CSSStyleDeclaration;
    let proto: object | null = Object.getPrototypeOf(st);
    let desc: PropertyDescriptor | undefined;
    while (proto && !desc) {
      desc = Object.getOwnPropertyDescriptor(proto, 'transform');
      proto = Object.getPrototypeOf(proto);
    }
    const d = desc as PropertyDescriptor;
    Object.defineProperty(st, 'transform', {
      configurable: true,
      get() { return (d.get as () => string).call(st); },
      set(v: string) {
        log.push({ transform: v, transition: st.transition });
        (d.set as (x: string) => void).call(st, v);
      },
    });
    return log;
  }
  const scaleOf = (t: string) => (t === 'none' || !t ? 1 : parseFloat((/scale\(([\d.]+)\)/.exec(t) as RegExpExecArray)[1]));
  /** The rules: never `transition: none` above 1×, and a change out of `none` targets 2× at most. */
  function checkRules(log: Write[]) {
    let from = 1;
    for (const w of log) {
      const to = scaleOf(w.transform);
      if (to > 1) expect(w.transition).not.toBe('none');
      if (from === 1) expect(to).toBeLessThanOrEqual(2);
      from = to;
    }
  }
  afterEach(() => { vi.unstubAllGlobals(); });

  it('the legacy glide is 200 ms linear, the modern one 250 ms ease-out (CSS and JS in step), and the pane never drops its transition', () => {
    const strip = (f: string): string => readFileSync('src/ui/' + f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const motion = strip('motion.css');
    const full = motion.slice(0, motion.indexOf('[data-motion="reduced"]'));
    const reduced = motion.slice(motion.indexOf('[data-motion="reduced"]'));
    expect(full).toContain('--t-zoom: 250ms');
    expect(full).toContain('--ease-zoom: var(--ease-out)');
    expect(reduced).toContain('--t-zoom: 200ms');
    expect(reduced).toContain('--ease-zoom: linear');
    const app = strip('app.css');
    const paneRules = app.match(/[^{}]*\.zoom-pane[^{}]*\{[^{}]*\}/g) || [];
    expect(paneRules.length).toBe(1);
    expect(paneRules[0]).toContain('transition: transform var(--t-zoom) var(--ease-zoom)');
    expect(app + motion).not.toMatch(/\.zoom-pane[^{]*\{[^}]*transition:\s*none/);
    // The one linear motion in the app is this legacy zoom glide.
    expect((app + motion).match(/linear/g)).toEqual(['linear']);
    expect(reduced).toMatch(/--ease-zoom: linear;/);
    vi.stubGlobal('__FLAVOR__', 'legacy');
    expect(zoomMs()).toBe(200);
    vi.stubGlobal('__FLAVOR__', 'modern');
    expect(zoomMs()).toBe(250);
  });

  it('on legacy (top 2×), no change above 1× is made without a transition, and none starts from 1× above 2×', () => {
    vi.stubGlobal('__FLAVOR__', 'legacy');
    const { r, layer } = start();
    const log = logPane(pane(r));
    // Channel, quickly; pans; Back down to 1×; the wheel; the box, its cancel, then OK.
    zoomTo(2);
    tick(4000);
    key(RIGHT); key(38);
    key(BACK); key(BACK);
    expect(api.zoom.level).toBe(1);
    wheel(layer, -53, 0.2, 0.1);
    tick(200);
    key(UP);
    expect(api.zoom.level).toBe(2);
    act(() => api.startBox());
    expect(pane(r).style.transform).toBe('none');
    key(BACK); // restores 2× from 1×: one glide
    expect(pane(r).style.transform).toBe(toTransform(api.zoom));
    act(() => api.startBox());
    key(OK); // frames the box at 2×, from 1×
    expect(pane(r).style.transform).toBe(toTransform(api.zoom));
    tick(1000);
    expect(log.length).toBeGreaterThan(8);
    checkRules(log);
  });

  it('on modern (top 4×) the same rules hold, and restoring 3× from the box climbs through 2×', () => {
    const { r, layer } = start();
    const log = logPane(pane(r));
    zoomTo(3);
    tick(4000);
    key(RIGHT); key(38);
    key(BACK); key(BACK); key(BACK);
    expect(api.zoom.level).toBe(1);
    wheel(layer, -53, 0.2, 0.1);
    tick(200);
    key(UP); key(UP);
    expect(api.zoom.level).toBe(3);
    act(() => api.startBox());
    expect(pane(r).style.transform).toBe('none');
    key(BACK); // restores 3× from 1×
    expect(api.zoom.level).toBe(3);
    // It climbs: 2× first, then 3× one glide later.
    expect(scaleOf(pane(r).style.transform)).toBe(2);
    tick(zoomMs());
    expect(pane(r).style.transform).toBe(toTransform(api.zoom));
    act(() => api.startBox());
    key(OK);
    expect(pane(r).style.transform).toBe(toTransform(api.zoom));
    tick(1000);
    expect(log.length).toBeGreaterThan(10);
    checkRules(log);
  });

  // 3× exists only on the modern build; the climb is the same code on both.
  it('a layer mounted already zoomed (a recording reloading at 3×) climbs from 1× through 2×', () => {
    const r = render(<ZoomLayer zoom={{ level: 3, cx: 0.4, cy: 0.3 }} showChrome={false}><video /></ZoomLayer>);
    const el = r.container.querySelector('.zoom-pane') as HTMLElement;
    expect(scaleOf(el.style.transform)).toBe(2);
    tick(zoomMs());
    expect(el.style.transform).toBe(toTransform({ level: 3, cx: 0.4, cy: 0.3 }));
  });

  it('re-entry: the stream re-attaching at 3× resets the pane to 1× (no glide), then glides up to the same transform, once', () => {
    const { r, onZoom } = start({ still: 'data:image/png;base64,AAAA' });
    zoomTo(3);
    tick(4000);
    key(RIGHT); key(40);
    tick(1000);
    const target = toTransform(api.zoom);
    expect(pane(r).style.transform).toBe(target);
    const state = api.zoom;
    const frame = (r.container.querySelector('.zoom-frame') as HTMLElement).getAttribute('style');
    const zoomCalls = onZoom.mock.calls.length;
    const log = logPane(pane(r));
    // Ring reconnects: the stream is attached again (loadstart), twice in a row as it settles.
    const video = r.container.querySelector('video') as HTMLVideoElement;
    act(() => { video.dispatchEvent(new Event('loadstart')); });
    act(() => { video.dispatchEvent(new Event('loadstart')); });
    tick(2000);
    // Exactly one reset to none, made with no transition; every other write glides.
    expect(log.filter((w) => w.transform === 'none')).toEqual([{ transform: 'none', transition: 'none' }]);
    expect(log[0]).toEqual({ transform: 'none', transition: 'none' });
    expect(log.slice(1).map((w) => scaleOf(w.transform))).toEqual([2, 3]);
    checkRules(log);
    expect(pane(r).style.transform).toBe(target);
    expect(pane(r).style.transition).toBe('');
    // The zoom state and the mini-map never moved.
    expect(api.zoom).toEqual(state);
    expect((r.container.querySelector('.zoom-frame') as HTMLElement).getAttribute('style')).toBe(frame);
    expect(onZoom.mock.calls.length).toBe(zoomCalls);
  });

  it('re-entry: a new <video> in the pane at 2× (a new session) also re-enters, once', () => {
    vi.stubGlobal('__FLAVOR__', 'legacy');
    const { r, rerender } = start();
    zoomTo(2);
    tick(1000);
    const target = toTransform(api.zoom);
    const log = logPane(pane(r));
    rerender(true, 1);
    // Its stream attaches right after.
    act(() => { (r.container.querySelector('video') as HTMLVideoElement).dispatchEvent(new Event('loadstart')); });
    tick(2000);
    expect(log.filter((w) => w.transform === 'none')).toHaveLength(1);
    expect(log[0]).toEqual({ transform: 'none', transition: 'none' });
    checkRules(log);
    expect(pane(r).style.transform).toBe(target);
  });

  it('at 1× a stream re-attaching does nothing', () => {
    const { r } = start();
    const log = logPane(pane(r));
    act(() => { (r.container.querySelector('video') as HTMLVideoElement).dispatchEvent(new Event('loadstart')); });
    tick(2000);
    expect(log).toEqual([]);
  });
});

// On-TV finding 4 (task-4-finding-legacy-cap.md): webOS 5 zooms up to 2× (hardware limit, owner agreed).
describe('webOS 5 cap: up to 2×', () => {
  afterEach(() => { vi.unstubAllGlobals(); });
  const onLegacy = () => vi.stubGlobal('__FLAVOR__', 'legacy');

  it('the levels are picked by flavor in one place', () => {
    onLegacy();
    expect(zoomLevels()).toEqual([1, 1.5, 2]);
    vi.stubGlobal('__FLAVOR__', 'modern');
    expect(zoomLevels()).toEqual([1, 1.5, 2, 3, 4]);
  });

  it('legacy: Channel up stops at 2×; more presses do nothing (no change, no onZoom, no badge, never past the bar)', () => {
    onLegacy();
    const { r, onZoom, pastScreen } = start();
    key(UP); key(UP);
    expect(api.zoom).toEqual({ level: 2, cx: 0.5, cy: 0.5 });
    tick(4000);
    const transform = pane(r).style.transform;
    const calls = onZoom.mock.calls.length;
    expect(api.chromeVisible).toBe(false);
    key(UP); key(UP); key(UP);
    expect(api.zoom).toEqual({ level: 2, cx: 0.5, cy: 0.5 });
    expect(pane(r).style.transform).toBe(transform);
    expect(onZoom.mock.calls.length).toBe(calls);
    expect(api.chromeVisible).toBe(false);
    expect(barState(r)).toBe('hidden');
    expect(pastScreen).not.toHaveBeenCalled();
    expect(r.container.querySelector('.zoom-badge')!.textContent).toBe('2×');
  });

  it('legacy: the wheel stops at 2×, anchored on the way', () => {
    onLegacy();
    const { layer } = start();
    for (let i = 0; i < 6; i++) { wheel(layer, -53, 0.1, 0.1); tick(BURST_END); }
    expect(api.zoom.level).toBe(2);
    near(under(api.zoom, 0.1, api.zoom.cx), 0.1);
    near(under(api.zoom, 0.1, api.zoom.cy), 0.1);
    for (let i = 0; i < 6; i++) { wheel(layer, 53, 0.1, 0.1); tick(BURST_END); }
    expect(api.zoom).toEqual({ level: 1, cx: 0.5, cy: 0.5 });
  });

  it('legacy: the box frames at 2×, and Channel up after it stays at 2×', () => {
    onLegacy();
    start();
    act(() => api.startBox());
    key(RIGHT);
    key(OK);
    expect(api.zoom.level).toBe(2);
    near(api.zoom.cx, 0.6);
    key(UP);
    expect(api.zoom.level).toBe(2);
    near(api.zoom.cx, 0.6);
  });

  it('modern still reaches 4× with Channel up and the wheel', () => {
    const { layer } = start();
    for (let i = 0; i < 6; i++) key(UP);
    expect(api.zoom.level).toBe(4);
    for (let i = 0; i < 6; i++) key(DOWN);
    for (let i = 0; i < 6; i++) { wheel(layer, -53, 0.5, 0.5); tick(BURST_END); }
    expect(api.zoom.level).toBe(4);
  });

  it('legacy: a 2× pan into every corner keeps the right and bottom overflow within one screen', () => {
    onLegacy();
    const { r } = start();
    zoomTo(2);
    tick(4000);
    const overflow = () => {
      const m = /^translate\((-?[\d.]+)%, (-?[\d.]+)%\) scale\(([\d.]+)\)$/.exec(pane(r).style.transform) as RegExpExecArray;
      const l = parseFloat(m[3]);
      // Pane W×H scaled by l from its top left, moved by (tx, ty): how far it reaches past the right and bottom.
      return { right: (parseFloat(m[1]) / 100) * W + l * W - W, bottom: (parseFloat(m[2]) / 100) * H + l * H - H };
    };
    const corners: [number, number][] = [[LEFT, 38], [RIGHT, 38], [LEFT, 40], [RIGHT, 40]];
    for (const [h, v] of corners) {
      for (let i = 0; i < 8; i++) { key(h); key(v); }
      expect(api.zoom.level).toBe(2);
      const o = overflow();
      expect(o.right).toBeGreaterThanOrEqual(-1e-6);
      expect(o.bottom).toBeGreaterThanOrEqual(-1e-6);
      expect(o.right).toBeLessThanOrEqual(W + 1e-6);
      expect(o.bottom).toBeLessThanOrEqual(H + 1e-6);
    }
  });
});


// Final review M1: a picture that isn't 16:9 (a 4:3 or square doorbell) is drawn narrower than the
// screen; the layer is its drawn rectangle, so zooming and panning never reach the black bars.
describe('the layer is the picture\'s drawn rectangle', () => {
  const AREA = { w: 1920, h: 1080 };
  function fitted(vw: number, vh: number) {
    const s = start();
    const area = s.r.container.querySelector('.zoom-area') as HTMLElement;
    area.getBoundingClientRect = () => ({ left: 0, top: 0, width: AREA.w, height: AREA.h, right: AREA.w, bottom: AREA.h, x: 0, y: 0 } as DOMRect);
    const v = s.r.container.querySelector('video') as HTMLVideoElement;
    Object.defineProperty(v, 'videoWidth', { configurable: true, get: () => vw });
    Object.defineProperty(v, 'videoHeight', { configurable: true, get: () => vh });
    act(() => { v.dispatchEvent(new Event('loadedmetadata')); });
    return { ...s, v };
  }
  const layerOf = (r: ReturnType<typeof render>) => r.container.querySelector('.zoom') as HTMLElement;

  it('a 4:3 picture: the layer is 1440 × 1080 in the middle; the map is 4:3 too', () => {
    const { r } = fitted(1440, 1080);
    const layer = layerOf(r);
    expect(layer.style.left).toBe('240px');
    expect(layer.style.top).toBe('0px');
    expect(layer.style.width).toBe('1440px');
    expect(layer.style.height).toBe('1080px');
    zoomTo(2);
    const pic = r.container.querySelector('.zoom-map-pic') as HTMLElement;
    expect(pic.style.left).toBe('40px');
    expect(pic.style.width).toBe('240px');
    expect(pic.style.height).toBe('180px');
    // The frame is in the picture's fractions, inside that 4:3 box: at 2× centred, its middle half.
    const frame = r.container.querySelector('.zoom-frame') as HTMLElement;
    expect(frame.style.left).toBe('25%');
    expect(frame.style.width).toBe('50%');
  });

  it('a 16:9 picture fills the screen: no size set on the layer', () => {
    const { r } = fitted(1920, 1080);
    expect(layerOf(r).getAttribute('style')).toBeNull();
  });

  it('a new size (the stream changes resolution, or the window resizes) is measured again', () => {
    const { r, v } = fitted(1440, 1080);
    Object.defineProperty(v, 'videoWidth', { configurable: true, get: () => 1080 });
    act(() => { v.dispatchEvent(new Event('resize')); });
    expect(layerOf(r).style.width).toBe('1080px');
    expect(layerOf(r).style.left).toBe('420px');
    Object.defineProperty(v, 'videoWidth', { configurable: true, get: () => 1920 });
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(layerOf(r).style.width).toBe('');
    expect(layerOf(r).style.left).toBe('');
  });

  for (const [name, vw, vh] of [['4:3', 1440, 1080], ['square', 1080, 1080]] as [string, number, number][]) {
    for (const level of [2, 4]) {
      it('a ' + name + ' picture at ' + level + '×: panning to every edge shows no black', () => {
        const { r } = fitted(vw, vh);
        zoomTo(2);
        if (level === 4) { key(UP); key(UP); }
        expect(api.zoom.level).toBe(level);
        tick(4000);
        for (const [dir, n] of [[LEFT, 12], [RIGHT, 24], [38, 12], [40, 24], [LEFT, 24]] as [number, number][]) {
          for (let i = 0; i < n; i++) key(dir);
          expectNoBlack(layerOf(r), pane(r), AREA, { w: vw, h: vh });
        }
      });
    }
  }

  it('the wheel only acts over the picture, not over the bars beside it', () => {
    const { r } = fitted(1440, 1080);
    const layer = layerOf(r);
    layer.getBoundingClientRect = () => ({ left: 240, top: 0, width: 1440, height: 1080, right: 1680, bottom: 1080, x: 240, y: 0 } as DOMRect);
    fireEvent.wheel(document.body, { deltaY: -53, clientX: 100, clientY: 500 });
    tick(BURST_END);
    expect(api.zoom.level).toBe(1);
    fireEvent.wheel(document.body, { deltaY: -53, clientX: 240 + 360, clientY: 270 });
    tick(BURST_END);
    expect(api.zoom.level).toBe(1.5);
    // The picture point under the pointer (0.25, 0.25 of the picture) stays there.
    near(under(api.zoom, 0.25, api.zoom.cx), 0.25);
    near(under(api.zoom, 0.25, api.zoom.cy), 0.25);
  });
});

// Final review M3: holding OK on the bar's Zoom button opens the box; its auto-repeats (or OK still
// held) must not frame it straight away.
describe('a held OK on Zoom', () => {
  it('opens the box and does not zoom in until OK is let go and pressed again', () => {
    const s = start();
    // Bar button "a" stands for Zoom here.
    s.onBarOk.mockImplementation((id: string) => { if (id === 'a') api.startBox(); });
    act(() => { fireEvent.keyDown(document.body, { keyCode: OK }); });
    expect(api.box).toEqual({ cx: 0.5, cy: 0.5 });
    // Auto-repeats, flagged...
    for (let i = 0; i < 5; i++) fireEvent.keyDown(document.body, { keyCode: OK, repeat: true });
    // ...or not flagged (OK still held: no keyup yet).
    fireEvent.keyDown(document.body, { keyCode: OK });
    expect(api.box).toEqual({ cx: 0.5, cy: 0.5 });
    expect(api.zoom.level).toBe(1);
    expect(s.onBarOk).toHaveBeenCalledTimes(1);
    // Let go, then OK: it frames the box at 2×.
    fireEvent.keyUp(document.body, { keyCode: OK });
    key(OK);
    expect(api.box).toBeNull();
    expect(api.zoom.level).toBe(2);
  });

  it('a box opened by a pointer click takes the first OK; an arrow also readies a box opened by OK', () => {
    const s = start();
    act(() => api.startBox());
    key(OK);
    expect(api.zoom.level).toBe(2);
    key(BACK);
    s.onBarOk.mockImplementation((id: string) => { if (id === 'a') api.startBox(); });
    act(() => { fireEvent.keyDown(document.body, { keyCode: OK }); });
    expect(api.box).not.toBeNull();
    key(RIGHT);
    key(OK);
    expect(api.box).toBeNull();
    expect(api.zoom.level).toBe(2);
    near(api.zoom.cx, 0.6);
  });
});
