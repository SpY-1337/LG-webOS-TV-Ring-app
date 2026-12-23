import { getJSON, remove, setJSON } from '../platform/storage';
import type { HueBridge } from './hueClient';

/** This TV's own id (who holds the bridge's controller claim); kept across Disconnect. */
export const TV_ID_KEY = 'ring.tvId';

/** This TV's id: made once, then always the same. */
export function getTvId(): string {
  const cur = getJSON<string>(TV_ID_KEY);
  if (typeof cur === 'string' && /^[a-z0-9]{8,24}$/.test(cur)) return cur;
  let id = '';
  while (id.length < 16) id += Math.floor(Math.random() * 36).toString(36);
  setJSON(TV_ID_KEY, id);
  return id;
}

/** localStorage key for the Hue connection and choices (kept like the Ring login: never logged). */
export const HUE_KEY = 'ring.hue';

export interface HueSettings {
  bridge: HueBridge | null;
  /** The Doorbell lights feature; off by default. */
  enabled: boolean;
  /** The ticked Rooms, Zones and Entertainment areas. */
  groupIds: string[];
  /** "Also when I'm watching that doorbell": also pulse for a doorbell already on screen. Off by default. */
  alsoWhenWatching: boolean;
}

/** What a save takes: `alsoWhenWatching` may be left out (off). */
export type HueSettingsInput = Omit<HueSettings, 'alsoWhenWatching'> & { alsoWhenWatching?: boolean };

const listeners: Array<() => void> = [];

function validBridge(b: any): HueBridge | null {
  if (!b || typeof b !== 'object') return null;
  const ok = ['ip', 'id', 'key', 'fingerprint'].every((k) => typeof b[k] === 'string' && b[k].length > 0);
  return ok ? { ip: b.ip, id: b.id, key: b.key, fingerprint: b.fingerprint } : null;
}

export function loadHue(): HueSettings {
  const raw = getJSON<any>(HUE_KEY);
  if (!raw || typeof raw !== 'object') return { bridge: null, enabled: false, groupIds: [], alsoWhenWatching: false };
  return {
    bridge: validBridge(raw.bridge),
    enabled: raw.enabled === true,
    groupIds: Array.isArray(raw.groupIds) ? raw.groupIds.filter((g: unknown) => typeof g === 'string') : [],
    alsoWhenWatching: raw.alsoWhenWatching === true,
  };
}

export function saveHue(s: HueSettingsInput): void {
  setJSON(HUE_KEY, { bridge: s.bridge, enabled: s.enabled, groupIds: s.groupIds, alsoWhenWatching: s.alsoWhenWatching === true });
  listeners.slice().forEach((l) => l());
}

/** Disconnect: forgets the bridge, its key and the choices. */
export function clearHue(): void {
  remove(HUE_KEY);
  remove(HUE_STUCK_KEY);
  remove(HUE_FAIL_KEY);
  listeners.slice().forEach((l) => l());
}

/** The bulbs the service gave up restoring (they did not answer three times): Settings names them. */
export const HUE_STUCK_KEY = 'ring.hue.stuck';

export interface StuckLight {
  id: string;
  name: string;
}

export function loadStuck(): StuckLight[] {
  const raw = getJSON<any>(HUE_STUCK_KEY);
  if (!Array.isArray(raw)) return [];
  return raw.filter((x) => x && typeof x.id === 'string' && typeof x.name === 'string').map((x) => ({ id: x.id, name: x.name }));
}

function saveStuck(list: StuckLight[]): void {
  if (list.length) setJSON(HUE_STUCK_KEY, list.slice(0, 20));
  else remove(HUE_STUCK_KEY);
  listeners.slice().forEach((l) => l());
}

/**
 * After an effect: adds the bulbs it gave up on, and drops the ones a later run found neither
 * still Ring blue, unreachable nor parked (they answer again). `skipped`: that run's read of the lights.
 */
export function updateStuck(added: unknown, skipped: unknown): void {
  const cur = loadStuck();
  let next = cur.slice();
  const sk: any = skipped && typeof skipped === 'object' ? skipped : null;
  if (sk) {
    // Still Ring blue, off the network, or still parked by the service (not back yet): still named.
    const still = ([] as unknown[]).concat(
      Array.isArray(sk.blue) ? sk.blue : [],
      Array.isArray(sk.unreachable) ? sk.unreachable : [],
      Array.isArray(sk.parked) ? sk.parked : [],
    ).map(String);
    next = next.filter((x) => still.indexOf(x.id) >= 0);
  }
  if (Array.isArray(added)) {
    added.forEach((x: any) => {
      if (!x || x.id === undefined || x.id === null) return;
      const id = String(x.id);
      const name = typeof x.name === 'string' && x.name.trim() ? x.name.trim().slice(0, 64) : id;
      next = next.filter((y) => y.id !== id).concat([{ id, name }]);
    });
  }
  if (JSON.stringify(next) !== JSON.stringify(cur)) saveStuck(next);
}

/** Why the lights did not respond to the last doorbell (the service's error code); Settings says so. */
export const HUE_FAIL_KEY = 'ring.hue.lastFail';

/** The last doorbell's failure code, or null when the last answer from the bridge was fine. */
export function loadLastFail(): string | null {
  const raw = getJSON<any>(HUE_FAIL_KEY);
  return raw && typeof raw.code === 'string' && raw.code ? raw.code : null;
}

/** Keeps (a code) or forgets (null) the last doorbell's failure. */
export function saveLastFail(code: string | null): void {
  if (code === loadLastFail()) return;
  if (code) setJSON(HUE_FAIL_KEY, { code: code.slice(0, 32) });
  else remove(HUE_FAIL_KEY);
  listeners.slice().forEach((l) => l());
}

/** Calls `cb` after every save or clear. Returns the unsubscribe function. */
export function onHueChange(cb: () => void): () => void {
  listeners.push(cb);
  return () => {
    const i = listeners.indexOf(cb);
    if (i >= 0) listeners.splice(i, 1);
  };
}
