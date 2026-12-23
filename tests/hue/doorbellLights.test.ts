// @vitest-environment jsdom
// Stored Hue settings and the doorbell trigger with its single-flight guard and keep-alive.
import { vi } from 'vitest';
import { clearHue, getTvId, HUE_FAIL_KEY, HUE_KEY, HUE_STUCK_KEY, loadHue, loadLastFail, loadStuck, saveHue, saveLastFail } from '../../src/hue/hueSettings';
import { CLAIM_RETRY_MS, DoorbellLights, RECONNECT_CODES, RUN_GUARD_MS } from '../../src/hue/doorbellLights';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { createRequire } from 'node:module';
import { fakeApi } from './fakeHueClient';

const bridge = { ip: '192.168.1.2', id: 'ecb5fafffe0a1b2c', key: 'K', fingerprint: 'ab'.repeat(32) };

beforeEach(() => localStorage.clear());

describe('hue settings (ring.hue)', () => {
  it('off by default, nothing connected, nothing ticked', () => {
    expect(HUE_KEY).toBe('ring.hue');
    expect(loadHue()).toEqual({ bridge: null, enabled: false, groupIds: [], alsoWhenWatching: false });
  });

  it('saves and loads; garbage falls back to the defaults; clear removes it', () => {
    saveHue({ bridge, enabled: true, groupIds: ['200', '81'] });
    expect(JSON.parse(localStorage.getItem('ring.hue')!)).toEqual({ bridge, enabled: true, groupIds: ['200', '81'], alsoWhenWatching: false });
    expect(loadHue()).toEqual({ bridge, enabled: true, groupIds: ['200', '81'], alsoWhenWatching: false });
    localStorage.setItem('ring.hue', '{"bridge":{"ip":1},"enabled":"yes","groupIds":[1,"2"]}');
    expect(loadHue()).toEqual({ bridge: null, enabled: false, groupIds: ['2'], alsoWhenWatching: false });
    localStorage.setItem('ring.hue', 'nope');
    expect(loadHue()).toEqual({ bridge: null, enabled: false, groupIds: [], alsoWhenWatching: false });
    saveHue({ bridge, enabled: true, groupIds: ['1'] });
    clearHue();
    expect(localStorage.getItem('ring.hue')).toBeNull();
  });
});

