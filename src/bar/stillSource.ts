/**
 * The bar app's pictures: Ring's app-snaps endpoint (src/ring/snapshots.ts), with the short-lived
 * ACCESS token the alerts service put in this launch's params (never a refresh token). The token is
 * kept here, in memory only: it is used in the Authorization header and nowhere else (no report,
 * no log, no DOM, no storage). A relaunch brings a fresh one. A token Ring refuses (401) is dropped
 * and the thumbnail goes dark; nothing is asked of anyone else (the bar can't reach the service).
 */
import { snapshotUrl } from '../ring/snapshots';
import type { StillGuard } from './guards';

export interface StillPicture {
  blob: Blob;
  /** Tells pictures apart: equal for the same bytes. */
  sig: string;
}

/** What the launch params carry for the pictures. */
export interface BarAccess {
  token: string;
  hardwareId: string;
}

/** A source's failure: `unauthorized` (Ring refused the token: go dark) or `no-access` (none held). */
export interface StillError extends Error {
  code?: 'unauthorized' | 'no-access' | 'guard' | 'http';
}

export interface StillSource {
  /** Whether pictures may be asked for this camera at all (the camera guard). */
  allows(cameraId: number): boolean;
  /** The newest picture, or with `force` (extras=force) a fresh one. */
  fetch(cameraId: number, force: boolean, signal?: AbortSignal): Promise<StillPicture>;
  /** This launch's access (null: none; a close drops it). */
  setAccess(access: BarAccess | null): void;
}

/** FNV-1a (32 bit) over the bytes, plus the length. */
export function pictureSignature(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf);
  let h = 0x811c9dc5;
  for (let i = 0; i < b.length; i++) {
    h ^= b[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return b.length + ':' + h.toString(16);
}

const fail = (code: StillError['code'], message: string): StillError => {
  const e = new Error(message) as StillError;
  e.code = code;
  return e;
};

export function createStillSource(deps: {
  guard: StillGuard;
  /** Defaults to the page's fetch (itself guarded, see guardFetch). */
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
}): StillSource {
  const { guard } = deps;
  const fetchFn = deps.fetchFn || ((url: string, init: RequestInit) => window.fetch(url, init));
  let access: BarAccess | null = null;

  return {
    allows: (cameraId) => guard.allows(cameraId),
    setAccess(a) {
      access = a && typeof a.token === 'string' && a.token && typeof a.hardwareId === 'string' && a.hardwareId ? { token: a.token, hardwareId: a.hardwareId } : null;
    },
    async fetch(cameraId, force, signal) {
      if (!guard.allows(cameraId)) throw fail('guard', 'camera guard: not the camera this bar shows');
      const used = access;
      if (!used) throw fail('no-access', 'no picture access for this bar');
      const res = await fetchFn(snapshotUrl(cameraId, force), {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + used.token, hardware_id: used.hardwareId, Accept: 'image/jpeg' },
        signal,
      });
      if (res.status === 401) {
        // Not tried again with this token: dark until a relaunch brings a fresh one.
        if (access === used) access = null;
        throw fail('unauthorized', 'Ring refused the picture access');
      }
      if (!res.ok) throw fail('http', 'snapshot HTTP ' + res.status);
      // The camera may have switched while the picture came.
      if (!guard.allows(cameraId)) throw fail('guard', 'camera guard: not the camera this bar shows');
      const buf = await res.arrayBuffer();
      return { blob: new Blob([buf], { type: 'image/jpeg' }), sig: pictureSignature(buf) };
    },
  };
}
