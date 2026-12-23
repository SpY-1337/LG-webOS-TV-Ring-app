// A TV app runs with its window focused; jsdom reports document.hasFocus() === false.
// Tests that need an unfocused window override this.
import { beforeEach } from 'vitest';
import { resetOkHeld } from '../src/platform/okHeld';

beforeEach(() => {
  if (typeof document !== 'undefined') document.hasFocus = () => true;
  // A press an earlier test left held must not swallow this test's first OK.
  resetOkHeld();
});
