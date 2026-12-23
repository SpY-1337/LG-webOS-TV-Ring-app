import { getJSON, setJSON } from '../platform/storage';

export const TERMS_VERSION = '1.1';
const KEY = 'ring.terms';

/** True only when the stored acceptance is for the current Terms version. */
export function hasAccepted(): boolean {
  const v = getJSON<{ version?: unknown }>(KEY);
  return !!v && typeof v === 'object' && v.version === TERMS_VERSION;
}

export function accept(now: Date = new Date()): void {
  setJSON(KEY, { version: TERMS_VERSION, acceptedAt: now.toISOString() });
}
