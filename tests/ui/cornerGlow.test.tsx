// @vitest-environment jsdom
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { readFileSync, existsSync, mkdtempSync } from 'node:fs';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { spawnSync } from 'node:child_process';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { inflateSync } from 'node:zlib';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { tmpdir } from 'node:os';
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { join } from 'node:path';
import { render, cleanup, act } from '@testing-library/preact';
import { afterEach, beforeEach, vi } from 'vitest';
import { CornerGlow, glowShown, glowBehind, glowDelayMs, GLOW_OPTIONS } from '../../src/ui/CornerGlow';
import { Loading } from '../../src/screens/Loading';
import { ScreenStack, useRouter } from '../../src/ui/router';
import type { Route } from '../../src/ui/router';
import { App } from '../../src/app/App';
import { accept } from '../../src/legal/acceptance';

declare const process: { execPath: string };
declare const Buffer: any;
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '');
const appCss = strip(readFileSync('src/ui/app.css', 'utf8'));
const themeCss = strip(readFileSync('src/ui/theme.css', 'utf8'));
/** The declaration block of the rule whose selector list contains exactly `sel`. */
function rule(css: string, sel: string): string {
  for (const m of css.match(/[^{}]+\{[^{}]*\}/g) || []) {
    const [s, body] = m.split('{');
    if (s.split(',').map((x) => x.trim()).indexOf(sel) >= 0) return body;
  }
  throw new Error('no rule for ' + sel);
}

beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe('CornerGlow component', () => {
  it('renders both corners, hidden from assistive tech, nothing focusable', () => {
    const { container } = render(<CornerGlow />);
    const glow = container.querySelector('.glow')!;
    expect(glow.getAttribute('aria-hidden')).toBe('true');
    expect(glow.querySelectorAll('.glow-c').length).toBe(2);
    expect(glow.querySelector('.glow-c.glow-tl')).toBeTruthy();
    expect(glow.querySelector('.glow-c.glow-br')).toBeTruthy();
    expect(glow.querySelectorAll('[tabindex],a,button,input').length).toBe(0);
  });
});

describe('which screens show the glow', () => {
  it('shows on every non-video screen and in the gaps of multi-view and shuffle', () => {
    for (const n of ['agree', 'legal', 'login', 'twoFactor', 'dashboard', 'history', 'settings', 'multiviewChoice', 'multiviewPicker', 'shuffleSetup', 'multiview', 'shuffle'] as const) {
      expect(glowShown(n, false), n).toBe(true);
    }
  });
  it('is off behind full-screen video', () => {
    for (const n of ['live', 'doorbell', 'player'] as const) expect(glowShown(n, false), n).toBe(false);
  });
  it('the legacy video-screen flag can turn multi-view and shuffle off on legacy only', () => {
    expect(glowShown('multiview', true, { onLegacyVideo: false })).toBe(false);
    expect(glowShown('shuffle', true, { onLegacyVideo: false })).toBe(false);
    expect(glowShown('multiview', false, { onLegacyVideo: false })).toBe(true);
    expect(glowShown('dashboard', true, { onLegacyVideo: false })).toBe(true);
  });
  it('by default legacy multi-view and shuffle have no glow (webOS 5 renderer restarts); modern and legacy non-video screens keep it', () => {
    expect(GLOW_OPTIONS.onLegacyVideo).toBe(false);
    expect(glowShown('multiview', true)).toBe(false);
    expect(glowShown('shuffle', true)).toBe(false);
    expect(glowShown('multiview', false)).toBe(true);
    expect(glowShown('shuffle', false)).toBe(true);
    for (const n of ['dashboard', 'login', 'settings', 'shuffleSetup'] as const) expect(glowShown(n, true), n).toBe(true);
  });
});

