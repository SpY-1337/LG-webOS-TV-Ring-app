// Task 19 motion timings, for tests written before the motion system existed.
//
// - An OK press (or a pointer click) squashes the item for --t-press (90 ms), then runs its action.
// - A new screen plays its entrance for --t-enter (200 ms); the screen under it stays painted (not
//   `.screen-covered`) until then. It is active and takes keys at once.
// - A closed screen (Back, pop, replace) plays its exit for --t-exit (150 ms), then unmounts.
//   It is inactive at once; only its DOM lingers.
//
// Tests that check what an action did wait these out on purpose, via the helpers below.
import { act } from '@testing-library/preact';
import { vi } from 'vitest';

export const PRESS_MS = 90;
export const EXIT_MS = 150;
export const ENTER_MS = 200;

async function wait(ms: number): Promise<void> {
  if (vi.isFakeTimers()) {
    await act(async () => { vi.advanceTimersByTime(ms); });
  } else {
    await act(async () => { await new Promise((r) => setTimeout(r, ms + 5)); });
  }
}

/** Lets the press squash finish, so the pressed item's action has run. */
export const afterPress = () => wait(PRESS_MS);
/** Lets a new screen finish its entrance, so the one under it is covered. */
export const afterEnter = () => wait(ENTER_MS);
/** Lets a closed screen finish its exit, so it has unmounted. */
export const afterExit = () => wait(EXIT_MS);

/** Fake-timer, synchronous versions for tests that are not async. */
export function afterPressSync(): void {
  act(() => { vi.advanceTimersByTime(PRESS_MS); });
}
export function afterExitSync(): void {
  act(() => { vi.advanceTimersByTime(EXIT_MS); });
}
