// @vitest-environment jsdom
import { describe, it, expect, beforeEach } from 'vitest';
import {
  DEFAULT_SHUFFLE_PREFS,
  FIRST_FRAME_CAP_MS,
  SHUFFLE_PREFS_KEY,
  ShuffleDeck,
  loadShufflePrefs,
  saveShufflePrefs,
  setSize,
} from '../../src/live/shuffle';

/** Deterministic pseudo-random sequence (LCG). */
function seeded(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}
const ids = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

describe('ShuffleDeck', () => {
  it('every camera appears once before any repeats', () => {
    const deck = new ShuffleDeck(seeded(1));
    const a = ids(11);
    const s1 = deck.nextSet(a, 4);
    const s2 = deck.nextSet(a, 4);
    const s3 = deck.nextSet(a, 4);
    const all = s1.concat(s2, s3);
    expect(all.length).toBe(12);
    expect(new Set(all).size).toBe(11);
    expect(new Set(all.slice(0, 11)).size).toBe(11);
    expect(new Set(s1.concat(s2)).size).toBe(8);
    // the one repeat is the top-up, which came from the new round
    expect(s3.length).toBe(4);
  });

  it('topped-up cameras count as shown in the new round', () => {
    const deck = new ShuffleDeck(seeded(7));
    const a = ids(6);
    deck.nextSet(a, 4);
    const s2 = deck.nextSet(a, 4); // 2 left + 2 topped up
    const s3 = deck.nextSet(a, 4);
    const topped = s2.slice(2);
    // the round that began with the top-up has 6 ids; 2 were used, so the next 4 are the rest
    expect(s3.length).toBe(4);
    for (const t of topped) expect(s3).not.toContain(t);
    expect(new Set(topped.concat(s3)).size).toBe(6);
  });

  it('a short last set is topped up without duplicates in the set', () => {
    for (let seed = 1; seed < 30; seed++) {
      const deck = new ShuffleDeck(seeded(seed));
      const a = ids(5);
      for (let i = 0; i < 10; i++) {
        const s = deck.nextSet(a, 4);
        expect(s.length).toBe(4);
        expect(new Set(s).size).toBe(4);
      }
    }
  });

  it('a camera removed from available is skipped', () => {
    const deck = new ShuffleDeck(seeded(3));
    const a = ids(8);
    const s1 = deck.nextSet(a, 4);
    const rest = ids(8).filter((x) => s1.indexOf(x) < 0);
    const gone = rest[0];
    const s2 = deck.nextSet(a.filter((x) => x !== gone), 4);
    expect(s2).not.toContain(gone);
    expect(s2.length).toBe(4);
    expect(new Set(s1.concat(s2)).size).toBe(7);
  });

  it('a camera added mid-round joins the next round', () => {
    const deck = new ShuffleDeck(seeded(5));
    const a = ids(8);
    const s1 = deck.nextSet(a, 4);
    const s2 = deck.nextSet(a.concat(99), 4);
    expect(s2).not.toContain(99);
    expect(new Set(s1.concat(s2)).size).toBe(8);
    const s3 = deck.nextSet(a.concat(99), 4);
    const s4 = deck.nextSet(a.concat(99), 4);
    expect(s3.concat(s4)).toContain(99);
  });

  it('fewer available than size returns all of them', () => {
    const deck = new ShuffleDeck(seeded(2));
    expect(deck.nextSet([3, 1, 2], 4).sort()).toEqual([1, 2, 3]);
    expect(deck.nextSet([3, 1, 2], 4).sort()).toEqual([1, 2, 3]);
    expect(deck.nextSet([7], 1)).toEqual([7]);
  });

  it('no available returns []', () => {
    const deck = new ShuffleDeck(seeded(2));
    expect(deck.nextSet([], 4)).toEqual([]);
    expect(deck.nextSet(ids(3), 4).length).toBe(3);
    expect(deck.nextSet([], 4)).toEqual([]);
  });

  it('works with the default random source', () => {
    const deck = new ShuffleDeck();
    expect(new Set(deck.nextSet(ids(4), 4)).size).toBe(4);
  });
});

describe('shuffle prefs', () => {
  beforeEach(() => localStorage.clear());

  it('prefs default, round-trip, and invalid stored value falls back to default', () => {
    expect(SHUFFLE_PREFS_KEY).toBe('ring.shuffle.prefs');
    expect(DEFAULT_SHUFFLE_PREFS).toEqual({ layout: 'four', everyMs: 60000 });
    expect(loadShufflePrefs()).toEqual(DEFAULT_SHUFFLE_PREFS);
    saveShufflePrefs({ layout: 'bigSmall', everyMs: 300000 });
    expect(loadShufflePrefs()).toEqual({ layout: 'bigSmall', everyMs: 300000 });
    localStorage.setItem(SHUFFLE_PREFS_KEY, JSON.stringify({ layout: 'nine', everyMs: 60000 }));
    expect(loadShufflePrefs()).toEqual(DEFAULT_SHUFFLE_PREFS);
    localStorage.setItem(SHUFFLE_PREFS_KEY, JSON.stringify({ layout: 'one', everyMs: 1234 }));
    expect(loadShufflePrefs()).toEqual(DEFAULT_SHUFFLE_PREFS);
    localStorage.setItem(SHUFFLE_PREFS_KEY, 'not json');
    expect(loadShufflePrefs()).toEqual(DEFAULT_SHUFFLE_PREFS);
    localStorage.setItem(SHUFFLE_PREFS_KEY, 'null');
    expect(loadShufflePrefs()).toEqual(DEFAULT_SHUFFLE_PREFS);
  });

  it('the default is a copy, not shared state', () => {
    const p = loadShufflePrefs();
    p.layout = 'one';
    expect(loadShufflePrefs().layout).toBe('four');
  });

  it("setSize('one') === 1, setSize('four') === 4, setSize('bigSmall') === 4", () => {
    expect(setSize('one')).toBe(1);
    expect(setSize('four')).toBe(4);
    expect(setSize('bigSmall')).toBe(4);
    expect(FIRST_FRAME_CAP_MS).toBe(15000);
  });
});
