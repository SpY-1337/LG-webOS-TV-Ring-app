// One app for every TV: the flavor is detected at run time from the Chromium major version.
import { detectFlavor } from '../../src/platform/flavor';

// Read from lgtv (webOS 23) with CDP `navigator.userAgent` on 2026-10-28.
const LGTV_UA =
  'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/94.0.4606.128 Safari/537.36 WebAppManager';
// Read from lgtv2 (webOS 5) with CDP `navigator.userAgent` on 2026-10-28 (identical to LG's published one).
const LGTV2_UA =
  'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/68.0.3440.106 Safari/537.36 WebAppManager';

async function freshFlavor() {
  vi.resetModules();
  return import('../../src/platform/flavor');
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete (globalThis as any).__FLAVOR__;
});

describe('detectFlavor (the user agent)', () => {
  it("lgtv's real UA (Chromium 94) is modern", () => {
    expect(detectFlavor(LGTV_UA)).toBe('modern');
  });
  it("lgtv2's UA (Chromium 68) is legacy", () => {
    expect(detectFlavor(LGTV2_UA)).toBe('legacy');
  });
  it('the line is Chromium 79: 78 is legacy, 79 is modern', () => {
    expect(detectFlavor('Mozilla/5.0 (Web0S; Linux/SmartTV) Chrome/78.0.3904.97 Safari/537.36')).toBe('legacy');
    expect(detectFlavor('Mozilla/5.0 (Web0S; Linux/SmartTV) Chrome/79.0.3945.79 Safari/537.36')).toBe('modern');
  });
  it('a Chromium token, or a lower-case one, still counts', () => {
    expect(detectFlavor('Mozilla/5.0 (X11; Linux) Chromium/68.0.3440.106 Safari/537.36')).toBe('legacy');
    expect(detectFlavor('mozilla/5.0 (web0s) chrome/68.0.3440.106')).toBe('legacy');
    expect(detectFlavor('Mozilla/5.0 HeadlessChrome/68.0.3440.106 Safari/537.36')).toBe('legacy');
  });
  it('no Chrome version (a desktop browser, jsdom, Node) is modern', () => {
    expect(detectFlavor('Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15')).toBe('modern');
    expect(detectFlavor('Mozilla/5.0 (Windows NT 10.0; rv:120.0) Gecko/20100101 Firefox/120.0')).toBe('modern');
    expect(detectFlavor('Mozilla/5.0 (Web0S) Chrome/ Safari')).toBe('modern');
    expect(detectFlavor('')).toBe('modern');
    expect(detectFlavor(undefined)).toBe('modern');
  });
});

describe('flavor() (run time, cached)', () => {
  it('reads navigator.userAgent: lgtv is modern, lgtv2 is legacy', async () => {
    vi.stubGlobal('navigator', { userAgent: LGTV_UA });
    let m = await freshFlavor();
    expect(m.flavor()).toBe('modern');
    expect(m.isLegacy()).toBe(false);
    vi.stubGlobal('navigator', { userAgent: LGTV2_UA });
    m = await freshFlavor();
    expect(m.flavor()).toBe('legacy');
    expect(m.isLegacy()).toBe(true);
  });

  it('no navigator at all is modern', async () => {
    vi.stubGlobal('navigator', undefined);
    const m = await freshFlavor();
    expect(m.flavor()).toBe('modern');
  });

  it('is detected once, at the first call, and never again in the session', async () => {
    let reads = 0;
    let ua = LGTV2_UA;
    vi.stubGlobal('navigator', {
      get userAgent() {
        reads++;
        return ua;
      },
    });
    const m = await freshFlavor();
    expect(reads).toBe(0); // not at import: at the first call
    expect(m.flavor()).toBe('legacy');
    ua = LGTV_UA;
    expect(m.flavor()).toBe('legacy');
    expect(m.isLegacy()).toBe(true);
    expect(reads).toBe(1);
  });

  it('a globalThis.__FLAVOR__ override wins over detection, both ways, and the detection stays', async () => {
    vi.stubGlobal('navigator', { userAgent: LGTV_UA });
    const m = await freshFlavor();
    (globalThis as any).__FLAVOR__ = 'legacy';
    expect(m.flavor()).toBe('legacy');
    delete (globalThis as any).__FLAVOR__;
    expect(m.flavor()).toBe('modern');

    vi.stubGlobal('navigator', { userAgent: LGTV2_UA });
    const m2 = await freshFlavor();
    (globalThis as any).__FLAVOR__ = 'modern';
    expect(m2.flavor()).toBe('modern');
    delete (globalThis as any).__FLAVOR__;
    expect(m2.flavor()).toBe('legacy');
  });

  it('an override that is not a flavor is ignored', async () => {
    vi.stubGlobal('navigator', { userAgent: LGTV2_UA });
    const m = await freshFlavor();
    (globalThis as any).__FLAVOR__ = 'retro';
    expect(m.flavor()).toBe('legacy');
  });
});
