import { describe, it, expect, vi } from 'vitest';
import { sanitizeSdp, createRecvOnlyPeer, connectionState, readVideoStats } from '../../src/live/sdp';
import { makeFakePeerCtor } from '../fakes/fakePeer';

describe('sanitizeSdp', () => {
  it('removes extmap-allow-mixed lines and keeps the rest byte-for-byte', () => {
    const sdp = 'v=0\r\na=extmap-allow-mixed\r\nm=video 9\r\na=rtcp-mux\r\n';
    expect(sanitizeSdp(sdp)).toBe('v=0\r\nm=video 9\r\na=rtcp-mux\r\n');
  });
  it('handles LF endings and a final line without terminator', () => {
    expect(sanitizeSdp('a=extmap-allow-mixed\nx\na=extmap-allow-mixed')).toBe('x\n');
  });
  it('is a no-op without the line', () => {
    const s = 'v=0\r\nm=audio\r\n';
    expect(sanitizeSdp(s)).toBe(s);
  });
});

describe('createRecvOnlyPeer', () => {
  it('uses addTransceiver when present', async () => {
    const { pc, createOffer } = createRecvOnlyPeer(makeFakePeerCtor({ transceivers: true }) as any);
    const fake = pc as any;
    expect(fake.config.sdpSemantics).toBe('unified-plan');
    expect(fake.config.iceServers[0].urls).toBe('stun:stun.l.google.com:19302');
    expect(await createOffer()).toBe('v=0\r\nm=video\r\n');
    expect(fake.transceivers).toEqual([
      { kind: 'video', init: { direction: 'recvonly' } },
      { kind: 'audio', init: { direction: 'recvonly' } },
    ]);
    expect(fake.offerOptions).toBeUndefined();
  });
  it('falls back to offerToReceive options without addTransceiver', async () => {
    const { pc, createOffer } = createRecvOnlyPeer(makeFakePeerCtor({ transceivers: false }) as any);
    await createOffer();
    expect((pc as any).offerOptions).toEqual({ offerToReceiveVideo: true, offerToReceiveAudio: true });
  });
  it('waits for ICE gathering to complete', async () => {
    const { pc, createOffer } = createRecvOnlyPeer(makeFakePeerCtor({ gathered: false }) as any);
    let done = false;
    const p = createOffer().then((s) => {
      done = true;
      return s;
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(done).toBe(false);
    (pc as any).finishGathering();
    expect(await p).toBe('v=0\r\nm=video\r\n');
  });
  it('gives up waiting after 2000 ms', async () => {
    vi.useFakeTimers();
    try {
      const { createOffer } = createRecvOnlyPeer(makeFakePeerCtor({ gathered: false }) as any);
      const p = createOffer();
      await vi.advanceTimersByTimeAsync(2000);
      expect(await p).toBe('v=0\r\nm=video\r\n');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('connectionState', () => {
  const st = (o: any) => connectionState(new (makeFakePeerCtor(o))({}) as any);
  it('maps connectionState', () => {
    expect(st({ connectionState: 'connected' })).toBe('connected');
    expect(st({ connectionState: 'new' })).toBe('connecting');
    expect(st({ connectionState: 'connecting' })).toBe('connecting');
    expect(st({ connectionState: 'disconnected' })).toBe('disconnected');
    expect(st({ connectionState: 'failed' })).toBe('failed');
    expect(st({ connectionState: 'closed' })).toBe('closed');
  });
  it('falls back to iceConnectionState', () => {
    expect(st({ iceConnectionState: 'completed' })).toBe('connected');
    expect(st({ iceConnectionState: 'connected' })).toBe('connected');
    expect(st({ iceConnectionState: 'checking' })).toBe('connecting');
    expect(st({ iceConnectionState: 'disconnected' })).toBe('disconnected');
    expect(st({ iceConnectionState: 'failed' })).toBe('failed');
    expect(st({ iceConnectionState: 'closed' })).toBe('closed');
  });
});

describe('readVideoStats', () => {
  const peer = (stats: any[]) => new (makeFakePeerCtor({ stats }))({}) as any;
  it('reads modern inbound-rtp', async () => {
    const r = await readVideoStats(
      peer([
        { type: 'inbound-rtp', kind: 'audio', bytesReceived: 5 },
        { type: 'inbound-rtp', kind: 'video', framesDecoded: 30, frameWidth: 1280, frameHeight: 720, bytesReceived: 1000 },
      ]),
    );
    expect(r).toEqual({ framesDecoded: 30, width: 1280, height: 720, bytesReceived: 1000 });
  });
  it('reads the Chromium 68 shape: counters from track stats', async () => {
    const r = await readVideoStats(
      peer([
        { type: 'inbound-rtp', mediaType: 'audio', bytesReceived: 5 },
        { type: 'inbound-rtp', mediaType: 'video', bytesReceived: 2000 },
        { type: 'track', kind: 'audio', remoteSource: true, framesDecoded: 99 },
        { type: 'track', kind: 'video', remoteSource: true, framesDecoded: 12, frameWidth: 640, frameHeight: 360 },
      ]),
    );
    expect(r).toEqual({ framesDecoded: 12, width: 640, height: 360, bytesReceived: 2000 });
  });
  it('reads decoderImplementation where the browser reports it (webOS 22+), and leaves it out otherwise', async () => {
    const r = await readVideoStats(
      peer([{ type: 'inbound-rtp', kind: 'video', framesDecoded: 3, decoderImplementation: 'RTCVideoDecoderWebOS', bytesReceived: 9 }]),
    );
    expect(r!.decoder).toBe('RTCVideoDecoderWebOS');
    const old = await readVideoStats(peer([{ type: 'inbound-rtp', kind: 'video', framesDecoded: 3, bytesReceived: 9 }]));
    expect(old!.decoder).toBeUndefined();
  });
  it('returns null without video inbound-rtp', async () => {
    expect(await readVideoStats(peer([]))).toBeNull();
    expect(await readVideoStats(peer([{ type: 'inbound-rtp', kind: 'audio' }]))).toBeNull();
  });
});
