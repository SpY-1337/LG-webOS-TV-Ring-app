// @vitest-environment jsdom
// Task 29 fix 1: the doorbell bar hands its running thumbnail session to the full view.
import { afterEach, beforeEach, vi } from 'vitest';
import { HANDOFF_MS, canHandOff, cancelOffer, claimSession, offerSession } from '../../src/live/handoff';

let hidden = false;
Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });

const session = (over: { isRunning?: boolean; state?: string } = {}) => ({ isRunning: true, state: 'live', stop: vi.fn(async () => {}), ...over });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { cancelOffer(); hidden = false; vi.useRealTimers(); });

describe('session handoff', () => {
  it('the same camera claims the running session (and its <video>) once; nothing is stopped', () => {
    const s = session();
    const video = document.createElement('video');
    offerSession(7, s, video);
    const got = claimSession(7)!;
    expect(got.session).toBe(s);
    expect(got.video).toBe(video);
    expect(claimSession(7)).toBeNull();
    vi.advanceTimersByTime(HANDOFF_MS * 2);
    expect(s.stop).not.toHaveBeenCalled();
  });

  it('another camera does not get it', () => {
    const s = session();
    offerSession(7, s);
    expect(claimSession(8)).toBeNull();
    expect(claimSession(7)!.session).toBe(s);
    expect(claimSession(7)).toBeNull();
  });

  it('unclaimed, it is stopped after HANDOFF_MS (2 s), and its <video> lets go of the stream', () => {
    expect(HANDOFF_MS).toBe(2000);
    const s = session();
    const video = document.createElement('video');
    const stream = {} as MediaStream;
    video.srcObject = stream;
    offerSession(7, s, video);
    vi.advanceTimersByTime(HANDOFF_MS - 1);
    expect(s.stop).not.toHaveBeenCalled();
    expect(video.srcObject).toBe(stream);
    vi.advanceTimersByTime(1);
    expect(s.stop).toHaveBeenCalledTimes(1);
    expect(video.srcObject).toBeNull();
    expect(claimSession(7)).toBeNull();
  });

  it('a session that stopped running meanwhile is not handed over, and is stopped', () => {
    const s = session();
    offerSession(7, s);
    s.isRunning = false;
    expect(claimSession(7)).toBeNull();
    expect(s.stop).toHaveBeenCalledTimes(1);
  });

  it('a new offer stops the one still waiting; cancelOffer stops it too', () => {
    const a = session();
    const b = session();
    offerSession(7, a);
    offerSession(8, b);
    expect(a.stop).toHaveBeenCalledTimes(1);
    cancelOffer();
    expect(b.stop).toHaveBeenCalledTimes(1);
    expect(claimSession(8)).toBeNull();
  });

  it('the app going to the background stops a waiting session at once', () => {
    const s = session();
    offerSession(7, s);
    hidden = true;
    document.dispatchEvent(new Event('visibilitychange'));
    expect(s.stop).toHaveBeenCalledTimes(1);
    expect(claimSession(7)).toBeNull();
  });

  it('canHandOff: running and not given up only', () => {
    expect(canHandOff(session())).toBe(true);
    expect(canHandOff(session({ state: 'connecting' }))).toBe(true);
    expect(canHandOff(session({ isRunning: false }))).toBe(false);
    expect(canHandOff(session({ state: 'unavailable' }))).toBe(false);
    expect(canHandOff({ stop: async () => {} })).toBe(false);
    expect(canHandOff(null)).toBe(false);
  });
});
