import type { RingClient } from './client';

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Ring's volume scale: 0 to 11 (it answers 400 to 12). */
export const VOLUME_MAX = 11;

/** The camera volumes Ring reports; a key is missing when Ring does not report it. */
export interface Volumes { doorbell?: number; voice?: number; mic?: number }

const VOLUME_KEYS: { [K in keyof Volumes]-?: string } = { doorbell: 'doorbell_volume', voice: 'voice_volume', mic: 'mic_volume' };

const settingsUrl = (id: number): string => 'https://api.ring.com/devices/v1/devices/' + id + '/settings';
const doorbotUrl = (id: number): string => 'https://api.ring.com/clients_api/doorbots/' + id;

/** Only the numeric entries of a settings reply's `volume_settings`. */
function volumesOf(reply: any): Volumes {
  const section = reply && reply.volume_settings;
  const out: Volumes = {};
  if (!section || typeof section !== 'object') return out;
  (Object.keys(VOLUME_KEYS) as Array<keyof Volumes>).forEach((k) => {
    const v = section[VOLUME_KEYS[k]];
    if (typeof v === 'number' && isFinite(v)) out[k] = v;
  });
  return out;
}

export async function getVolumes(client: Pick<RingClient, 'request'>, id: number): Promise<Volumes> {
  return volumesOf(await client.request<any>(settingsUrl(id)));
}

/** Sets one volume and returns the volumes Ring now reports. Refuses a value outside 0..11 without sending. */
export async function setVolume(client: Pick<RingClient, 'request'>, id: number, key: keyof Volumes, value: number): Promise<Volumes> {
  if (!(value >= 0 && value <= VOLUME_MAX) || Math.floor(value) !== value) throw new Error('Volume must be a whole number from 0 to ' + VOLUME_MAX);
  const reply = await client.request<any>(settingsUrl(id), { method: 'PATCH', json: { volume_settings: { [VOLUME_KEYS[key]]: value } } });
  return volumesOf(reply);
}

/** Turns Ring's motion alerts (to the owner's phones) on or off for a camera. */
export async function setMotionAlerts(client: Pick<RingClient, 'request'>, id: number, on: boolean): Promise<void> {
  await client.request(doorbotUrl(id) + (on ? '/motions_subscribe' : '/motions_unsubscribe'), { method: 'POST' });
}

/** Snoozes motion alerts; returns the minutes Ring says remain. */
export async function snoozeMotion(client: Pick<RingClient, 'request'>, id: number, minutes: 30 | 60 | 120 | 240): Promise<number> {
  const reply = await client.request<any>(doorbotUrl(id) + '/motion_snooze?time=' + minutes, { method: 'POST' });
  return reply && typeof reply.time_remaining === 'number' ? reply.time_remaining : 0;
}

export async function clearSnooze(client: Pick<RingClient, 'request'>, id: number): Promise<void> {
  await client.request(doorbotUrl(id) + '/motion_snooze/clear', { method: 'POST' });
}

/** Turns the camera's own light (spotlight / floodlight) on or off. */
export async function setLight(client: Pick<RingClient, 'request'>, id: number, on: boolean): Promise<void> {
  await client.request(doorbotUrl(id) + (on ? '/floodlight_light_on' : '/floodlight_light_off'), { method: 'PUT' });
}
