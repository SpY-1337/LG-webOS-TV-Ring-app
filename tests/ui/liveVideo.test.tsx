// @vitest-environment jsdom
import { render, cleanup, act } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { LiveVideo } from '../../src/ui/LiveVideo';

afterEach(cleanup);
beforeEach(() => {
  (HTMLMediaElement.prototype as any).play = vi.fn(() => Promise.resolve());
});

class FakeSession {
  stream: any = null;
  listeners: Array<() => void> = [];
  onChange(cb: () => void) {
    this.listeners.push(cb);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== cb);
    };
  }
  emit() {
    this.listeners.forEach((l) => l());
  }
}

let hidden = false;
Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
afterEach(() => { hidden = false; });
const setHidden = (h: boolean) => act(() => { hidden = h; document.dispatchEvent(new Event('visibilitychange')); });

const blur = () => act(() => { window.dispatchEvent(new Event('blur')); });
const focus = () => act(() => { window.dispatchEvent(new Event('focus')); });

/**
 * webOS 23 (measured on the TV): if a <video> is still playing a WebRTC stream when the app is
 * sent to the background, the platform suspends it and afterwards no live picture ever arrives
 * again in that app process (every new connection gets 0 RTP bytes) until Ring is closed.
 * Letting go of the stream on window blur, which comes ~40 ms before the suspension, avoids it.
 */
describe('LiveVideo when the app loses focus (Home, another app)', () => {
  it('lets go of the stream on blur and takes it back on focus', () => {
    const s = new FakeSession();
    s.stream = { id: 'a' };
    const r = render(<LiveVideo session={s as any} muted />);
    const v = r.container.querySelector('video') as any;
    expect(v.srcObject).toBe(s.stream);
    blur();
    expect(v.srcObject).toBe(null);
    focus();
    expect(v.srcObject).toBe(s.stream);
  });

  it('does not attach a stream that arrives while unfocused, until focus returns', () => {
    const s = new FakeSession();
    const r = render(<LiveVideo session={s as any} muted />);
    const v = r.container.querySelector('video') as any;
    blur();
    s.stream = { id: 'b' };
    act(() => s.emit());
    expect(v.srcObject == null).toBe(true);
    focus();
    expect(v.srcObject).toBe(s.stream);
  });

  it('stops listening for focus once unmounted', () => {
    const s = new FakeSession();
    s.stream = { id: 'c' };
    const r = render(<LiveVideo session={s as any} muted />);
    const v = r.container.querySelector('video') as any;
    act(() => { r.unmount(); });
    v.srcObject = 'untouched';
    blur();
    focus();
    expect(v.srcObject).toBe('untouched');
  });

  // Controller ruling (Task 17b round 1): a backstop for orders other than blur-then-hidden.
  it('a LiveVideo mounted while the window is unfocused does not attach until focus', () => {
    document.hasFocus = () => false;
    const s = new FakeSession();
    s.stream = { id: 'd' };
    const r = render(<LiveVideo session={s as any} muted />);
    const v = r.container.querySelector('video') as any;
    expect(v.srcObject == null).toBe(true);
    act(() => s.emit());
    expect(v.srcObject == null).toBe(true);
    focus();
    expect(v.srcObject).toBe(s.stream);
  });

  it('lets go of the stream when the page is hidden without a blur first (webOS 5 order), and takes it back when visible', () => {
    const s = new FakeSession();
    s.stream = { id: 'e' };
    const r = render(<LiveVideo session={s as any} muted />);
    const v = r.container.querySelector('video') as any;
    setHidden(true);
    expect(v.srcObject).toBe(null);
    act(() => s.emit());
    expect(v.srcObject).toBe(null);
    setHidden(false);
    expect(v.srcObject).toBe(s.stream);
  });

  it('webOSRelaunch takes the stream back too', () => {
    const s = new FakeSession();
    s.stream = { id: 'f' };
    const r = render(<LiveVideo session={s as any} muted />);
    const v = r.container.querySelector('video') as any;
    setHidden(true);
    hidden = false; // the launcher brings the app back; only webOSRelaunch is seen
    act(() => { document.dispatchEvent(new Event('webOSRelaunch')); });
    expect(v.srcObject).toBe(s.stream);
  });

  // Final review, finding 5: like the Player, a LiveVideo that goes away lets go of its stream at
  // once, so the TV's decoder is freed promptly instead of when the element is collected.
  it('lets go of the stream when unmounted', () => {
    const s = new FakeSession();
    s.stream = { id: 'g' };
    const r = render(<LiveVideo session={s as any} muted />);
    const v = r.container.querySelector('video') as any;
    expect(v.srcObject).toBe(s.stream);
    act(() => { r.unmount(); });
    expect(v.srcObject).toBe(null);
  });
});
