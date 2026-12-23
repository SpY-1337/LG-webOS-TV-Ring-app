import { rememberEvents, findEvent, forgetEvents } from '../../src/screens/eventInfo';
import type { RingEvent } from '../../src/ring/types';

const mk = (id: string): RingEvent => ({ id, cameraId: 1, cameraName: 'a', kind: 'motion', person: false, createdAt: new Date(2026, 9, 23), hasRecording: true });

describe('eventInfo store', () => {
  afterEach(() => forgetEvents());

  it('forgetEvents empties it', () => {
    rememberEvents([mk('a')]);
    expect(findEvent('a')).not.toBeNull();
    forgetEvents();
    expect(findEvent('a')).toBeNull();
  });

  it('keeps a bounded number, newest first lists keep their head, and a later single event still opens', () => {
    const list = Array.from({ length: 700 }, (_, i) => mk('e' + i)); // newest first
    rememberEvents(list);
    expect(findEvent('e0')).not.toBeNull();
    expect(findEvent('e499')).not.toBeNull();
    expect(findEvent('e699')).toBeNull();
    rememberEvents([mk('opened')]);
    expect(findEvent('opened')).not.toBeNull();
    expect(findEvent('e0')).not.toBeNull();
  });
});
