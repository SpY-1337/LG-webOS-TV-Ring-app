import { fetchCameraEvents, HistoryFeed, getRecordingUrl, boundDescription, DESCRIPTION_MAX } from '../../src/ring/events';
import { RingHttpError } from '../../src/ring/types';
import type { Camera } from '../../src/ring/types';
import { CAM_CAPS } from '../fakes/camera';

const REAL = {
  event_id: '90005',
  event_type: 'motion',
  start_time: '2026-10-23T00:24:30Z',
  recording_status: 'ready',
  cv: { detection_type: 'human', person_detected: true, short_description: 'A person walks past the table', full_description: 'A person walks past the table' },
  device: { id: 90004 },
};

function cam(id: number, name: string): Camera {
  return { id, name, kind: 'lpd_v2', locationId: 'L1', isDoorbell: true, shared: false, batteryLife: null, hasBattery: false, hasSiren: false, sirenSecondsRemaining: 0, online: true, liveViewDisabled: false, encrypted: false, iconName: 'alerts', signal: { rssi: null, level: null }, privacyCover: false, ...CAM_CAPS };
}
const ev = (id: string, at: string) => ({ ...REAL, event_id: id, start_time: at });
const one = async (item: any) => (await fetchCameraEvents({ request: vi.fn(async () => ({ items: [item] })) } as any, cam(1, 'a'), {})).events[0];

describe('fetchCameraEvents', () => {
  it('maps the real event shape', async () => {
    const request = vi.fn(async () => ({ items: [REAL], pagination_key: 'K2' }));
    const r = await fetchCameraEvents({ request } as any, cam(90004, 'front door'), {});
    expect(request).toHaveBeenCalledWith('https://api.ring.com/evm/v2/history/devices/90004?limit=20');
    expect(r.nextKey).toBe('K2');
    expect(r.events).toEqual([
      { id: '90005', cameraId: 90004, cameraName: 'front door', kind: 'motion', person: true, createdAt: new Date('2026-10-23T00:24:30Z'), hasRecording: true, description: 'A person walks past the table' },
    ]);
  });

  it('maps on_demand_link to on_demand and keeps unknown kinds', async () => {
    expect((await one({ ...REAL, event_type: 'on_demand_link' })).kind).toBe('on_demand');
    expect((await one({ ...REAL, event_type: 'alarm' })).kind).toBe('alarm');
    expect((await one({ ...REAL, event_type: 'ding' })).kind).toBe('ding');
  });

  it('keeps the id a string, and skips an item whose id is missing or a number (a parsed 19-digit id has lost digits)', async () => {
    expect((await one(REAL)).id).toBe('90005');
    expect(await one({ ...REAL, event_id: 7701738263598409 })).toBeUndefined();
    expect(await one({ ...REAL, event_id: undefined })).toBeUndefined();
    expect(await one({ ...REAL, event_id: '' })).toBeUndefined();
  });

  it('passes limit and an encoded pagination key; handles missing flags', async () => {
    const request = vi.fn(async () => ({ items: [{ ...REAL, recording_status: 'pending', cv: {} }] }));
    const r = await fetchCameraEvents({ request } as any, cam(1, 'a'), { limit: 5, paginationKey: 'a+b/c=' });
    expect(request).toHaveBeenCalledWith('https://api.ring.com/evm/v2/history/devices/1?limit=5&pagination_key=a%2Bb%2Fc%3D');
    expect(r.nextKey).toBeNull();
    expect(r.events[0].person).toBe(false);
    expect(r.events[0].hasRecording).toBe(false);
  });

  it('ends paging on a missing, empty or null key', async () => {
    for (const body of [{ items: [] }, { items: [], pagination_key: '' }, { items: [], pagination_key: null }, null]) {
      const r = await fetchCameraEvents({ request: vi.fn(async () => body) } as any, cam(1, 'a'), {});
      expect(r.nextKey).toBeNull();
      expect(r.events).toEqual([]);
    }
  });

  it('an empty page ends that camera even when Ring sends a key', async () => {
    const r = await fetchCameraEvents({ request: vi.fn(async () => ({ items: [], pagination_key: 'K' })) } as any, cam(1, 'a'), {});
    expect(r.nextKey).toBeNull();
    const feed = new HistoryFeed({ request: vi.fn(async () => ({ items: [], pagination_key: 'K' })) } as any, [cam(1, 'a')]);
    await feed.loadMore();
    expect(feed.exhausted()).toBe(true);
  });

  it('exhausted() is true only when every camera has ended', async () => {
    const request = vi.fn(async (u: string) => (u.indexOf('devices/1?') > 0
      ? { items: [ev('a1', '2026-10-23T10:00:00Z')], pagination_key: null }
      : { items: [ev('b1', '2026-10-23T09:00:00Z')], pagination_key: 'kb' }));
    const feed = new HistoryFeed({ request } as any, [cam(1, 'a'), cam(2, 'b')]);
    expect(feed.exhausted()).toBe(false);
    await feed.loadMore();
    expect(feed.exhausted()).toBe(false);
  });

  it('skips items whose start_time is missing or not a date', async () => {
    const r = await fetchCameraEvents({ request: vi.fn(async () => ({ items: [
      { ...REAL, event_id: 'x1', start_time: 'garbage' },
      { ...REAL, event_id: 'x2', start_time: undefined },
      { ...REAL, event_id: 'x3', start_time: null },
      ev('ok', '2026-10-23T10:00:00Z'),
    ] })) } as any, cam(1, 'a'), {});
    expect(r.events.map((e) => e.id)).toEqual(['ok']);
  });

  it('person is also true for cv.person_detected', async () => {
    expect((await one({ ...REAL, cv: { detection_type: 'motion', person_detected: true } })).person).toBe(true);
    expect((await one({ ...REAL, cv: { detection_type: 'motion', person_detected: false } })).person).toBe(false);
    expect((await one({ ...REAL, cv: { detection_type: 'motion' } })).person).toBe(false);
  });

  it('has no description when cv is missing or the text is unusable', async () => {
    const noCv: any = { ...REAL };
    delete noCv.cv;
    expect((await one(noCv)).description).toBeNull();
    for (const d of [null, undefined, '', '   \n', 42, { a: 1 }]) {
      expect((await one({ ...REAL, cv: { detection_type: 'human', short_description: d } })).description).toBeNull();
    }
  });

  it('uses short_description only, trimmed, and keeps markup literal', async () => {
    const e = await one({ ...REAL, cv: { short_description: '  <b>A cat</b> sits  ', full_description: 'something else' } });
    expect(e.description).toBe('<b>A cat</b> sits');
  });
});

