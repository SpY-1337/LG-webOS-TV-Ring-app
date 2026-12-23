/**
 * The app's side of the bundled Hue service (services/ringtv-hue), called over luna. The bridge
 * only speaks HTTPS with a self-signed certificate, which the web engine refuses, so the service
 * does the pinned HTTPS and the app passes the stored bridge on every call. Never log the key.
 */

import { serviceCall } from '../platform/luna';
import type { LunaCall } from '../platform/luna';

export const HUE_SERVICE = 'luna://com.family.ringtv.hue/';

export interface HueBridge {
  ip: string;
  /** The bridge id (lower case), which is also its certificate's name. */
  id: string;
  /** The app key the bridge gave when its button was pressed. Never log it. */
  key: string;
  /** SHA-256 of the bridge certificate (hex), trusted on first use. */
  fingerprint: string;
}

export interface HueArea {
  id: string;
  name: string;
  type: 'Room' | 'Zone' | 'Entertainment';
  /** Hue Sync is streaming to this Entertainment area (its lights are skipped). */
  streamActive: boolean;
}

export type PairResult = { status: 'waiting' } | { status: 'paired'; bridge: HueBridge };

export interface BreatheResult {
  ran?: boolean;
  ignored?: boolean;
  lights?: number;
  firstCommandMs?: number | null;
  fixes?: number;
  mismatches?: number;
  error?: string;
  /** Bulbs the service gave up restoring (they did not answer three times in a row). */
  stuck?: Array<{ id: string; name: string }>;
  [k: string]: unknown;
}

export interface HueApi {
  /** The bridges on this network: the local searches (mDNS and SSDP together) first, then Philips' discovery service. */
  discover(): Promise<Array<{ id: string; ip: string }>>;
  /** One pairing attempt; 'waiting' until the link button is pressed. `id`: from discovery, checked too. */
  pair(ip: string, id?: string): Promise<PairResult>;
  /** Rooms, Zones and Entertainment areas. */
  groups(bridge: HueBridge): Promise<HueArea[]>;
  /** Runs the effect once on the union of the areas (the service ignores a second one meanwhile). */
  /** As this TV (`tvId`; only the bridge's controller TV runs); `claim`: claim it first (Test with the feature off). */
  breathe(bridge: HueBridge, groupIds: string[], who: { tvId: string; claim?: boolean }): Promise<BreatheResult>;
  /** One controller TV per bridge: claims it ('other' when another TV holds a fresh claim, unless `force`). */
  claim(bridge: HueBridge, tvId: string, force: boolean): Promise<{ status: 'mine' | 'other'; ageS?: number }>;
  /** Lets go of this TV's claim. */
  release(bridge: HueBridge, tvId: string): Promise<unknown>;
  /** Removes this app's saved-state and parked records from the bridge (Disconnect; best effort). */
  forget(bridge: HueBridge): Promise<unknown>;
  /**
   * Where this bridge is now (its address stopped answering): the ip the local searches find for
   * the same bridge id, accepted only once its certificate matches the stored one; null if not found.
   */
  relocate(bridge: HueBridge): Promise<string | null>;
  /** Keeps the service running (a cold start takes ~5 s); returns a function that lets go. */
  keepAlive(bridge: HueBridge): () => void;
}

export class HueError extends Error {
  constructor(public code: string, message?: string) {
    super(message || code);
    this.name = 'HueError';
  }
}

export type { LunaCall };

/** luna to the Hue service via webOS's PalmServiceBridge (src/platform/luna.ts). */
export const palmCall: LunaCall = serviceCall(HUE_SERVICE);

/** Cold start (~5.4 s) plus the bridge requests. */
const CALL_MS = 25000;
/**
 * Finding the bridge: a cold start (~5.4 s), the local searches (mDNS and SSDP in the same 3 s
 * window, services/ringtv-hue/hue.js SSDP_MS) and then, if they find none, Philips' discovery
 * service (8 s, CLOUD_MS).
 */
export const DISCOVER_MS = 30000;
/**
 * One effect, start to answer: the service answers once the visible effect is over (it goes on
 * checking the lights on its own, held up by an activity). Before that: a ding held until the last
 * run has ended, a cool-down of up to 10 s, any start-up clean-up and the effect (about 15–20 s).
 * DoorbellLights blocks the next ding for at most RUN_GUARD_MS (60 s) whatever this says.
 */
export const BREATHE_MS = 150000;
const RESUBSCRIBE_MS = 5000;

export function createHueClient(call: LunaCall = palmCall): HueApi {
  const once = (method: string, params: object, timeoutMs: number): Promise<any> =>
    new Promise((resolve, reject) => {
      let done = false;
      let cancel: () => void = () => {};
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        cancel();
        reject(new HueError('TIMEOUT', 'the Hue service did not answer'));
      }, timeoutMs);
      cancel = call(method, params, (r) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (r && r.returnValue) resolve(r);
        else reject(new HueError((r && r.errorCode) || 'ERROR', (r && r.errorText) || 'Hue service error'));
      });
    });

  return {
    discover: () => once('discover', {}, DISCOVER_MS).then((r) => (Array.isArray(r.bridges) ? r.bridges : [])),
    pair: (ip, id) =>
      once('pair', id ? { ip, id } : { ip }, CALL_MS).then((r): PairResult => (r.status === 'paired' && r.bridge ? { status: 'paired', bridge: r.bridge } : { status: 'waiting' })),
    groups: (bridge) => once('groups', { bridge }, CALL_MS).then((r) => (Array.isArray(r.groups) ? r.groups : [])),
    breathe: (bridge, groupIds, who) =>
      once('breathe', { bridge, groupIds, tvId: who.tvId, ...(who.claim ? { claim: true } : {}) }, BREATHE_MS).then((r) => (r.ignored ? { ignored: true, ...(r.reason ? { reason: r.reason } : {}), ...(r.stuck ? { stuck: r.stuck } : {}) } : r.result || {})),
    claim: (bridge, tvId, force) =>
      once('claim', { bridge, tvId, force }, CALL_MS).then((r) => (r.status === 'mine' ? { status: 'mine' as const } : { status: 'other' as const, ageS: r.ageS })),
    release: (bridge, tvId) => once('release', { bridge, tvId }, CALL_MS),
    forget: (bridge) => once('forget', { bridge }, CALL_MS),
    relocate: (bridge) => once('relocate', { bridge }, CALL_MS).then((r) => (typeof r.ip === 'string' && r.ip ? r.ip : null)),
    keepAlive: (bridge) => {
      let stopped = false;
      let cancel: () => void = () => {};
      let retry: ReturnType<typeof setTimeout> | null = null;
      const subscribe = () => {
        cancel = call('keepalive', { subscribe: true, bridge }, (r) => {
          // The service dropped the subscription (say it restarted): take it out again shortly.
          if (stopped || (r && r.returnValue) || (r && r.errorCode === 'NO_LUNA')) return;
          cancel();
          retry = setTimeout(() => { retry = null; if (!stopped) subscribe(); }, RESUBSCRIBE_MS);
        });
      };
      subscribe();
      return () => {
        stopped = true;
        if (retry) clearTimeout(retry);
        cancel();
      };
    },
  };
}
