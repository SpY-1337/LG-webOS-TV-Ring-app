import type { RingClient } from './client';

/** How long a camera sounds its siren by itself after siren_on. */
export const SIREN_SECONDS = 30;

/** Sounds (`on`) or silences a camera's siren. The camera stops it by itself after about 30 s. */
export async function setSiren(client: Pick<RingClient, 'request'>, cameraId: number, on: boolean): Promise<void> {
  await client.request('https://api.ring.com/clients_api/doorbots/' + cameraId + (on ? '/siren_on' : '/siren_off'), { method: 'PUT' });
}
