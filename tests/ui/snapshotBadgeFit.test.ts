// @vitest-environment jsdom
// Review (Task 27 fix round 1, A3): the SNAPSHOT badge must fit a "One big, three small" small tile
// without its countdown being cut off. jsdom has no layout, so the badge's width is the one
// measured on the 77" TV (webOS 5, Ring Sans bold; see LONGEST_BADGE_PX). The tile width comes from
// the real layout code. Owner (fix round 2): the badge is smaller (24 px text, an override of the
// 28 px minimum for this badge only) and see-through (lighter pill, text at 85%).
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { readFileSync } from 'node:fs';
import { shuffleSlots } from '../../src/screens/Shuffle';

// measured on the 77" TV at 24 px (fix round 2): "SNAPSHOT · updates in 2:59" = 348 px,
// "SNAPSHOT · from 23:59" = 300 px (at 28 px they were 409 and 353)
const LONGEST_BADGE_PX = 348;

let sheet: CSSStyleSheet;
beforeAll(() => {
  const el = document.createElement('style');
  el.textContent = readFileSync('src/ui/app.css', 'utf8');
  document.head.appendChild(el);
  sheet = el.sheet as CSSStyleSheet;
});

function rule(sel: string): CSSStyleDeclaration {
  let found: CSSStyleDeclaration | null = null;
  for (const r of Array.prototype.slice.call(sheet.cssRules) as CSSStyleRule[]) {
    if (r.selectorText && r.selectorText.split(',').map((s) => s.trim()).indexOf(sel) >= 0) found = r.style;
  }
  if (!found) throw new Error('no rule for ' + sel);
  return found;
}

describe('SNAPSHOT badge size', () => {
  it('fits a bigSmall small tile (inside its 16 px insets), at 24 px', () => {
    const b = rule('.snap-badge');
    expect(b.fontSize).toBe('24px');
    expect(b.whiteSpace).toBe('nowrap');
    expect(b.left).toBe('16px');
    expect(b.maxWidth).toBe('calc(100% - 32px)');
    const small = shuffleSlots('bigSmall', [1, 2, 3, 4], 1).slice(1).map((s) => s.rect.width);
    for (const w of small) expect(w - 32).toBeGreaterThanOrEqual(LONGEST_BADGE_PX);
  });

  it('is see-through: the soft pill token behind text at 85%', () => {
    const b = rule('.snap-badge');
    expect(b.background || b.backgroundColor).toBe('var(--overlay-pill-soft)');
    expect(b.color).toBe('var(--overlay-text-2)');
    const theme = readFileSync('src/ui/theme.css', 'utf8');
    // about 55-60% of the LIVE/neutral pill's 0.95, in both themes
    expect((theme.match(/--overlay-pill-soft: rgba\(90, 90, 90, 0\.55\);/g) || []).length).toBe(2);
  });
});
