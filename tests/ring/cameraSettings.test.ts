import { VOLUME_MAX, clearSnooze, getVolumes, setLight, setMotionAlerts, setVolume, snoozeMotion } from '../../src/ring/cameraSettings';
import { RingHttpError } from '../../src/ring/types';

const BASE = 'https://api.ring.com/clients_api/doorbots/42';
const SETTINGS = 'https://api.ring.com/devices/v1/devices/42/settings';

function fake(reply: unknown = {}) {
  return { request: vi.fn(async (_url: string, _init?: unknown) => reply) };
}

describe('getVolumes', () => {
  it('GETs the settings and keeps only numeric volumes', async () => {
    const c = fake({ volume_settings: { doorbell_volume: 8, mic_volume: 11, voice_volume: 'x', other: 3 }, motion_settings: {} });
    expect(await getVolumes(c as any, 42)).toEqual({ doorbell: 8, mic: 11 });
    expect(c.request).toHaveBeenCalledWith(SETTINGS);
  });

  it('is empty when Ring sends no volume_settings', async () => {
    expect(await getVolumes(fake({}) as any, 42)).toEqual({});
    expect(await getVolumes(fake(null) as any, 42)).toEqual({});
  });

  it('propagates errors', async () => {
    const c = { request: vi.fn(async () => { throw new RingHttpError(500, 'x'); }) };
    await expect(getVolumes(c as any, 42)).rejects.toBeInstanceOf(RingHttpError);
  });
});

describe('setVolume', () => {
  it('PATCHes the one key and returns the reply volumes', async () => {
    const c = fake({ volume_settings: { doorbell_volume: 8, mic_volume: 11, voice_volume: 5 }, other: {} });
    expect(await setVolume(c as any, 42, 'voice', 5)).toEqual({ doorbell: 8, mic: 11, voice: 5 });
    expect(c.request).toHaveBeenCalledWith(SETTINGS, { method: 'PATCH', json: { volume_settings: { voice_volume: 5 } } });
  });

  it('maps each key to its Ring name', async () => {
    const c = fake({});
    await setVolume(c as any, 42, 'doorbell', 1);
    await setVolume(c as any, 42, 'mic', 2);
    expect((c.request.mock.calls[0][1] as any).json).toEqual({ volume_settings: { doorbell_volume: 1 } });
    expect((c.request.mock.calls[1][1] as any).json).toEqual({ volume_settings: { mic_volume: 2 } });
  });

  it('accepts 0 and 11', async () => {
    const c = fake({});
    await setVolume(c as any, 42, 'voice', 0);
    await setVolume(c as any, 42, 'voice', VOLUME_MAX);
    expect(c.request).toHaveBeenCalledTimes(2);
  });

  it('refuses out-of-range and non-integer values without sending', async () => {
    const c = fake({});
    await expect(setVolume(c as any, 42, 'voice', 12)).rejects.toThrow();
    await expect(setVolume(c as any, 42, 'voice', -1)).rejects.toThrow();
    await expect(setVolume(c as any, 42, 'voice', NaN)).rejects.toThrow();
    expect(c.request).not.toHaveBeenCalled();
  });

  it('propagates errors', async () => {
    const c = { request: vi.fn(async () => { throw new RingHttpError(400, 'x'); }) };
    await expect(setVolume(c as any, 42, 'voice', 3)).rejects.toBeInstanceOf(RingHttpError);
  });
});

describe('motion alerts, snooze and light', () => {
  it('POSTs motions_subscribe / motions_unsubscribe', async () => {
    const c = fake();
    await setMotionAlerts(c as any, 42, true);
    await setMotionAlerts(c as any, 42, false);
    expect(c.request).toHaveBeenNthCalledWith(1, BASE + '/motions_subscribe', { method: 'POST' });
    expect(c.request).toHaveBeenNthCalledWith(2, BASE + '/motions_unsubscribe', { method: 'POST' });
  });

  it('POSTs motion_snooze with the minutes and returns time_remaining', async () => {
    const c = fake({ time_remaining: 30 });
    expect(await snoozeMotion(c as any, 42, 30)).toBe(30);
    expect(c.request).toHaveBeenCalledWith(BASE + '/motion_snooze?time=30', { method: 'POST' });
    await snoozeMotion(c as any, 42, 240);
    expect(c.request).toHaveBeenLastCalledWith(BASE + '/motion_snooze?time=240', { method: 'POST' });
  });

  it('POSTs motion_snooze/clear', async () => {
    const c = fake();
    await clearSnooze(c as any, 42);
    expect(c.request).toHaveBeenCalledWith(BASE + '/motion_snooze/clear', { method: 'POST' });
  });

  it('PUTs floodlight_light_on / floodlight_light_off', async () => {
    const c = fake();
    await setLight(c as any, 42, true);
    await setLight(c as any, 42, false);
    expect(c.request).toHaveBeenNthCalledWith(1, BASE + '/floodlight_light_on', { method: 'PUT' });
    expect(c.request).toHaveBeenNthCalledWith(2, BASE + '/floodlight_light_off', { method: 'PUT' });
  });

  it('propagates errors', async () => {
    const c = { request: vi.fn(async () => { throw new RingHttpError(500, 'x'); }) };
    await expect(setMotionAlerts(c as any, 1, true)).rejects.toBeInstanceOf(RingHttpError);
    await expect(snoozeMotion(c as any, 1, 30)).rejects.toBeInstanceOf(RingHttpError);
    await expect(clearSnooze(c as any, 1)).rejects.toBeInstanceOf(RingHttpError);
    await expect(setLight(c as any, 1, true)).rejects.toBeInstanceOf(RingHttpError);
  });
});
