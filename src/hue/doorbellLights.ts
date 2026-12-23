import { createHueClient } from './hueClient';
import type { BreatheResult, HueApi, HueBridge } from './hueClient';
import { getTvId, loadHue, onHueChange, saveHue, saveLastFail, updateStuck } from './hueSettings';

/** Whether this TV is the bridge's one controller TV (see services/ringtv-hue/controller.js). */
export type ControllerState = 'unknown' | 'mine' | 'other';

const HEARTBEAT_MS = 60000;
/** A claim that failed (the bridge briefly unreachable, the service still starting) is tried again this soon. */
export const CLAIM_RETRY_MS = 5000;
/**
 * The longest a run blocks the next ding here. The service answers once the visible effect is
 * over (and holds a later ding itself), but if it stops answering, dings go through again after this.
 */
export const RUN_GUARD_MS = 60000;

/** Failures that may mean the bridge has another address now: it is looked for once (same id, same certificate). */
export const MOVED_CODES = ['UNREACHABLE', 'TIMEOUT', 'PIN_MISMATCH', 'CN_MISMATCH'];
/** Failures that only connecting again (Disconnect, then Connect to Hue) puts right. */
export const RECONNECT_CODES = ['UNAUTHORISED', 'PIN_MISMATCH', 'CN_MISMATCH'];

/** The service's error code of a failed call. */
export function errorCode(e: unknown): string {
  const c = e && typeof e === 'object' ? (e as { code?: unknown }).code : undefined;
  return typeof c === 'string' && c ? c : 'ERROR';
}

/**
 * Doorbell lights: a doorbell press makes the ticked Hue lights breathe blue (when the feature is
 * on; for a doorbell already on screen only with "Also when I'm watching that doorbell" on).
 * - One effect at a time: a second ding, or Test, while it runs is ignored, never stacked (for
 *   at most RUN_GUARD_MS here; the service decides after that, and holds one ding that comes once
 *   the lights look finished while it still checks them).
 * - One controller TV per bridge: turning the feature on (with the app open) claims the bridge
 *   and renews the claim every minute; on any other TV dings and Test do nothing ("Doorbell
 *   lights are set up on another TV.", with "Use this TV instead"). Turning it off, Disconnect,
 *   or the app being hidden or closed lets go of the claim (the service waits for a running
 *   effect to end first), so another TV with the app open takes over at its next heartbeat.
 *   Until this TV knows it is the controller, a ding asks the service to claim first (never
 *   taking over).
 * - The bridge not answering at its address: it is looked for once on this network (same id,
 *   same certificate) and, if it has moved, the new address is saved and the run tried once more.
 *   A doorbell the lights did not respond to is remembered for Settings.
 * - While the app is visible and the feature is on, a keep-alive subscription keeps the service
 *   warm, so the effect starts within about a second of a ding; it is also held for as long as
 *   an effect runs (Test with the feature off, Home pressed mid-effect).
 */
export class DoorbellLights {
  private running: Promise<BreatheResult> | null = null;
  private runningBridge: HueBridge | null = null;
  private runListeners: Array<() => void> = [];
  private visible = false;
  private stopKeep: (() => void) | null = null;
  private keepFor = '';
  private offChange: () => void;
  private controller: ControllerState = 'unknown';
  private controllerListeners: Array<() => void> = [];
  private claimFor = '';
  private claimBridge: HueBridge | null = null;
  /** Bumped whenever the wanted claim changes, so a late answer for an older one is not taken as current. */
  private claimGen = 0;
  private beat: ReturnType<typeof setInterval> | null = null;
  private claimRetry: ReturnType<typeof setTimeout> | null = null;
  /** Counts runs, so a late answer of an older one never clears a newer one. */
  private runToken = 0;

  constructor(readonly api: HueApi) {
    this.offChange = onHueChange(() => this.sync());
  }

  isRunning(): boolean {
    return this.running !== null;
  }

  /** Calls `cb` whenever a run starts or ends (a ding's or Test's). Returns the unsubscribe function. */
  onRunChange(cb: () => void): () => void {
    this.runListeners.push(cb);
    return () => { this.runListeners = this.runListeners.filter((l) => l !== cb); };
  }

  getController(): ControllerState {
    return this.controller;
  }