describe('one glow per glow screen', () => {
  const routes: Route[] = [
    { name: 'agree' }, { name: 'legal', doc: 'terms' }, { name: 'login' }, { name: 'twoFactor', prompt: 'x' },
    { name: 'dashboard' }, { name: 'history' }, { name: 'settings' }, { name: 'multiviewChoice' },
    { name: 'multiviewPicker' }, { name: 'shuffleSetup' }, { name: 'multiview' }, { name: 'shuffle' },
    { name: 'live', cameraId: 1 }, { name: 'doorbell', cameraId: 1 }, { name: 'player', eventId: 'e' },
  ];
  it('each screen has exactly one glow inside it, before its content; video screens have none', () => {
    for (const r of routes) {
      const { container } = render(<ScreenStack initial={r} behind={glowBehind} render={() => <div class="content" />} />);
      const screen = container.querySelector('.screen')!;
      const want = r.name === 'live' || r.name === 'doorbell' || r.name === 'player' ? 0 : 1;
      expect(container.querySelectorAll('.glow').length, r.name).toBe(want);
      expect(screen.querySelectorAll('.glow').length, r.name).toBe(want);
      if (want) expect(screen.firstElementChild!.classList.contains('glow'), r.name).toBe(true);
      cleanup();
    }
  });
  it('a pushed screen brings its own glow; video screens bring none', () => {
    let push: (r: Route) => void = () => {};
    function Grab() { push = useRouter().push; return null; }
    const { container } = render(
      <ScreenStack initial={{ name: 'dashboard' }} behind={glowBehind} render={(r) => (r.name === 'dashboard' ? <Grab /> : <div />)} />,
    );
    expect(container.querySelectorAll('.glow').length).toBe(1);
    act(() => push({ name: 'settings' }));
    expect(container.querySelectorAll('.glow').length).toBe(2);
    act(() => push({ name: 'live', cameraId: 1 }));
    // live has none, and the screens under it are covered: nothing animates behind the video
    expect(container.querySelectorAll('.glow').length).toBe(0);
  });
  it('a stack Dashboard > Settings > History keeps one glow in the DOM (two only during a transition); Back restores it in phase', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2031, 0, 1, 12, 0, 0, 0));
    let r: ReturnType<typeof useRouter> | undefined;
    function Grab() { r = useRouter(); return null; }
    const { container } = render(
      <ScreenStack initial={{ name: 'dashboard' }} behind={glowBehind} render={(rt) => (rt.name === 'dashboard' ? <Grab /> : <div />)} />,
    );
    const count = () => container.querySelectorAll('.glow').length;
    const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
    expect(count()).toBe(1);
    act(() => r!.push({ name: 'settings' }));
    expect(count()).toBe(2); // entering over the dashboard
    tick(1000);
    expect(count()).toBe(1);
    tick(7000);
    act(() => r!.push({ name: 'history' }));
    expect(count()).toBe(2);
    tick(1000);
    expect(count()).toBe(1);
    expect(container.querySelector('[data-route="history"] .glow')).toBeTruthy();
    tick(13000);
    const popAt = Date.now();
    act(() => r!.pop());
    expect(container.querySelectorAll('[data-route="settings"] .glow').length).toBe(1); // revealed: fresh glow
    tick(1000);
    expect(count()).toBe(1);
    expect(container.querySelector('[data-route="settings"] .glow')).toBeTruthy();
    // in phase: delay of the revealed glow is -(elapsed since app start mod 45 s) at its mount time
    const d = parseFloat((container.querySelector('[data-route="settings"] .glow-tl') as HTMLElement).style.animationDelay);
    expect(d).toBeLessThanOrEqual(0);
    expect(d).toBe(glowDelayMs(popAt));
    vi.useRealTimers();
  });
  it('App has a glow on Before You Continue and Log in; Loading has one', () => {
    const props = { tokens: { getRefreshToken: () => null }, client: { reset() {}, onLoggedOut: () => () => {} } as any };
    const { container } = render(<App {...props} />);
    expect(container.querySelectorAll('.glow').length).toBe(1);
    expect(container.querySelector('[data-route="agree"] .glow')).toBeTruthy();
    cleanup();
    accept();
    const r2 = render(<App {...props} />);
    expect(r2.container.querySelector('[data-route="login"] .glow')).toBeTruthy();
    expect(r2.container.querySelectorAll('.glow').length).toBe(1);
    cleanup();
    const r3 = render(<Loading error={null} onRetry={() => {}} />);
    expect(r3.container.querySelectorAll('.glow').length).toBe(1);
    expect(r3.container.querySelector('[data-route="loading"] .glow')).toBeTruthy();
  });
});

