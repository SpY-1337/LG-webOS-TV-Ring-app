// @vitest-environment jsdom
// Final review 2, item 2: in the doorbell pop-up the control bar (Reply, Siren) and the Replies
// panel sit above the banner at the bottom, and the siren's own overlay (Stop siren) above it all.
// jsdom has no layout, so this reads the geometry from app.css; on the TV it is checked with
// getBoundingClientRect.
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { readFileSync } from 'node:fs';

let sheet: CSSStyleSheet;
beforeAll(() => {
  const el = document.createElement('style');
  el.textContent = readFileSync('src/ui/app.css', 'utf8');
  document.head.appendChild(el);
  sheet = el.sheet as CSSStyleSheet;
});

/** The declarations of the last rule whose selector list contains exactly `sel`. */
function rule(sel: string): CSSStyleDeclaration {
  let found: CSSStyleDeclaration | null = null;
  for (const r of Array.prototype.slice.call(sheet.cssRules) as CSSStyleRule[]) {
    if (!r.selectorText) continue;
    if (r.selectorText.split(',').map((s) => s.trim()).indexOf(sel) >= 0) found = r.style;
  }
  if (!found) throw new Error('no rule for ' + sel);
  return found;
}
const px = (v: string) => {
  expect(v).toMatch(/^-?\d+(\.\d+)?px$|^0$/);
  return parseFloat(v);
};

describe('doorbell pop-up layout', () => {
  it('the banner has a fixed height at the bottom (its title never wraps)', () => {
    const b = rule('.doorbell-banner');
    expect(b.getPropertyValue('bottom')).toBe('0px');
    expect(b.getPropertyValue('box-sizing')).toBe('border-box');
    expect(px(b.getPropertyValue('height'))).toBeGreaterThan(0);
    const t = rule('.doorbell-title');
    expect(t.getPropertyValue('white-space')).toBe('nowrap');
    expect(t.getPropertyValue('overflow')).toBe('hidden');
  });

  it('the control bar sits above the banner, not under it', () => {
    const bannerH = px(rule('.doorbell-banner').getPropertyValue('height'));
    const barBottom = px(rule('.doorbell .cb').getPropertyValue('bottom'));
    expect(barBottom).toBeGreaterThanOrEqual(bannerH + 16);
  });

  it('the Replies panel ends above the lifted bar', () => {
    const barBottom = px(rule('.doorbell .cb').getPropertyValue('bottom'));
    const cb = rule('.cb');
    const barH = px(cb.getPropertyValue('padding-top')) + px(cb.getPropertyValue('padding-bottom')) + px(rule('.cb-btn').getPropertyValue('height'));
    const panelBottom = px(rule('.doorbell .replies').getPropertyValue('bottom'));
    expect(panelBottom).toBeGreaterThanOrEqual(barBottom + barH + 16);
  });

  it('the siren overlay (banner and Stop siren) is at the top, above the doorbell banner', () => {
    const box = rule('.siren-box');
    expect(box.getPropertyValue('position')).toBe('absolute');
    expect(px(box.getPropertyValue('top'))).toBeLessThan(100);
    expect(box.getPropertyValue('bottom')).toBe('');
    expect(Number(box.getPropertyValue('z-index'))).toBeGreaterThan(Number(rule('.doorbell-banner').getPropertyValue('z-index')));
    expect(Number(box.getPropertyValue('z-index'))).toBeGreaterThan(Number(rule('.cb').getPropertyValue('z-index')));
  });
});