describe('boundDescription', () => {
  it("Ring's stock texts that say nothing are no description", () => {
    for (const t of ['Motion detected.', 'motion detected', ' Person detected. ', 'Someone detected.', 'Movement detected']) expect(boundDescription(t)).toBeNull();
    expect(boundDescription('Motion detected near the gate.')).toBe('Motion detected near the gate.');
  });

  it('a cut never leaves a space before the ellipsis', () => {
    const r = boundDescription('x'.repeat(DESCRIPTION_MAX - 2) + ' ' + 'y'.repeat(10))!;
    expect(r.endsWith(' …')).toBe(false);
    expect(r.endsWith('x…')).toBe(true);
  });

  const EMOJI = '\u{1F600}';
  it('leaves text up to the limit alone', () => {
    const t = 'x'.repeat(DESCRIPTION_MAX);
    expect(boundDescription(t)).toBe(t);
  });
  it('cuts longer text at the limit with an ellipsis', () => {
    const r = boundDescription('x'.repeat(DESCRIPTION_MAX + 5))!;
    expect(Array.from(r)).toHaveLength(DESCRIPTION_MAX);
    expect(r.endsWith('…')).toBe(true);
  });
  it('cuts on a code point boundary with an emoji at the edge', () => {
    const r = boundDescription('x'.repeat(DESCRIPTION_MAX - 2) + EMOJI + EMOJI + EMOJI)!;
    expect(Array.from(r)).toHaveLength(DESCRIPTION_MAX);
    expect(r).toBe('x'.repeat(DESCRIPTION_MAX - 2) + EMOJI + '…');
    expect(boundDescription(EMOJI.repeat(DESCRIPTION_MAX))).toBe(EMOJI.repeat(DESCRIPTION_MAX));
  });
  it('returns null for non-strings and blanks', () => {
    expect(boundDescription(undefined)).toBeNull();
    expect(boundDescription('  ')).toBeNull();
    expect(boundDescription(7)).toBeNull();
  });
});

