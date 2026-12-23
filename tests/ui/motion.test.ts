// @vitest-environment jsdom
// @ts-expect-error the project has no @types/node; vitest runs on Node
import { readFileSync } from 'node:fs';
import { afterEach, vi } from 'vitest';
import { applyMotion, cascade, CASCADE_MAX, enterMs, exitMs, motionLevel, pressMs } from '../../src/ui/motion';

afterEach(() => {
  vi.unstubAllGlobals();
  delete document.documentElement.dataset.motion;
});

describe('motionLevel', () => {
  it('is reduced for the legacy build (webOS 5, Chromium 68)', () => {
    vi.stubGlobal('__FLAVOR__', 'legacy');
    expect(motionLevel()).toBe('reduced');
  });
  it('is full for the modern build', () => {
    vi.stubGlobal('__FLAVOR__', 'modern');
    expect(motionLevel()).toBe('full');
  });
  it('is full when no flavor is defined (tests, dev)', () => {
    expect(motionLevel()).toBe('full');
  });
  it('applyMotion puts the level on <html> for the CSS', () => {
    vi.stubGlobal('__FLAVOR__', 'legacy');
    applyMotion();
    expect(document.documentElement.dataset.motion).toBe('reduced');
  });
});

describe('durations', () => {
  it('full: enter 200, exit 150, press 90', () => {
    vi.stubGlobal('__FLAVOR__', 'modern');
    expect([enterMs(), exitMs(), pressMs()]).toEqual([200, 150, 90]);
  });
  it('reduced: 60% of each', () => {
    vi.stubGlobal('__FLAVOR__', 'legacy');
    expect([enterMs(), exitMs(), pressMs()]).toEqual([120, 90, 54]);
  });
});

describe('cascade', () => {
  it('gives the first 10 items a class and their index', () => {
    expect(CASCADE_MAX).toBe(10);
    expect(cascade(0)).toEqual({ class: 'cascade', style: { '--i': '0' } });
    expect(cascade(9)).toEqual({ class: 'cascade', style: { '--i': '9' } });
  });
  it('leaves items after the 10th still (no delay pile-up, no extra layers)', () => {
    expect(cascade(10)).toEqual({ class: '', style: undefined });
    expect(cascade(42)).toEqual({ class: '', style: undefined });
  });
});

// ---- CSS lint: only transform and opacity ever move; nothing Chromium 68 can't do. ----

