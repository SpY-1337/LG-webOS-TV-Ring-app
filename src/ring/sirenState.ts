/**
 * What this app knows about each camera's siren, kept outside any screen so leaving and re-entering
 * the live view (Back does not silence the siren) still shows it as sounding.
 */
import { SIREN_SECONDS } from './siren';

/** After a local stop, Ring's siren data is ignored for this long (it may still carry an older reading). */
export const STOP_IGNORE_RING_MS = 10_000;

const deadlines: { [id: number]: number } = {};
const stoppedAt: { [id: number]: number } = {};

export function markSounded(id: number, now: number = Date.now()): void {
  deadlines[id] = now + SIREN_SECONDS * 1000;
  delete stoppedAt[id];
}

export function markStopped(id: number, now: number = Date.now()): void {
  delete deadlines[id];
  stoppedAt[id] = now;
}

/** The countdown ended by itself. */
export function markEnded(id: number): void {
  delete deadlines[id];
}

/** Whole seconds the siren we sounded still has to run (0 when none). */
export function localSecondsRemaining(id: number, now: number = Date.now()): number {
  const d = deadlines[id];
  return d && d > now ? Math.ceil((d - now) / 1000) : 0;
}

/** True while Ring's own siren reading should be ignored because we just stopped it. */
export function recentlyStopped(id: number, now: number = Date.now()): boolean {
  const t = stoppedAt[id];
  return t !== undefined && now - t < STOP_IGNORE_RING_MS;
}

export function resetSirenState(): void {
  for (const k in deadlines) delete deadlines[k];
  for (const k in stoppedAt) delete stoppedAt[k];
}

/** Ring's siren count aged by the time since it was loaded (a count does not stand still). */
export function agedRingSeconds(secs: number, loadedAt: number | undefined, now: number = Date.now()): number {
  if (secs <= 0) return 0;
  if (loadedAt === undefined) return secs;
  const left = secs - Math.floor(Math.max(0, now - loadedAt) / 1000);
  return left > 0 ? left : 0;
}
