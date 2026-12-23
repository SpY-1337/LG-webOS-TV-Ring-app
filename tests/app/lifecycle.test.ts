// @vitest-environment jsdom
import { afterEach, vi } from 'vitest';
import { isVisible, onFocusChange, onVisibilityChange } from '../../src/platform/lifecycle';

let hidden = false;
Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });

function setHidden(h: boolean) {
  hidden = h;
  document.dispatchEvent(new Event('visibilitychange'));
}

afterEach(() => {
  hidden = false;
  delete (window as any).PalmSystem;
});

describe('lifecycle', () => {
  it('isVisible follows document.hidden', () => {
    expect(isVisible()).toBe(true);
    hidden = true;
    expect(isVisible()).toBe(false);
  });

  it('reports hidden and visible from visibilitychange', () => {
    const cb = vi.fn();
    const off = onVisibilityChange(cb);
    setHidden(true);
    setHidden(false);
    expect(cb.mock.calls).toEqual([[false], [true]]);
    off();
  });

  it('webOSRelaunch means visible and brings the app forward', () => {
    const activate = vi.fn();
    (window as any).PalmSystem = { activate };
    const cb = vi.fn();
    const off = onVisibilityChange(cb);
    document.dispatchEvent(new Event('webOSRelaunch'));
    expect(cb).toHaveBeenCalledWith(true);
    expect(activate).toHaveBeenCalledTimes(1);
    off();
  });

  it('unsubscribe stops further calls', () => {
    const cb = vi.fn();
    const off = onVisibilityChange(cb);
    off();
    setHidden(true);
    document.dispatchEvent(new Event('webOSRelaunch'));
    expect(cb).not.toHaveBeenCalled();
  });

  // webOS 23 suspends the page's media ~40 ms after the window loses focus, before
  // visibilitychange fires (measured on the TV): blur is the last moment to let go of a stream.
  it('reports losing and regaining window focus', () => {
    const cb = vi.fn();
    const off = onFocusChange(cb);
    window.dispatchEvent(new Event('blur'));
    window.dispatchEvent(new Event('focus'));
    expect(cb.mock.calls).toEqual([[false], [true]]);
    off();
    window.dispatchEvent(new Event('blur'));
    expect(cb).toHaveBeenCalledTimes(2);
  });
});
