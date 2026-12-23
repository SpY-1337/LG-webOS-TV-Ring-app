import { getJSON, setJSON } from '../platform/storage';

export type ShuffleLayout = 'one' | 'four' | 'bigSmall';
export type ShuffleEvery = 30000 | 60000 | 120000 | 300000;
export interface ShufflePrefs {
  layout: ShuffleLayout;
  everyMs: ShuffleEvery;
}

export const SHUFFLE_PREFS_KEY = 'ring.shuffle.prefs';
export const DEFAULT_SHUFFLE_PREFS: ShufflePrefs = { layout: 'four', everyMs: 60000 };

/** The turn timer starts at the first live frame, or after this cap. */
export const FIRST_FRAME_CAP_MS = 15000;

const LAYOUTS: ShuffleLayout[] = ['one', 'four', 'bigSmall'];
const EVERY: ShuffleEvery[] = [30000, 60000, 120000, 300000];

export function loadShufflePrefs(): ShufflePrefs {
  const v = getJSON<Partial<ShufflePrefs>>(SHUFFLE_PREFS_KEY);
  if (v && typeof v === 'object' && LAYOUTS.indexOf(v.layout as ShuffleLayout) >= 0 && EVERY.indexOf(v.everyMs as ShuffleEvery) >= 0) {
    return { layout: v.layout as ShuffleLayout, everyMs: v.everyMs as ShuffleEvery };
  }
  return { layout: DEFAULT_SHUFFLE_PREFS.layout, everyMs: DEFAULT_SHUFFLE_PREFS.everyMs };
}

export function saveShufflePrefs(p: ShufflePrefs): void {
  setJSON(SHUFFLE_PREFS_KEY, { layout: p.layout, everyMs: p.everyMs });
}

/** How many cameras are on screen at once. */
export function setSize(layout: ShuffleLayout): 1 | 4 {
  return layout === 'one' ? 1 : 4;
}

/**
 * Hands out sets of cameras round by round. Each round is a fresh shuffle of the cameras available
 * when it starts, so every camera is shown once before any repeats. A short last set is topped up
 * from the next round; those ids count as shown in that round.
 */
export class ShuffleDeck {
  private round: number[] = [];
  private pos = 0;

  constructor(private random: () => number = Math.random) {}

  nextSet(available: number[], size: number): number[] {
    const target = Math.min(size, available.length);
    const set: number[] = [];
    while (set.length < target) {
      if (this.pos >= this.round.length) {
        this.round = this.shuffled(available);
        this.pos = 0;
      }
      const id = this.round[this.pos++];
      // gone since the round began, or already in this set (from the end of the last round)
      if (available.indexOf(id) < 0 || set.indexOf(id) >= 0) continue;
      set.push(id);
    }
    return set;
  }

  private shuffled(ids: number[]): number[] {
    const a = ids.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(this.random() * (i + 1));
      const t = a[i];
      a[i] = a[j];
      a[j] = t;
    }
    return a;
  }
}

/**
 * Which cameras are on screen and which one is the main (live) camera. Four-camera layouts: each
 * camera of the set is main once, in set order, then the next set comes in; Left goes back within
 * the set only. One camera: each turn is a set of one; Left goes back one camera, and Right then
 * returns to where it was. A camera that can no longer play is passed over when it is reached.
 * The set after this one is drawn when this one comes in, so its stills can load meanwhile.
 */
export class ShufflePlan {
  set: number[] = [];
  index = 0;
  private upcoming: number[] | null = null;
  /** One camera: the camera before this one (Left), and the one Left came back from (Right). */
  private before: number | null = null;
  private ahead: number | null = null;

  constructor(private deck: ShuffleDeck, private size: 1 | 4) {}

  get main(): number | null {
    return this.set.length ? this.set[this.index] : null;
  }

  /** The cameras of the next set as drawn so far (their stills load in the background). */
  get following(): number[] {
    return this.upcoming || [];
  }

  /** Moves to the next main camera in `available`; null when none can play. */
  next(available: number[]): number | null {
    if (!available.length) {
      this.clear();
      return null;
    }
    const has = (id: number | null) => id !== null && available.indexOf(id) >= 0;
    if (this.size === 1) {
      const cur = this.main;
      const back = this.ahead;
      this.ahead = null;
      this.before = cur;
      if (has(back) && back !== cur) this.set = [back as number];
      else this.set = this.take(available);
      this.index = 0;
      return this.main;
    }
    for (let i = this.index + 1; i < this.set.length; i++) {
      if (has(this.set[i])) {
        this.index = i;
        return this.main;
      }
    }
    this.set = this.take(available);
    this.index = 0;
    return this.main;
  }

  /** Goes back (see the class comment); false when there is nothing to go back to. */
  prev(available: number[]): boolean {
    const has = (id: number | null) => id !== null && available.indexOf(id) >= 0;
    if (this.size === 1) {
      const b = this.before;
      if (!has(b) || b === this.main) return false;
      this.ahead = this.main;
      this.before = null;
      this.set = [b as number];
      this.index = 0;
      return true;
    }
    for (let i = this.index - 1; i >= 0; i--) {
      if (has(this.set[i])) {
        this.index = i;
        return true;
      }
    }
    return false;
  }

  /** Nothing on screen (no camera can play); the next `next` starts a fresh set. */
  clear(): void {
    this.set = [];
    this.index = 0;
    this.upcoming = null;
    this.before = null;
    this.ahead = null;
  }

  /** The drawn next set (cameras gone since dropped, topped up from the deck), and draws the one after. */
  private take(available: number[]): number[] {
    const want = Math.min(this.size, available.length);
    let s = (this.upcoming || []).filter((id) => available.indexOf(id) >= 0);
    if (s.length < want) {
      const rest = available.filter((id) => s.indexOf(id) < 0);
      s = s.concat(this.deck.nextSet(rest, want - s.length));
    }
    this.upcoming = this.deck.nextSet(available, this.size);
    return s;
  }
}