  /** Calls `cb` whenever the controller state changes. Returns the unsubscribe function. */
  onControllerChange(cb: () => void): () => void {
    this.controllerListeners.push(cb);
    return () => { this.controllerListeners = this.controllerListeners.filter((l) => l !== cb); };
  }

  /** "Use this TV instead": takes the bridge over from the other TV. */
  takeOver(): Promise<void> {
    const s = loadHue();
    if (!s.bridge) return Promise.resolve();
    return this.claim(s.bridge, true);
  }

  /**
   * The bridge did not answer at its stored address: looks for it once on this network (the same
   * bridge id, its certificate pinned as before; never the cloud). If it has moved, saves the new
   * address and returns the bridge with it; otherwise null.
   */
  relocate(bridge: HueBridge): Promise<HueBridge | null> {
    return this.api.relocate(bridge).then((ip) => {
      if (!ip || ip === bridge.ip) return null;
      const s = loadHue();
      const cur = s.bridge;
      // Only for the bridge still stored (not disconnected or connected again meanwhile).
      if (!cur || cur.id !== bridge.id || cur.key !== bridge.key || cur.fingerprint !== bridge.fingerprint) return null;
      const moved = { ...cur, ip };
      saveHue({ ...s, bridge: moved });
      return moved;
    }, () => null);
  }

  /** Runs the effect on the ticked areas unless one is already running (then null). */
  test(): Promise<BreatheResult> | null {
    return this.run(false);
  }

  /**
   * A doorbell rang. `onScreen`: that doorbell is already on screen full size, which pulses the
   * lights only with "Also when I'm watching that doorbell" on. True when it started the effect.
   */
  onDoorbell(opts: { onScreen?: boolean } = {}): boolean {
    const s = loadHue();
    if (!s.enabled) return false;
    if (opts.onScreen && !s.alsoWhenWatching) return false;
    const p = this.run(true);
    if (!p) return false;
    p.catch(() => {}); // a failed effect is not the doorbell's problem; never log the bridge
    return true;
  }

  /** The app was shown or hidden (or the watcher went away: false). */
  setVisible(visible: boolean): void {
    this.visible = visible;
    this.sync();
  }

  dispose(): void {
    this.offChange();
    this.visible = false;
    this.sync();
  }

  /** `ding`: a doorbell's run (its failure is remembered for Settings); otherwise Test. */
  private run(ding: boolean): Promise<BreatheResult> | null {
    const s = loadHue();
    if (this.running || !s.bridge || !s.groupIds.length || this.controller === 'other') return null;
    const bridge = s.bridge;
    const tvId = getTvId();
    const ids = s.groupIds.slice();
    // With the feature off, Test claims the bridge for this run only and lets go after. With it on
    // but this TV not known to be the controller yet (its claim still on its way, or it failed),
    // the service claims first too, never taking the bridge from another TV.
    const forTest = !s.enabled;
    const who = forTest || this.controller !== 'mine' ? { tvId, claim: true } : { tvId };
    const token = ++this.runToken;
    let used = bridge;
    const current = () => token === this.runToken && this.running !== null;
    const free = () => {
      if (!current()) return;
      this.running = null;
      this.runningBridge = null;
      this.sync();
      this.emitRun();
    };
    // Never block dings for longer than RUN_GUARD_MS, even if the service stops answering.
    const guard = setTimeout(free, RUN_GUARD_MS);
    const done = (r?: BreatheResult, failed?: string) => {
      clearTimeout(guard);
      // Bulbs the service gave up restoring are named in Settings until they answer again.
      if (r && typeof r === 'object') updateStuck(r.stuck, r.ran !== undefined ? r.skipped : null);
      // Why the lights did not respond to a doorbell is kept for Settings; a run since that
      // reached the bridge clears it.
      const code = failed || (r && r.error ? String(r.error) : '');
      if (code) { if (ding) saveLastFail(code); } else if (r && typeof r === 'object' && !r.ignored) saveLastFail(null);
      if (token !== this.runToken) return; // a newer run has started since
      free();
      if (forTest && !loadHue().enabled) this.api.release(used, tvId).catch(() => {});
    };
    const send = (b: HueBridge) => this.api.breathe(b, ids, who);
    /** The bridge has moved (a new address by DHCP): the run once more there; else `otherwise`. */
    const moved = (otherwise: () => BreatheResult | Promise<BreatheResult>): Promise<BreatheResult> =>
      // (Not once this run no longer blocks dings: its answer came after RUN_GUARD_MS.)
      (current() ? this.relocate(bridge) : Promise.resolve(null)).then((nb) => {
        if (!nb || !current()) return otherwise();
        used = nb;
        this.runningBridge = nb;
        this.sync();
        return send(nb);
      });
    const p = send(bridge).then(
      (r) => (r && r.error && MOVED_CODES.indexOf(String(r.error)) >= 0 ? moved(() => r) : r),
      (e) => (MOVED_CODES.indexOf(errorCode(e)) >= 0 ? moved(() => { throw e; }) : Promise.reject(e)),
    );
    this.running = p;
    // The service stays up for the whole effect, even with the feature off or the app hidden.
    this.runningBridge = bridge;
    this.sync();
    this.emitRun();
    p.then((r) => done(r), (e) => done(undefined, errorCode(e)));
    return p;
  }