describe('HistoryFeed', () => {
  it('merges newest first, stops calling exhausted cameras, filters', async () => {
    const a = cam(1, 'A');
    const b = cam(2, 'B');
    const request = vi.fn(async (u: string) => {
      const first = u.indexOf('pagination_key') < 0;
      if (u.indexOf('/devices/1?') > 0) {
        return first
          ? { items: [ev('a1', '2026-10-23T10:00:00Z'), ev('a2', '2026-10-23T08:00:00Z')], pagination_key: 'ka' }
          : { items: [ev('a3', '2026-10-23T06:00:00Z'), ev('a2', '2026-10-23T08:00:00Z')] };
      }
      return { items: [ev('b1', '2026-10-23T09:00:00Z')] };
    });
    const feed = new HistoryFeed({ request } as any, [a, b]);
    let all = await feed.loadMore();
    expect(all.map((e) => e.id)).toEqual(['a1', 'b1', 'a2']);
    expect(request).toHaveBeenCalledTimes(2);
    all = await feed.loadMore();
    expect(request).toHaveBeenCalledTimes(3);
    expect(all.map((e) => e.id)).toEqual(['a1', 'b1', 'a2', 'a3']);
    await feed.loadMore();
    expect(request).toHaveBeenCalledTimes(3);
    expect(feed.filter(2).map((e) => e.id)).toEqual(['b1']);
    expect(feed.filter(null)).toHaveLength(4);
  });
});

describe('HistoryFeed failures', () => {
  it('one failing camera (403 on a shared camera) does not blank the others, and is retried next time', async () => {
    let bFails = true;
    const request = vi.fn(async (u: string) => {
      if (u.indexOf('/devices/2?') > 0) {
        if (bFails) throw new RingHttpError(403, null);
        return { items: [ev('b1', '2026-10-23T09:00:00Z')] };
      }
      return { items: [ev('a1', '2026-10-23T10:00:00Z')] };
    });
    const feed = new HistoryFeed({ request } as any, [cam(1, 'A'), cam(2, 'B')]);
    expect((await feed.loadMore()).map((e) => e.id)).toEqual(['a1']);
    expect(feed.lastLoadFailed()).toBe(true);
    bFails = false;
    expect((await feed.loadMore()).map((e) => e.id)).toEqual(['a1', 'b1']);
    expect(feed.lastLoadFailed()).toBe(false);
  });
  it('rejects only when every camera failed', async () => {
    const request = vi.fn(async () => { throw new Error('offline'); });
    const feed = new HistoryFeed({ request } as any, [cam(1, 'A'), cam(2, 'B')]);
    await expect(feed.loadMore()).rejects.toThrow('offline');
    expect(request).toHaveBeenCalledTimes(2);
  });
});

describe('getRecordingUrl', () => {
  it('returns the url', async () => {
    const request = vi.fn(async () => ({ url: 'https://x/v.mp4' }));
    expect(await getRecordingUrl({ request } as any, '77')).toBe('https://x/v.mp4');
    expect(request).toHaveBeenCalledWith('https://api.ring.com/clients_api/dings/77/share/play?disable_redirect=true');
  });
  it('returns null on 404 and rethrows others', async () => {
    const nf = { request: vi.fn(async () => { throw new RingHttpError(404, null); }) };
    expect(await getRecordingUrl(nf as any, '1')).toBeNull();
    const bad = { request: vi.fn(async () => { throw new RingHttpError(500, null); }) };
    await expect(getRecordingUrl(bad as any, '1')).rejects.toThrow();
  });
});
