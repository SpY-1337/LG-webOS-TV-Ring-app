// @vitest-environment jsdom
import { h } from 'preact';
import type { FunctionComponent } from 'preact';
import { render, cleanup, act, fireEvent } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { useAutoHide } from '../../src/ui/useAutoHide';
import { toRemoteKey } from '../../src/platform/keys';
import type { RemoteKey } from '../../src/platform/keys';

let api: { visible: boolean; poke(): void };
type ProbeProps = { active?: boolean; hideAfterMs?: number; initialHideAfterMs?: number; passKeys?: boolean; ignoreKeys?: (k: RemoteKey) => boolean };
const Probe: FunctionComponent<ProbeProps> = (props) => {
  api = useAutoHide({ active: props.active !== false, hideAfterMs: props.hideAfterMs, initialHideAfterMs: props.initialHideAfterMs, passKeys: props.passKeys, ignoreKeys: props.ignoreKeys });
  return h('div', { id: 'p' }, api.visible ? 'shown' : 'hidden');
};
const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('useAutoHide', () => {
  it('is visible at 0 and hidden at 4000 ms', () => {
    render(h(Probe, {}));
    expect(api.visible).toBe(true);
    tick(3999);
    expect(api.visible).toBe(true);
    tick(1);
    expect(api.visible).toBe(false);
  });

  it('a poke at 3000 ms keeps it visible until 7000 ms', () => {
    render(h(Probe, {}));
    tick(3000);
    act(() => api.poke());
    tick(3999);
    expect(api.visible).toBe(true);
    tick(1);
    expect(api.visible).toBe(false);
  });

  it('a poke while hidden reveals again', () => {
    render(h(Probe, {}));
    tick(4000);
    act(() => api.poke());
    expect(api.visible).toBe(true);
    tick(4000);
    expect(api.visible).toBe(false);
  });

  it('keys while visible poke and are not swallowed', () => {
    render(h(Probe, {}));
    const seen = vi.fn();
    document.addEventListener('keydown', seen);
    tick(3000);
    fireEvent.keyDown(document.body, { keyCode: 39 });
    expect(seen).toHaveBeenCalledTimes(1);
    tick(3999);
    expect(api.visible).toBe(true);
    tick(1);
    expect(api.visible).toBe(false);
    document.removeEventListener('keydown', seen);
  });

  it('the first key while hidden reveals and is swallowed; the next one passes', () => {
    render(h(Probe, {}));
    const seen = vi.fn();
    document.addEventListener('keydown', seen);
    tick(4000);
    for (const keyCode of [39, 13, 415, 19, 10252, 413]) {
      fireEvent.keyDown(document.body, { keyCode });
      expect(api.visible).toBe(true);
      expect(seen).not.toHaveBeenCalled();
      tick(4000);
      expect(api.visible).toBe(false);
    }
    fireEvent.keyDown(document.body, { keyCode: 39 });
    fireEvent.keyDown(document.body, { keyCode: 39 });
    expect(seen).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', seen);
  });

  it('passKeys: a key while hidden reveals and still reaches the screen', () => {
    render(h(Probe, { passKeys: true }));
    const seen = vi.fn();
    document.addEventListener('keydown', seen);
    tick(4000);
    expect(api.visible).toBe(false);
    fireEvent.keyDown(document.body, { keyCode: 39 });
    expect(api.visible).toBe(true);
    expect(seen).toHaveBeenCalledTimes(1);
    tick(4000);
    expect(api.visible).toBe(false);
    document.removeEventListener('keydown', seen);
  });

  it('ignoreKeys: an ignored key passes through while hidden, without revealing or poking', () => {
    const ignore = vi.fn((k: RemoteKey) => k === 'right');
    render(h(Probe, { ignoreKeys: ignore }));
    const seen = vi.fn();
    document.addEventListener('keydown', seen);
    tick(4000);
    fireEvent.keyDown(document.body, { keyCode: 39 });
    expect(ignore).toHaveBeenCalledWith('right');
    expect(api.visible).toBe(false);
    expect(seen).toHaveBeenCalledTimes(1);
    // A key it does not ignore still only reveals.
    fireEvent.keyDown(document.body, { keyCode: 13 });
    expect(api.visible).toBe(true);
    expect(seen).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', seen);
  });

  it('ignoreKeys: an ignored key while visible does not restart the wait', () => {
    render(h(Probe, { ignoreKeys: (k: RemoteKey) => k === 'right' }));
    tick(3000);
    fireEvent.keyDown(document.body, { keyCode: 39 });
    tick(1000);
    expect(api.visible).toBe(false);
  });

  it('Back is never swallowed, even while hidden', () => {
    render(h(Probe, {}));
    const seen = vi.fn();
    document.addEventListener('keydown', seen);
    tick(4000);
    fireEvent.keyDown(document.body, { keyCode: 461 });
    expect(seen).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', seen);
  });

  it('inactive: no timer, stays visible, keys pass through', () => {
    const r = render(h(Probe, { active: false }));
    const seen = vi.fn();
    document.addEventListener('keydown', seen);
    tick(10000);
    expect(api.visible).toBe(true);
    fireEvent.keyDown(document.body, { keyCode: 39 });
    expect(seen).toHaveBeenCalledTimes(1);
    document.removeEventListener('keydown', seen);
    r.unmount();
  });

  it('turning inactive clears the timer and shows; turning active again restarts it', () => {
    const r = render(h(Probe, {}));
    tick(4000);
    expect(api.visible).toBe(false);
    r.rerender(h(Probe, { active: false }));
    expect(api.visible).toBe(true);
    tick(10000);
    expect(api.visible).toBe(true);
    r.rerender(h(Probe, {}));
    tick(3999);
    expect(api.visible).toBe(true);
    tick(1);
    expect(api.visible).toBe(false);
  });

  it('initialHideAfterMs holds the first hide longer; later pokes use hideAfterMs', () => {
    render(h(Probe, { initialHideAfterMs: 8000 }));
    tick(7999);
    expect(api.visible).toBe(true);
    tick(1);
    expect(api.visible).toBe(false);
    act(() => api.poke());
    tick(4000);
    expect(api.visible).toBe(false);
  });
});

describe('keys', () => {
  it('maps keycode 413 to stop', () => {
    expect(toRemoteKey({ keyCode: 413 } as KeyboardEvent)).toBe('stop');
  });
  it('maps Channel up (33, PageUp) and Channel down (34, PageDown)', () => {
    expect(toRemoteKey({ keyCode: 33 } as KeyboardEvent)).toBe('channelUp');
    expect(toRemoteKey({ keyCode: 34 } as KeyboardEvent)).toBe('channelDown');
    expect(toRemoteKey({ keyCode: 0, key: 'PageUp' } as KeyboardEvent)).toBe('channelUp');
    expect(toRemoteKey({ keyCode: 0, key: 'PageDown' } as KeyboardEvent)).toBe('channelDown');
  });
});
