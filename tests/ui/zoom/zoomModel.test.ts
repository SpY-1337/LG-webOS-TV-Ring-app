import { ZOOM_LEVELS, LEGACY_ZOOM_LEVELS, ZOOM_IDENTITY, stepZoom, pan, clamp, frameBox, toTransform } from '../../../src/ui/zoom/zoomModel';
import type { ZoomState } from '../../../src/ui/zoom/zoomModel';

const near = (a: number, b: number) => expect(a).toBeCloseTo(b, 9);

describe('zoomModel', () => {
  it('steps 1 -> 1.5 -> 2 -> 3 -> 4 and stays at 4', () => {
    let s: ZoomState = ZOOM_IDENTITY;
    const seen = [s.level];
    for (let i = 0; i < 6; i++) { s = stepZoom(s, 1); seen.push(s.level); }
    expect(seen).toEqual([1, 1.5, 2, 3, 4, 4, 4]);
    expect(ZOOM_LEVELS).toEqual([1, 1.5, 2, 3, 4]);
  });

  it('steps down and stops at 1, centred', () => {
    let s: ZoomState = { level: 2, cx: 0.7, cy: 0.3 };
    s = stepZoom(s, -1);
    expect(s.level).toBe(1.5);
    s = stepZoom(s, -1);
    expect(s).toEqual({ level: 1, cx: 0.5, cy: 0.5 });
    expect(stepZoom(s, -1)).toEqual(ZOOM_IDENTITY);
  });

  it('keeps the point under the pointer fixed', () => {
    const at = { x: 0.25, y: 0.25 };
    const before = stepZoom(ZOOM_IDENTITY, 1, at);
    const s = stepZoom(before, 1, at);
    // picture point under screen fraction `at`: c - 1/(2L) + a/L
    const under = (z: ZoomState, a: number, c: number) => c - 1 / (2 * z.level) + a / z.level;
    near(under(before, at.x, before.cx), 0.25);
    near(under(s, at.x, s.cx), under(before, at.x, before.cx));
    near(under(s, at.y, s.cy), under(before, at.y, before.cy));
  });

  it('pan moves by view fractions and clamps at the edge at 2x', () => {
    const s: ZoomState = { level: 2, cx: 0.5, cy: 0.5 };
    const r = pan(s, 0.1, 0);
    near(r.cx, 0.55);
    const left = pan(s, -10, 0);
    near(left.cx, 0.25);
    const right = pan(s, 10, 0);
    near(right.cx, 0.75);
    near(pan(s, 0, -10).cy, 0.25);
    near(pan(s, 0, 10).cy, 0.75);
  });

  it('clamp at level 1 always gives the centre', () => {
    expect(clamp({ level: 1, cx: 0.1, cy: 0.9 })).toEqual({ level: 1, cx: 0.5, cy: 0.5 });
  });

  it('frameBox centres on the box and clamps', () => {
    expect(frameBox({ cx: 0.5, cy: 0.5 }, 2)).toEqual({ level: 2, cx: 0.5, cy: 0.5 });
    expect(frameBox({ cx: 0.02, cy: 0.99 }, 4)).toEqual({ level: 4, cx: 0.125, cy: 0.875 });
  });

  it('toTransform strings for exact states', () => {
    expect(toTransform(ZOOM_IDENTITY)).toBe('translate(0%, 0%) scale(1)');
    expect(toTransform({ level: 2, cx: 0.5, cy: 0.5 })).toBe('translate(-50%, -50%) scale(2)');
    expect(toTransform({ level: 2, cx: 0.75, cy: 0.25 })).toBe('translate(-100%, 0%) scale(2)');
    expect(toTransform({ level: 4, cx: 0.125, cy: 0.875 })).toBe('translate(0%, -300%) scale(4)');
  });

  it('a resize is a no-op on the fractions', () => {
    const s: ZoomState = { level: 3, cx: 0.4, cy: 0.6 };
    expect(clamp(s)).toEqual(s);
    expect(toTransform(s)).toBe(toTransform({ ...s }));
  });

  it('10 rapid steps stay in range', () => {
    let s: ZoomState = ZOOM_IDENTITY;
    for (let i = 0; i < 10; i++) {
      s = stepZoom(s, i % 3 === 2 ? -1 : 1, { x: 0.9, y: 0.1 });
      const half = 1 / (2 * s.level);
      expect(s.cx).toBeGreaterThanOrEqual(half - 1e-9);
      expect(s.cx).toBeLessThanOrEqual(1 - half + 1e-9);
      expect(s.cy).toBeGreaterThanOrEqual(half - 1e-9);
      expect(s.cy).toBeLessThanOrEqual(1 - half + 1e-9);
      expect(ZOOM_LEVELS).toContain(s.level);
    }
  });
});

describe('zoomModel with a level list (webOS 5: up to 2×)', () => {
  it('steps 1 -> 1.5 -> 2 and stays at 2 (the same state back, so nothing moves)', () => {
    expect(LEGACY_ZOOM_LEVELS).toEqual([1, 1.5, 2]);
    let s: ZoomState = ZOOM_IDENTITY;
    const seen = [s.level];
    for (let i = 0; i < 4; i++) { s = stepZoom(s, 1, { x: 0.2, y: 0.1 }, LEGACY_ZOOM_LEVELS); seen.push(s.level); }
    expect(seen).toEqual([1, 1.5, 2, 2, 2]);
    expect(stepZoom(s, 1, { x: 0.9, y: 0.9 }, LEGACY_ZOOM_LEVELS)).toBe(s);
    expect(stepZoom(s, -1, undefined, LEGACY_ZOOM_LEVELS).level).toBe(1.5);
  });

  it('clamp and frameBox keep the level within the list', () => {
    expect(clamp({ level: 3, cx: 0.1, cy: 0.9 }, LEGACY_ZOOM_LEVELS)).toEqual({ level: 2, cx: 0.25, cy: 0.75 });
    expect(frameBox({ cx: 0.5, cy: 0.5 }, 4, LEGACY_ZOOM_LEVELS).level).toBe(2);
    // The default is the full list.
    expect(clamp({ level: 4, cx: 0.5, cy: 0.5 }).level).toBe(4);
  });
});
