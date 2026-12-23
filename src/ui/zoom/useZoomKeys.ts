import type { RefObject } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { toRemoteKey } from '../../platform/keys';
import type { RemoteKey } from '../../platform/keys';
import { useDialogOpen } from '../router';
import { ZOOM_IDENTITY, frameBox, pan, stepZoom, zoomLevels } from './zoomModel';
import type { ZoomState } from './zoomModel';

/** One arrow press pans this fraction of the view. */
export const PAN_STEP = 0.1;
/** One arrow press moves the framing box this fraction of the picture. */
export const BOX_STEP = 0.1;
/** The framing box is the view at this level (half size); OK zooms into it at this level. */
export const BOX_LEVEL = 2;
/** The badge and map fade this long after the last zoom or pan. */
export const CHROME_HIDE_MS = 2000;
/**
 * One Magic Remote wheel notch arrives as a burst of 3 to 5 `wheel` events spread over up to about
 * 300 ms, sometimes with mixed signs (webOS 5, measured on the TV). Events less than this apart
 * are one burst; the burst ends after this long with no wheel event, and only then steps, once.
 */
export const WHEEL_BURST_GAP_MS = 200;

export interface ZoomBox { cx: number; cy: number }

export interface ZoomKeysOptions {
  /** Keys, wheel and drag act only while true (the screen is on top and its picture can zoom). */
  enabled: boolean;
  /** Live: the control bar shows, so the arrows move its focus instead of panning. */
  barVisible: boolean;
  /** `live` (live and doorbell view, with a control bar) or `player` (recordings, no bar). */
  mode: 'live' | 'player';
  /** Runs after every change of zoom or pan. */
  onZoom(s: ZoomState): void;
}

export interface ZoomKeys {
  zoom: ZoomState;
  /** The framing box (centre in picture fractions) while it is open. */
  box: ZoomBox | null;
  /** The badge and map show: zoomed, and zooming or panning lately or with the bar. */
  chromeVisible: boolean;
  /** Opens the framing box at the centre of the whole picture (the bar's Zoom button). */
  startBox(): void;
  /**
   * Closes the box as Back would (back to the zoom it was opened at); nothing if it is closed. For
   * the screen when something must have OK at once (the siren starting: Stop siren takes the focus).
   */
  cancelBox(): void;
  /** Back to the whole picture, box closed. */
  reset(): void;
  /**
   * For useAutoHide's `ignoreKeys`: true for a key the zoom takes now (it stops those itself first,
   * so this only keeps the bar's contract explicit). Stable, reads the latest state.
   */
  ignoreKeys(k: RemoteKey): boolean;
  /** Put on the ZoomLayer (`layerRef`): wheel and drag map the pointer through its box. */
  layerRef: RefObject<HTMLDivElement | null>;
}

const BOX_HALF = 1 / (2 * BOX_LEVEL);
const clampBox = (v: number) => Math.min(1 - BOX_HALF, Math.max(BOX_HALF, v));

const ARROWS: { [k: string]: [number, number] } = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] };

/**
 * Remote keys and the Magic Remote for a zoomable picture (see the camera zoom spec).
 *
 * Keys are read on the window in the capture phase, before useAutoHide (document, capture) and the
 * focus system (document, bubble), and a key the zoom takes is stopped there: it never reveals the
 * bar, moves the bar's focus, or reaches the screen (Player's skip). Every other key passes untouched.
 * - Channel up / down: one step in or out around the centre of the view.
 * - Arrows: pan while zoomed, in live mode only while the bar is hidden (with the bar they move
 *   its focus, as today). Player mode: only while zoomed, so at 1× Left/Right still skip.
 * - OK is not taken: live, it reveals the bar (useAutoHide); Player, it pauses.
 * - Back while zoomed steps out one level; at 1× it is the screen's own Back.
 * - The box (startBox): the arrows move it, OK zooms into it at BOX_LEVEL, Back cancels it
 *   (back to the zoom it was opened at).
 * - Wheel: one step per notch, a burst of events (WHEEL_BURST_GAP_MS), applied when the burst ends,
 *   in the direction of its summed deltaY (0: none), around the burst's last pointer: the picture
 *   point under it stays there (clientX/clientY against the layer's own box, which is never
 *   transformed; only its pane is), unless that would show past the picture's edge. Drag with the wheel button held: the picture
 *   follows the pointer, and those pointer moves don't bring the bar back.
 * Nothing acts while a Yes/No question or the doorbell bar has the keys.
 */
