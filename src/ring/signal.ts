import type { RingClient } from './client';
import type { Camera } from './types';

export type SignalLevel = 'strong' | 'medium' | 'poor';

/** RSSI (dBm) decides when known; otherwise Ring's own category. */
export function signalLevel(rssi: number | null | undefined, category?: string | null): SignalLevel | null {
  if (typeof rssi === 'number' && isFinite(rssi)) {
    if (rssi >= -60) return 'strong';
    if (rssi >= -70) return 'medium';
    return 'poor';
  }
  if (category === 'very_good' || category === 'good') return 'strong';
  if (category === 'poor') return 'medium';
  if (category === 'very_poor') return 'poor';
  return null;
}

const HEALTH_URL = (id: number) => 'https://api.ring.com/clients_api/doorbots/' + id + '/health';

/** Latest Wi-Fi strength of one camera. Rejects (e.g. RateLimitedError) like any Ring request. */
export async function fetchCameraSignal(client: Pick<RingClient, 'request'>, cameraId: number): Promise<Camera['signal']> {
  const res = await client.request<{ device_health?: { latest_signal_strength?: unknown; latest_signal_category?: unknown } }>(HEALTH_URL(cameraId));
  const h = (res && res.device_health) || {};
  const rssi = typeof h.latest_signal_strength === 'number' ? h.latest_signal_strength : null;
  const category = typeof h.latest_signal_category === 'string' ? h.latest_signal_category : null;
  return { rssi, level: signalLevel(rssi, category) };
}
