/** WebRTC shims so one code path runs on Chromium 68 (webOS 5) and newer. */

export type PeerCtor = new (config?: RTCConfiguration) => RTCPeerConnection;

const EXTMAP_MIXED = 'a=extmap-allow-mixed';

/** Chromium 68 cannot parse a=extmap-allow-mixed; drop those lines, leave everything else intact. */
export function sanitizeSdp(sdp: string): string {
  // Split keeping each line's own terminator so untouched lines stay byte-for-byte.
  const parts = sdp.match(/[^\n]*\n|[^\n]+/g) || [];
  return parts.filter((l) => l.replace(/\r?\n$/, '') !== EXTMAP_MIXED).join('');
}

export function createRecvOnlyPeer(PeerImpl?: PeerCtor): { pc: RTCPeerConnection; createOffer(): Promise<string> } {
  const Impl = PeerImpl || ((window as any).RTCPeerConnection as PeerCtor);
  const pc = new Impl({
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    sdpSemantics: 'unified-plan',
  } as any);
  return { pc, createOffer: () => createRecvOnlyOffer(pc) };
}

/**
 * Adds recvonly video then audio to `pc` (offerToReceive* on peers without addTransceiver), sets
 * the offer as the local description and waits up to 2 s for ICE gathering. Returns the local SDP.
 */
export async function createRecvOnlyOffer(pc: RTCPeerConnection): Promise<string> {
  let offerOpts: any;
  if (typeof (pc as any).addTransceiver === 'function') {
    pc.addTransceiver('video', { direction: 'recvonly' });
    pc.addTransceiver('audio', { direction: 'recvonly' });
  } else {
    offerOpts = { offerToReceiveVideo: true, offerToReceiveAudio: true };
  }
  await pc.setLocalDescription(await pc.createOffer(offerOpts));
  if (pc.iceGatheringState !== 'complete') {
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        pc.removeEventListener('icegatheringstatechange', onChange);
        resolve();
      };
      const onChange = () => {
        if (pc.iceGatheringState === 'complete') finish();
      };
      const timer = setTimeout(finish, 2000);
      pc.addEventListener('icegatheringstatechange', onChange);
    });
  }
  return pc.localDescription!.sdp;
}

export type PeerState = 'connecting' | 'connected' | 'disconnected' | 'failed' | 'closed';

/** `disconnected` is reported as-is; the caller applies its own grace period before treating it as lost. `completed` counts as `connected`. */
export function connectionState(pc: RTCPeerConnection): PeerState {
  const s = (pc as any).connectionState || pc.iceConnectionState;
  switch (s) {
    case 'connected':
    case 'completed':
      return 'connected';
    case 'disconnected':
      return 'disconnected';
    case 'failed':
      return 'failed';
    case 'closed':
      return 'closed';
    default:
      return 'connecting';
  }
}

export interface VideoStats {
  framesDecoded: number;
  width: number;
  height: number;
  bytesReceived: number;
  /** inbound-rtp decoderImplementation (Chromium 87+, e.g. "RTCVideoDecoderWebOS"); absent on Chromium 68. */
  decoder?: string;
}

export async function readVideoStats(pc: RTCPeerConnection): Promise<VideoStats | null> {
  const report = await pc.getStats();
  let rtp: any = null;
  let track: any = null;
  report.forEach((r: any) => {
    if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) rtp = r;
    if (r.type === 'track' && r.kind === 'video' && r.remoteSource) track = r;
  });
  if (!rtp) return null;
  // Chromium 68 keeps the frame counters on 'track'; newer builds put them on inbound-rtp.
  const f = rtp.framesDecoded !== undefined ? rtp : track || {};
  return {
    framesDecoded: f.framesDecoded || 0,
    width: f.frameWidth || 0,
    height: f.frameHeight || 0,
    bytesReceived: rtp.bytesReceived || 0,
    decoder: typeof rtp.decoderImplementation === 'string' && rtp.decoderImplementation ? rtp.decoderImplementation : undefined,
  };
}