export function useZoomKeys(opts: ZoomKeysOptions): ZoomKeys {
  const dialogOpen = useDialogOpen();
  const [zoom, setZoom] = useState<ZoomState>(ZOOM_IDENTITY);
  const [box, setBoxState] = useState<ZoomBox | null>(null);
  const [recent, setRecent] = useState(false);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const zoomRef = useRef<ZoomState>(ZOOM_IDENTITY);
  const boxRef = useRef<ZoomBox | null>(null);
  /** The zoom the box was opened at: Back restores it. */
  const beforeBox = useRef<ZoomState>(ZOOM_IDENTITY);
  const drag = useRef<{ x: number; y: number } | null>(null);
  /** OK is held down (its keydown came, its keyup not yet). */
  const okDown = useRef(false);
  /**
   * The open box takes OK only once OK has been let go since it opened (or another key pressed):
   * holding OK on the Zoom button opens the box, and its auto-repeats must not zoom straight in.
   */
  const boxArmed = useRef(true);
  /** The wheel burst under way: its summed deltaY, last pointer, and the timer that ends it. */
  const burst = useRef<{ sum: number; at: { x: number; y: number }; timer: ReturnType<typeof setTimeout> } | null>(null);
  const dropBurst = () => {
    if (burst.current) clearTimeout(burst.current.timer);
    burst.current = null;
  };
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const usableRef = useRef(false);
  usableRef.current = opts.enabled && !dialogOpen;

  const setBox = (b: ZoomBox | null) => {
    boxRef.current = b;
    setBoxState(b);
  };
  /** Shows the chrome now and hides it CHROME_HIDE_MS after the last call. */
  const touch = () => {
    setRecent(true);
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setRecent(false);
    }, CHROME_HIDE_MS);
  };
  const apply = (next: ZoomState, moved: boolean) => {
    const cur = zoomRef.current;
    if (moved) touch();
    if (next.level === cur.level && next.cx === cur.cx && next.cy === cur.cy) return;
    zoomRef.current = next;
    setZoom(next);
    optsRef.current.onZoom(next);
  };
  const closeBox = (restore: boolean) => {
    if (!boxRef.current) return;
    setBox(null);
    if (restore) apply(beforeBox.current, false);
  };

  /** Whether the zoom takes key `k` now (the same answer drives the listener and ignoreKeys). */
  const takes = (k: RemoteKey): boolean => {
    if (!usableRef.current) return false;
    if (k === 'channelUp' || k === 'channelDown') return true;
    const arrow = !!ARROWS[k];
    if (boxRef.current) return arrow || k === 'ok' || k === 'back';
    const zoomed = zoomRef.current.level > 1;
    if (arrow) return zoomed && (optsRef.current.mode === 'player' || !optsRef.current.barVisible);
    return k === 'back' && zoomed;
  };
  const takesRef = useRef(takes);
  takesRef.current = takes;

  const act = (k: RemoteKey) => {
    const cur = zoomRef.current;
    const b = boxRef.current;
    if (k === 'channelUp' || k === 'channelDown') {
      closeBox(false);
      const next = stepZoom(zoomRef.current, k === 'channelUp' ? 1 : -1, undefined, zoomLevels());
      // At the top (or 1×) the key does nothing at all: no change, no badge.
      if (next !== zoomRef.current) apply(next, true);
    } else if (b) {
      const d = ARROWS[k];
      if (d) setBox({ cx: clampBox(b.cx + d[0] * BOX_STEP), cy: clampBox(b.cy + d[1] * BOX_STEP) });
      else if (k === 'ok') {
        setBox(null);
        apply(frameBox(b, BOX_LEVEL, zoomLevels()), true);
      } else closeBox(true);
    } else if (ARROWS[k]) {
      apply(pan(cur, ARROWS[k][0] * PAN_STEP, ARROWS[k][1] * PAN_STEP), true);
    } else if (k === 'back') {
      apply(stepZoom(cur, -1, undefined, zoomLevels()), true);
    }
  };
  const actRef = useRef(act);
  actRef.current = act;

  /** The pointer as fractions of the layer, or null when it is outside it. */
  const pointAt = (ev: MouseEvent): { x: number; y: number } | null => {
    const el = layerRef.current;
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    const x = (ev.clientX - r.left) / r.width;
    const y = (ev.clientY - r.top) / r.height;
    return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : null;
  };
  const wheelRef = useRef((ev: WheelEvent) => {});
  wheelRef.current = (ev: WheelEvent) => {
    if (!usableRef.current || !ev.deltaY) return;
    const at = pointAt(ev);
    if (!at) return;
    ev.preventDefault();
    const b = burst.current;
    if (b) clearTimeout(b.timer);
    const sum = (b ? b.sum : 0) + ev.deltaY;
    const burstTimer = setTimeout(() => {
      const done = burst.current;
      burst.current = null;
      if (!done || !done.sum || !usableRef.current) return;
      closeBox(false);
      const next = stepZoom(zoomRef.current, done.sum < 0 ? 1 : -1, done.at, zoomLevels());
      if (next !== zoomRef.current) apply(next, true);
    }, WHEEL_BURST_GAP_MS);
    burst.current = { sum, at, timer: burstTimer };
  };
  const dragRef = useRef((ev: MouseEvent) => {});
  dragRef.current = (ev: MouseEvent) => {
    const el = layerRef.current;
    if (ev.type === 'mousedown') {
      if (ev.button !== 1 || !usableRef.current || boxRef.current || zoomRef.current.level <= 1 || !pointAt(ev)) return;
      ev.preventDefault(); // no autoscroll
      drag.current = { x: ev.clientX, y: ev.clientY };
      return;
    }
    const d = drag.current;
    if (!d) return;
    // Any button let go, or a move with the wheel button no longer held, ends the drag. A drag that
    // missed its mouseup must never go on panning with every pointer move (moving up to point at
    // the top would push the picture down).
    if (ev.type === 'mouseup' || (typeof ev.buttons === 'number' && (ev.buttons & 4) === 0)) {
      drag.current = null;
      return;
    }
    // A drag move: never seen by useAutoHide, so panning doesn't bring the bar back.
    ev.stopPropagation();
    if (!el || !usableRef.current) return;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return;
    const dx = (ev.clientX - d.x) / r.width;
    const dy = (ev.clientY - d.y) / r.height;
    drag.current = { x: ev.clientX, y: ev.clientY };
    if (dx || dy) apply(pan(zoomRef.current, -dx, -dy), true);
  };

  useEffect(() => {
    if (!opts.enabled) {
      drag.current = null;
      dropBurst();
      closeBox(true);
      // OK's keyup may come while off (OK opened the Replies panel): never carry a stale "held".
      okDown.current = false;
      boxArmed.current = true;
      return undefined;
    }
    const onKey = (ev: KeyboardEvent) => {
      drag.current = null; // a key (the wheel's own press is OK) ends any drag
      const k = toRemoteKey(ev);
      if (k === 'ok') okDown.current = true;
      else if (k) boxArmed.current = true;
      if (!k || !takesRef.current(k)) return;
      ev.preventDefault();
      ev.stopPropagation();
      // A held OK (auto-repeat, or no keyup yet since the box opened) does nothing to the box.
      if (k === 'ok' && boxRef.current && (ev.repeat || !boxArmed.current)) return;
      actRef.current(k);
    };
    const onKeyUp = (ev: KeyboardEvent) => {
      if (toRemoteKey(ev) !== 'ok') return;
      okDown.current = false;
      boxArmed.current = true;
    };
    const onWheel = (ev: WheelEvent) => wheelRef.current(ev);
    const onMouse = (ev: MouseEvent) => dragRef.current(ev);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('keyup', onKeyUp, true);
    // Not passive: preventDefault keeps the wheel from scrolling anything under the picture.
    window.addEventListener('wheel', onWheel, { capture: true, passive: false });
    window.addEventListener('mousedown', onMouse, true);
    window.addEventListener('mousemove', onMouse, true);
    window.addEventListener('mouseup', onMouse, true);
    const onBlur = () => {
      drag.current = null;
      okDown.current = false;
      boxArmed.current = true;
    };
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('wheel', onWheel, true);
      window.removeEventListener('mousedown', onMouse, true);
      window.removeEventListener('mousemove', onMouse, true);
      window.removeEventListener('mouseup', onMouse, true);
      drag.current = null;
    };
  }, [opts.enabled]);

  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
    dropBurst();
  }, []);

  const startBox = useCallback(() => {
    if (!usableRef.current || boxRef.current) return;
    beforeBox.current = zoomRef.current;
    drag.current = null;
    // Opened by OK (still held): it waits for OK to be let go. By a pointer click: ready.
    boxArmed.current = !okDown.current;
    setBox({ cx: 0.5, cy: 0.5 });
    apply(ZOOM_IDENTITY, false);
  }, []);
  const cancelBox = useCallback(() => closeBox(true), []);
  const reset = useCallback(() => {
    drag.current = null;
    setBox(null);
    apply(ZOOM_IDENTITY, false);
  }, []);
  const ignoreKeys = useCallback((k: RemoteKey) => takesRef.current(k), []);

  const chromeVisible = !box && zoom.level > 1 && (recent || (opts.mode === 'live' && opts.barVisible));
  return { zoom, box, chromeVisible, startBox, cancelBox, reset, ignoreKeys, layerRef };
}