describe('doorbell lights', () => {
  it('a bulb the service gave up restoring is remembered by name until a later run finds it answering again', async () => {
    const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
    const f = fakeApi();
    saveHue({ bridge, enabled: true, groupIds: ['81'] });
    const lights = new DoorbellLights(f.api);
    expect(lights.onDoorbell()).toBe(true);
    f.runs[0]({ ignored: true, reason: 'restored', stuck: [{ id: '7', name: 'Hall lamp' }] });
    await flush();
    expect(loadStuck()).toEqual([{ id: '7', name: 'Hall lamp' }]);
    // Still Ring blue (or unreachable): still named.
    expect(lights.onDoorbell()).toBe(true);
    f.runs[1]({ ran: true, lights: 2, skipped: { blue: ['7'], unreachable: [], off: [] } });
    await flush();
    expect(loadStuck()).toEqual([{ id: '7', name: 'Hall lamp' }]);
    // Still parked by the service (not back yet): still named.
    expect(lights.onDoorbell()).toBe(true);
    f.runs[f.runs.length - 1]({ ran: true, lights: 2, skipped: { blue: [], unreachable: [], off: [], parked: ['7'] } });
    await flush();
    expect(loadStuck()).toEqual([{ id: '7', name: 'Hall lamp' }]);
    // A ding that only restored says nothing about it.
    expect(lights.onDoorbell()).toBe(true);
    f.runs[f.runs.length - 1]({ ignored: true, reason: 'restoring' });
    await flush();
    expect(loadStuck()).toEqual([{ id: '7', name: 'Hall lamp' }]);
    // A run that found it neither blue nor unreachable: it answers again.
    expect(lights.onDoorbell()).toBe(true);
    f.runs[f.runs.length - 1]({ ran: true, lights: 3, skipped: { blue: [], unreachable: [], off: [], parked: [] } });
    await flush();
    expect(loadStuck()).toEqual([]);
    expect(localStorage.getItem(HUE_STUCK_KEY)).toBeNull();
    // Disconnect forgets them too.
    expect(lights.onDoorbell()).toBe(true);
    f.runs[f.runs.length - 1]({ ignored: true, reason: 'restored', stuck: [{ id: '9', name: 'Desk' }] });
    await flush();
    expect(loadStuck()).toEqual([{ id: '9', name: 'Desk' }]);
    clearHue();
    expect(loadStuck()).toEqual([]);
  });

  it('a doorbell starts the effect on the ticked areas when the feature is on', () => {
    const { api } = fakeApi();
    saveHue({ bridge, enabled: true, groupIds: ['200', '81'] });
    const lights = new DoorbellLights(api);
    expect(lights.onDoorbell()).toBe(true);
    expect(api.breathe).toHaveBeenCalledWith(bridge, ['200', '81'], expect.objectContaining({ tvId: expect.any(String) }));
  });

  it('a ding for the doorbell already on screen: no lights unless "Also when I\'m watching that doorbell" is on', () => {
    const { api } = fakeApi();
    saveHue({ bridge, enabled: true, groupIds: ['81'], alsoWhenWatching: false });
    const lights = new DoorbellLights(api);
    expect(lights.onDoorbell({ onScreen: true })).toBe(false);
    expect(api.breathe).not.toHaveBeenCalled();
    saveHue({ bridge, enabled: true, groupIds: ['81'], alsoWhenWatching: true });
    expect(loadHue().alsoWhenWatching).toBe(true);
    expect(lights.onDoorbell({ onScreen: true })).toBe(true);
    expect(api.breathe).toHaveBeenCalledTimes(1);
  });

  it('never when the feature is off, not connected or nothing is ticked', () => {
    const { api } = fakeApi();
    const lights = new DoorbellLights(api);
    expect(lights.onDoorbell()).toBe(false);
    saveHue({ bridge, enabled: false, groupIds: ['81'] });
    expect(lights.onDoorbell()).toBe(false);
    saveHue({ bridge, enabled: true, groupIds: [] });
    expect(lights.onDoorbell()).toBe(false);
    saveHue({ bridge: null, enabled: true, groupIds: ['81'] });
    expect(lights.onDoorbell()).toBe(false);
    expect(api.breathe).not.toHaveBeenCalled();
  });

  it('a second ding while the effect runs does nothing; after it ends the next one runs', async () => {
    const { api, runs } = fakeApi();
    saveHue({ bridge, enabled: true, groupIds: ['81'] });
    const lights = new DoorbellLights(api);
    expect(lights.onDoorbell()).toBe(true);
    expect(lights.onDoorbell()).toBe(false);
    expect(lights.test()).toBeNull(); // Test is the same single flight
    expect(api.breathe).toHaveBeenCalledTimes(1);
    expect(lights.isRunning()).toBe(true);
    runs[0]({ ran: true });
    await Promise.resolve(); await Promise.resolve();
    expect(lights.isRunning()).toBe(false);
    expect(lights.onDoorbell()).toBe(true);
    expect(api.breathe).toHaveBeenCalledTimes(2);
  });

  it('a service that stops answering blocks dings here for at most 60 s; its late answer never frees a newer run', async () => {
    vi.useFakeTimers();
    try {
      const { api, runs } = fakeApi();
      saveHue({ bridge, enabled: true, groupIds: ['81'] });
      const lights = new DoorbellLights(api);
      expect(RUN_GUARD_MS).toBe(60000);
      expect(lights.onDoorbell()).toBe(true);
      vi.advanceTimersByTime(59000);
      expect(lights.onDoorbell()).toBe(false);
      vi.advanceTimersByTime(1000);
      expect(lights.isRunning()).toBe(false);
      expect(lights.onDoorbell()).toBe(true); // the service decides now (it ignores or holds it)
      expect(api.breathe).toHaveBeenCalledTimes(2);
      runs[0]({ ran: true }); // the first call answers at last
      await Promise.resolve(); await Promise.resolve();
      expect(lights.isRunning()).toBe(true); // the second run is still guarded
      expect(lights.onDoorbell()).toBe(false);
      runs[1]({ ran: true });
      await Promise.resolve(); await Promise.resolve();
      expect(lights.isRunning()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failed effect does not block the next ding', async () => {
    const { api } = fakeApi();
    api.breathe.mockImplementationOnce(() => Promise.reject(new Error('x')));
    saveHue({ bridge, enabled: true, groupIds: ['81'] });
    const lights = new DoorbellLights(api);
    lights.onDoorbell();
    for (let i = 0; i < 6; i++) await Promise.resolve();
    expect(lights.onDoorbell()).toBe(true);
  });

  it('Test runs the effect even with the feature off', () => {
    const { api } = fakeApi();
    saveHue({ bridge, enabled: false, groupIds: ['81'] });
    const p = new DoorbellLights(api).test();
    expect(p).not.toBeNull();
    expect(api.breathe).toHaveBeenCalledWith(bridge, ['81'], expect.objectContaining({ tvId: expect.any(String) }));
  });

  it('keeps the service alive while an effect runs: Test with the feature off, and when the app is hidden mid-effect', async () => {
    const { api, runs, keeps } = fakeApi();
    saveHue({ bridge, enabled: false, groupIds: ['81'] });
    const lights = new DoorbellLights(api);
    lights.setVisible(false);
    lights.test();
    expect(keeps).toHaveLength(1);
    runs[0]({ ran: true });
    await Promise.resolve(); await Promise.resolve();
    expect(keeps[0].stopped).toBe(true);
    // On and visible, a ding, then Home: the keep-alive stays until the effect has finished.
    saveHue({ bridge, enabled: true, groupIds: ['81'] });
    lights.setVisible(true);
    expect(keeps).toHaveLength(2);
    lights.onDoorbell();
    lights.setVisible(false);
    expect(keeps[1].stopped).toBe(false);
    runs[1]({ ran: true });
    await Promise.resolve(); await Promise.resolve();
    expect(keeps[1].stopped).toBe(true);
    lights.dispose();
  });

  describe('one controller TV per bridge', () => {
    const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

    it('this TV has a stable id of its own', () => {
      const a = getTvId();
      expect(a).toMatch(/^[a-z0-9]{8,24}$/);
      expect(getTvId()).toBe(a);
      clearHue();
      expect(getTvId()).toBe(a); // Disconnect does not change who this TV is
    });

    it('turning it on (app open) claims the bridge and heartbeats every minute; hidden, it lets go (I-1); shown, it claims again; off, it releases', async () => {
      vi.useFakeTimers();
      try {
        const { api } = fakeApi();
        const lights = new DoorbellLights(api);
        lights.setVisible(true);
        expect(api.claim).not.toHaveBeenCalled(); // off: no claim
        saveHue({ bridge, enabled: true, groupIds: ['81'] });
        await flush();
        expect(api.claim).toHaveBeenCalledWith(bridge, getTvId(), false);
        expect(lights.getController()).toBe('mine');
        vi.advanceTimersByTime(60000);
        await flush();
        expect(api.claim).toHaveBeenCalledTimes(2);
        expect(api.release).not.toHaveBeenCalled();
        lights.setVisible(false);
        // Hidden (Home, another input, standby): it lets go at once, so the other TV takes over at
        // its next heartbeat, and no heartbeat follows.
        expect(api.release).toHaveBeenCalledTimes(1);
        expect(api.release).toHaveBeenCalledWith(bridge, getTvId());
        expect(lights.getController()).toBe('unknown');
        vi.advanceTimersByTime(180000);
        await flush();
        expect(api.claim).toHaveBeenCalledTimes(2);
        // Shown again: it claims again (and heartbeats again).
        lights.setVisible(true);
        await flush();
        expect(api.claim).toHaveBeenCalledTimes(3);
        expect(lights.getController()).toBe('mine');
        saveHue({ bridge, enabled: false, groupIds: ['81'] });
        await flush();
        expect(api.release).toHaveBeenCalledTimes(2);
        expect(api.release).toHaveBeenLastCalledWith(bridge, getTvId());
        vi.advanceTimersByTime(180000);
        await flush();
        expect(api.claim).toHaveBeenCalledTimes(3);
        lights.dispose();
      } finally {
        vi.useRealTimers();
      }
    });

    it('Disconnect releases the claim', async () => {
      const { api } = fakeApi();
      const lights = new DoorbellLights(api);
      lights.setVisible(true);
      saveHue({ bridge, enabled: true, groupIds: ['81'] });
      await flush();
      clearHue();
      await flush();
      expect(api.release).toHaveBeenCalledWith(bridge, getTvId());
      lights.dispose();
    });

    it('another TV is the controller: dings and Test do nothing here; "Use this TV instead" takes over', async () => {
      const { api } = fakeApi();
      api.claim.mockResolvedValue({ status: 'other', ageS: 20 });
      const lights = new DoorbellLights(api);
      const seen: string[] = [];
      lights.onControllerChange(() => seen.push(lights.getController()));
      lights.setVisible(true);
      saveHue({ bridge, enabled: true, groupIds: ['81'] });
      await flush();
      expect(lights.getController()).toBe('other');
      expect(lights.onDoorbell()).toBe(false);
      expect(lights.test()).toBeNull();
      expect(api.breathe).not.toHaveBeenCalled();
      api.claim.mockResolvedValue({ status: 'mine' });
      await lights.takeOver();
      expect(api.claim).toHaveBeenLastCalledWith(bridge, getTvId(), true);
      expect(lights.getController()).toBe('mine');
      expect(seen).toEqual(['other', 'mine']);
      expect(lights.onDoorbell()).toBe(true);
      expect(api.breathe).toHaveBeenCalledWith(bridge, ['81'], { tvId: getTvId() });
      lights.dispose();
    });

    it('Test with the feature off claims for the run and lets go after', async () => {
      const { api, runs } = fakeApi();
      saveHue({ bridge, enabled: false, groupIds: ['81'] });
      const lights = new DoorbellLights(api);
      lights.test();
      expect(api.breathe).toHaveBeenCalledWith(bridge, ['81'], { tvId: getTvId(), claim: true });
      runs[0]({ ran: true });
      await flush();
      expect(api.release).toHaveBeenCalledWith(bridge, getTvId());
      lights.dispose();
    });
  });

  it('keeps the service warm only while the app is visible and the feature is on', () => {
    const { api, keeps } = fakeApi();
    const lights = new DoorbellLights(api);
    lights.setVisible(true);
    expect(keeps).toHaveLength(0); // off
    saveHue({ bridge, enabled: true, groupIds: ['81'] });
    expect(keeps).toHaveLength(1); // settings change is picked up
    expect(keeps[0].bridge).toEqual(bridge);
    saveHue({ bridge, enabled: true, groupIds: ['81', '200'] });
    expect(keeps).toHaveLength(1); // same bridge: the same subscription
    lights.setVisible(false);
    expect(keeps[0].stopped).toBe(true);
    lights.setVisible(true);
    expect(keeps).toHaveLength(2);
    saveHue({ bridge, enabled: false, groupIds: ['81'] });
    expect(keeps[1].stopped).toBe(true);
    saveHue({ bridge, enabled: true, groupIds: ['81'] });
    clearHue();
    expect(keeps[2].stopped).toBe(true);
    lights.dispose();
  });
});

describe('final review fixes', () => {
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  const failure = (code: string) => Object.assign(new Error('x'), { code });

  describe('I-1: the hidden TV lets go, so the TV that is open takes over', () => {
    it('hidden while another TV holds the bridge: nothing to let go of', async () => {
      const { api } = fakeApi();
      api.claim.mockResolvedValue({ status: 'other', ageS: 20 });
      const lights = new DoorbellLights(api);
      lights.setVisible(true);
      saveHue({ bridge, enabled: true, groupIds: ['81'] });
      await flush();
      expect(lights.getController()).toBe('other');
      lights.setVisible(false);
      expect(api.release).not.toHaveBeenCalled();
      lights.dispose();
    });

    it('a claim that answers "mine" only after the app was hidden is let go of then', async () => {
      const { api } = fakeApi();
      let answer!: (v: unknown) => void;
      api.claim.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
      const lights = new DoorbellLights(api);
      lights.setVisible(true);
      saveHue({ bridge, enabled: true, groupIds: ['81'] });
      lights.setVisible(false);
      expect(api.release).toHaveBeenCalledTimes(1); // not known to be another TV's: let go
      answer({ status: 'mine' });
      await flush();
      expect(api.release).toHaveBeenCalledTimes(2);
      expect(lights.getController()).toBe('unknown');
      lights.dispose();
    });

    it('hidden mid-effect: the effect runs on (the service is kept up, and lets go only once it ends)', async () => {
      const { api, runs, keeps } = fakeApi();
      saveHue({ bridge, enabled: true, groupIds: ['81'] });
      const lights = new DoorbellLights(api);
      lights.setVisible(true);
      await flush();
      expect(lights.onDoorbell()).toBe(true);
      lights.setVisible(false);
      expect(api.release).toHaveBeenCalledTimes(1);
      expect(keeps[keeps.length - 1].stopped).toBe(false);
      expect(lights.isRunning()).toBe(true);
      runs[0]({ ran: true });
      await flush();
      expect(keeps[keeps.length - 1].stopped).toBe(true);
      lights.dispose();
    });

    describe('two TVs on one bridge (the real controller.js on an in-memory bridge)', () => {
      const controller = createRequire(import.meta.url)('../../services/ringtv-hue/controller.js');
      /** A bridge with just what the claim uses: sensors and its clock (the test's clock). */
      function memoryBridge() {
        const sensors: Record<string, any> = {};
        let next = 1;
        const utc = () => new Date(Date.now()).toISOString().slice(0, 19);
        const copy = (x: unknown) => JSON.parse(JSON.stringify(x));
        const api = {
          get: async (p: string) => {
            if (p === '/config') return { UTC: utc() };
            if (p === '/sensors') return copy(sensors);
            const id = /^\/sensors\/(\d+)$/.exec(p)![1];
            return sensors[id] ? copy(sensors[id]) : [{ error: { type: 3 } }];
          },
          post: async (_p: string, body: any) => {
            const id = String(next++);
            sensors[id] = { ...body, state: { ...body.state, lastupdated: 'none' } };
            return [{ success: { id } }];
          },
          put: async (p: string, body: any) => {
            const id = /^\/sensors\/(\d+)\/state$/.exec(p)![1];
            if (!sensors[id]) return [{ error: { type: 3 } }];
            sensors[id].state = { ...body, lastupdated: utc() };
            return [{ success: {} }];
          },
          del: async (p: string) => {
            const id = /^\/sensors\/(\d+)$/.exec(p)![1];
            if (!sensors[id]) return [{ error: { type: 3 } }];
            delete sensors[id];
            return [{ success: p }];
          },
        };
        return api;
      }

      /**
       * TV A (the controller) is hidden 47 s after it claimed; TV B has the app open. Returns when B
       * became the controller, after A was hidden and after A's last heartbeat. `releaseGetsOut`
       * false: standby, A's release never reaches the bridge.
       */
      async function takeOver(releaseGetsOut: boolean) {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-10-25T20:00:00Z'));
        try {
          const br = memoryBridge();
          let aLastBeat = 0;
          const tv = (name: string) => {
            const f = fakeApi();
            f.api.claim.mockImplementation((_b: unknown, _t: string, force?: boolean) =>
              controller.claim(br, name, { force: force === true }).then((r: any) => { if (name === 'tvA') aLastBeat = Date.now(); return r; }));
            f.api.release.mockImplementation(() => (name === 'tvA' && !releaseGetsOut ? new Promise(() => {}) : controller.release(br, name)));
            return new DoorbellLights(f.api);
          };
          saveHue({ bridge, enabled: true, groupIds: ['81'] });
          const a = tv('tvA');
          const b = tv('tvB');
          a.setVisible(true);
          await vi.advanceTimersByTimeAsync(1000);
          b.setVisible(true);
          await vi.advanceTimersByTimeAsync(1000);
          expect(a.getController()).toBe('mine');
          expect(b.getController()).toBe('other');
          await vi.advanceTimersByTimeAsync(45000);
          const hiddenAt = Date.now();
          a.setVisible(false);
          let at = -1;
          let otherWhileFresh = true;
          for (let i = 0; i < 600 && at < 0; i++) {
            await vi.advanceTimersByTimeAsync(1000);
            if (b.getController() === 'mine') at = Date.now();
            else if (Date.now() - aLastBeat < controller.FRESH_S * 1000 && b.getController() !== 'other') otherWhileFresh = false;
          }
          a.dispose();
          b.dispose();
          return { afterHide: at - hiddenAt, afterBeat: at - aLastBeat, otherWhileFresh };
        } finally {
          vi.useRealTimers();
        }
      }

      it('A hidden lets go: B takes over at its next heartbeat (within a minute)', async () => {
        const r = await takeOver(true);
        expect(r.afterHide).toBeGreaterThan(0);
        expect(r.afterHide).toBeLessThanOrEqual(60000);
      });

      it('A in standby, its release never got out: B takes over once A\'s claim is FRESH_S (3 minutes) old, within one heartbeat', async () => {
        expect(controller.FRESH_S).toBe(180);
        const r = await takeOver(false);
        expect(r.otherWhileFresh).toBe(true);
        expect(r.afterBeat).toBeGreaterThanOrEqual(controller.FRESH_S * 1000);
        expect(r.afterBeat).toBeLessThanOrEqual(controller.FRESH_S * 1000 + 60000);
        expect(r.afterHide).toBeLessThanOrEqual(controller.FRESH_S * 1000 + 60000);
      });
    });
  });

  describe('M-4: a ding before this TV knows it is the controller', () => {
    it('on, its claim still on its way: the ding asks the service to claim first (never taking over)', () => {
      const { api } = fakeApi();
      api.claim.mockImplementation(() => new Promise(() => {}));
      saveHue({ bridge, enabled: true, groupIds: ['81'] });
      const lights = new DoorbellLights(api);
      lights.setVisible(true);
      expect(lights.getController()).toBe('unknown');
      expect(lights.onDoorbell()).toBe(true);
      expect(api.breathe).toHaveBeenCalledWith(bridge, ['81'], { tvId: getTvId(), claim: true });
      lights.dispose();
    });

    it('a failed claim is tried again after about 5 s, not at the next heartbeat (once; then the heartbeat)', async () => {
      vi.useFakeTimers();
      try {
        expect(CLAIM_RETRY_MS).toBe(5000);
        const { api } = fakeApi();
        api.claim.mockRejectedValueOnce(failure('UNREACHABLE')).mockRejectedValueOnce(failure('UNREACHABLE'));
        saveHue({ bridge, enabled: true, groupIds: ['81'] });
        const lights = new DoorbellLights(api);
        lights.setVisible(true);
        await flush();
        expect(api.claim).toHaveBeenCalledTimes(1);
        expect(lights.onDoorbell()).toBe(true); // meanwhile a ding claims first
        expect(api.breathe).toHaveBeenLastCalledWith(bridge, ['81'], { tvId: getTvId(), claim: true });
        await vi.advanceTimersByTimeAsync(4999);
        expect(api.claim).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(api.claim).toHaveBeenCalledTimes(2); // failed again: no third quick try
        await vi.advanceTimersByTimeAsync(50000);
        expect(api.claim).toHaveBeenCalledTimes(2);
        await vi.advanceTimersByTimeAsync(5000);
        expect(api.claim).toHaveBeenCalledTimes(3); // the heartbeat
        expect(lights.getController()).toBe('mine');
        await vi.advanceTimersByTimeAsync(30000);
        expect(api.claim).toHaveBeenCalledTimes(3);
        lights.dispose();
      } finally {
        vi.useRealTimers();
      }
    });

    it('a quick retry pending when the app is hidden is dropped', async () => {
      vi.useFakeTimers();
      try {
        const { api } = fakeApi();
        api.claim.mockRejectedValueOnce(failure('TIMEOUT'));
        saveHue({ bridge, enabled: true, groupIds: ['81'] });
        const lights = new DoorbellLights(api);
        lights.setVisible(true);
        await flush();
        lights.setVisible(false);
        await vi.advanceTimersByTimeAsync(10000);
        expect(api.claim).toHaveBeenCalledTimes(1);
        lights.dispose();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('M-3: the bridge moved, or stopped accepting this TV', () => {
    const moved = { ...bridge, ip: '192.168.1.40' };

    it('a ding the bridge did not answer at its address: found again (same id), the new address saved, and run once more there', async () => {
      const f = fakeApi();
      f.api.relocate.mockResolvedValue('192.168.1.40');
      saveHue({ bridge, enabled: true, groupIds: ['81'] });
      const lights = new DoorbellLights(f.api);
      expect(lights.onDoorbell()).toBe(true);
      f.runs[0]({ ran: false, error: 'UNREACHABLE' });
      await flush();
      expect(f.api.relocate).toHaveBeenCalledWith(bridge);
      expect(loadHue()).toMatchObject({ bridge: moved, enabled: true, groupIds: ['81'] });
      expect(f.api.breathe).toHaveBeenCalledTimes(2);
      expect(f.api.breathe.mock.calls[1][0]).toEqual(moved);
      expect(lights.isRunning()).toBe(true);
      f.runs[1]({ ran: true, lights: 2 });
      await flush();
      expect(lights.isRunning()).toBe(false);
      expect(loadLastFail()).toBeNull();
      expect(f.api.relocate).toHaveBeenCalledTimes(1);
      lights.dispose();
    });

    it('a rejection (TIMEOUT) is looked into the same way', async () => {
      const f = fakeApi();
      f.api.relocate.mockResolvedValue('192.168.1.40');
      f.api.breathe.mockImplementationOnce(() => Promise.reject(failure('TIMEOUT')));
      saveHue({ bridge, enabled: true, groupIds: ['81'] });
      const lights = new DoorbellLights(f.api);
      lights.onDoorbell();
      await flush();
      expect(f.api.breathe).toHaveBeenCalledTimes(2);
      expect(f.api.breathe.mock.calls[1][0]).toEqual(moved);
      lights.dispose();
    });

    it('not found elsewhere: no second run, and Settings is told the lights did not respond; a later run that reaches the bridge clears it', async () => {
      const f = fakeApi();
      saveHue({ bridge, enabled: true, groupIds: ['81'] });
      const lights = new DoorbellLights(f.api);
      lights.onDoorbell();
      f.runs[0]({ ran: false, error: 'UNREACHABLE' });
      await flush();
      expect(f.api.relocate).toHaveBeenCalledTimes(1);
      expect(f.api.breathe).toHaveBeenCalledTimes(1);
      expect(loadHue().bridge).toEqual(bridge);
      expect(loadLastFail()).toBe('UNREACHABLE');
      expect(lights.isRunning()).toBe(false);
      // Found at the address it already has: no second run either.
      f.api.relocate.mockResolvedValueOnce(bridge.ip);
      lights.onDoorbell();
      f.runs[1]({ ran: false, error: 'UNREACHABLE' });
      await flush();
      expect(f.api.breathe).toHaveBeenCalledTimes(2);
      // An ignored answer says nothing about it; a run that reached the bridge does.
      lights.onDoorbell();
      f.runs[2]({ ignored: true, reason: 'busy' });
      await flush();
      expect(loadLastFail()).toBe('UNREACHABLE');
      lights.onDoorbell();
      f.runs[3]({ ran: false, lights: 0 });
      await flush();
      expect(loadLastFail()).toBeNull();
      lights.dispose();
    });

    it('the key no longer accepted (UNAUTHORISED): not looked for elsewhere, and kept for Settings', async () => {
      const f = fakeApi();
      saveHue({ bridge, enabled: true, groupIds: ['81'] });
      const lights = new DoorbellLights(f.api);
      lights.onDoorbell();
      f.runs[0]({ ran: false, error: 'UNAUTHORISED' });
      await flush();
      expect(f.api.relocate).not.toHaveBeenCalled();
      expect(loadLastFail()).toBe('UNAUTHORISED');
      expect(RECONNECT_CODES).toEqual(expect.arrayContaining(['UNAUTHORISED', 'PIN_MISMATCH']));
      // A rejection is kept too.
      f.api.breathe.mockImplementationOnce(() => Promise.reject(failure('PIN_MISMATCH')));
      lights.onDoorbell();
      await flush();
      expect(loadLastFail()).toBe('PIN_MISMATCH');
      lights.dispose();
    });

    it('a Test that fails is not a doorbell failure (Test says so itself); one that runs clears an old one', async () => {
      const f = fakeApi();
      saveHue({ bridge, enabled: false, groupIds: ['81'] });
      const lights = new DoorbellLights(f.api);
      lights.test();
      f.runs[0]({ ran: false, error: 'UNREACHABLE' });
      await flush();
      expect(loadLastFail()).toBeNull();
      saveLastFail('UNREACHABLE');
      lights.test();
      f.runs[1]({ ran: true, lights: 2 });
      await flush();
      expect(loadLastFail()).toBeNull();
      lights.dispose();
    });

    it('disconnected (or connected to another bridge) while it looked: nothing saved, no second run', async () => {
      const f = fakeApi();
      let found!: (ip: string) => void;
      f.api.relocate.mockImplementation(() => new Promise((r) => { found = r; }));
      saveHue({ bridge, enabled: true, groupIds: ['81'] });
      const lights = new DoorbellLights(f.api);
      lights.onDoorbell();
      f.runs[0]({ ran: false, error: 'UNREACHABLE' });
      await flush();
      clearHue();
      found('192.168.1.40');
      await flush();
      expect(loadHue().bridge).toBeNull();
      expect(f.api.breathe).toHaveBeenCalledTimes(1);
      saveHue({ bridge: { ...bridge, fingerprint: 'cd'.repeat(32) }, enabled: true, groupIds: ['81'] });
      f.api.relocate.mockResolvedValueOnce('192.168.1.40');
      expect(await lights.relocate(bridge)).toBeNull(); // another certificate stored now: not that bridge
      expect(loadHue().bridge!.ip).toBe(bridge.ip);
      lights.dispose();
    });

    it('Disconnect forgets the last failure', () => {
      saveHue({ bridge, enabled: true, groupIds: ['81'] });
      saveLastFail('UNREACHABLE');
      clearHue();
      expect(loadLastFail()).toBeNull();
      expect(localStorage.getItem(HUE_FAIL_KEY)).toBeNull();
    });
  });

  it('M-2: a run starting and ending is announced (Settings follows it)', async () => {
    const f = fakeApi();
    saveHue({ bridge, enabled: true, groupIds: ['81'] });
    const lights = new DoorbellLights(f.api);
    const seen: boolean[] = [];
    const off = lights.onRunChange(() => seen.push(lights.isRunning()));
    lights.onDoorbell();
    expect(seen).toEqual([true]);
    f.runs[0]({ ran: true });
    await flush();
    expect(seen).toEqual([true, false]);
    off();
    lights.onDoorbell();
    expect(seen).toEqual([true, false]);
    lights.dispose();
  });
});
