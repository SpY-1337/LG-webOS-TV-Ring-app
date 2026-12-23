/**
 * The TV's flavor, detected at run time: one app package runs on every TV. webOS 5 (Chromium 68)
 * is `legacy`; webOS 6 and later (Chromium 79+, webOS 23 is 94) are `modern`. A user agent without
 * a Chrome version (a desktop browser, jsdom, Node) counts as modern.
 *
 * Detected once, at the first call, and kept for the session: screens decide their layout from it,
 * so it must never change under them.
 *
 * Tests (and a debugging session) can force a flavor with a global `__FLAVOR__` ('legacy' or
 * 'modern'). It wins over detection on every call and is not cached. Nothing in the build sets it.
 */

declare const __FLAVOR__: unknown;

export type Flavor = 'legacy' | 'modern';

/** The first Chromium version that is `modern` (webOS 6). Below it is webOS 5's Chromium 68. */
const MODERN_FROM = 79;

/** The flavor for a user agent: the Chrome (or Chromium) major version below 79 is legacy. */
export function detectFlavor(ua: string | undefined): Flavor {
  // "Chrome/94.0…", "Chromium/68…" or "HeadlessChrome/68…", any case.
  const m = /chrom(?:e|ium)\/(\d+)/i.exec(ua || '');
  if (!m) return 'modern';
  return Number(m[1]) < MODERN_FROM ? 'legacy' : 'modern';
}

let detected: Flavor | undefined;

function override(): Flavor | undefined {
  if (typeof __FLAVOR__ === 'undefined') return undefined;
  return __FLAVOR__ === 'legacy' || __FLAVOR__ === 'modern' ? __FLAVOR__ : undefined;
}

export function flavor(): Flavor {
  const forced = override();
  if (forced) return forced;
  if (detected === undefined) {
    detected = detectFlavor(typeof navigator !== 'undefined' && navigator ? navigator.userAgent : undefined);
  }
  return detected;
}

/** The legacy flavor: webOS 5 / Chromium 68 (the 77" TV). */
export function isLegacy(): boolean {
  return flavor() === 'legacy';
}
