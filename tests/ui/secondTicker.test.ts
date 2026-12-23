import { onSecond, tickerCount } from '../../src/ui/secondTicker';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('secondTicker', () => {
  it('one shared 1 s timer for every subscriber, stopped when the last one leaves', () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = onSecond(a);
    const offB = onSecond(b);
    expect(vi.getTimerCount()).toBe(1);
    expect(tickerCount()).toBe(2);
    vi.advanceTimersByTime(1000);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    offA();
    vi.advanceTimersByTime(1000);
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
    offB();
    expect(vi.getTimerCount()).toBe(0);
    expect(tickerCount()).toBe(0);
  });

  it('a subscriber that throws does not stop the others', () => {
    const bad = vi.fn(() => { throw new Error('x'); });
    const good = vi.fn();
    const off1 = onSecond(bad);
    const off2 = onSecond(good);
    vi.advanceTimersByTime(1000);
    expect(good).toHaveBeenCalledTimes(1);
    off1();
    off2();
  });
});
