// Pure zoom/pan model for a camera picture. The view centre is kept in picture fractions (0..1),
// so a window or box resize never changes the state.

import { isLegacy } from '../../platform/flavor';

/** The zoom steps on webOS 23 (the modern build). */
export const ZOOM_LEVELS = [1, 1.5, 2, 3, 4];
/**
 * The zoom steps on webOS 5 (the legacy build): up to 2×. Past 2×, its hardware video plane shows
 * the wrong part of the picture whenever the zoomed video overflows the right or bottom edge by
 * more than a screen (on-TV finding 4, owner agreed). At 2× that never happens.
 */
export const LEGACY_ZOOM_LEVELS = [1, 1.5, 2];

/** The zoom steps for this build: the one place the flavor picks them. */
export function zoomLevels(): number[] {
  return isLegacy() ? LEGACY_ZOOM_LEVELS : ZOOM_LEVELS;
}

export interface ZoomState { level: number; cx: number; cy: number }

export const ZOOM_IDENTITY: ZoomState = { level: 1, cx: 0.5, cy: 0.5 };

function clampAxis(c: number, level: number): number {
  const half = 1 / (2 * level);
  return Math.min(1 - half, Math.max(half, c));
}

/**
 * Keeps the view inside the picture (at level 1 that means the centre), and the level within
 * `levels`' range.
 */
export function clamp(s: ZoomState, levels: number[] = ZOOM_LEVELS): ZoomState {
  const level = Math.min(levels[levels.length - 1], Math.max(levels[0], s.level));
  return { level, cx: clampAxis(s.cx, level), cy: clampAxis(s.cy, level) };
}

function nearestIndex(level: number, levels: number[]): number {
  let best = 0;
  for (let i = 1; i < levels.length; i++) {
    if (Math.abs(levels[i] - level) < Math.abs(levels[best] - level)) best = i;
  }
  return best;
}

/**
 * Next (dir 1) or previous (dir -1) level. With `at` (screen fractions) the picture point under
 * that spot stays under it.
 */
export function stepZoom(s: ZoomState, dir: 1 | -1, at?: { x: number; y: number }, levels: number[] = ZOOM_LEVELS): ZoomState {
  const i = Math.min(levels.length - 1, Math.max(0, nearestIndex(s.level, levels) + dir));
  const level = levels[i];
  // Already at the end of the steps: nothing moves (no re-anchoring wobble).
  if (level === s.level) return s;
  if (level === 1) return { level: 1, cx: 0.5, cy: 0.5 };
  const ax = at ? at.x : 0.5;
  const ay = at ? at.y : 0.5;
  // Picture point under the pointer now, then the centre that keeps it there at the new level.
  const px = s.cx - 1 / (2 * s.level) + ax / s.level;
  const py = s.cy - 1 / (2 * s.level) + ay / s.level;
  return clamp({ level, cx: px - ax / level + 1 / (2 * level), cy: py - ay / level + 1 / (2 * level) }, levels);
}

/** Moves the view by `dx`/`dy`, in fractions of the view (the arrow step is 0.1). */
export function pan(s: ZoomState, dx: number, dy: number): ZoomState {
  return clamp({ level: s.level, cx: s.cx + dx / s.level, cy: s.cy + dy / s.level });
}

/** Centres the view on a box centre (picture fractions) at `level`. */
export function frameBox(box: { cx: number; cy: number }, level: number, levels: number[] = ZOOM_LEVELS): ZoomState {
  return clamp({ level, cx: box.cx, cy: box.cy }, levels);
}

function fmt(n: number): string {
  const r = Math.round(n * 1000) / 1000;
  return String(r === 0 ? 0 : r);
}

/** CSS transform for a `transform-origin: 0 0` box the size of the picture. */
export function toTransform(s: ZoomState): string {
  const tx = (0.5 - s.cx * s.level) * 100;
  const ty = (0.5 - s.cy * s.level) * 100;
  return 'translate(' + fmt(tx) + '%, ' + fmt(ty) + '%) scale(' + fmt(s.level) + ')';
}
