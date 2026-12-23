// Camera zoom: checks that a zoomed picture shows no black (final review I1/M1).
import { expect } from 'vitest';

/** The pane's transform as fractions of the layer: translate (tx, ty) and scale l. */
export function paneOf(el: HTMLElement): { tx: number; ty: number; l: number } {
  const t = el.style.transform;
  if (!t || t === 'none') return { tx: 0, ty: 0, l: 1 };
  const m = /^translate\((-?[\d.]+)%, (-?[\d.]+)%\) scale\(([\d.]+)\)$/.exec(t) as RegExpExecArray;
  return { tx: parseFloat(m[1]) / 100, ty: parseFloat(m[2]) / 100, l: parseFloat(m[3]) };
}

/**
 * No black shows: the layer has the video's own shape (so the video fills the pane, no bars inside
 * it), it sits inside the area, and the scaled pane covers the whole layer.
 */
export function expectNoBlack(layer: HTMLElement, paneEl: HTMLElement, area: { w: number; h: number }, video: { w: number; h: number }) {
  const left = parseFloat(layer.style.left);
  const top = parseFloat(layer.style.top);
  const w = parseFloat(layer.style.width);
  const h = parseFloat(layer.style.height);
  expect(w / h).toBeCloseTo(video.w / video.h, 3);
  expect(left).toBeGreaterThanOrEqual(-0.01);
  expect(top).toBeGreaterThanOrEqual(-0.01);
  expect(left + w).toBeLessThanOrEqual(area.w + 0.01);
  expect(top + h).toBeLessThanOrEqual(area.h + 0.01);
  // One side fills the area (contain).
  expect(Math.abs(w - area.w) < 0.02 || Math.abs(h - area.h) < 0.02).toBe(true);
  const p = paneOf(paneEl);
  expect(p.tx).toBeLessThanOrEqual(1e-6);
  expect(p.ty).toBeLessThanOrEqual(1e-6);
  expect(p.tx + p.l).toBeGreaterThanOrEqual(1 - 1e-6);
  expect(p.ty + p.l).toBeGreaterThanOrEqual(1 - 1e-6);
}
