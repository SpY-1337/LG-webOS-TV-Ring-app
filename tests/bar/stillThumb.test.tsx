// @vitest-environment jsdom
// Task 7: the bar app's thumbnail is a still picture: the newest one at once, then a fresh one
// (extras=force) every 3 s while the bar shows. Only a changed picture fades in (300 ms).
import { act, cleanup, render } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { STILL_FADE_MS, STILL_REFRESH_MS, STILL_TIMEOUT_MS, StillThumb } from '../../src/bar/stillThumb';
import type { StillPicture, StillSource } from '../../src/bar/stillSource';

let urlSeq = 0;
beforeEach(() => {
  vi.useFakeTimers();
  urlSeq = 0;
  (URL as any).createObjectURL = vi.fn(() => 'blob:pic-' + ++urlSeq);
  (URL as any).revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const pic = (sig: string): StillPicture => ({ blob: new Blob([sig], { type: 'image/jpeg' }), sig });
const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };

function source(sigs: Array<string | Error | 'hang'>, allow: (id: number) => boolean = (id) => id === 7) {
  const calls: Array<{ id: number; force: boolean }> = [];
  let last = '';
  const s: StillSource = {
    allows: allow,
    setAccess: () => {},
    fetch: vi.fn((id: number, force: boolean) => {
      calls.push({ id, force });
      const next = sigs.length ? sigs.shift()! : last; // then the same picture again
      if (next === 'hang') return new Promise<StillPicture>(() => {});
      if (next instanceof Error) return Promise.reject(next);
      last = next;
      return Promise.resolve(pic(next));
    }),
  };
  return { s, calls };
}

const imgs = (c: Element) => Array.prototype.map.call(c.querySelectorAll('img'), (i: HTMLImageElement) => i.getAttribute('src') + (i.classList.contains('bar-still-in') ? ' (fading in)' : '')) as string[];

describe('StillThumb', () => {
  it('the newest picture at once (no fade), then extras=force every 3 s', async () => {
    const { s, calls } = source(['A', 'A', 'A', 'A']);
    const r = render(<StillThumb cameraId={7} source={s} />);
    await advance(0);
    expect(calls).toEqual([{ id: 7, force: false }]);
    expect(imgs(r.container)).toEqual(['blob:pic-1']);
    expect(r.container.querySelector('img')!.classList.contains('dbar-still')).toBe(true);
    await advance(STILL_REFRESH_MS - 1);
    expect(calls).toHaveLength(1);
    await advance(1);
    expect(calls).toEqual([{ id: 7, force: false }, { id: 7, force: true }]);
    await advance(STILL_REFRESH_MS * 2);
    expect(calls.slice(1).every((c) => c.force)).toBe(true);
    expect(calls).toHaveLength(4);
  });

  it('only a changed picture fades in, over 300 ms; the same picture again changes nothing', async () => {
    const { s } = source(['A', 'A', 'B', 'B', 'C']);
    const r = render(<StillThumb cameraId={7} source={s} />);
    await advance(0);
    expect(imgs(r.container)).toEqual(['blob:pic-1']);
    await advance(STILL_REFRESH_MS); // A again
    expect(imgs(r.container)).toEqual(['blob:pic-1']);
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1);
    await advance(STILL_REFRESH_MS); // B: fades in over A
    expect(imgs(r.container)).toEqual(['blob:pic-1', 'blob:pic-2 (fading in)']);
    await advance(STILL_FADE_MS - 1);
    expect(imgs(r.container)).toEqual(['blob:pic-1', 'blob:pic-2 (fading in)']);
    await advance(1);
    expect(imgs(r.container)).toEqual(['blob:pic-2']);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:pic-1');
    await advance(STILL_REFRESH_MS - STILL_FADE_MS); // B again
    expect(imgs(r.container)).toEqual(['blob:pic-2']);
    await advance(STILL_REFRESH_MS); // C
    expect(imgs(r.container)).toEqual(['blob:pic-2', 'blob:pic-3 (fading in)']);
  });

  it('the fade is 300 ms in the stylesheet too', async () => {
    // @ts-expect-error the project has no @types/node; vitest runs on Node
    const { readFileSync } = await import('node:fs');
    const css = readFileSync('src/bar/bar.css', 'utf8');
    expect(css).toMatch(/\.bar-still-in\s*\{[^}]*animation:\s*bar-still-in\s+300ms/);
  });

  it('a failed or hung request keeps the last picture and the 3 s rhythm (never two at once)', async () => {
    const { s, calls } = source(['A', new Error('HTTP 500'), 'hang', 'B']);
    const r = render(<StillThumb cameraId={7} source={s} />);
    await advance(0);
    await advance(STILL_REFRESH_MS); // the error
    expect(imgs(r.container)).toEqual(['blob:pic-1']);
    await advance(STILL_REFRESH_MS); // hangs
    expect(calls).toHaveLength(3);
    await advance(STILL_TIMEOUT_MS - 1);
    expect(calls).toHaveLength(3); // nothing while it hangs
    expect(imgs(r.container)).toEqual(['blob:pic-1']);
    await advance(2); // given up; overdue, so the next goes at once (fake timers add 1 ms to a 0 ms timer set mid-tick)
    expect(calls).toHaveLength(4);
    expect(imgs(r.container)).toEqual(['blob:pic-1', 'blob:pic-2 (fading in)']);
  });

  it('Ring refusing the access token (401) takes the picture away: dark, and back once a fresh token works', async () => {
    const unauthorized = Object.assign(new Error('401'), { code: 'unauthorized' });
    const { s } = source(['A', unauthorized, 'B']);
    const r = render(<StillThumb cameraId={7} source={s} />);
    await advance(0);
    expect(imgs(r.container)).toEqual(['blob:pic-1']);
    await advance(STILL_REFRESH_MS);
    expect(r.container.innerHTML).toBe('');
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:pic-1');
    await advance(STILL_REFRESH_MS);
    expect(imgs(r.container)).toEqual(['blob:pic-2']); // the first after dark: at once, no fade
  });

  it('a camera the guard refuses gets no request at all and stays dark', async () => {
    const { s, calls } = source(['A'], () => false);
    const r = render(<StillThumb cameraId={-1} source={s} />);
    await advance(STILL_REFRESH_MS * 5);
    expect(calls).toEqual([]);
    expect(r.container.innerHTML).toBe('');
  });

  it('stops asking when it unmounts (the bar closed), and lets its pictures go', async () => {
    const { s, calls } = source(['A', 'B']);
    const r = render(<StillThumb cameraId={7} source={s} />);
    await advance(STILL_REFRESH_MS);
    const n = calls.length;
    r.unmount();
    await advance(STILL_REFRESH_MS * 5);
    expect(calls).toHaveLength(n);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:pic-2');
  });
});
