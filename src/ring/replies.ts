import type { RingClient } from './client';

export interface QuickReply { id: string; message: string }
export interface ReplyCategory { name: string; replies: QuickReply[] }

/** Used when Ring's answer carries no duration. */
export const REPLY_FALLBACK_MS = 5000;

const LIST_URL = (id: number) => 'https://api.ring.com/ars/v2/replies?doorbot_id=' + id + '&feature=autoreply&country=GB';
const PLAY_URL = 'https://api.ring.com/bot/v1/autoreply/play';

/** Ring's categories in Ring's order, messages trimmed (they can end in a tab); categories with no replies are dropped. */
export function parseReplies(raw: unknown): ReplyCategory[] {
  const cats = raw && typeof raw === 'object' ? (raw as { categories?: unknown }).categories : null;
  if (!Array.isArray(cats)) return [];
  const out: ReplyCategory[] = [];
  for (const c of cats) {
    if (!c || typeof c !== 'object') continue;
    const name = typeof c.category_name === 'string' ? c.category_name.trim() : '';
    const list: QuickReply[] = [];
    if (Array.isArray(c.replies)) {
      for (const r of c.replies) {
        if (!r || typeof r !== 'object') continue;
        const id = typeof r.reply_id === 'string' || typeof r.reply_id === 'number' ? String(r.reply_id) : '';
        const message = typeof r.message === 'string' ? r.message.trim() : '';
        if (id && message) list.push({ id, message });
      }
    }
    if (list.length) out.push({ name, replies: list });
  }
  return out;
}

const cache = new Map<number, ReplyCategory[]>();
const inflight = new Map<number, Promise<ReplyCategory[]>>();

export function resetRepliesCache(): void {
  cache.clear();
  inflight.clear();
}

/** The reply list of one camera, cached for the app session (failures are not cached). */
export function fetchReplies(client: Pick<RingClient, 'request'>, cameraId: number): Promise<ReplyCategory[]> {
  const hit = cache.get(cameraId);
  if (hit) return Promise.resolve(hit);
  const running = inflight.get(cameraId);
  if (running) return running;
  const p = client.request<unknown>(LIST_URL(cameraId)).then(
    (res) => {
      inflight.delete(cameraId);
      const cats = parseReplies(res);
      cache.set(cameraId, cats);
      return cats;
    },
    (e) => { inflight.delete(cameraId); throw e; },
  );
  inflight.set(cameraId, p);
  return p;
}

/** Plays a reply on the camera's speaker. Resolves with how long it plays, in ms. */
export async function playReply(client: Pick<RingClient, 'request'>, cameraId: number, replyId: string): Promise<number> {
  const res = await client.request<{ duration?: unknown } | null>(PLAY_URL, { method: 'POST', json: { reply_id: replyId, device_id: cameraId } });
  const d = res && typeof res.duration === 'number' ? res.duration : 0;
  return d > 0 && isFinite(d) ? d : REPLY_FALLBACK_MS;
}
