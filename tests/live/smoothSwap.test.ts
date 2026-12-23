import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SWAP_GAP_MS, SWAP_REST_MS, SwapScheduler, isHardwareDecoder } from '../../src/live/smoothSwap';

describe('isHardwareDecoder', () => {
  it('is true only for a positive match on the webOS hardware decoder', () => {
    expect(isHardwareDecoder('RTCVideoDecoderWebOS')).toBe(true);
    expect(isHardwareDecoder('ExternalDecoder (RTCVideoDecoderWebOS)')).toBe(true);
  });

  it('is false for software decoders, fallbacks, "unknown" and empty values', () => {
    expect(isHardwareDecoder('FFmpeg (fallback from: RTCVideoDecoderWebOS)')).toBe(false);
    expect(isHardwareDecoder('FFmpeg')).toBe(false);
    expect(isHardwareDecoder('libvpx')).toBe(false);
    expect(isHardwareDecoder('unknown')).toBe(false);
    expect(isHardwareDecoder('Unknown')).toBe(false);
    expect(isHardwareDecoder('')).toBe(false);
    expect(isHardwareDecoder(null)).toBe(false);
    expect(isHardwareDecoder(undefined)).toBe(false);
  });
});

describe('SwapScheduler', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('cancel() resets the gap: the first swap after coming back is not held by the old 5 s gap', async () => {
    const runs: number[] = [];
    const s = new SwapScheduler({ wants: () => true, run: async (id) => { runs.push(id); } });
    s.highlight(2);
    await vi.advanceTimersByTimeAsync(SWAP_REST_MS);
    expect(runs).toEqual([2]);
    s.cancel(); // leaving (say, to Live) 2 s into the 5 s gap
    s.highlight(3); // back, and resting on another tile
    await vi.advanceTimersByTimeAsync(SWAP_REST_MS);
    expect(runs).toEqual([2, 3]); // 4 s after the first swap, inside its old gap
  });

  it('without a cancel the 5 s gap still holds', async () => {
    const runs: number[] = [];
    const s = new SwapScheduler({ wants: () => true, run: async (id) => { runs.push(id); } });
    s.highlight(2);
    await vi.advanceTimersByTimeAsync(SWAP_REST_MS);
    s.highlight(3);
    await vi.advanceTimersByTimeAsync(SWAP_REST_MS);
    expect(runs).toEqual([2]);
    await vi.advanceTimersByTimeAsync(SWAP_GAP_MS - SWAP_REST_MS);
    expect(runs).toEqual([2, 3]);
  });
});