describe('phase lock', () => {
  afterEach(() => vi.useRealTimers());
  it('glows mounted at different times get delays that put them in the same phase', () => {
    vi.useFakeTimers();
    const delayOf = (c: Element) => parseFloat((c.querySelector('.glow-tl') as HTMLElement).style.animationDelay);
    vi.setSystemTime(new Date(2030, 0, 1, 12, 0, 0, 0));
    const a = render(<CornerGlow />);
    const mountA = Date.now();
    const dA = delayOf(a.container);
    vi.setSystemTime(mountA + 17321);
    const b = render(<CornerGlow />);
    const mountB = Date.now();
    const dB = delayOf(b.container);
    vi.setSystemTime(mountB + 60000 + 123);
    const c = render(<CornerGlow />);
    const mountC = Date.now();
    const dC = delayOf(c.container);
    const T = mountC + 5000;
    // animation phase at T = (T - mount - delay) mod 45 s
    const phase = (mount: number, d: number) => (((T - mount - d) % 45000) + 45000) % 45000;
    expect(dA).toBeLessThanOrEqual(0);
    expect(dB).toBeGreaterThan(-45000);
    expect(Math.abs(phase(mountA, dA) - phase(mountB, dB))).toBeLessThan(1);
    expect(Math.abs(phase(mountA, dA) - phase(mountC, dC))).toBeLessThan(1);
    expect((a.container.querySelector('.glow-br') as HTMLElement).style.animationDelay).toBe(dA + 'ms');
  });
  it('glowDelayMs is -((now - appStart) mod 45s)', () => {
    expect(glowDelayMs(100000, 0)).toBe(-10000);
    expect(glowDelayMs(1000, 1000)).toBe(-0);
  });
});

