import { beforeEach, describe, expect, it, vi } from 'vitest';
import { REPLY_FALLBACK_MS, fetchReplies, parseReplies, playReply, resetRepliesCache } from '../../src/ring/replies';
import { RingHttpError } from '../../src/ring/types';

const RAW = {
  feature: 'autoreply',
  replies: [],
  categories: [
    { type: 'seasonal', category_name: 'Halloween', replies: [{ reply_id: 'h1', reply_type: 'x', message: 'Boo!', audio_url: 'u' }] },
    { type: 'preset', category_name: 'UK English', replies: [
      { reply_id: 'u1', reply_type: 'x', message: 'Hi! Can I help you?\t', audio_url: 'a' },
      { reply_id: 'u2', reply_type: 'x', message: 'Please leave a package.', audio_url: 'b' },
    ] },
    { type: 'seasonal', category_name: 'Leave a message', replies: [] },
  ],
};

beforeEach(() => resetRepliesCache());

describe('parseReplies', () => {
  it('keeps categories in Ring order, trims messages, drops empty categories', () => {
    const cats = parseReplies(RAW);
    expect(cats.map((c) => c.name)).toEqual(['Halloween', 'UK English']);
    expect(cats[1].replies).toEqual([
      { id: 'u1', message: 'Hi! Can I help you?' },
      { id: 'u2', message: 'Please leave a package.' },
    ]);
  });
  it('tolerates junk', () => {
    expect(parseReplies(null)).toEqual([]);
    expect(parseReplies({ categories: 'x' })).toEqual([]);
    expect(parseReplies({ categories: [{ category_name: 'A', replies: [{ message: 'no id' }, { reply_id: 5, message: 'num' }] }] }))
      .toEqual([{ name: 'A', replies: [{ id: '5', message: 'num' }] }]);
  });
});

describe('fetchReplies', () => {
  it('GETs the list for the camera and caches it per camera', async () => {
    const request = vi.fn(async () => RAW);
    const c = { request } as any;
    const a = await fetchReplies(c, 7);
    const b = await fetchReplies(c, 7);
    expect(a).toBe(b);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith('https://api.ring.com/ars/v2/replies?doorbot_id=7&feature=autoreply&country=GB');
    await fetchReplies(c, 8);
    expect(request).toHaveBeenCalledTimes(2);
  });
  it('does not cache a failure', async () => {
    const request = vi.fn().mockRejectedValueOnce(new RingHttpError(500, 'x')).mockResolvedValueOnce(RAW);
    await expect(fetchReplies({ request } as any, 7)).rejects.toBeInstanceOf(RingHttpError);
    expect((await fetchReplies({ request } as any, 7)).length).toBe(2);
  });
  it('shares one in-flight request', async () => {
    const request = vi.fn(async () => RAW);
    await Promise.all([fetchReplies({ request } as any, 7), fetchReplies({ request } as any, 7)]);
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('playReply', () => {
  it('POSTs the exact body and returns the duration', async () => {
    const request = vi.fn(async () => ({ duration: 4000 }));
    expect(await playReply({ request } as any, 7, 'u1')).toBe(4000);
    expect(request).toHaveBeenCalledWith('https://api.ring.com/bot/v1/autoreply/play', { method: 'POST', json: { reply_id: 'u1', device_id: 7 } });
  });
  it('falls back to 5000 ms when the duration is missing or odd', async () => {
    expect(REPLY_FALLBACK_MS).toBe(5000);
    for (const res of [{}, null, { duration: 'x' }, { duration: 0 }]) {
      expect(await playReply({ request: async () => res } as any, 7, 'u1')).toBe(5000);
    }
  });
  it('rejects when Ring rejects', async () => {
    await expect(playReply({ request: async () => { throw new RingHttpError(500, 'x'); } } as any, 7, 'u1')).rejects.toBeInstanceOf(RingHttpError);
  });
});
