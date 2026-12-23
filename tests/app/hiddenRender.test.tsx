// @vitest-environment jsdom
// No @testing-library here: its act() replaces Preact's render scheduling, which is the very
// thing under test. Renders are flushed with real waits instead.
import { render } from 'preact';
import { useState } from 'preact/hooks';
import { afterEach } from 'vitest';
import { ScreenStack } from '../../src/ui/router';
import { Button } from '../../src/ui/Button';

/**
 * webOS 23 (WAM, Chromium 94), measured on the TV: a queueMicrotask callback queued while the app
 * is in the background never runs, not even after the app is shown again (Promise reactions do
 * run). `frozen` stands for "in the background, after the hide events were handled".
 */
let frozen = false;
const nativeQueueMicrotask = window.queueMicrotask;
let hidden = false;
Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });

afterEach(() => {
  frozen = false;
  hidden = false;
  window.queueMicrotask = nativeQueueMicrotask;
});

const settle = () => new Promise((r) => setTimeout(r, 60));
const visibility = (h: boolean) => {
  hidden = h;
  document.dispatchEvent(new Event('visibilitychange'));
};

describe('rendering after a state change while the app is in the background', () => {
  it('a reply that lands while hidden does not stop the app from taking keys once shown again', async () => {
    window.queueMicrotask = (cb: VoidFunction) => {
      if (!frozen) nativeQueueMicrotask(cb);
    };
    await import('../../src/platform/polyfills'); // main.tsx's first import

    let setNote: (s: string) => void = () => {};
    let pressed = 0;
    function Screen(props: { active: boolean }) {
      const [note, set] = useState('');
      setNote = set;
      return (
        <div data-active={String(props.active)}>
          <Button id="b1" label="Test" onOk={() => { pressed++; }} />
          <p class="note">{note}</p>
        </div>
      );
    }
    const root = document.createElement('div');
    document.body.appendChild(root);
    render(<ScreenStack initial={{ name: 'settings' }} render={(_r, active) => <Screen active={active} />} />, root);
    await settle();
    expect(root.querySelector('[data-active]')!.getAttribute('data-active')).toBe('true');

    // Home: the hide events run as usual; then the app sits in the background.
    visibility(true);
    await settle();
    expect(root.querySelector('[data-active]')!.getAttribute('data-active')).toBe('false');
    frozen = true;
    setNote('Could not reach your Hue Bridge.'); // e.g. a luna reply delivered in the background
    frozen = false;

    // Relaunch: shown again.
    visibility(false);
    await settle();
    expect(root.querySelector('.note')!.textContent).toBe('Could not reach your Hue Bridge.');
    expect(root.querySelector('[data-active]')!.getAttribute('data-active')).toBe('true');
    expect(root.querySelector('#b1')!.className).toContain('focused');

    const ok = new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' });
    Object.defineProperty(ok, 'keyCode', { value: 13 });
    document.dispatchEvent(ok);
    await new Promise((r) => setTimeout(r, 200));
    expect(pressed).toBe(1);

    render(null, root);
    root.remove();
  });
});
