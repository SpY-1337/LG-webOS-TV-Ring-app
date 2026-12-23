// @vitest-environment jsdom
// The doorbell bar showing starts the Hue effect (when the feature is on, never when off).
import { render, cleanup, act } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { AppContext } from '../../src/app/AppContext';
import type { AppContextValue } from '../../src/app/AppContext';
import { DoorbellWatcher } from '../../src/app/DoorbellWatcher';
import { DoorbellLights } from '../../src/hue/doorbellLights';
import { saveHue } from '../../src/hue/hueSettings';
import type { DoorbellEvent } from '../../src/ring/dings';
import { ScreenStack } from '../../src/ui/router';
import { fakeApi } from '../hue/fakeHueClient';

const bridge = { ip: '192.168.99.20', id: 'ecb5fafffe0a1b2c', key: 'K', fingerprint: 'ab'.repeat(32) };

let hidden = false;
Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
const setHidden = (h: boolean) => act(() => { hidden = h; document.dispatchEvent(new Event('visibilitychange')); });

beforeEach(() => { localStorage.clear(); (HTMLMediaElement.prototype as any).play = vi.fn(() => Promise.resolve()); });
afterEach(() => { cleanup(); hidden = false; });

class FakePoller {
  cb: ((d: DoorbellEvent) => void) | null = null;
  start() {}
  stop() {}
  onDoorbell(cb: (d: DoorbellEvent) => void) { this.cb = cb; return () => { this.cb = null; }; }
  ring(cameraId = 7) { act(() => { this.cb && this.cb({ dingId: 'd' + Math.random(), cameraId, cameraName: 'Front door' }); }); }
}

function setup(initial: any = { name: 'dashboard' }) {
  const f = fakeApi();
  const lights = new DoorbellLights(f.api);
  const poller = new FakePoller();
  const createSession = vi.fn(() => ({ start: vi.fn(), stop: vi.fn(async () => {}), setAudio: vi.fn(), onChange: () => () => {}, stream: null }));
  const ctx = { client: {}, cameras: [], locations: [] } as unknown as AppContextValue;
  const r = render(
    <AppContext.Provider value={ctx}>
      <ScreenStack initial={initial} render={() => <div>screen</div>}>
        <DoorbellWatcher poller={poller as any} createSession={createSession as any} lights={lights} />
      </ScreenStack>
    </AppContext.Provider>,
  );
  return { r, f, poller, lights };
}

describe('doorbell lights trigger', () => {
  it('the doorbell bar showing starts the effect once when the feature is on', () => {
    saveHue({ bridge, enabled: true, groupIds: ['200', '81'] });
    const { r, f, poller } = setup();
    poller.ring();
    expect(r.container.querySelector('.dbar')).toBeTruthy();
    expect(f.api.breathe).toHaveBeenCalledTimes(1);
    expect(f.api.breathe).toHaveBeenCalledWith(bridge, ['200', '81'], expect.objectContaining({ tvId: expect.any(String) }));
    poller.ring(8); // a second ding while the lights breathe
    expect(f.api.breathe).toHaveBeenCalledTimes(1);
  });

  it('by default, not for a ding from the doorbell already on screen full size; any other ding does', () => {
    saveHue({ bridge, enabled: true, groupIds: ['81'] });
    for (const initial of [{ name: 'doorbell', cameraId: 7, cameraName: 'Front door' }, { name: 'live', cameraId: 7 }]) {
      const { r, f, poller } = setup(initial);
      poller.ring(7);
      expect(r.container.querySelector('.dbar')).toBeNull(); // that doorbell is already full screen
      expect(f.api.breathe).not.toHaveBeenCalled();
      poller.ring(8); // another doorbell
      expect(f.api.breathe).toHaveBeenCalledTimes(1);
      cleanup();
    }
  });

  it('with "Also when I\'m watching that doorbell" on, every ding pulses the lights', () => {
    saveHue({ bridge, enabled: true, groupIds: ['81'], alsoWhenWatching: true });
    const { r, f, poller } = setup({ name: 'doorbell', cameraId: 7, cameraName: 'Front door' });
    poller.ring(7);
    expect(r.container.querySelector('.dbar')).toBeNull();
    expect(f.api.breathe).toHaveBeenCalledTimes(1);
  });

  it('never when the feature is off', () => {
    saveHue({ bridge, enabled: false, groupIds: ['81'] });
    const { r, f, poller } = setup();
    poller.ring();
    expect(r.container.querySelector('.dbar')).toBeTruthy();
    expect(f.api.breathe).not.toHaveBeenCalled();
  });

  it('holds the keep-alive while the app is visible and the feature is on; lets go when hidden or logged out', () => {
    saveHue({ bridge, enabled: true, groupIds: ['81'] });
    const { r, f } = setup();
    expect(f.keeps).toHaveLength(1);
    setHidden(true);
    expect(f.keeps[0].stopped).toBe(true);
    setHidden(false);
    expect(f.keeps).toHaveLength(2);
    act(() => r.unmount());
    expect(f.keeps[1].stopped).toBe(true);
  });
});
