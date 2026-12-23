import type { ComponentChildren, Ref } from 'preact';
import { useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { zoomMs } from '../motion';
import { BOX_LEVEL } from './useZoomKeys';
import { ZOOM_IDENTITY, clamp, toTransform, zoomLevels } from './zoomModel';
import type { ZoomState } from './zoomModel';

/** Signs that the picture was replaced (a new <video>, a stream attached) are one re-entry this long after the last. */
export const REENTRY_SETTLE_MS = 50;

const sameZoom = (a: ZoomState, b: ZoomState) => a.level === b.level && a.cx === b.cx && a.cy === b.cy;

/** The level after `level` in this build's steps (or `level` at the top). */
function nextLevel(level: number): number {
  const levels = zoomLevels();
  for (let i = 0; i < levels.length; i++) if (levels[i] > level) return levels[i];
  return level;
}

function hasVideo(n: Node): boolean {
  const el = n as Element;
  if (el.nodeName === 'VIDEO') return true;
  return typeof el.querySelector === 'function' && !!el.querySelector('video');
}

/**
 * Drives the pane's transform toward `zoom`, the way webOS 5's video plane can follow (on-TV
 * finding, lgtv2): it only zooms past about 2× when the pane leaves `transform: none` through a
 * glide that starts at or under 2×; once transformed, any glide (or jump) works.
 * - Every change glides (CSS: --t-zoom on --ease-zoom; never `transition: none`), except the
 *   re-entry reset below.
 * - From 1× a change goes to 2× at most; a change of more than one level up (Back restoring the
 *   zoom a framing box was opened at, a layer mounted already zoomed) climbs a level per glide,
 *   from 2×. Meanwhile newer targets wait for the climb.
 * - Above 1× the pane is never `none`.
 * - Re-entry: when the picture is replaced at level > 1 (a new <video> in the pane, or a stream
 *   attached again: `loadstart`), the pane jumps to 1× with no glide, takes a reflow, then climbs
 *   back to the same transform. The zoom state (and so the mini-map) never changes.
 * The transform is written to the element directly (not a style prop), so the steps happen exactly.
 */
function usePane(zoom: ZoomState) {
  const paneRef = useRef<HTMLDivElement | null>(null);
  const shown = useRef<ZoomState>(ZOOM_IDENTITY);
  const target = useRef(zoom);
  target.current = zoom;
  const climb = useRef<ReturnType<typeof setTimeout> | null>(null);
  const settle = useRef<ReturnType<typeof setTimeout> | null>(null);

  const paint = (s: ZoomState) => {
    shown.current = s;
    const el = paneRef.current;
    const v = s.level > 1 ? toTransform(s) : 'none';
    if (el && el.style.transform !== v) el.style.transform = v;
  };
  const advanceRef = useRef(() => {});
  advanceRef.current = () => {
    if (climb.current !== null) return;
    const t = target.current;
    const s = shown.current;
    if (sameZoom(t, s)) return;
    let stage = t;
    if (t.level > s.level) {
      const cap = s.level <= 1 ? 2 : nextLevel(s.level);
      if (t.level > cap) stage = clamp({ level: cap, cx: t.cx, cy: t.cy }, zoomLevels());
    }
    paint(stage);
    if (stage !== t) {
      climb.current = setTimeout(() => {
        climb.current = null;
        advanceRef.current();
      }, zoomMs());
    }
  };
  const reenter = () => {
    settle.current = null;
    const el = paneRef.current;
    if (!el || shown.current.level <= 1) return;
    if (climb.current !== null) clearTimeout(climb.current);
    climb.current = null;
    el.style.transition = 'none';
    el.style.transform = 'none';
    shown.current = ZOOM_IDENTITY;
    el.getBoundingClientRect(); // a reflow: the reset takes effect now, with no glide
    el.style.transition = '';
    advanceRef.current();
  };
  const reenterRef = useRef(reenter);
  reenterRef.current = reenter;

  useLayoutEffect(() => {
    const el = paneRef.current;
    if (el) el.style.transform = 'none';
  }, []);
  useLayoutEffect(() => { advanceRef.current(); }, [zoom.level, zoom.cx, zoom.cy]);

  useEffect(() => {
    const el = paneRef.current;
    if (!el) return undefined;
    const sign = () => {
      if (settle.current !== null) clearTimeout(settle.current);
      settle.current = setTimeout(() => reenterRef.current(), REENTRY_SETTLE_MS);
    };
    // Media events don't bubble: listen in the capture phase to hear the <video> inside.
    el.addEventListener('loadstart', sign, true);
    const mo = typeof MutationObserver === 'function'
      ? new MutationObserver((records) => {
        for (let i = 0; i < records.length; i++) {
          const added = records[i].addedNodes;
          for (let j = 0; j < added.length; j++) if (hasVideo(added[j])) { sign(); return; }
        }
      })
      : null;
    if (mo) mo.observe(el, { childList: true, subtree: true });
    return () => {
      el.removeEventListener('loadstart', sign, true);
      if (mo) mo.disconnect();
      if (settle.current !== null) clearTimeout(settle.current);
      if (climb.current !== null) clearTimeout(climb.current);
      settle.current = null;
      climb.current = null;
    };
  }, []);

  return paneRef;
}

const pct = (n: number) => Math.round(n * 100000) / 1000 + '%';
const px = (n: number) => Math.round(n * 100) / 100 + 'px';

export interface Rect { left: number; top: number; width: number; height: number }

/** Where `object-fit: contain` draws a `pw` × `ph` picture in a `w` × `h` box. */
export function containRect(w: number, h: number, pw: number, ph: number): Rect {
  const s = Math.min(w / pw, h / ph);
  const width = pw * s;
  const height = ph * s;
  return { left: (w - width) / 2, top: (h - height) / 2, width, height };
}

/** The mini-map's box (CSS .zoom-map content box: keep in step). */
const MAP_W = 320;
const MAP_H = 180;

/**
 * The picture's shape and where it is drawn in the zoom area: the video's own size
 * (`videoWidth` × `videoHeight`) fitted (`contain`) into the area. Re-measured when a <video>
 * arrives under the pane (the doorbell bar's video is moved in already playing: it fires no
 * `loadedmetadata`, so it is measured with the size it has), when a video learns its size
 * (`loadedmetadata`) or changes it (`resize`), and when the area or window resizes.
 * Null rect: the picture fills the area (or its size is not known yet).
 */
function usePictureFit(areaRef: { current: HTMLDivElement | null }, paneRef: { current: HTMLDivElement | null }) {
  const [fit, setFit] = useState<{ rect: Rect | null; aspect: number | null }>({ rect: null, aspect: null });
  useEffect(() => {
    const area = areaRef.current;
    const pane = paneRef.current;
    if (!area || !pane) return undefined;
    const measure = () => {
      const v = pane.querySelector('video');
      const vw = v ? v.videoWidth : 0;
      const vh = v ? v.videoHeight : 0;
      const a = area.getBoundingClientRect();
      let rect: Rect | null = null;
      const aspect = vw && vh ? vw / vh : null;
      if (aspect && a.width && a.height) {
        const r = containRect(a.width, a.height, vw, vh);
        if (Math.abs(r.width - a.width) >= 1 || Math.abs(r.height - a.height) >= 1) rect = r;
      }
      setFit((prev) => {
        const same = prev.aspect === aspect && (prev.rect === rect || (!!prev.rect && !!rect &&
          prev.rect.left === rect.left && prev.rect.top === rect.top && prev.rect.width === rect.width && prev.rect.height === rect.height));
        return same ? prev : { rect, aspect };
      });
    };
    measure();
    // Media events don't bubble: the capture phase hears the <video> inside the pane.
    pane.addEventListener('loadedmetadata', measure, true);
    pane.addEventListener('resize', measure, true);
    window.addEventListener('resize', measure);
    const mo = typeof MutationObserver === 'function'
      ? new MutationObserver((records) => {
        for (let i = 0; i < records.length; i++) {
          const added = records[i].addedNodes;
          for (let j = 0; j < added.length; j++) if (hasVideo(added[j])) { measure(); return; }
        }
      })
      : null;
    if (mo) mo.observe(pane, { childList: true, subtree: true });
    const RO = (window as unknown as { ResizeObserver?: new (cb: () => void) => { observe(el: Element): void; disconnect(): void } }).ResizeObserver;
    const ro = RO ? new RO(measure) : null;
    if (ro) ro.observe(area);
    return () => {
      pane.removeEventListener('loadedmetadata', measure, true);
      pane.removeEventListener('resize', measure, true);
      window.removeEventListener('resize', measure);
      if (mo) mo.disconnect();
      if (ro) ro.disconnect();
    };
  }, []);
  return fit;
}

/** `2`, `1.5`: the badge's number. */
function levelText(level: number): string {
  return String(Math.round(level * 10) / 10);
}

/**
 * The framing box: a thin Ring-blue outline (half the picture: BOX_LEVEL) with the picture
 * outside it softly dimmed by four panels. Each part is the size of the layer (or of a box row)
 * and only moved by `transform`, so the box glides between arrow presses.
 */
function FramingBox(props: { box: { cx: number; cy: number } }) {
  const half = 1 / (2 * BOX_LEVEL);
  const size = 2 * half;
  const l = props.box.cx - half;
  const t = props.box.cy - half;
  const row = pct(t / size);
  return (
    <div class="zoom-box-layer" aria-hidden="true">
      <div class="zoom-dim" style={{ transform: 'translateY(' + pct(t - 1) + ')' }} />
      <div class="zoom-dim" style={{ transform: 'translateY(' + pct(t + size) + ')' }} />
      <div class="zoom-dim zoom-dim-row" style={{ transform: 'translate(' + pct(l - 1) + ', ' + row + ')' }} />
      <div class="zoom-dim zoom-dim-row" style={{ transform: 'translate(' + pct(l + size) + ', ' + row + ')' }} />
      <div class="zoom-box" style={{ transform: 'translate(' + pct(l / size) + ', ' + row + ')' }} />
    </div>
  );
}

/**
 * Wraps a camera picture (the <video>) so it can zoom. The zoom area fills its container; inside
 * it, the layer (an `overflow: hidden` box) is exactly where the picture is drawn, so a picture of
 * any shape (a 4:3 or square doorbell, a recording in the Player's shorter stage) zooms and pans
 * only over itself, never into black bars. Its pane is scaled and moved by `zoom`. Bottom right of
 * the area: the level badge and a mini-map (`still`, or a dark box, shaped like the picture, with a
 * frame on the part in view). They show with `showChrome` while zoomed and fade otherwise; `box`
 * draws the framing box over the picture.
 */
export function ZoomLayer(props: {
  zoom: ZoomState;
  still?: string;
  showChrome: boolean;
  box?: { cx: number; cy: number } | null;
  /** useZoomKeys' `layerRef`: the wheel and drag read the pointer against this box. */
  layerRef?: Ref<HTMLDivElement>;
  children: ComponentChildren;
}) {
  const z = props.zoom;
  const zoomed = z.level > 1;
  const paneRef = usePane(z);
  const areaRef = useRef<HTMLDivElement | null>(null);
  const fit = usePictureFit(areaRef, paneRef);
  const r = fit.rect;
  const mapPic = fit.aspect ? containRect(MAP_W, MAP_H, fit.aspect, 1) : null;
  // While the chrome fades out after Back to 1×, it keeps the last zoomed level and frame.
  const last = useRef<ZoomState | null>(null);
  if (zoomed) last.current = z;
  const shown = last.current;
  const half = shown ? 1 / (2 * shown.level) : 0.5;
  return (
    <div class="zoom-area" ref={areaRef}>
      <div
        class="zoom"
        ref={props.layerRef}
        style={r ? { left: px(r.left), top: px(r.top), width: px(r.width), height: px(r.height) } : undefined}
      >
        <div class="zoom-pane" ref={paneRef}>
          {props.children}
        </div>
        {props.box && <FramingBox box={props.box} />}
      </div>
      {shown && (
        <div class={'zoom-chrome' + (props.showChrome && zoomed ? '' : ' is-hidden')} aria-hidden="true">
          <span class="zoom-badge">{levelText(shown.level) + '×'}</span>
          <div class="zoom-map">
            <div
              class="zoom-map-pic"
              style={mapPic ? { left: px(mapPic.left), top: px(mapPic.top), width: px(mapPic.width), height: px(mapPic.height) } : undefined}
            >
              {props.still && <img class="zoom-map-still" src={props.still} alt="" />}
              <div
                class="zoom-frame"
                style={{ left: pct(shown.cx - half), top: pct(shown.cy - half), width: pct(2 * half), height: pct(2 * half) }}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