const css = (f: string): string => readFileSync('src/ui/' + f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const FILES = ['app.css', 'motion.css', 'theme.css'];

/** Splits on commas that are not inside parentheses (cubic-bezier(…), var(…)). */
function splitTop(v: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of v) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Every declaration `prop: value` in the file, with keyframe blocks marked. */
function declarations(src: string): { prop: string; value: string; inKeyframes: boolean }[] {
  const out: { prop: string; value: string; inKeyframes: boolean }[] = [];
  const kf = /@keyframes\s+[\w-]+\s*\{((?:[^{}]*\{[^{}]*\})*)[^{}]*\}/g;
  const kfBodies: string[] = [];
  const rest = src.replace(kf, (_m, body: string) => {
    kfBodies.push(body);
    return '';
  });
  const grab = (s: string, inKeyframes: boolean) => {
    const re = /([a-z-]+)\s*:\s*([^;{}]+)/g;
    let m: RegExpExecArray | null;
    // Only text inside braces holds declarations.
    const blocks = s.match(/\{[^{}]*\}/g) || [];
    for (const b of blocks) {
      while ((m = re.exec(b))) out.push({ prop: m[1], value: m[2].trim(), inKeyframes });
    }
  };
  grab(rest, false);
  for (const b of kfBodies) grab(b, true);
  return out;
}

describe('CSS lint', () => {
  for (const f of FILES) {
    describe(f, () => {
      const src = css(f);
      const decls = declarations(src);

      it('transitions name only transform or opacity', () => {
        for (const d of decls) {
          if (d.prop === 'transition-property') {
            for (const p of splitTop(d.value)) expect(['transform', 'opacity', 'none']).toContain(p);
          }
          if (d.prop === 'transition') {
            for (const part of splitTop(d.value)) {
              const p = part.split(/\s+/)[0];
              expect(['transform', 'opacity', 'none']).toContain(p);
            }
          }
        }
      });

      it('keyframes change only transform or opacity', () => {
        for (const d of decls.filter((x) => x.inKeyframes)) expect(['transform', 'opacity']).toContain(d.prop);
      });

      it('every animation runs a keyframe defined in the motion files', () => {
        const all = FILES.map(css).join('\n');
        const names = new Set((all.match(/@keyframes\s+([\w-]+)/g) || []).map((s) => s.replace(/@keyframes\s+/, '')));
        for (const d of decls.filter((x) => x.prop === 'animation' || x.prop === 'animation-name')) {
          if (d.value === 'none') continue;
          const used = d.value.split(/\s+/).filter((t) => /^[a-z][\w-]*$/i.test(t) && names.has(t));
          expect(used.length).toBe(1);
        }
      });

      it('has no blur, and no flex gap / inset / aspect-ratio (Chromium 68)', () => {
        expect(src).not.toMatch(/blur\(/);
        expect(src).not.toMatch(/(^|[\s;{])gap\s*:/);
        expect(src).not.toMatch(/(^|[\s;{])inset\s*:/);
        expect(src).not.toMatch(/aspect-ratio/);
        // will-change only pre-promotes the few cards and buttons, and only under full motion.
        for (const r of src.match(/[^{}]+\{[^{}]*will-change[^{}]*\}/g) || []) {
          const [sel, body] = r.split('{');
          // The app's corner glow images pre-promote for their opacity-only animation (Task 28).
          if (sel.split(',').every((one) => /(^|\s)\.glow-c(\s|$|[.:#\[])/.test(one.trim()))) {
            expect(body).toMatch(/will-change:\s*opacity;/);
            continue;
          }
          for (const one of sel.split(',')) expect(one.trim()).toMatch(/^\[data-motion="full"\] \.(cam-card|btn)$/);
          expect(body).toMatch(/will-change:\s*transform;/);
        }
      });
    });
  }

  it('motion.css defines the agreed tokens verbatim', () => {
    const m = css('motion.css');
    for (const t of [
      '--ease-out: cubic-bezier(0.22, 1, 0.36, 1)',
      '--ease-in: cubic-bezier(0.64, 0, 0.78, 0)',
      '--ease-overshoot: cubic-bezier(0.34, 1.56, 0.64, 1)',
      '--t-enter: 200ms',
      '--t-exit: 150ms',
      '--t-focus: 180ms',
      '--t-press: 90ms',
      '--stagger: 30ms',
    ]) expect(m).toContain(t);
  });

  it('reduced motion runs at 60% with no stagger', () => {
    const m = css('motion.css');
    const block = m.slice(m.indexOf('[data-motion="reduced"]'));
    for (const t of ['--t-enter: 120ms', '--t-exit: 90ms', '--t-focus: 108ms', '--t-press: 54ms', '--stagger: 0ms']) expect(block).toContain(t);
  });

  it('cascades use the index and the stagger token', () => {
    expect(css('motion.css')).toContain('animation-delay: calc(var(--i) * var(--stagger))');
  });

  it('never moves a video or canvas, and multi-view stands still on the legacy build', () => {
    const m = css('motion.css') + css('app.css');
    for (const d of declarations(m)) {
      if (d.prop === 'transition' || d.prop === 'animation') {
        // Checked by selector below; this keeps the declaration list honest.
        expect(d.value).not.toMatch(/linear/);
      }
    }
    // No rule that animates targets a video/canvas selector.
    const rules = m.match(/[^{}]+\{[^{}]*\}/g) || [];
    for (const r of rules) {
      const [sel, body] = r.split('{');
      if (animatesRule(body)) {
        expect(sel).not.toMatch(/video|canvas|\.mv-media|\.mv-tile|\.live-still/);
      }
    }
    expect(css('motion.css')).toMatch(/\[data-motion="reduced"\]\s+\.mv\s+\*/);
  });

  // Task 19b: only `transition: none` / `animation: none` exempt a rule, not any `: none`.
  it('the video/canvas check exempts only transition or animation set to none', () => {
    expect(animatesRule(' transition: opacity 0.2s; background: none ')).toBe(true);
    expect(animatesRule(' animation: screen-in 1s; outline: none ')).toBe(true);
    expect(animatesRule(' transition: none; animation: screen-in 1s ')).toBe(true);
    expect(animatesRule(' transition: none ')).toBe(false);
    expect(animatesRule(' animation : none; transition:none ')).toBe(false);
    expect(animatesRule(' background: none ')).toBe(false);
  });
});

/** True when a rule body declares a transition or animation that is not `none`. */
function animatesRule(body: string): boolean {
  const re = /(?:^|[\s;])(transition|animation)\s*:\s*([^;]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) if (!/^none\s*$/.test(m[2].trim())) return true;
  return false;
}
