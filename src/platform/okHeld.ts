import { toRemoteKey } from './keys';

/*
 * Whether the remote's OK is held down right now, tracked app-wide from the moment this module loads.
 * A screen opened by an OK keydown (Live View's Camera settings button) mounts while that OK may still
 * be held, and webOS may not mark the auto-repeats that follow; the screen starts from this instead of
 * assuming OK is up, so a held press can't act twice.
 */
let held = false;
/** The last OK keydown seen here, and whether it was a repeat (marked, or no keyup since the one before). */
let last: KeyboardEvent | null = null;
let lastRepeat = false;

export function isOkHeld(): boolean {
  return held;
}

/**
 * Whether this OK keydown is a repeat of a press still held: marked as one, or no keyup (or blur)
 * since the last OK keydown. A screen's own capture listener runs after this module's, which has
 * already counted the event; one that ran first gets the answer from the state before it.
 */
export function okIsRepeat(ev: KeyboardEvent): boolean {
  return ev === last ? lastRepeat : ev.repeat || held;
}

/** For tests: forget a press left held by an earlier test. */
export function resetOkHeld(): void {
  held = false;
  last = null;
  lastRepeat = false;
}

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (toRemoteKey(ev) !== 'ok') return;
    lastRepeat = ev.repeat || held;
    last = ev;
    held = true;
  }, true);
  window.addEventListener('keyup', (ev: KeyboardEvent) => { if (toRemoteKey(ev) === 'ok') held = false; }, true);
  // A keyup lost to another window must not leave OK "held".
  window.addEventListener('blur', () => { held = false; });
}
