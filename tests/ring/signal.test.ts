import { fetchCameraSignal, signalLevel } from '../../src/ring/signal';

describe('signalLevel', () => {
  it('uses RSSI thresholds first', () => {
    expect(signalLevel(-60, 'poor')).toBe('strong');
    expect(signalLevel(-61, 'good')).toBe('medium');
    expect(signalLevel(-62, 'good')).toBe('medium');
    expect(signalLevel(-70)).toBe('medium');
    expect(signalLevel(-71, 'very_good')).toBe('poor');
    expect(signalLevel(-30)).toBe('strong');
  });
  it('falls back to the category when there is no RSSI', () => {
    for (const none of [null, undefined]) {
      expect(signalLevel(none, 'very_good')).toBe('strong');
      expect(signalLevel(none, 'good')).toBe('strong');
      expect(signalLevel(none, 'poor')).toBe('medium');
      expect(signalLevel(none, 'very_poor')).toBe('poor');
      expect(signalLevel(none, 'unknown')).toBeNull();
      expect(signalLevel(none, null)).toBeNull();
      expect(signalLevel(none)).toBeNull();
    }
  });
});

describe('fetchCameraSignal', () => {
  it('reads device_health', async () => {
    const request = vi.fn(async () => ({ device_health: { latest_signal_strength: -65, latest_signal_category: 'good' } }));
    expect(await fetchCameraSignal({ request } as any, 12)).toEqual({ rssi: -65, level: 'medium' });
    expect(request).toHaveBeenCalledWith('https://api.ring.com/clients_api/doorbots/12/health');
  });
  it('gives null level when nothing is reported', async () => {
    const request = vi.fn(async () => ({ device_health: {} }));
    expect(await fetchCameraSignal({ request } as any, 1)).toEqual({ rssi: null, level: null });
  });
});
