// Owner (Task 27 fix round 2): tiles are exactly 16:9, so the camera picture fills each tile edge
// to edge (no letterbox), the LIVE outline hugs the picture and the badges sit in its corners.
// The tiles are centred together in the screen area.
import { GRID_AREA, tileRects } from '../../src/screens/MultiView';
import type { Rect } from '../../src/screens/MultiView';
import { shuffleSlots } from '../../src/screens/Shuffle';

function is169(r: Rect) {
  expect(Math.abs(r.width - (r.height * 16) / 9)).toBeLessThanOrEqual(1);
}
function inside(r: Rect, a: Rect) {
  expect(r.left).toBeGreaterThanOrEqual(a.left);
  expect(r.top).toBeGreaterThanOrEqual(a.top);
  expect(r.left + r.width).toBeLessThanOrEqual(a.left + a.width);
  expect(r.top + r.height).toBeLessThanOrEqual(a.top + a.height);
}
/** The group's bounding box sits in the middle of the area (±1 px). */
function centred(rs: Rect[], a: Rect) {
  const l = Math.min(...rs.map((r) => r.left));
  const t = Math.min(...rs.map((r) => r.top));
  const r = Math.max(...rs.map((x) => x.left + x.width));
  const b = Math.max(...rs.map((x) => x.top + x.height));
  expect(Math.abs(l - a.left - (a.left + a.width - r))).toBeLessThanOrEqual(1);
  expect(Math.abs(t - a.top - (a.top + a.height - b))).toBeLessThanOrEqual(1);
}
function noOverlap(rs: Rect[]) {
  for (let i = 0; i < rs.length; i++) {
    for (let j = i + 1; j < rs.length; j++) {
      const a = rs[i], b = rs[j];
      const apart = a.left + a.width <= b.left || b.left + b.width <= a.left || a.top + a.height <= b.top || b.top + b.height <= a.top;
      expect(apart).toBe(true);
    }
  }
}

describe('16:9 tiles', () => {
  for (const n of [1, 2, 3, 4]) {
    it('Multi-view with ' + n + ' camera(s): every tile 16:9, inside the area, centred, no overlap', () => {
      const rs = tileRects(n);
      expect(rs).toHaveLength(n);
      rs.forEach(is169);
      rs.forEach((r) => inside(r, GRID_AREA));
      centred(rs, GRID_AREA);
      noOverlap(rs);
    });
  }

  // Owner (fix round 3): the tiles use the whole screen less 24 px at every edge.
  it('the tile area is the screen less 24 px at every edge', () => {
    expect(GRID_AREA).toEqual({ left: 24, top: 24, width: 1920 - 48, height: 1080 - 48 });
  });

  it('tiles are larger than in fix round 2 (and never smaller)', () => {
    const before: { [n: number]: number } = { 1: 1636, 2: 928, 3: 804, 4: 804 };
    for (const n of [1, 2, 3, 4]) {
      const w = tileRects(n)[0].width;
      expect(w).toBeGreaterThanOrEqual(before[n]);
      if (n !== 2) expect(w).toBeGreaterThan(before[n]); // two side by side were already width-bound
    }
    // One big, three small was width-bound too: not smaller
    expect(shuffleSlots('bigSmall', [1, 2, 3, 4], 1)[0].rect.width).toBeGreaterThanOrEqual(1406);
  });

  it('Multi-view tiles use the space: the 2x2 grid fills the area height', () => {
    const rs = tileRects(4);
    const top = Math.min(...rs.map((r) => r.top));
    const bottom = Math.max(...rs.map((r) => r.top + r.height));
    expect(bottom - top).toBeGreaterThanOrEqual(GRID_AREA.height - 1);
  });

  it('Shuffle four: the 2x2 grid of 16:9 squares', () => {
    const rs = shuffleSlots('four', [1, 2, 3, 4], 1).map((s) => s.rect);
    expect(rs).toEqual(tileRects(4));
  });

  it('Shuffle bigSmall: a 16:9 big area and three 16:9 stills stacked to its right, centred together', () => {
    const slots = shuffleSlots('bigSmall', [1, 2, 3, 4], 2);
    const rs = slots.map((s) => s.rect);
    expect(slots[0].id).toBe(2);
    rs.forEach(is169);
    rs.forEach((r) => inside(r, GRID_AREA));
    centred(rs, GRID_AREA);
    noOverlap(rs);
    const [big, ...small] = rs;
    expect(big.width / GRID_AREA.width).toBeGreaterThan(0.7);
    for (const s of small) {
      expect(s.width).toBe(small[0].width);
      expect(s.left).toBeGreaterThan(big.left + big.width);
    }
    // the stack is as tall as the big area
    expect(small[0].top).toBe(big.top);
    expect(small[2].top + small[2].height).toBe(big.top + big.height);
  });
});
