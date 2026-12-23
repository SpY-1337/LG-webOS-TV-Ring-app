/**
 * When Shuffle's still tiles fetch a new snapshot on the legacy build (webOS 5, the 77" TV).
 *
 * The owner's decision (2026-10-24), after the renderer crashed during Shuffle soaks only while
 * snapshots were fetched (bursts of them right at a camera change): refresh the stills less often
 * and never together. One fetch in flight at a time; at least LEGACY_STILL_GAP_MS between the end
 * of one and the start of the next; none for LEGACY_STILL_QUIET_MS after the main camera changes,
 * nor while it is still connecting; each tile at most every LEGACY_STILL_EVERY_MS; the oldest
 * picture first. `static` mode (the fallback): each still is fetched only when the
 * cache has none, never refreshed, and retried once (60 s later) if that first try left it without a picture.
 */

export const LEGACY_STILL_GAP_MS = 20_000;
export const LEGACY_STILL_QUIET_MS = 20_000;
export const LEGACY_STILL_EVERY_MS = 3 * 60_000;
/** Static mode: a still with no picture after its first attempt gets one retry this long after it. */
export const LEGACY_STILL_RETRY_MS = 60_000;

export type LegacyStillMode = 'scheduled' | 'static';
/**
 * The mode legacy Shuffle uses. 'scheduled' was tried first (Task 27 fix round 1): the 77" TV's
 * renderer still crashed after about 10 minutes of a Shuffle soak, so per the owner's fallback the
 * stills are static there.
 */
export const LEGACY_STILL_MODE: LegacyStillMode = 'static';

/** What a still tile's SNAPSHOT badge says: a countdown to its next picture, the time of the one shown, or nothing more. */
export type BadgeInfo = { kind: 'countdown'; at: number } | { kind: 'from'; at: number } | { kind: 'plain' };

export interface StillSource {
  /** When the cached picture was fetched, or null when there is none. */
  fetchedTime(id: number): number | null;
  /** Fetches the given cameras' snapshots (here always one). */
  refresh(ids: number[]): Promise<void>;
}

export class LegacyStillScheduler {
  private tiles: number[] = [];
  /** The tile being fetched now. */
  private busy: number | null = null;
  private lastEnd = -Infinity;
  private quietUntil = -Infinity;
  private connecting = false;
  /** When each tile's last fetch started (this screen's own attempts). */
  private lastTry: { [id: number]: number } = {};
  private tries: { [id: number]: number } = {};

  constructor(
    private src: StillSource,
    private now: () => number = Date.now,
    private mode: LegacyStillMode = LEGACY_STILL_MODE,
  ) {}

  /** The still tiles on screen (never the live camera). */
  setTiles(ids: number[]): void {
    this.tiles = ids.slice();
  }

  /** A turn or a skip: nothing is fetched for a while. */
  mainChanged(): void {
    this.quietUntil = this.now() + LEGACY_STILL_QUIET_MS;
  }

  /** The main camera has no picture yet: nothing is fetched until it has. */
  setConnecting(connecting: boolean): void {
    this.connecting = connecting;
  }

  /** Called once a second: starts the next fetch if one may start now. */
  tick(): void {
    if (this.busy !== null || this.connecting) return;
    const t = this.now();
    if (t < this.ready()) return;
    const id = this.next(t);
    if (id === null) return;
    this.busy = id;
    this.lastTry[id] = t;
    this.tries[id] = (this.tries[id] || 0) + 1;
    const done = () => {
      if (this.busy === id) this.busy = null;
      this.lastEnd = this.now();
    };
    let p: Promise<void>;
    try {
      p = this.src.refresh([id]);
    } catch (e) {
      done();
      return;
    }
    p.then(done, done);
  }

  /** A fetch for this tile has ended (or was skipped), so a missing picture is not just "not asked yet". */
  attempted(id: number): boolean {
    return (this.tries[id] || 0) > 0 && this.busy !== id;
  }

  badge(id: number): BadgeInfo {
    const taken = this.src.fetchedTime(id);
    const from: BadgeInfo = taken === null ? { kind: 'plain' } : { kind: 'from', at: taken };
    if (this.mode === 'static' || this.busy !== null || this.connecting) return from;
    // Only the tile fetched next has a time that can be told; the others wait behind it.
    const t = this.now();
    let best: number | null = null;
    let bestAt = Infinity;
    for (const x of this.tiles) {
      const at = Math.max(t, this.ready(), this.earliest(x));
      if (at < bestAt || (at === bestAt && best !== null && this.older(x, best))) {
        best = x;
        bestAt = at;
      }
    }
    return best === id ? { kind: 'countdown', at: bestAt } : from;
  }

  /** When the screen-wide spacing allows the next fetch. */
  private ready(): number {
    return Math.max(this.lastEnd + LEGACY_STILL_GAP_MS, this.quietUntil);
  }

  /** When this tile may be fetched again (Infinity: never, in static mode). */
  private earliest(id: number): number {
    const taken = this.src.fetchedTime(id);
    if (this.mode === 'static') {
      if (taken !== null) return Infinity;
      if (this.lastTry[id] === undefined) return -Infinity;
      // One retry, 60 s after the first attempt, for a tile that still has no picture.
      return this.tries[id] === 1 ? this.lastTry[id] + LEGACY_STILL_RETRY_MS : Infinity;
    }
    const tried = this.lastTry[id];
    const last = Math.max(tried === undefined ? -Infinity : tried, taken === null ? -Infinity : taken);
    return last + LEGACY_STILL_EVERY_MS;
  }

  /** `a` shows an older picture than `b` (no picture is the oldest). */
  private older(a: number, b: number): boolean {
    const ta = this.src.fetchedTime(a);
    const tb = this.src.fetchedTime(b);
    return (ta === null ? -Infinity : ta) < (tb === null ? -Infinity : tb);
  }

  /** The tile to fetch at time `t`: due now, oldest picture first. */
  private next(t: number): number | null {
    let best: number | null = null;
    for (const id of this.tiles) {
      if (this.earliest(id) > t) continue;
      if (best === null || this.older(id, best)) best = id;
    }
    return best;
  }
}
