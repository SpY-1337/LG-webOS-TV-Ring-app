// Hands a running live session from the doorbell bar's thumbnail to the full doorbell view, so OK
// continues the same picture (sound turned on) instead of ending it at Ring and starting a new one.
// The thumbnail's <video> element goes along: on webOS a running stream attached to a new <video>
// shows its first frame only after ~2.5 s and plays smoothly after ~6 s (measured on the webOS 23
// TV), while a <video> moved to another parent plays on without a gap.

import { onVisibilityChange } from '../platform/lifecycle';
import type { LiveSession } from './liveSession';

/** An offered session nobody claims within this long is stopped. */
export const HANDOFF_MS = 2000;

type Handed = Pick<LiveSession, 'stop'> & { isRunning?: boolean; state?: string };

export interface Handoff<T> {
  session: T;
  /** The <video> already showing the stream (see LiveVideo's handOffVideo), if any. */
  video: HTMLVideoElement | null;
}

interface Slot {
  cameraId: number;
  session: Handed;
  video: HTMLVideoElement | null;
  cancelTimer: () => void;
  offVisibility: () => void;
}

let slot: Slot | null = null;

/** A session worth handing over: running and not given up. */
export function canHandOff(s: Handed | null | undefined): boolean {
  return !!s && s.isRunning === true && s.state !== 'unavailable';
}

function clear(): Slot | null {
  const s = slot;
  slot = null;
  if (s) {
    s.cancelTimer();
    s.offVisibility();
  }
  return s;
}

/**
 * Puts `session` (for `cameraId`) in the slot for the next view of that camera to claim. A session
 * already waiting there is stopped. Unclaimed after HANDOFF_MS, or when the app is hidden, it is stopped.
 */
export function offerSession(cameraId: number, session: Handed, video: HTMLVideoElement | null = null): void {
  cancelOffer();
  const t = setTimeout(() => cancelOffer(), HANDOFF_MS);
  slot = {
    cameraId,
    session,
    video,
    cancelTimer: () => clearTimeout(t),
    offVisibility: onVisibilityChange((visible) => { if (!visible) cancelOffer(); }),
  };
}

function drop(s: Slot): void {
  if (s.video) s.video.srcObject = null;
  Promise.resolve(s.session.stop()).catch(() => {});
}

/** Takes the waiting session (and its <video>) if it is for `cameraId` and still running; otherwise null. */
export function claimSession<T extends Handed = LiveSession>(cameraId: number): Handoff<T> | null {
  if (!slot || slot.cameraId !== cameraId) return null;
  const s = clear()!;
  if (!canHandOff(s.session)) {
    drop(s);
    return null;
  }
  return { session: s.session as T, video: s.video };
}

/** Stops and forgets any waiting session (and lets go of its <video>). */
export function cancelOffer(): void {
  const s = clear();
  if (s) drop(s);
}
