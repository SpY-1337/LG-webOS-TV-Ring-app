import { pickNext, type Rect } from '../../src/ui/focus/spatial';
import { toRemoteKey } from '../../src/platform/keys';

const r = (col: number, row: number): Rect => ({ left: col * 120, top: row * 120, width: 100, height: 100 });
const grid: { id: string; rect: Rect }[] = [];
for (const row of [0, 1]) for (const col of [0, 1, 2]) grid.push({ id: `${col},${row}`, rect: r(col, row) });
const others = (id: string) => grid.filter((c) => c.id !== id);

describe('pickNext', () => {
  it('moves right', () => expect(pickNext(r(0, 0), others('0,0'), 'right')).toBe('1,0'));
  it('moves down', () => expect(pickNext(r(2, 0), others('2,0'), 'down')).toBe('2,1'));
  it('returns null when nothing lies that way', () => expect(pickNext(r(0, 1), others('0,1'), 'left')).toBeNull());
  it('moves up and left', () => {
    expect(pickNext(r(1, 1), others('1,1'), 'up')).toBe('1,0');
    expect(pickNext(r(1, 1), others('1,1'), 'left')).toBe('0,1');
  });
  it('prefers aligned candidate over nearer diagonal one', () => {
    const c = [
      { id: 'diag', rect: { left: 110, top: 80, width: 100, height: 100 } },
      { id: 'aligned', rect: { left: 250, top: 0, width: 100, height: 100 } },
    ];
    expect(pickNext(r(0, 0), c, 'right')).toBe('aligned');
  });
});

describe('toRemoteKey', () => {
  const k = (o: Partial<KeyboardEvent>) => toRemoteKey(o as KeyboardEvent);
  it('maps webOS codes', () => {
    expect(k({ keyCode: 37 })).toBe('left');
    expect(k({ keyCode: 38 })).toBe('up');
    expect(k({ keyCode: 39 })).toBe('right');
    expect(k({ keyCode: 40 })).toBe('down');
    expect(k({ keyCode: 13 })).toBe('ok');
    expect(k({ keyCode: 461 })).toBe('back');
    expect(k({ keyCode: 415 })).toBe('play');
    expect(k({ keyCode: 19 })).toBe('pause');
    expect(k({ keyCode: 10252 })).toBe('playPause');
    expect(k({ keyCode: 412 })).toBe('rewind');
    expect(k({ keyCode: 417 })).toBe('forward');
  });
  it('maps desktop keys', () => {
    expect(k({ key: 'Escape' })).toBe('back');
    expect(k({ key: 'Backspace' })).toBe('back');
    expect(k({ key: 'ArrowDown' })).toBe('down');
    expect(k({ key: 'Enter' })).toBe('ok');
  });
  it('returns null for others', () => expect(k({ keyCode: 65, key: 'a' })).toBeNull());
});
