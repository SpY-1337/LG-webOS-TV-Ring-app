// @vitest-environment jsdom
// Review (Task 27 fix round 4): nothing may overlap. While Shuffle's "next in" pill or Multi-view's
// bottom bar shows, the bottom row's corner badges, Wi-Fi signal and status pill are lifted above
// it (and drop back when it hides).
//
// jsdom has no layout, so the geometry is checked with the layout's own numbers: the tile rects,
// the overlay constants, the inset/size of each element from app.css, and the widest sizes
// measured on the 77" TV (SNAPSHOT badge 348x35 at 24 px; the label pill is taken as up to 1000 px
// wide, wider than any camera name gives). The screen tests (shuffle, multiView) check the lift is
// applied while the overlay shows and removed when it hides.
import { MV_BAR_HEIGHT, OVERLAY_GAP, liftAbove, tileRects } from '../../src/screens/MultiView';
import type { Rect } from '../../src/screens/MultiView';
import { SH_PILL_BOTTOM, SH_PILL_HEIGHT, shuffleSlots } from '../../src/screens/Shuffle';

const SCREEN = { width: 1920, height: 1080 };
const BADGE = { width: 348, height: 35, left: 16, bottom: 12 };
const SIGNAL = { width: 200, height: 44, right: 20, bottom: 14 };
const STATE = { width: 300, height: 48, bottom: 16 };
const NAME = { height: 44, top: 16, left: 20, right: 20 };
const TIME = { width: 110, height: 40, top: 14, right: 16 };

const overlap = (a: Rect, b: Rect) =>
  a.left < b.left + b.width && b.left < a.left + a.width && a.top < b.top + b.height && b.top < a.top + a.height;

/** The rects of a tile's labels, with its bottom-anchored ones lifted by `lift`. */
function labelRects(t: Rect, lift: number, opts: { badge: boolean; signal: boolean; state: boolean; name: boolean; time: boolean }): Array<[string, Rect]> {
  const bottom = t.top + t.height - lift;
  const out: Array<[string, Rect]> = [];
  if (opts.badge) out.push(['badge', { left: t.left + BADGE.left, top: bottom - BADGE.bottom - BADGE.height, width: BADGE.width, height: BADGE.height }]);
  if (opts.signal) out.push(['signal', { left: t.left + t.width - SIGNAL.right - SIGNAL.width, top: bottom - SIGNAL.bottom - SIGNAL.height, width: SIGNAL.width, height: SIGNAL.height }]);
  if (opts.state) out.push(['state', { left: t.left + (t.width - STATE.width) / 2, top: bottom - STATE.bottom - STATE.height, width: STATE.width, height: STATE.height }]);
  if (opts.name) out.push(['name', { left: t.left + NAME.left, top: t.top + NAME.top, width: t.width - NAME.left - NAME.right, height: NAME.height }]);
  if (opts.time) out.push(['time', { left: t.left + t.width - TIME.right - TIME.width, top: t.top + TIME.top, width: TIME.width, height: TIME.height }]);
  return out;
}

describe('the overlays never cover a label (geometry)', () => {
  const pillTop = SCREEN.height - SH_PILL_BOTTOM - SH_PILL_HEIGHT;
  const pill: Rect = { left: (SCREEN.width - 1000) / 2, top: pillTop, width: 1000, height: SH_PILL_HEIGHT };
  const bar: Rect = { left: 0, top: SCREEN.height - MV_BAR_HEIGHT, width: SCREEN.width, height: MV_BAR_HEIGHT };

  for (const layout of ['four', 'bigSmall'] as const) {
    it('Shuffle ' + layout + ': the pill misses every badge, status pill, name and time, wherever the main camera is', () => {
      for (let main = 1; main <= 4; main++) {
        for (const slot of shuffleSlots(layout, [1, 2, 3, 4], main)) {
          const lift = liftAbove(slot.rect, pillTop);
          const isMain = slot.id === main;
          for (const [what, r] of labelRects(slot.rect, lift, { badge: !isMain, signal: false, state: isMain, name: true, time: !isMain })) {
            expect({ layout, main, tile: slot.id, what, overlaps: overlap(pill, r) }).toEqual({ layout, main, tile: slot.id, what, overlaps: false });
          }
        }
      }
    });
  }

  it('Shuffle one: the top label band ends left of the LIVE pill (its text stops 240 px from the right)', () => {
    const live: Rect = { left: SCREEN.width - 48 - 140, top: 40, width: 140, height: 44 };
    const text: Rect = { left: 48, top: 40, width: SCREEN.width - 48 - 240, height: 44 };
    expect(overlap(text, live)).toBe(false);
  });

  for (const n of [3, 4]) {
    it('Multi-view with ' + n + ' cameras: the bar misses every badge, signal and name', () => {
      for (const t of tileRects(n)) {
        const lift = liftAbove(t, bar.top);
        for (const [what, r] of labelRects(t, lift, { badge: true, signal: true, state: false, name: true, time: false })) {
          expect({ n, what, overlaps: overlap(bar, r) }).toEqual({ n, what, overlaps: false });
        }
      }
    });
  }

  it('lifted labels stay inside their tile', () => {
    for (const t of tileRects(4)) {
      const lift = liftAbove(t, SCREEN.height - MV_BAR_HEIGHT);
      expect(t.height - lift - BADGE.bottom - BADGE.height).toBeGreaterThan(NAME.top + NAME.height);
    }
    expect(OVERLAY_GAP).toBeGreaterThan(0);
  });
});
