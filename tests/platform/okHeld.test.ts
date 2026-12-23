// @vitest-environment jsdom
import { fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach } from 'vitest';
import { isOkHeld, okIsRepeat, resetOkHeld } from '../../src/platform/okHeld';

const OK = 13;
const LEFT = 37;

/** Whether okIsRepeat called OK keydowns repeats, as a screen's own capture listener (added after okHeld's) sees them. */
let seen: boolean[] = [];
const listen = (ev: KeyboardEvent) => { if (ev.keyCode === OK) seen.push(okIsRepeat(ev)); };
beforeEach(() => {
  seen = [];
  window.addEventListener('keydown', listen, true);
});
afterEach(() => { window.removeEventListener('keydown', listen, true); });

const down = (keyCode: number, init: { repeat?: boolean } = {}) => fireEvent.keyDown(document, { keyCode, ...init });
const up = (keyCode: number) => fireEvent.keyUp(document, { keyCode });

describe('okHeld', () => {
  it('an OK keydown makes it held, and its keyup lets it go', () => {
    expect(isOkHeld()).toBe(false);
    down(OK);
    expect(isOkHeld()).toBe(true);
    up(OK);
    expect(isOkHeld()).toBe(false);
  });

  it('an OK keydown with no keyup since the last is a repeat, marked or not; a fresh press after keyup is not', () => {
    down(OK);
    down(OK);
    down(OK, { repeat: true });
    up(OK);
    down(OK);
    expect(seen).toEqual([false, true, true, false]);
  });

  it('a marked repeat counts as one even when the first keydown was missed', () => {
    down(OK, { repeat: true });
    expect(seen).toEqual([true]);
    expect(isOkHeld()).toBe(true);
  });

  it('okIsRepeat answers for an event it has not seen yet (a listener ahead of its own) from the state before it', () => {
    const fresh = new KeyboardEvent('keydown', { bubbles: true });
    Object.defineProperty(fresh, 'keyCode', { value: OK });
    expect(okIsRepeat(fresh)).toBe(false);
    down(OK);
    const next = new KeyboardEvent('keydown', { bubbles: true });
    Object.defineProperty(next, 'keyCode', { value: OK });
    expect(okIsRepeat(next)).toBe(true);
  });

  it('blur lets it go (a keyup lost to another window)', () => {
    down(OK);
    expect(isOkHeld()).toBe(true);
    fireEvent.blur(window);
    expect(isOkHeld()).toBe(false);
    down(OK);
    expect(seen).toEqual([false, false]);
  });

  it('other keys change nothing, held or not', () => {
    down(LEFT);
    up(LEFT);
    expect(isOkHeld()).toBe(false);
    down(OK);
    down(LEFT);
    up(LEFT);
    expect(isOkHeld()).toBe(true);
    down(OK);
    expect(seen).toEqual([false, true]);
  });

  it('resetOkHeld forgets a held press: the next OK is fresh', () => {
    down(OK);
    expect(isOkHeld()).toBe(true);
    resetOkHeld();
    expect(isOkHeld()).toBe(false);
    down(OK);
    expect(seen).toEqual([false, false]);
  });
});
