import type { RingClient } from './client';
import { RingHttpError } from './types';
import type { Camera, RingEvent } from './types';

const BASE = 'https://api.ring.com/clients_api';
const HISTORY = 'https://api.ring.com/evm/v2/history/devices/';

/* eslint-disable @typescript-eslint/no-explicit-any */
type Raw = any;

export interface EventPage {
  events: RingEvent[];
  nextKey: string | null;
}

/** Longest description kept, in Unicode code points. */
export const DESCRIPTION_MAX = 280;

/** Ring's stock texts that describe nothing ("Motion detected."): shown as no description. */
const GENERIC = /^(motion|person|someone|movement) detected\.?$/i;

/** Ring's description as plain text, trimmed and cut to DESCRIPTION_MAX code points; null when there is none. */
export function boundDescription(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || GENERIC.test(text)) return null;
  const points = Array.from(text);
  if (points.length <= DESCRIPTION_MAX) return text;
  return points.slice(0, DESCRIPTION_MAX - 1).join('').replace(/\s+$/, '') + '…';
}

function toEvent(e: Raw, camera: Camera): RingEvent {
  const kind = String(e.event_type || '');
  return {
    id: String(e.event_id),
    cameraId: camera.id,
    cameraName: camera.name,
    // History's labels know Ring's older name for a live view.
    kind: kind === 'on_demand_link' ? 'on_demand' : kind,
    person: !!(e.cv && (e.cv.detection_type === 'human' || e.cv.person_detected === true)),
    createdAt: new Date(e.start_time),
    hasRecording: e.recording_status === 'ready',
    description: boundDescription(e.cv && e.cv.short_description),
  };
}

export async function fetchCameraEvents(
  client: Pick<RingClient, 'request'>,
  camera: Camera,
  opts: { limit?: number; paginationKey?: string | null } = {},
): Promise<EventPage> {
  let url = HISTORY + camera.id + '?limit=' + (opts.limit === undefined ? 20 : opts.limit);
  if (opts.paginationKey) url += '&pagination_key=' + encodeURIComponent(opts.paginationKey);
  const res = await client.request<Raw>(url);
  const list: Raw[] = res && Array.isArray(res.items) ? res.items : [];
  const key = res && res.pagination_key;
  // An item without its id can't be told apart from another (and has no recording to fetch), and one
  // without a real start time can't be placed in the list: both skipped.
  const usable = list.filter((e) => e && typeof e.event_id === 'string' && e.event_id && typeof e.start_time === 'string' && !isNaN(new Date(e.start_time).getTime()));
  // An empty page is the end, whatever key comes with it.
  return { events: usable.map((e) => toEvent(e, camera)), nextKey: key && list.length ? String(key) : null };
}

/** Events of all cameras merged newest first, loaded one page per camera at a time. */
export class HistoryFeed {
  private events: RingEvent[] = [];
  private keys: { [id: number]: string | null | undefined } = {};
  private failedLast = false;

  constructor(private client: Pick<RingClient, 'request'>, private cameras: Camera[]) {}

  async loadMore(): Promise<RingEvent[]> {
    const seen: { [id: string]: boolean } = {};
    this.events.forEach((e) => (seen[e.id] = true));
    let tried = 0;
    let firstError: unknown = null;
    let failed = 0;
    for (const camera of this.cameras) {
      const key = this.keys[camera.id];
      if (key === null) continue;
      tried++;
      let page: EventPage;
      try {
        page = await fetchCameraEvents(this.client, camera, { paginationKey: key });
      } catch (e) {
        // One offline or shared camera must not blank the rest; its key stays, so it is retried.
        if (!failed) firstError = e;
        failed++;
        continue;
      }
      this.keys[camera.id] = page.nextKey;
      for (const e of page.events) {
        if (seen[e.id]) continue;
        seen[e.id] = true;
        this.events.push(e);
      }
    }
    this.failedLast = failed > 0;
    if (tried > 0 && failed === tried) throw firstError;
    this.events.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
    return this.events.slice();
  }

  /** True when a camera failed in the last load: its key stays, so "nothing new" is not the end. */
  lastLoadFailed(): boolean {
    return this.failedLast;
  }

  /** True when every camera has reached the end of its history. */
  exhausted(): boolean {
    return this.cameras.every((c) => this.keys[c.id] === null);
  }

  filter(cameraId: number | null): RingEvent[] {
    return this.events.filter((e) => cameraId === null || e.cameraId === cameraId);
  }
}

/** Playable URL for an event's recording, or null when there is none (no Ring Protect plan). */
export async function getRecordingUrl(client: Pick<RingClient, 'request'>, eventId: string): Promise<string | null> {
  try {
    const res = await client.request<Raw>(BASE + '/dings/' + eventId + '/share/play?disable_redirect=true');
    return res && res.url ? String(res.url) : null;
  } catch (e) {
    if (e instanceof RingHttpError && e.status === 404) return null;
    throw e;
  }
}