  private emitRun(): void {
    this.runListeners.slice().forEach((l) => l());
  }

  private setController(c: ControllerState): void {
    if (c === this.controller) return;
    this.controller = c;
    this.controllerListeners.slice().forEach((l) => l());
  }

  /** `again`: this is the quick retry of a claim that failed (no further quick retry after it). */
  private claim(bridge: HueBridge, force: boolean, again = false): Promise<void> {
    const gen = this.claimGen;
    return this.api.claim(bridge, getTvId(), force).then(
      (r) => {
        if (gen !== this.claimGen) {
          // Answered after this TV stopped wanting it (the app hidden meanwhile): let go after all.
          if (r.status === 'mine' && !this.claimBridge) this.api.release(bridge, getTvId()).catch(() => {});
          return;
        }
        this.setController(r.status === 'mine' ? 'mine' : 'other');
      },
      () => {
        // Unreachable for now, or the service still starting: once more in about 5 s, then at the
        // next heartbeat.
        if (gen !== this.claimGen || again || this.claimRetry || !this.claimBridge) return;
        this.claimRetry = setTimeout(() => {
          this.claimRetry = null;
          if (gen === this.claimGen) this.claim(bridge, force, true);
        }, CLAIM_RETRY_MS);
      },
    );
  }

  private sync(): void {
    const s = loadHue();
    // The keep-alive.
    const want = this.visible && s.enabled && s.bridge ? s.bridge : this.runningBridge;
    const key = want ? want.ip + '|' + want.id + '|' + want.fingerprint : '';
    if (key !== this.keepFor) {
      if (this.stopKeep) this.stopKeep();
      this.stopKeep = null;
      this.keepFor = key;
      if (want) this.stopKeep = this.api.keepAlive(want);
    }
    // The controller claim: held, with a heartbeat, while the app is open with the feature on.
    const claimWant = this.visible && s.enabled && s.bridge ? s.bridge : null;
    const claimKey = claimWant ? claimWant.ip + '|' + claimWant.id : '';
    if (claimKey === this.claimFor) return;
    this.claimGen++;
    if (this.beat) clearInterval(this.beat);
    this.beat = null;
    if (this.claimRetry) clearTimeout(this.claimRetry);
    this.claimRetry = null;
    const was = this.claimBridge;
    this.claimFor = claimKey;
    this.claimBridge = claimWant;
    if (claimWant) {
      this.claim(claimWant, false);
      this.beat = setInterval(() => this.claim(claimWant, false), HEARTBEAT_MS);
    } else {
      // Turned off, disconnected, or the app hidden or closed: let go now (the service waits for a
      // running effect to end), so another TV with the app open takes over at its next heartbeat
      // rather than once this claim is stale. Not when another TV holds the bridge anyway.
      if (was && (!s.enabled || !s.bridge || this.controller !== 'other')) this.api.release(was, getTvId()).catch(() => {});
      this.setController('unknown');
    }
  }
}

let shared: DoorbellLights | null = null;

/** The app's one DoorbellLights, on the real luna client. */
export function doorbellLights(): DoorbellLights {
  if (!shared) shared = new DoorbellLights(createHueClient());
  return shared;
}