describe('glow CSS', () => {
  it('the glow is behind everything and never takes input', () => {
    const g = rule(appCss, '.glow');
    expect(g).toMatch(/pointer-events:\s*none/);
    expect(g).toMatch(/z-index:\s*-1/);
    expect(g).toMatch(/position:\s*absolute/);
  });
  it('corners are 1000px squares placed in their own corner, will-change opacity', () => {
    const c = rule(appCss, '.glow-c');
    expect(c).toMatch(/width:\s*1000px/);
    expect(c).toMatch(/height:\s*1000px/);
    expect(c).toMatch(/will-change:\s*opacity/);
    expect(rule(appCss, '.glow-tl')).toMatch(/left:\s*0[^.\d]/);
    expect(rule(appCss, '.glow-tl')).toMatch(/top:\s*0[^.\d]/);
    expect(rule(appCss, '.glow-br')).toMatch(/right:\s*0[^.\d]/);
    expect(rule(appCss, '.glow-br')).toMatch(/bottom:\s*0[^.\d]/);
    expect(rule(appCss, '.glow-tl')).toMatch(/background-image:\s*var\(--glow-tl\)/);
    expect(rule(appCss, '.glow-br')).toMatch(/background-image:\s*var\(--glow-br\)/);
  });
  it('both corners animate only opacity: 45s ease-in-out infinite, opposite phase', () => {
    for (const [sel, name] of [['.glow-tl', 'glow-tl'], ['.glow-br', 'glow-br']]) {
      const body = rule(appCss, sel) + rule(appCss, '.glow-c');
      expect(body).toMatch(new RegExp('animation:\\s*' + name + '\\s+45s\\s+ease-in-out\\s+infinite'));
      expect(body).not.toMatch(/transition|transform/);
    }
    const kf = (n: string) => {
      const m = appCss.match(new RegExp('@keyframes\\s+' + n + '\\s*\\{((?:[^{}]*\\{[^{}]*\\})*)[^{}]*\\}'));
      if (!m) throw new Error('no keyframes ' + n);
      return m[1].replace(/\s+/g, ' ');
    };
    const tl = kf('glow-tl');
    const br = kf('glow-br');
    expect(tl).toMatch(/0%,\s*100%\s*\{\s*opacity:\s*\.45;?\s*\}/);
    expect(tl).toMatch(/50%\s*\{\s*opacity:\s*1;?\s*\}/);
    expect(br).toMatch(/0%,\s*100%\s*\{\s*opacity:\s*1;?\s*\}/);
    expect(br).toMatch(/50%\s*\{\s*opacity:\s*\.45;?\s*\}/);
    expect(tl + br).not.toMatch(/transform|gradient/);
  });
  it('no gradient in any .glow rule', () => {
    for (const m of appCss.match(/[^{}]+\{[^{}]*\}/g) || []) {
      if (/\.glow/.test(m.split('{')[0])) expect(m).not.toMatch(/gradient/);
    }
  });
  it('themes pick the image', () => {
    expect(themeCss).toMatch(/--glow-tl:\s*url\(assets\/glow\/glow-dark-tl\.png\)/);
    expect(themeCss).toMatch(/--glow-br:\s*url\(assets\/glow\/glow-dark-br\.png\)/);
    expect(themeCss).toMatch(/--glow-tl:\s*url\(assets\/glow\/glow-light-tl\.png\)/);
    expect(themeCss).toMatch(/--glow-br:\s*url\(assets\/glow\/glow-light-br\.png\)/);
  });
  it('every screen stays opaque (no see-through while screens change); video screens are black', () => {
    expect(rule(appCss, '.screen')).toMatch(/background:\s*var\(--bg\)/);
    expect(rule(appCss, '.screen')).toMatch(/isolation:\s*isolate/);
    expect(rule(appCss, '.glow')).toMatch(/background:\s*var\(--bg\)/);
    for (const r of ['live', 'doorbell', 'player', 'multiview', 'shuffle']) {
      expect(rule(appCss, '.screen[data-route="' + r + '"]'), r).toMatch(/background:\s*#000/);
    }
    for (const s of ['.live', '.player', '.doorbell']) expect(rule(appCss, s), s).toMatch(/background:\s*#000\s*;/);
    // multi-view and shuffle: the gaps show the glow; the tiles themselves stay black
    expect(rule(appCss, '.mv')).toMatch(/background:\s*transparent/);
    expect(rule(appCss, '.mv-tile')).toMatch(/background:\s*#000/);
  });
});

describe('glow images (tools/make-glow.mjs)', () => {
  const names = ['glow-dark-tl', 'glow-dark-br', 'glow-light-tl', 'glow-light-br'];
  function decode(file: string) {
    const b: Uint8Array = readFileSync(file);
    const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    expect(Array.from(b.slice(1, 4))).toEqual([0x50, 0x4e, 0x47]);
    const w = dv.getUint32(16);
    const h = dv.getUint32(20);
    const parts: Uint8Array[] = [];
    for (let p = 8; p < b.length; ) {
      const len = dv.getUint32(p);
      const type = String.fromCharCode(b[p + 4], b[p + 5], b[p + 6], b[p + 7]);
      if (type === 'IDAT') parts.push(b.slice(p + 8, p + 8 + len));
      p += 12 + len;
    }
    const raw: Uint8Array = inflateSync(Buffer.concat(parts));
    const px = (x: number, y: number) => {
      const o = y * (w * 3 + 1) + 1 + x * 3;
      return [raw[o], raw[o + 1], raw[o + 2]];
    };
    return { w, h, depth: b[24], colour: b[25], px };
  }
  it('the committed PNGs are 1000x1000 opaque RGB; the glow corner differs from the far corner', () => {
    for (const n of names) {
      const f = 'assets/glow/' + n + '.png';
      expect(existsSync(f), f).toBe(true);
      const d = decode(f);
      expect([d.w, d.h, d.depth, d.colour]).toEqual([1000, 1000, 8, 2]);
      const near = n.endsWith('tl') ? d.px(0, 0) : d.px(999, 999);
      const far = n.endsWith('tl') ? d.px(999, 999) : d.px(0, 0);
      expect(near).not.toEqual(far);
      const bg = n.indexOf('dark') >= 0 ? [18, 18, 18] : [250, 251, 252];
      for (let i = 0; i < 3; i++) expect(Math.abs(far[i] - bg[i])).toBeLessThanOrEqual(1);
    }
  });
  it('regenerating gives identical files (seeded)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'glow-'));
    const r = spawnSync(process.execPath, ['tools/make-glow.mjs', dir], { encoding: 'utf8' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    for (const n of names) {
      expect(Buffer.compare(readFileSync(join(dir, n + '.png')), readFileSync('assets/glow/' + n + '.png'))).toBe(0);
    }
  }, 60000);
});

describe('glow assets are shipped in both flavors', () => {
  it('build.mjs copies assets/ (including assets/glow) into the output', () => {
    expect(readFileSync('build/build.mjs', 'utf8')).toMatch(/cpSync\('assets'/);
  });
});
