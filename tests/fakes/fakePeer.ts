/** A fake RTCPeerConnection constructor, with or without the modern API surface. */

export interface FakePeerOptions {
  /** Expose addTransceiver (Chromium 87+). Default true. */
  transceivers?: boolean;
  /** Start with ICE gathering already complete. Default true. */
  gathered?: boolean;
  connectionState?: string;
  iceConnectionState?: string;
  /** Stats reports, as the objects getStats() would yield. */
  stats?: any[];
}

export interface FakeTrack {
  kind: string;
  enabled: boolean;
}

/** Just enough of a MediaStream for code that reads its tracks. */
export class FakeStream {
  tracks: FakeTrack[] = [];
  getTracks() {
    return this.tracks.slice();
  }
  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === 'audio');
  }
  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === 'video');
  }
  addTrack(t: FakeTrack) {
    this.tracks.push(t);
  }
}

export class FakePeerBase {
  config: any;
  transceivers: Array<{ kind: string; init: any }> = [];
  offerOptions: any = undefined;
  iceGatheringState = 'complete';
  connectionState: string | undefined;
  iceConnectionState: string | undefined;
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  stats: any[] = [];
  closed = false;
  ontrack: ((e: any) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  oniceconnectionstatechange: (() => void) | null = null;
  /** The remote stream every emitted track joins. */
  remoteStream = new FakeStream();
  /** When true, every getStats() call advances framesDecoded by 30 (a healthy stream). */
  autoFrames = false;
  private frames = 0;
  private listeners: Array<() => void> = [];

  constructor(config: any) {
    this.config = config;
  }
  async createOffer(opts?: any) {
    this.offerOptions = opts;
    return { type: 'offer', sdp: 'v=0\r\nm=video\r\n' };
  }
  async setLocalDescription(d: { type: string; sdp: string }) {
    this.localDescription = d;
  }
  async setRemoteDescription(d: { type: string; sdp: string }) {
    this.remoteDescription = d;
  }
  close() {
    if (this.statsInFlight > 0) this.closedDuringStats++;
    if (this.dispatching) this.closedInEvent++;
    this.closed = true;
  }
  /** True while one of this peer's own event handlers runs (setState / emitTrack). */
  dispatching = false;
  /** close() calls made from inside this peer's own event dispatch. */
  closedInEvent = 0;
  addEventListener(_type: string, fn: () => void) {
    this.listeners.push(fn);
  }
  removeEventListener(_type: string, fn: () => void) {
    this.listeners = this.listeners.filter((l) => l !== fn);
  }
  get listenerCount() {
    return this.listeners.length;
  }
  /** Test helper: finish gathering and notify listeners. */
  finishGathering() {
    this.iceGatheringState = 'complete';
    this.listeners.forEach((l) => l());
  }
  /** Test helper: move both connection states to `s` and fire the state-change handlers. */
  setState(s: string) {
    this.connectionState = s;
    this.iceConnectionState = s;
    this.dispatching = true;
    try {
      if (this.onconnectionstatechange) this.onconnectionstatechange();
      if (this.oniceconnectionstatechange) this.oniceconnectionstatechange();
    } finally {
      this.dispatching = false;
    }
  }
  /** Test helper: deliver a remote track through ontrack. */
  emitTrack(kind: 'audio' | 'video'): FakeTrack {
    const track: FakeTrack = { kind, enabled: true };
    this.remoteStream.addTrack(track);
    if (this.ontrack) this.ontrack({ track, streams: [this.remoteStream] });
    return track;
  }
  /** Test helper: make getStats() report this many decoded video frames. */
  setFrames(n: number) {
    this.frames = n;
    this.stats = [
      { type: 'inbound-rtp', kind: 'video', framesDecoded: n, frameWidth: 1920, frameHeight: 1080, bytesReceived: n * 1000 },
    ];
  }
  /** When true, getStats() stays pending until releaseStats() (a slow stats request on the TV). */
  holdStats = false;
  /** getStats() calls not yet settled. */
  statsInFlight = 0;
  /** close() calls made while a getStats() was still pending (Chromium 68 hangs on these). */
  closedDuringStats = 0;
  private held: Array<{ resolve: () => void; reject: (e: unknown) => void }> = [];
  async getStats() {
    this.statsInFlight++;
    try {
      if (this.holdStats) await new Promise<void>((resolve, reject) => this.held.push({ resolve, reject }));
    } finally {
      this.statsInFlight--;
    }
    if (this.autoFrames) this.setFrames(this.frames + 30);
    const reports = this.stats;
    return { forEach: (cb: (r: any) => void) => reports.forEach(cb) } as any;
  }
  /** Test helper: settle every held getStats() (rejecting them when `error` is given). */
  releaseStats(error?: unknown) {
    const h = this.held;
    this.held = [];
    h.forEach((x) => (error ? x.reject(error) : x.resolve()));
  }
}

export type FakePeerCtor = (new (config: any) => any) & { instances: FakePeerBase[] };

export function makeFakePeerCtor(opts: FakePeerOptions = {}): FakePeerCtor {
  const instances: FakePeerBase[] = [];
  class Fake extends FakePeerBase {
    constructor(config: any) {
      super(config);
      if (opts.gathered === false) this.iceGatheringState = 'gathering';
      this.connectionState = opts.connectionState;
      this.iceConnectionState = opts.iceConnectionState;
      this.stats = opts.stats ?? [];
      instances.push(this);
    }
  }
  if (opts.transceivers !== false) {
    (Fake.prototype as any).addTransceiver = function (this: FakePeerBase, kind: string, init: any) {
      this.transceivers.push({ kind, init });
    };
  }
  (Fake as any).instances = instances;
  return Fake as unknown as FakePeerCtor;
}
