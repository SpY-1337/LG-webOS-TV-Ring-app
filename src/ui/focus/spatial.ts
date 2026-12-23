export interface Rect { left: number; top: number; width: number; height: number }
export type Dir = 'left' | 'right' | 'up' | 'down';

/** Pick the best candidate strictly in `dir`; score = primary distance + 2 x secondary offset. */
export function pickNext(from: Rect, candidates: { id: string; rect: Rect }[], dir: Dir): string | null {
  const horizontal = dir === 'left' || dir === 'right';
  const fcx = from.left + from.width / 2;
  const fcy = from.top + from.height / 2;
  let best: string | null = null;
  let bestScore = Infinity;
  for (const c of candidates) {
    const r = c.rect;
    const ccx = r.left + r.width / 2;
    const ccy = r.top + r.height / 2;
    const delta = horizontal ? ccx - fcx : ccy - fcy;
    const inDir = dir === 'right' || dir === 'down' ? delta > 0 : delta < 0;
    if (!inDir) continue;
    // Gap between facing edges (0 if they overlap on this axis).
    let primary: number;
    if (dir === 'right') primary = r.left - (from.left + from.width);
    else if (dir === 'left') primary = from.left - (r.left + r.width);
    else if (dir === 'down') primary = r.top - (from.top + from.height);
    else primary = from.top - (r.top + r.height);
    primary = Math.max(primary, 0);
    const secondary = horizontal ? Math.abs(ccy - fcy) : Math.abs(ccx - fcx);
    const score = primary + 2 * secondary;
    if (score < bestScore) { bestScore = score; best = c.id; }
  }
  return best;
}
