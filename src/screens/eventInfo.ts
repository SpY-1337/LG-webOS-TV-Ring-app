import type { RingEvent } from '../ring/types';

/** Before Ring's own description of an event, in History and the Player: the words are Ring's, not ours. */
export const AI_LABEL = 'Ring AI';

/** Most events kept; the oldest remembered go first. */
const MAX_KNOWN = 500;

/** Events History has loaded, so the Player can show their camera and label without another request. */
let known = new Map<string, RingEvent>();

/** Newest-first lists are added from the end, so the newest stay when the cap is reached. */
export function rememberEvents(events: RingEvent[]): void {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    known.delete(e.id);
    known.set(e.id, e);
  }
  while (known.size > MAX_KNOWN) known.delete(known.keys().next().value as string);
}

/** On logout: Ring's text belongs to the account that was signed in. */
export function forgetEvents(): void {
  known = new Map();
}

export function findEvent(id: string): RingEvent | null {
  return known.get(id) || null;
}
